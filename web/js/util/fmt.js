// Formatting helpers for Phase 2 data (provenance tags, enums, money, colours).
import { esc } from './dom.js';

/** Analysis leaves are `{value, basis, note?}`; tolerate bare values. */
export const tv = (t) => (t && typeof t === 'object' && !Array.isArray(t) && 'value' in t ? t.value : t ?? null);
export const tb = (t) => (t && typeof t === 'object' && !Array.isArray(t) ? t.basis || 'unknown' : 'unknown');
export const isUnknownTag = (t) => { const v = tv(t); return v == null || v === '' || v === 'unknown' || tb(t) === 'unknown'; };
/** observed value or null (unknown never counts as a value; used by filters/timeline) */
export const known = (t) => (isUnknownTag(t) ? null : tv(t));
export const human = (v) => { const s = String(v ?? '').replace(/_/g, ' '); return s ? s[0].toUpperCase() + s.slice(1) : ''; };

const BASIS_TIP = { observed: 'Observed directly in the frames', inferred: 'Inferred (not directly visible)', unknown: 'Unknown: the evidence does not support a value' };
export const basisBadge = (t, basis) => {
  const b = basis || (isUnknownTag(t) ? 'unknown' : tb(t));
  return `<span class="basis basis-${b}" title="${esc(BASIS_TIP[b] || b)}${t?.note ? ' · ' + esc(t.note) : ''}">${b}</span>`;
};
/** Render a tag value: unknown shows a muted dash, otherwise humanised text. */
export const tagText = (t, fmt = human) => (isUnknownTag(t) ? '<span class="unk">unknown</span>' : esc(fmt(tv(t))));

export function money(n, { unpriced = 'unpriced' } = {}) {
  if (n == null) return `<span class="unk" title="No price configured for this model; never guessed">${unpriced}</span>`;
  if (n === 0) return '$0.00';
  return `$${n < 0.01 ? n.toFixed(4) : n < 1 ? n.toFixed(3) : n.toFixed(2)}`;
}
export const moneyText = (n) => (n == null ? 'unpriced' : n === 0 ? '$0.00' : `$${n < 0.01 ? n.toFixed(4) : n < 1 ? n.toFixed(3) : n.toFixed(2)}`);
export const num = (n) => (n == null ? '-' : Number(n).toLocaleString());

export function hue(str) {
  let h = 0; for (const c of String(str ?? '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}
export const hslFor = (str, l = 42, s = 42) => `hsl(${hue(str)} ${s}% ${l}%)`;

export const ENUMS = {
  framing: ['extreme_wide', 'wide', 'full', 'medium_wide', 'medium', 'medium_close', 'close_up', 'extreme_close_up', 'over_the_shoulder', 'insert'],
  angle: ['eye_level', 'low', 'high', 'overhead', 'dutch'],
  movement: ['static', 'pan', 'tilt', 'zoom', 'dolly', 'tracking', 'handheld', 'crane'],
  lens: ['wide', 'normal', 'telephoto', 'macro', 'fisheye'],
  light_type: ['natural', 'artificial', 'mixed', 'practical', 'neon', 'firelight', 'moonlight'],
  light_quality: ['hard', 'soft', 'high_key', 'low_key', 'flat', 'dramatic'],
  light_dir: ['front', 'back', 'side', 'top', 'bottom', 'ambient', 'mixed'],
  tod: ['dawn', 'morning', 'day', 'afternoon', 'dusk', 'night'],
  ie: ['interior', 'exterior', 'mixed'],
};

/** Plural-safe asset type label */
export const TYPE_LABEL = { character: 'Character', wardrobe_variant: 'Wardrobe variant', location: 'Location', location_variant: 'Location variant', interior_set: 'Interior set', exterior_set: 'Exterior set', prop: 'Prop', vehicle: 'Vehicle', creature: 'Creature', background_element: 'Background element' };
export const ALL_TYPES = Object.keys(TYPE_LABEL);
/** Which asset types each asset page shows by default */
export const PAGE_TYPES = {
  characters: ['character', 'wardrobe_variant', 'creature'],
  locations: ['location', 'location_variant', 'interior_set', 'exterior_set'],
  props: ['prop', 'background_element'],
  vehicles: ['vehicle'],
};
export const typePage = (type) => Object.keys(PAGE_TYPES).find((p) => PAGE_TYPES[p].includes(type)) || 'characters';

/** Deep-clone helper for JSON-ish data */
export const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));

export function download(url, name) {
  const a = document.createElement('a'); a.href = url; if (name) a.download = name; document.body.append(a); a.click(); a.remove();
}
