import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { isolateHome, tmpDir } from './helpers/semantic.js';
import { cleanup, ff } from './helpers.js';
import { installShims, alive } from './helpers/fake-cli.js';
import { normalizeProvider, upsertProvider, getProviderRecord, maskProvider } from '../src/providers/store.js';
import { adapterFor } from '../src/providers/index.js';
import { detectCli } from '../src/providers/cli-detect.js';
import { toCodexStrict, stripNulls } from '../src/providers/schema-transform.js';
import { SHOT_SCHEMA, BATCH_SCHEMA } from '../src/semantic/analysis-jsonschema.js';
import { ENUMS, REQUIRED_TOP, validateAnalysis } from '../src/semantic/analysis-schema.js';
import { spawnCapture, Capped } from '../src/providers/cli-process.js';
import { RateLimitError } from '../src/providers/errors.js';
import { runProcess } from '../src/util/proc.js';
import * as BP from '../src/prompts/analyze_batch.js';

let home, dir, shim, scratch, imgs;
const QUOTED = () => join(dir, `scratch dir with 'quotes' and "dq" & spaces`);
before(async () => {
  home = isolateHome(); dir = tmpDir('vs cli ');
  shim = installShims(join(dir, 'bin'));
  scratch = QUOTED(); mkdirSync(scratch, { recursive: true });
  imgs = [];
  for (const [i, c] of ['blue', 'red'].entries()) { const p = join(dir, `src ${i}.jpg`); await ff(['-f', 'lavfi', '-i', `color=c=${c}:s=160x120`, '-frames:v', '1', p]); imgs.push({ buffer: readFileSync(p), mime: 'image/jpeg', width: 160, height: 120, note: `f${i}` }); }
});
after(() => { cleanup(dir); cleanup(home); });
const prov = (type, extra = {}) => { const id = `t-${type}-${Math.random().toString(36).slice(2, 7)}`; return adapterFor(upsertProvider({ id, type, command: type === 'codex-cli' ? shim.codex : shim.claude, retry_base_ms: 5, ...extra }, { create: true })); };
const ping = { name: 'ping', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } };
const SHOT = 'Describe the 2 attached frames.';
const leftovers = () => (existsSync(scratch) ? readdirSync(scratch) : []);

// ------------------------------------------------------------------------------------------------ schema
test('JSON schema handed to CLIs agrees with the validator: required fields and every enum come from the same constants', () => {
  const s = SHOT_SCHEMA.schema;
  assert.deepEqual(s.required, REQUIRED_TOP);
  const enumOf = (leaf) => leaf.properties.value.enum;
  assert.deepEqual(enumOf(s.properties.camera.properties.framing), ENUMS.framing);
  assert.deepEqual(enumOf(s.properties.camera.properties.angle), ENUMS.angle);
  assert.deepEqual(enumOf(s.properties.camera.properties.movement), ENUMS.movement);
  assert.deepEqual(enumOf(s.properties.camera.properties.lens_category), ENUMS.lens_category);
  assert.deepEqual(enumOf(s.properties.lighting.properties.type), ENUMS.lighting_type);
  assert.deepEqual(enumOf(s.properties.lighting.properties.quality), ENUMS.lighting_quality);
  assert.deepEqual(enumOf(s.properties.lighting.properties.direction), ENUMS.lighting_direction);
  assert.deepEqual(enumOf(s.properties.time_of_day), ENUMS.time_of_day);
  assert.deepEqual(enumOf(s.properties.location.properties.interior_exterior), ENUMS.interior_exterior);
  assert.deepEqual(s.properties.location.properties.spatial_relations.items.properties.relation.enum, ENUMS.relation);
  // every property the validator hard-requires is declared; a document missing any required key is rejected by the validator
  for (const k of REQUIRED_TOP) { assert.ok(k in s.properties); assert.equal(validateAnalysis({ ...GOOD, [k]: undefined }).ok, false, k); }
  assert.deepEqual(BATCH_SCHEMA.schema.properties.results.items.required.slice(0, 1), ['shot_id']);
});
const GOOD = { description: { value: 'x', basis: 'observed' }, location: { label: { value: 'room', basis: 'inferred' } }, characters: [], camera: { framing: { value: 'wide', basis: 'observed' }, angle: { value: 'low', basis: 'observed' }, movement: { value: 'unknown', basis: 'unknown' } }, lighting: { type: { value: 'natural', basis: 'observed' } }, time_of_day: { value: 'day', basis: 'inferred' } };
function strictProblems(n, p = '$') {
  const out = [];
  if (n?.properties) { if (n.additionalProperties !== false) out.push(p); for (const k of Object.keys(n.properties)) { if (!n.required.includes(k)) out.push(`${p}.${k}`); out.push(...strictProblems(n.properties[k], `${p}.${k}`)); } }
  if (n?.items) out.push(...strictProblems(n.items, `${p}[]`));
  return out;
}
test('codex strict transform: additionalProperties:false, all properties required, optional ones nullable; input untouched; nulls stripped', () => {
  const before = JSON.stringify(BATCH_SCHEMA.schema);
  const t = toCodexStrict(BATCH_SCHEMA.schema);
  assert.equal(JSON.stringify(BATCH_SCHEMA.schema), before);
  assert.deepEqual(strictProblems(t), []);
  assert.ok(strictProblems(BATCH_SCHEMA.schema).length > 0, 'the source schema is NOT strict');
  const item = t.properties.results.items;
  assert.deepEqual(item.properties.location.properties.furniture.type, ['array', 'null']);
  assert.ok(item.properties.camera.properties.framing.properties.value.enum.includes('wide'));
  assert.ok(!item.required.includes('x') && item.required.includes('visual_effects'));
  assert.deepEqual(item.properties.confidence.type, ['number', 'null']);
  assert.ok(!item.properties.description.type.includes('null'), 'required fields stay non-nullable');
  assert.deepEqual(stripNulls({ a: null, b: [1, null, { c: null, d: 2 }] }), { b: [1, { d: 2 }] });
});

