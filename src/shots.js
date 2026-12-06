// Shot persistence: detection application (preserving manual work) and manual editing operations.

import { j, unj } from './db/db.js';
import { enforceMinDuration } from './detectors/boundaries.js';
import { loadPtsIndex } from './stages/probe.js';
import { nearestIndex, round6 } from './util/time.js';
import { badRequest, notFound, StudioError } from './util/errors.js';
import { shotJson } from './shotjson.js';
import { writeDerived, writeShotMetadata } from './derived.js';
import { inheritSceneMembership, onShotsChanged } from './semantic/scenes.js';

const now = () => new Date().toISOString();
const EPS = 1e-4;
export const LOCKED = ['manual', 'reviewed'];

export function getShot(project, id) {
  const s = project.db.get('SELECT * FROM shots WHERE id=?', id);
  if (!s) throw notFound(`Shot ${id}`);
  return s;
}
export const shotsOf = (project, sourceId) => project.db.all('SELECT * FROM shots WHERE source_id=? ORDER BY start', sourceId);

function snapTime(project, source, t) {
  if (!source.pts_index) return round6(t);
  const idx = loadPtsIndex(project, source);
  const i = nearestIndex(idx, t);
  return i < 0 ? round6(t) : idx[i];
}

function reindex(project, sourceId) {
  const rows = shotsOf(project, sourceId);
  rows.forEach((r, i) => { if (r.idx !== i + 1) project.db.run('UPDATE shots SET idx=? WHERE id=?', i + 1, r.id); });
}

/** Drop frames + caches of shots whose geometry changed (selective invalidation). */
export function resetShotOutputs(project, ids) {
  for (const id of ids) {
    project.db.run('DELETE FROM shot_frames WHERE shot_id=?', id);
    project.clearUnits('frames', [id]);
    project.clearUnits('previews', [id]);
    project.removePath(`shots/${id}/frames`);
    project.removePath(`shots/${id}/thumbnail.jpg`);
    project.removePath(`shots/${id}/preview.mp4`);
    project.removePath(`shots/${id}/preview.gif`);
  }
}
function deleteShots(project, ids) {
  for (const id of ids) {
    project.clearUnits('frames', [id]); project.clearUnits('previews', [id]);
    project.db.run('DELETE FROM shots WHERE id=?', id);
    project.removePath(`shots/${id}`);
  }
}

