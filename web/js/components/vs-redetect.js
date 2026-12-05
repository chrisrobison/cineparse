import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { state, bus, toast, setRange } from '../store.js';
import { redetectRange, runExtract } from '../actions.js';
import { tc } from '../util/time.js';

const FIELDS = [['threshold', 'Threshold', 0.5], ['min_duration', 'Min shot duration (s)', 0.05], ['width', 'Analysis width (px)', 16], ['preroll', 'Preroll (s)', 0.5]];

/** Range re-detect dialog: config override for this run, persists optionally, shows the diff summary when done. */
class VsRedetect extends VsElement {
  init() { this.hidden = true; this.sub('redetect', ({ range }) => this.open(range)); this.sub('diff', (d) => this.diff(d)); this.sub('job', () => this.jobState()); }
  open(range) {
    if (!range) return toast('Select a time range on the timeline first (drag on the shots track, or press I / O)', 'warn');
    if (state.job.running) return toast('A job is running; wait for it or cancel it first', 'warn');
    this.range = range; this.waiting = false; this.hidden = false; this.prev = document.activeElement;
    const d = state.config?.detect || {};
    this.innerHTML = `<div class="modal-back"><form class="modal" role="dialog" aria-modal="true" aria-labelledby="rd-t">
      <h3 id="rd-t">Re-detect range</h3>
      <p>Re-run shot detection between <b class="mono">${tc(range.from)}</b> and <b class="mono">${tc(range.to)}</b> (${(range.to - range.from).toFixed(2)} s). Shots that are <em>reviewed</em> or <em>manual</em> are preserved; other shots whose boundaries lie in the range are replaced.</p>
      <div class="fld-grid">${FIELDS.map(([k, l, st]) => `<label class="fld">${l}<input type="number" name="${k}" value="${esc(d[k] ?? '')}" step="${st}" min="0"></label>`).join('')}
        <label class="fld fld-bool"><input type="checkbox" name="fades" ${d.fades?.enabled ? 'checked' : ''}> Detect fades</label>
        <label class="fld fld-bool"><input type="checkbox" name="dissolves" ${d.dissolves?.enabled ? 'checked' : ''}> Detect dissolves</label></div>
      <label class="fld fld-bool"><input type="checkbox" name="persist"> Save these values as project defaults</label>
      <label class="fld fld-bool"><input type="checkbox" name="force"> Force (ignore caches)</label>
      <div class="rd-result" role="status" aria-live="polite"></div>
      <div class="modal-actions"><button type="button" class="btn rd-close">Cancel</button><button class="btn btn-primary rd-go" type="submit">Run re-detect</button></div></form></div>`;
    const q = (s) => this.querySelector(s);
    q('input').focus();
    q('.rd-close').onclick = () => this.close();
    q('.modal-back').onclick = (e) => { if (e.target.classList.contains('modal-back')) this.close(); };
    q('form').onsubmit = (e) => { e.preventDefault(); this.run(); };
    this.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); this.close(); } };
  }
  async run() {
    const f = this.querySelector('form'); const fd = new FormData(f);
    const cur = state.config.detect, detect = {};
    for (const [k] of FIELDS) { const v = fd.get(k); if (v !== '' && Number(v) !== cur[k]) detect[k] = Number(v); }
    if (!!fd.get('fades') !== !!cur.fades?.enabled) detect.fades = { enabled: !!fd.get('fades') };
    if (!!fd.get('dissolves') !== !!cur.dissolves?.enabled) detect.dissolves = { enabled: !!fd.get('dissolves') };
    const config = Object.keys(detect).length ? { detect } : {};
    this.querySelector('.rd-go').disabled = true; this.querySelector('.rd-result').textContent = 'Starting…';
    const body = { ...(fd.get('force') ? { force: true } : {}) };
    const job = await redetectRange(this.range, config, !!fd.get('persist'), body);
    if (!job) { this.querySelector('.rd-go').disabled = false; this.querySelector('.rd-result').textContent = ''; return; }
    this.waiting = true; this.querySelector('.rd-result').textContent = 'Re-detecting…';
  }
  jobState() {
    if (this.hidden || !this.waiting || state.job.running) return;
    const j = state.job.job;
    if (j && j.status !== 'finished') { this.waiting = false; this.querySelector('.rd-result').innerHTML = `<span class="err-box">Re-detect ${esc(j.status)}${j.error ? `: ${esc(j.error)}` : ''}</span>`; this.querySelector('.rd-go').disabled = false; }
  }
  diff(d) {
    if (this.hidden || !this.waiting) return;
    this.waiting = false;
    const n = (v) => (Array.isArray(v) ? v.length : v ?? 0);
    this.querySelector('.rd-result').innerHTML = `<div class="diff-box"><b>Done.</b> ${n(d.removed) + n(d.changed)} existing shot(s) replaced by ${n(d.created)} new; ${n(d.preserved_manual)} manual/reviewed shot(s) preserved. Project now has ${d.total ?? state.shots.length} shots. New shots have no reference frames yet. <button type="button" class="btn btn-sm rd-extract">Extract frames now</button></div>`;
    this.querySelector('.rd-extract').onclick = () => { runExtract(); this.close(); };
    this.querySelector('.rd-close').hidden = true;
    const go = this.querySelector('.rd-go'); go.textContent = 'Close'; go.disabled = false; go.type = 'button'; go.onclick = () => this.close();
    setRange(null);
  }
  close() { this.hidden = true; this.innerHTML = ''; this.waiting = false; this.prev?.focus?.(); }
}
customElements.define('vs-redetect', VsRedetect);
