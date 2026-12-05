import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, copyFileSync, writeFileSync, renameSync, readdirSync, statSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpDir, cleanup, newWorkspace, makeCuts, makeAudio, makeStatic, makeVfr, ff } from './helpers.js';
import { importSource } from '../src/sources.js';
import { runStages, runPipeline, retryFailed, stageRuns } from '../src/pipeline.js';
import { jpegSize } from '../src/stages/frames.js';
import { capabilities } from '../src/ffmpeg.js';
import { updateShotMeta } from '../src/shots.js';

let dir, ws, f = {}, n = 0;
before(async () => {
  dir = tmpDir(); ws = newWorkspace(dir);
  for (const [k, fn] of [['cuts', makeCuts], ['audio', makeAudio], ['static', makeStatic], ['vfr', makeVfr]]) { f[k] = join(dir, `${k}.mp4`); await fn(f[k]); }
});
after(() => cleanup(dir));
const proj = async (file, mode) => { const p = ws.create(`pl-${++n}`); await importSource(p, file, { mode }); return p; };
const lastRun = (p, stage) => p.db.get('SELECT * FROM stage_runs WHERE stage=? ORDER BY id DESC LIMIT 1', stage);
const out = (r) => JSON.parse(r.output ?? 'null');

test('source import: sha-256 hash, reference by default, idempotent, never modifies the original', async () => {
  const before = statSync(f.cuts);
  const p = ws.create('import-modes');
  const a = await importSource(p, f.cuts);
  assert.equal(a.source.path_kind, 'external'); assert.equal(a.source.hash_kind, 'sha256'); assert.match(a.source.hash, /^[0-9a-f]{64}$/);
  assert.equal(a.source.id, 'video_001');
  const again = await importSource(p, f.cuts, { mode: 'copy' });
  assert.equal(again.duplicate, true); assert.equal(again.source.id, 'video_001');
  const c = await importSource(p, f.audio, { mode: 'copy' });
  assert.equal(c.source.path_kind, 'copied'); assert.equal(c.source.rel_path, 'sources/audio.mp4'); assert.ok(existsSync(p.path('sources/audio.mp4')));
  const s = await importSource(p, f.static, { mode: 'symlink', hash: 'fast' });
  assert.equal(s.source.path_kind, 'symlink'); assert.equal(s.source.hash_kind, 'partial');
  const after = statSync(f.cuts);
  assert.equal(before.mtimeMs, after.mtimeMs); assert.equal(before.size, after.size);
  await assert.rejects(importSource(p, join(dir, 'nope.mp4')), /File not found/);
  writeFileSync(join(dir, 'not-video.txt'), 'hello');
  await assert.rejects(importSource(p, join(dir, 'not-video.txt')), /not a readable media file/);
});

test('full pipeline then rerun is a cached no-op; changed config reruns only what depends on it', async () => {
  const p = await proj(f.cuts);
  const r1 = await runPipeline(p, {});
  assert.deepEqual(r1.map((r) => r.status), ['succeeded', 'succeeded', 'succeeded', 'succeeded']);
  const frames1 = p.db.all('SELECT id,created_at FROM shot_frames ORDER BY id');
  assert.equal(frames1.length, 25);
  const r2 = await runPipeline(p, {});
  assert.deepEqual(r2.map((r) => r.status), ['cached', 'cached', 'cached', 'cached'], 'idempotent rerun');
  assert.deepEqual(p.db.all('SELECT id,created_at FROM shot_frames ORDER BY id'), frames1, 'no frame rewritten');
  // different detect config -> detect reruns (new input hash); identical result keeps frames cached
  const r3 = await runStages(p, ['probe', 'detect', 'frames', 'contact_sheets'], { overrides: { detect: { threshold: 12 } } });
  assert.deepEqual(r3.map((r) => r.status), ['cached', 'succeeded', 'cached', 'cached']);
  // frames config change reruns frames for every shot
  const r4 = await runStages(p, ['frames'], { overrides: { frames: { thumb_width: 200 } } });
  assert.equal(r4.at(-1).status, 'succeeded');
  assert.equal(out(lastRun(p, 'frames')).processed, 5);
  assert.equal(p.db.get('SELECT thumb_width w FROM shot_frames LIMIT 1').w, 200);
  // stage_runs history records version, hashes, deps, model field
  const runs = stageRuns(p, { stage: 'detect' });
  assert.ok(runs.length >= 3);
  const r = runs.find((x) => x.status === 'succeeded');
  assert.match(r.input_hash, /^[0-9a-f]{64}$/); assert.match(r.config_hash, /^[0-9a-f]{64}$/); assert.equal(r.stage_version, 1);
  assert.ok('model_id' in r); assert.ok(r.deps.probe);
  // changing the source content (new hash) invalidates: simulate with a different project/source
  const force = await runPipeline(p, { force: ['detect'] });
  assert.equal(force.find((x) => x.stage === 'detect').status, 'succeeded');
});

