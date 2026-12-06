// Batched, text-only comparison: many candidate pairs per call, answers keyed by pair id (one call instead of one per pair).
export const NAME = 'compare_assets_batch', FILE = 'compare_assets_batch.js', PROMPT_VERSION = 1;
export const system = `You decide, for each numbered pair of catalogue entries from the same video production, whether the two entries refer to the SAME character, location, prop or vehicle.
Be conservative: answer "same" only when the descriptions clearly match; answer "uncertain" when the evidence is insufficient or ambiguous; "different" when they clearly are not the same thing.
Two characters that appear TOGETHER in one shot are different characters. Different rooms of one building are different locations unless the descriptions clearly show the same room from another angle.
Return ONLY JSON: {"results": [{"pair": "<pair id>", "verdict": "same" | "different" | "uncertain", "confidence": 0.0-1.0, "reason": "one sentence"}, ...]} with exactly one entry per pair, using the given pair ids.`;
const show = (x) => `${x.name} (${x.id})\n  description: ${x.description || '(none)'}\n  seen in ${x.shots} shot(s)\n  sample shot descriptions:\n${x.samples.map((s) => `   - ${s}`).join('\n') || '   - (none)'}`;
/** pairs: [{ pid, type, a, b }] (a, b: comparisonPayload) */
export function buildPrompt({ pairs }) {
  return `${pairs.map((p) => `=== Pair ${p.pid} (${p.type}) ===\nEntry A: ${show(p.a)}\n\nEntry B: ${show(p.b)}\n\nAre A and B the same ${p.type}?`).join('\n\n')}\n\nReturn the JSON object {"results": [...]} with one entry per pair (${pairs.map((p) => p.pid).join(', ')}).`;
}
export const jsonSchema = { name: 'asset_comparison_batch', schema: { type: 'object', properties: { results: { type: 'array', items: { type: 'object', properties: { pair: { type: 'string' }, verdict: { type: 'string', enum: ['same', 'different', 'uncertain'] }, confidence: { type: 'number' }, reason: { type: 'string' } }, required: ['pair', 'verdict', 'confidence', 'reason'] } } }, required: ['results'] } };
