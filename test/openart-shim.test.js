import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpDir, cleanup } from './helpers.js';
import { makeFakeOpenArt, fixture } from './helpers/fake-openart.js';
import { runShim, buildShimArgs, toolNamesOf, KNOWN_TOOLS, TOOL_PREFIX, parseToolText, expandPersisted } from '../src/providers/openart-shim.js';
import { OpenArtClient, classifyOpenArtError } from '../src/providers/openart-client.js';
import { profileFromForm, buildParams, validateAgainst, profileIdFor, parseProfileId } from '../src/providers/openart-profiles.js';

let dir, fake, client;
before(async () => {
  dir = tmpDir('vs-oa-');
  fake = await makeFakeOpenArt(dir);
  process.env.FAKE_OPENART_STATE = fake.file;
  client = new OpenArtClient({ command: fake.command, timeoutMs: 20000 });
});
after(async () => { await fake.close(); cleanup(dir); delete process.env.FAKE_OPENART_STATE; });

test('argv: only the planned tool is allowed, every other OpenArt tool is disallowed, no built-ins, policy blocks other MCP servers', () => {
  const a = buildShimArgs({ model: 'haiku', tools: ['openart_model_cost'], planFile: '/tmp/plan.json' });
  const { allowed, disallowed } = toolNamesOf(a);
  assert.deepEqual(allowed, [`${TOOL_PREFIX}openart_model_cost`]);
  assert.ok(!disallowed.includes(`${TOOL_PREFIX}openart_model_cost`));
  for (const t of ['openart_generate_image', 'openart_generate_video', 'openart_generate_video_batch', 'openart_library_delete', 'openart_upload_import']) assert.ok(disallowed.includes(TOOL_PREFIX + t), t);
  assert.equal(disallowed.length, KNOWN_TOOLS.length - 1);
  assert.equal(a[a.indexOf('--tools') + 1], '');
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(!a.includes('--bare') && !a.includes('--setting-sources') && !a.includes('--strict-mcp-config') && !a.includes('--dangerously-skip-permissions'));
  const s = JSON.parse(a[a.indexOf('--settings') + 1]);
  assert.deepEqual(s.allowedMcpServers, [{ serverUrl: 'https://mcp.openart.ai/*' }]);
  assert.match(s.hooks.PreToolUse[0].hooks[0].command, /openart-gate\.js/);
  assert.ok(a.includes('--no-session-persistence'));
});

test('read invocations never carry generate tools; generate invocations carry only the generate tool; mixing is refused', async () => {
  await client.account();
  const read = fake.read().argv_log.at(-1);
  assert.ok(!toolNamesOf(read).allowed.some((t) => /generate/.test(t)));
  await assert.rejects(() => runShim({ calls: [{ tool: 'openart_generate_video', input: {} }], mode: 'read', command: fake.command }), /not permitted/);
  await assert.rejects(() => runShim({ calls: [{ tool: 'openart_account_get', input: {} }], mode: 'generate', command: fake.command }), /not permitted/);
  await assert.rejects(() => runShim({ calls: [{ tool: 'openart_library_delete', input: {} }], mode: 'read', command: fake.command }), /not permitted/);
});

test('account: personal data is dropped; plan and catalog parse', async () => {
  const a = await client.account();
  assert.deepEqual(Object.keys(a).sort(), ['credits', 'plan', 'workspace']);
  assert.equal(a.credits, 4647);
  assert.equal(JSON.stringify(a).includes('example.invalid'), false);
  const p = await client.plan();
  assert.equal(p.parallel.videoLimit, 4);
  const c = await client.catalog();
  assert.equal(c.models.length, 3);
  assert.equal(c.models.find((m) => m.id === 'vivix-w1').modes.find((m) => m.mode === 'text2video').credits, 25);
});

test('a model that wraps an empty input is retried once by the shim contract (gate accepts the harmless wrapper of parameterless tools)', async () => {
  fake.behave({ wrap_empty: true });
  const a = await client.account();
  assert.equal(a.credits, fake.read().balance);
  fake.behave({ wrap_empty: false });
});

test('gate: a rewritten prompt is denied, the exact one goes through', async () => {
  fake.behave({ model_drift: true });
  const q = await client.quote([{ model: 'vivix-w1', mode: 'text2video', params: { prompt: 'hello world', duration: 5 } }]);
  assert.equal(q[0].credits, 25);
  const log = fake.read();
  assert.ok(log.argv_log.length > 0);
  fake.behave({ model_drift: false });
  fake.behave({ model_drift_persistent: true });
  await assert.rejects(() => client.generate({ kind: 'video', model: 'vivix-w1', mode: 'text2video', params: { prompt: 'exact words', duration: 5 } }), (e) => e.code === 'OPENART_SHIM_FAILED' && !e.ambiguous);
  assert.equal(fake.read().submits.length, 0, 'nothing was submitted when the model kept rewriting the prompt');
  fake.behave({ model_drift_persistent: false });
});

