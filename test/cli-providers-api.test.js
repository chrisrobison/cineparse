import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { isolateHome, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { installShims } from './helpers/fake-cli.js';
import { startServer } from '../src/server/server.js';
import { EventBus } from '../src/events.js';
import { Workspace } from '../src/workspace.js';
import { main } from '../src/cli/index.js';

let dir, srv, base, home, ws, slug, shim;
const api = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* text */ }
  return { status: r.status, json, text };
};
const P = () => `/api/projects/${slug}`;
const waitIdle = async () => { for (;;) { const s = (await api('GET', `${P()}/pipeline/status`)).json; if (!s.running) return s; await new Promise((r) => setTimeout(r, 100)); } };
before(async () => {
  home = isolateHome(); dir = realpathSync(tmpDir());
  process.env.VIDEO_STUDIO_ROOTS = dir;
  shim = installShims(join(dir, 'bin'));
  await makeColorVideo(join(dir, 'v.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2]]);
  ws = new Workspace(join(dir, 'projects'), { bus: new EventBus() });
  srv = await startServer({ port: 0, workspace: ws });
  base = `http://127.0.0.1:${srv.port}`;
  slug = (await api('POST', '/api/projects', { name: 'cliapi', sources: [join(dir, 'v.mp4')] })).json.project.slug;
  assert.equal((await api('POST', `${P()}/pipeline/run`, {})).status, 202); await waitIdle();
});
after(async () => { await srv.close(); ws.closeAll(); cleanup(dir); cleanup(home); });

test('API: add CLI providers (kind alias), no secrets/api key, billing_mode, validation errors, detect + test endpoints, call/token limits', async () => {
  let r = await api('POST', '/api/providers', { id: 'cx', kind: 'codex-cli', command: shim.codex, model: 'gpt-5', batch_size: 3 });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual([r.json.provider.type, r.json.provider.kind, r.json.provider.billing_mode, r.json.provider.has_api_key, r.json.provider.batch_size, r.json.provider.model], ['codex-cli', 'codex-cli', 'subscription', false, 3, 'gpt-5']);
  r = await api('POST', '/api/providers', { id: 'cl', type: 'claude-cli', command: shim.claude, allowed_tools: ['Read'] }); assert.equal(r.status, 201, r.text);
  assert.equal((await api('POST', '/api/providers', { id: 'bad', type: 'codex-cli', api_key: 'sk-1' })).status, 400);
  assert.equal((await api('POST', '/api/providers', { id: 'bad', type: 'claude-cli', allowed_tools: ['Bash'] })).status, 400);
  const list = (await api('GET', '/api/providers')).json;
  assert.ok(list.adapter_types.includes('codex-cli') && list.adapter_types.includes('claude-cli')); assert.equal(list.cli_kinds.length, 2);
  const d = await api('GET', `/api/providers/detect?kind=codex-cli&command=${encodeURIComponent(shim.codex)}`);
  assert.equal(d.status, 200); assert.equal(d.json.detected[0].installed, true); assert.equal(d.json.detected[0].logged_in, true); assert.ok(d.json.by_provider.cx.installed && d.json.by_provider.cl.installed);
  assert.ok(!/secret|example\.com/.test(d.text));
  assert.equal((await api('GET', '/api/providers/detect?kind=nope')).status, 400);
  const t = await api('POST', '/api/providers/cl/test'); assert.equal(t.json.ok, true); assert.equal(t.json.logged_in, true); assert.ok(t.json.usage.input_tokens > 0);
  assert.equal((await api('POST', '/api/providers/cx/detect')).json.installed, true);
  assert.equal((await api('PUT', '/api/ai/limits', { max_calls: 500, max_tokens: 2000000 })).json.global_limits.max_calls, 500);
  assert.equal((await api('PUT', `${P()}/ai`, { limits: { max_calls: 40, max_tokens: 900000 } })).json.limits.max_calls, 40);
  assert.equal((await api('PUT', `${P()}/ai`, { limits: { bogus: 1 } })).status, 400);
  const put = await api('PUT', `${P()}/ai`, { selection: { image_analysis: { provider: 'cx' } } });
  assert.equal(put.json.resolved.find((x) => x.capability === 'image_analysis').configured, true);
  assert.equal(put.json.resolved.find((x) => x.capability === 'image_analysis').billing_mode, 'subscription');
  await api('PUT', '/api/ai/limits', { max_calls: null, max_tokens: null }); await api('PUT', `${P()}/ai`, { limits: { max_calls: null, max_tokens: null } });
});
test('API: estimate is subscription-labelled (never $0), analyze job runs through the shim and the spend view shows calls/tokens, not dollars', async () => {
  const est = (await api('POST', `${P()}/ai/estimate`, { stages: ['analyze'] })).json;
  assert.equal(est.total.billing, 'subscription'); assert.equal(est.total.cost_usd, null); assert.equal(est.total.subscription.calls, 1); assert.ok(est.total.est_seconds > 0);
  const j = await api('POST', `${P()}/analyze`, {}); assert.equal(j.status, 202); const s = await waitIdle();
  assert.ok(!s.error);
  const sp = (await api('GET', `${P()}/ai/spend`)).json;
  assert.equal(sp.subscription.project.calls, 1); assert.equal(sp.project.total_usd, 0); assert.equal(sp.by_model[0].billing_mode, 'subscription');
  const calls = (await api('GET', `${P()}/ai/calls`)).json.calls; assert.equal(calls[0].billing_mode, 'subscription'); assert.equal(calls[0].cost, null);
});
test('CLI: providers add --kind / detect / test / limit, cost estimate and spend wording', async () => {
  const logs = [], err = []; const ol = console.log, oe = console.error; console.log = (...a) => logs.push(a.join(' ')); console.error = (...a) => err.push(a.join(' '));
  const cli = async (...args) => { logs.length = 0; err.length = 0; const code = await main([...args, '--home', join(dir, 'projects'), '--project', slug]); return { code, out: logs.join('\n'), err: err.join('\n') }; };
  try {
    let r = await cli('providers', 'add', 'cx2', '--kind', 'codex-cli', '--command', shim.codex, '--model', 'gpt-5', '--batch-size', '2', '--max-image-edge', '768', '--extra-args', '-c model_reasoning_effort=low');
    assert.equal(r.code, 0, r.err + r.out); assert.match(r.out, /subscription billing/); assert.match(r.out, /logged in/);
    r = await cli('providers', 'add', 'bad', '--kind', 'claude-cli', '--allowed-tool', 'Bash'); assert.equal(r.code, 1); assert.match(r.err, /not permitted/);
    r = await cli('providers', 'detect', '--kind', 'codex-cli', '--command', shim.codex, '--json'); assert.equal(r.code, 0); assert.equal(JSON.parse(r.out)[0].logged_in, true);
    r = await cli('providers', 'list'); assert.match(r.out, /CLI login/);
    r = await cli('providers', 'test', 'cx2'); assert.equal(r.code, 0); assert.match(r.out, /^ok .*15000 in/);
    r = await cli('providers', 'limit', 'max_calls', '1000'); assert.equal(r.code, 0); assert.match(r.out, /1000/);
    r = await cli('providers', 'limit', '-p', slug, 'max_tokens', '5000000'); assert.equal(r.code, 0);
    r = await cli('cost', 'estimate', '--stages', 'analyze', '--provider', 'cx2', '--force'); assert.equal(r.code, 0);
    assert.match(r.out, /subscription usage \(no per-token charge/); assert.ok(!/\$0\b/.test(r.out), r.out); assert.match(r.out, /subscription/);
    r = await cli('analyze', '--provider', 'cx2', '--dry-run', '--force', '--max-cost', '0'); assert.equal(r.code, 0, 'a USD budget does not block subscription runs');
    r = await cli('analyze', '--provider', 'cx2', '--force'); assert.equal(r.code, 0, r.err + r.out);
    r = await cli('spend'); assert.match(r.out, /subscription \(CLI\) usage/); assert.match(r.out, /\bsubscription\b/);
    await cli('providers', 'limit', 'max_calls', 'none');
  } finally { console.log = ol; console.error = oe; }
});
