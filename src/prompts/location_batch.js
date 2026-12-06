// Batched location descriptions: several locations per call, answers keyed by asset id.
export const NAME = 'location_batch', FILE = 'location_batch.js', PROMPT_VERSION = 1;
export const system = `You write consolidated location descriptions (one per location) from structured observations gathered across many shots.
Use ONLY the facts provided for each location; do not add details and never mix facts between locations. Mention uncertainty when facts are only inferred. 3-6 sentences each.
Return ONLY JSON: {"results": [{"id": "<location id>", "description": "..."}, ...]} with one entry per location, using the given ids.`;
/** items: [{ id, name, profile }] */
export function buildPrompt({ items }) {
  return `${items.map((x) => `=== Location ${x.id}: ${x.name} ===\nStructured observations (JSON):\n${JSON.stringify(x.profile).slice(0, 4000)}`).join('\n\n')}\n\nWrite the consolidated descriptions; return {"results": [...]} with one entry per location (${items.map((x) => x.id).join(', ')}).`;
}
export const jsonSchema = { name: 'location_descriptions', schema: { type: 'object', properties: { results: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, description: { type: 'string' } }, required: ['id', 'description'] } } }, required: ['results'] } };