test('quote scales with duration/count, several quotes in ONE claude call; creation polling sequence + links', async () => {
  const before = fake.read().argv_log.length;
  const q = await client.quote([{ model: 'vivix-w1', mode: 'text2video', params: { prompt: 'a', duration: 10 } }, { model: 'vivix-w1', mode: 'text2video', params: { prompt: 'b', duration: 5, videoCount: 2 } }, { model: 'nope', mode: 'x', params: {} }]);
  assert.equal(fake.read().argv_log.length, before + 1);
  assert.equal(q[0].credits, 50); assert.equal(q[1].credits, 50); assert.ok(q[2].error);
  const g = await client.generate({ kind: 'video', model: 'vivix-w1', mode: 'text2video', params: { prompt: 'poll me', duration: 5 }, projectId: 'proj_default_example' });
  assert.equal(g.status, 'PENDING'); assert.ok(g.tool_input_verified);
  const seen = [];
  for (let i = 0; i < 3; i++) seen.push((await client.creations([g.history_id]))[0]);
  assert.deepEqual(seen.map((x) => x.status), ['PENDING', 'RUNNING', 'COMPLETED']);
  assert.match(seen[2].resources[0].url, /clip\d\.mp4$/);
});

test('refusals are classified: parallel limit, insufficient credits, invalid params', async () => {
  fake.behave({ generate: 'parallel_limit' });
  await assert.rejects(() => client.generate({ kind: 'video', model: 'vivix-w1', mode: 'text2video', params: { prompt: 'x' } }), (e) => e.code === 'OPENART_PARALLEL_LIMIT' && e.retriable);
  fake.behave({ generate: 'ok' }); fake.set({ balance: 3 });
  await assert.rejects(() => client.generate({ kind: 'video', model: 'vivix-w1', mode: 'text2video', params: { prompt: 'x' } }), (e) => e.code === 'OPENART_INSUFFICIENT_CREDITS' && e.status === 402);
  fake.set({ balance: 4000 }); fake.behave({ generate: 'invalid' });
  await assert.rejects(() => client.generate({ kind: 'video', model: 'vivix-w1', mode: 'text2video', params: { prompt: 'x' } }), (e) => e.code === 'OPENART_INVALID_PARAMS');
  fake.behave({ generate: 'ok' });
  assert.equal(classifyOpenArtError('Input validation error: Invalid arguments').code, 'OPENART_INVALID_PARAMS');
});

test('ambiguous outcomes: result never reaches the app, or the process hangs -> error.ambiguous (never a silent retry)', async () => {
  fake.behave({ generate: 'no_result' });
  const n0 = fake.read().submits.length;
  await assert.rejects(() => client.generate({ kind: 'image', model: 'byte-plus-seedream-5-5', mode: 'text2image', params: { prompt: 'x' } }), (e) => e.ambiguous === true);
  assert.equal(fake.read().submits.length, n0 + 1, 'the fake charged it: the app must reconcile, not resubmit');
  fake.behave({ generate: 'hang' });
  const hung = new OpenArtClient({ command: fake.command, timeoutMs: 1500 });
  await assert.rejects(() => hung.generate({ kind: 'image', model: 'byte-plus-seedream-5-5', mode: 'text2image', params: { prompt: 'y' } }), (e) => e.ambiguous === true && e.code === 'PROVIDER_TIMEOUT');
  fake.behave({ generate: 'ok' });
});

test('claude failures: rate limit, auth, connector not connected', async () => {
  fake.behave({ claude_fail: 'rate_limit' });
  await assert.rejects(() => client.account(), (e) => e.code === 'PROVIDER_RATE_LIMITED');
  fake.behave({ claude_fail: 'auth' });
  await assert.rejects(() => client.account(), (e) => e.code === 'PROVIDER_AUTH');
  fake.behave({ claude_fail: null, connector: 'needs-auth' });
  await assert.rejects(() => client.account(), (e) => e.code === 'PROVIDER_AUTH');
  fake.behave({ connector: null, pending_polls: 3 });
  assert.equal((await client.account()).plan, 'Plus');   // waits for the connector instead of failing
  fake.behave({ pending_polls: 0 });
});

test('upload: sign -> PUT by the app -> metadata; limits enforced', async () => {
  const buf = Buffer.from('89504e470d0a1a0a', 'hex');
  const r = await client.uploadReference({ buffer: buf, filename: 'f.png', mime: 'image/png', projectId: 'proj_default_example' });
  assert.equal(r.reference.type, 'image'); assert.match(r.reference.id, /^UP/);
  assert.deepEqual(Object.keys(r.reference).sort(), ['id', 'label', 'type', 'url']);
  assert.equal(fake.puts.at(-1).bytes, buf.length);
  await assert.rejects(() => client.uploadReference({ buffer: buf, mime: 'image/gif' }), /png\/jpeg\/webp/);
  await assert.rejects(() => client.uploadReference({ buffer: buf, mime: 'image/png', maxBytes: 3 }), /over the 3 byte/);
});

