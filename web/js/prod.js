// Phase 3 data layer: styles, profiles, prompts, takes, continuity, production status and job helpers.
// Everything is fetched from the API; nothing is synthesised. Topics: prod:styles prod:profiles prod:prompts prod:takes prod:continuity prod:status prod:canon prod:media
import { api } from './api.js';
import { state, bus, toast, onServerEvent, prefs } from './store.js';

export const SHOT_KINDS = ['shot_keyframe', 'image_to_video', 'text_to_video', 'camera_movement', 'character_performance'];
export const ASSET_KINDS = ['character_reference_image', 'character_turnaround_sheet', 'location_establishing_image'];
export const KIND_LABEL = {
  shot_keyframe: 'Keyframe image', image_to_video: 'Image to video', text_to_video: 'Text to video', camera_movement: 'Camera movement', character_performance: 'Performance',
  character_reference_image: 'Character reference', character_turnaround_sheet: 'Turnaround sheet', location_establishing_image: 'Establishing image',
};
export const kindsForAsset = (type) => (type === 'character' ? ['character_reference_image', 'character_turnaround_sheet'] : type === 'location' ? ['location_establishing_image'] : []);

export const prod = {
  root: null,
  styles: [], activeStyle: null, stylesLoaded: false,
  profiles: [], profileDefaults: {}, profileFields: null, profilesLoaded: false,
  kinds: [], status: null,
  prompts: [], byTarget: new Map(), promptsLoaded: false,
  takes: [], takesByShot: new Map(), takesLoaded: false,
  continuity: null, contByShot: new Map(), contFindings: [], continuityLoaded: false,
  staleReasons: new Map(),
  overrides: new Map(),
};
const guard = {};
const mine = (key) => { const slug = state.slug; const n = (guard[key] = (guard[key] || 0) + 1); return () => slug === state.slug && n === guard[key]; };
const quiet = (what) => (e) => { if (state.slug) console.warn(`[prod] ${what}:`, e.message); };
const soon = (() => { const t = {}; return (key, fn, ms = 200) => { clearTimeout(t[key]); t[key] = setTimeout(fn, ms); }; })();

// ---------------------------------------------------------------- helpers
export const tkey = (type, id) => `${type}:${id}`;
/** active prompts of a target as a Map(kind -> prompt); `prod.byTarget` holds Map(target -> Map(kind -> prompt[])) */
export const promptsOf = (type, id) => {
  const all = prod.byTarget.get(tkey(type, id)); if (!all) return new Map();
  const out = new Map();
  for (const [kind, list] of all) { // several active prompts per kind can exist (one per generator profile): prefer the session/default profile
    if (list.length === 1) { out.set(kind, list[0]); continue; }
    const want = sessionProfile(classOfKind(kind));
    out.set(kind, list.find((p) => p.profile_id === want) || list.find((p) => p.profile_id === prod.profileDefaults[classOfKind(kind)]) || list[list.length - 1]);
  }
  return out;
};
export const profileById = (id) => prod.profiles.find((p) => p.id === id) || null;
export const styleById = (id) => prod.styles.find((s) => s.id === id) || null;
/** project default profile id for a media class ('image' | 'video' | 't2v'), with a per-session override from prefs */
export function sessionProfile(cls) {
  const o = prefs.get('sessionProfiles') || {};
  if (o[cls] && profileById(o[cls])) return o[cls];
  return prod.profileDefaults[cls] || null;
}
export function setSessionProfile(cls, id) {
  const o = { ...(prefs.get('sessionProfiles') || {}) };
  if (!id) delete o[cls]; else o[cls] = id;
  prefs.set('sessionProfiles', o); bus.emit('prod:profiles');
}
/** profile class for a prompt kind */
export const classOfKind = (kind) => (kind === 'text_to_video' ? 't2v' : ['image_to_video', 'camera_movement', 'character_performance'].includes(kind) ? 'video' : 'image');

/** Summary used by the filmstrip, timeline and sidebar. key: none | draft | approved | stale ; take: a chosen take exists */
export function shotStatus(shotId) {
  const m = promptsOf('shot', shotId);
  let n = 0, approved = 0, stale = 0, review = 0;
  for (const p of m.values()) { n++; if (p.status === 'approved') approved++; if (p.status === 'stale') stale++; if (p.pending_review) review++; }
  const takes = prod.takesByShot.get(shotId) || [];
  const chosen = takes.filter((t) => t.chosen);
  const key = !n ? 'none' : stale ? 'stale' : approved === n ? 'approved' : 'draft';
  return { key, n, approved, stale, review, takes: takes.length, take: chosen.length > 0, chosen };
}
export const STATUS_LABEL = { none: 'No prompt', draft: 'Prompt draft', approved: 'Prompt approved', stale: 'Prompt stale', take: 'Take chosen' };
/** single dot state for a shot: take chosen wins, then stale, approved, draft, none */
export function dotState(shotId) { const s = shotStatus(shotId); return s.take ? 'take' : s.key; }

