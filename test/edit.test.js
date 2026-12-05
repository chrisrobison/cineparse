import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { tmpDir, cleanup, newWorkspace, makeCuts, detectVideo, snapshot } from './helpers.js';
import { splitShot, mergeShots, insertBoundary, removeBoundary, moveBoundary, updateShotMeta, listShots } from '../src/shots.js';
import { runStages } from '../src/pipeline.js';

let dir, ws, file, n = 0;
before(async () => { dir = tmpDir(); ws = newWorkspace(dir); file = join(dir, 'cuts.mp4'); await makeCuts(file); });
after(() => cleanup(dir));
const fresh = async (stages = ['probe', 'detect']) => (await detectVideo(ws, `edit-${++n}`, file, { stages })).p;
const starts = (p) => snapshot(p).shots.map((s) => s.start);

test('split: manual status, stable left id, new right id, frames invalidated only for the edited shot', async () => {
  const p = await fresh(['probe', 'detect', 'frames']);
  const [s1, s2] = snapshot(p).shots;
  assert.equal(p.db.get('SELECT COUNT(*) n FROM shot_frames WHERE shot_id=?', s2.id).n, 5);
  const r = splitShot(p, s2.id, 3.0);
  assert.deepEqual(starts(p), [0, 2, 3, 4, 6, 8]);
  assert.equal(r.shots[0].id, s2.id); assert.notEqual(r.shots[1].id, s1.id);
  assert.equal(r.shots[0].review_status, 'manual'); assert.equal(r.shots[1].review_status, 'manual');
  assert.equal(r.shots[0].transition_out, 'manual'); assert.equal(r.shots[1].transition_in, 'manual');
  assert.equal(r.shots[1].transition_out, 'hard_cut', 'right half inherits the original outgoing transition');
  assert.equal(p.db.get('SELECT COUNT(*) n FROM shot_frames WHERE shot_id=?', s2.id).n, 0, 'edited shot frames dropped');
  assert.equal(p.db.get('SELECT COUNT(*) n FROM shot_frames WHERE shot_id=?', s1.id).n, 5, 'untouched shot keeps frames');
  assert.equal(p.unit('frames', s2.id), undefined);
  assert.ok(p.unit('frames', s1.id));
  // re-extract only processes the 2 affected shots
  const res = await runStages(p, ['frames']);
  const out = JSON.parse(p.db.get(`SELECT output FROM stage_runs WHERE stage='frames' ORDER BY id DESC LIMIT 1`).output);
  assert.equal(res.at(-1).status, 'succeeded');
  assert.equal(out.processed, 2); assert.equal(out.skipped, 4);
});

test('split snaps to a real frame and rejects invalid times', async () => {
  const p = await fresh();
  const s2 = snapshot(p).shots[1];
  const r = splitShot(p, s2.id, 2.5004);
  assert.ok(Math.abs(r.shots[1].start - 2.52) < 1e-6, `snapped to frame PTS (got ${r.shots[1].start})`);
  assert.throws(() => splitShot(p, s2.id, 5), /not inside/);
  assert.throws(() => splitShot(p, s2.id, 2.0), /not inside/);
  assert.throws(() => splitShot(p, 'shot_9999', 1), /not found/);
});

test('insert boundary at time (finds containing shot)', async () => {
  const p = await fresh();
  insertBoundary(p, p.sources()[0].id, 9);
  assert.deepEqual(starts(p), [0, 2, 4, 6, 8, 9]);
  assert.throws(() => insertBoundary(p, p.sources()[0].id, 9), /already exists/);
});

test('merge next/prev keeps first id, extends range, drops the other shot and its files', async () => {
  const p = await fresh(['probe', 'detect', 'frames']);
  const [s1, s2, s3] = snapshot(p).shots;
  const r = mergeShots(p, s2.id, 'next');
  assert.deepEqual(starts(p), [0, 2, 6, 8]);
  assert.equal(r.shot.id, s2.id); assert.equal(r.shot.end, 6); assert.deepEqual(r.removed, [s3.id]);
  assert.equal(r.shot.review_status, 'manual'); assert.equal(r.shot.transition_out, 'hard_cut');
  assert.ok(!existsSync(p.path('shots', s3.id)), 'removed shot dir deleted');
  const r2 = mergeShots(p, s2.id, 'prev');
  assert.equal(r2.shot.id, s1.id); assert.equal(r2.shot.start, 0);
  assert.throws(() => mergeShots(p, s1.id, 'prev'), /no prev shot/);
  assert.throws(() => mergeShots(p, s1.id, 'sideways'), /direction/);
});

test('remove boundary == merge with previous', async () => {
  const p = await fresh();
  removeBoundary(p, p.sources()[0].id, 4);
  assert.deepEqual(starts(p), [0, 2, 6, 8]);
  assert.throws(() => removeBoundary(p, p.sources()[0].id, 0), /No removable boundary/);
  assert.throws(() => removeBoundary(p, p.sources()[0].id, 5), /No removable boundary/);
});

test('move boundary updates both neighbours; limits enforced', async () => {
  const p = await fresh(['probe', 'detect', 'frames']);
  const [s1, s2, s3] = snapshot(p).shots;
  const r = moveBoundary(p, s2.id, 'start', 2.4);
  assert.ok(Math.abs(r.shots[0].end - 2.4) < 1e-6 && Math.abs(r.shots[1].start - 2.4) < 1e-6);
  assert.deepEqual(r.shots.map((s) => s.review_status), ['manual', 'manual']);
  assert.equal(r.shots[0].id, s1.id);
  assert.equal(p.db.get('SELECT COUNT(*) n FROM shot_frames WHERE shot_id=?', s3.id).n, 5, 'non-adjacent shot untouched');
  assert.throws(() => moveBoundary(p, s2.id, 'start', 4.5), /strictly between/);
  assert.throws(() => moveBoundary(p, s1.id, 'start', 0.5), /no previous shot/);
  assert.throws(() => moveBoundary(p, s2.id, 'middle', 3), /edge/);
  moveBoundary(p, s2.id, 'end', 5);
  assert.equal(snapshot(p).shots[2].start, 5);
});

test('metadata edits and filters; derived files are written from the database', async () => {
  const p = await fresh(['probe', 'detect', 'frames']);
  const s2 = snapshot(p).shots[1];
  const r = updateShotMeta(p, s2.id, { review_status: 'reviewed', notes: 'hero shot', tags: ['a', 'b'] });
  assert.equal(r.review_status, 'reviewed'); assert.deepEqual(r.tags, ['a', 'b']);
  assert.throws(() => updateShotMeta(p, s2.id, { review_status: 'bogus' }), /review_status/);
  assert.throws(() => updateShotMeta(p, s2.id, {}), /nothing to update/);
  assert.equal(listShots(p, { review_status: 'reviewed' }).total, 1);
  assert.equal(listShots(p, { q: 'hero' }).total, 1);
  assert.equal(listShots(p, { from: 3, to: 5 }).total, 2);
  assert.equal(listShots(p, { transition: 'hard_cut', min_duration: 1.5 }).total, 5);
  assert.equal(listShots(p, { limit: 2, offset: 1 }).rows.length, 2);
  const meta = JSON.parse(readFileSync(p.path('shots', s2.id, 'metadata.json'), 'utf8'));
  assert.equal(meta.notes, 'hero shot'); assert.equal(meta.frames.length, 5);
  const proj = JSON.parse(readFileSync(p.path('project.json'), 'utf8'));
  assert.equal(proj.shots.find((s) => s.id === s2.id).review_status, 'reviewed');
});
