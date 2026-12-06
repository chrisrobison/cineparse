// User-level provider configuration. Lives OUTSIDE every project: $VIDEO_STUDIO_HOME (default ~/.config/video-studio),
// providers.json with mode 0600. Secrets can be given as an env var name (api_key_env, preferred) or stored in the file.
// Secrets never enter project.sqlite, project.json, exports, logs or API responses (see mask()).
import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, existsSync, appendFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StudioError, badRequest, notFound } from '../util/errors.js';
import { OPENAI_DECLARABLE as DECLARABLE } from './capabilities.js';
import { hasAdapterType, adapterTypes } from './registry.js';
import { isCliKind, normalizeCliProvider, CLI_KINDS } from './cli-config.js';

export const MASK = '********';
export const studioHome = () => process.env.VIDEO_STUDIO_HOME || join(homedir(), '.config', 'video-studio');
export const providersFile = () => join(studioHome(), 'providers.json');
export const ledgerFile = () => join(studioHome(), 'spend-ledger.jsonl');

const EMPTY = () => ({ version: 1, providers: {}, limits: { total_usd: null, monthly_usd: null, max_calls: null, max_tokens: null, max_credits: null } });

export function loadUserConfig() {
  const f = providersFile();
  if (!existsSync(f)) return EMPTY();
  try {
    const c = JSON.parse(readFileSync(f, 'utf8'));
    return { ...EMPTY(), ...c, providers: c.providers ?? {}, limits: { ...EMPTY().limits, ...(c.limits ?? {}) } };
  } catch (e) { throw new StudioError(`Cannot read ${f}: ${e.message}`, { code: 'BAD_PROVIDER_CONFIG', status: 500 }); }
}
export function saveUserConfig(cfg) {
  const home = studioHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const f = providersFile(), tmp = f + '.tmp';
  writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, f);
  chmodSync(f, 0o600);
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const num = (v, name, { min = 0, max = Infinity, int = false } = {}) => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || Number.isNaN(v) || v < min || v > max || (int && !Number.isInteger(v))) throw badRequest(`${name} must be ${int ? 'an integer' : 'a number'} in [${min}, ${max}]`);
  return v;
};

