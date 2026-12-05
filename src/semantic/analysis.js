// Shot analysis service: frame selection, persistence rules (DB authoritative, analysis.json derived), user edits, staleness.
import { readFileSync, mkdirSync } from 'node:fs';
import { j, unj } from '../db/db.js';
import { hashObject, deepMerge } from '../util/stable.js';
import { badRequest, notFound } from '../util/errors.js';
import { validateAnalysis, filterColumns } from './analysis-schema.js';
import { audit } from './audit.js';
import { PROMPT_VERSION } from '../prompts/analyze_shot.js';

const now = () => new Date().toISOString();
export const RAW_TEXT_CAP = 64 * 1024;
export const ANALYZE_STAGE_VERSION = 1;
/** cache key of one shot's machine analysis: changes with boundaries, frames, prompt, model or analyze config */
/** `ext` (CLI providers only: { kind, edge }) is added to the key only when present, so HTTP-provider keys are unchanged */
export const analysisInputHash = (shot, sel, { modelId, cfgHash, ext }) => hashObject({ v: ANALYZE_STAGE_VERSION, prompt: PROMPT_VERSION, model: modelId, cfg: cfgHash, frames: sel.hash, start: shot.start, end: shot.end, ...(ext ? { ext } : {}) });

export function framesOf(project, shotId) { return project.db.all('SELECT * FROM shot_frames WHERE shot_id=? ORDER BY idx', shotId); }

/**
 * Choose the frames to send for a shot: drop frames the Phase 1 perceptual hash flagged redundant, cap at max_frames (evenly spaced,
 * always keeping first and last), keep temporal order. Returns null when the shot has no frames.
 * temporal: 'multi_frame' | 'static_by_hash' (>=3 frames sampled across the shot, all identical by hash) | 'single_frame'.
 */
export function selectFrames(project, shot, config) {
  const all = framesOf(project, shot.id);
  if (!all.length) return null;
  let cand = config.dedup ? all.filter((f) => !f.redundant) : all.slice();
  if (!cand.length) cand = [all[0]];
  if (cand.length > config.max_frames) {
    const n = config.max_frames, pick = new Set();
    for (let i = 0; i < n; i++) pick.add(Math.round((i * (cand.length - 1)) / Math.max(1, n - 1)));
    cand = [...pick].sort((a, b) => a - b).map((i) => cand[i]);
  }
  const temporal = cand.length >= 2 ? 'multi_frame' : (all.length >= 3 && all.slice(1).every((f) => f.redundant) && shot.duration >= 0.5 ? 'static_by_hash' : 'single_frame');
  const hash = hashObject({ image: config.image, f: cand.map((f) => [f.id, f.time, f.dhash, f.ahash, f.path]) });
  return { frames: cand, temporal, hash, total_frames: all.length };
}
export function loadImage(project, frame, which) {
  const rel = which === 'thumb' ? frame.thumb_path : frame.path;
  return { buffer: readFileSync(project.path(rel)), mime: 'image/jpeg', note: `${frame.id}`, width: which === 'thumb' ? frame.thumb_width : frame.width, height: which === 'thumb' ? frame.thumb_height : frame.height };
}

export function analysisRow(project, shotId) { return project.db.get('SELECT * FROM shot_analysis WHERE shot_id=?', shotId) ?? null; }
export const effectiveData = (row) => (row ? (unj(row.user_data) ?? unj(row.machine_data)) : null);

function setFilterColumns(project, shotId) {
  const row = analysisRow(project, shotId);
  const f = filterColumns(effectiveData(row));
  project.db.run(`UPDATE shot_analysis SET f_location=?, f_time_of_day=?, f_framing=?, f_angle=?, f_movement=?, f_lighting=?, f_characters=?, f_props=?, f_interior_exterior=? WHERE shot_id=?`,
    f.f_location ?? null, f.f_time_of_day ?? null, f.f_framing ?? null, f.f_angle ?? null, f.f_movement ?? null, f.f_lighting ?? null, f.f_characters ?? null, f.f_props ?? null, f.f_interior_exterior ?? null, shotId);
}

