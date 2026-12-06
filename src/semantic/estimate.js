// Pre-flight cost ESTIMATES (no network, no side effects). Every number comes from a stated assumption; unknown prices give cost null.
import { configHash } from '../config.js';
import { optionalClient, resolveAll, modelIdFor, cacheExtFor } from '../providers/gateway.js';
import { computeCost, priceFor, spendSummary } from '../providers/spend.js';
import { getProviderRecord } from '../providers/store.js';
import { selectFrames, analysisRow, analysisInputHash } from './analysis.js';
import { requestSize } from '../stages/analyze.js';
import { chunkPlan, TRANSCRIBE_VERSION } from '../stages/transcribe.js';
import { hashObject } from '../util/stable.js';
import { badRequest } from '../util/errors.js';
import { extractMentions, labelSimilarity } from './discover.js';
import { textTokens } from './estimate-util.js';
import { normLabel } from './catalog.js';
import { locationAssets, storedProfile, buildLocationProfile } from './locations.js';
import * as P from '../prompts/analyze_shot.js';
import * as CMPB from '../prompts/compare_assets_batch.js';
import * as SB from '../prompts/scene_batch.js';
import { callSeconds } from './timing.js';
import { selectShots, filterFrom, hasFilter } from '../util/selection.js';
import { remainingCaps, stageWindows } from '../providers/spend.js';
import { AI_STAGES } from '../stages/index.js';
import { estimateAdapt, estimatePolish } from '../production/llm.js';

const r6 = (x) => Math.round(x * 1e6) / 1e6;
function costOf(client, rec, q, calls) {
  if (client?.subscription) return { cost_usd: calls ? null : 0, price_known: calls ? null : true };   // plan usage: there is no USD price, and it must never be shown as $0
  if (!calls) return { cost_usd: 0, price_known: true };
  if (!client) return { cost_usd: null, price_known: false };
  const c = computeCost(client.price, { ...q, calls });
  return { cost_usd: c.cost, price_known: c.cost != null };
}
const base = (stage, capability, client) => ({ stage, capability, configured: !!client, provider: client?.record.id ?? null, model: client?.model ?? null, billing_mode: client?.subscription ? 'subscription' : 'metered', calls: 0, input_tokens: 0, output_tokens: 0, images: 0, audio_seconds: 0, est_seconds: 0, units: {}, assumptions: [] });

/**
 * subscription CLI providers: add the fixed per-call overhead and a wall-clock estimate. `imagesPerCall` (0 = text-only) drives the time model
 * (see timing.js: base + per image, scaled by what this project's recorded calls actually took).
 */
function applySubscription(e, client, project, { imagesPerCall = 0, concurrency = null } = {}) {
  if (!client?.subscription || !e.calls) return e;
  const rec = client.record, oh = client.overheadTokens;
  e.input_tokens += e.calls * oh;
  const t = callSeconds(project, client, Math.round(imagesPerCall));
  const conc = Math.max(1, Math.min(concurrency ?? rec.concurrency ?? 1, e.calls));
  e.est_seconds = Math.round((e.calls * t.seconds) / conc);
  e.seconds_per_call = Math.round(t.seconds);
  e.assumptions.push(`subscription CLI (${rec.type}): ~${oh} tokens of fixed overhead per call (provider "overhead_tokens")`,
    `time: ~${Math.round(t.seconds)} s per call (${t.basis}), ${conc} call(s) at a time`,
    'no per-token charge: usage counts against your plan\'s rate limits (see the call/token caps)');
  return e;
}
/** shot ids of a selection (null = everything) from { shots, shotIds, range } */
export function selectionOf(project, o = {}) {
  const f = filterFrom(project, o);
  if (!hasFilter(f)) return { shotIds: null, range: null, count: project.db.get('SELECT COUNT(*) n FROM shots').n, total: project.db.get('SELECT COUNT(*) n FROM shots').n, filtered: false };
  const rows = selectShots(project, { sourceIds: o.sourceIds, shotIds: f.shotIds, range: f.range });
  return { shotIds: rows.map((r) => r.id), range: f.range ?? null, count: rows.length, total: project.db.get('SELECT COUNT(*) n FROM shots').n, filtered: true };
}

