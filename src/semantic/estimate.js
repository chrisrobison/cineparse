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
import * as CMP from '../prompts/compare_assets.js';
import * as SC from '../prompts/scene_refine.js';
import { AI_STAGES } from '../stages/index.js';

const r6 = (x) => Math.round(x * 1e6) / 1e6;
function costOf(client, rec, q, calls) {
  if (client?.subscription) return { cost_usd: calls ? null : 0, price_known: calls ? null : true };   // plan usage: there is no USD price, and it must never be shown as $0
  if (!calls) return { cost_usd: 0, price_known: true };
  if (!client) return { cost_usd: null, price_known: false };
  const c = computeCost(client.price, { ...q, calls });
  return { cost_usd: c.cost, price_known: c.cost != null };
}
const base = (stage, capability, client) => ({ stage, capability, configured: !!client, provider: client?.record.id ?? null, model: client?.model ?? null, billing_mode: client?.subscription ? 'subscription' : 'metered', calls: 0, input_tokens: 0, output_tokens: 0, images: 0, audio_seconds: 0, est_seconds: 0, units: {}, assumptions: [] });

/** subscription CLI providers: add the fixed per-call overhead and a time estimate to a one-call-per-item estimate */
function applySubscription(e, client, { callImages = null } = {}) {
  if (!client?.subscription || !e.calls) return e;
  const rec = client.record, oh = client.overheadTokens;
  e.input_tokens += e.calls * oh;
  const perCall = rec.seconds_per_call + (callImages ? 1.0 * (e.images / e.calls) : 0);
  e.est_seconds = Math.round((e.calls * perCall) / Math.min(rec.concurrency ?? 1, e.calls));
  e.assumptions.push(`subscription CLI (${rec.type}): ~${oh} tokens of fixed overhead per call (provider "overhead_tokens"); ~${rec.seconds_per_call} s per call${callImages ? ' + 1 s per image' : ''}, ${rec.concurrency ?? 1} call(s) at a time`,
    'no per-token charge: usage counts against your plan\'s rate limits (see the call/token caps)');
  return e;
}