/** link ids (character_id / candidate_id) are derived from the asset catalog at read time */
function withLinks(project, data, shotId) {
  if (!data) return data;
  const out = structuredClone(data);
  const links = project.db.all(`SELECT l.asset_id, l.role, l.mention_key, a.type FROM catalog_asset_links l JOIN catalog_assets a ON a.id=l.asset_id WHERE l.shot_id=? AND l.state='active'`, shotId)
    .map((l) => ({ ...l, asset_id: resolveAlias(project, l.asset_id) }));
  const norm = (s) => String(s ?? '').toLowerCase();
  for (const ch of out.characters) {
    const hit = links.find((l) => l.type === 'character' && l.mention_key && norm(ch.label.value).replace(/[^a-z0-9 ]/g, '').includes(l.mention_key));
    if (hit) ch.character_id = hit.asset_id;
  }
  const loc = links.find((l) => ['location', 'interior_set', 'exterior_set', 'location_variant'].includes(l.type) && l.role === 'setting');
  if (loc) out.location.candidate_id = loc.asset_id;
  return out;
}
export function resolveAlias(project, id) {
  let cur = id;
  for (let i = 0; i < 20; i++) {
    const r = project.db.get('SELECT merged_into FROM catalog_assets WHERE id=?', cur);
    if (!r?.merged_into) return cur;
    cur = r.merged_into;
  }
  return cur;
}

/** machine-side staleness (frames/boundaries changed, model/prompt/config differ from the stored pass) */
export function staleness(project, shot, row, { config, modelId } = {}) {
  if (!row?.input_hash) return null;
  const sel = config ? selectFrames(project, shot, config) : null;
  const flags = {
    boundaries: row.shot_start !== shot.start || row.shot_end !== shot.end,
    frames: sel ? row.frames_hash !== sel.hash : null,
    prompt: row.prompt_version !== `analyze_shot@${PROMPT_VERSION}`,
    model: modelId ? row.model_id !== modelId : null,
  };
  return { ...flags, any: !!(flags.boundaries || flags.frames || flags.prompt || flags.model) };
}

export function analysisView(project, shotId, { config, modelId } = {}) {
  const shot = project.db.get('SELECT * FROM shots WHERE id=?', shotId);
  if (!shot) throw notFound(`Shot ${shotId}`);
  const row = analysisRow(project, shotId);
  if (!row) return { shot_id: shotId, exists: false, status: null, analysis: null, machine: null, user: null, user_edited: false, needs_review: false, stale: null, error: null };
  const machine = unj(row.machine_data), user = unj(row.user_data);
  return {
    shot_id: shotId, exists: true, status: row.status, error: row.error,
    analysis: withLinks(project, user ?? machine, shotId),     // effective version
    machine: withLinks(project, machine, shotId), user,
    user_edited: !!user, user_edited_at: row.user_edited_at, needs_review: !!row.needs_review,
    stale: staleness(project, shot, row, { config, modelId }),
    meta: { provider: row.provider_id, model: row.model_id, prompt_version: row.prompt_version, analyzed_at: row.analyzed_at, input_hash: row.input_hash, evidence: unj(row.evidence) },
    warnings: unj(row.evidence)?.warnings ?? [],
  };
}

export function writeAnalysisJson(project, shotId) {
  const shot = project.db.get('SELECT id FROM shots WHERE id=?', shotId);
  if (!shot) return;
  const v = analysisView(project, shotId);
  if (!v.exists) return;
  const row = analysisRow(project, shotId);
  mkdirSync(project.path('shots', shotId), { recursive: true });
  project.atomicWrite(project.path('shots', shotId, 'analysis.json'), JSON.stringify({
    schema: 'video-studio.shot-analysis', schema_version: 1, derived: true, note: 'Derived from project.sqlite; edits to this file are ignored.',
    shot_id: shotId, status: v.status, analysis: v.analysis, machine: v.machine, user_edited: v.user_edited, needs_review: v.needs_review, meta: v.meta,
    raw: row.raw ? { text: row.raw, note: 'raw model text of the latest machine pass; may be invalid JSON' } : null, error: v.error,
  }, null, 2));
}

