// Prompt assembly, versioning, stickiness, staleness, history/diff/restore, batch generation and export.
// Assembly is DETERMINISTIC from stored components + style + generator profile. A user edit or approval is never overwritten by regeneration:
// a changed machine version is stored beside it (needs_review) and the active (user/approved) version turns stale.
import { listOpenArtProfiles } from '../providers/openart-cache.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { j, unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { badRequest, notFound, conflict, StudioError } from '../util/errors.js';
import { audit } from '../semantic/audit.js';
import { csvCell } from '../exporters/csv.js';
import { selectShots, filterFrom } from '../util/selection.js';
import { round6 } from '../util/time.js';
import { requireAsset, LOCATION_TYPES } from '../semantic/catalog.js';
import { getProfile, fitPrompt, nearestAspect, sourceAspect, planDuration, NEGATIVE_KEY, BUILTIN_PROFILES, customProfiles, profileExists } from './profiles.js';
import { activeStyleId, resolveStyle, styleForShot } from './styles.js';
import { KINDS, KIND_NAMES, RECIPE_VERSION, buildComponents, syncComponents, overlay, componentViews } from './components.js';
import { shotData } from './shotdata.js';
import { listReferences } from './canon.js';
import { sceneShotIds } from './shotdata.js';

const now = () => new Date().toISOString();
export const makeCtx = (project) => ({ project, cache: new Map() });
const profileFor = (project, kind, override) => getProfile(project, override ?? project.config('production')[KINDS[kind].profile]);

// ---------------------------------------------------------------- assembly (pure)
/**
 * comps: overlay() output (effective text, enabled, locked literals ...). Returns { text, negative_text, components_hash, meta }.
 * Components the kind does not use, disabled ones, empty ones and unknown ones are listed in meta.components with the reason they are absent.
 */
export function assemble({ kind, comps, style, profile, geometry = null, targetKey = '' }) {
  const recipe = KINDS[kind];
  const by = new Map(comps.map((c) => [c.component, c]));
  const used = [], list = [], literals = [], names = [], warnings = [];
  for (const key of recipe.components) {
    const c = by.get(key);
    let text = c?.enabled !== false ? (c?.text ?? '').trim() : '';
    let basis = c?.basis ?? 'unknown', directive = false;
    if (!text && recipe.directives?.[key] && c?.enabled !== false) { text = recipe.directives[key]; basis = 'adapted'; directive = true; }
    if (!text) {
      const reason = c && c.enabled === false ? 'disabled by user' : (c?.flags?.[0]?.message ?? 'no data');
      list.push({ key, included: false, basis: 'unknown', reason, flags: c?.flags ?? [] });
      if (c && c.enabled !== false && !(c.flags ?? []).some((f) => f.code === 'not_applicable')) warnings.push(`${key}: omitted (${reason})`);
      continue;
    }
    if (key === 'style' && profile.prompt_style?.verbosity === 'terse' && !c?.edited && style.short) text = style.short;
    used.push({ key, text, protected_text: directive ? '' : (c?.protected_text ?? ''), basis });
    list.push({ key, included: true, basis, edited: !!c?.edited, directive, chars: text.length, flags: c?.flags ?? [], sources: c?.sources ?? [] });
    if (c && !directive) { literals.push(...(c.locked_literals ?? [])); names.push(...(c.names ?? [])); }
  }
  const terms = style.negative;
  let negative_text = '';
  if (terms.length) {
    if (profile.supports_negative_prompt) negative_text = terms.join(', ');
    else used.push({ key: NEGATIVE_KEY, text: `Avoid: ${terms.join(', ')}.`, protected_text: '', basis: 'adapted' });
  }
  const fit = fitPrompt(used, profile);
  const missing = [...new Set(literals)].filter((l) => !fit.text.includes(l));
  if (missing.length) warnings.push(`locked attributes missing from the fitted text: ${missing.join('; ')}`);
  if (fit.over_limit) warnings.push(`prompt is ${fit.length} characters, over the profile limit of ${fit.limit} (locked continuity attributes are never cut)`);
  for (const d of fit.dropped) warnings.push(`dropped "${d.component}" (${d.chars} chars) to fit ${fit.limit} characters`);
  for (const t of fit.truncated) warnings.push(`shortened "${t.component}" ${t.from} -> ${t.to} chars (kept ${t.kept})`);
  const hash = hashObject({ v: RECIPE_VERSION, kind, profile, style: [style.id, style.version], comps: list.filter((c) => c.included).map((c) => { const o = by.get(c.key); return [c.key, c.directive ? 'directive' : o?.text, o?.machine_hash ?? null]; }), negative: terms, geometry, targetKey });
  const compMeta = list.map((c) => { const f = fit.parts.find((p) => p.key === c.key); return f ? { ...c, fit: f.state, final_chars: f.chars } : c; });
  return {
    text: fit.text, negative_text, components_hash: hash,
    meta: { recipe_version: RECIPE_VERSION, components: compMeta, fit: { limit: fit.limit, length: fit.length, over_limit: fit.over_limit, dropped: fit.dropped, truncated: fit.truncated }, warnings,
      required_literals: [...new Set(literals)], required_names: [...new Set(names)], negative_in_text: !profile.supports_negative_prompt && terms.length > 0 },
  };
}

