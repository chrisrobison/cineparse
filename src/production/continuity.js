// Deterministic continuity notes: for each shot, requirements derived from the previous shot of the SAME scene, and warnings when
// consecutive shots disagree. Every item is labelled observed (both sides directly observed / linked to canonical assets) or inferred.
// Shots outside any scene, and the first shot of a scene, have no predecessor and therefore no continuity items.
import { normLabel } from '../semantic/catalog.js';
import { shotData, previousInScene, resolveWardrobe, sameWardrobe, sideOf, known, sceneOf, sceneShotIds } from './shotdata.js';
import { activeStyleId, resolveStyle } from './styles.js';
import { selectShots, filterFrom } from '../util/selection.js';

const minBasis = (...bs) => (bs.every((b) => b === 'observed') ? 'observed' : 'inferred');
const label = (v) => String(v).replace(/_/g, ' ');
const names = (arr) => arr.join(', ');

export function continuityForShot(ctx, shotId, { style } = {}) {
  style ??= resolveStyle(ctx.project, activeStyleId(ctx.project));
  const key = `cont:${shotId}`;
  if (ctx.cache.has(key)) return ctx.cache.get(key);
  const cur = shotData(ctx, shotId);
  const out = { shot_id: shotId, prev_shot_id: null, scene_id: cur?.scene?.id ?? null, requirements: [], warnings: [], skipped_reason: null };
  const req = (kind, text, basis, data) => out.requirements.push({ kind, text, basis, ...(data ? { data } : {}) });
  const warn = (kind, severity, message, basis, data) => out.warnings.push({ kind, severity, message, basis, ...(data ? { data } : {}) });
  if (!cur) { out.skipped_reason = 'unknown shot'; return out; }
  if (!cur.scene) { out.skipped_reason = 'shot is not in a scene (run scenes identify)'; ctx.cache.set(key, out); return out; }
  const prevId = previousInScene(ctx, shotId, 1)[0];
  if (!prevId) { out.skipped_reason = 'first shot of its scene'; ctx.cache.set(key, out); return out; }
  out.prev_shot_id = prevId;
  const prev = shotData(ctx, prevId);
  if (!cur.a || !prev.a) out.analysis_missing = [!cur.a && shotId, !prev.a && prevId].filter(Boolean);

  // --- location / light
  const la = cur.location.asset, lp = prev.location.asset;
  let sameLoc = null, locBasis = 'inferred', locName = null;
  if (la && lp) { sameLoc = la.id === lp.id; locBasis = 'observed'; locName = la.name; }
  else if (cur.location.label && prev.location.label) { sameLoc = normLabel(cur.location.label.value) === normLabel(prev.location.label.value); locBasis = minBasis(cur.location.label.basis, prev.location.label.basis); locName = cur.location.label.value; }
  if (sameLoc === true) req('location', `Same set and set dressing as the previous shot (${locName}).`, locBasis);
  else if (sameLoc === false) warn('location_change', 'info', `Location changes inside the scene: ${lp?.name ?? prev.location.label?.value} -> ${la?.name ?? cur.location.label?.value}.`, locBasis, { from: lp?.name ?? prev.location.label?.value, to: la?.name ?? cur.location.label?.value });
  const ct = known(cur.a?.time_of_day), pt = known(prev.a?.time_of_day);
  if (ct && pt) {
    if (ct.value === pt.value) req('time_of_day', `Same time of day as the previous shot (${label(ct.value)}).`, minBasis(ct.basis, pt.basis));
    else warn('time_of_day_change', 'warning', `Time of day changes inside the scene: ${label(pt.value)} -> ${label(ct.value)}.`, minBasis(ct.basis, pt.basis), { from: pt.value, to: ct.value });
  }
  const ie = known(cur.a?.location?.interior_exterior), pie = known(prev.a?.location?.interior_exterior);
  if (ie && pie && ie.value !== pie.value && sameLoc !== false) warn('interior_exterior_change', 'info', `Interior/exterior changes inside the scene: ${pie.value} -> ${ie.value}.`, minBasis(ie.basis, pie.basis), { from: pie.value, to: ie.value });
  const cl = ['type', 'quality'].map((k) => [k, known(cur.a?.lighting?.[k]), known(prev.a?.lighting?.[k])]).filter(([, c, p]) => c && p);
  if (cl.length && sameLoc !== false) {
    const diff = cl.filter(([, c, p]) => c.value !== p.value);
    if (!diff.length) req('lighting', `Same lighting as the previous shot (${names(cl.map(([, c]) => label(c.value)))}).`, minBasis(...cl.flatMap(([, c, p]) => [c.basis, p.basis])));
    else if (ct?.value === pt?.value) warn('lighting_change', 'info', `Lighting differs from the previous shot: ${diff.map(([k, c, p]) => `${k} ${label(p.value)} -> ${label(c.value)}`).join('; ')}.`, minBasis(...diff.flatMap(([, c, p]) => [c.basis, p.basis])), { changes: diff.map(([k, c, p]) => ({ field: k, from: p.value, to: c.value })) });
  }

  // --- characters carried over: wardrobe and screen direction
  const both = [];
  for (const c of cur.cast) {
    const p = prev.cast.find((x) => (c.asset && x.asset && x.asset.id === c.asset.id) || normLabel(x.name) === normLabel(c.name));   // same canonical character, or (unlinked) the same name
    if (p) both.push({ c, p });
  }
  for (const { c, p } of both) {
    const wc = resolveWardrobe(ctx, shotId, c, { style }), wp = resolveWardrobe(ctx, prevId, p, { style });
    if (!wc.text || !wp.text) continue;
    const bothVariants = wc.variant_id && wp.variant_id;
    const same = bothVariants ? wc.variant_id === wp.variant_id : sameWardrobe(wc.text, wp.text);
    const basis = minBasis(wc.basis === 'adapted' ? 'observed' : wc.basis, wp.basis === 'adapted' ? 'observed' : wp.basis);
    if (same === true) req('wardrobe', `${c.name} keeps the same wardrobe as in the previous shot (${wc.text}).`, basis, { character_id: c.asset?.id ?? null, variant_id: wc.variant_id ?? null });
    else if (same === false) warn('wardrobe_change', 'warning', `${c.name}'s wardrobe differs from the previous shot: "${wp.text}" -> "${wc.text}"${bothVariants ? ' (different wardrobe variants)' : ''}.`, basis, { character_id: c.asset?.id ?? null, from: wp.text, to: wc.text, from_rule: wp.rule, to_rule: wc.rule });
  }
  const sided = both.map(({ c, p }) => ({ name: c.name, cs: sideOf(c.position?.value), ps: sideOf(p.position?.value), basis: minBasis(c.position?.basis, p.position?.basis) })).filter((x) => x.cs && x.ps && x.cs !== 'center' && x.ps !== 'center');
  if (sided.length >= 2) {
    const flipped = sided.filter((x) => x.cs !== x.ps);
    if (flipped.length === sided.length) warn('screen_direction_flip', 'warning', `Screen direction flips relative to the previous shot: ${sided.map((x) => `${x.name} ${x.ps} -> ${x.cs}`).join('; ')}.`, 'inferred', { characters: sided.map((x) => ({ name: x.name, from: x.ps, to: x.cs })) });
    else if (!flipped.length) req('screen_direction', `Keep screen direction: ${sided.map((x) => `${x.name} on the ${x.cs}`).join(', ')}.`, 'inferred', { characters: sided.map((x) => ({ name: x.name, side: x.cs })) });
  }
  // --- props and vehicles carried
  const carried = [];
  for (const list of ['props', 'vehicles']) {
    for (const it of cur[list]) {
      const k = it.asset?.id ?? normLabel(it.text);
      const hit = prev[list].find((x) => (x.asset?.id ?? normLabel(x.text)) === k);
      if (hit) carried.push({ text: it.text, basis: minBasis(it.basis, hit.basis) });
    }
  }
  if (carried.length && sameLoc !== false) req('props', `Still present from the previous shot: ${names(carried.slice(0, 6).map((x) => x.text))}.`, minBasis(...carried.map((x) => x.basis)), { items: carried.map((x) => x.text) });
  ctx.cache.set(key, out);
  return out;
}

