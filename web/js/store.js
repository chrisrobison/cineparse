// Shared application state, event bus, routing and data-loading actions.
import { api } from './api.js';
import { SseClient } from './sse.js';
import { prefs } from './util/prefs.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** Minimal pub/sub. Topics: route project shots selection time seek range job progress sse sheets exports ui toast player */
class Bus {
  constructor() { this.m = new Map(); }
  on(topic, fn) {
    if (!this.m.has(topic)) this.m.set(topic, new Set());
    this.m.get(topic).add(fn);
    return () => this.m.get(topic)?.delete(fn);
  }
  emit(topic, payload) { for (const fn of [...(this.m.get(topic) || [])]) { try { fn(payload); } catch (e) { console.error(`[bus:${topic}]`, e); } } }
}
export const bus = new Bus();

export const state = {
  route: { page: 'home', slug: null, shotId: null, entity: null, takeId: null, cmpMode: null },
  projects: [], projectsLoaded: false,
  slug: null, project: null, sources: [], config: null, caps: null,
  loadingProject: false,
  allShots: [], shots: [], byId: new Map(), sourceId: null,
  selected: null, multi: new Set(),
  time: 0, playing: false, range: null,
  job: { running: false, job: null, history: [] },
  stages: new Map(), runs: [], latestRuns: [],
  sse: 'idle', frameEpoch: 0, pending: new Map(), lastDiff: null,
};

export const toast = (message, kind = 'info', opts = {}) => bus.emit('toast', { message, kind, ...opts });

// ---------------------------------------------------------------- derived helpers
export const source = () => state.sources.find((s) => s.id === state.sourceId) || state.sources[0] || null;
export function duration() {
  const s = source();
  const last = state.shots.length ? state.shots[state.shots.length - 1].end : 0;
  return s?.end_time ?? s?.duration ?? last ?? 0;
}
export const fps = () => { const s = source(); return s?.fps_r || s?.fps_avg || 25; };
export const frameDur = () => 1 / fps();

/** Index of the shot containing t (binary search), or -1. */
export function shotIndexAt(t) {
  const a = state.shots; let lo = 0, hi = a.length - 1, ans = -1;
  const x = t + 1e-4;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m].start <= x) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
export const shotAt = (t) => { const i = shotIndexAt(t); return i >= 0 ? state.shots[i] : null; };
export const selectedShot = () => state.byId.get(state.selected) || null;
export const shotPos = (id) => state.shots.findIndex((s) => s.id === id);
export const thumbUrl = (shot) => (shot?.thumbnail_url ? `${shot.thumbnail_url}?v=${shot.revision}.${state.frameEpoch}` : null);
export const frameUrl = (u, shot) => (u ? `${u}?v=${shot.revision}.${state.frameEpoch}` : null);

// ---------------------------------------------------------------- routing (#/project/<slug>/<page>/<shot>)
export const PAGES = ['overview', 'shots', 'sheets', 'scenes', 'characters', 'locations', 'props', 'vehicles', 'dialogue', 'production', 'prompts', 'generated', 'styles', 'continuity', 'storyboard', 'profiles', 'generation', 'assembly', 'batch', 'ai', 'export'];
/** pages whose 4th hash segment is a shot id (the others use it for an entity / tab) */
export const SHOT_PAGES = new Set(['shots', 'production']);

