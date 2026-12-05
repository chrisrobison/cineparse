// Phase 2 data layer: scenes, asset catalog, analysis summaries, dialogue, AI settings and run/cost tracking.
// Everything here is fetched from the API; nothing is synthesised. Topics: sem:scenes sem:assets sem:analysis sem:dialogue sem:ai sem:proposals sem:links sem:run sem:locations
import { api } from './api.js';
import { state, bus, toast, onServerEvent } from './store.js';
import { tv, tb, known } from './util/fmt.js';

export const sem = {
  ai: null, providers: null, providerCaps: [], globalLimits: null,
  scenes: [], unassigned: 0, sceneOf: new Map(), sceneById: new Map(), sequences: [], scenesLoaded: false,
  assets: [], assetById: new Map(), aliases: {}, assetsLoaded: false, proposals: [],
  /** assetId -> active links (from asset detail); shotAssets: shotId -> [{asset, link}] */
  links: new Map(), shotAssets: new Map(), linksLoaded: false,
  lines: [], linesLoaded: false, speakers: [],
  an: new Map(), anLoaded: false,
  run: null, capHit: null, lastSkipped: new Map(),
  focusScene: null,
};

const guard = {};
const mine = (key) => { const slug = state.slug; const n = (guard[key] = (guard[key] || 0) + 1); return () => slug === state.slug && n === guard[key]; };
const quiet = (what) => (e) => { if (state.slug) console.warn(`[sem] ${what}:`, e.message); };
const soon = (() => { const t = {}; return (key, fn, ms = 150) => { clearTimeout(t[key]); t[key] = setTimeout(fn, ms); }; })();

// ---------------------------------------------------------------- resolve helpers
/** Follow merged-asset aliases to the surviving id. */
export function resolveAsset(id) { let n = 0; while (id && sem.aliases[id] && n++ < 10) id = sem.aliases[id]; return id; }
export const assetOf = (id) => sem.assetById.get(resolveAsset(id)) || null;
export const sceneOfShot = (shotId) => sem.sceneOf.get(shotId) || null;
export const assetCount = (types) => sem.assets.filter((a) => types.includes(a.type) && a.status !== 'rejected').length;

// ---------------------------------------------------------------- analysis summaries
export function summarize(v) {
  if (!v?.exists) return { exists: false };
  const a = v.analysis || {};
  const chars = (a.characters || []).map((c) => ({ label: tv(c.label), id: c.character_id || null, basis: tb(c.label) })).filter((c) => c.label && c.label !== 'unknown');
  return {
    exists: true, status: v.status, error: v.error, needs_review: !!v.needs_review, user_edited: !!v.user_edited,
    loc: known(a.location?.label), locId: a.location?.candidate_id || null, ie: known(a.location?.interior_exterior),
    chars, framing: known(a.camera?.framing), angle: known(a.camera?.angle), movement: known(a.camera?.movement),
    light: known(a.lighting?.type), tod: known(a.time_of_day), desc: known(a.description), conf: a.confidence ?? null,
  };
}
export const analysisOf = (shotId) => sem.an.get(shotId) || { exists: false };

let anTimer = 0; const anQueue = new Set();
export async function loadAnalyses() {
  const ok = mine('an');
  try {
    const r = await api.analyses(state.slug);
    if (!ok()) return;
    sem.an = new Map(r.analyses.map((v) => [v.shot_id, summarize(v)]));
    sem.anLoaded = true; bus.emit('sem:analysis');
  } catch (e) { quiet('analyses')(e); }
}
function queueAnalysis(id) {
  if (id) anQueue.add(id);
  clearTimeout(anTimer);
  anTimer = setTimeout(async () => {
    const ids = [...anQueue]; anQueue.clear();
    if (!state.slug) return;
    if (ids.length > 25 || !ids.length) return loadAnalyses();
    const ok = mine('an1');
    try {
      const views = await Promise.all(ids.map((i) => api.analysis(state.slug, i)));
      if (!ok()) return;
      views.forEach((v) => sem.an.set(v.shot_id, summarize(v)));
      bus.emit('sem:analysis', { ids });
    } catch (e) { quiet('analysis')(e); }
  }, 250);
}

