// HTTP plumbing for provider adapters: timeouts, retries with exponential backoff, concurrency limit, cancellation.
import { AbortedError } from '../util/errors.js';
import { ProviderError } from './errors.js';

export class Semaphore {
  constructor(n) { this.n = Math.max(1, n | 0); this.active = 0; this.q = []; }
  async acquire(signal) {
    if (signal?.aborted) throw new AbortedError();
    if (this.active < this.n) { this.active++; return; }
    // the releasing task hands its slot over, so `active` is not decremented while a waiter exists
    await new Promise((res, rej) => {
      const entry = { res: () => { signal?.removeEventListener('abort', entry.onAbort); res(); } };
      entry.onAbort = () => { this.q = this.q.filter((e) => e !== entry); rej(new AbortedError()); };
      signal?.addEventListener('abort', entry.onAbort, { once: true });
      this.q.push(entry);
    });
  }
  release() { const next = this.q.shift(); if (next) next.res(); else this.active--; }
  async run(fn, signal) { await this.acquire(signal); try { return await fn(); } finally { this.release(); } }
}

const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal?.aborted) return rej(new AbortedError());
  const t = setTimeout(() => { signal?.removeEventListener('abort', ab); res(); }, ms);
  const ab = () => { clearTimeout(t); rej(new AbortedError()); };
  signal?.addEventListener('abort', ab, { once: true });
});

export const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * fetch with retries. Returns { res, attempts }. Non-retriable HTTP errors are returned to the caller (res.ok false) so the
 * adapter can interpret them (e.g. response_format unsupported); retriable ones are retried then thrown as ProviderError.
 * opts: { retries, baseMs, timeoutMs, signal, fetchImpl, redact(fn) }
 */
export async function fetchWithRetry(url, init, { retries = 2, baseMs = 500, timeoutMs = 120000, signal, fetchImpl = fetch, redact = (s) => s } = {}) {
  let attempt = 0, lastErr = null;
  for (;;) {
    attempt++;
    if (signal?.aborted) throw new AbortedError();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let wait = baseMs * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5);
    try {
      const res = await fetchImpl(url, { ...init, signal: sig });
      if (res.ok || !RETRY_STATUS.has(res.status)) return { res, attempts: attempt };
      const ra = Number(res.headers.get('retry-after'));
      if (ra > 0) wait = Math.min(ra * 1000, 30000);
      const body = await res.text().catch(() => '');
      lastErr = new ProviderError(`HTTP ${res.status} from provider: ${redact(body).slice(0, 300)}`, { httpStatus: res.status, retriable: true, body: redact(body).slice(0, 2000) });
    } catch (e) {
      if (signal?.aborted) throw new AbortedError();
      if (e instanceof ProviderError) throw e;
      const timedOut = timeoutSignal.aborted;
      lastErr = new ProviderError(timedOut ? `request timed out after ${timeoutMs} ms` : `network error: ${redact(e?.cause?.code ? `${e.message} (${e.cause.code})` : e?.message || String(e))}`, { code: timedOut ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK', retriable: true });
    }
    if (attempt > retries) { lastErr.attempts = attempt; throw lastErr; }
    await sleep(wait, signal);
  }
}