export function parseHash(h = location.hash) {
  const parts = h.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  if (parts[0] === 'project' && parts[1]) {
    const page = PAGES.includes(parts[2]) ? parts[2] : 'overview';
    // 4th segment: a shot id on the shots page, an entity (scene / asset id, tab name) on the other pages
    // production: 5th segment = the selected take of the shot, 6th = compare mode (side | wipe), e.g. #/project/x/production/shot_0003/take_0007/wipe
    const prod = page === 'production' && parts[3];
    return { page, slug: parts[1], shotId: SHOT_PAGES.has(page) ? parts[3] || null : null, entity: SHOT_PAGES.has(page) ? null : parts[3] || null,
      takeId: prod ? parts[4] || null : null, cmpMode: prod && parts[4] && CMP_MODES.includes(parts[5]) ? parts[5] : null };
  }
  return { page: 'home', slug: null, shotId: null, entity: null, takeId: null, cmpMode: null };
}
export const CMP_MODES = ['side', 'wipe'];
export function buildHash({ page, slug, shotId, entity, takeId, cmpMode }) {
  if (!slug) return '#/';
  const tail = SHOT_PAGES.has(page) ? shotId : entity;
  const take = page === 'production' && shotId && takeId ? `/${encodeURIComponent(takeId)}${cmpMode && cmpMode !== 'side' ? '/' + cmpMode : ''}` : '';
  return `#/project/${encodeURIComponent(slug)}/${page}${tail ? '/' + encodeURIComponent(tail) : ''}${take}`;
}
/** record the take (and compare mode) of the Production page in the URL so a reload or a shared link restores it; replace=history entry */
export function setRouteTake(takeId, cmpMode = state.route.cmpMode) {
  if (state.route.page !== 'production') return;
  state.route = { ...state.route, takeId: takeId || null, cmpMode: takeId ? cmpMode : null };
  syncHash();
}
/** Navigate to an entity (scene id, asset id, tab) on a page; replace=true avoids a history entry. */
export function goEntity(page, entity, { replace = false } = {}) {
  const h = buildHash({ page, slug: state.slug, entity });
  if (location.hash === h) return;
  if (replace) { history.replaceState(null, '', h); applyRoute(); } else location.hash = h;
}
export function navigate(page, slug = state.slug, shotId = undefined) {
  const next = { page, slug, shotId: shotId === undefined ? (page === 'home' ? null : state.selected) : shotId, entity: null, takeId: page === 'production' && (shotId === undefined || shotId === state.selected) ? state.route.takeId : null, cmpMode: state.route.cmpMode };
  const h = buildHash(next);
  if (location.hash === h) applyRoute(); else location.hash = h;
}
function syncHash() {
  if (!state.slug) return;
  const h = buildHash({ page: state.route.page, slug: state.slug, shotId: state.selected, entity: state.route.entity, takeId: state.route.takeId, cmpMode: state.route.cmpMode });
  if (location.hash !== h) history.replaceState(null, '', h);
}

export async function applyRoute() {
  const r = parseHash();
  const slugChanged = r.slug !== state.slug;
  state.route = r;
  if (r.page === 'home' || !r.slug) { if (state.slug) closeProject(); bus.emit('route', r); loadProjects(); return; }
  if (slugChanged) { state.route = r; bus.emit('route', r); await openProject(r.slug, r.shotId); return; }
  if (r.shotId && r.shotId !== state.selected && state.byId.has(r.shotId)) selectShot(r.shotId, { origin: 'route' });
  else if (SHOT_PAGES.has(r.page) && !r.shotId && state.selected) syncHash();
  bus.emit('route', r);
}

// ---------------------------------------------------------------- loading
export async function loadProjects() {
  try { state.projects = (await api.projects()).projects; } catch (e) { toast(e.message, 'error'); }
  state.projectsLoaded = true;
  bus.emit('project', { kind: 'list' });
}

const sse = new SseClient({
  onStatus: (s) => { state.sse = s; bus.emit('sse', s); },
  onEvent: handleEvent,
});

export function closeProject() {
  sse.close();
  Object.assign(state, { slug: null, project: null, sources: [], config: null, allShots: [], shots: [], byId: new Map(), selected: null, multi: new Set(), time: 0, range: null, stages: new Map(), runs: [], job: { running: false, job: null, history: [] }, sse: 'idle', lastDiff: null });
  bus.emit('project', { kind: 'closed' }); bus.emit('shots'); bus.emit('selection');
}

export async function openProject(slug, shotId = null) {
  sse.close();
  Object.assign(state, { slug, loadingProject: true, project: null, allShots: [], shots: [], byId: new Map(), selected: null, multi: new Set(), time: 0, range: null, stages: new Map(), lastDiff: null });
  bus.emit('project', { kind: 'loading' });
  try {
    if (!state.caps) api.capabilities().then((c) => { state.caps = c; bus.emit('project', { kind: 'caps' }); }).catch(() => {});
    const v = await api.project(slug);
    applyProjectView(v);
    await refreshShots(true);
    refreshStatus();
    sse.connect(slug);
    if (shotId && state.byId.has(shotId)) selectShot(shotId, { origin: 'route' });
    else if (state.shots[0]) selectShot(state.shots[0].id, { origin: 'init' });
  } catch (e) {
    toast(e.message, 'error');
    state.slug = null;
    location.hash = '#/';
  } finally {
    state.loadingProject = false;
    bus.emit('project', { kind: 'loaded' });
  }
}

