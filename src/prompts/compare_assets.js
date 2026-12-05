export const NAME = 'compare_assets', FILE = 'compare_assets.js', PROMPT_VERSION = 1;
export const system = `You decide whether two catalogue entries from the same video production refer to the SAME character, location, prop or vehicle.
Be conservative: answer "same" only when the descriptions clearly match; answer "uncertain" when evidence is insufficient or ambiguous.
Return ONLY JSON: {"verdict": "same" | "different" | "uncertain", "confidence": 0.0-1.0, "reason": "one sentence"}.`;
export function buildPrompt({ type, a, b }) {
  const show = (x) => `${x.name} (${x.id})\n  description: ${x.description || '(none)'}\n  seen in ${x.shots} shot(s)\n  sample shot descriptions:\n${x.samples.map((s) => `   - ${s}`).join('\n') || '   - (none)'}`;
  return `Type: ${type}\n\nEntry A: ${show(a)}\n\nEntry B: ${show(b)}\n\nAre A and B the same ${type}?`;
}
export const jsonSchema = { name: 'asset_comparison', schema: { type: 'object', properties: { verdict: { type: 'string', enum: ['same', 'different', 'uncertain'] }, confidence: { type: 'number' }, reason: { type: 'string' } }, required: ['verdict', 'confidence', 'reason'] } };