test('frames: 5 roles, full resolution preserved, thumbnails, hashes, guard from boundaries', async () => {
  const p = await proj(f.cuts);
  await runStages(p, ['frames']);
  const rows = p.db.all(`SELECT f.*, s.start, s.end FROM shot_frames f JOIN shots s ON s.id=f.shot_id ORDER BY f.shot_id, f.idx`);
  assert.deepEqual(rows.slice(0, 5).map((r) => r.role), ['first', 'p25', 'middle', 'p75', 'last']);
  for (const r of rows) {
    assert.ok(r.time >= r.start + 0.099 && r.time <= r.end - 0.04 - 0.099 + 1e-6, `frame ${r.id} at ${r.time} keeps >=100ms guard inside ${r.start}-${r.end}`);
    assert.equal(r.width, 160); assert.equal(r.height, 120);
    assert.equal(r.thumb_width, 320); assert.equal(r.thumb_height, 240);
    assert.match(r.dhash, /^[0-9a-f]{16}$/);
    assert.deepEqual(jpegSize(readFileSync(p.path(r.path))), { width: 160, height: 120 });
  }
  assert.ok(existsSync(p.path('shots/shot_0001/thumbnail.jpg')));
  assert.ok(existsSync(p.path('shots/shot_0001/metadata.json')));
  const only3 = await runStages(p, ['frames'], { overrides: { frames: { positions: [0.5] } }, force: ['frames'] });
  assert.equal(only3.at(-1).status, 'succeeded');
  assert.equal(p.db.get('SELECT COUNT(*) n FROM shot_frames').n, 5);
});

test('frames: redundant (near-identical) frames are flagged by perceptual hash distance', async () => {
  const p = await proj(f.static);
  await runStages(p, ['frames']);
  const rows = p.db.all('SELECT * FROM shot_frames ORDER BY idx');
  assert.equal(rows.length, 5);
  assert.equal(rows[0].redundant, 0);
  assert.ok(rows.slice(1).every((r) => r.redundant === 1 && r.duplicate_of === rows[0].id));
  const cuts = await proj(f.cuts);
  await runStages(cuts, ['frames']);
  const nonRedundant = cuts.db.get('SELECT COUNT(*) n FROM shot_frames WHERE redundant=0').n;
  assert.ok(nonRedundant >= 5, 'moving/different shots keep distinct frames');
});

