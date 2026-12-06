// Per-shot structured facts used by prompts, continuity and storyboards: effective analysis, cast (resolved to canonical
// character assets), location, props/vehicles, scene membership, and the shot -> wardrobe resolution rules.
//
// Wardrobe resolution (per character, per shot), first match wins:
//   1. override      a wardrobe override for the shot, else for the shot's scene (wardrobe_overrides; a variant asset or free text)  [user decision]
//   2. variant       a wardrobe_variant asset whose parent is the character and that is linked to this shot                          [catalog link]
//   3. locked        the character's locked signature_wardrobe canon attribute                                                        [user decision]
//   4. observed      the wardrobe text of this shot's analysis for that character                                                     [analysis basis]
//   5. carried       the resolved wardrobe of the same character in an earlier shot of the SAME scene (within continuity_lookback)   [inferred]
//   6. unknown       nothing is asserted
import { unj } from '../db/db.js';
import { analysisView } from '../semantic/analysis.js';
import { assetRow, resolveId, normLabel, LOCATION_TYPES } from '../semantic/catalog.js';
import { getCanon } from './canon.js';
import { adaptationFor } from './canon.js';
import { activeStyleId, resolveStyle } from './styles.js';

export const known = (t) => (t && t.value && t.value !== 'unknown' ? t : null);
const STOP = new Set(['with', 'and', 'a', 'an', 'the', 'of', 'in', 'on', 'his', 'her', 'its', 'over']);
export const tokens = (s) => normLabel(s).split(' ').filter((w) => w && !STOP.has(w));
/** same-outfit test between two wardrobe descriptions (different wording of the same clothes must not raise a continuity warning) */
export function sameWardrobe(a, b) {
  if (a == null || b == null) return null;
  const A = new Set(tokens(a)), B = new Set(tokens(b));
  if (!A.size || !B.size) return null;
  let inter = 0; for (const t of A) if (B.has(t)) inter++;
  return inter / Math.min(A.size, B.size) >= 0.6 && inter / new Set([...A, ...B]).size >= 0.4;
}

export function sceneOf(ctx, shotId) {
  const key = `scene:${shotId}`;
  if (ctx.cache.has(key)) return ctx.cache.get(key);
  const r = ctx.project.db.get(`SELECT sc.id, sc.name, sc.summary FROM scene_shots ss JOIN scenes sc ON sc.id=ss.scene_id WHERE ss.shot_id=? AND sc.merged_into IS NULL`, shotId) ?? null;
  ctx.cache.set(key, r);
  return r;
}
export function sceneShotIds(ctx, sceneId) {
  const key = `sceneshots:${sceneId}`;
  if (!ctx.cache.has(key)) ctx.cache.set(key, ctx.project.db.all(`SELECT s.id FROM scene_shots ss JOIN shots s ON s.id=ss.shot_id WHERE ss.scene_id=? ORDER BY s.source_id, s.start`, sceneId).map((r) => r.id));
  return ctx.cache.get(key);
}
/** shots of the same scene before `shotId` (nearest first), limited to `n` */
export function previousInScene(ctx, shotId, n = 1) {
  const sc = sceneOf(ctx, shotId);
  if (!sc) return [];
  const ids = sceneShotIds(ctx, sc.id);
  const i = ids.indexOf(shotId);
  return ids.slice(Math.max(0, i - n), Math.max(0, i)).reverse();
}

const sideOf = (pos) => {
  const t = String(pos ?? '').toLowerCase();
  const l = /\bleft\b/.test(t), r = /\bright\b/.test(t);
  if (l && !r) return 'left';
  if (r && !l) return 'right';
  if (/\b(center|centre|middle)\b/.test(t) && !l && !r) return 'center';
  return null;
};
export { sideOf };