function applyProjectView(v) {
  state.project = v.project; state.sources = v.sources; state.config = v.config;
  if (v.job) applyJob(v.job);
  if (!state.sources.find((s) => s.id === state.sourceId)) state.sourceId = state.sources[0]?.id || null;
}
export async function refreshProject() {
  if (!state.slug) return;
  try { applyProjectView(await api.project(state.slug)); bus.emit('project', { kind: 'updated' }); } catch (e) { toast(e.message, 'error'); }
}
export function setSource(id) {
  state.sourceId = id; filterShots(); bus.emit('project', { kind: 'updated' }); bus.emit('shots');
}

function filterShots() {
  const all = state.allShots;
  state.shots = state.sources.length > 1 ? all.filter((s) => s.source_id === state.sourceId) : all;
  state.byId = new Map(all.map((s) => [s.id, s]));
}

let shotsReq = 0;
export async function refreshShots(initial = false) {
  if (!state.slug) return;
  const slug = state.slug, my = ++shotsReq;
  try {
    const r = await api.shots(slug);
    if (slug !== state.slug || my !== shotsReq) return;
    state.allShots = r.shots.slice().sort((a, b) => (a.source_id === b.source_id ? a.start - b.start : a.source_id < b.source_id ? -1 : 1));
    filterShots();
    if (!initial) {
      // keep selection valid after edits
      if (!state.byId.has(state.selected)) { const sh = shotAt(state.time) || state.shots[0]; state.selected = sh?.id ?? null; }
      state.multi = new Set([...state.multi].filter((id) => state.byId.has(id)));
      if (state.selected && !state.multi.size) state.multi.add(state.selected);
      bus.emit('selection');
    }
    bus.emit('shots');
  } catch (e) { toast(e.message, 'error'); }
}
let refreshTimer;
export const refreshShotsSoon = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => refreshShots(), 120); };

export async function refreshStatus() {
  if (!state.slug) return;
  try {
    const s = await api.status(state.slug);
    state.latestRuns = s.latest_runs || [];
    applyJob({ running: s.running, job: s.job, history: s.history });
    bus.emit('job');
  } catch (e) { /* transient */ }
}
function applyJob(j) { state.job = { running: !!j.running, job: j.job || null, history: j.history || [] }; syncPoll(); }

