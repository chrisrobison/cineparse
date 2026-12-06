// Narrative scenes: identification (deterministic scoring + optional LLM refinement), manual operations, sequences, contact sheets.
// Membership rule: scene_shots(shot_id -> scene_id). origin 'manual' pins a shot: re-identification keeps pinned shots in their scene
// (adjacent pinned shots of the same scene stay joined, of different scenes stay separated) and reuses scene ids by overlap.
import { existsSync, rmSync } from 'node:fs';
import { j, unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { badRequest, notFound } from '../util/errors.js';
import { isAbort } from '../util/errors.js';
import { isCapError, stopKind } from '../providers/errors.js';
import { optionalClient } from '../providers/gateway.js';
import { registerPrompt } from '../prompts/index.js';
import * as SB from '../prompts/scene_batch.js';
import { effectiveData } from './analysis.js';
import { normLabel, resolveId, linkedShots } from './catalog.js';
import { kindOf } from './entity-kind.js';
import { selectShots } from '../util/selection.js';
import { labelSimilarity } from './discover.js';
import { ensureLocalFeatures, localSimilarity, dhashSimilarity, meanVector } from './features.js';
import { segmentShots, mergeSmallSegments } from './scene-scoring.js';
import { audit } from './audit.js';
import { textTokens } from './estimate-util.js';
import { renderSheet } from '../stages/sheets.js';
import { timecode } from '../util/time.js';

const now = () => new Date().toISOString();
const known = (t) => (t && t.value && t.value !== 'unknown' ? t.value : null);

// ---------- basic access
export function sceneRow(project, id) { return project.db.get('SELECT * FROM scenes WHERE id=?', id) ?? null; }
export function resolveScene(project, id) {
  let cur = id;
  for (let i = 0; i < 25; i++) { const r = project.db.get('SELECT merged_into FROM scenes WHERE id=?', cur); if (!r?.merged_into) return cur; cur = r.merged_into; }
  return cur;
}
export function requireScene(project, id) { const r = sceneRow(project, resolveScene(project, id)); if (!r) throw notFound(`Scene ${id}`); return r; }
export const shotsOfScene = (project, sceneId) => project.db.all(`SELECT s.*, ss.origin AS membership FROM scene_shots ss JOIN shots s ON s.id=ss.shot_id WHERE ss.scene_id=? ORDER BY s.source_id, s.start`, sceneId);

/** recompute denormalised start/end shot ids; delete scenes that lost all their shots. Returns removed scene ids. */
export function refreshScenes(project, sourceId) {
  const removed = [];
  const q = sourceId ? project.db.all('SELECT * FROM scenes WHERE merged_into IS NULL AND (source_id=? OR source_id IS NULL)', sourceId) : project.db.all('SELECT * FROM scenes WHERE merged_into IS NULL');
  for (const sc of q) {
    const sh = shotsOfScene(project, sc.id);
    if (!sh.length) {
      if (project.db.get('SELECT 1 x FROM scenes WHERE merged_into=?', sc.id)) { project.db.run('UPDATE scenes SET start_shot_id=NULL,end_shot_id=NULL,updated_at=? WHERE id=?', now(), sc.id); continue; }
      project.db.run('DELETE FROM scenes WHERE id=?', sc.id); removed.push(sc.id);
      audit(project, { actor: 'system', op: 'scene.removed_empty', entity_type: 'scene', entity_id: sc.id, data: { name: sc.name, summary_edited: !!sc.summary_edited } });
      continue;
    }
    project.db.run('UPDATE scenes SET start_shot_id=?, end_shot_id=?, source_id=?, updated_at=? WHERE id=?', sh[0].id, sh[sh.length - 1].id, sh[0].source_id, now(), sc.id);
  }
  return removed;
}
/** Phase 1 hook: a new shot created by splitting `fromShot` inherits its scene (and pin state) */
export function inheritSceneMembership(project, fromShotId, newShotId) {
  const m = project.db.get('SELECT * FROM scene_shots WHERE shot_id=?', fromShotId);
  if (m) project.db.run('INSERT OR REPLACE INTO scene_shots(shot_id,scene_id,origin,updated_at) VALUES (?,?,?,?)', newShotId, m.scene_id, m.origin, now());
}
/** Phase 1 hook after any shot edit/detection: keep denormalised columns and boundary rows consistent */
export function onShotsChanged(project, sourceId) {
  project.db.tx(() => { refreshScenes(project, sourceId); syncBoundaries(project, sourceId); });
}

/** make scene_boundaries agree with the actual membership (manual edits flip decisions; the reason is recorded) */
export function syncBoundaries(project, sourceId) {
  const shots = project.db.all('SELECT s.id, ss.scene_id FROM shots s LEFT JOIN scene_shots ss ON ss.shot_id=s.id WHERE s.source_id=? ORDER BY s.start', sourceId);
  const th = project.config('scenes').threshold;
  const ids = new Set(shots.map((s) => s.id));
  for (const r of project.db.all('SELECT shot_id FROM scene_boundaries WHERE source_id=?', sourceId)) if (!ids.has(r.shot_id)) project.db.run('DELETE FROM scene_boundaries WHERE shot_id=?', r.shot_id);
  for (let i = 1; i < shots.length; i++) {
    const a = shots[i - 1], b = shots[i];
    if (!a.scene_id || !b.scene_id) { project.db.run('DELETE FROM scene_boundaries WHERE shot_id=?', b.id); continue; }
    const boundary = a.scene_id !== b.scene_id;
    const row = project.db.get('SELECT * FROM scene_boundaries WHERE shot_id=?', b.id);
    if (!row) project.db.run('INSERT INTO scene_boundaries(shot_id,prev_shot_id,source_id,score,threshold,decision,reasons,computed_at) VALUES (?,?,?,?,?,?,?,?)', b.id, a.id, sourceId, boundary ? 1 : 0, th, boundary ? 'boundary' : 'continue', j([{ signal: 'manual', weight: 0, available: true, evidence: boundary ? 1 : 0, detail: 'set by a manual scene edit' }]), now());
    else if (row.prev_shot_id !== a.id || (row.decision === 'boundary') !== boundary) {
      const reasons = unj(row.reasons, []).filter((x) => x.signal !== 'manual');
      reasons.push({ signal: 'manual', weight: 0, available: true, evidence: boundary ? 1 : 0, detail: `membership edited by hand: now ${boundary ? 'a boundary' : 'inside one scene'}` });
      project.db.run('UPDATE scene_boundaries SET prev_shot_id=?, decision=?, reasons=? WHERE shot_id=?', a.id, boundary ? 'boundary' : 'continue', j(reasons), b.id);
    }
  }
}

// ---------- identification
/** features of `shots` (one source, time order; an explicit subset is allowed) plus the scoring context */
async function loadInputs(project, source, cfg, { signal, shots: only = null }) {
  const shots = only ?? project.db.all('SELECT * FROM shots WHERE source_id=? ORDER BY start', source.id);
  const ids = shots.map((s) => s.id);
  const ph = ids.map(() => '?').join(',');
  const links = ids.length ? project.db.all(`SELECT l.shot_id, l.asset_id, l.role, a.type FROM catalog_asset_links l JOIN catalog_assets a ON a.id=l.asset_id WHERE l.state='active' AND a.status<>'rejected' AND l.shot_id IN (${ph})`, ...ids) : [];
  const vecs = await ensureLocalFeatures(project, shots, { signal });
  const features = shots.map((s, i) => {
    const d = effectiveData(project.db.get('SELECT * FROM shot_analysis WHERE shot_id=?', s.id));
    const mine = links.filter((l) => l.shot_id === s.id).map((l) => ({ ...l, asset_id: resolveId(project, l.asset_id) }));
    const locLink = mine.find((l) => l.role === 'setting');
    const lab = known(d?.location?.label);
    const characters = new Set(mine.filter((l) => l.type === 'character').map((l) => l.asset_id));
    if (!characters.size) for (const c of d?.characters ?? []) { if (kindOf(c) === 'crowd') continue; const k = normLabel(c.label.value); if (k) characters.add(`label:${k}`); }
    return { id: s.id, idx: i, start: s.start, end: s.end, duration: s.duration, transition_in: s.transition_in, transition_out: s.transition_out,
      location: locLink ? `asset:${locLink.asset_id}` : (lab ? `label:${normLabel(lab)}` : null), characters, tod: known(d?.time_of_day), framing: known(d?.camera?.framing),
      description: known(d?.description), analyzed: !!d, vec: vecs.get(s.id) ?? null };
  });
  const audioRun = project.db.get(`SELECT 1 x FROM stage_runs WHERE stage='audio' AND scope=? AND status IN ('succeeded','cached') LIMIT 1`, source.id);
  const silences = source.has_audio && audioRun ? project.db.all(`SELECT start,end FROM audio_events WHERE source_id=? AND kind='silence' ORDER BY start`, source.id) : null;
  const dlg = project.db.all(`SELECT start,end FROM dialogue WHERE source_id=? AND kind='speech' ORDER BY start`, source.id);
  const similarity = (a, b) => (features[a].vec && features[b].vec ? localSimilarity(features[a].vec, features[b].vec) : (features[a].vec || features[b].vec ? null : dhashSimilarity(project, features[a].id, features[b].id)));
  // consolidated location identity: label similarity of the asset names and visual similarity of their mean shot features
  const locVec = new Map();
  const vectorOf = (assetId) => {
    if (locVec.has(assetId)) return locVec.get(assetId);
    const vs = linkedShots(project, assetId).map((sh) => vecs.get(sh.id)).filter(Boolean);
    const v = vs.length ? meanVector(vs) : null; locVec.set(assetId, v); return v;
  };
  const nameOf = (key) => (key.startsWith('asset:') ? project.db.get('SELECT name FROM catalog_assets WHERE id=?', key.slice(6))?.name : key.replace(/^label:/, '')) ?? '';
  const locationSimilarity = (ka, kb) => {
    const lab = labelSimilarity(normLabel(nameOf(ka)), normLabel(nameOf(kb)));
    const va = ka.startsWith('asset:') ? vectorOf(ka.slice(6)) : null, vb = kb.startsWith('asset:') ? vectorOf(kb.slice(6)) : null;
    const vis = va && vb ? localSimilarity(va, vb) : null;
    return vis == null ? lab : Math.max(lab, Math.max(0, vis - 0.2) * 1.25);
  };
  const withLoc = features.filter((f) => f.location);
  const unique = new Set(withLoc.map((f) => f.location)).size;
  const locationUnreliable = withLoc.length >= 8 && unique / withLoc.length > cfg.location_max_unique_ratio;
  return { shots, features, ctx: { silences, dialogue: dlg.length ? dlg : null, similarity, locationSimilarity, locationUnreliable }, location_stats: { shots_with_location: withLoc.length, unique_locations: unique, unreliable: locationUnreliable } };
}

function shotBrief(project, f, dialogueText) {
  return { shot_id: f.id, description: f.description, location: f.location?.replace(/^(asset|label):/, ''), characters: [...f.characters].map((c) => c.replace(/^label:/, '')), dialogue: dialogueText };
}
function dialogueIn(project, sourceId, a, b, max = 160) {
  const t = project.db.all(`SELECT text FROM dialogue WHERE source_id=? AND kind='speech' AND end>? AND start<? ORDER BY start LIMIT 4`, sourceId, a, b).map((r) => r.text).join(' ');
  return t ? t.slice(0, max) : '';
}

/** apply an automatic segmentation to the DB, reusing scene ids and honouring manual pins. Synchronous; one transaction. */
export function applySegmentation(project, sourceId, shotIds, cuts, { partial = false } = {}) {
  const summary = { created: 0, reused: 0, removed: 0, forced_by_pins: 0 };
  project.db.tx(() => {
    const existingScenes = project.db.all('SELECT * FROM scenes WHERE merged_into IS NULL');
    const live = new Set(existingScenes.map((s) => s.id));
    const mem = new Map(project.db.all(`SELECT ss.* FROM scene_shots ss JOIN shots s ON s.id=ss.shot_id WHERE s.source_id=?`, sourceId).map((m) => [m.shot_id, m]));
    const pinned = new Map([...mem.values()].filter((m) => m.origin === 'manual' && live.has(m.scene_id)).map((m) => [m.shot_id, m.scene_id]));
    const bnd = [false, ...cuts.map((c) => c.decision === 'boundary')];
    const forced = [];
    for (let i = 1; i < shotIds.length; i++) {
      const pa = pinned.get(shotIds[i - 1]), pb = pinned.get(shotIds[i]);
      if (pa && pb && bnd[i] !== (pa !== pb)) { bnd[i] = pa !== pb; forced.push(i); summary.forced_by_pins++; }
    }
    const segs = []; let curSeg = [];
    shotIds.forEach((id, i) => { if (i > 0 && bnd[i]) { segs.push(curSeg); curSeg = []; } curSeg.push(id); });
    if (curSeg.length) segs.push(curSeg);
    const pairs = [];
    segs.forEach((seg, k) => {
      const cnt = new Map();
      for (const id of seg) { const m = mem.get(id); if (m && live.has(m.scene_id)) cnt.set(m.scene_id, (cnt.get(m.scene_id) ?? 0) + 1); }
      for (const [sid, c] of cnt) pairs.push({ k, sid, c });
    });
    pairs.sort((a, b) => b.c - a.c || a.sid.localeCompare(b.sid) || a.k - b.k);
    const assigned = new Map(), used = new Set();
    for (const p of pairs) if (!assigned.has(p.k) && !used.has(p.sid)) { assigned.set(p.k, p.sid); used.add(p.sid); summary.reused++; }
    segs.forEach((seg, k) => { if (!assigned.has(k)) { assigned.set(k, project.nextId('scene')); summary.created++; } });
    const t = now();
    segs.forEach((seg, k) => {
      const sid = assigned.get(k);
      if (!sceneRow(project, sid)) project.db.run(`INSERT INTO scenes(id,name,start_shot_id,end_shot_id,summary,meta,created_at,updated_at,source_id,origin) VALUES (?,?,?,?,?,?,?,?,?,'auto')`, sid, null, seg[0], seg[seg.length - 1], null, j({}), t, t, sourceId);
      for (const shotId of seg) {
        const pin = pinned.get(shotId);
        if (pin) continue;   // pinned shots keep their scene
        project.db.run(`INSERT INTO scene_shots(shot_id,scene_id,origin,updated_at) VALUES (?,?,'auto',?) ON CONFLICT(shot_id) DO UPDATE SET scene_id=excluded.scene_id, origin='auto', updated_at=excluded.updated_at`, shotId, sid, t);
      }
    });
    // boundary rows (explanations)
    if (partial) for (const id of shotIds) project.db.run('DELETE FROM scene_boundaries WHERE shot_id=?', id);
    else project.db.run('DELETE FROM scene_boundaries WHERE source_id=?', sourceId);
    cuts.forEach((c, n) => {
      const i = n + 1;
      const reasons = c.reasons.slice();
      if (forced.includes(i)) reasons.push({ signal: 'manual', weight: 0, available: true, evidence: bnd[i] ? 1 : 0, detail: 'forced by manually assigned shots (pinned membership)' });
      project.db.run('INSERT INTO scene_boundaries(shot_id,prev_shot_id,source_id,score,threshold,decision,reasons,computed_at) VALUES (?,?,?,?,?,?,?,?)', c.shot_id, c.prev_shot_id, sourceId, c.score, c.threshold, bnd[i] ? 'boundary' : 'continue', j(reasons), t);
    });
    summary.removed = refreshScenes(project, sourceId).length;
    syncBoundaries(project, sourceId);
    audit(project, { actor: 'system', op: 'scenes.identified', entity_type: 'scene', entity_id: sourceId, data: { ...summary, scenes: segs.length, shots: shotIds.length } });
  });
  return { ...summary, scenes: new Set([...project.db.all('SELECT DISTINCT scene_id FROM scene_shots ss JOIN shots s ON s.id=ss.shot_id WHERE s.source_id=?', sourceId).map((r) => r.scene_id)]).size, touched_scene_ids: [...new Set(project.db.all(`SELECT DISTINCT scene_id FROM scene_shots WHERE shot_id IN (${shotIds.map(() => '?').join(',')})`, ...shotIds).map((r) => r.scene_id))] };
}

/** group consecutive shot rows (source order) into runs: a partial identification handles each contiguous run on its own */
function contiguousRuns(project, sourceId, subset) {
  const all = project.db.all('SELECT id FROM shots WHERE source_id=? ORDER BY start', sourceId).map((r) => r.id);
  const pos = new Map(all.map((id, i) => [id, i]));
  const runs = []; let cur = [];
  for (const s of subset) { if (cur.length && pos.get(s.id) !== pos.get(cur[cur.length - 1].id) + 1) { runs.push(cur); cur = []; } cur.push(s); }
  if (cur.length) runs.push(cur);
  return runs;
}

/**
 * the `scenes_identify` stage body. `range` ({from,to} seconds; shots STARTING inside) / `shotIds` restrict it to a part of the video: only those shots are
 * re-assigned, everything else (and every manually pinned shot) is left alone; the edges of the selection start/stop a scene (they are not re-scored).
 */
export async function identifyScenes(project, { config, signal, progress = () => {}, runId = null, allowUnpriced = false, range = null, shotIds = null }) {
  const out = { sources: 0, shots: 0, scenes: 0, boundaries: 0, llm_boundary_calls: 0, llm_overrides: 0, summaries: 0, llm_calls: 0, partial: false, signals_available: {}, small_scenes_merged: 0, ambiguous_boundaries: 0, location_signal: {} };
  const filter = !!(range || shotIds);
  if (filter) out.selection = { range, shots: shotIds?.length ?? null };
  const llm = config.llm === 'off' ? null : optionalClient(project, 'text_generation', { stage: 'scenes_identify', signal, runId, allowUnpriced });
  const sources = project.sources();
  const touched = new Set();
  let si = 0;
  for (const src of sources) {
    progress(0.8 * (si / sources.length), `scoring ${src.id}`);
    const subset = selectShots(project, { sourceIds: [src.id], shotIds: shotIds ?? undefined, range: range ?? undefined });
    if (!subset.length) { si++; continue; }
    out.sources++;
    for (const run of filter ? contiguousRuns(project, src.id, subset) : [subset]) {
      const { shots, features, ctx, location_stats } = await loadInputs(project, src, config, { signal, shots: filter ? run : null });
      out.shots += shots.length;
      out.location_signal = location_stats;
      // pass 1: deterministic segmentation; pass 2 (only with a text model): the ambiguous boundaries are adjudicated in batches and the segmentation is redone with the verdicts
      let seg = await segmentShots(features, config, ctx);
      let verdicts = null;
      const ambiguous = seg.cuts.filter((c) => Math.abs(c.score - config.threshold) <= config.llm_margin && !c.forced_join);
      out.ambiguous_boundaries += ambiguous.length;
      if (llm && ambiguous.length && !out.partial) {
        verdicts = await adjudicateBatched(project, { llm, cuts: ambiguous, features, sourceId: src.id, config, out, signal });
        if (verdicts.size) seg = await segmentShots(features, config, ctx, { adjudicate: (cut) => verdicts.get(cut.shot_id) ?? null });
      }
      let { cuts, segments } = seg;
      const before = segments.length;
      segments = mergeSmallSegments(features, cuts, segments, config);
      out.small_scenes_merged += before - segments.length;
      out.llm_overrides += cuts.filter((c) => c.llm_override).length;
      out.boundaries += cuts.filter((c) => c.decision === 'boundary').length;
      for (const r of cuts[0]?.reasons ?? []) if (r.available) out.signals_available[r.signal] = true;
      const ap = applySegmentation(project, src.id, shots.map((s) => s.id), cuts, { partial: filter });
      out.scenes += segments.length;
      for (const id of ap.touched_scene_ids ?? []) touched.add(id);
      Object.assign(out, { created: (out.created ?? 0) + ap.created, reused: (out.reused ?? 0) + ap.reused, forced_by_pins: (out.forced_by_pins ?? 0) + ap.forced_by_pins });
    }
    si++;
  }
  // LLM titles/summaries, several scenes per call (sticky: user-written names and summaries are never replaced)
  if (llm && !out.partial) await summariseScenes(project, { llm, config, out, progress, signal, only: filter ? touched : null });
  project.touch();
  project.emit('scenes.changed', { op: 'identify', ids: [], summary: out });
  return out;
}

/** ambiguous boundaries, several per call. Returns Map(shotId -> { decision, confidence, reason }) of verdicts to apply (confident ones only) */
async function adjudicateBatched(project, { llm, cuts, features, sourceId, config, out, signal }) {
  const pid = registerPrompt(project, SB);
  const verdicts = new Map();
  const todo = [];
  for (const cut of cuts) {
    const i = cut.index;
    const mk = (arr) => arr.map((f) => shotBrief(project, f, dialogueIn(project, sourceId, f.start, f.end)));
    const item = { id: cut.shot_id, before: mk(features.slice(Math.max(0, i - 3), i)), after: mk(features.slice(i, i + 3)), reasons: cut.reasons.filter((r) => r.available && !['llm', 'agreement', 'min_length'].includes(r.signal) && r.evidence != null) };
    const key = `${cut.prev_shot_id}|${cut.shot_id}`, hash = hashObject({ b: item.before, a: item.after, r: item.reasons.map((r) => [r.signal, r.evidence]), model: llm.id, v: SB.PROMPT_VERSION });
    const hit = project.unit('scene_boundary', key);
    const cached = hit && hit.input_hash === hash ? unj(hit.output) : null;
    if (cached) { verdicts.set(cut.shot_id, toVerdict(cached, cut, config)); continue; }
    todo.push({ cut, item, key, hash });
  }
  for (let k = 0; k < todo.length; k += config.llm_window) {
    const group = todo.slice(k, k + config.llm_window);
    const prompt = SB.buildBoundariesPrompt({ items: group.map((g) => g.item) });
    try {
      const res = await llm.call('generateText', { system: SB.system, prompt, jsonSchema: SB.boundariesSchema, temperature: 0, maxTokens: 100 * group.length + 100 },
        { promptVersion: pid, unit: `boundaries:${group.map((g) => g.cut.shot_id).join('+')}`.slice(0, 200), estimate: { inputTokens: textTokens(SB.system) + textTokens(prompt), outputTokens: 50 * group.length } });
      out.llm_boundary_calls++; out.llm_calls++;
      const byId = new Map((Array.isArray(res.json?.results) ? res.json.results : []).filter((x) => x && typeof x === 'object').map((x) => [String(x.id), x]));
      for (const g of group) {
        const v = byId.get(g.cut.shot_id);
        if (typeof v?.same_scene !== 'boolean') continue;
        const r = { same: v.same_scene, confidence: typeof v.confidence === 'number' ? v.confidence : 0, reason: String(v.reason ?? '').slice(0, 300) };
        project.setUnit('scene_boundary', g.key, g.hash, r);
        verdicts.set(g.cut.shot_id, toVerdict(r, g.cut, config));
      }
    } catch (e) {
      if (isAbort(e)) throw e;
      if (isCapError(e)) { out.partial = true; out.stopped = stopKind(e); out.message = `stopped: ${e.message}; deterministic scene boundaries kept`; break; }
    }
  }
  return verdicts;
}
function toVerdict(r, cut, config) {
  if (r.confidence < config.llm_min_confidence) return { decision: cut.decision, confidence: r.confidence, reason: `${r.reason} (confidence below ${config.llm_min_confidence}; not applied)` };
  return { decision: r.same ? 'continue' : 'boundary', confidence: r.confidence, reason: r.reason };
}

async function summariseScenes(project, { llm, config, out, progress, signal, only }) {
  const pid = registerPrompt(project, SB);
  let scenes = project.db.all('SELECT * FROM scenes WHERE merged_into IS NULL ORDER BY source_id, start_shot_id');
  if (only) scenes = scenes.filter((sc) => only.has(sc.id));
  const todo = [];
  for (const sc of scenes) {
    if (sc.summary_edited && sc.name_edited) continue;
    const sh = shotsOfScene(project, sc.id);
    const view = sceneView(project, sc);
    const payload = { id: sc.id, shots: sh.map((s) => ({ shot_id: s.id, description: known(effectiveData(project.db.get('SELECT * FROM shot_analysis WHERE shot_id=?', s.id))?.description), dialogue: dialogueIn(project, s.source_id, s.start, s.end, 200) })),
      location: view.location?.name ?? null, characters: view.characters.map((c) => c.name) };
    if (!payload.shots.some((s) => s.description || s.dialogue)) continue;
    const hash = hashObject({ payload, model: llm.id, v: SB.PROMPT_VERSION });
    const hit = project.unit('scene_summary', sc.id);
    const cached = hit && hit.input_hash === hash ? unj(hit.output) : null;
    if (cached) { applySummary(project, sc.id, cached, out); continue; }
    todo.push({ sc, payload, hash });
  }
  for (let k = 0; k < todo.length; k += config.llm_batch) {
    const group = todo.slice(k, k + config.llm_batch);
    progress(0.8 + 0.2 * (k / Math.max(1, todo.length)), `summarising ${group.length} scene(s)`);
    const prompt = SB.buildSummariesPrompt({ items: group.map((g) => g.payload) });
    try {
      const res = await llm.call('generateText', { system: SB.system, prompt, jsonSchema: SB.summariesSchema, temperature: 0.2, maxTokens: 250 * group.length + 100 },
        { promptVersion: pid, unit: `summaries:${group.map((g) => g.sc.id).join('+')}`.slice(0, 200), estimate: { inputTokens: textTokens(SB.system) + textTokens(prompt), outputTokens: 110 * group.length } });
      out.llm_calls++;
      const byId = new Map((Array.isArray(res.json?.results) ? res.json.results : []).filter((x) => x && typeof x === 'object').map((x) => [String(x.id), x]));
      for (const g of group) {
        const v = byId.get(g.sc.id);
        if (typeof v?.summary !== 'string' || !v.summary.trim()) continue;
        const r = { title: String(v.title ?? '').trim().slice(0, 80), summary: v.summary.trim().slice(0, 1200) };
        project.setUnit('scene_summary', g.sc.id, g.hash, r);
        applySummary(project, g.sc.id, r, out);
      }
    } catch (e) {
      if (isAbort(e)) throw e;
      if (isCapError(e)) { out.partial = true; out.stopped = stopKind(e); out.message = `stopped: ${e.message}; scene summaries are partial`; break; }
    }
  }
}
function applySummary(project, sceneId, r, out) {
  const cur = sceneRow(project, sceneId);
  project.db.run('UPDATE scenes SET summary=CASE WHEN summary_edited=1 THEN summary ELSE ? END, name=CASE WHEN name_edited=1 THEN name ELSE ? END, updated_at=? WHERE id=?', r.summary, r.title || cur.name, now(), sceneId);
  out.summaries++;
}

// ---------- views
export function sceneView(project, sc, { detail = false } = {}) {
  const sh = shotsOfScene(project, sc.id);
  const ids = sh.map((s) => s.id);
  const ph = ids.map(() => '?').join(',');
  const links = ids.length ? project.db.all(`SELECT l.shot_id, l.asset_id, l.role, a.type, a.name, a.status FROM catalog_asset_links l JOIN catalog_assets a ON a.id=l.asset_id WHERE l.state='active' AND a.status<>'rejected' AND l.shot_id IN (${ph})`, ...ids) : [];
  const tally = (pred) => { const m = new Map(); for (const l of links.filter(pred)) { const id = resolveId(project, l.asset_id); const o = m.get(id) ?? { asset_id: id, name: project.db.get('SELECT name FROM catalog_assets WHERE id=?', id)?.name ?? l.name, shots: 0 }; o.shots++; m.set(id, o); } return [...m.values()].sort((a, b) => b.shots - a.shots || a.asset_id.localeCompare(b.asset_id)); };
  const locations = tally((l) => l.role === 'setting'), characters = tally((l) => l.type === 'character');
  const first = sh[0], last = sh[sh.length - 1];
  const mid = first ? project.db.all('SELECT role,thumb_path FROM shot_frames WHERE shot_id=? ORDER BY idx', first.id) : [];
  const m = mid.find((f) => f.role === 'middle') ?? mid[Math.floor(mid.length / 2)];
  const sheet = project.db.get(`SELECT path FROM assets WHERE id=?`, `scenesheet:${sc.id}`);
  const dlg = first ? project.db.get(`SELECT COUNT(*) n FROM dialogue WHERE source_id=? AND end>? AND start<?`, first.source_id, first.start, last.end).n : 0;
  const bnd = first ? project.db.get('SELECT * FROM scene_boundaries WHERE shot_id=?', first.id) : null;
  const out = {
    id: sc.id, name: sc.name, summary: sc.summary, source_id: first?.source_id ?? sc.source_id, sequence_id: sc.sequence_id, origin: sc.origin, merged_into: sc.merged_into,
    name_edited: !!sc.name_edited, summary_edited: !!sc.summary_edited,
    shot_ids: ids, shot_count: ids.length, start_shot_id: first?.id ?? null, end_shot_id: last?.id ?? null, start: first?.start ?? null, end: last?.end ?? null, duration: first ? Math.round((last.end - first.start) * 1e6) / 1e6 : 0,
    start_timecode: first ? timecode(first.start) : null, end_timecode: last ? timecode(last.end) : null,
    location: locations[0] ?? null, locations, characters, dialogue_lines: dlg,
    pinned_shots: sh.filter((s) => s.membership === 'manual').map((s) => s.id),
    boundary_before: bnd ? { score: bnd.score, threshold: bnd.threshold, decision: bnd.decision, reasons: unj(bnd.reasons, []) } : null,
    thumbnail_url: m ? `/media/${project.slug}/${m.thumb_path}` : null, contact_sheet_url: sheet ? `/media/${project.slug}/${sheet.path}` : null,
    created_at: sc.created_at, updated_at: sc.updated_at,
  };
  if (detail) {
    out.shots = sh.map((s) => ({ id: s.id, start: s.start, end: s.end, duration: s.duration, membership: s.membership,
      boundary_before: (() => { const b = project.db.get('SELECT score,decision,reasons FROM scene_boundaries WHERE shot_id=?', s.id); return b ? { score: b.score, decision: b.decision, reasons: unj(b.reasons, []) } : null; })() }));
  }
  return out;
}
export function listScenes(project, { source, sequence, include_merged = false, detail = false } = {}) {
  const w = [], p = [];
  if (!include_merged) w.push('merged_into IS NULL');
  if (source) { w.push('source_id=?'); p.push(source); }
  if (sequence) { w.push('sequence_id=?'); p.push(sequence); }
  const rows = project.db.all(`SELECT * FROM scenes ${w.length ? 'WHERE ' + w.join(' AND ') : ''}`, ...p);
  return rows.map((r) => sceneView(project, r, { detail })).sort((a, b) => (a.source_id ?? '').localeCompare(b.source_id ?? '') || (a.start ?? 0) - (b.start ?? 0));
}
export function unassignedShots(project) {
  return project.db.all('SELECT s.id, s.source_id, s.start, s.end FROM shots s WHERE NOT EXISTS (SELECT 1 FROM scene_shots ss WHERE ss.shot_id=s.id) ORDER BY s.source_id, s.start');
}
export function boundaries(project, { source, decision } = {}) {
  const w = [], p = [];
  if (source) { w.push('source_id=?'); p.push(source); }
  if (decision) { w.push('decision=?'); p.push(decision); }
  return project.db.all(`SELECT * FROM scene_boundaries ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY source_id, rowid`, ...p).map((b) => ({ shot_id: b.shot_id, prev_shot_id: b.prev_shot_id, source_id: b.source_id, score: b.score, threshold: b.threshold, decision: b.decision, reasons: unj(b.reasons, []) }));
}

// ---------- manual operations
function done(project, op, ids, sourceId, extra = {}) {
  project.touch();
  project.emit('scenes.changed', { op, ids, ...extra });
}
function checkShots(project, shotIds) {
  if (!Array.isArray(shotIds) || !shotIds.length) throw badRequest('shots (array of shot ids) required');
  const rows = shotIds.map((id) => { const s = project.db.get('SELECT * FROM shots WHERE id=?', id); if (!s) throw notFound(`Shot ${id}`); return s; });
  if (new Set(rows.map((r) => r.source_id)).size > 1) throw badRequest('shots must belong to one source');
  return rows;
}
/** pin the (unmoved) neighbours of manually placed shots in their current scenes, so the separation the user created survives re-identification */
function pinNeighbours(project, rows) {
  const moved = new Set(rows.map((r) => r.id));
  const all = project.db.all('SELECT id FROM shots WHERE source_id=? ORDER BY start', rows[0].source_id).map((r) => r.id);
  for (const id of moved) {
    const i = all.indexOf(id);
    for (const n of [all[i - 1], all[i + 1]]) if (n && !moved.has(n)) project.db.run(`UPDATE scene_shots SET origin='manual', updated_at=? WHERE shot_id=?`, now(), n);
  }
}
export function createScene(project, { shots, name = null, summary = null }) {
  const rows = checkShots(project, shots);
  const id = project.nextId('scene'), t = now();
  project.db.tx(() => {
    project.db.run(`INSERT INTO scenes(id,name,summary,meta,created_at,updated_at,source_id,origin,name_edited,summary_edited) VALUES (?,?,?,?,?,?,?,'manual',?,?)`, id, name, summary, j({}), t, t, rows[0].source_id, name ? 1 : 0, summary ? 1 : 0);
    for (const s of rows) project.db.run(`INSERT INTO scene_shots(shot_id,scene_id,origin,updated_at) VALUES (?,?,'manual',?) ON CONFLICT(shot_id) DO UPDATE SET scene_id=excluded.scene_id, origin='manual', updated_at=excluded.updated_at`, s.id, id, t);
    pinNeighbours(project, rows);
    const removed = refreshScenes(project, rows[0].source_id); syncBoundaries(project, rows[0].source_id);
    audit(project, { op: 'scene.create', entity_type: 'scene', entity_id: id, data: { shots, removed_empty: removed } });
  });
  done(project, 'create', [id], rows[0].source_id);
  return sceneView(project, sceneRow(project, id), { detail: true });
}
export function moveShots(project, sceneId, shotIds) {
  const sc = requireScene(project, sceneId);
  const rows = checkShots(project, shotIds);
  const srcId = shotsOfScene(project, sc.id)[0]?.source_id ?? sc.source_id;
  if (srcId && rows[0].source_id !== srcId) throw badRequest('scenes cannot span sources');
  const from = new Set();
  project.db.tx(() => {
    for (const s of rows) {
      const m = project.db.get('SELECT scene_id FROM scene_shots WHERE shot_id=?', s.id); if (m && m.scene_id !== sc.id) from.add(m.scene_id);
      project.db.run(`INSERT INTO scene_shots(shot_id,scene_id,origin,updated_at) VALUES (?,?,'manual',?) ON CONFLICT(shot_id) DO UPDATE SET scene_id=excluded.scene_id, origin='manual', updated_at=excluded.updated_at`, s.id, sc.id, now());
    }
    pinNeighbours(project, rows);
    const removed = refreshScenes(project, rows[0].source_id); syncBoundaries(project, rows[0].source_id);
    audit(project, { op: 'scene.move_shots', entity_type: 'scene', entity_id: sc.id, data: { shots: shotIds, from: [...from], removed_empty: removed } });
  });
  done(project, 'move', [sc.id, ...from], rows[0].source_id);
  return sceneView(project, sceneRow(project, sc.id), { detail: true });
}
export function splitScene(project, sceneId, atShotId) {
  const sc = requireScene(project, sceneId);
  const sh = shotsOfScene(project, sc.id);
  const k = sh.findIndex((s) => s.id === atShotId);
  if (k < 0) throw badRequest(`${atShotId} is not a member of ${sc.id}`);
  if (k === 0) throw badRequest('cannot split at the first shot of a scene');
  const id = project.nextId('scene'), t = now();
  project.db.tx(() => {
    project.db.run(`INSERT INTO scenes(id,name,summary,meta,created_at,updated_at,source_id,origin,sequence_id) VALUES (?,?,?,?,?,?,?,'manual',?)`, id, null, null, j({ split_from: sc.id }), t, t, sh[0].source_id, sc.sequence_id);
    for (const s of sh.slice(k)) project.db.run(`UPDATE scene_shots SET scene_id=?, origin='manual', updated_at=? WHERE shot_id=?`, id, t, s.id);
    // pin the shot just before the cut too, so the separation survives re-identification
    project.db.run(`UPDATE scene_shots SET origin='manual', updated_at=? WHERE shot_id=?`, t, sh[k - 1].id);
    refreshScenes(project, sh[0].source_id); syncBoundaries(project, sh[0].source_id);
    audit(project, { op: 'scene.split', entity_type: 'scene', entity_id: sc.id, data: { at: atShotId, new_scene: id } });
  });
  done(project, 'split', [sc.id, id], sh[0].source_id);
  return { scenes: [sceneView(project, sceneRow(project, sc.id), { detail: true }), sceneView(project, sceneRow(project, id), { detail: true })] };
}
export function mergeScenes(project, targetId, fromId) {
  const target = requireScene(project, targetId), from = requireScene(project, fromId);
  if (target.id === from.id) throw badRequest('cannot merge a scene with itself');
  const a = shotsOfScene(project, target.id), b = shotsOfScene(project, from.id);
  if (a[0]?.source_id !== b[0]?.source_id) throw badRequest('scenes of different sources cannot be merged');
  project.db.tx(() => {
    for (const s of b) project.db.run(`UPDATE scene_shots SET scene_id=?, origin='manual', updated_at=? WHERE shot_id=?`, target.id, now(), s.id);
    for (const s of a) project.db.run(`UPDATE scene_shots SET origin='manual', updated_at=? WHERE shot_id=?`, now(), s.id);   // pin both sides: the merge is a decision
    project.db.run('UPDATE scenes SET merged_into=?, start_shot_id=NULL, end_shot_id=NULL, updated_at=? WHERE id=?', target.id, now(), from.id);
    project.db.run('UPDATE scenes SET merged_into=? WHERE merged_into=?', target.id, from.id);
    if (!target.summary && from.summary) project.db.run('UPDATE scenes SET summary=?, summary_edited=? WHERE id=?', from.summary, from.summary_edited, target.id);
    refreshScenes(project, a[0].source_id); syncBoundaries(project, a[0].source_id);
    audit(project, { op: 'scene.merge', entity_type: 'scene', entity_id: target.id, data: { from: from.id } });
  });
  done(project, 'merge', [target.id, from.id], a[0].source_id, { into: target.id });
  return sceneView(project, sceneRow(project, target.id), { detail: true });
}
export function updateScene(project, id, patch) {
  const sc = requireScene(project, id);
  const sets = [], vals = [], diff = {};
  if (patch.name !== undefined) { if (patch.name !== null && typeof patch.name !== 'string') throw badRequest('name must be a string or null'); sets.push('name=?', 'name_edited=?'); vals.push(patch.name, patch.name ? 1 : 0); diff.name = [sc.name, patch.name]; }
  if (patch.summary !== undefined) { if (patch.summary !== null && typeof patch.summary !== 'string') throw badRequest('summary must be a string or null'); sets.push('summary=?', 'summary_edited=?'); vals.push(patch.summary, patch.summary ? 1 : 0); diff.summary = [sc.summary, patch.summary]; }
  if (patch.sequence_id !== undefined) {
    if (patch.sequence_id !== null && !project.db.get('SELECT 1 x FROM sequences WHERE id=?', patch.sequence_id)) throw notFound(`Sequence ${patch.sequence_id}`);
    sets.push('sequence_id=?'); vals.push(patch.sequence_id); diff.sequence_id = [sc.sequence_id, patch.sequence_id];
  }
  if (!sets.length) throw badRequest('nothing to update (name, summary, sequence_id)');
  project.db.tx(() => { project.db.run(`UPDATE scenes SET ${sets.join(',')}, updated_at=? WHERE id=?`, ...vals, now(), sc.id); audit(project, { op: 'scene.edit', entity_type: 'scene', entity_id: sc.id, data: diff }); });
  done(project, 'update', [sc.id]);
  return sceneView(project, sceneRow(project, sc.id), { detail: true });
}
export function deleteScene(project, id) {
  const sc = requireScene(project, id);
  const sh = shotsOfScene(project, sc.id);
  project.db.tx(() => {
    project.db.run('DELETE FROM scene_shots WHERE scene_id=?', sc.id);
    project.db.run('DELETE FROM scenes WHERE id=?', sc.id);
    if (sh[0]) syncBoundaries(project, sh[0].source_id);
    audit(project, { op: 'scene.delete', entity_type: 'scene', entity_id: sc.id, data: { shots: sh.map((s) => s.id) } });
  });
  done(project, 'delete', [sc.id]);
  return { deleted: sc.id, unassigned_shots: sh.map((s) => s.id) };
}

// ---------- sequences (plain groupings of scenes)
export function sequenceView(project, s) {
  const scenes = project.db.all('SELECT * FROM scenes WHERE sequence_id=? AND merged_into IS NULL', s.id).map((r) => sceneView(project, r)).sort((a, b) => (a.source_id ?? '').localeCompare(b.source_id ?? '') || (a.start ?? 0) - (b.start ?? 0));
  return { id: s.id, name: s.name, summary: s.summary, scene_ids: scenes.map((x) => x.id), start: scenes[0]?.start ?? null, end: scenes[scenes.length - 1]?.end ?? null, created_at: s.created_at, updated_at: s.updated_at };
}
export const listSequences = (project) => project.db.all('SELECT * FROM sequences ORDER BY id').map((s) => sequenceView(project, s));
export function createSequence(project, { name, summary = null, scene_ids = [] }) {
  if (typeof name !== 'string' || !name.trim()) throw badRequest('name required');
  const scenes = scene_ids.map((i) => requireScene(project, i));
  const id = project.nextId('sequence'), t = now();
  project.db.tx(() => {
    project.db.run('INSERT INTO sequences(id,name,summary,meta,created_at,updated_at) VALUES (?,?,?,?,?,?)', id, name.trim(), summary, j({}), t, t);
    for (const s of scenes) project.db.run('UPDATE scenes SET sequence_id=?, updated_at=? WHERE id=?', id, t, s.id);
    audit(project, { op: 'sequence.create', entity_type: 'sequence', entity_id: id, data: { name, scenes: scenes.map((s) => s.id) } });
  });
  project.emit('scenes.changed', { op: 'sequence', ids: scenes.map((s) => s.id) });
  return sequenceView(project, project.db.get('SELECT * FROM sequences WHERE id=?', id));
}
export function updateSequence(project, id, patch) {
  const s = project.db.get('SELECT * FROM sequences WHERE id=?', id);
  if (!s) throw notFound(`Sequence ${id}`);
  project.db.tx(() => {
    if (patch.name !== undefined) { if (typeof patch.name !== 'string' || !patch.name.trim()) throw badRequest('name must be a non-empty string'); project.db.run('UPDATE sequences SET name=?, updated_at=? WHERE id=?', patch.name.trim(), now(), id); }
    if (patch.summary !== undefined) project.db.run('UPDATE sequences SET summary=?, updated_at=? WHERE id=?', patch.summary, now(), id);
    if (patch.scene_ids !== undefined) {
      const scenes = patch.scene_ids.map((i) => requireScene(project, i));
      project.db.run('UPDATE scenes SET sequence_id=NULL WHERE sequence_id=?', id);
      for (const sc of scenes) project.db.run('UPDATE scenes SET sequence_id=?, updated_at=? WHERE id=?', id, now(), sc.id);
    }
    audit(project, { op: 'sequence.edit', entity_type: 'sequence', entity_id: id, data: patch });
  });
  project.emit('scenes.changed', { op: 'sequence', ids: [] });
  return sequenceView(project, project.db.get('SELECT * FROM sequences WHERE id=?', id));
}
export function deleteSequence(project, id) {
  if (!project.db.get('SELECT 1 x FROM sequences WHERE id=?', id)) throw notFound(`Sequence ${id}`);
  project.db.tx(() => { project.db.run('UPDATE scenes SET sequence_id=NULL WHERE sequence_id=?', id); project.db.run('DELETE FROM sequences WHERE id=?', id); audit(project, { op: 'sequence.delete', entity_type: 'sequence', entity_id: id }); });
  project.emit('scenes.changed', { op: 'sequence', ids: [] });
  return { deleted: id };
}
/** proposed sequences: runs of consecutive scenes (same source, not yet in a sequence) that share a location or >= half of their characters with the run */
export function proposeSequences(project) {
  const scenes = listScenes(project).filter((s) => !s.sequence_id);
  const groups = []; let cur = null;
  for (const sc of scenes) {
    const locs = new Set(sc.locations.map((l) => l.asset_id)), chars = new Set(sc.characters.map((c) => c.asset_id));
    if (cur && cur.source === sc.source_id) {
      const sharedLoc = [...locs].filter((l) => cur.locs.has(l)), sharedCh = [...chars].filter((c) => cur.chars.has(c));
      const jac = chars.size && cur.chars.size ? sharedCh.length / Math.min(chars.size, cur.chars.size) : 0;
      if (sharedLoc.length || jac >= 0.5) { cur.scenes.push(sc.id); locs.forEach((l) => cur.locs.add(l)); chars.forEach((c) => cur.chars.add(c)); cur.reasons.push({ scene_id: sc.id, shared_locations: sharedLoc, shared_characters: sharedCh }); continue; }
    }
    if (cur && cur.scenes.length > 1) groups.push(cur);
    cur = { source: sc.source_id, scenes: [sc.id], locs, chars, reasons: [] };
  }
  if (cur && cur.scenes.length > 1) groups.push(cur);
  return groups.map((g) => ({ scene_ids: g.scenes, reasons: g.reasons, note: 'proposal only; POST /sequences to create it' }));
}

// ---------- contact sheets per scene (reuses the contact-sheet renderer; labels: shot id + timecode)
export async function buildSceneSheets(project, { sceneIds, force = false, signal } = {}) {
  const cfg = project.config('sheets');
  const scenes = sceneIds?.length ? sceneIds.map((i) => requireScene(project, i)) : project.db.all('SELECT * FROM scenes WHERE merged_into IS NULL ORDER BY source_id, start_shot_id');
  const outList = [];
  project.ensureDir('scenes');
  for (const sc of scenes) {
    signal?.throwIfAborted?.();
    const sh = shotsOfScene(project, sc.id);
    const cells = [];
    for (const s of sh) {
      const fr = project.db.all('SELECT * FROM shot_frames WHERE shot_id=? ORDER BY idx', s.id);
      const f = fr.find((x) => x.role === 'middle') ?? fr[Math.floor(fr.length / 2)];
      if (f) cells.push({ image: project.path(f.thumb_path), width: f.thumb_width, height: f.thumb_height, label: `${s.id}  ${timecode(s.start)}`, key: [s.id, s.start, f.dhash] });
    }
    if (!cells.length) { outList.push({ scene_id: sc.id, skipped: 'no frames (run extract)' }); continue; }
    const hash = hashObject({ cells: cells.map((c) => [c.label, c.key]), cfg: [cfg.columns, cfg.cell_width, cfg.label_size] });
    const id = `scenesheet:${sc.id}`;
    const ex = project.db.get('SELECT * FROM assets WHERE id=?', id);
    if (!force && ex && ex.input_hash === hash && existsSync(project.path(ex.path))) { outList.push({ scene_id: sc.id, path: ex.path, url: `/media/${project.slug}/${ex.path}`, cached: true }); continue; }
    const res = await renderSheet(project, cells, { cols: Math.min(cfg.columns, cells.length), cellWidth: cfg.cell_width, labelSize: cfg.label_size, outPath: project.path('scenes', `${sc.id}.jpg`), signal });
    const rel = project.rel(res.path);
    if (ex && ex.path !== rel) rmSync(project.path(ex.path), { force: true });
    project.db.run(`INSERT INTO assets(id,kind,name,path,meta,input_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET path=excluded.path, meta=excluded.meta, input_hash=excluded.input_hash, updated_at=excluded.updated_at`, id, 'scene_sheet', sc.id, rel, j({ scene_id: sc.id, shots: sh.map((s) => s.id), format: res.kind }), hash, now(), now());
    outList.push({ scene_id: sc.id, path: rel, url: `/media/${project.slug}/${rel}`, format: res.kind, cached: false });
  }
  project.emit('sheets.updated', { scenes: outList.map((o) => o.scene_id) });
  return outList;
}
