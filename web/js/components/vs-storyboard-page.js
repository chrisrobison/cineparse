import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast } from '../store.js';
import { sem } from '../sem.js';
import { runJob, jobError, SHOT_KINDS, KIND_LABEL } from '../prod.js';
import { ago } from '../util/time.js';

const PANELS = [1, 2, 3, 4, 6, 8, 9, 12];
/** Storyboard export: choose scope and layout, generate HTML and PDF as a job, preview the HTML, open the PDF, list earlier exports. */
class VsStoryboardPage extends VsElement {
  init() {
    this.result = null; this.past = [];
    const shots = state.shots;
    this.innerHTML = `<div class="page-pad sb"><div class="pagehead"><h1>Storyboard</h1><span class="dim small">Contact-sheet style pages of the original frames, optionally with prompts and dialogue. HTML is escaped, no scripts; the PDF is written by a built-in writer.</span></div>
      <div class="sb-cols"><form class="panel sb-form" onsubmit="return false">
        <h2>Options</h2>
        <fieldset><legend>Scope</legend>
          <label class="inl"><input type="radio" name="scope" value="project" checked> Whole project (${shots.length} shots)</label>
          <label class="inl"><input type="radio" name="scope" value="scene"> One scene <select name="scene" aria-label="Scene">${sem.scenes.map((s) => `<option value="${esc(s.id)}">${esc(s.name || s.id)} (${s.shot_count})</option>`).join('') || '<option value="">no scenes</option>'}</select></label>
          <label class="inl"><input type="radio" name="scope" value="range"> Shot range <select name="from" aria-label="From shot">${shots.map((s) => `<option value="${esc(s.id)}">${String(s.index).padStart(4, '0')}</option>`).join('')}</select> to <select name="to" aria-label="To shot">${shots.map((s, i) => `<option value="${esc(s.id)}" ${i === Math.min(shots.length - 1, 11) ? 'selected' : ''}>${String(s.index).padStart(4, '0')}</option>`).join('')}</select></label></fieldset>
        <div class="sb-grid"><label class="fld">Panels per page<select name="panels">${PANELS.map((n) => `<option ${n === 6 ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
          <label class="fld">Paper<select name="page"><option value="letter">Letter</option><option value="a4">A4</option></select></label>
          <label class="fld">Orientation<select name="orientation"><option value="landscape">Landscape</option><option value="portrait">Portrait</option></select></label>
          <label class="fld">Panel aspect<select name="aspect"><option value="4:3">4:3 (the source)</option><option value="source">As the source frame</option></select></label>
          <label class="fld">Format<select name="format"><option value="both">HTML and PDF</option><option value="html">HTML only</option><option value="pdf">PDF only</option></select></label>
          <label class="fld">Title<input type="text" name="title" placeholder="${esc(state.project?.name || 'Storyboard')}"></label></div>
        <label class="inl"><input type="checkbox" name="include_prompts" checked> Include prompts</label> <label class="fld inl-fld">Prompt kind<select name="prompt_kind">${SHOT_KINDS.map((k) => `<option value="${k}">${esc(KIND_LABEL[k])}</option>`).join('')}</select></label>
        <label class="fld">Prompt excerpt length (characters)<input type="number" name="excerpt" value="240" min="40" max="2000" step="20"></label>
        <label class="inl"><input type="checkbox" name="include_dialogue" checked> Include dialogue (when a transcript exists)</label>
        <div class="btns"><button class="btn btn-primary btn-lg" data-a="gen" ${state.shots.length ? '' : 'disabled'}>Generate storyboard</button></div>
        <vs-job-bar stages="storyboard" label="Building storyboard"></vs-job-bar>
      </form>
      <div class="sb-out"><div class="panel sb-result"><h2>Result</h2><div class="sb-res-body"><p class="dim">Nothing generated in this session yet. Choose options and press Generate.</p></div></div>
        <div class="panel"><h2>Earlier exports</h2><div class="sb-past"></div></div></div></div></div>`;
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => { if (e.target.matches('[name=scene]')) this.querySelector('[name=scope][value=scene]').checked = true; if (e.target.matches('[name=from],[name=to]')) this.querySelector('[name=scope][value=range]').checked = true; });
    this.sub('job', () => this.querySelector('[data-a=gen]').disabled = state.job.running || !state.shots.length);
    this.loadPast();
  }
  opts() {
    const f = this.querySelector('form').elements, scope = f.scope.value;
    const o = { format: f.format.value, panels_per_page: Number(f.panels.value), page: f.page.value, orientation: f.orientation.value, aspect: f.aspect.value, include_prompts: f.include_prompts.checked, include_dialogue: f.include_dialogue.checked, prompt_kind: f.prompt_kind.value, prompt_excerpt_chars: Number(f.excerpt.value) || 240, async: true };
    if (f.title.value.trim()) o.title = f.title.value.trim();
    if (scope === 'scene') o.scene_id = f.scene.value;
    if (scope === 'range') { const a = state.byId.get(f.from.value), b = state.byId.get(f.to.value); const [lo, hi] = a.index <= b.index ? [a, b] : [b, a]; o.shots = `${lo.id}-${hi.id}`; }
    return o;
  }
  async loadPast() {
    try { const r = await api.stageRuns(state.slug, { stage: 'storyboard', limit: 30 }); this.past = r.runs.filter((x) => x.status === 'succeeded' && x.output?.url || x.output?.pdf_url); } catch { this.past = []; }
    this.paintPast();
  }
  paintPast() {
    const el = this.querySelector('.sb-past');
    el.innerHTML = this.past.length ? `<table class="tbl"><thead><tr><th>When</th><th>Scope</th><th>Panels</th><th>Pages</th><th></th></tr></thead><tbody>${this.past.map((r, i) => { const o = r.output; return `<tr><td class="dim small">${esc(ago(r.finished_at || r.started_at))}</td><td class="small">${esc(typeof o.scope === 'string' ? o.scope : o.scope?.label || o.scope?.kind || 'project')}</td><td>${o.panels ?? ''}</td><td>${o.pages ?? ''}</td><td class="nowrap">${o.url ? `<button class="btn btn-sm" data-show="${i}">Preview</button> ` : ''}${o.pdf_url ? `<a class="btn btn-sm" href="${esc(o.pdf_url)}" target="_blank" rel="noopener">PDF</a>` : ''}</td></tr>`; }).join('')}</tbody></table>` : '<p class="dim small">No storyboard has been generated for this project yet.</p>';
  }
  show(o) {
    this.result = o;
    this.querySelector('.sb-res-body').innerHTML = `<div class="ok-box">${o.panels} panels on ${o.pages} page${o.pages === 1 ? '' : 's'}. <span class="mono small">${esc(o.rel || '')}</span></div>
      <div class="btns">${o.pdf_url ? `<a class="btn btn-primary" href="${esc(o.pdf_url)}" target="_blank" rel="noopener">Open PDF</a> <a class="btn" href="${esc(o.pdf_url)}" download>Download PDF</a>` : '<span class="dim small">No PDF in this export.</span>'} ${o.url ? `<a class="btn" href="${esc(o.url)}" target="_blank" rel="noopener">Open HTML in a tab</a>` : ''}</div>
      ${o.url ? `<iframe class="sb-frame" src="${esc(o.url)}" title="Storyboard HTML preview" sandbox="allow-same-origin"></iframe>` : ''}`;
  }
  async click(e) {
    const sh = e.target.closest('[data-show]'); if (sh) { this.show(this.past[Number(sh.dataset.show)].output); return this.querySelector('.sb-result').scrollIntoView({ block: 'nearest' }); }
    if (!e.target.closest('[data-a=gen]')) return;
    const btn = e.target.closest('[data-a=gen]'); btn.disabled = true;
    try {
      const { job, output } = await runJob(() => api.storyboard(state.slug, this.opts()), 'storyboard');
      if (job.status !== 'finished' || !output) toast(`Storyboard failed: ${jobError(job) || job.status}`, 'error', { timeout: 10000 });
      else { this.show(output); toast(`Storyboard ready: ${output.panels} panels, ${output.pages} pages`, 'success'); this.loadPast(); }
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
    btn.disabled = state.job.running;
  }
}
customElements.define('vs-storyboard-page', VsStoryboardPage);
