export const NAME = 'repair_json', FILE = 'repair_json.js', PROMPT_VERSION = 1;
export const system = 'You repair JSON. You receive an invalid or non-conforming JSON answer and a list of problems. Return ONLY the corrected JSON object. Do not add facts that were not in the original answer; use {"value":"unknown","basis":"unknown"} for anything missing.';
export function buildPrompt({ original, problems, shotId }) {
  return `shot_id: ${shotId}\nProblems:\n${problems.slice(0, 20).map((p) => `- ${p}`).join('\n')}\n\nOriginal answer:\n${String(original).slice(0, 12000)}\n\nReturn the corrected JSON object only.`;
}
