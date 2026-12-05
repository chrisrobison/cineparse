export const NAME = 'location_description', FILE = 'location_description.js', PROMPT_VERSION = 1;
export const system = `You write a consolidated description of ONE location from structured observations gathered across many shots.
Use ONLY the facts provided; do not add details. Mention uncertainty when facts are only inferred. 3-6 sentences.
Return ONLY JSON: {"description": "..."}.`;
export function buildPrompt({ name, profile }) {
  return `Location: ${name}\nStructured observations (JSON):\n${JSON.stringify(profile).slice(0, 8000)}\n\nWrite the consolidated description.`;
}
export const jsonSchema = { name: 'location_description', schema: { type: 'object', properties: { description: { type: 'string' } }, required: ['description'] } };
