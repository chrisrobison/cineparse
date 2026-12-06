// `analyze`: structured per-shot analysis through the image_analysis provider (AI stage; never auto-run as a dependency).
// HTTP providers analyse one shot per call. CLI-subscription providers (codex-cli, claude-cli) batch `batch_size` shots per call because each
// call carries a large fixed overhead; every shot of a batch is still validated, cached and persisted on its own, and shots the batch
// answer misses or gets wrong are retried individually.
import { pool } from '../util/proc.js';
import { isAbort } from '../util/errors.js';
import { configHash } from '../config.js';
import { requireClient, modelIdFor, cacheExtFor } from '../providers/gateway.js';
import { isCapError, isRateLimited, isAuthError, stopKind } from '../providers/errors.js';
import { registerPrompt } from '../prompts/index.js';
import * as P from '../prompts/analyze_shot.js';
import * as B from '../prompts/analyze_batch.js';
import * as R from '../prompts/repair_json.js';
import { validateAnalysis, enforceTemporal } from '../semantic/analysis-schema.js';
import { selectFrames, loadImage, analysisRow, saveMachineResult, analysisInputHash } from '../semantic/analysis.js';
import { textTokens, imageTokens } from '../semantic/estimate-util.js';
import { buildKnownEntities, loadRefs } from '../semantic/continuity.js';

/** estimate-friendly description of one shot's request. `edge`: CLI providers downscale frames to this longest edge. */
export function requestSize(config, sel, { edge = null } = {}) {
  const dims = (f) => {
    let [w, h] = config.image === 'thumb' ? [f.thumb_width, f.thumb_height] : [f.width, f.height];
    if (edge && w && h && Math.max(w, h) > edge) { const k = edge / Math.max(w, h); w = Math.round(w * k); h = Math.round(h * k); }
    return [w, h];
  };
  const inputTokens = textTokens(P.system) + 220 + sel.frames.length * 14 + sel.frames.map(dims).reduce((a, [w, h]) => a + imageTokens(w, h, config.detail, config.tokens_per_image), 0);
  return { images: sel.frames.length, inputTokens, outputTokens: config.expected_output_tokens };
}
const shotSchemaFor = (client) => client.adapter.schemas?.shot_analysis ?? P.jsonSchema;

/** the shot may have been edited while the request was in flight: never store a result for different inputs. Returns 'ok' | 'error' | 'discarded'. */
function commitShot(project, client, shot, sel, config, { hash, cfgHash, raw, v, problems, repaired, extraEvidence = {} }) {
  const evidenceBase = { temporal: sel.temporal, frames_sent: sel.frames.length, frame_ids: sel.frames.map((f) => f.id), frames_total: sel.total_frames, frame_times: sel.frames.map((f) => f.time), ...extraEvidence };
  const cur = project.db.get('SELECT * FROM shots WHERE id=?', shot.id);
  const curSel = cur ? selectFrames(project, cur, config) : null;
  if (!cur || cur.start !== shot.start || cur.end !== shot.end || !curSel || curSel.hash !== sel.hash) { project.log('info', `analysis of ${shot.id} discarded: shot changed during the request`, null, 'analyze'); return 'discarded'; }
  const common = { raw, hash, framesHash: sel.hash, modelId: `${client.record.id}:${client.model}`, providerId: client.record.id, configHash: cfgHash };
  if (!v || !v.ok) {
    saveMachineResult(project, cur, { ...common, ok: false, error: `invalid analysis after ${repaired ? 'repair attempt' : 'first attempt'}: ${problems.slice(0, 5).join('; ')}`, evidence: { ...evidenceBase, repaired, errors: problems } });
    return 'error';
  }
  const t = enforceTemporal(v.value, sel.temporal);   // evidence rules are applied by code, per shot, whatever the model claimed
  saveMachineResult(project, cur, { ...common, ok: true, value: t.value, evidence: { ...evidenceBase, repaired, warnings: [...v.warnings, ...t.warnings] } });
  return 'ok';
}

