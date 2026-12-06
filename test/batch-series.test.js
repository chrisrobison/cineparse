// Phase 4 batch runner + series bible. Fake claude/OpenArt connector for the generate stage; no credits, no LLM.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { realpathSync, mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { isolateHome, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { makeFakeOpenArt } from './helpers/fake-openart.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { Workspace } from '../src/workspace.js';
import { EventBus } from '../src/events.js';
import { upsertProvider } from '../src/providers/store.js';
import * as B from '../src/batch.js';
import * as S from '../src/production/series.js';
import * as C from '../src/semantic/catalog.js';
import * as CA from '../src/production/canon.js';
import { startServer } from '../src/server/server.js';
import { main } from '../src/cli/index.js';

let home, dir, ws, fake, eps;
before(async () => {
  home = isolateHome(); dir = realpathSync(tmpDir());
  process.env.VIDEO_STUDIO_ROOTS = dir;
  fake = await makeFakeOpenArt(dir);
  process.env.FAKE_OPENART_STATE = fake.file;
  DEFAULT_CONFIG.generation.download.allow_hosts.push('127.0.0.1');   // test CDN (this process only)
  upsertProvider({ id: 'openart', type: 'openart', command: fake.command }, { create: true });
  eps = join(dir, 'season'); mkdirSync(join(eps, 'sub'), { recursive: true });
  await makeColorVideo(join(eps, 'e01.mp4'), [['blue', 1.2], ['red', 1.2]]);
  await makeColorVideo(join(eps, 'e02.mp4'), [['green', 1.2], ['yellow', 1.2]]);
  await makeColorVideo(join(eps, 'sub', 'e03.mp4'), [['purple', 1.2], ['blue', 1.2]]);
  writeFileSync(join(eps, 'notes.txt'), 'not a video');
  ws = new Workspace(join(dir, 'projects'), { bus: new EventBus() });
});
after(async () => { ws.closeAll(); await fake.close(); cleanup(dir); cleanup(home); delete process.env.FAKE_OPENART_STATE; });

test('glob/dir expansion: videos only, recursive, sorted; bad input is rejected', () => {
  assert.deepEqual(B.expandInputs(eps).map((f) => f.slice(eps.length + 1)), ['e01.mp4', 'e02.mp4', 'sub/e03.mp4']);
  assert.deepEqual(B.expandInputs(join(eps, '*.mp4')).map((f) => f.slice(eps.length + 1)), ['e01.mp4', 'e02.mp4']);
  assert.deepEqual(B.expandInputs(join(eps, '**/e03.*')).length, 1);
  assert.throws(() => B.expandInputs(join(dir, 'nope')), /not found/);
  assert.throws(() => B.importBatch(ws, { input: join(eps, '*.mkv') }), /no video files/);
});

test('batch import + run: one project per video, concurrency, events, summary; free stages need no confirmation', async () => {
  const events = []; ws.bus.on('event', (e) => { if (e.type.startsWith('batch.')) events.push(e.type); });
  const b = B.importBatch(ws, { input: eps, name: 'season 1', stages: ['probe', 'detect'], concurrency: 2 });
  assert.equal(b.items.length, 3); assert.equal(b.status, 'queued');
  B.startBatch(ws, b.id);
  assert.throws(() => B.startBatch(ws, b.id), /already running/);
  const fin = await B.waitBatch(ws, b.id);
  assert.equal(fin.status, 'done'); assert.ok(fin.items.every((i) => i.status === 'done' && i.project_slug && i.stages.detect.status === 'succeeded'), JSON.stringify(fin.items.map((i) => i.stages)));
  assert.equal(new Set(fin.items.map((i) => i.project_slug)).size, 3);
  assert.ok(events.includes('batch.started') && events.includes('batch.item.finished') && events.includes('batch.finished'));
  const sum = B.summaryOf(ws, fin);
  assert.equal(sum.counts.done, 3); assert.ok(sum.items.every((i) => i.shots === 2)); assert.equal(sum.totals.shots, 6);
  // resume: nothing pending -> a second run does no new work
  const attempts = fin.items.map((i) => i.attempts);
  B.startBatch(ws, b.id); const again = await B.waitBatch(ws, b.id);
  assert.deepEqual(again.items.map((i) => i.attempts), attempts);
});