export function estimateAnalyze(project, { sourceIds, shotIds, force = false, ...rest } = {}) {
  if (!shotIds && (rest.shots || rest.range)) shotIds = selectionOf(project, { ...rest, sourceIds }).shotIds;
  const config = project.config('analyze'), cfgHash = configHash('analyze', config);
  const client = optionalClient(project, 'image_analysis');
  const e = base('analyze', 'image_analysis', client);
  let shots = project.db.all('SELECT * FROM shots ORDER BY source_id,start').filter((s) => !sourceIds || sourceIds.includes(s.source_id));
  if (shotIds) shots = shots.filter((s) => shotIds.includes(s.id));
  const modelId = client ? `${client.record.id}:${client.model}` : null;
  const ext = cacheExtFor(project);
  const edge = client?.subscription ? client.record.max_image_edge : null;
  let pending = 0, cached = 0, noFrames = 0, inTok = 0, images = 0;
  for (const s of shots) {
    const sel = selectFrames(project, s, config);
    if (!sel) { noFrames++; continue; }
    const row = analysisRow(project, s.id);
    const fresh = row?.machine_data && row.status === 'ok' && modelId && row.input_hash === analysisInputHash(s, sel, { modelId, cfgHash });
    if (!force && (fresh || (row && !row.machine_data && row.user_data))) { cached++; continue; }
    const sz = requestSize(config, sel, { edge });
    pending++; inTok += sz.inputTokens; images += sz.images;
  }
  const batch = client?.batchSize ?? 1;
  const calls = Math.ceil(pending / batch);
  // continuity: a known-entities block (~25 tokens per entity, bounded by the max_* knobs) and a few reference images ride along with every call
  const cont = config.continuity !== false && calls > 0;
  const contRefs = cont ? config.continuity_ref_images : 0;
  if (cont) { inTok += calls * (150 + 25 * Math.min(config.continuity_max_characters + config.continuity_max_locations + config.continuity_max_props, 8 + pending)) + calls * contRefs * (client?.subscription ? 700 : 600); images += calls * contRefs; }
  Object.assign(e, { calls, input_tokens: inTok, output_tokens: pending * config.expected_output_tokens, images, units: { shots_total: shots.length, to_analyze: pending, cached, no_frames: noFrames, ...(batch > 1 ? { batch_size: batch, calls } : {}) } });
  e.assumptions.push(`${config.image === 'thumb' ? 'thumbnail' : 'full-size'} frames, at most ${config.max_frames} per shot after perceptual-hash redundancy removal`,
    `image tokens: ${config.tokens_per_image ? config.tokens_per_image + ' per image (configured)' : `OpenAI tile formula for detail "${config.detail}"`}; prompt ~${textTokens(P.system) + 220} tokens`,
    `output: ${config.expected_output_tokens} tokens per shot (analyze.expected_output_tokens)`, 'repair retries (at most one extra text-only call per shot with invalid output) are not included');
  if (cont) e.assumptions.push(`continuity context on: known-entities list + up to ${contRefs} reference image(s) per call; batches run ${config.continuity_sequential ? 'one after another (sequential: each batch sees the entities found so far; this costs wall-clock time versus concurrency ' + (client?.record?.concurrency ?? 1) + ')' : 'concurrently (batches do not see each other)'}`);
  if (batch > 1) e.assumptions.push(`${batch} shots per call (provider "batch_size"); shots a batch answer misses or gets wrong are retried one by one and are not included`);
  if (edge) e.assumptions.push(`frames downscaled to at most ${edge}px on the longest edge (provider "max_image_edge")`);
  if (noFrames) e.assumptions.push(`${noFrames} shot(s) have no frames and cannot be analysed until frames are extracted`);
  Object.assign(e, costOf(client, null, { inputTokens: inTok, outputTokens: e.output_tokens, images }, client?.subscription ? calls : pending));
  return applySubscription(e, client, project, { imagesPerCall: calls ? images / calls : 0, concurrency: cont && config.continuity_sequential ? 1 : null });
}