export const absPath = (rel) => (rel && rel.startsWith('/') ? rel : prod.root && state.slug ? `${prod.root}/${state.slug}/${rel}` : rel);
export const mediaUrl = (rel) => `/media/${encodeURIComponent(state.slug)}/${String(rel).split('/').map(encodeURIComponent).join('/')}`;

// ---------------------------------------------------------------- loaders
export async function loadStyles() {
  if (!state.slug) return;
  const ok = mine('styles');
  try { const r = await api.styles(state.slug); if (!ok()) return; prod.styles = r.styles; prod.activeStyle = r.active; prod.stylesLoaded = true; bus.emit('prod:styles'); } catch (e) { quiet('styles')(e); }
}
export async function loadProfiles() {
  if (!state.slug) return;
  const ok = mine('profiles');
  try {
    const r = await api.profiles(state.slug); if (!ok()) return;
    prod.profiles = r.profiles; prod.profileDefaults = r.defaults || {}; prod.profileFields = r.fields; prod.profilesLoaded = true; bus.emit('prod:profiles');
  } catch (e) { quiet('profiles')(e); }
}
export async function loadPrompts() {
  if (!state.slug) return;
  const ok = mine('prompts');
  try {
    const r = await api.prompts(state.slug); if (!ok()) return;
    prod.prompts = r.prompts;
    const m = new Map();
    for (const p of r.prompts) { const k = tkey(p.target_type, p.target_id); if (!m.has(k)) m.set(k, new Map()); const km = m.get(k); if (!km.has(p.kind)) km.set(p.kind, []); km.get(p.kind).push(p); }
    prod.byTarget = m; prod.promptsLoaded = true; bus.emit('prod:prompts');
  } catch (e) { quiet('prompts')(e); }
}
export async function loadTakes() {
  if (!state.slug) return;
  const ok = mine('takes');
  try {
    const r = await api.takes(state.slug); if (!ok()) return;
    prod.takes = r.takes;
    const m = new Map();
    for (const t of r.takes) { if (!m.has(t.shot_id)) m.set(t.shot_id, []); m.get(t.shot_id).push(t); }
    prod.takesByShot = m; prod.takesLoaded = true; bus.emit('prod:takes');
  } catch (e) { quiet('takes')(e); }
}
export async function loadContinuity() {
  if (!state.slug) return;
  const ok = mine('cont');
  try {
    const r = await api.continuity(state.slug); if (!ok()) return;
    prod.continuity = r; prod.contByShot = new Map(r.shots.map((x) => [x.shot_id, x]));
    prod.contFindings = r.findings || []; prod.continuityLoaded = true; bus.emit('prod:continuity');
  } catch (e) { quiet('continuity')(e); }
}
export async function loadStatus() {
  if (!state.slug) return;
  const ok = mine('status');
  try { const s = await api.productionStatus(state.slug); if (!ok()) return; prod.status = s; bus.emit('prod:status'); } catch (e) { quiet('status')(e); }
}
export async function loadStyleOverrides() { /* overrides are read per shot (GET /shots/:id/style) */ }
/** why prompts are stale (cached for a few seconds; the endpoint is read-only with persist=false) */
export async function staleReasons(force = false) {
  if (!force && prod.staleAt && Date.now() - prod.staleAt < 4000) return prod.staleReasons;
  try {
    const r = await api.checkStale(state.slug, false);
    prod.staleReasons = new Map((r.prompts || []).map((p) => [p.id, p.reasons || []])); prod.staleAt = Date.now();
  } catch (e) { quiet('stale')(e); }
  return prod.staleReasons;
}
export function loadAll() {
  api.health().then((h) => { prod.root = h.projects_root; }).catch(() => {});
  loadStyles(); loadProfiles(); loadPrompts(); loadTakes(); loadContinuity(); loadStatus();
}
function reset() {
  Object.assign(prod, { styles: [], activeStyle: null, stylesLoaded: false, profiles: [], profileDefaults: {}, profilesLoaded: false, status: null, prompts: [], byTarget: new Map(), promptsLoaded: false, takes: [], takesByShot: new Map(), takesLoaded: false, continuity: null, contByShot: new Map(), contFindings: [], continuityLoaded: false, staleReasons: new Map(), staleAt: 0 });
  for (const k of ['prod:styles', 'prod:profiles', 'prod:prompts', 'prod:takes', 'prod:continuity', 'prod:status']) bus.emit(k);
}
bus.on('project', (e) => {
  if (e.kind === 'closed' || e.kind === 'loading') reset();
  if (e.kind === 'loaded' && state.slug) loadAll();
});

