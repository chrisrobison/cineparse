import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';

/**
 * Consistent empty / not-yet-available state.
 * Attributes: phase ("Phase 2"), heading, description. Child <ul> / <div slot> content is kept below the text.
 * Properties: items (string[]) rendered as a bullet list of what that phase will provide.
 */
class VsEmptyState extends VsElement {
  static get observedAttributes() { return ['phase', 'heading', 'description']; }
  attributeChangedCallback() { if (this.isConnected) this.render(); }
  render() {
    const extra = this._extra ?? (this._extra = [...this.children]);
    const items = this.items || [];
    this.innerHTML = `<div class="empty-card">
      ${this.getAttribute('phase') ? `<span class="phase-badge">${esc(this.getAttribute('phase'))}</span>` : ''}
      <h3>${esc(this.getAttribute('heading') || '')}</h3>
      <p>${esc(this.getAttribute('description') || '')}</p>
      ${items.length ? `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}
      <div class="empty-extra"></div></div>`;
    const slot = this.querySelector('.empty-extra');
    extra.forEach((c) => slot.append(c));
  }
}
customElements.define('vs-empty-state', VsEmptyState);