function insertShot(project, o) {
  const t = now();
  project.db.run(`INSERT INTO shots(id,source_id,idx,start,end,duration,detection_score,transition_in,transition_out,review_status,detector,raw_scores,params,notes,tags,revision,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  o.id, o.source_id, o.idx ?? 0, o.start, o.end, round6(o.end - o.start), o.detection_score ?? null, o.transition_in, o.transition_out, o.review_status ?? 'auto',
  o.detector ?? null, j(o.raw_scores ?? null), j(o.params ?? null), o.notes ?? '', j(o.tags ?? []), 1, t, t);
}

/**
 * Apply detector boundaries to a source.
 *  - Shots with review_status manual/reviewed are never modified or removed.
 *  - With `range`, only non-locked shot boundaries inside (from,to) are replaced.
 *  - Shot ids are stable: an interval with identical start inherits/keeps the id.
 */
export function applyDetection(project, sourceId, { boundaries, range = null, detector, params, minDuration = 0 }) {
  const source = project.sourceRow(sourceId);
  if (!source.end_time) throw new StudioError('Source has not been probed', { code: 'NOT_PROBED' });
  const endT = source.end_time;
  const from = range ? range.from : 0, to = range ? range.to : endT;
  return project.db.tx(() => {
    const existing = shotsOf(project, sourceId);
    const locked = existing.filter((s) => LOCKED.includes(s.review_status));
    const lockedTimes = new Set();
    for (const s of locked) { if (s.start > EPS) lockedTimes.add(s.start); if (s.end < endT - EPS) lockedTimes.add(s.end); }
    const insideLocked = (t) => locked.some((s) => t > s.start - EPS && t < s.end + EPS);

    const kept = [];
    existing.forEach((s, i) => {
      if (i === 0) return;
      const t = s.start;
      const outside = t <= from + EPS || t >= to - EPS;
      if (outside || lockedTimes.has(t)) {
        const prev = existing[i - 1];
        kept.push({ time: t, strength: s.detection_score ?? 0.5, in_type: s.transition_in, out_type: prev.transition_out, raw: unj(s.raw_scores), keptRow: true });
      }
    });
    const keptTimes = new Set(kept.map((k) => k.time));
    const fresh = boundaries.filter((b) => b.time > EPS && b.time < endT - EPS && b.time > from - EPS && b.time < to + EPS && !insideLocked(b.time) && ![...keptTimes].some((k) => Math.abs(k - b.time) < EPS));
    const finalB = enforceMinDuration([...kept, ...fresh], { start: 0, end: endT, minDuration, locked: keptTimes });

    // build intervals
    const times = [0, ...finalB.map((b) => b.time), endT];
    const claimed = new Set();
    const byStart = new Map(existing.map((s) => [round6(s.start), s]));
    const touched = [], created = [], removedIds = [];
    const intervals = [];
    for (let i = 0; i < times.length - 1; i++) {
      const b = i === 0 ? null : finalB[i - 1], nb = i < finalB.length ? finalB[i] : null;
      intervals.push({ start: times[i], end: times[i + 1], b, nb });
    }
    // pass 1: exact matches / same-start inheritance
    const assign = new Array(intervals.length).fill(null);
    intervals.forEach((iv, k) => {
      const ex = byStart.get(round6(iv.start));
      if (ex && !claimed.has(ex.id) && (Math.abs(ex.end - iv.end) < EPS || !LOCKED.includes(ex.review_status))) { assign[k] = ex; claimed.add(ex.id); }
    });
    const rawFor = (b) => (b ? { kind: b.kind ?? b.raw?.kind ?? 'hard_cut', ...(b.raw ?? {}) } : { kind: 'start' });
    intervals.forEach((iv, k) => {
      const ex = assign[k];
      const fields = {
        transition_in: iv.b ? iv.b.in_type : 'start', transition_out: iv.nb ? iv.nb.out_type : 'end',
        detection_score: iv.b ? round6(iv.b.strength) : 1, raw_scores: rawFor(iv.b), detector: iv.b?.detector ?? detector,
      };
      if (ex) {
        if (LOCKED.includes(ex.review_status)) return;
        const geom = Math.abs(ex.end - iv.end) > EPS;
        project.db.run(`UPDATE shots SET end=?, duration=?, transition_in=?, transition_out=?, detection_score=?, raw_scores=?, detector=?, params=?, revision=revision+?, updated_at=? WHERE id=?`,
          iv.end, round6(iv.end - iv.start), fields.transition_in, fields.transition_out, fields.detection_score, j(fields.raw_scores), fields.detector, j(params), geom ? 1 : 0, now(), ex.id);
        if (geom) touched.push(ex.id);
      } else {
        const id = project.nextId('shot');
        insertShot(project, { id, source_id: sourceId, start: iv.start, end: iv.end, ...fields, params, review_status: 'auto' });
        created.push(id);
      }
    });
    for (const ex of existing) if (!claimed.has(ex.id)) { if (LOCKED.includes(ex.review_status)) continue; removedIds.push(ex.id); }
    // locked shots not matched by an interval can't happen (their boundaries are locked), but guard anyway
    if (touched.length) resetShotOutputs(project, touched);
    deleteShots(project, removedIds);
    reindex(project, sourceId);
    onShotsChanged(project, sourceId);   // Phase 2: scene membership of deleted shots is gone (cascade); new shots stay unassigned until scenes_identify
    const total = project.db.get('SELECT COUNT(*) n FROM shots WHERE source_id=?', sourceId).n;
    project.touch();
    const summary = { source_id: sourceId, total, created: created.length, changed: touched.length, removed: removedIds.length, preserved_manual: locked.length };
    return { summary, created, touched, removedIds };
  });
}

function afterEdit(project, op, sourceId, { affected = [], removed = [], created = [] }) {
  project.touch();
  onShotsChanged(project, sourceId);
  writeDerived(project, { shotIds: [...affected, ...created] });
  project.recordEvent('shots.changed', { op, source_id: sourceId, affected, removed, created });
  project.emit('shots.changed', { op, source_id: sourceId, affected, removed, created });
}

function mark(project, ids, extra = '') {
  for (const id of ids) project.db.run(`UPDATE shots SET review_status='manual', revision=revision+1, updated_at=? ${extra} WHERE id=?`, now(), id);
}

export function splitShot(project, shotId, time) {
  const s = getShot(project, shotId);
  const source = project.sourceRow(s.source_id);
  if (typeof time !== 'number' || Number.isNaN(time)) throw badRequest('time (seconds) required');
  const t = snapTime(project, source, time);
  if (!(t > s.start + EPS && t < s.end - EPS)) throw badRequest(`Split time ${time}s is not inside ${shotId} (${s.start}-${s.end}) after snapping to a frame boundary`);
  const newId = project.nextId('shot');
  project.db.tx(() => {
    insertShot(project, { id: newId, source_id: s.source_id, start: t, end: s.end, detection_score: 1, transition_in: 'manual', transition_out: s.transition_out, review_status: 'manual', detector: 'manual', raw_scores: { kind: 'manual', op: 'split', from: shotId }, params: null, notes: '', tags: [] });
    project.db.run(`UPDATE shots SET end=?, duration=?, transition_out='manual' WHERE id=?`, t, round6(t - s.start), shotId);
    mark(project, [shotId]);
    resetShotOutputs(project, [shotId, newId]);
    reindex(project, s.source_id);
    inheritSceneMembership(project, shotId, newId);   // rule: the new shot joins the scene of the shot it was split from
  });
  afterEdit(project, 'split', s.source_id, { affected: [shotId], created: [newId] });
  return { shots: [getShot(project, shotId), getShot(project, newId)].map((r) => shotJson(project, r)) };
}

export function insertBoundary(project, sourceId, time) {
  const source = project.sourceRow(sourceId);
  const t = snapTime(project, source, time);
  const s = project.db.get('SELECT * FROM shots WHERE source_id=? AND start<=? AND end>? ORDER BY start LIMIT 1', sourceId, t, t);
  if (!s) throw badRequest(`No shot contains time ${time}s in ${sourceId}`);
  if (Math.abs(t - s.start) < EPS) throw badRequest(`A boundary already exists at ${s.start}s`);
  return splitShot(project, s.id, t);
}

export function mergeShots(project, shotId, direction = 'next') {
  if (!['next', 'prev'].includes(direction)) throw badRequest('direction must be next or prev');
  const s = getShot(project, shotId);
  const list = shotsOf(project, s.source_id);
  const i = list.findIndex((x) => x.id === shotId);
  const other = list[direction === 'next' ? i + 1 : i - 1];
  if (!other) throw badRequest(`${shotId} has no ${direction} shot to merge with`);
  const [a, b] = direction === 'next' ? [s, other] : [other, s];
  project.db.tx(() => {
    const raw = unj(a.raw_scores) || {};
    raw.merged = [...(raw.merged || []), b.id];
    project.db.run(`UPDATE shots SET end=?, duration=?, transition_out=?, raw_scores=?, notes=? WHERE id=?`, b.end, round6(b.end - a.start), b.transition_out, j(raw),
      [a.notes, b.notes].filter(Boolean).join('\n'), a.id);
    mark(project, [a.id]);
    resetShotOutputs(project, [a.id]);
    deleteShots(project, [b.id]);
    reindex(project, s.source_id);
  });
  afterEdit(project, 'merge', s.source_id, { affected: [a.id], removed: [b.id] });
  return { shot: shotJson(project, getShot(project, a.id)), removed: [b.id] };
}

export function removeBoundary(project, sourceId, time) {
  const source = project.sourceRow(sourceId);
  const t = snapTime(project, source, time);
  const s = project.db.get('SELECT * FROM shots WHERE source_id=? AND ABS(start-?)<? AND idx>1', sourceId, t, EPS);
  if (!s) throw badRequest(`No removable boundary at ${time}s (nearest frame ${t}s) in ${sourceId}`);
  return mergeShots(project, s.id, 'prev');
}

export function moveBoundary(project, shotId, edge, time) {
  if (!['start', 'end'].includes(edge)) throw badRequest('edge must be start or end');
  const s = getShot(project, shotId);
  const source = project.sourceRow(s.source_id);
  const list = shotsOf(project, s.source_id);
  const i = list.findIndex((x) => x.id === shotId);
  const [a, b] = edge === 'start' ? [list[i - 1], s] : [s, list[i + 1]];
  if (!a || !b) throw badRequest(`${shotId} has no ${edge === 'start' ? 'previous' : 'next'} shot; the source ${edge === 'start' ? 'start' : 'end'} cannot move`);
  const t = snapTime(project, source, time);
  if (!(t > a.start + EPS && t < b.end - EPS)) throw badRequest(`New boundary time ${t}s must lie strictly between ${a.start}s and ${b.end}s`);
  project.db.tx(() => {
    project.db.run(`UPDATE shots SET end=?, duration=?, transition_out='manual' WHERE id=?`, t, round6(t - a.start), a.id);
    project.db.run(`UPDATE shots SET start=?, duration=?, transition_in='manual' WHERE id=?`, t, round6(b.end - t), b.id);
    mark(project, [a.id, b.id]);
    resetShotOutputs(project, [a.id, b.id]);
  });
  afterEdit(project, 'move', s.source_id, { affected: [a.id, b.id] });
  return { shots: [getShot(project, a.id), getShot(project, b.id)].map((r) => shotJson(project, r)) };
}

export function updateShotMeta(project, shotId, patch) {
  getShot(project, shotId);
  const sets = [], vals = [];
  if (patch.review_status !== undefined) {
    if (!['auto', 'reviewed', 'manual'].includes(patch.review_status)) throw badRequest('review_status must be auto|reviewed|manual');
    sets.push('review_status=?'); vals.push(patch.review_status);
  }
  if (patch.notes !== undefined) { if (typeof patch.notes !== 'string') throw badRequest('notes must be a string'); sets.push('notes=?'); vals.push(patch.notes); }
  if (patch.tags !== undefined) { if (!Array.isArray(patch.tags) || patch.tags.some((t) => typeof t !== 'string')) throw badRequest('tags must be an array of strings'); sets.push('tags=?'); vals.push(j(patch.tags)); }
  if (!sets.length) throw badRequest('nothing to update (review_status, notes, tags)');
  project.db.run(`UPDATE shots SET ${sets.join(',')}, updated_at=? WHERE id=?`, ...vals, now(), shotId);
  const row = getShot(project, shotId);
  afterEdit(project, 'update', row.source_id, { affected: [shotId] });
  return shotJson(project, row);
}

const FILTERS = ['source', 'from', 'to', 'review_status', 'transition', 'min_duration', 'max_duration', 'q', 'limit', 'offset', 'has_frames'];
export function listShots(project, q = {}) {
  const w = [], p = [];
  if (q.source) { w.push('source_id=?'); p.push(q.source); }
  if (q.from != null) { w.push('end>?'); p.push(Number(q.from)); }
  if (q.to != null) { w.push('start<?'); p.push(Number(q.to)); }
  if (q.review_status) { w.push('review_status=?'); p.push(q.review_status); }
  if (q.transition) { w.push('(transition_in=? OR transition_out=?)'); p.push(q.transition, q.transition); }
  if (q.min_duration != null) { w.push('duration>=?'); p.push(Number(q.min_duration)); }
  if (q.max_duration != null) { w.push('duration<=?'); p.push(Number(q.max_duration)); }
  if (q.q) { w.push('(id LIKE ? OR notes LIKE ? OR tags LIKE ?)'); p.push(`%${q.q}%`, `%${q.q}%`, `%${q.q}%`); }
  // ---- Phase 2 filters (shot analysis, assets, scenes)
  const A = (col) => `EXISTS (SELECT 1 FROM shot_analysis a WHERE a.shot_id=shots.id AND ${col})`;
  const sub = (name, col) => { if (q[name]) { w.push(A(`LOWER(a.${col}) LIKE ?`)); p.push(`%${String(q[name]).toLowerCase()}%`); } };
  sub('location', 'f_location'); sub('character', 'f_characters'); sub('prop', 'f_props');
  for (const [name, col] of [['time_of_day', 'f_time_of_day'], ['framing', 'f_framing'], ['angle', 'f_angle'], ['movement', 'f_movement'], ['lighting', 'f_lighting'], ['interior_exterior', 'f_interior_exterior']]) if (q[name]) { w.push(A(`a.${col}=?`)); p.push(String(q[name]).toLowerCase()); }
  if (q.has_analysis != null) w.push(`${String(q.has_analysis) === 'true' ? '' : 'NOT '}EXISTS (SELECT 1 FROM shot_analysis a WHERE a.shot_id=shots.id)`);
  if (q.analysis_status) { w.push(A('a.status=?')); p.push(q.analysis_status); }
  if (q.needs_review != null) w.push(A(`a.needs_review=${String(q.needs_review) === 'true' ? 1 : 0}`));
  if (q.asset) { w.push(`EXISTS (SELECT 1 FROM catalog_asset_links l WHERE l.shot_id=shots.id AND l.state='active' AND l.asset_id=?)`); p.push(q.asset); }
  if (q.scene) { w.push('EXISTS (SELECT 1 FROM scene_shots ss WHERE ss.shot_id=shots.id AND ss.scene_id=?)'); p.push(q.scene); }
  if (q.unassigned != null) w.push(`${String(q.unassigned) === 'true' ? 'NOT ' : ''}EXISTS (SELECT 1 FROM scene_shots ss WHERE ss.shot_id=shots.id)`);
  if (q.has_frames != null) w.push(`${String(q.has_frames) === 'true' ? '' : 'NOT '}EXISTS (SELECT 1 FROM shot_frames f WHERE f.shot_id=shots.id)`);
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  const total = project.db.get(`SELECT COUNT(*) n FROM shots ${where}`, ...p).n;
  const limit = Math.min(Number(q.limit) || 500, 5000), offset = Number(q.offset) || 0;
  const rows = project.db.all(`SELECT * FROM shots ${where} ORDER BY source_id, start LIMIT ? OFFSET ?`, ...p, limit, offset);
  return { total, limit, offset, rows };
}
