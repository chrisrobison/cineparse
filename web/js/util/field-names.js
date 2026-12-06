// Every form control gets an id or name (Chrome reports "A form field element should have an id or name attribute", and autofill/label tooling needs one).
// Controls are created from templates all over the app, so this guarantees it for ones that did not set a name themselves:
// derived from data-f / data-k, the first class, the aria-label or the wrapping label text, in that order. Existing names and ids are never changed.
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
export function nameFor(el) {
  const label = el.getAttribute('aria-label') || el.closest('label')?.textContent || '';
  return slug(el.dataset?.f || el.dataset?.k || el.dataset?.role || [...el.classList].find((c) => !/^(inl|small|btn|mono|dim)$/.test(c)) || label || el.type || el.tagName) || 'field';
}
export function ensureNames(root = document) {
  for (const el of root.querySelectorAll?.('input:not([type=hidden]):not([type=radio]),select,textarea') ?? []) if (!el.id && !el.name) el.name = nameFor(el);
  if (root.matches?.('input:not([type=hidden]):not([type=radio]),select,textarea') && !root.id && !root.name) root.name = nameFor(root);
}
export function watchFieldNames() {
  ensureNames();
  new MutationObserver((muts) => { for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) ensureNames(n); }).observe(document.body, { childList: true, subtree: true });
}
