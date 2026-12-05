import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast, refreshProject } from '../store.js';
import { runDetect } from '../actions.js';

// [path, label, type, attrs]
const SECTIONS = [
  ['detect', 'Shot detection', true, [
    ['detect.detector', 'Detector', 'detector'], ['detect.threshold', 'Threshold', 'num', { min: 0, step: 0.5, tip: 'scdet sensitivity; lower finds more cuts' }],
    ['detect.width', 'Analysis width (px)', 'num', { min: 16, step: 16 }], ['detect.min_duration', 'Min shot duration (s)', 'num', { min: 0, step: 0.05 }],
    ['detect.preroll', 'Range preroll (s)', 'num', { min: 0, step: 0.5 }],
    ['detect.fades.enabled', 'Detect fades', 'bool'], ['detect.fades.black_luma', 'Fade: black luma', 'num', { min: 0, step: 1 }], ['detect.fades.min_black_frames', 'Fade: min black frames', 'num', { min: 1, step: 1 }], ['detect.fades.contrast_luma', 'Fade: contrast luma', 'num', { min: 0, step: 1 }],
    ['detect.dissolves.enabled', 'Detect dissolves', 'bool'], ['detect.dissolves.threshold', 'Dissolve threshold', 'num', { min: 0, step: 1 }], ['detect.dissolves.lag_seconds', 'Dissolve lag (s)', 'num', { min: 0.05, step: 0.05 }], ['detect.dissolves.path_ratio', 'Dissolve path ratio', 'num', { min: 0, max: 1, step: 0.05 }], ['detect.dissolves.contrast', 'Dissolve contrast', 'num', { min: 0, step: 0.1 }],
  ]],
  ['frames', 'Reference frames', false, [
    ['frames.count', 'Frames per shot', 'num', { min: 1, max: 15, step: 1, tip: 'evenly spaced from first to last frame' }], ['frames.guard_ms', 'Edge guard (ms)', 'num', { min: 0, step: 10 }],
    ['frames.thumb_width', 'Thumbnail width (px)', 'num', { min: 40, step: 20 }], ['frames.jpeg_quality', 'JPEG quality (2 best – 31)', 'num', { min: 1, max: 31, step: 1 }],
    ['frames.dup_distance', 'Duplicate hash distance', 'num', { min: 0, step: 1 }], ['frames.min_luma', 'Min luma', 'num', { min: 0, step: 1 }], ['frames.min_stddev', 'Min stddev', 'num', { min: 0, step: 1 }],
    ['frames.retries_per_frame', 'Retries per frame', 'num', { min: 0, step: 1 }], ['frames.concurrency', 'Concurrency', 'num', { min: 1, step: 1 }],
  ]],
  ['sheets', 'Contact sheets', false, [
    ['sheets.per_page', 'Shots per page', 'num', { min: 1, step: 1 }], ['sheets.columns', 'Columns', 'num', { min: 1, step: 1 }], ['sheets.cell_width', 'Cell width (px)', 'num', { min: 80, step: 20 }], ['sheets.label_size', 'Label size', 'num', { min: 6, step: 1 }],
    ['sheets.per_shot', 'Per-shot sheets', 'bool'], ['sheets.overall', 'Overall sheets', 'bool'],
  ]],
  ['audio', 'Audio', false, [['audio.sample_rate', 'Sample rate (Hz)', 'num', { min: 8000, step: 1000 }], ['audio.silence_db', 'Silence threshold (dB)', 'num', { max: 0, step: 1 }], ['audio.silence_min', 'Min silence (s)', 'num', { min: 0.1, step: 0.1 }]]],
  ['proxy', 'Proxy', false, [['proxy.height', 'Height (px)', 'num', { min: 120, step: 40 }], ['proxy.crf', 'CRF', 'num', { min: 0, max: 51, step: 1 }], ['proxy.preset', 'Preset', 'text'], ['proxy.audio_bitrate', 'Audio bitrate', 'text']]],
  ['previews', 'Previews', false, [['previews.format', 'Format', 'select', { options: ['mp4', 'gif'] }], ['previews.max_seconds', 'Max seconds', 'num', { min: 0.5, step: 0.5 }], ['previews.width', 'Width (px)', 'num', { min: 80, step: 20 }], ['previews.fps', 'FPS', 'num', { min: 1, step: 1 }]]],
  ['pipeline', 'Pipeline', false, [['pipeline.concurrency', 'Concurrency', 'num', { min: 1, step: 1 }], ['pipeline.retries', 'Automatic retries', 'num', { min: 0, step: 1 }]]],
];