/** Everything known about one shot. Memoised per ctx. */
export function shotData(ctx, shotId) {
  const key = `shot:${shotId}`;
  if (ctx.cache.has(key)) return ctx.cache.get(key);
  const { project } = ctx;
  const shot = project.db.get('SELECT * FROM shots WHERE id=?', shotId);
  if (!shot) return null;
  const view = analysisView(project, shotId);
  const a = view.analysis ?? null;
  const links = project.db.all(`SELECT l.asset_id, l.role, l.basis, l.confidence, a.type FROM catalog_asset_links l JOIN catalog_assets a ON a.id=l.asset_id WHERE l.shot_id=? AND l.state='active' AND a.status<>'rejected'`, shotId)
    .map((l) => ({ ...l, asset_id: resolveId(project, l.asset_id) }));
  const cast = [], background = [], seen = new Set();
  for (const ch of a?.characters ?? []) {
    // the analysis leaf may not carry character_id: fall back to the discovery link made for this exact mention
    const byMention = !ch.character_id ? links.find((l) => l.type === 'character' && project.db.get('SELECT 1 FROM catalog_asset_links WHERE asset_id=? AND shot_id=? AND mention_key=? AND state=\'active\'', l.asset_id, shotId, normLabel(ch.label.value))) : null;
    const cid = ch.character_id ?? byMention?.asset_id ?? null;
    const asset = cid ? assetRow(project, resolveId(project, cid)) : null;
    const kind = ch.entity_kind ?? null;
    if (!asset && (kind === 'extra' || kind === 'crowd')) { background.push({ label: ch.label.value, basis: ch.label.basis }); continue; }
    if (asset && seen.has(asset.id)) continue;
    if (asset) seen.add(asset.id);
    cast.push({ label: ch.label.value, name: asset?.name ?? ch.label.value, asset, entity_kind: kind, ch, position: known(ch.position), action: known(ch.action), expression: known(ch.expression), analysis_wardrobe: known(ch.wardrobe), basis: ch.label.basis });
  }
  for (const l of links.filter((x) => x.type === 'character')) {
    if (seen.has(l.asset_id)) continue;
    const asset = assetRow(project, l.asset_id);
    if (!asset) continue;
    seen.add(asset.id);
    cast.push({ label: asset.name, name: asset.name, asset, entity_kind: null, ch: null, position: null, action: null, expression: null, analysis_wardrobe: null, basis: l.basis === 'observed' ? 'observed' : 'inferred', linked_only: true });
  }
  // location
  const locLink = links.find((l) => LOCATION_TYPES.includes(l.type) && l.role === 'setting');
  const locId = a?.location?.candidate_id ? resolveId(project, a.location.candidate_id) : locLink?.asset_id ?? null;
  const locAsset = locId ? assetRow(project, locId) : null;
  // props / vehicles: linked canonical assets first, then analysis mentions not covered by them
  const items = { prop: [], vehicle: [], creature: [] };
  const covered = new Set();
  for (const l of links.filter((x) => ['prop', 'vehicle', 'creature'].includes(x.type))) {
    const asset = assetRow(project, l.asset_id);
    if (!asset || covered.has(asset.id)) continue;
    covered.add(asset.id); covered.add(normLabel(asset.name));
    items[asset.type].push({ asset, text: asset.name, basis: l.basis === 'inferred' ? 'inferred' : 'observed' });
  }
  for (const [list, type] of [[a?.props, 'prop'], [a?.vehicles, 'vehicle']]) for (const p of list ?? []) {
    const n = normLabel(p.value);
    if (!n || covered.has(n)) continue;
    covered.add(n); items[type].push({ asset: null, text: p.value, basis: p.basis });
  }
  const out = { shot, view, a, links, cast, background, location: { asset: locAsset, label: known(a?.location?.label), interior_exterior: known(a?.location?.interior_exterior), view_direction: known(a?.location?.view_direction) }, props: items.prop, vehicles: items.vehicle, creatures: items.creature, scene: sceneOf(ctx, shotId) };
  ctx.cache.set(key, out);
  return out;
}

