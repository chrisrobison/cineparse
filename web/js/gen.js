// Phase 4 data layer: OpenArt generation state (status, balance, jobs, ledger, catalog, profiles), SSE hooks and shared render helpers.
// Everything comes from the API. Credits are ALWAYS shown with the unit "credits" (never a currency symbol), and an estimate is never confused with an actual.
// Topics: gen:status gen:jobs gen:credits gen:models gen:cap (cap hit) val:updated asm:event series:imported
import { api } from './api.js';
import { state, bus, toast, onServerEvent, prefs } from './store.js';
import { esc } from './util/dom.js';
import { ago } from './util/time.js';

export const gen = {
  status: null, statusErr: null, statusLoaded: false,
  jobs: new Map(), jobsLoaded: false, counts: {}, total: 0, cap: null,
  ledger: [], by_status: [], ledgerNote: '', ledgerLoaded: false,
  models: null, defaults: {}, profiles: [], profilesLoaded: false,
  balance: null,            // { value, at (ms), plan, parallel, from: 'live'|'event'|'ledger'|'estimate' }
  capHit: null,
};
export const ACTIVE = new Set(['confirmed', 'submitted', 'running', 'unknown']);
export const SPENT = new Set(['submitted', 'running', 'succeeded', 'unknown']);
export const HIDDEN_BY_DEFAULT = new Set(['draft', 'estimated']);   // estimate rows that were never confirmed: nothing was spent
export const STATUS_CHIP = { draft: 'chip', estimated: 'chip', confirmed: 'chip-run', submitted: 'chip-run', running: 'chip-run', succeeded: 'chip-ok', failed: 'chip-fail', cancelled: 'chip-warn', unknown: 'chip-warn' };
export const STATUS_HELP = {
  estimated: 'Priced but never confirmed: nothing was spent', confirmed: 'Confirmed; waiting for a free slot (or blocked, see the message)', submitted: 'Sent to OpenArt; credits are charged',
  running: 'OpenArt is generating', succeeded: 'Finished; takes were imported', failed: 'Failed; see the error text', cancelled: 'Cancelled before it was sent: nothing was spent',
  unknown: 'The outcome of the submit is not known; it may have been charged. Reconcile to look it up.',
};

/** credits with unit, never a currency symbol */
export const crn = (n) => (n == null || Number.isNaN(Number(n)) ? '-' : Number(n).toLocaleString());
export const CR = (n) => (n == null ? '-' : `${crn(n)} credits`);
export const SPEND = '<span class="spend-mark" title="This control can spend real OpenArt credits (only after an estimate and an explicit confirmation)">spends credits</span>';
export const FREE = '<span class="free-mark" title="Free: no credits are spent">free</span>';
export const statusChip = (j) => `<span class="chip ${STATUS_CHIP[j.status] || ''}" title="${esc(STATUS_HELP[j.status] || '')}">${esc(j.status)}${j.blocked ? ` · blocked: ${esc(j.blocked)}` : ''}</span>`;
export const driftBadge = (d) => (d ? `<span class="chip chip-warn drift-badge" title="${esc(driftText(d))}">drift</span>` : '');
export function driftText(d) {
  if (!d) return '';
  const out = [];
  if (d.prompt) out.push(`prompt sent: ${d.prompt.sent}\nprompt OpenArt recorded: ${d.prompt.recorded}`);
  for (const k of ['aspect', 'resolution']) if (d[k]) out.push(`${k}: sent ${JSON.stringify(d[k].sent)}, recorded ${JSON.stringify(d[k].recorded)}`);
  if (d.references) out.push(`references: sent ${JSON.stringify(d.references.sent)}, recorded ${JSON.stringify(d.references.recorded)}`);
  for (const [k, v] of Object.entries(d.params || {})) out.push(`${k}: sent ${JSON.stringify(v.sent)}, recorded ${JSON.stringify(v.recorded)}`);
  return out.join('\n') || 'OpenArt recorded something different from what the app sent';
}
export const jobsOfShot = (id) => [...gen.jobs.values()].filter((j) => j.shot_id === id).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
export const activeJobs = () => [...gen.jobs.values()].filter((j) => ACTIVE.has(j.status));
/** timeline/strip state of a shot's newest relevant job: queued | running | failed | null (succeeded jobs are takes) */
export function shotJobState(shotId) {
  let best = null;
  for (const j of gen.jobs.values()) {
    if (j.shot_id !== shotId) continue;
    const k = j.status === 'confirmed' ? 'queued' : j.status === 'submitted' || j.status === 'running' ? 'running' : j.status === 'unknown' ? 'unknown' : j.status === 'failed' ? 'failed' : null;
    if (!k) continue;
    const rank = { running: 4, queued: 3, unknown: 2, failed: 1 }[k];
    if (!best || rank > best.rank) best = { state: k, rank, job: j };
  }
  return best;
}
const soon = (() => { const t = {}; return (k, fn, ms = 200) => { clearTimeout(t[k]); t[k] = setTimeout(fn, ms); }; })();
const guards = {};
const mine = (key) => { const slug = state.slug, n = (guards[key] = (guards[key] || 0) + 1); return () => slug === state.slug && n === guards[key]; };

