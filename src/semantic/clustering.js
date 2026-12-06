// Cross-shot clustering helpers shared by `assets_discover` and `locations_consolidate`:
//  1. batched text verdicts for candidate pairs (many pairs per call, answers keyed by pair id, cached per pair),
//  2. image-aware verification of AMBIGUOUS pairs (reference frames of both sides, several pairs per call, needs an image-capable provider),
//  3. guarded auto-merge: only an LLM verdict "same" with confidence >= assets.auto_merge_confidence AND, for characters/locations, a second signal
//     (visual-feature similarity >= assets.auto_merge_visual, or the two never appear in the same shot - and co-occurrence is a hard veto).
//     User-touched assets and user-dismissed pairs are never merged; every merge is logged in catalog_merges (status 'auto_merged'), listed by
//     GET /catalog/auto-merges and undoable. Without an LLM nothing is auto-merged (proposals only).
import { readFileSync } from 'node:fs';
import { j, unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { isAbort } from '../util/errors.js';
import { isCapError, stopKind } from '../providers/errors.js';
import { registerPrompt } from '../prompts/index.js';
import * as CMPB from '../prompts/compare_assets_batch.js';
import * as CMPI from '../prompts/compare_assets_images.js';
import { effectiveData } from './analysis.js';
import { linkedShots, assetRow, mergeAssets, LOCATION_TYPES, resolveId } from './catalog.js';
import { textTokens } from './estimate-util.js';
import { framesOf } from './analysis.js';

const now = () => new Date().toISOString();
export const isLocationType = (t) => LOCATION_TYPES.includes(t);
export const NON_LOCATION = (t) => !isLocationType(t);
export const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

function sampleDescriptions(project, assetId, n = 3) {
  return linkedShots(project, assetId).slice(0, n).map((s) => effectiveData(project.db.get('SELECT * FROM shot_analysis WHERE shot_id=?', s.id))?.description?.value ?? '').filter(Boolean);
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
const resultsOf = (json) => (Array.isArray(json?.results) ? json.results : Array.isArray(json) ? json : []);
const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };

/**
 * Batched text verdicts. pairs: [{ type, a, b }]. Returns Map(pairKey -> verdict). Cached per pair (unit 'assets_compare', keyed by content + model + prompt version).
 * Stats go into `out` (llm_calls, llm_cached, llm_pairs, llm_errors, partial/stopped on a cap).
 */
export async function textVerdicts(project, pairs, { llm, batchSize, signal, progress = () => {}, out }) {
  const verdicts = new Map();
  const pid = registerPrompt(project, CMPB);
  const todo = [];
  for (const p of pairs) {
    const A = comparisonPayload(project, p.a), B = comparisonPayload(project, p.b);
    const key = pairKey(p.a, p.b), hash = hashObject({ A, B, model: llm.id, v: CMPB.PROMPT_VERSION });
    const hit = project.unit('assets_compare', key);
    if (hit && hit.input_hash === hash) { verdicts.set(key, unj(hit.output)); out.llm_cached = (out.llm_cached ?? 0) + 1; continue; }
    todo.push({ type: p.type, key, hash, A, B });
  }
  const batches = chunk(todo, batchSize);
  let i = 0;
  for (const batch of batches) {
    progress(0.55 + 0.25 * (i++ / Math.max(1, batches.length)), `comparing ${batch.length} pair(s)`);
    const items = batch.map((b, k) => ({ pid: `p${k + 1}`, type: b.type, a: b.A, b: b.B }));
    const prompt = CMPB.buildPrompt({ pairs: items });
    try {
      const r = await llm.call('generateText', { system: CMPB.system, prompt, jsonSchema: CMPB.jsonSchema, temperature: 0, maxTokens: 120 * batch.length + 200 },
        { promptVersion: pid, unit: `pairs:${batch.map((b) => b.key).join(',')}`.slice(0, 200), estimate: { inputTokens: textTokens(CMPB.system) + textTokens(prompt), outputTokens: 70 * batch.length } });
      out.llm_calls = (out.llm_calls ?? 0) + 1;
      const byId = new Map(resultsOf(r.json).filter((x) => x && typeof x === 'object').map((x) => [String(x.pair), x]));
      batch.forEach((b, k) => {
        const v = parseVerdict(byId.get(`p${k + 1}`)) ?? { verdict: 'uncertain', confidence: 0, reason: 'no valid answer for this pair' };
        verdicts.set(b.key, v);
        if (byId.has(`p${k + 1}`)) project.setUnit('assets_compare', b.key, b.hash, v);   // only real answers are cached
      });
      out.llm_pairs = (out.llm_pairs ?? 0) + batch.length;
    } catch (e) {
      if (isAbort(e)) throw e;
      if (isCapError(e)) { out.partial = true; out.stopped = stopKind(e); out.message = `stopped: ${e.message}; deterministic results kept, re-run to continue LLM comparisons`; break; }
      out.llm_errors = (out.llm_errors ?? 0) + 1;
    }
  }
  return verdicts;
}

// ---------- image-aware verification
/** up to n reference frames of an asset: the middle frame of shots spread over its appearances */
export function referenceFrames(project, assetId, n) {
  const shots = linkedShots(project, assetId);
  if (!shots.length) return [];
  const pick = new Set();
  for (let i = 0; i < Math.min(n, shots.length); i++) pick.add(Math.round((i * (shots.length - 1)) / Math.max(1, Math.min(n, shots.length) - 1)));
  const out = [];
  for (const k of [...pick].sort((a, b) => a - b)) {
    const fr = framesOf(project, shots[k].id);
    const f = fr.find((x) => x.role === 'middle') ?? fr[Math.floor(fr.length / 2)];
    if (f) out.push({ shot_id: shots[k].id, frame: f });
  }
  return out;
}
/**
 * pairs: [{ type, a, b }] (ids). Returns Map(pairKey -> verdict + verified_by:'image'). Cached per pair by frame ids + model.
 * `client` = an image-capable client (optionalClient(project,'image_analysis')).
 */
export async function imageVerdicts(project, pairs, { client, perCall, framesPerAsset, signal, progress = () => {}, out }) {
  const verdicts = new Map();
  const pid = registerPrompt(project, CMPI);
  const todo = [];
  for (const p of pairs) {
    const fa = referenceFrames(project, p.a, framesPerAsset), fb = referenceFrames(project, p.b, framesPerAsset);
    if (!fa.length || !fb.length) continue;
    const key = pairKey(p.a, p.b), hash = hashObject({ fa: fa.map((x) => x.frame.id), fb: fb.map((x) => x.frame.id), model: client.id, v: CMPI.PROMPT_VERSION });
    const hit = project.unit('assets_verify', key);
    if (hit && hit.input_hash === hash) { verdicts.set(key, unj(hit.output)); out.image_cached = (out.image_cached ?? 0) + 1; continue; }
    todo.push({ type: p.type, key, hash, a: { id: p.a, name: assetRow(project, p.a).name, frames: fa }, b: { id: p.b, name: assetRow(project, p.b).name, frames: fb } });
  }
  const batches = chunk(todo, perCall);
  let i = 0;
  for (const batch of batches) {
    progress(0.8 + 0.1 * (i++ / Math.max(1, batches.length)), `verifying ${batch.length} pair(s) with frames`);
    const images = [], items = [];
    batch.forEach((b, k) => {
      const side = (x) => { const first = images.length + 1; for (const f of x.frames) images.push({ buffer: readFileSync(project.path(f.frame.path)), mime: 'image/jpeg', note: f.frame.id, width: f.frame.width, height: f.frame.height }); return { name: x.name, first, count: x.frames.length }; };
      items.push({ pid: `p${k + 1}`, type: b.type, a: side(b.a), b: side(b.b) });
    });
    const prompt = CMPI.buildPrompt({ pairs: items });
    try {
      const r = await client.call('analyzeImages', { system: CMPI.system, prompt, images, jsonSchema: CMPI.jsonSchema, temperature: 0, maxTokens: 120 * batch.length + 200 },
        { promptVersion: pid, unit: `verify:${batch.map((b) => b.key).join(',')}`.slice(0, 200), images: images.length, estimate: { inputTokens: textTokens(CMPI.system) + textTokens(prompt) + images.length * 400, outputTokens: 70 * batch.length, images: images.length } });
      out.image_calls = (out.image_calls ?? 0) + 1;
      const byId = new Map(resultsOf(r.json).filter((x) => x && typeof x === 'object').map((x) => [String(x.pair), x]));
      batch.forEach((b, k) => {
        const raw = parseVerdict(byId.get(`p${k + 1}`));
        if (!raw) return;
        const v = { ...raw, verified_by: 'image', frames: [...b.a.frames, ...b.b.frames].map((f) => f.frame.id) };
        verdicts.set(b.key, v); project.setUnit('assets_verify', b.key, b.hash, v);
      });
      out.image_pairs = (out.image_pairs ?? 0) + batch.length;
    } catch (e) {
      if (isAbort(e)) throw e;
      if (isCapError(e)) { out.partial = true; out.stopped = stopKind(e); out.message = `stopped: ${e.message}; image verification is partial, re-run to continue`; break; }
      out.image_errors = (out.image_errors ?? 0) + 1;
    }
  }
  return verdicts;
}

// ---------- auto-merge guard
const USER_NEUTRAL_OPS = ['asset.unmerge', 'asset.merge_keep', 'proposal.dismiss'];
/** true when a person has decided something about this asset (so a machine must not merge it behind their back) */
export function userTouched(project, a) {
  if (a.status !== 'proposed' || a.name_edited || a.description_edited || a.origin !== 'discovered') return true;
  return !!project.db.get(`SELECT 1 x FROM audit_log WHERE entity_type='asset' AND entity_id=? AND actor='user' AND op NOT IN (${USER_NEUTRAL_OPS.map(() => '?').join(',')}) LIMIT 1`, a.id, ...USER_NEUTRAL_OPS);
}
/**
 * Decide one pair. Returns { ok, reasons[], signals[] }. Pure with respect to the DB (reads only).
 * p: { a, b, type, rationale }, v: verdict
 */
export function autoMergeDecision(project, p, v, cfg) {
  const why = [];
  if (!v || v.verdict !== 'same') return { ok: false, reasons: ['no LLM "same" verdict'], signals: [] };
  if (!(v.confidence >= cfg.auto_merge_confidence)) return { ok: false, reasons: [`confidence ${v.confidence} < ${cfg.auto_merge_confidence}`], signals: [] };
  const a = assetRow(project, p.a), b = assetRow(project, p.b);
  if (!a || !b || a.merged_into || b.merged_into) return { ok: false, reasons: ['asset already merged'], signals: [] };
  if (userTouched(project, a) || userTouched(project, b)) return { ok: false, reasons: ['an asset is confirmed/rejected/edited/split or otherwise decided by a user'], signals: [] };
  const [x, y] = p.a < p.b ? [p.a, p.b] : [p.b, p.a];
  const prior = project.db.get('SELECT status, dismissed_by FROM catalog_merge_proposals WHERE a_id=? AND b_id=?', x, y);
  if (prior && prior.status === 'dismissed' && prior.dismissed_by === 'user') return { ok: false, reasons: ['pair was dismissed or unmerged by a user'], signals: [] };
  const signals = [`llm:${v.verified_by ?? 'text'} same ${v.confidence}`];
  const exclusive = a.type === 'character' || b.type === 'character' || isLocationType(a.type) || isLocationType(b.type);
  if (exclusive) {
    const sa = new Set(linkedShots(project, a.id).map((s) => s.id));
    const together = linkedShots(project, b.id).filter((s) => sa.has(s.id)).length;
    if (together) return { ok: false, reasons: [`both appear together in ${together} shot(s): different`], signals };
    const vis = p.rationale?.visual_similarity;
    if (vis != null && vis >= cfg.auto_merge_visual) signals.push(`visual similarity ${vis} >= ${cfg.auto_merge_visual}`);
    signals.push('never in the same shot');
  }
  why.push(...signals);
  return { ok: true, reasons: why, signals };
}

/**
 * Review the OPEN proposals of the given families: image-verify ambiguous ones, then auto-merge those that pass the guard.
 * families: predicate on asset type. Updates the stored proposals (verdict, rationale, score). Returns counters (also merged into `out`).
 */
export async function resolveProposals(project, { typeFilter, config, textClient, imageClient, signal, progress = () => {}, out }) {
  const rows = project.db.all(`SELECT * FROM catalog_merge_proposals WHERE status='open' ORDER BY score DESC, id`).filter((r) => typeFilter(r.type));
  const pairs = rows.map((r) => ({ id: r.id, type: r.type, a: r.a_id, b: r.b_id, score: r.score, rationale: unj(r.rationale, {}), verdict: unj(r.llm_verdict, null) }));
  const key = (p) => pairKey(p.a, p.b);
  // locations are the most error-prone family (many views of similar sets): with an image-capable provider a TEXT verdict alone never auto-merges them
  const needsImage = (p) => !!imageClient && config.image_verify !== 'off' && isLocationType(p.type);
  const have = (p) => p.verdict?.verdict === 'same' && p.verdict.confidence >= config.auto_merge_confidence && (!needsImage(p) || p.verdict.verified_by === 'image');
  // image verification: ambiguous = no verdict yet, uncertain, or "same" below the auto-merge confidence (and never for pairs a user already settled)
  if (imageClient && config.image_verify !== 'off') {
    const amb = pairs.filter((p) => !have(p) && p.verdict?.verdict !== 'different').slice(0, config.llm_max_pairs);
    if (amb.length) {
      const iv = await imageVerdicts(project, amb.map((p) => ({ type: p.type, a: p.a, b: p.b })), { client: imageClient, perCall: config.image_verify_pairs, framesPerAsset: config.image_frames_per_asset, signal, progress, out });
      for (const p of amb) {
        const v = iv.get(key(p));
        if (!v) continue;
        // an image verdict only replaces the text verdict when it is at least as decisive
        if (!p.verdict || needsImage(p) || v.confidence >= (p.verdict.confidence ?? 0) || v.verdict === 'different') {
          p.verdict = { ...v, text_verdict: p.verdict ? { verdict: p.verdict.verdict, confidence: p.verdict.confidence } : null };
          const upd = { ...p.rationale, llm: p.verdict };
          const score = v.verdict === 'same' && v.confidence >= 0.5 ? Math.max(p.score, 0.7 + 0.3 * v.confidence) : p.score;
          const dismiss = v.verdict === 'different' && v.confidence >= 0.6;
          project.db.run(`UPDATE catalog_merge_proposals SET score=?, rationale=?, method='llm', llm_verdict=?, status=?, dismissed_by=?, updated_at=? WHERE id=?`, score, j(upd), j(p.verdict), dismiss ? 'dismissed' : 'open', dismiss ? 'llm' : null, now(), p.id);
          p.score = score; p.rationale = upd; p.dismissed = dismiss;
        }
      }
    }
  }
  // auto-merge
  const merged = [];
  if (config.auto_merge && (textClient || imageClient)) {
    const cand = pairs.filter((p) => !p.dismissed && have(p)).sort((x, y) => y.verdict.confidence - x.verdict.confidence);
    for (const p of cand) {
      const d = autoMergeDecision(project, p, p.verdict, config);
      if (!d.ok) { out.auto_merge_blocked = (out.auto_merge_blocked ?? 0) + 1; continue; }
      const sa = linkedShots(project, p.a).length, sb = linkedShots(project, p.b).length;
      const [target, from] = sa > sb || (sa === sb && p.a < p.b) ? [p.a, p.b] : [p.b, p.a];
      if (assetRow(project, target)?.merged_into || assetRow(project, from)?.merged_into) continue;
      mergeAssets(project, target, from, { actor: 'system', auto: true, evidence: { verdict: p.verdict, signals: d.signals, label_similarity: p.rationale?.label_similarity ?? null, visual_similarity: p.rationale?.visual_similarity ?? null, proposal_score: p.score } });
      merged.push({ target, from });
    }
  }
  out.auto_merged = (out.auto_merged ?? 0) + merged.length;
  out.auto_merges = [...(out.auto_merges ?? []), ...merged];
  return merged;
}
export { resolveId };
