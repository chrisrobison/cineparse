// Asset catalog service (characters, locations, props, ...). All user operations go through here (API and CLI share it); every
// change is audited. Discovery (discover.js) only ever adds PROPOSED assets/links and never overrides decisions recorded here.
import { mkdirSync, writeFileSync, copyFileSync, rmSync, existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { j, unj } from '../db/db.js';
import { badRequest, notFound, conflict, StudioError } from '../util/errors.js';
import { audit, auditLog } from './audit.js';

const now = () => new Date().toISOString();
export const TYPES = ['character', 'wardrobe_variant', 'location', 'location_variant', 'interior_set', 'exterior_set', 'prop', 'vehicle', 'creature', 'background_element'];
export const LOCATION_TYPES = ['location', 'location_variant', 'interior_set', 'exterior_set'];
export const STATUSES = ['proposed', 'confirmed', 'rejected'];
const ID_PREFIX = { character: 'character', wardrobe_variant: 'wardrobe', location: 'location', location_variant: 'locvar', interior_set: 'interior', exterior_set: 'exterior', prop: 'prop', vehicle: 'vehicle', creature: 'creature', background_element: 'bgelem' };
const TYPE_DIR = { character: 'characters', location: 'locations', prop: 'props', vehicle: 'vehicles' };
export const typeDir = (t) => TYPE_DIR[t] ?? `${t}s`;
export const defaultRole = (type) => (type === 'character' ? 'appears' : LOCATION_TYPES.includes(type) ? 'setting' : 'present');
const family = (t) => (LOCATION_TYPES.includes(t) ? 'location' : t);

const STOP = new Set(['a', 'an', 'the']);
/** normalised mention label: lower case, ASCII-folded, punctuation removed, articles dropped */
export function normLabel(s) {
  return String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !STOP.has(w)).join(' ');
}

export function assetRow(project, id) { return project.db.get('SELECT * FROM catalog_assets WHERE id=?', id) ?? null; }
export function resolveId(project, id) {
  let cur = id;
  for (let i = 0; i < 25; i++) { const r = project.db.get('SELECT merged_into FROM catalog_assets WHERE id=?', cur); if (!r?.merged_into) return cur; cur = r.merged_into; }
  return cur;
}
export function requireAsset(project, id, { resolve = true } = {}) {
  const rid = resolve ? resolveId(project, id) : id;
  const r = assetRow(project, rid);
  if (!r) throw notFound(`Asset ${id}`);
  return r;
}

export function linkedShots(project, assetId) {
  return project.db.all(`SELECT DISTINCT s.id, s.source_id, s.idx, s.start, s.end, s.duration FROM catalog_asset_links l JOIN shots s ON s.id=l.shot_id
    WHERE l.asset_id=? AND l.state='active' ORDER BY s.source_id, s.start`, assetId);
}
function midThumb(project, shotId) {
  const fr = project.db.all('SELECT role,thumb_path FROM shot_frames WHERE shot_id=? ORDER BY idx', shotId);
  const m = fr.find((f) => f.role === 'middle') ?? fr[Math.floor(fr.length / 2)];
  return m ? `/media/${project.slug}/${m.thumb_path}` : null;
}
export function imageView(project, im) { return { id: im.id, kind: im.kind, path: im.path, url: `/media/${project.slug}/${im.path}`, shot_id: im.shot_id, frame_id: im.frame_id, note: im.note, created_at: im.created_at }; }

