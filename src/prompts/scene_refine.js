export const NAME = 'scene_refine', FILE = 'scene_refine.js', PROMPT_VERSION = 1;
export const system = `You help segment a video into narrative scenes (a continuous action in one time and place; intercutting between two places can still be one scene).
Return ONLY JSON, in the shape requested by the task.`;
export function buildBoundaryPrompt({ before, after, reasons }) {
  const show = (s) => s.map((x) => `- ${x.shot_id}: ${x.description || '(no description)'} [location: ${x.location || '?'}; characters: ${x.characters.join(', ') || '?'}${x.dialogue ? `; dialogue: "${x.dialogue}"` : ''}]`).join('\n');
  return `Shots just BEFORE the candidate boundary:\n${show(before)}\n\nShots just AFTER:\n${show(after)}\n\nAutomatic cues: ${reasons.map((r) => `${r.signal}=${r.evidence.toFixed(2)}`).join(', ')}\n\nDo the shots after the boundary belong to the SAME scene as the ones before?\nReturn {"same_scene": true|false, "confidence": 0.0-1.0, "reason": "one sentence"}.`;
}
export function buildSummaryPrompt({ scene }) {
  return `Scene shots in order:\n${scene.shots.map((x) => `- ${x.shot_id}: ${x.description || '(no description)'}${x.dialogue ? ` Dialogue: "${x.dialogue}"` : ''}`).join('\n')}\nLocation: ${scene.location || 'unknown'}. Characters: ${scene.characters.join(', ') || 'unknown'}.\nReturn {"title": "3-6 words", "summary": "1-3 sentences using only the information above"}.`;
}
export const boundarySchema = { name: 'scene_boundary', schema: { type: 'object', properties: { same_scene: { type: 'boolean' }, confidence: { type: 'number' }, reason: { type: 'string' } }, required: ['same_scene', 'confidence'] } };
export const summarySchema = { name: 'scene_summary', schema: { type: 'object', properties: { title: { type: 'string' }, summary: { type: 'string' } }, required: ['title', 'summary'] } };
