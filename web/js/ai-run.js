// Running AI stages: cost preflight (estimate dialog) then the real job. Never calls a provider without showing the estimate first
// for analyze / transcribe / the full AI run (and for any stage whose estimate is non-zero).
import { api } from './api.js';
import { state, toast, refreshStatus, navigate } from './store.js';
import { dialog } from './ui.js';
import { esc } from './util/dom.js';
import { moneyText, num, human } from './util/fmt.js';
import { sem, loadAi } from './sem.js';
import { dur } from './util/time.js';

export const AI_STAGES = ['analyze', 'transcribe', 'assets_discover', 'locations_consolidate', 'scenes_identify'];
export const KINDS = {
  analyze: { label: 'Analyze shots', stages: ['analyze'], call: 'analyze', always: true },
  transcribe: { label: 'Transcribe audio', stages: ['transcribe'], call: 'transcribe', always: true },
  discover: { label: 'Discover assets', stages: ['assets_discover'], call: 'discover' },
  consolidate: { label: 'Consolidate locations', stages: ['locations_consolidate'], call: 'consolidate' },
  scenes: { label: 'Identify scenes', stages: ['scenes_identify'], call: 'identifyScenes' },
  pipeline: { label: 'Run AI pipeline', stages: AI_STAGES, always: true },
};
export const kindOfStage = (stage) => Object.keys(KINDS).find((k) => KINDS[k].stages.length === 1 && KINDS[k].stages[0] === stage) || 'pipeline';

const SUB_TEXT = 'subscription usage (no per-token charge, but counts against your plan\'s rate limits)';

function estimateHtml(est) {
  const reason = (cap) => est.resolved?.find((r) => r.capability === cap)?.reason || 'no provider selected';
  const rows = est.stages.map((s) => {
    const u = s.units || {};
    const units = Object.entries(u).map(([k, v]) => `${esc(k.replace(/_/g, ' '))}: ${v}`).join(', ');
    if (!s.configured && s.capability) {
      return `<tr class="est-skip"><td>${esc(s.stage)}</td><td colspan="6"><span class="chip chip-warn">will be skipped</span> no provider for <b>${esc(s.capability)}</b>: ${esc(reason(s.capability))}</td></tr>`;
    }
    return `<tr><td>${esc(s.stage)}</td><td class="mono">${s.provider ? `${esc(s.provider)}:${esc(s.model)}` : '<span class="dim">local only</span>'}</td><td class="dim small">${esc(units)}</td>
      <td class="r">${num(s.calls)}</td><td class="r">${num(s.input_tokens)} / ${num(s.output_tokens)}${s.images ? `<br><span class="dim small">${num(s.images)} images</span>` : ''}${s.audio_seconds ? `<br><span class="dim small">${dur(s.audio_seconds)} audio</span>` : ''}</td>
      <td class="r">${s.billing_mode === 'subscription' ? (s.calls ? `<span class="chip chip-ok" title="${esc(SUB_TEXT)}">subscription</span>${s.est_seconds ? `<br><span class="dim small">~${dur(s.est_seconds)}</span>` : ''}` : '<span class="dim">–</span>') : s.calls === 0 && s.cost_usd == null ? '<span class="dim">$0.00</span>' : s.cost_usd == null ? '<span class="chip chip-warn" title="No price for this model">unpriced</span>' : moneyText(s.cost_usd)}</td></tr>`;
  });
  const t = est.total || {};
  const unpriced = (t.unpriced_stages || []).length > 0;
  const sub = t.subscription || { calls: 0 };
  const billing = t.billing || 'metered';
  const usageCaps = (est.usage_caps || []).map((c) => `${esc(c.scope)} ${esc(c.metric)} cap: ${num(c.used)} of ${num(c.limit)} used${c.would_exceed ? ' <span class="chip chip-fail">this run would exceed it</span>' : ''}`).join(' · ');
  const totalCost = billing === 'subscription' ? `<span class="chip chip-ok">subscription</span>` : unpriced ? `${moneyText(t.cost_usd_known_part)}+ <span class="chip chip-warn">unpriced part</span>` : moneyText(t.cost_usd);
  const caps = est.within_caps === false ? '<span class="chip chip-fail">exceeds spending cap</span>' : est.within_caps === true ? '<span class="chip chip-ok">within caps</span>' : '<span class="chip">no cap set</span>';
  return `<table class="tbl est-tbl"><caption class="sr">Cost estimate by stage</caption><thead><tr><th>Stage</th><th>Model</th><th>Pending work</th><th class="r">Calls</th><th class="r">Tokens in / out</th><th class="r">Est. cost</th></tr></thead>
    <tbody>${rows.join('')}</tbody>
    <tfoot><tr><td colspan="3"><b>Total</b></td><td class="r">${num(t.calls)}</td><td class="r">${num(t.input_tokens)} / ${num(t.output_tokens)}</td><td class="r"><b>${totalCost}</b>${billing === 'mixed' ? ` <span class="dim small">+ ${num(sub.calls)} subscription call(s)</span>` : ''}</td></tr></tfoot></table>
    ${billing === 'subscription' || billing === 'mixed' ? `<div class="sub-box" role="note"><b>Subscription usage</b> (${num(sub.calls)} call${sub.calls === 1 ? '' : 's'}, ~${num((sub.input_tokens || 0) + (sub.output_tokens || 0))} tokens${t.est_seconds ? `, about ${dur(t.est_seconds)}` : ''}): ${esc(SUB_TEXT)}. If a limit is hit the run pauses and can be resumed.${usageCaps ? `<br>${usageCaps}` : ''}</div>` : ''}
    <p class="est-line">Spending caps: ${caps}${est.remaining_budget_usd != null ? ` · remaining budget <b>${moneyText(est.remaining_budget_usd)}</b>` : ''} · project spent so far <b>${moneyText(est.spend?.project?.total_usd ?? 0)}</b></p>
    ${unpriced ? `<div class="warn-box" role="alert"><b>Unpriced model.</b> ${esc((t.unpriced_stages || []).join(', '))} use a model with no price configured, so the real cost is unknown (it is never guessed). Add prices in AI &amp; Providers to enforce spending caps.
      <label class="inl"><input type="checkbox" name="allow_unpriced"> Proceed anyway (needed when a spending cap is set)</label></div>` : ''}
    ${est.cap_plan?.message ? `<div class="warn-box" role="alert"><b>Cap warning.</b> ${esc(est.cap_plan.message)}</div>` : ''}
    ${est.within_usage_caps === false ? '<div class="warn-box" role="alert">This run is estimated to exceed a call/token cap. It will stop when the cap is reached (finished shots are saved) and can be resumed after you raise it.</div>' : ''}
    ${est.within_caps === false ? '<div class="err-box" role="alert">The estimate exceeds the remaining spending-cap budget. Raise the limit in AI &amp; Providers, or reduce the work (cached shots cost nothing).</div>' : ''}
    <details class="est-assume"><summary>Assumptions (${est.stages.reduce((n, s) => n + (s.assumptions?.length || 0), 0)})</summary>${est.stages.map((s) => `<h4>${esc(s.stage)}</h4><ul>${(s.assumptions || []).map((a) => `<li>${esc(a)}</li>`).join('') || '<li class="dim">none</li>'}</ul>`).join('')}</details>
    ${est.note ? `<p class="dim small">${esc(est.note)}</p>` : ''}`;
}