export function assetView(project, a, { detail = false } = {}) {
  const shots = linkedShots(project, a.id);
  const imgs = project.db.all('SELECT * FROM catalog_asset_images WHERE asset_id=? ORDER BY id', a.id);
  const first = shots[0], last = shots[shots.length - 1];
  const out = {
    id: a.id, type: a.type, name: a.name, description: a.description, status: a.status, name_edited: !!a.name_edited, description_edited: !!a.description_edited,
    origin: a.origin, parent_id: a.parent_id, merged_into: a.merged_into, meta: unj(a.meta, {}), created_at: a.created_at, updated_at: a.updated_at,
    images: imgs.map((i) => imageView(project, i)),
    thumbnail_url: imgs[0] ? `/media/${project.slug}/${imgs[0].path}` : (first ? midThumb(project, first.id) : null),
    stats: {
      shots: shots.length, screen_time_seconds: Math.round(shots.reduce((x, s) => x + s.duration, 0) * 1e6) / 1e6,
      first_appearance: first ? { shot_id: first.id, source_id: first.source_id, start: first.start } : null,
      last_appearance: last ? { shot_id: last.id, source_id: last.source_id, start: last.start, end: last.end } : null,
    },
    children: project.db.all('SELECT id FROM catalog_assets WHERE parent_id=? AND merged_into IS NULL ORDER BY id', a.id).map((r) => r.id),
  };
  if (detail) {
    out.links = project.db.all(`SELECT l.shot_id, l.role, l.confidence, l.basis, l.bbox, l.origin, l.state, s.start, s.end, s.duration, s.source_id FROM catalog_asset_links l JOIN shots s ON s.id=l.shot_id
      WHERE l.asset_id=? ORDER BY s.source_id, s.start`, a.id).map((l) => ({ ...l, bbox: unj(l.bbox), thumbnail_url: midThumb(project, l.shot_id) }));
    out.aliases = project.db.all('SELECT id FROM catalog_assets WHERE merged_into=?', a.id).map((r) => r.id);
    out.proposals = proposals(project, { asset: a.id, status: 'open' });
    out.labels = project.db.all('SELECT label_norm FROM catalog_labels WHERE asset_id=? ORDER BY label_norm', a.id).map((r) => r.label_norm);
  }
  return out;
}

