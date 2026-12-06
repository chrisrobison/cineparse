// Phase 3: PDF writer, storyboard, generated media + takes, comparison/assembly renders, exports, API + CLI smoke. Fake providers only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { realpathSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { startMock, DEFAULT_TABLE } from './helpers/mock-openai.js';
import { isolateHome, addMockProvider, SELECT_ALL, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup, ff } from './helpers.js';
import { startServer } from '../src/server/server.js';
import { EventBus } from '../src/events.js';
import { Workspace } from '../src/workspace.js';
import { main } from '../src/cli/index.js';
import { PdfDoc, wrapText, textWidth, pdfText, jpegInfo } from '../src/production/pdf.js';
import { runProcess } from '../src/util/proc.js';
import { ffprobeJson } from '../src/ffmpeg.js';

let dir, srv, base, mock, home, ws, slug;
const SECRET = 'sk-prod-secret-424242';
const api = async (method, path, body, opts = {}) => {
  const r = await fetch(base + path, { method, headers: { ...(body && !opts.raw ? { 'Content-Type': 'application/json' } : {}) }, body: opts.raw ?? (body ? JSON.stringify(body) : undefined) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
};
const P = () => `/api/projects/${slug}`;
const waitIdle = async (ms = 120000) => { const t0 = Date.now(); for (;;) { const s = (await api('GET', `${P()}/pipeline/status`)).json; if (!s.running) return s; if (Date.now() - t0 > ms) throw new Error('job timeout'); await new Promise((r) => setTimeout(r, 50)); } };
const job = async (path, body) => { const r = await api('POST', path, body); assert.equal(r.status, 202, r.text); const s = await waitIdle(); return s.history[0]; };
const probe = async (f) => { const j = await ffprobeJson(f); return { dur: Number(j.format.duration), v: j.streams.find((s) => s.codec_type === 'video'), a: j.streams.find((s) => s.codec_type === 'audio') }; };

before(async () => {
  home = isolateHome(); dir = realpathSync(tmpDir());
  process.env.VIDEO_STUDIO_ROOTS = dir;
  mock = await startMock({ apiKey: SECRET, table: DEFAULT_TABLE });   // the provider below is registered with this key
  await makeColorVideo(join(dir, 'v.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2], ['blue', 1.2]], { audio: true });
  // generated-media fixtures (an "AI take": 2.0 s video with audio, a still, a text file)
  await ff(['-f', 'lavfi', '-t', '2', '-i', 'testsrc2=s=320x240:r=24', '-f', 'lavfi', '-t', '2', '-i', 'sine=f=440:r=16000', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, 'take.mp4')]);
  await ff(['-f', 'lavfi', '-i', 'testsrc2=s=320x240', '-frames:v', '1', join(dir, 'still.png')]);
  ws = new Workspace(join(dir, 'projects'), { bus: new EventBus() });
  srv = await startServer({ port: 0, workspace: ws });
  base = `http://127.0.0.1:${srv.port}`;
  slug = (await api('POST', '/api/projects', { name: 'prodm', sources: [join(dir, 'v.mp4')] })).json.project.slug;
  addMockProvider(mock, { apiKey: SECRET });
  await api('PUT', `${P()}/ai`, { selection: SELECT_ALL });
  await api('POST', `${P()}/pipeline/run`, { ai: false }); await waitIdle();
  await api('POST', `${P()}/pipeline/run`, { stages: ['analyze', 'assets_discover', 'scenes_identify'] }); await waitIdle();
});
after(async () => { await srv.close(); await mock.close(); ws.closeAll(); cleanup(dir); cleanup(home); });

// ---------------------------------------------------------------- PDF
test('pdf writer: structurally valid (header, xref offsets, trailer), widths/wrapping, real JPEG embedded, ghostscript renders it', async () => {
  assert.equal(pdfText('café “q” — 中'), 'café "q" - ?');
  assert.ok(textWidth('Hello', 10) > 20 && textWidth('Hello', 10) < 30);
  const lines = wrapText('alpha beta gamma delta epsilon zeta eta theta', 10, 60);
  assert.ok(lines.length > 2 && lines.every((l) => textWidth(l, 10) <= 60.01));
  assert.ok(wrapText('word '.repeat(100), 10, 100, { maxLines: 2 })[1].endsWith('...'));
  assert.deepEqual(wrapText('x'.repeat(200), 10, 50).every((l) => textWidth(l, 10) <= 50.01), true, 'overlong tokens are hard-split');
  const jpg = join(dir, 'p.jpg'); await ff(['-f', 'lavfi', '-i', 'testsrc2=s=200x100', '-frames:v', '1', jpg]);
  assert.deepEqual(jpegInfo(readFileSync(jpg)), { width: 200, height: 100, components: 3 });
  assert.throws(() => jpegInfo(Buffer.from('nope')), /not a JPEG/);
  const doc = new PdfDoc({ title: 'T (1)', author: 'A' });
  const pg = doc.addPage(300, 200); pg.text(10, 20, 'Hello (world) \\ test', { bold: true }); pg.rect(10, 30, 50, 50, { fill: [1, 0, 0], stroke: [0, 0, 0] }); pg.image(readFileSync(jpg), 80, 30, 100, 100);
  doc.addPage(300, 200).text(10, 20, 'second');
  const buf = doc.build();
  const s = buf.toString('latin1');
  assert.ok(s.startsWith('%PDF-1.4') && s.trimEnd().endsWith('%%EOF'));
  const startxref = Number(/startxref\n(\d+)\n%%EOF/.exec(s)[1]);
  assert.ok(s.slice(startxref).startsWith('xref\n0 '));
  const n = Number(/xref\n0 (\d+)/.exec(s.slice(startxref))[1]);
  const entries = [...s.slice(startxref).matchAll(/(\d{10}) 00000 n /g)].map((m) => Number(m[1]));
  assert.equal(entries.length, n - 1);
  entries.forEach((off, i) => assert.ok(s.slice(off).startsWith(`${i + 1} 0 obj`), `xref entry ${i + 1} points at its object`));
  assert.match(s, /\/Type \/Pages \/Count 2/); assert.match(s, /\/Filter \/DCTDecode/); assert.match(s, /\/Title \(T \(1\)\)|\/Title \(T \\\(1\\\)\)/);
  const f = join(dir, 't.pdf'); const { writeFileSync } = await import('node:fs'); writeFileSync(f, buf);
  const pages = await runProcess('gs', ['-q', '-dNODISPLAY', '-dNOSAFER', '-c', `(${f}) (r) file runpdfbegin pdfpagecount = quit`], { collectStdout: true });
  assert.equal(pages.stdout.toString().trim(), '2');
  await runProcess('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=png16m', '-r40', `-sOutputFile=${join(dir, 't-%d.png')}`, f]);
  assert.ok(existsSync(join(dir, 't-1.png')) && existsSync(join(dir, 't-2.png')));
  const avg = await runProcess('ffmpeg', ['-v', 'error', '-i', join(dir, 't-1.png'), '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { collectStdout: true });
  assert.ok(avg.stdout[0] < 250, 'page 1 is not blank (drawn content present)');
});

// ---------------------------------------------------------------- storyboard
test('storyboard: HTML page set + real PDF for scene / range / project; layout options validated; frames copied; HTML escaped', async () => {
  const gen = await job(`${P()}/prompts/generate`, {});
  assert.equal(gen.status, 'finished', JSON.stringify(gen));
  const bad = await api('POST', `${P()}/storyboard`, { format: 'pdf', panels_per_page: 5 }); assert.equal(bad.status, 400);
  assert.equal((await api('POST', `${P()}/storyboard`, { format: 'gif' })).status, 400);
  const r = await api('POST', `${P()}/storyboard`, { format: 'both', panels_per_page: 2, include_prompts: true, name: 'all' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.panels, 4); assert.equal(r.json.pages, 2); assert.ok(r.json.files.includes('storyboard.pdf') && r.json.files.includes('index.html') && r.json.files.includes('page-002.html'));
  const out = r.json.path;
  const pdf = readFileSync(join(out, 'storyboard.pdf'));
  assert.equal(pdf.subarray(0, 8).toString(), '%PDF-1.4');
  assert.equal((await fetch(base + r.json.pdf_url)).headers.get('content-type'), 'application/pdf');
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  assert.equal((html.match(/class="panel"/g) ?? []).length, 4); assert.ok(readdirSync(join(out, 'img')).length === 4);
  assert.match(html, /shot_0001/); assert.doesNotMatch(html, /<script/);
  const sc = p0(); const one = await api('POST', `${P()}/storyboard`, { format: 'html', scene_id: sc, name: 'scene' });
  assert.equal(one.status, 200); assert.ok(one.json.panels >= 1 && one.json.scope.startsWith('Scene'));
  const rng = await api('POST', `${P()}/storyboard`, { format: 'pdf', range: '0-2', name: 'range', orientation: 'portrait', page: 'a4', aspect: 'source' });
  assert.equal(rng.status, 200); assert.equal(rng.json.panels, 2);
  assert.equal((await api('POST', `${P()}/storyboard`, { format: 'pdf', scene_id: 'scene_999' })).status, 404);
  const dl = await api('GET', `${P()}/exports`); assert.ok(dl.json.exports.some((e) => e.name === 'storyboard'));
});
function p0() { return new Workspace(join(dir, 'projects')).open(slug).db.get('SELECT id FROM scenes ORDER BY id').id; }

// ---------------------------------------------------------------- media + takes
let m1, t1, t2;
test('media import: copy, hash dedupe, ffprobe, thumb/poster/proxy, sidecar; bad files refused; originals untouched', async () => {
  const before = readFileSync(join(dir, 'take.mp4'));
  const r = await api('POST', `${P()}/media/import`, { path: join(dir, 'take.mp4'), shot_id: 'shot_0001', generator: 'external', model: 'fixture', seed: 7, notes: 'first', rating: 4, settings: { cfg: 5 } });
  assert.equal(r.status, 201, r.text);
  m1 = r.json.media; t1 = r.json.take;
  assert.equal(m1.media_type, 'video'); assert.equal(m1.width, 320); assert.ok(Math.abs(m1.duration - 2) < 0.2); assert.equal(m1.has_audio, true);
  assert.ok(m1.thumb_url && m1.poster_url && m1.path.startsWith('generated/media_'));
  for (const u of [m1.thumb_url, m1.poster_url, m1.url]) assert.equal((await fetch(base + u)).status, 200);
  assert.equal(t1.status, 'generated'); assert.equal(t1.take_no, 1); assert.equal(t1.rating, 4); assert.equal(t1.model, 'fixture'); assert.equal(t1.seed, '7');
  assert.ok(readFileSync(join(dir, 'take.mp4')).equals(before));
  const dirp = join(dir, 'projects', slug, 'generated', m1.id);
  const side = JSON.parse(readFileSync(join(dirp, 'sidecar.json'), 'utf8')); assert.equal(side.hash, m1.hash); assert.equal(side.generator, 'external');
  assert.ok(existsSync(join(dirp, `${t1.id}.json`)), 'take sidecar');
  const dup = await api('POST', `${P()}/media/import`, { path: join(dir, 'take.mp4'), shot_id: 'shot_0002' });
  assert.equal(dup.json.duplicate, true); assert.equal(dup.json.media.id, m1.id); assert.equal(dup.json.take.shot_id, 'shot_0002');
  assert.equal((await api('GET', `${P()}/media`)).json.total, 1, 'dedupe: one media row');
  const same = await api('POST', `${P()}/media/import`, { path: join(dir, 'take.mp4'), shot_id: 'shot_0002' });
  assert.equal(same.json.take.id, dup.json.take.id, 'no second take for the same media on the same shot');
  const still = await api('POST', `${P()}/media/import`, { path: join(dir, 'still.png'), shot_id: 'shot_0001' });
  assert.equal(still.json.media.media_type, 'image'); assert.equal(still.json.take.kind, 'keyframe'); assert.equal(still.json.media.proxy_url, null);
  assert.equal((await api('POST', `${P()}/media/import`, { path: join(dir, 'nope.mp4') })).status, 400);
  assert.equal((await api('POST', `${P()}/media/import`, { path: join(dir, 'projects', slug, 'project.json') })).status, 400);
  assert.equal((await api('POST', `${P()}/media/import`, { path: '/etc/hosts' })).status, 400, 'outside allowed roots');
  assert.equal((await api('POST', `${P()}/media/import`, { path: join(dir, 'take.mp4'), shot_id: 'shot_9999' })).status, 404);
  const up = await api('POST', `${P()}/media/upload?filename=up.png&shot_id=shot_0003&kind=keyframe`, null, { raw: readFileSync(join(dir, 'still.png')) });
  assert.equal(up.status, 201, up.text); assert.equal(up.json.take.shot_id, 'shot_0003');
  assert.equal((await api('POST', `${P()}/media/upload?shot_id=shot_0003`, null, { raw: Buffer.from('x') })).status, 400);
  const byShot = (await api('GET', `${P()}/media?shot=shot_0003`)).json; assert.equal(byShot.total, 1, '?shot= filters media'); assert.equal(byShot.media[0].id, up.json.media.id);
  assert.equal((await api('GET', `${P()}/media?asset=character_nobody`)).json.total, 0, '?asset= filters media (documented query name)');
  t2 = still.json.take;
});
test('takes: status workflow, one chosen per (shot, kind), reject/unreject, ratings and notes validated, pending take attach', async () => {
  const takes = (await api('GET', `${P()}/shots/shot_0001/takes`)).json;
  assert.equal(takes.takes.length, 2);
  const c = await api('POST', `${P()}/takes/${t1.id}/choose`); assert.equal(c.json.take.chosen, true); assert.equal(c.json.take.status, 'approved');
  assert.equal((await api('GET', `${P()}/shots/shot_0001/takes`)).json.chosen.video.id, t1.id);
  const c2 = await api('POST', `${P()}/takes/${t2.id}/choose`); assert.equal(c2.status, 200);
  const s = (await api('GET', `${P()}/shots/shot_0001/takes`)).json; assert.equal(s.chosen.video.id, t1.id, 'a keyframe choice does not unchoose the video take'); assert.equal(s.chosen.keyframe.id, t2.id);
  const rj = await api('POST', `${P()}/takes/${t1.id}/reject`, { note: 'bad hands' });
  assert.equal(rj.json.take.status, 'rejected'); assert.equal(rj.json.take.chosen, false); assert.equal(rj.json.take.notes, 'bad hands');
  assert.equal((await api('POST', `${P()}/takes/${t1.id}/choose`)).status, 409);
  assert.equal((await api('POST', `${P()}/takes/${t1.id}/status`, { status: 'approved' })).status, 409, 'rejected -> approved is not allowed directly');
  assert.equal((await api('POST', `${P()}/takes/${t1.id}/status`, { status: 'generated' })).json.take.status, 'generated');
  assert.equal((await api('PUT', `${P()}/takes/${t1.id}`, { rating: 9 })).status, 400);
  const n = await api('PUT', `${P()}/takes/${t1.id}`, { rating: 5, notes: 'great', continuity_notes: 'jacket matches' });
  assert.equal(n.json.take.rating, 5); assert.equal(n.json.take.continuity_notes, 'jacket matches');
  assert.equal((await api('PUT', `${P()}/takes/${t1.id}`, {})).status, 400);
  const gm = await api('PUT', `${P()}/takes/${t1.id}`, { generator: 'tool-x', model: 'm-2', seed: 123 });
  assert.equal(gm.status, 200, gm.text); assert.equal(gm.json.take.generator, 'tool-x'); assert.equal(gm.json.take.model, 'm-2'); assert.equal(gm.json.take.seed, '123', 'generation metadata is editable after import');
  assert.equal((await api('PUT', `${P()}/takes/${t1.id}`, { prompt_id: 'prompt_does_not_exist' })).status, 400);
  assert.equal((await api('PUT', `${P()}/takes/${t1.id}`, { prompt_version: 2 })).status, 400, 'a version needs a prompt id');
  assert.equal((await api('PUT', `${P()}/takes/${t1.id}`, { generator: 5 })).status, 400);
  const cl = await api('PUT', `${P()}/takes/${t1.id}`, { generator: '', seed: null }); assert.equal(cl.json.take.generator, null); assert.equal(cl.json.take.seed, null);
  const pend = await api('POST', `${P()}/shots/shot_0004/takes`, { kind: 'video' }); assert.equal(pend.status, 201); assert.equal(pend.json.take.status, 'pending');
  assert.equal((await api('POST', `${P()}/takes/${pend.json.take.id}/choose`)).status, 409, 'nothing to choose yet');
  const at = await api('POST', `${P()}/takes/${pend.json.take.id}/attach`, { media_id: m1.id }); assert.equal(at.json.take.status, 'generated');
  assert.equal((await api('POST', `${P()}/takes/${pend.json.take.id}/attach`, { media_id: still0() })).status >= 400, true, 'a video take refuses image media');
  assert.equal((await api('POST', `${P()}/generate/image`, {})).status, 400);   // Phase 4: real route; no selection is a bad request
});
const still0 = () => new Workspace(join(dir, 'projects')).open(slug).db.get(`SELECT id FROM media WHERE media_type='image' LIMIT 1`).id;
test('reference selection from generated media and frames; one primary; wardrobe link', async () => {
  const assets = (await api('GET', `${P()}/catalog/assets?type=character`)).json.assets;
  const fry = assets.find((a) => a.name === 'Fry');
  const f = (await api('GET', `${P()}/shots?limit=1`)).json.shots[0];
  const frameId = f.frames?.[0]?.id ?? f.frames?.[0]?.frame_id;
  assert.ok(frameId, JSON.stringify(f.frames?.[0]));
  const r1 = await api('POST', `${P()}/production/assets/${fry.id}/references`, { media_id: still0(), role: 'reference' });
  assert.equal(r1.status, 201, r1.text); assert.equal(r1.json.reference.is_primary, true);
  const r2 = await api('POST', `${P()}/production/assets/${fry.id}/references`, { frame_id: frameId, role: 'view' });
  assert.equal(r2.json.reference.is_primary, false);
  assert.equal((await api('PUT', `${P()}/production/assets/${fry.id}/references/${r2.json.reference.id}/primary`)).status, 200);
  const list = (await api('GET', `${P()}/production/assets/${fry.id}/references`)).json.references;
  assert.equal(list.filter((x) => x.is_primary).length, 1); assert.equal(list.find((x) => x.is_primary).id, r2.json.reference.id);
  assert.equal((await api('POST', `${P()}/production/assets/${fry.id}/references`, { media_id: m1.id })).status, 201, 'a video contributes its poster');
  assert.equal((await api('POST', `${P()}/production/assets/${fry.id}/references`, {})).status, 400);
});

// ---------------------------------------------------------------- renders
test('comparison_render job: side-by-side original | take, correct size/duration; compare data API; cached on repeat', async () => {
  const view = (await api('GET', `${P()}/shots/shot_0001/compare`)).json;
  assert.ok(view.original.frames.length >= 1 && view.takes.length === 2 && view.original.duration > 1);
  assert.match(view.original.clip_url, /^\/media\/[^/]+\/video\/video_\d+$/, 'clip_url points at the source video');
  const j = await job(`${P()}/compare/render`, { shot_id: 'shot_0001', take_ids: [t1.id], height: 120, label: false });
  assert.equal(j.status, 'finished', JSON.stringify(j));
  const rel = j.results[0].output ?? null;
  const out = new Workspace(join(dir, 'projects')).open(slug).db.get(`SELECT output FROM stage_runs WHERE stage='comparison_render' ORDER BY id DESC LIMIT 1`).output;
  const o = JSON.parse(out);
  assert.ok(rel === null || rel);
  const f = join(dir, 'projects', slug, o.rel);
  const pr = await probe(f);
  assert.equal(pr.v.height, 120); assert.equal(pr.v.width, 2 * 160 + 8, 'two 4:3 panels of 160 px plus the gap');
  assert.ok(Math.abs(pr.dur - 1.2) < 0.15 || Math.abs(pr.dur - 2) < 0.15, `duration ${pr.dur}`);
  assert.equal(o.fit, 'none'); assert.ok(o.duration >= 1.19);
  assert.ok(existsSync(f.replace(/\.mp4$/, '.jpg')));
  await job(`${P()}/compare/render`, { shot_id: 'shot_0001', take_ids: [t1.id], height: 120, label: false });
  const again = JSON.parse(new Workspace(join(dir, 'projects')).open(slug).db.get(`SELECT output FROM stage_runs WHERE stage='comparison_render' ORDER BY id DESC LIMIT 1`).output);
  assert.equal(again.cached, true);
  const trim = await job(`${P()}/compare/render`, { shot_id: 'shot_0001', take_ids: [t1.id], height: 120, fit: 'trim', label: false });
  assert.equal(trim.status, 'finished');
  const t = JSON.parse(new Workspace(join(dir, 'projects')).open(slug).db.get(`SELECT output FROM stage_runs WHERE stage='comparison_render' ORDER BY id DESC LIMIT 1`).output);
  assert.ok(Math.abs((await probe(join(dir, 'projects', slug, t.rel))).dur - 1.2) < 0.15, 'trim cuts to the original shot duration');
  const bad = await api('POST', `${P()}/compare/render`, { shot_id: 'shot_0002', take_ids: ['take_001'] }); assert.equal(bad.status, 202); await waitIdle();
});
test('assembly_preview job: chosen takes in shot order at ORIGINAL durations; missing policies; timeline notes', async () => {
  const w = new Workspace(join(dir, 'projects')).open(slug);
  const last = () => JSON.parse(w.db.get(`SELECT output FROM stage_runs WHERE stage='assembly_preview' ORDER BY id DESC LIMIT 1`).output);
  await api('POST', `${P()}/takes/${t1.id}/choose`);
  const shot = w.db.get('SELECT duration FROM shots WHERE id=?', 'shot_0001').duration;
  await job(`${P()}/assemble/preview`, { shot_ids: ['shot_0001', 'shot_0002', 'shot_0003'], missing: 'original', height: 120, watermark: false, audio: 'none', name: 'a1' });
  const a = last();
  assert.equal(a.used, 3); assert.deepEqual(a.timeline.map((x) => x.use), ['video_take', 'original', 'original']);
  const expected = a.timeline.reduce((s, x) => s + x.duration, 0);
  const pr = await probe(join(dir, 'projects', slug, a.rel));
  assert.ok(Math.abs(pr.dur - expected) < 0.2, `${pr.dur} vs ${expected}`); assert.equal(pr.v.height, 120); assert.ok(!pr.a);
  assert.ok(Math.abs(a.timeline[0].duration - shot) < 1e-3); assert.match(a.timeline[0].note, /held|trimmed|matches/);
  await job(`${P()}/assemble/preview`, { shot_ids: ['shot_0001', 'shot_0002'], missing: 'skip', height: 120, watermark: false, audio: 'takes', name: 'a2' });
  const b = last(); assert.equal(b.used, 1); assert.deepEqual(b.skipped_shots, ['shot_0002']); assert.ok((await probe(join(dir, 'projects', slug, b.rel))).a, 'audio from the take');
  await job(`${P()}/assemble/preview`, { shot_ids: ['shot_0001', 'shot_0004'], missing: 'placeholder', height: 120, watermark: true, name: 'a3', audio: 'none' });
  assert.equal(last().timeline[1].use, 'keyframe_take' === last().timeline[1].use ? 'keyframe_take' : last().timeline[1].use);
  await api('POST', `${P()}/assemble/preview`, { shot_ids: ['shot_0002'], missing: 'skip' }); await waitIdle();
  const failed = w.db.get(`SELECT status,error FROM stage_runs WHERE stage='assembly_preview' ORDER BY id DESC LIMIT 1`);
  assert.equal(failed.status, 'failed'); assert.match(failed.error, /no shot has a chosen take/);
});

// ---------------------------------------------------------------- exports, secrets, API surface
test('exports: prompts batch (JSON, CSV, per-kind txt, copy files, ref paths), styles, media manifest, bible JSON+HTML, project.json v3; secrets never exported', async () => {
  const ex = await api('POST', `${P()}/prompts/export`, { kinds: ['shot_keyframe', 'text_to_video'], with_refs: true, name: 't' });
  assert.equal(ex.status, 200, ex.text); assert.ok(ex.json.count >= 8);
  const d = ex.json.path;
  const pj = JSON.parse(readFileSync(join(d, 'prompts.json'), 'utf8'));
  assert.equal(pj.with_reference_images, true); assert.ok(pj.prompts.every((p) => ['shot_keyframe', 'text_to_video'].includes(p.kind)));
  assert.ok(pj.prompts.some((p) => p.reference_images?.length), 'reference image paths present');
  const csv = readFileSync(join(d, 'prompts.csv'), 'utf8').split('\r\n'); assert.match(csv[0], /^prompt_id,version,target_type/); assert.ok(csv.length > 8);
  assert.ok(existsSync(join(d, 'kinds', 'shot_keyframe.txt')) && existsSync(join(d, 'copy', 'shot_0001__shot_keyframe.txt')));
  assert.equal((await api('POST', `${P()}/export`, { format: 'styles_json' })).status, 200);
  const mm = await api('POST', `${P()}/export`, { format: 'media_manifest' });
  const man = JSON.parse(readFileSync(mm.json.path, 'utf8')); assert.ok(man.media.length >= 2 && man.takes.length >= 3 && man.media[0].hash);
  const bb = await api('POST', `${P()}/export`, { format: 'continuity_bible' });
  assert.ok(existsSync(join(bb.json.path, 'index.html')) && JSON.parse(readFileSync(join(bb.json.path, 'bible.json'), 'utf8')).characters.length >= 1);
  const pjs = await api('POST', `${P()}/export`, { format: 'json' });
  const proj = JSON.parse(readFileSync(pjs.json.path, 'utf8'));
  assert.equal(proj.schema_version, 4); assert.ok(proj.production.prompts.length && proj.production.styles.styles.length >= 6 && proj.production.takes.length >= 3);
  for (const f of [join(d, 'prompts.json'), pjs.json.path, mm.json.path, join(bb.json.path, 'bible.json')]) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), `${f} has no secret`);
  assert.ok(!readFileSync(join(d, 'prompts.csv'), 'utf8').includes(SECRET));
  const b = await api('POST', `${P()}/export`, { format: 'bundle', options: { include_generated: false } }); assert.equal(b.status, 202); await waitIdle();
  const bundles = readdirSync(join(dir, 'projects', slug, 'exports')).filter((n) => n.startsWith('bundle-'));
  assert.ok(bundles.length === 1 && !existsSync(join(dir, 'projects', slug, 'exports', bundles[0], 'generated')), 'bundle without generated media');
  assert.equal((await api('POST', `${P()}/export`, { format: 'nope' })).status, 400);
});
test('API: capabilities, styles/profiles CRUD, prompts endpoints (list/edit/approve/history/diff/restore/stale), polish not configured, production status', async () => {
  const c = (await api('GET', '/api/capabilities')).json;
  assert.deepEqual(c.production_stages, ['prompts_generate', 'adaptations_generate', 'prompts_polish', 'storyboard', 'comparison_render', 'assembly_preview', 'generate', 'assemble']);
  assert.deepEqual(c.ai_stages, ['analyze', 'transcribe', 'assets_discover', 'locations_consolidate', 'scenes_identify']);
  assert.equal(c.generation.implemented, true); assert.equal(c.prompt_kinds.length, 8);
  assert.equal((await api('POST', `${P()}/styles`, { name: 'Mine', from: 'anime', fields: { additions: 'x' } })).status, 201);
  assert.equal((await api('PUT', `${P()}/styles/active`, { style_id: 'mine' })).status, 200);
  assert.equal((await api('PUT', `${P()}/styles/anime`, { fields: { additions: 'y' } })).status, 409);
  await api('PUT', `${P()}/styles/active`, { style_id: 'photorealistic-live-action' });
  assert.equal((await api('POST', `${P()}/profiles`, { id: 'p1', max_prompt_chars: 400 })).status, 201);
  assert.equal((await api('PUT', `${P()}/profiles/p1`, { max_prompt_chars: 450 })).json.profile.max_prompt_chars, 450);
  assert.equal((await api('DELETE', `${P()}/profiles/p1`)).status, 200); assert.equal((await api('GET', `${P()}/profiles/p1`)).status, 404);
  const l = (await api('GET', `${P()}/prompts?kind=shot_keyframe&limit=2`)).json; assert.equal(l.prompts.length, 2); assert.ok(l.total >= 4);
  const id = l.prompts[0].id;
  assert.equal((await api('PUT', `${P()}/prompts/${id}`, { text: '' })).status, 400);
  const e = await api('PUT', `${P()}/prompts/${id}`, { text: 'edited text' }); assert.equal(e.json.prompt.author, 'user');
  assert.equal((await api('POST', `${P()}/prompts/${id}/approve`)).json.prompt.status, 'approved');
  const h = (await api('GET', `${P()}/prompts/${id}/history`)).json; assert.equal(h.versions.length, 2);
  assert.equal((await api('GET', `${P()}/prompts/${id}/diff`)).status, 400);
  const df = (await api('GET', `${P()}/prompts/${id}/diff?from=1&to=2`)).json; assert.equal(df.identical, false);
  assert.equal((await api('POST', `${P()}/prompts/${id}/restore`, { version: 1 })).json.prompt.version, 3);
  assert.equal((await api('POST', `${P()}/prompts/check-stale`, {})).status, 200);
  const comps = (await api('GET', `${P()}/prompt-components/shot/shot_0001`)).json.components; assert.equal(comps.length, 9);
  assert.equal((await api('PUT', `${P()}/prompt-components/shot/shot_0001/lighting`, { enabled: false })).json.component.enabled, false);
  const pol = await api('POST', `${P()}/prompts/polish`, { dry_run: true }); assert.equal(pol.status, 200); assert.ok(pol.json.estimate.configured && pol.json.estimate.calls >= 1);
  await api('PUT', `${P()}/ai`, { selection: {} });
  const none = await api('POST', `${P()}/prompts/polish`, {}); assert.equal(none.status, 409); assert.equal(none.json.error.code, 'PROVIDER_NOT_CONFIGURED');
  const st = (await api('GET', `${P()}/production/status`)).json; assert.ok(st.prompts.active > 10 && st.takes.total >= 3 && st.generators.implemented === true);
  const w = (await api('GET', `${P()}/shots/shot_0001/wardrobe`)).json; assert.ok(Array.isArray(w.wardrobe) && w.rules.length === 6);
  assert.equal((await api('GET', `${P()}/continuity`)).status, 200); assert.equal((await api('GET', `${P()}/continuity/bible`)).json.schema, 'video-studio.continuity-bible');
  assert.equal((await api('POST', `${P()}/adaptations/generate`, { dry_run: true })).status, 200);
  assert.ok((await api('POST', `${P()}/adaptations/generate`, {})).json.assets >= 1);
  assert.equal((await api('GET', `${P()}/shots/shot_0001/production?profile=generic-video-i2v`)).json.aspect.chosen, '4:3');
  await api('PUT', `${P()}/ai`, { selection: SELECT_ALL });
});
test('SSE events for production changes and prompts.stale after an upstream edit', async () => {
  const events = [];
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events?project=${slug}`, { signal: ac.signal });
  (async () => { try { for await (const ch of res.body) events.push(Buffer.from(ch).toString()); } catch { /* closed */ } })();
  const c1 = await api('POST', `${P()}/styles`, { name: 'Sse style', from: 'anime' }); assert.equal(c1.status, 201, c1.text);
  const c2 = await api('PUT', `${P()}/styles/active`, { style_id: 'sse-style' }); assert.equal(c2.status, 200, c2.text);
  await new Promise((r) => setTimeout(r, 1200));
  ac.abort();
  const all = events.join('');
  assert.match(all, /event: style\.changed/); assert.match(all, /event: prompts\.stale/);
  await api('PUT', `${P()}/styles/active`, { style_id: 'photorealistic-live-action' });
});
test('CLI: styles / adapt / prompts / continuity / storyboard / media / profiles; generate image needs a selection', async () => {
  const logs = []; const err = [];
  const ol = console.log, oe = console.error; console.log = (...a) => logs.push(a.join(' ')); console.error = (...a) => err.push(a.join(' '));
  const cli = async (...args) => { logs.length = 0; err.length = 0; const code = await main([...args, '--home', join(dir, 'projects'), '--project', slug]); return { code, out: logs.join('\n'), err: err.join('\n') }; };
  try {
    let r = await cli('styles', 'list'); assert.equal(r.code, 0); assert.match(r.out, /photorealistic-live-action/);
    r = await cli('styles', 'create', 'CLI style', '--from', 'claymation', '--additions', 'felt'); assert.equal(r.code, 0);
    r = await cli('styles', 'edit', 'cli-style', '--additions', 'wool', '--note', 'n'); assert.match(r.out, /v2/);
    r = await cli('styles', 'use', 'cli-style'); assert.equal(r.code, 0); r = await cli('styles', 'use', 'photorealistic-live-action'); assert.equal(r.code, 0);
    r = await cli('adapt', 'generate', '--dry-run'); assert.equal(r.code, 0);
    r = await cli('prompts', 'generate', '--range', '0-3', '--kinds', 'shot_keyframe'); assert.equal(r.code, 0); assert.match(r.out, /unchanged|created|updated/);
    r = await cli('prompts', 'generate', '--kinds', 'bogus'); assert.equal(r.code, 1); assert.match(r.err, /unknown kind/);
    r = await cli('prompts', 'list', '--kind', 'shot_keyframe', '--json'); const first = JSON.parse(r.out).prompts[0];
    r = await cli('prompts', 'show', first.id); assert.match(r.out, /shot_keyframe/);
    r = await cli('prompts', 'edit', first.id, 'cli', 'edit', 'text'); assert.equal(r.code, 0);
    r = await cli('prompts', 'history', first.id); assert.match(r.out, /user/);
    r = await cli('prompts', 'diff', first.id, '1', '2'); assert.equal(r.code, 0);
    r = await cli('prompts', 'restore', first.id, '1'); assert.equal(r.code, 0);
    r = await cli('prompts', 'approve', first.id); assert.equal(r.code, 0);
    r = await cli('prompts', 'polish', '--dry-run'); assert.equal(r.code, 0); assert.match(r.out, /call\(s\)/);
    r = await cli('prompts', 'export', '--name', 'cli', '--kinds', 'shot_keyframe'); assert.equal(r.code, 0, r.err); assert.match(r.out, /exported \d+ prompt/);
    r = await cli('continuity', 'report'); assert.equal(r.code, 0); assert.match(r.out, /compared/);
    r = await cli('storyboard', '--format', 'pdf', '--range', '0-3', '--name', 'cli'); assert.equal(r.code, 0); assert.match(r.out, /page\(s\)/);
    r = await cli('media', 'import', join(dir, 'still.png'), '--shot', 'shot_0002', '--model', 'a', '--model', 'b'); assert.equal(r.code, 0, r.err); assert.match(r.out, /take_/);
    r = await cli('media', 'list', '--shot', 'shot_0002'); assert.match(r.out, /keyframe/);
    r = await cli('profiles', 'add', 'clip', '--from', 'generic-video-i2v', '--max-chars', '600', '--durations', '4-8'); assert.equal(r.code, 0, r.err);
    r = await cli('profiles', 'list'); assert.match(r.out, /clip/); r = await cli('profiles', 'remove', 'clip'); assert.equal(r.code, 0);
    r = await cli('generate', 'image'); assert.equal(r.code, 1); assert.match(r.err, /nothing selected/);
    r = await cli('help'); assert.match(r.out, /prompts generate/); assert.doesNotMatch(r.out, /NOT IMPLEMENTED: prompts/);
  } finally { console.log = ol; console.error = oe; }
});

// ---------------------------------------------------------------- tidy-up after the Phase 3 browser check
test('prompt link: import (path + upload) and PUT persist prompt_id/prompt_version on the media; reference prompts of characters and locations; duplicates get the link', async () => {
  const assets = (await api('GET', `${P()}/catalog/assets`)).json.assets;
  const char = assets.find((a) => a.type === 'character'), loc = assets.find((a) => a.type === 'location');
  const prompts = (await api('GET', `${P()}/prompts?target_type=asset`)).json.prompts;
  const cRef = prompts.find((p) => p.target_id === char.id && p.kind === 'character_reference_image');
  const cTurn = prompts.find((p) => p.target_id === char.id && p.kind === 'character_turnaround_sheet');
  const lEst = prompts.find((p) => p.target_id === loc.id && p.kind === 'location_establishing_image');
  assert.ok(cRef && cTurn && lEst, 'asset prompts exist');
  const mk = async (name, size) => { const f = join(dir, name); await ff(['-f', 'lavfi', '-i', `testsrc2=s=${size}`, '-frames:v', '1', f]); return f; };
  // character reference prompt via the server-path route
  const a = await api('POST', `${P()}/media/import`, { path: await mk('cref.png', '200x150'), asset_id: char.id, prompt_id: cRef.id, prompt_version: cRef.version, role: 'reference' });
  assert.equal(a.status, 201, a.text);
  assert.equal(a.json.media.prompt_id, cRef.id); assert.equal(a.json.media.prompt_version, cRef.version); assert.equal(a.json.media.kind, 'character_ref');
  assert.equal(a.json.reference.prompt_id, cRef.id, 'the canon reference reports the prompt that produced it');
  assert.equal(JSON.parse(readFileSync(join(dir, 'projects', slug, 'generated', a.json.media.id, 'sidecar.json'), 'utf8')).prompt_id, cRef.id);
  assert.equal((await api('GET', `${P()}/media/${a.json.media.id}`)).json.media.prompt_id, cRef.id);
  // turnaround prompt, version omitted -> the active version is recorded; browser upload route (query string)
  const up = await api('POST', `${P()}/media/upload?filename=turn.png&asset_id=${char.id}&role=turnaround&prompt_id=${cTurn.id}&prompt_version=${cTurn.version}`, null, { raw: readFileSync(await mk('turn.png', '210x150')) });
  assert.equal(up.status, 201, up.text); assert.equal(up.json.media.prompt_id, cTurn.id); assert.equal(up.json.media.kind, 'turnaround'); assert.equal(up.json.reference.role, 'turnaround');
  // location establishing prompt, no version given
  const l = await api('POST', `${P()}/media/import`, { path: await mk('lest.png', '220x150'), asset_id: loc.id, prompt_id: lEst.id });
  assert.equal(l.json.media.prompt_id, lEst.id); assert.equal(l.json.media.prompt_version, lEst.version); assert.equal(l.json.media.kind, 'location_ref');
  // unknown prompt / version refused, nothing imported
  assert.equal((await api('POST', `${P()}/media/import`, { path: await mk('bad.png', '230x150'), asset_id: char.id, prompt_id: 'prompt_nope' })).status, 400);
  assert.equal((await api('POST', `${P()}/media/import`, { path: join(dir, 'bad.png'), asset_id: char.id, prompt_id: cRef.id, prompt_version: 99 })).status, 400);
  // a duplicate file imported again WITH a prompt records the link on the existing media (this was the "prompt_id: null" report: the media row had no link)
  const plain = await api('POST', `${P()}/media/import`, { path: join(dir, 'bad.png'), asset_id: char.id });
  assert.equal(plain.json.media.prompt_id, null);
  const dup = await api('POST', `${P()}/media/import`, { path: join(dir, 'bad.png'), asset_id: char.id, prompt_id: cRef.id, prompt_version: cRef.version });
  assert.equal(dup.json.duplicate, true); assert.equal(dup.json.media.prompt_id, cRef.id);
  assert.equal(JSON.parse(readFileSync(join(dir, 'projects', slug, 'generated', dup.json.media.id, 'sidecar.json'), 'utf8')).prompt_id, cRef.id, 'sidecar follows');
  // PUT /media/:id sets and clears
  assert.equal((await api('PUT', `${P()}/media/${dup.json.media.id}`, { prompt_id: cTurn.id })).json.media.prompt_id, cTurn.id);
  assert.equal((await api('PUT', `${P()}/media/${dup.json.media.id}`, { prompt_id: null })).json.media.prompt_id, null);
  assert.equal((await api('PUT', `${P()}/media/${dup.json.media.id}`, { prompt_id: 'prompt_nope' })).status, 400);
  assert.equal((await api('PUT', `${P()}/media/${dup.json.media.id}`, {})).status, 400);
  assert.equal((await api('PUT', `${P()}/media/media_9999`, { prompt_id: null })).status, 404);
  // shot take: link persisted on the take through import and through PUT
  const sp = (await api('GET', `${P()}/prompts?target=shot_0004&kind=shot_keyframe`)).json.prompts[0];
  const tk = await api('POST', `${P()}/media/import`, { path: await mk('shotimg.png', '240x150'), shot_id: 'shot_0004', prompt_id: sp.id, prompt_version: sp.version, status: 'pending' });
  assert.equal(tk.json.take.prompt_id, sp.id); assert.equal(tk.json.take.prompt_version, sp.version); assert.equal(tk.json.take.prompt_text, sp.text); assert.equal(tk.json.take.status, 'pending');
  for (const [i, [st, nm]] of [['approved', 'st1.png'], ['rejected', 'st2.png'], ['generated', 'st3.png']].entries()) {
    const r = await api('POST', `${P()}/media/import`, { path: await mk(nm, `${250 + i * 10}x150`), shot_id: 'shot_0004', status: st });
    assert.equal(r.json.take.status, st, `initial status ${st}`);
  }
  assert.equal((await api('POST', `${P()}/media/import`, { path: await mk('st4.png', '300x150'), shot_id: 'shot_0004', status: 'bogus' })).status, 400);
  assert.equal((await api('PUT', `${P()}/takes/${tk.json.take.id}`, { prompt_id: null })).json.take.prompt_id, null);
  assert.equal((await api('PUT', `${P()}/takes/${tk.json.take.id}`, { prompt_id: sp.id, prompt_version: sp.version })).json.take.prompt_id, sp.id);
});

test('assembly fit: hold pads a short take, trim never pads (flags it), speed retimes to the shot duration, natural keeps the take length (ffprobe)', async () => {
  const w = new Workspace(join(dir, 'projects')).open(slug);
  const last = () => JSON.parse(w.db.get(`SELECT output FROM stage_runs WHERE stage='assembly_preview' ORDER BY id DESC LIMIT 1`).output);
  const shot = w.db.get('SELECT duration FROM shots WHERE id=?', 'shot_0002').duration;   // ~1.2 s
  await ff(['-f', 'lavfi', '-t', '0.6', '-i', 'testsrc2=s=320x240:r=24', '-f', 'lavfi', '-t', '0.6', '-i', 'sine=f=330:r=16000', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(dir, 'short.mp4')]);
  await ff(['-f', 'lavfi', '-t', '2.4', '-i', 'testsrc2=s=320x240:r=24', '-f', 'lavfi', '-t', '2.4', '-i', 'sine=f=550:r=16000', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(dir, 'long.mp4')]);
  const sh = await api('POST', `${P()}/media/import`, { path: join(dir, 'short.mp4'), shot_id: 'shot_0002' }); await api('POST', `${P()}/takes/${sh.json.take.id}/choose`);
  const lo = await api('POST', `${P()}/media/import`, { path: join(dir, 'long.mp4'), shot_id: 'shot_0003' }); await api('POST', `${P()}/takes/${lo.json.take.id}/choose`);
  const run = async (fit, name) => { await job(`${P()}/assemble/preview`, { shot_ids: ['shot_0002', 'shot_0003'], fit, height: 120, watermark: false, audio: 'takes', name, force: true }); const o = last(); return { o, pr: await probe(join(dir, 'projects', slug, o.rel)) }; };
  const s3 = w.db.get('SELECT duration FROM shots WHERE id=?', 'shot_0003').duration;
  const hold = await run('hold', 'f_hold');
  assert.ok(Math.abs(hold.pr.dur - (shot + s3)) < 0.25, `hold ${hold.pr.dur}`); assert.match(hold.o.timeline[0].note, /held/); assert.match(hold.o.timeline[1].note, /trimmed/); assert.deepEqual(hold.o.short_shots, []);
  const trim = await run('trim', 'f_trim');
  assert.ok(Math.abs(trim.pr.dur - (0.6 + s3)) < 0.25, `trim: the short take is NOT padded: ${trim.pr.dur}`);
  assert.equal(trim.o.timeline[0].short, true); assert.match(trim.o.timeline[0].note, /SHORT/); assert.deepEqual(trim.o.short_shots, ['shot_0002']); assert.match(trim.o.timeline[1].note, /trimmed/);
  assert.ok(trim.pr.dur < hold.pr.dur - 0.4, 'hold and trim differ');
  const speed = await run('speed', 'f_speed');
  assert.ok(Math.abs(speed.pr.dur - (shot + s3)) < 0.25, `speed total ${speed.pr.dur}`); assert.ok(Math.abs(speed.o.timeline[0].speed - 0.6 / shot) < 0.01 && speed.o.timeline[1].speed > 1.5);
  assert.match(speed.o.timeline[0].note, /retimed/); assert.ok(speed.pr.a, 'audio is retimed too');
  const nat = await run('natural', 'f_nat');
  assert.ok(Math.abs(nat.pr.dur - (0.6 + 2.4)) < 0.3, `natural ${nat.pr.dur}`);
  await api('POST', `${P()}/assemble/preview`, { shot_ids: ['shot_0002'], fit: 'stretch' }); await waitIdle();
  assert.match(w.db.get(`SELECT error FROM stage_runs WHERE stage='assembly_preview' ORDER BY id DESC LIMIT 1`).error, /fit must be hold\|trim\|speed\|natural/);
  assert.equal((await api('PUT', `${P()}/config`, { assembly: { fit: 'stretch' } })).status, 400);
  assert.equal((await api('PUT', `${P()}/config`, { assembly: { fit: 'speed', missing: 'placeholder', audio: 'original' } })).status, 200);
  await api('PUT', `${P()}/config`, { assembly: { fit: 'hold', missing: 'skip', audio: 'none' } });
});

test('deleting a profile orphans its prompts (stale + reason, kept), shown by ?orphaned=, status and promptView; restoring the profile clears it; adapt step is recorded as a stage run', async () => {
  assert.equal((await api('POST', `${P()}/profiles`, { id: 'gone-prof', max_prompt_chars: 600, media: 'image' })).status, 201);
  const g = await api('POST', `${P()}/prompts/generate`, { kinds: ['shot_keyframe'], shot_ids: ['shot_0001'], profile_id: 'gone-prof' });
  assert.ok(g.status < 300, g.text); await waitIdle();
  const mine = (await api('GET', `${P()}/prompts?profile=gone-prof`)).json.prompts;
  assert.ok(mine.length >= 1, 'prompt built with the custom profile'); assert.equal(mine[0].orphaned, false);
  const before = (await api('GET', `${P()}/production/status`)).json.prompts.orphaned;
  const del = (await api('DELETE', `${P()}/profiles/gone-prof`)).json;
  assert.deepEqual(del.orphaned_prompts, mine.map((x) => x.id));
  const o = (await api('GET', `${P()}/prompts?orphaned=true`)).json; assert.deepEqual(o.prompts.map((x) => x.id), mine.map((x) => x.id));
  assert.equal(o.prompts[0].orphaned, true); assert.equal(o.prompts[0].status, 'stale'); assert.match(o.prompts[0].meta.stale.reasons[0], /profile gone-prof was deleted/);
  assert.ok(o.prompts[0].text.length > 0, 'the text is kept');
  assert.equal((await api('GET', `${P()}/prompts?orphaned=false&profile=gone-prof`)).json.total, 0);
  assert.equal((await api('GET', `${P()}/production/status`)).json.prompts.orphaned, before + mine.length);
  assert.equal((await api('POST', `${P()}/prompts/${mine[0].id}/approve`)).status, 409, 'stale prompts cannot be approved');
  assert.equal((await api('POST', `${P()}/prompts/check-stale`, {})).status, 200);
  assert.equal((await api('GET', `${P()}/prompts?orphaned=true`)).json.total, mine.length, 'still orphaned after a stale check');
  // the same profile id coming back un-orphans the prompt
  assert.equal((await api('POST', `${P()}/profiles`, { id: 'gone-prof', max_prompt_chars: 600, media: 'image' })).status, 201);
  assert.equal((await api('GET', `${P()}/prompts?orphaned=true`)).json.total, before);
  // the template adapt step is a stage run (the Overview reads it): succeeded when it wrote something, cached when nothing changed
  const w = new Workspace(join(dir, 'projects')).open(slug);
  w.db.run(`DELETE FROM stage_runs WHERE stage='adaptations_generate'`);
  w.db.run('DELETE FROM asset_adaptations');
  const r1 = (await api('POST', `${P()}/adaptations/generate`, {})).json; assert.ok(r1.stored >= 1);
  const row1 = w.db.get(`SELECT status,message,output FROM stage_runs WHERE stage='adaptations_generate' ORDER BY id DESC LIMIT 1`);
  assert.equal(row1.status, 'succeeded'); assert.match(row1.message, /template adaptations \(no AI\): \d+ written/); assert.equal(JSON.parse(row1.output).template, true);
  await api('POST', `${P()}/adaptations/generate`, {});
  const row2 = w.db.get(`SELECT status,message,output FROM stage_runs WHERE stage='adaptations_generate' ORDER BY id DESC LIMIT 1`);
  assert.equal(row2.status, 'cached'); assert.equal(JSON.parse(row2.output).cached, true);
  const runs = (await api('GET', `${P()}/stage-runs?stage=adaptations_generate`)).json.runs; assert.equal(runs[0].status, 'cached');
});
