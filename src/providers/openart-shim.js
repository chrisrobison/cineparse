// The "tool-call shim": one short-lived `claude -p` process whose ONLY job is to call exact OpenArt connector tools with exact parameters.
// OpenArt has no public REST API; it is reachable as the claude.ai OpenArt connector (https://mcp.openart.ai/mcp) of the user's own `claude` login.
// The app never reads Claude/OpenArt credentials: it only asks the CLI to make calls.
//
// Verified security model (claude 2.1.337, see docs/ARCHITECTURE.md "OpenArt shim"):
//  - --tools ""                      no built-in tool (no Bash/Read/Write/WebFetch...)
//  - --permission-mode dontAsk       nothing outside --allowedTools can run and nothing ever prompts
//  - --allowedTools <exact names>    only the planned OpenArt tools; --disallowedTools lists every other known OpenArt tool (they also vanish from the model's context)
//  - --settings {"allowedMcpServers":[{"serverUrl":"https://mcp.openart.ai/*"}]}   every other MCP server and claude.ai connector (Gmail, Drive, Calendar, ...) is blocked by policy
//    before it connects (the CLI prints "claude.ai MCP servers blocked by enterprise policy: ..." on stderr); --strict-mcp-config is NOT usable (it drops the claude.ai OAuth connector)
//  - --settings hooks.PreToolUse      a gate script (openart-gate.js) that lets a call through only when its input is deep-equal to the planned input and it was not made yet
//  - --setting-sources ""            is NOT used: it disables claude.ai connectors entirely. --bare is NOT used (breaks the login).
// Connectors connect asynchronously after start-up (~2-3 s), so the process runs in stream-json input mode: the app polls the control request
// `mcp_status` until the OpenArt server is `connected`, then sends the one user message. Tool RESULTS are read from the event stream
// (the tool_result blocks), never from what the model typed back.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Capped, killTree } from './cli-process.js';
import { cliEnv, findExecutable } from './cli-detect.js';
import { ProviderError, RateLimitError } from './errors.js';
import { AbortedError } from '../util/errors.js';
import { stableStringify } from '../util/stable.js';
import { RATE_RE, AUTH_RE } from './cli-common.js';

export const OPENART_URL_PATTERN = 'https://mcp.openart.ai/*';
export const TOOL_PREFIX = 'mcp__claude_ai_OpenArt__';
const GATE = join(dirname(fileURLToPath(import.meta.url)), 'openart-gate.js');
export const READ_TOOLS = ['openart_account_get', 'openart_plan_show', 'openart_model_list', 'openart_model_cost', 'openart_model_form_get', 'openart_creation_get', 'openart_creation_find', 'openart_project_list', 'openart_folder_list', 'openart_upload_sign', 'openart_upload_metadata_get'];
export const GENERATE_TOOLS = ['openart_generate_image', 'openart_generate_video'];
/** every OpenArt connector tool known today: those not planned for a call are listed in --disallowedTools (removed from the model's tool list) */
export const KNOWN_TOOLS = [...READ_TOOLS, ...GENERATE_TOOLS, 'openart_generate_image_batch', 'openart_generate_video_batch', 'openart_creation_list', 'openart_creation_show', 'openart_creation_wait', 'openart_folder_create', 'openart_label_list', 'openart_library_delete', 'openart_library_update', 'openart_library_list', 'openart_project_create', 'openart_run_video_tool', 'openart_run_audio_tool', 'openart_tool_form_get', 'openart_upload_import', 'openart_upload_list', 'openart_upload_pick', 'openart_workspace_list', 'openart_workspace_select'];
export const SYSTEM_PROMPT = 'You are a deterministic tool-call shim, not an assistant. For each numbered call you are given, call exactly that tool exactly once, with the JSON object shown passed verbatim as the tool input: never rewrite, reorder, complete, correct or add fields, never wrap it in another object, and never change any text inside it. Make no other tool call and do not call anything twice. If a call is denied, retry it once with exactly the input the denial message shows. After the calls, reply with the single word DONE.';

const full = (t) => (t.startsWith(TOOL_PREFIX) ? t : TOOL_PREFIX + t);
const short = (t) => t.replace(TOOL_PREFIX, '');