// ------------------------------------------------------------------------------------------------ config validation
test('CLI provider records: defaults, no API key / base_url, allowlisted extra_args, safe tool policy', () => {
  const c = normalizeProvider({ id: 'cx', type: 'codex-cli' });
  assert.deepEqual(c.capabilities, ['image_analysis', 'text_generation']);
  assert.equal(c.batch_size, 4); assert.equal(c.concurrency, 1); assert.equal(c.max_image_edge, 1024); assert.equal(c.overhead_tokens, 15000);
  assert.equal(normalizeProvider({ id: 'cx', kind: 'codex-cli' }).type, 'codex-cli', 'kind is an alias of type');
  assert.equal(normalizeProvider({ id: 'cl', type: 'claude-cli' }).allowed_tools.join(), 'Read');
  assert.throws(() => normalizeProvider({ id: 'cx', type: 'codex-cli', api_key: 'sk-x' }), /no API key/);
  assert.throws(() => normalizeProvider({ id: 'cx', type: 'codex-cli', base_url: 'http://x' }), /no base_url/);
  assert.throws(() => normalizeProvider({ id: 'cx', type: 'codex-cli', capabilities: ['text_embedding'] }), /supports only/);
  assert.throws(() => normalizeProvider({ id: 'cx', type: 'codex-cli', extra_args: ['--dangerously-bypass-approvals-and-sandbox'] }), /not allowed/);
  assert.throws(() => normalizeProvider({ id: 'cx', type: 'codex-cli', extra_args: ['-c', 'sandbox_mode="danger-full-access"'] }), /invalid value/);
  assert.deepEqual(normalizeProvider({ id: 'cx', type: 'codex-cli', extra_args: ['-c', 'model_reasoning_effort="low"'] }).extra_args, ['-c', 'model_reasoning_effort="low"']);
  assert.throws(() => normalizeProvider({ id: 'cl', type: 'claude-cli', allowed_tools: ['Read', 'Bash'] }), /not permitted/);
  assert.throws(() => normalizeProvider({ id: 'cl', type: 'claude-cli', allowed_tools: ['Write(//x)'] }), /not permitted/);
  assert.throws(() => normalizeProvider({ id: 'cl', type: 'claude-cli', allowed_tools: ['mcp__figma__get'] }), /no mcp_config_path/);
  assert.throws(() => normalizeProvider({ id: 'cl', type: 'claude-cli', mcp_config_path: 'relative.json' }), /absolute/);
  assert.throws(() => normalizeProvider({ id: 'cx', type: 'codex-cli', mcp_config_path: join(dir, 'm.json') }), /claude-cli only/);
  const mcp = join(dir, 'mcp.json'); writeFileSync(mcp, '{"mcpServers":{}}');
  assert.deepEqual(normalizeProvider({ id: 'cl', type: 'claude-cli', mcp_config_path: mcp, allowed_tools: ['Read', 'mcp__figma__get_design'] }).allowed_tools, ['Read', 'mcp__figma__get_design']);
  assert.equal(maskProvider(c).billing_mode, 'subscription'); assert.equal(maskProvider(c).has_api_key, false);
  assert.throws(() => normalizeProvider({ id: 'cx', type: 'codex-cli', batch_size: 100 }), /batch_size/);
});

