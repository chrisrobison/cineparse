// Phase 2 cross-shot quality: continuity, clustering/auto-merge, locations-before-scenes, estimates, caps.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startMock, DEFAULT_TABLE } from './helpers/mock-openai.js';
import { isolateHome, addMockProvider, SELECT_ALL, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { runStages, pipelineStatus, resumeHint } from '../src/pipeline.js';
import * as C from '../src/semantic/catalog.js';
import * as S from '../src/semantic/scenes.js';
import { validateAnalysis, ENUMS } from '../src/semantic/analysis-schema.js';
import { SHOT_SCHEMA } from '../src/semantic/analysis-jsonschema.js';
import { isCrowdLabel } from '../src/semantic/entity-kind.js';
import { buildKnownEntities } from '../src/semantic/continuity.js';
import { scoreCut, mergeSmallSegments } from '../src/semantic/scene-scoring.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { estimateStages, selectionOf } from '../src/semantic/estimate.js';
import { stageWindows } from '../src/providers/spend.js';
import { modelSeconds } from '../src/semantic/timing.js';
import { parseShotsSpec } from '../src/util/selection.js';
import { findRefinedCuts } from '../src/detectors/refine.js';

const TABLE = {
  ...DEFAULT_TABLE,
  blue: { location: 'Planet Express office', ie: 'interior', characters: ['Fry', 'Leela'] },
  red: { location: 'Slurm bar', ie: 'interior', characters: ['Bender', 'Passers-by crowd'] },
  green: { location: 'City street', ie: 'exterior', characters: ['Zoidberg'] },
  yellow: { location: 'planet express  OFFICE', ie: 'interior', characters: ['Fry'] },
  purple: { location: 'Slurm Bar interior', ie: 'interior', characters: ['Bender Rodriguez'] },
};
let mock, home, dir, ctx;
const run = (stages, opts = {}) => runStages(ctx.p, stages, opts);
const text = (r) => JSON.stringify(r.body.messages);

before(async () => {
  home = isolateHome(); dir = tmpDir();
  mock = await startMock({ table: TABLE, compare: () => ({ verdict: 'same', confidence: 0.96, reason: 'same' }), verify: () => ({ verdict: 'same', confidence: 0.95, reason: 'same place' }) });
  addMockProvider(mock);
  await makeColorVideo(join(dir, 'c.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2], ['yellow', 1.2], ['purple', 1.2], ['blue', 1.2]]);
  ctx = await newProject(dir, 'xs', [join(dir, 'c.mp4')]);
  ctx.p.setSelection({ image_analysis: SELECT_ALL.image_analysis });
  ctx.p.setConfig({ analyze: { concurrency: 1 } });
});
after(async () => { await mock.close(); ctx.ws.closeAll(); cleanup(dir); cleanup(home); });

test('entity_kind: validator normalises it; the strict JSON schema and the validator agree on the enum', () => {
  assert.deepEqual(ENUMS.entity_kind, ['named', 'recurring', 'extra', 'crowd']);
  const enumInSchema = SHOT_SCHEMA.schema.properties.characters.items.properties.entity_kind.enum;
  assert.deepEqual(enumInSchema, ENUMS.entity_kind);
  assert.ok(!(SHOT_SCHEMA.schema.properties.characters.items.required ?? []).includes('entity_kind'), 'optional: older answers stay valid');
  const tag = (v) => ({ value: v, basis: 'observed' });
  const base = { shot_id: 's', description: tag('d'), location: { label: tag('x') }, characters: [{ label: tag('Fry'), entity_kind: 'Crowd' }, { label: tag('Man'), entity_kind: 'banana' }], camera: {}, lighting: {}, time_of_day: tag('day') };
  const v = validateAnalysis(base);
  assert.equal(v.value.characters[0].entity_kind, 'crowd'); assert.equal(v.value.characters[1].entity_kind, null);
  assert.ok(v.warnings.some((w) => /entity_kind/.test(w)));
  assert.ok(isCrowdLabel('Crowd of onlookers') && isCrowdLabel('passers-by') && !isCrowdLabel('Fry'));
});

test('continuity: later batches receive the known-entities list; cast hints take canonical names; crowd/extras are excluded; coarse cache key', async () => {
  ctx.p.setConfig({ analyze: { cast: [{ name: 'Philip J. Fry', description: 'orange hair, red jacket' }] } });
  await run(['analyze']);
  const analysisReqs = mock.requests.filter((r) => r.kind === 'analysis');
  assert.ok(analysisReqs.length >= 6);
  assert.ok(!text(analysisReqs[0]).includes('CONTINUITY CONTEXT') || text(analysisReqs[0]).includes('Philip J. Fry'), 'first shot only has the cast hint');
  const later = text(analysisReqs.at(-1));
  assert.match(later, /CONTINUITY CONTEXT/); assert.match(later, /Philip J\. Fry/); assert.match(later, /Bender/);
  assert.ok(!/Passers-by crowd/.test(later.split('CONTINUITY CONTEXT')[1]?.split('Rules:')[0] ?? ''), 'crowd entries are not listed as known characters');
  const ke = buildKnownEntities(ctx.p, ctx.p.config('analyze'));
  assert.equal(ke.characters[0].label, 'Philip J. Fry'); assert.ok(ke.characters.every((c) => c.kind !== 'crowd'));
  // sequential by default: never two analyze calls in flight even though concurrency > 1 was requested
  assert.equal(DEFAULT_CONFIG.analyze.continuity_sequential, true);
  // the evolving list is NOT part of the cache key: re-running after nothing changed is a full cache hit
  const before = mock.calls.chat;
  const r = await run(['analyze'], { force: false });
  assert.equal(mock.calls.chat, before, 'no new calls');
  assert.ok(r.find((x) => x.stage === 'analyze'));
});

test('discovery: crowd entries never become character assets; text verdicts are batched with pair ids and auto-merge is logged and undoable', async () => {
  mock.pairsSeen = 0;
  ctx.p.setSelection({ ...SELECT_ALL });
  ctx.p.setConfig({ assets: { propose_threshold: 0.55, llm_batch_size: 20 } });
  const cb = mock.chatKinds.compare ?? 0;
  const r = await run(['assets_discover']);
  const out = r.find((x) => x.stage === 'assets_discover');
  assert.equal(out.status, 'succeeded');
  const names = C.listAssets(ctx.p, { include_merged: true }).map((a) => a.name);
  assert.ok(!names.some((n) => /crowd|passers/i.test(n) && C.listAssets(ctx.p).find((a) => a.name === n)?.type === 'character'), 'no character asset for the crowd');
  assert.ok((mock.chatKinds.compare ?? 0) - cb <= 2, 'pairs were batched into very few calls');
  // Bender / "Bender Rodriguez" never share a shot and the LLM says same (0.96): auto-merged, listed, undoable
  const merges = C.listMerges(ctx.p);
  const m = merges.find((x) => [x.target.name, x.from.name].some((n) => /Bender/.test(n)));
  assert.ok(m, 'bender pair auto-merged'); assert.equal(m.status, 'auto_merged');
  assert.ok(ctx.p.db.get(`SELECT 1 x FROM audit_log WHERE op='asset.auto_merge' AND actor='system'`));
  // Fry/Leela share a shot: never merged even though the model said "same"
  assert.ok(!merges.some((x) => [x.target.name, x.from.name].includes('Leela')));
  const undone = C.unmergeAssets(ctx.p, { mergeId: m.id });
  assert.equal(undone.restored.merged_into, null);
  assert.equal(C.listMerges(ctx.p, { status: 'auto_merged' }).find((x) => x.id === m.id), undefined);
  // a re-discovery must NOT redo what the user undid
  await run(['assets_discover'], { force: ['assets_discover'] });
  assert.equal(C.listMerges(ctx.p, { status: 'auto_merged' }).find((x) => [x.target.name, x.from.name].some((n) => /Bender/.test(n))), undefined, 'user-undone pair stays separate');
});

test('auto-merge never touches assets a user confirmed, and without an LLM discovery stays proposal-only', async () => {
  const fry = C.listAssets(ctx.p).find((a) => a.name === 'Fry');
  if (fry) C.setStatus(ctx.p, fry.id, 'confirmed');
  const any = C.listMerges(ctx.p, { status: 'all' }).filter((x) => x.kind === 'auto' && x.status === 'auto_merged');
  assert.ok(!any.some((x) => x.target.id === fry?.id || x.from.id === fry?.id));
  ctx.p.setSelection({ image_analysis: SELECT_ALL.image_analysis });   // no text model
  const n0 = C.listMerges(ctx.p, { status: 'all' }).length;
  await run(['assets_discover'], { force: ['assets_discover'] });
  assert.equal(C.listMerges(ctx.p, { status: 'all' }).length, n0, 'deterministic fallback never merges');
});

test('locations before scenes: near-duplicate locations are image-verified and auto-merged; scenes use consolidated ids', async () => {
  ctx.p.setSelection({ ...SELECT_ALL });
  await run(['assets_discover'], { force: ['assets_discover'] });
  const r = await run(['locations_consolidate', 'scenes_identify']);
  const order = r.filter((x) => ['locations_consolidate', 'scenes_identify'].includes(x.stage)).map((x) => x.stage);
  assert.deepEqual(order, ['locations_consolidate', 'scenes_identify']);
  const locs = C.listAssets(ctx.p, { type: 'location' });
  assert.equal(locs.filter((a) => /slurm/i.test(a.name)).length, 1, 'Slurm bar variants merged');
  assert.equal(locs.filter((a) => /planet express/i.test(a.name)).length, 1);
  assert.ok(mock.chatKinds.verify >= 1, 'image-aware verification ran');
});

test('scenes: agreement rule and minimum scene length are explained in scene_boundaries reasons', () => {
  const cfg = { ...DEFAULT_CONFIG.scenes, min_signals: 2 };
  const mk = (i, over = {}) => ({ id: `s${i}`, idx: i, start: i * 2, end: i * 2 + 2, duration: 2, transition_in: 'hard_cut', transition_out: 'hard_cut', location: 'asset:a', characters: new Set(['c1']), tod: 'day', framing: 'wide', analyzed: true, vec: null, ...over });
  const shots = [mk(0), mk(1), mk(2, { location: 'asset:b' })];
  const lone = scoreCut(shots, 2, 0, cfg, { silences: null, dialogue: null, similarity: () => null, locationSimilarity: () => 0 });
  assert.ok(Array.isArray(lone.agreeing));
  // a lone strong signal (new location only) is not a boundary when 2 signals are required
  assert.ok(lone.decision === 'continue' || lone.agreeing.length >= 2, JSON.stringify(lone.reasons.map((r) => [r.signal, r.evidence])));
  // unreliable location evidence has a reduced weight and cannot count as an agreeing signal
  const un = scoreCut(shots, 2, 0, cfg, { silences: null, dialogue: null, similarity: () => null, locationSimilarity: () => 0, locationUnreliable: true });
  const loc = un.reasons.find((r) => r.signal === 'location');
  assert.ok(loc.weight < cfg.weights.location && !un.agreeing.includes('location'));
  // min length: a 1-shot scene shorter than both limits is merged across its weaker boundary
  const s4 = [mk(0), mk(1), mk(2), mk(3)];
  const cuts = [{ score: 0.9, decision: 'boundary', reasons: [] }, { score: 0.7, decision: 'boundary', reasons: [] }, { score: 0.95, decision: 'boundary', reasons: [] }];
  const segs = mergeSmallSegments(s4, cuts, [[0], [1], [2], [3]], { min_scene_shots: 2, min_scene_seconds: 5 });
  assert.ok(segs.length < 4 && segs.every((g) => g.length >= 2), JSON.stringify(segs));
  assert.ok(cuts.some((c) => c.min_length_merge && c.reasons.some((r) => r.signal === 'min_length')));
});

test('scenes identify honours --shots ranges and leaves other shots alone', async () => {
  const before = Object.fromEntries(ctx.p.db.all('SELECT shot_id, scene_id FROM scene_shots').map((r) => [r.shot_id, r.scene_id]));
  const ids = ctx.p.db.all('SELECT id FROM shots ORDER BY start').map((r) => r.id);
  const sel = selectionOf(ctx.p, { shots: `${ids[0]}-${ids[2]}` });
  assert.deepEqual(sel.shotIds, ids.slice(0, 3));
  await run(['scenes_identify'], { extra: { scenes_identify: { shotIds: sel.shotIds } } });
  const after = Object.fromEntries(ctx.p.db.all('SELECT shot_id, scene_id FROM scene_shots').map((r) => [r.shot_id, r.scene_id]));
  for (const id of ids.slice(3)) assert.equal(after[id], before[id], `${id} untouched`);
  assert.ok(ctx.p.db.get(`SELECT 1 x FROM stage_runs WHERE stage='scenes_identify' AND scope LIKE '%@shots:%'`), 'partial run is recorded under its own scope');
});

test('estimates respect --shots and --range, show the selection, and use the images-per-call time model', () => {
  const full = estimateStages(ctx.p, ['analyze', 'scenes_identify'], { force: true });
  const some = estimateStages(ctx.p, ['analyze', 'scenes_identify'], { shots: '1-2', force: true });
  assert.equal(some.selection.shots, 2); assert.ok(some.stages[0].units.to_analyze === 2 && some.stages[0].units.to_analyze < full.stages[0].units.to_analyze);
  const rng = estimateStages(ctx.p, ['analyze'], { range: '0-2.5', force: true });
  assert.equal(rng.selection.shots, 3);   // shots starting in [0, 2.5): 0, 1.2, 2.4
  assert.equal(parseShotsSpec(ctx.p, '1-2').length, 2);
  assert.throws(() => parseShotsSpec(ctx.p, 'shot_9999'), /not found/i);
  const cfg = DEFAULT_CONFIG.ai.timing;
  assert.equal(Math.round(modelSeconds(cfg, {}, 13)), 105, 'calibrated on codex: ~105 s for ~13 images');
  assert.ok(modelSeconds(cfg, {}, 26) > modelSeconds(cfg, {}, 13));
});

test('cap plan: stages that will not fit the remaining cap are listed up-front; windows protect later stages; partial status carries a resume line', async () => {
  const w = stageWindows({ analyze: 0.5, assets_discover: 0.25, scenes_identify: 0.25 }, ['analyze', 'assets_discover', 'scenes_identify']);
  assert.deepEqual(w, { analyze: 0.5, assets_discover: 0.75, scenes_identify: 1 });
  ctx.p.setConfig({ ai: { limits: { total_usd: 0.000001 } } });
  const est = estimateStages(ctx.p, ['analyze', 'assets_discover', 'scenes_identify'], { force: true });
  assert.equal(est.cap_plan.has_caps, true); assert.equal(est.cap_plan.exceeds, true);
  assert.ok(est.cap_plan.wont_fit.includes('analyze') && /PARTIAL|partial/.test(est.cap_plan.message));
  ctx.p.setConfig({ ai: { limits: { total_usd: null } } });
  assert.match(resumeHint('analyze', 'usage_cap'), /re-run: video-studio analyze/);
  const st = pipelineStatus(ctx.p);
  assert.ok(Array.isArray(st.partial));
});

test('refine detector: spike with stable sides is found, a flash or camera shake is not', () => {
  const N = 40, mk = (v) => Float32Array.from({ length: 64 * 36 }, (_, i) => Math.sin(i * v));
  const A = mk(0.3), B = mk(1.7);
  const frames = [], pts = [];
  for (let i = 0; i < N; i++) { frames.push(i < 20 ? A : B); pts.push(i / 25); }
  const cfg = DEFAULT_CONFIG.detect.refine;
  const cuts = findRefinedCuts({ pts, frames }, cfg);
  assert.equal(cuts.length, 1); assert.equal(cuts[0].index, 20);
  const flash = frames.map((f, i) => (i === 20 ? B : A));
  assert.equal(findRefinedCuts({ pts, frames: flash }, cfg).length, 0, 'one-frame flash is not a cut');
});

test('sheets --from-shot/--to-shot only extract frames for those shots', async () => {
  const { importSource } = await import('../src/sources.js');
  const ws2 = ctx.ws, p = ws2.create('sheetsrange');
  await importSource(p, join(dir, 'c.mp4'));
  await runStages(p, ['probe', 'detect']);
  const ids = p.db.all('SELECT id FROM shots ORDER BY start').map((r) => r.id);
  await runStages(p, ['contact_sheets'], { extra: { contact_sheets: { range: { from_shot: ids[1], to_shot: ids[2] } } } });
  const withFrames = p.db.all('SELECT DISTINCT shot_id FROM shot_frames').map((r) => r.shot_id).sort();
  assert.deepEqual(withFrames, [ids[1], ids[2]].sort(), 'frames exist only for the requested range');
});
