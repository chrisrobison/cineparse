// Batched polishing of deterministic generation prompts: fluent rewrite that keeps every fact. Several prompts per call, answers keyed by prompt id.
export const NAME = 'polish_batch', FILE = 'polish_batch.js', PROMPT_VERSION = 1;
export const system = `You rewrite prompts for image/video generators into fluent, well-ordered text without changing their meaning.
Rules: keep EVERY fact; add nothing new (no new objects, people, colours, actions, camera moves). Required literals must appear EXACTLY as written, and every required name must appear. Do not exceed the stated character limit. Plain text, no markdown, no lists.
Return ONLY JSON: {"results": [{"id": "<prompt id>", "text": "..."}, ...]} with one entry per prompt, using the given ids.`;
/** items: [{ id, kind, limit, text, literals: [], names: [] }] */
export function buildPrompt({ items }) {
  return `${items.map((x) => `=== Prompt ${x.id} (${x.kind}; at most ${x.limit} characters) ===\nOriginal:\n${x.text}\nRequired literals (verbatim): ${x.literals.length ? x.literals.map((l) => JSON.stringify(l)).join(' | ') : '(none)'}\nRequired names: ${x.names.length ? x.names.join(', ') : '(none)'}`).join('\n\n')}\n\nReturn {"results": [...]} with one entry per prompt (${items.map((x) => x.id).join(', ')}).`;
}
export const jsonSchema = { name: 'polished_prompts', schema: { type: 'object', properties: { results: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'] } } }, required: ['results'] } };
