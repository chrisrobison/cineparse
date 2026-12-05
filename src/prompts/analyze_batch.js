// Batch variant of analyze_shot: several independent shots in ONE call (used by CLI providers, whose calls carry a large fixed overhead).
// The per-shot rules and enums are exactly those of analyze_shot (same system text); only the framing and the answer envelope differ.
import * as A from './analyze_shot.js';
export const NAME = 'analyze_batch', FILE = 'analyze_batch.js', PROMPT_VERSION = 1;

export const system = `${A.system}

BATCH MODE: the request contains SEVERAL independent shots. Analyse each shot only from its own frames; never carry content from one shot to another.
Return ONE JSON object {"results": [ <analysis object for shot 1>, <analysis object for shot 2>, ... ]} with exactly one entry per shot, in the given order,
each entry using the exact "shot_id" that was given for it. Each entry has the JSON shape described above.`;

/** shots: [{ shotId, frames, durationSec, temporal }]; images are numbered globally 1..N in the order shots and frames are listed */
export function buildPrompt({ shots }) {
  let n = 0;
  const blocks = shots.map(({ shotId, frames, durationSec, temporal }) => {
    const first = n + 1; n += frames.length;
    const lines = frames.map((f, i) => `  image ${first + i}: frame ${i + 1} of ${frames.length}, t=${f.time.toFixed(2)}s (${f.role})`);
    return `=== Shot ${shotId} ===
shot_id: ${shotId}
Shot duration: ${durationSec.toFixed(2)} s. ${frames.length} frame(s), in temporal order:
${lines.join('\n')}
${temporal === 'multi_frame' ? 'Several distinct frames: you may describe camera movement and character actions evident from the change between them (basis "observed" only if the change is clearly visible).'
    : 'Only ONE distinct frame is available for this shot: its camera.movement and every characters[].action MUST be "unknown".'}`;
  });
  return `Analyse the following ${shots.length} shot(s) independently. Images are numbered globally in the order listed.\n\n${blocks.join('\n\n')}\n\nReturn the JSON object {"results": [...]} with one entry per shot.`;
}
