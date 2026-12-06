// Locations as first-class entities: consolidate every view of a location across (non-consecutive) shots from the shot analyses.
import { j, unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { isAbort } from '../util/errors.js';
import { isCapError, stopKind } from '../providers/errors.js';
import { optionalClient } from '../providers/gateway.js';
import { registerPrompt } from '../prompts/index.js';
import * as LOCB from '../prompts/location_batch.js';
import { resolveProposals, isLocationType } from './clustering.js';
import { effectiveData } from './analysis.js';
import { linkedShots, assetRow, normLabel, LOCATION_TYPES } from './catalog.js';
import { textTokens } from './estimate-util.js';
import { audit } from './audit.js';

const now = () => new Date().toISOString();
const known = (t) => (t && t.value && t.value !== 'unknown' ? t.value : null);
const SYMMETRIC = new Set(['next_to', 'opposite']);
const FLIP = { right_of: 'left_of', behind: 'in_front_of', below: 'above' };
const kindOf = (label, list) => (/\b(door|doorway|gate|entrance|exit|archway|hatch)\b/.test(label) ? 'door' : /\b(window|skylight|porthole)\b/.test(label) ? 'window' : list === 'furniture' ? 'furniture' : list === 'entrances_exits' ? 'entrance_exit' : 'architecture');

function aggregateElements(entries) {   // entries: [{label, shot_id, basis}]
  const m = new Map();
  for (const e of entries) {
    const k = normLabel(e.label); if (!k) continue;
    const o = m.get(k) ?? { key: k, labels: new Map(), shots: new Set(), observed: false };
    o.labels.set(e.label, (o.labels.get(e.label) ?? 0) + 1); o.shots.add(e.shot_id); if (e.basis === 'observed') o.observed = true;
    m.set(k, o);
  }
  return [...m.values()].map((o) => ({ label: [...o.labels.entries()].sort((a, b) => b[1] - a[1])[0][0], shots: [...o.shots], count: o.shots.size, basis: o.observed ? 'observed' : 'inferred' })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}
const group = (views, pick) => { const g = {}; for (const v of views) { const k = pick(v); if (k) (g[k] ??= []).push(v.shot_id); } return g; };

/** tentative layout from reported spatial relations; null (+ reason) without enough evidence. Pure. */
export function buildLayout(relationsRaw, elementEntries, { minRelations = 2, minElements = 3 } = {}) {
  const rels = new Map();
  for (const r of relationsRaw) {
    let a = normLabel(r.subject), b = normLabel(r.object), rel = r.relation;
    if (!a || !b || a === b) continue;
    if (FLIP[rel]) { [a, b] = [b, a]; rel = FLIP[rel]; }
    if (SYMMETRIC.has(rel) && a > b) [a, b] = [b, a];
    const k = `${a}|${rel}|${b}`;
    const o = rels.get(k) ?? { a, relation: rel, b, shots: new Set(), observed: false, labels: { [a]: r.subject, [b]: r.object } };
    o.shots.add(r.shot_id); if (r.basis === 'observed') o.observed = true;
    rels.set(k, o);
  }
  const endpoints = new Set([...rels.values()].flatMap((r) => [r.a, r.b]));
  if (rels.size < minRelations || endpoints.size < minElements) {
    return { layout: null, reason: `insufficient evidence for a layout: need at least ${minRelations} distinct spatial relations between at least ${minElements} distinct elements; found ${rels.size} relation(s) between ${endpoints.size} element(s)` };
  }
  const listed = new Map();   // key -> { label, kind, basis, shots }
  for (const e of elementEntries) { const k = normLabel(e.label); if (!k) continue; const o = listed.get(k) ?? { label: e.label, kind: kindOf(k, e.list), observed: false, shots: new Set() }; o.shots.add(e.shot_id); if (e.basis === 'observed') o.observed = true; listed.set(k, o); }
  const ids = new Map();
  const elements = [...endpoints].sort().map((k, i) => {
    const l = listed.get(k); const id = `e${i + 1}`; ids.set(k, id);
    const anyRel = [...rels.values()].find((r) => r.a === k || r.b === k);
    return { id, label: l?.label ?? anyRel.labels[k], kind: l?.kind ?? kindOf(k, null), status: l ? (l.observed ? 'observed' : 'inferred') : 'unobserved', shots: l ? [...l.shots] : [] };
  });
  const relations = [...rels.values()].map((r) => ({ a: ids.get(r.a), relation: r.relation, b: ids.get(r.b), basis: r.observed ? 'observed' : 'inferred', count: r.shots.size, shots: [...r.shots] }));
  const conflicts = [];
  for (const r of rels.values()) if (!SYMMETRIC.has(r.relation) && r.a < r.b && rels.has(`${r.b}|${r.relation}|${r.a}`)) conflicts.push({ a: ids.get(r.a), b: ids.get(r.b), relation: r.relation, note: 'contradicting reports in different shots' });
  return { layout: { status: 'tentative', elements, relations, conflicts, notes: ['Derived only from spatial relations reported in shot analyses; no geometry, scale or coordinates are implied.', 'Element status: observed = listed with an observed basis, inferred = only inferred, unobserved = appears only as the endpoint of a reported relation.'] }, reason: null };
}

export function buildLocationProfile(project, assetId, { minRelations = 2, minElements = 3 } = {}) {
  const asset = assetRow(project, assetId);
  const shots = linkedShots(project, assetId);
  const views = [], rels = [], ents = [];
  for (const s of shots) {
    const d = effectiveData(project.db.get('SELECT * FROM shot_analysis WHERE shot_id=?', s.id));
    const fr = project.db.all('SELECT role,thumb_path FROM shot_frames WHERE shot_id=? ORDER BY idx', s.id);
    const m = fr.find((f) => f.role === 'middle') ?? fr[Math.floor(fr.length / 2)];
    const v = { shot_id: s.id, source_id: s.source_id, start: s.start, end: s.end, thumbnail_url: m ? `/media/${project.slug}/${m.thumb_path}` : null, analyzed: !!d,
      framing: known(d?.camera?.framing), angle: known(d?.camera?.angle), movement: known(d?.camera?.movement), interior_exterior: known(d?.location?.interior_exterior), time_of_day: known(d?.time_of_day),
      lighting: { type: known(d?.lighting?.type), quality: known(d?.lighting?.quality), direction: known(d?.lighting?.direction) }, view_direction: known(d?.location?.view_direction) };
    views.push(v);
    if (!d) continue;
    for (const [list, arr] of [['architecture', d.location.architecture], ['furniture', d.location.furniture], ['entrances_exits', d.location.entrances_exits]]) for (const e of arr ?? []) ents.push({ label: e.value, shot_id: s.id, basis: e.basis, list });
    for (const r of d.location.spatial_relations ?? []) rels.push({ ...r, shot_id: s.id });
  }
  // separate appearances = maximal runs of consecutive shots (per source) the location is linked to
  let runs = 0;
  { const all = project.db.all('SELECT id,source_id,idx FROM shots ORDER BY source_id, idx'); const set = new Set(shots.map((s) => s.id)); let prev = false, ps = null; for (const s of all) { const on = set.has(s.id); if (on && (!prev || ps !== s.source_id)) runs++; prev = on; ps = s.source_id; } }
  const elements = { architecture: aggregateElements(ents.filter((e) => e.list === 'architecture')), furniture: aggregateElements(ents.filter((e) => e.list === 'furniture')), entrances_exits: aggregateElements(ents.filter((e) => e.list === 'entrances_exits')) };
  const refs = []; const seen = new Set();
  for (const v of views) { const k = `${v.angle}|${v.framing}|${v.time_of_day}|${v.view_direction}`; if (!seen.has(k) && refs.length < 12) { seen.add(k); refs.push({ shot_id: v.shot_id, thumbnail_url: v.thumbnail_url, framing: v.framing, angle: v.angle, time_of_day: v.time_of_day, interior_exterior: v.interior_exterior, view_direction: v.view_direction }); } }
  const lay = buildLayout(rels, ents, { minRelations, minElements });
  const profile = {
    asset_id: assetId, name: asset?.name, shots: views.length, appearances: runs, analyzed_shots: views.filter((v) => v.analyzed).length,
    views, reference_views: refs,
    organized: { by_camera_angle: group(views, (v) => v.angle), by_framing: group(views, (v) => v.framing), by_time_of_day: group(views, (v) => v.time_of_day), by_interior_exterior: group(views, (v) => v.interior_exterior),
      by_lighting: group(views, (v) => v.lighting.type), by_view_direction: group(views, (v) => v.view_direction) },
    elements, layout: lay.layout, layout_reason: lay.reason,
  };
  profile.input_hash = hashObject({ views: views.map((v) => [v.shot_id, v.framing, v.angle, v.interior_exterior, v.time_of_day, v.lighting, v.view_direction]), elements, layout: lay.layout, name: asset?.name });
  profile.description = deterministicDescription(profile);
  profile.description_by = 'deterministic';
  return profile;
}
export function deterministicDescription(p) {
  const bits = [];
  const ie = Object.keys(p.organized.by_interior_exterior);
  bits.push(`${p.name}: ${ie.length ? ie.join('/') + ' location' : 'location'} seen in ${p.shots} shot(s)${p.appearances > 1 ? ` across ${p.appearances} separate appearances` : ''}${p.analyzed_shots < p.shots ? ` (${p.analyzed_shots} analysed)` : ''}.`);
  const tod = Object.keys(p.organized.by_time_of_day); if (tod.length) bits.push(`Seen at: ${tod.join(', ')}.`);
  const fmt = (arr) => arr.slice(0, 6).map((e) => `${e.label}${e.basis === 'inferred' ? ' (inferred)' : ''}`).join(', ');
  if (p.elements.architecture.length) bits.push(`Architecture: ${fmt(p.elements.architecture)}.`);
  if (p.elements.furniture.length) bits.push(`Furniture: ${fmt(p.elements.furniture)}.`);
  if (p.elements.entrances_exits.length) bits.push(`Entrances/exits: ${fmt(p.elements.entrances_exits)}.`);
  const lt = Object.keys(p.organized.by_lighting); if (lt.length) bits.push(`Lighting: ${lt.join(', ')}.`);
  const an = Object.keys(p.organized.by_camera_angle), fr = Object.keys(p.organized.by_framing);
  if (an.length || fr.length) bits.push(`Coverage: ${[...fr, ...an].join(', ')}.`);
  return bits.join(' ');
}

export function locationAssets(project) {
  return project.db.all(`SELECT * FROM catalog_assets WHERE merged_into IS NULL AND status<>'rejected' AND type IN (${LOCATION_TYPES.map(() => '?').join(',')}) ORDER BY id`, ...LOCATION_TYPES);
}
export function storedProfile(project, id) { const r = project.db.get('SELECT * FROM location_profiles WHERE asset_id=?', id); return r ? { ...unj(r.data), generated_by: r.generated_by, updated_at: r.updated_at, stored_hash: r.input_hash } : null; }
/** profile for the API: stored (with LLM text if any) when still current, otherwise the live deterministic one */
export function getLocationProfile(project, id, cfg = project.config('locations')) {
  const live = buildLocationProfile(project, id, { minRelations: cfg.min_relations, minElements: cfg.min_elements });
  const st = storedProfile(project, id);
  if (st && st.stored_hash === live.input_hash) return { ...live, description: st.description ?? live.description, description_by: st.description_by ?? live.description_by, stale: false, updated_at: st.updated_at };
  return { ...live, stale: !!st, updated_at: st?.updated_at ?? null };
}

/**
 * the `locations_consolidate` stage body. Runs AFTER asset discovery and BEFORE scene identification:
 *  1. location merge proposals are reviewed with the image-aware verification (batched) and guarded auto-merge (see clustering.js),
 *  2. every surviving location gets a deterministic profile; text descriptions are written several locations per call.
 */
export async function consolidateLocations(project, { config, signal, progress = () => {}, runId = null, allowUnpriced = false }) {
  const out = { locations: 0, updated: 0, unchanged: 0, llm_calls: 0, layouts: 0, layouts_null: 0, partial: false, auto_merged: 0 };
  const llm = config.llm === 'off' ? null : optionalClient(project, 'text_generation', { stage: 'locations_consolidate', signal, runId, allowUnpriced });
  // 1. merge views of the same place (proposals made by discovery)
  const acfg = project.config('assets');
  const imgVerify = acfg.image_verify === 'off' || !llm ? null : optionalClient(project, 'image_analysis', { stage: 'locations_consolidate', signal, runId, allowUnpriced });
  progress(0.02, 'merging views of the same location');
  await resolveProposals(project, { typeFilter: isLocationType, config: acfg, textClient: llm, imageClient: imgVerify, signal, progress: (f, m) => progress(0.02 + f * 0.4, m), out });
  const list = locationAssets(project);
  // 2. profiles, then batched descriptions
  const pending = [];
  let i = 0;
  for (const a of list) {
    progress(0.45 + 0.2 * (i++ / Math.max(1, list.length)), a.name);
    signal?.throwIfAborted?.();
    out.locations++;
    const prof = buildLocationProfile(project, a.id, { minRelations: config.min_relations, minElements: config.min_elements });
    prof.layout ? out.layouts++ : out.layouts_null++;
    const st = storedProfile(project, a.id);
    if (st && st.stored_hash === prof.input_hash && (!llm || st.description_by !== 'deterministic' || llm.failedBefore)) { out.unchanged++; continue; }
    pending.push({ a, prof });
  }
  const texts = new Map();
  if (llm && !out.stopped) {
    const pid = registerPrompt(project, LOCB);
    const batches = [];
    const withShots = pending.filter((x) => x.prof.shots);
    for (let k = 0; k < withShots.length; k += config.llm_batch_size) batches.push(withShots.slice(k, k + config.llm_batch_size));
    let bi = 0;
    for (const batch of batches) {
      progress(0.65 + 0.3 * (bi++ / Math.max(1, batches.length)), `describing ${batch.length} location(s)`);
      const items = batch.map(({ a, prof }) => ({ id: a.id, name: a.name, profile: { views: prof.views.length, appearances: prof.appearances, organized: prof.organized, elements: prof.elements, layout_available: !!prof.layout, time_of_day: Object.keys(prof.organized.by_time_of_day) } }));
      const prompt = LOCB.buildPrompt({ items });
      try {
        const r = await llm.call('generateText', { system: LOCB.system, prompt, jsonSchema: LOCB.jsonSchema, temperature: 0.2, maxTokens: 400 * batch.length + 100 }, { promptVersion: pid, unit: batch.map((b) => b.a.id).join('+').slice(0, 200), estimate: { inputTokens: textTokens(LOCB.system) + textTokens(prompt), outputTokens: 180 * batch.length } });
        out.llm_calls++;
        const arr = Array.isArray(r.json?.results) ? r.json.results : [];
        for (const x of arr) if (x && typeof x.id === 'string' && typeof x.description === 'string' && x.description.trim()) texts.set(x.id, x.description.trim().slice(0, 2000));
      } catch (e) {
        if (isAbort(e)) throw e;
        if (isCapError(e)) { out.partial = true; out.stopped = stopKind(e); out.message = `stopped: ${e.message}; deterministic descriptions kept`; break; }
        out.llm_errors = (out.llm_errors ?? 0) + 1;
      }
    }
  }
  for (const { a, prof } of pending) {
    let by = 'deterministic';
    if (texts.has(a.id)) { prof.description = texts.get(a.id); by = `${llm.record.id}:${llm.model}`; }
    prof.description_by = by;
    const { input_hash, ...data } = prof;
    project.db.tx(() => {
      project.db.run(`INSERT INTO location_profiles(asset_id,data,input_hash,generated_by,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(asset_id) DO UPDATE SET data=excluded.data,input_hash=excluded.input_hash,generated_by=excluded.generated_by,updated_at=excluded.updated_at`, a.id, j(data), input_hash, by, now());
      const cur = assetRow(project, a.id);
      if (!cur.description_edited) project.db.run('UPDATE catalog_assets SET description=?, updated_at=? WHERE id=?', prof.description, now(), a.id);   // user-written descriptions are never replaced
      audit(project, { actor: 'system', op: 'location.consolidated', entity_type: 'asset', entity_id: a.id, data: { shots: prof.shots, layout: !!prof.layout, description_by: by } });
    });
    out.updated++;
  }
  project.emit('locations.updated', { ids: list.map((a) => a.id) });
  return out;
}