/** one shot: call, validate, repair once, persist. Returns 'ok' | 'error' | 'discarded'. Throws SpendCapError / abort. */
/** continuity prepared for one call: { text, refs:[{label}], images:[...], counts } or null */
export function prepareContinuity(project, config, before) {
  if (!config.continuity) return null;
  const ctx = buildKnownEntities(project, config, { before });
  if (!ctx.text) return null;
  const { refs, images } = loadRefs(project, ctx, config.image);
  return { text: ctx.text, refs, images: images.map((im) => ({ ...im, detail: config.detail })), counts: ctx.counts, hash: ctx.hash };
}
const contEvidence = (c) => (c ? { continuity: { ...c.counts, hash: c.hash } } : {});

export async function analyzeShot(project, client, shot, sel, config, { hash, cfgHash, signal, extraEvidence, continuity = null }) {
  const promptId = registerPrompt(project, P);
  const images = [...sel.frames.map((f) => loadImage(project, f, config.image)).map((im) => ({ ...im, detail: config.detail })), ...(continuity?.images ?? [])];
  const prompt = P.buildPrompt({ shotId: shot.id, frames: sel.frames, durationSec: shot.duration, temporal: sel.temporal, continuity });
  const size = requestSize(config, sel, { edge: client.subscription ? client.record.max_image_edge : null });
  if (continuity) { size.inputTokens += textTokens(continuity.text) + continuity.images.length * 400; size.images += continuity.images.length; }
  extraEvidence = { ...(extraEvidence ?? {}), ...contEvidence(continuity) };
  const schema = shotSchemaFor(client);
  const res = await client.call('analyzeImages', { system: P.system, prompt, images, jsonSchema: schema, temperature: config.temperature, maxTokens: config.max_output_tokens },
    { promptVersion: promptId, unit: shot.id, images: images.length, estimate: size });
  let raw = res.text, parsed = res.json, problems = res.json_error ? [res.json_error] : [], v = null, repaired = false;
  if (parsed !== undefined) { v = validateAnalysis(parsed, { shotId: shot.id }); if (!v.ok) problems = v.errors; }
  if ((!v || !v.ok) && config.repair) {
    const rid = registerPrompt(project, R);
    const rp = R.buildPrompt({ original: raw, problems, shotId: shot.id });
    const r2 = await client.call('generateText', { system: R.system, prompt: rp, jsonSchema: schema, temperature: 0, maxTokens: config.max_output_tokens },
      { promptVersion: rid, unit: `${shot.id}:repair`, estimate: { inputTokens: textTokens(R.system) + textTokens(rp), outputTokens: config.expected_output_tokens } });
    repaired = true; raw = r2.text; parsed = r2.json;
    if (parsed !== undefined) { v = validateAnalysis(parsed, { shotId: shot.id }); if (!v.ok) problems = v.errors; } else problems = [r2.json_error ?? 'repair returned no JSON'];
  }
  return commitShot(project, client, shot, sel, config, { hash, cfgHash, raw, v, problems, repaired, extraEvidence });
}

/**
 * Several shots in one call. Returns { outcome: Map(shotId -> 'ok'|'error'|'discarded'), retry: [items the answer did not deliver validly] }.
 * Throws what client.call throws (cap, rate limit, auth, abort, transport errors); the caller decides what to do with it.
 */
