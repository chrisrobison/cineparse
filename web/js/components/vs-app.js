import { VsElement } from '../util/element.js';
import { isTyping } from '../util/dom.js';
import { state, bus, prefs, applyRoute, navigate, seek, selectByOffset, selectShot, selectedShot, duration, frameDur, setRange, shotAt, toast } from '../store.js';
import { splitAtPlayhead, insertBoundaryAt, mergeShot, removeBoundaryOf, setReview } from '../actions.js';
import { showShortcuts, openRedetect } from '../ui.js';

const PAGE_TAG = { overview: 'vs-overview', shots: 'vs-shots-page', sheets: 'vs-sheets', export: 'vs-export-page', ai: 'vs-ai-page', scenes: 'vs-scenes-page', dialogue: 'vs-dialogue-page', production: 'vs-production-page', prompts: 'vs-prompts-page', generated: 'vs-media-page', styles: 'vs-styles-page', continuity: 'vs-continuity-page', storyboard: 'vs-storyboard-page', profiles: 'vs-profiles-page', generation: 'vs-gen-page', assembly: 'vs-assembly-page', batch: 'vs-batch-page' };
const ASSET_PAGES = new Set(['characters', 'locations', 'props', 'vehicles']);
const MEDIA_PAGES = new Set(['scenes', 'dialogue', 'production', ...ASSET_PAGES]);

/** Application shell: grid layout, page switching, splitters and global keyboard shortcuts. */
class VsApp extends VsElement {
  init() {
    this.style.setProperty('--insp-w', `${prefs.get('inspW')}px`);
    this.style.setProperty('--tl-h', `${prefs.get('tlHeight')}px`);
    this.style.setProperty('--side-w', `${prefs.get('sideW')}px`);
    this.innerHTML = `
      <header class="titlebar"><vs-titlebar></vs-titlebar></header>
      <nav class="sidebar"><vs-sidebar></vs-sidebar></nav>
      <main class="main" id="main" tabindex="-1"><div class="page" id="page"></div></main>
      <div class="split split-v" data-split="insp" role="separator" aria-orientation="vertical" aria-label="Resize inspector"></div>
      <aside class="inspector" aria-label="Shot inspector"><vs-inspector></vs-inspector></aside>
      <div class="split split-h" data-split="tl" role="separator" aria-orientation="horizontal" aria-label="Resize timeline"></div>
      <section class="timeline" aria-label="Timeline"><vs-timeline></vs-timeline></section>
      <vs-toasts></vs-toasts><vs-confirm></vs-confirm><vs-shortcuts></vs-shortcuts><vs-lightbox></vs-lightbox><vs-file-browser></vs-file-browser><vs-redetect></vs-redetect><vs-gen-modal></vs-gen-modal><vs-dialog></vs-dialog>`;
    this.page = this.querySelector('#page');
    this.sub('route', () => this.route());
    this.sub('project', (e) => { if (e.kind === 'loading' || e.kind === 'loaded') this.setBusy(); });
    this.listen(document, 'keydown', (e) => this.key(e));
    this.listen(this, 'pointerdown', (e) => { const s = e.target.closest('.split'); if (s) this.startSplit(e, s); });
    applyRoute();
  }
  setBusy() { this.toggleAttribute('data-loading', state.loadingProject); }

  route() {
    const { page } = state.route;
    const layout = page === 'home' ? 'home' : page === 'shots' || MEDIA_PAGES.has(page) ? 'workspace' : 'page';
    this.dataset.layout = layout; this.dataset.page = page;
    if (this.curPage === page) return;
    this.curPage = page;
    const tag = page === 'home' ? 'vs-welcome' : ASSET_PAGES.has(page) ? 'vs-assets-page' : PAGE_TAG[page] || 'vs-phase-page';
    const el = document.createElement(tag);
    if (ASSET_PAGES.has(page)) el.setAttribute('page', page);
    this.page.replaceChildren(el);
    document.title = page === 'home' ? 'Video Breakdown Studio' : `${page === 'ai' ? 'AI & Providers' : page === 'generated' ? 'Generated media' : page === 'generation' ? 'Generation console' : page[0].toUpperCase() + page.slice(1)} · Video Breakdown Studio`;
  }

