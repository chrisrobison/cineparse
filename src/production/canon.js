// Canonical assets for production: the SOURCE (what Phase 2 observed + user edits) is kept apart from the ADAPTATION
// (creative target description per style, versioned) and from the CANON (fixed attributes the user can lock).
// Also canonical references (chosen reference images, one primary) and wardrobe overrides.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { j, unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { badRequest, conflict, notFound } from '../util/errors.js';
import { audit } from '../semantic/audit.js';
import { requireAsset, resolveId, assetRow, LOCATION_TYPES, typeDir } from '../semantic/catalog.js';
import { getLocationProfile } from '../semantic/locations.js';
import { resolveStyle, templateAdaptation, familyOf } from './styles.js';

const now = () => new Date().toISOString();
export const ADAPTABLE_TYPES = ['character', 'wardrobe_variant', 'location', 'location_variant', 'interior_set', 'exterior_set', 'prop', 'vehicle', 'creature'];
export const CANON_FIELDS = {
  character: { age_range: 'age range', build: 'build', hair: 'hair', skin_tone: 'skin tone', signature_wardrobe: 'signature wardrobe', distinguishing_marks: 'distinguishing marks' },
  location: { era_style: 'era and style', key_features: 'key features', color_palette: 'color palette', signature_elements: 'signature elements' },
  prop: { appearance: 'appearance', size_scale: 'size and scale', materials: 'materials', distinguishing_marks: 'distinguishing marks' },
};
CANON_FIELDS.vehicle = CANON_FIELDS.prop; CANON_FIELDS.creature = CANON_FIELDS.prop;
export const canonFamily = (type) => (type === 'wardrobe_variant' ? 'prop' : familyOf(type));
export const canonFieldsFor = (type) => CANON_FIELDS[canonFamily(type)] ?? CANON_FIELDS.prop;

const changed = (project, op, ids, extra = {}) => { project.touch(); project.emit('canon.changed', { op, ids, ...extra }); };

// ---------------------------------------------------------------- source
const visualList = (arr, n = 5) => (arr ?? []).slice(0, n).map((e) => e.label.replace(/[.\s]+$/, ''));
/** descriptive text of a location built from consolidated elements (the deterministic Phase 2 description is a statistics report, not prose) */
export function locationVisualText(profile) {
  const bits = [];
  const ie = Object.keys(profile.organized?.by_interior_exterior ?? {}).filter((x) => x !== 'unknown');
  if (ie.length === 1) bits.push(`${ie[0] === 'interior' ? 'Interior' : 'Exterior'} location.`);
  const a = visualList(profile.elements?.architecture), f = visualList(profile.elements?.furniture), e = visualList(profile.elements?.entrances_exits, 3);
  if (a.length) bits.push(`Architecture: ${a.join('; ')}.`);
  if (f.length) bits.push(`Furniture: ${f.join('; ')}.`);
  if (e.length) bits.push(`Entrances and exits: ${e.join('; ')}.`);
  return bits.join(' ');
}
/** the effective SOURCE description of an asset: user edit > LLM-written > element based text > catalog description. */
export function sourceDescription(ctx, asset) {
  const key = `src:${asset.id}`;
  if (ctx.cache.has(key)) return ctx.cache.get(key);
  let out = { text: asset.description ?? '', by: asset.description_edited ? 'user' : 'catalog', edited: !!asset.description_edited };
  // the discovery stage writes a statistics sentence ("Seen in N shot(s) ... not verified. Wardrobe: ...") as a placeholder: it is not a visual description
  if (!asset.description_edited && /^Seen in \d+ shot/.test(out.text)) out = { text: '', by: 'none', edited: false };
  if (LOCATION_TYPES.includes(asset.type) && !asset.description_edited) {
    const prof = getLocationProfile(ctx.project, asset.id);
    if (prof.description_by && prof.description_by !== 'deterministic' && prof.description) out = { text: prof.description, by: prof.description_by, edited: false };
    else { const v = locationVisualText(prof); out = v ? { text: v, by: 'location_profile', edited: false } : { text: '', by: 'none', edited: false }; }   // the catalog text of an unedited location is a statistics sentence, not a visual description
  }
  ctx.cache.set(key, out);
  return out;
}
/** wardrobe texts observed for a character across its shots (Phase 2 analysis), most frequent first */
export function observedWardrobes(project, characterId) {
  const rows = project.db.all(`SELECT l.shot_id FROM catalog_asset_links l WHERE l.asset_id=? AND l.state='active'`, characterId);
  const m = new Map();
  for (const r of rows) {
    const a = project.db.get('SELECT machine_data, user_data FROM shot_analysis WHERE shot_id=?', r.shot_id);
    const d = unj(a?.user_data) ?? unj(a?.machine_data);
    for (const ch of d?.characters ?? []) {
      const w = ch.wardrobe?.value;
      if (!w || w === 'unknown') continue;
      const lab = String(ch.label?.value ?? '').toLowerCase();
      const a2 = assetRow(project, characterId);
      if (a2 && !lab.split(/\W+/).some((t) => t && a2.name.toLowerCase().includes(t))) continue;
      const o = m.get(w) ?? { text: w, shots: [], basis: ch.wardrobe.basis }; o.shots.push(r.shot_id); m.set(w, o);
    }
  }
  return [...m.values()].sort((a, b) => b.shots.length - a.shots.length);
}
export function sourceView(project, asset, ctx = { project, cache: new Map() }) {
  const sd = sourceDescription(ctx, asset);
  const out = { kind: 'observation', note: 'Observed in the source video (Phase 2 analysis) plus your edits. Never replaced by adaptations.', name: asset.name, description: asset.description, effective_description: sd.text, effective_by: sd.by, description_edited: !!asset.description_edited, origin: asset.origin };
  if (asset.type === 'character') out.observed_wardrobe = observedWardrobes(project, asset.id).slice(0, 8).map((w) => ({ text: w.text, shots: w.shots.length, basis: w.basis }));
  return out;
}
const sourceHashOf = (ctx, asset) => hashObject({ name: asset.name, d: sourceDescription(ctx, asset).text });

