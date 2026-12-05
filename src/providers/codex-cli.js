// "codex-cli" adapter: shells out to the official `codex exec` (ChatGPT subscription via the CLI's own OAuth login).
//   echo "<prompt>" | codex exec --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules -s read-only --color never
//        -C <empty scratch dir> --json --output-schema schema.json -o out.json [-m model] [-i frame]... -
// Verified gotchas: -i/--image is variadic and would swallow a following positional prompt, so the prompt ALWAYS goes through stdin
// (trailing "-") and flags come first; stdin must be written and closed; stderr may carry unrelated MCP warnings (never treated as failure).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { CliAdapter } from './cli-common.js';
import { spawnCapture } from './cli-process.js';
import { cliEnv } from './cli-detect.js';
import { toCodexStrict, stripNulls } from './schema-transform.js';
import { extractJson } from './json.js';
import { registerAdapterType } from './registry.js';
import { SHOT_SCHEMA, BATCH_SCHEMA } from '../semantic/analysis-jsonschema.js';

export function parseCodexEvents(stdout) {
  const ev = { types: [], usage: null, messages: [], errors: [], threadId: null };
  for (const line of String(stdout).split('\n')) {
    const t = line.trim(); if (!t.startsWith('{')) continue;
    let o; try { o = JSON.parse(t); } catch { continue; }
    ev.types.push(o.type);
    if (o.type === 'thread.started') ev.threadId = o.thread_id ?? null;
    if (o.type === 'turn.completed' && o.usage) ev.usage = o.usage;
    if (o.type === 'item.completed' && o.item?.type === 'agent_message' && typeof o.item.text === 'string') ev.messages.push(o.item.text);
    if (o.type === 'error' && o.message) ev.errors.push(String(o.message));
    if (o.type === 'turn.failed') ev.errors.push(String(o.error?.message ?? 'turn failed'));
    if (o.type === 'item.completed' && o.item?.type === 'error') ev.errors.push(String(o.item.message ?? 'error'));
  }
  return ev;
}

export class CodexCli extends CliAdapter {
  constructor(record) { super(record); this.schemas = { shot_analysis: SHOT_SCHEMA, shot_analysis_batch: BATCH_SCHEMA }; }

  buildArgs({ model, schemaPath, outPath, workDir, imagePaths }) {
    const a = ['exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-s', 'read-only', '--color', 'never', '-C', workDir, '--json'];
    if (schemaPath) a.push('--output-schema', schemaPath);
    a.push('-o', outPath);
    if (model) a.push('-m', model);
    a.push(...(this.rec.extra_args ?? []));
    for (const im of imagePaths) a.push('-i', im.path);
    a.push('-');   // prompt on stdin; LAST, after the variadic -i flags
    return a;
  }
  composePrompt({ system, prompt, imagePaths }) {
    const parts = [];
    if (system) parts.push(system);
    parts.push(prompt);
    if (imagePaths.length) parts.push(`The ${imagePaths.length} attached image(s) are numbered 1..${imagePaths.length} in the order attached.`);
    parts.push('Do not run commands or read files. Answer ONLY with the JSON object required by the output schema.');
    return parts.join('\n\n');
  }

  async runOnce({ model, system, prompt, imagePaths, schema, scratch, signal }) {
    const schemaPath = schema ? join(scratch.dir, 'schema.json') : null;
    if (schema) writeFileSync(schemaPath, JSON.stringify(toCodexStrict(schema)));
    const outPath = join(scratch.dir, 'out.json');
    const args = this.buildArgs({ model, schemaPath, outPath, workDir: scratch.work, imagePaths });
    const res = await spawnCapture(this.command(), args, { stdin: this.composePrompt({ system, prompt, imagePaths }), cwd: scratch.work, env: cliEnv(), signal, timeoutMs: this.rec.timeout_ms, maxStdout: this.rec.max_output_bytes });
    if (res.timedOut) throw this.timeoutError(this.rec.timeout_ms);
    const ev = parseCodexEvents(res.stdout);
    let text = null;
    if (existsSync(outPath)) { try { text = readFileSync(outPath, 'utf8'); } catch { /* fall back to events */ } }
    if (!text?.trim()) text = ev.messages.at(-1) ?? null;
    if (res.code !== 0 || !text?.trim()) throw this.classify({ messages: ev.errors, stderr: res.stderr }) ;
    const usage = ev.usage ? { input_tokens: ev.usage.input_tokens ?? null, output_tokens: ev.usage.output_tokens ?? null, cached_input_tokens: ev.usage.cached_input_tokens ?? null, reasoning_output_tokens: ev.usage.reasoning_output_tokens ?? null } : null;
    const out = { text, usage, raw: { cli: 'codex', exit_code: res.code, duration_ms: res.durationMs, events: ev.types.slice(0, 200), thread_id: ev.threadId, truncated_stdout: res.truncated, stderr_tail: this.redact(res.stderr.slice(-1500)) } };
    if (schema) { const ex = extractJson(text); if (ex.error) out.json_error = ex.error; else out.json = stripNulls(ex.value); }
    return out;
  }
}
registerAdapterType('codex-cli', (record) => new CodexCli(record));