test('failure isolation, per-item retry, cancel pending, resume after an interrupted run', async () => {
  const bad = join(dir, 'bad'); mkdirSync(bad);
  writeFileSync(join(bad, 'broken.mp4'), 'garbage');
  copyFileSync(join(eps, 'e01.mp4'), join(bad, 'good.mp4'));
  const b = B.importBatch(ws, { input: bad, stages: ['probe', 'detect'], concurrency: 1 });
  B.startBatch(ws, b.id); let fin = await B.waitBatch(ws, b.id);
  assert.equal(fin.status, 'finished_with_errors');
  const broken = fin.items.find((i) => i.name === 'broken'), good = fin.items.find((i) => i.name === 'good');
  assert.equal(broken.status, 'failed'); assert.ok(broken.error); assert.equal(good.status, 'done');
  // fix the file, retry only that item
  await makeColorVideo(join(bad, 'broken.mp4'), [['red', 1.2], ['green', 1.2]]);
  const slug = broken.project_slug;
  if (slug) ws.delete(slug);
  const bb = B.loadBatch(ws, b.id); const it = bb.items.find((i) => i.id === broken.id); it.project_slug = null; it.imported = false; writeFileSync(join(ws.root, '.batches', `${b.id}.json`), JSON.stringify(bb));
  assert.equal(B.retryItems(ws, b.id, [broken.id]).retried, 1);
  B.startBatch(ws, b.id); fin = await B.waitBatch(ws, b.id);
  assert.equal(fin.items.find((i) => i.id === broken.id).status, 'done'); assert.equal(fin.items.find((i) => i.id === good.id).attempts, 1, 'the finished item was not re-run');
  // cancel a pending item
  const c = B.importBatch(ws, { input: join(eps, '*.mp4'), stages: ['probe'] });
  assert.equal(B.cancelItem(ws, c.id, 'item_001').item.status, 'cancelled');
  // interrupted run: an item stuck in "running" goes back to pending and is finished
  const d = B.importBatch(ws, { input: join(eps, 'e01.mp4'), stages: ['probe'] });
  const raw = B.loadBatch(ws, d.id); raw.items[0].status = 'running'; raw.status = 'running'; writeFileSync(join(ws.root, '.batches', `${d.id}.json`), JSON.stringify(raw));
  B.startBatch(ws, d.id); assert.equal((await B.waitBatch(ws, d.id)).items[0].status, 'done');
  // whole-batch cancel while running
  const e = B.importBatch(ws, { input: join(eps, '*.mp4'), stages: ['probe', 'detect', 'frames'], concurrency: 1 });
  B.startBatch(ws, e.id); B.cancelBatch(ws, e.id); const ce = await B.waitBatch(ws, e.id);
  assert.equal(ce.status, 'cancelled'); assert.ok(ce.items.every((i) => ['done', 'cancelled', 'pending'].includes(i.status)));   // pending = never started, resumable
});

test('spending stages are gated by ONE batch estimate confirmed once (AI estimate; generate stage with the fake connector)', async () => {
  const b = B.importBatch(ws, { input: [join(eps, 'e01.mp4'), join(eps, 'e02.mp4')], stages: ['probe', 'detect', 'frames'], concurrency: 2 });
  B.startBatch(ws, b.id); await B.waitBatch(ws, b.id);
  // no estimate -> 409, wrong id -> 409, mismatched stages -> 409
  assert.throws(() => B.startBatch(ws, b.id, { stages: ['generate'] }), (e) => e.code === 'ESTIMATE_REQUIRED' && e.status === 409);
  const est = await B.estimateBatch(ws, b.id, { stages: ['generate'], generate: { defaults: { prompt_kind: 'text_to_video', model: 'vivix-w1', mode: 'text2video' } } });
  assert.equal(est.items.length, 2); assert.ok(est.total.credits > 0); assert.ok(est.items.every((i) => i.generate.estimate_id));
  assert.throws(() => B.startBatch(ws, b.id, { stages: ['generate'], confirm_estimate_id: 'best_nope' }), (e) => e.code === 'ESTIMATE_UNKNOWN');
  assert.throws(() => B.startBatch(ws, b.id, { stages: ['analyze'], confirm_estimate_id: est.id }), (e) => e.code === 'ESTIMATE_MISMATCH');
  const before = fake.read().submits.length;
  assert.equal(before, 0);
  B.startBatch(ws, b.id, { stages: ['generate'], confirm_estimate_id: est.id });
  const fin = await B.waitBatch(ws, b.id);
  assert.equal(fin.status, 'done', JSON.stringify(fin.items.map((i) => [i.status, i.error])));
  assert.equal(fake.read().submits.length, 4, JSON.stringify(fin.items.map((i) => i.stages)));   // 2 shots x 2 projects, each submitted once
  const sum = B.summaryOf(ws, fin);
  assert.ok(sum.totals.credits >= est.total.credits); assert.ok(sum.items.every((i) => i.takes === 2));
  const aiEst = await B.estimateBatch(ws, b.id, { stages: ['analyze'] });
  assert.ok(aiEst.total.ai_calls > 0); assert.ok(aiEst.items[0].ai.unconfigured.length >= 1, 'no provider configured: reported, not guessed');
});

