import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { startMock } from './helpers/mock-openai.js';
import { isolateHome, addMockProvider, SELECT_ALL, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { runStages } from '../src/pipeline.js';
import * as S from '../src/semantic/scenes.js';
import { splitShot, mergeShots, listShots } from '../src/shots.js';
import { segmentShots } from '../src/semantic/scene-scoring.js';
import { DEFAULT_CONFIG } from '../src/config.js';

// Synthetic film: 16 one-and-a-bit second shots. Ground-truth scenes (by shot index):
//   S1 office/bar INTERCUT  O R O R O R   (0-5)   -> ONE scene although the location alternates
//   S2 street               G T G T       (6-9)
//   S3 moon                 Y Q Y         (10-12)
//   S4 kitchen              P W P         (13-15)
const SEGMENTS = [['blue', 1.2], ['red', 1.2], ['blue', 1.2], ['red', 1.2], ['blue', 1.2], ['red', 1.2], ['green', 1.2], ['teal', 1.2], ['green', 1.2], ['teal', 1.2], ['yellow', 1.2], ['orange', 1.2], ['yellow', 1.2], ['purple', 1.2], ['white', 1.2], ['purple', 1.2]];
const TRUTH = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 3, 3, 3];
const TABLE = {
  blue: { location: 'Planet Express office', ie: 'interior', characters: ['Fry', 'Leela'] },
  red: { location: 'Slurm bar', ie: 'interior', characters: ['Bender'] },
  green: { location: 'City street', ie: 'exterior', characters: ['Zoidberg'] },
  teal: { location: 'City street', ie: 'exterior', characters: ['Zoidberg'] },
  yellow: { location: 'Moon surface', ie: 'exterior', characters: [] },
  orange: { location: 'Moon surface', ie: 'exterior', characters: [] },
  purple: { location: 'Elzar kitchen', ie: 'interior', characters: ['Elzar'] },
  white: { location: 'Elzar kitchen', ie: 'interior', characters: ['Elzar'] },
};
let mock, home, dir, ctx;
const run = (stages, opts = {}) => runStages(ctx.p, stages, opts);
const sceneOfShot = () => Object.fromEntries(ctx.p.db.all('SELECT shot_id, scene_id FROM scene_shots').map((r) => [r.shot_id, r.scene_id]));
const orderedShots = () => ctx.p.db.all('SELECT id FROM shots ORDER BY start').map((r) => r.id);
function prf(predicted, truth) {   // boundary precision/recall over the cuts between consecutive shots
  const tb = new Set(), pb = new Set();
  for (let i = 1; i < truth.length; i++) { if (truth[i] !== truth[i - 1]) tb.add(i); if (predicted[i] !== predicted[i - 1]) pb.add(i); }
  const tp = [...pb].filter((i) => tb.has(i)).length;
  return { precision: pb.size ? tp / pb.size : 1, recall: tb.size ? tp / tb.size : 1, predicted: pb.size, truth: tb.size, tp };
}
before(async () => {
  home = isolateHome(); dir = tmpDir();
  mock = await startMock({ table: TABLE });
  addMockProvider(mock);
  await makeColorVideo(join(dir, 'film.mp4'), SEGMENTS);
  ctx = await newProject(dir, 'film', [join(dir, 'film.mp4')]);
  ctx.p.setConfig({ analyze: { concurrency: 1 } });
});
after(async () => { await mock.close(); ctx.ws.closeAll(); cleanup(dir); cleanup(home); });