// ---------------------------------------------------------------- canon (fixed attributes + locks)
export function canonRow(project, assetId) { return project.db.get('SELECT * FROM asset_canon WHERE asset_id=?', assetId) ?? null; }
export function getCanon(project, assetId) {
  const a = requireAsset(project, assetId);
  const row = canonRow(project, a.id);
  const stored = unj(row?.fields, {});
  const defs = canonFieldsFor(a.type);
  const fields = {};
  for (const [k, label] of Object.entries(defs)) fields[k] = { label, value: stored[k]?.value ?? '', locked: !!stored[k]?.locked };
  return { asset_id: a.id, type: a.type, name: a.name, version: row?.version ?? 0, updated_at: row?.updated_at ?? null, fields, locked: lockedFrom(fields) };
}
const lockedFrom = (fields) => Object.entries(fields).filter(([, f]) => f.locked && f.value).map(([key, f]) => ({ key, label: f.label, value: f.value }));
export const lockedAttributes = (project, assetId) => getCanon(project, resolveId(project, assetId)).locked;
/** patch: { fields: { key: "value" | { value?, locked? } } }. A locked attribute must have a value. */
export function setCanon(project, assetId, patch) {
  const a = requireAsset(project, assetId);
  const defs = canonFieldsFor(a.type);
  const cur = getCanon(project, a.id);
  const next = Object.fromEntries(Object.entries(cur.fields).map(([k, f]) => [k, { value: f.value, locked: f.locked }]));
  const fp = patch?.fields ?? patch;
  if (!fp || typeof fp !== 'object' || Array.isArray(fp)) throw badRequest('body needs "fields": { <field>: "value" | { value, locked } }', { fields: Object.keys(defs) });
  for (const [k, v] of Object.entries(fp)) {
    if (!defs[k]) throw badRequest(`unknown canon field "${k}" for a ${a.type}`, { allowed: Object.keys(defs) });
    const o = typeof v === 'string' ? { value: v } : v;
    if (!o || typeof o !== 'object') throw badRequest(`canon.${k} must be a string or { value, locked }`);
    if (o.value !== undefined) { if (typeof o.value !== 'string') throw badRequest(`canon.${k}.value must be a string`); next[k].value = o.value.trim(); }
    if (o.locked !== undefined) { if (typeof o.locked !== 'boolean') throw badRequest(`canon.${k}.locked must be true or false`); next[k].locked = o.locked; }
    if (next[k].locked && !next[k].value) throw badRequest(`canon.${k} cannot be locked without a value`);
  }
  if (hashObject(next) === hashObject(Object.fromEntries(Object.entries(cur.fields).map(([k, f]) => [k, { value: f.value, locked: f.locked }])))) return cur;
  const v = (cur.version || 0) + 1;
  project.db.tx(() => {
    project.db.run(`INSERT INTO asset_canon(asset_id,fields,version,updated_at) VALUES (?,?,?,?) ON CONFLICT(asset_id) DO UPDATE SET fields=excluded.fields, version=excluded.version, updated_at=excluded.updated_at`, a.id, j(next), v, now());
    audit(project, { op: 'canon.edit', entity_type: 'asset', entity_id: a.id, data: { version: v, before: cur.fields, after: next } });
  });
  changed(project, 'edit', [a.id]);
  return getCanon(project, a.id);
}
export function lockCanon(project, assetId, keys, locked = true) {
  const cur = getCanon(project, assetId);
  const fields = {};
  for (const k of keys?.length ? keys : Object.keys(cur.fields).filter((k) => cur.fields[k].value)) fields[k] = { locked };
  return setCanon(project, assetId, { fields });
}

