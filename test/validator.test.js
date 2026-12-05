import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAnalysis, enforceTemporal, normEnum, ENUMS } from '../src/semantic/analysis-schema.js';
import { extractJson } from '../src/providers/json.js';

const tag = (value, basis = 'observed') => ({ value, basis });
const good = () => ({
  shot_id: 'shot_0001', description: tag('A kitchen'), location: { label: tag('Kitchen', 'inferred'), interior_exterior: tag('interior'), view_direction: tag('unknown', 'unknown'), architecture: [], furniture: [], entrances_exits: [], spatial_relations: [] },
  characters: [{ label: tag('Fry', 'inferred'), position: tag('left'), expression: tag('neutral'), action: tag('walking'), wardrobe: tag('jacket') }],
  camera: { framing: tag('medium'), angle: tag('eye_level'), movement: tag('pan'), lens_category: tag('normal') }, lighting: { type: tag('artificial'), quality: tag('soft'), direction: tag('front') },
  time_of_day: tag('day'), props: [], vehicles: [], foreground: tag('unknown', 'unknown'), background: tag('wall'), visual_effects: [], confidence: 0.8,
});

test('valid document passes and every field is tagged', () => {
  const v = validateAnalysis(good(), { shotId: 'shot_0001' });
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.deepEqual(Object.keys(v.value.camera.framing).sort(), ['basis', 'value']);
  assert.ok(['observed', 'inferred', 'unknown'].includes(v.value.time_of_day.basis));
});
test('enum normalisation: synonyms map, hallucinated values are rejected or become unknown, never stored as-is', () => {
  assert.equal(normEnum('framing', 'Close-Up').value, 'close_up');
  assert.equal(normEnum('time_of_day', 'sunset').value, 'dusk');
  assert.equal(normEnum('framing', 'teleportation').hallucinated, true);
  const d = good(); d.camera.framing = tag('super duper wide'); d.time_of_day = tag('teatime');
  const v = validateAnalysis(d, { shotId: 'shot_0001' });
  const stored = v.ok ? v.value : null;
  if (stored) { assert.equal(stored.camera.framing.value, 'unknown'); assert.equal(stored.time_of_day.value, 'unknown'); assert.ok(v.warnings.length >= 2); }
  else assert.ok(v.errors.length >= 1);
  for (const e of ENUMS.framing) assert.ok(typeof e === 'string');
});
test('malformed / partial / wrong-type inputs fail validation with errors, never throw', () => {
  for (const bad of [null, 'text', [], 42, {}, { shot_id: 'x' }, { ...good(), characters: 'Fry' }, { ...good(), camera: null }, { ...good(), confidence: 'high' }]) {
    const v = validateAnalysis(bad, { shotId: 'shot_0001' });
    assert.equal(v.ok, false, JSON.stringify(bad)?.slice(0, 60)); assert.ok(v.errors.length > 0); assert.equal(v.value ?? null, null);
  }
});
test('untagged leaf (plain string) is rejected or coerced to a tagged value with basis', () => {
  const d = good(); d.description = 'plain string';
  const v = validateAnalysis(d, { shotId: 'shot_0001' });
  if (v.ok) assert.ok(['observed', 'inferred', 'unknown'].includes(v.value.description.basis)); else assert.ok(v.errors.length);
});
test('a single still cannot assert camera movement or character action', () => {
  const v = validateAnalysis(good(), { shotId: 'shot_0001' });
  const t = enforceTemporal(v.value, 'single_frame');
  assert.equal(t.value.camera.movement.value, 'unknown'); assert.equal(t.value.camera.movement.basis, 'unknown');
  assert.equal(t.value.characters[0].action.value, 'unknown');
  assert.ok(t.warnings.length >= 2);
  const m = enforceTemporal(v.value, 'multi_frame');
  assert.equal(m.value.camera.movement.value, 'pan');
  const s = enforceTemporal(v.value, 'static_by_hash');
  assert.equal(s.value.camera.movement.value, 'static');
});
test('extractJson tolerates fences and prose, rejects garbage', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```').value, { a: 1 });
  assert.deepEqual(extractJson('Sure! Here it is: {"a":{"b":[1,2]}} hope that helps').value, { a: { b: [1, 2] } });
  assert.ok(extractJson('no json here').error);
  assert.match(extractJson('{"a": 1,').error, /truncated/);
});
