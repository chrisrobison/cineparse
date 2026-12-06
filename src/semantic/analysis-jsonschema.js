// JSON Schema for shot analyses handed to providers with a native structured-output flag (the CLI providers).
// Derived from the same constants the hand-written validator uses (ENUMS, BASIS, REQUIRED_TOP), so they cannot drift:
// test/cli-providers.test.js asserts the agreement. The validator still runs on every answer; this schema only steers the model.
import { ENUMS, BASIS, REQUIRED_TOP } from './analysis-schema.js';

const leaf = (enumKey) => ({
  type: 'object',
  properties: { value: enumKey ? { type: 'string', enum: [...ENUMS[enumKey]] } : { type: 'string' }, basis: { type: 'string', enum: [...BASIS] } },
  required: ['value', 'basis'],
});
const list = () => ({ type: 'array', items: leaf(null) });

export function shotAnalysisSchema() {
  return {
    type: 'object',
    properties: {
      shot_id: { type: 'string' },
      description: leaf(null),
      location: {
        type: 'object',
        properties: {
          label: leaf(null), interior_exterior: leaf('interior_exterior'), view_direction: leaf(null),
          architecture: list(), furniture: list(), entrances_exits: list(),
          spatial_relations: { type: 'array', items: { type: 'object', properties: { subject: { type: 'string' }, relation: { type: 'string', enum: [...ENUMS.relation] }, object: { type: 'string' }, basis: { type: 'string', enum: [...BASIS] } }, required: ['subject', 'relation', 'object', 'basis'] } },
        },
        required: ['label'],
      },
      characters: { type: 'array', items: { type: 'object', properties: { label: leaf(null), entity_kind: { type: 'string', enum: [...ENUMS.entity_kind] }, position: leaf(null), expression: leaf(null), action: leaf(null), wardrobe: leaf(null) }, required: ['label'] } },
      camera: { type: 'object', properties: { framing: leaf('framing'), angle: leaf('angle'), movement: leaf('movement'), lens_category: leaf('lens_category') }, required: ['framing', 'angle', 'movement'] },
      lighting: { type: 'object', properties: { type: leaf('lighting_type'), quality: leaf('lighting_quality'), direction: leaf('lighting_direction') }, required: ['type'] },
      time_of_day: leaf('time_of_day'),
      props: list(), vehicles: list(), foreground: leaf(null), background: leaf(null), visual_effects: list(),
      confidence: { type: 'number' },
    },
    required: [...REQUIRED_TOP],
  };
}

/** batch answer: one analysis per shot, keyed by shot_id (required inside every entry) */
export function batchAnalysisSchema() {
  const item = shotAnalysisSchema();
  item.required = ['shot_id', ...item.required];
  return { type: 'object', properties: { results: { type: 'array', items: item } }, required: ['results'] };
}

export const SHOT_SCHEMA = { name: 'shot_analysis', schema: shotAnalysisSchema() };
export const BATCH_SCHEMA = { name: 'shot_analysis_batch', schema: batchAnalysisSchema() };