/** exact argv (exported so tests can assert it) */
export function buildShimArgs({ model, tools, planFile, nodePath = process.execPath }) {
  const allow = [...new Set(tools.map(full))];
  const deny = KNOWN_TOOLS.map(full).filter((t) => !allow.includes(t));
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const settings = { allowedMcpServers: [{ serverUrl: OPENART_URL_PATTERN }], hooks: { PreToolUse: [{ matcher: 'mcp__.*', hooks: [{ type: 'command', command: `${q(nodePath)} ${q(GATE)} ${q(planFile)}` }] }] } };
  const a = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--permission-mode', 'dontAsk', '--disable-slash-commands', '--tools', '', '--settings', JSON.stringify(settings), '--system-prompt', SYSTEM_PROMPT];
  if (model) a.push('--model', model);
  a.push('--allowedTools', ...allow, '--disallowedTools', ...deny);
  return a;
}
export const toolNamesOf = (args) => { const i = args.indexOf('--allowedTools'); const j = args.indexOf('--disallowedTools'); return { allowed: args.slice(i + 1, j), disallowed: args.slice(j + 1) }; };

function userPrompt(calls) {
  return `Make these ${calls.length} call(s). Each input object below is final: pass it exactly as shown (an empty object means call the tool with {}).\n\n${calls.map((c, i) => `${i + 1}. tool: ${full(c.tool)}\ninput:\n${JSON.stringify(c.input ?? {})}`).join('\n\n')}`;
}
const blocksOf = (c) => (typeof c === 'string' ? [c] : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text ?? '')) : []);
const textOf = (c) => blocksOf(c).join('\n');

/**
 * The claude CLI replaces a tool result above ~50 KB (the OpenArt model catalog is ~68 KB) with
 * "<persisted-output> ... Full output saved to: <file> ..." and deletes the file when the process exits, so it must be read
 * while the CLI is still running. Only a .txt under ~/.claude/projects/**\/tool-results/ is ever read. Returns the blocks unchanged
 * when there is no pointer or the file cannot be read.
 */
export function expandPersisted(blocks, { root = path.join(homedir(), '.claude', 'projects'), read = (f) => readFileSync(f, 'utf8') } = {}) {
  const text = blocks.join('\n');
  if (!text.includes('<persisted-output>')) return blocks;
  const m = /Full output saved to:\s*(\S+\.txt)/.exec(text);
  if (!m) return blocks;
  const file = path.resolve(m[1]);
  if (!file.startsWith(path.resolve(root) + path.sep) || !file.split(path.sep).includes('tool-results')) return blocks;
  try { return [read(file)]; } catch { return blocks; }
}
/** a tool result is several text blocks: "[Resource link: <id>] <url>" lines (verified) and one JSON block. Returns { data, links } */
export function parseToolText(blocks) {
  const links = []; let data;
  for (const b of blocks) {
    const m = /^\s*\[Resource link: ([^\]]+)\]\s*(\S+)/.exec(b);
    if (m) { links.push({ id: m[1], url: m[2] }); const rest = b.slice(m[0].length).trim(); if (rest && data === undefined) data = tryJson(rest); continue; }
    if (data === undefined) data = tryJson(b.trim());
  }
  return { data, links };
}
const noise = (v) => { const k = Object.keys(v ?? {}); return k.length === 0 || (k.length === 1 && (v[k[0]] === '{}' || (v[k[0]] && typeof v[k[0]] === 'object' && !Object.keys(v[k[0]]).length))); };
const sameInput = (expected, actual) => stableStringify(expected) === stableStringify(actual) || (Object.keys(expected ?? {}).length === 0 && noise(actual));
const tryJson = (s) => { try { return JSON.parse(s); } catch { return undefined; } };

/**
 * calls: [{ tool, input }]; mode 'read' (READ_TOOLS only) or 'generate' (GENERATE_TOOLS only, one call). Resolves
 * { results: [{ tool, input, data, text, is_error, called, denied }], usage, duration_ms, num_turns, denials, tool_uses, stderr_tail, argv }
 * Rejects ProviderError (PROVIDER_NOT_INSTALLED | PROVIDER_AUTH | PROVIDER_RATE_LIMITED | PROVIDER_TIMEOUT | OPENART_UNAVAILABLE) or AbortedError.
 * A generate call that was sent but whose outcome is unknown rejects with err.maybe_submitted = true.
 */
