// Continuity validation data layer. Latest validation per take comes from GET /validate; nothing is invented client-side.
import { api } from './api.js';
import { state, bus, onServerEvent } from './store.js';
import { esc } from './util/dom.js';

export const val = { list: [], byTake: new Map(), loaded: false, cross: new Map() };
export const SEV_ORDER = { fail: 0, rejected: 0, warn: 1, unknown: 2, pass: 3, accepted: 3 };
export const SEV_ICON = { pass: '&#10003;', accepted: '&#10003;', warn: '!', fail: '&#10007;', rejected: '&#10007;', unknown: '?' };
export const SEV_HELP = { pass: 'Passed', warn: 'Warning: worth a look', fail: 'Failed', unknown: 'Unknown: the evidence cannot show it (never counted as a pass)', accepted: 'You accepted this take despite its checks', rejected: 'You rejected this take' };
export const valBadge = (s) => `<span class="vbadge vb-${esc(s || 'unknown')}" title="${esc(SEV_HELP[s] || s || '')}"><i aria-hidden="true">${SEV_ICON[s] || '?'}</i> ${esc(s || 'unknown')}</span>`;
export const basisTag = (b) => `<span class="basis basis-${esc(b || 'unknown')}" title="${b === 'observed' ? 'Measured or seen directly in the take' : 'Inferred by a model from sampled frames: not a measurement'}">${esc(b || 'unknown')}</span>`;
export const worst = (arr) => arr.reduce((w, s) => (w == null || (SEV_ORDER[s] ?? 9) < (SEV_ORDER[w] ?? 9) ? s : w), null);

let n = 0;
export async function loadValidations() {
  if (!state.slug) return;
  const slug = state.slug, my = ++n;
  try {
    const r = await api.validations(slug); if (slug !== state.slug || my !== n) return;
    val.list = r.validations || []; val.byTake = new Map(val.list.map((v) => [v.take_id, v])); val.loaded = true; bus.emit('val:list');
  } catch (e) { console.warn('[val]', e.message); }
}
export function putValidation(v) {
  if (!v) return;
  val.byTake.set(v.take_id, v); val.list = [...val.byTake.values()]; val.loaded = true; bus.emit('val:list');
}
bus.on('project', (e) => {
  if (e.kind === 'closed' || e.kind === 'loading') { Object.assign(val, { list: [], byTake: new Map(), loaded: false, cross: new Map() }); bus.emit('val:list'); }
  if (e.kind === 'loaded' && state.slug) loadValidations();
});
let t;
bus.on('val:updated', (d) => {
  clearTimeout(t); t = setTimeout(async () => {
    if (!state.slug || !d?.take_id) return loadValidations();
    try { putValidation((await api.valTakeGet(state.slug, d.take_id)).validation); } catch { loadValidations(); }
  }, 150);
});
onServerEvent(() => {});
