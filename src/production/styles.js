// Visual style definitions: structured fields rendered into a style paragraph, built-in presets, custom styles, versions,
// the project-level active style and per-shot overrides. Editing a style never changes stored prompts: prompts record the
// style version they were built with and turn stale (see prompts.js).
import { j, unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { badRequest, conflict, notFound } from '../util/errors.js';
import { audit } from '../semantic/audit.js';

const now = () => new Date().toISOString();
export const STYLE_FIELDS = ['medium', 'lens_film_look', 'color_grade', 'lighting_approach', 'texture_materials', 'era_genre_tone', 'forbidden_elements', 'additions', 'negative_terms', 'adaptation_templates'];
const TEXT_FIELDS = ['medium', 'lens_film_look', 'color_grade', 'lighting_approach', 'texture_materials', 'era_genre_tone', 'additions'];
const LIST_FIELDS = ['forbidden_elements', 'negative_terms'];
export const TEMPLATE_FAMILIES = ['character', 'location', 'prop', 'vehicle', 'creature'];
export const FALLBACK_TEMPLATES = {
  character: '{name}: {description}', location: '{name}: {description}', prop: '{name}: {description}', vehicle: '{name}: {description}', creature: '{name}: {description}',
};

const P = (o) => ({ forbidden_elements: [], additions: '', negative_terms: [], ...o });
export const PRESETS = [
  { id: 'photorealistic-live-action', name: 'Photorealistic live action', description: 'Real actors on real sets, natural cinematography.', fields: P({
    medium: 'Photorealistic live-action cinematography with real human actors on real or practically built sets, shot on a digital cinema camera',
    lens_film_look: 'natural lens perspective, shallow-to-medium depth of field, subtle film grain',
    color_grade: 'natural, true-to-life color with a restrained cinematic grade',
    lighting_approach: 'physically plausible motivated lighting from practical sources and natural light',
    texture_materials: 'real skin pores, fabric weave, worn surfaces and believable materials',
    era_genre_tone: 'grounded, contemporary feature-film look',
    forbidden_elements: ['cartoon outlines', 'cel shading', 'illustration look', '3D render look', 'text overlays'],
    negative_terms: ['watermark', 'logo', 'blurry', 'deformed hands', 'extra limbs'],
    adaptation_templates: {
      character: '{name}: a real human actor cast as {description}, with natural skin texture and realistic proportions',
      location: '{name}: a real, practically built location: {description}',
      prop: '{name}: a real physical prop: {description}',
      vehicle: '{name}: a real full-size vehicle: {description}',
      creature: '{name}: a realistic practical creature: {description}',
    } }) },
  { id: 'cinematic-science-fiction', name: 'Cinematic science fiction', description: 'Polished live-action sci-fi blockbuster look.', fields: P({
    medium: 'Cinematic science-fiction live-action film',
    lens_film_look: 'anamorphic lenses, shallow depth of field, subtle lens flares',
    color_grade: 'teal-and-orange grade with deep contrast',
    lighting_approach: 'dramatic motivated lighting with neon and practical glows and light atmospheric haze',
    texture_materials: 'worn metal, glossy panels and believable practical futuristic props',
    era_genre_tone: 'retro-futurist wonder with polished blockbuster production design',
    forbidden_elements: ['cartoon outlines', 'cel shading'],
    negative_terms: ['watermark', 'text overlay', 'blurry'],
    adaptation_templates: {
      character: '{name}: a real human actor cast as {description}, in believable sci-fi costume',
      location: '{name}: a practical futuristic set: {description}',
      prop: '{name}: a practical sci-fi prop: {description}',
      vehicle: '{name}: a full-scale practical sci-fi vehicle: {description}',
      creature: '{name}: a convincing creature effect: {description}',
    } }) },
  { id: 'claymation', name: 'Claymation', description: 'Hand-sculpted clay stop-motion.', fields: P({
    medium: 'Claymation stop-motion animation of hand-sculpted clay characters and miniature sets',
    lens_film_look: 'macro-scale miniature photography, shallow depth of field, locked-off tabletop camera',
    color_grade: 'saturated handmade color',
    lighting_approach: 'soft studio lighting on miniature sets',
    texture_materials: 'visible fingerprints, plasticine surfaces and slight surface wobble',
    era_genre_tone: 'handcrafted and playful',
    forbidden_elements: ['CGI smoothness', 'photorealistic humans'],
    negative_terms: ['watermark', 'text overlay'],
    adaptation_templates: {
      character: '{name}: a sculpted clay puppet of {description}, with fingerprints visible in the clay',
      location: '{name}: a miniature clay set: {description}',
      prop: '{name}: a hand-modelled clay prop: {description}',
      vehicle: '{name}: a hand-modelled clay vehicle: {description}',
      creature: '{name}: a sculpted clay creature: {description}',
    } }) },
  { id: 'stop-motion', name: 'Stop motion', description: 'Articulated puppets on handmade miniature sets.', fields: P({
    medium: 'Stop-motion animation with articulated puppets on handmade miniature sets',
    lens_film_look: 'miniature photography with slightly stepped motion',
    color_grade: 'warm filmic color',
    lighting_approach: 'small-scale practical lights on handmade sets',
    texture_materials: 'fabric, wood, painted foam and visible seams',
    era_genre_tone: 'tactile, handmade and slightly uncanny',
    forbidden_elements: ['smooth CGI motion', 'live-action humans'],
    negative_terms: ['watermark', 'text overlay'],
    adaptation_templates: {
      character: '{name}: an articulated puppet of {description}, with handmade fabric and sculpted details',
      location: '{name}: a handmade miniature set: {description}',
      prop: '{name}: a handmade miniature prop: {description}',
      vehicle: '{name}: a handmade miniature vehicle: {description}',
      creature: '{name}: an articulated creature puppet: {description}',
    } }) },
  { id: 'anime', name: 'Anime', description: 'Hand-drawn Japanese-style 2D animation.', fields: P({
    medium: 'Japanese anime, hand-drawn 2D animation',
    lens_film_look: 'painted backgrounds, cinematic framing and subtle depth-of-field blur',
    color_grade: 'vibrant flat colors with soft gradients',
    lighting_approach: 'stylized rim light and soft bloom',
    texture_materials: 'clean line art with cel shading',
    era_genre_tone: 'expressive and dynamic',
    forbidden_elements: ['photorealism', '3D render look'],
    negative_terms: ['watermark', 'text overlay', 'photorealistic'],
    adaptation_templates: {
      character: '{name}: an anime character design of {description}, with clean line art and cel shading',
      location: '{name}: a painted anime background: {description}',
      prop: '{name}: a cel-shaded prop: {description}',
      vehicle: '{name}: a cel-shaded vehicle design: {description}',
      creature: '{name}: an anime creature design: {description}',
    } }) },
  { id: 'black-and-white-film', name: 'Black-and-white film', description: 'Classic monochrome film photography.', fields: P({
    medium: 'Black-and-white film photography',
    lens_film_look: 'classic prime lenses with fine silver-halide grain',
    color_grade: 'monochrome with rich contrast and deep blacks, no color',
    lighting_approach: 'hard key light with strong shadows and chiaroscuro',
    texture_materials: 'film grain, slight gate weave and soft halation',
    era_genre_tone: 'classic mid-century cinema',
    forbidden_elements: ['color', 'digital sharpness'],
    negative_terms: ['color tint', 'watermark', 'text overlay'],
    adaptation_templates: {
      character: '{name}: a real actor cast as {description}, photographed in black and white',
      location: '{name}: a real location photographed in black and white: {description}',
      prop: '{name}: a real prop photographed in black and white: {description}',
      vehicle: '{name}: a real vehicle photographed in black and white: {description}',
      creature: '{name}: a practical creature photographed in black and white: {description}',
    } }) },
];
const PRESET = new Map(PRESETS.map((p) => [p.id, p]));
export const DEFAULT_STYLE_ID = 'photorealistic-live-action';

export function normalizeFields(f, { partial = false, base = null } = {}) {
  if (f === null || typeof f !== 'object' || Array.isArray(f)) throw badRequest('style fields must be an object');
  for (const k of Object.keys(f)) if (!STYLE_FIELDS.includes(k)) throw badRequest(`unknown style field "${k}"`, { allowed: STYLE_FIELDS });
  const src = partial ? { ...(base ?? {}), ...f } : f;
  const out = {};
  for (const k of TEXT_FIELDS) {
    const v = src[k];
    if (v != null && typeof v !== 'string') throw badRequest(`style.${k} must be a string`);
    out[k] = (v ?? '').trim();
  }
  for (const k of LIST_FIELDS) {
    let v = src[k] ?? [];
    if (typeof v === 'string') v = v.split(/[,\n]/);
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw badRequest(`style.${k} must be an array of strings`);
    out[k] = [...new Set(v.map((x) => x.trim()).filter(Boolean))];
  }
  const t = src.adaptation_templates ?? {};
  if (typeof t !== 'object' || Array.isArray(t)) throw badRequest('style.adaptation_templates must be an object');
  out.adaptation_templates = {};
  for (const [fam, tpl] of Object.entries(t)) {
    if (!TEMPLATE_FAMILIES.includes(fam)) throw badRequest(`adaptation_templates.${fam}: expected one of ${TEMPLATE_FAMILIES.join(', ')}`);
    if (typeof tpl !== 'string') throw badRequest(`adaptation_templates.${fam} must be a string with {name} / {description} placeholders`);
    if (tpl.trim()) out.adaptation_templates[fam] = tpl.trim();
  }
  if (!out.medium && !partial) throw badRequest('style.medium is required (what the result is, e.g. "photorealistic live-action cinematography")');
  return out;
}
const sentence = (s) => { s = s.trim().replace(/[.\s]+$/, ''); return s ? `${s}.` : ''; };
/** the style paragraph. short=true keeps only medium + color (terse generators). */
export function renderStyle(d, { short = false } = {}) {
  const bits = [sentence(d.medium)];
  if (d.lens_film_look && !short) bits.push(sentence(`Camera and film look: ${d.lens_film_look}`));
  if (d.color_grade) bits.push(sentence(`Color: ${d.color_grade}`));
  if (d.lighting_approach && !short) bits.push(sentence(`Lighting: ${d.lighting_approach}`));
  if (d.texture_materials && !short) bits.push(sentence(`Textures and materials: ${d.texture_materials}`));
  if (d.era_genre_tone && !short) bits.push(sentence(`Tone: ${d.era_genre_tone}`));
  if (d.additions && !short) bits.push(sentence(d.additions));
  return bits.filter(Boolean).join(' ');
}
export const negativeTerms = (d) => [...new Set([...d.forbidden_elements.map((x) => `no ${x}`), ...d.negative_terms])];
export function fillTemplate(tpl, vars) { return tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')); }
export const familyOf = (type) => (['location', 'location_variant', 'interior_set', 'exterior_set'].includes(type) ? 'location' : TEMPLATE_FAMILIES.includes(type) ? type : type === 'wardrobe_variant' ? 'character' : 'prop');
/** deterministic fallback adaptation: the style's template filled with the SOURCE description */
export function templateAdaptation(style, asset, description) {
  const fam = familyOf(asset.type);
  const tpl = style.data.adaptation_templates?.[fam] ?? FALLBACK_TEMPLATES[fam];
  const desc = String(description ?? '').trim().replace(/[.\s]+$/, '');
  return desc ? fillTemplate(tpl, { name: asset.name, description: desc }) : asset.name;
}

// ---------------------------------------------------------------- storage
function insertVersion(project, id, version, data, note) {
  project.db.run('INSERT INTO style_versions(style_id,version,data,rendered,data_hash,note,created_at) VALUES (?,?,?,?,?,?,?)', id, version, j(data), renderStyle(data), hashObject(data), note ?? null, now());
}
/** seed / refresh built-ins (idempotent; a changed preset in code becomes a new version) */
export function ensureBuiltins(project) {
  project.db.tx(() => {
    for (const p of PRESETS) {
      const data = normalizeFields(p.fields);
      const row = project.db.get('SELECT * FROM styles WHERE id=?', p.id);
      if (!row) {
        project.db.run('INSERT INTO styles(id,name,builtin,current_version,created_at,updated_at) VALUES (?,?,1,1,?,?)', p.id, p.name, now(), now());
        insertVersion(project, p.id, 1, data, 'built-in preset');
      } else {
        const cur = project.db.get('SELECT data_hash FROM style_versions WHERE style_id=? AND version=?', p.id, row.current_version);
        if (cur?.data_hash !== hashObject(data)) {
          const v = row.current_version + 1;
          insertVersion(project, p.id, v, data, 'built-in preset updated');
          project.db.run('UPDATE styles SET current_version=?, name=?, updated_at=? WHERE id=?', v, p.name, now(), p.id);
        }
      }
    }
  });
}
function versionRow(project, id, version) {
  const r = project.db.get('SELECT * FROM style_versions WHERE style_id=? AND version=?', id, version);
  if (!r) throw notFound(`Style ${id} version ${version}`);
  return r;
}
/** { id, name, builtin, version, data, rendered, short, negative, description } for a style (current version unless given) */
export function resolveStyle(project, id, version) {
  ensureBuiltins(project);
  let row = project.db.get('SELECT * FROM styles WHERE id=?', id);
  if (!row) {
    if (id === DEFAULT_STYLE_ID) throw notFound(`Style ${id}`);
    throw notFound(`Style "${id}" (known: ${project.db.all('SELECT id FROM styles WHERE archived=0 ORDER BY id').map((r) => r.id).join(', ')})`);
  }
  const v = versionRow(project, id, version ?? row.current_version);
  const data = unj(v.data);
  return { id, name: row.name, builtin: !!row.builtin, archived: !!row.archived, version: v.version, current_version: row.current_version, data, rendered: v.rendered, short: renderStyle(data, { short: true }), negative: negativeTerms(data), description: PRESET.get(id)?.description ?? '', note: v.note, created_at: v.created_at };
}
export function activeStyleId(project) {
  ensureBuiltins(project);
  const id = project.config('production').style;
  return project.db.get('SELECT id FROM styles WHERE id=?', id) ? id : DEFAULT_STYLE_ID;
}
export function styleOverride(project, shotId) { return project.db.get('SELECT style_id FROM shot_style_overrides WHERE shot_id=?', shotId)?.style_id ?? null; }
/** the style that applies to a shot: its override, else the project style. `fixed` (an explicit style id) wins over both. */
export function styleForShot(project, shotId, fixed) {
  if (fixed) return resolveStyle(project, fixed);
  const o = styleOverride(project, shotId);
  return resolveStyle(project, o && project.db.get('SELECT id FROM styles WHERE id=?', o) ? o : activeStyleId(project));
}
export function styleView(project, id, opts = {}) {
  const s = resolveStyle(project, id, opts.version);
  const active = activeStyleId(project) === id;
  const used = project.db.get(`SELECT COUNT(DISTINCT id) n FROM prompts WHERE style_id=? AND active=1`, id).n;
  const overrides = project.db.get('SELECT COUNT(*) n FROM shot_style_overrides WHERE style_id=?', id).n;
  return { ...s, fields: s.data, active, prompts: used, shot_overrides: overrides, stale_prompts: project.db.get(`SELECT COUNT(*) n FROM prompts WHERE style_id=? AND active=1 AND style_version<>?`, id, s.current_version).n };
}
export function listStyles(project, { archived = false } = {}) {
  ensureBuiltins(project);
  return project.db.all(`SELECT id FROM styles ${archived ? '' : 'WHERE archived=0'} ORDER BY builtin DESC, id`).map((r) => styleView(project, r.id));
}
export function styleHistory(project, id) {
  resolveStyle(project, id);
  return project.db.all('SELECT version,data,rendered,data_hash,note,created_at FROM style_versions WHERE style_id=? ORDER BY version DESC', id).map((r) => ({ version: r.version, fields: unj(r.data), rendered: r.rendered, note: r.note, created_at: r.created_at }));
}
const slugId = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
export function createStyle(project, { id, name, fields, from, description } = {}) {
  ensureBuiltins(project);
  if (typeof name !== 'string' || !name.trim()) throw badRequest('name required');
  id = id ? slugId(id) : slugId(name);
  if (!id) throw badRequest('style id must contain letters or digits');
  if (project.db.get('SELECT 1 FROM styles WHERE id=?', id)) throw conflict(`style "${id}" already exists`);
  let data;
  if (from) { const b = resolveStyle(project, from); data = fields ? normalizeFields(fields, { partial: true, base: b.data }) : b.data; }
  else data = normalizeFields(fields ?? {});
  project.db.tx(() => {
    project.db.run('INSERT INTO styles(id,name,builtin,current_version,created_at,updated_at) VALUES (?,?,0,1,?,?)', id, name.trim(), now(), now());
    insertVersion(project, id, 1, data, from ? `created from ${from}` : 'created');
    audit(project, { op: 'style.create', entity_type: 'style', entity_id: id, data: { from: from ?? null } });
  });
  project.emit('style.changed', { id, version: 1, op: 'create' });
  return styleView(project, id);
}
/** edit = new version when the fields actually change. Built-ins are read-only (clone with createStyle({from})). */
export function editStyle(project, id, patch, { note } = {}) {
  const s = resolveStyle(project, id);
  if (s.builtin) throw conflict(`"${id}" is a built-in preset and cannot be edited; create a custom style from it: styles create <name> --from ${id}`);
  const sets = [];
  if (patch.name !== undefined) { if (typeof patch.name !== 'string' || !patch.name.trim()) throw badRequest('name must be a non-empty string'); sets.push(['name', patch.name.trim()]); }
  const fieldPatch = patch.fields ?? Object.fromEntries(Object.entries(patch).filter(([k]) => STYLE_FIELDS.includes(k)));
  let changed = false, version = s.current_version;
  project.db.tx(() => {
    if (Object.keys(fieldPatch).length) {
      const data = normalizeFields(fieldPatch, { partial: true, base: s.data });
      if (hashObject(data) !== hashObject(s.data)) {
        version = s.current_version + 1; changed = true;
        insertVersion(project, id, version, data, note ?? patch.note ?? null);
        project.db.run('UPDATE styles SET current_version=?, updated_at=? WHERE id=?', version, now(), id);
        audit(project, { op: 'style.edit', entity_type: 'style', entity_id: id, data: { version, fields: Object.keys(fieldPatch) } });
      }
    }
    for (const [k, v] of sets) project.db.run(`UPDATE styles SET ${k}=?, updated_at=? WHERE id=?`, v, now(), id);
  });
  project.touch();
  project.emit('style.changed', { id, version, op: 'edit', new_version: changed });
  return styleView(project, id);
}
export function archiveStyle(project, id, archived = true) {
  const s = resolveStyle(project, id);
  if (s.builtin) throw conflict('built-in presets cannot be archived');
  if (archived && activeStyleId(project) === id) throw conflict('this is the active project style; use another style first');
  project.db.run('UPDATE styles SET archived=?, updated_at=? WHERE id=?', archived ? 1 : 0, now(), id);
  project.emit('style.changed', { id, op: archived ? 'archive' : 'restore' });
  return styleView(project, id);
}
export function useStyle(project, id) {
  const s = resolveStyle(project, id);
  if (s.archived) throw conflict('style is archived');
  project.setConfig({ production: { style: id } });
  audit(project, { op: 'style.use', entity_type: 'style', entity_id: id, data: { version: s.version } });
  project.emit('style.changed', { id, version: s.version, op: 'use' });
  return styleView(project, id);
}
export function setShotStyle(project, shotId, styleId) {
  if (!project.db.get('SELECT 1 FROM shots WHERE id=?', shotId)) throw notFound(`Shot ${shotId}`);
  if (styleId == null) project.db.run('DELETE FROM shot_style_overrides WHERE shot_id=?', shotId);
  else {
    resolveStyle(project, styleId);
    project.db.run('INSERT INTO shot_style_overrides(shot_id,style_id,updated_at) VALUES (?,?,?) ON CONFLICT(shot_id) DO UPDATE SET style_id=excluded.style_id, updated_at=excluded.updated_at', shotId, styleId, now());
  }
  project.emit('style.changed', { op: 'shot_override', shot_id: shotId, style_id: styleId ?? null });
  return { shot_id: shotId, style_id: styleId ?? null, effective: styleForShot(project, shotId).id };
}
export const stylesExport = (project) => ({
  schema: 'video-studio.styles', schema_version: 1, exported_at: now(), active: activeStyleId(project),
  styles: project.db.all('SELECT id FROM styles ORDER BY id').map((r) => ({ ...styleView(project, r.id), history: styleHistory(project, r.id) })),
  shot_overrides: project.db.all('SELECT shot_id,style_id FROM shot_style_overrides ORDER BY shot_id'),
});