// ---------------------------------------------------------------- scenes
export async function loadScenes() {
  const ok = mine('scenes');
  try {
    const [r, sq] = await Promise.all([api.scenes(state.slug), api.sequences(state.slug)]);
    if (!ok()) return;
    sem.scenes = r.scenes; sem.unassigned = r.unassigned_shots ?? 0; sem.sequences = sq.sequences;
    sem.sceneById = new Map(r.scenes.map((s) => [s.id, s]));
    sem.sceneOf = new Map();
    for (const s of r.scenes) for (const id of s.shot_ids || []) sem.sceneOf.set(id, s);
    sem.scenesLoaded = true; bus.emit('sem:scenes');
  } catch (e) { quiet('scenes')(e); }
}

// ---------------------------------------------------------------- catalog
export async function loadAssets() {
  const ok = mine('assets');
  try {
    const [r, al] = await Promise.all([api.assets(state.slug), api.aliases(state.slug)]);
    if (!ok()) return;
    sem.assets = r.assets; sem.assetById = new Map(r.assets.map((a) => [a.id, a])); sem.aliases = al.aliases || {};
    sem.assetsLoaded = true; bus.emit('sem:assets');
    soon('links', loadLinks, 500);
  } catch (e) { quiet('assets')(e); }
}
export async function loadProposals() {
  const ok = mine('props');
  try { const r = await api.proposals(state.slug); if (!ok()) return; sem.proposals = r.proposals; bus.emit('sem:proposals'); } catch (e) { quiet('proposals')(e); }
}
/** Active links of every non-rejected asset that appears in at least one shot (bounded concurrency). */
export async function loadLinks() {
  const ok = mine('links');
  const list = sem.assets.filter((a) => a.status !== 'rejected' && !a.merged_into && (a.stats?.shots || 0) > 0);
  const links = new Map();
  let i = 0;
  const worker = async () => {
    while (i < list.length && ok()) {
      const a = list[i++];
      try { const r = await api.asset(state.slug, a.id); links.set(a.id, (r.asset.links || []).filter((l) => l.state !== 'unlinked')); } catch { /* asset vanished */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, list.length) }, worker));
  if (!ok()) return;
  sem.links = links; sem.shotAssets = new Map();
  for (const [aid, ls] of links) {
    const asset = sem.assetById.get(aid); if (!asset) continue;
    for (const l of ls) { if (!sem.shotAssets.has(l.shot_id)) sem.shotAssets.set(l.shot_id, []); sem.shotAssets.get(l.shot_id).push({ asset, link: l }); }
  }
  sem.linksLoaded = true; bus.emit('sem:links');
}

// ---------------------------------------------------------------- dialogue
export async function loadDialogue() {
  const ok = mine('dlg');
  try {
    let lines = [], off = 0, total = 0;
    do { const r = await api.dialogue(state.slug, { offset: off }); lines = lines.concat(r.lines); total = r.total; off += r.lines.length; if (!r.lines.length) break; } while (off < total && ok());
    const sp = await api.speakers(state.slug);
    if (!ok()) return;
    sem.lines = lines.filter((l) => l.kind !== 'deleted'); sem.speakers = sp.speakers; sem.linesLoaded = true; bus.emit('sem:dialogue');
  } catch (e) { quiet('dialogue')(e); }
}
/** Index of the first line whose end is after t (lines are time ordered). */
export function lineIndexAt(t) {
  const a = sem.lines; let lo = 0, hi = a.length - 1, ans = a.length;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m].end > t) { ans = m; hi = m - 1; } else lo = m + 1; }
  return ans;
}
export function lineAt(t) { const i = lineIndexAt(t); const l = sem.lines[i]; return l && l.start <= t + 1e-3 ? l : null; }
export const linesOverlapping = (a, b) => sem.lines.filter((l) => l.start < b && l.end > a);

// ---------------------------------------------------------------- AI settings / spend
export async function loadAi() {
  const ok = mine('ai');
  try {
    const [ai, pv] = await Promise.all([api.ai(state.slug), api.providers()]);
    if (!ok()) return;
    sem.ai = ai; sem.providers = pv.providers; sem.providerCaps = pv.capabilities || []; sem.globalLimits = pv.global_limits; sem.configDir = pv.config_dir;
    bus.emit('sem:ai');
  } catch (e) { quiet('ai')(e); }
}
/** providers are user level: refresh without a project too (AI page) */
export async function loadProvidersOnly() {
  const pv = await api.providers();
  sem.providers = pv.providers; sem.providerCaps = pv.capabilities || []; sem.globalLimits = pv.global_limits; sem.configDir = pv.config_dir;
  bus.emit('sem:ai');
}
export const resolvedFor = (cap) => sem.ai?.resolved?.find((r) => r.capability === cap) || null;
export const configured = (cap) => !!resolvedFor(cap)?.configured;