export function listAssets(project, { type, status, q, include_merged = false, parent_id } = {}) {
  const w = [], p = [];
  if (type) { if (!TYPES.includes(type)) throw badRequest(`unknown type "${type}"`, { allowed: TYPES }); w.push('type=?'); p.push(type); }
  if (status) { if (!STATUSES.includes(status)) throw badRequest(`unknown status "${status}"`, { allowed: STATUSES }); w.push('status=?'); p.push(status); }
  if (!include_merged) w.push('merged_into IS NULL');
  if (parent_id) { w.push('parent_id=?'); p.push(parent_id); }
  if (q) { w.push('(name LIKE ? OR description LIKE ? OR id LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  return project.db.all(`SELECT * FROM catalog_assets ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY type, id`, ...p).map((a) => assetView(project, a));
}

function changed(project, op, ids, extra = {}) { project.touch(); project.emit('assets.changed', { op, ids, ...extra }); }
function mapLabel(project, type, label, assetId, { force = false } = {}) {
  const n = normLabel(label);
  if (!n) return;
  const have = project.db.get('SELECT asset_id FROM catalog_labels WHERE type=? AND label_norm=?', type, n);
  if (have && have.asset_id !== assetId && !force) return;
  project.db.run('INSERT INTO catalog_labels(type,label_norm,asset_id) VALUES (?,?,?) ON CONFLICT(type,label_norm) DO UPDATE SET asset_id=excluded.asset_id', type, n, assetId);
}
export function newAssetId(project, type) { return project.nextId(ID_PREFIX[type]); }

export function createAsset(project, { type, name, description = '', parent_id = null, origin = 'manual', status = 'confirmed', actor = 'user', meta = null }) {
  if (!TYPES.includes(type)) throw badRequest(`type must be one of ${TYPES.join(', ')}`);
  if (typeof name !== 'string' || !name.trim()) throw badRequest('name required');
  if (parent_id && !assetRow(project, parent_id)) throw notFound(`Parent asset ${parent_id}`);
  if (!STATUSES.includes(status)) throw badRequest('bad status');
  const id = newAssetId(project, type), t = now();
  project.db.tx(() => {
    project.db.run(`INSERT INTO catalog_assets(id,type,name,description,status,name_edited,description_edited,origin,parent_id,meta,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, type, name.trim(), description, status, origin === 'manual' ? 1 : 0, description ? 1 : 0, origin, parent_id, j(meta), t, t);
    mapLabel(project, type, name, id);
    audit(project, { actor, op: 'asset.create', entity_type: 'asset', entity_id: id, data: { type, name, origin } });
  });
  changed(project, 'create', [id]);
  return assetView(project, assetRow(project, id), { detail: true });
}

export function updateAsset(project, id, patch) {
  const a = requireAsset(project, id);
  const sets = [], vals = [], diff = {};
  if (patch.name !== undefined) {
    if (typeof patch.name !== 'string' || !patch.name.trim()) throw badRequest('name must be a non-empty string');
    sets.push('name=?', 'name_edited=1'); vals.push(patch.name.trim()); diff.name = [a.name, patch.name.trim()];
  }
  if (patch.description !== undefined) {
    if (typeof patch.description !== 'string') throw badRequest('description must be a string');
    sets.push('description=?', 'description_edited=1'); vals.push(patch.description); diff.description = [a.description, patch.description];
  }
  if (patch.parent_id !== undefined) {
    if (patch.parent_id !== null) {
      const par = requireAsset(project, patch.parent_id);
      if (par.id === a.id) throw badRequest('an asset cannot be its own parent');
    }
    sets.push('parent_id=?'); vals.push(patch.parent_id === null ? null : resolveId(project, patch.parent_id)); diff.parent_id = [a.parent_id, patch.parent_id];
  }
  if (patch.type !== undefined && patch.type !== a.type) throw badRequest('type is immutable; create a new asset (or split) instead');
  if (!sets.length) throw badRequest('nothing to update (name, description, parent_id)');
  project.db.tx(() => {
    project.db.run(`UPDATE catalog_assets SET ${sets.join(',')}, updated_at=? WHERE id=?`, ...vals, now(), a.id);
    if (diff.name) mapLabel(project, a.type, patch.name, a.id);   // the new name now resolves to this asset in future discoveries
    audit(project, { op: diff.name ? 'asset.rename' : 'asset.edit', entity_type: 'asset', entity_id: a.id, data: diff });
  });
  changed(project, diff.name ? 'rename' : 'update', [a.id]);
  return assetView(project, assetRow(project, a.id), { detail: true });
}

export function setStatus(project, id, status) {
  if (!STATUSES.includes(status)) throw badRequest(`status must be one of ${STATUSES.join(', ')}`);
  const a = requireAsset(project, id);
  project.db.tx(() => {
    project.db.run('UPDATE catalog_assets SET status=?, updated_at=? WHERE id=?', status, now(), a.id);
    audit(project, { op: `asset.${status === 'proposed' ? 'restore' : status === 'confirmed' ? 'confirm' : 'reject'}`, entity_type: 'asset', entity_id: a.id, data: { from: a.status, to: status } });
    if (status === 'rejected') project.db.run(`UPDATE catalog_merge_proposals SET status='dismissed', dismissed_by='user', updated_at=? WHERE status='open' AND (a_id=? OR b_id=?)`, now(), a.id, a.id);
  });
  changed(project, status, [a.id]);
  return assetView(project, assetRow(project, a.id), { detail: true });
}

const better = (x, y) => ((x.origin === 'manual') !== (y.origin === 'manual') ? (x.origin === 'manual' ? x : y) : ((x.confidence ?? 0) >= (y.confidence ?? 0) ? x : y));
/**
 * Merge `fromId` into `targetId`. Every merge is logged in catalog_merges with the data needed to undo it (see unmergeAssets).
 * opts: { actor: 'user'|'system', auto: bool (made by discovery: status 'auto_merged'), evidence: object (why) }
 */
export function mergeAssets(project, targetId, fromId, { actor = 'user', auto = false, evidence = null } = {}) {
  const target = requireAsset(project, targetId), from = requireAsset(project, fromId);
  if (target.id === from.id) throw badRequest('cannot merge an asset with itself');
  if (family(target.type) !== family(from.type)) throw badRequest(`cannot merge ${from.type} into ${target.type}`);
  let moved = 0, dropped = 0, images = 0, mergeId = null;
  const undo = { links_moved: [], links_replaced: [], links_dropped: [], images: [], labels: [], children: [], aliases: [], target_before: { status: target.status, description: target.description, updated_at: target.updated_at }, from_before: { status: from.status, parent_id: from.parent_id } };
  project.db.tx(() => {
    for (const l of project.db.all('SELECT * FROM catalog_asset_links WHERE asset_id=?', from.id)) {
      const dup = project.db.get('SELECT * FROM catalog_asset_links WHERE asset_id=? AND shot_id=? AND role=?', target.id, l.shot_id, l.role);
      if (!dup) { project.db.run('UPDATE catalog_asset_links SET asset_id=?, updated_at=? WHERE asset_id=? AND shot_id=? AND role=?', target.id, now(), from.id, l.shot_id, l.role); undo.links_moved.push({ shot_id: l.shot_id, role: l.role }); moved++; continue; }
      const keep = dup.state === 'unlinked' && l.state === 'active' ? l : (l.state === 'unlinked' ? dup : better(dup, l));
      if (keep === l) { project.db.run('DELETE FROM catalog_asset_links WHERE asset_id=? AND shot_id=? AND role=?', target.id, l.shot_id, l.role); project.db.run('UPDATE catalog_asset_links SET asset_id=? WHERE asset_id=? AND shot_id=? AND role=?', target.id, from.id, l.shot_id, l.role); undo.links_replaced.push({ shot_id: l.shot_id, role: l.role, target_row: dup }); moved++; }
      else { project.db.run('DELETE FROM catalog_asset_links WHERE asset_id=? AND shot_id=? AND role=?', from.id, l.shot_id, l.role); undo.links_dropped.push(l); dropped++; }
    }
    undo.images = project.db.all('SELECT id FROM catalog_asset_images WHERE asset_id=?', from.id).map((r) => r.id);
    images = project.db.run('UPDATE catalog_asset_images SET asset_id=? WHERE asset_id=?', target.id, from.id).changes;
    undo.labels = project.db.all('SELECT type,label_norm FROM catalog_labels WHERE asset_id=?', from.id);
    const nameKey = normLabel(from.name);
    undo.name_label = { type: from.type, label_norm: nameKey, prev_asset: project.db.get('SELECT asset_id FROM catalog_labels WHERE type=? AND label_norm=?', from.type, nameKey)?.asset_id ?? null };
    project.db.run('UPDATE catalog_labels SET asset_id=? WHERE asset_id=?', target.id, from.id);
    mapLabel(project, from.type, from.name, target.id, { force: true });
    undo.children = project.db.all('SELECT id FROM catalog_assets WHERE parent_id=?', from.id).map((r) => r.id);
    project.db.run('UPDATE catalog_assets SET parent_id=? WHERE parent_id=?', target.id, from.id);
    project.db.run('UPDATE catalog_assets SET merged_into=?, updated_at=? WHERE id=?', target.id, now(), from.id);
    undo.aliases = project.db.all('SELECT id FROM catalog_assets WHERE merged_into=? AND id<>?', from.id, from.id).map((r) => r.id);
    project.db.run('UPDATE catalog_assets SET merged_into=? WHERE merged_into=?', target.id, from.id);   // flatten alias chains
    project.db.run(`UPDATE catalog_assets SET status=?, description=CASE WHEN description='' THEN ? ELSE description END, updated_at=? WHERE id=?`,
      target.status === 'confirmed' || from.status === 'confirmed' ? 'confirmed' : target.status, from.description, now(), target.id);
    project.db.run(`UPDATE catalog_merge_proposals SET status='accepted', updated_at=? WHERE (a_id=? AND b_id=?) OR (a_id=? AND b_id=?)`, now(), target.id, from.id, from.id, target.id);
    project.db.run(`DELETE FROM catalog_merge_proposals WHERE status='open' AND (a_id IN (?,?) OR b_id IN (?,?))`, target.id, from.id, target.id, from.id);
    const t = now();
    mergeId = Number(project.db.run('INSERT INTO catalog_merges(target_id,from_id,type,kind,status,evidence,undo,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', target.id, from.id, target.type, auto ? 'auto' : 'manual', auto ? 'auto_merged' : 'merged', j(evidence), j(undo), t, t).lastInsertRowid);
    audit(project, { actor, op: auto ? 'asset.auto_merge' : 'asset.merge', entity_type: 'asset', entity_id: target.id, data: { from: from.id, into: target.id, merge_id: mergeId, ...(auto ? { status: 'auto_merged', evidence } : {}), links_moved: moved, links_dropped_as_duplicates: dropped, images_moved: images } });
  });
  changed(project, auto ? 'auto_merge' : 'merge', [target.id, from.id], { into: target.id, from: from.id });
  return assetView(project, assetRow(project, target.id), { detail: true });
}

export function mergeView(project, m) {
  const a = (id) => { const r = assetRow(project, id); return r ? { id: r.id, name: r.name, type: r.type, status: r.status, merged_into: r.merged_into } : { id, name: null }; };
  return { id: m.id, kind: m.kind, status: m.status, type: m.type, target: a(m.target_id), from: a(m.from_id), evidence: unj(m.evidence, {}), created_at: m.created_at, updated_at: m.updated_at };
}
/** the "recently auto-merged" review list (newest first). status: auto_merged (default) | undone | kept | merged | all */
export function listMerges(project, { status = 'auto_merged', kind, limit = 200 } = {}) {
  const w = [], p = [];
  if (status && status !== 'all') { w.push('status=?'); p.push(status); }
  if (kind) { w.push('kind=?'); p.push(kind); }
  return project.db.all(`SELECT * FROM catalog_merges ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...p, Math.min(Number(limit) || 200, 1000)).map((m) => mergeView(project, m));
}
/** the user accepts an auto merge as correct: it stays merged and leaves the review list */
export function keepMerge(project, mergeId) {
  const m = project.db.get('SELECT * FROM catalog_merges WHERE id=?', Number(mergeId));
  if (!m) throw notFound(`Merge ${mergeId}`);
  if (m.status !== 'auto_merged') throw conflict(`merge is ${m.status}`);
  project.db.run(`UPDATE catalog_merges SET status='kept', updated_at=? WHERE id=?`, now(), m.id);
  audit(project, { op: 'asset.merge_keep', entity_type: 'asset', entity_id: m.target_id, data: { merge_id: m.id, from: m.from_id } });
  return mergeView(project, project.db.get('SELECT * FROM catalog_merges WHERE id=?', m.id));
}
/**
 * Undo a merge (manual or automatic): by merge id, or by { target, from }. Restores the absorbed asset with its links, images, labels and
 * aliases, and records a USER-dismissed proposal for the pair so neither discovery nor auto-merge proposes it again.
 */
export function unmergeAssets(project, { mergeId, target, from } = {}) {
  let m;
  if (mergeId != null) m = project.db.get('SELECT * FROM catalog_merges WHERE id=?', Number(mergeId));
  else if (target && from) m = project.db.get(`SELECT * FROM catalog_merges WHERE status IN ('merged','auto_merged','kept') AND from_id=? AND target_id IN (?,?) ORDER BY id DESC LIMIT 1`, from, target, resolveId(project, target));
  if (!m) throw notFound('Merge record (only merges made by this version of the app are undoable)');
  if (m.status === 'undone') throw conflict('merge was already undone');
  const u = unj(m.undo, null);
  if (!u) throw badRequest('this merge has no undo data');
  const from_ = assetRow(project, m.from_id), tgt = assetRow(project, m.target_id);
  if (!from_ || !tgt) throw notFound('merged assets no longer exist');
  if (from_.merged_into !== m.target_id && from_.merged_into !== resolveId(project, m.target_id)) throw conflict(`${m.from_id} is no longer merged into ${m.target_id} (it was merged again later); undo the later merge first`);
  const t = now();
  project.db.tx(() => {
    project.db.run('UPDATE catalog_assets SET merged_into=NULL, status=?, parent_id=?, updated_at=? WHERE id=?', u.from_before.status, u.from_before.parent_id, t, from_.id);
    const holder = () => resolveId(project, m.target_id);
    for (const l of [...u.links_moved, ...u.links_replaced]) {
      project.db.run('UPDATE catalog_asset_links SET asset_id=?, updated_at=? WHERE asset_id IN (?,?) AND shot_id=? AND role=?', from_.id, t, m.target_id, holder(), l.shot_id, l.role);
    }
    for (const l of u.links_replaced) {
      const r = l.target_row;
      project.db.run(`INSERT OR REPLACE INTO catalog_asset_links(asset_id,shot_id,role,confidence,basis,bbox,origin,state,mention_key,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`, r.asset_id, r.shot_id, r.role, r.confidence, r.basis, r.bbox, r.origin, r.state, r.mention_key, r.updated_at);
    }
    for (const r of u.links_dropped) {
      project.db.run(`INSERT OR REPLACE INTO catalog_asset_links(asset_id,shot_id,role,confidence,basis,bbox,origin,state,mention_key,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`, r.asset_id, r.shot_id, r.role, r.confidence, r.basis, r.bbox, r.origin, r.state, r.mention_key, r.updated_at);
    }
    for (const id of u.images) project.db.run('UPDATE catalog_asset_images SET asset_id=? WHERE id=?', from_.id, id);
    for (const lb of u.labels) project.db.run('UPDATE catalog_labels SET asset_id=? WHERE type=? AND label_norm=?', from_.id, lb.type, lb.label_norm);
    if (u.name_label) {
      const { type, label_norm, prev_asset } = u.name_label;
      if (prev_asset) project.db.run('UPDATE catalog_labels SET asset_id=? WHERE type=? AND label_norm=?', prev_asset, type, label_norm);
      else if (label_norm) project.db.run('INSERT INTO catalog_labels(type,label_norm,asset_id) VALUES (?,?,?) ON CONFLICT(type,label_norm) DO UPDATE SET asset_id=excluded.asset_id', type, label_norm, from_.id);
    }
    for (const id of u.children) project.db.run('UPDATE catalog_assets SET parent_id=? WHERE id=?', from_.id, id);
    for (const id of u.aliases) project.db.run('UPDATE catalog_assets SET merged_into=? WHERE id=?', from_.id, id);
    project.db.run('UPDATE catalog_assets SET status=?, description=?, updated_at=? WHERE id=?', u.target_before.status, u.target_before.description, t, tgt.id);
    const [a, b] = m.target_id < m.from_id ? [m.target_id, m.from_id] : [m.from_id, m.target_id];
    const ex = project.db.get('SELECT id FROM catalog_merge_proposals WHERE a_id=? AND b_id=?', a, b);
    if (ex) project.db.run(`UPDATE catalog_merge_proposals SET status='dismissed', dismissed_by='user', updated_at=? WHERE id=?`, t, ex.id);
    else project.db.run(`INSERT INTO catalog_merge_proposals(type,a_id,b_id,score,rationale,method,llm_verdict,status,dismissed_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'dismissed','user',?,?)`, m.type, a, b, 0, j({ note: 'unmerged by the user' }), 'user', null, t, t);
    project.db.run(`UPDATE catalog_merges SET status='undone', updated_at=? WHERE id=?`, t, m.id);
    audit(project, { op: 'asset.unmerge', entity_type: 'asset', entity_id: m.target_id, data: { merge_id: m.id, restored: m.from_id, was: m.status } });
  });
  changed(project, 'unmerge', [m.target_id, m.from_id], { from: m.from_id, into: m.target_id });
  return { merge: mergeView(project, project.db.get('SELECT * FROM catalog_merges WHERE id=?', m.id)), target: assetView(project, assetRow(project, m.target_id), { detail: true }), restored: assetView(project, assetRow(project, m.from_id), { detail: true }) };
}
export function splitAsset(project, id, { shots, name, role } = {}) {
  const a = requireAsset(project, id);
  if (!Array.isArray(shots) || !shots.length) throw badRequest('shots (array of shot ids) required');
  const rows = [];
  for (const sid of shots) {
    const ls = project.db.all(`SELECT * FROM catalog_asset_links WHERE asset_id=? AND shot_id=? AND state='active' ${role ? 'AND role=?' : ''}`, ...(role ? [a.id, sid, role] : [a.id, sid]));
    if (!ls.length) throw badRequest(`${a.id} is not linked to shot ${sid}`);
    rows.push(...ls);
  }
  const nid = newAssetId(project, a.type), t = now();
  project.db.tx(() => {
    project.db.run(`INSERT INTO catalog_assets(id,type,name,description,status,name_edited,description_edited,origin,parent_id,meta,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      nid, a.type, (name ?? `${a.name} (2)`).trim(), '', 'proposed', 1, 0, 'split', a.parent_id, j({ split_from: a.id }), t, t);
    for (const l of rows) {
      project.db.run('DELETE FROM catalog_asset_links WHERE asset_id=? AND shot_id=? AND role=?', nid, l.shot_id, l.role);
      project.db.run(`UPDATE catalog_asset_links SET asset_id=?, origin='manual', updated_at=? WHERE asset_id=? AND shot_id=? AND role=?`, nid, t, a.id, l.shot_id, l.role);
    }
    // tombstone on the original so discovery does not hand the shots back (the mention key stays on the moved link, see discover.js)
    audit(project, { op: 'asset.split', entity_type: 'asset', entity_id: a.id, data: { new_asset: nid, shots: [...new Set(rows.map((r) => r.shot_id))] } });
  });
  changed(project, 'split', [a.id, nid]);
  return { source: assetView(project, assetRow(project, a.id), { detail: true }), created: assetView(project, assetRow(project, nid), { detail: true }) };
}

// ---- links
export function linkShot(project, assetId, shotId, { role, confidence = 1, bbox = null, basis = 'observed' } = {}) {
  const a = requireAsset(project, assetId);
  if (!project.db.get('SELECT id FROM shots WHERE id=?', shotId)) throw notFound(`Shot ${shotId}`);
  role = role ?? defaultRole(a.type);
  if (typeof role !== 'string' || !role) throw badRequest('role must be a string');
  if (bbox !== null && !(Array.isArray(bbox) && bbox.length === 4 && bbox.every((n) => typeof n === 'number' && n >= 0 && n <= 1))) throw badRequest('bbox must be [x,y,w,h] fractions 0..1');
  if (!['observed', 'inferred'].includes(basis)) throw badRequest('basis must be observed|inferred');
  project.db.tx(() => {
    const key = project.db.get('SELECT mention_key FROM catalog_asset_links WHERE asset_id=? AND shot_id=? AND role=?', a.id, shotId, role)?.mention_key ?? null;
    project.db.run(`INSERT INTO catalog_asset_links(asset_id,shot_id,role,confidence,basis,bbox,origin,state,mention_key,updated_at) VALUES (?,?,?,?,?,?,'manual','active',?,?)
      ON CONFLICT(asset_id,shot_id,role) DO UPDATE SET confidence=excluded.confidence, basis=excluded.basis, bbox=excluded.bbox, origin='manual', state='active', updated_at=excluded.updated_at`, a.id, shotId, role, confidence, basis, j(bbox), key, now());
    audit(project, { op: 'asset.link', entity_type: 'asset', entity_id: a.id, data: { shot_id: shotId, role } });
  });
  changed(project, 'link', [a.id], { shot_id: shotId });
  return assetView(project, assetRow(project, a.id), { detail: true });
}
export function unlinkShot(project, assetId, shotId, role) {
  const a = requireAsset(project, assetId);
  const rows = project.db.all(`SELECT * FROM catalog_asset_links WHERE asset_id=? AND shot_id=? ${role ? 'AND role=?' : ''}`, ...(role ? [a.id, shotId, role] : [a.id, shotId]));
  if (!rows.length) throw notFound(`Link ${a.id} - ${shotId}`);
  project.db.tx(() => {
    for (const l of rows) {
      if (l.origin === 'auto' && l.mention_key) project.db.run(`UPDATE catalog_asset_links SET state='unlinked', updated_at=? WHERE asset_id=? AND shot_id=? AND role=?`, now(), a.id, shotId, l.role);   // sticky tombstone
      else project.db.run('DELETE FROM catalog_asset_links WHERE asset_id=? AND shot_id=? AND role=?', a.id, shotId, l.role);
    }
    audit(project, { op: 'asset.unlink', entity_type: 'asset', entity_id: a.id, data: { shot_id: shotId, role: role ?? null } });
  });
  changed(project, 'unlink', [a.id], { shot_id: shotId });
  return assetView(project, assetRow(project, a.id), { detail: true });
}

// ---- reference images
const MAGIC = [['image/jpeg', 'jpg', (b) => b[0] === 0xff && b[1] === 0xd8], ['image/png', 'png', (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))],
  ['image/gif', 'gif', (b) => b.subarray(0, 3).toString() === 'GIF'], ['image/webp', 'webp', (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP']];
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
function assetDir(project, a) { return `assets/${typeDir(a.type)}/${a.id}`; }
function nextImageName(project, a, ext) {
  const dir = project.path(assetDir(project, a));
  mkdirSync(dir, { recursive: true });
  let n = (project.db.get('SELECT COUNT(*) n FROM catalog_asset_images WHERE asset_id=?', a.id).n ?? 0) + 1;
  while (existsSync(join(dir, `${String(n).padStart(3, '0')}.${ext}`))) n++;
  return `${String(n).padStart(3, '0')}.${ext}`;
}
export function addImage(project, assetId, { buffer, filename, note = null, shot_id = null, frame_id = null } = {}) {
  const a = requireAsset(project, assetId);
  let kind = 'upload', ext, bytes = buffer;
  if (frame_id) {
    const f = project.db.get('SELECT * FROM shot_frames WHERE id=?', frame_id);
    if (!f) throw notFound(`Frame ${frame_id}`);
    kind = 'shot_frame'; shot_id = f.shot_id; ext = 'jpg';
    const name = nextImageName(project, a, ext);
    copyFileSync(project.path(f.path), project.path(assetDir(project, a), name));
    return finishImage(project, a, `${assetDir(project, a)}/${name}`, { kind, shot_id, frame_id, note });
  }
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw badRequest('image data required');
  if (bytes.length > MAX_IMAGE_BYTES) throw new StudioError(`image larger than ${MAX_IMAGE_BYTES} bytes`, { code: 'TOO_LARGE', status: 413 });
  const m = MAGIC.find(([, , test]) => test(bytes));
  if (!m) throw badRequest('unsupported image (expected JPEG, PNG, GIF or WebP content)');
  ext = m[1];
  const name = nextImageName(project, a, ext);
  writeFileSync(project.path(assetDir(project, a), name), bytes);
  return finishImage(project, a, `${assetDir(project, a)}/${name}`, { kind, shot_id, frame_id, note: note ?? (filename ? String(filename).slice(0, 200) : null) });
}
function finishImage(project, a, rel, { kind, shot_id, frame_id, note }) {
  const id = Number(project.db.run('INSERT INTO catalog_asset_images(asset_id,path,kind,shot_id,frame_id,note,created_at) VALUES (?,?,?,?,?,?,?)', a.id, rel, kind, shot_id, frame_id, note, now()).lastInsertRowid);
  audit(project, { op: 'asset.image_add', entity_type: 'asset', entity_id: a.id, data: { image_id: id, kind, path: rel } });
  changed(project, 'image_add', [a.id]);
  return imageView(project, project.db.get('SELECT * FROM catalog_asset_images WHERE id=?', id));
}
export function removeImage(project, assetId, imageId) {
  const a = requireAsset(project, assetId, { resolve: false });
  const im = project.db.get('SELECT * FROM catalog_asset_images WHERE id=? AND asset_id=?', Number(imageId), a.id);
  if (!im) throw notFound(`Image ${imageId}`);
  project.db.run('DELETE FROM catalog_asset_images WHERE id=?', im.id);
  if (im.path.startsWith('assets/')) rmSync(project.safePath(im.path), { force: true });
  audit(project, { op: 'asset.image_remove', entity_type: 'asset', entity_id: a.id, data: { image_id: im.id, path: im.path } });
  changed(project, 'image_remove', [a.id]);
  return { removed: im.id };
}

// ---- merge proposals
export function proposalView(project, p) {
  const asset = (id) => { const r = assetRow(project, id); return r ? { id: r.id, name: r.name, type: r.type, status: r.status, thumbnail_url: assetView(project, r).thumbnail_url, shots: linkedShots(project, id).length } : null; };
  return { id: p.id, type: p.type, a: asset(p.a_id), b: asset(p.b_id), score: p.score, rationale: unj(p.rationale, {}), method: p.method, llm_verdict: unj(p.llm_verdict), status: p.status, dismissed_by: p.dismissed_by, created_at: p.created_at, updated_at: p.updated_at };
}
export function proposals(project, { status, type, asset } = {}) {
  const w = ['1=1'], p = [];
  if (status) { w.push('status=?'); p.push(status); }
  if (type) { w.push('type=?'); p.push(type); }
  if (asset) { w.push('(a_id=? OR b_id=?)'); p.push(asset, asset); }
  return project.db.all(`SELECT * FROM catalog_merge_proposals WHERE ${w.join(' AND ')} ORDER BY score DESC, id`, ...p).map((r) => proposalView(project, r));
}
export function acceptProposal(project, id, { keep = 'a' } = {}) {
  const p = project.db.get('SELECT * FROM catalog_merge_proposals WHERE id=?', Number(id));
  if (!p) throw notFound(`Proposal ${id}`);
  if (p.status !== 'open') throw conflict(`proposal is already ${p.status}`);
  if (!['a', 'b'].includes(keep)) throw badRequest('keep must be a|b');
  const [target, from] = keep === 'a' ? [p.a_id, p.b_id] : [p.b_id, p.a_id];
  return mergeAssets(project, target, from);
}
export function dismissProposal(project, id) {
  const p = project.db.get('SELECT * FROM catalog_merge_proposals WHERE id=?', Number(id));
  if (!p) throw notFound(`Proposal ${id}`);
  project.db.run(`UPDATE catalog_merge_proposals SET status='dismissed', dismissed_by='user', updated_at=? WHERE id=?`, now(), p.id);
  audit(project, { op: 'proposal.dismiss', entity_type: 'asset', entity_id: p.a_id, data: { with: p.b_id, score: p.score } });
  project.emit('assets.changed', { op: 'proposal_dismiss', ids: [p.a_id, p.b_id] });
  return proposalView(project, project.db.get('SELECT * FROM catalog_merge_proposals WHERE id=?', p.id));
}
export function aliasMap(project) {
  const out = {};
  for (const r of project.db.all('SELECT id FROM catalog_assets WHERE merged_into IS NOT NULL')) out[r.id] = resolveId(project, r.id);
  return out;
}
export const assetHistory = (project, id, limit) => auditLog(project, { entity_type: 'asset', entity_id: id, limit });
