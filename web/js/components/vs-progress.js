import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, navigate } from '../store.js';
import { sem } from '../sem.js';
import { runAi, kindOfStage } from '../ai-run.js';
import { moneyText, num } from '../util/fmt.js';
import { cancelJob, retryFailed } from '../actions.js';
import { clockTime } from '../util/time.js';

const CHIP = { running: 'run', succeeded: 'ok', cached: 'cached', failed: 'fail', retrying: 'warn', cancelled: 'warn', skipped: 'skip', partial: 'warn', rate_limited: 'warn', finished: 'ok', finished_with_errors: 'warn' };
export const chip = (s) => `<span class="chip chip-${CHIP[s] || 'dim'}">${esc(s || '-')}</span>`;

/** Live pipeline progress (fed by SSE), cancel/retry, errors, and stage-run + job history. */
class VsProgress extends VsElement {
  init() {
    this.runs = [];
    ['job', 'progress', 'diff', 'sem:run'].forEach((t) => this.sub(t, () => this.paintLive()));
    this.sub('runs', () => this.loadRuns()); this.sub('job', () => this.loadRuns());
    this.sub('project', (e) => { if (e.kind === 'loaded') this.loadRuns(); });
    this.innerHTML = `<div class="live"></div><details class="hist" open><summary>Processing history</summary><div class="hist-body"></div></details>`;
    this.listen(this, 'click', (e) => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.a === 'cancel') cancelJob(); if (b.dataset.a === 'retry') retryFailed(); if (b.dataset.a === 'cfg') navigate('ai'); if (b.dataset.a === 'resume') runAi(kindOfStage(b.dataset.stage)); });
    this.paintLive(); this.loadRuns();
  }
  async loadRuns() {
    if (!state.slug) return;
    clearTimeout(this.lt);
    this.lt = setTimeout(async () => {
      try { this.runs = (await api.stageRuns(state.slug, { limit: 60 })).runs; this.paintHist(); } catch { /* ignore */ }
    }, 150);
  }
  rows() {
    // a skipped stage is not an error: show its reason as a plain message
    return this.rawRows().map((r) => (r.status === 'skipped' && r.error ? { ...r, message: r.message || r.error, error: null } : r.partial && r.status === 'succeeded' ? { ...r, status: r.stopped === 'rate_limited' ? 'rate_limited' : 'partial', message: r.message } : r));
  }
  rawRows() {
    if (state.stages.size) return [...state.stages.values()];
    const res = state.job.job?.results;
    if (Array.isArray(res)) return res.map((r) => ({ stage: r.stage, scope: r.scope, status: r.status, progress: 1, error: r.error, partial: r.partial, stopped: r.stopped, message: r.message }));
    return state.latestRuns.map((r) => ({ stage: r.stage, scope: r.scope, status: r.status, progress: r.progress ?? (r.status === 'running' ? 0 : 1), message: r.message, error: r.error }));
  }
  paintLive() {
    const j = state.job.job, running = state.job.running;
    const rows = this.rows();
    const failed = rows.filter((r) => r.status === 'failed');
    const run = sem.run, cap = sem.capHit;
    const cost = run && run.calls ? `<div class="cost-box" aria-live="polite"><b>AI ${run.sub_calls && !run.usd && !run.unpriced ? 'usage' : 'cost'} this run</b> ${run.sub_calls && !run.usd && !run.unpriced ? '<span class="chip chip-ok" title="Subscription-backed CLI: no per-token charge, but counts against your plan limits">subscription</span>' : run.unpriced ? `${moneyText(run.usd)}+ <span class="chip chip-warn" title="${run.unpriced} call(s) used an unpriced model">${run.unpriced} unpriced</span>` : moneyText(run.usd)} · ${num(run.calls)} calls${run.sub_calls ? ` (${num(run.sub_calls)} subscription)` : ''} · ${num(run.tokens_in)} in / ${num(run.tokens_out)} out tokens${run.errors ? ` · <span class="bad">${run.errors} failed</span>` : ''}${run.project_total != null ? ` · project total ${moneyText(run.project_total)}` : ''}</div>` : '';
    const capBox = cap ? `<div class="warn-box cap-box" role="alert">${cap.metric ? `<b>Subscription ${esc(cap.metric)} cap reached</b> (${esc(cap.scope)} cap ${num(cap.limit)} ${esc(cap.metric)}, used ${num(cap.spent)}).` : `<b>Spending cap reached</b> (${esc(cap.scope)} ${esc(cap.period)} cap ${moneyText(cap.limit)}, spent ${moneyText(cap.spent)}${cap.reason === 'price_unknown' ? '; model price unknown' : ''}).`} Stage <b>${esc(cap.stage || '?')}</b> stopped and finished work is cached.
      ${running ? '' : `<button class="btn btn-sm btn-primary" data-a="resume" data-stage="${esc(cap.stage || '')}">Resume…</button>`} <button class="btn btn-sm" data-a="cfg">Spending limits</button></div>` : '';
    const d = state.lastDiff;
    const cnt = (v) => (Array.isArray(v) ? v.length : v ?? 0);
    this.querySelector('.live').innerHTML = `
      <div class="prog-head"><h3>Progress</h3>${j ? `<span class="dim">${esc(j.kind)} · ${chip(j.status)}</span>` : '<span class="dim">idle</span>'}
        <span class="grow"></span>
        ${running ? '<button class="btn btn-sm btn-danger-o" data-a="cancel" aria-label="Cancel running job">Cancel</button>' : ''}
        ${!running && (failed.length || j?.status === 'failed' || j?.status === 'finished_with_errors') ? '<button class="btn btn-sm btn-primary" data-a="retry">Retry failed stages</button>' : ''}</div>
      ${j?.error ? `<div class="err-box" role="alert">${esc(j.error)}</div>` : ''}${capBox}${cost}
      ${rows.length ? `<div class="stages">${rows.map((r) => {
        const pct = Math.round((r.progress ?? 0) * 100);
        return `<div class="stage"><span class="s-name">${esc(r.stage)}${r.scope ? ` <em>${esc(r.scope)}</em>` : ''}</span>${chip(r.status)}
          <span class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="${esc(r.stage)} progress"><i style="width:${pct}%" class="${r.status === 'failed' ? 'bad' : ''}"></i></span><span class="s-pct">${pct}%</span>
          <span class="s-msg dim">${esc(r.message || '')}${r.status === 'skipped' && /provider/i.test(r.message || r.code || '') ? ' <button class="btn btn-sm" data-a="cfg">Configure a provider</button>' : ''}${r.status === 'partial' || r.status === 'rate_limited' ? ` <button class="btn btn-sm btn-primary" data-a="resume" data-stage="${esc(r.stage)}" ${running ? 'disabled' : ''}>Resume…</button>` : ''}</span>${r.error ? `<div class="err-box s-err">${esc(r.error)}</div>` : ''}</div>`;
      }).join('')}</div>` : '<p class="dim">No processing has run yet. Use "Run pipeline" above.</p>'}
      ${d ? `<div class="diff-box"><b>Last detection result</b> (${d.range ? 'range re-detect' : 'full detect'}): ${cnt(d.created)} created, ${cnt(d.changed)} changed, ${cnt(d.removed)} removed, ${cnt(d.preserved_manual)} manual/reviewed preserved; ${d.total ?? '?'} shots total.</div>` : ''}`;
  }
  paintHist() {
    const jobs = state.job.history || [];
    this.querySelector('.hist-body').innerHTML = `
      ${jobs.length ? `<table class="tbl"><caption class="sr">Jobs</caption><thead><tr><th>Started</th><th>Job</th><th>Status</th><th>Error</th></tr></thead><tbody>${jobs.slice(0, 10).map((j) => `<tr><td>${clockTime(j.started_at)}</td><td>${esc(j.kind)}</td><td>${chip(j.status)}</td><td class="dim">${esc(j.error || '')}</td></tr>`).join('')}</tbody></table>` : ''}
      <table class="tbl"><caption class="sr">Stage runs</caption><thead><tr><th>When</th><th>Stage</th><th>Scope</th><th>Model</th><th>Result</th><th>Attempt</th><th>Message</th></tr></thead><tbody>
      ${this.runs.map((r) => `<tr><td>${clockTime(r.started_at)}</td><td>${esc(r.stage)}</td><td class="dim">${esc(r.scope || '')}</td><td class="mono dim">${esc(r.model_id || '')}</td><td>${chip(r.output?.partial ? 'partial' : r.status)}</td><td>${r.attempt ?? ''}</td><td class="dim">${esc(r.error || r.message || '')}</td></tr>`).join('') || '<tr><td colspan="7" class="dim">No stage runs recorded yet.</td></tr>'}</tbody></table>`;
  }
}
customElements.define('vs-progress', VsProgress);
