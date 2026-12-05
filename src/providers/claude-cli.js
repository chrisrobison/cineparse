// "claude-cli" adapter: shells out to Claude Code in print mode (Claude subscription via the CLI's own OAuth login).
//   echo "<prompt>" | claude -p --output-format json --no-session-persistence --permission-mode dontAsk --setting-sources ""
//        --disable-slash-commands --strict-mcp-config --mcp-config <empty.json> --tools Read --allowedTools "Read(//<frames>/**)"
//        --add-dir <frames> --system-prompt <text> --json-schema <schema> [--model m]
// Frames are copied (and downscaled) into a per-call scratch dir; the model views them with the Read tool, and Read is scoped by
// permission rule to exactly that directory. Without images no tool is available at all. --bare is NOT used: it skips the OAuth login.
// Result JSON (verified): { type:"result", is_error, result, structured_output, usage:{input_tokens,cache_*,output_tokens}, total_cost_usd,
//   num_turns, permission_denials, api_error_status, subtype }. total_cost_usd is a list-price equivalent, never recorded as spend.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliAdapter } from './cli-common.js';
import { spawnCapture } from './cli-process.js';
import { cliEnv } from './cli-detect.js';
import { ProviderError } from './errors.js';
import { extractJson } from './json.js';
import { registerAdapterType } from './registry.js';
import { SHOT_SCHEMA, BATCH_SCHEMA } from '../semantic/analysis-jsonschema.js';

const builtinName = (t) => /^([A-Za-z][A-Za-z0-9_]*)/.exec(t)?.[1] ?? t;

export class ClaudeCli extends CliAdapter {
  constructor(record) { super(record); this.schemas = { shot_analysis: SHOT_SCHEMA, shot_analysis_batch: BATCH_SCHEMA }; }

  /** { tools: built-in tool names for --tools, allowed: permission rules for --allowedTools } */
  toolPolicy(framesDir, hasImages) {
    const list = this.rec.allowed_tools ?? ['Read'];
    const mcp = list.filter((t) => t.startsWith('mcp__'));
    let builtin = list.filter((t) => !t.startsWith('mcp__'));
    if (!hasImages) builtin = [];   // built-in tools exist only to view the frames; a text-only call gets none
    const scope = `/${framesDir}/**`;   // "//abs/path/**": an absolute-path permission rule
    const allowed = [...builtin.map((t) => (/^(Read|Glob|Grep)$/.test(t) ? `${t}(${scope})` : t)), ...mcp];
    return { tools: [...new Set(builtin.map(builtinName))], allowed };
  }
  buildArgs({ model, system, schema, framesDir, hasImages, mcpPath }) {
    const { tools, allowed } = this.toolPolicy(framesDir, hasImages);
    if (hasImages && !tools.includes('Read')) throw new ProviderError('claude-cli needs the Read tool in allowed_tools to view image frames', { code: 'BAD_PROVIDER_CONFIG', status: 400 });
    const a = ['-p', '--output-format', 'json', '--no-session-persistence', '--permission-mode', 'dontAsk', '--setting-sources', '', '--disable-slash-commands', '--strict-mcp-config', '--mcp-config', mcpPath, '--tools', tools.join(',')];
    if (allowed.length) a.push('--allowedTools', ...allowed);
    if (hasImages) a.push('--add-dir', framesDir);
    if (system) a.push('--system-prompt', system);
    if (schema) a.push('--json-schema', JSON.stringify(schema));
    if (model) a.push('--model', model);
    a.push(...(this.rec.extra_args ?? []));
    return a;   // the prompt itself goes to stdin (all the options above that take lists are variadic)
  }
  composePrompt({ prompt, imagePaths }) {
    if (!imagePaths.length) return `${prompt}\n\nAnswer ONLY with the structured output. Do not use any tools.`;
    return `${prompt}\n\n${imagePaths.length} image file(s) belong to this task, numbered in the order referred to above. Open EVERY one with the Read tool (absolute paths below) before answering; use no other tool:\n${imagePaths.map((im, i) => `Image ${i + 1}: ${im.path}`).join('\n')}\n\nAnswer ONLY with the structured output.`;
  }

  async runOnce({ model, system, prompt, imagePaths, schema, scratch, signal }) {
    let mcpPath = this.rec.mcp_config_path;
    if (!mcpPath) { mcpPath = join(scratch.dir, 'no-mcp.json'); writeFileSync(mcpPath, '{"mcpServers":{}}'); }
    const args = this.buildArgs({ model, system, schema, framesDir: scratch.frames, hasImages: imagePaths.length > 0, mcpPath });
    const res = await spawnCapture(this.command(), args, { stdin: this.composePrompt({ prompt, imagePaths }), cwd: scratch.work, env: cliEnv(), signal, timeoutMs: this.rec.timeout_ms, maxStdout: this.rec.max_output_bytes });
    if (res.timedOut) throw this.timeoutError(this.rec.timeout_ms);
    const parsed = extractJson(res.stdout);
    const j = parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value) ? parsed.value : null;
    if (!j) {
      if (res.truncated) throw new ProviderError(`claude output exceeded ${this.rec.max_output_bytes} bytes and could not be parsed`, { code: 'PROVIDER_ERROR' });
      throw this.classify({ messages: res.code === 0 ? [] : [String(res.stdout).slice(0, 600)], stderr: res.stderr || (res.code === 0 ? 'claude printed no JSON result' : '') });
    }
    if (j.is_error || (res.code !== 0 && j.subtype !== 'success')) throw this.classify({ messages: [typeof j.result === 'string' ? j.result : '', j.subtype && j.subtype !== 'success' ? j.subtype : ''], status: j.api_error_status ?? null, stderr: res.stderr });
    const u = j.usage ?? null;
    const usage = u ? { input_tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), output_tokens: u.output_tokens ?? null, cache_read_input_tokens: u.cache_read_input_tokens ?? 0, cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0 } : null;
    const text = typeof j.result === 'string' && j.result ? j.result : (j.structured_output ? JSON.stringify(j.structured_output) : '');
    const out = { text, usage, raw: { cli: 'claude', exit_code: res.code, duration_ms: res.durationMs, num_turns: j.num_turns ?? null, subtype: j.subtype ?? null, permission_denials: (j.permission_denials ?? []).map((d) => ({ tool: d.tool_name, input: d.tool_input })), list_price_usd_equivalent: j.total_cost_usd ?? null, truncated_stdout: res.truncated, stderr_tail: this.redact(res.stderr.slice(-1500)) } };
    if (j.permission_denials?.length) out.warnings = [`${j.permission_denials.length} tool call(s) were denied by the read-only policy`];
    if (schema) {
      if (j.structured_output && typeof j.structured_output === 'object') out.json = j.structured_output;
      else { const ex = extractJson(text); if (ex.error) out.json_error = ex.error; else out.json = ex.value; }
    }
    return out;
  }
}
registerAdapterType('claude-cli', (record) => new ClaudeCli(record));
