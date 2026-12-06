// Phase 4 wiring: REST routes, CLI, stage, provider type, config validation, secrets. Fake claude/OpenArt only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { isolateHome, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { makeFakeOpenArt } from './helpers/fake-openart.js';
import { startServer } from '../src/server/server.js';
import { EventBus } from '../src/events.js';
import { Workspace } from '../src/workspace.js';
import { main } from '../src/cli/index.js';
import { runStages } from '../src/pipeline.js';
import { normalizeProvider, setGlobalLimits, globalLimits } from '../src/providers/store.js';
import { validateSettings } from '../src/config.js';

let dir, home, srv, base, ws, slug, fake;
const api = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, json, text };
};
const P = () => `/api/projects/${slug}`;
const waitIdle = async () => { const t0 = Date.now(); for (;;) { const s = (await api('GET', `${P()}/pipeline/status`)).json; if (!s.running) return s; if (Date.now() - t0 > 90000) throw new Error('job timeout'); await new Promise((r) => setTimeout(r, 100)); } };
const cli = async (...args) => {
  const logs = [], err = []; const ol = console.log, oe = console.error; console.log = (...a) => logs.push(a.join(' ')); console.error = (...a) => err.push(a.join(' '));
  try { const code = await main([...args, '--home', join(dir, 'projects'), '--project', slug]); return { code, out: logs.join('\n'), err: err.join('\n') }; } finally { console.log = ol; console.error = oe; }
};

