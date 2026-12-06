// Capability catalogue. `implemented` says whether this build can actually run the capability through the
// openai-compatible adapter; the rest are interface definitions only.
export const CAPABILITIES = {
  image_analysis: { phase: 2, implemented: true, description: 'Describe/analyse one or more still frames (chat/completions with image inputs).' },
  video_analysis: { phase: 2, implemented: false, description: 'Native video input. Interface only: the OpenAI-compatible API has no standard video input, so temporal analysis sends ordered frames through image_analysis instead.' },
  text_generation: { phase: 2, implemented: true, description: 'Structured text generation (asset comparison, location descriptions, scene summaries).' },
  text_embedding: { phase: 2, implemented: true, description: 'Text embeddings (/embeddings) for label/description similarity.' },
  image_embedding: { phase: 2, implemented: true, description: 'Image embeddings from a configurable CLIP-style endpoint. Without one, the deterministic "local-visual-features" vector is used.' },
  speech_transcription: { phase: 2, implemented: true, description: 'Speech to text with segment/word timestamps (/audio/transcriptions, verbose_json).' },
  speaker_diarization: { phase: 2, implemented: 'passthrough', description: 'No separate API: speaker labels are used only when a transcription response genuinely contains them (segment.speaker). Otherwise speakers are labelled "unknown".' },
  image_generation: { phase: 4, implemented: 'openart', description: 'Image generation through the OpenArt connector (claude CLI shim). Not selectable like an analysis provider: spend goes through generate estimate -> confirm.' },
  video_generation: { phase: 4, implemented: 'openart', description: 'Video generation through the OpenArt connector (claude CLI shim). Not selectable like an analysis provider: spend goes through generate estimate -> confirm.' },
};
export const CAPABILITY_NAMES = Object.keys(CAPABILITIES);
/** capabilities a provider record may declare */
export const DECLARABLE = CAPABILITY_NAMES.filter((c) => CAPABILITIES[c].implemented);
/** capabilities an openai-compatible record may declare (generation belongs to the "openart" type only) */
export const OPENAI_DECLARABLE = DECLARABLE.filter((c) => CAPABILITIES[c].implemented !== 'openart');
/** capabilities that can be selected for a project (diarization is a response feature, not a call) */
export const SELECTABLE = CAPABILITY_NAMES.filter((c) => CAPABILITIES[c].implemented === true);

/**
 * Interface every adapter type implements (all optional except testConnection/supports):
 *   supports(capability) -> bool
 *   testConnection({signal}) -> { ok, status, latency_ms, message, models? }
 *   analyzeImages({model, system, prompt, images:[{buffer,mime,detail?}], jsonSchema?, temperature?, maxTokens?, signal})
 *   generateText({model, system, prompt, jsonSchema?, temperature?, maxTokens?, signal})
 *   embedTexts({model, input:[string], signal}) / embedImages({model, images:[{buffer,mime}], signal})
 *   transcribe({model, file:{path|buffer,name,mime}, language?, prompt?, temperature?, granularities?, signal})
 *   analyzeVideo / generateImage / generateVideo : NOT implemented (throw NOT_IMPLEMENTED); declared for Phase 2/4.
 * All return { ..., usage:{input_tokens, output_tokens}|null, raw, attempts }.
 */
export const NOT_IMPLEMENTED = (cap, phase = 4) => Object.assign(new Error(`${cap} is not implemented (Phase ${phase} interface only)`), { code: 'NOT_IMPLEMENTED', status: 501 });