/** persist the outcome of a machine pass. Never overwrites a user edit: a changed machine version is stored beside it and flagged. */
export function saveMachineResult(project, shot, { ok, value, raw, error, hash, framesHash, modelId, providerId, evidence, configHash }) {
  const t = now();
  const prev = analysisRow(project, shot.id);
  const rawCapped = raw ? String(raw).slice(0, RAW_TEXT_CAP) : null;
  project.db.tx(() => {
    if (!prev) {
      project.db.run(`INSERT INTO shot_analysis(shot_id,source_id,status,machine_data,raw,error,input_hash,frames_hash,shot_start,shot_end,shot_revision,model_id,provider_id,prompt_version,config_hash,evidence,needs_review,analyzed_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`, shot.id, shot.source_id, ok ? 'ok' : 'error', ok ? j(value) : null, rawCapped, ok ? null : error, ok ? hash : null, framesHash, shot.start, shot.end, shot.revision,
      modelId, providerId, `analyze_shot@${PROMPT_VERSION}`, configHash ?? null, j(evidence), t, t);
    } else if (ok) {
      const changed = prev.machine_data !== j(value) && JSON.stringify(unj(prev.machine_data)) !== JSON.stringify(value);
      const review = prev.user_data ? (changed ? 1 : prev.needs_review) : 0;
      project.db.run(`UPDATE shot_analysis SET status='ok', machine_data=?, raw=?, error=NULL, input_hash=?, frames_hash=?, shot_start=?, shot_end=?, shot_revision=?, model_id=?, provider_id=?, prompt_version=?, config_hash=?, evidence=?, needs_review=?, analyzed_at=?, updated_at=? WHERE shot_id=?`,
        j(value), rawCapped, hash, framesHash, shot.start, shot.end, shot.revision, modelId, providerId, `analyze_shot@${PROMPT_VERSION}`, configHash ?? null, j(evidence), review, t, t, shot.id);
    } else {   // failed pass: keep the last good machine data, record the error
      project.db.run(`UPDATE shot_analysis SET status='error', raw=?, error=?, updated_at=? WHERE shot_id=?`, rawCapped, error, t, shot.id);
    }
    setFilterColumns(project, shot.id);
  });
  if (!ok) { writeAnalysisJson(project, shot.id); return analysisView(project, shot.id); }
  if (prev?.user_data) audit(project, { actor: 'system', op: 'analysis.machine_version_stored', entity_type: 'analysis', entity_id: shot.id, data: { needs_review: true } });
  writeAnalysisJson(project, shot.id);
  project.emit('analysis.updated', { shot_id: shot.id, status: ok ? 'ok' : 'error', needs_review: !!analysisRow(project, shot.id)?.needs_review });
  return analysisView(project, shot.id);
}

