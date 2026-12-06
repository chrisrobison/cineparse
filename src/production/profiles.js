// Generator profiles: configuration describing what a target generator accepts (not tied to one product).
// Built-ins are GENERIC defaults (not any vendor's real limits); custom profiles live in project config `production.profiles`.
// Also: prompt fitting (priority-ordered truncation with a record of what was dropped) and aspect/duration derivation.
import { badRequest, notFound } from '../util/errors.js';
import { round6 } from '../util/time.js';
import { j, unj } from '../db/db.js';
import { readProfile, listOpenArtProfiles } from '../providers/openart-cache.js';
import { isOpenArtProfileId } from '../providers/openart-profiles.js';

export const COMPONENTS = ['style', 'location', 'characters', 'wardrobe', 'composition', 'action', 'camera_movement', 'lighting', 'continuity'];
/** pseudo component appended to the text when the profile has no negative-prompt field */
export const NEGATIVE_KEY = 'negative';
/** keep-order, most important first; the tail is dropped first when a prompt does not fit */
export const DEFAULT_PRIORITY = ['composition', 'characters', 'action', 'style', 'wardrobe', 'location', 'camera_movement', NEGATIVE_KEY, 'lighting', 'continuity'];

export const BUILTIN_PROFILES = [
  {
    id: 'generic-image', name: 'Generic image generator', media: 'image', builtin: true,
    description: 'Generic still-image defaults. Not any product\'s real limits: copy and edit it (profiles add --from generic-image) for a specific generator.',
    max_prompt_chars: 1500, supports_negative_prompt: true,
    reference_image_slots: { max: 4, roles: ['character', 'location', 'style', 'pose'] },
    durations: null, aspect_ratios: ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16'],
    supports_image_to_video: false, supports_first_last_frame: false, supports_audio: false,
    prompt_style: { verbosity: 'verbose', join: 'space', notes: 'Descriptive natural-language paragraph; subject first, then setting, camera and light.' },
  },
  {
    id: 'generic-video-i2v', name: 'Generic image-to-video generator', media: 'video', builtin: true,
    description: 'Generic image-to-video defaults (5-10 s clips). Not any product\'s real limits.',
    max_prompt_chars: 1000, supports_negative_prompt: false,
    reference_image_slots: { max: 1, roles: ['first_frame'] },
    durations: { allowed: null, min: 5, max: 10 }, aspect_ratios: ['16:9', '4:3', '1:1', '3:4', '9:16'],
    supports_image_to_video: true, supports_first_last_frame: false, supports_audio: false,
    prompt_style: { verbosity: 'balanced', join: 'space', notes: 'The keyframe carries the look; the prompt should describe motion, camera and performance.' },
  },
  {
    id: 'generic-video-t2v', name: 'Generic text-to-video generator', media: 'video', builtin: true,
    description: 'Generic text-to-video defaults (5-10 s clips). Not any product\'s real limits.',
    max_prompt_chars: 800, supports_negative_prompt: false,
    reference_image_slots: { max: 0, roles: [] },
    durations: { allowed: null, min: 5, max: 10 }, aspect_ratios: ['16:9', '4:3', '1:1', '3:4', '9:16'],
    supports_image_to_video: false, supports_first_last_frame: false, supports_audio: false,
    prompt_style: { verbosity: 'terse', join: 'space', notes: 'Everything must be in the text: look, subjects, setting, action and camera, tersely.' },
  },
];
const BUILTIN = new Map(BUILTIN_PROFILES.map((p) => [p.id, p]));
export const PROFILE_FIELDS = ['id', 'name', 'media', 'description', 'max_prompt_chars', 'supports_negative_prompt', 'reference_image_slots', 'durations', 'aspect_ratios', 'supports_image_to_video', 'supports_first_last_frame', 'supports_audio', 'prompt_style', 'component_priority'];
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ASPECT_RE = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/;

