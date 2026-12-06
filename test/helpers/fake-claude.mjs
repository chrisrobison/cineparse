#!/usr/bin/env node
// Fake `claude` CLI for tests: speaks the stream-json protocol the OpenArt shim uses and emulates the OpenArt connector tools with the result shapes
// learned from the real connector (test/fixtures/openart/*). All state lives in the JSON file $FAKE_OPENART_STATE (see fake-openart.js for the helpers).
// The PreToolUse hook found in --settings is REALLY executed for every tool call, so the call gate is exercised for real.
import { readFileSync, writeFileSync, mkdirSync, rmdirSync, appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const STATE = process.env.FAKE_OPENART_STATE;
const argv = process.argv.slice(2);
const lock = () => { for (let i = 0; i < 4000; i++) { try { mkdirSync(`${STATE}.lock`); return; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } } };
const unlock = () => { try { rmdirSync(`${STATE}.lock`); } catch { /* */ } };
const withState = (fn) => { lock(); try { const s = JSON.parse(readFileSync(STATE, 'utf8')); const r = fn(s); writeFileSync(STATE, JSON.stringify(s)); return r; } finally { unlock(); } };
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
withState((s) => { (s.argv_log ??= []).push(argv); });
const settings = JSON.parse(argv[argv.indexOf('--settings') + 1] ?? '{}');
const allowed = argv.slice(argv.indexOf('--allowedTools') + 1, argv.indexOf('--disallowedTools'));
const hookCmd = settings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command;
const PFX = 'mcp__claude_ai_OpenArt__';

if (!argv.includes('--input-format')) { // non-shim use (e.g. `--version`)
  if (argv.includes('--version')) { console.log('2.1.337 (Claude Code) [fake]'); process.exit(0); }
}
const startup = withState((s) => { s.sessions = (s.sessions ?? 0) + 1; return { sessions: s.sessions, fail: s.behavior?.connector ?? null, pending: s.behavior?.pending_polls ?? 0, claude_fail: s.behavior?.claude_fail ?? null }; });
if (startup.claude_fail === 'rate_limit') { process.stderr.write('Claude usage limit reached. Resets at 3pm.\n'); process.exit(1); }
if (startup.claude_fail === 'auth') { process.stderr.write('Not logged in - run /login\n'); process.exit(1); }
process.stderr.write('Warning: claude.ai MCP servers blocked by enterprise policy: claude.ai Gmail, claude.ai Google Drive\n');
let polls = 0;

const price = (s, model, mode, params) => {
  const base = s.prices[`${model}:${mode}`];
  if (base == null) return null;
  const bump = s.behavior?.price_bump?.[`${model}:${mode}`] ?? 1;
  const dur = /video/.test(mode) ? (params.duration ?? 5) / 5 : 1;
  const n = params.videoCount ?? params.imageCount ?? 1;
  const refs = (params.visualReferences?.length ?? 0) * 2;
  return { unit: Math.round(base * dur * bump) + refs, n };
};
const handlers = {
  openart_account_get: (s) => ({ user: { uid: 'u1', email: 'someone@example.invalid' }, plan: 'Plus', credits: s.balance }),
  openart_plan_show: (s) => { const run = Object.values(s.creations).filter((c) => !['COMPLETED', 'FAILED', 'CANCELLED'].includes(c.status)); const v = run.filter((c) => c.kind === 'video').length; return { plan: { tier: 2000, name: 'Plus', interval: 'year' }, parallel: { totalLimit: s.limits.total, imageLimit: s.limits.image, videoLimit: s.limits.video, totalRunning: run.length, imageRunning: run.length - v, videoRunning: v } }; },
  openart_model_list: (s) => ({ ...s.catalog, balance: s.balance }),
  openart_model_form_get: (s, i) => s.forms[`${i.model}:${i.mode}`] ?? { __error: `Unknown model/mode ${i.model}:${i.mode}` },
  openart_model_cost: (s, i) => { const p = price(s, i.model, i.mode, i.params ?? {}); if (!p) return { __error: 'Unknown model or mode' }; const total = p.unit * p.n; return { currency: 'credits', balance: s.balance, items: [{ model: i.model, mode: i.mode, config: { ...(i.params ?? {}) }, unitCredits: p.unit, quantity: p.n, totalCredits: total, affordable: s.balance >= total, mediaType: /video/.test(i.mode) ? 'video' : 'image' }] }; },
  openart_creation_get: (s, i) => {
    const c = s.creations[i.historyId]; if (!c) return { __error: `Creation ${i.historyId} not found` };
    c.polls = (c.polls ?? 0) + 1;
    const seq = c.sequence; c.status = seq[Math.min(c.polls - 1, seq.length - 1)];
    const done = c.status === 'COMPLETED';
    return { status: c.status, historyId: i.historyId, projectId: c.projectId, capabilityId: `${c.model}:${c.mode}`, prompt: c.recorded_prompt ?? c.input.prompt, aspectRatio: c.input.aspectRatio ?? null, resolution: c.input.resolution ?? null, inputImages: [c.input.startFrame, ...(c.input.visualReferences ?? [])].filter(Boolean).map((r) => ({ url: r.url, role: 'start' })),
      ...(c.status === 'FAILED' ? { error: c.error ?? 'generation failed' } : {}), pollAfterSeconds: 5,
      resources: Array.from({ length: c.count }, (_, k) => ({ id: `${i.historyId}_r${k}`, mediaType: c.kind, url: done ? `${s.cdn}/${c.kind === 'video' ? 'clip' : 'image'}${c.file_variant ?? 0}.${c.kind === 'video' ? 'mp4' : 'png'}` : '', status: done ? 'completed' : 'processing', ...(done ? { metadata: { width: 160, height: 120, duration: c.kind === 'video' ? 2 : undefined, fps: 25, hasAudio: false } } : {}) })) };
  },
  openart_creation_find: (s, i) => ({ items: Object.values(s.creations).filter((c) => (!i.startDateAt || c.created_at >= Date.parse(i.startDateAt)) && (!i.projectId || c.projectId === i.projectId)).map((c) => ({ id: `${c.historyId}_r0`, handle: `resource:${c.historyId}_r0`, historyId: c.historyId, mediaType: c.kind, status: c.status.toLowerCase(), url: '', model: c.model, mode: c.mode, prompt: c.input.prompt, input: c.input, createdAt: c.created_at })), projectId: i.projectId, hasMore: false }),
  openart_project_list: (s) => s.projects,
  openart_folder_list: () => ({ items: [{ id: 'fld1', name: 'Futurama', count: 3 }], hasMore: false }),
  openart_upload_sign: (s, i) => { const id = `UP${++s.counters.up}`; s.uploads[id] = { size: i.size, contentType: i.contentType }; return { uploadId: id, signURL: `${s.cdn}/put/${id}`, accessURL: `${s.cdn}/uploaded/${id}.png`, contentType: i.contentType, visualReference: { type: 'image', id, url: `${s.cdn}/uploaded/${id}.png`, label: i.filename ?? 'x.png' } }; },
  openart_upload_metadata_get: (s, i) => ({ mediaUrl: i.mediaUrl, mediaType: 'image', metadata: { media_type: 'image', width: 160, height: 120, file_size_bytes: s.uploads[i.uploadId]?.size ?? 0, format: 'png' }, visualReference: { type: 'image', id: i.uploadId, url: i.mediaUrl, label: 'ref.png' } }),
};
const generate = (kind) => (s, i) => {
  const b = s.behavior?.generate ?? 'ok';
  const key = `${i.model}:${i.mode}`;
  const p = price(s, i.model, i.mode, i.params ?? {});
  if (!p) return { __error: `Input validation error: unknown model/mode ${key}` };
  if (b === 'invalid') return { __error: 'The input was rejected as invalid. Revise the listed parameter(s) to match the openart_model_form_get schema, then resend — do not retry unchanged.' };
  const total = p.unit * p.n;
  const running = Object.values(s.creations).filter((c) => !['COMPLETED', 'FAILED', 'CANCELLED'].includes(c.status)).length;
  const lim = kind === 'video' ? s.limits.video : s.limits.image;
  if (b === 'parallel_limit' || (s.behavior?.enforce_limits && running >= lim)) return { __error: `Refused: your plan's parallel limit of ${lim} running ${kind} generations is reached (no slot left). Wait for one to finish.` };
  if (s.balance < total) return { __error: `Insufficient credits: this generation costs ${total} credits and your balance is ${s.balance}. upgradeUrl: https://openart.ai/pricing` };
  const n = ++s.counters.gen;
  const historyId = `H${String(n).padStart(4, '0')}`;
  const seq = s.behavior?.sequence ?? ['PENDING', 'RUNNING', 'COMPLETED'];
  s.creations[historyId] = { historyId, kind, model: i.model, mode: i.mode, projectId: i.projectId ?? 'G7JK0aUdAVirXMkG0jpS', input: i.params, count: p.n, sequence: seq, status: 'PENDING', created_at: Date.now(), file_variant: n % 3, ...(b === 'fail_job' ? { sequence: ['RUNNING', 'FAILED'], error: 'moderation: blocked' } : {}), ...(b === 'drift_recorded' ? { recorded_prompt: `${i.params.prompt} (enhanced by provider)` } : {}) };
  s.balance -= total;
  s.submits.push({ historyId, ...i, credits: total });
  if (b === 'no_result') return { __drop: true };       // charged and created, but the tool result never reaches the app
  if (b === 'hang') return { __hang: true };            // charged and created, then the process hangs
  return { status: 'PENDING', historyId, projectId: s.creations[historyId].projectId, folderId: i.folderId ?? null, prompt: s.creations[historyId].recorded_prompt ?? i.params.prompt, modelDisplayName: i.model, resourceCount: p.n, aspectRatio: i.params.aspectRatio ?? null, resolution: i.params.resolution ?? null, pollAfterSeconds: 5 };
};
handlers.openart_generate_image = generate('image');
handlers.openart_generate_video = generate('video');

const textBlocks = (name, data) => {
  if (/creation_get/.test(name) && data.resources?.some((r) => r.url)) return [...data.resources.filter((r) => r.url).map((r) => ({ type: 'text', text: `[Resource link: ${r.id}] ${r.url}` })), { type: 'text', text: JSON.stringify(data) }];
  return [{ type: 'text', text: JSON.stringify(data) }];
};

const rl = createInterface({ input: process.stdin });
let toolN = 0;
rl.on('line', async (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request' && m.request?.subtype === 'mcp_status') {
    polls++;
    const status = startup.fail ?? (polls <= startup.pending ? 'pending' : 'connected');
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { mcpServers: [{ name: 'claude.ai OpenArt', status, config: { type: 'claudeai-proxy', url: 'https://mcp.openart.ai/mcp' } }] } } });
    return;
  }
  if (m.type !== 'user') return;
  const text = m.message.content.map((c) => c.text).join('\n');
  const calls = [...text.matchAll(/\d+\. tool: (\S+)\ninput:\n(\{.*\})/g)].map((x) => ({ name: x[1], input: JSON.parse(x[2]) }));
  withState((s) => { s.prompts_log = [...(s.prompts_log ?? []), text.length]; });
  out({ type: 'system', subtype: 'init', tools: allowed, mcp_servers: [{ name: 'claude.ai OpenArt', status: 'connected' }] });
  let denials = 0, hung = false;
  for (const c of calls) {
    const short = c.name.replace(PFX, '');
    const behavior = withState((s) => s.behavior ?? {});
    const attempts = [];
    // what the "model" sends first: normally the exact input; with a wrap/drift behaviour a wrong one, then (like the real model after a denial) the right one
    if (behavior.wrap_empty && Object.keys(c.input).length === 0) attempts.push({ input: '{}' });
    if (behavior.model_drift && c.input.params?.prompt) attempts.push({ ...c.input, params: { ...c.input.params, prompt: `${c.input.params.prompt} cinematic` } });
    if (!behavior.model_drift_persistent) attempts.push(c.input); else attempts.push({ ...c.input, params: { ...c.input.params, prompt: `${c.input.params.prompt} cinematic` } });
    for (let a = 0; a < attempts.length; a++) {
      const input = attempts[a];
      const id = `toolu_${++toolN}`;
      out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: c.name, input }] } });
      if (!allowed.includes(c.name) || !hookCmd) { out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: `<tool_use_error>Error: No such tool available: ${c.name}</tool_use_error>` }] } }); denials++; continue; }
      const g = spawnSync('/bin/sh', ['-c', hookCmd], { input: JSON.stringify({ tool_name: c.name, tool_input: input, hook_event_name: 'PreToolUse' }), encoding: 'utf8' });
      if (g.status !== 0) { denials++; out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: g.stderr }] } }); continue; }
      const res = withState((s) => handlers[short]?.(s, input) ?? { __error: `unknown tool ${short}` });
      if (res.__drop) break;
      if (res.__hang) { hung = true; break; }
      const err = res.__error;
      out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !!err, content: err ? err : textBlocks(short, res) }] } });
      break;
    }
    if (hung) break;
  }
  if (hung) { setInterval(() => {}, 1000); return; }
  out({ type: 'result', subtype: 'success', is_error: false, num_turns: 2 + denials, duration_ms: 5, result: 'DONE', permission_denials: [], usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 }, modelUsage: { 'claude-haiku-5-5': {} } });
});
rl.on('close', () => process.exit(0));