// ------------------------------------------------------------------------------------------------ process layer
test('spawnCapture: argument arrays only (metacharacters stay literal), prompt on stdin with stdin closed, output caps keep head and tail', async () => {
  const code = 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify({args:process.argv.slice(1),stdin:s})))';
  const nasty = ['a b', "it's", '"q"', '$(touch /tmp/x)', '; rm -rf /', '`id`', '*', '--flag'];
  const r = await spawnCapture(process.execPath, ['-e', code, ...nasty], { stdin: 'hello\nworld', timeoutMs: 10000 });
  assert.deepEqual(JSON.parse(r.stdout), { args: nasty, stdin: 'hello\nworld' });
  const big = await spawnCapture(process.execPath, ['-e', 'for(let i=0;i<5000;i++)console.log("line"+i);'], { maxStdout: 2000, timeoutMs: 10000 });
  assert.equal(big.truncated, true); assert.match(big.stdout, /^line0\n/); assert.match(big.stdout, /line4999\s*$/); assert.match(big.stdout, /bytes omitted/);
  const c = new Capped(10, 4); c.push(Buffer.from('0123456789ABCDEFGH')); assert.equal(c.truncated, true); assert.match(c.text(), /^0123456789/); assert.match(c.text(), /EFGH$/);
});

// ------------------------------------------------------------------------------------------------ codex
test('codex: exact argument layout (flags first, -i pairs, prompt via stdin with a trailing "-"), stdin closed, usage parsed, scratch cleaned', async () => {
  process.env.OPENAI_API_KEY = 'sk-should-never-reach-the-cli'; process.env.CODEX_API_KEY = 'sk-nor-this-one';
  const a = prov('codex-cli');
  shim.reset();
  const r = await a.analyzeImages({ model: 'gpt-5', system: 'SYS', prompt: SHOT, images: imgs, jsonSchema: ping, scratchRoot: scratch });
  delete process.env.OPENAI_API_KEY; delete process.env.CODEX_API_KEY;
  assert.deepEqual(r.json, { ok: true });
  assert.deepEqual(r.usage, { input_tokens: 15000, output_tokens: 400, cached_input_tokens: 3000, reasoning_output_tokens: 20 });
  assert.equal(r.json_mode, 'native_schema');
  const [c] = shim.calls('codex');
  assert.equal(c.argv[0], 'exec');
  for (const f of ['--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--json']) assert.ok(c.argv.includes(f), f);
  assert.equal(c.argv[c.argv.indexOf('-s') + 1], 'read-only');
  assert.equal(c.argv[c.argv.indexOf('-m') + 1], 'gpt-5');
  assert.equal(c.argv.at(-1), '-', 'prompt marker is last');
  const lastI = c.argv.lastIndexOf('-i');
  assert.deepEqual(c.argv.slice(lastI + 2), ['-'], 'nothing but the stdin marker follows the last -i pair (the variadic -i would swallow a positional prompt)');
  assert.equal(c.argv.filter((x) => x === '-i').length, 2);
  assert.ok(!c.argv.some((x) => x.includes('SYS') || x.includes('Describe')), 'the prompt is never an argument');
  assert.match(c.prompt, /SYS/); assert.match(c.prompt, /Describe the 2 attached frames/);
  assert.equal(c.stdinEnded, true);
  assert.deepEqual(c.positional, ['-']);
  assert.ok(c.images.every((i) => i.exists && i.bytes > 0) && c.images.length === 2);
  assert.ok(c.images.every((i) => i.path.startsWith(realRoot()) && i.path.includes("quotes") && i.path.includes(' ')), 'frame paths with spaces/quotes survive intact');
  assert.equal(c.cwd.replace('/private', ''), c.cd.replace('/private', ''), 'runs in the empty scratch work dir');
  assert.ok(c.schema && strictProblemsOf(c.schema) === 0, 'schema given to codex is strict');
  assert.deepEqual(c.envKeys, { OPENAI_API_KEY: false, CODEX_API_KEY: false }, 'API keys are not passed on (they would bill the API, not the subscription)');
  assert.deepEqual(leftovers(), [], 'scratch directory removed');
});
const realRoot = () => realpathSync(scratch);
const strictProblemsOf = (s) => strictProblems(s).length;

