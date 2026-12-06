import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { state, bus, setRouteTake } from '../store.js';
import { gen, jobsOfShot, statusChip, driftBadge, crn, CR, SPEND, ACTIVE } from '../gen.js';
import { cancelGenJob, retryGenJob, reconcileGen, resolveGenJob, fetchGenJob, resumeGen } from '../gen-actions.js';
import { copyText } from '../util/clip.js';
import { ago } from '../util/time.js';
import { sel } from './vs-takes-panel.js';

const STAGES = ['submitted', 'running', 'succeeded'];
/** The credits column: estimate and (approximate) actual are always labelled apart. */
export const creditsCell = (j) => `<span title="Estimate confirmed before submit">est ${crn(j.credits_est)}</span>${j.credits_actual != null ? ` · <span title="${j.credits_approximate ? 'Balance delta around the submit; approximate when jobs overlapped' : 'Balance delta around the submit'}">actual ${j.credits_approximate ? '~' : ''}${crn(j.credits_actual)}</span>` : ''} <span class="dim">credits</span>`;
export function stageStrip(j) {
  const idx = j.status === 'succeeded' ? 2 : j.status === 'running' ? 1 : j.status === 'submitted' ? 0 : -1, bad = ['failed', 'unknown', 'cancelled'].includes(j.status);
  return `<ol class="gj-steps ${bad ? 'bad-' + j.status : ''}" aria-label="Progress: ${esc(j.status)}">${STAGES.map((s, i) => `<li class="${i < idx || (i === idx && j.status === 'succeeded') ? 'done' : i === idx ? 'cur' : ''}">${s}</li>`).join('')}</ol>`;
}

/** Generation jobs of the selected shot (Production page): status strip, cancel / retry / reconcile, errors verbatim, links to the resulting takes. */
class VsGenJobs extends VsElement {
  init() {
    this.shotId = null; this.all = false;
    this.listen(this, 'click', (e) => this.click(e));
    ['gen:jobs', 'gen:cap'].forEach((t) => this.sub(t, () => this.paint()));
    this.paint();
  }
  setShot(id) { if (id === this.shotId) return; this.shotId = id; this.all = false; this.paint(); }
  paint() {
    const jobs = this.shotId ? jobsOfShot(this.shotId).filter((j) => !['estimated', 'draft'].includes(j.status)) : [];
    if (!jobs.length) { this.innerHTML = ''; return; }
    const shown = this.all ? jobs : jobs.slice(0, 4);
    const waiting = jobs.filter((j) => j.status === 'confirmed').length;
    this.innerHTML = `<section class="gj-wrap" aria-label="Generation jobs for this shot"><div class="tk-head"><h3>Generation jobs <span class="dim">(${jobs.length})</span></h3><span class="grow"></span>${waiting ? `<button class="btn btn-sm" data-a="resume" title="Continue confirmed jobs that are waiting">Resume ${waiting} waiting ${SPEND}</button>` : ''}<a class="btn btn-sm" href="#/project/${encodeURIComponent(state.slug)}/generation">Console</a></div>
      ${shown.map((j) => this.row(j)).join('')}${jobs.length > shown.length ? `<button class="lnk" data-a="more">show ${jobs.length - shown.length} older job(s)</button>` : ''}</section>`;
  }
  row(j) {
    const act = ACTIVE.has(j.status);
    return `<div class="gj gj-${esc(j.status)}" data-id="${esc(j.id)}">
      <div class="gj-top">${statusChip(j)} <b>${esc(j.model)}</b> <span class="dim">${esc(j.mode)}${j.plan?.count > 1 ? ` · ${j.plan.count} variants` : ''}</span> <span class="gj-cr">${creditsCell(j)}</span> ${driftBadge(j.drift)} <span class="grow"></span><span class="dim small">${esc(ago(j.updated_at || j.created_at))}</span></div>
      ${['submitted', 'running', 'succeeded'].includes(j.status) ? stageStrip(j) : ''}
      ${j.status === 'running' || j.status === 'submitted' ? '<div class="gj-live" role="status"><span class="bar bar-ind"><i></i></span><span class="dim small">waiting for OpenArt (live via SSE; no progress percentage is reported)</span></div>' : ''}
      ${j.error ? `<pre class="err-box gj-err">${esc(j.error)}</pre>` : ''}
      ${j.status === 'unknown' ? '<p class="small warn-t">The outcome of the submit is not known. It may have been charged. It is never resubmitted automatically.</p>' : ''}
      <div class="gj-meta small dim">${j.creation_id ? `creation <button class="lnk mono" data-copy="${esc(j.creation_id)}" title="Copy the OpenArt creation id">${esc(j.creation_id)}</button> · ` : ''}${(j.take_ids || []).map((t) => `<button class="lnk" data-take="${esc(t)}">take ${esc(t)}</button>`).join(' ')} <a href="#/project/${encodeURIComponent(state.slug)}/generation/${encodeURIComponent(j.id)}">details</a></div>
      <div class="btns gj-act">
        ${['confirmed', 'submitted', 'running', 'estimated'].includes(j.status) ? `<button class="btn btn-sm btn-danger-o" data-a="cancel" title="${j.status === 'confirmed' || j.status === 'estimated' ? 'Not sent yet: cancelling spends nothing' : 'Best effort: the connector has no cancel tool, the job may still finish and be charged'}">${j.status === 'confirmed' || j.status === 'estimated' ? 'Cancel' : 'Request cancel (best effort)'}</button>` : ''}
        ${j.status === 'unknown' ? '<button class="btn btn-sm btn-primary" data-a="reconcile" title="Look the job up in your OpenArt history (free)">Reconcile</button><button class="btn btn-sm" data-a="resolve">Resolve manually…</button>' : ''}
        ${j.status === 'failed' || j.status === 'cancelled' ? `<button class="btn btn-sm" data-a="retry" title="Opens a fresh estimate; you confirm again">Retry (new estimate) ${SPEND}</button>` : ''}
        ${j.creation_id && !j.take_ids?.length && ['succeeded', 'failed', 'unknown'].includes(j.status) ? '<button class="btn btn-sm" data-a="fetch" title="Free: check OpenArt and download the result">Fetch result</button>' : ''}
        ${act && j.blocked && !['parallel_limit', 'rate_limited', 'claude_rate_limited'].includes(j.blocked) ? `<button class="btn btn-sm" data-a="resume">Resume ${SPEND}</button>` : ''}</div></div>`;
  }
  async click(e) {
    const t = e.target.closest('[data-take]'); if (t) { sel.takeId = t.dataset.take; setRouteTake(t.dataset.take); bus.emit('prod:seltake'); return; }
    const c = e.target.closest('[data-copy]'); if (c) return copyText(c.dataset.copy, 'creation id');
    const a = e.target.closest('[data-a]'); if (!a) return;
    const j = gen.jobs.get(e.target.closest('.gj')?.dataset.id);
    switch (a.dataset.a) {
      case 'more': this.all = true; return this.paint();
      case 'resume': return resumeGen();
      case 'cancel': return cancelGenJob(j);
      case 'reconcile': return reconcileGen();
      case 'resolve': return resolveGenJob(j);
      case 'retry': return retryGenJob(j);
      case 'fetch': return fetchGenJob(j);
      default:
    }
  }
}
customElements.define('vs-gen-jobs', VsGenJobs);
export { CR };