/** validates (and normalises) a custom profile; throws BAD_REQUEST. Unknown keys are rejected. */
export function validateProfile(p, { id } = {}) {
  if (!isObj(p)) throw badRequest('profile must be an object');
  for (const k of Object.keys(p)) if (!PROFILE_FIELDS.includes(k) && k !== 'builtin') throw badRequest(`unknown profile field "${k}"`, { allowed: PROFILE_FIELDS });
  const out = { id: id ?? p.id };
  if (typeof out.id !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(out.id)) throw badRequest('profile id must match [a-z0-9][a-z0-9_.-]* (max 64)');
  out.name = p.name == null ? out.id : String(p.name);
  out.media = p.media ?? 'video';
  if (!['image', 'video'].includes(out.media)) throw badRequest('profile.media must be image|video');
  out.description = p.description == null ? '' : String(p.description);
  if (!(Number.isInteger(p.max_prompt_chars) && p.max_prompt_chars >= 50 && p.max_prompt_chars <= 100000)) throw badRequest('max_prompt_chars must be an integer 50..100000');
  out.max_prompt_chars = p.max_prompt_chars;
  for (const k of ['supports_negative_prompt', 'supports_image_to_video', 'supports_first_last_frame', 'supports_audio']) {
    if (p[k] != null && typeof p[k] !== 'boolean') throw badRequest(`${k} must be true or false`);
    out[k] = !!p[k];
  }
  const rs = p.reference_image_slots ?? { max: 0, roles: [] };
  if (!isObj(rs) || !(Number.isInteger(rs.max) && rs.max >= 0 && rs.max <= 32) || (rs.roles != null && (!Array.isArray(rs.roles) || rs.roles.some((r) => typeof r !== 'string')))) throw badRequest('reference_image_slots must be { max: integer >= 0, roles: [string] }');
  out.reference_image_slots = { max: rs.max, roles: rs.roles ?? [] };
  if (p.durations == null) out.durations = null;
  else {
    const d = p.durations;
    if (!isObj(d) || !(d.min > 0) || !(d.max >= d.min)) throw badRequest('durations must be { min > 0, max >= min, allowed: [seconds] | null }');
    if (d.allowed != null && (!Array.isArray(d.allowed) || !d.allowed.length || d.allowed.some((x) => !(x > 0)))) throw badRequest('durations.allowed must be a non-empty array of seconds or null');
    out.durations = { allowed: d.allowed ? [...d.allowed].sort((a, b) => a - b) : null, min: d.min, max: d.max };
  }
  const ar = p.aspect_ratios ?? [];
  if (!Array.isArray(ar) || ar.some((a) => typeof a !== 'string' || !ASPECT_RE.test(a))) throw badRequest('aspect_ratios must be an array of "W:H" strings');
  out.aspect_ratios = ar;
  const ps = p.prompt_style ?? {};
  if (!isObj(ps) || (ps.verbosity != null && !['terse', 'balanced', 'verbose'].includes(ps.verbosity)) || (ps.join != null && !['space', 'newline'].includes(ps.join)) || (ps.notes != null && typeof ps.notes !== 'string')) throw badRequest('prompt_style must be { verbosity: terse|balanced|verbose, join: space|newline, notes: string }');
  out.prompt_style = { verbosity: ps.verbosity ?? 'balanced', join: ps.join ?? 'space', notes: ps.notes ?? '' };
  if (p.component_priority != null) {
    const cp = p.component_priority;
    if (!Array.isArray(cp) || cp.some((c) => ![...COMPONENTS, NEGATIVE_KEY].includes(c))) throw badRequest(`component_priority must list component names (${[...COMPONENTS, NEGATIVE_KEY].join(', ')}), most important first`);
    out.component_priority = cp;
  }
  return out;
}