test('parseToolText: resource-link blocks + JSON block', () => {
  assert.deepEqual(parseToolText(['[Resource link: r1] http://x/y.mp4', '{"a":1}']), { data: { a: 1 }, links: [{ id: 'r1', url: 'http://x/y.mp4' }] });
});

test('profiles are built from real form schemas; only claimed limits; unknowns listed', () => {
  const f = fixture('forms.json');
  const t2v = profileFromForm('vivix-w1', 'text2video', f['vivix-w1:text2video'], { displayName: 'Vivix W1', credits: 25 });
  assert.equal(t2v.id, 'openart:vivix-w1:text2video');
  assert.equal(t2v.max_prompt_chars, 5000);
  assert.deepEqual(t2v.durations.allowed.slice(0, 3), [5, 6, 7]); assert.equal(t2v.durations.max, 15);
  assert.ok(t2v.aspect_ratios.includes('4:3'));
  assert.equal(t2v.supports_negative_prompt, false); assert.equal(t2v.reference_image_slots.max, 0);
  const i2v = profileFromForm('vivix-w1', 'image2video', f['vivix-w1:image2video']);
  assert.deepEqual(i2v.reference_image_slots.roles, ['first_frame', 'last_frame']); assert.equal(i2v.supports_first_last_frame, true); assert.equal(i2v.supports_image_to_video, true);
  const img = profileFromForm('byte-plus-seedream-5-5', 'image2image', f['byte-plus-seedream-5-5:image2image']);
  assert.equal(img.reference_image_slots.max, 10); assert.equal(img.max_prompt_chars, 2000); assert.ok(img.openart.unknown.some((u) => /max_prompt_chars/.test(u)));
  const kl = profileFromForm('kling-v3', 'image2video', f['kling-v3:image2video']);
  assert.equal(kl.openart.variants, 2); assert.equal(kl.durations.min, 3); assert.equal(kl.supports_audio, true);
  assert.deepEqual(parseProfileId(profileIdFor('kling-v3', 'image2video')), { model: 'kling-v3', mode: 'image2video' });
});

test('buildParams: allowed durations, aspect mapping, enhance off, schema validation', () => {
  const f = fixture('forms.json');
  const profile = profileFromForm('vivix-w1', 'image2video', f['vivix-w1:image2video']);
  const ref = { type: 'image', id: 'UP1', url: 'http://x/y.png', label: 'a.png' };
  const r = buildParams({ profile, form: f['vivix-w1:image2video'], prompt: 'move', duration: 3.5, aspect: '4:3', resolution: '720p', refs: { first_frame: ref } });
  assert.equal(r.params.duration, 5); assert.equal(r.params.aspectRatio, '4:3'); assert.equal(r.params.enhancePrompt, false); assert.deepEqual(r.errors, []);
  assert.ok(r.notes.some((n) => /allowed durations give 5/.test(n)));
  const bad = buildParams({ profile, form: f['vivix-w1:image2video'], prompt: 'x'.repeat(6000), duration: 5, refs: {} });
  assert.ok(bad.errors.some((e) => /startFrame is required/.test(e)) && bad.errors.some((e) => /limit is 5000/.test(e)));
  assert.deepEqual(validateAgainst({ type: 'object', properties: { a: { type: 'integer', maximum: 3 } }, additionalProperties: false }, { a: 5, b: 1 }).length, 2);
});

test('expandPersisted: follows the CLI "Full output saved to" pointer, but only inside <root>/**/tool-results/', () => {
  const root = '/h/.claude/projects';
  const ptr = (f) => `<persisted-output>\nOutput too large (68.5KB). Full output saved to: ${f}\n\nPreview (first 2KB):\n{"a"\n...\n</persisted-output>`;
  const good = `${root}/-x-call-1/abc/tool-results/toolu_1.txt`;
  const read = (f) => (f === good ? '{"models":[1,2,3]}' : (() => { throw new Error('should not read ' + f); })());
  assert.deepEqual(expandPersisted([ptr(good)], { root, read }), ['{"models":[1,2,3]}']);
  assert.deepEqual(parseToolText(expandPersisted([ptr(good)], { root, read })).data, { models: [1, 2, 3] });
  const plain = ['{"ok":true}'];
  assert.equal(expandPersisted(plain, { root, read }), plain);                        // no pointer: untouched
  for (const bad of ['/etc/passwd', `${root}/../secret/tool-results/x.txt`, `${root}/p/notes.txt`, `/other/.claude/projects/p/tool-results/x.txt`]) {
    const b = [ptr(bad)];
    assert.equal(expandPersisted(b, { root, read }), b, bad);                         // outside root / not under tool-results: never read
  }
  const gone = [ptr(`${root}/p/tool-results/gone.txt`)];
  assert.equal(expandPersisted(gone, { root, read: () => { throw new Error('ENOENT'); } }), gone); // unreadable: unchanged
});