const get = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
function set(o, path, v) { const ks = path.split('.'); let c = o; ks.slice(0, -1).forEach((k) => { c = c[k] ??= {}; }); c[ks.at(-1)] = v; }
const evenPositions = (n) => (n <= 1 ? [0.5] : Array.from({ length: n }, (_, i) => Math.round((i / (n - 1)) * 10000) / 10000));

/** Project configuration form (GET/PUT /config). */
class VsConfigForm extends VsElement {
  init() {
    this.sub('project', (e) => { if (['loaded', 'config', 'updated'].includes(e.kind) && !this.dirty) this.render(); });
    this.listen(this, 'input', () => { this.dirty = true; });
    this.listen(this, 'click', (e) => { const b = e.target.closest('[data-a]'); if (!b) return; if (b.dataset.a === 'save') this.save(false); if (b.dataset.a === 'run') this.save(true); if (b.dataset.a === 'reset') { this.dirty = false; this.render(); } });
  }
  value(path) { return path === 'frames.count' ? (get(state.config, 'frames.positions') || []).length : get(state.config, path); }
  field([path, label, type, a = {}]) {
    const v = this.value(path), id = `cf-${path.replace(/\./g, '-')}`;
    if (type === 'bool') return `<label class="fld fld-bool"><input type="checkbox" data-p="${path}" data-t="bool" ${v ? 'checked' : ''}> ${label}</label>`;
    if (type === 'detector') return `<label class="fld" for="${id}">${label}<select id="${id}" data-p="${path}" data-t="text">${(state.caps?.detectors?.map((d) => d.name) || [v]).map((d) => `<option ${d === v ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select></label>`;
    if (type === 'select') return `<label class="fld" for="${id}">${label}<select id="${id}" data-p="${path}" data-t="text">${a.options.map((d) => `<option ${d === v ? 'selected' : ''}>${d}</option>`).join('')}</select></label>`;
    if (type === 'text') return `<label class="fld" for="${id}">${label}<input id="${id}" data-p="${path}" data-t="text" value="${esc(v ?? '')}"></label>`;
    return `<label class="fld" for="${id}" ${a.tip ? `title="${esc(a.tip)}"` : ''}>${label}<input id="${id}" type="number" data-p="${path}" data-t="num" value="${esc(v ?? '')}" ${a.min != null ? `min="${a.min}"` : ''} ${a.max != null ? `max="${a.max}"` : ''} step="${a.step ?? 'any'}"></label>`;
  }
  render() {
    if (!state.config) { this.innerHTML = '<div class="skeleton" style="height:120px"></div>'; return; }
    this.dirty = false;
    this.innerHTML = `<div class="cfg">${SECTIONS.map(([id, title, open, fields]) => `<details ${open ? 'open' : ''}><summary>${title}</summary><div class="fld-grid">${fields.map((f) => this.field(f)).join('')}</div></details>`).join('')}</div>
      <div class="cfg-err err-box" role="alert" hidden></div>
      <div class="cfg-actions"><button class="btn btn-primary" data-a="save">Save settings</button>
      <button class="btn" data-a="run" ${state.job.running ? 'disabled' : ''} title="Save, then run detection again (manual and reviewed shots are preserved)">Save and re-run detect</button>
      <button class="btn btn-sm" data-a="reset">Reset form</button></div>`;
  }
  collect() {
    const out = {};
    for (const el of this.querySelectorAll('[data-p]')) {
      const p = el.dataset.p, t = el.dataset.t;
      let v = t === 'bool' ? el.checked : t === 'num' ? (el.value === '' ? undefined : Number(el.value)) : el.value;
      if (v === undefined) continue;
      if (p === 'frames.count') { const cur = (get(state.config, 'frames.positions') || []).length; if (v !== cur) set(out, 'frames.positions', evenPositions(v)); continue; }
      if (v !== get(state.config, p)) set(out, p, v);
    }
    return out;
  }
  async save(run) {
    const err = this.querySelector('.cfg-err'); err.hidden = true;
    const patch = this.collect();
    try {
      if (Object.keys(patch).length) { const r = await api.putConfig(state.slug, patch); state.config = r.config; toast('Settings saved', 'success'); }
      else toast('No changes to save', 'info');
      this.dirty = false; this.render(); refreshProject();
      if (run) runDetect({ force: true });
    } catch (e) { err.hidden = false; err.textContent = e.message; toast(e.message, 'error'); }
  }
}
customElements.define('vs-config-form', VsConfigForm);