  startSplit(e, el) {
    e.preventDefault();
    const kind = el.dataset.split, x0 = e.clientX, y0 = e.clientY;
    const w0 = prefs.get('inspW'), h0 = prefs.get('tlHeight');
    el.setPointerCapture(e.pointerId);
    const mv = (ev) => {
      if (kind === 'insp') { const w = Math.min(520, Math.max(200, w0 - (ev.clientX - x0))); this.style.setProperty('--insp-w', `${w}px`); prefs.set('inspW', w); }
      else { const h = Math.min(innerHeight * 0.6, Math.max(120, h0 - (ev.clientY - y0))); this.style.setProperty('--tl-h', `${h}px`); prefs.set('tlHeight', h); }
      bus.emit('ui', { resize: true });
    };
    const up = () => { el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); };
    el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up);
  }

  key(e) {
    if (e.defaultPrevented || isTyping() || e.ctrlKey || e.metaKey) return;
    if (document.querySelector('vs-confirm:not([hidden]),vs-dialog:not([hidden]),vs-lightbox:not([hidden]),vs-file-browser:not([hidden]),vs-redetect:not([hidden]),vs-gen-modal:not([hidden])')) return;
    const k = e.key;
    // the Production page owns J/K, arrows, Space and C (shot navigation and playing the original)
    if (state.route.page === 'production' && ['j', 'J', 'k', 'K', 'ArrowLeft', 'ArrowRight', ' ', 'c', 'C', 'l', 'L'].includes(k)) return;
    if (k === '?' || (k === '/' && e.shiftKey)) { e.preventDefault(); return showShortcuts(); }
    if (!state.slug) return;
    const fd = frameDur();
    const sel = selectedShot();
    const act = (fn) => { e.preventDefault(); fn(); };
    // Let focused buttons/links handle Space & Enter natively.
    const onBtn = ['BUTTON', 'A', 'SELECT', 'SUMMARY'].includes(document.activeElement?.tagName);
    switch (k) {
      case ' ': if (onBtn) return; return act(() => bus.emit('player:cmd', { cmd: 'toggle' }));
      case 'k': case 'K': return act(() => bus.emit('player:cmd', { cmd: 'pause' }));
      case 'l': case 'L': return act(() => bus.emit('player:cmd', { cmd: 'faster' }));
      case 'j': case 'J': return act(() => seek(state.time - (e.shiftKey ? 10 : 1), 'key'));
      case 'ArrowLeft': case 'ArrowRight': {
        if (document.activeElement?.closest?.('vs-shots, vs-sheets, input[type=range]') ) return;
        const dir = k === 'ArrowLeft' ? -1 : 1;
        return act(() => { bus.emit('player:cmd', { cmd: 'pause' }); const n = e.shiftKey ? 1 / fd : e.altKey ? 10 : 1; seek(Math.round(state.time / fd + 1e-6) * fd + dir * n * fd, 'key'); });
      }
      case '[': case ',': return act(() => this.shotStep(-1));
      case ']': case '.': return act(() => this.shotStep(1));
      case 'Home': if (document.activeElement?.closest?.('vs-shots')) return; return act(() => seek(0, 'key'));
      case 'End': if (document.activeElement?.closest?.('vs-shots')) return; return act(() => seek(duration(), 'key'));
      case 's': case 'S': return act(() => splitAtPlayhead());
      case 'b': case 'B': return act(() => insertBoundaryAt());
      case 'Enter': if (onBtn || document.activeElement?.closest?.('vs-shots')) return; return act(() => insertBoundaryAt());
      case 'Delete': case 'Backspace': return act(() => sel && removeBoundaryOf(sel.id));
      case 'm': case 'M': return act(() => sel && mergeShot(sel.id, e.shiftKey ? 'prev' : 'next'));
      case 'r': case 'R': return act(() => state.multi.size && setReview(state.multi, 'reviewed'));
      case 'i': case 'I': return act(() => setRange({ from: state.time, to: state.range ? Math.max(state.range.to, state.time + fd) : Math.min(duration(), state.time + 5) }));
      case 'o': case 'O': return act(() => setRange({ from: state.range ? Math.min(state.range.from, state.time - fd) : Math.max(0, state.time - 5), to: state.time }));
      case 'd': case 'D': return act(() => (state.range ? openRedetect(state.range) : toast('Select a time range first (drag on the timeline, or press I / O)', 'warn')));
      case '+': case '=': return act(() => bus.emit('timeline:cmd', { cmd: 'zoomIn' }));
      case '-': case '_': return act(() => bus.emit('timeline:cmd', { cmd: 'zoomOut' }));
      case '0': return act(() => bus.emit('timeline:cmd', { cmd: 'fit' }));
      case 'f': case 'F': return act(() => bus.emit('timeline:cmd', { cmd: 'follow' }));
      case 'Escape': if (state.range) return act(() => setRange(null)); return;
      default:
    }
  }
  shotStep(d) {
    const sh = shotAt(state.time);
    // "previous" inside a shot first rewinds to its start, like most players
    if (d < 0 && sh && state.time - sh.start > 0.25) return selectShot(sh.id, { origin: 'key' });
    selectByOffset(d);
  }
}
customElements.define('vs-app', VsApp);
