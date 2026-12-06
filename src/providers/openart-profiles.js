// OpenArt generator profiles: built from the REAL form schema (openart_model_form_get) of each model + mode. Only limits that are present in the
// schema are claimed; everything else is listed in profile.openart.unknown. Profile id: "openart:<model>:<mode>".
// Also: the parameter builder that turns a fitted prompt + shot facts into the exact `params` object the form accepts (and validates it against the schema).
import { hashObject } from '../util/stable.js';

export const PROFILE_PREFIX = 'openart:';
export const isOpenArtProfileId = (id) => typeof id === 'string' && id.startsWith(PROFILE_PREFIX);
export const profileIdFor = (model, mode) => `${PROFILE_PREFIX}${model}:${mode}`;
export function parseProfileId(id) {
  const m = /^openart:(.+):([A-Za-z0-9_]+)$/.exec(id ?? '');
  return m ? { model: m[1], mode: m[2] } : null;
}

/** the variant a profile is built from: a plain object schema, or the FIRST branch of oneOf/anyOf (the others are listed as variants) */
export function variantsOf(schema) {
  const list = schema?.oneOf ?? schema?.anyOf;
  return Array.isArray(list) && list.length ? list : [schema ?? {}];
}
const isRefSchema = (s) => !!s && ((s.type === 'object' && s.properties?.type?.const === 'image' && s.properties?.id) || (s.type === 'array' && isRefSchema(s.items)) || (Array.isArray(s.anyOf) && s.anyOf.some(isRefSchema)));
const refMaxOf = (s) => (s.type === 'array' ? (s.maxItems ?? null) : 1);

export function profileFromForm(model, mode, form, { displayName, credits = null, fetched_at = new Date().toISOString() } = {}) {
  const schema = form?.jsonSchema ?? {};
  const variants = variantsOf(schema);
  const v = variants[0];
  const props = v.properties ?? {};
  const unknown = [];
  const media = form?.media === 'image' || /image$/.test(mode) ? 'image' : 'video';
  const pp = props.prompt;
  let max = pp?.maxLength;
  if (!(max >= 50)) { max = 2000; unknown.push('max_prompt_chars (the schema has no maxLength for prompt; 2000 is a conservative fitting default, not a provider limit)'); }
  const negKey = Object.keys(props).find((k) => /negative/i.test(k)) ?? null;
  const durKey = props.duration ? 'duration' : null;
  let durations = null;
  if (durKey) {
    const d = props.duration;
    if (Array.isArray(d.enum)) { const a = d.enum.filter((x) => typeof x === 'number').sort((x, y) => x - y); durations = a.length ? { allowed: a, min: a[0], max: a[a.length - 1] } : null; }
    else if (d.minimum != null || d.maximum != null) {
      if (d.minimum != null && d.maximum != null) durations = { allowed: d.type === 'integer' && d.maximum - d.minimum <= 30 ? Array.from({ length: d.maximum - d.minimum + 1 }, (_, i) => d.minimum + i) : null, min: d.minimum, max: d.maximum };
      else unknown.push('duration range (only one bound in the schema)');
    }
  } else if (media === 'video') unknown.push('duration (the schema has no duration field: clip length is chosen by the model)');
  const arKey = Object.keys(props).find((k) => /^aspect_?ratio$/i.test(k)) ?? null;
  const aspect_ratios = arKey && Array.isArray(props[arKey].enum) ? props[arKey].enum.filter((x) => /^\d+(\.\d+)?:\d+(\.\d+)?$/.test(x)) : [];
  if (!arKey) unknown.push('aspect ratios (no aspectRatio field in the schema)');
  const resKey = Object.keys(props).find((k) => /^resolution$/i.test(k)) ?? null;
  const resolutions = resKey && Array.isArray(props[resKey].enum) ? props[resKey].enum : [];
  const refKeys = Object.keys(props).filter((k) => isRefSchema(props[k]));
  let slotMax = 0; const roles = [], slots = [];
  for (const k of refKeys) {
    const s = props[k].anyOf ? props[k].anyOf.find(isRefSchema) : props[k];
    const n = refMaxOf(s) ?? 10;
    const role = k === 'startFrame' ? 'first_frame' : k === 'endFrame' ? 'last_frame' : null;
    slots.push({ field: k, array: s.type === 'array', max: n, role: role ?? 'reference', required: (v.required ?? []).includes(k) });
    slotMax += n;
    if (role) roles.push(role); else for (const r of ['character', 'location', 'style', 'pose', 'reference']) if (!roles.includes(r)) roles.push(r);
  }
  const audioKey = Object.keys(props).find((k) => /^(generate_?(sound|audio)|audio|sound)$/i.test(k)) ?? null;
  const countKey = ['videoCount', 'imageCount'].find((k) => props[k]) ?? null;
  const seedKey = props.seed ? 'seed' : null;
  const profile = {
    id: profileIdFor(model, mode), name: `${displayName ?? model} ${mode}`, media, builtin: false, dynamic: true,
    description: `OpenArt ${displayName ?? model} (${mode}); built from the live form schema${credits != null ? `; default config costs ${credits} credits` : ''}. Limits not present in the schema are listed under openart.unknown.`,
    max_prompt_chars: max, supports_negative_prompt: !!negKey,
    reference_image_slots: { max: Math.min(slotMax, 32), roles },
    durations, aspect_ratios,
    supports_image_to_video: mode === 'image2video' || refKeys.includes('startFrame'), supports_first_last_frame: refKeys.includes('endFrame'), supports_audio: !!audioKey,
    prompt_style: { verbosity: media === 'video' ? 'balanced' : 'verbose', join: 'space', notes: 'Prompt text is sent verbatim; the form has no hidden rewriting unless enhancePrompt/autoEnhancePrompt is set (the app sets those to false).' },
    openart: { model, mode, form_hash: hashObject(schema).slice(0, 16), fetched_at, params: { prompt: 'prompt', negative: negKey, duration: durKey, aspect: arKey, resolution: resKey, count: countKey, seed: seedKey, audio: audioKey, enhance: ['enhancePrompt', 'autoEnhancePrompt'].filter((k) => props[k]) }, resolutions, slots, required: v.required ?? [], variants: variants.length, default_credits: credits, unknown },
  };
  return profile;
}

