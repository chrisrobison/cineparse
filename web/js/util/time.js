const p2 = (n) => String(Math.floor(n)).padStart(2, '0');
/** HH:MM:SS.mmm */
export function tc(sec, ms = true) {
  if (sec == null || !Number.isFinite(sec)) return '--:--:--';
  const neg = sec < 0; sec = Math.abs(sec);
  const total = Math.round(sec * 1000);
  const h = Math.floor(total / 3600000), m = Math.floor(total / 60000) % 60, s = Math.floor(total / 1000) % 60, f = total % 1000;
  return `${neg ? '-' : ''}${p2(h)}:${p2(m)}:${p2(s)}${ms ? '.' + String(f).padStart(3, '0') : ''}`;
}
/** M:SS or H:MM:SS */
export function clock(sec) {
  if (sec == null || !Number.isFinite(sec)) return '--:--';
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return h ? `${h}:${p2(m)}:${p2(s)}` : `${p2(m)}:${p2(s)}`;
}
export const dur = (s) => (s == null ? '-' : s >= 60 ? `${Math.floor(s / 60)}m ${(s % 60).toFixed(1)}s` : `${s.toFixed(2)} sec`);
export const pad4 = (n) => String(n).padStart(4, '0');
export function bytes(n) {
  if (n == null) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
export function ago(iso) {
  if (!iso) return '';
  const d = (Date.now() - Date.parse(iso)) / 1000;
  if (d < 60) return 'just now';
  if (d < 3600) return `${Math.floor(d / 60)} min ago`;
  if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}
export const clockTime = (iso) => (iso ? new Date(iso).toLocaleTimeString() : '');
/** Parse "12.5", "1:02.5" or "01:02:03.250" into seconds (NaN when invalid). */
export function parseTc(s) {
  if (typeof s === 'number') return s;
  const t = String(s ?? '').trim(); if (!t) return NaN;
  const p = t.split(':').map(Number);
  if (p.some((x) => Number.isNaN(x)) || p.length > 3) return NaN;
  return p.reduce((a, x) => a * 60 + x, 0);
}
