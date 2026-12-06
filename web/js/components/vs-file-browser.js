import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { bytes, ago } from '../util/time.js';

/** Modal server-side file browser backed by GET /api/fs. Driven by ui.pickFile(). */
class VsFileBrowser extends VsElement {
  init() {
    this.hidden = true; this.hiddenFiles = false; this.data = null; this.sel = '';
    this.sub('filebrowser', ({ resolve, title, hint, dirs }) => this.open(resolve, { title, hint, dirs }));
  }
  async open(resolve, { title, hint, dirs } = {}) {
    this.dirs = !!dirs;
    this.resolve = resolve; this.hidden = false; this.prevFocus = document.activeElement; this.sel = ''; this.err = '';
    this.innerHTML = `<div class="modal-back"><div class="modal modal-wide fb" role="dialog" aria-modal="true" aria-labelledby="fb-t">
      <div class="modal-head"><h3 id="fb-t">${esc(title || 'Choose a video on the server')}</h3><button class="btn btn-icon fb-x" aria-label="Close">&times;</button></div>
      <div class="fb-path"><button class="btn btn-sm fb-up">Up</button><button class="btn btn-sm fb-roots">Roots</button><span class="fb-crumb mono"></span><label class="inl"><input type="checkbox" class="fb-hid"> hidden</label></div>
      <div class="fb-list" role="listbox" tabindex="0" aria-label="Files and folders"></div>
      ${hint ? `<p class="dim small fb-hint">${esc(hint)}</p>` : ''}<div class="fb-err" role="alert"></div>
      <div class="fb-foot"><input class="fb-sel mono" type="text" aria-label="Selected file path" placeholder="/absolute/path/to/video.mp4">${dirs ? '<button class="btn fb-dir" title="Use the folder that is currently open">Use this folder</button>' : ''}<button class="btn fb-cancel">Cancel</button><button class="btn btn-primary fb-ok" disabled>Choose</button></div></div></div>`;
    const q = (s) => this.querySelector(s);
    q('.fb-x').onclick = q('.fb-cancel').onclick = () => this.done(null);
    q('.modal-back').onclick = (e) => { if (e.target.classList.contains('modal-back')) this.done(null); };
    q('.fb-up').onclick = () => this.go(this.data?.parent);
    q('.fb-roots').onclick = () => this.go(null);
    q('.fb-hid').onchange = (e) => { this.hiddenFiles = e.target.checked; this.go(this.data?.path ?? null); };
    q('.fb-ok').onclick = () => this.done(q('.fb-sel').value.trim());
    if (q('.fb-dir')) q('.fb-dir').onclick = () => this.data?.path && this.done(this.data.path);
    q('.fb-sel').oninput = (e) => { q('.fb-ok').disabled = !e.target.value.trim(); };
    q('.fb-sel').onkeydown = (e) => { if (e.key === 'Enter' && e.target.value.trim()) this.done(e.target.value.trim()); };
    q('.fb-list').onclick = (e) => this.pick(e, false);
    q('.fb-list').ondblclick = (e) => this.pick(e, true);
    q('.fb-list').onkeydown = (e) => { if (e.key === 'Enter') { const a = document.activeElement; a?.click?.(); } };
    this.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); this.done(null); } };
    let start = null; try { start = localStorage.getItem('vs.lastDir'); } catch { /* ignore */ }
    await this.go(start, true);
  }
  async go(path, fallbackRoots) {
    try {
      this.data = await api.fs(path || undefined, this.hiddenFiles);
      this.err = ''; try { if (this.data.path) localStorage.setItem('vs.lastDir', this.data.path); } catch { /* ignore */ }
    } catch (e) {
      if (fallbackRoots) return this.go(null);
      this.err = e.message;
    }
    this.paint();
  }
  paint() {
    const q = (s) => this.querySelector(s); if (!q('.fb-list')) return;
    const d = this.data;
    q('.fb-crumb').textContent = d?.path || '(allowed roots)';
    q('.fb-up').disabled = !d?.parent;
    q('.fb-err').textContent = this.err;
    const rows = (d?.entries || []).map((en) => en.type === 'dir'
      ? `<button class="fb-row dir" role="option" data-p="${esc(en.path)}" data-t="dir"><span class="fb-ic">&#128193;</span><span>${esc(en.name)}</span></button>`
      : `<button class="fb-row vid" role="option" data-p="${esc(en.path)}" data-t="video"><span class="fb-ic">&#127916;</span><span>${esc(en.name)}</span><span class="dim">${bytes(en.size)} · ${ago(en.mtime)}</span></button>`);
    q('.fb-list').innerHTML = rows.join('') || '<div class="dim empty-inline">No folders or videos here.</div>';
  }
  pick(e, dbl) {
    const b = e.target.closest('.fb-row'); if (!b) return;
    if (b.dataset.t === 'dir') return this.go(b.dataset.p);
    this.querySelector('.fb-sel').value = b.dataset.p; this.querySelector('.fb-ok').disabled = false;
    this.querySelectorAll('.fb-row.on').forEach((x) => x.classList.remove('on')); b.classList.add('on');
    if (dbl) this.done(b.dataset.p);
  }
  done(v) { const r = this.resolve; this.resolve = null; this.hidden = true; this.innerHTML = ''; this.prevFocus?.focus?.(); r?.(v); }
}
customElements.define('vs-file-browser', VsFileBrowser);