export async function analyzeBatch(project, client, items, config, { cfgHash, hashOf, signal, continuity = null }) {
  const promptId = registerPrompt(project, B);
  const images = [], shots = [], sizes = [];
  const edge = client.subscription ? client.record.max_image_edge : null;
  for (const { shot, sel } of items) {
    for (const f of sel.frames) images.push({ ...loadImage(project, f, config.image), detail: config.detail });
    shots.push({ shotId: shot.id, frames: sel.frames, durationSec: shot.duration, temporal: sel.temporal });
    sizes.push(requestSize(config, sel, { edge }));
  }
  const prompt = B.buildPrompt({ shots, continuity });
  if (continuity) images.push(...continuity.images);   // reference frames go AFTER the shot frames (global numbering of the shots is unaffected)
  const estimate = { images: images.length, inputTokens: textTokens(B.system) + (continuity ? textTokens(continuity.text) + continuity.images.length * 400 : 0) + sizes.reduce((a, s) => a + s.inputTokens - textTokens(P.system), 0), outputTokens: items.length * config.expected_output_tokens };
  const ids = items.map((i) => i.shot.id);
  const res = await client.call('analyzeImages', { system: B.system, prompt, images, jsonSchema: client.adapter.schemas?.shot_analysis_batch ?? null, temperature: config.temperature, maxTokens: config.max_output_tokens * items.length },
    { promptVersion: promptId, unit: ids.join('+').slice(0, 200), images: images.length, estimate });
  const arr = Array.isArray(res.json?.results) ? res.json.results : (Array.isArray(res.json) ? res.json : null);
  const outcome = new Map(), retry = [];
  for (const item of items) {
    const r = arr?.find((x) => x && typeof x === 'object' && x.shot_id === item.shot.id);
    const v = r ? validateAnalysis(r, { shotId: item.shot.id }) : null;
    if (!v?.ok) { retry.push(item); continue; }
    outcome.set(item.shot.id, commitShot(project, client, item.shot, item.sel, config, { hash: hashOf(item), cfgHash, raw: JSON.stringify(r), v, problems: [], repaired: false, extraEvidence: { batch: { size: items.length, call_id: res.call_id, shots: ids }, ...contEvidence(continuity) } }));
  }
  return { outcome, retry };
}

