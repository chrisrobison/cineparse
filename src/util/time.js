/** seconds -> HH:MM:SS.mmm */
export function timecode(sec, ms = true) {
  if (sec == null || Number.isNaN(sec)) return '';
  const neg = sec < 0; sec = Math.abs(sec);
  const total = Math.round(sec * 1000);
  const h = Math.floor(total / 3600000), m = Math.floor(total / 60000) % 60, s = Math.floor(total / 1000) % 60, f = total % 1000;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${neg ? '-' : ''}${p(h)}:${p(m)}:${p(s)}${ms ? '.' + p(f, 3) : ''}`;
}
export const round6 = (n) => Math.round(n * 1e6) / 1e6;
/** parse "12.5", "00:01:02.5", "1:02" -> seconds */
export function parseTime(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string' || !v.trim()) throw new Error(`invalid time: ${v}`);
  const parts = v.trim().split(':').map(Number);
  if (parts.some((x) => Number.isNaN(x))) throw new Error(`invalid time: ${v}`);
  return parts.reduce((a, x) => a * 60 + x, 0);
}
export function parseRange(v) {
  if (v && typeof v === 'object') return { from: parseTime(v.from), to: parseTime(v.to) };
  const m = /^(.+?)-(.+)$/.exec(String(v));
  if (!m) throw new Error(`invalid range "${v}", expected a-b (seconds or hh:mm:ss)`);
  const r = { from: parseTime(m[1]), to: parseTime(m[2]) };
  if (!(r.to > r.from)) throw new Error('range end must be greater than start');
  return r;
}
/** binary search: first index with arr[i] >= x */
export function lowerBound(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}
/** nearest value in sorted Float64Array */
export function nearestIndex(arr, x) {
  if (!arr.length) return -1;
  const i = lowerBound(arr, x);
  if (i === 0) return 0;
  if (i >= arr.length) return arr.length - 1;
  return x - arr[i - 1] <= arr[i] - x ? i - 1 : i;
}