// ---------------------------------------------------------------- loaders
export async function loadGenStatus(live = false) {
  if (!state.slug) return;
  const ok = mine(live ? 'statusLive' : 'status');
  try {
    const s = await api.openartStatus(state.slug, live); if (!ok()) return;
    if (!live && gen.status?.account) { s.account = gen.status.account; s.plan = s.plan || gen.status.plan; }   // a cheap refresh must not erase the last live reading
    gen.status = s; gen.statusErr = null; gen.statusLoaded = true; gen.cap = s.credits || gen.cap;
    if (s.account?.credits != null) setBalance(s.account.credits, 'live', s.plan?.plan?.name || s.account.plan, s.plan?.parallel);
  } catch (e) { gen.statusErr = e.message; gen.statusLoaded = true; }
  bus.emit('gen:status'); bus.emit('gen:credits');
}
export async function loadJobs() {
  if (!state.slug) return;
  const ok = mine('jobs');
  try {
    const r = await api.genJobs(state.slug, { limit: 5000 }); if (!ok()) return;
    gen.jobs = new Map(r.jobs.map((j) => [j.id, j])); gen.counts = r.counts || {}; gen.total = r.total; gen.cap = r.credits || gen.cap; gen.jobsLoaded = true;
    bus.emit('gen:jobs'); bus.emit('gen:credits');
  } catch (e) { console.warn('[gen] jobs:', e.message); }
}
export async function loadLedger() {
  if (!state.slug) return;
  const ok = mine('ledger');
  try {
    const r = await api.genCredits(state.slug); if (!ok()) return;
    gen.ledger = r.ledger || []; gen.by_status = r.by_status || []; gen.cap = r.cap || gen.cap; gen.ledgerNote = r.note || ''; gen.ledgerLoaded = true;
    const last = [...gen.ledger].reverse().find((l) => l.balance_after != null);
    if (last && (!gen.balance || Date.parse(last.ts) > gen.balance.at)) setBalance(last.balance_after, 'ledger', gen.balance?.plan, gen.balance?.parallel, Date.parse(last.ts));
    bus.emit('gen:credits');
  } catch (e) { console.warn('[gen] ledger:', e.message); }
}
export async function loadModels(refresh = false) {
  if (!state.slug) return;
  const ok = mine('models');
  try {
    const r = await api.openartModels(state.slug, refresh ? { refresh: 1 } : {}); if (!ok()) return;
    gen.models = r; gen.defaults = r.defaults || {};
    if (r.balance != null && refresh) setBalance(r.balance, 'live', gen.balance?.plan, gen.balance?.parallel);
  } catch (e) { if (refresh) throw e; console.warn('[gen] models:', e.message); }
  bus.emit('gen:models');
}
export async function loadProfiles() {
  if (!state.slug) return;
  const ok = mine('profiles');
  try { const r = await api.openartProfiles(state.slug); if (!ok()) return; gen.profiles = r.profiles; gen.profilesLoaded = true; } catch (e) { console.warn('[gen] profiles:', e.message); }
  bus.emit('gen:models');
}
/** Free: fetches the model catalog + default model forms from OpenArt (read-only) and rebuilds the profiles. */
export async function refreshCatalog(body) {
  const r = await api.openartRefresh(state.slug, body || { forms: 'defaults' });
  if (r.balance != null) setBalance(r.balance, 'live', gen.balance?.plan, gen.balance?.parallel);
  await Promise.all([loadModels(), loadProfiles()]);
  return r;
}
/** Reads the live balance from OpenArt (one claude call; the app never polls this in the background). */
export async function refreshBalance() {
  const r = await api.openartBalance(state.slug);
  gen.cap = r.credits || gen.cap;
  setBalance(r.balance, 'live', r.plan, r.parallel);
  return r;
}
export function setBalance(value, from, plan, parallel, at = Date.now()) {
  if (value == null) return;
  gen.balance = { value, at, from, plan: plan ?? gen.balance?.plan ?? null, parallel: parallel ?? gen.balance?.parallel ?? null };
  const all = { ...(prefs.get('genBalance') || {}) }; all[state.slug] = { value, at, from }; prefs.set('genBalance', all);
  bus.emit('gen:credits');
}
export const profileOf = (model, mode) => gen.profiles.find((p) => p.id === `openart:${model}:${mode}`) || null;
export const modelModes = (media) => (gen.models?.models || []).flatMap((m) => m.modes.filter((x) => !media || x.media === media).map((x) => ({ id: m.id, name: m.name, ...x })));
export const mediaOfKind = (kind) => (['image_to_video', 'text_to_video', 'camera_movement', 'character_performance'].includes(kind) ? 'video' : 'image');
export const balanceAsOf = () => (gen.balance ? `${crn(gen.balance.value)} credits as of ${new Date(gen.balance.at).toLocaleTimeString()} (${gen.balance.from})` : 'balance not read yet');