/** Show the estimate; resolves { allow_unpriced } or null if cancelled. */
export async function estimateDialog(est, { title }) {
  const allUnconfigured = est.stages.every((s) => !s.configured && s.capability);
  const r = await dialog({
    title: `${title}: cost estimate`, wide: true, html: estimateHtml(est),
    actions: [{ id: 'cancel', label: 'Cancel', cancel: true }, ...(est.unconfigured?.length ? [{ id: 'cfg', label: 'Configure a provider…' }] : []), { id: 'ok', label: allUnconfigured ? 'Run (all stages skipped)' : 'Start run', primary: true, disabled: est.within_caps === false }],
  });
  if (!r) return null;
  if (r.action === 'cfg') { navigate('ai'); return null; }
  return { allow_unpriced: !!r.values?.allow_unpriced };
}

/**
 * Start an AI run. kind: analyze | transcribe | discover | consolidate | scenes | pipeline.
 * opts: { shots, force }. Returns the job or null.
 */
export async function runAi(kind, opts = {}) {
  const k = KINDS[kind]; if (!k) return null;
  if (state.job.running) { toast(`A ${state.job.job?.kind || ''} job is running. Wait for it or cancel it first.`, 'warn'); return null; }
  const slug = state.slug;
  let est;
  try { est = await api.estimate(slug, { stages: k.stages, shots: opts.shots, force: opts.force || undefined }); } catch (e) { toast(`Estimate failed: ${e.message}`, 'error'); return null; }
  let allow_unpriced = false;
  const costly = (est.total?.calls || 0) > 0 || (est.total?.cost_usd ?? 1) > 0 || (est.total?.unpriced_stages || []).length;
  if (k.always || costly) {
    const r = await estimateDialog(est, { title: k.label });
    if (!r) return null;
    allow_unpriced = r.allow_unpriced;
  }
  const body = { ...(opts.shots ? { shots: opts.shots } : {}), ...(opts.force ? { force: true } : {}), ...(allow_unpriced ? { allow_unpriced: true } : {}) };
  try {
    const r = kind === 'pipeline' ? await api.pipelineRun(slug, { ai: true, ...(opts.force ? { force: true } : {}), ...(allow_unpriced ? { allow_unpriced: true } : {}) }) : await api[k.call](slug, body);
    await refreshStatus(); loadAi();
    toast(`${k.label} started`, 'info');
    return r.job;
  } catch (e) {
    if (e.code === 'COST_LIMIT') toast(`Refused by the cost limit: ${e.message}`, 'error', { timeout: 12000 });
    else toast(`${k.label}: ${e.message}`, 'error');
    return null;
  }
}
export { human };
