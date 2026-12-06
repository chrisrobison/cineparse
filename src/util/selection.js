// Shot selection shared by the CLI, the API, the estimates and the stages: explicit shot ids, id ranges ("shot_0003-shot_0010" or "3-10"),
// and time ranges in seconds. A shot belongs to a time range when it STARTS inside [from, to).
import { badRequest, notFound } from './errors.js';
import { parseRange } from './time.js';

const idOfNumber = (n) => `shot_${String(n).padStart(4, '0')}`;
const shotRe = /^shot_\d+$/;

/** "a,b,c" | ["a","b"] | "shot_0001-shot_0010" | "1-10" -> explicit ordered id list (validated against the project) */
export function parseShotsSpec(project, spec) {
  if (spec == null || spec === '') return null;
  const tokens = (Array.isArray(spec) ? spec : String(spec).split(',')).map((t) => String(t).trim()).filter(Boolean);
  const all = project.db.all('SELECT id FROM shots ORDER BY source_id, start').map((r) => r.id);
  const index = new Map(all.map((id, i) => [id, i]));
  const out = new Set();
  const resolve = (t) => { const id = /^\d+$/.test(t) ? idOfNumber(Number(t)) : t; if (!index.has(id)) throw notFound(`Shot ${t}`); return id; };
  for (const t of tokens) {
    const m = /^(shot_\d+|\d+)\s*-\s*(shot_\d+|\d+)$/.exec(t);
    if (m) {
      const a = index.get(resolve(m[1])), b = index.get(resolve(m[2]));
      if (b < a) throw badRequest(`shot range "${t}" runs backwards`);
      for (let i = a; i <= b; i++) out.add(all[i]);
    } else {
      if (!shotRe.test(t) && !/^\d+$/.test(t)) throw badRequest(`invalid shot "${t}" (expected shot_0001, 1, shot_0001,shot_0002 or shot_0001-shot_0010)`);
      out.add(resolve(t));
    }
  }
  return [...out].sort((x, y) => index.get(x) - index.get(y));
}
/** "10-60" | { from, to } -> { from, to } seconds, or null */
export function parseRangeSpec(spec) { return spec == null || spec === '' ? null : parseRange(spec); }

/** shots matching every given filter, in time order */
export function selectShots(project, { sourceIds, shotIds, range } = {}) {
  let shots = project.db.all('SELECT * FROM shots ORDER BY source_id, start');
  if (sourceIds?.length) shots = shots.filter((s) => sourceIds.includes(s.source_id));
  if (shotIds) { const set = new Set(shotIds); shots = shots.filter((s) => set.has(s.id)); }
  if (range) shots = shots.filter((s) => s.start >= range.from - 1e-6 && s.start < range.to - 1e-6);
  return shots;
}
/** normalise the filter part of an options object ({shots, shotIds, range}) coming from the API/CLI */
export function filterFrom(project, o = {}) {
  const shotIds = o.shotIds ?? parseShotsSpec(project, o.shots);
  const range = o.range ? parseRangeSpec(o.range) : null;
  return { shotIds: shotIds ?? undefined, range: range ?? undefined };
}
export const hasFilter = (f) => !!(f?.shotIds || f?.range);
