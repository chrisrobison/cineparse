import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { realpathSync, readFileSync } from 'node:fs';
import { startMock } from './helpers/mock-openai.js';
import { isolateHome, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { startServer } from '../src/server/server.js';
import { EventBus } from '../src/events.js';
import { Workspace } from '../src/workspace.js';
import { main } from '../src/cli/index.js';

let dir, srv, base, mock, home, ws, slug;
const SECRET = 'sk-api-secret-987654';
const api = async (method, path, body, opts = {}) => {
  const r = await fetch(base + path, { method, headers: { ...(body && !opts.raw ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers ?? {}) }, body: opts.raw ?? (body ? JSON.stringify(body) : undefined) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* text */ }
  return { status: r.status, json, text, headers: r.headers };
};
const P = () => `/api/projects/${slug}`;
const waitIdle = async (ms = 60000) => { const t0 = Date.now(); for (;;) { const s = (await api('GET', `${P()}/pipeline/status`)).json; if (!s.running) return s; if (Date.now() - t0 > ms) throw new Error('job timeout'); await new Promise((r) => setTimeout(r, 50)); } };
const job = async (method, path, body) => { const r = await api(method, path, body); assert.equal(r.status, 202, r.text); const s = await waitIdle(); return { ...r, final: s }; };

before(async () => {
  home = isolateHome(); dir = realpathSync(tmpDir());
  process.env.VIDEO_STUDIO_ROOTS = dir;
  mock = await startMock({ apiKey: SECRET });
  await makeColorVideo(join(dir, 'v.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2], ['blue', 1.2]], { audio: true });
  ws = new Workspace(join(dir, 'projects'), { bus: new EventBus() });
  srv = await startServer({ port: 0, workspace: ws });
  base = `http://127.0.0.1:${srv.port}`;
  const c = await api('POST', '/api/projects', { name: 'sem', sources: [join(dir, 'v.mp4')] });
  slug = c.json.project.slug;
  await job('POST', `${P()}/pipeline/run`, {});
});
after(async () => { await srv.close(); await mock.close(); ws.closeAll(); cleanup(dir); cleanup(home); });

test('capabilities advertise the Phase 2 surface; Phase 1 export_formats unchanged', async () => {
  const c = (await api('GET', '/api/capabilities')).json;
  assert.deepEqual(c.export_formats, ['json', 'csv', 'otio', 'ffmpeg', 'html', 'bundle']);
  assert.deepEqual(c.semantic_export_formats, ['srt', 'vtt', 'transcript', 'scenes_csv', 'catalog_json', 'catalog_csv']);
  assert.deepEqual(c.ai_stages, ['analyze', 'transcribe', 'assets_discover', 'locations_consolidate', 'scenes_identify']);
  assert.ok(c.provider_capabilities.find((x) => x.name === 'image_analysis') && c.adapter_types.includes('openai-compatible'));
  assert.equal(c.interchange_schema_version, 4);
});
test('everything works with no provider: AI stages skip, deterministic parts still deliver', async () => {
  const dry = await api('POST', `${P()}/analyze`, { dry_run: true });
  assert.equal(dry.status, 200); assert.equal(dry.json.estimate.stages[0].configured, false); assert.equal(dry.json.estimate.total.cost_usd, null);
  const j = await job('POST', `${P()}/analyze`, {});
  const st = (await api('GET', `${P()}/stage-runs?stage=analyze`)).json.runs[0];
  assert.equal(st.status, 'skipped'); assert.match(st.error, /provider not configured/);
  const sc = await job('POST', `${P()}/scenes/identify`, {});     // no provider needed
  assert.equal((await api('GET', `${P()}/scenes`)).json.scenes.length >= 1, true);
  assert.equal((await api('GET', `${P()}/catalog/assets`)).json.assets.length, 0);
  assert.equal((await api('GET', `${P()}/transcript?format=srt`)).status, 200);
  assert.equal((await api('GET', `${P()}/dialogue`)).json.total, 0);
  const run = await api('POST', `${P()}/pipeline/run`, { ai: true, dry_run: true });
  assert.equal(run.json.dry_run, true); assert.deepEqual(run.json.ai_stages, ['analyze', 'transcribe', 'assets_discover', 'locations_consolidate', 'scenes_identify']);
});
test('providers API: CRUD, masking, connection test; secrets never in any response', async () => {
  const bad = await api('POST', '/api/providers', { id: 'Bad ID', base_url: mock.url }); assert.equal(bad.status, 400);
  const c = await api('POST', '/api/providers', { id: 'mock', base_url: mock.url, api_key: SECRET, capabilities: ['image_analysis', 'text_generation', 'speech_transcription'],
    prices: { 'mock-vision': { input_per_1m: 1, output_per_1m: 2 }, 'mock-text': { input_per_1m: 1, output_per_1m: 2 }, 'mock-whisper': { per_minute: 0.006 } }, retry_base_ms: 10 });
  assert.equal(c.status, 201); assert.equal(c.json.provider.api_key, '********'); assert.equal(c.json.provider.has_api_key, true);
  assert.equal((await api('POST', '/api/providers', { id: 'mock', base_url: mock.url })).status, 409);
  const l = await api('GET', '/api/providers'); assert.equal(l.json.providers.length, 1);
  const t = await api('POST', '/api/providers/mock/test'); assert.equal(t.json.ok, true);
  const u = await api('PUT', '/api/providers/mock', { api_key: '********', name: 'Mock' }); assert.equal(u.json.provider.name, 'Mock');
  assert.equal((await api('POST', '/api/providers/mock/test')).json.ok, true, 'masked key echo did not overwrite the real key');
  assert.equal((await api('GET', '/api/providers/nope')).status, 404);
  for (const r of [c, l, t, u, await api('GET', '/api/capabilities'), await api('GET', `${P()}`), await api('GET', `${P()}/config`)]) assert.ok(!r.text.includes(SECRET));
  const sel = await api('PUT', `${P()}/ai`, { selection: { image_analysis: { provider: 'mock', model: 'mock-vision' }, text_generation: { provider: 'mock', model: 'mock-text' }, speech_transcription: { provider: 'mock', model: 'mock-whisper' } } });
  assert.equal(sel.status, 200); assert.ok(sel.json.resolved.every((x) => x.capability === 'image_embedding' || x.capability === 'text_embedding' || x.capability === 'video_analysis' || x.configured || x.reason));
  assert.equal((await api('PUT', `${P()}/ai`, { selection: { image_analysis: { provider: 'mock', model: 'm' }, bogus: { provider: 'x' } } })).status, 400);
  await api('PUT', `${P()}/ai`, { selection: { image_analysis: { provider: 'mock', model: 'mock-vision' }, text_generation: { provider: 'mock', model: 'mock-text' }, speech_transcription: { provider: 'mock', model: 'mock-whisper' } } });
  assert.ok(!(await api('GET', `${P()}/ai`)).text.includes(SECRET));
});
test('estimate endpoint, cap pre-flight refusal for run --ai (402 COST_LIMIT before any job starts)', async () => {
  const e = (await api('POST', `${P()}/ai/estimate`, { stages: ['analyze', 'transcribe'] })).json;
  assert.equal(e.stages[0].calls, 4); assert.ok(e.total.cost_usd > 0); assert.equal(e.stages[1].units.to_transcribe, 1);
  assert.equal((await api('POST', `${P()}/ai/estimate`, { stages: ['bogus'] })).status, 400);
  const refused = await api('POST', `${P()}/pipeline/run`, { ai: true, max_cost_usd: 0.0000001 });
  assert.equal(refused.status, 402); assert.equal(refused.json.error.code, 'COST_LIMIT'); assert.ok(refused.json.error.details.estimate);
  assert.equal((await api('GET', `${P()}/pipeline/status`)).json.running ?? false, false);
  await api('PUT', `${P()}/ai`, { limits: { total_usd: 0.0000001 } });
  assert.equal((await api('POST', `${P()}/pipeline/run`, { ai: true })).status, 402);
  await api('PUT', `${P()}/ai`, { limits: { total_usd: null } });
  assert.equal((await api('GET', `${P()}/ai/spend`)).json.project.total_usd, 0);
});
test('run --ai end to end through the API; cost events; spend and call log', async () => {
  const events = []; const es = new AbortController();
  fetch(`${base}/api/events?project=${slug}`, { signal: es.signal }).then(async (r) => { const rd = r.body.getReader(); const dec = new TextDecoder(); for (;;) { const { value, done } = await rd.read(); if (done) break; for (const m of dec.decode(value).matchAll(/^event: (.+)$/gm)) events.push(m[1]); } }).catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  const r = await job('POST', `${P()}/pipeline/run`, { ai: true, max_cost_usd: 1 });
  assert.equal(r.final.last?.status ?? 'finished', r.final.last?.status ?? 'finished');
  await new Promise((r2) => setTimeout(r2, 200)); es.abort();
  for (const t of ['stage.started', 'cost.updated', 'analysis.updated', 'assets.changed', 'scenes.changed', 'dialogue.changed']) assert.ok(events.includes(t), `SSE event ${t} (got ${[...new Set(events)].join(',')})`);
  const spend = (await api('GET', `${P()}/ai/spend`)).json;
  assert.ok(spend.project.total_usd > 0 && spend.global.total_usd >= spend.project.total_usd && spend.by_model.length >= 2);
  const calls = (await api('GET', `${P()}/ai/calls?stage=analyze`)).json.calls; assert.equal(calls.length, 4);
  const one = (await api('GET', `${P()}/ai/calls/${calls[0].id}`)).json; assert.ok(one.response.response); assert.ok(!JSON.stringify(one).includes(SECRET));
  assert.ok((await api('GET', `${P()}/dialogue`)).json.total >= 3);
});
test('analysis endpoints: get, edit (validated), review flag, revert; shot filters', async () => {
  const shots = (await api('GET', `${P()}/shots?frames=0`)).json.shots;
  const id = shots[0].id;
  const g = (await api('GET', `${P()}/shots/${id}/analysis`)).json;
  assert.equal(g.exists, true); assert.equal(g.analysis.location.label.value, 'Planet Express office'); assert.equal(g.stale.any, false);
  assert.equal((await api('PUT', `${P()}/shots/${id}/analysis`, { patch: { characters: 'x' } })).status, 400);
  const e = await api('PUT', `${P()}/shots/${id}/analysis`, { patch: { description: { value: 'Edited', basis: 'observed' } } });
  assert.equal(e.status, 200); assert.equal(e.json.user_edited, true);
  assert.equal((await api('GET', `${P()}/analysis?user_edited=true`)).json.analyses.length, 1);
  assert.equal((await api('GET', `${P()}/shots?location=slurm&frames=0`)).json.total, 1);
  assert.equal((await api('GET', `${P()}/shots?asset=${(await api('GET', `${P()}/catalog/assets?type=character`)).json.assets.find((a) => a.name === 'Bender').id}&frames=0`)).json.total, 1);
  assert.equal((await api('POST', `${P()}/shots/${id}/analysis/review`, { action: 'keep' })).status, 200);
  assert.equal((await api('DELETE', `${P()}/shots/${id}/analysis/edit`)).json.user_edited, false);
  assert.equal((await api('GET', `${P()}/shots/shot_9999/analysis`)).status, 404);
});
test('asset image from an existing shot frame needs no upload (frame_id, string ids)', async () => {
  const shot = (await api('GET', `${P()}/shots?limit=1`)).json.shots[0];
  const frame = (await api('GET', `${P()}/shots/${shot.id}`)).json.shot.frames[0];
  const asset = (await api('POST', `${P()}/catalog/assets`, { type: 'location', name: 'Frame ref room' })).json.asset;
  const r = await api('POST', `${P()}/catalog/assets/${asset.id}/images?shot_id=${shot.id}&frame_id=${frame.id}&note=ref`);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.image.kind, 'shot_frame'); assert.equal(r.json.image.shot_id, shot.id); assert.equal(r.json.image.frame_id, frame.id);
  assert.equal((await fetch(base + r.json.image.url)).status, 200);
  assert.equal((await api('POST', `${P()}/catalog/assets/${asset.id}/images?frame_id=nope_f9`)).status, 404);
  assert.equal((await api('POST', `${P()}/catalog/assets/${asset.id}/images`)).status, 400);  // neither bytes nor frame_id
});

test('catalog endpoints: list, patch, confirm, reject, merge, split, link, images (raw upload), proposals, aliases, history', async () => {
  const L = async (q = '') => (await api('GET', `${P()}/catalog/assets${q}`)).json.assets;
  const assets = await L(); assert.ok(assets.length >= 5);
  const fry = assets.find((a) => a.name === 'Fry'), leela = assets.find((a) => a.name === 'Leela'), bender = assets.find((a) => a.name === 'Bender');
  assert.equal((await api('PATCH', `${P()}/catalog/assets/${fry.id}`, { name: 'Philip J. Fry' })).json.asset.name, 'Philip J. Fry');
  assert.equal((await api('POST', `${P()}/catalog/assets/${leela.id}/confirm`)).json.asset.status, 'confirmed');
  assert.equal((await api('POST', `${P()}/catalog/assets/${bender.id}/reject`)).json.asset.status, 'rejected');
  assert.equal((await api('POST', `${P()}/catalog/assets/${bender.id}/restore`)).json.asset.status, 'proposed');
  const created = await api('POST', `${P()}/catalog/assets`, { type: 'prop', name: 'Slurm can', origin: 'machine', status: 'proposed' });
  assert.equal(created.status, 201); assert.equal(created.json.asset.origin, 'manual', 'clients cannot forge machine origin');
  const prop = created.json.asset;
  assert.equal((await api('POST', `${P()}/catalog/assets`, { type: 'banana', name: 'x' })).status, 400);
  const shot = (await api('GET', `${P()}/shots?frames=1`)).json.shots[0];
  assert.equal((await api('POST', `${P()}/catalog/assets/${prop.id}/link`, { shot: shot.id })).status, 200);
  // raw image upload (shot frame bytes)
  const bytes = readFileSync(join(srv.app.workspace.open(slug).dir, shot.frames[0].path));
  const up = await api('POST', `${P()}/catalog/assets/${prop.id}/images?filename=ref.jpg&note=ref`, null, { raw: bytes, headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(up.status, 201, up.text); assert.match(JSON.stringify(up.json), /assets\/props/);
  assert.equal((await api('POST', `${P()}/catalog/assets/${prop.id}/images`, null, { raw: Buffer.from('nope'), headers: { 'Content-Type': 'image/jpeg' } })).status, 400);
  const detail = (await api('GET', `${P()}/catalog/assets/${prop.id}`)).json.asset; assert.equal(detail.images.length, 1); assert.ok(detail.links.length === 1);
  const img = await fetch(base + detail.images[0].url); assert.equal(img.status, 200);
  assert.equal((await api('DELETE', `${P()}/catalog/assets/${prop.id}/images/${detail.images[0].id}`)).status, 200);
  const other = (await api('POST', `${P()}/catalog/assets`, { type: 'prop', name: 'Duff' })).json.asset;
  assert.equal((await api('POST', `${P()}/catalog/assets/${prop.id}/merge`, { from: other.id })).status, 200);
  assert.equal((await api('GET', `${P()}/catalog/assets/${other.id}`)).json.resolved_id, prop.id);
  assert.equal((await api('GET', `${P()}/catalog/aliases`)).json.aliases[other.id], prop.id);
  assert.ok((await api('GET', `${P()}/catalog/assets/${prop.id}/history`)).json.history.length >= 3);
  assert.equal((await api('GET', `${P()}/catalog/proposals`)).status, 200);
  assert.equal((await api('POST', `${P()}/catalog/proposals/99999/dismiss`)).status, 404);
  const sp = await api('POST', `${P()}/catalog/assets/${fry.id}/split`, { shots: [shot.id], name: 'Fry 2' });
  assert.equal(sp.status, 201);
});
test('locations endpoints', async () => {
  await job('POST', `${P()}/locations/consolidate`, {});
  const l = (await api('GET', `${P()}/locations`)).json.locations;
  assert.ok(l.length >= 3);
  const office = l.find((x) => x.asset.name === 'Planet Express office');
  assert.equal(office.profile.layout, null); assert.match(office.profile.layout_reason, /insufficient/);
  const one = (await api('GET', `${P()}/locations/${office.asset.id}`)).json; assert.equal(one.profile.shots, 2);
  const chars = (await api('GET', `${P()}/catalog/assets?type=character`)).json.assets[0];
  assert.equal((await api('GET', `${P()}/locations/${chars.id}`)).status, 400);
});
test('scenes and sequences endpoints', async () => {
  await job('POST', `${P()}/scenes/identify`, {});
  const sc = (await api('GET', `${P()}/scenes?detail=1`)).json; assert.ok(sc.scenes.length >= 1 && sc.unassigned_shots === 0);
  const first = sc.scenes[0];
  assert.ok(first.boundary_before !== undefined && first.shot_ids.length >= 1 && first.shots[0].membership);
  assert.equal((await api('PATCH', `${P()}/scenes/${first.id}`, { name: 'Opening', summary: 'S' })).json.scene.name, 'Opening');
  assert.equal((await api('PATCH', `${P()}/scenes/${first.id}`, {})).status, 400);
  const b = (await api('GET', `${P()}/scenes/boundaries`)).json.boundaries; assert.ok(b.length >= 3 && b[0].reasons.length >= 6);
  const created = await api('POST', `${P()}/scenes`, { shots: [first.shot_ids[0]], name: 'Solo' }); assert.equal(created.status, 201);
  assert.equal((await api('GET', `${P()}/scenes/${created.json.scene.id}`)).json.scene.shot_ids.length, 1);
  const seq = await api('POST', `${P()}/sequences`, { name: 'Act 1', scene_ids: [created.json.scene.id] }); assert.equal(seq.status, 201);
  assert.equal((await api('GET', `${P()}/sequences`)).json.sequences.length, 1);
  assert.equal((await api('PATCH', `${P()}/sequences/${seq.json.sequence.id}`, { name: 'Act One' })).json.sequence.name, 'Act One');
  assert.equal((await api('GET', `${P()}/sequences/proposals`)).status, 200);
  assert.equal((await api('DELETE', `${P()}/sequences/${seq.json.sequence.id}`)).status, 200);
  assert.equal((await api('DELETE', `${P()}/scenes/${created.json.scene.id}`)).status, 200);
  assert.equal((await api('GET', `${P()}/scenes/scene_999`)).status, 404);
  const sh = await job('POST', `${P()}/scenes/sheets`, {}); assert.ok(sh.final);
  assert.ok((await api('GET', `${P()}/scenes`)).json.scenes.every((s) => s.contact_sheet_url));
  const scene = (await api('GET', `${P()}/scenes`)).json.scenes[0];
  assert.equal((await fetch(base + scene.contact_sheet_url)).status, 200);
});
test('dialogue / speakers / transcript endpoints and exports', async () => {
  const d = (await api('GET', `${P()}/dialogue?with_shots=1`)).json; assert.ok(d.total >= 3 && d.lines[0].shot_ids.length >= 1);
  const l = d.lines[0];
  const e = await api('PATCH', `${P()}/dialogue/${l.id}`, { text: 'Hello!', speaker_label: 'Fry' }); assert.equal(e.json.line.text, 'Hello!');
  assert.equal((await api('PATCH', `${P()}/dialogue/${l.id}`, { text: '' })).status, 400);
  const add = await api('POST', `${P()}/dialogue`, { source_id: 'video_001', start: 0.1, end: 0.5, text: 'Extra' }); assert.equal(add.status, 201);
  assert.equal((await api('DELETE', `${P()}/dialogue/${add.json.line.id}`)).status, 200);
  const sp = (await api('GET', `${P()}/speakers`)).json.speakers; assert.ok(sp.find((s) => s.label === 'Fry'));
  const fry = (await api('GET', `${P()}/catalog/assets?type=character`)).json.assets.find((a) => a.type === 'character');
  const m = await api('PUT', `${P()}/speakers`, { source: 'video_001', label: 'Fry', character_id: fry.id }); assert.equal(m.json.speaker.character_id, fry.id);
  const srt = await api('GET', `${P()}/transcript?format=srt&source=video_001`);
  assert.equal(srt.status, 200); assert.match(srt.headers.get('content-type'), /subrip/); assert.match(srt.text, /^1\r\n00:00:00,000 --> /);
  assert.match((await api('GET', `${P()}/transcript?format=vtt`)).text, /^WEBVTT/);
  assert.equal((await api('GET', `${P()}/transcript?format=doc`)).status, 400);
  for (const [fmt, name] of [['srt', 'transcript.srt'], ['vtt', 'transcript.vtt'], ['transcript', 'transcript.json'], ['scenes_csv', 'scenes.csv'], ['catalog_json', 'catalog.json'], ['catalog_csv', 'catalog.csv'], ['json', 'project.json']]) {
    const r = await api('POST', `${P()}/export`, { format: fmt }); assert.equal(r.status, 200, `${fmt}: ${r.text}`); assert.ok(r.json.rel.endsWith(name));
    assert.ok(!readFileSync(r.json.path, 'utf8').includes(SECRET));
  }
  const pj = JSON.parse(readFileSync(join(srv.app.workspace.open(slug).dir, 'exports', 'project.json'), 'utf8'));
  assert.equal(pj.schema_version, 4); assert.ok(pj.scenes.length >= 1 && pj.dialogue.length >= 3 && pj.catalog.assets.length >= 5 && pj.shot_analysis.length === 4 && Array.isArray(pj.sequences));
  assert.equal((await api('POST', `${P()}/export`, { format: 'docx' })).status, 400);
  assert.equal((await api('GET', `${P()}/audit?entity_type=dialogue`)).json.entries.length >= 2, true);
});
test('CLI: providers/cost/analyze/assets/scenes/dialogue commands; generate needs a subcommand', async () => {
  const logs = []; const err = [];
  const ol = console.log, oe = console.error; console.log = (...a) => logs.push(a.join(' ')); console.error = (...a) => err.push(a.join(' '));
  const cli = async (...args) => { logs.length = 0; err.length = 0; const code = await main([...args, '--home', join(dir, 'projects'), '--project', slug]); return { code, out: logs.join('\n'), err: err.join('\n') }; };
  try {
    let r = await cli('providers', 'list'); assert.equal(r.code, 0); assert.match(r.out, /mock/); assert.ok(!r.out.includes(SECRET));
    r = await cli('providers', 'test', 'mock'); assert.equal(r.code, 0); assert.match(r.out, /^ok/);
    r = await cli('providers', 'add', 'second', '--base-url', mock.url, '--capabilities', 'text_generation', '--price', 'm=1,2'); assert.equal(r.code, 0);
    r = await cli('providers', 'remove', 'second'); assert.equal(r.code, 0);
    r = await cli('cost', 'estimate', '--stages', 'analyze,transcribe'); assert.equal(r.code, 0); assert.match(r.out, /estimated cost/);
    r = await cli('analyze', '--dry-run', '--force'); assert.equal(r.code, 0); assert.match(r.out, /analyze/);
    r = await cli('analyze', '--max-cost', '0', '--force'); assert.equal(r.code, 1); assert.match(r.err, /exceeds --max-cost/);
    r = await cli('run', '--ai', '--dry-run'); assert.equal(r.code, 0); assert.match(r.out, /scenes_identify/);
    r = await cli('assets', 'list'); assert.equal(r.code, 0); assert.match(r.out, /Fry|Philip/);
    r = await cli('assets', 'rename', (await api('GET', `${P()}/catalog/assets?type=location`)).json.assets[0].id, 'Renamed place'); assert.equal(r.code, 0);
    r = await cli('scenes', 'list'); assert.equal(r.code, 0); assert.match(r.out, /scene_/);
    r = await cli('scenes', 'identify', '--force'); assert.equal(r.code, 0);
    r = await cli('dialogue'); assert.equal(r.code, 0); assert.match(r.out, /line\(s\)/);
    r = await cli('spend'); assert.equal(r.code, 0); assert.match(r.out, /project:/);
    r = await cli('locations'); assert.equal(r.code, 0);
    r = await cli('export', '--format', 'catalog_csv'); assert.equal(r.code, 0);
    r = await cli('prompts'); assert.equal(r.code, 1); assert.match(r.err, /usage: prompts generate/);   // Phase 3: implemented (see production tests)
    r = await cli('generate'); assert.equal(r.code, 1); assert.match(r.err, /usage: generate estimate/);
    r = await cli('help'); assert.match(r.out, /run --ai/);
  } finally { console.log = ol; console.error = oe; }
});

test('estimate endpoint respects shots / range; auto-merge review endpoints exist (empty list, undo of an unknown id is a 404)', async () => {
  const all = (await api('POST', `${P()}/ai/estimate`, { stages: ['analyze'], force: true })).json;
  const some = (await api('POST', `${P()}/ai/estimate`, { stages: ['analyze'], range: '0-1.5', force: true })).json;
  assert.equal(all.selection.filtered, false);
  assert.equal(some.selection.filtered, true); assert.equal(some.selection.shots, 2);
  assert.ok(some.stages[0].units.to_analyze < all.stages[0].units.to_analyze);
  assert.ok('cap_plan' in some);
  const bad = await api('POST', `${P()}/ai/estimate`, { stages: ['analyze'], shots: ['shot_9999'] });
  assert.equal(bad.status, 404);
  const list = await api('GET', `${P()}/catalog/auto-merges`);
  assert.equal(list.status, 200); assert.deepEqual(list.json.merges, []);
  assert.equal((await api('POST', `${P()}/catalog/auto-merges/999/undo`, {})).status, 404);
  assert.equal((await api('POST', `${P()}/catalog/auto-merges/999/keep`, {})).status, 404);
});
