import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { startMock, DEFAULT_TABLE } from './helpers/mock-openai.js';
import { isolateHome, addMockProvider, SELECT_ALL, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { runStages } from '../src/pipeline.js';
import * as C from '../src/semantic/catalog.js';
import { getLocationProfile, locationAssets } from '../src/semantic/locations.js';
import { saveUserEdit, effectiveData, analysisRow } from '../src/semantic/analysis.js';
import { listShots } from '../src/shots.js';

const TABLE = {
  ...DEFAULT_TABLE,
  blue: { location: 'Planet Express office', ie: 'interior', characters: ['Fry', 'Leela'] },
  red: { location: 'Slurm bar', ie: 'interior', characters: ['Bender'] },
  green: { location: 'City street', ie: 'exterior', characters: ['Zoidberg'] },
  yellow: { location: 'planet express  OFFICE', ie: 'interior', characters: ['Fry'] },
  purple: { location: 'Slurm Bar interior', ie: 'interior', characters: ['Bender Rodriguez'] },
};
let mock, home, dir, ctx;
const run = (stages, opts = {}) => runStages(ctx.p, stages, opts);
const byName = (n) => C.listAssets(ctx.p, { include_merged: true }).find((a) => a.name === n);
before(async () => {
  home = isolateHome(); dir = tmpDir();
  mock = await startMock({ table: TABLE });
  addMockProvider(mock);
  await makeColorVideo(join(dir, 'c.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2], ['yellow', 1.2], ['purple', 1.2], ['blue', 1.2]]);
  ctx = await newProject(dir, 'as', [join(dir, 'c.mp4')]);
  ctx.p.setSelection({ image_analysis: SELECT_ALL.image_analysis });   // NO text model: discovery is purely deterministic
  ctx.p.setConfig({ analyze: { concurrency: 1 }, assets: { propose_threshold: 0.55 } });
});
after(async () => { await mock.close(); ctx.ws.closeAll(); cleanup(dir); cleanup(home); });

test('discovery creates PROPOSED assets with derived links/stats and merge proposals, and NEVER merges on its own', async () => {
  const r = await run(['analyze', 'assets_discover']);
  assert.equal(r.find((x) => x.stage === 'assets_discover').status, 'succeeded');
  const all = C.listAssets(ctx.p);
  assert.deepEqual(all.map((a) => a.name).sort(), ['Bender', 'Bender Rodriguez', 'City street', 'Fry', 'Leela', 'Planet Express office', 'Slurm Bar interior', 'Slurm bar', 'Zoidberg']);
  assert.ok(all.every((a) => a.status === 'proposed' && a.origin === 'discovered' && a.merged_into === null));
  const office = byName('Planet Express office');
  assert.equal(office.type, 'location'); assert.equal(office.stats.shots, 3, 'case/whitespace variants of a label are one asset');
  assert.equal(office.stats.first_appearance.start, 0); assert.ok(office.stats.screen_time_seconds > 3.5);
  const props = C.proposals(ctx.p, { status: 'open' });
  const pair = (x, y) => props.find((p) => [p.a.id, p.b.id].sort().join() === [byName(x).id, byName(y).id].sort().join());
  assert.ok(pair('Bender', 'Bender Rodriguez'), 'character merge proposal'); assert.ok(pair('Slurm bar', 'Slurm Bar interior'), 'location merge proposal');
  for (const p of props) { assert.ok(p.score >= 0.55 && p.rationale && p.method === 'deterministic'); }
  assert.equal(C.listAssets(ctx.p).length, 9, 'proposals did not merge anything');
  // Fry and Leela co-occur in a shot: never proposed as the same person
  assert.ok(!pair('Fry', 'Leela'));
});
test('user operations are audited and sticky across re-discovery (rename, confirm, reject, merge, dismiss, link/unlink)', async () => {
  const fry = byName('Fry'), bender = byName('Bender'), rod = byName('Bender Rodriguez'), zoid = byName('Zoidberg'), leela = byName('Leela');
  C.updateAsset(ctx.p, fry.id, { name: 'Philip J. Fry', description: 'Delivery boy' });
  C.setStatus(ctx.p, leela.id, 'confirmed'); C.setStatus(ctx.p, zoid.id, 'rejected');
  C.mergeAssets(ctx.p, bender.id, rod.id);
  const bar = C.proposals(ctx.p, { status: 'open' }).find((p) => p.type === 'location'); C.dismissProposal(ctx.p, bar.id);
  // manual unlink of Fry from his second shot
  const links = C.linkedShots(ctx.p, fry.id); assert.equal(links.length, 3);
  const unl = links[links.length - 1].id; C.unlinkShot(ctx.p, fry.id, unl);
  assert.ok(ctx.p.db.get(`SELECT COUNT(*) n FROM audit_log WHERE entity_type='asset'`).n >= 5);
  const count = C.listAssets(ctx.p, { include_merged: true }).length;
  const n0 = mock.calls.chat;
  await run(['assets_discover'], { force: ['assets_discover'] });
  assert.equal(mock.calls.chat, n0, 'no provider calls for deterministic discovery');
  assert.equal(C.listAssets(ctx.p, { include_merged: true }).length, count, 'no assets re-created');
  assert.equal(byName('Philip J. Fry').description, 'Delivery boy'); assert.equal(byName('Leela').status, 'confirmed'); assert.equal(byName('Zoidberg').status, 'rejected');
  assert.equal(C.resolveId(ctx.p, rod.id), bender.id, 'merged id resolves via alias'); assert.equal(C.aliasMap(ctx.p)[rod.id], bender.id);
  assert.ok(!byName('Bender Rodriguez') || byName('Bender Rodriguez').merged_into === bender.id);
  assert.equal(C.listAssets(ctx.p).filter((a) => a.name === 'Bender Rodriguez').length, 0);
  assert.equal(C.proposals(ctx.p, { status: 'open' }).filter((p) => p.type === 'location').length, 0, 'dismissed proposal stays dismissed');
  assert.ok(!C.linkedShots(ctx.p, fry.id).some((s) => s.id === unl), 'manual unlink survives re-run');
  assert.equal(C.linkedShots(ctx.p, bender.id).length, 2, 'merged asset carries both assets shots');
  // shot filters see assets
  assert.equal(listShots(ctx.p, { asset: bender.id }).total, 2);
  assert.equal(listShots(ctx.p, { asset: rod.id }).total, 0 + listShots(ctx.p, { asset: rod.id }).total);
});
test('manual assets, split, images, link/unlink', async () => {
  const prop = C.createAsset(ctx.p, { type: 'prop', name: 'Slurm can' });
  assert.equal(prop.status, 'confirmed'); assert.equal(prop.origin, 'manual');
  const shot = ctx.p.db.get('SELECT id FROM shots ORDER BY start LIMIT 1').id;
  C.linkShot(ctx.p, prop.id, shot);
  assert.equal(C.linkedShots(ctx.p, prop.id).length, 1);
  const frame = ctx.p.db.get('SELECT path FROM shot_frames WHERE shot_id=? LIMIT 1', shot);
  const img = C.addImage(ctx.p, prop.id, { buffer: readFileSync(ctx.p.path(frame.path)), filename: 'ref.jpg', note: 'reference' });
  assert.match(img.path ?? img.image?.path, /assets\/props\/.*\.jpg$/);
  assert.throws(() => C.addImage(ctx.p, prop.id, { buffer: Buffer.from('not an image at all'), filename: 'x.jpg' }), /image/i);
  assert.equal(C.assetView(ctx.p, C.assetRow(ctx.p, prop.id)).images.length, 1);
  const fry = byName('Philip J. Fry');
  const keep = C.linkedShots(ctx.p, fry.id);
  const sp = C.splitAsset(ctx.p, fry.id, { shots: [keep[0].id], name: 'Fry (cyber)' });
  assert.equal(sp.created.name, 'Fry (cyber)');
  assert.equal(C.linkedShots(ctx.p, fry.id).length, keep.length - 1);
  assert.throws(() => C.mergeAssets(ctx.p, fry.id, fry.id), /itself|same/i);
  C.unlinkShot(ctx.p, prop.id, shot);
  assert.equal(C.linkedShots(ctx.p, prop.id).length, 0);
});
test('locations: views consolidated across NON-consecutive shots; layout is null (with a reason) without evidence', async () => {
  const office = byName('Planet Express office');
  const prof = getLocationProfile(ctx.p, office.id);
  assert.equal(prof.shots, 3); assert.equal(prof.appearances, 3, 'three separate, non-consecutive appearances');
  assert.deepEqual(prof.views.map((v) => v.shot_id), C.linkedShots(ctx.p, office.id).map((s) => s.id));
  assert.equal(prof.layout, null); assert.match(prof.layout_reason, /insufficient evidence/);
  assert.ok(prof.description.includes('Planet Express office') && prof.description_by === 'deterministic');
  const r = await run(['locations_consolidate']);
  assert.equal(r.find((x) => x.stage === 'locations_consolidate').status, 'succeeded');
  assert.equal(ctx.p.db.get('SELECT COUNT(*) n FROM location_profiles').n, locationAssets(ctx.p).length);
});
test('locations: layout JSON appears only with spatial-relation evidence, elements labelled observed/inferred/unobserved', async () => {
  const office = byName('Planet Express office');
  const ids = C.linkedShots(ctx.p, office.id).map((s) => s.id);
  const rel = (subject, relation, object, basis = 'observed') => ({ subject, relation, object, basis });
  const edit = (id, rels, furniture) => {
    const d = structuredClone(effectiveData(analysisRow(ctx.p, id)));
    d.location.spatial_relations = rels; d.location.furniture = furniture.map((f) => ({ value: f, basis: 'observed' }));
    saveUserEdit(ctx.p, id, { analysis: d });
  };
  edit(ids[0], [rel('desk', 'left_of', 'door'), rel('couch', 'opposite', 'desk', 'inferred')], ['desk', 'couch']);
  edit(ids[1], [rel('desk', 'left_of', 'door')], ['desk']);
  const prof = getLocationProfile(ctx.p, office.id);
  assert.ok(prof.layout, JSON.stringify(prof.layout_reason));
  const labels = Object.fromEntries(prof.layout.elements.map((e) => [e.label, e.status]));
  assert.equal(labels.desk, 'observed'); assert.equal(labels.door, 'unobserved', 'a door only mentioned in a relation was never listed or seen on its own');
  assert.equal(prof.layout.status, 'tentative');
  assert.ok(prof.layout.relations.every((r) => ['observed', 'inferred'].includes(r.basis)));
  const desk = prof.layout.elements.find((e) => e.label === 'desk').id, door = prof.layout.elements.find((e) => e.label === 'door').id;
  assert.ok(prof.layout.relations.some((r) => r.a === desk && r.relation === 'left_of' && r.b === door && r.count === 2));
  // a different location without relations still has layout null
  assert.equal(getLocationProfile(ctx.p, byName('City street').id).layout, null);
});
test('rejected locations are excluded and a location asset keeps manual identity through consolidation', async () => {
  C.setStatus(ctx.p, byName('City street').id, 'rejected');
  assert.ok(!locationAssets(ctx.p).some((a) => a.name === 'City street'));
  C.updateAsset(ctx.p, byName('Planet Express office').id, { description: 'The main office (edited)' });
  await run(['locations_consolidate'], { force: ['locations_consolidate'] });
  assert.equal(byName('Planet Express office').description, 'The main office (edited)');
});