/** minimal JSON-schema validator for the subset forms use (type, enum, const, min/max, maxLength, required, additionalProperties, items, oneOf/anyOf, if/else on ref objects). Returns [error strings]. */
export function validateAgainst(schema, value, path = 'params') {
  const errs = [];
  const variants = schema?.oneOf ?? schema?.anyOf;
  if (Array.isArray(variants)) {
    const all = variants.map((s) => validateAgainst(s, value, path));
    return all.some((e) => !e.length) ? [] : all[0].length <= (all[1]?.length ?? Infinity) ? all[0] : all[1];
  }
  if (!schema || typeof schema !== 'object') return errs;
  const t = schema.type;
  const typeOk = t === undefined || (t === 'integer' ? Number.isInteger(value) : t === 'number' ? typeof value === 'number' : t === 'array' ? Array.isArray(value) : t === 'object' ? value && typeof value === 'object' && !Array.isArray(value) : t === 'null' ? value === null : typeof value === t);
  if (!typeOk) return [`${path} must be ${t}`];
  if (schema.const !== undefined && value !== schema.const) errs.push(`${path} must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${path} must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'number') { if (schema.minimum != null && value < schema.minimum) errs.push(`${path} must be >= ${schema.minimum}`); if (schema.maximum != null && value > schema.maximum) errs.push(`${path} must be <= ${schema.maximum}`); }
  if (typeof value === 'string') { if (schema.maxLength != null && value.length > schema.maxLength) errs.push(`${path} is ${value.length} characters, the limit is ${schema.maxLength}`); if (schema.minLength != null && value.length < schema.minLength) errs.push(`${path} must not be empty`); }
  if (Array.isArray(value)) { if (schema.maxItems != null && value.length > schema.maxItems) errs.push(`${path} allows at most ${schema.maxItems} item(s)`); if (schema.minItems != null && value.length < schema.minItems) errs.push(`${path} needs at least ${schema.minItems} item(s)`); if (schema.items) value.forEach((x, i) => errs.push(...validateAgainst(schema.items, x, `${path}[${i}]`))); }
  if (t === 'object' || (value && typeof value === 'object' && !Array.isArray(value) && schema.properties)) {
    for (const r of schema.required ?? []) if (value[r] === undefined) errs.push(`${path}.${r} is required`);
    for (const [k, x] of Object.entries(value)) {
      if (schema.properties?.[k]) errs.push(...validateAgainst(schema.properties[k], x, `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k} is not a field of this form`);
    }
  }
  return errs;
}

const nearestInt = (list, want) => list.find((a) => a >= want - 0.05) ?? list[list.length - 1];

/**
 * Build the params for one job. in: { profile, form, prompt, negative, duration (wanted seconds), aspect (wanted label e.g. "4:3"), resolution, count, seed, refs: { first_frame, last_frame, references: [visualReference] }, overrides }
 * Returns { params, errors, notes }. Every default the schema lists is left out unless set: the app sends only what it decided.
 */
export function buildParams({ profile, form, prompt, negative, duration, aspect, resolution, count = 1, seed, refs = {}, overrides = {} }) {
  const pm = profile.openart.params, notes = [], params = {};
  params[pm.prompt] = prompt;
  if (negative && pm.negative) params[pm.negative] = negative; else if (negative) notes.push('this model has no negative-prompt field: the negative terms were folded into the prompt text by the fitting step (or dropped)');
  if (pm.duration && duration != null && profile.durations) {
    const d = profile.durations;
    const pick = d.allowed ? nearestInt(d.allowed, duration) : Math.min(d.max, Math.max(d.min, Math.ceil(duration)));
    params[pm.duration] = pick;
    if (Math.abs(pick - duration) > 0.05) notes.push(`requested ${duration.toFixed(2)} s, allowed durations give ${pick} s (trim or hold in assembly)`);
  }
  if (pm.aspect && profile.aspect_ratios.length) {
    const want = aspect && profile.aspect_ratios.includes(aspect) ? aspect : null;
    if (want) params[pm.aspect] = want; else if (aspect) notes.push(`aspect ${aspect} is not offered (${profile.aspect_ratios.join(', ')}): the form default is used`);
  }
  if (pm.resolution && resolution) { if (profile.openart.resolutions.includes(resolution)) params[pm.resolution] = resolution; else notes.push(`resolution ${resolution} is not offered (${profile.openart.resolutions.join(', ')})`); }
  if (pm.count && count > 1) params[pm.count] = count;
  if (pm.seed && seed != null) params[pm.seed] = seed;
  for (const k of pm.enhance) params[k] = false;   // never let the provider rewrite the prompt
  for (const s of profile.openart.slots) {
    if (s.field === 'startFrame' && refs.first_frame) params.startFrame = refs.first_frame;
    else if (s.field === 'endFrame' && refs.last_frame) params.endFrame = refs.last_frame;
    else if (s.array && refs.references?.length) params[s.field] = refs.references.slice(0, s.max);
  }
  Object.assign(params, overrides);
  const schema = form?.jsonSchema ? (variantsOf(form.jsonSchema)[0] ?? form.jsonSchema) : null;
  const errors = schema ? validateAgainst(schema, params) : [];
  return { params, errors, notes };
}
