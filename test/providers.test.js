import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { startMock } from './helpers/mock-openai.js';
import { isolateHome, addMockProvider, SELECT_ALL, newProject, tmpDir } from './helpers/semantic.js';
import { cleanup } from './helpers.js';
import { adapterFor } from '../src/providers/index.js';
import { upsertProvider, getProviderRecord, maskProvider, providersFile, MASK } from '../src/providers/store.js';
import { requireClient, optionalClient, resolveAll, readRaw } from '../src/providers/gateway.js';
import { computeCost } from '../src/providers/spend.js';
import { ProviderNotConfigured } from '../src/providers/errors.js';
import { Semaphore } from '../src/providers/http.js';

let mock, home, dir, ctx;
const SECRET = 'sk-test-secret-123456';
before(async () => {
  home = isolateHome(); dir = tmpDir();
  mock = await startMock({ apiKey: SECRET });
  addMockProvider(mock, { apiKey: SECRET });
  ctx = await newProject(dir, 'prov', []);
  ctx.p.setSelection(SELECT_ALL);
});
after(async () => { await mock.close(); ctx.ws.closeAll(); cleanup(dir); cleanup(home); });
const rec = () => getProviderRecord('mock');

test('providers file is mode 0600 and the API view masks the key', () => {
  assert.equal(statSync(providersFile()).mode & 0o777, 0o600);
  const m = maskProvider(rec());
  assert.equal(m.api_key, MASK); assert.equal(m.has_api_key, true); assert.equal(m.key_source, 'file');
  assert.ok(!JSON.stringify(m).includes(SECRET));
  upsertProvider({ id: 'mock', api_key: MASK });   // echoing the mask back keeps the stored key
  assert.equal(rec().api_key, SECRET);
});
test('env var key wins over the stored key and is never written to disk', () => {
  process.env.VIDEO_STUDIO_KEY_ENVP = 'env-secret-xyz-999';
  upsertProvider({ id: 'envp', base_url: mock.url, capabilities: ['text_generation'] }, { create: true });
  const m = maskProvider(getProviderRecord('envp'));
  assert.equal(m.key_source, 'env'); assert.equal(m.has_api_key, true);
  assert.ok(!readFileSync(providersFile(), 'utf8').includes('env-secret-xyz-999'));
  delete process.env.VIDEO_STUDIO_KEY_ENVP;
});
test('connection test: ok with a good key; auth failure is reported (not thrown) with a bad key', async () => {
  const ok = await adapterFor(rec()).testConnection();
  assert.equal(ok.ok, true); assert.ok(ok.models.includes('mock-vision'));
  upsertProvider({ id: 'badkey', base_url: mock.url, api_key: 'wrong-key-0000', capabilities: ['text_generation'] }, { create: true });
  const bad = await adapterFor(getProviderRecord('badkey')).testConnection();
  assert.equal(bad.ok, false); assert.equal(bad.auth_ok, false); assert.ok(!bad.message.includes('wrong-key-0000'));
});
test('json mode falls back json_schema -> json_object -> none and remembers it', async () => {
  const m2 = await startMock({ jsonSchemaSupported: false, jsonObjectSupported: false });
  upsertProvider({ id: 'nojson', base_url: m2.url, capabilities: ['text_generation'], max_retries: 0 }, { create: true });
  const a = adapterFor(getProviderRecord('nojson'));
  const r = await a.generateText({ model: 'm', prompt: 'You must answer with a JSON object', system: 'x', jsonSchema: { name: 'x', schema: { type: 'object' } } });
  assert.equal(r.json_mode, 'none'); assert.equal(m2.calls.chat, 3);
  await a.generateText({ model: 'm', prompt: 'again', jsonSchema: { name: 'x', schema: { type: 'object' } } });
  assert.equal(m2.calls.chat, 4, 'second call goes straight to the learned mode');
  await m2.close();
});
test('retries with backoff on 429/500; gives up with a readable error; 400 is not retried', async () => {
  const b = mock.calls.chat;
  mock.failures.push({ status: 429 }, { status: 500 });
  const r = await adapterFor(rec()).generateText({ model: 'm', prompt: 'hi' });
  assert.equal(r.attempts, 3); assert.equal(mock.calls.chat - b, 3);
  mock.failures.push({ status: 503 }, { status: 503 }, { status: 503 });
  await assert.rejects(adapterFor(rec()).generateText({ model: 'm', prompt: 'hi' }), /HTTP 503/);
  const b2 = mock.calls.chat;
  mock.failures.push({ status: 400, body: { error: { message: 'bad request body' } } });
  await assert.rejects(adapterFor(rec()).generateText({ model: 'm', prompt: 'hi' }), /bad request body/);
  assert.equal(mock.calls.chat - b2, 1);
});
test('timeout and abort', async () => {
  const m2 = await startMock({ delayMs: 400 });
  upsertProvider({ id: 'slow', base_url: m2.url, capabilities: ['text_generation'], timeout_ms: 100, max_retries: 0 }, { create: true });
  await assert.rejects(adapterFor(getProviderRecord('slow')).generateText({ model: 'm', prompt: 'x' }), /timed out/);
  upsertProvider({ id: 'slow', timeout_ms: 5000 });
  const ac = new AbortController(); setTimeout(() => ac.abort(), 50);
  await assert.rejects(adapterFor(getProviderRecord('slow')).generateText({ model: 'm', prompt: 'x', signal: ac.signal }), (e) => e.name === 'AbortError' || /abort/i.test(e.message));
  await m2.close();
});
test('concurrency limit is enforced', async () => {
  const m2 = await startMock({ delayMs: 60 });
  upsertProvider({ id: 'conc', base_url: m2.url, capabilities: ['text_generation'], concurrency: 2 }, { create: true });
  const a = adapterFor(getProviderRecord('conc'));
  await Promise.all(Array.from({ length: 8 }, () => a.generateText({ model: 'm', prompt: 'x' })));
  assert.equal(m2.maxInflight, 2);
  await m2.close();
  const s = new Semaphore(1); let cur = 0, max = 0;
  await Promise.all(Array.from({ length: 5 }, () => s.run(async () => { cur++; max = Math.max(max, cur); await new Promise((r) => setTimeout(r, 5)); cur--; })));
  assert.equal(max, 1);
});
test('cost: price table; unknown price gives null (never guessed)', () => {
  assert.equal(computeCost({ input_per_1m: 1, output_per_1m: 2 }, { inputTokens: 1_000_000, outputTokens: 500_000 }).cost, 2);
  assert.equal(computeCost(null, { inputTokens: 10, outputTokens: 10 }).cost, null);
  assert.equal(computeCost({ per_minute: 0.006 }, { audioSeconds: 600 }).cost, 0.06);
});
test('AiClient.call records provider_calls (tokens, cost, duration) and a compressed raw response without the key', async () => {
  const c = requireClient(ctx.p, 'text_generation', { stage: 'test' });
  const r = await c.call('generateText', { prompt: 'hello', system: 's' }, { estimate: { inputTokens: 10, outputTokens: 10 } });
  const row = ctx.p.db.get('SELECT * FROM provider_calls WHERE id=?', r.call_id);
  assert.equal(row.status, 'ok'); assert.equal(row.tokens_in, 120); assert.equal(row.tokens_out, 300); assert.ok(row.cost > 0); assert.match(row.response_path, /\.json\.gz$/);
  const raw = readRaw(ctx.p, row.id);
  assert.ok(raw.response); assert.ok(!JSON.stringify(raw).includes(SECRET));
  upsertProvider({ id: 'nopr', base_url: mock.url, api_key: SECRET, capabilities: ['text_generation'] }, { create: true });
  ctx.p.setSelection({ ...SELECT_ALL, text_generation: { provider: 'nopr', model: 'm' } });
  const r2 = await requireClient(ctx.p, 'text_generation').call('generateText', { prompt: 'x' });
  assert.equal(ctx.p.db.get('SELECT cost FROM provider_calls WHERE id=?', r2.call_id).cost, null);
  ctx.p.setSelection(SELECT_ALL);
});
test('no provider selected: optionalClient is null, requireClient throws PROVIDER_NOT_CONFIGURED', () => {
  const p2 = ctx.ws.create('noprov');
  assert.equal(optionalClient(p2, 'image_analysis'), null);
  assert.throws(() => requireClient(p2, 'image_analysis'), (e) => e instanceof ProviderNotConfigured && e.code === 'PROVIDER_NOT_CONFIGURED');
  assert.ok(resolveAll(p2).every((x) => x.configured === false && x.reason));
});
test('generation / video-analysis adapters throw NOT_IMPLEMENTED (interfaces only)', () => {
  const a = adapterFor(rec());
  for (const m of ['generateImage', 'generateVideo', 'analyzeVideo']) assert.throws(() => a[m](), (e) => e.code === 'NOT_IMPLEMENTED');
});
test('secrets never appear anywhere in the project directory or the project.json export', async () => {
  const { exportProject } = await import('../src/exporters/index.js');
  await exportProject(ctx.p, 'json');
  const hits = [];
  const walk = (d) => { for (const n of readdirSync(d, { withFileTypes: true })) { const f = join(d, n.name); if (n.isDirectory()) walk(f); else if (readFileSync(f).includes(SECRET)) hits.push(f); } };
  walk(ctx.p.dir);
  assert.deepEqual(hits, []);
  assert.ok(readFileSync(providersFile(), 'utf8').includes(SECRET), 'sanity: the key lives only in the user-level file');
});