export function estimateTranscribe(project, { sourceIds, force = false } = {}) {
  const config = project.config('transcribe');
  const client = optionalClient(project, 'speech_transcription');
  const e = base('transcribe', 'speech_transcription', client);
  const modelId = client ? `${client.record.id}:${client.model}` : null;
  let chunks = 0, pending = 0, secs = 0, noAudio = 0;
  for (const s of project.sources().filter((x) => !sourceIds || sourceIds.includes(x.id))) {
    if (!s.has_audio) { noAudio++; continue; }
    const plan = chunkPlan(project, s, config, client?.record);
    if (!plan) { const dur = s.duration ?? 0; const n = Math.max(1, Math.ceil(dur / (config.chunk_seconds - config.overlap_seconds))); chunks += n; pending += n; secs += dur + (n - 1) * config.overlap_seconds; e.assumptions.push(`${s.id}: audio not extracted yet; estimated from the container duration (${dur.toFixed(1)} s)`); continue; }
    for (const c of plan.chunks) {
      chunks++;
      const u = project.unit('transcribe', `${s.id}:c${c.index}`);
      const h = hashObject({ v: TRANSCRIBE_VERSION, src: s.hash, sr: plan.info.sampleRate, c: [c.start, c.length], overlap: plan.overlap, model: modelId, lang: config.language, prompt: config.prompt, grans: config.granularities, temp: config.temperature });
      if (!force && u && u.input_hash === h) continue;
      pending++; secs += c.length;
    }
  }
  Object.assign(e, { calls: pending, audio_seconds: Math.round(secs * 1000) / 1000, units: { chunks_total: chunks, to_transcribe: pending, sources_without_audio: noAudio } });
  e.assumptions.push(`windows of ${config.chunk_seconds}s with ${config.overlap_seconds}s overlap (the overlap is billed twice), shortened to stay below the ${config.max_upload_mib} MiB upload limit`, 'cost = audio minutes x prices[model].per_minute (no token usage for speech models)');
  Object.assign(e, costOf(client, null, { audioSeconds: e.audio_seconds }, pending));
  return e;
}