// ---------------------------------------------------------------- adaptations
const adaptRow = (project, assetId, styleId, version) => project.db.get('SELECT * FROM asset_adaptations WHERE asset_id=? AND style_id=? AND version=?', assetId, styleId, version);
const adaptView = (r) => r && ({ version: r.version, text: r.text, author: r.author, active: !!r.active, needs_review: !!r.needs_review, approved: !!r.approved, style_version: r.style_version, parent_version: r.parent_version, provider: r.provider, model: r.model, usage: unj(r.usage), note: r.note, source_snapshot: unj(r.source_snapshot), created_at: r.created_at });
export function adaptationVersions(project, assetId, styleId) {
  return project.db.all('SELECT * FROM asset_adaptations WHERE asset_id=? AND style_id=? ORDER BY version DESC', assetId, styleId).map(adaptView);
}
export const activeAdaptationRow = (project, assetId, styleId) => project.db.get('SELECT * FROM asset_adaptations WHERE asset_id=? AND style_id=? AND active=1', assetId, styleId) ?? null;
/** the adaptation text used in prompts: the active stored version, else the deterministic template over the source description */
export function adaptationFor(ctx, asset, style) {
  const act = activeAdaptationRow(ctx.project, asset.id, style.id);
  if (act) return { text: act.text, by: act.author === 'template' ? 'template (stored)' : act.author, stored: true, version: act.version, author: act.author, style_version: act.style_version };
  const src = sourceDescription(ctx, asset);
  return { text: templateAdaptation(style, asset, src.text), by: 'template (fallback)', stored: false, version: null, author: 'template', style_version: style.version };
}
export function adaptationView(project, assetId, styleId, ctx = { project, cache: new Map() }) {
  const asset = requireAsset(project, assetId);
  const style = resolveStyle(project, styleId);
  const versions = adaptationVersions(project, asset.id, style.id);
  const eff = adaptationFor(ctx, asset, style);
  const act = versions.find((v) => v.active) ?? null;
  const srcHash = sourceHashOf(ctx, asset);
  return {
    asset_id: asset.id, type: asset.type, name: asset.name, style_id: style.id, style_version: style.version,
    source: sourceView(project, asset, ctx),
    adaptation: { kind: 'adaptation', note: 'Creative target description for this style. Prompts use this, never the raw source.', effective_text: eff.text, effective_by: eff.by, stored: eff.stored, active: act, versions, pending_review: versions.filter((v) => v.needs_review).length },
    flags: { source_changed: !!(act && act.source_snapshot?.source_hash && act.source_snapshot.source_hash !== srcHash), style_changed: !!(act && act.style_version != null && act.style_version !== style.version), no_adaptation: !act },
    canon: getCanon(project, asset.id),
  };
}
function nextVersion(project, assetId, styleId) { return (project.db.get('SELECT MAX(version) v FROM asset_adaptations WHERE asset_id=? AND style_id=?', assetId, styleId).v ?? 0) + 1; }
/**
 * Store a new adaptation version. Stickiness: a user-written or approved active version is never displaced by a machine/template
 * version; the new one is stored beside it with needs_review and can be activated with activateAdaptation().
 */