export function customProfiles(project) { return project.config('production').profiles ?? {}; }
export function listProfiles(project) {
  const custom = Object.entries(customProfiles(project)).map(([id, p]) => ({ ...p, id, builtin: false }));
  return [...BUILTIN_PROFILES.map((p) => structuredClone(p)), ...custom, ...listOpenArtProfiles(project)];
}
export function getProfile(project, id) {
  if (BUILTIN.has(id)) return structuredClone(BUILTIN.get(id));
  if (isOpenArtProfileId(id)) { const p = readProfile(project, id); if (p) return p; throw notFound(`Generator profile "${id}" (not in the OpenArt profile cache: run "video-studio openart profiles refresh --model <model>" or POST /api/projects/:p/openart/profiles/refresh)`); }
  const c = customProfiles(project)[id];
  if (!c) throw notFound(`Generator profile "${id}" (known: ${listProfiles(project).map((p) => p.id).join(', ')})`);
  return { ...c, id, builtin: false };
}
export function saveProfile(project, body, { create = false, id } = {}) {
  const p = validateProfile(body, { id });
  if (BUILTIN.has(p.id)) throw badRequest(`"${p.id}" is a built-in profile and cannot be changed; add a copy under another id`);
  const exists = !!customProfiles(project)[p.id];
  if (create && exists) throw badRequest(`profile "${p.id}" already exists (use edit)`);
  if (!create && !exists) throw notFound(`Generator profile "${p.id}"`);
  const { id: _i, builtin: _b, ...data } = p;
  project.setConfig({ production: { profiles: { ...customProfiles(project), [p.id]: data } } });
  project.emit('profiles.changed', { id: p.id });
  return getProfile(project, p.id);
}
export function removeProfile(project, id) {
  if (BUILTIN.has(id)) throw badRequest('built-in profiles cannot be removed');
  const cur = { ...customProfiles(project) };
  if (!cur[id]) throw notFound(`Generator profile "${id}"`);
  delete cur[id];
  // setConfig deep-merges, so replace the whole section through settings
  const s = project.settings();
  s.production = { ...(s.production ?? {}), profiles: cur };
  project.db.run('UPDATE project SET settings=?, updated_at=?', JSON.stringify(s), new Date().toISOString());
  const orphaned = orphanPrompts(project, id);
  project.emit('profiles.changed', { id, removed: true });
  if (orphaned.length) project.emit('prompts.stale', { count: orphaned.length, ids: orphaned.slice(0, 200) });
  return { removed: id, orphaned_prompts: orphaned };
}
/** prompts built for a profile that no longer exists are ORPHANED: their active version turns stale (reason recorded, nothing is deleted or reassigned);
 *  promptView reports `orphaned: true` for as long as the profile is missing. Returns the affected prompt ids. */
function orphanPrompts(project, profileId) {
  const reason = `profile ${profileId} was deleted`, at = new Date().toISOString(), ids = new Set();
  for (const r of project.db.all('SELECT * FROM prompts WHERE profile_id=?', profileId)) {
    if (!r.active) continue;
    ids.add(r.id);
    const meta = unj(r.meta, {});
    const stale = r.status === 'stale' ? { ...meta.stale, reasons: [...new Set([...(meta.stale?.reasons ?? []), reason])] } : { was: r.status === 'approved' ? 'approved' : r.author, at, reasons: [reason] };
    project.db.run(`UPDATE prompts SET status='stale', meta=? WHERE id=? AND version=?`, j({ ...meta, stale }), r.id, r.version);
  }
  return [...ids];
}
export function profileExists(project, id) { return BUILTIN.has(id) || !!customProfiles(project)[id] || !!readProfile(project, id); }