// ---------------------------------------------------------------- jobs: start, wait for the SSE end event, read the stage output
const waiters = new Map();
const finishedJobs = new Map();
/** Resolves with { job, output, run } when the job ends (SSE, with a polling fallback). `stage` selects which stage-run output to read. */
export async function runJob(start, stage) {
  const r = await start();
  const job = r.job;
  const done = await new Promise((resolve) => {
    if (finishedJobs.has(job.id)) return resolve(finishedJobs.get(job.id));
    waiters.set(job.id, resolve);
    const poll = setInterval(async () => {
      if (!waiters.has(job.id)) return clearInterval(poll);
      if (state.sse === 'open') return;
      try { const s = await api.status(state.slug); const j = (s.history || []).find((x) => x.id === job.id); if (j && j.status !== 'running') { clearInterval(poll); waiters.delete(job.id); resolve(j); } } catch { /* retry */ }
    }, 2500);
  });
  let output = null, run = null;
  if (stage) { try { run = (await api.stageRuns(state.slug, { stage, limit: 1 })).runs[0] || null; output = run?.output || null; } catch { /* output is optional */ } }
  return { job: done, output, run };
}
/** Raw error text from a failed job (job.error or the first failed stage result). */
export const jobError = (job) => job?.error || job?.results?.find?.((x) => x.error)?.error || null;
onServerEvent((type, msg) => {
  const d = msg.data || {};
  switch (type) {
    case 'job.finished': case 'job.failed': case 'job.cancelled':
      finishedJobs.set(d.id, d); if (finishedJobs.size > 50) finishedJobs.delete(finishedJobs.keys().next().value);
      if (waiters.has(d.id)) { waiters.get(d.id)(d); waiters.delete(d.id); }
      soon('status', loadStatus, 300);
      break;
    case 'prompts.updated': soon('prompts', loadPrompts, 250); soon('status', loadStatus, 500); soon('cont2', loadContinuity, 800); break;
    case 'prompts.stale': prod.staleAt = 0; soon('prompts', loadPrompts, 250); soon('status', loadStatus, 500); bus.emit('prod:stale', d); break;
    case 'prompts.components': bus.emit('prod:components', d); break;
    case 'style.changed': soon('styles', loadStyles, 150); soon('prompts', loadPrompts, 400); bus.emit('prod:style', d); break;
    case 'profiles.changed': soon('profiles', loadProfiles, 150); break;
    case 'canon.changed': bus.emit('prod:canon', d); soon('prompts', loadPrompts, 500); break;
    case 'media.changed': soon('takes', loadTakes, 200); soon('status', loadStatus, 400); bus.emit('prod:media', d); break;
    case 'config.changed': soon('profiles', loadProfiles, 300); soon('styles', loadStyles, 300); break;
    case 'assets.changed': case 'analysis.updated': case 'scenes.changed': soon('cont', loadContinuity, 1500); break;
    case 'shots.changed': soon('cont', loadContinuity, 1500); soon('takes', loadTakes, 1000); break;
    default: break;
  }
});

/** Run an API call and toast the backend's error message; returns the result or null. */
export async function tryApi(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg, 'success'); return r; } catch (e) { toast(e.message, 'error', { timeout: 9000 }); return null; }
}

/** Generate prompts (free, deterministic) with a toast summary. body: POST /prompts/generate fields. Resolves the stage output or null. */
export async function generatePrompts(body = {}) {
  try {
    const { job, output } = await runJob(() => api.promptsGenerate(state.slug, body), 'prompts_generate');
    if (job.status !== 'finished') { toast(`Prompt generation: ${jobError(job) || job.status}`, 'error', { timeout: 9000 }); return null; }
    toast(output?.message ? `Prompts: ${output.message}` : 'Prompts generated', output?.needs_review ? 'warn' : 'success', { timeout: 7000 });
    await loadPrompts(); loadStatus();
    return output;
  } catch (e) { toast(e.message, 'error', { timeout: 9000 }); return null; }
}