before(async () => {
  home = isolateHome(); dir = realpathSync(tmpDir());
  process.env.VIDEO_STUDIO_ROOTS = dir;
  fake = await makeFakeOpenArt(dir);
  process.env.FAKE_OPENART_STATE = fake.file;
  await makeColorVideo(join(dir, 'v.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2]]);
  ws = new Workspace(join(dir, 'projects'), { bus: new EventBus() });
  srv = await startServer({ port: 0, workspace: ws });
  base = `http://127.0.0.1:${srv.port}`;
  slug = (await api('POST', '/api/projects', { name: 'genapi', sources: [join(dir, 'v.mp4')] })).json.project.slug;
  const p = ws.open(slug);
  p.setConfig({ generation: { claude_command: fake.command, poll_seconds: 0, block_retry_seconds: 0, download: { max_bytes: 50e6, allow_hosts: ['127.0.0.1'], timeout_ms: 20000 } } });
  await runStages(p, ['probe', 'detect', 'frames']);
});
after(async () => { await srv.close?.(); ws.closeAll(); await fake.close(); cleanup(dir); cleanup(home); delete process.env.FAKE_OPENART_STATE; });

test('config validation: generation keys are checked, secrets are not accepted anywhere', () => {
  assert.throws(() => validateSettings({ generation: { concurrency: 99 } }), /concurrency/);
  assert.throws(() => validateSettings({ generation: { api_key: 'x' } }), /unknown key/);
  assert.throws(() => validateSettings({ generation: { download: { allow_hosts: ['http://x'] } } }), /allow_hosts/);
  assert.throws(() => validateSettings({ generation: { models: { image_to_video: { model: 'a b' } } } }), /models/);
  validateSettings({ generation: { max_credits: 100, project_id: 'npPMpcQQPdszkyZQTfX5' } });
});

test('provider type openart: no key/base_url, generation capabilities only, global max_credits', () => {
  const r = normalizeProvider({ id: 'openart', type: 'openart' });
  assert.deepEqual(r.capabilities, ['image_generation', 'video_generation']);
  assert.throws(() => normalizeProvider({ id: 'openart', type: 'openart', api_key: 'k' }), /no base_url or API key/);
  assert.throws(() => normalizeProvider({ id: 'o2', type: 'openai-compatible', base_url: 'http://x/v1', capabilities: ['video_generation'] }), /implemented capabilities/);
  setGlobalLimits({ max_credits: 500 }); assert.equal(globalLimits().max_credits, 500); setGlobalLimits({ max_credits: null });
});

test('REST: capabilities advertise generation; balance, projects, models, profiles refresh', async () => {
  assert.equal((await api('GET', '/api/capabilities')).json.generation.implemented, true);
  const bal = (await api('GET', `${P()}/openart/balance`)).json;
  assert.ok(bal.balance > 0); assert.ok(!/@/.test(JSON.stringify(bal)), 'no email');
  assert.ok((await api('GET', `${P()}/openart/projects`)).json.projects.length >= 1);
  const rf = (await api('POST', `${P()}/openart/profiles/refresh`, { forms: 'defaults' })).json;
  assert.ok(rf.models > 0 && rf.profiles.length > 0, JSON.stringify(rf));
  const m = (await api('GET', `${P()}/openart/models`)).json; assert.ok(m.models.length > 0 && m.fetched_at);
  const pr = (await api('GET', `${P()}/openart/profiles`)).json.profiles; assert.ok(pr.every((x) => x.id.startsWith('openart:')));
});

test('REST: estimate -> submit gate -> job -> take; secrets/signURL never in responses', async () => {
  assert.equal((await api('POST', `${P()}/generate/estimate`, {})).status, 400);
  const e = (await api('POST', `${P()}/generate/estimate`, { shots: 'all', defaults: { prompt_kind: 'text_to_video', model: 'vivix-w1', mode: 'text2video' } }));
  // "all" is not a spec: either the whole selection works or it is a clean 400; use explicit ids
  const ids = ws.open(slug).db.all('SELECT id FROM shots ORDER BY start').map((r) => r.id);
  const est = (await api('POST', `${P()}/generate/estimate`, { shots: ids.slice(0, 2), defaults: { prompt_kind: 'text_to_video', model: 'vivix-w1', mode: 'text2video' } })).json.estimate;
  void e;
  assert.equal(est.jobs, 2); assert.ok(est.credits_total > 0 && est.expires_in_seconds > 0);
  assert.equal((await api('POST', `${P()}/generate/submit`, {})).status, 409);
  assert.equal((await api('POST', `${P()}/generate/submit`, { confirm_estimate_id: 'est_bogus' })).status, 409);
  const sub = await api('POST', `${P()}/generate/submit`, { confirm_estimate_id: est.estimate_id });
  assert.equal(sub.status, 202, sub.text); assert.equal(sub.json.jobs.length, 2); assert.equal(sub.json.confirmed.credits_total, est.credits_total);
  await waitIdle();
  const jobs = (await api('GET', `${P()}/generate/jobs?status=succeeded`)).json;
  assert.equal(jobs.total, 2); assert.ok(jobs.jobs.every((j) => j.take_ids.length === 1));
  const one = (await api('GET', `${P()}/generate/jobs/${jobs.jobs[0].id}`)).json.job; assert.equal(one.status, 'succeeded');
  const cr = (await api('GET', `${P()}/generate/credits`)).json; assert.ok(cr.cap.committed >= est.credits_total && cr.ledger.length > 0);
  assert.equal((await api('POST', `${P()}/generate/submit`, { confirm_estimate_id: est.estimate_id })).status, 409);
  assert.ok(!/signURL|put\/|sk-/.test(sub.text + JSON.stringify(jobs) + JSON.stringify(cr)));
});

test('REST: generate/video without confirm only estimates; stage generate refuses without a confirmed estimate', async () => {
  const sid = ws.open(slug).db.get('SELECT id FROM shots ORDER BY start LIMIT 1 OFFSET 2').id;
  const r = await api('POST', `${P()}/generate/video`, { shot_id: sid, prompt_kind: 'text_to_video', model: 'vivix-w1', mode: 'text2video' });
  assert.equal(r.status, 200); assert.equal(r.json.submitted, false); assert.match(r.json.next, /confirm_estimate_id/);
  const before = fake.read().submits.length;
  const res = await runStages(ws.open(slug), ['generate'], { extra: { generate: {} } });
  assert.equal(res.find((x) => x.stage === 'generate').status, 'failed');
  assert.match(res.find((x) => x.stage === 'generate').error, /confirm_estimate_id/);
  assert.equal(fake.read().submits.length, before);
  const ok = await api('POST', `${P()}/generate/video`, { confirm_estimate_id: r.json.estimate.estimate_id });
  assert.equal(ok.status, 202); await waitIdle();
  assert.equal((await api('GET', `${P()}/generate/jobs?status=succeeded`)).json.total, 3);
});

test('CLI: openart balance/profiles, generate estimate -> submit, list, credits; submit needs the id', async () => {
  let r = await cli('openart', 'balance'); assert.equal(r.code, 0); assert.match(r.out, /balance \d+/);
  r = await cli('openart', 'profiles', 'list'); assert.equal(r.code, 0); assert.match(r.out, /openart:vivix-w1:text2video/);
  const sid = ws.open(slug).db.get('SELECT id FROM shots ORDER BY start LIMIT 1').id;
  r = await cli('generate', 'estimate', '--shot', sid, '--prompt-kind', 'text_to_video', '--model', 'vivix-w1', '--mode', 'text2video', '--seed', '5', '--json');
  assert.equal(r.code, 0, r.err); const est = JSON.parse(r.out);
  r = await cli('generate', 'submit'); assert.equal(r.code, 1); assert.match(r.err, /estimate_id/);
  r = await cli('generate', 'submit', est.estimate_id); assert.equal(r.code, 0, r.err); assert.match(r.out, /succeeded 1/);
  r = await cli('generate', 'list'); assert.match(r.out, /succeeded/);
  r = await cli('generate', 'credits'); assert.match(r.out, /committed \d+/);
  r = await cli('generate', 'submit', est.estimate_id); assert.equal(r.code, 1); assert.match(r.err, /already confirmed/);
});

test('secrets: no upload signed URL or credential text in the database, project.json, logs or exports', async () => {
  const p = ws.open(slug);
  const { exportProject } = await import('../src/exporters/index.js');
  await exportProject(p, 'json');
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const bad = [];
  const scan = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const f = join(d, e.name); if (e.isDirectory()) { if (!['sources', 'generated', 'proxies', 'shots'].includes(e.name)) scan(f); } else if (statSync(f).size < 50e6 && !/\.(mp4|png|jpg|gz)$/.test(e.name)) { const t = readFileSync(f); if (t.includes('/put/') || t.includes('signURL') || t.includes('accessToken')) bad.push(f); } } };
  scan(p.dir ?? join(dir, 'projects', slug));
  assert.deepEqual(bad, []);
});
