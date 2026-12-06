// Small DOM helpers shared by all components.
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
export const $ = (root, sel) => root.querySelector(sel);
export const $$ = (root, sel) => [...root.querySelectorAll(sel)];
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function debounce(fn, ms) {
  let t;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.cancel = () => clearTimeout(t);
  return d;
}

/** True when keyboard focus is in something that consumes typing. */
export function isTyping(el = document.activeElement) {
  if (!el) return false;
  const root = el.shadowRoot?.activeElement || el;
  const tag = root.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !['range', 'checkbox', 'radio', 'button'].includes(root.type);
  return !!root.isContentEditable;
}

const ICONS = {
  play: '<path d="M5 3l9 5-9 5z" fill="currentColor"/>',
  pause: '<path d="M4 3h3v10H4zM9 3h3v10H9z" fill="currentColor"/>',
  prev: '<path d="M3 3h2v10H3zM13 3v10L6 8z" fill="currentColor"/>',
  next: '<path d="M11 3h2v10h-2zM3 3l7 5-7 5z" fill="currentColor"/>',
  stepb: '<path d="M10 3L4 8l6 5z" fill="currentColor"/>',
  stepf: '<path d="M6 3l6 5-6 5z" fill="currentColor"/>',
  plus: '<path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" fill="none"/>',
  minus: '<path d="M3 8h10" stroke="currentColor" stroke-width="1.6" fill="none"/>',
  fit: '<path d="M2 8h12M2 8l3-3M2 8l3 3M14 8l-3-3M14 8l-3 3" stroke="currentColor" stroke-width="1.4" fill="none"/>',
  loop: '<path d="M3 7V6a2 2 0 012-2h6l-2-2M13 9v1a2 2 0 01-2 2H5l2 2" stroke="currentColor" stroke-width="1.4" fill="none"/>',
  mute: '<path d="M2 6h3l4-3v10l-4-3H2z" fill="currentColor"/><path d="M11 5.5a3.5 3.5 0 010 5" stroke="currentColor" stroke-width="1.4" fill="none"/>',
  muted: '<path d="M2 6h3l4-3v10l-4-3H2z" fill="currentColor"/><path d="M11 6l4 4M15 6l-4 4" stroke="currentColor" stroke-width="1.4" fill="none"/>',
  grid: '<path d="M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z" fill="currentColor"/>',
  list: '<path d="M2 3h12v2H2zM2 7h12v2H2zM2 11h12v2H2z" fill="currentColor"/>',
  close: '<path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.6" fill="none"/>',
  help: '<text x="8" y="12" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">?</text>',
  split: '<path d="M8 1v14M3 5l3 3-3 3M13 5l-3 3 3 3" stroke="currentColor" stroke-width="1.4" fill="none"/>',
  merge: '<path d="M1 8h5M15 8h-5M4 5l3 3-3 3M12 5L9 8l3 3" stroke="currentColor" stroke-width="1.4" fill="none"/>',
  follow: '<path d="M8 2v12M8 2L5 5M8 2l3 3M2 14h12" stroke="currentColor" stroke-width="1.4" fill="none"/>',
};
export const icon = (name, size = 14) => `<svg class="ic" viewBox="0 0 16 16" width="${size}" height="${size}" aria-hidden="true">${ICONS[name] || ''}</svg>`;
/** Idempotent icon swap for a button. Rewriting innerHTML on every paint detaches the SVG a user pressed on, so the click retargets away from the button and is lost. */
export function setIcon(el, name, size = 14) {
  const key = `${name}:${size}`;
  if (el.dataset.icon === key) return;
  el.dataset.icon = key; el.innerHTML = icon(name, size);
}

