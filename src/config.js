import { deepMerge, hashObject } from './util/stable.js';
import { badRequest } from './util/errors.js';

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
  },
  assets: {
    llm: 'auto',            // 'auto' = use text_generation when selected | 'off'
    propose_threshold: 0.6, // merge proposal when combined similarity >= this
    llm_band: 0.45,         // pairs scoring in [llm_band, 1] are sent to the LLM when available
    llm_max_pairs: 40,
    min_confidence: 0.2,    // ignore mentions below this analysis confidence
    text_embedding_weight: 0.5,
  },
  locations: { llm: 'auto', min_relations: 2, min_elements: 3 },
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
  },
  transcribe: {
    chunk_seconds: 600, overlap_seconds: 5, language: null, prompt: null, temperature: 0,
    granularities: ['segment', 'word'], max_upload_mib: 24, concurrency: 2,
  },
};

/** keys that never influence cache validity */
const NON_HASH = { frames: ['concurrency'], pipeline: ['concurrency', 'retries'], analyze: ['concurrency', 'expected_output_tokens'], transcribe: ['concurrency'], ai: ['limits'] };

export function configFor(settings, section, overrides) {
  const base = deepMerge(DEFAULT_CONFIG[section] ?? {}, settings?.[section]);
  return overrides ? deepMerge(base, overrides) : base;
}
export function configHash(section, cfg) {
  const c = { ...cfg };
  for (const k of NON_HASH[section] || []) delete c[k];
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
  return patch;
}
