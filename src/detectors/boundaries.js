/**
 * Enforce a minimum shot duration by dropping the weakest removable boundary next to the shortest offending shot.
 * boundaries: [{time, strength}], sorted or not. `locked` = Set of times that may never be removed.
 */
export function enforceMinDuration(boundaries, { start, end, minDuration, locked = new Set() }) {
  const b = [...boundaries].sort((x, y) => x.time - y.time);
  if (!(minDuration > 0)) return b;
  const isLocked = (x) => locked.has(x.time);
  for (;;) {
    let worst = -1, worstDur = Infinity;
    for (let i = 0; i <= b.length; i++) {
      const s = i === 0 ? start : b[i - 1].time, e = i === b.length ? end : b[i].time;
      const d = e - s;
      if (d + 1e-9 < minDuration && d < worstDur) {
        const left = i > 0 && !isLocked(b[i - 1]), right = i < b.length && !isLocked(b[i]);
        if (left || right) { worst = i; worstDur = d; }
      }
    }
    if (worst < 0) return b;
    const left = worst > 0 && !isLocked(b[worst - 1]) ? worst - 1 : -1;
    const right = worst < b.length && !isLocked(b[worst]) ? worst : -1;
    let drop;
    if (left >= 0 && right >= 0) drop = b[left].strength <= b[right].strength ? left : right;
    else drop = left >= 0 ? left : right;
    b.splice(drop, 1);
  }
}