// ---------------------------------------------------------------- wardrobe
function variantsLinked(ctx, characterId, shotId) {
  const { project } = ctx;
  return project.db.all(`SELECT a.* FROM catalog_asset_links l JOIN catalog_assets a ON a.id=l.asset_id WHERE l.shot_id=? AND l.state='active' AND a.type='wardrobe_variant' AND a.merged_into IS NULL AND a.status<>'rejected' AND a.parent_id=? ORDER BY l.confidence DESC, a.id`, shotId, characterId);
}
function describeVariant(ctx, variant, style) {
  const ad = adaptationFor(ctx, variant, style);
  const stored = ad.stored ? ad.text : '';
  return { text: (stored || variant.description || variant.name).replace(/[.\s]+$/, ''), name: variant.name, id: variant.id };
}
/** -> { text|null, rule, basis, variant_id?, from_shot?, sources:[] } */
export function resolveWardrobe(ctx, shotId, entry, { style, depth = 0 } = {}) {
  const { project } = ctx;
  style ??= resolveStyle(project, activeStyleId(project));
  const asset = entry.asset;
  const ck = `ward:${shotId}:${asset?.id ?? entry.label}`;
  if (ctx.cache.has(ck)) return ctx.cache.get(ck);
  const sd = shotData(ctx, shotId);
  let res = null;
  if (asset) {
    const ov = project.db.get(`SELECT * FROM wardrobe_overrides WHERE character_id=? AND scope_type='shot' AND scope_id=?`, asset.id, shotId)
      ?? (sd.scene ? project.db.get(`SELECT * FROM wardrobe_overrides WHERE character_id=? AND scope_type='scene' AND scope_id=?`, asset.id, sd.scene.id) : null);
    if (ov) {
      const v = ov.variant_id ? assetRow(project, ov.variant_id) : null;
      const d = v ? describeVariant(ctx, v, style) : { text: ov.text, name: null, id: null };
      res = { text: d.text, rule: 'override', basis: 'adapted', variant_id: v?.id ?? null, variant_name: d.name, scope: `${ov.scope_type}:${ov.scope_id}`, sources: [{ type: 'wardrobe_override', id: String(ov.id) }, ...(v ? [{ type: 'asset', id: v.id, field: 'wardrobe_variant' }] : [])] };
    }
    if (!res) {
      const v = variantsLinked(ctx, asset.id, shotId)[0];
      if (v) { const d = describeVariant(ctx, v, style); res = { text: d.text, rule: 'variant', basis: 'adapted', variant_id: v.id, variant_name: v.name, sources: [{ type: 'asset', id: v.id, field: 'wardrobe_variant' }] }; }
    }
    if (!res) {
      const locked = getCanon(project, asset.id).locked.find((l) => l.key === 'signature_wardrobe');
      if (locked) res = { text: locked.value, rule: 'locked', basis: 'adapted', locked: true, sources: [{ type: 'canon', id: asset.id, field: 'signature_wardrobe' }] };
    }
  }
  if (!res && entry.analysis_wardrobe) res = { text: entry.analysis_wardrobe.value, rule: 'observed', basis: entry.analysis_wardrobe.basis ?? 'inferred', sources: [{ type: 'analysis', id: shotId, field: 'characters.wardrobe' }] };
  if (!res && depth < 1) {
    const prev = previousInScene(ctx, shotId, project.config('production').continuity_lookback);
    for (const pid of prev) {
      const psd = shotData(ctx, pid);
      const pe = psd?.cast.find((c) => (asset && c.asset?.id === asset.id) || (!asset && normLabel(c.label) === normLabel(entry.label)));
      if (!pe) continue;
      const r = resolveWardrobe(ctx, pid, pe, { style, depth: depth + 1 });
      if (r.text) { res = { ...r, rule: 'carried', basis: 'inferred', from_shot: pid, sources: [{ type: 'shot', id: pid, field: `wardrobe(${r.rule})` }] }; break; }
    }
  }
  res ??= { text: null, rule: 'unknown', basis: 'unknown', sources: [] };
  ctx.cache.set(ck, res);
  return res;
}
/** wardrobe resolution of every cast member of a shot (API view) */
export function shotWardrobe(ctx, shotId) {
  const sd = shotData(ctx, shotId);
  return (sd?.cast ?? []).map((c) => ({ character_id: c.asset?.id ?? null, name: c.name, ...(({ sources, ...r }) => r)(resolveWardrobe(ctx, shotId, c)) }));
}
export { unj };
