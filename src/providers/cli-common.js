// Shared machinery of the CLI-subscription providers (codex-cli, claude-cli): scratch directories, image preparation (optional ffmpeg
// downscale), failure classification (rate limit / auth / transient), retry with backoff, concurrency limit, detection and a real
// round-trip test. Subclasses only build the argument array and parse the CLI's own output format.
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Semaphore } from './http.js';
import { ProviderError, RateLimitError, isRateLimited } from './errors.js';
import { NOT_IMPLEMENTED } from './capabilities.js';
import { CLI_KINDS, CLI_CAPABILITIES } from './cli-config.js';
import { detectCli, findExecutable, cliEnv } from './cli-detect.js';
import { AbortedError, isAbort } from '../util/errors.js';
import { runProcess } from '../util/proc.js';
import { FFMPEG } from '../ffmpeg.js';

export const RATE_RE = /(usage|rate|message|session|weekly|daily|hourly|5-?hour|token)\s*limit|hit your limit|limit (reached|exceeded)|too many requests|\b429\b|quota (exceeded|reached)|rate_limit|exceeded your (current )?quota/i;
export const AUTH_RE = /not logged in|\/login|login required|log ?in again|sign in|unauthori[sz]ed|\b401\b|\b403\b|forbidden|authentication (failed|error|required)|oauth|invalid (api key|token)|(token|session) (has )?(expired|revoked)|org(anization)?_not_allowed|billing|credit balance/i;
export const TRANSIENT_RE = /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network error|temporar(y|ily)|\b(500|502|503|504|529)\b|overloaded|service unavailable|connection (reset|refused|closed)|stream disconnected|timed out/i;

const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal?.aborted) return rej(new AbortedError());
  const t = setTimeout(() => { signal?.removeEventListener('abort', ab); res(); }, ms);
  const ab = () => { clearTimeout(t); rej(new AbortedError()); };
  signal?.addEventListener('abort', ab, { once: true });
});

/** model name to pass through, or null to let the CLI use its own default */
export function cliModelArg(model) { return !model || model === 'default' ? null : model; }

