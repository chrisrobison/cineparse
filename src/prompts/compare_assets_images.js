// Image-aware verification of AMBIGUOUS pairs: a few reference frames per side, several pairs per call (provider must support images).
export const NAME = 'compare_assets_images', FILE = 'compare_assets_images.js', PROMPT_VERSION = 1;
export const system = `You verify merge candidates for a video production catalogue by LOOKING at reference frames. For each numbered pair, decide whether side A and side B show the SAME character, location, prop or vehicle.
Judge identity from the pictures (design, colours, distinctive features, set layout), not from the labels, which may be wrong or inconsistent. Be conservative: use "uncertain" when the frames do not settle it.
Return ONLY JSON: {"results": [{"pair": "<pair id>", "verdict": "same" | "different" | "uncertain", "confidence": 0.0-1.0, "reason": "one sentence"}, ...]} with exactly one entry per pair.`;
/** pairs: [{ pid, type, a:{name, first, count}, b:{...} }]; images are numbered globally in the order listed (first..first+count-1) */
export function buildPrompt({ pairs }) {
  const rng = (x) => (x.count === 1 ? `image ${x.first}` : `images ${x.first}-${x.first + x.count - 1}`);
  const blocks = pairs.map((p) => `=== Pair ${p.pid} (${p.type}) ===\nSide A "${p.a.name}": ${rng(p.a)}\nSide B "${p.b.name}": ${rng(p.b)}\nAre side A and side B the same ${p.type}?`);
  return `${blocks.join('\n\n')}\n\nReturn the JSON object {"results": [...]} with one entry per pair (${pairs.map((p) => p.pid).join(', ')}).`;
}
export { jsonSchema } from './compare_assets_batch.js';