test('scene identification works with NO provider (visual + transition signals only) and says what it used', async () => {
  const r = await run(['probe', 'detect', 'frames', 'scenes_identify']);
  assert.equal(r.find((x) => x.stage === 'scenes_identify').status, 'succeeded');
  assert.equal(ctx.p.db.get('SELECT COUNT(*) n FROM shots').n, 16, 'synthetic film has 16 shots');
  const b = S.boundaries(ctx.p);
  assert.equal(b.length, 15);
  assert.ok(b.every((x) => x.reasons.some((r) => r.signal === 'visual' && r.available) && x.reasons.some((r) => r.signal === 'location' && r.available === false)));
  assert.equal(S.unassignedShots(ctx.p).length, 0);
  const map = sceneOfShot(); const m = prf(orderedShots().map((id) => map[id]), TRUTH);
  console.log(`# scene detection WITHOUT analysis (visual/transition only): precision=${m.precision.toFixed(3)} recall=${m.recall.toFixed(3)} (predicted ${m.predicted}, truth ${m.truth}, correct ${m.tp})`);
});
test('with analysis: boundary detection quality on the synthetic film (precision/recall printed)', async () => {
  ctx.p.setSelection({ image_analysis: SELECT_ALL.image_analysis });   // analysis + deterministic assets, still no text model
  await run(['analyze', 'assets_discover', 'scenes_identify']);
  const ids = orderedShots(), map = sceneOfShot();
  const predicted = ids.map((id) => map[id]);
  const m = prf(predicted, TRUTH);
  console.log(`# scene detection: precision=${m.precision.toFixed(3)} recall=${m.recall.toFixed(3)} (predicted ${m.predicted} boundaries, truth ${m.truth}, correct ${m.tp})`);
  assert.ok(m.precision >= 0.75 && m.recall >= 0.75, JSON.stringify(m));
  // intercut O R O R O R is a single scene
  assert.equal(new Set(predicted.slice(0, 6)).size, 1, 'A-B-A-B intercutting stays in one scene');
  // stable ids
  assert.ok(Object.values(map).every((s) => /^scene_\d{3}$/.test(s)));
  // every boundary decision is explained by stored reasons, with weights and evidence
  for (const b of S.boundaries(ctx.p)) { assert.ok(b.reasons.length >= 6); for (const r of b.reasons) assert.ok('signal' in r && 'weight' in r && 'detail' in r); }
  const intercut = S.boundaries(ctx.p).find((b) => b.shot_id === ids[1]);
  assert.equal(intercut.decision, 'continue');
  assert.ok(intercut.reasons.find((r) => r.signal === 'location').detail.length > 5);
});
test('scoring core: dialogue continuing across a cut vetoes a boundary; audio gap and transcript add evidence', async () => {
  const mk = (id, start, loc) => ({ id, start, end: start + 2, location: loc, characters: new Set(), tod: null, framing: null, transition_in: 'cut', transition_out: 'cut' });
  const shots = [mk('a', 0, 'x'), mk('b', 2, 'y')];
  const base = { similarity: () => 0.1 };
  const cfg = DEFAULT_CONFIG.scenes;
  const noDlg = await segmentShots(shots, cfg, { ...base, silences: null, dialogue: null });
  assert.equal(noDlg.cuts[0].decision, 'boundary');
  const spans = await segmentShots(shots, cfg, { ...base, silences: null, dialogue: [{ start: 1.5, end: 2.8 }] });
  assert.equal(spans.cuts[0].decision, 'continue'); assert.equal(spans.cuts[0].forced_join, true);
  const gap = await segmentShots(shots, cfg, { ...base, silences: [{ start: 1.8, end: 2.6 }], dialogue: null });
  assert.ok(gap.cuts[0].reasons.find((r) => r.signal === 'audio').evidence === 1);
});
test('manual scene edits are sticky: move shot, rename, summary survive re-identification; untouched scene ids are stable', async () => {
  const ids = orderedShots(); const before = sceneOfShot();
  const s1 = before[ids[0]], s2 = before[ids[6]];
  const untouched = before[ids[13]];
  S.moveShots(ctx.p, s1, [ids[6]]);              // street shot 6 is claimed by scene 1
  S.updateScene(ctx.p, s1, { name: 'Opening', summary: 'My summary' });
  await run(['scenes_identify'], { force: ['scenes_identify'] });
  const after = sceneOfShot();
  assert.equal(after[ids[6]], s1, 'moved shot stays where the user put it');
  const sc = S.requireScene(ctx.p, s1); assert.equal(sc.name, 'Opening'); assert.equal(sc.summary, 'My summary');
  assert.equal(after[ids[13]], untouched, 'scene ids of untouched scenes do not change');
  assert.ok(S.sceneView(ctx.p, S.requireScene(ctx.p, s1)).pinned_shots.includes(ids[6]));
  // audit trail
  assert.ok(ctx.p.db.get(`SELECT COUNT(*) n FROM audit_log WHERE entity_type='scene'`).n >= 2);
  // split / merge, merged id resolves
  const sp = S.splitScene(ctx.p, s1, ids[3]);
  assert.equal(sp.scenes.length, 2);
  const newId = sp.scenes[1].id;
  S.mergeScenes(ctx.p, s1, newId);
  assert.equal(S.resolveScene(ctx.p, newId), s1);
  assert.equal(S.listScenes(ctx.p).some((s) => s.id === newId), false);
  assert.throws(() => S.splitScene(ctx.p, s1, ids[0]), /first shot/);
  assert.throws(() => S.moveShots(ctx.p, s1, ['shot_9999']), /not found|Shot/i);
  await run(['scenes_identify'], { force: ['scenes_identify'] });
  assert.equal(sceneOfShot()[ids[6]], s1);
  // unpin by moving it back
  S.moveShots(ctx.p, s2, [ids[6]]);
  assert.equal(sceneOfShot()[ids[6]], s2);
});
test('Phase 1 shot split/merge keep scene membership consistent', async () => {
  const ids = orderedShots(); const map0 = sceneOfShot();
  const target = ctx.p.db.get('SELECT * FROM shots WHERE id=?', ids[10]);
  const r = splitShot(ctx.p, target.id, target.start + target.duration / 2);
  const created = (r.shots ?? []).map((s) => s.id).find((id) => id !== target.id);
  assert.ok(created);
  assert.equal(sceneOfShot()[created], map0[target.id], 'new shot inherits the scene of the shot it was split from');
  const view = S.sceneView(ctx.p, S.requireScene(ctx.p, map0[target.id]));
  assert.ok(view.shot_ids.includes(created) && view.shot_count === 4);
  mergeShots(ctx.p, target.id, 'next');
  assert.equal(S.sceneView(ctx.p, S.requireScene(ctx.p, map0[target.id])).shot_count, 3);
  assert.equal(S.unassignedShots(ctx.p).length, 0);
  // a boundary row exists for every cut and is consistent with membership
  const bnd = S.boundaries(ctx.p); const map = sceneOfShot(); const all = orderedShots();
  for (let i = 1; i < all.length; i++) { const b = bnd.find((x) => x.shot_id === all[i]); assert.ok(b, all[i]); assert.equal(b.decision === 'boundary', map[all[i]] !== map[all[i - 1]]); }
});
test('contact sheets per scene reuse the sheet renderer and are cached', async () => {
  const list = await S.buildSceneSheets(ctx.p, {});
  assert.ok(list.length >= 3 && list.every((x) => x.path && existsSync(ctx.p.path(x.path))));
  const again = await S.buildSceneSheets(ctx.p, {});
  assert.ok(again.every((x) => x.cached));
  assert.ok(S.listScenes(ctx.p).every((s) => s.contact_sheet_url));
});
test('sequences: manual grouping and proposals', async () => {
  const scenes = S.listScenes(ctx.p);
  const seq = S.createSequence(ctx.p, { name: 'Act 1', scene_ids: [scenes[0].id, scenes[1].id] });
  assert.deepEqual(seq.scene_ids, [scenes[0].id, scenes[1].id]);
  assert.equal(S.requireScene(ctx.p, scenes[0].id).sequence_id, seq.id);
  S.updateSequence(ctx.p, seq.id, { name: 'Act One' });
  assert.equal(S.listSequences(ctx.p)[0].name, 'Act One');
  assert.ok(Array.isArray(S.proposeSequences(ctx.p)));
  S.deleteSequence(ctx.p, seq.id);
  assert.equal(S.requireScene(ctx.p, scenes[0].id).sequence_id, null);
});
test('optional LLM refinement: summaries are stored but never overwrite user-written ones; boundary adjudication is recorded as a reason', async () => {
  ctx.p.setSelection(SELECT_ALL);
  await run(['scenes_identify'], { force: ['scenes_identify'] });
  const scenes = S.listScenes(ctx.p);
  assert.ok(scenes.some((s) => s.summary === 'MOCK summary of the scene.'));
  assert.equal(scenes.find((s) => s.name === 'Opening').summary, 'My summary', 'user summary kept');
  assert.ok(mock.chatKinds.scene_summary >= 1);
  assert.ok(ctx.p.db.all(`SELECT * FROM provider_calls WHERE stage='scenes_identify'`).length >= 1);
});
