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
