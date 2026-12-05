// Validation/normalisation of the CLI provider records ("codex-cli" and "claude-cli"). No shell is ever involved: the command is a single
// executable path and every extra argument is checked against a per-kind allowlist.
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { badRequest } from '../util/errors.js';

export const CLI_KINDS = {
  'codex-cli': { binary: 'codex', label: 'Codex CLI (ChatGPT subscription)', defaultOverheadTokens: 15000, defaultSecondsPerCall: 10 },
  'claude-cli': { binary: 'claude', label: 'Claude Code CLI (Claude subscription)', defaultOverheadTokens: 5000, defaultSecondsPerCall: 8 },
};
export const isCliKind = (t) => Object.hasOwn(CLI_KINDS, t);
export const isCliRecord = (r) => isCliKind(r?.type);
export const CLI_CAPABILITIES = ['image_analysis', 'text_generation'];
export const CLI_FIELDS = ['id', 'type', 'name', 'capabilities', 'models', 'model', 'command', 'extra_args', 'timeout_ms', 'max_retries', 'retry_base_ms', 'concurrency', 'batch_size',
  'max_image_edge', 'overhead_tokens', 'seconds_per_call', 'mcp_config_path', 'allowed_tools', 'max_output_bytes'];

/** extra CLI flags a user may add. Anything else is refused (no arbitrary arguments, e.g. no sandbox / approval / config overrides). */
const EXTRA = {
  'codex-cli': [
    { flag: ['-c', '--config'], value: /^(model_reasoning_effort|model_verbosity|model_reasoning_summary)="?[a-z_]{2,16}"?$/ },
  ],
  'claude-cli': [
    { flag: ['--effort'], value: /^(low|medium|high|xhigh|max)$/ },
  ],
};
/** tools that stay usable without an MCP config (read-only, scoped to the frames directory by the adapter) */
export const SAFE_BUILTIN_TOOLS = ['Read', 'Glob', 'Grep'];
const TOOL_RE = /^([A-Za-z][A-Za-z0-9_]*)(\([^\n\r\0]{0,300}\))?$/;
const MCP_TOOL_RE = /^mcp__[A-Za-z0-9_-]+(__[A-Za-z0-9_*-]+)?$/;

export function validateExtraArgs(kind, args) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) throw badRequest('extra_args must be an array of strings');
  const rules = EXTRA[kind] ?? [];
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const rule = rules.find((r) => r.flag.includes(args[i]));
    if (!rule) throw badRequest(`extra_args: "${args[i]}" is not allowed for ${kind}`, { allowed: rules.flatMap((r) => r.flag) });
    const val = args[i + 1];
    if (typeof val !== 'string' || !rule.value.test(val)) throw badRequest(`extra_args: invalid value for ${args[i]}`);
    out.push(args[i], val); i++;
  }
  return out;
}

const int = (v, name, min, max) => { if (!(Number.isInteger(v) && v >= min && v <= max)) throw badRequest(`${name} must be an integer in [${min}, ${max}]`); return v; };