const imageFramesTokens = (client) => (client?.subscription ? 700 : 600);
export function estimateDiscover(project, opts = {}) {
  const config = project.config('assets');
  const llm = config.llm === 'off' ? null : optionalClient(project, 'text_generation');
  const e = base('assets_discover', 'text_generation', llm);
  const sel = selectionOf(project, opts);
  const mentions = extractMentions(project, config.min_confidence, { crowd: config.crowd, extraPolicy: config.extra_policy, shotIds: sel.shotIds ?? undefined });
  const groups = new Map();
  for (const m of mentions) { const k = `${m.type}|${m.key}`; if (!groups.has(k)) groups.set(k, { type: m.type, key: m.key }); }
  const list = [...groups.values()];
  let pairs = 0;
  for (let i = 0; i < list.length; i++) for (let k = i + 1; k < list.length; k++) if (list[i].type === list[k].type && labelSimilarity(list[i].key, list[k].key) >= config.llm_band) pairs++;
  const llmPairs = llm ? Math.min(config.llm_max_pairs, pairs) : 0;
  const calls = llmPairs ? Math.ceil(llmPairs / config.llm_batch_size) : 0;
  const per = Math.ceil(textTokens(CMPB.system) / Math.max(1, config.llm_batch_size)) + 330;
  // ambiguous pairs get a second look with reference frames (several pairs per call) when an image provider is selected
  const imgc = llm && config.image_verify !== 'off' ? optionalClient(project, 'image_analysis') : null;
  const amb = imgc ? Math.ceil(llmPairs * 0.5) : 0, imgCalls = amb ? Math.ceil(amb / config.image_verify_pairs) : 0, imgPerCall = Math.min(amb, config.image_verify_pairs) * 2 * config.image_frames_per_asset;
  Object.assign(e, { calls: calls + imgCalls, input_tokens: llmPairs * per + imgCalls * (500 + imgPerCall * imageFramesTokens(imgc)), output_tokens: llmPairs * 70 + amb * 70, images: imgCalls * imgPerCall,
    units: { shots: sel.count, mentions: mentions.length, label_clusters: list.length, candidate_pairs_by_label: pairs, llm_pairs: llmPairs, text_calls: calls, image_verify_calls: imgCalls } });
  e.assumptions.push('deterministic clustering and scoring are free (no provider calls)',
    llm ? `LLM comparison only for pairs whose LABEL similarity is >= ${config.llm_band} (visual evidence can add more pairs, so this is a lower bound), at most ${config.llm_max_pairs}, ${config.llm_batch_size} pairs per call` : 'no text_generation provider selected (or assets.llm = off): deterministic proposals only, nothing is auto-merged',
    llm ? `auto-merge only for LLM "same" >= ${config.auto_merge_confidence} confidence with a second signal (assets.auto_merge = ${config.auto_merge}); every merge is listed for review and undoable` : 'no auto-merge without an LLM verdict',
    ...(imgc ? [`image verification assumed for ~50% of the pairs (${config.image_verify_pairs} pairs x ${config.image_frames_per_asset} frames per side per call); location pairs are verified in locations_consolidate, not here`] : []));
  const emb = optionalClient(project, 'image_embedding');
  if (emb) { const shots = new Set(mentions.map((m) => m.shot_id)).size; e.assumptions.push(`image_embedding ${emb.id} selected: ~${shots * 3} image embeddings (3 frames per linked shot) are not included in this figure`); }
  if (sel.filtered) e.assumptions.push(`selection: ${sel.count} of ${sel.total} shots`);
  Object.assign(e, costOf(llm, null, { inputTokens: e.input_tokens, outputTokens: e.output_tokens }, calls));
  if (llm?.subscription) { applySubscription(e, llm, project, { imagesPerCall: 0 }); if (imgCalls) e.est_seconds += Math.round(imgCalls * callSeconds(project, imgc, imgPerCall).seconds); }
  return e;
}
export function estimateLocations(project, opts = {}) {
  const config = project.config('locations'), acfg = project.config('assets');
  const llm = config.llm === 'off' ? null : optionalClient(project, 'text_generation');
  const e = base('locations_consolidate', 'text_generation', llm);
  const sel = selectionOf(project, opts);
  const locs = locationAssets(project);
  let n = 0;
  if (!locs.length) n = new Set(extractMentions(project, undefined, { shotIds: sel.shotIds ?? undefined }).filter((m) => m.type === 'location').map((m) => m.key)).size;
  else for (const a of locs) { const live = buildLocationProfile(project, a.id, { minRelations: config.min_relations, minElements: config.min_elements }); const st = storedProfile(project, a.id); if (!(st && st.stored_hash === live.input_hash && st.description_by !== 'deterministic')) n++; }
  // location merge proposals (made by discovery) are image-verified before being auto-merged
  const openLoc = project.db.get(`SELECT COUNT(*) n FROM catalog_merge_proposals WHERE status='open' AND type IN ('location','interior_location','exterior_location','set')`)?.n ?? 0;
  const imgc = llm && acfg.image_verify !== 'off' ? optionalClient(project, 'image_analysis') : null;
  const verifyPairs = imgc ? Math.min(openLoc, acfg.llm_max_pairs) : 0, verifyCalls = verifyPairs ? Math.ceil(verifyPairs / acfg.image_verify_pairs) : 0;
  const imgPerCall = Math.min(verifyPairs, acfg.image_verify_pairs) * 2 * acfg.image_frames_per_asset;
  const descCalls = llm ? Math.ceil(n / config.llm_batch_size) : 0;
  Object.assign(e, { calls: descCalls + verifyCalls, input_tokens: n * (llm ? 650 : 0) + verifyCalls * (500 + imgPerCall * imageFramesTokens(imgc)), output_tokens: (llm ? n * 200 : 0) + verifyPairs * 70, images: verifyCalls * imgPerCall,
    units: { locations: locs.length || n, to_describe: n, description_calls: descCalls, open_location_proposals: openLoc, image_verify_calls: verifyCalls } });
  e.assumptions.push(llm ? `~650 input / 200 output tokens per location description, ${config.llm_batch_size} locations per call` : 'no text_generation provider: deterministic structured descriptions (free)',
    ...(verifyCalls ? [`${openLoc} open location merge proposal(s) verified with reference frames (${acfg.image_verify_pairs} pairs per call), then auto-merged only when the image verdict is "same" >= ${acfg.auto_merge_confidence} and the two never share a shot`] : []),
    'runs BEFORE scenes_identify: scenes use the consolidated location ids');
  Object.assign(e, costOf(llm, null, { inputTokens: e.input_tokens, outputTokens: e.output_tokens }, e.calls));
  if (llm?.subscription) {
    // description calls are text-only; verification calls carry images: time them separately
    e.calls = descCalls; applySubscription(e, llm, project, { imagesPerCall: 0 });
    e.calls = descCalls + verifyCalls; e.input_tokens += verifyCalls * llm.overheadTokens;
    if (verifyCalls) e.est_seconds += Math.round(verifyCalls * callSeconds(project, imgc, imgPerCall).seconds);
  }
  return e;
}
export function estimateScenes(project, opts = {}) {
  const config = project.config('scenes');
  const llm = config.llm === 'off' ? null : optionalClient(project, 'text_generation');
  const e = base('scenes_identify', 'text_generation', llm);
  const sel = selectionOf(project, opts);
  const shots = sel.count;
  const existing = sel.filtered ? 0 : project.db.get('SELECT COUNT(*) n FROM scenes WHERE merged_into IS NULL').n;
  const scenes = existing || Math.max(1, Math.round(shots / Math.max(config.min_scene_shots * 1.5, 6)));
  const near = Math.ceil(Math.max(0, shots - 1) * 0.12);
  const bCalls = llm && near ? Math.ceil(near / config.llm_window) : 0, sCalls = llm ? Math.ceil(scenes / config.llm_batch) : 0;
  Object.assign(e, { calls: bCalls + sCalls, input_tokens: llm ? near * 420 + scenes * 350 + (bCalls + sCalls) * textTokens(SB.system) : 0, output_tokens: llm ? near * 55 + scenes * 110 : 0,
    units: { shots, scenes_estimated: scenes, ambiguous_boundaries_estimated: llm ? near : 0, boundary_calls: bCalls, summary_calls: sCalls } });
  e.assumptions.push('boundary scoring (visual, character, location, audio, dialogue signals) is deterministic and free',
    llm ? `LLM adjudication assumed for ~12% of cuts (those within +-${config.llm_margin} of the threshold), ${config.llm_window} per call, and ${config.llm_batch} scene summaries per call` : 'no text_generation provider: no summaries, no adjudication',
    ...(sel.filtered ? [`selection: ${shots} of ${sel.total} shots`] : []));
  Object.assign(e, costOf(llm, null, { inputTokens: e.input_tokens, outputTokens: e.output_tokens }, e.calls));
  return applySubscription(e, llm, project, { imagesPerCall: 0 });
}

