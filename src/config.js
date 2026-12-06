import { deepMerge, hashObject } from './util/stable.js';
import { badRequest } from './util/errors.js';
import { validateProfile } from './production/profiles.js';

export const AI_CAPABILITY_KEYS = ['image_analysis', 'video_analysis', 'text_generation', 'image_embedding', 'text_embedding', 'speech_transcription', 'speaker_diarization', 'image_generation', 'video_generation'];
export const DEFAULT_CONFIG = {
  probe: {},
  detect: {
    detector: 'scdet',
    threshold: 10,          // scdet raw score (0..100) at/above which a frame is a hard cut
    width: 320,             // analysis width (scale=W:-2 before scdet)
    min_duration: 0.5,      // seconds; weaker boundary of any shorter shot is dropped
    preroll: 1,             // seconds decoded before a range so the first frame has a predecessor
    fades: { enabled: true, black_luma: 16, min_black_frames: 2, contrast_luma: 40 },
    dissolves: { enabled: true, threshold: 20, lag_seconds: 0.4, path_ratio: 0.6, contrast: 2.5 },
    // second deterministic pass: finds hard cuts scdet misses inside dark / low-contrast shots (luminance-normalised frame distance spikes
    // with stable content on both sides) and drops scdet cuts that are only a changing background behind a static subject (time-lapse)
    refine: { enabled: true, min_shot_seconds: 0.5, width: 64, spike_ratio: 4, min_distance: 0.5, stable_frames: 4, stable_ratio: 0.5, timelapse_guard: true, guard_max_score: 40, guard_static_fraction: 0.15, guard_window: 2, guard_min_cluster: 2 },
  },
  frames: {
    positions: [0, 0.25, 0.5, 0.75, 1],   // fractions of the usable interval
    guard_ms: 100,          // keep this far from the shot boundaries
    thumb_width: 320,
    jpeg_quality: 2,        // ffmpeg -q:v (2 = near lossless, 31 = worst)
    hash: 'dhash',
    dup_distance: 4,        // hamming distance (of 64) at/below which a frame is flagged redundant
    min_luma: 12, min_stddev: 3,   // reject near-black / flat (fade) candidates
    retries_per_frame: 3,
    concurrency: 4,
  },
  sheets: { per_page: 30, columns: 6, cell_width: 320, per_shot: true, overall: true, label_size: 14 },
  audio: { sample_rate: 16000, silence_db: -35, silence_min: 0.5 },
  proxy: { height: 480, crf: 26, preset: 'veryfast', audio_bitrate: '96k' },
  previews: { format: 'mp4', max_seconds: 3, width: 320, fps: 12 },
  pipeline: { concurrency: 1, retries: 0 },
  // ---- Phase 2 (semantic analysis). Provider SELECTION lives here (ids + model names only, never secrets).
  ai: {
    selection: {},          // { image_analysis: {provider:'id', model:'name'}, text_generation: ..., speech_transcription: ..., image_embedding: ..., text_embedding: ..., video_analysis: ... }
    limits: { total_usd: null, monthly_usd: null, max_calls: null, max_tokens: null },   // per-project caps (null = none); max_calls/max_tokens apply to subscription CLI providers; global caps live in the user-level providers file
    // share of the REMAINING cap each stage of one `run --ai` may use (cumulative: a stage may also use what earlier stages left over), so analyze cannot starve downstream stages
    reserve: { analyze: 0.55, transcribe: 0.05, assets_discover: 0.15, locations_consolidate: 0.1, scenes_identify: 0.15 },
    // wall-clock model of subscription CLI calls: seconds = base + per_image * images (calibrated on codex-cli: ~105 s for a 4-shot call with ~13 images).
    // With learn on, the model is scaled by the ratio actual/predicted over the last learn_window successful calls (needs learn_min_calls).
    timing: { image_base_seconds: 20, seconds_per_image: 6.5, text_seconds: null, learn: true, learn_min_calls: 3, learn_window: 40 },
  },
  analyze: {
    max_frames: 5,          // frames sent per shot (after redundancy removal), temporal order
    dedup: true,            // drop frames flagged redundant by the Phase 1 perceptual hash
    image: 'full',          // 'full' | 'thumb': which stored JPEG is uploaded
    detail: 'auto',         // image_url.detail hint: auto | low | high
    temperature: 0.1,
    max_output_tokens: 1500,
    expected_output_tokens: 700,   // used only by cost estimates
    tokens_per_image: null, // override the image token estimate (null = OpenAI tile formula)
    repair: true,           // one repair attempt on invalid JSON/schema
    concurrency: 2,
    // ---- continuity: a running "known entities" list (canonical labels + short descriptors, reference frames of the most frequent ones)
    // is sent with every later batch so labels stay stable across batches. Needs sequential batches (see continuity_sequential).
    continuity: true,
    continuity_sequential: true,   // true = batches run one after another in time order (slower, consistent); false = concurrency applies, entities only from finished batches
    continuity_epoch: 1,           // bump to force re-analysis with a fresh continuity context (part of the cache key; the evolving list itself is not)
    continuity_max_characters: 20, continuity_max_locations: 16, continuity_max_props: 10,
    continuity_ref_images: 3,      // reference frames (cast-hint images first, then the most frequent named/recurring characters) sent per call
    cast: [],                      // optional cast hints: [{ name, description?, images?: [absolute path or project-relative path] }]
  },
  assets: {
    llm: 'auto',            // 'auto' = use text_generation when selected | 'off'
    propose_threshold: 0.6, // merge proposal when combined similarity >= this
    llm_band: 0.45,         // pairs scoring in [llm_band, 1] are sent to the LLM when available
    llm_max_pairs: 120,
    llm_batch_size: 20,     // candidate pairs compared per text-generation call (answers are keyed by pair id)
    min_confidence: 0.2,    // ignore mentions below this analysis confidence
    text_embedding_weight: 0.5,
    image_verify: 'auto',   // 'auto' = once a text_generation provider drives the comparison, ambiguous pairs are re-checked with reference frames when an image_analysis provider is selected | 'off'
    image_verify_pairs: 6,  // pairs per image-aware call (each pair sends image_frames_per_asset frames per side)
    image_frames_per_asset: 2,
    auto_merge: true,       // merge automatically ONLY on an LLM 'same' verdict >= auto_merge_confidence plus a second signal (see docs); always logged + undoable
    auto_merge_confidence: 0.9,
    auto_merge_visual: 0.6, // visual-feature similarity that counts as the second signal for characters/locations
    crowd: 'single',        // entity_kind 'crowd' never creates characters: 'single' = one "Crowd" background_element asset | 'skip'
    extra_policy: 'skip_single',   // entity_kind 'extra': 'keep' | 'skip_single' (only extras seen in >= 2 shots become assets) | 'skip'
  },
  locations: { llm: 'auto', min_relations: 2, min_elements: 3, llm_batch_size: 8 },
  scenes: {
    threshold: 0.5,         // boundary when the weighted score >= threshold
    lookback: 4,            // shots compared back (handles A-B-A-B intercutting)
    weights: { location: 0.3, characters: 0.2, time_of_day: 0.1, visual: 0.2, audio: 0.1, dialogue: 0.1, establishing: 0.1, transition: 0.1 },
    visual_low: 0.55, visual_high: 0.9,      // cosine similarity mapped to 1..0 boundary evidence
    silence_min: 0.5,       // seconds of silence at a cut that count as an audio gap
    dialogue_gap: 1.5,      // seconds: dialogue on both sides of the cut within this gap = continuity
    llm: 'auto',            // 'auto' = summaries + uncertain-boundary adjudication via text_generation | 'off'
    llm_margin: 0.1,        // adjudicate boundaries whose score is within threshold +- margin
    llm_min_confidence: 0.7,
    min_signals: 2,         // a boundary needs this many available signals with evidence >= signal_evidence (a lone strong signal is not enough)
    signal_evidence: 0.6,
    min_scene_shots: 3,     // a scene shorter than BOTH min_scene_shots and min_scene_seconds is merged into its more similar neighbour
    min_scene_seconds: 6,
    location_max_unique_ratio: 0.5,   // when more than this share of shots has its own location asset the location signal is unreliable and its weight is scaled down
    location_unreliable_scale: 0.25,
    llm_window: 8,          // ambiguous boundaries adjudicated per call
    llm_batch: 8,           // scene titles/summaries per call
  },
  transcribe: {
    chunk_seconds: 600, overlap_seconds: 5, language: null, prompt: null, temperature: 0,
    granularities: ['segment', 'word'], max_upload_mib: 24, concurrency: 2,
  },
  // ---- Phase 3 (production tools). Everything here is deterministic except production.polish / production.adapt (optional text_generation calls).
  production: {
    style: 'photorealistic-live-action',   // active (project-level) visual style id
    image_profile: 'generic-image',        // generator profile for image kinds (character/location/keyframe prompts)
    video_profile: 'generic-video-i2v',    // image_to_video, camera_movement, character_performance
    t2v_profile: 'generic-video-t2v',      // text_to_video
    profiles: {},                          // custom generator profiles by id (see docs/API.md "Generator profiles")
    kinds: ['character_reference_image', 'character_turnaround_sheet', 'location_establishing_image', 'shot_keyframe', 'image_to_video', 'text_to_video', 'camera_movement', 'character_performance'],
    continuity_lookback: 3,                // earlier shots of the same scene searched when a character's wardrobe is not stated (carry-forward)
    polish: { batch_size: 6, temperature: 0.4, max_output_tokens: 1500, concurrency: 1 },
    adapt: { batch_size: 6, temperature: 0.5, max_output_tokens: 1500 },
  },
  storyboard: { panels_per_page: 6, aspect: '4:3', include_prompts: true, include_dialogue: true, prompt_kind: 'shot_keyframe', prompt_excerpt_chars: 240, page: 'letter', orientation: 'landscape', title: null },
  media: { thumb_width: 480, proxy: 'auto', proxy_height: 480, crf: 24, preset: 'veryfast' },
  render: { height: 360, fps: 24, label: true, audio: 'original', fit: 'none', crf: 22, preset: 'veryfast', gap: 8 },
  // ---- Phase 4. Generation (OpenArt through the claude CLI shim): NO secrets here; spend is gated by estimate -> confirm and by max_credits.
  generation: {
    provider: 'openart',
    project_id: 'G7JK0aUdAVirXMkG0jpS',     // OpenArt project the creations land in (the user's "Personal Project"); folder_id null = Uncategorized
    folder_id: null,
    // default model + mode per prompt kind (editable; validated against the live catalog at estimate time, never assumed to exist)
    models: {
      shot_keyframe: { model: 'byte-plus-seedream-5-5', mode: 'text2image' }, character_reference_image: { model: 'byte-plus-seedream-5-5', mode: 'text2image' },
      character_turnaround_sheet: { model: 'byte-plus-seedream-5-5', mode: 'text2image' }, location_establishing_image: { model: 'byte-plus-seedream-5-5', mode: 'text2image' },
      image_to_video: { model: 'vivix-w1', mode: 'image2video' }, text_to_video: { model: 'vivix-w1', mode: 'text2video' },
      camera_movement: { model: 'vivix-w1', mode: 'image2video' }, character_performance: { model: 'vivix-w1', mode: 'image2video' },
    },
    claude_command: null,                   // path of the claude executable (null = auto-detect)
    claude_model: 'haiku',                  // model of the tool-call shim (it only forwards a tool call)
    shim_timeout_ms: 180000,
    max_credits: null,                      // per-project cap on estimated/charged credits (null = none); a global cap lives in the user providers file (limits.max_credits)
    warn_fractions: [0.5, 0.8, 0.95],       // credits.warning events when the committed share of the cap passes these
    concurrency: 2,                         // simultaneous submits/jobs (also limited by the plan's parallel limit)
    poll_seconds: 8,                        // minimum spacing between status checks (one claude call checks all running jobs)
    poll_timeout_minutes: 45,               // a job still running after this is marked unknown (reconcile later)
    estimate_ttl_minutes: 15,
    catalog_ttl_hours: 24,
    start_frame: 'keyframe',                // image-to-video start frame: keyframe (chosen keyframe take) | source_frame (frame of the original shot) | previous_last_frame
    resolution: null,                       // preferred resolution label when the form offers it (null = form default)
    seed: null,
    max_variants: 4,
    verify: true,                           // compare what OpenArt recorded (creation_find input) with what was sent; mismatches are flagged on the job as drift
    block_retry_seconds: 30,                // a job blocked by a parallel/rate limit is retried after this long
    upload: { max_bytes: 20971520 },
    download: { max_bytes: 1073741824, allow_hosts: ['cdn.openart.ai', '*.openart.ai'], timeout_ms: 300000 },
  },
  validate: {
    sample_frames: 5, min_duration_ratio: 0.5, max_duration_ratio: 2.5, aspect_tolerance: 0.03,
    frozen: { min_seconds: 0.8, max_diff: 0.0015 }, black: { luma: 16, min_seconds: 0.3 }, scene_cut: { threshold: 35 }, flicker: { luma_jump: 12, warn_fraction: 0.1, fail_fraction: 0.25 },
    ai: 'auto',                             // 'auto' = use image_analysis when selected | 'off'
    ai_checks: ['identity', 'wardrobe', 'location', 'framing', 'camera_movement'], max_image_edge: 768,
    pass_score: 0.75, warn_score: 0.5, expected_output_tokens: 600,
  },
  assemble: {
    source: 'chosen',                       // chosen take, then fallback order below
    fallback: ['approved', 'best_rated'], missing: 'original',   // original | skip | placeholder
    fit: 'hold', aspect_fit: 'pad', width: null, height: null, fps: 24, codec: 'libx264', crf: 20, preset: 'veryfast', chapters: true,
    transitions: 'source',                  // source (map transition_in/out of the shots) | cut
    dissolve_seconds: 0.5, fade_seconds: 0.6,
    audio: { mode: 'original', loudnorm: true, i: -16, tp: -1.5, lra: 11, fade_ms: 15, duck_db: -14, take_gain_db: 0 },
    drift_tolerance: 0.05, name: null,
  },
  batch: { concurrency: 1, stages: ['probe', 'detect', 'frames', 'contact_sheets'], mode: 'project_per_source', retries: 0 },
  assembly: { width: null, height: null, fps: 24, fit: 'hold', audio: 'none', missing: 'skip', crf: 20, preset: 'veryfast', watermark: true },
};

