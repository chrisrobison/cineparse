import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast } from '../store.js';
import { prod, generatePrompts, runJob, jobError, STATUS_LABEL } from '../prod.js';
import { ago } from '../util/time.js';

const STEPS = [['prompts_generate', 'Generate prompts', 'Deterministic prompts for every shot and asset in the active style'], ['adaptations_generate', 'Adapt assets to the style', 'Template adaptations of characters, locations and props'], ['storyboard', 'Storyboard', 'Built on the Storyboard page'], ['comparison_render', 'Comparison video', 'Rendered per shot on the Production page'], ['assembly_preview', 'Assembly preview', 'Built on the Generated media page']];
/** Overview panel: production pipeline steps with last-run status (ran / cached) and live job progress. */
class VsProdPipeline extends VsElement {
  init() {
    this.runs = {};
    this.innerHTML = '<div class="pp-sum small"></div><div class="btns pp-btns"></div><div class="pp-list"></div><vs-job-bar stages="prompts_generate,adaptations_generate" label="Production step"></vs-job-bar>';
    ['prod:prompts', 'prod:takes', 'prod:styles', 'prod:status'].forEach((t) => this.sub(t, () => this.paint()));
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
    this.querySelector('.pp-list').innerHTML = `<table class="tbl"><tbody>${STEPS.map(([k, label, tip]) => { const r = this.runs[k]; const st = r ? (r.output?.cached || r.status === 'cached' ? 'cached' : r.status === 'succeeded' ? 'ran' : r.status) : null; return `<tr title="${esc(tip)}"><td>${esc(label)}</td><td>${r ? `<span class="chip ${st === 'ran' ? 'chip-ok' : st === 'cached' ? '' : 'chip-fail'}">${esc(st)}</span>` : '<span class="dim small">not run</span>'}</td><td class="dim small">${r ? esc(ago(r.finished_at || r.started_at)) : ''}</td><td class="dim small">${r?.message ? esc(String(r.message).slice(0, 110)) : ''}</td></tr>`; }).join('')}</tbody></table>`;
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
export { STATUS_LABEL };
