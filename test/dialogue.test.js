import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startMock } from './helpers/mock-openai.js';
import { isolateHome, addMockProvider, SELECT_ALL, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { runStages } from '../src/pipeline.js';
import { planChunks, stitchSegments, offsetSegments, classifyText } from '../src/semantic/transcribe.js';
import * as D from '../src/semantic/dialogue.js';
import * as C from '../src/semantic/catalog.js';
import { buildSrt, buildVtt, buildTranscriptJson, buildScenesCsv, buildCatalogJson, buildCatalogCsv, cueTime } from '../src/exporters/semantic.js';
import { exportProject } from '../src/exporters/index.js';
import { estimateTranscribe } from '../src/semantic/estimate.js';
import { readFileSync } from 'node:fs';

let mock, home, dir, ctx;
const run = (stages, opts = {}) => runStages(ctx.p, stages, opts);
const lines = () => D.listDialogue(ctx.p, {}).lines;
before(async () => {
  home = isolateHome(); dir = tmpDir();
  mock = await startMock();
  addMockProvider(mock);
  await makeColorVideo(join(dir, 'talk.mp4'), [['blue', 25]], { audio: true });
  ctx = await newProject(dir, 'talk', [join(dir, 'talk.mp4')]);
  ctx.p.setConfig({ transcribe: { chunk_seconds: 10, overlap_seconds: 2, concurrency: 1 } });
  ctx.p.setSelection({ speech_transcription: SELECT_ALL.speech_transcription });
});
after(async () => { await mock.close(); ctx.ws.closeAll(); cleanup(dir); cleanup(home); });

test('chunk planning and stitching math (pure)', () => {
  const plan = planChunks(25, { chunkSeconds: 10, overlapSeconds: 2, byteRate: 32000, maxBytes: 1e9 });
  assert.deepEqual(plan.chunks.map((c) => [c.start, c.length]), [[0, 10], [8, 10], [16, 9]]);
  assert.equal(planChunks(5, { chunkSeconds: 10, overlapSeconds: 2, byteRate: 32000, maxBytes: 1e9 }).chunks.length, 1);
  // the upload limit shortens windows
  const lim = planChunks(100, { chunkSeconds: 600, overlapSeconds: 5, byteRate: 32000, maxBytes: 32000 * 30 + 4096 });
  assert.equal(lim.window, 30); assert.ok(lim.chunks.every((c) => c.length <= 30));
  assert.ok(lim.chunks.at(-1).start + lim.chunks.at(-1).length >= 100 - 1e-6);
  for (let i = 1; i < lim.chunks.length; i++) assert.ok(lim.chunks[i].start < lim.chunks[i - 1].start + lim.chunks[i - 1].length, 'consecutive windows overlap');
  assert.deepEqual(offsetSegments([{ start: 1, end: 2, text: 'x', words: [{ word: 'x', start: 1.1, end: 1.9 }] }], 8), [{ start: 9, end: 10, text: 'x', words: [{ word: 'x', start: 9.1, end: 9.9 }] }]);
  assert.equal(classifyText('[MUSIC]'), 'music'); assert.equal(classifyText('(door slams)'), 'sfx'); assert.equal(classifyText('Hello there'), 'speech');
});
test('with no transcription provider: skipped cleanly', async () => {
  const p2 = ctx.ws.create('nop');
  await (await import('../src/sources.js')).importSource(p2, join(dir, 'talk.mp4'));
  const r = await runStages(p2, ['transcribe']);
  assert.equal(r.find((x) => x.stage === 'transcribe').status, 'skipped');
  assert.equal(p2.db.get('SELECT COUNT(*) n FROM dialogue').n, 0);
});
test('estimate: audio minutes x per-minute price; chunk overlap is billed twice', async () => {
  await run(['probe', 'audio']);
  const e = estimateTranscribe(ctx.p);
  assert.equal(e.calls, 3); assert.equal(Math.round(e.audio_seconds), 29);   // 10 + 10 + 9
  assert.ok(Math.abs(e.cost_usd - (29 / 60) * 0.006) < 1e-6);
});
test('transcribe: chunks are offset and stitched without gaps or duplicates; words offset; speakers only when returned', async () => {
  const r = await run(['transcribe']);
  assert.equal(r.find((x) => x.stage === 'transcribe').status, 'succeeded');
  const ls = lines();
  assert.equal(ls.length, 25);
  ls.forEach((l, i) => { assert.equal(l.start, i); assert.equal(l.end, i + 1); });
  // text is the CHUNK-LOCAL index: proves which chunk each line came from (seam in the middle of the overlap zone)
  assert.deepEqual(ls.map((l) => l.text).slice(7, 11), ['s7', 's8', 's1', 's2']);   // chunk0 up to abs 8, chunk1 from abs 9
  assert.deepEqual(ls.map((l) => l.text).slice(15, 19), ['s7', 's8', 's1', 's2']);  // chunk1 up to abs 16, chunk2 from abs 17
  assert.ok(ls.every((l) => l.speaker_label === 'unknown' && l.character_id === null), 'no speaker labels are invented');
  assert.equal(ls[9].words[0].start, 9.1);
  assert.equal(mock.calls.transcribe, 3);
  assert.deepEqual(mock.requests.filter((q) => q.form).map((q) => Math.round(q.form.duration)), [10, 10, 9]);
  // calls are tracked with audio seconds and per-minute cost
  const calls = ctx.p.db.all(`SELECT * FROM provider_calls WHERE capability='speech_transcription'`);
  assert.equal(calls.length, 3); assert.ok(calls.every((c) => c.audio_seconds > 0 && c.cost > 0));
  // cached re-run
  const again = await run(['transcribe']);
  assert.equal(again.find((x) => x.stage === 'transcribe').status, 'cached'); assert.equal(mock.calls.transcribe, 3);
});
test('dialogue is independent of shots: shot association is a time-overlap query', async () => {
  await run(['detect']);
  const shot = ctx.p.db.get('SELECT * FROM shots LIMIT 1');
  const r = D.listDialogue(ctx.p, { shot: shot.id });
  assert.equal(r.total, 25);   // one 25 s shot overlaps every line
  const part = D.listDialogue(ctx.p, { from: 3.5, to: 5.5, with_shots: '1' });
  assert.deepEqual(part.lines.map((l) => l.text), ['s3', 's4', 's5']); assert.deepEqual(part.lines[0].shot_ids, [shot.id]);
});
test('provider speaker labels pass through only when really returned; speaker -> character mapping', async () => {
  const m2 = await startMock({ transcribe: { speakers: true } });
  const p2 = ctx.ws.create('spk');
  const { upsertProvider } = await import('../src/providers/store.js');
  upsertProvider({ id: 'spk', base_url: m2.url, capabilities: ['speech_transcription'], prices: {} }, { create: true });
  await (await import('../src/sources.js')).importSource(p2, join(dir, 'talk.mp4'));
  p2.setSelection({ speech_transcription: { provider: 'spk', model: 'w' } });
  p2.setConfig({ transcribe: { chunk_seconds: 30 } });
  await runStages(p2, ['transcribe']);
  const ls = D.listDialogue(p2, {}).lines;
  assert.deepEqual([...new Set(ls.map((l) => l.speaker_label))].sort(), ['SPEAKER_00', 'SPEAKER_01']);
  const ch = C.createAsset(p2, { type: 'character', name: 'Fry' });
  D.setSpeakerCharacter(p2, 'video_001', 'SPEAKER_00', ch.id);
  const mapped = D.listDialogue(p2, {}).lines;
  assert.ok(mapped.filter((l) => l.speaker_label === 'SPEAKER_00').every((l) => l.character_id === ch.id && l.character_name === 'Fry'));
  assert.ok(mapped.filter((l) => l.speaker_label === 'SPEAKER_01').every((l) => l.character_id === null));
  assert.equal(D.listSpeakers(p2).find((s) => s.label === 'SPEAKER_00').character_name, 'Fry');
  assert.throws(() => D.setSpeakerCharacter(p2, 'video_001', 'SPEAKER_01', C.createAsset(p2, { type: 'prop', name: 'Can' }).id), /not a character/);
  await m2.close();
});
test('manual dialogue edits are sticky across re-transcription (edited text, deleted lines, added lines)', async () => {
  const l5 = lines()[5], l6 = lines()[6];
  D.updateLine(ctx.p, l5.id, { text: 'Good news, everyone!', speaker_label: 'Farnsworth' });
  D.deleteLine(ctx.p, l6.id);
  const added = D.addLine(ctx.p, { source_id: 'video_001', start: 30, end: 31, text: 'Added by hand' });
  assert.throws(() => D.updateLine(ctx.p, l5.id, { text: '   ' }), /text/);
  assert.throws(() => D.addLine(ctx.p, { source_id: 'video_001', start: 5, end: 4, text: 'x' }), /start/);
  await run(['transcribe'], { force: ['transcribe'] });
  const ls = lines();
  assert.equal(ls.find((l) => l.id === l5.id).text, 'Good news, everyone!');
  assert.equal(ls.find((l) => l.start === 5 && l.id !== l5.id), undefined, 'no duplicate machine line over the edited one');
  assert.equal(ls.find((l) => l.start === 6), undefined, 'deleted line is not resurrected');
  assert.ok(ls.some((l) => l.id === added.id));
  assert.equal(ls.find((l) => l.id === l5.id).machine_text, 's5');
  assert.equal(D.revertLine(ctx.p, l5.id).text, 's5');
  assert.equal(ls.filter((l) => l.origin === 'machine').length, 24, '25 machine lines minus the deleted one (the edited one is still a machine line)');
  assert.ok(ctx.p.db.get(`SELECT COUNT(*) n FROM audit_log WHERE entity_type='dialogue'`).n >= 3);
});
test('transcription resumes after a spend cap: finished chunks are cached, only the rest is called', async () => {
  const p2 = ctx.ws.create('capped');
  await (await import('../src/sources.js')).importSource(p2, join(dir, 'talk.mp4'));
  p2.setSelection({ speech_transcription: SELECT_ALL.speech_transcription });
  p2.setConfig({ transcribe: { chunk_seconds: 10, overlap_seconds: 2, concurrency: 1 }, ai: { limits: { total_usd: 0.0021 } } });
  const n0 = mock.calls.transcribe;
  const r = await runStages(p2, ['transcribe']);
  const t = r.find((x) => x.stage === 'transcribe');
  assert.equal(t.partial, true); assert.equal(mock.calls.transcribe - n0, 2);
  assert.equal(p2.db.get('SELECT COUNT(*) n FROM dialogue').n, 0, 'no partial transcript is committed');
  p2.setConfig({ ai: { limits: { total_usd: 1 } } });
  const r2 = await runStages(p2, ['transcribe']);
  assert.equal(r2.find((x) => x.stage === 'transcribe').status, 'succeeded');
  assert.equal(mock.calls.transcribe - n0, 3, 'only the missing chunk was requested');
  assert.equal(p2.db.get('SELECT COUNT(*) n FROM dialogue').n, 25);
});
test('SRT / WebVTT / transcript JSON exports are valid', async () => {
  const srt = buildSrt(ctx.p, {}), vtt = buildVtt(ctx.p, {});
  const blocks = srt.trim().split(/\r?\n\r?\n/);
  assert.ok(blocks.length >= 20);
  let prevEnd = -1;
  blocks.forEach((b, i) => {
    const [num, time, ...text] = b.split(/\r?\n/);
    assert.equal(Number(num), i + 1);
    const m = /^(\d\d):([0-5]\d):([0-5]\d),(\d{3}) --> (\d\d):([0-5]\d):([0-5]\d),(\d{3})$/.exec(time);
    assert.ok(m, time);
    const s = +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000, e = +m[5] * 3600 + +m[6] * 60 + +m[7] + +m[8] / 1000;
    assert.ok(e > s && s >= prevEnd - 1e-9 - 2, 'ordered, positive duration'); prevEnd = s;
    assert.ok(text.join('').trim().length > 0 && !text.some((t) => t === ''), 'no empty cue text / blank lines inside a cue');
  });
  assert.ok(srt.includes('Farnsworth: s5'), 'speaker label (edited by hand) is shown');
  assert.ok(!/00:00:06,000 --> 00:00:07,000/.test(srt), 'deleted line is not exported');
  assert.match(vtt, /^WEBVTT\n\n1\n00:00:00\.000 --> 00:00:01\.000\n/);
  assert.ok(!/\d,\d{3} -->/.test(vtt), 'VTT uses dots');
  assert.equal(cueTime(3661.0505, ','), '01:01:01,051'); assert.equal(cueTime(0.9996, '.'), '00:00:01.000');
  const tj = buildTranscriptJson(ctx.p, {});
  assert.equal(tj.schema, 'video-studio.transcript'); assert.ok(tj.lines.length >= 20 && tj.lines[0].shot_ids);
  // written through the exporter into <project>/exports
  const r = await exportProject(ctx.p, 'srt'); assert.match(r.rel, /exports\/transcript\.srt$/);
  assert.equal(readFileSync(r.path, 'utf8'), srt);
});
test('scene CSV and catalog JSON/CSV exports contain no secrets and are well-formed', async () => {
  C.createAsset(ctx.p, { type: 'character', name: 'Fry, "the" boy' });
  const csv = buildCatalogCsv(ctx.p);
  assert.match(csv, /"Fry, ""the"" boy"/);
  const cj = buildCatalogJson(ctx.p); assert.equal(cj.schema, 'video-studio.catalog'); assert.ok(cj.assets.length >= 1);
  assert.match(buildScenesCsv(ctx.p), /^scene_id,name,summary/);
  assert.ok(!JSON.stringify(cj).includes('sk-test-secret'));
});
