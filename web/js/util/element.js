/** Base class: light-DOM custom element with auto-unsubscribing helpers. */
import { bus } from '../store.js';
export class VsElement extends HTMLElement {
  connectedCallback() {
    this._offs = [];
    this.init?.();
    this.render?.();
  }
  disconnectedCallback() {
    (this._offs || []).forEach((f) => f());
    this._offs = [];
    this.cleanup?.();
  }
  sub(topic, fn) { this._offs.push(bus.on(topic, fn)); }
  listen(target, ev, fn, opts) { target.addEventListener(ev, fn, opts); this._offs.push(() => target.removeEventListener(ev, fn, opts)); }
}