/** validate + normalise a provider record (no secrets are added here) */
export function normalizeProvider(input, { existing } = {}) {
  const o = { ...(existing ?? {}), ...input };
  if (!ID_RE.test(o.id ?? '')) throw badRequest('provider id must match [a-z0-9][a-z0-9_-]{0,39}');
  delete o.billing_mode;   // read-only field of the API view
  if (o.kind !== undefined) { if (o.kind && !input.type && !existing?.type) o.type = o.kind; delete o.kind; }   // "kind" is an alias of "type"
  o.type = o.type ?? 'openai-compatible';
  if (isCliKind(o.type)) return normalizeCliProvider(o);
  if (o.type === 'openart') {   // no base_url, no key: the claude CLI uses its own login for the connector
    if (o.base_url || o.api_key || o.api_key_env) throw badRequest('openart providers have no base_url or API key (the claude CLI holds the OpenArt connector login; the app never reads it)');
    o.capabilities = ['image_generation', 'video_generation'];
    o.claude_model = o.claude_model ?? 'haiku';
    if (typeof o.claude_model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:\/@-]{0,99}$/.test(o.claude_model)) throw badRequest('claude_model must be a model name or alias such as haiku');
    if (o.command == null || o.command === '') delete o.command; else if (typeof o.command !== 'string' || /[\0\r\n]/.test(o.command)) throw badRequest('command must be a single executable path or name');
    o.timeout_ms = o.timeout_ms ?? 180000;
    if (!(Number.isInteger(o.timeout_ms) && o.timeout_ms >= 1000 && o.timeout_ms <= 3600000)) throw badRequest('timeout_ms must be an integer in [1000, 3600000]');
    o.models = {}; o.prices = {};
    return o;
  }
  if (!hasAdapterType(o.type)) throw badRequest(`unknown provider type "${o.type}"`, { allowed: [...adapterTypes(), ...Object.keys(CLI_KINDS)] });
  let u;
  try { u = new URL(o.base_url); } catch { throw badRequest('base_url must be an absolute http(s) URL, e.g. https://api.openai.com/v1 or http://localhost:11434/v1'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw badRequest('base_url must be http or https');
  o.base_url = o.base_url.replace(/\/+$/, '');
  if (o.api_key !== undefined && o.api_key !== null && (typeof o.api_key !== 'string')) throw badRequest('api_key must be a string');
  if (o.api_key === MASK) o.api_key = existing?.api_key;   // masked placeholder echoed back by a client: keep the stored key
  if (o.api_key === '') delete o.api_key;
  if (o.api_key_env != null && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.api_key_env)) throw badRequest('api_key_env must be an environment variable name');
  if (o.api_key_env === '') delete o.api_key_env;
  const caps = o.capabilities ?? DECLARABLE.filter((c) => c !== 'image_embedding');
  if (!Array.isArray(caps) || caps.some((c) => !DECLARABLE.includes(c))) throw badRequest('capabilities must be a list of implemented capabilities', { allowed: DECLARABLE });
  o.capabilities = [...new Set(caps)];
  o.models = o.models && typeof o.models === 'object' ? o.models : {};          // default model per capability
  o.prices = o.prices && typeof o.prices === 'object' ? o.prices : {};
  for (const [m, p] of Object.entries(o.prices)) {
    for (const [k, v] of Object.entries(p ?? {})) {
      if (!['input_per_1m', 'output_per_1m', 'per_image', 'per_minute', 'per_call'].includes(k)) throw badRequest(`prices["${m}"]: unknown key "${k}" (input_per_1m, output_per_1m, per_image, per_minute, per_call; USD)`);
      num(v, `prices["${m}"].${k}`);
    }
  }
  o.json_mode = o.json_mode ?? 'auto';
  if (!['auto', 'json_schema', 'json_object', 'none'].includes(o.json_mode)) throw badRequest('json_mode must be auto|json_schema|json_object|none');
  o.token_param = o.token_param ?? 'max_tokens';
  if (!['max_tokens', 'max_completion_tokens'].includes(o.token_param)) throw badRequest('token_param must be max_tokens|max_completion_tokens');
  num(o.timeout_ms, 'timeout_ms', { min: 100, int: true }); o.timeout_ms ??= 120000;
  num(o.max_retries, 'max_retries', { max: 10, int: true }); o.max_retries ??= 2;
  num(o.concurrency, 'concurrency', { min: 1, max: 64, int: true }); o.concurrency ??= 4;
  num(o.retry_base_ms, 'retry_base_ms', { max: 60000 }); o.retry_base_ms ??= 500;
  if (o.headers != null && (typeof o.headers !== 'object' || Array.isArray(o.headers) || Object.values(o.headers).some((v) => typeof v !== 'string'))) throw badRequest('headers must be an object of strings');
  if (o.image_embeddings != null) {
    const ie = o.image_embeddings;
    if (typeof ie !== 'object' || typeof ie.path !== 'string' || !ie.path.startsWith('/')) throw badRequest('image_embeddings must be { path: "/embeddings_image", style: "data_url_array" | "jina_objects" }');
    ie.style = ie.style ?? 'data_url_array';
    if (!['data_url_array', 'jina_objects'].includes(ie.style)) throw badRequest('image_embeddings.style must be data_url_array|jina_objects');
    if (!o.capabilities.includes('image_embedding')) o.capabilities.push('image_embedding');
  } else if (o.capabilities.includes('image_embedding')) throw badRequest('image_embedding capability requires image_embeddings: { path, style }');
  const known = ['id', 'type', 'name', 'base_url', 'api_key', 'api_key_env', 'capabilities', 'models', 'prices', 'json_mode', 'token_param', 'timeout_ms', 'max_retries', 'concurrency', 'retry_base_ms', 'headers', 'image_embeddings', 'omit_temperature', 'max_upload_mib'];
  for (const k of Object.keys(o)) if (!known.includes(k)) throw badRequest(`unknown provider field "${k}"`, { allowed: known });
  return o;
}