/** user edit: body.analysis (full document) or body.patch (deep-merged onto the effective version). Validated like model output. */
export function saveUserEdit(project, shotId, { analysis, patch }) {
  const shot = project.db.get('SELECT * FROM shots WHERE id=?', shotId);
  if (!shot) throw notFound(`Shot ${shotId}`);
  const row = analysisRow(project, shotId);
  let doc = analysis;
  if (doc === undefined) {
    if (!patch || typeof patch !== 'object') throw badRequest('body needs "analysis" (full document) or "patch" (partial)');
    const base = effectiveData(row);
    if (!base) throw badRequest('no analysis exists for this shot yet: send a full "analysis" document instead of a "patch"');
    doc = deepMerge(base, patch);
  }
  const v = validateAnalysis(doc, { shotId });
  if (!v.ok) throw badRequest('analysis failed validation', { errors: v.errors });
  const t = now();
  const before = effectiveData(row);
  project.db.tx(() => {
    if (!row) {
      project.db.run(`INSERT INTO shot_analysis(shot_id,source_id,status,user_data,user_edited_at,needs_review,updated_at) VALUES (?,?,?,?,?,0,?)`, shotId, shot.source_id, 'ok', j(v.value), t, t);
    } else {
      project.db.run('UPDATE shot_analysis SET user_data=?, user_edited_at=?, needs_review=0, updated_at=? WHERE shot_id=?', j(v.value), t, t, shotId);
    }
    setFilterColumns(project, shotId);
    audit(project, { op: 'analysis.edit', entity_type: 'analysis', entity_id: shotId, data: { before, after: v.value } });
  });
  writeAnalysisJson(project, shotId);
  project.emit('analysis.updated', { shot_id: shotId, status: 'ok', user_edited: true, needs_review: false });
  return { view: analysisView(project, shotId), warnings: v.warnings };
}
/** resolve a "needs review" flag: 'keep' my edit, or 'accept' the new machine version (drops my edit) */
export function resolveReview(project, shotId, action) {
  const row = analysisRow(project, shotId);
  if (!row) throw notFound(`Analysis for ${shotId}`);
  if (!['keep', 'accept'].includes(action)) throw badRequest('action must be keep|accept');
  if (action === 'accept' && !row.machine_data) throw badRequest('there is no machine version to accept');
  project.db.tx(() => {
    if (action === 'accept') project.db.run('UPDATE shot_analysis SET user_data=NULL, user_edited_at=NULL, needs_review=0, updated_at=? WHERE shot_id=?', now(), shotId);
    else project.db.run('UPDATE shot_analysis SET needs_review=0, updated_at=? WHERE shot_id=?', now(), shotId);
    setFilterColumns(project, shotId);
    audit(project, { op: `analysis.review_${action}`, entity_type: 'analysis', entity_id: shotId });
  });
  writeAnalysisJson(project, shotId);
  project.emit('analysis.updated', { shot_id: shotId, status: row.status, user_edited: action === 'keep', needs_review: false });
  return analysisView(project, shotId);
}
/** drop the user edit and go back to the machine version */
export function revertUserEdit(project, shotId) {
  const row = analysisRow(project, shotId);
  if (!row?.user_data) throw badRequest('this shot has no user edit');
  if (!row.machine_data) { project.db.run('DELETE FROM shot_analysis WHERE shot_id=?', shotId); }
  else { project.db.run('UPDATE shot_analysis SET user_data=NULL, user_edited_at=NULL, needs_review=0, updated_at=? WHERE shot_id=?', now(), shotId); setFilterColumns(project, shotId); }
  audit(project, { op: 'analysis.revert', entity_type: 'analysis', entity_id: shotId });
  writeAnalysisJson(project, shotId);
  project.emit('analysis.updated', { shot_id: shotId, reverted: true });
  return analysisView(project, shotId);
}

export function listAnalyses(project, q = {}) {
  const w = [], p = [];
  if (q.source) { w.push('a.source_id=?'); p.push(q.source); }
  if (q.status) { w.push('a.status=?'); p.push(q.status); }
  if (q.needs_review != null) w.push(`a.needs_review=${String(q.needs_review) === 'true' ? 1 : 0}`);
  if (q.user_edited != null) w.push(`a.user_data IS ${String(q.user_edited) === 'true' ? 'NOT ' : ''}NULL`);
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  const rows = project.db.all(`SELECT a.shot_id FROM shot_analysis a JOIN shots s ON s.id=a.shot_id ${where} ORDER BY s.source_id, s.start LIMIT ? OFFSET ?`, ...p, Math.min(Number(q.limit) || 500, 5000), Number(q.offset) || 0);
  return rows.map((r) => analysisView(project, r.shot_id));
}
