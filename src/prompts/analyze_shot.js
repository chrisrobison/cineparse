import { ENUMS } from '../semantic/analysis-schema.js';
export const NAME = 'analyze_shot', FILE = 'analyze_shot.js', PROMPT_VERSION = 2;

const e = (k) => ENUMS[k].join(' | ');
export const system = `You are a film production analyst. You describe what is VISIBLE in still frames sampled from one shot of a video.
Return ONLY one JSON object, no prose, no markdown.

Every leaf field is an object {"value": ..., "basis": "observed" | "inferred" | "unknown"}:
- "observed": directly visible in the frames.
- "inferred": a reasonable conclusion not directly visible (e.g. a character's name from context, a time of day from lighting).
- "unknown": cannot be determined. Use {"value":"unknown","basis":"unknown"}. Prefer unknown over guessing.
Do not invent details. Do not assert anything about motion from a single frame.

Allowed enum values (use exactly these strings):
- camera.framing: ${e('framing')}
- camera.angle: ${e('angle')}
- camera.movement: ${e('movement')}   (movement/action need several frames showing change over time; with ONE frame use unknown)
- camera.lens_category: ${e('lens_category')}
- lighting.type: ${e('lighting_type')}
- lighting.quality: ${e('lighting_quality')}
- lighting.direction: ${e('lighting_direction')}
- time_of_day: ${e('time_of_day')}
- location.interior_exterior: ${e('interior_exterior')}
- spatial_relations[].relation: ${e('relation')}

JSON shape:
{
 "shot_id": "<given>",
 "description": {"value": "one or two sentences", "basis": "observed"},
 "location": {"label": {"value": "short place name, e.g. 'delivery company office'", "basis": "inferred"},
   "interior_exterior": {...}, "view_direction": {"value": "what the camera faces, e.g. 'toward the front door'", "basis": ...},
   "architecture": [{"value": "glass entrance door", "basis": "observed"}], "furniture": [...], "entrances_exits": [...],
   "spatial_relations": [{"subject": "desk", "relation": "left_of", "object": "door", "basis": "observed"}]},
 "characters": [{"label": {"value": "short label or name", "basis": ...}, "entity_kind": "named" | "recurring" | "extra" | "crowd", "position": {...}, "expression": {...}, "action": {...}, "wardrobe": {...}}],
 "camera": {"framing": {...}, "angle": {...}, "movement": {...}, "lens_category": {...}},
 "lighting": {"type": {...}, "quality": {...}, "direction": {...}},
 "time_of_day": {...},
 "props": [{"value": "...", "basis": ...}], "vehicles": [...], "foreground": {...}, "background": {...}, "visual_effects": [...],
 "confidence": 0.0-1.0
}
Use the same label for the same character or place whenever it is clearly the same. If a character has a known name that is visible
on screen (caption, name tag) or spoken, use it with basis "inferred"; otherwise use a short visual label like "man in red jacket".
entity_kind: "named" = an identified main/named character; "recurring" = an unnamed character who is likely to come back; "extra" = a single
unnamed background person; "crowd" = an unnamed GROUP (list the group ONCE with a label like "crowd of pedestrians", never one entry per person).
When a CONTINUITY CONTEXT is given, reuse an existing label (exactly as written) if the entity is the same; create a new label only if the entity is genuinely
new. Use "crowd" for unnamed groups instead of inventing individual characters.
Only list spatial_relations you can actually see; leave the array empty otherwise. Empty arrays are fine.`;

export function buildPrompt({ shotId, frames, durationSec, temporal, continuity = null }) {
  const lines = frames.map((f, i) => `Frame ${i + 1} of ${frames.length}: t=${f.time.toFixed(2)}s (${f.role})`);
  const refN = continuity?.refs?.length ?? 0;
  const ctx = continuity?.text ? `${continuity.text}\n${refN ? `The LAST ${refN} attached image(s) (after the ${frames.length} frame(s) of this shot) are reference images (${continuity.refs.map((r, i) => `image ${frames.length + i + 1} = ${r.label}`).join('; ')}), NOT frames of this shot.\n` : ''}\n` : '';
  return `${ctx}shot_id: ${shotId}
Shot duration: ${durationSec.toFixed(2)} s. ${frames.length} frame(s) follow, in temporal order:
${lines.join('\n')}
${temporal === 'multi_frame' ? 'Several distinct frames are provided; you may describe camera movement and character actions that are evident from the change between them (basis "observed" only if the change is clearly visible).'
    : 'Only ONE distinct frame is available for this shot: camera.movement and every characters[].action MUST be "unknown".'}
Analyse the shot and return the JSON object.`;
}

/** JSON schema handed to providers that support structured output (non-strict; validation is done locally) */
const tagged = { type: 'object', properties: { value: { type: 'string' }, basis: { type: 'string', enum: ['observed', 'inferred', 'unknown'] } }, required: ['value', 'basis'] };
const taggedList = { type: 'array', items: tagged };
export const jsonSchema = {
  name: 'shot_analysis',
  schema: {
    type: 'object',
    properties: {
      shot_id: { type: 'string' }, description: tagged,
      location: { type: 'object', properties: { label: tagged, interior_exterior: tagged, view_direction: tagged, architecture: taggedList, furniture: taggedList, entrances_exits: taggedList,
        spatial_relations: { type: 'array', items: { type: 'object', properties: { subject: { type: 'string' }, relation: { type: 'string' }, object: { type: 'string' }, basis: { type: 'string' } } } } }, required: ['label'] },
      characters: { type: 'array', items: { type: 'object', properties: { label: tagged, entity_kind: { type: 'string', enum: ['named', 'recurring', 'extra', 'crowd'] }, position: tagged, expression: tagged, action: tagged, wardrobe: tagged }, required: ['label'] } },
      camera: { type: 'object', properties: { framing: tagged, angle: tagged, movement: tagged, lens_category: tagged } },
      lighting: { type: 'object', properties: { type: tagged, quality: tagged, direction: tagged } },
      time_of_day: tagged, props: taggedList, vehicles: taggedList, foreground: tagged, background: tagged, visual_effects: taggedList, confidence: { type: 'number' },
    },
    required: ['description', 'location', 'characters', 'camera', 'lighting', 'time_of_day'],
  },
};