/** aspect ratio + duration plan of a shot for a profile (derived from the source shot, never invented) */
export function shotProduction(ctx, shotId, profile) {
  const { project } = ctx;
  const sd = shotData(ctx, shotId);
  const src = project.sourceRow(sd.shot.source_id);
  const ratio = sourceAspect(src);
  const cuts = project.db.all('SELECT start,end FROM dialogue WHERE source_id=? AND end>? AND start<? AND kind=\'speech\' ORDER BY start', src.id, sd.shot.start, sd.shot.end).flatMap((d) => [d.start, d.end]).sort((a, b) => a - b);
  return {
    source: { width: src.width, height: src.height, sar: src.sar, dar: src.dar, fps: src.fps_avg },
    aspect: ratio ? nearestAspect(ratio, profile.aspect_ratios) : null,
    duration: planDuration(sd.shot, profile, { dialogueCuts: cuts }),
    geometry: { start: round6(sd.shot.start), end: round6(sd.shot.end), duration: round6(sd.shot.duration) },
  };
}

// ---------------------------------------------------------------- storage
const slotRows = (project, type, id, kind, profileId) => project.db.all('SELECT * FROM prompts WHERE target_type=? AND target_id=? AND kind=? AND profile_id=? ORDER BY version', type, id, kind, profileId);
export const promptRows = (project, id) => project.db.all('SELECT * FROM prompts WHERE id=? ORDER BY version', id);
export function activePrompt(project, id) {
  const r = project.db.get('SELECT * FROM prompts WHERE id=? AND active=1', id);
  if (!r) throw notFound(`Prompt ${id}`);
  return r;
}
const nextVer = (rows) => (rows.length ? rows[rows.length - 1].version : 0) + 1;
function insertRow(project, o) {
  project.db.run(`INSERT INTO prompts(id,version,target_type,target_id,kind,profile_id,style_id,style_version,components_hash,text,negative_text,status,author,parent_version,active,needs_review,meta,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    o.id, o.version, o.target_type, o.target_id, o.kind, o.profile_id, o.style_id, o.style_version, o.components_hash, o.text, o.negative_text ?? null, o.status ?? 'draft', o.author, o.parent_version ?? null, o.active ? 1 : 0, o.needs_review ? 1 : 0, j(o.meta), now());
}
/**
 * Create / update the machine version of a prompt slot (target, kind, profile). Returns { id, version, action } with action in
 * created | unchanged | replaced (a draft machine version was superseded) | review (stored beside a user/approved version).
 */
export function upsertMachineVersion(project, { type, id: targetId, kind, profile, style, assembled, pinned = false, extraMeta = {} }) {
  const rows = slotRows(project, type, targetId, kind, profile.id);
  const meta = { ...assembled.meta, style_pinned: pinned, ...extraMeta };
  const base = { target_type: type, target_id: targetId, kind, profile_id: profile.id, style_id: style.id, style_version: style.version, components_hash: assembled.components_hash, text: assembled.text, negative_text: assembled.negative_text };
  if (!rows.length) {
    const pid = project.nextId('prompt');
    insertRow(project, { ...base, id: pid, version: 1, author: 'machine', active: true, meta });
    return { id: pid, version: 1, action: 'created' };
  }
  const pid = rows[0].id;
  const active = rows.find((r) => r.active);
  const sticky = !!active && (active.author === 'user' || active.status === 'approved' || unj(active.meta)?.stale?.was === 'approved');
  const polished = (r) => !!unj(r.meta)?.polish;
  if (active && active.components_hash === base.components_hash) {
    if (active.status === 'stale') {   // inputs are back to what the version was built from
      project.db.run(`UPDATE prompts SET status=?, meta=? WHERE id=? AND version=?`, unj(active.meta)?.stale?.was === 'approved' ? 'approved' : 'draft', j({ ...unj(active.meta), stale: undefined }), pid, active.version);
      return { id: pid, version: active.version, action: 'unchanged' };
    }
    if (active.style_version !== style.version) project.db.run('UPDATE prompts SET style_version=? WHERE id=? AND version=?', style.version, pid, active.version);
    return { id: pid, version: active.version, action: 'unchanged' };
  }
  if (!sticky) {
    project.db.tx(() => {
      const v = nextVer(rows);
      if (active) project.db.run('UPDATE prompts SET active=0 WHERE id=? AND active=1', pid);
      insertRow(project, { ...base, id: pid, version: v, author: 'machine', parent_version: active?.version ?? null, active: true, meta });
      project.db.run('UPDATE prompts SET needs_review=0 WHERE id=? AND active=0 AND needs_review=1 AND author=\'machine\'', pid);
    });
    return { id: pid, version: nextVer(rows), action: active ? 'replaced' : 'created' };
  }
  // sticky: an equal pending machine version is not duplicated
  const pending = [...rows].reverse().find((r) => !r.active && r.author === 'machine' && r.needs_review && !polished(r));
  if (pending && pending.components_hash === base.components_hash) return { id: pid, version: pending.version, action: 'review', unchanged: true };
  const v = nextVer(rows);
  project.db.tx(() => {
    project.db.run(`UPDATE prompts SET needs_review=0 WHERE id=? AND active=0 AND needs_review=1 AND author='machine'`, pid);
    insertRow(project, { ...base, id: pid, version: v, author: 'machine', parent_version: active.version, active: false, needs_review: true, meta });
    if (active.status !== 'stale') project.db.run('UPDATE prompts SET status=\'stale\', meta=? WHERE id=? AND version=?', j({ ...unj(active.meta), stale: { was: active.status === 'approved' ? 'approved' : active.author, at: now(), reasons: ['upstream data changed'] } }), pid, active.version);
  });
  return { id: pid, version: v, action: 'review' };
}

export function promptView(project, r, { versions = false, refs = false, profiles = null } = {}) {
  const meta = unj(r.meta, {});
  const out = {
    orphaned: !(profiles ? profiles.has(r.profile_id) : profileExists(project, r.profile_id)),
    id: r.id, version: r.version, target_type: r.target_type, target_id: r.target_id, kind: r.kind, profile_id: r.profile_id, style_id: r.style_id, style_version: r.style_version,
    status: r.status, author: r.author, active: !!r.active, needs_review: !!r.needs_review, parent_version: r.parent_version, text: r.text, negative_text: r.negative_text ?? '',
    chars: r.text.length, components_hash: r.components_hash, meta, created_at: r.created_at,
    pending_review: project.db.get('SELECT COUNT(*) n FROM prompts WHERE id=? AND needs_review=1', r.id).n, version_count: project.db.get('SELECT COUNT(*) n FROM prompts WHERE id=?', r.id).n,
  };
  if (versions) out.versions = promptRows(project, r.id).map((x) => ({ version: x.version, author: x.author, status: x.status, active: !!x.active, needs_review: !!x.needs_review, parent_version: x.parent_version, chars: x.text.length, style_version: x.style_version, polished: !!unj(x.meta)?.polish, created_at: x.created_at }));
  if (refs) out.reference_images = referenceImagesFor(project, r);
  return out;
}
export function getPrompt(project, id, { version, ...o } = {}) {
  const r = version != null ? project.db.get('SELECT * FROM prompts WHERE id=? AND version=?', id, Number(version)) : project.db.get('SELECT * FROM prompts WHERE id=? AND active=1', id);
  if (!r) throw notFound(`Prompt ${id}${version != null ? ` version ${version}` : ''}`);
  return promptView(project, r, o);
}
export function listPrompts(project, q = {}) {
  const w = ['p.active=1'], a = [];
  if (q.all_versions) w.length = 0;
  for (const [k, col] of [['target_type', 'p.target_type'], ['kind', 'p.kind'], ['status', 'p.status'], ['profile', 'p.profile_id'], ['style', 'p.style_id']]) if (q[k]) { w.push(`${col}=?`); a.push(q[k]); }
  if (q.target) { w.push('p.target_id=?'); a.push(q.target); }
  if (q.needs_review != null) w.push(`(SELECT COUNT(*) FROM prompts x WHERE x.id=p.id AND x.needs_review=1)${String(q.needs_review) === 'true' ? '>0' : '=0'}`);
  let rows = project.db.all(`SELECT p.* FROM prompts p ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY p.target_type DESC, p.target_id, p.kind`, ...a);
  if (q.shotIds) { const set = new Set(q.shotIds); rows = rows.filter((r) => r.target_type === 'asset' || set.has(r.target_id)); if (q.shots_only) rows = rows.filter((r) => r.target_type === 'shot'); }
  const profiles = new Set([...BUILTIN_PROFILES.map((x) => x.id), ...Object.keys(customProfiles(project)), ...listOpenArtProfiles(project).map((x) => x.id)]);
  if (q.orphaned != null) rows = rows.filter((r) => !profiles.has(r.profile_id) === (String(q.orphaned) === 'true'));
  const total = rows.length;
  const limit = Math.min(Number(q.limit) || 1000, 5000), offset = Number(q.offset) || 0;
  return { total, limit, offset, prompts: rows.slice(offset, offset + limit).map((r) => promptView(project, r, { profiles })) };
}

// ---------------------------------------------------------------- generation
export function targetsFor(project, { shotIds, shots: shotsSpec, sceneId, range, assets = true, includeShots = true, kinds = KIND_NAMES } = {}) {
  const out = [];
  ({ shotIds, range } = filterFrom(project, { shotIds, shots: shotsSpec, range }));
  const want = (t) => kinds.some((k) => KINDS[k].target === t);
  if (includeShots && want('shot')) {
    let ids = shotIds;
    if (sceneId) ids = sceneShotIds(makeCtx(project), sceneId);
    for (const s of selectShots(project, { shotIds: ids, range })) out.push({ type: 'shot', id: s.id });
  }
  if (assets && want('asset')) {
    const all = project.db.all(`SELECT id,type FROM catalog_assets WHERE merged_into IS NULL AND status<>'rejected' ORDER BY type,id`);
    for (const a of all) {
      if (a.type === 'character' && kinds.some((k) => KINDS[k].family === 'character')) out.push({ type: 'asset', id: a.id });
      else if (LOCATION_TYPES.includes(a.type) && kinds.includes('location_establishing_image')) out.push({ type: 'asset', id: a.id });
    }
    // asset prompts of a scoped (scene / range / shots) request: only assets that appear in the selected shots
    if (shotIds || sceneId || range) {
      const inShots = new Set(project.db.all(`SELECT DISTINCT asset_id FROM catalog_asset_links WHERE state='active' AND shot_id IN (${(out.filter((t) => t.type === 'shot').map(() => '?').join(',')) || "''"})`, ...out.filter((t) => t.type === 'shot').map((t) => t.id)).map((r) => r.asset_id));
      return out.filter((t) => t.type === 'shot' || inShots.has(t.id));
    }
  }
  return out;
}
/**
 * Generate (sync, deterministic) the prompts of ONE target: refreshes its stored components, then assembles every applicable kind.
 * opts: { kinds, styleId (pin), profileId (pin), ctx }.  Returns { target, results:[{kind, action, id, version, skipped?}], components }.
 */
export function generateForTarget(project, target, { kinds = project.config('production').kinds, styleId, profileId, ctx = makeCtx(project) } = {}) {
  const type = target.type, id = target.id;
  const style = type === 'shot' ? styleForShot(project, id, styleId) : resolveStyle(project, styleId ?? activeStyleId(project));
  const built = buildComponents(ctx, type, id, style);
  const res = { target: { type, id }, style: { id: style.id, version: style.version }, results: [], components: null };
  if (!built) { res.results.push({ kind: null, skipped: type === 'asset' ? 'asset type has no prompt kinds' : 'shot not found' }); return res; }
  const sync = syncComponents(project, type, id, built);
  res.components = sync;
  const eff = overlay(project, type, id, built);
  const byKey = new Map(built.map((c) => [c.component, c]));
  for (const kind of kinds) {
    const K = KINDS[kind];
    if (!K) throw badRequest(`unknown prompt kind "${kind}"`, { allowed: KIND_NAMES });
    if (K.target !== type) continue;
    if (type === 'asset') { const a = requireAsset(project, id); if (K.family === 'character' && a.type !== 'character') continue; if (K.family === 'location' && !LOCATION_TYPES.includes(a.type)) continue; }
    const profile = profileFor(project, kind, profileId);
    const miss = (K.requires ?? []).find((k) => !byKey.get(k)?.text);
    if (miss) { res.results.push({ kind, skipped: `${miss === 'camera_movement' ? 'camera movement is unknown' : miss === 'characters' ? 'no characters in the shot' : miss + ' is missing'}; nothing is asserted` }); continue; }
    const geometry = type === 'shot' ? shotProduction(ctx, id, profile) : null;
    const extraWarn = [];
    if (K.needsI2V && !profile.supports_image_to_video) extraWarn.push(`profile ${profile.id} does not declare image-to-video support`);
    const assembled = assemble({ kind, comps: eff, style, profile, geometry: geometry?.geometry ?? null, targetKey: `${type}:${id}` });
    assembled.meta.warnings.push(...extraWarn);
    const r = upsertMachineVersion(project, { type, id, kind, profile, style, assembled, pinned: !!styleId, extraMeta: { production: geometry, profile_hash: hashObject(profile) } });
    res.results.push({ kind, ...r, chars: assembled.text.length, warnings: assembled.meta.warnings.length });
  }
  return res;
}
/** re-evaluate one active prompt row against current inputs (no writes): { reasons, fresh (assembly)|null } */
function evaluate(project, r, ctx, builtCache) {
  const meta = unj(r.meta, {});
  const reasons = [];
  let fresh = null;
  try {
    const exists = r.target_type === 'shot' ? project.db.get('SELECT 1 FROM shots WHERE id=?', r.target_id) : project.db.get('SELECT 1 FROM catalog_assets WHERE id=?', r.target_id);
    if (!exists) reasons.push('target no longer exists');
    else {
      const style = r.target_type === 'shot' ? styleForShot(project, r.target_id, meta.style_pinned ? r.style_id : undefined) : resolveStyle(project, meta.style_pinned ? r.style_id : activeStyleId(project));
      if (style.id !== r.style_id) reasons.push(`style changed (${r.style_id} -> ${style.id})`);
      else if (style.version !== r.style_version) reasons.push(`style version ${r.style_version} -> ${style.version}`);
      const k = `${r.target_type}:${r.target_id}:${style.id}:${style.version}`;
      let built = builtCache.get(k);
      if (!built) { built = buildComponents(ctx, r.target_type, r.target_id, style); builtCache.set(k, built); }
      let profile; try { profile = getProfile(project, r.profile_id); } catch { reasons.push(`profile ${r.profile_id} no longer exists`); }
      if (built && profile) {
        const geometry = r.target_type === 'shot' ? shotProduction(ctx, r.target_id, profile).geometry : null;
        fresh = assemble({ kind: r.kind, comps: overlay(project, r.target_type, r.target_id, built), style, profile, geometry, targetKey: `${r.target_type}:${r.target_id}` });
        fresh.style = style;
        if (fresh.components_hash !== r.components_hash) reasons.push(...explainDiff(meta, fresh.meta, r, geometry));
      }
    }
  } catch (e) { reasons.push(`could not evaluate: ${e.message}`); }
  return { reasons, fresh };
}
/** staleness of every active prompt of the given targets. persist=true records status 'stale' (and clears it again when inputs match). */
export function checkStale(project, { targets, persist = false, ctx = makeCtx(project) } = {}) {
  const rows = project.db.all('SELECT * FROM prompts WHERE active=1 ORDER BY target_type, target_id, kind');
  const sel = targets ? new Set(targets.map((t) => `${t.type}:${t.id}`)) : null;
  const out = [];
  const builtCache = new Map();
  for (const r of rows) {
    if (sel && !sel.has(`${r.target_type}:${r.target_id}`)) continue;
    const meta = unj(r.meta, {});
    const { reasons } = evaluate(project, r, ctx, builtCache);
    const stale = reasons.length > 0;
    out.push({ id: r.id, version: r.version, target_type: r.target_type, target_id: r.target_id, kind: r.kind, stale, reasons });
    if (persist) {
      if (stale && r.status !== 'stale') project.db.run('UPDATE prompts SET status=\'stale\', meta=? WHERE id=? AND version=?', j({ ...meta, stale: { was: r.status === 'approved' ? 'approved' : r.author, at: now(), reasons } }), r.id, r.version);
      else if (stale) project.db.run('UPDATE prompts SET meta=? WHERE id=? AND version=?', j({ ...meta, stale: { ...meta.stale, reasons } }), r.id, r.version);
      else if (r.status === 'stale') project.db.run('UPDATE prompts SET status=?, meta=? WHERE id=? AND version=?', meta.stale?.was === 'approved' ? 'approved' : 'draft', j({ ...meta, stale: undefined }), r.id, r.version);
    }
  }
  if (persist && out.some((o) => o.stale)) project.emit('prompts.stale', { count: out.filter((o) => o.stale).length, ids: out.filter((o) => o.stale).map((o) => o.id).slice(0, 200) });
  return out;
}
function explainDiff(oldMeta, newMeta, row, geometry) {
  const reasons = [];
  const was = new Map((oldMeta.components ?? []).map((c) => [c.key, c]));
  for (const c of newMeta.components ?? []) {
    const o = was.get(c.key);
    if (!o) continue;
    if (!!o.included !== !!c.included) reasons.push(`${c.key} ${c.included ? 'now has data' : 'no longer available'}`);
    else if (c.included && (o.chars !== c.chars || hashObject(o.sources) !== hashObject(c.sources))) reasons.push(`${c.key} changed`);
  }
  if (oldMeta.production?.geometry && geometry && (oldMeta.production.geometry.start !== geometry.start || oldMeta.production.geometry.end !== geometry.end)) reasons.push('shot boundaries changed');
  if (!reasons.length) reasons.push('upstream data, profile or recipe changed');
  return [...new Set(reasons)];
}
export function refreshStale(project, opts = {}) { return checkStale(project, { ...opts, persist: true }); }

// ---------------------------------------------------------------- edits, approval, history
function newUserVersion(project, rows, active, { text, negative_text, meta, status = 'draft', note }) {
  const v = nextVer(rows);
  project.db.tx(() => {
    project.db.run('UPDATE prompts SET active=0 WHERE id=? AND active=1', active.id);
    insertRow(project, { ...active, id: active.id, version: v, text, negative_text: negative_text ?? active.negative_text, status, author: 'user', parent_version: active.version, active: true, needs_review: false, meta: { ...unj(active.meta), ...meta, stale: undefined, note } });
    project.db.run(`UPDATE prompts SET needs_review=0 WHERE id=? AND needs_review=1 AND version<?`, active.id, v);
  });
  return v;
}
/** edit the prompt text: creates a new USER version (sticky). Prompts longer than the profile limit are accepted with a warning. */
export function editPrompt(project, id, { text, negative_text } = {}) {
  const active = activePrompt(project, id);
  if (text !== undefined && (typeof text !== 'string' || !text.trim())) throw badRequest('text must be a non-empty string');
  if (negative_text !== undefined && typeof negative_text !== 'string') throw badRequest('negative_text must be a string');
  if (text === undefined && negative_text === undefined) throw badRequest('nothing to edit (text, negative_text)');
  const rows = promptRows(project, id);
  const t = text?.trim() ?? active.text;
  const prof = (() => { try { return getProfile(project, active.profile_id); } catch { return null; } })();
  const v = newUserVersion(project, rows, active, { text: t, negative_text: negative_text ?? active.negative_text, meta: { edited_from: active.version, over_limit: prof ? t.length > prof.max_prompt_chars : null } });
  audit(project, { op: 'prompt.edit', entity_type: 'prompt', entity_id: id, data: { version: v, from: active.version } });
  project.emit('prompts.updated', { id, version: v, op: 'edit' });
  return getPrompt(project, id);
}
export function approvePrompt(project, id) {
  const active = activePrompt(project, id);
  if (active.status === 'stale') throw conflict('this version is stale (its inputs changed): regenerate, review the pending version or edit it before approving');
  project.db.run('UPDATE prompts SET status=\'approved\' WHERE id=? AND version=?', id, active.version);
  audit(project, { op: 'prompt.approve', entity_type: 'prompt', entity_id: id, data: { version: active.version } });
  project.emit('prompts.updated', { id, version: active.version, op: 'approve' });
  return getPrompt(project, id);
}
export function unapprovePrompt(project, id) {
  const active = activePrompt(project, id);
  project.db.run('UPDATE prompts SET status=\'draft\' WHERE id=? AND version=? AND status=\'approved\'', id, active.version);
  return getPrompt(project, id);
}
/** make an older version (or a pending machine version) the active one, as a NEW user version (history is append-only) */
export function restorePrompt(project, id, version) {
  const rows = promptRows(project, id);
  const src = rows.find((r) => r.version === Number(version));
  if (!src) throw notFound(`Prompt ${id} version ${version}`);
  const active = rows.find((r) => r.active);
  const v = newUserVersion(project, rows, active, { text: src.text, negative_text: src.negative_text, status: 'draft', meta: { restored_from: src.version }, note: `restored from version ${src.version}` });
  project.db.run('UPDATE prompts SET components_hash=?, style_id=?, style_version=? WHERE id=? AND version=?', src.components_hash, src.style_id, src.style_version, id, v);
  audit(project, { op: 'prompt.restore', entity_type: 'prompt', entity_id: id, data: { version: v, restored_from: src.version } });
  project.emit('prompts.updated', { id, version: v, op: 'restore' });
  return getPrompt(project, id);
}
/** "keep my version": drop the review flags and re-baseline the active version on the CURRENT inputs (it stops being stale until inputs change again) */
export function dismissReview(project, id) {
  const a = activePrompt(project, id);
  const { fresh } = evaluate(project, a, makeCtx(project), new Map());
  project.db.tx(() => {
    project.db.run('UPDATE prompts SET needs_review=0 WHERE id=?', id);
    if (fresh) project.db.run('UPDATE prompts SET components_hash=?, style_id=?, style_version=?, status=CASE WHEN status=\'stale\' THEN ? ELSE status END, meta=? WHERE id=? AND version=?', fresh.components_hash, fresh.style.id, fresh.style.version, unj(a.meta)?.stale?.was === 'approved' ? 'approved' : 'draft', j({ ...unj(a.meta), stale: undefined }), id, a.version);
  });
  project.emit('prompts.updated', { id, version: a.version, op: 'dismiss_review' });
  return getPrompt(project, id);
}
export function promptHistory(project, id) {
  const rows = promptRows(project, id);
  if (!rows.length) throw notFound(`Prompt ${id}`);
  return { id, versions: rows.map((r) => promptView(project, r)).reverse() };
}
const words = (s) => String(s).split(/(\s+)/).filter((x) => x !== '');
/** word level diff (LCS) of two texts -> [{ op: equal|insert|delete, text }] */
export function diffText(a, b) {
  const A = words(a), B = words(b);
  const n = A.length, m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let k = m - 1; k >= 0; k--) L[i][k] = A[i] === B[k] ? L[i + 1][k + 1] + 1 : Math.max(L[i + 1][k], L[i][k + 1]);
  const ops = [];
  const push = (op, text) => { const last = ops[ops.length - 1]; if (last && last.op === op) last.text += text; else ops.push({ op, text }); };
  let i = 0, k = 0;
  while (i < n && k < m) { if (A[i] === B[k]) { push('equal', A[i]); i++; k++; } else if (L[i + 1][k] >= L[i][k + 1]) push('delete', A[i++]); else push('insert', B[k++]); }
  while (i < n) push('delete', A[i++]);
  while (k < m) push('insert', B[k++]);
  return ops;
}
export function diffPrompt(project, id, from, to) {
  const rows = promptRows(project, id);
  if (!rows.length) throw notFound(`Prompt ${id}`);
  const a = rows.find((r) => r.version === Number(from)), b = rows.find((r) => r.version === Number(to ?? rows.find((x) => x.active)?.version));
  if (!a || !b) throw notFound(`Prompt ${id} version ${!a ? from : to}`);
  const ops = diffText(a.text, b.text);
  return { id, from: { version: a.version, author: a.author, chars: a.text.length }, to: { version: b.version, author: b.author, chars: b.text.length }, identical: a.text === b.text && (a.negative_text ?? '') === (b.negative_text ?? ''), diff: ops, negative: { from: a.negative_text ?? '', to: b.negative_text ?? '' },
    summary: { inserted_words: ops.filter((o) => o.op === 'insert').reduce((n, o) => n + o.text.trim().split(/\s+/).filter(Boolean).length, 0), deleted_words: ops.filter((o) => o.op === 'delete').reduce((n, o) => n + o.text.trim().split(/\s+/).filter(Boolean).length, 0) } };
}

// ---------------------------------------------------------------- references for a prompt (paths only; nothing is uploaded anywhere)
export function referenceImagesFor(project, r) {
  const meta = unj(r.meta, {});
  let prof = null; try { prof = getProfile(project, r.profile_id); } catch { /* removed profile */ }
  const refs = [];
  const add = (role, path, extra = {}) => { if (path) refs.push({ role, path, ...extra }); };
  if (r.target_type === 'asset') {
    const prim = listReferences(project, r.target_id).find((x) => x.is_primary);
    add(KINDS[r.kind].family === 'location' ? 'location' : 'character', prim?.path, { asset_id: r.target_id });
  } else {
    const kindIsVideo = KINDS[r.kind].media === 'video';
    if (r.kind === 'image_to_video') {
      const t = project.db.get(`SELECT m.path,m.poster_path,m.media_type FROM takes t JOIN media m ON m.id=t.media_id WHERE t.shot_id=? AND t.kind='keyframe' AND t.chosen=1 LIMIT 1`, r.target_id);
      add('first_frame', t?.media_type === 'image' ? t.path : null, { note: 'chosen keyframe take' });
    }
    const fr = project.db.all('SELECT role,path FROM shot_frames WHERE shot_id=? ORDER BY idx', r.target_id);
    const mid = fr.find((f) => f.role === 'middle') ?? fr[Math.floor(fr.length / 2)];
    if (!kindIsVideo || r.kind === 'camera_movement') add('source_frame', mid?.path, { note: 'frame of the ORIGINAL shot (composition reference)' });
    const sd = shotData(makeCtx(project), r.target_id);
    for (const c of sd?.cast ?? []) { const p = c.asset && listReferences(project, c.asset.id).find((x) => x.is_primary); add('character', p?.path, { asset_id: c.asset?.id }); }
    const lr = sd?.location.asset && listReferences(project, sd.location.asset.id).find((x) => x.role === 'establishing' || x.is_primary);
    add('location', lr?.path, { asset_id: sd?.location.asset?.id });
  }
  if (!prof) return { images: refs, dropped: [] };
  const slots = prof.reference_image_slots;
  const accepts = (role) => !slots.roles.length || slots.roles.includes(role) || (role === 'source_frame' && ['pose', 'composition', 'style', 'reference'].some((x) => slots.roles.includes(x)));
  const kept = [], dropped = [];
  for (const x of refs) {
    if (!accepts(x.role)) dropped.push({ ...x, reason: `profile slot roles are ${slots.roles.join('/') || '(none)'}` });
    else if (kept.length >= slots.max) dropped.push({ ...x, reason: `profile allows ${slots.max} reference image(s)` });
    else kept.push(x);
  }
  void meta;
  return { images: kept, dropped };
}

// ---------------------------------------------------------------- export
export function exportPrompts(project, { shotIds, shots: shotsSpec, sceneId, range, kinds, status, withRefs = false, name, targets = ['shots', 'characters', 'locations'] } = {}) {
  const sel = targetsFor(project, { shotIds, shots: shotsSpec, sceneId, range, kinds: kinds ?? KIND_NAMES, includeShots: targets.includes('shots'), assets: targets.includes('characters') || targets.includes('locations') });
  const set = new Set(sel.map((t) => `${t.type}:${t.id}`));
  const all = project.db.all('SELECT * FROM prompts WHERE active=1 ORDER BY target_type DESC, target_id, kind').filter((r) => set.has(`${r.target_type}:${r.target_id}`) && (!kinds || kinds.includes(r.kind)) && (!status || r.status === status));
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const rel = `exports/prompts/${name ?? `prompts-${stamp}`}`;
  const dir = project.path(rel);
  mkdirSync(join(dir, 'copy'), { recursive: true });
  const items = all.map((r) => { const v = promptView(project, r); const refs = withRefs ? referenceImagesFor(project, r) : null; return { ...v, reference_images: refs?.images, reference_images_dropped: refs?.dropped }; });
  writeFileSync(join(dir, 'prompts.json'), JSON.stringify({ schema: 'video-studio.prompts', schema_version: 1, exported_at: now(), with_reference_images: withRefs, count: items.length, prompts: items }, null, 2));
  const cols = ['prompt_id', 'version', 'target_type', 'target_id', 'kind', 'profile', 'style', 'style_version', 'status', 'author', 'needs_review', 'chars', 'over_limit', 'text', 'negative_text', 'aspect', 'duration_action', 'requested_duration', ...(withRefs ? ['reference_images'] : [])];
  const csv = [cols.join(',')];
  for (const p of items) csv.push([p.id, p.version, p.target_type, p.target_id, p.kind, p.profile_id, p.style_id, p.style_version, p.status, p.author, p.needs_review ? 1 : 0, p.chars, p.meta.fit?.over_limit ? 1 : 0, p.text, p.negative_text, p.meta.production?.aspect?.chosen ?? '', p.meta.production?.duration?.action ?? '', p.meta.production?.duration?.requested_duration ?? '', ...(withRefs ? [(p.reference_images ?? []).map((x) => `${x.role}:${x.path}`).join(';')] : [])].map(csvCell).join(','));
  writeFileSync(join(dir, 'prompts.csv'), csv.join('\r\n') + '\r\n');
  const byKind = new Map();
  for (const p of items) { (byKind.get(p.kind) ?? byKind.set(p.kind, []).get(p.kind)).push(p); }
  mkdirSync(join(dir, 'kinds'), { recursive: true });
  for (const [k, list] of byKind) writeFileSync(join(dir, 'kinds', `${k}.txt`), list.map((p) => `# ${p.target_id}  (${p.id} v${p.version}, ${p.profile_id}, ${p.status})\n${p.text}${p.negative_text ? `\n[negative] ${p.negative_text}` : ''}${withRefs && p.reference_images?.length ? `\n[reference images] ${p.reference_images.map((x) => `${x.role}=${x.path}`).join(', ')}` : ''}\n`).join('\n'));
  for (const p of items) writeFileSync(join(dir, 'copy', `${p.target_id}__${p.kind}.txt`), p.text + '\n');
  project.recordEvent('export', { format: 'prompts', path: rel, count: items.length });
  project.emit('export.finished', { format: 'prompts', rel });
  return { format: 'prompts', path: dir, rel, count: items.length, kinds: [...byKind.keys()], files: ['prompts.json', 'prompts.csv', ...[...byKind.keys()].map((k) => `kinds/${k}.txt`), 'copy/*.txt'], url: `/media/${project.slug}/${rel}/prompts.json` };
}
export const promptsDigest = (project) => hashObject(project.db.all('SELECT id,version,components_hash,status FROM prompts WHERE active=1 ORDER BY id'));
export { componentViews };
