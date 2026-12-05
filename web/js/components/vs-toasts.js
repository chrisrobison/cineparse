import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';

/** Toast stack (aria-live). Messages arrive over the bus `toast` topic. */
class VsToasts extends VsElement {
  init() {
    this.setAttribute('aria-live', 'polite');
    this.setAttribute('role', 'status');
    this.sub('toast', (t) => this.add(t));
  }
  add({ message, kind = 'info', timeout }) {
    const el = document.createElement('div');
    el.className = `toast toast-${kind}`;
    el.innerHTML = `<span class="toast-msg">${esc(message)}</span><button class="toast-x" aria-label="Dismiss notification">&times;</button>`;
    const kill = () => { el.classList.add('out'); setTimeout(() => el.remove(), 180); };
    el.querySelector('button').onclick = kill;
    this.append(el);
    while (this.children.length > 5) this.firstChild.remove();
    setTimeout(kill, timeout ?? (kind === 'error' ? 9000 : 4500));
  }
}
customElements.define('vs-toasts', VsToasts);
