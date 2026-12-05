// Persisted UI preferences (localStorage), tolerant of storage being unavailable.
const KEY = 'vs.prefs.v1';
const DEFAULTS = {
  tlFit: true, tlPps: 20, tlFollow: true, tlHeight: 222, inspW: 264, sideW: 150,
  shotsView: 'grid', centerView: 'player', sort: 'index', sortDir: 1, loop: false, muted: false, hidden: false,
};
let saved = null;
function stored() {
  if (saved) return saved;
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { saved = {}; }
  return saved;
}
export const prefs = {
  get: (k) => (k in stored() ? stored()[k] : DEFAULTS[k]),
  /** Only explicit user choices are persisted, so changed defaults reach existing users. */
  set(k, v) { stored()[k] = v; try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* ignore */ } },
};
