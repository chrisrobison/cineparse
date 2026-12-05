import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';

/** In-page modal confirmation; replaces window.confirm. Driven by ui.confirmDialog(). */
class VsConfirm extends VsElement {
  init() {
    this.hidden = true;
    this.queue = [];
    this.sub('confirm', (o) => { this.queue.push(o); if (this.hidden) this.next(); });
  }
  next() {
    const o = this.queue.shift();
    if (!o) { this.hidden = true; this.cur = null; return; }
    this.cur = o; this.hidden = false;
    this.innerHTML = `<div class="modal-back"><div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="cf-t" aria-describedby="cf-m">
      <h3 id="cf-t">${esc(o.title || 'Are you sure?')}</h3><p id="cf-m">${esc(o.message || '')}</p>
      <div class="modal-actions"><button class="btn" data-a="no">${esc(o.cancelLabel || 'Cancel')}</button>
      <button class="btn ${o.danger ? 'btn-danger' : 'btn-primary'}" data-a="yes">${esc(o.confirmLabel || 'OK')}</button></div></div></div>`;
    this.prevFocus = document.activeElement;
    this.querySelector('[data-a=no]').focus();
    this.querySelector('.modal-back').onclick = (e) => { if (e.target.classList.contains('modal-back')) this.done(false); };
    this.querySelectorAll('button').forEach((b) => { b.onclick = () => this.done(b.dataset.a === 'yes'); });
    this.onkeydown = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.done(false); }
      if (e.key === 'Tab') { // focus trap
        const bs = [...this.querySelectorAll('button')];
        const i = bs.indexOf(document.activeElement);
        e.preventDefault(); bs[(i + (e.shiftKey ? bs.length - 1 : 1)) % bs.length].focus();
      }
    };
  }
  done(v) {
    const o = this.cur; this.innerHTML = ''; this.prevFocus?.focus?.();
    o?.resolve(v); this.next();
  }
}
customElements.define('vs-confirm', VsConfirm);
