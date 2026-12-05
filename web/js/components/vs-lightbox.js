import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';

/** Full-size frame viewer. items: [{url, caption}] */
class VsLightbox extends VsElement {
  init() { this.hidden = true; this.sub('lightbox', (o) => this.open(o.items, o.index)); }
  open(items, i = 0) { this.items = items; this.i = i; this.hidden = false; this.prevFocus = document.activeElement; this.draw(); }
  draw() {
    const it = this.items[this.i];
    this.innerHTML = `<div class="modal-back lb"><div class="lb-box" role="dialog" aria-modal="true" aria-label="Frame viewer">
      <img src="${esc(it.url)}" alt="${esc(it.caption || 'frame')}"><div class="lb-cap">${esc(it.caption || '')} (${this.i + 1}/${this.items.length})</div>
      <button class="btn lb-prev" aria-label="Previous frame">&lsaquo;</button><button class="btn lb-next" aria-label="Next frame">&rsaquo;</button>
      <button class="btn lb-close" aria-label="Close viewer">&times;</button></div></div>`;
    this.querySelector('.lb-close').focus();
    this.querySelector('.lb-close').onclick = () => this.close();
    this.querySelector('.lb-prev').onclick = () => this.step(-1);
    this.querySelector('.lb-next').onclick = () => this.step(1);
    this.querySelector('.modal-back').onclick = (e) => { if (e.target.classList.contains('modal-back')) this.close(); };
    this.onkeydown = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); this.close(); }
      if (e.key === 'ArrowLeft') { e.stopPropagation(); this.step(-1); }
      if (e.key === 'ArrowRight') { e.stopPropagation(); this.step(1); }
    };
  }
  step(d) { this.i = (this.i + d + this.items.length) % this.items.length; this.draw(); }
  close() { this.hidden = true; this.innerHTML = ''; this.prevFocus?.focus?.(); }
}
customElements.define('vs-lightbox', VsLightbox);
