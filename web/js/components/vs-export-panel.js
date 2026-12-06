import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast } from '../store.js';
import { bytes, clockTime } from '../util/time.js';

const FORMATS = [
  ['json', 'JSON', 'Full shot list with metadata and frames'], ['csv', 'CSV', 'Spreadsheet of shots'], ['otio', 'OTIO', 'OpenTimelineIO cut list'],
  ['ffmpeg', 'FFmpeg list', 'ffconcat / scripts (written as a folder)'], ['html', 'HTML report', 'Standalone visual report'], ['bundle', 'Bundle', 'Everything in one folder (runs as a job)'],
];
const SEM_FORMATS = [
  ['scenes_csv', 'Scenes CSV', 'One row per scene: times, shots, locations, characters'], ['catalog_json', 'Catalog JSON', 'All assets with links, merged and rejected included'], ['catalog_csv', 'Catalog CSV', 'Asset list as a spreadsheet'],
  ['srt', 'SRT subtitles', 'Speech lines as SubRip'], ['vtt', 'VTT subtitles', 'Speech lines as WebVTT'], ['transcript', 'Transcript JSON', 'All dialogue lines, words and speakers'],
];
const PROD_FORMATS = [
  ['prompts', 'Prompts batch', 'All active prompts: JSON, CSV, text files'], ['storyboard_html', 'Storyboard HTML', 'Contact-sheet pages as HTML'], ['storyboard_pdf', 'Storyboard PDF', 'Contact-sheet pages as PDF'],
  ['continuity_bible', 'Continuity bible', 'Canon of assets, wardrobe and references'], ['styles_json', 'Styles JSON', 'Presets and custom styles with versions'], ['media_manifest', 'Media manifest', 'Imported takes and media with checksums'],
];
const ASM_FORMATS = [['otio', 'Assembly OTIO', 'Latest assembly as an OpenTimelineO cut'], ['edl', 'Assembly EDL', 'CMX3600 edit list of the latest assembly'], ['ffmpeg', 'Assembly ffconcat', 'ffconcat list (picture only, cuts only)'], ['chapters', 'Assembly chapters', 'ffmetadata chapter file, one per scene']];

/** Export buttons + list of generated exports with download links. */
class VsExportPanel extends VsElement {
  init() {
    this.items = []; this.busy = null;
    this.innerHTML = '<div class="exp-btns"></div><div class="exp-msg dim" aria-live="polite"></div><div class="exp-list"></div>';
    this.sub('exports', () => this.load()); this.sub('job', () => this.load());
    this.sub('project', (e) => { if (e.kind === 'loaded') this.load(); });
    this.listen(this, 'click', (e) => { const b = e.target.closest('[data-f]'); if (b) this.run(b.dataset.f); });
    this.paint(); this.load();
  }
  async load() {
    if (!state.slug) return;
    try { this.items = (await api.exports(state.slug)).exports; } catch { this.items = []; }
    this.paintList();
  }
  async run(f) {
    this.busy = f; this.paint();
    try {
      if (f.startsWith('asm:')) { const r = await api.asmExport(state.slug, f.slice(4), 'latest'); this.querySelector('.exp-msg').innerHTML = `Exported the latest assembly as ${esc(f.slice(4))} to <span class="mono">${esc(r.rel)}</span> · <a href="${esc(r.url)}" download>download</a>`; toast(`${f.slice(4)} exported`, 'success'); this.busy = null; this.paint(); this.load(); return; }
      if (f === 'series') { const r = await api.seriesExport(state.slug, {}); this.querySelector('.exp-msg').innerHTML = `Series bible (${r.bible.entries.length} entries) written to <span class="mono">${esc(r.rel)}</span> · <a href="${esc(r.url)}" download="series-bible.json">download</a>`; toast('Series bible exported', 'success'); this.busy = null; this.paint(); this.load(); return; }
      const r = await api.exportProject(state.slug, f);
      this.querySelector('.exp-msg').innerHTML = f === 'bundle' ? 'Bundle export started; it will appear below when the job finishes.' : `Exported ${esc(f)} to <span class="mono">${esc(r.rel)}</span>${r.url ? ` · <a href="${esc(r.url)}" download>download</a>` : ''}`;
      if (f !== 'bundle') toast(`${f} exported`, 'success');
    } catch (e) { toast(e.message, 'error'); this.querySelector('.exp-msg').textContent = ''; }
    this.busy = null; this.paint(); this.load();
  }
  paint() {
    const disabled = !state.slug || (state.job.running && true);
    const btn = ([id, label, tip]) => `<button class="btn" data-f="${id}" title="${esc(tip)}" ${this.busy || disabled ? 'disabled' : ''}>${this.busy === id ? 'Exporting…' : label}</button>`;
    this.querySelector('.exp-btns').innerHTML = `<div class="exp-group"><h4>Shots</h4>${FORMATS.map(btn).join('')}</div><div class="exp-group"><h4>Scenes, assets and dialogue</h4>${SEM_FORMATS.map(btn).join('')}</div><div class="exp-group"><h4>Production</h4>${PROD_FORMATS.map(btn).join('')}</div><div class="exp-group"><h4>Assembly and series</h4>${ASM_FORMATS.map(([id, l, t]) => btn(['asm:' + id, l, t])).join('')}${btn(['series', 'Series bible', 'Cast and sets with stable ids, shareable between episodes'])}<span class="small dim">Assembly exports use the latest run; assemble first on the Assembly page.</span></div>`;
  }
  paintList() {
    this.paint();
    this.querySelector('.exp-list').innerHTML = this.items.length ? `<table class="tbl"><caption class="sr">Exports</caption><thead><tr><th>Name</th><th>Type</th><th>Size</th><th>Modified</th><th></th></tr></thead><tbody>${this.items.map((x) => `<tr><td class="mono">${esc(x.name)}</td><td>${x.type}</td><td>${x.type === 'file' ? bytes(x.size) : ''}</td><td>${clockTime(x.mtime)}</td><td>${x.url ? `<a class="btn btn-sm" href="${esc(x.url)}" download="${esc(x.name)}">Download</a>` : `<span class="dim">folder in project/exports</span>`}</td></tr>`).join('')}</tbody></table>` : '<p class="dim">No exports yet.</p>';
  }
}
customElements.define('vs-export-panel', VsExportPanel);
