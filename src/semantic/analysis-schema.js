// Hand-written validator/normaliser for shot analyses (no dependencies).
// Every leaf is tagged { value, basis } with basis in observed | inferred | unknown. `unknown` is always allowed.
// validateAnalysis() never mutates its input; it returns { ok, errors, warnings, value } where `value` is only meaningful when ok.
export const SCHEMA_VERSION = 1;
export const BASIS = ['observed', 'inferred', 'unknown'];
export const ENUMS = {
  framing: ['extreme_wide', 'wide', 'full', 'medium_wide', 'medium', 'medium_close', 'close_up', 'extreme_close_up', 'over_the_shoulder', 'insert', 'unknown'],
  angle: ['eye_level', 'low', 'high', 'overhead', 'dutch', 'unknown'],
  movement: ['static', 'pan', 'tilt', 'zoom', 'dolly', 'tracking', 'handheld', 'crane', 'unknown'],
  lens_category: ['wide', 'normal', 'telephoto', 'macro', 'fisheye', 'unknown'],
  lighting_type: ['natural', 'artificial', 'mixed', 'practical', 'neon', 'firelight', 'moonlight', 'unknown'],
  lighting_quality: ['hard', 'soft', 'high_key', 'low_key', 'flat', 'dramatic', 'unknown'],
  lighting_direction: ['front', 'back', 'side', 'top', 'bottom', 'ambient', 'mixed', 'unknown'],
  time_of_day: ['dawn', 'morning', 'day', 'afternoon', 'dusk', 'night', 'unknown'],
  interior_exterior: ['interior', 'exterior', 'mixed', 'unknown'],
  entity_kind: ['named', 'recurring', 'extra', 'crowd'],
  relation: ['left_of', 'right_of', 'in_front_of', 'behind', 'next_to', 'opposite', 'above', 'below', 'inside'],
};
/** top-level fields the validator rejects a document without (single source of truth; the JSON schemas given to CLI providers derive from it) */
export const REQUIRED_TOP = ['description', 'location', 'characters', 'camera', 'lighting', 'time_of_day'];
const SYN = {
  entity_kind: { main: 'named', main_character: 'named', protagonist: 'named', lead: 'named', character: 'recurring', supporting: 'recurring', background: 'extra', background_character: 'extra', bystander: 'extra', passerby: 'extra', group: 'crowd', crowd_group: 'crowd', audience: 'crowd', mob: 'crowd', background_crowd: 'crowd', unnamed_group: 'crowd' },
  framing: { wide_shot: 'wide', long_shot: 'wide', establishing: 'extreme_wide', establishing_shot: 'extreme_wide', extreme_long_shot: 'extreme_wide', full_shot: 'full', cowboy: 'medium_wide', cowboy_shot: 'medium_wide', medium_long: 'medium_wide', medium_shot: 'medium', mid: 'medium', mid_shot: 'medium', two_shot: 'medium', medium_close_up: 'medium_close', mcu: 'medium_close', closeup: 'close_up', close: 'close_up', close_up_shot: 'close_up', cu: 'close_up', extreme_close_up_shot: 'extreme_close_up', ecu: 'extreme_close_up', extreme_closeup: 'extreme_close_up', ots: 'over_the_shoulder', over_shoulder: 'over_the_shoulder', insert_shot: 'insert', cutaway: 'insert' },
  angle: { eye: 'eye_level', level: 'eye_level', neutral: 'eye_level', straight_on: 'eye_level', low_angle: 'low', high_angle: 'high', birds_eye: 'overhead', bird_s_eye: 'overhead', top_down: 'overhead', canted: 'dutch', tilted: 'dutch', dutch_angle: 'dutch' },
  movement: { still: 'static', locked: 'static', locked_off: 'static', fixed: 'static', panning: 'pan', tilting: 'tilt', zooming: 'zoom', zoom_in: 'zoom', zoom_out: 'zoom', push_in: 'dolly', pull_out: 'dolly', dolly_in: 'dolly', dolly_out: 'dolly', track: 'tracking', follow: 'tracking', hand_held: 'handheld', shaky: 'handheld', jib: 'crane' },
  lens_category: { wide_angle: 'wide', standard: 'normal', tele: 'telephoto', long: 'telephoto', long_lens: 'telephoto', macro_lens: 'macro', fish_eye: 'fisheye' },
  lighting_type: { sunlight: 'natural', daylight: 'natural', ambient: 'natural', artificial_light: 'artificial', studio: 'artificial', lamp: 'practical', practicals: 'practical', candle: 'firelight', fire: 'firelight', moon: 'moonlight' },
  lighting_quality: { harsh: 'hard', diffuse: 'soft', diffused: 'soft', bright: 'high_key', dark: 'low_key', moody: 'dramatic', contrasty: 'dramatic' },
  lighting_direction: { frontal: 'front', backlit: 'back', backlight: 'back', rim: 'back', side_light: 'side', sidelit: 'side', overhead: 'top', top_light: 'top', under: 'bottom', underlit: 'bottom', diffuse: 'ambient', omnidirectional: 'ambient' },
  time_of_day: { sunrise: 'dawn', early_morning: 'morning', daytime: 'day', noon: 'day', midday: 'day', late_afternoon: 'afternoon', evening: 'dusk', sunset: 'dusk', twilight: 'dusk', nighttime: 'night', midnight: 'night' },
  interior_exterior: { indoor: 'interior', indoors: 'interior', inside: 'interior', int: 'interior', outdoor: 'exterior', outdoors: 'exterior', outside: 'exterior', ext: 'exterior', int_ext: 'mixed' },
  relation: { to_the_left_of: 'left_of', left: 'left_of', on_the_left_of: 'left_of', to_the_right_of: 'right_of', right: 'right_of', on_the_right_of: 'right_of', front: 'in_front_of', in_front: 'in_front_of', behind_of: 'behind', beside: 'next_to', adjacent_to: 'next_to', near: 'next_to', across_from: 'opposite', facing: 'opposite', over: 'above', under: 'below', beneath: 'below', within: 'inside', in: 'inside' },
};
export const slug = (v) => String(v).trim().toLowerCase().replace(/['’`]/g, '_').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** -> { value, changed, hallucinated } */
export function normEnum(kind, v) {
  const allowed = ENUMS[kind];
  if (v === null || v === undefined || v === '') return { value: 'unknown', changed: false, hallucinated: false };
  const s = slug(v);
  if (!s) return { value: 'unknown', changed: false, hallucinated: false };
  if (allowed.includes(s)) return { value: s, changed: s !== v, hallucinated: false };
  const syn = SYN[kind]?.[s] ?? SYN[kind]?.[s.replace(/_shot$/, '')];
  if (syn) return { value: syn, changed: true, hallucinated: false };
  const stripped = s.replace(/_shot$/, '');
  if (allowed.includes(stripped)) return { value: stripped, changed: true, hallucinated: false };
  if (['n_a', 'na', 'none', 'not_visible', 'not_applicable', 'indeterminate', 'unclear', 'cannot_determine', 'undetermined'].includes(s)) return { value: 'unknown', changed: true, hallucinated: false };
  return { value: 'unknown', changed: true, hallucinated: true };
}
export function normBasis(b) {
  if (b === undefined || b === null || b === '') return { basis: null };
  const s = slug(b);
  if (['observed', 'observation', 'observe', 'seen', 'visible', 'direct', 'directly_observed'].includes(s)) return { basis: 'observed' };
  if (['inferred', 'inference', 'infer', 'likely', 'assumed', 'guess', 'guessed', 'probable', 'implied'].includes(s)) return { basis: 'inferred' };
  if (['unknown', 'none', 'n_a', 'unobservable', 'not_visible'].includes(s)) return { basis: 'unknown' };
  return { basis: null, invalid: true };
}
const UNKNOWN_TEXT = new Set(['unknown', 'n/a', 'na', 'none', 'unclear', 'not visible', 'not applicable', 'indeterminate', '']);
const MAX_TEXT = 600;

class Ctx {
  constructor() { this.errors = []; this.warnings = []; }
  err(path, msg) { this.errors.push(`${path}: ${msg}`); }
  warn(path, msg) { this.warnings.push(`${path}: ${msg}`); }
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const UNKNOWN = () => ({ value: 'unknown', basis: 'unknown' });

/** tagged leaf. kind: enum name | 'text'. Accepts plain values or {value, basis}. */
function leaf(raw, kind, path, c, opts = {}) {
  const r = leaf0(raw, kind, path, c, opts);
  if (isObj(raw) && typeof raw.note === 'string' && raw.note.trim()) r.note = raw.note.trim().slice(0, 200);
  return r;
}
function leaf0(raw, kind, path, c, { required = false } = {}) {
  if (raw === undefined || raw === null) { if (required) c.warn(path, 'missing; set to unknown'); return UNKNOWN(); }
  let value = raw, basisRaw;
  if (isObj(raw)) { if (!('value' in raw)) { c.warn(path, 'object without "value"; set to unknown'); return UNKNOWN(); } value = raw.value; basisRaw = raw.basis; }
  else if (Array.isArray(raw)) { value = raw.map(String).join('; '); c.warn(path, 'array coerced to text'); }
  if (isObj(value) || Array.isArray(value)) { c.warn(path, 'nested value is not scalar; set to unknown'); return UNKNOWN(); }
  const b = normBasis(basisRaw);
  if (b.invalid) c.warn(path, `invalid basis ${JSON.stringify(basisRaw)}; treated as inferred`);
  let out;
  if (kind === 'text') {
    let t = value == null ? '' : String(value).trim();
    if (UNKNOWN_TEXT.has(t.toLowerCase())) return UNKNOWN();
    if (t.length > MAX_TEXT) { t = t.slice(0, MAX_TEXT); c.warn(path, `text truncated to ${MAX_TEXT} characters`); }
    out = { value: t, basis: b.basis ?? 'inferred' };
  } else {
    const n = normEnum(kind, value);
    if (n.hallucinated) c.warn(path, `value ${JSON.stringify(value)} is not a valid ${kind}; set to unknown`);
    else if (n.changed && n.value !== 'unknown') c.warn(path, `normalised ${JSON.stringify(value)} -> ${n.value}`);
    if (n.value === 'unknown') return UNKNOWN();
    out = { value: n.value, basis: b.basis ?? 'inferred' };
  }
  if (out.basis === 'unknown') { c.warn(path, 'basis "unknown" with a concrete value; value discarded'); return UNKNOWN(); }
  if (b.basis === null && !b.invalid) { /* basis omitted: conservative default */ out.basis = 'inferred'; }
  return out;
}
function tagList(raw, path, c) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) { c.warn(path, 'expected an array; ignored'); return []; }
  const out = [], seen = new Set();
  raw.forEach((item, i) => {
    const it = isObj(item) && !('value' in item) && 'label' in item ? { ...item, value: item.label } : item;
    const t = leaf(it, 'text', `${path}[${i}]`, c);
    if (t.value === 'unknown') return;
    const k = t.value.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k); out.push(t);
  });
  return out;
}
const ID_RE = /^[a-z][a-z_]*_\d{3,}$/;