// ---------------------------------------------------------------- aspect / duration
const ratioOf = (s) => { const m = ASPECT_RE.exec(s); return Number(m[1]) / Number(m[2]); };
/** nearest supported aspect ratio of a source (ratio = display width / height) */
export function nearestAspect(ratio, list) {
  const source = { ratio: round6(ratio), label: simplifyRatio(ratio) };
  if (!list?.length) return { source, chosen: null, exact: null, note: 'profile lists no aspect ratios' };
  let best = null;
  for (const a of list) { const d = Math.abs(Math.log(ratio / ratioOf(a))); if (!best || d < best.d - 1e-9) best = { a, d }; }
  const exact = best.d < 0.02;
  return { source, chosen: best.a, exact, distance: round6(best.d), note: exact ? null : `source aspect ${source.label} (${source.ratio}) is not supported; nearest is ${best.a} (the generated clip will need cropping or padding to match the source)` };
}
export function simplifyRatio(r) {
  for (const [a, b] of [[1, 1], [4, 3], [3, 2], [16, 9], [16, 10], [21, 9], [2, 1], [3, 4], [2, 3], [9, 16], [5, 4], [4, 5]]) if (Math.abs(r - a / b) / (a / b) < 0.01) return `${a}:${b}`;
  return `${round6(r)}:1`;
}
export function sourceAspect(source) {
  if (source.dar > 0) return source.dar;
  if (source.width && source.height) return (source.width * (source.sar || 1)) / source.height;
  return null;
}

/**
 * How a shot of `duration` seconds maps onto a profile's clip lengths. Never invents capacity: with no `durations` the plan is not applicable (images).
 * dialogueCuts: sorted times (seconds on the source timeline) inside the shot that make natural split points (line boundaries).
 */
export function planDuration(shot, profile, { dialogueCuts = [] } = {}) {
  const d = shot.duration;
  if (!profile.durations) return { applicable: false, source_duration: round6(d), action: 'none', pieces: [], notes: [] };
  const { min, max, allowed } = profile.durations;
  const eps = 0.05;
  const plan = { applicable: true, source_duration: round6(d), min: min, max: max, allowed, action: 'ok', requested_duration: null, pieces: [], notes: [] };
  const snap = (t, window) => { let best = null; for (const c of dialogueCuts) if (c > shot.start + eps && c < shot.end - eps && Math.abs(c - t) <= window && (!best || Math.abs(c - t) < Math.abs(best - t))) best = c; return best ?? t; };
  const pick = (len) => { if (!allowed) return round6(Math.min(max, Math.max(min, len))); return allowed.find((a) => a >= len - eps) ?? allowed[allowed.length - 1]; };
  if (d > max + eps) {
    const n = Math.ceil((d - eps) / max);
    const cuts = [];
    for (let i = 1; i < n; i++) cuts.push(round6(snap(shot.start + (d * i) / n, (d / n) * 0.2)));
    const bounds = [shot.start, ...cuts, shot.end];
    plan.action = 'split';
    plan.pieces = bounds.slice(0, -1).map((s, i) => ({ start: round6(s), end: round6(bounds[i + 1]), duration: round6(bounds[i + 1] - s), requested_duration: pick(bounds[i + 1] - s) }));
    if (plan.pieces.some((p) => p.duration > max + eps)) { plan.notes.push('dialogue-aligned split points left a piece above the maximum; use even split points or hold'); }
    plan.requested_duration = max;
    plan.notes.push(`shot lasts ${round6(d)} s, longer than the profile maximum of ${max} s: split it at ${cuts.map((c) => c.toFixed(2)).join(', ')} s (${n} clips, split at ${cuts.length === n - 1 ? 'even or dialogue-aligned points' : ''}) and join them, or generate ${max} s and hold the last frame / slow it down`);
    plan.hold = { generate: max, then: `hold the last frame for ${round6(d - max)} s` };
  } else if (d < min - eps) {
    plan.action = 'trim';
    plan.requested_duration = pick(min);
    plan.pieces = [{ start: round6(shot.start), end: round6(shot.end), duration: round6(d), requested_duration: plan.requested_duration }];
    plan.notes.push(`shot lasts ${round6(d)} s, shorter than the profile minimum of ${min} s: generate ${plan.requested_duration} s and trim it to ${round6(d)} s`);
  } else {
    plan.requested_duration = pick(d);
    plan.pieces = [{ start: round6(shot.start), end: round6(shot.end), duration: round6(d), requested_duration: plan.requested_duration }];
    if (allowed && Math.abs(plan.requested_duration - d) > eps) { plan.action = 'trim'; plan.notes.push(`profile offers ${allowed.join('/')} s clips: generate ${plan.requested_duration} s and trim to ${round6(d)} s`); }
  }
  return plan;
}