/** keys that never influence cache validity */
const NON_HASH = { frames: ['concurrency'], pipeline: ['concurrency', 'retries'], analyze: ['concurrency', 'expected_output_tokens', 'continuity_sequential', 'continuity_max_characters', 'continuity_max_locations', 'continuity_max_props', 'continuity_ref_images'], transcribe: ['concurrency'], ai: ['limits', 'reserve', 'timing'] };

export function configFor(settings, section, overrides) {
  const base = deepMerge(DEFAULT_CONFIG[section] ?? {}, settings?.[section]);
  return overrides ? deepMerge(base, overrides) : base;
}
export function configHash(section, cfg) {
  const c = { ...cfg };
  for (const k of NON_HASH[section] || []) delete c[k];
  if (section === 'detect' && !c.refine?.enabled) delete c.refine;   // a disabled refine pass never changes results: keep existing detect caches valid
  return hashObject(c);
}

export function validateSettings(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw badRequest('config must be an object');
  for (const [sec, v] of Object.entries(patch)) {
    if (!(sec in DEFAULT_CONFIG)) throw badRequest(`unknown config section "${sec}"`, { allowed: Object.keys(DEFAULT_CONFIG) });
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw badRequest(`config.${sec} must be an object`);
    for (const k of Object.keys(v)) if (!(k in DEFAULT_CONFIG[sec])) throw badRequest(`unknown key "${sec}.${k}"`, { allowed: Object.keys(DEFAULT_CONFIG[sec]) });
  }
  if (patch.ai) {
    const sel = patch.ai.selection;
    if (sel !== undefined) {
      if (sel === null || typeof sel !== 'object' || Array.isArray(sel)) throw badRequest('ai.selection must be an object');
      for (const [cap, v] of Object.entries(sel)) {
        if (!AI_CAPABILITY_KEYS.includes(cap)) throw badRequest(`unknown capability "${cap}" in ai.selection`, { allowed: AI_CAPABILITY_KEYS });
        if (v !== null && (typeof v !== 'object' || typeof v.provider !== 'string' || !v.provider || (v.model != null && typeof v.model !== 'string'))) throw badRequest(`ai.selection.${cap} must be null or { provider: "id", model: "name" }`);
      }
    }
    const lim = patch.ai.limits;
    if (lim !== undefined) {
      if (lim === null || typeof lim !== 'object') throw badRequest('ai.limits must be an object');
      for (const [k, v] of Object.entries(lim)) {
        if (!['total_usd', 'monthly_usd', 'max_calls', 'max_tokens'].includes(k)) throw badRequest(`unknown key "ai.limits.${k}"`, { allowed: ['total_usd', 'monthly_usd', 'max_calls', 'max_tokens'] });
        if (v !== null && !(typeof v === 'number' && v >= 0)) throw badRequest(`ai.limits.${k} must be null or a number >= 0`);
      }
    }
  }
  if (patch.analyze?.max_frames != null && !(Number.isInteger(patch.analyze.max_frames) && patch.analyze.max_frames >= 1 && patch.analyze.max_frames <= 12)) throw badRequest('analyze.max_frames must be an integer 1..12');
  if (patch.analyze?.image != null && !['full', 'thumb'].includes(patch.analyze.image)) throw badRequest('analyze.image must be full|thumb');
  const sc = patch.scenes;
  if (sc) {
    if (sc.threshold != null && !(sc.threshold > 0 && sc.threshold <= 1)) throw badRequest('scenes.threshold must be in (0,1]');
    if (sc.lookback != null && !(Number.isInteger(sc.lookback) && sc.lookback >= 1 && sc.lookback <= 20)) throw badRequest('scenes.lookback must be an integer 1..20');
    if (sc.min_signals != null && !(Number.isInteger(sc.min_signals) && sc.min_signals >= 1 && sc.min_signals <= 8)) throw badRequest('scenes.min_signals must be an integer 1..8');
    for (const k of ['min_scene_shots', 'llm_window', 'llm_batch']) if (sc[k] != null && !(Number.isInteger(sc[k]) && sc[k] >= 1 && sc[k] <= 100)) throw badRequest(`scenes.${k} must be an integer >= 1`);
    if (sc.min_scene_seconds != null && !(sc.min_scene_seconds >= 0)) throw badRequest('scenes.min_scene_seconds must be >= 0');
  }
  const an = patch.analyze;
  if (an) {
    if (an.cast != null) {
      if (!Array.isArray(an.cast) || an.cast.length > 50) throw badRequest('analyze.cast must be an array of at most 50 entries');
      for (const c of an.cast) {
        if (!c || typeof c.name !== 'string' || !c.name.trim()) throw badRequest('analyze.cast[].name must be a non-empty string');
        if (c.description != null && typeof c.description !== 'string') throw badRequest('analyze.cast[].description must be a string');
        if (c.images != null && (!Array.isArray(c.images) || c.images.length > 4 || c.images.some((x) => typeof x !== 'string' || !x))) throw badRequest('analyze.cast[].images must be an array of at most 4 file paths');
      }
    }
    for (const k of ['continuity', 'continuity_sequential']) if (an[k] != null && typeof an[k] !== 'boolean') throw badRequest(`analyze.${k} must be true or false`);
    for (const k of ['continuity_max_characters', 'continuity_max_locations', 'continuity_max_props', 'continuity_ref_images', 'continuity_epoch']) if (an[k] != null && !(Number.isInteger(an[k]) && an[k] >= 0 && an[k] <= 200)) throw badRequest(`analyze.${k} must be an integer 0..200`);
  }
  const as = patch.assets;
  if (as) {
    if (as.crowd != null && !['single', 'skip'].includes(as.crowd)) throw badRequest('assets.crowd must be single|skip');
    if (as.extra_policy != null && !['keep', 'skip_single', 'skip'].includes(as.extra_policy)) throw badRequest('assets.extra_policy must be keep|skip_single|skip');
    if (as.image_verify != null && !['auto', 'off'].includes(as.image_verify)) throw badRequest('assets.image_verify must be auto|off');
    for (const k of ['auto_merge_confidence', 'auto_merge_visual']) if (as[k] != null && !(as[k] >= 0 && as[k] <= 1)) throw badRequest(`assets.${k} must be in [0,1]`);
    for (const k of ['llm_batch_size', 'image_verify_pairs', 'image_frames_per_asset']) if (as[k] != null && !(Number.isInteger(as[k]) && as[k] >= 1 && as[k] <= 60)) throw badRequest(`assets.${k} must be an integer 1..60`);
  }
  const rf = patch.detect?.refine;
  if (rf != null && (typeof rf !== 'object' || Array.isArray(rf))) throw badRequest('detect.refine must be an object');
  if (patch.ai?.timing != null) {
    const t = patch.ai.timing;
    if (t === null || typeof t !== 'object' || Array.isArray(t) || Object.entries(t).some(([k, v]) => (k === 'learn' ? typeof v !== 'boolean' : v !== null && !(typeof v === 'number' && v >= 0)))) throw badRequest('ai.timing must be an object of non-negative numbers (image_base_seconds, seconds_per_image, text_seconds, learn_min_calls, learn_window) and the boolean learn');
  }
  if (patch.ai?.reserve != null) {
    const r = patch.ai.reserve;
    if (r === null || typeof r !== 'object' || Array.isArray(r) || Object.values(r).some((v) => !(typeof v === 'number' && v >= 0))) throw badRequest('ai.reserve must map stage names to non-negative numbers (shares of the remaining cap)');
  }
  const tr = patch.transcribe;
  if (tr) {
    if (tr.chunk_seconds != null && !(tr.chunk_seconds >= 10)) throw badRequest('transcribe.chunk_seconds must be >= 10');
    if (tr.overlap_seconds != null && !(tr.overlap_seconds >= 0)) throw badRequest('transcribe.overlap_seconds must be >= 0');
    if (tr.chunk_seconds != null || tr.overlap_seconds != null) {
      const cs = tr.chunk_seconds ?? DEFAULT_CONFIG.transcribe.chunk_seconds, ov = tr.overlap_seconds ?? DEFAULT_CONFIG.transcribe.overlap_seconds;
      if (ov * 2 >= cs) throw badRequest('transcribe.overlap_seconds must be less than half of chunk_seconds');
    }
  }
  const d = patch.detect;
  if (d) {
    if (d.threshold != null && !(d.threshold > 0 && d.threshold <= 100)) throw badRequest('detect.threshold must be in (0,100]');
    if (d.min_duration != null && !(d.min_duration >= 0)) throw badRequest('detect.min_duration must be >= 0');
    if (d.width != null && !(Number.isInteger(d.width) && d.width >= 32 && d.width <= 4096)) throw badRequest('detect.width must be an integer 32..4096');
  }
  const f = patch.frames;
  if (f) {
    if (f.positions && (!Array.isArray(f.positions) || !f.positions.length || f.positions.some((p) => !(p >= 0 && p <= 1)))) throw badRequest('frames.positions must be fractions in [0,1]');
    if (f.guard_ms != null && !(f.guard_ms >= 0)) throw badRequest('frames.guard_ms must be >= 0');
  }
  const pr = patch.production;
  if (pr) {
    for (const k of ['style', 'image_profile', 'video_profile', 't2v_profile']) if (pr[k] != null && (typeof pr[k] !== 'string' || !pr[k])) throw badRequest(`production.${k} must be a non-empty string`);
    if (pr.profiles != null) { if (typeof pr.profiles !== 'object' || Array.isArray(pr.profiles)) throw badRequest('production.profiles must be an object'); for (const [id, v] of Object.entries(pr.profiles)) validateProfile(v, { id }); }
    if (pr.kinds != null && (!Array.isArray(pr.kinds) || pr.kinds.some((x) => typeof x !== 'string'))) throw badRequest('production.kinds must be an array of prompt kinds');
    if (pr.continuity_lookback != null && !(Number.isInteger(pr.continuity_lookback) && pr.continuity_lookback >= 1 && pr.continuity_lookback <= 5)) throw badRequest('production.continuity_lookback must be an integer 1..5');
    for (const k of ['polish', 'adapt']) if (pr[k] != null) for (const [kk, v] of Object.entries(pr[k])) if (!(kk in DEFAULT_CONFIG.production[k])) throw badRequest(`unknown key "production.${k}.${kk}"`); else if (!(typeof v === 'number' && v >= 0)) throw badRequest(`production.${k}.${kk} must be a number >= 0`);
  }
  const sb = patch.storyboard;
  if (sb) {
    if (sb.panels_per_page != null && !(Number.isInteger(sb.panels_per_page) && sb.panels_per_page >= 1 && sb.panels_per_page <= 12)) throw badRequest('storyboard.panels_per_page must be an integer 1..12');
    if (sb.aspect != null && !['4:3', '16:9'].includes(sb.aspect)) throw badRequest('storyboard.aspect must be 4:3|16:9');
    if (sb.page != null && !['letter', 'a4'].includes(sb.page)) throw badRequest('storyboard.page must be letter|a4');
    if (sb.orientation != null && !['landscape', 'portrait'].includes(sb.orientation)) throw badRequest('storyboard.orientation must be landscape|portrait');
    for (const k of ['include_prompts', 'include_dialogue']) if (sb[k] != null && typeof sb[k] !== 'boolean') throw badRequest(`storyboard.${k} must be true or false`);
  }
  const rd = patch.render;
  if (rd) {
    if (rd.audio != null && !['original', 'take', 'none'].includes(rd.audio)) throw badRequest('render.audio must be original|take|none');
    if (rd.fit != null && !['none', 'speed'].includes(rd.fit)) throw badRequest('render.fit must be none|speed');
    if (rd.height != null && !(Number.isInteger(rd.height) && rd.height >= 64 && rd.height <= 2160)) throw badRequest('render.height must be an integer 64..2160');
  }
  const gn = patch.generation;
  if (gn) {
    const int = (v, k, lo, hi) => { if (v != null && !(Number.isInteger(v) && v >= lo && v <= hi)) throw badRequest(`generation.${k} must be an integer ${lo}..${hi}`); };
    const str = (v, k) => { if (v != null && (typeof v !== 'string' || !v || /[\0\r\n]/.test(v))) throw badRequest(`generation.${k} must be a non-empty string or null`); };
    if (gn.provider != null && gn.provider !== 'openart') throw badRequest('generation.provider must be "openart"');
    str(gn.project_id, 'project_id'); str(gn.folder_id, 'folder_id'); str(gn.claude_command, 'claude_command'); str(gn.claude_model, 'claude_model'); str(gn.resolution, 'resolution');
    if (gn.project_id != null && !/^[A-Za-z0-9_-]{6,64}$/.test(gn.project_id)) throw badRequest('generation.project_id must be an OpenArt project id');
    if (gn.folder_id != null && !/^[A-Za-z0-9_-]{6,64}$/.test(gn.folder_id)) throw badRequest('generation.folder_id must be an OpenArt folder id');
    int(gn.shim_timeout_ms, 'shim_timeout_ms', 1000, 3600000); int(gn.concurrency, 'concurrency', 1, 16); int(gn.poll_seconds, 'poll_seconds', 0, 300);
    int(gn.poll_timeout_minutes, 'poll_timeout_minutes', 1, 1440); int(gn.estimate_ttl_minutes, 'estimate_ttl_minutes', 1, 240); int(gn.catalog_ttl_hours, 'catalog_ttl_hours', 0, 720);
    int(gn.max_variants, 'max_variants', 1, 8); int(gn.block_retry_seconds, 'block_retry_seconds', 0, 3600);
    if (gn.max_credits != null && !(Number.isInteger(gn.max_credits) && gn.max_credits >= 0)) throw badRequest('generation.max_credits must be null or an integer >= 0');
    if (gn.warn_fractions != null && !(Array.isArray(gn.warn_fractions) && gn.warn_fractions.every((x) => typeof x === 'number' && x > 0 && x <= 1))) throw badRequest('generation.warn_fractions must be numbers in (0,1]');
    if (gn.start_frame != null && !['keyframe', 'source_frame', 'previous_last_frame'].includes(gn.start_frame)) throw badRequest('generation.start_frame must be keyframe|source_frame|previous_last_frame');
    if (gn.verify != null && typeof gn.verify !== 'boolean') throw badRequest('generation.verify must be true or false');
    if (gn.models != null) {
      if (typeof gn.models !== 'object' || Array.isArray(gn.models)) throw badRequest('generation.models must map a prompt kind to { model, mode }');
      for (const [k, v] of Object.entries(gn.models)) if (!v || typeof v.model !== 'string' || typeof v.mode !== 'string' || !/^[\w.-]+$/.test(v.model) || !/^[\w.-]+$/.test(v.mode)) throw badRequest(`generation.models.${k} must be { model, mode }`);
    }
    if (gn.download != null) {
      if (gn.download.allow_hosts != null && !(Array.isArray(gn.download.allow_hosts) && gn.download.allow_hosts.every((h) => typeof h === 'string' && /^(\*\.)?[A-Za-z0-9.-]+$/.test(h)))) throw badRequest('generation.download.allow_hosts must be host names (optionally "*.example.com")');
      for (const k of Object.keys(gn.download)) if (!['max_bytes', 'allow_hosts', 'timeout_ms'].includes(k)) throw badRequest(`unknown key "generation.download.${k}"`);
    }
    if (gn.upload != null) for (const k of Object.keys(gn.upload)) if (k !== 'max_bytes') throw badRequest(`unknown key "generation.upload.${k}"`);
  }
  const asc = patch.assemble;
  if (asc) {
    if (asc.fit != null && !['hold', 'trim', 'speed', 'natural'].includes(asc.fit)) throw badRequest('assemble.fit must be hold|trim|speed|natural');
    if (asc.missing != null && !['skip', 'original', 'placeholder'].includes(asc.missing)) throw badRequest('assemble.missing must be skip|original|placeholder');
    if (asc.aspect_fit != null && !['pad', 'crop'].includes(asc.aspect_fit)) throw badRequest('assemble.aspect_fit must be pad|crop');
    if (asc.codec != null && !['libx264', 'libx265'].includes(asc.codec)) throw badRequest('assemble.codec must be libx264|libx265');
    if (asc.transitions != null && !['source', 'cut'].includes(asc.transitions)) throw badRequest('assemble.transitions must be source|cut');
    if (asc.audio?.mode != null && !['original', 'take', 'mix', 'silent'].includes(asc.audio.mode)) throw badRequest('assemble.audio.mode must be original|take|mix|silent');
  }
  const vl = patch.validate;
  if (vl) {
    if (vl.ai != null && !['auto', 'off'].includes(vl.ai)) throw badRequest('validate.ai must be auto|off');
    if (vl.sample_frames != null && !(Number.isInteger(vl.sample_frames) && vl.sample_frames >= 1 && vl.sample_frames <= 8)) throw badRequest('validate.sample_frames must be an integer 1..8');
  }
  const bt = patch.batch;
  if (bt) {
    if (bt.concurrency != null && !(Number.isInteger(bt.concurrency) && bt.concurrency >= 1 && bt.concurrency <= 8)) throw badRequest('batch.concurrency must be an integer 1..8');
    if (bt.mode != null && !['project_per_source'].includes(bt.mode)) throw badRequest('batch.mode must be project_per_source');
  }
  const asm = patch.assembly;
  if (asm) {
    if (asm.fit != null && !['hold', 'trim', 'speed', 'natural'].includes(asm.fit)) throw badRequest('assembly.fit must be hold|trim|speed|natural');
    if (asm.audio != null && !['none', 'takes', 'original'].includes(asm.audio)) throw badRequest('assembly.audio must be none|takes|original');
    if (asm.missing != null && !['skip', 'original', 'placeholder'].includes(asm.missing)) throw badRequest('assembly.missing must be skip|original|placeholder');
  }
  return patch;
}
