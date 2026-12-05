import { VsElement } from '../util/element.js';
import { esc, clamp } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast, selectShot } from '../store.js';
import { runSheets } from '../actions.js';
import { pad4 } from '../util/time.js';

/** Contact sheet viewer: overall and per-shot sheets, paging, zoom, regenerate. */
class VsSheets extends VsElement {
  init() {
    this.kind = 'overall'; this.i = 0; this.zoom = 'fit'; this.sheets = []; this.loaded = false;
    this.innerHTML = `<div class="page-pad sheets">
      <div class="ov-head"><h1>Contact sheets</h1><span class="grow"></span>
        <label class="inl"><input type="checkbox" class="sh-force" checked> Force regenerate</label>
        <button class="btn btn-primary regen">Regenerate sheets</button></div>
      <div class="sheets-bar" role="toolbar" aria-label="Sheet viewer controls">
        <div class="seg"><button data-k="overall">Overall</button><button data-k="shot">Per shot</button></div>
        <button class="btn btn-sm prev" aria-label="Previous sheet">&lsaquo; Prev</button>
        <select class="pick" aria-label="Choose sheet"></select>
        <button class="btn btn-sm next" aria-label="Next sheet">Next &rsaquo;</button>
        <span class="grow"></span>
        <button class="btn btn-sm z-out" aria-label="Zoom out">−</button><button class="btn btn-sm z-fit">Fit</button><button class="btn btn-sm z-100">100%</button><button class="btn btn-sm z-in" aria-label="Zoom in">+</button>
        <span class="zl dim"></span>
      </div>
      <div class="sheet-view" tabindex="0" aria-label="Sheet image"></div></div>`;
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => { if (e.target.matches('.pick')) { this.i = Number(e.target.value); this.paint(); } });
    this.listen(this, 'wheel', (e) => { if ((e.ctrlKey || e.metaKey) && e.target.closest('.sheet-view')) { e.preventDefault(); this.setZoom((this.curScale() || 1) * (e.deltaY < 0 ? 1.15 : 1 / 1.15)); } }, { passive: false });
    this.listen(this, 'keydown', (e) => { if (e.target.closest('.sheet-view')) { if (e.key === 'ArrowLeft') this.step(-1); if (e.key === 'ArrowRight') this.step(1); if (e.key === '+') this.setZoom((this.curScale() || 1) * 1.25); if (e.key === '-') this.setZoom((this.curScale() || 1) / 1.25); } });
    this.sub('sheets', () => this.load()); this.sub('job', () => { if (!state.job.running) this.load(); });
    this.load();
  }
  async load() {
    if (!state.slug) return;
    try { this.sheets = (await api.sheetList(state.slug)).sheets; } catch (e) { toast(e.message, 'error'); }
    this.loaded = true; this.paint();
  }
  list() {
    const l = this.sheets.filter((s) => (this.kind === 'overall' ? s.meta?.kind !== 'shot' : s.meta?.kind === 'shot'));
    return l.sort((a, b) => (a.meta?.page ?? 0) - (b.meta?.page ?? 0) || String(a.name).localeCompare(String(b.name)));
  }
  curScale() { const im = this.querySelector('.sheet-view img'); return im?.naturalWidth ? im.getBoundingClientRect().width / im.naturalWidth : 1; }
  setZoom(z) { this.zoom = clamp(z, 0.1, 4); this.paintZoom(); }
  paintZoom() {
    const im = this.querySelector('.sheet-view img'); if (!im) return;
    if (this.zoom === 'fit') { im.style.width = ''; im.style.maxWidth = '100%'; } else { im.style.maxWidth = 'none'; im.style.width = `${Math.round(im.naturalWidth * this.zoom)}px`; }
    this.querySelector('.zl').textContent = this.zoom === 'fit' ? 'fit' : `${Math.round(this.zoom * 100)}%`;
  }
  step(d) { const n = this.list().length; if (n) { this.i = (this.i + d + n) % n; this.paint(); } }
  click(e) {
    const t = e.target;
    const k = t.closest('[data-k]'); if (k) { this.kind = k.dataset.k; this.i = 0; return this.paint(); }
    if (t.closest('.prev')) return this.step(-1);
    if (t.closest('.next')) return this.step(1);
    if (t.closest('.z-fit')) { this.zoom = 'fit'; return this.paintZoom(); }
    if (t.closest('.z-100')) return this.setZoom(1);
    if (t.closest('.z-in')) return this.setZoom((this.curScale() || 1) * 1.25);
    if (t.closest('.z-out')) return this.setZoom((this.curScale() || 1) / 1.25);
    if (t.closest('.regen')) return runSheets(this.querySelector('.sh-force').checked ? { force: true } : {});
    const o = t.closest('[data-shot]'); if (o) selectShot(o.dataset.shot, { origin: 'ui' });
  }
  paint() {
    this.querySelectorAll('[data-k]').forEach((b) => b.classList.toggle('on', b.dataset.k === this.kind));
    const l = this.list(); this.i = clamp(this.i, 0, Math.max(0, l.length - 1));
    const label = (s) => {
      const m = s.meta || {}; const sh = m.kind === 'shot' ? state.byId.get(m.shots?.[0]) : null;
      return m.kind === 'shot' ? `Shot ${sh ? pad4(sh.index) : esc(m.shots?.[0] || '')}${m.pages > 1 ? ` (page ${m.page}/${m.pages})` : ''}` : `Page ${m.page ?? '?'} of ${m.pages ?? '?'}`;
    };
    this.querySelector('.pick').innerHTML = l.map((s, k) => `<option value="${k}" ${k === this.i ? 'selected' : ''}>${label(s)}</option>`).join('');
    this.querySelector('.prev').disabled = this.querySelector('.next').disabled = l.length < 2;
    const view = this.querySelector('.sheet-view'), s = l[this.i];
    if (!s) { view.innerHTML = `<vs-empty-state heading="${this.loaded ? 'No contact sheets yet' : 'Loading…'}" description="${this.loaded ? 'Run the pipeline or press "Regenerate sheets" to create contact sheets.' : ''}"></vs-empty-state>`; return; }
    const url = `${s.url}?v=${encodeURIComponent(s.updated_at)}`;
    const sh = s.meta?.kind === 'shot' ? state.byId.get(s.meta.shots?.[0]) : null;
    if (s.meta?.format === 'html') view.innerHTML = `<iframe class="sheet-frame" src="${esc(url)}" title="${label(s)}"></iframe>`;
    else { view.innerHTML = `<img src="${esc(url)}" alt="Contact sheet: ${label(s)}">${sh ? `<div class="sheet-open"><button class="btn btn-sm" data-shot="${esc(sh.id)}">Select this shot</button></div>` : ''}`; view.querySelector('img').onload = () => this.paintZoom(); }
    this.paintZoom();
  }
}
customElements.define('vs-sheets', VsSheets);
