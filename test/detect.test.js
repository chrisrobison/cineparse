import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpDir, cleanup, newWorkspace, makeCuts, makeFade, makeDissolve, makeMotion, makeRotate, makeVfr, makeDarkCuts, makeTimelapse, ff, detectVideo, match, snapshot } from './helpers.js';
import { enforceMinDuration } from '../src/detectors/boundaries.js';
import { runStages, detectRange } from '../src/pipeline.js';
import { updateShotMeta, splitShot } from '../src/shots.js';
import { loadPtsIndex } from '../src/stages/probe.js';
import { getDetector, registerDetector, listDetectors } from '../src/detectors/index.js';

let dir, ws, files = {}, truth = {};
const totals = { tp: 0, fp: 0, fn: 0 };
before(async () => {
  dir = tmpDir(); ws = newWorkspace(dir);
  const mk = async (k, fn) => { files[k] = join(dir, `${k}.mp4`); truth[k] = await fn(files[k]); };
  await mk('cuts', makeCuts); await mk('fade', makeFade); await mk('dissolve', makeDissolve);
  await mk('motion', makeMotion); await mk('rotate', makeRotate); await mk('vfr', makeVfr);
  await mk('dark', makeDarkCuts); await mk('timelapse', makeTimelapse);
});
after(() => cleanup(dir));
const acc = (t, name, expected, got, tol) => {
  const m = match(expected, got, tol);
  totals.tp += m.tp; totals.fp += m.fp; totals.fn += m.fn;
  t.diagnostic(`ACCURACY ${name}: expected=${JSON.stringify(expected)} detected=${JSON.stringify(got.map((x) => +x.toFixed(3)))} tp=${m.tp} fp=${m.fp} fn=${m.fn} tolerance=${tol}s`);
  return m;
};

test('hard cuts: exact PTS boundaries (+-1 frame), start/end included', async (t) => {
  const { boundaries, shots, p } = await detectVideo(ws, 'cuts', files.cuts);
  const m = acc(t, 'hard_cuts', truth.cuts.cuts, boundaries, 0.04);
  assert.equal(m.tp, 4); assert.equal(m.fp, 0);
  assert.equal(shots[0].start, 0); assert.equal(shots[0].transition_in, 'start');
  assert.equal(shots.at(-1).end, 10); assert.equal(shots.at(-1).transition_out, 'end');
  assert.ok(shots.slice(1).every((s) => s.transition_in === 'hard_cut'));
  assert.ok(shots.every((s) => s.detection_score >= 0 && s.detection_score <= 1));
  const raw = JSON.parse(shots[1].raw_scores);
  assert.ok(raw.score > 10 && raw.detector === 'scdet', 'raw scdet score preserved');
  assert.equal(shots[1].detector, 'scdet');
  // shots tile the whole source with no gaps
  for (let i = 1; i < shots.length; i++) assert.equal(shots[i].start, shots[i - 1].end);
  assert.deepEqual(p.sources().map((s) => s.end_time), [10]);
});

test('fade through black is detected as fade_out/fade_in with one boundary near the black centre', async (t) => {
  const { boundaries, shots } = await detectVideo(ws, 'fade', files.fade);
  const m = acc(t, 'fade_through_black', truth.fade.boundaries, boundaries, 0.25);
  assert.equal(m.tp, 1); assert.equal(m.fp, 0);
  assert.equal(shots[0].transition_out, 'fade_out');
  assert.equal(shots[1].transition_in, 'fade_in');
});

test('crossfade dissolve is detected as dissolve', async (t) => {
  const { boundaries, shots } = await detectVideo(ws, 'dissolve', files.dissolve);
  const m = acc(t, 'dissolve', truth.dissolve.boundaries, boundaries, 0.25);
  assert.equal(m.tp, 1); assert.equal(m.fp, 0);
  assert.equal(shots[1].transition_in, 'dissolve');
});

test('rapid motion without cuts yields no false positives', async (t) => {
  for (const k of ['motion', 'rotate']) {
    const { boundaries } = await detectVideo(ws, k, files[k]);
    acc(t, `no_cut_${k}`, [], boundaries, 0.1);
    assert.deepEqual(boundaries, [], `${k}: no boundaries expected`);
  }
});