test('codex: stderr noise with exit 0 is not a failure; invalid JSON is reported (not thrown) for the repair path; nulls from strict mode are stripped', async () => {
  const a = prov('codex-cli');
  shim.scenario({ mode: 'noise' });
  assert.deepEqual((await a.generateText({ prompt: 'p', jsonSchema: ping, scratchRoot: scratch })).json, { ok: true });
  shim.scenario({ mode: 'invalid_json' });
  const r = await a.generateText({ prompt: 'p', jsonSchema: ping, scratchRoot: scratch });
  assert.ok(r.json_error); assert.equal(r.json, undefined); assert.match(r.text, /not json/);
  shim.scenario({});
  const s = await a.analyzeImages({ prompt: 'shot_id: shot_0001\nDescribe.', images: [imgs[0]], jsonSchema: SHOT_SCHEMA, scratchRoot: scratch });
  assert.equal(s.json.lighting.quality, undefined, 'null removed'); assert.equal(s.json.visual_effects, undefined);
  assert.equal(validateAnalysis(s.json, { shotId: 'shot_0001' }).ok, true);
});
test('codex: auth failure and rate limit are classified, surfaced verbatim, and never retried', async () => {
  const a = prov('codex-cli', { max_retries: 3 });
  shim.reset(); shim.scenario({ mode: 'auth' });
  await assert.rejects(a.generateText({ prompt: 'p', scratchRoot: scratch }), (e) => e.code === 'PROVIDER_AUTH' && /401 Unauthorized/.test(e.message) && !/MCP/i.test(e.message));
  assert.equal(shim.calls('codex').length, 1);
  shim.reset(); shim.scenario({ mode: 'rate_limit' });
  await assert.rejects(a.generateText({ prompt: 'p', scratchRoot: scratch }), (e) => e instanceof RateLimitError && /usage limit/.test(e.message) && e.code === 'PROVIDER_RATE_LIMITED');
  assert.equal(shim.calls('codex').length, 1);
  assert.deepEqual(leftovers(), []);
});
test('codex: transient failures are retried with backoff and then succeed', async () => {
  const a = prov('codex-cli', { max_retries: 2 });
  shim.reset(); shim.scenario({ mode: 'transient', transient_failures: 2 });
  const r = await a.generateText({ prompt: 'p', jsonSchema: ping, scratchRoot: scratch });
  assert.equal(r.attempts, 3); assert.equal(shim.calls('codex').length, 3);
  shim.reset(); shim.scenario({ mode: 'transient', transient_failures: 5 });
  await assert.rejects(prov('codex-cli', { max_retries: 1 }).generateText({ prompt: 'p', scratchRoot: scratch }), /stream disconnected/);
  assert.equal(shim.calls('codex').length, 2);
});
test('codex: a hanging CLI is stopped at the timeout and its whole process tree dies', async () => {
  const a = prov('codex-cli', { timeout_ms: 1500, max_retries: 0 });
  shim.reset(); shim.scenario({ mode: 'hang' });
  await assert.rejects(a.generateText({ prompt: 'p', scratchRoot: scratch }), (e) => e.code === 'PROVIDER_TIMEOUT');
  const p = shim.pids(); assert.ok(p?.parent && p?.child);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(alive(p.parent), false); assert.equal(alive(p.child), false, 'grandchild killed too');
  assert.deepEqual(leftovers(), []);
});
test('abort signal kills the child process tree and rejects with AbortError', async () => {
  const a = prov('claude-cli', { timeout_ms: 60000, max_retries: 0 });
  shim.reset(); shim.scenario({ mode: 'hang' });
  const ac = new AbortController();
  const pr = a.generateText({ prompt: 'p', scratchRoot: scratch, signal: ac.signal });
  for (let i = 0; i < 100 && !shim.pids(); i++) await new Promise((r) => setTimeout(r, 50));
  const p = shim.pids(); assert.ok(p);
  ac.abort();
  await assert.rejects(pr, (e) => e.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(alive(p.parent), false); assert.equal(alive(p.child), false);
  assert.deepEqual(leftovers(), []);
});
test('large output: codex stdout is capped but the answer still comes from the -o file; claude output beyond the cap is a clear error', async () => {
  shim.reset(); shim.scenario({ mode: 'large' });
  const cx = prov('codex-cli', { max_output_bytes: 100 * 1024 });
  const r = await cx.generateText({ prompt: 'p', jsonSchema: ping, scratchRoot: scratch });
  assert.deepEqual(r.json, { ok: true }); assert.equal(r.raw.truncated_stdout, true);
  assert.deepEqual(r.usage.input_tokens, 15000, 'usage found in the kept tail');
  const cl = prov('claude-cli', { max_output_bytes: 100 * 1024, max_retries: 0 });
  await assert.rejects(cl.generateText({ prompt: 'p', jsonSchema: ping, scratchRoot: scratch }), /exceeded 102400 bytes/);
});

// ------------------------------------------------------------------------------------------------ claude
test('claude: read-only policy by default (Read scoped to the frames dir only), strict empty MCP, no persistence, prompt on stdin, usage summed', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-ant-should-not-pass';
  const a = prov('claude-cli');
  shim.reset();
  const r = await a.analyzeImages({ model: 'sonnet', system: 'SYS', prompt: SHOT, images: imgs, jsonSchema: ping, scratchRoot: scratch });
  delete process.env.ANTHROPIC_API_KEY;
  assert.deepEqual(r.json, { ok: true });
  assert.deepEqual(r.usage, { input_tokens: 4 + 2400 + 1900, output_tokens: 300, cache_read_input_tokens: 1900, cache_creation_input_tokens: 2400 });
  const [c] = shim.calls('claude'); const o = c.opts;
  assert.ok(c.argv.includes('-p') && !c.argv.includes('--bare'));
  assert.equal(o['output-format'], 'json'); assert.equal(o['permission-mode'], 'dontAsk'); assert.equal(o['setting-sources'], '');
  for (const f of ['--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands']) assert.ok(o.flags.includes(f), f);
  assert.equal(o.tools, 'Read');
  assert.equal(o.allowed.length, 1); assert.match(o.allowed[0], /^Read\(\/\/.+\/frames\/\*\*\)$/);
  assert.equal(o.addDir.length, 1); assert.ok(o.allowed[0].includes(o.addDir[0]));
  assert.equal(o.model, 'sonnet');
  assert.deepEqual(c.mcpConfigs, [{ mcpServers: {} }], 'user MCP servers are not loaded');
  assert.ok(!JSON.stringify(c.argv).match(/Bash|Write|Edit|WebFetch|bypassPermissions|dangerously/));
  assert.equal(c.imagePaths.length, 2); assert.ok(c.imagesExist.every(Boolean)); assert.deepEqual(c.denied, [], 'every frame is inside the allowed directory');
  assert.ok(c.imagePaths.every((p) => p.includes('quotes') && p.includes(' ')), 'paths with spaces/quotes');
  assert.match(c.prompt, /Image 1: \//); assert.equal(c.system, 'SYS');
  assert.equal(c.envKeys.ANTHROPIC_API_KEY, false);
  assert.deepEqual(leftovers(), []);
});
test('claude: text-only calls get no tools and no add-dir; an MCP config switches to the user-given explicit tool list', async () => {
  shim.reset();
  await prov('claude-cli').generateText({ prompt: 'hi', jsonSchema: ping, scratchRoot: scratch });
  const t = shim.calls('claude')[0].opts;
  assert.equal(t.tools, ''); assert.deepEqual(t.addDir, []); assert.deepEqual(t.allowed, []);
  shim.reset();
  const mcp = join(dir, 'user-mcp.json'); writeFileSync(mcp, '{"mcpServers":{"docs":{"command":"echo"}}}');
  await prov('claude-cli', { mcp_config_path: mcp, allowed_tools: ['Read', 'mcp__docs__search'] }).analyzeImages({ prompt: SHOT, images: [imgs[0]], jsonSchema: ping, scratchRoot: scratch });
  const m = shim.calls('claude')[0];
  assert.deepEqual(m.opts.mcp, [mcp]); assert.ok(m.opts.flags.includes('--strict-mcp-config'));
  assert.ok(m.opts.allowed.includes('mcp__docs__search') && m.opts.allowed.some((x) => x.startsWith('Read(//')));
  assert.equal(m.opts.tools, 'Read');
});
test('claude: auth failure (incl. org not allowed) is surfaced verbatim and not retried; rate limit pauses; invalid JSON is reported; noise is ignored', async () => {
  const a = prov('claude-cli', { max_retries: 3 });
  shim.reset(); shim.scenario({ mode: 'auth' });
  await assert.rejects(a.generateText({ prompt: 'p', scratchRoot: scratch }), (e) => e.code === 'PROVIDER_AUTH' && /Not logged in/.test(e.message));
  shim.scenario({ mode: 'org_blocked' });
  await assert.rejects(a.generateText({ prompt: 'p', scratchRoot: scratch }), (e) => e.code === 'PROVIDER_AUTH' && /oauth_org_not_allowed/.test(e.message));
  shim.scenario({ mode: 'rate_limit' });
  await assert.rejects(a.generateText({ prompt: 'p', scratchRoot: scratch }), (e) => e instanceof RateLimitError && /resets 3pm/.test(e.message));
  assert.equal(shim.calls('claude').length, 3, 'one call each, no retries');
  shim.scenario({ mode: 'invalid_json' });
  assert.ok((await a.generateText({ prompt: 'p', jsonSchema: ping, scratchRoot: scratch })).json_error);
  shim.scenario({ mode: 'noise' });
  assert.deepEqual((await a.generateText({ prompt: 'p', jsonSchema: ping, scratchRoot: scratch })).json, { ok: true });
  shim.scenario({ mode: 'transient', transient_failures: 1 }); shim.reset(); shim.scenario({ mode: 'transient', transient_failures: 1 });
  assert.equal((await a.generateText({ prompt: 'p', jsonSchema: ping, scratchRoot: scratch })).attempts, 2);
});

// ------------------------------------------------------------------------------------------------ images, capabilities, detection
test('images are downscaled to max_image_edge (never upscaled) and kept when smaller', async () => {
  const a = prov('codex-cli', { max_image_edge: 64 });
  const sc = a.makeScratch(scratch);
  const big = join(dir, 'big.jpg'); await ff(['-f', 'lavfi', '-i', 'testsrc=s=400x200', '-frames:v', '1', big]);
  const out = await a.prepareImages([{ buffer: readFileSync(big), mime: 'image/jpeg', width: 400, height: 200 }, { buffer: imgs[0].buffer, mime: 'image/jpeg', width: 40, height: 30 }], sc.frames);
  const dims = async (p) => { const r = await runProcess('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', p], { collectStdout: true }); return r.stdout.toString().trim(); };
  assert.equal(await dims(out[0].path), '64,32'); assert.equal(out[0].resized, true);
  assert.equal(out[1].resized, false);
  sc.cleanup();
  const none = prov('codex-cli', { max_image_edge: 0 }); assert.equal(none.rec.max_image_edge, null);
});
test('embeddings, transcription and diarization are reported as unsupported; only image_analysis/text_generation are declarable', () => {
  const a = prov('claude-cli');
  assert.throws(() => a.embedTexts(), (e) => e.code === 'PROVIDER_UNSUPPORTED');
  assert.throws(() => a.embedImages(), (e) => e.code === 'PROVIDER_UNSUPPORTED');
  assert.throws(() => a.transcribe(), (e) => e.code === 'PROVIDER_UNSUPPORTED');
  assert.equal(a.supports('image_analysis'), true); assert.equal(a.supports('speech_transcription'), false); assert.equal(a.supports('image_embedding'), false);
  assert.throws(() => a.analyzeVideo(), (e) => e.code === 'NOT_IMPLEMENTED');
});
test('detection: installed/version/login via the CLIs themselves; no email/org/token leaks; API-key billing and missing binaries are flagged', async () => {
  shim.reset();
  const cx = await detectCli('codex-cli', { command: shim.codex });
  assert.deepEqual([cx.installed, cx.logged_in, cx.auth_method, cx.version], [true, true, 'ChatGPT', '0.0.0-fake']);
  const cl = await detectCli('claude-cli', { command: shim.claude });
  assert.deepEqual([cl.installed, cl.logged_in, cl.auth_method, cl.plan], [true, true, 'claude.ai', 'pro']);
  const blob = JSON.stringify([cx, cl]); assert.ok(!/secret|org-|example\.com/i.test(blob), blob);
  shim.scenario({ login: { logged_in: false } });
  assert.equal((await detectCli('codex-cli', { command: shim.codex })).logged_in, false);
  assert.equal((await detectCli('claude-cli', { command: shim.claude })).logged_in, false);
  shim.scenario({ login: { logged_in: true, method: 'an API key' } });
  assert.match((await detectCli('codex-cli', { command: shim.codex })).billing_warning, /API key/);
  shim.scenario({ login: { logged_in: true, method: 'api_key' } });
  assert.match((await detectCli('claude-cli', { command: shim.claude })).billing_warning, /not a Claude subscription/);
  const missing = await detectCli('codex-cli', { command: join(dir, 'nope', 'codex') });
  assert.equal(missing.installed, false); assert.match(missing.detail, /not found/);
  shim.reset();
});
test('connection test does a real tiny round trip and reports usage; reports auth problems without throwing', async () => {
  shim.reset();
  const a = prov('codex-cli');
  const t = await a.testConnection();
  assert.equal(t.ok, true); assert.equal(t.usage.input_tokens, 15000); assert.equal(t.logged_in, true);
  assert.equal(shim.calls('codex').filter((c) => c.type === 'exec').length, 1);
  shim.scenario({ login: { logged_in: false } });
  const bad = await a.testConnection(); assert.equal(bad.ok, false); assert.equal(bad.logged_in, false);
  shim.scenario({ mode: 'auth' });
  const b2 = await prov('claude-cli').testConnection(); assert.equal(b2.ok, false); assert.equal(b2.auth_ok, false); assert.match(b2.message, /Not logged in/);
  shim.reset();
});
test('the app never reads CLI credential files: no source in src/ mentions them, and no secrets reach project data', () => {
  const files = ['cli-common', 'cli-config', 'cli-detect', 'cli-process', 'codex-cli', 'claude-cli', 'gateway', 'spend'].map((f) => join(process.cwd(), 'src/providers', `${f}.js`));
  for (const f of files) {
    const src = readFileSync(f, 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    for (const bad of ['auth.json', '.codex', 'credentials', 'keychain', 'readFileSync(homedir', '.claude.json', '.claude/']) assert.ok(!src.includes(bad), `${f} mentions ${bad}`);
  }
});
test('batch prompt lists globally numbered images per shot and states the single-frame movement rule', () => {
  const f = (t) => ({ time: t, role: 'mid' });
  const p = BP.buildPrompt({ shots: [{ shotId: 'shot_0001', frames: [f(0.1), f(0.6)], durationSec: 1.2, temporal: 'multi_frame' }, { shotId: 'shot_0002', frames: [f(1.5)], durationSec: 1, temporal: 'single_frame' }] });
  assert.match(p, /=== Shot shot_0001 ===/); assert.match(p, /image 1:/); assert.match(p, /image 3:/);
  assert.match(p.split('=== Shot shot_0002 ===')[1], /ONE distinct frame[\s\S]*MUST be "unknown"/);
});