export function validateAnalysis(input, { shotId } = {}) {
  const c = new Ctx();
  if (!isObj(input)) { c.err('$', 'must be a JSON object'); return { ok: false, errors: c.errors, warnings: c.warnings, value: null }; }
  for (const k of REQUIRED_TOP) if (!(k in input) || input[k] === null || input[k] === undefined) c.err(k, 'required field is missing');
  if (isObj(input.location) === false && 'location' in input && input.location != null) c.err('location', 'must be an object');
  if ('characters' in input && input.characters != null && !Array.isArray(input.characters)) c.err('characters', 'must be an array');
  for (const k of ['camera', 'lighting']) if (input[k] != null && !isObj(input[k])) c.err(k, 'must be an object');
  if (input.confidence !== undefined && input.confidence !== null && (typeof input.confidence !== 'number' || Number.isNaN(input.confidence))) c.err('confidence', 'must be a number between 0 and 1');
  if (Array.isArray(input.characters)) input.characters.forEach((ch, i) => {
    if (!isObj(ch)) { c.err(`characters[${i}]`, 'must be an object'); return; }
    const lab = isObj(ch.label) ? ch.label.value : ch.label;
    if (lab === undefined || lab === null || String(lab).trim() === '') c.err(`characters[${i}].label`, 'required field is missing');
  });
  if (c.errors.length) return { ok: false, errors: c.errors, warnings: c.warnings, value: null };

  if (input.shot_id && shotId && input.shot_id !== shotId) c.warn('shot_id', `model returned ${JSON.stringify(input.shot_id)}; replaced by ${shotId}`);
  const loc = input.location;
  const cand = typeof loc.candidate_id === 'string' && ID_RE.test(loc.candidate_id) ? loc.candidate_id : null;
  if (loc.candidate_id != null && !cand) c.warn('location.candidate_id', 'ignored (not an asset id)');
  const rels = [];
  if (Array.isArray(loc.spatial_relations)) loc.spatial_relations.forEach((r, i) => {
    if (!isObj(r)) { c.warn(`location.spatial_relations[${i}]`, 'not an object; dropped'); return; }
    const rel = normEnum('relation', r.relation);
    const s = typeof r.subject === 'string' ? r.subject.trim() : '', o = typeof r.object === 'string' ? r.object.trim() : '';
    if (!s || !o || rel.value === 'unknown' || !ENUMS.relation.includes(rel.value)) { c.warn(`location.spatial_relations[${i}]`, 'incomplete or unknown relation; dropped'); return; }
    const b = normBasis(r.basis).basis ?? 'inferred';
    if (b === 'unknown') return;
    rels.push({ subject: s.slice(0, 120), relation: rel.value, object: o.slice(0, 120), basis: b });
  });
  else if (loc.spatial_relations != null) c.warn('location.spatial_relations', 'expected an array; ignored');
  const characters = input.characters.map((ch, i) => {
    const p = `characters[${i}]`;
    let bbox = null;
    if (Array.isArray(ch.bbox) && ch.bbox.length === 4 && ch.bbox.every((n) => typeof n === 'number' && n >= 0 && n <= 1)) bbox = ch.bbox;
    else if (ch.bbox != null) c.warn(`${p}.bbox`, 'ignored (expected [x,y,w,h] fractions 0..1)');
    const cid = typeof ch.character_id === 'string' && ID_RE.test(ch.character_id) ? ch.character_id : null;
    let kind = null;
    if (ch.entity_kind != null && ch.entity_kind !== '') {
      const n = normEnum('entity_kind', isObj(ch.entity_kind) ? ch.entity_kind.value : ch.entity_kind);
      if (n.value === 'unknown') c.warn(`${p}.entity_kind`, `value ${JSON.stringify(ch.entity_kind)} is not a valid entity_kind; ignored`);
      else { kind = n.value; if (n.changed) c.warn(`${p}.entity_kind`, `normalised ${JSON.stringify(ch.entity_kind)} -> ${n.value}`); }
    }
    return { label: leaf(ch.label, 'text', `${p}.label`, c, { required: true }), entity_kind: kind, position: leaf(ch.position, 'text', `${p}.position`, c), expression: leaf(ch.expression, 'text', `${p}.expression`, c),
      action: leaf(ch.action, 'text', `${p}.action`, c), wardrobe: leaf(ch.wardrobe, 'text', `${p}.wardrobe`, c), character_id: cid, bbox };
  }).filter((ch) => ch.label.value !== 'unknown');
  let confidence = input.confidence ?? null;
  if (confidence === null) c.warn('confidence', 'missing; stored as null');
  else if (confidence > 1 && confidence <= 100) { c.warn('confidence', 'percentage rescaled to 0..1'); confidence /= 100; }
  else if (confidence < 0 || confidence > 100) { c.warn('confidence', 'out of range; clamped'); confidence = Math.max(0, Math.min(1, confidence)); }
  const fg = Array.isArray(input.foreground) ? input.foreground.map(String).join('; ') : input.foreground;
  const bg = Array.isArray(input.background) ? input.background.map(String).join('; ') : input.background;
  const value = {
    schema_version: SCHEMA_VERSION,
    shot_id: shotId ?? input.shot_id ?? null,
    description: leaf(input.description, 'text', 'description', c, { required: true }),
    location: {
      label: leaf(loc.label, 'text', 'location.label', c, { required: true }),
      candidate_id: cand,
      interior_exterior: leaf(loc.interior_exterior, 'interior_exterior', 'location.interior_exterior', c),
      view_direction: leaf(loc.view_direction, 'text', 'location.view_direction', c),
      architecture: tagList(loc.architecture, 'location.architecture', c),
      furniture: tagList(loc.furniture, 'location.furniture', c),
      entrances_exits: tagList(loc.entrances_exits, 'location.entrances_exits', c),
      spatial_relations: rels,
    },
    characters,
    camera: { framing: leaf(input.camera.framing, 'framing', 'camera.framing', c, { required: true }), angle: leaf(input.camera.angle, 'angle', 'camera.angle', c, { required: true }),
      movement: leaf(input.camera.movement, 'movement', 'camera.movement', c, { required: true }), lens_category: leaf(input.camera.lens_category, 'lens_category', 'camera.lens_category', c) },
    lighting: { type: leaf(input.lighting.type, 'lighting_type', 'lighting.type', c, { required: true }), quality: leaf(input.lighting.quality, 'lighting_quality', 'lighting.quality', c),
      direction: leaf(input.lighting.direction, 'lighting_direction', 'lighting.direction', c) },
    time_of_day: leaf(input.time_of_day, 'time_of_day', 'time_of_day', c, { required: true }),
    props: tagList(input.props, 'props', c),
    vehicles: tagList(input.vehicles, 'vehicles', c),
    foreground: leaf(fg, 'text', 'foreground', c),
    background: leaf(bg, 'text', 'background', c),
    visual_effects: tagList(input.visual_effects, 'visual_effects', c),
    confidence,
  };
  return { ok: true, errors: [], warnings: c.warnings, value };
}