export function loadAll() {
  loadAi(); loadScenes(); loadAssets(); loadProposals(); loadDialogue(); loadAnalyses();
}
function reset() {
  Object.assign(sem, { ai: null, scenes: [], unassigned: 0, sceneOf: new Map(), sceneById: new Map(), sequences: [], scenesLoaded: false, assets: [], assetById: new Map(), aliases: {}, assetsLoaded: false, proposals: [], links: new Map(), shotAssets: new Map(), linksLoaded: false, lines: [], linesLoaded: false, speakers: [], an: new Map(), anLoaded: false, run: null, capHit: null, lastSkipped: new Map(), focusScene: null });
  for (const k of ['sem:scenes', 'sem:assets', 'sem:analysis', 'sem:dialogue', 'sem:ai', 'sem:proposals', 'sem:links', 'sem:run']) bus.emit(k);
}
bus.on('project', (e) => {
  if (e.kind === 'closed' || e.kind === 'loading') reset();
  if (e.kind === 'loaded' && state.slug) loadAll();
});
export function setFocusScene(id) { sem.focusScene = id; bus.emit('sem:focus'); }

// ---------------------------------------------------------------- live events
const freshRun = () => ({ calls: 0, sub_calls: 0, sub_tokens: 0, usd: 0, unpriced: 0, errors: 0, tokens_in: 0, tokens_out: 0, byStage: {}, project_total: null, project_month: null });
onServerEvent((type, msg) => {
  const d = msg.data || {};
  switch (type) {
    case 'job.started': sem.run = freshRun(); sem.capHit = null; bus.emit('sem:run'); break;
    case 'cost.updated': {
      const r = (sem.run ??= freshRun());
      r.calls++; if (d.status !== 'ok') r.errors++;
      if (d.billing_mode === 'subscription') { r.sub_calls++; r.sub_tokens += (d.tokens_in || 0) + (d.tokens_out || 0); }
      else if (d.cost_usd == null && d.status === 'ok') r.unpriced++; else r.usd += d.cost_usd || 0;
      r.tokens_in += d.tokens_in || 0; r.tokens_out += d.tokens_out || 0;
      const s = (r.byStage[d.stage] ??= { calls: 0, usd: 0, unpriced: 0 }); s.calls++; if (d.cost_usd == null) s.unpriced++; else s.usd += d.cost_usd;
      r.project_total = d.project_total_usd; r.project_month = d.project_month_usd; r.global_total = d.global_total_usd;
      bus.emit('sem:run');
      soon('spend', () => state.slug && api.spend(state.slug).then((sp) => { if (sem.ai) { sem.ai.spend = sp; bus.emit('sem:ai'); } }).catch(() => {}), 1200);
      break;
    }
    case 'spend.cap_hit': sem.capHit = { ...d, at: Date.now() }; bus.emit('sem:run'); toast(d.metric ? `Subscription ${d.metric} cap reached (${d.scope}: ${d.spent} of ${d.limit}). The stage stopped; raise the cap and resume.` : `Spending cap reached (${d.scope} ${d.period}, limit $${d.limit}). The stage stopped; raise the limit and resume.`, 'warn', { timeout: 10000 }); break;
    case 'stage.rate_limited': toast(`Paused: ${d.message || 'the provider reported a usage/rate limit'}. Finished shots are saved; wait for the limit to reset, then resume.`, 'warn', { timeout: 15000 }); bus.emit('sem:run'); break;
    case 'stage.skipped': sem.lastSkipped.set(d.stage, d); bus.emit('sem:run'); break;
    case 'job.finished': case 'job.failed': case 'job.cancelled': soon('ai', loadAi, 300); break;
    case 'analysis.updated': queueAnalysis(d.shot_id); break;
    case 'assets.changed': soon('assets', () => { loadAssets(); }, 200); break;
    case 'catalog.proposals': soon('proposals', loadProposals, 200); break;
    case 'locations.updated': bus.emit('sem:locations', d); break;
    case 'scenes.changed': soon('scenes', loadScenes, 200); break;
    case 'dialogue.changed': soon('dlg', loadDialogue, 250); break;
    case 'shots.changed': soon('scenes2', loadScenes, 400); soon('dlg2', loadDialogue, 600); break;
    case 'config.changed': soon('ai', loadAi, 200); break;
    default: break;
  }
});
