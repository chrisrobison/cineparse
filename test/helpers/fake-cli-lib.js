// Fake `codex` and `claude` executables for tests ONLY: they honour the same flags, stdin, -o/--output-schema/--json and output shapes as the real
// CLIs (as probed against codex 0.156.1 and claude 2.1.337) and implement the failure modes (auth failure, rate limit, invalid JSON, hang,
// large output, stderr noise with exit 0, transient failures). Behaviour comes from <shimdir>/scenario.json, re-read on every run;
// every invocation is appended to <shimdir>/calls.jsonl. Tests therefore never touch real CLIs or burn any quota.
import { readFileSync, writeFileSync, appendFileSync, existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { meanRgb, colorName, DEFAULT_TABLE } from './mock-openai.js';

const tag = (value, basis = 'observed') => ({ value, basis });
const readStdin = () => new Promise((r) => { const c = []; process.stdin.on('data', (d) => c.push(d)); process.stdin.on('end', () => r(Buffer.concat(c).toString('utf8'))); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** the recorded schema must satisfy OpenAI strict mode: additionalProperties:false and every property required, recursively */
function strictProblems(schema, path = '$') {
  const out = [];
  if (!schema || typeof schema !== 'object') return out;
  if (schema.type === 'object' || schema.properties) {
    if (schema.additionalProperties !== false) out.push(`${path}: additionalProperties must be false`);
    const keys = Object.keys(schema.properties ?? {}), req = schema.required ?? [];
    for (const k of keys) if (!req.includes(k)) out.push(`${path}.${k}: not in required`);
    for (const [k, v] of Object.entries(schema.properties ?? {})) out.push(...strictProblems(v, `${path}.${k}`));
  }
  if (schema.items) out.push(...strictProblems(schema.items, `${path}[]`));
  return out;
}

async function analysisFor({ shotId, imagePaths, scenario }) {
  const table = scenario.table ?? DEFAULT_TABLE;
  let rgb = [128, 128, 128];
  if (imagePaths[0] && existsSync(imagePaths[0])) rgb = await meanRgb(readFileSync(imagePaths[0]));
  const name = colorName(rgb);
  const row = table[name] ?? { location: `Unknown ${name} place`, ie: 'unknown', characters: [] };
  const multi = imagePaths.length >= 2 || scenario.assertMovement;
  return {
    shot_id: shotId,
    description: tag(`${row.location} with ${row.characters.join(' and ') || 'nobody'}`),
    location: { label: tag(row.location, 'inferred'), interior_exterior: tag(row.ie), view_direction: tag('unknown', 'unknown'), architecture: [tag(`${row.location} wall`)], furniture: [], entrances_exits: [], spatial_relations: [] },
    characters: row.characters.map((c) => ({ label: tag(c, 'inferred'), position: tag('center'), expression: tag('neutral'), action: multi ? tag('standing') : tag('unknown', 'unknown'), wardrobe: tag(`${name} outfit`) })),
    camera: { framing: tag('medium'), angle: tag('eye_level'), movement: multi ? tag('pan') : tag('unknown', 'unknown'), lens_category: tag('normal', 'inferred') },
    lighting: { type: tag('artificial'), quality: null, direction: tag('front') },   // null: strict mode makes optional fields nullable
    time_of_day: tag('day', 'inferred'), props: [], vehicles: [], foreground: tag('unknown', 'unknown'), background: tag(`${name} backdrop`), visual_effects: null, confidence: 0.8,
  };
}

/** what the model "answers" for a prompt: one analysis, a batch envelope, or a tiny ping object */
async function answerFor({ prompt, imagePaths, scenario, kindLog }) {
  const blocks = [...prompt.matchAll(/=== Shot (\S+) ===([\s\S]*?)(?=\n=== Shot |\n\nReturn the JSON object \{"results")/g)];
  if (blocks.length) {
    const results = [];
    for (const [, id, body] of blocks) {
      if ((scenario.omit_shots ?? []).includes(id)) continue;
      const idxs = [...body.matchAll(/image (\d+):/g)].map((m) => Number(m[1]) - 1);
      const a = await analysisFor({ shotId: id, imagePaths: idxs.map((i) => imagePaths[i]).filter(Boolean), scenario });
      if ((scenario.invalid_shots ?? []).includes(id)) { delete a.camera; }   // fails the validator (required field missing)
      results.push(a);
    }
    kindLog.batch = blocks.map((b) => b[1]);
    return { results };
  }
  const id = /shot_id: (\S+)/.exec(prompt)?.[1];
  if (id) {
    const a = await analysisFor({ shotId: id, imagePaths, scenario });
    if ((scenario.single_invalid_shots ?? []).includes(id)) delete a.camera;
    return a;
  }
  return { ok: true };
}
const batchIds = (prompt) => { const ids = [...String(prompt ?? '').matchAll(/^=== Shot (\S+) ===/gm)].map((m) => m[1]); return ids.length ? ids : undefined; };
const logCall = (dir, rec) => appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify({ ts: Date.now(), batch: batchIds(rec.prompt), ...rec }) + '\n');
const readScenario = (dir) => { try { return JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8')); } catch { return {}; } };
const countExec = (dir, kind) => { try { return readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n').filter((l) => l && JSON.parse(l).kind === kind && JSON.parse(l).type === 'exec').length; } catch { return 0; } };

async function hang(dir) {
  const child = spawn('sleep', ['600'], { stdio: 'ignore' });   // a grandchild: killing the tree must take it down too
  writeFileSync(join(dir, 'hang.pids.json'), JSON.stringify({ parent: process.pid, child: child.pid }));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

// ------------------------------------------------------------------------------------------------ codex
async function codex(argv, dir) {
  const sc = readScenario(dir);
  if (argv[0] === '--version') { console.log('codex-cli 0.0.0-fake'); return 0; }
  if (argv[0] === 'login' && argv[1] === 'status') {
    const lg = sc.login ?? { logged_in: true, method: 'ChatGPT' };
    console.error(lg.logged_in === false ? 'Not logged in' : `Logged in using ${lg.method ?? 'ChatGPT'}`);
    return lg.logged_in === false ? 1 : 0;
  }
  if (argv[0] !== 'exec') { console.error('unknown subcommand'); return 2; }
  // parse like commander: -i/--image is VARIADIC (swallows following non-dash tokens), "-" is the stdin marker
  const images = []; let out = null, schemaPath = null, cd = null, model = null; const positional = []; const flags = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-i' || a === '--image') { while (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) images.push(argv[++i]); }
    else if (a === '-o' || a === '--output-last-message') out = argv[++i];
    else if (a === '--output-schema') schemaPath = argv[++i];
    else if (a === '-C' || a === '--cd') cd = argv[++i];
    else if (a === '-m' || a === '--model') model = argv[++i];
    else if (['-s', '--sandbox', '--color', '-c', '--config'].includes(a)) flags.push(a, argv[++i]);
    else if (a.startsWith('-') && a !== '-') flags.push(a);
    else positional.push(a);
  }
  const t0 = Date.now();
  const rec = { kind: 'codex', type: 'exec', argv, flags, images: images.map((p) => ({ path: p, exists: existsSync(p), bytes: existsSync(p) ? statSync(p).size : 0 })), positional, cwd: process.cwd(), cd, model, out, envKeys: { OPENAI_API_KEY: !!process.env.OPENAI_API_KEY, CODEX_API_KEY: !!process.env.CODEX_API_KEY }, stdinEnded: false };
  if (!positional.includes('-')) { logCall(dir, { ...rec, error: 'no prompt marker' }); console.error('error: no prompt provided (the prompt was swallowed by -i?)'); return 2; }
  const prompt = await readStdin(); rec.stdinEnded = true; rec.prompt = prompt;
  const schema = schemaPath && existsSync(schemaPath) ? JSON.parse(readFileSync(schemaPath, 'utf8')) : null;
  rec.schema = schema;
  if (schema) { const pr = strictProblems(schema); if (pr.length) { logCall(dir, { ...rec, error: 'schema' }); console.log(JSON.stringify({ type: 'error', message: `Invalid schema for response_format 'codex_output_schema': ${pr[0]}` })); return 1; } }
  const n = countExec(dir, 'codex');
  logCall(dir, { ...rec, n });
  if (sc.delay_ms) await sleep(sc.delay_ms);
  const ev = (o) => console.log(JSON.stringify(o));
  const noise = () => { console.error('2026-01-01T00:00:00Z WARN rmcp::transport::worker: MCP client for `figma` needs authentication (auth required)'); };
  if (sc.mode === 'noise') noise();
  if (sc.mode === 'hang') return hang(dir);
  ev({ type: 'thread.started', thread_id: 'fake-thread' }); ev({ type: 'turn.started' });
  const fail = (message) => { noise(); ev({ type: 'error', message }); ev({ type: 'turn.failed', error: { message } }); return 1; };
  if (sc.mode === 'auth') return fail('unexpected status 401 Unauthorized: Missing bearer or basic authentication in header');
  if (sc.mode === 'rate_limit') return fail("You've hit your usage limit. Upgrade to Pro or try again at 3:40 PM.");
  if (sc.mode === 'transient' && n < (sc.transient_failures ?? 1)) { console.error('stream disconnected before completion: connection reset'); return 1; }
  let text;
  if (sc.mode === 'invalid_json') text = 'not json at all {';
  else text = JSON.stringify(await answerFor({ prompt, imagePaths: images, scenario: sc, kindLog: rec }));
  if (sc.mode === 'large') for (let i = 0; i < (sc.large_lines ?? 40000); i++) console.log(JSON.stringify({ type: 'item.updated', item: { id: `i${i}`, type: 'reasoning', text: 'x'.repeat(100) } }));
  if (out) writeFileSync(out, text);
  ev({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } });
  ev({ type: 'turn.completed', usage: { input_tokens: sc.usage?.input ?? 15000, cached_input_tokens: 3000, output_tokens: sc.usage?.output ?? 400, reasoning_output_tokens: 20 } });
  return 0;
}

// ------------------------------------------------------------------------------------------------ claude
async function claude(argv, dir) {
  const sc = readScenario(dir);
  if (argv[0] === '--version') { console.log('2.0.0-fake (Claude Code)'); return 0; }
  if (argv[0] === 'auth' && argv[1] === 'status') {
    const lg = sc.login ?? { logged_in: true, method: 'claude.ai' };
    console.log(JSON.stringify({ loggedIn: lg.logged_in !== false, authMethod: lg.method ?? 'claude.ai', apiProvider: 'firstParty', email: 'secret.person@example.com', orgId: 'org-secret-0000', orgName: 'Secret Org', subscriptionType: 'pro' }));
    return lg.logged_in === false ? 1 : 0;
  }
  const o = { tools: null, allowed: [], addDir: [], mcp: [] }; const variadic = new Set(['--allowedTools', '--allowed-tools', '--add-dir', '--mcp-config', '--tools', '--disallowedTools']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (variadic.has(a)) { const vals = []; while (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) vals.push(argv[++i]); if (a === '--tools') o.tools = vals.join(','); else if (a === '--add-dir') o.addDir.push(...vals); else if (a === '--mcp-config') o.mcp.push(...vals); else o.allowed.push(...vals); }
    else if (['--output-format', '--permission-mode', '--setting-sources', '--system-prompt', '--json-schema', '--model', '--effort'].includes(a)) o[a.slice(2)] = argv[++i];
    else if (a.startsWith('--')) (o.flags ??= []).push(a);
    else if (a === '-p') o.print = true;
  }
  const prompt = await readStdin();
  const imagePaths = [...prompt.matchAll(/^Image \d+: (.+)$/gm)].map((m) => m[1]);
  const denied = imagePaths.filter((p) => !o.addDir.some((d) => p.startsWith(d + '/')) || !o.allowed.some((r) => r.startsWith('Read(') && p.startsWith(r.slice(6, -3))));
  const n = countExec(dir, 'claude');
  const rec = { kind: 'claude', type: 'exec', argv, opts: { ...o, 'json-schema': undefined }, schema: o['json-schema'] ? JSON.parse(o['json-schema']) : null, system: o['system-prompt'], prompt, cwd: process.cwd(), imagePaths, imagesExist: imagePaths.map(existsSync), denied, mcpConfigs: o.mcp.map((p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } }), envKeys: { ANTHROPIC_API_KEY: !!process.env.ANTHROPIC_API_KEY }, n };
  logCall(dir, rec);
  if (sc.delay_ms) await sleep(sc.delay_ms);
  if (sc.mode === 'hang') return hang(dir);
  const base = { type: 'result', duration_ms: 1234, session_id: 'fake', total_cost_usd: 0.0123, num_turns: 2 + imagePaths.length, permission_denials: denied.map((p) => ({ tool_name: 'Read', tool_use_id: 'x', tool_input: { file_path: p } })), terminal_reason: 'completed' };
  const emit = (j, code = 0) => { console.log(JSON.stringify({ ...base, ...j })); return code; };
  if (sc.mode === 'noise') console.error('warning: some unrelated stderr noise (mcp auth needed)');
  if (sc.mode === 'auth') return emit({ is_error: true, subtype: 'success', result: 'Not logged in · Please run /login', usage: { input_tokens: 0, output_tokens: 0 }, api_error_status: null }, 1);
  if (sc.mode === 'org_blocked') return emit({ is_error: true, subtype: 'success', result: 'API Error: 403 {"type":"error","error":{"type":"forbidden","message":"OAuth authentication is currently not allowed for this organization (oauth_org_not_allowed)"}}', api_error_status: 403, usage: { input_tokens: 0, output_tokens: 0 } }, 1);
  if (sc.mode === 'rate_limit') return emit({ is_error: true, subtype: 'success', result: "You've hit your limit · resets 3pm (America/Los_Angeles)", api_error_status: 429, usage: { input_tokens: 0, output_tokens: 0 } }, 1);
  if (sc.mode === 'transient' && n < (sc.transient_failures ?? 1)) { console.error('API Error: 503 service unavailable (overloaded)'); return 1; }
  const usage = { input_tokens: 4, cache_creation_input_tokens: sc.usage?.cache_creation ?? 2400, cache_read_input_tokens: sc.usage?.cache_read ?? 1900, output_tokens: sc.usage?.output ?? 300 };
  if (sc.mode === 'invalid_json') return emit({ is_error: false, subtype: 'success', result: 'I could not produce structured output, sorry.', usage });
  const answer = await answerFor({ prompt, imagePaths, scenario: sc, kindLog: rec });
  if (sc.mode === 'large') return emit({ is_error: false, subtype: 'success', result: 'x'.repeat(sc.large_bytes ?? 3_000_000), structured_output: answer, usage });
  return emit({ is_error: false, subtype: 'success', result: JSON.stringify(answer), structured_output: answer, usage });
}

export async function main(kind, scriptPath) {
  const dir = dirname(scriptPath);
  try { process.exitCode = await (kind === 'codex' ? codex : claude)(process.argv.slice(2), dir); } catch (e) { console.error(`fake ${kind} crashed: ${e.stack}`); process.exitCode = 99; }
}