test('variable frame rate: PTS based timestamps and VFR flag', async (t) => {
  const { boundaries, p } = await detectVideo(ws, 'vfr', files.vfr);
  const s = p.sources()[0];
  assert.equal(s.is_vfr, 1);
  assert.equal(s.frame_count, 80);
  const pts = loadPtsIndex(p, s);
  const deltas = new Set(Array.from(pts.slice(1), (v, i) => Math.round((v - pts[i]) * 1000)));
  assert.ok(deltas.has(100) && deltas.has(33), `mixed frame durations expected, got ${[...deltas]}`);
  const m = acc(t, 'vfr_cut', truth.vfr.cuts, boundaries, 0.11);
  assert.equal(m.tp, 1); assert.equal(m.fp, 0);
  assert.ok(Math.abs(boundaries[0] - 2) < 1e-6, `cut lands exactly on a real frame PTS (${boundaries[0]})`);
  assert.ok(pts.includes(boundaries[0]));
  assert.equal(s.end_time, 4);
});

test('overall accuracy summary (precision / recall)', (t) => {
  const precision = totals.tp / (totals.tp + totals.fp), recall = totals.tp / (totals.tp + totals.fn);
  t.diagnostic(`ACCURACY OVERALL: precision=${precision.toFixed(3)} recall=${recall.toFixed(3)} (tp=${totals.tp} fp=${totals.fp} fn=${totals.fn})`);
  assert.ok(precision >= 0.99 && recall >= 0.99);
});

test('enforceMinDuration drops the weakest boundary of the shortest shot', () => {
  const b = [{ time: 1, strength: 0.9 }, { time: 1.2, strength: 0.3 }, { time: 5, strength: 0.5 }];
  const r = enforceMinDuration(b, { start: 0, end: 10, minDuration: 0.5 });
  assert.deepEqual(r.map((x) => x.time), [1, 5]);
  const locked = enforceMinDuration(b, { start: 0, end: 10, minDuration: 0.5, locked: new Set([1.2]) });
  assert.deepEqual(locked.map((x) => x.time), [1.2, 5]);
  assert.deepEqual(enforceMinDuration([{ time: 0.2, strength: 1 }], { start: 0, end: 10, minDuration: 0.5 }), []);
});

test('min_duration is honoured end-to-end', async () => {
  const { shots } = await detectVideo(ws, 'cuts-min', files.cuts, { overrides: { detect: { min_duration: 3 } } });
  assert.ok(shots.every((s) => s.duration >= 3 - 1e-6), shots.map((s) => s.duration).join());
});

test('manual shots survive re-detection (changed config) and keep their ids', async () => {
  const { p } = await detectVideo(ws, 'preserve', files.cuts);
  const sid = p.sources()[0].id;
  const [, b] = p.db.all('SELECT * FROM shots ORDER BY start');
  splitShot(p, b.id, 3);
  const manualRows = p.db.all(`SELECT id,start,end FROM shots WHERE review_status='manual' ORDER BY start`);
  assert.equal(manualRows.length, 2);
  updateShotMeta(p, p.db.get('SELECT id FROM shots WHERE start=0').id, { review_status: 'reviewed', notes: 'keep me' });
  await runStages(p, ['detect'], { overrides: { detect: { threshold: 20 } }, sourceIds: [sid] });
  const after = snapshot(p).shots;
  for (const m of manualRows) { const r = after.find((s) => s.id === m.id); assert.ok(r, `${m.id} still exists`); assert.equal(r.start, m.start); assert.equal(r.end, m.end); assert.equal(r.review_status, 'manual'); }
  const first = after.find((s) => s.start === 0);
  assert.equal(first.notes, 'keep me'); assert.equal(first.review_status, 'reviewed');
  assert.ok(after.some((s) => s.start === 3), 'manual boundary at 3s preserved');
  for (let i = 1; i < after.length; i++) assert.equal(after[i].start, after[i - 1].end);
});

test('range re-detection replaces only non-manual shots inside the range', async () => {
  const { p } = await detectVideo(ws, 'range', files.cuts);
  const sid = p.sources()[0].id;
  // a manual boundary at 5s (inside the 4-6 shot) must survive; the hard cut at 6 is re-detected, 2 and 8 untouched
  splitShot(p, p.db.get('SELECT id FROM shots WHERE start=4').id, 5);
  const before = snapshot(p).shots.map((s) => [s.id, s.start]);
  await detectRange(p, { sourceId: sid, range: '3.5-7', overrides: { threshold: 15 } });
  const after = snapshot(p).shots;
  assert.deepEqual(after.map((s) => s.start), [0, 2, 4, 5, 6, 8]);
  for (const [id, start] of before) assert.equal(after.find((s) => s.start === start)?.id, id, `stable id for shot at ${start}`);
  const runs = p.db.all(`SELECT scope FROM stage_runs WHERE stage='detect'`).map((r) => r.scope);
  assert.ok(runs.some((s) => s.includes('@3.5-7')), 'range run recorded with its own scope');
  // range detection without a prior full detection is refused
  const p2 = ws.create('range-empty');
  const { importSource } = await import('../src/sources.js');
  await importSource(p2, files.cuts);
  await assert.rejects(detectRange(p2, { sourceId: p2.sources()[0].id, range: '1-5' }), /full detection/);
});

