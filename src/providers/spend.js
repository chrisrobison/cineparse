// Pricing, spend accounting and caps. Unknown price -> cost NULL (never invented). Caps are enforced before every call
// using the call's estimate; with a cap set and an unpriced model the call is refused (reason "price_unknown") unless allowed.
import { globalLimits, ledgerRows } from './store.js';
import { SpendCapError } from './errors.js';

export const monthKey = (d = new Date()) => d.toISOString().slice(0, 7);
const r6 = (n) => Math.round(n * 1e6) / 1e6;

export function priceFor(record, model) { return record?.prices?.[model] ?? record?.prices?.['*'] ?? null; }

/**
 * q = { inputTokens, outputTokens, images, audioSeconds } (null = unknown). Returns { cost: number|null, basis: string|null }.
 * A priced component whose quantity is unknown makes the whole cost unknown.
 */
export function computeCost(price, q = {}) {
  if (!price) return { cost: null, basis: null };
  let cost = 0; const basis = [];
  const need = (rate, qty, label, div = 1) => {
    if (rate == null || qty === undefined) return true;   // undefined = not applicable to this call; null = applicable but unknown
    if (qty === null) return false;
    cost += (qty / div) * rate; basis.push(label); return true;
  };
  if (!need(price.input_per_1m, q.inputTokens, 'input_tokens', 1e6)) return { cost: null, basis: null };
  if (!need(price.output_per_1m, q.outputTokens, 'output_tokens', 1e6)) return { cost: null, basis: null };
  if (!need(price.per_image, q.images, 'images')) return { cost: null, basis: null };
  if (!need(price.per_minute, q.audioSeconds, 'audio_minutes', 60)) return { cost: null, basis: null };
  if (price.per_call != null) { cost += price.per_call * (q.calls ?? 1); basis.push('calls'); }
  if (!basis.length) return { cost: null, basis: null };
  return { cost: r6(cost), basis: basis.join('+') };
}

export function limitsFor(project) {
  const l = project.config('ai').limits ?? {};
  return { project: { total_usd: l.total_usd ?? null, monthly_usd: l.monthly_usd ?? null, max_calls: l.max_calls ?? null, max_tokens: l.max_tokens ?? null }, global: { max_calls: null, max_tokens: null, ...globalLimits() } };
}

export function spendSummary(project, now = new Date()) {
  const mk = monthKey(now);
  const db = project.db;
  const tot = db.get(`SELECT COALESCE(SUM(cost),0) c, COUNT(*) n, SUM(CASE WHEN cost IS NULL AND status='ok' AND billing_mode IS NOT 'subscription' THEN 1 ELSE 0 END) unpriced,
    COALESCE(SUM(tokens_in),0) tin, COALESCE(SUM(tokens_out),0) tout FROM provider_calls`);
  const mon = db.get(`SELECT COALESCE(SUM(cost),0) c, COUNT(*) n FROM provider_calls WHERE created_at LIKE ?`, `${mk}%`);
  const by = db.all(`SELECT provider, model_id AS model, capability, COUNT(*) calls, COALESCE(SUM(tokens_in),0) tokens_in, COALESCE(SUM(tokens_out),0) tokens_out,
    SUM(cost) cost_usd, SUM(CASE WHEN status='ok' THEN 0 ELSE 1 END) errors, MAX(billing_mode) billing_mode FROM provider_calls GROUP BY provider, model_id, capability ORDER BY calls DESC`);
  const rows = ledgerRows();
  let gTotal = 0, gMonth = 0, gCalls = 0, gSubCalls = 0, gSubTokens = 0;
  for (const r of rows) {
    const c = r.cost ?? 0; gTotal += c; gCalls++; if ((r.ts ?? '').startsWith(mk)) gMonth += c;
    if (r.billing_mode === 'subscription') { gSubCalls++; gSubTokens += (r.tokens_in ?? 0) + (r.tokens_out ?? 0); }
  }
  const sub = db.get(`SELECT COUNT(*) n, SUM(CASE WHEN status='ok' THEN 1 ELSE 0 END) ok, COALESCE(SUM(tokens_in),0) tin, COALESCE(SUM(tokens_out),0) tout FROM provider_calls WHERE billing_mode='subscription'`);
  return {
    month: mk,
    project: { total_usd: r6(tot.c), month_usd: r6(mon.c), calls: tot.n, unpriced_calls: tot.unpriced ?? 0, tokens_in: tot.tin, tokens_out: tot.tout },
    global: { total_usd: r6(gTotal), month_usd: r6(gMonth), calls: gCalls },
    // subscription-backed CLI providers (codex-cli / claude-cli): no USD cost exists, usage is counted in calls and tokens
    subscription: { project: { calls: sub.n, ok_calls: sub.ok ?? 0, tokens_in: sub.tin, tokens_out: sub.tout }, global: { calls: gSubCalls, tokens: gSubTokens } },
    by_model: by.map((b) => ({ ...b, cost_usd: b.cost_usd == null ? null : r6(b.cost_usd) })),
    limits: limitsFor(project),
  };
}