function estimateProd(stage, fn, unitName) {
  return (project, opts = {}) => {
    const client = optionalClient(project, 'text_generation');
    const e = base(stage, 'text_generation', client);
    const r = fn(project, opts.production ?? {});
    Object.assign(e, { calls: r.calls, input_tokens: r.input_tokens, output_tokens: r.output_tokens, units: { [unitName]: r[unitName], batch_size: r.batch_size } });
    e.assumptions.push(client ? `${r.batch_size} ${unitName} per call; output about the same length as the input text` : 'no text_generation provider: this step is optional and is skipped; the deterministic output is already complete');
    Object.assign(e, costOf(client, null, { inputTokens: e.input_tokens, outputTokens: e.output_tokens }, e.calls));
    return client?.subscription ? applySubscription(e, client, project, { imagesPerCall: 0 }) : e;
  };
}
const FNS = { adaptations_generate: estimateProd('adaptations_generate', estimateAdapt, 'items'), prompts_polish: estimateProd('prompts_polish', estimatePolish, 'prompts'), analyze: estimateAnalyze, transcribe: estimateTranscribe, assets_discover: estimateDiscover, locations_consolidate: estimateLocations, scenes_identify: estimateScenes };
export function estimateStages(project, stages = AI_STAGES, opts = {}) {
  const selection = selectionOf(project, opts);
  opts = { ...opts, shotIds: selection.shotIds ?? undefined, range: undefined, shots: undefined };
  const list = stages.map((s) => { if (!FNS[s]) throw badRequest(`no estimate for stage "${s}" (AI stages: ${Object.keys(FNS).join(', ')})`); return FNS[s](project, opts); });
  const metered = list.filter((e) => e.billing_mode !== 'subscription'), subs = list.filter((e) => e.billing_mode === 'subscription' && e.calls > 0);
  const known = metered.filter((e) => e.calls > 0 && e.cost_usd != null).reduce((a, e) => a + e.cost_usd, 0);
  const unknown = metered.filter((e) => e.calls > 0 && e.cost_usd == null).map((e) => e.stage);
  const spend = spendSummary(project);
  const lim = spend.limits;
  const remaining = [[lim.project.total_usd, spend.project.total_usd], [lim.project.monthly_usd, spend.project.month_usd], [lim.global.total_usd, spend.global.total_usd], [lim.global.monthly_usd, spend.global.month_usd]]
    .filter(([l]) => l != null).map(([l, s]) => l - s);
  const minRemaining = remaining.length ? Math.min(...remaining) : null;
  const total = { calls: list.reduce((a, e) => a + e.calls, 0), input_tokens: list.reduce((a, e) => a + e.input_tokens, 0), output_tokens: list.reduce((a, e) => a + e.output_tokens, 0), images: list.reduce((a, e) => a + e.images, 0),
    audio_seconds: list.reduce((a, e) => a + e.audio_seconds, 0), cost_usd: unknown.length || (subs.length && !metered.some((e) => e.calls > 0)) ? null : r6(known), cost_usd_known_part: r6(known), unpriced_stages: unknown,
    // subscription-backed (CLI) stages are NOT in cost_usd: they have no USD price. billing tells a UI which wording is honest.
    est_seconds: list.reduce((a, e) => a + (e.est_seconds ?? 0), 0),
    subscription: { stages: subs.map((e) => e.stage), calls: subs.reduce((a, e) => a + e.calls, 0), input_tokens: subs.reduce((a, e) => a + e.input_tokens, 0), output_tokens: subs.reduce((a, e) => a + e.output_tokens, 0), est_seconds: subs.reduce((a, e) => a + e.est_seconds, 0) },
    billing: subs.length ? (metered.some((e) => e.calls > 0) ? 'mixed' : 'subscription') : (metered.some((e) => e.calls > 0) ? 'metered' : 'none') };
  // call/token caps of subscription providers
  const lim2 = spend.limits, su = spend.subscription;
  const caps = [['project', 'calls', lim2.project.max_calls, su.project.calls], ['project', 'tokens', lim2.project.max_tokens, su.project.tokens_in + su.project.tokens_out], ['global', 'calls', lim2.global.max_calls, su.global.calls], ['global', 'tokens', lim2.global.max_tokens, su.global.tokens]]
    .filter(([, , l]) => l != null).map(([scope, metric, limit, used]) => ({ scope, metric, limit, used, remaining: Math.max(0, limit - used), would_exceed: (metric === 'calls' ? total.subscription.calls : total.subscription.input_tokens + total.subscription.output_tokens) > limit - used }));
  const cap_plan = capPlan(project, list, spend);
  return {
    stages: list, total, currency: 'USD', selection: { shots: selection.count, of: selection.total, filtered: selection.filtered },
    cap_plan, unconfigured: list.filter((e) => e.calls > 0 && !e.configured).map((e) => ({ stage: e.stage, capability: e.capability })),
    resolved: resolveAll(project), spend, remaining_budget_usd: minRemaining == null ? null : r6(minRemaining),
    within_caps: minRemaining == null ? true : (unknown.length ? null : known <= minRemaining + 1e-12),
    usage_caps: caps, within_usage_caps: caps.length ? !caps.some((c) => c.would_exceed) : true,
    note: 'Estimates only: real usage depends on provider tokenisation and answers. Unknown prices are reported as null, never guessed.',
  };
}
export { priceFor, getProviderRecord, normLabel, modelIdFor };

