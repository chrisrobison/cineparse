// Phase 4 schema/interchange: migration 7 from a version-6 database, project.json schema_version 4, secrets never stored/exported.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { isolateHome, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { DB } from '../src/db/db.js';
import { migrate, SCHEMA_VERSION, MIGRATIONS } from '../src/db/migrations.js';
import { exportProject } from '../src/exporters/index.js';
import { runStages } from '../src/pipeline.js';

let home, dir;
before(() => { home = isolateHome(); dir = tmpDir(); });
after(() => { cleanup(dir); cleanup(home); });

test('migration 7 applies on top of a version-6 database, keeps data, is idempotent', () => {
  assert.equal(SCHEMA_VERSION, 7); assert.equal(MIGRATIONS.at(-1).name, 'phase4_generation_validation_assembly');
  const db = new DB(join(dir, 'm.sqlite'));
  const tables = ['generation_jobs', 'generation_estimates', 'credit_ledger', 'openart_refs', 'take_validations', 'assembly_runs', 'series_links'];
  for (const t of tables) db.exec(`DROP TABLE ${t}`);
  db.exec('DELETE FROM schema_migrations WHERE version=7');
  db.run(`INSERT INTO media(id,kind,media_type,path,hash,created_at) VALUES ('M1','video','video','generated/M1/a.mp4','h1','2026-01-01')`);
  assert.deepEqual(migrate(db), [7]);
  for (const t of tables) assert.equal(db.get(`SELECT COUNT(*) n FROM ${t}`).n, 0, t);
  assert.equal(db.get(`SELECT path FROM media WHERE id='M1'`).path, 'generated/M1/a.mp4');
  assert.deepEqual(migrate(db), []);
  assert.throws(() => db.run(`INSERT INTO generation_jobs(id,kind,profile_id,model,mode,params,status,created_at,updated_at) VALUES ('x','audio','p','m','m','{}','draft','t','t')`), /CHECK/);
});

test('project.json: schema_version 4 with a generation section, db_schema_version 7, no signed URLs or secrets', async () => {
  await makeColorVideo(join(dir, 'c.mp4'), [['blue', 1.2], ['red', 1.2]]);
  const { p, ws } = await newProject(dir, 'pj', [join(dir, 'c.mp4')]);
  await runStages(p, ['probe', 'detect']);
  p.db.run(`INSERT INTO generation_jobs(id,kind,profile_id,model,mode,params,status,raw,created_at,updated_at) VALUES ('genjob_t','video','openart:m:t','m','t',?,'succeeded',?,'t','t')`, JSON.stringify({ prompt: 'x' }), JSON.stringify({ signURL: 'https://secret.example/put/abc' }));
  const r = await exportProject(p, 'json');
  const j = JSON.parse(readFileSync(r.path, 'utf8'));
  assert.equal(j.schema_version, 4); assert.equal(j.db_schema_version, 7);
  assert.equal(j.generation.generation_jobs.length, 1); assert.equal(j.generation.generation_jobs[0].raw, undefined);
  for (const k of ['generation_estimates', 'credit_ledger', 'take_validations', 'assembly_runs', 'series_links']) assert.ok(Array.isArray(j.generation[k]), k);
  assert.deepEqual(Object.keys(j.generation.settings).sort(), ['assemble', 'batch', 'generation', 'validate']);
  assert.ok(!/signURL|secret\.example/.test(JSON.stringify(j)));
  assert.ok(j.production && j.shots, 'v3 keys are unchanged');
  ws.closeAll();
});