/** returns the normalised CLI record; `o` is already merged with the existing record */
export function normalizeCliProvider(o) {
  const kind = CLI_KINDS[o.type];
  if (o.base_url) throw badRequest(`${o.type} providers run a local program and have no base_url`);
  if (o.api_key || o.api_key_env) throw badRequest(`${o.type} providers use the CLI's own login; they have no API key (the app never reads or stores the CLI's login data)`);
  const caps = o.capabilities ?? CLI_CAPABILITIES;
  if (!Array.isArray(caps) || !caps.length || caps.some((c) => !CLI_CAPABILITIES.includes(c))) throw badRequest(`${o.type} supports only ${CLI_CAPABILITIES.join(', ')} (embeddings, transcription and diarization are served by other providers or the local fallbacks)`, { allowed: CLI_CAPABILITIES });
  o.capabilities = [...new Set(caps)];
  o.models = o.models && typeof o.models === 'object' ? o.models : {};
  for (const [c, m] of Object.entries(o.models)) if (!CLI_CAPABILITIES.includes(c) || typeof m !== 'string') throw badRequest('models must map image_analysis/text_generation to model names');
  if (o.model == null || o.model === '') delete o.model; else if (typeof o.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:\/@-]{0,99}$/.test(o.model)) throw badRequest('model must be a model name such as gpt-5 or sonnet');
  if (o.command == null || o.command === '') delete o.command;
  else if (typeof o.command !== 'string' || /[\0\r\n]/.test(o.command) || o.command.length > 1000) throw badRequest('command must be a single executable path or name');
  o.extra_args = validateExtraArgs(o.type, o.extra_args ?? []);
  o.timeout_ms = o.timeout_ms ?? 180000; int(o.timeout_ms, 'timeout_ms', 1000, 3600000);
  o.max_retries = o.max_retries ?? 1; int(o.max_retries, 'max_retries', 0, 5);
  o.retry_base_ms = o.retry_base_ms ?? 2000; int(o.retry_base_ms, 'retry_base_ms', 0, 60000);
  o.concurrency = o.concurrency ?? 1; int(o.concurrency, 'concurrency', 1, 4);
  o.batch_size = o.batch_size ?? 4; int(o.batch_size, 'batch_size', 1, 12);
  o.max_image_edge = o.max_image_edge === undefined ? 1024 : o.max_image_edge;
  if (o.max_image_edge === 0) o.max_image_edge = null;
  if (o.max_image_edge !== null) int(o.max_image_edge, 'max_image_edge (0 or null = original size)', 64, 8192);
  o.overhead_tokens = o.overhead_tokens ?? kind.defaultOverheadTokens; int(o.overhead_tokens, 'overhead_tokens', 0, 1000000);
  o.seconds_per_call = o.seconds_per_call ?? kind.defaultSecondsPerCall; if (!(typeof o.seconds_per_call === 'number' && o.seconds_per_call >= 0 && o.seconds_per_call <= 3600)) throw badRequest('seconds_per_call must be a number in [0, 3600]');
  o.max_output_bytes = o.max_output_bytes ?? 16 * 1024 * 1024; int(o.max_output_bytes, 'max_output_bytes', 1024, 256 * 1024 * 1024);
  if (o.type === 'claude-cli') {
    if (o.mcp_config_path == null || o.mcp_config_path === '') delete o.mcp_config_path;
    else {
      if (typeof o.mcp_config_path !== 'string' || !isAbsolute(o.mcp_config_path) || /[\0\r\n]/.test(o.mcp_config_path)) throw badRequest('mcp_config_path must be an absolute path to an MCP config JSON file');
      if (!existsSync(o.mcp_config_path)) throw badRequest(`mcp_config_path does not exist: ${o.mcp_config_path}`);
    }
    const tools = o.allowed_tools ?? ['Read'];
    if (!Array.isArray(tools) || !tools.length || tools.some((t) => typeof t !== 'string')) throw badRequest('allowed_tools must be a non-empty array of tool names (default ["Read"])');
    for (const t of tools) {
      const name = TOOL_RE.exec(t)?.[1];
      if (MCP_TOOL_RE.test(t)) { if (!o.mcp_config_path) throw badRequest(`allowed_tools: "${t}" is an MCP tool but no mcp_config_path is set`); continue; }
      if (!name || !SAFE_BUILTIN_TOOLS.includes(name)) throw badRequest(`allowed_tools: "${t}" is not permitted. Without an MCP config only ${SAFE_BUILTIN_TOOLS.join(', ')} are allowed (no shell, no file writes, no network); with mcp_config_path you may also list mcp__server__tool names.`);
    }
    o.allowed_tools = [...new Set(tools)];
  } else {
    if (o.mcp_config_path != null || o.allowed_tools != null) throw badRequest('mcp_config_path and allowed_tools apply to claude-cli only');
    delete o.mcp_config_path; delete o.allowed_tools;
  }
  for (const k of Object.keys(o)) if (!CLI_FIELDS.includes(k)) throw badRequest(`unknown provider field "${k}" for ${o.type}`, { allowed: CLI_FIELDS });
  return o;
}
