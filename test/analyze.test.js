import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { startMock } from './helpers/mock-openai.js';
import { isolateHome, addMockProvider, SELECT_ALL, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { runStages } from '../src/pipeline.js';
import { upsertProvider } from '../src/providers/store.js';
import { analysisView, saveUserEdit, resolveReview, revertUserEdit } from '../src/semantic/analysis.js';
import { estimateAnalyze, estimateStages } from '../src/semantic/estimate.js';
import { listShots } from '../src/shots.js';

let mock, home, dir, ctx;
const run = (stages, opts = {}) => runStages(ctx.p, stages, opts);
const stage = (r, n) => r.find((x) => x.stage === n);
before(async () => {
  home = isolateHome(); dir = tmpDir();
  mock = await startMock();
  addMockProvider(mock);
  await makeColorVideo(join(dir, 'c.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2], ['yellow', 1.2]]);
  ctx = await newProject(dir, 'an', [join(dir, 'c.mp4')]);
  await run(['probe', 'detect', 'frames']);
  ctx.p.setConfig({ analyze: { concurrency: 1 } });
});
after(async () => { await mock.close(); ctx.ws.closeAll(); cleanup(dir); cleanup(home); });
const analyses = () => ctx.p.db.all('SELECT * FROM shot_analysis ORDER BY shot_id');

test('with no provider the stage is skipped cleanly (not failed) and nothing is written', async () => {
  assert.equal(ctx.p.db.get('SELECT COUNT(*) n FROM shots').n, 4);
  const r = await run(['analyze']);
  const a = stage(r, 'analyze');
  assert.equal(a.status, 'skipped'); assert.match(a.error, /provider not configured/);
  assert.equal(analyses().length, 0);
  const est = estimateAnalyze(ctx.p);
  assert.equal(est.configured, false); assert.equal(est.cost_usd, null);
});
test('estimate before running; analysis stores validated tagged data, raw, evidence; analysis.json is derived', async () => {
  ctx.p.setSelection(SELECT_ALL);
  const est = estimateAnalyze(ctx.p);
  assert.equal(est.calls, 4); assert.ok(est.input_tokens > 0); assert.ok(est.cost_usd > 0); assert.ok(est.assumptions.length >= 3);
  const r = await run(['analyze']);
  assert.equal(stage(r, 'analyze').status, 'succeeded');
  const rows = analyses();
  assert.equal(rows.length, 4); assert.ok(rows.every((x) => x.status === 'ok' && x.machine_data && x.raw));
  const v = analysisView(ctx.p, rows[0].shot_id);
  assert.equal(v.analysis.location.label.basis, 'inferred'); assert.equal(v.analysis.location.label.value, 'Planet Express office');
  assert.deepEqual(Object.keys(v.analysis.camera.framing).sort(), ['basis', 'value']);
  const f = join(ctx.p.dir, 'shots', rows[0].shot_id, 'analysis.json');
  assert.ok(existsSync(f)); const j = JSON.parse(readFileSync(f, 'utf8')); assert.equal(j.derived, true);
  const calls = ctx.p.db.all(`SELECT * FROM provider_calls WHERE stage='analyze'`);
  assert.equal(calls.length, 4); assert.ok(calls.every((c) => c.cost > 0 && c.tokens_in > 0));
  assert.equal(estimateAnalyze(ctx.p).calls, 0, 'nothing pending after the run');
});
test('identical solid frames: movement is never asserted even when the model claims a pan', async () => {
  const m2 = await startMock({ assertMovement: true });
  upsertProvider({ id: 'halluc', base_url: m2.url, capabilities: ['image_analysis'], prices: {} }, { create: true });
  ctx.p.setSelection({ image_analysis: { provider: 'halluc', model: 'x' } });
  await run(['analyze'], { force: ['analyze'] });
  for (const r of analyses()) { const d = JSON.parse(r.machine_data); assert.notEqual(d.camera.movement.value, 'pan'); assert.ok(['static', 'unknown'].includes(d.camera.movement.value)); for (const c of d.characters) assert.equal(c.action.value, 'unknown'); }
  // a shot with exactly one extracted frame (a single still): unknown, with a note explaining why
  const one = ctx.p.db.get('SELECT id FROM shots ORDER BY start LIMIT 1').id;
  ctx.p.setConfig({ frames: { positions: [0.5] } });   // frames is a dependency of analyze: it re-extracts under the new config
  await run(['analyze'], { extra: { analyze: { shotIds: [one] } } });
  const d = JSON.parse(ctx.p.db.get('SELECT machine_data FROM shot_analysis WHERE shot_id=?', one).machine_data);
  assert.equal(d.camera.movement.value, 'unknown'); assert.equal(d.camera.movement.basis, 'unknown'); assert.match(d.camera.movement.note, /single/);
  ctx.p.setConfig({ frames: { positions: [0, 0.25, 0.5, 0.75, 1] } });
  await run(['frames']);
  await m2.close();
  ctx.p.setSelection(SELECT_ALL);
});
test('cache: rerun is free; model, config and frame changes invalidate', async () => {
  await run(['analyze'], { force: ['analyze'] });   // normalise state after the previous test
  const n0 = mock.calls.chat;
  const r = await run(['analyze']);
  assert.equal(stage(r, 'analyze').status, 'cached'); assert.equal(mock.calls.chat, n0);
  // different model name -> everything re-analysed
  ctx.p.setSelection({ ...SELECT_ALL, image_analysis: { provider: 'mock', model: 'mock-vision-2' } });
  const r2 = await run(['analyze']); assert.equal(stage(r2, 'analyze').status, 'succeeded'); assert.equal(mock.calls.chat - n0, 4);
  assert.ok(analyses().every((x) => x.model_id === 'mock:mock-vision-2'));
  ctx.p.setSelection(SELECT_ALL);
  // config change (temperature) -> invalidated
  const n1 = mock.calls.chat;
  ctx.p.setConfig({ analyze: { temperature: 0.5 } }); await run(['analyze']); assert.equal(mock.calls.chat - n1, 4);
  // a shot split changes boundaries/frames of ONE shot (and adds one): only those are re-analysed
  const n2 = mock.calls.chat;
  const target = ctx.p.db.get('SELECT * FROM shots ORDER BY start LIMIT 1');
  const stale = await import('../src/shots.js');
  stale.splitShot(ctx.p, target.id, target.start + target.duration / 2);
  assert.equal(analysisView(ctx.p, target.id).stale.boundaries, true, 'staleness is reported before re-running');
  await run(['frames']);
  await run(['analyze']);
  assert.equal(mock.calls.chat - n2, 2, 'only the split shot and its new sibling');
  assert.equal(ctx.p.db.get('SELECT COUNT(*) n FROM shot_analysis').n, 5);
  assert.equal(analysisView(ctx.p, target.id).stale.any, false);
});
test('malformed answers: repaired once; if still invalid the error is recorded and nothing is stored as truth', async () => {
  const m2 = await startMock({ malformed: (kind) => (kind === 'analysis' || kind === 'repair' ? '{"shot_id": "x", "description": "oops' : null) });
  upsertProvider({ id: 'bad', base_url: m2.url, capabilities: ['image_analysis'], prices: {} }, { create: true });
  const p2 = ctx.ws.create('repair'); // reuse frames by copying project is overkill: analyse a fresh project with its own frames
  await (await import('../src/sources.js')).importSource(p2, join(dir, 'c.mp4'));
  await runStages(p2, ['probe', 'detect', 'frames']);
  p2.setSelection({ image_analysis: { provider: 'bad', model: 'x' } });
  const r = await runStages(p2, ['analyze'], { overrides: { analyze: { concurrency: 1 } } });
  assert.notEqual(r.find((x) => x.stage === 'analyze').status, 'succeeded');
  const rows = p2.db.all('SELECT * FROM shot_analysis');
  assert.ok(rows.length >= 1 && rows.every((x) => x.status === 'error' && x.machine_data === null && x.error && x.raw));
  assert.ok(m2.chatKinds.repair >= 1 && m2.chatKinds.repair === m2.chatKinds.analysis, 'exactly one repair attempt per analysis');
  // repair that works
  m2.malformed = (kind, n) => (kind === 'analysis' ? 'not json at all' : null);
  const r2 = await runStages(p2, ['analyze'], { force: ['analyze'], overrides: { analyze: { concurrency: 1 } } });
  assert.equal(r2.find((x) => x.stage === 'analyze').status, 'succeeded');
  assert.ok(p2.db.all('SELECT * FROM shot_analysis').every((x) => x.status === 'ok' && JSON.parse(x.machine_data).description.value === 'repaired'));
  await m2.close();
});
test('wrong enum values from the model are normalised or reported, never stored verbatim', async () => {
  const m2 = await startMock({ wrongEnums: true });
  upsertProvider({ id: 'enums', base_url: m2.url, capabilities: ['image_analysis'], prices: {} }, { create: true });
  const p2 = ctx.ws.create('enums');
  await (await import('../src/sources.js')).importSource(p2, join(dir, 'c.mp4'));
  await runStages(p2, ['probe', 'detect', 'frames']);
  p2.setSelection({ image_analysis: { provider: 'enums', model: 'x' } });
  await runStages(p2, ['analyze']);
  for (const r of p2.db.all('SELECT * FROM shot_analysis WHERE machine_data IS NOT NULL')) { const d = JSON.parse(r.machine_data); assert.equal(d.camera.framing.value, 'unknown'); assert.equal(d.time_of_day.value, 'unknown'); }
  await m2.close();
});
test('manual edits are sticky: a new machine version is stored beside the edit and flagged for review', async () => {
  const shot = ctx.p.db.get('SELECT id FROM shots ORDER BY start LIMIT 1 OFFSET 1').id;
  const before = analysisView(ctx.p, shot);
  const { view } = saveUserEdit(ctx.p, shot, { patch: { description: { value: 'My own description', basis: 'observed' } } });
  assert.equal(view.user_edited, true); assert.equal(view.analysis.description.value, 'My own description');
  // invalid edits are refused
  assert.throws(() => saveUserEdit(ctx.p, shot, { patch: { characters: 'not a list' } }), /validation/i);
  assert.equal(analysisView(ctx.p, shot).analysis.camera.framing.value, 'medium', 'a refused edit changes nothing');
  const saved = mock.table; mock.table = { ...saved, blue: { ...saved.blue, location: 'Renamed office' }, red: { ...saved.red, location: 'Renamed bar' }, green: { ...saved.green, location: 'Renamed street' }, yellow: { ...saved.yellow, location: 'Renamed moon' } };
  const n = mock.calls.chat;
  await run(['analyze'], { force: ['analyze'] });
  mock.table = saved;
  assert.equal(mock.calls.chat - n, ctx.p.db.get('SELECT COUNT(*) n FROM shots').n);
  const after = analysisView(ctx.p, shot);
  assert.equal(after.analysis.description.value, 'My own description', 'effective version stays the edit');
  assert.equal(after.needs_review, true);
  assert.notEqual(after.machine.location.label.value, before.machine.location.label.value, 'the new machine version is kept beside the edit');
  assert.equal(after.user.description.value, 'My own description');
  assert.equal(listShots(ctx.p, { needs_review: 'true' }).total, 1);
  assert.equal(resolveReview(ctx.p, shot, 'keep').needs_review, false);
  assert.equal(revertUserEdit(ctx.p, shot).user_edited, false);
});
test('shot filters by analysis fields', () => {
  assert.equal(listShots(ctx.p, { location: 'moon' }).total, 1);
  assert.equal(listShots(ctx.p, { character: 'bender' }).total, 1);
  assert.equal(listShots(ctx.p, { framing: 'medium' }).total, ctx.p.db.get('SELECT COUNT(*) n FROM shots').n);
  assert.equal(listShots(ctx.p, { has_analysis: 'false' }).total, 0);
  assert.equal(listShots(ctx.p, { time_of_day: 'night' }).total, 0);
});
test('spend cap stops mid-job (partial, resumable); unpriced + cap refuses; resume finishes only the rest', async () => {
  const p2 = ctx.ws.create('cap');
  await (await import('../src/sources.js')).importSource(p2, join(dir, 'c.mp4'));
  await runStages(p2, ['probe', 'detect', 'frames']);
  p2.setSelection({ image_analysis: { provider: 'mock', model: 'mock-vision' } });
  p2.setConfig({ analyze: { continuity: false } });   // the estimate includes continuity context; this test is about the cap itself
  const one = estimateAnalyze(p2).cost_usd / 4;
  p2.setConfig({ ai: { limits: { total_usd: one * 2.5 } } });
  const events = []; p2.bus.on('event', (e) => { if (e.project === p2.slug && ['spend.cap_hit', 'cost.updated'].includes(e.type)) events.push(e.type); });
  const r = await runStages(p2, ['analyze', 'assets_discover'], { overrides: { analyze: { concurrency: 1 } } });
  const a = r.find((x) => x.stage === 'analyze');
  assert.equal(a.partial, true); assert.match(a.message, /cap/i);
  const n = p2.db.get('SELECT COUNT(*) n FROM shot_analysis WHERE status=\'ok\'').n;
  assert.ok(n >= 1 && n < 4, `partial result stored (${n})`);
  assert.ok(events.includes('spend.cap_hit') && events.includes('cost.updated'));
  assert.ok(!r.some((x) => x.stage === 'assets_discover' && x.status === 'succeeded'), 'downstream stages do not run on a partial result');
  const spent = p2.db.get('SELECT SUM(cost) c FROM provider_calls').c;
  assert.ok(spent <= one * 2.5 * 1.0001, 'the cap was never exceeded');
  // resume with a higher cap: only the missing shots are called
  p2.setConfig({ ai: { limits: { total_usd: 1 } } });
  const calls0 = p2.db.get('SELECT COUNT(*) n FROM provider_calls').n;
  const r2 = await runStages(p2, ['analyze'], { overrides: { analyze: { concurrency: 1 } } });
  assert.equal(r2.find((x) => x.stage === 'analyze').status, 'succeeded');
  assert.equal(p2.db.get('SELECT COUNT(*) n FROM provider_calls').n - calls0, 4 - n);
  assert.equal(p2.db.get('SELECT COUNT(*) n FROM shot_analysis WHERE status=\'ok\'').n, 4);
  // cap set but model unpriced -> refused with a clear reason (cannot be enforced)
  upsertProvider({ id: 'free', base_url: mock.url, capabilities: ['image_analysis'], prices: {} }, { create: true });
  p2.setSelection({ image_analysis: { provider: 'free', model: 'x' } });
  p2.setConfig({ ai: { limits: { total_usd: 0.5 } } });
  const r3 = await runStages(p2, ['analyze'], { force: ['analyze'] });
  const a3 = r3.find((x) => x.stage === 'analyze');
  assert.equal(a3.partial, true); assert.match(a3.message, /price/i);
  // allow_unpriced overrides
  const r4 = await runStages(p2, ['analyze'], { force: ['analyze'], extra: { analyze: { allow_unpriced: true } } });
  assert.equal(r4.find((x) => x.stage === 'analyze').status, 'succeeded');
});
test('pipeline estimate covers all AI stages and never guesses an unknown price', () => {
  const e = estimateStages(ctx.p);
  assert.equal(e.stages.map((s) => s.stage).join(), 'analyze,transcribe,assets_discover,locations_consolidate,scenes_identify');
  assert.ok(e.total.calls >= 0); assert.equal(typeof e.total.cost_usd === 'number' || e.total.cost_usd === null, true);
  upsertProvider({ id: 'mock', prices: {} });
  assert.equal(estimateAnalyze(ctx.p, { force: true }).cost_usd, null);
  upsertProvider({ id: 'mock', prices: { 'mock-vision': { input_per_1m: 1, output_per_1m: 2 } } });
});
