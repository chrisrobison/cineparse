import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast } from '../store.js';
import { prod, generatePrompts, runJob, jobError, STATUS_LABEL } from '../prod.js';
import { ago } from '../util/time.js';
import { gen, crn, activeJobs, SPEND } from '../gen.js';
import { val } from '../validation.js';

const STEPS = [['prompts_generate', 'Generate prompts', 'Deterministic prompts for every shot and asset in the active style'], ['adaptations_generate', 'Adapt assets to the style', 'Template adaptations of characters, locations and props'], ['storyboard', 'Storyboard', 'Built on the Storyboard page'], ['comparison_render', 'Comparison video', 'Rendered per shot on the Production page'], ['assembly_preview', 'Assembly preview', 'Built on the Generated media page'], ['generate', 'Generate (OpenArt)', 'Needs an estimate and your confirmation; run it from the Production page or the Generation console'], ['assemble', 'Assemble', 'Built on the Assembly page']];
/** Overview panel: production pipeline steps with last-run status (ran / cached) and live job progress. */
class VsProdPipeline extends VsElement {
  init() {
    this.runs = {};
    this.innerHTML = '<div class="pp-sum small"></div><div class="btns pp-btns"></div><div class="btns pp-links"></div><div class="pp-list"></div><vs-job-bar stages="prompts_generate,adaptations_generate" label="Production step"></vs-job-bar>';
    ['prod:prompts', 'prod:takes', 'prod:styles', 'prod:status', 'gen:jobs', 'gen:credits', 'val:list'].forEach((t) => this.sub(t, () => this.paint()));
    this.sub('job', () => { this.paint(); if (!state.job.running) this.load(); });
    this.listen(this, 'click', (e) => this.click(e));
    this.load();
  }
  async load() {
    if (!state.slug) return;
    try { const r = await api.stageRuns(state.slug, { limit: 200 }); this.runs = {}; for (const x of r.runs) if (!this.runs[x.stage]) this.runs[x.stage] = x; } catch { /* none */ }
    this.paint();
  }
  paint() {
    const ps = prod.prompts, n = (f) => ps.filter(f).length, busy = state.job.running;
    this.querySelector('.pp-sum').innerHTML = `Style <b>${esc(prod.styles.find((s) => s.id === prod.activeStyle)?.name || 'none')}</b> &middot; ${ps.length} prompts (${n((p) => p.status === 'approved')} approved, ${n((p) => p.status === 'stale')} stale) &middot; ${prod.status ? `<b>${prod.status.media}</b> media file${prod.status.media === 1 ? '' : 's'}, ` : ''}${prod.takes.length} take${prod.takes.length === 1 ? '' : 's'} on shots, ${new Set(prod.takes.filter((t) => t.chosen).map((t) => t.shot_id)).size} shot${new Set(prod.takes.filter((t) => t.chosen).map((t) => t.shot_id)).size === 1 ? '' : 's'} with a chosen take`;
    this.querySelector('.pp-btns').innerHTML = `<button class="btn btn-primary" data-a="prompts" ${busy || !state.shots.length ? 'disabled' : ''}>${ps.length ? 'Regenerate prompts' : 'Generate prompts'}</button><button class="btn" data-a="adapt" ${busy ? 'disabled' : ''}>Adapt assets</button><a class="btn" href="#/project/${encodeURIComponent(state.slug)}/storyboard">Storyboard</a><a class="btn" href="#/project/${encodeURIComponent(state.slug)}/continuity">Continuity</a>`;
    const slug = encodeURIComponent(state.slug), act = activeJobs().length, vs = val.list, bad = vs.filter((v) => ['fail', 'rejected'].includes(v.effective_status)).length;
    this.querySelector('.pp-links').innerHTML = `<a class="btn" href="#/project/${slug}/generation" title="Estimates, jobs, credits, models">Generate${gen.jobsLoaded ? ` <span class="dim">(${gen.total - (gen.counts.estimated || 0)} job${gen.total - (gen.counts.estimated || 0) === 1 ? '' : 's'}${act ? `, ${act} active` : ''})</span>` : ''}</a><a class="btn" href="#/project/${slug}/continuity/validation">Validate${val.loaded ? ` <span class="dim">(${vs.length} take${vs.length === 1 ? '' : 's'}${bad ? `, ${bad} failing` : ''})</span>` : ''}</a><a class="btn" href="#/project/${slug}/assembly">Assemble${this.runs.assemble ? ` <span class="dim">(last run ${esc(this.runs.assemble.status === 'succeeded' ? (this.runs.assemble.output?.cached || this.runs.assemble.status === 'cached' ? 'cached' : 'ran') : this.runs.assemble.status)})</span>` : ''}</a>${gen.balance ? `<span class="small dim">balance ${crn(gen.balance.value)} credits as of ${new Date(gen.balance.at).toLocaleTimeString()}</span>` : ''}`;
    const runs = { ...this.runs };
    if (!runs.generate && gen.jobsLoaded) { const js = [...gen.jobs.values()].filter((j) => !['estimated', 'draft'].includes(j.status)); if (js.length) { const last = js.reduce((a, j) => ((j.updated_at || j.created_at || '') > (a.updated_at || a.created_at || '') ? j : a)); runs.generate = { status: 'succeeded', finished_at: last.updated_at || last.created_at, message: `${js.length} generation job(s) (${js.filter((j) => j.status === 'succeeded').length} succeeded, ${js.filter((j) => ['failed', 'cancelled', 'unknown'].includes(j.status)).length} failed/cancelled/unknown); spending is never cached: every job was confirmed on its own` }; } }
    this.querySelector('.pp-list').innerHTML = `<table class="tbl"><tbody>${STEPS.map(([k, label, tip]) => { const r = runs[k]; const st = r ? (r.output?.cached || r.status === 'cached' ? 'cached' : r.status === 'succeeded' ? 'ran' : r.status) : null; return `<tr title="${esc(tip)}"><td>${esc(label)}</td><td>${r ? `<span class="chip ${st === 'ran' ? 'chip-ok' : st === 'cached' ? '' : 'chip-fail'}">${esc(st)}</span>` : '<span class="dim small">not run</span>'}</td><td class="dim small">${r ? esc(ago(r.finished_at || r.started_at)) : ''}</td><td class="dim small">${r?.message ? esc(String(r.message).slice(0, 110)) : ''}</td></tr>`; }).join('')}</tbody></table>`;
  }
  async click(e) {
    const a = e.target.closest('[data-a]'); if (!a) return;
    try {
      if (a.dataset.a === 'prompts') await generatePrompts({});
      else { const r = await api.adaptGenerate(state.slug, {}); /* deterministic templates: answered synchronously, no job */ const kept = Array.isArray(r.kept_user) ? r.kept_user.length : r.kept_user || 0; toast(`Assets adapted (template, no AI): ${r.stored ?? 0} written, ${r.unchanged ?? 0} unchanged (cached)${kept ? `, ${kept} kept (your text)` : ''}`, 'success'); }
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
    this.load();
  }
}
customElements.define('vs-prod-pipeline', VsProdPipeline);
export { STATUS_LABEL, SPEND };
