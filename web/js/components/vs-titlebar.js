import { VsElement } from '../util/element.js';
import { esc, icon } from '../util/dom.js';
import { state, duration, setSource } from '../store.js';
import { clock } from '../util/time.js';
import { showShortcuts } from '../ui.js';

class VsTitlebar extends VsElement {
  init() {
    ['project', 'route', 'sse', 'shots'].forEach((t) => this.sub(t, () => this.render()));
    this.listen(this, 'change', (e) => { if (e.target.matches('.src-sel')) setSource(e.target.value); });
    this.listen(this, 'click', (e) => { if (e.target.closest('.tb-help')) showShortcuts(); });
  }
  render() {
    const p = state.project;
    const sse = state.slug ? state.sse : 'idle';
    const lost = sse === 'lost' || sse === 'connecting';
    this.innerHTML = `
      <span class="dots" aria-hidden="true"><i style="background:#ef6767"></i><i style="background:#e4b957"></i><i style="background:#62bb87"></i></span>
      <a class="tb-title" href="#/" title="All projects">VIDEO BREAKDOWN STUDIO</a>
      <span class="tb-spacer"></span>
      ${lost ? `<span class="conn conn-lost" role="status" title="Live updates are disconnected; retrying automatically"><i></i>${sse === 'connecting' ? 'Connecting…' : 'Connection lost, reconnecting…'}</span>` : state.slug ? '<span class="conn conn-ok" title="Live updates connected"><i></i>Live</span>' : ''}
      ${state.sources.length > 1 ? `<select class="src-sel" aria-label="Source video">${state.sources.map((s) => `<option value="${esc(s.id)}" ${s.id === state.sourceId ? 'selected' : ''}>${esc(s.filename)}</option>`).join('')}</select>` : ''}
      ${p ? `<span class="tb-project">${esc(p.name)} · ${clock(duration())}</span>` : '<span class="tb-project dim">No project open</span>'}
      <button class="btn btn-icon tb-help" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">${icon('help', 16)}</button>`;
  }
}
customElements.define('vs-titlebar', VsTitlebar);
