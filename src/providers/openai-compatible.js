// "openai-compatible" adapter: works against OpenAI, Azure-style gateways and local servers that speak the same API
// (Ollama /v1, LM Studio, llama.cpp server, vLLM, faster-whisper-server, Infinity ...).
// base_url INCLUDES the version prefix, e.g. https://api.openai.com/v1 or http://localhost:11434/v1.
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Semaphore, fetchWithRetry } from './http.js';
import { ProviderError } from './errors.js';
import { extractJson } from './json.js';
import { registerAdapterType } from './registry.js';
import { NOT_IMPLEMENTED } from './capabilities.js';

const JSON_HINT = /response_format|json_schema|json_object|json mode|schema|structured|not support|unsupported|unrecognized|invalid.*(type|parameter)/i;

export class OpenAICompatible {
  constructor(record, { apiKey = null, fetchImpl = fetch } = {}) {
    this.rec = record;
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.sem = new Semaphore(record.concurrency ?? 4);
    this.jsonMode = null;   // learned downgrade for json_mode "auto" (json_schema -> json_object -> none)
  }
  supports(cap) { return this.rec.capabilities.includes(cap); }
  redact(s) {
    let t = String(s ?? '');
    for (const secret of [this.apiKey, ...Object.values(this.rec.headers ?? {})]) if (secret && secret.length >= 4) t = t.split(secret).join('***');
    return t;
  }
  headers(extra = {}) {
    const h = { ...(this.rec.headers ?? {}), ...extra };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }
  url(path) { return this.rec.base_url + path; }

  async request(path, init, { signal, retries = this.rec.max_retries, timeoutMs = this.rec.timeout_ms } = {}) {
    return this.sem.run(() => fetchWithRetry(this.url(path), init, {
      retries, baseMs: this.rec.retry_base_ms, timeoutMs, signal, fetchImpl: this.fetchImpl, redact: (s) => this.redact(s),
    }), signal);
  }
  async errorFrom(res) {
    const body = this.redact(await res.text().catch(() => ''));
    let msg = body.slice(0, 400);
    try { const j = JSON.parse(body); msg = j.error?.message ?? j.message ?? j.detail ?? msg; if (typeof msg !== 'string') msg = JSON.stringify(msg); } catch { /* plain text */ }
    return new ProviderError(`HTTP ${res.status} from provider: ${String(msg).slice(0, 400)}`, { httpStatus: res.status, body: body.slice(0, 2000), code: res.status === 401 || res.status === 403 ? 'PROVIDER_AUTH' : 'PROVIDER_ERROR' });
  }

  async testConnection({ signal } = {}) {
    const t0 = Date.now();
    try {
      const { res } = await this.request('/models', { method: 'GET', headers: this.headers() }, { signal, retries: 0, timeoutMs: Math.min(this.rec.timeout_ms, 10000) });
      const latency = Date.now() - t0;
      if (!res.ok) { const e = await this.errorFrom(res); return { ok: false, status: res.status, latency_ms: latency, message: e.message, auth_ok: res.status !== 401 && res.status !== 403 }; }
      let models = null;
      try { const j = await res.json(); models = (j.data ?? j.models ?? []).map((m) => m.id ?? m.name).filter(Boolean).slice(0, 50); } catch { /* not JSON */ }
      return { ok: true, status: res.status, latency_ms: latency, message: 'connected', models, auth_ok: true };
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      return { ok: false, status: e.httpStatus ?? null, latency_ms: Date.now() - t0, message: this.redact(e.message), auth_ok: null };
    }
  }