function reset() {
  Object.assign(gen, { status: null, statusErr: null, statusLoaded: false, jobs: new Map(), jobsLoaded: false, counts: {}, total: 0, cap: null, ledger: [], by_status: [], ledgerLoaded: false, models: null, profiles: [], profilesLoaded: false, balance: null, capHit: null, checkedAt: 0, connErr: null, oaProjects: null, oaFolders: null });
  for (const k of ['gen:status', 'gen:jobs', 'gen:credits', 'gen:models']) bus.emit(k);
}
bus.on('project', (e) => {
  if (e.kind === 'closed' || e.kind === 'loading') reset();
  if (e.kind === 'loaded' && state.slug) {
    const c = (prefs.get('genBalance') || {})[state.slug]; if (c) gen.balance = { value: c.value, at: c.at, from: `cached ${c.from}`, plan: null, parallel: null };
    loadGenStatus(false); loadJobs(); loadLedger(); loadModels(); loadProfiles();
  }
});

// ---------------------------------------------------------------- SSE
function upsert(job) {
  if (!job?.id) return;
  gen.jobs.set(job.id, { ...(gen.jobs.get(job.id) || {}), ...job });
  const c = {}; for (const j of gen.jobs.values()) c[j.status] = (c[j.status] || 0) + 1; gen.counts = c; gen.total = gen.jobs.size;
  soon('gen:jobs', () => bus.emit('gen:jobs'), 120);
}
onServerEvent((type, msg) => {
  const d = msg.data || {};
  if (d.source !== 'generation' && !['validation.updated', 'assembly.started', 'assembly.finished', 'assembly.failed', 'series.imported'].includes(type)) return;
  switch (type) {
    case 'job.confirmed': case 'job.submitted': case 'job.progress': case 'job.unknown': case 'job.blocked': upsert(d.job); soon('gen:ledger', loadLedger, 800); break;
    case 'job.succeeded': upsert(d.job); soon('gen:ledger', loadLedger, 600); toast(`Generation finished${d.job?.shot_id ? ` for ${d.job.shot_id}` : ''}: ${d.job?.take_ids?.length || 0} take(s) imported`, 'success', { timeout: 5000 }); break;
    case 'job.failed': upsert(d.job); soon('gen:ledger', loadLedger, 600); toast(`Generation failed${d.job?.shot_id ? ` for ${d.job.shot_id}` : ''}: ${d.job?.error || 'unknown error'}`, 'error', { timeout: 10000 }); break;
    case 'job.cancelled': upsert(d.job); break;
    case 'job.drift': { const j = gen.jobs.get(d.job_id); if (j) upsert({ ...j, drift: d.drift }); toast('OpenArt recorded a different prompt or parameters than the app sent (see the drift badge)', 'warn', { timeout: 9000 }); break; }
    case 'credits.updated':
      gen.cap = { ...(gen.cap || {}), committed: d.committed, project_cap: d.project_cap, global_cap: d.global_cap, remaining: d.remaining };
      if (d.balance != null) setBalance(d.balance, 'event'); else bus.emit('gen:credits');
      soon('gen:ledger', loadLedger, 800); break;
    case 'credits.warning': toast(`Credit cap warning: ${Math.round(d.fraction * 100)}% of the project cap (${CR(d.project_cap)}) is committed`, 'warn', { timeout: 10000 }); break;
    case 'cap.hit': gen.capHit = { cap: d.cap, blocked_jobs: d.blocked_jobs || [], at: Date.now() }; bus.emit('gen:cap', gen.capHit); soon('gen:jobs', loadJobs, 300); toast(`Credit cap reached: ${(d.blocked_jobs || []).length} confirmed job(s) are waiting. Raise the cap in the Generation console, then Resume.`, 'warn', { timeout: 12000 }); break;
    case 'validation.updated': bus.emit('val:updated', d); break;
    case 'assembly.started': case 'assembly.finished': case 'assembly.failed': bus.emit('asm:event', { type, ...d }); break;
    case 'series.imported': bus.emit('series:imported', d); break;
    default: break;
  }
});
// SSE fallback poll: only while something is active and the stream is down (the backend caches OpenArt polls itself)
setInterval(() => { if (state.slug && state.sse !== 'open' && activeJobs().length) loadJobs(); }, 4000);