/**
 * Evidence rules (applied by code, never trusted to the model): camera movement and character action are temporal facts.
 * temporal: 'multi_frame' (>=2 distinct ordered frames sent) | 'static_by_hash' (all frames identical by perceptual hash) | 'single_frame'.
 */
export function enforceTemporal(value, temporal) {
  const out = structuredClone(value);
  const warnings = [];
  if (temporal === 'multi_frame') return { value: out, warnings };
  const was = out.camera.movement;
  if (temporal === 'static_by_hash') {
    out.camera.movement = { value: 'static', basis: 'inferred', note: 'all sampled frames are identical by perceptual hash' };
    if (was.value !== 'static' && was.value !== 'unknown') warnings.push(`camera.movement ${was.value} overridden: frames are static by hash`);
  } else {
    out.camera.movement = { value: 'unknown', basis: 'unknown', note: 'a single still cannot show camera movement' };
    if (was.value !== 'unknown') warnings.push(`camera.movement ${was.value} discarded: only one distinct frame`);
  }
  for (const ch of out.characters) {
    if (ch.action.value !== 'unknown') warnings.push(`characters.action "${ch.action.value}" discarded: no temporal evidence`);
    ch.action = { value: 'unknown', basis: 'unknown', note: 'no temporal evidence (single distinct frame)' };
  }
  return { value: out, warnings };
}

/** denormalised columns used for shot filtering */
export function filterColumns(v) {
  if (!v) return {};
  const val = (t) => (t && t.value !== 'unknown' ? String(t.value).toLowerCase() : null);
  const list = (arr) => (arr?.length ? '|' + arr.map((x) => String(x.value ?? x.label?.value).toLowerCase()).join('|') + '|' : null);
  return {
    f_location: val(v.location?.label), f_time_of_day: val(v.time_of_day), f_framing: val(v.camera?.framing), f_angle: val(v.camera?.angle), f_movement: val(v.camera?.movement),
    f_lighting: val(v.lighting?.type), f_interior_exterior: val(v.location?.interior_exterior),
    f_characters: list(v.characters?.map((c) => c.label)), f_props: list(v.props),
  };
}
