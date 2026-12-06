import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { state } from '../store.js';

/** Inline live progress for one or more stages (attribute stages="a,b"), fed by SSE through state.stages. Hidden when idle. */
class VsJobBar extends VsElement {
  init() { ['progress', 'job'].forEach((t) => this.sub(t, () => this.render())); this.render(); }
  render() {
    const names = (this.getAttribute('stages') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const run = [...state.stages.values()].filter((r) => names.includes(r.stage) && r.status === 'running');
    const label = this.getAttribute('label') || '';
    if (!state.job.running || !run.length) {
      const j = state.job.running && names.includes(state.job.job?.kind) ? state.job.job : null;
      this.innerHTML = j ? `<div class="jobbar" role="status"><span class="dim small">${esc(label || j.kind)} starting…</span><span class="bar"><i style="width:3%"></i></span></div>` : '';
      return;
    }
    const r = run[0], pct = Math.round((r.progress ?? 0) * 100);
    this.innerHTML = `<div class="jobbar" role="status"><span class="small">${esc(label || r.stage)}</span><span class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="${esc(r.stage)} progress"><i style="width:${pct}%"></i></span><span class="mono small">${pct}%</span><span class="dim small ellip">${esc(r.message || '')}</span></div>`;
  }
}
customElements.define('vs-job-bar', VsJobBar);