// ---------------------------------------------------------------- errors: the backend's message verbatim + what to do next
export function gateAdvice(e) {
  const c = e?.code, d = e?.details || {};
  switch (c) {
    case 'ESTIMATE_EXPIRED': return 'The estimate expired before it was confirmed. Estimate again to get a fresh price.';
    case 'ESTIMATE_USED': return 'This estimate was already confirmed once (estimates are single-use). Nothing more was charged. Check the jobs list.';
    case 'ESTIMATE_STALE': case 'ESTIMATE_UNKNOWN': return 'The estimate is no longer valid (the prompt or a price changed). Estimate again.';
    case 'ESTIMATE_REQUIRED': return 'An estimate is required before generating. Estimate first.';
    case 'PRICE_CHANGED': return `The price changed since the estimate${d.changed?.length ? ': ' + d.changed.map((x) => `${x.job} ${x.was} to ${x.now} credits`).join('; ') : ''}. Nothing was charged. Estimate again and review the new total.`;
    case 'INSUFFICIENT_CREDITS': return `Your OpenArt balance is too low${d.needed != null ? ` (needs ${crn(d.needed)} credits, balance ${crn(d.balance)} credits)` : ''}. Add credits on OpenArt, pick a cheaper model or fewer variants, then estimate again.`;
    case 'CREDIT_CAP': return `This would exceed the credit cap${d.cap ? ` (${JSON.stringify(d.cap)})` : ''}. Raise the cap in the Generation console settings, or generate fewer items, then estimate again.`;
    case 'OPENART_UNAVAILABLE': return 'The OpenArt connector is not connected. Run `claude` in a terminal and connect the OpenArt connector, then try again.';
    case 'PROVIDER_NOT_INSTALLED': return 'The `claude` CLI was not found. Install Claude Code or set generation.claude_command in the Generation console settings.';
    case 'PROVIDER_AUTH': return 'The claude CLI is not logged in. Run `claude` in a terminal and sign in.';
    case 'PROVIDER_RATE_LIMITED': return 'Claude usage limit reached. Wait for the limit to reset, then try again. Confirmed jobs stay queued.';
    case 'BUSY': return 'Another job is running in this project. Wait for it to finish (or cancel it from the Overview page), then try again.';
    default: return '';
  }
}
export const connectorHint = '<span class="mono">claude</span> then connect the OpenArt connector';
export const ageTxt = (iso) => (iso ? ago(iso) : '');
