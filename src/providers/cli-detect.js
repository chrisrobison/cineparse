// Detection of the official CLIs: installed? where? version? logged in? Everything is learned by running the CLI itself
// ("--version", "codex login status", "claude auth status"). The app NEVER opens the CLIs' credential files, and nothing
// identifying (e-mail, organisation, tokens) is copied out of their answers.
import { accessSync, statSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, isAbsolute } from 'node:path';
import { spawnCapture } from './cli-process.js';
import { CLI_KINDS } from './cli-config.js';
import { extractJson } from './json.js';

/** API keys in the environment would make the CLIs bill the API instead of the subscription: never pass them on */
export const STRIPPED_ENV = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN'];
export function cliEnv(base = process.env) {
  const env = { ...base, NO_COLOR: '1', CI: '1' };
  for (const k of STRIPPED_ENV) delete env[k];
  return env;
}

const isExec = (p) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
/** PATH plus the usual install locations (a server started from a GUI often has a short PATH) */
export function searchDirs(env = process.env) {
  const extra = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local', 'bin'), join(homedir(), '.npm-global', 'bin'), join(homedir(), '.claude', 'local')];
  return [...(env.PATH ?? '').split(delimiter).filter(Boolean), ...extra];
}
/** resolve `name` (bare name or path) to an executable path, or null */
export function findExecutable(name, env = process.env) {
  if (!name) return null;
  if (isAbsolute(name) || name.includes('/')) return isExec(name) ? name : null;
  for (const d of searchDirs(env)) for (const ext of process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']) { const p = join(d, name + ext); if (isExec(p)) return p; }
  return null;
}

const firstLine = (s) => String(s ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 200) ?? '';
async function probe(cmd, args, timeoutMs = 10000) {
  try { return await spawnCapture(cmd, args, { env: cliEnv(), timeoutMs, maxStdout: 256 * 1024, maxStderr: 64 * 1024, cwd: homedir() }); } catch (e) { return { code: -1, stdout: '', stderr: e.message, timedOut: false }; }
}

/** @returns {{kind, installed, path, version, logged_in, auth_method, plan, detail, billing_warning, checked_at}} (never throws) */
export async function detectCli(kind, { command } = {}) {
  const meta = CLI_KINDS[kind];
  const r = { kind, label: meta.label, installed: false, path: null, version: null, logged_in: null, auth_method: null, plan: null, detail: null, billing_warning: null, checked_at: new Date().toISOString() };
  const path = findExecutable(command || meta.binary);
  if (!path) { r.detail = command ? `command not found or not executable: ${command}` : `"${meta.binary}" was not found on PATH or in the usual install locations; set "command" to its full path`; return r; }
  r.installed = true; r.path = path;
  const v = await probe(path, ['--version'], 8000);
  r.version = v.code === 0 ? firstLine(v.stdout || v.stderr).replace(/^codex-cli\s+/, '') : null;
  if (v.code !== 0) { r.detail = `"${path} --version" failed: ${firstLine(v.stderr || v.stdout)}`; return r; }
  if (kind === 'codex-cli') {
    const s = await probe(path, ['login', 'status']);
    const text = firstLine(s.stdout) || firstLine(s.stderr);
    r.logged_in = s.code === 0 && !/not logged in/i.test(s.stdout + s.stderr);
    const m = /logged in using (.+)$/i.exec(text); r.auth_method = m ? m[1].trim() : null;
    r.detail = r.logged_in ? text : (text || 'not logged in: run "codex login" in a terminal');
    if (r.logged_in && /api key/i.test(r.auth_method ?? '')) r.billing_warning = 'Codex is logged in with an API key, so calls are billed to that key instead of your ChatGPT subscription. Run "codex login" and choose ChatGPT.';
  } else {
    const s = await probe(path, ['auth', 'status']);
    const j = extractJson(s.stdout);
    if (j.value && typeof j.value === 'object') {
      r.logged_in = j.value.loggedIn === true;
      r.auth_method = j.value.authMethod ?? null; r.plan = j.value.subscriptionType ?? null;   // deliberately NOT copying email / org ids
      r.detail = r.logged_in ? `logged in via ${r.auth_method ?? 'unknown method'}${r.plan ? `, plan ${r.plan}` : ''}` : 'not logged in: run "claude auth login" (or /login inside claude) in a terminal';
      if (r.logged_in && r.auth_method && r.auth_method !== 'claude.ai') r.billing_warning = `Claude Code is authenticated with "${r.auth_method}", not a Claude subscription login, so usage may be billed to the API.`;
    } else { r.logged_in = s.code === 0; r.detail = firstLine(s.stderr || s.stdout) || (r.logged_in ? 'logged in' : 'not logged in'); }
  }
  return r;
}