test('timeline offset: source whose PTS does not start at 0 is normalised to start at 0', async (t) => {
  const off = join(dir, 'offset.mp4');
  await ff(['-i', files.cuts, '-c', 'copy', '-output_ts_offset', '5', '-muxdelay', '0', off]);
  const { boundaries, p, shots } = await detectVideo(ws, 'offset', off);
  const s = p.sources()[0];
  t.diagnostic(`offset source start_time=${s.start_time} end_time=${s.end_time}`);
  const m = match(truth.cuts.cuts, boundaries, 0.05);
  assert.equal(m.tp, 4, `boundaries ${boundaries}`);
  assert.equal(shots[0].start, 0);
});

test('range detection works on an offset source too', async () => {
  const off = join(dir, 'offset.mp4');
  const { p } = await detectVideo(ws, 'offset-range', off);
  await detectRange(p, { sourceId: p.sources()[0].id, range: '3-7' });
  assert.deepEqual(snapshot(p).boundaries.map((x) => Math.round(x)), [2, 4, 6, 8]);
});

test('detector registry: unknown detector is a clear error; custom detectors can be registered', async () => {
  assert.throws(() => getDetector('transnetv2'), /Unknown detector "transnetv2".*scdet/);
  registerDetector({ name: 'fixed-test', version: 1, async detect() { return { boundaries: [{ time: 5, strength: 0.5, kind: 'hard_cut', in_type: 'hard_cut', out_type: 'hard_cut', raw: { fixed: true } }], meta: {} }; } });
  assert.ok(listDetectors().some((d) => d.name === 'fixed-test'));
  const { boundaries } = await detectVideo(ws, 'custom', files.cuts, { overrides: { detect: { detector: 'fixed-test' } } });
  assert.deepEqual(boundaries, [5]);
});

test('refine pass: hard cuts inside dark low-contrast footage that scdet misses are found, marked detector=refine', async (t) => {
  const off = await detectVideo(ws, 'dark_off', files.dark, { overrides: { detect: { refine: { enabled: false } } } });
  assert.deepEqual(off.boundaries, [], 'scdet alone misses the dark cuts (this is why the pass exists)');
  const on = await detectVideo(ws, 'dark_on', files.dark);
  const m = acc(t, 'dark_low_contrast', truth.dark.cuts, on.boundaries, 0.08);
  assert.equal(m.tp, 2); assert.equal(m.fp, 0);
  assert.ok(on.shots.slice(1).every((s) => s.detector === 'refine' && s.transition_in === 'refined_cut'), 'added boundaries carry a distinct detector and transition');
  assert.equal(on.shots[0].transition_out, 'refined_cut');
  assert.equal(JSON.parse(on.shots[1].raw_scores).detector, 'refine');
});

test('refine pass: a time-lapse behind a static subject does not split into many shots; precision stays 1.0 on the other fixtures', async (t) => {
  const on = await detectVideo(ws, 'tl_on', files.timelapse);
  assert.equal(on.shots.length, 1, `got ${on.boundaries}`);
  const off = await detectVideo(ws, 'tl_off', files.timelapse, { overrides: { detect: { refine: { enabled: true, timelapse_guard: false } } } });
  assert.ok(off.shots.length > 2, 'without the guard the changing background is split (fixture sanity)');
  const { boundaries } = await detectVideo(ws, 'cuts_refine', files.cuts);
  assert.equal(match(truth.cuts.cuts, boundaries, 0.04).fp, 0);
});

test('refine pass never alters manual shots on re-detection', async () => {
  const p = (await detectVideo(ws, 'dark_manual', files.dark)).p;
  const src = p.sources()[0].id;
  const first = p.db.get('SELECT id FROM shots ORDER BY start LIMIT 1').id;
  splitShot(p, first, 1);
  await runStages(p, ['detect'], { force: true, overrides: { detect: { refine: { enabled: true, min_shot_seconds: 0.6 } } } });
  const manual = p.db.all(`SELECT start FROM shots WHERE review_status='manual' OR detector='manual' ORDER BY start`);
  assert.ok(manual.some((s) => Math.abs(s.start - 1) < 1e-3), 'the manual split at 1.0 s survives');
});
