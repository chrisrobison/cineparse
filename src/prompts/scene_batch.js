// Batched scene prompts: several ambiguous boundaries, or several scene summaries, per call (answers keyed by id).
export const NAME = 'scene_batch', FILE = 'scene_batch.js', PROMPT_VERSION = 1;
export const system = `You help segment a video into narrative scenes (a continuous action in one time and place; intercutting between two places can still be one scene).
You are given several independent tasks in one request; answer every task by its id.
Return ONLY JSON, in the shape requested by the task.`;
const brief = (s) => `- ${s.shot_id}: ${s.description || '(no description)'} [location: ${s.location || '?'}; characters: ${s.characters.join(', ') || '?'}${s.dialogue ? `; dialogue: "${s.dialogue}"` : ''}]`;
/** items: [{ id, before:[brief], after:[brief], reasons:[{signal,evidence}] }] */
export function buildBoundariesPrompt({ items }) {
  return `BOUNDARY CANDIDATES (${items.length}). For each, decide whether the shots AFTER the candidate boundary belong to the SAME scene as the shots BEFORE it.\n\n${items.map((it) => `=== Boundary ${it.id} ===\nShots just BEFORE:\n${it.before.map(brief).join('\n')}\nShots just AFTER:\n${it.after.map(brief).join('\n')}\nAutomatic cues: ${it.reasons.map((r) => `${r.signal}=${r.evidence.toFixed(2)}`).join(', ')}`).join('\n\n')}\n\nReturn {"results": [{"id": "<boundary id>", "same_scene": true|false, "confidence": 0.0-1.0, "reason": "one sentence"}, ...]} with one entry per boundary (${items.map((i) => i.id).join(', ')}).`;
}
/** items: [{ id, shots:[{shot_id,description,dialogue}], location, characters:[name] }] */
export function buildSummariesPrompt({ items }) {
  return `SCENES TO SUMMARISE (${items.length}).\n\n${items.map((sc) => `=== Scene ${sc.id} ===\n${sc.shots.map((x) => `- ${x.shot_id}: ${x.description || '(no description)'}${x.dialogue ? ` Dialogue: "${x.dialogue}"` : ''}`).join('\n')}\nLocation: ${sc.location || 'unknown'}. Characters: ${sc.characters.join(', ') || 'unknown'}.`).join('\n\n')}\n\nReturn {"results": [{"id": "<scene id>", "title": "3-6 words", "summary": "1-3 sentences using only the information given for that scene"}, ...]} with one entry per scene (${items.map((i) => i.id).join(', ')}).`;
}
export const boundariesSchema = { name: 'scene_boundaries_batch', schema: { type: 'object', properties: { results: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, same_scene: { type: 'boolean' }, confidence: { type: 'number' }, reason: { type: 'string' } }, required: ['id', 'same_scene', 'confidence', 'reason'] } } }, required: ['results'] } };
export const summariesSchema = { name: 'scene_summaries_batch', schema: { type: 'object', properties: { results: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' } }, required: ['id', 'title', 'summary'] } } }, required: ['results'] } };
