import { VsElement } from '../util/element.js';
import { prefs, bus, state } from '../store.js';

/** Shots workspace: toggles between the video player and the shot browser (centre column). */
class VsShotsPage extends VsElement {
  init() {
    this.innerHTML = `
      <div class="seg" role="tablist" aria-label="Centre view">
        <button role="tab" data-v="player">Player</button><button role="tab" data-v="browser">Browser</button>
        <span class="seg-info dim"></span>
      </div>
      <div class="shots-pane"><vs-player></vs-player><vs-shots hidden></vs-shots></div>`;
    this.listen(this, 'click', (e) => { const b = e.target.closest('.seg[role=tablist] button'); if (b) this.setView(b.dataset.v); });
    this.listen(this, 'open-player', () => this.setView('player'));
    this.sub('shots', () => this.info());
    this.sub('selection', () => this.info());
    this.setView(prefs.get('centerView') === 'browser' ? 'browser' : 'player');
  }
  setView(v) {
    prefs.set('centerView', v);
    this.querySelector('vs-player').hidden = v !== 'player';
    this.querySelector('vs-shots').hidden = v !== 'browser';
    if (v !== 'player') bus.emit('player:cmd', { cmd: 'pause' });
    this.querySelectorAll('.seg[role=tablist] button').forEach((b) => { b.classList.toggle('on', b.dataset.v === v); b.setAttribute('aria-selected', b.dataset.v === v); });
    bus.emit('ui', { view: v });
    if (v === 'browser') this.querySelector('vs-shots').activate?.();
    this.info();
  }
  info() { const s = this.querySelector('.seg-info'); if (s) s.textContent = `${state.shots.length} shots`; }
}
customElements.define('vs-shots-page', VsShotsPage);