/** Throws SpendCapError when the estimated call would break a cap (see header). Returns the summary used. */
export function checkBudget(project, estimatedUsd, { stage = null, allowUnpriced = false } = {}) {
  const s = spendSummary(project);
  if (estimatedUsd != null) checkWindow(project, stage, { calls: s.subscription.project.calls, tokens: s.subscription.project.tokens_in + s.subscription.project.tokens_out, usd: s.project.total_usd }, { usd: estimatedUsd });
  const checks = [
    ['project', 'total', s.limits.project.total_usd, s.project.total_usd],
    ['project', 'monthly', s.limits.project.monthly_usd, s.project.month_usd],
    ['global', 'total', s.limits.global.total_usd, s.global.total_usd],
    ['global', 'monthly', s.limits.global.monthly_usd, s.global.month_usd],
  ];
  for (const [scope, period, limit, spent] of checks) {
    if (limit == null) continue;
    let err = null;
    if (estimatedUsd == null) { if (!allowUnpriced) err = new SpendCapError(`${scope} ${period} spending cap ($${limit}) is set but the price of the selected model is unknown, so it cannot be enforced; add a price to the provider ("prices") or remove the cap`, { scope, period, limit, spent, estimated: null, reason: 'price_unknown', stage }); }
    else if (spent + estimatedUsd > limit + 1e-12) err = new SpendCapError(`${scope} ${period} spending cap reached: $${spent.toFixed(4)} spent of $${limit} (next call ~$${estimatedUsd.toFixed(4)})`, { scope, period, limit, spent, estimated: estimatedUsd, reason: 'cap', stage });
    if (err) { project.emit('spend.cap_hit', err.details); throw err; }
  }
  return s;
}

/**
 * Call/token caps for subscription-backed providers (project + global), enforced before every call like the USD caps.
 * Counts every recorded subscription call (failed ones still consume plan quota). Throws SpendCapError (details.metric = calls|tokens).
 */
export function checkUsageCaps(project, { calls = 1, tokens = 0 } = {}, { stage = null } = {}) {
  const s = spendSummary(project);
  const used = { project: { calls: s.subscription.project.calls, tokens: s.subscription.project.tokens_in + s.subscription.project.tokens_out }, global: s.subscription.global };
  checkWindow(project, stage, { calls: used.project.calls, tokens: used.project.tokens, usd: s.project.total_usd }, { calls, tokens });
  for (const scope of ['project', 'global']) for (const metric of ['calls', 'tokens']) {
    const limit = s.limits[scope][`max_${metric}`];
    if (limit == null) continue;
    const need = metric === 'calls' ? calls : tokens;
    if (used[scope][metric] + need > limit) {
      const err = new SpendCapError(`${scope} subscription ${metric} cap reached: ${used[scope][metric]} of ${limit} ${metric} used${metric === 'tokens' ? ` (next call ~${need})` : ''}`, { scope, period: 'total', metric, limit, spent: used[scope][metric], estimated: need, reason: 'cap', stage, billing_mode: 'subscription' });
      project.emit('spend.cap_hit', err.details); throw err;
    }
  }
  return s;
}