test('contact sheets: labelled image files per shot and overall; cached on rerun; rebuilt when shots change', async (t) => {
  const caps = await capabilities();
  t.diagnostic(`contact sheet label mode: ${caps.labels} (drawtext=${caps.drawtext}, font=${caps.font})`);
  const p = await proj(f.cuts);
  await runStages(p, ['contact_sheets'], { overrides: { sheets: { per_page: 3 } } });
  const ext = caps.labels === 'drawtext' ? 'jpg' : 'html';
  const files = readdirSync(p.path('contact-sheets')).sort();
  assert.deepEqual(files, [...Array.from({ length: 5 }, (_, i) => `shot_000${i + 1}.${ext}`), `video_001_overall_p001.${ext}`, `video_001_overall_p002.${ext}`]);
  if (ext === 'jpg') {
    const sz = jpegSize(readFileSync(p.path('contact-sheets/video_001_overall_p001.jpg')));
    assert.equal(sz.width, 3 * 320); assert.ok(sz.height > 240);
    const one = jpegSize(readFileSync(p.path('contact-sheets/shot_0001.jpg')));
    assert.equal(one.width, 5 * 320);
  } else assert.match(readFileSync(p.path('contact-sheets/shot_0001.html'), 'utf8'), /shot_0001/);
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM assets WHERE kind='contact_sheet'`).n, 7);
  const again = await runStages(p, ['contact_sheets'], { overrides: { sheets: { per_page: 3 } } });
  assert.equal(again.at(-1).status, 'cached');
  // changing one shot only rebuilds the sheets that include it
  const { splitShot } = await import('../src/shots.js');
  splitShot(p, 'shot_0005', 9);
  await runStages(p, ['contact_sheets'], { overrides: { sheets: { per_page: 3 } } });
  const o = out(lastRun(p, 'contact_sheets'));
  assert.ok(o.processed >= 1 && o.processed <= 4, `selective rebuild, got ${o.processed}`);
  assert.ok(o.skipped >= 3);
  // range sheet
  await runStages(p, ['contact_sheets'], { extra: { contact_sheets: { range: { from_shot: 'shot_0002', to_shot: 'shot_0004' } } } });
  assert.ok(readdirSync(p.path('contact-sheets')).some((x) => x.includes('range_shot_0002_shot_0004')));
});

test('audio stage: 16 kHz mono wav and silencedetect intervals', async () => {
  const p = await proj(f.audio);
  const r = await runStages(p, ['audio']);
  assert.equal(r.at(-1).status, 'succeeded');
  const wav = p.path('audio/video_001.wav');
  assert.ok(existsSync(wav));
  const head = readFileSync(wav).subarray(0, 44);
  assert.equal(head.toString('ascii', 0, 4), 'RIFF'); assert.equal(head.readUInt16LE(22), 1, 'mono'); assert.equal(head.readUInt32LE(24), 16000);
  const s = p.db.all('SELECT * FROM audio_events');
  assert.equal(s.length, 1);
  assert.ok(Math.abs(s[0].start - 2) < 0.15 && Math.abs(s[0].end - 4) < 0.15, `silence ${s[0].start}-${s[0].end}`);
  assert.equal((await runStages(p, ['audio'])).at(-1).status, 'cached');
  // no audio stream -> succeeds as a documented no-op
  const q = await proj(f.cuts);
  assert.equal((await runStages(q, ['audio'])).at(-1).status, 'succeeded');
  assert.equal(out(lastRun(q, 'audio')).has_audio, false);
});

test('proxy and previews are real opt-in outputs', async () => {
  const p = await proj(f.cuts);
  await runStages(p, ['proxy', 'previews'], { overrides: { proxy: { height: 96 }, previews: { max_seconds: 1 } } });
  assert.ok(statSync(p.path('proxies/video_001.mp4')).size > 1000);
  const info = JSON.parse((await (await import('../src/util/proc.js')).runProcess('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', p.path('proxies/video_001.mp4')], { collectStdout: true })).stdout);
  assert.equal(info.streams[0].codec_name, 'h264'); assert.equal(info.streams[0].height, 96);
  assert.ok(existsSync(p.path('shots/shot_0001/preview.mp4')));
  const g = await runStages(p, ['previews'], { overrides: { previews: { format: 'gif', max_seconds: 1 } } });
  assert.equal(g.at(-1).status, 'succeeded');
  assert.equal(readFileSync(p.path('shots/shot_0001/preview.gif')).subarray(0, 3).toString(), 'GIF');
});

test('cancellation: aborting mid-run kills ffmpeg and records a cancelled run', async () => {
  const p = await proj(f.cuts);
  const ac = new AbortController();
  p.bus.on('event', (e) => { if (e.type === 'stage.started' && e.data.stage === 'proxy') setTimeout(() => ac.abort(), 5); });
  await assert.rejects(runStages(p, ['proxy'], { signal: ac.signal }), (e) => e.name === 'AbortError');
  assert.equal(lastRun(p, 'proxy').status, 'cancelled');
  assert.ok(!existsSync(p.path('proxies/video_001.mp4')), 'no partial proxy published');
  // resume: running again completes
  assert.equal((await runStages(p, ['proxy'])).at(-1).status, 'succeeded');
});

test('failure, error log and retry: missing source fails with a clear error, retry succeeds after restore', async () => {
  const copy = join(dir, 'retry-src.mp4');
  copyFileSync(f.cuts, copy);
  const p = await proj(copy);
  renameSync(copy, copy + '.moved');
  const r = await runStages(p, ['probe', 'detect']);
  assert.equal(r[0].status, 'failed'); assert.match(r[0].error, /Source file missing/);
  assert.equal(r[1].status, 'skipped');
  assert.ok(existsSync(p.path('logs/probe.log')) && /Source file missing/.test(readFileSync(p.path('logs/probe.log'), 'utf8')));
  assert.ok(p.db.get(`SELECT 1 x FROM events WHERE type='stage.failed'`));
  renameSync(copy + '.moved', copy);
  const retried = await retryFailed(p, {});
  assert.deepEqual(retried.map((x) => x.status), ['succeeded', 'succeeded']);
  assert.equal((await retryFailed(p, {})).length, 0);
  // automatic retries inside the runner
  const p2 = await proj(f.cuts);
  let calls = 0;
  const runner = (await import('../src/pipeline.js')).runnerFor(p2);
  runner.register({ name: 'flaky', version: 1, deps: [], scope: 'source', configKey: 'probe', async run() { if (++calls < 3) throw new Error('transient'); return { ok: true }; } });
  const res = await runner.run('flaky', { sourceId: 'video_001', retries: 2 });
  assert.equal(res.status, 'succeeded'); assert.equal(calls, 3);
  assert.equal(p2.db.all(`SELECT * FROM stage_runs WHERE stage='flaky'`).map((x) => x.attempt).join(), '1,2,3');
});

test('argument arrays: filenames with spaces, quotes and shell metacharacters work and nothing is executed', async () => {
  const weird = join(dir, `we ird 'name" ; $(touch pwned) & \`id\`.mp4`);
  copyFileSync(f.cuts, weird);
  const p = ws.create('weird');
  await importSource(p, weird, { mode: 'copy' });
  const r = await runPipeline(p, {});
  assert.ok(r.every((x) => x.status === 'succeeded'), JSON.stringify(r));
  assert.ok(!existsSync(join(dir, 'pwned')) && !existsSync(join(process.cwd(), 'pwned')));
  assert.equal(p.db.get('SELECT COUNT(*) n FROM shots').n, 5);
  const ref = ws.create('weird-ref');
  await importSource(ref, weird);
  assert.ok((await runPipeline(ref, {})).every((x) => x.status === 'succeeded'));
  const lnk = join(dir, 'link to cuts.mp4'); symlinkSync(f.cuts, lnk);
  const l = ws.create('weird-link'); await importSource(l, lnk, { mode: 'symlink' });
  assert.ok((await runPipeline(l, { stages: ['probe', 'detect'] })).every((x) => x.status === 'succeeded'));
});