  // ---------- chat
  /** modes to try, best first */
  modesFor(wantJson) {
    if (!wantJson) return ['none'];
    const m = this.rec.json_mode ?? 'auto';
    const chain = ['json_schema', 'json_object', 'none'];
    if (m === 'auto') return chain.slice(Math.max(0, chain.indexOf(this.jsonMode ?? 'json_schema')));
    return chain.slice(chain.indexOf(m));
  }
  /**
   * messages: OpenAI chat messages. json: { name, schema } | true | falsy.
   * Returns { text, json (parsed or undefined), json_error, usage, raw, attempts, json_mode }.
   */
  async chat({ model, messages, json, temperature, maxTokens, signal }) {
    const modes = this.modesFor(!!json);
    let lastErr = null, attempts = 0;
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[i];
      const body = { model, messages };
      if (temperature != null && !this.rec.omit_temperature) body.temperature = temperature;
      if (maxTokens) body[this.rec.token_param ?? 'max_tokens'] = maxTokens;
      if (mode === 'json_schema' && json?.schema) body.response_format = { type: 'json_schema', json_schema: { name: json.name ?? 'result', schema: json.schema, strict: false } };
      else if (mode === 'json_schema' || mode === 'json_object') body.response_format = { type: 'json_object' };
      const { res, attempts: a } = await this.request('/chat/completions', { method: 'POST', headers: this.headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) }, { signal });
      attempts += a;
      if (!res.ok) {
        const err = await this.errorFrom(res);
        if ((res.status === 400 || res.status === 422) && mode !== 'none' && JSON_HINT.test(err.message + err.body) && i < modes.length - 1) { lastErr = err; if ((this.rec.json_mode ?? 'auto') === 'auto') this.jsonMode = modes[i + 1]; continue; }
        throw err;
      }
      const raw = await res.json().catch(() => { throw new ProviderError('provider returned a non-JSON body', {}); });
      const choice = raw.choices?.[0];
      let text = choice?.message?.content;
      if (Array.isArray(text)) text = text.map((p) => p.text ?? '').join('');
      if (typeof text !== 'string') throw new ProviderError('provider response has no message content', { body: JSON.stringify(raw).slice(0, 500) });
      const usage = raw.usage ? { input_tokens: raw.usage.prompt_tokens ?? raw.usage.input_tokens ?? null, output_tokens: raw.usage.completion_tokens ?? raw.usage.output_tokens ?? null } : null;
      const out = { text, usage, raw, attempts, json_mode: mode, finish_reason: choice.finish_reason ?? null };
      if (json) { const ex = extractJson(text); if (ex.error) out.json_error = ex.error; else out.json = ex.value; }
      return out;
    }
    throw lastErr ?? new ProviderError('no JSON mode accepted by provider');
  }

  async analyzeImages({ model, system, prompt, images = [], jsonSchema, temperature, maxTokens, signal }) {
    const content = [{ type: 'text', text: prompt }];
    for (const im of images) {
      const url = im.url ?? `data:${im.mime ?? 'image/jpeg'};base64,${Buffer.from(im.buffer).toString('base64')}`;
      const part = { type: 'image_url', image_url: { url } };
      if (im.detail && im.detail !== 'auto') part.image_url.detail = im.detail;
      content.push(part);
    }
    const messages = [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content }];
    return this.chat({ model, messages, json: jsonSchema ?? false, temperature, maxTokens, signal });
  }
  async generateText({ model, system, prompt, jsonSchema, temperature, maxTokens, signal }) {
    const messages = [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }];
    return this.chat({ model, messages, json: jsonSchema ?? false, temperature, maxTokens, signal });
  }

  // ---------- embeddings
  async embedTexts({ model, input, signal }) {
    const vectors = [];
    let tokens = 0, attempts = 0, raws = 0;
    for (let i = 0; i < input.length; i += 64) {
      const { res, attempts: a } = await this.request('/embeddings', { method: 'POST', headers: this.headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ model, input: input.slice(i, i + 64) }) }, { signal });
      attempts += a;
      if (!res.ok) throw await this.errorFrom(res);
      const j = await res.json();
      const data = [...(j.data ?? [])].sort((x, y) => (x.index ?? 0) - (y.index ?? 0));
      if (data.length !== Math.min(64, input.length - i)) throw new ProviderError('embedding count mismatch');
      for (const d of data) vectors.push(d.embedding);
      tokens += j.usage?.prompt_tokens ?? j.usage?.total_tokens ?? 0; raws++;
    }
    return { vectors, usage: tokens ? { input_tokens: tokens, output_tokens: 0 } : null, raw: { batches: raws }, attempts };
  }
  /** CLIP-style endpoint (configured per provider: image_embeddings: { path, style }). OpenAI-compatible servers vary, hence the config. */
  async embedImages({ model, images, signal }) {
    const ie = this.rec.image_embeddings;
    if (!ie) throw new ProviderError('provider has no image_embeddings endpoint configured', { code: 'PROVIDER_UNSUPPORTED' });
    const b64 = (im) => Buffer.from(im.buffer).toString('base64');
    const input = images.map((im) => (ie.style === 'jina_objects' ? { image: b64(im) } : `data:${im.mime ?? 'image/jpeg'};base64,${b64(im)}`));
    const { res, attempts } = await this.request(ie.path, { method: 'POST', headers: this.headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ model, input }) }, { signal });
    if (!res.ok) throw await this.errorFrom(res);
    const j = await res.json();
    const data = [...(j.data ?? [])].sort((x, y) => (x.index ?? 0) - (y.index ?? 0));
    if (data.length !== images.length) throw new ProviderError('image embedding count mismatch');
    return { vectors: data.map((d) => d.embedding), usage: j.usage ? { input_tokens: j.usage.prompt_tokens ?? j.usage.total_tokens ?? null, output_tokens: 0 } : null, raw: { count: data.length }, attempts };
  }

  // ---------- speech
  /**
   * file: { path } | { buffer }, name. Requests verbose_json with segment + word timestamps; falls back to segment-only when the
   * server rejects timestamp_granularities. Never fabricates timestamps: a response without segments is an error.
   */
  async transcribe({ model, file, language, prompt, temperature, granularities = ['segment', 'word'], signal }) {
    const buf = file.buffer ?? await readFile(file.path);
    const name = file.name ?? (file.path ? basename(file.path) : 'audio.wav');
    let attempts = 0;
    for (const grans of [granularities, null]) {
      const fd = new FormData();
      fd.append('file', new Blob([buf], { type: file.mime ?? 'audio/wav' }), name);
      fd.append('model', model);
      fd.append('response_format', 'verbose_json');
      if (grans) for (const g of grans) fd.append('timestamp_granularities[]', g);
      if (language) fd.append('language', language);
      if (prompt) fd.append('prompt', prompt);
      if (temperature != null) fd.append('temperature', String(temperature));
      const { res, attempts: a } = await this.request('/audio/transcriptions', { method: 'POST', headers: this.headers(), body: fd }, { signal });
      attempts += a;
      if (!res.ok) {
        const err = await this.errorFrom(res);
        if (grans && (res.status === 400 || res.status === 422) && /timestamp|granular/i.test(err.message + err.body)) continue;
        throw err;
      }
      const raw = await res.json().catch(() => { throw new ProviderError('transcription response is not JSON (server ignored response_format=verbose_json?)'); });
      if (!Array.isArray(raw.segments) || !raw.segments.length) {
        if (typeof raw.text === 'string' && !raw.text.trim()) return { text: '', language: raw.language ?? null, duration: raw.duration ?? null, segments: [], usage: null, raw, attempts };
        throw new ProviderError('transcription response has no timestamped segments; the server must support response_format=verbose_json', { code: 'PROVIDER_UNSUPPORTED' });
      }
      const segments = raw.segments.map((s) => ({
        start: Number(s.start), end: Number(s.end), text: String(s.text ?? '').trim(),
        avg_logprob: s.avg_logprob ?? null, no_speech_prob: s.no_speech_prob ?? null, speaker: s.speaker ?? null,
        words: Array.isArray(s.words) ? s.words.map((w) => ({ word: String(w.word ?? w.text ?? '').trim(), start: Number(w.start), end: Number(w.end) })) : null,
      })).filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end));
      // OpenAI returns word timestamps at the top level; attach them to the segment that contains them
      if (Array.isArray(raw.words) && raw.words.length && segments.some((s) => !s.words)) {
        for (const s of segments) s.words = [];
        for (const w of raw.words) {
          const t = (Number(w.start) + Number(w.end)) / 2;
          const seg = segments.find((s) => t >= s.start - 1e-6 && t <= s.end + 1e-6) ?? segments.reduce((b, s) => (Math.abs(s.start - t) < Math.abs(b.start - t) ? s : b));
          seg.words.push({ word: String(w.word ?? '').trim(), start: Number(w.start), end: Number(w.end) });
        }
      }
      return { text: raw.text ?? segments.map((s) => s.text).join(' '), language: raw.language ?? null, duration: raw.duration ?? null, segments, usage: raw.usage?.seconds ? { input_tokens: null, output_tokens: null } : null, raw, attempts };
    }
    throw new ProviderError('transcription failed');
  }

  // ---------- declared, not implemented
  analyzeVideo() { throw NOT_IMPLEMENTED('video_analysis', 2); }
  generateImage() { throw NOT_IMPLEMENTED('image_generation', 4); }
  generateVideo() { throw NOT_IMPLEMENTED('video_generation', 4); }
}

registerAdapterType('openai-compatible', (record, opts) => new OpenAICompatible(record, opts));
