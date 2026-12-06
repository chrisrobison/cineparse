// Series bible export/import: share characters, locations, props, wardrobe variants (with canon locks and approved descriptions) between the
// projects of one series. Every asset gets a STABLE ID (series_links) that is the same in every episode project; names/aliases map onto it.
// Import never silently overwrites manual edits: for each field the project remembers what the bible last put there (snapshot); a field the user
// changed since is kept and reported as a conflict, a field that is still what the bible wrote is updated.
import { j, unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { badRequest } from '../util/errors.js';
import { assetRow, createAsset, updateAsset, normLabel, resolveId, TYPES } from '../semantic/catalog.js';
import { getCanon, setCanon, activeAdaptationRow, storeAdaptation, canonFieldsFor } from './canon.js';
import { activeStyleId } from './styles.js';
import { audit } from '../semantic/audit.js';

export const BIBLE_SCHEMA = 'video-studio.series-bible';
export const BIBLE_VERSION = 1;
const now = () => new Date().toISOString();
const slug = (s) => normLabel(s).replace(/\s+/g, '-').replace(/[^\w-]/g, '') || 'unnamed';
const PARENT_LAST = (t) => (t === 'wardrobe_variant' || t === 'location_variant' ? 1 : 0);

// ---------------------------------------------------------------- local values
function aliasesOf(project, asset) {
  const own = normLabel(asset.name);
  const labels = project.db.all('SELECT label_norm FROM catalog_labels WHERE asset_id=?', asset.id).map((r) => r.label_norm);
  const merged = project.db.all('SELECT name FROM catalog_assets WHERE merged_into=?', asset.id).map((r) => normLabel(r.name));
  return [...new Set([...labels, ...merged])].filter((l) => l && l !== own).sort();
}
function localValues(project, asset, styleId) {
  const canon = getCanon(project, asset.id);
  const canonFields = Object.fromEntries(Object.entries(canon.fields).filter(([, f]) => f.value || f.locked).map(([k, f]) => [k, { value: f.value, locked: f.locked }]));
  const ad = activeAdaptationRow(project, asset.id, styleId);
  const manual = ad && (ad.author === 'user' || ad.approved) ? ad.text : null;
  return { name: asset.name, description: asset.description ?? '', aliases: aliasesOf(project, asset), canon: canonFields, adaptation: manual };
}
const sameJson = (a, b) => hashObject(a ?? null) === hashObject(b ?? null);

// ---------------------------------------------------------------- stable ids
function ensureLinks(project) {
  const rows = project.db.all(`SELECT * FROM catalog_assets WHERE merged_into IS NULL AND status<>'rejected' ORDER BY type, id`);
  const linked = new Set(project.db.all('SELECT asset_id FROM series_links').map((r) => r.asset_id));
  const used = new Set(project.db.all('SELECT stable_id FROM series_links').map((r) => r.stable_id));
  const styleId = activeStyleId(project);
  for (const a of rows.sort((x, y) => PARENT_LAST(x.type) - PARENT_LAST(y.type))) {
    if (linked.has(a.id)) continue;
    const par = a.parent_id ? project.db.get('SELECT stable_id FROM series_links WHERE asset_id=?', resolveId(project, a.parent_id)) : null;
    let sid = `${a.type}:${par ? `${par.stable_id.split(':')[1]}/` : ''}${slug(a.name)}`, n = 1;
    const base = sid; while (used.has(sid)) sid = `${base}-${++n}`;
    used.add(sid);
    project.db.run('INSERT INTO series_links(stable_id, asset_id, kind, origin, bible_hash, snapshot, updated_at) VALUES (?,?,?,?,?,?,?)', sid, a.id, a.type, 'exported', null, j(localValues(project, a, styleId)), now());
  }
}
export const listLinks = (project) => project.db.all('SELECT * FROM series_links ORDER BY stable_id').map((r) => ({ stable_id: r.stable_id, asset_id: r.asset_id, kind: r.kind, origin: r.origin, updated_at: r.updated_at }));

// ---------------------------------------------------------------- export
export function exportSeries(project, { styleId, types, name } = {}) {
  styleId ??= activeStyleId(project);
  ensureLinks(project);
  const links = project.db.all('SELECT * FROM series_links ORDER BY stable_id');
  const byAsset = new Map(links.map((l) => [l.asset_id, l]));
  const entries = [];
  for (const l of links) {
    const a = assetRow(project, l.asset_id);
    if (!a || a.merged_into || a.status === 'rejected' || (types && !types.includes(a.type))) continue;
    const v = localValues(project, a, styleId);
    const parent = a.parent_id ? byAsset.get(resolveId(project, a.parent_id))?.stable_id ?? null : null;
    entries.push({ stable_id: l.stable_id, type: a.type, name: v.name, description: v.description, parent, aliases: v.aliases, canon: v.canon, adaptation: v.adaptation ? { style_id: styleId, text: v.adaptation } : null, local_ids: [a.id, ...project.db.all('SELECT id FROM catalog_assets WHERE merged_into=?', a.id).map((r) => r.id)] });
  }
  const aliases = {};
  for (const e of entries) { aliases[normLabel(e.name)] = e.stable_id; for (const al of e.aliases) aliases[al] ??= e.stable_id; }
  const bible = { schema: BIBLE_SCHEMA, schema_version: BIBLE_VERSION, exported_at: now(), series: { name: name ?? project.row().name }, source_project: project.slug, style_id: styleId, entries, aliases,
    note: 'stable_id is shared between episodes. Reference images are not embedded (add them per project). local_ids are ids in the exporting project only.' };
  bible.bible_hash = hashObject(entries).slice(0, 16);
  audit(project, { op: 'series.export', entity_type: 'series', entity_id: null, data: { entries: entries.length, bible_hash: bible.bible_hash } });
  return bible;
}

// ---------------------------------------------------------------- import
export function validateBible(b) {
  if (!b || typeof b !== 'object' || b.schema !== BIBLE_SCHEMA) throw badRequest(`not a series bible (schema must be "${BIBLE_SCHEMA}")`);
  if (b.schema_version !== BIBLE_VERSION) throw badRequest(`unsupported series bible schema_version ${b.schema_version} (this build reads ${BIBLE_VERSION})`);
  if (!Array.isArray(b.entries)) throw badRequest('entries[] required');
  const seen = new Set();
  for (const e of b.entries) {
    if (!e || typeof e.stable_id !== 'string' || !/^[a-z_]+:[^\s]+$/.test(e.stable_id)) throw badRequest(`bad stable_id ${JSON.stringify(e?.stable_id)}`);
    if (seen.has(e.stable_id)) throw badRequest(`duplicate stable_id ${e.stable_id}`); seen.add(e.stable_id);
    if (!TYPES.includes(e.type)) throw badRequest(`${e.stable_id}: unknown type "${e.type}"`);
    if (typeof e.name !== 'string' || !e.name.trim()) throw badRequest(`${e.stable_id}: name required`);
    if (e.canon != null && (typeof e.canon !== 'object' || Array.isArray(e.canon))) throw badRequest(`${e.stable_id}: canon must be an object`);
  }
}
/**
 * options: { dry_run, accept: [stable_id | "stable_id:field"] (take the bible's value for these conflicts), style_id }.
 * Returns { dry_run, created:[], matched:[], updated:[{stable_id, asset_id, fields}], unchanged:[], kept:[{stable_id, field, local, incoming}] (manual edits kept = conflicts), id_map }
 */
export function importSeries(project, bible, { dry_run = false, accept = [], style_id } = {}) {
  validateBible(bible);
  ensureLinks(project);
  const styleId = style_id ?? bible.style_id ?? activeStyleId(project);
  const out = { dry_run, created: [], matched: [], updated: [], unchanged: [], kept: [], id_map: {} };
  const acc = (sid, field) => accept.includes(sid) || accept.includes(`${sid}:${field}`);
  const entries = [...bible.entries].sort((a, b) => PARENT_LAST(a.type) - PARENT_LAST(b.type));
  const run = () => {
    for (const e of entries) {
      let link = project.db.get('SELECT * FROM series_links WHERE stable_id=?', e.stable_id);
      let asset = link ? assetRow(project, resolveId(project, link.asset_id)) : null;
      let isNew = false;
      if (!asset) {   // match by name / alias through the project's label map, same type only
        for (const label of [e.name, ...(e.aliases ?? [])]) {
          const m = project.db.get('SELECT l.asset_id FROM catalog_labels l JOIN catalog_assets a ON a.id=l.asset_id WHERE l.type=? AND l.label_norm=? AND a.merged_into IS NULL', e.type, normLabel(label));
          if (m && !project.db.get('SELECT 1 FROM series_links WHERE asset_id=?', m.asset_id)) { asset = assetRow(project, m.asset_id); break; }
        }
        if (asset) out.matched.push({ stable_id: e.stable_id, asset_id: asset.id, name: asset.name });
        else {
          isNew = true;
          if (!dry_run) {
            const par = e.parent ? project.db.get('SELECT asset_id FROM series_links WHERE stable_id=?', e.parent) : null;
            asset = createAsset(project, { type: e.type, name: e.name, description: e.description ?? '', parent_id: par?.asset_id ?? null, origin: 'series', status: 'confirmed', actor: 'system' });
            asset = assetRow(project, asset.id);
          }
          out.created.push({ stable_id: e.stable_id, asset_id: asset?.id ?? null, name: e.name });
        }
        if (!dry_run && asset) {
          project.db.run('INSERT OR REPLACE INTO series_links(stable_id, asset_id, kind, origin, bible_hash, snapshot, updated_at) VALUES (?,?,?,?,?,?,?)', e.stable_id, asset.id, e.type, isNew ? 'imported' : 'matched', bible.bible_hash ?? null, j(isNew ? {} : {}), now());
          link = project.db.get('SELECT * FROM series_links WHERE stable_id=?', e.stable_id);
        }
      }
      if (!asset) { out.id_map[e.stable_id] = null; continue; }   // dry run of a new asset
      out.id_map[e.stable_id] = asset.id;
      const selfLinked = !isNew && link?.origin === 'exported' && !link.bible_hash;   // linked by this project's own id scheme, never synced with a bible: its values are the user's
      if (selfLinked) { out.matched.push({ stable_id: e.stable_id, asset_id: asset.id, name: asset.name }); if (!dry_run) project.db.run(`UPDATE series_links SET origin='matched' WHERE stable_id=?`, e.stable_id); }
      const snap = selfLinked ? {} : (unj(link?.snapshot, {}) ?? {});
      const local = localValues(project, asset, styleId);
      const incoming = { name: e.name, description: e.description ?? '', aliases: [...(e.aliases ?? [])].map(normLabel).sort(), canon: e.canon ?? {}, adaptation: e.adaptation?.text ?? null };
      const changed = [], newSnap = { ...snap };
      const decide = (field, apply, { merge } = {}) => {
        const l = local[field], inc = incoming[field];
        if (sameJson(l, inc)) { newSnap[field] = l; return; }
        const untouched = snap[field] === undefined ? (field === 'canon' ? !Object.keys(l).length : field === 'adaptation' ? l == null : field === 'aliases' ? true : !l || isNew || l === snap[field]) : sameJson(l, snap[field]);
        if (merge || untouched || acc(e.stable_id, field)) { if (inc == null || (typeof inc === 'object' && !Object.keys(inc).length && !Array.isArray(inc))) { newSnap[field] = l; return; } if (!dry_run) apply(inc); changed.push(field); newSnap[field] = inc; }
        else out.kept.push({ stable_id: e.stable_id, asset_id: asset.id, field, local: l, incoming: inc, reason: 'edited in this project since the last import' });
      };
      decide('name', (v) => updateAsset(project, asset.id, { name: v }));
      decide('description', (v) => updateAsset(project, asset.id, { description: v }));
      decide('aliases', (v) => { for (const al of v) project.db.run('INSERT OR IGNORE INTO catalog_labels(type, label_norm, asset_id) VALUES (?,?,?)', asset.type, al, asset.id); }, { merge: true });
      decide('canon', (v) => {
        const defs = canonFieldsFor(asset.type), fields = {};
        for (const [k, f] of Object.entries(v)) if (defs[k]) { const cur = local.canon[k]; const cs = snap.canon?.[k]; const mine = cur && cs && !sameJson(cur, cs); if (mine && !acc(e.stable_id, `canon.${k}`) && !acc(e.stable_id, 'canon')) { out.kept.push({ stable_id: e.stable_id, asset_id: asset.id, field: `canon.${k}`, local: cur, incoming: f, reason: 'edited in this project since the last import' }); continue; } fields[k] = { value: f.value, locked: !!f.locked }; }
        if (Object.keys(fields).length) setCanon(project, asset.id, { fields });
      });
      decide('adaptation', (v) => { storeAdaptation(project, asset.id, styleId, { text: v, author: 'user', note: `series bible ${bible.bible_hash ?? ''}` }); });
      if (!dry_run) project.db.run('UPDATE series_links SET snapshot=?, bible_hash=?, updated_at=? WHERE stable_id=?', j(newSnap), bible.bible_hash ?? null, now(), e.stable_id);
      if (changed.length) out.updated.push({ stable_id: e.stable_id, asset_id: asset.id, fields: changed }); else if (!isNew && !out.kept.some((k) => k.stable_id === e.stable_id)) out.unchanged.push(e.stable_id);
    }
  };
  if (dry_run) run(); else project.db.tx(run);
  if (!dry_run) { audit(project, { op: 'series.import', entity_type: 'series', entity_id: null, data: { created: out.created.length, updated: out.updated.length, kept: out.kept.length, bible_hash: bible.bible_hash } }); project.emit('series.imported', { created: out.created.length, updated: out.updated.length, kept: out.kept.length }); project.emit('assets.changed', { op: 'series_import', ids: Object.values(out.id_map).filter(Boolean) }); }
  return out;
}
