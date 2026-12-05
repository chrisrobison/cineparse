import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readdirSync, existsSync } from 'node:fs';
import { isolateHome, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { installShims } from './helpers/fake-cli.js';
import { runStages } from '../src/pipeline.js';
import { upsertProvider, getProviderRecord, setGlobalLimits } from '../src/providers/store.js';
import { analysisView, saveUserEdit, analysisInputHash, selectFrames } from '../src/semantic/analysis.js';
import { estimateAnalyze, estimateStages } from '../src/semantic/estimate.js';
import { spendSummary } from '../src/providers/spend.js';
import { configHash } from '../src/config.js';

let home, dir, shim, ctx, events;
const run = (opts = {}) => runStages(ctx.p, ['analyze'], opts).then((r) => r.find((x) => x.stage === 'analyze'));
const out = (item) => JSON.parse(ctx.p.db.get('SELECT output FROM stage_runs WHERE id=?', item.run_id).output ?? 'null');
const rows = () => ctx.p.db.all('SELECT * FROM shot_analysis ORDER BY shot_id');
const calls = () => ctx.p.db.all("SELECT * FROM provider_calls WHERE stage='analyze' ORDER BY id");
const execs = (kind = 'codex') => shim.calls(kind).filter((c) => c.type === 'exec');
const provider = (id, type, extra = {}) => {
  const rec = { id, type, command: type === 'codex-cli' ? shim.codex : shim.claude, retry_base_ms: 5, max_retries: 0, ...extra };
  if (getProviderRecord(id)) { for (const k of ['model', 'command']) if (!(k in extra) && k !== 'command') rec[k] = undefined; return upsertProvider(rec); }
  return upsertProvider(rec, { create: true });
};
const select = (id) => ctx.p.setSelection({ image_analysis: { provider: id } });
function reset() {
  ctx.p.db.run('DELETE FROM shot_analysis'); ctx.p.db.run('DELETE FROM provider_calls');
  ctx.p.setConfig({ ai: { limits: { total_usd: null, monthly_usd: null, max_calls: null, max_tokens: null } } });
  setGlobalLimits({ max_calls: null, max_tokens: null });
  shim.reset(); provider('cx', 'codex-cli', { batch_size: 4, max_image_edge: 1024, concurrency: 1 }); select('cx');
}
before(async () => {
  home = isolateHome(); dir = tmpDir('vs cli analyze ');
  shim = installShims(join(dir, 'bin'));
  await makeColorVideo(join(dir, 'c.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2], ['yellow', 1.2], ['purple', 1.2], ['orange', 1.2]]);
  ctx = await newProject(dir, 'cli', [join(dir, 'c.mp4')]);
  await runStages(ctx.p, ['probe', 'detect', 'frames']);
  ctx.p.setConfig({ analyze: { concurrency: 1 } });
  events = []; ctx.ws.bus.on('event', (e) => events.push(e));
});
after(() => { ctx.ws.closeAll(); cleanup(dir); cleanup(home); });

test('batching: 6 shots with batch_size 4 take 2 CLI calls; every shot is validated and stored on its own; accounting is subscription-style', async () => {
  reset();
  assert.equal(ctx.p.db.get('SELECT COUNT(*) n FROM shots').n, 6);
  const r = await run();
  assert.equal(r.status, 'succeeded');
  const x = execs(); assert.equal(x.length, 2);
  assert.deepEqual(x[0].batch.length, 4); assert.deepEqual(x[1].batch.length, 2);
  assert.equal(rows().length, 6); assert.ok(rows().every((a) => a.status === 'ok' && a.machine_data && a.provider_id === 'cx'));
  const v = analysisView(ctx.p, 'shot_0001');
  assert.equal(v.analysis.location.label.value, 'Planet Express office'); assert.equal(v.meta.evidence.batch.size, 4);
  assert.deepEqual(v.analysis.lighting.quality, { value: 'unknown', basis: 'unknown' }, 'null from strict mode became unknown');
  const cs = calls(); assert.equal(cs.length, 2);
  assert.ok(cs.every((c) => c.billing_mode === 'subscription' && c.cost === null && c.cost_basis === null && c.tokens_in === 15000 && c.tokens_out === 400 && c.status === 'ok'));
  assert.match(cs[0].unit_id, /^shot_0001\+shot_0002\+shot_0003\+shot_0004$/); assert.equal(cs[0].images, 4);
  const s = spendSummary(ctx.p);
  assert.equal(s.subscription.project.calls, 2); assert.equal(s.subscription.project.tokens_in, 30000); assert.equal(s.project.unpriced_calls, 0);
  assert.equal(s.project.total_usd, 0); assert.equal(s.by_model[0].billing_mode, 'subscription'); assert.equal(s.by_model[0].cost_usd, null);
  assert.equal(s.subscription.global.calls, 2);
  assert.deepEqual(readdirSync(ctx.p.path('cache', 'cli_scratch')), [], 'per-call scratch dirs are removed');
  const g = JSON.parse(readFileSyncLedger()); assert.ok(g.every((e) => e.billing_mode === 'subscription' && e.cost === null));
});
import { readFileSync } from 'node:fs';
import { ledgerFile } from '../src/providers/store.js';
const readFileSyncLedger = () => '[' + readFileSync(ledgerFile(), 'utf8').trim().split('\n').join(',') + ']';

test('partial batch failure: shots the answer omits or gets invalid are retried individually; one that stays invalid is an error (after repair), the rest are fine', async () => {
  reset();
  shim.scenario({ omit_shots: ['shot_0002'], invalid_shots: ['shot_0003'], single_invalid_shots: ['shot_0003'] });
  const r = await run(); const o = out(r);
  assert.equal(o.analyzed, 5); assert.equal(o.errors, 1);
  const x = execs();
  assert.equal(x.filter((c) => c.batch).length, 2, 'two batches');
  const singles = x.filter((c) => !c.batch);
  assert.deepEqual(singles.map((c) => (/Problems:/.test(c.prompt) ? 'repair' : /shot_id: (\S+)/.exec(c.prompt)?.[1])), ['shot_0002', 'shot_0003', 'repair']);
  const bad = rows().find((a) => a.shot_id === 'shot_0003'); assert.equal(bad.status, 'error'); assert.match(bad.error, /invalid analysis after repair/);
  assert.ok(analysisView(ctx.p, 'shot_0002').meta.evidence.batch_fallback);
  shim.reset();
  const r2 = await run({ force: ['analyze'] });
  assert.equal(rows().filter((a) => a.status === 'ok').length, 6); assert.equal(r2.status, 'succeeded');
});

test('cache keys are per shot and include model id, provider kind and image edge: re-running is free; batch_size does not matter; edge / provider do', async () => {
  reset();
  await run(); assert.equal(execs().length, 2);
  const again = await run(); assert.equal(again.status, 'cached'); assert.equal(execs().length, 2, 'nothing re-sent');
  provider('cx', 'codex-cli', { batch_size: 2 });
  assert.equal((await run()).status, 'cached', 'batch_size is not part of the key'); assert.equal(execs().length, 2);
  const before = rows().map((r) => r.input_hash);
  provider('cx', 'codex-cli', { max_image_edge: 512 });
  const r = await run(); assert.equal(r.status, 'succeeded'); assert.equal(execs().length, 2 + 3, 'new edge = new input = all 6 shots again (3 calls of 2)');
  assert.ok(rows().every((a, i) => a.input_hash !== before[i]));
  const shot = ctx.p.db.get('SELECT * FROM shots ORDER BY start LIMIT 1'), cfg = ctx.p.config('analyze'), sel = selectFrames(ctx.p, shot, cfg);
  const h = (ext) => analysisInputHash(shot, sel, { modelId: 'cx:default', cfgHash: configHash('analyze', cfg), ext });
  assert.notEqual(h(undefined), h({ kind: 'codex-cli', edge: 1024 })); assert.notEqual(h({ kind: 'codex-cli', edge: 1024 }), h({ kind: 'claude-cli', edge: 1024 }));
  assert.equal(h(undefined), analysisInputHash(shot, sel, { modelId: 'cx:default', cfgHash: configHash('analyze', cfg) }), 'HTTP keys are unchanged');
  provider('cx', 'codex-cli', { max_image_edge: 1024, batch_size: 4 });
});

test('batching never lets a model assert movement/action from a single distinct frame (rules are enforced per shot in code)', async () => {
  reset(); shim.scenario({ assertMovement: true });
  await run();
  for (const r of rows()) { const d = JSON.parse(r.machine_data); assert.ok(['static', 'unknown'].includes(d.camera.movement.value), d.camera.movement.value); for (const c of d.characters) assert.equal(c.action.value, 'unknown'); }
  assert.ok(analysisView(ctx.p, 'shot_0001').warnings.some((w) => /overridden|discarded/.test(w)));
});

test('sticky manual edits survive a forced re-analysis through a batch; the new machine version is stored beside them and flagged', async () => {
  reset(); await run();
  saveUserEdit(ctx.p, 'shot_0001', { patch: { description: { value: 'MY OWN WORDS', basis: 'observed' } } });
  shim.scenario({ table: { blue: { location: 'Somewhere else entirely', ie: 'exterior', characters: [] } } });
  await run({ force: ['analyze'] });
  const v = analysisView(ctx.p, 'shot_0001');
  assert.equal(v.user_edited, true); assert.equal(v.analysis.description.value, 'MY OWN WORDS'); assert.equal(v.machine.location.label.value, 'Somewhere else entirely'); assert.equal(v.needs_review, true);
});

test('call caps: the run stops gracefully (partial, resumable) and resumes only the pending shots after the cap is raised', async () => {
  reset(); provider('cx', 'codex-cli', { batch_size: 2 });
  ctx.p.setConfig({ ai: { limits: { max_calls: 1 } } });
  const r = await run(); const o = out(r);
  assert.equal(r.status, 'succeeded'); assert.equal(o.partial, true); assert.equal(o.stopped, 'usage_cap'); assert.equal(o.analyzed, 2); assert.equal(o.cap.metric, 'calls');
  assert.match(o.message, /subscription calls cap reached.*re-run to resume/);
  assert.equal(execs().length, 1); assert.equal(rows().length, 2);
  ctx.p.setConfig({ ai: { limits: { max_calls: null } } });
  const r2 = await run(); assert.equal(out(r2).analyzed, 4); assert.equal(execs().length, 3, 'only the 4 pending shots were sent'); assert.equal(rows().filter((a) => a.status === 'ok').length, 6);
});
test('token caps (project) and global call caps stop the run the same way', async () => {
  reset(); provider('cx', 'codex-cli', { batch_size: 2 });
  ctx.p.setConfig({ ai: { limits: { max_tokens: 30000 } } });   // call 1 uses 15.4k; the next is estimated at 15k overhead + content > the rest
  const o = out(await run()); assert.equal(o.stopped, 'usage_cap'); assert.equal(o.cap.metric, 'tokens'); assert.equal(o.analyzed, 2); assert.equal(execs().length, 1);
  reset(); provider('cx', 'codex-cli', { batch_size: 2 });
  setGlobalLimits({ max_calls: spendSummary(ctx.p).subscription.global.calls + 2 });
  const g = out(await run()); assert.equal(g.stopped, 'usage_cap'); assert.equal(g.cap.scope, 'global'); assert.equal(g.analyzed, 4); assert.equal(execs().length, 2);
  setGlobalLimits({ max_calls: null });
});

test('rate limit: the stage pauses in a resumable rate_limited state with a clear message, no retries, nothing recorded as failed shots', async () => {
  reset(); provider('cx', 'codex-cli', { max_retries: 3 });
  events.length = 0; shim.scenario({ mode: 'rate_limit' });
  const r = await run(); const o = out(r);
  assert.equal(o.partial, true); assert.equal(o.stopped, 'rate_limited'); assert.match(o.message, /paused \(rate limited\).*usage limit.*re-run to resume/s);
  assert.equal(execs().length, 1, 'the second batch is not even attempted'); assert.equal(rows().length, 0, 'no error rows');
  assert.ok(o.rate_limit.message.includes("You've hit your usage limit"));
  assert.ok(events.some((e) => e.type === 'stage.rate_limited'));
  const items = await runStages(ctx.p, ['analyze'], {}); assert.equal(items.find((i) => i.stage === 'analyze').stopped, 'rate_limited');
  shim.reset();
  const r2 = await run(); assert.equal(out(r2).analyzed, 6);
});
test('auth failure is fatal for the run, shown verbatim once, and does not hammer the CLI or mark shots as failed', async () => {
  reset(); shim.scenario({ mode: 'auth' });
  const r = await run();
  assert.equal(r.status, 'failed'); assert.match(r.error, /401 Unauthorized/); assert.match(r.error, /codex login/);
  assert.equal(execs().length, 1); assert.equal(rows().length, 0);
  shim.reset();
});

test('estimate: calls = ceil(shots/batch), tokens include the per-call overhead, time estimate, USD is null (never $0) and labelled subscription; call/token caps are checked', async () => {
  reset();
  const e = estimateAnalyze(ctx.p);
  assert.equal(e.billing_mode, 'subscription'); assert.equal(e.calls, 2); assert.equal(e.cost_usd, null);
  assert.ok(e.input_tokens >= 2 * 15000); assert.ok(e.est_seconds > 0);
  assert.ok(e.assumptions.some((a) => /fixed overhead per call/.test(a)) && e.assumptions.some((a) => /no per-token charge/.test(a)) && e.assumptions.some((a) => /6 shots|4 shots per call/.test(a)));
  provider('cx', 'codex-cli', { overhead_tokens: 1000 });
  assert.ok(estimateAnalyze(ctx.p).input_tokens < 2 * 15000, 'overhead is configurable');
  provider('cx', 'codex-cli', { overhead_tokens: 15000 });
  ctx.p.setConfig({ ai: { limits: { max_calls: 1 } } });
  const t = estimateStages(ctx.p, ['analyze']);
  assert.equal(t.total.billing, 'subscription'); assert.equal(t.total.cost_usd, null); assert.deepEqual(t.total.unpriced_stages, []); assert.equal(t.total.subscription.calls, 2);
  assert.equal(t.within_usage_caps, false); assert.equal(t.usage_caps[0].metric, 'calls'); assert.equal(t.within_caps, true);
  const w = estimateStages(ctx.p, ['analyze'], { shotIds: ['shot_0001'] }); assert.equal(w.within_usage_caps, true);
});

test('claude-cli end to end: frames reach the model only as Read-able files in the per-call scratch dir; same validation, batching and accounting', async () => {
  reset(); provider('cl', 'claude-cli', { batch_size: 3, concurrency: 1 }); select('cl');
  const r = await run(); assert.equal(r.status, 'succeeded');
  const x = shim.calls('claude'); assert.equal(x.filter((c) => c.type === 'exec').length, 2);
  for (const c of x.filter((c) => c.type === 'exec')) { assert.equal(c.opts.tools, 'Read'); assert.deepEqual(c.denied, []); assert.ok(c.imagesExist.every(Boolean)); assert.ok(c.imagePaths.every((p) => p.startsWith(ctx.p.path('cache', 'cli_scratch').replace(/^\/var/, '/private/var')) || p.includes('cli_scratch'))); }
  assert.equal(rows().filter((a) => a.status === 'ok' && a.provider_id === 'cl').length, 6);
  const cs = calls(); assert.ok(cs.every((c) => c.billing_mode === 'subscription' && c.cost === null && c.tokens_in === 4 + 2400 + 1900));
  assert.equal(readdirSync(ctx.p.path('cache', 'cli_scratch')).length, 0);
  select('cx');
});