// ---------------------------------------------------------------- fitting
const cut = (s, max) => {
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  const sent = Math.max(head.lastIndexOf('. '), head.lastIndexOf('; '));
  if (sent > max * 0.5) return head.slice(0, sent + 1);
  const sp = head.lastIndexOf(' ');
  return (sp > max * 0.5 ? head.slice(0, sp) : head).replace(/[,;:\s-]+$/, '');
};
/**
 * comps: ordered [{ key, text, protected_text?, basis }] (enabled, non-empty). Returns { text, parts, dropped, truncated, over_limit, length, limit }.
 * Locked continuity attributes (protected_text) are the last thing ever removed; if they alone exceed the limit the prompt is returned over the
 * limit and flagged instead of silently cut.
 */
export function fitPrompt(comps, profile, { join } = {}) {
  const sep = (join ?? profile.prompt_style?.join) === 'newline' ? '\n' : ' ';
  const limit = profile.max_prompt_chars;
  const parts = comps.map((c) => ({ key: c.key, text: c.text, protected_text: c.protected_text || '', basis: c.basis, state: 'full' }));
  const total = () => parts.filter((p) => p.text).map((p) => p.text).join(sep).length;
  const dropped = [], truncated = [];
  const order = [...(profile.component_priority ?? DEFAULT_PRIORITY)];
  for (const c of COMPONENTS) if (!order.includes(c)) order.push(c);
  if (!order.includes(NEGATIVE_KEY)) order.push(NEGATIVE_KEY);
  const rank = (k) => order.indexOf(k);
  const lowFirst = () => [...parts].sort((a, b) => rank(b.key) - rank(a.key));
  // 1. drop unprotected components, least important first
  for (const p of lowFirst()) {
    if (total() <= limit) break;
    if (!p.text || p.protected_text) continue;
    // the last component that has to give: keep its leading sentences when a useful part (>=120 chars) fits
    const keep = p.text.length - (total() - limit);
    const t = keep >= 120 ? cut(p.text, keep) : '';
    if (t && t.length >= 120) { truncated.push({ component: p.key, from: p.text.length, to: t.length, kept: 'leading sentences' }); p.text = t; p.state = 'truncated'; break; }
    dropped.push({ component: p.key, reason: 'over_limit', chars: p.text.length }); p.text = ''; p.state = 'dropped';
  }
  // 2. components with locked attributes shrink to the locked part only
  for (const p of lowFirst()) {
    if (total() <= limit) break;
    if (p.text && p.protected_text && p.text !== p.protected_text) { truncated.push({ component: p.key, from: p.text.length, to: p.protected_text.length, kept: 'locked attributes only' }); p.text = p.protected_text; p.state = 'locked_only'; }
  }
  // 3. shorten what is left (never below locked text); finally drop whole components that are not locked
  for (const p of lowFirst()) {
    const excess = total() - limit;
    if (excess <= 0) break;
    if (!p.text || p.protected_text) continue;
    const target = Math.max(0, p.text.length - excess);
    const t = target >= 40 ? cut(p.text, target) : '';
    if (t) { truncated.push({ component: p.key, from: p.text.length, to: t.length, kept: 'leading sentences' }); p.text = t; p.state = 'truncated'; } else { dropped.push({ component: p.key, reason: 'over_limit', chars: p.text.length }); p.text = ''; p.state = 'dropped'; }
  }
  const text = parts.filter((p) => p.text).map((p) => p.text).join(sep);
  return { text, parts: parts.map(({ key, state, text: t }) => ({ key, state, chars: t.length })), dropped, truncated, over_limit: text.length > limit, length: text.length, limit };
}
