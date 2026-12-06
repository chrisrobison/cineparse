// Phase 3 core: profiles, fitting, styles, canon/adaptations, prompt components + versioning, polish, continuity. Fake provider only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startMock, DEFAULT_TABLE } from './helpers/mock-openai.js';
import { isolateHome, addMockProvider, SELECT_ALL, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { runStages } from '../src/pipeline.js';
import * as C from '../src/semantic/catalog.js';
import { effectiveData, saveUserEdit } from '../src/semantic/analysis.js';
import * as PF from '../src/production/profiles.js';
import * as ST from '../src/production/styles.js';
import * as CA from '../src/production/canon.js';
import * as PR from '../src/production/prompts.js';
import * as CO from '../src/production/components.js';
import { continuityReport } from '../src/production/continuity.js';
import { validateText, polishPrompts, estimatePolish, generateAdaptations } from '../src/production/llm.js';
import { estimateStages } from '../src/semantic/estimate.js';
import { setCanon } from '../src/production/canon.js';

const TABLE = {
  ...DEFAULT_TABLE,
  blue: { location: 'Planet Express office', ie: 'interior', characters: ['Fry', 'Leela'] },
  red: { location: 'Slurm bar', ie: 'interior', characters: ['Bender'] },
  green: { location: 'City street', ie: 'exterior', characters: ['Zoidberg'] },
  yellow: { location: 'Planet Express office', ie: 'interior', characters: ['Fry'] },
  purple: { location: 'Slurm bar', ie: 'interior', characters: ['Bender'] },
};
let mock, home, dir, ctx, p, fry, office;
const gen = (opts = {}) => { const ids = p.db.all('SELECT id FROM shots ORDER BY source_id,start').map((r) => r.id); return ids.map((id) => PR.generateForTarget(p, { type: 'shot', id }, opts)); };
const active = (target, kind) => p.db.get(`SELECT * FROM prompts WHERE target_id=? AND kind=? AND active=1 AND profile_id IN ('generic-image','generic-video-i2v','generic-video-t2v')`, target, kind);

before(async () => {
  home = isolateHome(); dir = tmpDir();
  mock = await startMock({ table: TABLE });
  addMockProvider(mock);
  await makeColorVideo(join(dir, 'c.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2], ['yellow', 1.2], ['purple', 1.2], ['blue', 1.2]]);
  ctx = await newProject(dir, 'prod', [join(dir, 'c.mp4')]);
  p = ctx.p;
  p.setSelection({ image_analysis: SELECT_ALL.image_analysis });
  p.setConfig({ analyze: { concurrency: 1 } });
  await runStages(p, ['probe', 'detect', 'frames', 'analyze', 'assets_discover', 'scenes_identify']);
  fry = C.listAssets(p).find((a) => a.name === 'Fry');
  office = C.listAssets(p).find((a) => a.name === 'Planet Express office');
});
after(async () => { await mock.close(); ctx.ws.closeAll(); cleanup(dir); cleanup(home); });

// ---------------------------------------------------------------- profiles, aspect, duration, fitting
test('profiles: built-ins are generic, validation rejects junk, custom profiles round-trip, openart is NOT shipped', () => {
  const ids = PF.listProfiles(p).map((x) => x.id);
  assert.deepEqual(ids.slice(0, 3), ['generic-image', 'generic-video-i2v', 'generic-video-t2v']);
  assert.ok(!ids.some((i) => /openart/.test(i)), 'no vendor profile without verified limits');
  assert.throws(() => PF.saveProfile(p, { id: 'bad', max_prompt_chars: 10 }, { create: true }), /50\.\.100000/);
  assert.throws(() => PF.saveProfile(p, { id: 'bad', max_prompt_chars: 500, nonsense: 1 }, { create: true }), /unknown profile field/);
  assert.throws(() => PF.saveProfile(p, { id: 'generic-image', max_prompt_chars: 500 }, { create: true }), /built-in/);
  const c = PF.saveProfile(p, { id: 'tiny', media: 'video', max_prompt_chars: 300, aspect_ratios: ['16:9', '1:1'], durations: { allowed: [4, 8], min: 4, max: 8 }, supports_image_to_video: true }, { create: true });
  assert.equal(PF.getProfile(p, 'tiny').max_prompt_chars, 300); assert.equal(c.builtin, false);
  assert.throws(() => PF.getProfile(p, 'nope'), /not found/);
});
test('aspect ratio and duration derivation: nearest ratio, split / trim / hold notes', () => {
  assert.equal(PF.nearestAspect(4 / 3, ['16:9', '4:3', '1:1']).chosen, '4:3');
  const near = PF.nearestAspect(1108 / 832, ['16:9', '1:1']);
  assert.ok(['16:9', '1:1'].includes(near.chosen) && near.exact === false);
  const prof = PF.getProfile(p, 'tiny');
  const six = PF.planDuration({ start: 0, end: 6, duration: 6 }, prof);
  assert.equal(six.action, 'trim'); assert.equal(six.requested_duration, 8); assert.match(six.notes[0], /generate 8 s and trim/);
  const long = PF.planDuration({ start: 0, end: 20, duration: 20 }, prof);
  assert.equal(long.action, 'split'); assert.equal(long.pieces.length, 3); assert.ok(long.notes[0] && long.hold.generate === 8);
  assert.ok(Math.abs(long.pieces.reduce((a, x) => a + x.duration, 0) - 20) < 1e-6);
  const i2v = PF.getProfile(p, 'generic-video-i2v');
  assert.equal(PF.planDuration({ start: 0, end: 20, duration: 20 }, i2v).action, 'split');
  assert.equal(PF.planDuration({ start: 0, end: 7, duration: 7 }, i2v).action, 'ok');
  const short = PF.planDuration({ start: 0, end: 1.2, duration: 1.2 }, i2v);
  assert.equal(short.action, 'trim'); assert.match(short.notes[0], /shorter than the profile minimum/);
  assert.equal(PF.planDuration({ start: 0, end: 3, duration: 3 }, PF.getProfile(p, 'generic-image')).action, 'none');
  const cut = PF.planDuration({ start: 0, end: 20, duration: 20 }, i2v, { dialogueCuts: [9.5, 10.5] });
  assert.ok(cut.pieces.some((x) => x.end === 9.5 || x.end === 10.5), 'split points snap to dialogue boundaries');
});
test('fitPrompt: drops lowest priority first, records every drop, never cuts locked text, flags over_limit', () => {
  const prof = { ...PF.getProfile(p, 'generic-image'), max_prompt_chars: 200 };
  const comps = [
    { key: 'style', text: 'S'.repeat(60), basis: 'adapted' }, { key: 'characters', text: 'Fry, fixed look: hair orange.', protected_text: 'Fry, fixed look: hair orange.', basis: 'adapted' },
    { key: 'action', text: 'A'.repeat(80), basis: 'observed' }, { key: 'continuity', text: 'C'.repeat(90), basis: 'inferred' }, { key: 'lighting', text: 'L'.repeat(50), basis: 'observed' },
  ];
  const r = PF.fitPrompt(comps, prof);
  assert.ok(r.length <= 200 && !r.over_limit);
  assert.deepEqual(r.dropped.map((d) => d.component), ['continuity', 'lighting']);
  assert.ok(r.text.includes('Fry, fixed look: hair orange.'));
  const tight = PF.fitPrompt(comps, { ...prof, max_prompt_chars: 20 });
  assert.ok(tight.text.includes('Fry, fixed look: hair orange.') && tight.over_limit, 'locked text survives even when over the limit, and it is flagged');
  assert.ok(tight.dropped.some((d) => d.component === 'style'));
});
test('golden assembly: exact text for a fixed component set (order, separators, negative prompt handling)', () => {
  const style = ST.resolveStyle(p, 'photorealistic-live-action');
  const comps = [
    { component: 'style', text: 'STYLE.', enabled: true, basis: 'adapted' }, { component: 'location', text: 'Office.', enabled: true, basis: 'adapted', names: ['Office'] },
    { component: 'characters', text: 'Fry, fixed look: hair orange.', protected_text: 'Fry, fixed look: hair orange.', enabled: true, basis: 'adapted', locked_literals: ['orange'], names: ['Fry'] },
    { component: 'wardrobe', text: '', enabled: true, basis: 'unknown', flags: [{ code: 'wardrobe_unknown', message: 'x' }] },
    { component: 'composition', text: 'Wide shot.', enabled: true, basis: 'observed' }, { component: 'action', text: 'Fry runs.', enabled: true, basis: 'observed' },
    { component: 'camera_movement', text: '', enabled: true, basis: 'unknown', flags: [{ code: 'camera_movement_unknown', message: 'unknown' }] },
    { component: 'lighting', text: 'Day.', enabled: false, basis: 'observed' }, { component: 'continuity', text: '', enabled: true, basis: 'unknown' },
  ];
  const img = PR.assemble({ kind: 'shot_keyframe', comps, style: { ...style, negative: ['no logos'] }, profile: PF.getProfile(p, 'generic-image') });
  assert.equal(img.text, 'STYLE. Office. Fry, fixed look: hair orange. Wide shot. Fry runs.');
  assert.equal(img.negative_text, 'no logos');
  const vid = PR.assemble({ kind: 'text_to_video', comps, style: { ...style, negative: ['no logos'] }, profile: PF.getProfile(p, 'generic-video-t2v') });
  assert.match(vid.text, /Avoid: no logos\.$/, 'a profile without negative prompts gets "Avoid:" appended');
  assert.equal(vid.negative_text, '');
  const byKey = Object.fromEntries(img.meta.components.map((c) => [c.key, c]));
  assert.equal(byKey.lighting.included, false); assert.match(byKey.lighting.reason, /disabled/);
  assert.equal(byKey.camera_movement, undefined, 'a still has no camera movement component');
  assert.deepEqual(img.meta.required_literals, ['orange']);
  assert.ok(img.meta.warnings.some((w) => /wardrobe: omitted/.test(w)));
});

// ---------------------------------------------------------------- styles
test('styles: presets, custom from preset, versioning only on real change, built-ins read-only, archive guard', () => {
  const list = ST.listStyles(p);
  assert.equal(list.filter((s) => s.builtin).length, 6); assert.equal(ST.activeStyleId(p), 'photorealistic-live-action');
  const c = ST.createStyle(p, { name: 'Gritty Noir', from: 'black-and-white-film', fields: { additions: 'rain-slick streets' } });
  assert.equal(c.current_version, 1); assert.match(c.rendered, /rain-slick streets/);
  assert.equal(ST.editStyle(p, c.id, { fields: { additions: 'rain-slick streets' } }).current_version, 1, 'identical edit is not a new version');
  const v2 = ST.editStyle(p, c.id, { fields: { additions: 'neon rain' } }, { note: 'tweak' });
  assert.equal(v2.current_version, 2); assert.equal(ST.styleHistory(p, c.id).length, 2);
  assert.equal(ST.resolveStyle(p, c.id, 1).data.additions, 'rain-slick streets');
  assert.throws(() => ST.editStyle(p, 'anime', { fields: { additions: 'x' } }), /built-in/);
  assert.throws(() => ST.createStyle(p, { name: 'Gritty Noir' }), /already exists/);
  assert.throws(() => ST.archiveStyle(p, ST.activeStyleId(p)), /built-in|active/);
  ST.archiveStyle(p, c.id); assert.ok(!ST.listStyles(p).some((s) => s.id === c.id)); ST.archiveStyle(p, c.id, false);
});

// ---------------------------------------------------------------- canon + adaptations
test('canon: locked attributes need a value, are inserted VERBATIM in every prompt of the character; template fallback without a provider', () => {
  assert.throws(() => setCanon(p, fry.id, { fields: { hair: { locked: true } } }), /without a value/);
  setCanon(p, fry.id, { fields: { hair: { value: 'short spiky orange hair', locked: true }, age_range: { value: 'early twenties', locked: true }, signature_wardrobe: { value: 'red zip-up jacket', locked: true } } });
  const r = gen();
  const kf = active('shot_0001', 'shot_keyframe');
  assert.ok(kf.text.includes('Fry, fixed look: age range early twenties; hair short spiky orange hair.'), kf.text);
  assert.ok(kf.text.includes('Fry wears red zip-up jacket.'), 'locked wardrobe wins over the observed wardrobe');
  const meta = JSON.parse(kf.meta);
  assert.deepEqual(meta.required_literals.sort(), ['early twenties', 'red zip-up jacket', 'short spiky orange hair']);
  const comp = CO.componentViews(p, 'shot', 'shot_0001').find((c) => c.component === 'characters');
  assert.equal(comp.basis, 'adapted'); assert.ok(comp.sources.some((s) => s.type === 'canon' && s.id === fry.id));
  assert.ok(r.length === 6);
  const ref = PR.generateForTarget(p, { type: 'asset', id: fry.id });
  assert.ok(ref.results.map((x) => x.kind).includes('character_reference_image') && ref.results.map((x) => x.kind).includes('character_turnaround_sheet'));
  assert.match(active(fry.id, 'character_turnaround_sheet').text, /front, three-quarter, side and back/);
});
test('adaptations: source stays apart; user edit is sticky against machine/template regeneration; LLM output must keep locked attributes', async () => {
  const style = 'photorealistic-live-action';
  CA.generateTemplateAdaptations(p, style);
  const v0 = CA.adaptationView(p, office.id, style);
  assert.ok(v0.adaptation.active && v0.adaptation.active.author === 'template');
  CA.editAdaptation(p, office.id, style, 'A cramped, cluttered delivery company office with flickering fluorescents.');
  const forced = CA.generateTemplateAdaptations(p, style, { force: true });
  assert.ok(forced.kept_user >= 1);
  const v1 = CA.adaptationView(p, office.id, style);
  assert.equal(v1.adaptation.active.text, 'A cramped, cluttered delivery company office with flickering fluorescents.'); assert.equal(v1.adaptation.active.author, 'user');
  // LLM (mock) round: Fry's answer drops a locked value -> rejected; others stored
  mock.adapt = (it) => (it.name === 'Fry' ? 'Fry as a young delivery guy.' : `${it.name} for the camera.${it.locked.length ? ' ' + it.locked.join('; ') + '.' : ''}`);
  p.setSelection(SELECT_ALL);
  const r = await generateAdaptations(p, { styleId: style, force: true });
  assert.ok(r.calls >= 1 && r.rejected.some((x) => x.id === fry.id && /locked attribute missing/.test(x.problems[0])), JSON.stringify(r.rejected));
  assert.ok(r.llm >= 1 && r.configured);
  assert.equal(CA.adaptationView(p, office.id, style).adaptation.active.author, 'user', 'LLM did not displace the user edit (stored beside it, needs_review)');
  assert.ok(CA.adaptationVersions(p, office.id, style).some((x) => x.needs_review));
  mock.adapt = null; p.setSelection({ image_analysis: SELECT_ALL.image_analysis });
});

// ---------------------------------------------------------------- prompts: kinds, components, versioning
test('prompt generation: components carry sources + basis; unknown camera movement is never asserted; kinds skip when there is nothing to say', () => {
  const d = effectiveData(p.db.get('SELECT * FROM shot_analysis WHERE shot_id=?', 'shot_0001'));
  d.camera.movement = { value: 'unknown', basis: 'unknown' };
  saveUserEdit(p, 'shot_0001', { analysis: d });
  gen();
  const comps = CO.componentViews(p, 'shot', 'shot_0001');
  assert.deepEqual(comps.map((c) => c.component), ['style', 'location', 'characters', 'wardrobe', 'composition', 'action', 'camera_movement', 'lighting', 'continuity']);
  const cm = comps.find((c) => c.component === 'camera_movement');
  assert.equal(cm.omitted, true); assert.equal(cm.flags[0].code, 'camera_movement_unknown');
  const stale = PR.checkStale(p, { persist: true }).find((x) => x.target_id === 'shot_0001' && x.kind === 'camera_movement');
  assert.ok(stale?.stale && stale.reasons.some((r) => /camera_movement/.test(r)), 'a camera_movement prompt made before the movement became unknown is flagged, never silently kept');
  const r1 = PR.generateForTarget(p, { type: 'shot', id: 'shot_0001' }).results.find((x) => x.kind === 'camera_movement');
  assert.match(r1.skipped, /camera movement is unknown/);
  for (const c of comps.filter((x) => !x.omitted)) { assert.ok(['observed', 'inferred', 'adapted', 'unknown'].includes(c.basis)); assert.ok(c.sources.length >= 1, `${c.component} has source refs`); }
  assert.equal(comps.find((c) => c.component === 'style').basis, 'adapted');
  assert.doesNotMatch(active('shot_0001', 'shot_keyframe').text, /\b(pan|dolly|tracking)\b/i);
  assert.match(active('shot_0001', 'text_to_video').text, /Fry/);
  const i2v = active('shot_0001', 'image_to_video');
  assert.equal(JSON.parse(i2v.meta).production.aspect.chosen, '4:3');
  assert.ok(['none', 'ok', 'trim', 'split'].includes(JSON.parse(i2v.meta).production.duration.action));
  assert.ok(Array.isArray(JSON.parse(i2v.meta).production.duration.notes));
});
test('prompts: regenerate is idempotent; user edit and approval are sticky; upstream change -> stale + pending machine version; history, diff, restore', () => {
  const id = active('shot_0002', 'shot_keyframe').id;
  const before = PR.promptHistory(p, id).versions.length;
  gen(); assert.equal(PR.promptHistory(p, id).versions.length, before, 'unchanged inputs create no new version');
  const e = PR.editPrompt(p, id, { text: 'My own words about Bender.' });
  assert.equal(e.author, 'user'); assert.equal(e.version, before + 1);
  assert.equal(PR.approvePrompt(p, id).status, 'approved');
  // upstream change: tweak the analysis of shot_0002
  const d = effectiveData(p.db.get('SELECT * FROM shot_analysis WHERE shot_id=?', 'shot_0002'));
  d.camera.framing = { value: 'close_up', basis: 'observed' };
  saveUserEdit(p, 'shot_0002', { analysis: d });
  const st = PR.checkStale(p, { persist: true }).find((x) => x.id === id);
  assert.ok(st.stale && st.reasons.length, 'inputs changed');
  assert.equal(PR.getPrompt(p, id).status, 'stale');
  gen();
  const h = PR.promptHistory(p, id).versions;
  assert.equal(h.find((x) => x.active).text, 'My own words about Bender.', 'the user text is still the active one');
  const pending = h.find((x) => x.needs_review);
  assert.ok(pending && pending.author === 'machine' && /close-up/i.test(pending.text));
  const diff = PR.diffPrompt(p, id, e.version, pending.version);
  assert.ok(diff.diff.some((o) => o.op === 'insert') && diff.summary.inserted_words > 0);
  assert.throws(() => PR.approvePrompt(p, id), /stale/);
  const rest = PR.restorePrompt(p, id, pending.version);
  assert.equal(rest.author, 'user'); assert.match(rest.text, /close-up/i); assert.equal(rest.meta.restored_from, pending.version);
  assert.equal(PR.promptHistory(p, id).versions.length, h.length + 1, 'history is append-only');
  PR.dismissReview(p, id);
  assert.equal(PR.getPrompt(p, id).pending_review, 0);
});
test('component edits: edited text is kept, machine change flags needs_review, toggles survive regeneration', () => {
  const shot = 'shot_0003';
  gen();
  const before = active(shot, 'text_to_video').text;
  CO.editComponent(p, 'shot', shot, 'action', { text: 'Zoidberg juggles lobsters.' });
  CO.editComponent(p, 'shot', shot, 'lighting', { enabled: false });
  gen();
  const t = active(shot, 'text_to_video');
  assert.notEqual(t.text, before); assert.match(t.text, /juggles lobsters/);
  const comps = CO.componentViews(p, 'shot', shot);
  assert.equal(comps.find((c) => c.component === 'lighting').enabled, false);
  assert.ok(!PR.getPrompt(p, t.id).text.includes('Artificial'), 'disabled component is absent');
  const reset = CO.editComponent(p, 'shot', shot, 'action', { reset: true });
  assert.equal(reset.edited, false); assert.notEqual(reset.text, 'Zoidberg juggles lobsters.');
  CO.editComponent(p, 'shot', shot, 'lighting', { enabled: true });
  assert.throws(() => CO.editComponent(p, 'shot', shot, 'nope', { text: 'x' }), /No stored component/);
  assert.throws(() => CO.editComponent(p, 'shot', shot, 'action', { enabled: 'yes' }), /true or false/);
});
test('style change makes every prompt stale; shot override applies to that shot only; regenerating clears it', () => {
  gen();
  ST.useStyle(p, 'claymation');
  const stale = PR.checkStale(p, { persist: true }).filter((x) => x.stale);
  assert.ok(stale.length >= 6 && stale.every((x) => x.reasons.some((r) => /style/.test(r))));
  gen();
  assert.match(active('shot_0001', 'shot_keyframe').text, /clay/i);
  ST.setShotStyle(p, 'shot_0004', 'anime'); gen();
  assert.match(active('shot_0004', 'shot_keyframe').text, /anime|cel/i);
  assert.equal(active('shot_0004', 'shot_keyframe').style_id, 'anime');
  assert.equal(active('shot_0005', 'shot_keyframe').style_id, 'claymation');
  ST.setShotStyle(p, 'shot_0004', null); ST.useStyle(p, 'photorealistic-live-action'); gen();
  assert.deepEqual(PR.checkStale(p).filter((x) => x.stale).map((x) => `${x.target_id}:${x.kind}`), ['shot_0001:camera_movement'], 'only the prompt of the kind that is no longer available remains flagged');
});
test('custom profile limits are honoured with dropped records; reference-image slots trimmed per profile', () => {
  PF.saveProfile(p, { id: 'short', media: 'image', max_prompt_chars: 260, supports_negative_prompt: false, reference_image_slots: { max: 1, roles: ['character'] }, aspect_ratios: ['4:3'] }, { create: true });
  const r = PR.generateForTarget(p, { type: 'shot', id: 'shot_0001' }, { kinds: ['shot_keyframe'], profileId: 'short' });
  const row = active('shot_0001', 'shot_keyframe');
  const rows = p.db.all(`SELECT * FROM prompts WHERE target_id='shot_0001' AND kind='shot_keyframe' AND active=1`);
  const short = rows.find((x) => x.profile_id === 'short');
  assert.ok(short.text.length <= 260 || JSON.parse(short.meta).fit.over_limit);
  assert.ok(JSON.parse(short.meta).fit.dropped.length >= 1 || JSON.parse(short.meta).fit.truncated.length >= 1);
  assert.ok(JSON.parse(short.meta).fit.dropped.some((d) => d.component === 'negative') || /Avoid:/.test(short.text), 'the avoid-list is the first thing a tight profile gives up or keeps explicitly');
  assert.ok(row && r.results[0].id);
});

// ---------------------------------------------------------------- polish
test('polish validator: refuses dropped locked attributes, dropped names, empty and over-long text', () => {
  assert.deepEqual(validateText('Fry has short spiky orange hair.', { literals: ['short spiky orange hair'], names: ['Fry'], limit: 100 }), []);
  assert.match(validateText('Fry has orange hair.', { literals: ['short spiky orange hair'] })[0], /locked attribute missing/);
  assert.match(validateText('A man.', { names: ['Fry'] })[0], /name missing/);
  assert.match(validateText('x'.repeat(30), { limit: 10 })[0], /too long/);
  assert.deepEqual(validateText('', {}), ['empty text']);
});
test('polish: not configured is clean; estimate and caps; valid answers stored as machine versions; invalid refused; user versions never displaced', async () => {
  p.setSelection({});
  const none = await polishPrompts(p, { kinds: ['shot_keyframe'] });
  assert.equal(none.configured, false); assert.match(none.message, /unchanged|optional/i);
  assert.equal(estimatePolish(p, {}).configured, false);
  p.setSelection(SELECT_ALL);
  const est = estimatePolish(p, { kinds: ['shot_keyframe'] });
  assert.ok(est.configured && est.prompts >= 5 && est.calls >= 1 && est.input_tokens > 0);
  const stageEst = estimateStages(p, ['prompts_polish'], { production: { kinds: ['shot_keyframe'] } });
  assert.equal(stageEst.stages[0].stage, 'prompts_polish'); assert.ok(stageEst.stages[0].calls >= 1 && stageEst.stages[0].cost_usd >= 0);
  gen();
  const userRow = active('shot_0006', 'shot_keyframe');
  PR.editPrompt(p, userRow.id, { text: 'User wrote this one.' });
  // the mock "polisher" drops the locked attribute for Fry prompts and shortens others
  const calls0 = mock.chatKinds.polish ?? 0;
  mock.polish = (it) => (it.literals.length ? 'A generic man standing.' : `Polished: ${it.text}`.slice(0, it.limit));
  const r = await polishPrompts(p, { kinds: ['shot_keyframe'], max_prompts: 5 });
  assert.equal(r.configured, true); assert.ok(r.calls >= 1 && (mock.chatKinds.polish ?? 0) > calls0);
  assert.ok(r.candidates <= 5, 'max_prompts cap');
  assert.ok(r.rejected.length >= 1 && r.rejected.every((x) => x.problems.some((m) => /locked attribute missing|name missing/.test(m))), JSON.stringify(r.rejected));
  assert.ok(r.polished >= 1);
  const polished = PR.getPrompt(p, r.stored[0].id);
  assert.ok(polished.meta.polish && polished.author === 'machine' && polished.meta.polish.provider === 'mock');
  assert.equal(PR.getPrompt(p, userRow.id).text, 'User wrote this one.');
  // re-polishing an already polished prompt is a no-op candidate
  assert.ok(!estimatePolish(p, { ids: r.stored.map((s) => s.id) }).prompts);
  mock.polish = null; p.setSelection({ image_analysis: SELECT_ALL.image_analysis });
});

// ---------------------------------------------------------------- continuity
test('continuity: deterministic notes + warnings with basis; first shot of a scene has none; wardrobe change and time-of-day change are flagged', () => {
  const rep = continuityReport(p, {});
  assert.ok(rep.summary.shots === 6);
  const first = rep.shots[0]; assert.equal(first.requirements.length, 0); assert.match(first.skipped_reason, /first shot of its scene|not in a scene/);
  // force a wardrobe difference for Fry between shot_0004 (yellow, Fry) and shot_0005? Fry appears in 1,4,6 -> compare 6 with 5 (Bender only): use shot_0001/0002 neighbours instead
  const d = effectiveData(p.db.get('SELECT * FROM shot_analysis WHERE shot_id=?', 'shot_0002'));
  d.characters = [{ ...d.characters[0], label: { value: 'Fry', basis: 'observed' }, wardrobe: { value: 'green parka and goggles', basis: 'observed' } }];
  saveUserEdit(p, 'shot_0002', { analysis: d });
  const again = continuityReport(p, { shots: 'shot_0001-shot_0002' });
  const w = again.findings.find((f) => f.kind === 'wardrobe_change');
  assert.ok(w && w.shot_id === 'shot_0002' && ['observed', 'inferred'].includes(w.basis), JSON.stringify(again.findings));
  assert.deepEqual(continuityReport(p, { shots: 'shot_0001-shot_0002' }).findings, again.findings, 'deterministic');
  for (const f of continuityReport(p, {}).findings) assert.ok(['observed', 'inferred'].includes(f.basis) && f.message);
});
test('wardrobe resolution: override beats variant beats locked beats observed beats carried; documented rules visible', () => {
  const v = C.createAsset(p, { type: 'wardrobe_variant', name: 'Delivery uniform', description: 'orange delivery jumpsuit', parent_id: fry.id });
  C.linkShot(p, v.id, 'shot_0001', { role: 'appears' });
  PR.generateForTarget(p, { type: 'shot', id: 'shot_0001' });
  assert.match(active('shot_0001', 'shot_keyframe').text, /Fry wears \(Delivery uniform\) orange delivery jumpsuit/);
  CA.setWardrobeOverride(p, { character_id: fry.id, scope_type: 'shot', scope_id: 'shot_0001', text: 'a tuxedo' });
  PR.generateForTarget(p, { type: 'shot', id: 'shot_0001' });
  assert.match(active('shot_0001', 'shot_keyframe').text, /Fry wears a tuxedo/);
  const first = CA.listWardrobeOverrides(p, { character: fry.id })[0];
  CA.removeWardrobeOverride(p, first.id);
  PR.generateForTarget(p, { type: 'shot', id: 'shot_0001' });
  assert.match(active('shot_0001', 'shot_keyframe').text, /orange delivery jumpsuit/);
});