test('REST + CLI: batches', async () => {
  const srv = await startServer({ port: 0, workspace: ws }); const base = `http://127.0.0.1:${srv.port}`;
  try {
    const api = async (m, path, body) => { const r = await fetch(base + path, { method: m, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() }; };
    let r = await api('POST', '/api/batches/import', { path: join(eps, '*.mp4'), stages: ['probe'], concurrency: 2 }); assert.equal(r.status, 201); const id = r.json.batch.id;
    assert.equal((await api('POST', '/api/batches/import', { path: '/etc/*.mp4' })).status, 403);
    assert.equal((await api('POST', `/api/batches/${id}/run`, { stages: ['generate'] })).status, 409);
    r = await api('POST', `/api/batches/${id}/run`, {}); assert.equal(r.status, 202);
    for (let i = 0; i < 200; i++) { const s = (await api('GET', `/api/batches/${id}`)).json.batch; if (!s.running) break; await new Promise((x) => setTimeout(x, 100)); }
    r = await api('GET', `/api/batches/${id}/summary`); assert.equal(r.json.summary.counts.done, 2);
    assert.ok((await api('GET', '/api/batches')).json.batches.length >= 5);
    assert.equal((await api('GET', '/api/batches/batch_999')).status, 404);
    const logs = []; const ol = console.log; console.log = (...a) => logs.push(a.join(' '));
    try { assert.equal(await main(['batch', 'list', '--home', ws.root]), 0); assert.equal(await main(['batch', 'show', id, '--home', ws.root]), 0); assert.equal(await main(['batch', 'summary', id, '--home', ws.root]), 0); } finally { console.log = ol; }
    assert.match(logs.join('\n'), /batch_001/);
  } finally { await srv.close?.(); }
});

// ---------------------------------------------------------------- series bible
const mkProject = (name) => ws.create(name);
test('series export: stable ids, parents, canon locks, aliases; import into a fresh episode project creates the same cast', () => {
  const a = mkProject('ep-a');
  const fry = C.createAsset(a, { type: 'character', name: 'Fry', description: 'delivery boy' });
  const leela = C.createAsset(a, { type: 'character', name: 'Leela', description: 'captain' });
  const suit = C.createAsset(a, { type: 'wardrobe_variant', name: 'Red jacket', description: 'red jacket', parent_id: fry.id });
  const office = C.createAsset(a, { type: 'location', name: 'Planet Express office', description: 'office' });
  CA.setCanon(a, fry.id, { fields: { hair: { value: 'orange spiky hair', locked: true } } });
  a.db.run('INSERT INTO catalog_labels(type,label_norm,asset_id) VALUES (?,?,?)', 'character', 'philip j fry', fry.id);
  const bible = S.exportSeries(a, { name: 'Show' });
  assert.equal(bible.schema, 'video-studio.series-bible'); assert.equal(bible.entries.length, 4);
  const ids = bible.entries.map((e) => e.stable_id).sort();
  assert.deepEqual(ids, ['character:fry', 'character:leela', 'location:planet-express-office', 'wardrobe_variant:fry/red-jacket']);
  assert.equal(bible.entries.find((e) => e.stable_id === 'wardrobe_variant:fry/red-jacket').parent, 'character:fry');
  assert.equal(bible.aliases['philip j fry'], 'character:fry');
  assert.deepEqual(S.exportSeries(a).entries.map((e) => e.stable_id).sort(), ids, 'stable ids are persistent');
  const b = mkProject('ep-b');
  const r = S.importSeries(b, bible);
  assert.equal(r.created.length, 4); assert.equal(r.kept.length, 0);
  const bf = C.listAssets(b, { type: 'character' }).find((x) => x.name === 'Fry');
  assert.equal(CA.getCanon(b, bf.id).fields.hair.locked, true); assert.equal(CA.getCanon(b, bf.id).fields.hair.value, 'orange spiky hair');
  const bs = C.listAssets(b, { type: 'wardrobe_variant' })[0]; assert.equal(C.assetRow(b, bs.id).parent_id, bf.id);
  assert.equal(b.db.get('SELECT asset_id FROM catalog_labels WHERE label_norm=?', 'philip j fry').asset_id, bf.id, 'alias maps to the same asset');
  assert.equal(r.id_map['character:fry'], bf.id);
  const again = S.importSeries(b, bible); assert.equal(again.created.length, 0); assert.equal(again.updated.length, 0); assert.equal(again.unchanged.length, 4);
  S.validateBible(bible);
});

test('series import is sticky: manual edits are kept and reported, untouched fields update, accept overrides, dry run writes nothing', () => {
  const a = ws.open('ep-a'), b = ws.open('ep-b');
  const fry = C.listAssets(a, { type: 'character' }).find((x) => x.name === 'Fry'), bfry = C.listAssets(b, { type: 'character' }).find((x) => x.name === 'Fry');
  C.updateAsset(b, bfry.id, { description: 'MY manual description' });           // manual edit in episode B
  C.updateAsset(a, fry.id, { description: 'delivery boy from 1999' });           // series bible changes
  CA.setCanon(a, fry.id, { fields: { build: { value: 'lanky' } } });          // new canon field, untouched in B
  const bible = S.exportSeries(a);
  const dry = S.importSeries(b, bible, { dry_run: true });
  assert.equal(C.assetRow(b, bfry.id).description, 'MY manual description'); assert.equal(CA.getCanon(b, bfry.id).fields.build.value, '');
  assert.ok(dry.kept.some((k) => k.stable_id === 'character:fry' && k.field === 'description'));
  const r = S.importSeries(b, bible);
  assert.equal(C.assetRow(b, bfry.id).description, 'MY manual description', 'manual edit survives');
  assert.equal(CA.getCanon(b, bfry.id).fields.build.value, 'lanky', 'untouched field updated');
  const k = r.kept.find((x) => x.field === 'description'); assert.equal(k.local, 'MY manual description'); assert.equal(k.incoming, 'delivery boy from 1999');
  assert.ok(r.updated.some((u) => u.stable_id === 'character:fry' && u.fields.includes('canon')));
  const acc = S.importSeries(b, bible, { accept: ['character:fry:description'] });
  assert.equal(C.assetRow(b, bfry.id).description, 'delivery boy from 1999'); assert.equal(acc.kept.length, 0);
  // name/alias matching of a pre-existing asset in a third project
  const c = mkProject('ep-c'); const pre = C.createAsset(c, { type: 'character', name: 'FRY' });
  const rc = S.importSeries(c, bible);
  assert.equal(rc.matched.length, 1); assert.equal(rc.id_map['character:fry'], pre.id); assert.equal(C.listAssets(c, { type: 'character' }).filter((x) => x.name.toLowerCase() === 'fry').length, 1);
  assert.throws(() => S.validateBible({ schema: 'nope' }), /not a series bible/);
  assert.throws(() => S.validateBible({ ...bible, schema_version: 99 }), /schema_version/);
  assert.throws(() => S.validateBible({ ...bible, entries: [bible.entries[0], bible.entries[0]] }), /duplicate/);
});

test('series REST + CLI', async () => {
  const srv = await startServer({ port: 0, workspace: ws }); const base = `http://127.0.0.1:${srv.port}`;
  try {
    const api = async (m, path, body) => { const r = await fetch(base + path, { method: m, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() }; };
    const ex = await api('POST', '/api/projects/ep-a/series/export', {}); assert.equal(ex.status, 200); assert.ok(ex.json.bible.entries.length >= 4);
    const d = ws.create('ep-d');
    const im = await api('POST', `/api/projects/${d.slug}/series/import`, { bible: ex.json.bible }); assert.ok(im.json.created.length >= 4);
    assert.equal((await api('POST', `/api/projects/${d.slug}/series/import`, { bible: { schema: 'x' } })).status, 400);
    assert.ok((await api('GET', `/api/projects/${d.slug}/series/links`)).json.links.length >= 4);
    const out = join(dir, 'bible.json'); const logs = []; const ol = console.log; console.log = (...a) => logs.push(a.join(' '));
    try { assert.equal(await main(['series', 'export', '--out', out, '--home', ws.root, '--project', 'ep-a']), 0); assert.equal(await main(['series', 'import', out, '--dry-run', '--home', ws.root, '--project', 'ep-d']), 0); } finally { console.log = ol; }
    assert.match(logs.join('\n'), /\[dry run\] created 0/);
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).schema, 'video-studio.series-bible');
  } finally { await srv.close?.(); }
});
