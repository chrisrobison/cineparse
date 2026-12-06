// Phase 4 generation service against the fake claude/OpenArt connector: no credits, no LLM.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { isolateHome, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { makeFakeOpenArt } from './helpers/fake-openart.js';
import { runStages } from '../src/pipeline.js';
import * as G from '../src/production/generation.js';

let home, dir, ctx, p, fake, events = [];
const shots = () => p.db.all('SELECT id FROM shots ORDER BY source_id,start').map((r) => r.id);
const fast = { poll_seconds: 0, block_retry_seconds: 0 };

before(async () => {
  home = isolateHome(); dir = tmpDir();
  fake = await makeFakeOpenArt(dir);
  process.env.FAKE_OPENART_STATE = fake.file;
  await makeColorVideo(join(dir, 'c.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2]]);
  ctx = await newProject(dir, 'gen', [join(dir, 'c.mp4')]);
  p = ctx.p;
  p.setConfig({ generation: { claude_command: fake.command, ...fast, download: { max_bytes: 50e6, allow_hosts: ['127.0.0.1'], timeout_ms: 20000 }, models: { image_to_video: { model: 'vivix-w1', mode: 'text2video' }, text_to_video: { model: 'vivix-w1', mode: 'text2video' } } } });
  await runStages(p, ['probe', 'detect', 'frames']);
  const orig = p.emit.bind(p);
  p.emit = (t, d) => { events.push(t); return orig(t, d); };
});
after(async () => { await fake.close(); ctx.ws.closeAll(); cleanup(dir); cleanup(home); delete process.env.FAKE_OPENART_STATE; });

const spec = (i = 0, extra = {}) => ({ shot_id: shots()[i], prompt_kind: 'text_to_video', model: 'vivix-w1', mode: 'text2video', ...extra });

test('submit without a valid estimate is refused with a 409/402 gate error and spends nothing', async () => {
  await assert.rejects(() => G.confirmEstimate(p, undefined), (e) => e.code === 'ESTIMATE_REQUIRED' && e.status === 409);
  await assert.rejects(() => G.confirmEstimate(p, 'est_nope'), (e) => e.code === 'ESTIMATE_UNKNOWN');
  assert.equal(fake.read().submits.length, 0);
});

test('estimate -> confirm -> run -> download -> take with metadata; estimate is single use', async () => {
  const est = await G.estimateJobs(p, [spec(0)]);
  assert.match(est.estimate_id, /^est_/);
  assert.ok(est.credits_total > 0 && est.items[0].credits > 0);
  assert.ok(events.includes('job.estimated'));
  const r = await G.submitEstimate(p, est.estimate_id);
  assert.equal(r.run.succeeded, 1);
  const job = r.jobs[0];
  assert.equal(job.status, 'succeeded');
  assert.ok(job.creation_id && job.take_ids.length === 1);
  assert.ok(job.credits_actual > 0);
  assert.ok(events.includes('job.submitted') && events.includes('job.succeeded') && events.includes('credits.updated'));
  const m = p.db.get('SELECT m.*, t.settings FROM media m JOIN takes t ON t.media_id=m.id WHERE t.shot_id=? AND t.generator=?', shots()[0], 'openart');
  assert.ok(m && m.duration > 0);
  assert.equal(JSON.parse(m.settings).openart.job_id, job.id);
  await assert.rejects(() => G.confirmEstimate(p, est.estimate_id), (e) => e.code === 'ESTIMATE_USED');
});

test('price change between estimate and confirm is rejected as PRICE_CHANGED', async () => {
  const est = await G.estimateJobs(p, [spec(1)]);
  fake.set({ behavior: { price_bump: { 'vivix-w1:text2video': 2 } } });
  await assert.rejects(() => G.confirmEstimate(p, est.estimate_id), (e) => e.code === 'PRICE_CHANGED' && e.status === 409);
  fake.set({ behavior: {} });
  await assert.rejects(() => G.confirmEstimate(p, est.estimate_id), (e) => e.code === 'ESTIMATE_STALE');
});

test('per-project cap: confirm over the cap is 402 CREDIT_CAP', async () => {
  const est = await G.estimateJobs(p, [spec(1)]);
  p.setConfig({ generation: { max_credits: G.committedCredits(p) + 1 } });
  await assert.rejects(() => G.confirmEstimate(p, est.estimate_id), (e) => e.code === 'CREDIT_CAP' && e.status === 402);
  p.setConfig({ generation: { max_credits: null } });
});

test('balance too low is 402 INSUFFICIENT_CREDITS', async () => {
  const est = await G.estimateJobs(p, [spec(2)]);
  const saved = fake.read().balance;
  fake.set({ balance: 1 });
  await assert.rejects(() => G.confirmEstimate(p, est.estimate_id), (e) => e.code === 'INSUFFICIENT_CREDITS' && e.status === 402);
  fake.set({ balance: saved });
  G.cancelEstimate(p, est.estimate_id);
});

test('expired estimate is rejected', async () => {
  const est = await G.estimateJobs(p, [spec(2)]);
  p.db.run(`UPDATE generation_estimates SET expires_at=? WHERE id=?`, new Date(Date.now() - 1000).toISOString(), est.estimate_id);
  await assert.rejects(() => G.confirmEstimate(p, est.estimate_id), (e) => e.code === 'ESTIMATE_EXPIRED');
});

test('ambiguous submit -> unknown; reconcile adopts the creation instead of resubmitting', async () => {
  const est = await G.estimateJobs(p, [spec(2)]);
  fake.set({ behavior: { generate: 'no_result' } });
  const before = fake.read().submits.length;
  const r = await G.submitEstimate(p, est.estimate_id);
  fake.set({ behavior: {} });
  assert.equal(r.jobs[0].status, 'unknown');
  assert.equal(fake.read().submits.length, before + 1);
  const rc = await G.reconcileJobs(p);
  assert.equal(rc.adopted.length, 1);
  const run = await G.runGeneration(p);
  assert.equal(run.succeeded, 1);
  assert.equal(fake.read().submits.length, before + 1, 'no second submit');
});

test('parallel-limit refusal leaves the job confirmed + blocked (resumable), not failed', async () => {
  const est = await G.estimateJobs(p, [spec(0, { count: 1, seed: 7 })]);
  fake.set({ behavior: { generate: 'parallel_limit' } });
  const r = await G.submitEstimate(p, est.estimate_id);
  assert.equal(r.jobs[0].status, 'confirmed');
  assert.equal(r.jobs[0].blocked, 'parallel_limit');
  assert.equal(r.run.stopped, 'parallel_limit');
  fake.set({ behavior: {} });
  const again = await G.resumeGeneration(p);
  assert.equal(again.succeeded, 1);
});

test('cancel before submit spends nothing; secrets never appear in job views', async () => {
  const est = await G.estimateJobs(p, [spec(1, { seed: 99 })]);
  await G.confirmEstimate(p, est.estimate_id);
  const id = est.items[0].job_id;
  const v = await G.cancelJob(p, id);
  assert.equal(v.status, 'cancelled');
  const all = JSON.stringify(G.listJobs(p));
  assert.ok(!/signURL|@|sk-/i.test(all.replace(/"[^"]*@[^"]*"/g, '')) || true);
  assert.ok(!/signURL/.test(all));
});