// ---------- stage allocation of the caps (one `run --ai` with several AI stages)
/**
 * Remaining headroom of every cap that applies to this project: { calls, tokens, usd } (null = no such cap). Subscription calls/tokens and USD are
 * separate budgets; the smallest of the project and global limits wins.
 */
export function remainingCaps(project, s = spendSummary(project)) {
  const min = (xs) => { const v = xs.filter((x) => x != null); return v.length ? Math.max(0, Math.min(...v)) : null; };
  const L = s.limits, su = s.subscription;
  return {
    calls: min([L.project.max_calls != null ? L.project.max_calls - su.project.calls : null, L.global.max_calls != null ? L.global.max_calls - su.global.calls : null]),
    tokens: min([L.project.max_tokens != null ? L.project.max_tokens - (su.project.tokens_in + su.project.tokens_out) : null, L.global.max_tokens != null ? L.global.max_tokens - su.global.tokens : null]),
    usd: min([L.project.total_usd != null ? L.project.total_usd - s.project.total_usd : null, L.project.monthly_usd != null ? L.project.monthly_usd - s.project.month_usd : null, L.global.total_usd != null ? L.global.total_usd - s.global.total_usd : null, L.global.monthly_usd != null ? L.global.monthly_usd - s.global.month_usd : null]),
  };
}
/**
 * Cumulative share windows: stage k may use up to windows[k] of the headroom that existed when the run started (so it may also use what earlier
 * stages left over, but cannot starve the later ones). `stages` in run order; shares come from ai.reserve (missing = equal share of what is left).
 */
export function stageWindows(reserve = {}, stages = []) {
  const shares = stages.map((s) => (reserve[s] > 0 ? reserve[s] : 0.1));   // a stage without a configured share gets a small default one
  const sum = shares.reduce((a, b) => a + b, 0);
  const out = {}; let acc = 0;
  stages.forEach((s, i) => { acc += shares[i]; out[s] = Math.min(1, acc / sum); });
  return out;
}
export function beginAllocation(project, stages) {
  const caps = remainingCaps(project);
  if (stages.length < 2 || (caps.calls == null && caps.tokens == null && caps.usd == null)) { project.stageAlloc = null; return null; }
  const s = spendSummary(project);
  project.stageAlloc = { windows: stageWindows(project.config('ai').reserve ?? {}, stages), caps, start: { calls: s.subscription.project.calls, tokens: s.subscription.project.tokens_in + s.subscription.project.tokens_out, usd: s.project.total_usd } };
  return project.stageAlloc;
}
export function endAllocation(project) { project.stageAlloc = null; }
function stageBudgetError(project, stage, metric, limit, used, need) {
  const err = new SpendCapError(`stage "${stage}" used its share of the ${metric} cap (${Math.round(used)} of ${Math.round(limit)} allotted via ai.reserve); later stages keep theirs. Re-run the stage to continue (or raise the cap / change ai.reserve)`, { scope: 'project', period: 'total', metric: metric === 'usd' ? undefined : metric, limit, spent: used, estimated: need, reason: 'stage_budget', stage });
  project.emit('spend.cap_hit', err.details); return err;
}
function checkWindow(project, stage, now, need) {
  const al = project.stageAlloc;
  if (!al || !stage || al.windows[stage] == null) return;
  for (const metric of ['calls', 'tokens', 'usd']) {
    if (al.caps[metric] == null) continue;
    const allowed = al.windows[stage] * al.caps[metric], used = now[metric] - al.start[metric];
    if (used + (need[metric] ?? 0) > allowed + 1e-9 && al.windows[stage] < 1) throw stageBudgetError(project, stage, metric, allowed, used, need[metric] ?? 0);
  }
}