export class CliAdapter {
  constructor(record) {
    this.rec = record;
    this.kind = record.type;
    this.meta = CLI_KINDS[record.type];
    this.billing = 'subscription';
    this.sem = new Semaphore(record.concurrency ?? 1);
  }
  supports(cap) { return CLI_CAPABILITIES.includes(cap) && this.rec.capabilities.includes(cap); }
  get batchSize() { return this.rec.batch_size ?? 1; }
  get overheadTokens() { return this.rec.overhead_tokens ?? this.meta.defaultOverheadTokens; }
  /** executable to run: configured path, or auto-detected from PATH and the usual install locations */
  command() { return findExecutable(this.rec.command || this.meta.binary) ?? (this.rec.command || this.meta.binary); }
  redact(s) {
    return String(s ?? '')
      .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/g, 'Bearer ***')
      .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{12,}/g, '***')
      .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '***');
  }

  // ---- failure handling
  /** messages: strings the CLI itself reported (structured events); stderr is consulted last, minus MCP chatter from the user's own config */
  classify({ messages = [], stderr = '', status = null }) {
    const own = messages.filter(Boolean).join('\n');
    const noise = String(stderr).split('\n').filter((l) => !/mcp/i.test(l)).join('\n').trim();
    const text = (own || noise).trim();
    const shown = this.redact(text.slice(0, 600)) || 'no error text was produced';
    const name = this.meta.label.replace(/ \(.*/, '');
    if (status === 429 || RATE_RE.test(text)) {
      const m = /(?:try again|retry|resets?)(?: in| at| after)?\s+([^.\n]{3,40})/i.exec(text);
      return new RateLimitError(`${name} usage or rate limit reached: ${shown}`, { body: shown, retryAfterSec: null, hint: m?.[1] ?? null });
    }
    if (status === 401 || status === 403 || AUTH_RE.test(text)) return new ProviderError(`${name} authentication/authorization failed: ${shown}. Fix the login in a terminal (${this.kind === 'codex-cli' ? 'codex login' : 'claude auth login'}) and retry.`, { code: 'PROVIDER_AUTH', status: 401, body: shown });
    return new ProviderError(`${name} failed: ${shown}`, { code: 'PROVIDER_ERROR', retriable: TRANSIENT_RE.test(text), body: shown });
  }
  timeoutError(ms) { return new ProviderError(`${this.meta.label.replace(/ \(.*/, '')} did not finish within ${ms} ms and was stopped`, { code: 'PROVIDER_TIMEOUT', retriable: true }); }

  // ---- scratch + images
  makeScratch(root) {
    const base = root ?? join(tmpdir(), 'video-studio-cli');
    mkdirSync(base, { recursive: true });
    const dir = realpathSync(mkdtempSync(join(base, 'call-')));
    const frames = join(dir, 'frames'), work = join(dir, 'work');
    mkdirSync(frames); mkdirSync(work);
    return { dir, frames, work, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }
  /** write images into the scratch frames dir; downscale to max_image_edge when larger (never upscale) */
  async prepareImages(images, framesDir, signal) {
    const edge = this.rec.max_image_edge ?? null;
    const out = [];
    for (let i = 0; i < images.length; i++) {
      const im = images[i];
      const ext = /png/i.test(im.mime ?? '') ? 'png' : 'jpg';
      const base = `frame_${String(i + 1).padStart(3, '0')}`;
      let path = join(framesDir, `${base}.${ext}`);
      writeFileSync(path, im.buffer);
      let resized = false;
      const known = Number.isFinite(im.width) && Number.isFinite(im.height);
      if (edge && (!known || Math.max(im.width, im.height) > edge)) {
        const dst = join(framesDir, `${base}_s.jpg`);
        const vf = `scale=w='if(gt(iw,ih),min(${edge},iw),-2)':h='if(gt(iw,ih),-2,min(${edge},ih))'`;
        try { await runProcess(FFMPEG(), ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', path, '-vf', vf, '-q:v', '2', dst], { signal }); rmSync(path); path = dst; resized = true; }
        catch (e) { if (isAbort(e)) throw e; rmSync(dst, { force: true }); /* keep the original on any ffmpeg problem */ }
      }
      out.push({ path, note: im.note ?? null, resized });
    }
    return out;
  }

  // ---- execution with retry
  /** subclasses implement runOnce({ model, system, prompt, imagePaths, schema, scratch, signal }) -> { text, json?, json_error?, usage, raw } */
  async execute({ model, system, prompt, images = [], jsonSchema, signal, scratchRoot }) {
    return this.sem.run(async () => {
      const scratch = this.makeScratch(scratchRoot);
      try {
        const imagePaths = images.length ? await this.prepareImages(images, scratch.frames, signal) : [];
        const schema = jsonSchema?.schema ?? (jsonSchema && jsonSchema.type ? jsonSchema : null);
        let attempt = 0;
        for (;;) {
          attempt++;
          try {
            const r = await this.runOnce({ model: cliModelArg(model), system, prompt, imagePaths, schema, scratch, signal });
            return { ...r, attempts: attempt, json_mode: schema ? 'native_schema' : 'none' };
          } catch (e) {
            e.attempts = attempt;
            if (isAbort(e) || isRateLimited(e) || !e.retriable || attempt > (this.rec.max_retries ?? 1)) throw e;
            await sleep((this.rec.retry_base_ms ?? 2000) * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5), signal);
          }
        }
      } finally { scratch.cleanup(); }
    }, signal);
  }
  analyzeImages(p) { return this.execute({ ...p, images: p.images ?? [] }); }
  generateText(p) { return this.execute({ ...p, images: [] }); }

  /** real tiny round trip (spends one small call of the subscription) plus the installed/logged-in facts */
  async testConnection({ signal } = {}) {
    const t0 = Date.now();
    const det = await detectCli(this.kind, { command: this.rec.command });
    const base = { ok: false, status: null, latency_ms: null, message: det.detail, auth_ok: det.logged_in, installed: det.installed, path: det.path, version: det.version, logged_in: det.logged_in, billing_warning: det.billing_warning };
    if (!det.installed || det.logged_in === false) return base;
    try {
      const r = await this.generateText({ model: this.rec.models?.text_generation ?? this.rec.model, system: 'You are a connectivity probe. Answer only with the requested JSON.', prompt: 'Return the JSON object {"ok": true}.',
        jsonSchema: { name: 'ping', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } }, signal });
      const ok = r.json?.ok === true;
      return { ...base, ok, latency_ms: Date.now() - t0, auth_ok: true, message: ok ? 'round trip ok' : `unexpected answer: ${this.redact(String(r.text).slice(0, 200))}`, usage: r.usage ?? null };
    } catch (e) {
      if (isAbort(e)) throw e;
      return { ...base, latency_ms: Date.now() - t0, auth_ok: e.code === 'PROVIDER_AUTH' ? false : base.auth_ok, rate_limited: isRateLimited(e), message: this.redact(e.message) };
    }
  }

  // ---- capabilities this adapter does NOT provide (other providers / local fallbacks serve them)
  unsupported(cap) { return new ProviderError(`${this.meta.label} does not support ${cap}; select another provider for it (local visual features are used for image embeddings when none is selected)`, { code: 'PROVIDER_UNSUPPORTED', status: 501 }); }
  embedTexts() { throw this.unsupported('text_embedding'); }
  embedImages() { throw this.unsupported('image_embedding'); }
  transcribe() { throw this.unsupported('speech_transcription'); }
  analyzeVideo() { throw NOT_IMPLEMENTED('video_analysis', 2); }
  generateImage() { throw NOT_IMPLEMENTED('image_generation', 4); }
  generateVideo() { throw NOT_IMPLEMENTED('video_generation', 4); }
}
export { cliEnv };