export const analyzeStage = {
  name: 'analyze', version: 1, deps: ['frames'], scope: 'source', configKey: 'analyze', units: true, ai: true,
  modelId: (ctx) => modelIdFor(ctx.project, 'image_analysis'),
  async run({ project, source, config, signal, progress, log, force, extra, runId, configHash: cfgHash, scope }) {
    let shots = project.db.all('SELECT * FROM shots WHERE source_id=? ORDER BY start', source.id);
    if (extra.shotIds) shots = shots.filter((s) => extra.shotIds.includes(s.id));
    const modelId = modelIdFor(project, 'image_analysis');
    const ext = cacheExtFor(project);
    const todo = [], out = { total: shots.length, analyzed: 0, cached: 0, no_frames: 0, errors: 0, discarded: 0, calls_skipped_cap: 0, partial: false };
    for (const s of shots) {
      const sel = selectFrames(project, s, config);
      if (!sel) { out.no_frames++; continue; }
      const row = analysisRow(project, s.id);
      const fresh = row?.machine_data && row.status === 'ok' && (modelId ? row.input_hash === analysisInputHash(s, sel, { modelId, cfgHash, ext })
        : (row.frames_hash === sel.hash && row.shot_start === s.start && row.shot_end === s.end));   // no provider selected: only frames/boundaries can invalidate
      if (!force && row && (fresh || (!row.machine_data && row.user_data))) { out.cached++; continue; }
      todo.push({ shot: s, sel });
    }
    if (!todo.length) return { ...out, noop: true, hashable: hashOf(project, shots) };
    const client = requireClient(project, 'image_analysis', { stage: 'analyze', signal, runId, allowUnpriced: !!extra.allow_unpriced });
    const hashFor = ({ shot, sel }) => analysisInputHash(shot, sel, { modelId: `${client.record.id}:${client.model}`, cfgHash, ext });
    const n = client.batchSize;
    const chunks = [];
    for (let i = 0; i < todo.length; i += n) chunks.push(todo.slice(i, i + n));
    let done = 0, stopped = null, stoppedKind = null, fatal = null, firstErr = null;
    const tally = (r) => { if (r === 'ok') out.analyzed++; else if (r === 'error') out.errors++; else out.discarded++; };
    /** classify one failure for `items`; resumable stops are remembered (nothing is saved for unfinished shots), real errors are recorded per shot */
    const onError = (e, items) => {
      if (isAbort(e)) throw e;
      if (isCapError(e)) { stopped = e; stoppedKind = stopKind(e); out.calls_skipped_cap += items.length; return; }
      if (isRateLimited(e)) { stopped = e; stoppedKind = 'rate_limited'; out.calls_skipped_cap += items.length; return; }
      if (client.subscription && isAuthError(e)) { fatal ??= e; return; }   // do not hammer a CLI whose login is broken
      for (const { shot, sel } of items) {
        out.errors++; firstErr ??= e;
        saveMachineResult(project, shot, { ok: false, error: e.message, raw: null, hash: null, framesHash: sel.hash, modelId: `${client.record.id}:${client.model}`, providerId: client.record.id, evidence: { temporal: sel.temporal, frames_sent: sel.frames.length }, configHash: cfgHash });
      }
    };
    const single = async (item, extraEvidence, continuity) => {
      try { tally(await analyzeShot(project, client, item.shot, item.sel, config, { hash: hashFor(item), cfgHash, signal, extraEvidence, continuity })); } catch (e) { onError(e, [item]); }
    };
    // continuity needs the earlier batches' labels: batches then run one after another in time order (unless continuity_sequential is false)
    const sequential = config.continuity && config.continuity_sequential;
    out.continuity = { enabled: !!config.continuity, sequential: !!sequential, ref_images_sent: 0, known_characters_last: 0 };
    const { errors } = await pool(chunks, sequential ? 1 : config.concurrency, async (chunk) => {
      if (stopped || fatal) { if (stopped) out.calls_skipped_cap += chunk.length; return; }
      try {
        const continuity = prepareContinuity(project, config, { source_id: chunk[0].shot.source_id, start: chunk[0].shot.start });
        if (continuity) { out.continuity.ref_images_sent += continuity.images.length; out.continuity.known_characters_last = continuity.counts.characters; }
        if (chunk.length === 1) await single(chunk[0], undefined, continuity);
        else {
          let res = null;
          try { res = await analyzeBatch(project, client, chunk, config, { cfgHash, hashOf: hashFor, signal, continuity }); } catch (e) {
            if (isAbort(e) || isCapError(e) || isRateLimited(e) || isAuthError(e)) { onError(e, chunk); return; }
            log(`batch of ${chunk.length} shots failed (${e.message}); retrying the shots one by one`);
          }
          for (const r of res?.outcome.values() ?? []) tally(r);
          for (const item of res ? res.retry : chunk) { if (stopped || fatal) { if (stopped) out.calls_skipped_cap++; continue; } await single(item, { batch_fallback: true }, continuity); }
        }
      } finally { done += chunk.length; progress(done / todo.length, chunk[0].shot.id); }
    }, { signal });
    if (errors.length) throw errors[0].error;
    if (fatal) throw fatal;
    if (stopped) {
      out.partial = true; out.stopped = stoppedKind;
      if (stoppedKind === 'rate_limited') { out.rate_limit = { message: stopped.message, hint: stopped.hint ?? null, provider: client.record.id }; project.emit('stage.rate_limited', { stage: 'analyze', scope, run_id: runId, provider: client.record.id, message: stopped.message }); }
      else out.cap = stopped.details;
      out.message = stoppedKind === 'rate_limited'
        ? `paused (rate limited): ${stopped.message}. Analysed ${out.analyzed} of ${todo.length} pending shots; wait for the limit to reset, then re-run to resume.`
        : `stopped: ${stopped.message}. Analysed ${out.analyzed} of ${todo.length} pending shots; re-run to resume.`;
      log(out.message);
    }
    if (out.errors && !out.analyzed && !out.cached && !stopped) throw firstErr ?? new Error(`all ${out.errors} shot analyses failed`);
    log(`analyze ${source.id}: analysed ${out.analyzed}, cached ${out.cached}, errors ${out.errors}, no frames ${out.no_frames}`);
    return { ...out, hashable: hashOf(project, shots) };
  },
};
/** output hash reflects the effective analyses, so downstream stages re-run exactly when analyses changed */
function hashOf(project, shots) {
  return shots.map((s) => { const r = analysisRow(project, s.id); return [s.id, r?.input_hash ?? null, r?.user_edited_at ?? null, r?.analyzed_at ?? null]; });
}
