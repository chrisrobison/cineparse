// Asset discovery: cluster per-shot labels into PROPOSED assets, derive links, and produce merge PROPOSALS (never merges).
// Decisions recorded by the user (confirm/reject/rename/merge/split/link/unlink) are sticky: see the rules inline.
import { j, unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { isAbort } from '../util/errors.js';
import { isCapError } from '../providers/errors.js';
import { optionalClient } from '../providers/gateway.js';
import { registerPrompt } from '../prompts/index.js';
import * as CMP from '../prompts/compare_assets.js';
import { effectiveData } from './analysis.js';
import { normLabel, defaultRole, newAssetId, linkedShots, resolveId, assetRow, LOCATION_TYPES } from './catalog.js';
import { ensureLocalFeatures, ensureProviderEmbeddings, getEmbedding, LOCAL_KIND, meanVector, similarityOf, cosine } from './features.js';
import { audit } from './audit.js';
import { textTokens } from './estimate-util.js';

const now = () => new Date().toISOString();

// ---------- similarity helpers (pure, unit-tested)
export function levenshteinRatio(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let k = 1; k <= n; k++) cur[k] = Math.min(prev[k] + 1, cur[k - 1] + 1, prev[k - 1] + (a[i - 1] === b[k - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}
export function labelSimilarity(x, y) {
  if (x === y) return 1;
  const tx = new Set(x.split(' ')), ty = new Set(y.split(' '));
  const inter = [...tx].filter((t) => ty.has(t)).length;
  const jac = inter / (tx.size + ty.size - inter);
  const small = tx.size <= ty.size ? tx : ty, big = tx.size <= ty.size ? ty : tx;
  const contain = [...small].every((t) => big.has(t)) ? 0.8 + 0.1 * Math.min(1, small.size / big.size) : 0;   // "fry" inside "fry delivery boy"
  return Math.max(jac, contain, levenshteinRatio(x, y) * 0.95);
}
const WEIGHTS = { character: { label: 0.75, visual: 0.25 }, creature: { label: 0.75, visual: 0.25 }, location: { label: 0.55, visual: 0.45 }, default: { label: 0.8, visual: 0.2 } };
const EXCLUSIVE = new Set(['character', 'creature', 'location', 'interior_set', 'exterior_set', 'location_variant']);   // cannot be two things in one shot
/** a, b: { labels:[norm], shots:Set, vec } -> { score, rationale } */
export function scorePair(type, a, b, { visualKind = LOCAL_KIND, textSim = null } = {}) {
  let best = { s: 0, x: '', y: '' };
  for (const x of a.labels) for (const y of b.labels) { const s = labelSimilarity(x, y); if (s > best.s) best = { s, x, y }; }
  let sLabel = best.s;
  if (textSim != null) sLabel = Math.max(sLabel, 0.5 * sLabel + 0.5 * Math.max(0, textSim));
  const sVis = a.vec && b.vec ? similarityOf(visualKind, a.vec, b.vec) : null;
  const w = WEIGHTS[type] ?? (LOCATION_TYPES.includes(type) ? WEIGHTS.location : WEIGHTS.default);
  let score = sVis == null ? sLabel : w.label * sLabel + w.visual * sVis;
  const together = [...a.shots].filter((s) => b.shots.has(s));
  const factors = [`labels "${best.x}" ~ "${best.y}": similarity ${sLabel.toFixed(2)}`];
  if (textSim != null) factors.push(`text embedding similarity ${textSim.toFixed(2)}`);
  if (sVis != null) factors.push(`mean visual similarity ${sVis.toFixed(2)} (${visualKind})`); else factors.push('no visual features for one side (label evidence only)');
  if (together.length && EXCLUSIVE.has(type)) { score *= 0.25; factors.push(`both appear in ${together.length} shared shot(s) (${together.slice(0, 3).join(', ')}): probably different`); }
  return { score: Math.round(score * 1e4) / 1e4, rationale: { label_similarity: Math.round(sLabel * 1e4) / 1e4, visual_similarity: sVis == null ? null : Math.round(sVis * 1e4) / 1e4, visual_kind: sVis == null ? null : visualKind, co_occurring_shots: together, matched_labels: [best.x, best.y], weights: w, factors } };
}

// ---------- mentions
export function extractMentions(project, minConfidence = 0) {
  const rows = project.db.all(`SELECT a.shot_id, a.machine_data, a.user_data FROM shot_analysis a JOIN shots s ON s.id=a.shot_id ORDER BY s.source_id, s.start`);
  const out = [];
  for (const r of rows) {
    const d = unj(r.user_data) ?? unj(r.machine_data);
    if (!d) continue;
    const conf = d.confidence ?? 0.5;
    const push = (type, role, tagged, extra = {}) => {
      if (!tagged || tagged.value === 'unknown') return;
      const key = normLabel(tagged.value);
      if (!key || key === 'unknown') return;
      const c = Math.round(conf * (tagged.basis === 'observed' ? 1 : 0.7) * 1e3) / 1e3;
      if (c < minConfidence) return;
      out.push({ shot_id: r.shot_id, type, role, label: tagged.value, key, basis: tagged.basis === 'observed' ? 'observed' : 'inferred', confidence: c, ...extra });
    };
    for (const ch of d.characters ?? []) push('character', 'appears', ch.label, { bbox: ch.bbox ?? null, wardrobe: ch.wardrobe?.value !== 'unknown' ? ch.wardrobe.value : null });
    push('location', 'setting', d.location?.label, { ie: d.location?.interior_exterior?.value, tod: d.time_of_day?.value });
    for (const p of d.props ?? []) push('prop', 'present', p);
    for (const v of d.vehicles ?? []) push('vehicle', 'present', v);
  }
  return out;
}

const top = (counts, n = 3) => [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, n).map((x) => x[0]);

/** Phase A (synchronous, one transaction): assets + links from mentions. Returns counters + touched asset ids. */
export function applyMentions(project, mentions) {
  const out = { assets_created: 0, assets_matched: 0, links_added: 0, links_updated: 0, links_removed: 0, orphans_removed: 0, ignored_rejected: 0 };
  const groups = new Map();
  for (const m of mentions) { const k = `${m.type}\u0000${m.key}`; (groups.get(k) ?? groups.set(k, []).get(k)).push(m); }
  const wanted = new Set();   // asset|shot|role keys produced now
  project.db.tx(() => {
    for (const [, ms] of groups) {
      const { type, key } = ms[0];
      const lab = project.db.get('SELECT asset_id FROM catalog_labels WHERE type=? AND label_norm=?', type, key);
      let asset = lab ? assetRow(project, resolveId(project, lab.asset_id)) : null;
      if (asset?.status === 'rejected') { out.ignored_rejected += ms.length; continue; }
      const rawCounts = new Map(); for (const m of ms) rawCounts.set(m.label, (rawCounts.get(m.label) ?? 0) + 1);
      if (!asset) {
        const id = newAssetId(project, type), t = now();
        project.db.run(`INSERT INTO catalog_assets(id,type,name,description,status,origin,meta,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`, id, type, top(rawCounts, 1)[0], '', 'proposed', 'discovered', j({}), t, t);
        project.db.run('INSERT OR IGNORE INTO catalog_labels(type,label_norm,asset_id) VALUES (?,?,?)', type, key, id);
        asset = assetRow(project, id);
        out.assets_created++;
        audit(project, { actor: 'system', op: 'asset.discovered', entity_type: 'asset', entity_id: id, data: { type, label: asset.name, shots: ms.length } });
      } else out.assets_matched++;
      for (const m of ms) {
        const role = m.role ?? defaultRole(type);
        // a user decision on this very mention (moved to another asset by split, or unlinked) wins over the machine
        const decided = project.db.get(`SELECT 1 x FROM catalog_asset_links l WHERE l.shot_id=? AND l.mention_key=? AND l.role=? AND (l.origin='manual' OR l.state='unlinked') AND (l.asset_id<>? OR l.state='unlinked')`, m.shot_id, key, role, asset.id);
        const mine = project.db.get('SELECT * FROM catalog_asset_links WHERE asset_id=? AND shot_id=? AND role=?', asset.id, m.shot_id, role);
        if (decided || mine?.state === 'unlinked') continue;
        wanted.add(`${asset.id}|${m.shot_id}|${role}`);
        if (!mine) {
          project.db.run(`INSERT INTO catalog_asset_links(asset_id,shot_id,role,confidence,basis,bbox,origin,state,mention_key,updated_at) VALUES (?,?,?,?,?,?,'auto','active',?,?)`, asset.id, m.shot_id, role, m.confidence, m.basis, j(m.bbox ?? null), key, now());
          out.links_added++;
        } else if (mine.origin === 'auto') {
          project.db.run(`UPDATE catalog_asset_links SET confidence=?, basis=?, bbox=?, mention_key=?, updated_at=? WHERE asset_id=? AND shot_id=? AND role=?`, m.confidence, m.basis, j(m.bbox ?? null), key, now(), asset.id, m.shot_id, role);
          out.links_updated++;
        }
      }
      // refresh the machine-written description unless the user wrote one
      if (!asset.description_edited) {
        const wardrobe = new Map(); const tod = new Map(); const ie = new Map();
        for (const m of ms) { if (m.wardrobe) wardrobe.set(m.wardrobe, (wardrobe.get(m.wardrobe) ?? 0) + 1); if (m.tod && m.tod !== 'unknown') tod.set(m.tod, (tod.get(m.tod) ?? 0) + 1); if (m.ie && m.ie !== 'unknown') ie.set(m.ie, (ie.get(m.ie) ?? 0) + 1); }
        const n = new Set(ms.map((m) => m.shot_id)).size;
        const bits = [`Seen in ${n} shot(s) (from automatic shot analysis; not verified).`];
        if (wardrobe.size) bits.push(`Wardrobe: ${top(wardrobe).join('; ')}.`);
        if (ie.size) bits.push(`${top(ie, 1)[0]}.`);
        if (tod.size) bits.push(`Time of day: ${top(tod).join(', ')}.`);
        project.db.run('UPDATE catalog_assets SET description=?, updated_at=? WHERE id=?', bits.join(' '), now(), asset.id);
      }
      const labels = [...rawCounts.entries()].map(([label, count]) => ({ label, count }));
      project.db.run('UPDATE catalog_assets SET meta=? WHERE id=?', j({ ...unj(asset.meta, {}), discovered_labels: labels }), asset.id);
    }
    // machine links that are no longer supported by any analysis disappear (manual links and tombstones stay)
    for (const l of project.db.all(`SELECT asset_id, shot_id, role FROM catalog_asset_links WHERE origin='auto' AND state='active' AND mention_key IS NOT NULL`)) {
      if (!wanted.has(`${l.asset_id}|${l.shot_id}|${l.role}`)) { project.db.run('DELETE FROM catalog_asset_links WHERE asset_id=? AND shot_id=? AND role=?', l.asset_id, l.shot_id, l.role); out.links_removed++; }
    }
    // pristine machine-made assets that lost all evidence are removed (touched ones are never deleted)
    for (const a of project.db.all(`SELECT id FROM catalog_assets WHERE origin='discovered' AND status='proposed' AND name_edited=0 AND description_edited=0 AND merged_into IS NULL
      AND NOT EXISTS (SELECT 1 FROM catalog_asset_links WHERE asset_id=catalog_assets.id) AND NOT EXISTS (SELECT 1 FROM catalog_asset_images WHERE asset_id=catalog_assets.id)
      AND NOT EXISTS (SELECT 1 FROM catalog_assets c WHERE c.parent_id=catalog_assets.id OR c.merged_into=catalog_assets.id)
      AND NOT EXISTS (SELECT 1 FROM audit_log WHERE entity_type='asset' AND entity_id=catalog_assets.id AND actor='user')`)) {
      project.db.run('DELETE FROM catalog_assets WHERE id=?', a.id); out.orphans_removed++;
      audit(project, { actor: 'system', op: 'asset.orphan_removed', entity_type: 'asset', entity_id: a.id });
    }
  });
  return out;
}

/** candidate pairs among live assets of one type family: [{type, a, b, score, rationale}] (deterministic part) */
export function candidatePairs(project, { vectorsByShot, visualKind, textVectors, threshold }) {
  const live = project.db.all(`SELECT * FROM catalog_assets WHERE merged_into IS NULL AND status<>'rejected' ORDER BY id`);
  const byFam = new Map();
  for (const a of live) { const f = LOCATION_TYPES.includes(a.type) ? 'location' : a.type; (byFam.get(f) ?? byFam.set(f, []).get(f)).push(a); }
  const feat = new Map();
  for (const a of live) {
    const shots = linkedShots(project, a.id).map((s) => s.id);
    const labels = new Set([normLabel(a.name), ...project.db.all('SELECT label_norm FROM catalog_labels WHERE asset_id=?', a.id).map((r) => r.label_norm)].filter(Boolean));
    const vs = shots.map((s) => vectorsByShot.get(s)).filter(Boolean);
    feat.set(a.id, { labels: [...labels], shots: new Set(shots), vec: vs.length ? meanVector(vs) : null });
  }
  const out = [];
  for (const [, list] of byFam) {
    const cap = list.slice(0, 400);
    for (let i = 0; i < cap.length; i++) for (let k = i + 1; k < cap.length; k++) {
      const a = cap[i], b = cap[k];
      const ts = textVectors?.get(a.id) && textVectors?.get(b.id) ? cosine(textVectors.get(a.id), textVectors.get(b.id)) : null;
      const { score, rationale } = scorePair(a.type === b.type ? a.type : 'location', feat.get(a.id), feat.get(b.id), { visualKind, textSim: ts });
      if (score >= threshold) out.push({ type: a.type, a: a.id < b.id ? a.id : b.id, b: a.id < b.id ? b.id : a.id, score, rationale });
    }
  }
  return out.sort((x, y) => y.score - x.score);
}

function sampleDescriptions(project, assetId, n = 3) {
  const rows = linkedShots(project, assetId).slice(0, n);
  return rows.map((s) => { const d = effectiveData(project.db.get('SELECT * FROM shot_analysis WHERE shot_id=?', s.id)); return d?.description?.value ?? ''; }).filter(Boolean);
}
export function comparisonPayload(project, id) {
  const a = assetRow(project, id);
  return { id: a.id, name: a.name, description: a.description, shots: linkedShots(project, id).length, samples: sampleDescriptions(project, id) };
}
export function parseVerdict(json) {
  if (!json || typeof json !== 'object') return null;
  const v = String(json.verdict ?? '').toLowerCase();
  if (!['same', 'different', 'uncertain'].includes(v)) return null;
  const c = typeof json.confidence === 'number' && json.confidence >= 0 && json.confidence <= 1 ? json.confidence : null;
  return { verdict: v, confidence: c ?? 0.5, reason: typeof json.reason === 'string' ? json.reason.slice(0, 400) : '' };
}

/**
 * Full discovery run (the `assets_discover` stage body).
 * Phase A applies assets/links; Phase B scores pairs; Phase C (optional) asks text_generation to compare pairs in the uncertainty band;
 * Phase D stores proposals. A user-dismissed (or accepted) pair is never re-opened.
 */
export async function discoverAssets(project, { config, signal, progress = () => {}, runId = null, allowUnpriced = false }) {
  const out = { llm_calls: 0, llm_cached: 0, partial: false };
  progress(0.05, 'extracting mentions');
  const mentions = extractMentions(project, config.min_confidence);
  Object.assign(out, { mentions: mentions.length }, applyMentions(project, mentions));
  signal?.throwIfAborted?.();

  progress(0.3, 'visual features');
  const shotIds = [...new Set(project.db.all(`SELECT DISTINCT shot_id FROM catalog_asset_links WHERE state='active'`).map((r) => r.shot_id))];
  const shots = shotIds.map((id) => project.db.get('SELECT * FROM shots WHERE id=?', id)).filter(Boolean);
  let visualKind = LOCAL_KIND, vectors = new Map();
  const imgClient = optionalClient(project, 'image_embedding', { stage: 'assets_discover', signal, runId, allowUnpriced });
  if (imgClient) {
    try { const r = await ensureProviderEmbeddings(project, shots, imgClient, { signal }); visualKind = r.kind; vectors = r.vectors; out.visual_features = r.kind; }
    catch (e) { if (isAbort(e)) throw e; out.visual_features_note = `image_embedding failed (${isCapError(e) ? 'spend cap' : e.message}); using ${LOCAL_KIND}`; if (isCapError(e)) out.partial = true; imgClient.failed = true; }
  }
  if (!vectors.size) { visualKind = LOCAL_KIND; vectors = await ensureLocalFeatures(project, shots, { signal }); out.visual_features = LOCAL_KIND; }

  progress(0.5, 'scoring pairs');
  let textVectors = null;
  const txtClient = optionalClient(project, 'text_embedding', { stage: 'assets_discover', signal, runId, allowUnpriced });
  if (txtClient) {
    try {
      const live = project.db.all(`SELECT id,name,description FROM catalog_assets WHERE merged_into IS NULL AND status<>'rejected'`);
      const res = await txtClient.call('embedTexts', { input: live.map((a) => `${a.name}. ${a.description}`.slice(0, 1000)) }, { unit: 'assets', estimate: { inputTokens: live.reduce((x, a) => x + textTokens(a.name + a.description), 0) } });
      textVectors = new Map(live.map((a, i) => [a.id, res.vectors[i]])); out.text_embeddings = true;
    } catch (e) { if (isAbort(e)) throw e; out.text_embeddings_note = e.message; if (isCapError(e)) out.partial = true; }
  }
  const pairs = candidatePairs(project, { vectorsByShot: vectors, visualKind, textVectors, threshold: Math.min(config.llm_band, config.propose_threshold) });

  // Phase C: LLM adjudication of pairs in the band (cached per pair/content/model)
  const llm = config.llm === 'off' ? null : optionalClient(project, 'text_generation', { stage: 'assets_discover', signal, runId, allowUnpriced });
  const verdicts = new Map();
  if (llm) {
    const pid = registerPrompt(project, CMP);
    const band = pairs.filter((p) => p.score >= config.llm_band && project.db.get('SELECT status FROM catalog_merge_proposals WHERE a_id=? AND b_id=?', p.a, p.b)?.status !== 'dismissed').slice(0, config.llm_max_pairs);
    let i = 0;
    for (const p of band) {
      progress(0.55 + 0.4 * (i++ / Math.max(1, band.length)), `comparing ${p.a} / ${p.b}`);
      const A = comparisonPayload(project, p.a), B = comparisonPayload(project, p.b);
      const key = `${p.a}|${p.b}`, hash = hashObject({ A, B, model: llm.id, v: CMP.PROMPT_VERSION });
      const hit = project.unit('assets_compare', key);
      if (hit && hit.input_hash === hash) { verdicts.set(key, unj(hit.output)); out.llm_cached++; continue; }
      const prompt = CMP.buildPrompt({ type: p.type, a: A, b: B });
      try {
        const r = await llm.call('generateText', { system: CMP.system, prompt, jsonSchema: CMP.jsonSchema, temperature: 0, maxTokens: 300 }, { promptVersion: pid, unit: key, estimate: { inputTokens: textTokens(CMP.system) + textTokens(prompt), outputTokens: 80 } });
        out.llm_calls++;
        const v = parseVerdict(r.json) ?? { verdict: 'uncertain', confidence: 0, reason: 'unparseable model answer' };
        verdicts.set(key, v); project.setUnit('assets_compare', key, hash, v);
      } catch (e) {
        if (isAbort(e)) throw e;
        if (isCapError(e)) { out.partial = true; out.stopped = 'spend_cap'; out.message = `stopped: ${e.message}; deterministic results kept, re-run to continue LLM comparisons`; break; }
        out.llm_errors = (out.llm_errors ?? 0) + 1;
      }
    }
  }

  // Phase D: store proposals (synchronous)
  progress(0.97, 'storing proposals');
  let open = 0, llmDismissed = 0;
  project.db.tx(() => {
    const keep = new Set();
    for (const p of pairs) {
      const a = assetRow(project, p.a), b = assetRow(project, p.b);
      if (!a || !b || a.merged_into || b.merged_into || a.status === 'rejected' || b.status === 'rejected') continue;
      const v = verdicts.get(`${p.a}|${p.b}`) ?? null;
      let score = p.score, status = 'open', dismissedBy = null;
      if (v?.verdict === 'same' && v.confidence >= 0.5) score = Math.max(score, 0.7 + 0.3 * v.confidence);
      if (v?.verdict === 'different' && v.confidence >= 0.6) { status = 'dismissed'; dismissedBy = 'llm'; }
      if (score < config.propose_threshold && !(v?.verdict === 'same' && v.confidence >= 0.7)) continue;
      const ex = project.db.get('SELECT * FROM catalog_merge_proposals WHERE a_id=? AND b_id=?', p.a, p.b);
      const rationale = { ...p.rationale, ...(v ? { llm: v } : {}) };
      keep.add(`${p.a}|${p.b}`);
      if (ex) {
        if (ex.status !== 'open' && !(ex.status === 'dismissed' && ex.dismissed_by === 'llm')) continue;   // user decisions (accepted / dismissed by user) are final
        project.db.run(`UPDATE catalog_merge_proposals SET score=?, rationale=?, method=?, llm_verdict=?, status=?, dismissed_by=?, updated_at=? WHERE id=?`, score, j(rationale), v ? 'llm' : 'deterministic', j(v), status, dismissedBy, now(), ex.id);
      } else {
        project.db.run(`INSERT INTO catalog_merge_proposals(type,a_id,b_id,score,rationale,method,llm_verdict,status,dismissed_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, p.type, p.a, p.b, score, j(rationale), v ? 'llm' : 'deterministic', j(v), status, dismissedBy, now(), now());
      }
      if (status === 'open') open++; else llmDismissed++;
    }
    for (const ex of project.db.all(`SELECT id,a_id,b_id FROM catalog_merge_proposals WHERE status='open'`)) if (!keep.has(`${ex.a_id}|${ex.b_id}`)) project.db.run('DELETE FROM catalog_merge_proposals WHERE id=?', ex.id);
  });
  out.proposals_open = open; out.proposals_dismissed_by_llm = llmDismissed;
  out.assets_total = project.db.get('SELECT COUNT(*) n FROM catalog_assets WHERE merged_into IS NULL').n;
  project.emit('assets.changed', { op: 'discover', ids: [], summary: out });
  project.emit('catalog.proposals', { open });
  return out;
}

/** digest of the catalog state (assets + active links); used as a cache input by downstream stages */
export function catalogDigest(project) {
  return hashObject({
    a: project.db.all(`SELECT id,type,name,status,merged_into FROM catalog_assets ORDER BY id`),
    l: project.db.all(`SELECT asset_id,shot_id,role,state FROM catalog_asset_links ORDER BY asset_id,shot_id,role`),
  });
}
export function analysisDigest(project) {
  return hashObject(project.db.all('SELECT shot_id,input_hash,user_edited_at,analyzed_at,status FROM shot_analysis ORDER BY shot_id'));
}