export const listProviderRecords = () => Object.values(loadUserConfig().providers);
export function getProviderRecord(id) { return loadUserConfig().providers[id] ?? null; }
export function requireProviderRecord(id) { const r = getProviderRecord(id); if (!r) throw notFound(`Provider "${id}"`); return r; }
export function upsertProvider(input, { create = false } = {}) {
  const cfg = loadUserConfig();
  const existing = cfg.providers[input.id];
  if (create && existing) throw new StudioError(`Provider "${input.id}" already exists`, { code: 'EXISTS', status: 409 });
  if (!create && !existing) throw notFound(`Provider "${input.id}"`);
  const rec = normalizeProvider(input, { existing });
  cfg.providers[rec.id] = rec;
  saveUserConfig(cfg);
  return rec;
}
export function removeProvider(id) {
  const cfg = loadUserConfig();
  if (!cfg.providers[id]) throw notFound(`Provider "${id}"`);
  delete cfg.providers[id];
  saveUserConfig(cfg);
}
export const GLOBAL_LIMIT_KEYS = ['total_usd', 'monthly_usd', 'max_calls', 'max_tokens', 'max_credits'];   // max_credits: OpenArt credits across all projects
export function globalLimits() { return loadUserConfig().limits; }
export function setGlobalLimits(patch) {
  const cfg = loadUserConfig();
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (!GLOBAL_LIMIT_KEYS.includes(k)) throw badRequest(`unknown limit "${k}"`, { allowed: GLOBAL_LIMIT_KEYS });
    if (v !== null && !(typeof v === 'number' && v >= 0)) throw badRequest(`${k} must be null or a number >= 0`);
    cfg.limits[k] = v;
  }
  saveUserConfig(cfg);
  return cfg.limits;
}

/** the actual secret (env var wins over the stored key). Never log or return this. */
export function resolveApiKey(rec) {
  const envName = rec.api_key_env || `VIDEO_STUDIO_KEY_${rec.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const fromEnv = process.env[envName];
  if (fromEnv) return fromEnv;
  return rec.api_key || null;
}
export function keySource(rec) {
  const envName = rec.api_key_env || `VIDEO_STUDIO_KEY_${rec.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  if (process.env[envName]) return 'env';
  return rec.api_key ? 'file' : 'none';
}
/** API-safe view: secrets replaced by the mask */
export function maskProvider(rec) {
  const out = { ...rec };
  out.kind = rec.type;
  out.billing_mode = isCliKind(rec.type) ? 'subscription' : 'metered';
  out.has_api_key = !!resolveApiKey(rec);
  out.key_source = keySource(rec);
  if (out.api_key) out.api_key = MASK; else delete out.api_key;
  if (out.headers) out.headers = Object.fromEntries(Object.keys(out.headers).map((k) => [k, MASK]));
  return out;
}

// ---- global spend ledger (append-only JSONL beside providers.json; no secrets, shared by all projects of this user)
export function ledgerAppend(entry) {
  try {
    mkdirSync(studioHome(), { recursive: true, mode: 0o700 });
    appendFileSync(ledgerFile(), JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch { /* the ledger is best effort; project spend stays authoritative */ }
}
let ledgerCache = { file: null, size: -1, mtime: 0, rows: [] };
export function ledgerRows() {
  const f = ledgerFile();
  if (!existsSync(f)) return [];
  const st = statSync(f);
  if (ledgerCache.file === f && ledgerCache.size === st.size && ledgerCache.mtime === st.mtimeMs) return ledgerCache.rows;
  const rows = [];
  for (const line of readFileSync(f, 'utf8').split('\n')) { if (!line) continue; try { rows.push(JSON.parse(line)); } catch { /* skip torn line */ } }
  ledgerCache = { file: f, size: st.size, mtime: st.mtimeMs, rows };
  return rows;
}
