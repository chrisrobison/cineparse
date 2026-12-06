// Batched reinterpretation of canonical assets (characters, locations, props...) into a visual style. Several assets per call, answers keyed by asset id.
export const NAME = 'adapt_batch', FILE = 'adapt_batch.js', PROMPT_VERSION = 1;
export const system = `You adapt descriptions of recurring story elements (characters, locations, props) from their source medium into a target visual style, for use in image and video generation prompts.
Rules: use ONLY facts in the source description; do not invent details. Keep distinguishing features that make the element recognisable. Translate the look into the target style (what the real-world or in-style equivalent looks like), concretely and visually.
"locked" attributes are canon: copy every locked value into your text EXACTLY as written (verbatim, same wording), never altering or omitting any.
Always mention the element by its given name. 2-4 sentences each, plain prose, no markdown.
Return ONLY JSON: {"results": [{"id": "<asset id>", "text": "..."}, ...]} with one entry per asset, using the given ids.`;
/** items: [{ id, name, type, source, locked: [{label,value}] }] */
export function buildPrompt({ style, items }) {
  const head = `Target style: ${style.name}\n${style.rendered}\n`;
  return `${head}\n${items.map((x) => `=== ${x.type} ${x.id}: ${x.name} ===\nSource description: ${x.source || '(none; use only the name)'}\nLocked attributes (copy verbatim): ${x.locked.length ? x.locked.map((l) => `${l.label}: ${l.value}`).join(' | ') : '(none)'}`).join('\n\n')}\n\nReturn {"results": [...]} with one entry per asset (${items.map((x) => x.id).join(', ')}).`;
}
export const jsonSchema = { name: 'adaptations', schema: { type: 'object', properties: { results: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'] } } }, required: ['results'] } };