export function estimateAnalyze(project, { sourceIds, shotIds, force = false } = {}) {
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
  Object.assign(e, { calls, input_tokens: inTok, output_tokens: pending * config.expected_output_tokens, images, units: { shots_total: shots.length, to_analyze: pending, cached, no_frames: noFrames, ...(batch > 1 ? { batch_size: batch, calls } : {}) } });
  e.assumptions.push(`${config.image === 'thumb' ? 'thumbnail' : 'full-size'} frames, at most ${config.max_frames} per shot after perceptual-hash redundancy removal`,
    `image tokens: ${config.tokens_per_image ? config.tokens_per_image + ' per image (configured)' : `OpenAI tile formula for detail "${config.detail}"`}; prompt ~${textTokens(P.system) + 220} tokens`,
    `output: ${config.expected_output_tokens} tokens per shot (analyze.expected_output_tokens)`, 'repair retries (at most one extra text-only call per shot with invalid output) are not included');
  if (batch > 1) e.assumptions.push(`${batch} shots per call (provider "batch_size"); shots a batch answer misses or gets wrong are retried one by one and are not included`);
  if (edge) e.assumptions.push(`frames downscaled to at most ${edge}px on the longest edge (provider "max_image_edge")`);
  if (noFrames) e.assumptions.push(`${noFrames} shot(s) have no frames and cannot be analysed until frames are extracted`);
  Object.assign(e, costOf(client, null, { inputTokens: inTok, outputTokens: e.output_tokens, images }, client?.subscription ? calls : pending));
  return applySubscription(e, client, { callImages: true });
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

export function estimateDiscover(project, opts = {}) {
  const config = project.config('assets');
  const llm = config.llm === 'off' ? null : optionalClient(project, 'text_generation');
  const e = base('assets_discover', 'text_generation', llm);
  const mentions = extractMentions(project, config.min_confidence);
  const groups = new Map();
  for (const m of mentions) { const k = `${m.type}|${m.key}`; if (!groups.has(k)) groups.set(k, { type: m.type, key: m.key }); }
  const list = [...groups.values()];
  let pairs = 0;
  for (let i = 0; i < list.length; i++) for (let k = i + 1; k < list.length; k++) if (list[i].type === list[k].type && labelSimilarity(list[i].key, list[k].key) >= config.llm_band) pairs++;
  const calls = llm ? Math.min(config.llm_max_pairs, pairs) : 0;
  const per = textTokens(CMP.system) + 350;
  Object.assign(e, { calls, input_tokens: calls * per, output_tokens: calls * 80, units: { mentions: mentions.length, label_clusters: list.length, candidate_pairs_by_label: pairs, llm_pairs: calls } });
  e.assumptions.push('deterministic clustering and scoring are free (no provider calls)', llm ? `LLM comparison only for pairs whose LABEL similarity is >= ${config.llm_band} (visual evidence can add more pairs, so this is a lower bound), at most ${config.llm_max_pairs}` : 'no text_generation provider selected (or assets.llm = off): deterministic proposals only',
    `~${per} input / 80 output tokens per compared pair`);
  const imgc = optionalClient(project, 'image_embedding');
  if (imgc) { const shots = new Set(mentions.map((m) => m.shot_id)).size; e.assumptions.push(`image_embedding ${imgc.id} selected: ~${shots * 3} image embeddings (3 frames per linked shot) are not included in this figure`); }
  Object.assign(e, costOf(llm, null, { inputTokens: e.input_tokens, outputTokens: e.output_tokens }, calls));
  return applySubscription(e, llm);
}
export function estimateLocations(project) {
  const config = project.config('locations');
  const llm = config.llm === 'off' ? null : optionalClient(project, 'text_generation');
  const e = base('locations_consolidate', 'text_generation', llm);
  let locs = locationAssets(project);
  let n = 0;
  if (!locs.length) n = new Set(extractMentions(project).filter((m) => m.type === 'location').map((m) => m.key)).size;
  else for (const a of locs) { const live = buildLocationProfile(project, a.id, { minRelations: config.min_relations, minElements: config.min_elements }); const st = storedProfile(project, a.id); if (!(st && st.stored_hash === live.input_hash && st.description_by !== 'deterministic')) n++; }
  const calls = llm ? n : 0;
  Object.assign(e, { calls, input_tokens: calls * 700, output_tokens: calls * 220, units: { locations: locs.length || n, to_describe: n } });
  e.assumptions.push(llm ? '~700 input / 220 output tokens per location description' : 'no text_generation provider: deterministic structured descriptions (free)');
  Object.assign(e, costOf(llm, null, { inputTokens: e.input_tokens, outputTokens: e.output_tokens }, calls));
  return applySubscription(e, llm);
}
export function estimateScenes(project) {
  const config = project.config('scenes');
  const llm = config.llm === 'off' ? null : optionalClient(project, 'text_generation');
  const e = base('scenes_identify', 'text_generation', llm);
  const shots = project.db.get('SELECT COUNT(*) n FROM shots').n;
  const scenes = project.db.get('SELECT COUNT(*) n FROM scenes WHERE merged_into IS NULL').n || Math.max(1, Math.ceil(shots / 6));
  const near = Math.ceil(Math.max(0, shots - 1) * 0.15);
  const calls = llm ? near + scenes : 0;
  Object.assign(e, { calls, input_tokens: llm ? near * (textTokens(SC.system) + 450) + scenes * (textTokens(SC.system) + 400) : 0, output_tokens: llm ? near * 60 + scenes * 120 : 0, units: { shots, scenes_estimated: scenes, boundary_adjudications_estimated: llm ? near : 0 } });
  e.assumptions.push('boundary scoring is deterministic and free', llm ? `LLM adjudication assumed for ~15% of cuts (those within +-${config.llm_margin} of the threshold) and one title/summary call per scene` : 'no text_generation provider: no summaries, no adjudication');
  Object.assign(e, costOf(llm, null, { inputTokens: e.input_tokens, outputTokens: e.output_tokens }, calls));
  return applySubscription(e, llm);
}

const FNS = { analyze: estimateAnalyze, transcribe: estimateTranscribe, assets_discover: estimateDiscover, locations_consolidate: estimateLocations, scenes_identify: estimateScenes };
export function estimateStages(project, stages = AI_STAGES, opts = {}) {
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
  return {
    stages: list, total, currency: 'USD', unconfigured: list.filter((e) => e.calls > 0 && !e.configured).map((e) => ({ stage: e.stage, capability: e.capability })),
    resolved: resolveAll(project), spend, remaining_budget_usd: minRemaining == null ? null : r6(minRemaining),
    within_caps: minRemaining == null ? true : (unknown.length ? null : known <= minRemaining + 1e-12),
    usage_caps: caps, within_usage_caps: caps.length ? !caps.some((c) => c.would_exceed) : true,
    note: 'Estimates only: real usage depends on provider tokenisation and answers. Unknown prices are reported as null, never guessed.',
  };
}
export { priceFor, getProviderRecord, normLabel, modelIdFor };