test('multiple sources: each processed independently with stable ids', async () => {
  const p = ws.create('multi');
  await importSource(p, f.cuts); await importSource(p, f.audio); await importSource(p, f.vfr);
  const r = await runPipeline(p, { stages: ['probe', 'detect'], concurrency: 2 });
  assert.equal(r.length, 6); assert.ok(r.every((x) => x.status === 'succeeded'));
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM shots WHERE source_id='video_001'`).n, 5);
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM shots WHERE source_id='video_002'`).n, 1);
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM shots WHERE source_id='video_003'`).n, 2);
  const ids = p.db.all('SELECT id FROM shots').map((x) => x.id);
  assert.equal(new Set(ids).size, ids.length); assert.ok(ids.every((id) => /^shot_\d{4}$/.test(id)));
  assert.throws(() => p.resolveSourceId(), /3 sources/);
});

test('reviewed shots are locked from re-detection via the pipeline', async () => {
  const p = await proj(f.cuts);
  await runPipeline(p, { stages: ['probe', 'detect'] });
  updateShotMeta(p, 'shot_0003', { review_status: 'reviewed' });
  await runStages(p, ['detect'], { overrides: { detect: { threshold: 90 } } });
  const s = p.db.all('SELECT * FROM shots ORDER BY start');
  assert.ok(s.some((x) => x.id === 'shot_0003' && x.start === 4 && x.end === 6), 'locked shot untouched; its boundaries retained');
  assert.ok(ff);
});
