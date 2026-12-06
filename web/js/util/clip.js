// Clipboard helper: navigator.clipboard when available (localhost is a secure context), execCommand fallback otherwise.
import { toast } from '../store.js';

/** Copy text and toast the result. Returns true on success. `last` keeps the most recent copy for debugging. */
export async function copyText(text, what = 'text') {
  const t = String(text ?? '');
  let ok = false;
  try { await navigator.clipboard.writeText(t); ok = true; } catch { ok = legacyCopy(t); }
  copyText.last = t;
  if (ok) toast(`Copied ${what} (${t.length.toLocaleString()} characters)`, 'success', { timeout: 2200 });
  else toast(`Could not copy ${what}: the browser blocked clipboard access. Select the text and copy it manually.`, 'error');
  return ok;
}
function legacyCopy(t) {
  const ta = document.createElement('textarea');
  ta.value = t; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;left:-9999px;top:0';
  document.body.append(ta); ta.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove(); return ok;
}