export async function runShim({ calls, mode = 'read', command = 'claude', model = 'haiku', timeoutMs = 120000, connectTimeoutMs = 30000, signal, scratchRoot, env, onSpawn } = {}) {
  if (!calls?.length) throw new ProviderError('runShim needs at least one call', { code: 'BAD_REQUEST', status: 400 });
  const allowedSet = mode === 'generate' ? GENERATE_TOOLS : READ_TOOLS;
  for (const c of calls) if (!allowedSet.includes(short(c.tool))) throw new ProviderError(`${c.tool} is not permitted in a ${mode} invocation`, { code: 'TOOL_NOT_PERMITTED', status: 500 });
  if (mode === 'generate' && calls.length !== 1) throw new ProviderError('a generate invocation makes exactly one call', { code: 'TOOL_NOT_PERMITTED', status: 500 });
  if (signal?.aborted) throw new AbortedError();
  const base = scratchRoot ?? join(tmpdir(), 'video-studio-openart');
  mkdirSync(base, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(base, 'call-')));
  const planFile = join(dir, 'plan.json');
  const plan = calls.map((c) => ({ tool: full(c.tool), input: c.input ?? {} }));
  writeFileSync(planFile, JSON.stringify({ calls: plan }));
  const tools = [...new Set(plan.map((c) => c.tool))];
  const argv = buildShimArgs({ model, tools, planFile });
  const exe = findExecutable(command) ?? command;
  const out = new Capped(24 * 1024 * 1024, 256 * 1024), err = new Capped(256 * 1024);
  let child, settled = false, timedOut = false, aborted = false, sentUser = false, userSentAt = 0;
  try {
    return await new Promise((resolve, reject) => {
      try { child = spawn(exe, argv, { cwd: dir, env: { ...cliEnv(env ?? process.env) }, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: process.platform !== 'win32' }); } catch (e) { return reject(e); }
      onSpawn?.(child);
      const t0 = Date.now();
      const tool_uses = new Map(), tool_results = [];
      let resultEv = null, lineBuf = '', rid = 0, pollTimer = null, ready = false;
      const finish = (fn) => { if (settled) return; settled = true; clearInterval(pollTimer); clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(); };
      const stop = () => { killTree(child, 'SIGTERM'); setTimeout(() => killTree(child, 'SIGKILL'), 2000).unref?.(); };
      const onAbort = () => { aborted = true; stop(); };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch { /* process gone */ } };
      const sendUser = () => { sentUser = true; userSentAt = Date.now(); send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: userPrompt(calls) }] } }); };
      const poll = () => {
        if (ready || sentUser) return;
        if (Date.now() - t0 > connectTimeoutMs) { finish(() => reject(new ProviderError('the claude.ai OpenArt connector did not connect in time (check `claude mcp list` and that OpenArt is connected in claude.ai)', { code: 'OPENART_UNAVAILABLE', status: 424, retriable: true }))); stop(); return; }
        send({ type: 'control_request', request_id: `mcp${++rid}`, request: { subtype: 'mcp_status' } });
      };
      const onEvent = (o) => {
        if (o.type === 'control_response') {
          const servers = o.response?.response?.mcpServers ?? [];
          const oa = servers.find((s) => /openart/i.test(s.name ?? '') || /openart/i.test(s.config?.url ?? ''));
          if (oa && !sentUser) {
            if (oa.status === 'connected') { ready = true; sendUser(); }
            else if (['failed', 'needs-auth'].includes(oa.status)) { finish(() => reject(new ProviderError(`the claude.ai OpenArt connector is ${oa.status}: reconnect it in claude.ai (Settings > Connectors) and make sure \`claude mcp list\` shows it Connected`, { code: oa.status === 'needs-auth' ? 'PROVIDER_AUTH' : 'OPENART_UNAVAILABLE', status: oa.status === 'needs-auth' ? 401 : 424 }))); stop(); }
          }
        } else if (o.type === 'assistant') {
          for (const c of o.message?.content ?? []) if (c.type === 'tool_use') tool_uses.set(c.id, { id: c.id, name: c.name, input: c.input });
        } else if (o.type === 'user') {
          for (const c of o.message?.content ?? []) if (c?.type === 'tool_result') { const blocks = expandPersisted(blocksOf(c.content)); tool_results.push({ id: c.tool_use_id, is_error: !!c.is_error, text: blocks.join('\n'), blocks }); }
        } else if (o.type === 'result') {
          resultEv = o;
          try { child.stdin.end(); } catch { /* ignore */ }
        }
      };
      child.stdout.on('data', (chunk) => {
        out.push(chunk);
        lineBuf += chunk.toString('utf8');
        let i;
        while ((i = lineBuf.indexOf('\n')) >= 0) { const l = lineBuf.slice(0, i); lineBuf = lineBuf.slice(i + 1); if (l.trim()) { const o = tryJson(l); if (o) onEvent(o); } }
      });
      child.stderr.on('data', (c) => err.push(c));
      child.stdout.on('error', () => {}); child.stderr.on('error', () => {}); child.stdin.on('error', () => {});
      child.on('error', (e) => finish(() => reject(e.code === 'ENOENT' ? new ProviderError(`executable not found: ${exe}`, { code: 'PROVIDER_NOT_INSTALLED', status: 424 }) : e)));
      pollTimer = setInterval(poll, 400); poll();
      child.on('close', (code) => finish(() => {
        const stderr = err.text();
        const maybe = mode === 'generate' && sentUser;
        if (aborted) { const e = new AbortedError(); e.maybe_submitted = maybe; return reject(e); }
        if (timedOut) { const e = new ProviderError(`claude did not finish within ${timeoutMs} ms and was stopped`, { code: 'PROVIDER_TIMEOUT', retriable: !maybe }); e.maybe_submitted = maybe; return reject(e); }
        if (!resultEv) {
          const text = `${stderr}`.replace(/^Warning: claude\.ai MCP servers blocked.*$/gm, '');
          const e = RATE_RE.test(text) ? new RateLimitError(`Claude usage limit reached: ${text.slice(0, 300)}`) : AUTH_RE.test(text) ? new ProviderError(`Claude authentication failed: ${text.slice(0, 300)}`, { code: 'PROVIDER_AUTH', status: 401 }) : new ProviderError(`claude exited (${code}) without a result: ${text.slice(-300)}`, { code: 'PROVIDER_ERROR' });
          e.maybe_submitted = maybe; return reject(e);
        }
        const byId = new Map(tool_results.map((r) => [r.id, r]));
        const results = calls.map((c) => ({ tool: short(c.tool), input: c.input ?? {}, called: false, denied: false, is_error: false, data: undefined, links: [], text: null }));
        const used = new Set();
        for (const u of tool_uses.values()) {
          const r = byId.get(u.id);
          const i = results.findIndex((x, k) => !used.has(k) && full(x.tool) === u.name && sameInput(x.input, u.input ?? {}) && r && !/DENIED by the app's call gate/.test(r.text));
          if (i < 0) continue;
          used.add(i);
          { const pt = parseToolText(r.blocks); Object.assign(results[i], { called: true, is_error: r.is_error, text: r.text, data: pt.data, links: pt.links }); }
        }
        const attempts = [...tool_uses.values()].map((x) => { const r = byId.get(x.id); return { name: x.name, outcome: !r ? 'no_result' : /DENIED by the app's call gate|No such tool available/.test(r.text) ? 'gate_denied' : r.is_error ? 'tool_error' : 'ok' }; });
        const denials = (resultEv.permission_denials ?? []).map((d) => ({ tool: d.tool_name, input: d.tool_input }));
        for (const d of denials) for (const r of results) if (!r.called && full(r.tool) === d.tool) r.denied = true;
        const u = resultEv.usage ?? {};
        resolve({ results, usage: { input_tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), output_tokens: u.output_tokens ?? 0 }, duration_ms: Date.now() - t0, num_turns: resultEv.num_turns ?? null, is_error: !!resultEv.is_error, denials, tool_uses: [...tool_uses.values()].map((x) => ({ name: x.name, input: x.input })), attempts, stderr_tail: stderr.slice(-800), model: Object.keys(resultEv.modelUsage ?? {})[0] ?? model, argv, stdout_truncated: out.truncated });
      }));
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