/** report over a selection (shot ids / scene / range). Pure read. */
export function continuityReport(project, { shotIds, shots: shotsSpec, sceneId, range, ctx = { project, cache: new Map() } } = {}) {
  const f = filterFrom(project, { shotIds, shots: shotsSpec, range });
  let ids = f.shotIds; range = f.range;
  if (sceneId) { const s = project.db.get('SELECT id FROM scenes WHERE id=?', sceneId); if (!s) throw Object.assign(new Error(`Scene ${sceneId} not found`), { code: 'NOT_FOUND', status: 404 }); ids = sceneShotIds(ctx, sceneId); }
  const shots = (ids ? ids.map((id) => project.db.get('SELECT * FROM shots WHERE id=?', id)).filter(Boolean) : selectShots(project, { range }));
  const style = resolveStyle(project, activeStyleId(project));
  const items = shots.map((s) => continuityForShot(ctx, s.id, { style }));
  const findings = items.flatMap((it) => it.warnings.map((w) => ({ shot_id: it.shot_id, prev_shot_id: it.prev_shot_id, scene_id: it.scene_id, ...w })));
  const by_kind = {};
  for (const f of findings) by_kind[f.kind] = (by_kind[f.kind] ?? 0) + 1;
  return {
    summary: { shots: items.length, compared: items.filter((i) => i.prev_shot_id).length, warnings: findings.filter((f) => f.severity === 'warning').length, info: findings.filter((f) => f.severity === 'info').length, requirements: items.reduce((a, i) => a + i.requirements.length, 0), by_kind },
    note: 'Deterministic. observed = both sides directly observed or linked to canonical assets; inferred = at least one side is an inference (e.g. left/right parsed from free-text positions).',
    findings, shots: items,
  };
}
export const continuityText = (c) => c.requirements.map((r) => r.text).join(' ');
export { sceneOf };