// poll as fallback when SSE is down during a job
let pollTimer;
function syncPoll() {
  const need = state.job.running && state.sse !== 'open';
  if (need && !pollTimer) pollTimer = setInterval(() => { refreshStatus(); if (!state.job.running) refreshShotsSoon(); }, 2000);
  if (!need && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}
bus.on('sse', syncPoll);

// ---------------------------------------------------------------- SSE events
const extHandlers = [];
/** Other modules (sem.js) hook SSE events here; the store stays free of Phase 2 knowledge. */
export const onServerEvent = (fn) => extHandlers.push(fn);
function handleEvent(type, msg) {
  const d = msg.data || {};
  for (const h of extHandlers) { try { h(type, msg); } catch (e) { console.error('[sse handler]', e); } }
  // generation events reuse job.failed / job.cancelled: they are NOT the app-level project job lifecycle
  if (d.source === 'generation' && type.startsWith('job.')) return;
  switch (type) {
    case 'hello':
      if (d.reconnected || msg.reconnected) { refreshShots(); refreshStatus(); refreshProject(); toast('Reconnected to server', 'success'); }
      return;
    case 'job.started': state.stages = new Map(); applyJob({ running: true, job: d, history: state.job.history }); bus.emit('job'); break;
    case 'job.finished': case 'job.failed': case 'job.cancelled':
      applyJob({ running: false, job: d, history: state.job.history });
      refreshStatus(); refreshProject(); refreshShotsSoon();
      if (type === 'job.failed') toast(`Job failed: ${d.error || d.kind}`, 'error');
      else if (type === 'job.cancelled') toast('Job cancelled', 'warn');
      else if (d.status === 'finished_with_errors') toast('Job finished with errors; see Overview for details', 'warn');
      else toast(`${d.kind} finished`, 'success');
      bus.emit('job');
      break;
    case 'stage.started': case 'stage.progress': case 'stage.finished': case 'stage.cached': case 'stage.failed': case 'stage.cancelled': {
      const key = `${d.stage}:${d.scope || ''}`;
      const cur = state.stages.get(key) || { stage: d.stage, scope: d.scope, progress: 0 };
      const next = { ...cur, run_id: d.run_id ?? cur.run_id };
      if (type === 'stage.started') Object.assign(next, { status: 'running', progress: 0, message: '', error: null, attempt: d.attempt });
      if (type === 'stage.progress') Object.assign(next, { status: 'running', progress: d.progress ?? cur.progress, message: d.message ?? cur.message });
      if (type === 'stage.finished') Object.assign(next, d.output?.partial ? { status: d.output.stopped === 'rate_limited' ? 'rate_limited' : 'partial', progress: 1, message: d.output.message || 'stopped before finishing (spending cap)' } : { status: 'succeeded', progress: 1 });
      if (type === 'stage.cached') Object.assign(next, { status: 'cached', progress: 1 });
      if (type === 'stage.failed') Object.assign(next, { status: d.will_retry ? 'retrying' : 'failed', error: d.error, attempt: d.attempt });
      if (type === 'stage.cancelled') Object.assign(next, { status: 'cancelled' });
      state.stages.set(key, next);
      bus.emit('progress', next);
      if (type !== 'stage.progress') bus.emit('runs');
      break;
    }
    case 'stage.skipped': {
      const key = `${d.stage}:${d.scope || ''}`;
      state.stages.set(key, { ...(state.stages.get(key) || { stage: d.stage, scope: d.scope }), run_id: d.run_id, status: 'skipped', progress: 1, message: d.reason || 'skipped', code: d.code });
      bus.emit('progress', state.stages.get(key)); bus.emit('runs');
      break;
    }
    case 'shots.changed':
      refreshShotsSoon();
      if (d.op === 'detect') { state.lastDiff = d; bus.emit('diff', d); }
      break;
    case 'shots.invalidated': refreshShotsSoon(); break;
    case 'frames.updated': state.frameEpoch++; refreshShotsSoon(); break;
    case 'sheets.updated': bus.emit('sheets'); break;
    case 'export.finished': bus.emit('exports', d); break;
    case 'config.changed': if (d.config) { state.config = d.config; bus.emit('project', { kind: 'config' }); } break;
    case 'source.added': refreshProject(); break;
    case 'project.deleted': if (d.slug === state.slug) { toast('Project was deleted', 'warn'); location.hash = '#/'; } break;
    default: break;
  }
}

// ---------------------------------------------------------------- selection + time
export function setTime(t, origin = 'ui') {
  t = clamp(t, 0, duration() || 0);
  state.time = t;
  const sh = shotAt(t);
  if (sh && sh.id !== state.selected) {
    state.selected = sh.id; state.multi = new Set([sh.id]);
    bus.emit('selection', { origin }); syncHash();
  }
  bus.emit('time', { t, origin });
}
/** Move the playhead; the player listens to `seek`. */
export function seek(t, origin = 'ui') {
  setTime(t, origin);
  bus.emit('seek', { t: state.time, origin });
}

/** mode: single (select + seek to start), toggle, range */
export function selectShot(id, { mode = 'single', origin = 'ui', seekTo = true } = {}) {
  const sh = state.byId.get(id);
  if (!sh) return;
  if (origin !== 'route' && id !== state.selected && state.route.takeId) state.route = { ...state.route, takeId: null, cmpMode: null };   // a take belongs to its shot
  if (mode === 'toggle') {
    if (state.multi.has(id) && state.multi.size > 1) state.multi.delete(id); else state.multi.add(id);
    state.selected = id;
  } else if (mode === 'range' && state.selected) {
    const a = shotPos(state.selected), b = shotPos(id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    state.multi = new Set(state.shots.slice(lo, hi + 1).map((s) => s.id));
    state.selected = id;
  } else {
    state.selected = id; state.multi = new Set([id]);
    if (seekTo) { state.time = sh.start; bus.emit('selection', { origin }); bus.emit('time', { t: sh.start, origin }); bus.emit('seek', { t: sh.start, origin }); syncHash(); return; }
  }
  bus.emit('selection', { origin }); syncHash();
}

export function setMulti(ids, origin = 'browser') {
  state.multi = new Set(ids);
  if (!state.multi.has(state.selected)) state.selected = [...state.multi][0] ?? null;
  bus.emit('selection', { origin }); syncHash();
}

export function selectByOffset(delta) {
  const i = shotPos(state.selected);
  const n = state.shots[clamp((i < 0 ? 0 : i) + delta, 0, state.shots.length - 1)];
  if (n) selectShot(n.id, { origin: 'key' });
}
export function setRange(r) {
  state.range = r && r.to - r.from > 1e-6 ? { from: Math.min(r.from, r.to), to: Math.max(r.from, r.to) } : null;
  bus.emit('range', state.range);
}
export function setPlaying(p) { state.playing = p; bus.emit('player', { playing: p }); }

window.addEventListener('hashchange', applyRoute);
export { prefs };