/**
 * Will the estimate fit the remaining caps? Each stage gets a cumulative window of the headroom (ai.reserve, see providers/spend.js); the plan lists the
 * stages that will not fit entirely and a one-line resume hint. Without caps: { exceeds: false }.
 */
function capPlan(project, list, spend) {
  const rem = remainingCaps(project, spend);
  const active = list.filter((e) => e.calls > 0);
  const need = (e) => ({ calls: e.billing_mode === 'subscription' ? e.calls : 0, tokens: e.billing_mode === 'subscription' ? e.input_tokens + e.output_tokens : 0, usd: e.billing_mode !== 'subscription' ? (e.cost_usd ?? 0) : 0 });
  const metrics = ['calls', 'tokens', 'usd'].filter((m) => rem[m] != null);
  if (!metrics.length || !active.length) return { has_caps: metrics.length > 0, exceeds: false, remaining: rem, stages: [], wont_fit: [], message: null };
  const windows = stageWindows(project.config('ai').reserve ?? {}, active.map((e) => e.stage));
  let used = { calls: 0, tokens: 0, usd: 0 };
  const stages = active.map((e) => {
    const n = need(e);
    const lack = [];
    const fitsM = {};
    for (const m of metrics) {
      const allowed = windows[e.stage] * rem[m];
      // a stage that needs more than its window may still use what is left of the TOTAL headroom (windows only protect later stages)
      const before = used[m]; used[m] += n[m];
      const ok = before + n[m] <= allowed + 1e-9 || (used[m] <= rem[m] + 1e-9 && windows[e.stage] >= 1);
      fitsM[m] = { need: n[m], window: Math.floor(allowed), used_before: before };
      if (!ok) lack.push(m);
    }
    const overTotal = metrics.some((m) => used[m] > rem[m] + 1e-9);
    return { stage: e.stage, fits: !lack.length && !overTotal, short_of: lack, ...fitsM };
  });
  const wont = stages.filter((x) => !x.fits).map((x) => x.stage);
  const exceeds = metrics.some((m) => used[m] > rem[m] + 1e-9);
  const parts = metrics.map((m) => `${m === 'usd' ? '$' : ''}${Math.round(m === 'usd' ? used[m] * 100 : used[m]) / (m === 'usd' ? 100 : 1)} ${m === 'usd' ? '' : m + ' '}needed vs ${m === 'usd' ? '$' : ''}${m === 'usd' ? rem[m].toFixed(2) : rem[m]} left`.replace(/\s+/g, ' ').trim());
  return { has_caps: true, exceeds, remaining: rem, needed: used, stages, wont_fit: wont,
    message: wont.length ? `Estimate exceeds the remaining cap (${parts.join('; ')}): ${wont.join(', ')} will not fully fit and will stop PARTIAL. Raise the cap, narrow the selection (--shots / --range) or re-run the stage later to resume.` : null };
}