export function storeAdaptation(project, assetId, styleId, { text, author, provider = null, model = null, usage = null, note = null, ctx = { project, cache: new Map() }, approved = false } = {}) {
  const asset = requireAsset(project, assetId);
  const style = resolveStyle(project, styleId);
  if (typeof text !== 'string' || !text.trim()) throw badRequest('adaptation text required');
  if (!['user', 'machine', 'template'].includes(author)) throw badRequest('author must be user|machine|template');
  const cur = activeAdaptationRow(project, asset.id, style.id);
  const v = nextVersion(project, asset.id, style.id);
  const sticky = !!cur && author !== 'user' && (cur.author === 'user' || cur.approved);
  if (cur && cur.text === text.trim() && author !== 'user') return { version: cur.version, unchanged: true };
  const snapshot = { source_hash: sourceHashOf(ctx, asset), source_description: sourceDescription(ctx, asset).text, name: asset.name };
  project.db.tx(() => {
    if (!sticky && cur) project.db.run('UPDATE asset_adaptations SET active=0 WHERE id=?', cur.id);
    project.db.run(`INSERT INTO asset_adaptations(asset_id,style_id,version,text,author,active,needs_review,approved,source_hash,source_snapshot,style_version,provider,model,usage,parent_version,note,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      asset.id, style.id, v, text.trim(), author, sticky ? 0 : 1, sticky ? 1 : 0, approved ? 1 : 0, snapshot.source_hash, j(snapshot), style.version, provider, model, j(usage), cur?.version ?? null, note, now());
    audit(project, { actor: author === 'user' ? 'user' : 'system', op: 'adaptation.store', entity_type: 'asset', entity_id: asset.id, data: { style_id: style.id, version: v, author, sticky_kept_active: sticky } });
  });
  changed(project, 'adaptation', [asset.id], { style_id: style.id, version: v });
  return { version: v, active: !sticky, needs_review: sticky };
}
export function editAdaptation(project, assetId, styleId, text) { return storeAdaptation(project, assetId, styleId, { text, author: 'user' }); }
/** make an older (or pending machine) version the active one: copied as a NEW user version so history stays append-only */
export function activateAdaptation(project, assetId, styleId, version) {
  const asset = requireAsset(project, assetId);
  const src = adaptRow(project, asset.id, styleId, Number(version));
  if (!src) throw notFound(`Adaptation version ${version}`);
  const r = storeAdaptation(project, asset.id, styleId, { text: src.text, author: 'user', note: `restored from version ${src.version}` });
  project.db.run('UPDATE asset_adaptations SET needs_review=0 WHERE asset_id=? AND style_id=? AND needs_review=1 AND version<=?', asset.id, styleId, src.version);
  return r;
}
export function approveAdaptation(project, assetId, styleId) {
  const asset = requireAsset(project, assetId);
  const cur = activeAdaptationRow(project, asset.id, styleId);
  if (!cur) throw badRequest('nothing to approve: no adaptation is stored for this asset and style');
  project.db.run('UPDATE asset_adaptations SET approved=1, needs_review=0 WHERE id=?', cur.id);
  project.db.run('UPDATE asset_adaptations SET needs_review=0 WHERE asset_id=? AND style_id=? AND active=0 AND needs_review=1 AND version<?', asset.id, styleId, cur.version);
  changed(project, 'adaptation_approve', [asset.id]);
  return adaptationView(project, asset.id, styleId);
}
export function dismissAdaptationReview(project, assetId, styleId) {
  const asset = requireAsset(project, assetId);
  project.db.run('UPDATE asset_adaptations SET needs_review=0 WHERE asset_id=? AND style_id=?', asset.id, styleId);
  return adaptationView(project, asset.id, styleId);
}
export function adaptableAssets(project, { types, ids } = {}) {
  const ph = ADAPTABLE_TYPES.map(() => '?').join(',');
  let rows = project.db.all(`SELECT * FROM catalog_assets WHERE merged_into IS NULL AND status<>'rejected' AND type IN (${ph}) ORDER BY type, id`, ...ADAPTABLE_TYPES);
  if (types?.length) rows = rows.filter((a) => types.includes(a.type) || (types.includes('location') && LOCATION_TYPES.includes(a.type)));
  if (ids?.length) { const set = new Set(ids.map((i) => resolveId(project, i))); rows = rows.filter((a) => set.has(a.id)); }
  return rows;
}
/** deterministic adaptations for every adaptable asset that has none (or a template one whose source/style changed). No provider needed. */
export function generateTemplateAdaptations(project, styleId, { ids, types, force = false } = {}) {
  const style = resolveStyle(project, styleId);
  const ctx = { project, cache: new Map() };
  const out = { stored: 0, unchanged: 0, kept_user: 0, assets: 0 };
  for (const a of adaptableAssets(project, { ids, types })) {
    out.assets++;
    const cur = activeAdaptationRow(project, a.id, style.id);
    if (cur && (cur.author === 'user' || cur.approved || (!force && cur.author === 'machine'))) { out.kept_user++; continue; }   // user-written, approved (and, unless forced, LLM-written) adaptations are never replaced by a template
    const text = templateAdaptation(style, a, sourceDescription(ctx, a).text);
    if (cur && cur.text === text) { out.unchanged++; continue; }
    storeAdaptation(project, a.id, style.id, { text, author: 'template', ctx, note: 'deterministic template' });
    out.stored++;
  }
  return out;
}
/** the synchronous (template, no AI) adaptation run is recorded as an `adaptations_generate` stage run so the Overview pipeline shows it: succeeded when something was written, cached when nothing changed */
export function recordTemplateAdaptRun(project, styleId, out) {
  const cached = !out.stored, ts = now();
  const message = `template adaptations (no AI): ${out.stored} written, ${out.unchanged} unchanged${out.kept_user ? `, ${out.kept_user} kept (your text)` : ''} of ${out.assets} asset(s)`;
  const output = { ...out, style_id: styleId, template: true, cached, message };
  project.db.run(`INSERT INTO stage_runs(stage,scope,stage_version,input_hash,config_hash,model_id,output_hash,deps,status,progress,message,output,attempt,started_at,finished_at) VALUES ('adaptations_generate','',1,?,NULL,NULL,?,'{}',?,1,?,?,1,?,?)`,
    hashObject({ style: styleId, digest: adaptationDigest(project, styleId) }), hashObject(output), cached ? 'cached' : 'succeeded', message, JSON.stringify(output), ts, ts);
  project.emit('stage.finished', { stage: 'adaptations_generate', scope: '', output });
  return output;
}
/** adaptation freshness for the assets of a style (for the UI / hashes) */
export function adaptationDigest(project, styleId) {
  return project.db.all('SELECT asset_id,version,author FROM asset_adaptations WHERE style_id=? AND active=1 ORDER BY asset_id', styleId).map((r) => [r.asset_id, r.version]);
}

// ---------------------------------------------------------------- wardrobe overrides
export function listWardrobeOverrides(project, { character, scope_type, scope_id } = {}) {
  const w = [], p = [];
  if (character) { w.push('character_id=?'); p.push(resolveId(project, character)); }
  if (scope_type) { w.push('scope_type=?'); p.push(scope_type); }
  if (scope_id) { w.push('scope_id=?'); p.push(scope_id); }
  return project.db.all(`SELECT * FROM wardrobe_overrides ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id`, ...p);
}
export function setWardrobeOverride(project, { character_id, scope_type, scope_id, variant_id = null, text = null }) {
  const ch = requireAsset(project, character_id);
  if (ch.type !== 'character') throw badRequest(`${ch.id} is not a character`);
  if (!['shot', 'scene'].includes(scope_type)) throw badRequest('scope_type must be shot|scene');
  if (scope_type === 'shot' && !project.db.get('SELECT 1 FROM shots WHERE id=?', scope_id)) throw notFound(`Shot ${scope_id}`);
  if (scope_type === 'scene' && !project.db.get('SELECT 1 FROM scenes WHERE id=?', scope_id)) throw notFound(`Scene ${scope_id}`);
  if (!variant_id && !(typeof text === 'string' && text.trim())) throw badRequest('give variant_id (a wardrobe_variant asset) or text');
  if (variant_id) { const v = requireAsset(project, variant_id); if (v.type !== 'wardrobe_variant') throw badRequest(`${v.id} is a ${v.type}, not a wardrobe_variant`); variant_id = v.id; }
  project.db.run(`INSERT INTO wardrobe_overrides(character_id,scope_type,scope_id,variant_id,text,created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(character_id,scope_type,scope_id) DO UPDATE SET variant_id=excluded.variant_id, text=excluded.text`, ch.id, scope_type, scope_id, variant_id, text?.trim() ?? null, now());
  audit(project, { op: 'wardrobe.override', entity_type: 'asset', entity_id: ch.id, data: { scope_type, scope_id, variant_id, text } });
  changed(project, 'wardrobe', [ch.id]);
  return listWardrobeOverrides(project, { character: ch.id, scope_type, scope_id })[0];
}
export function removeWardrobeOverride(project, id) {
  const r = project.db.get('SELECT * FROM wardrobe_overrides WHERE id=?', Number(id));
  if (!r) throw notFound(`Wardrobe override ${id}`);
  project.db.run('DELETE FROM wardrobe_overrides WHERE id=?', r.id);
  changed(project, 'wardrobe', [r.character_id]);
  return { removed: r.id };
}

// ---------------------------------------------------------------- canonical references
const imgExt = (p) => (extname(p).toLowerCase() || '.jpg');
export function referenceView(project, r) {
  const gen = r.source_type === 'generated' && r.source_ref ? project.db.get('SELECT prompt_id, prompt_version FROM media WHERE id=?', r.source_ref) : null;
  return { prompt_id: gen?.prompt_id ?? null, prompt_version: gen?.prompt_version ?? null, id: r.id, asset_id: r.asset_id, source_type: r.source_type, source_ref: r.source_ref, path: r.path, url: `/media/${project.slug}/${r.path}`, role: r.role, is_primary: !!r.is_primary, wardrobe_asset_id: r.wardrobe_asset_id, note: r.note, created_at: r.created_at };
}
export const listReferences = (project, assetId) => project.db.all('SELECT * FROM canon_references WHERE asset_id=? ORDER BY is_primary DESC, id', resolveId(project, assetId)).map((r) => referenceView(project, r));
/**
 * Choose a reference image for an asset. from: { frame_id } (a source frame, copied into assets/), { image_id } (an image already uploaded to the
 * asset in the catalog), { media_id } (generated media: an image or a video poster). The first reference of an asset becomes primary.
 */
export function addReference(project, assetId, { frame_id, image_id, media_id, role = 'reference', primary, wardrobe_asset_id = null, note = null } = {}) {
  const a = requireAsset(project, assetId);
  let source_type, source_ref, path;
  if (frame_id) {
    const f = project.db.get('SELECT * FROM shot_frames WHERE id=?', frame_id);
    if (!f) throw notFound(`Frame ${frame_id}`);
    const dir = `assets/${typeDir(a.type)}/${a.id}/refs`;
    mkdirSync(project.path(dir), { recursive: true });
    let n = 1; while (existsSync(project.path(dir, `ref_${String(n).padStart(3, '0')}${imgExt(f.path)}`))) n++;
    path = `${dir}/ref_${String(n).padStart(3, '0')}${imgExt(f.path)}`;
    copyFileSync(project.path(f.path), project.path(path));
    source_type = 'shot_frame'; source_ref = frame_id;
  } else if (image_id != null) {
    const im = project.db.get('SELECT * FROM catalog_asset_images WHERE id=? AND asset_id=?', Number(image_id), a.id);
    if (!im) throw notFound(`Image ${image_id} of ${a.id}`);
    source_type = im.kind === 'shot_frame' ? 'shot_frame' : 'upload'; source_ref = `image:${im.id}`; path = im.path;
  } else if (media_id) {
    const m = project.db.get('SELECT * FROM media WHERE id=?', media_id);
    if (!m) throw notFound(`Media ${media_id}`);
    source_type = 'generated'; source_ref = m.id; path = m.media_type === 'image' ? m.path : m.poster_path;
    if (!path) throw badRequest('this media has no still image to use as a reference');
  } else throw badRequest('give frame_id, image_id or media_id');
  if (wardrobe_asset_id) { const w = requireAsset(project, wardrobe_asset_id); if (w.type !== 'wardrobe_variant') throw badRequest('wardrobe_asset_id must be a wardrobe_variant'); wardrobe_asset_id = w.id; }
  const first = !project.db.get('SELECT 1 FROM canon_references WHERE asset_id=?', a.id);
  const id = Number(project.db.run('INSERT INTO canon_references(asset_id,source_type,source_ref,path,role,is_primary,wardrobe_asset_id,note,created_at) VALUES (?,?,?,?,?,0,?,?,?)', a.id, source_type, source_ref, path, role, wardrobe_asset_id, note, now()).lastInsertRowid);
  audit(project, { op: 'reference.add', entity_type: 'asset', entity_id: a.id, data: { id, source_type, source_ref, role } });
  if (primary === true || (first && primary !== false)) setPrimaryReference(project, a.id, id);
  changed(project, 'reference', [a.id]);
  return referenceView(project, project.db.get('SELECT * FROM canon_references WHERE id=?', id));
}
export function setPrimaryReference(project, assetId, refId) {
  const a = requireAsset(project, assetId);
  const r = project.db.get('SELECT * FROM canon_references WHERE id=? AND asset_id=?', Number(refId), a.id);
  if (!r) throw notFound(`Reference ${refId}`);
  project.db.tx(() => { project.db.run('UPDATE canon_references SET is_primary=0 WHERE asset_id=?', a.id); project.db.run('UPDATE canon_references SET is_primary=1 WHERE id=?', r.id); });
  audit(project, { op: 'reference.primary', entity_type: 'asset', entity_id: a.id, data: { id: r.id } });
  changed(project, 'reference', [a.id]);
  return referenceView(project, project.db.get('SELECT * FROM canon_references WHERE id=?', r.id));
}
export function removeReference(project, assetId, refId) {
  const a = requireAsset(project, assetId);
  const r = project.db.get('SELECT * FROM canon_references WHERE id=? AND asset_id=?', Number(refId), a.id);
  if (!r) throw notFound(`Reference ${refId}`);
  project.db.run('DELETE FROM canon_references WHERE id=?', r.id);
  if (r.is_primary) { const next = project.db.get('SELECT id FROM canon_references WHERE asset_id=? ORDER BY id LIMIT 1', a.id); if (next) project.db.run('UPDATE canon_references SET is_primary=1 WHERE id=?', next.id); }
  changed(project, 'reference', [a.id]);
  return { removed: r.id };
}

/** the consolidated canonical record of one asset (what the continuity bible lists) */
export function canonicalRecord(project, assetId, { styleId, ctx = { project, cache: new Map() } } = {}) {
  const a = requireAsset(project, assetId);
  const style = resolveStyle(project, styleId ?? project.config('production').style);
  const refs = listReferences(project, a.id);
  const rec = {
    id: a.id, type: a.type, name: a.name, status: a.status,
    source: sourceView(project, a, ctx),
    adaptation: { style_id: style.id, style_version: style.version, ...(() => { const e = adaptationFor(ctx, a, style); return { text: e.text, by: e.by, stored: e.stored, version: e.version }; })() },
    canon: getCanon(project, a.id),
    references: refs, primary_reference: refs.find((r) => r.is_primary) ?? null,
  };
  if (a.type === 'character') {
    rec.wardrobe_variants = project.db.all(`SELECT id,name,description FROM catalog_assets WHERE type='wardrobe_variant' AND parent_id=? AND merged_into IS NULL AND status<>'rejected' ORDER BY id`, a.id)
      .map((v) => ({ id: v.id, name: v.name, description: v.description, references: listReferences(project, v.id), shots: project.db.all(`SELECT shot_id FROM catalog_asset_links WHERE asset_id=? AND state='active'`, v.id).map((r) => r.shot_id) }));
    rec.wardrobe_observed = observedWardrobes(project, a.id).slice(0, 8).map((w) => ({ text: w.text, shots: w.shots.length, basis: w.basis }));
  }
  if (LOCATION_TYPES.includes(a.type)) {
    rec.establishing_reference = refs.find((r) => r.role === 'establishing') ?? refs.find((r) => r.is_primary) ?? null;
    rec.views = refs.filter((r) => r.role === 'view' || r.role === 'establishing');
    const prof = getLocationProfile(project, a.id);
    rec.consolidated_description = prof.description; rec.consolidated_description_by = prof.description_by;
    rec.reference_views = prof.reference_views;
  }
  return rec;
}
