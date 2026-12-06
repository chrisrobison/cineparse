// Safe download of a generated result: http(s) only, host allowlist (the URL comes from a tool result, so it is not trusted), no credentials or cookies sent,
// size cap while streaming, content-type check, timeout and abort. Writes to `dest` only when everything checks out.
import { createWriteStream, rmSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { StudioError } from './errors.js';

export const hostAllowed = (host, patterns) => patterns.some((p) => (p.startsWith('*.') ? host.endsWith(p.slice(1)) && host.length > p.length - 1 : host === p));
export async function downloadTo(url, dest, { allowHosts = [], maxBytes = 1 << 30, timeoutMs = 300000, signal, accept = /^(video|image)\//i, fetchImpl = fetch } = {}) {
  let u; try { u = new URL(url); } catch { throw new StudioError('result URL is not a valid URL', { code: 'DOWNLOAD_REFUSED', status: 502 }); }
  if (!['https:', 'http:'].includes(u.protocol)) throw new StudioError(`result URL protocol ${u.protocol} is not allowed`, { code: 'DOWNLOAD_REFUSED', status: 502 });
  if (!hostAllowed(u.hostname, allowHosts)) throw new StudioError(`result host "${u.hostname}" is not in generation.download.allow_hosts (${allowHosts.join(', ')})`, { code: 'DOWNLOAD_REFUSED', status: 502 });
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  try {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', credentials: 'omit', headers: { Accept: '*/*' }, signal: ac.signal });
    if (res.status >= 300 && res.status < 400) throw new StudioError(`result URL redirected (HTTP ${res.status}); redirects are not followed`, { code: 'DOWNLOAD_REFUSED', status: 502 });
    if (!res.ok) throw new StudioError(`download failed: HTTP ${res.status}`, { code: 'DOWNLOAD_FAILED', status: 502 });
    const ct = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    if (!accept.test(ct)) throw new StudioError(`unexpected content type "${ct}" (expected video/* or image/*)`, { code: 'DOWNLOAD_REFUSED', status: 502 });
    const len = Number(res.headers.get('content-length'));
    if (len > maxBytes) throw new StudioError(`result is ${len} bytes, over generation.download.max_bytes (${maxBytes})`, { code: 'DOWNLOAD_REFUSED', status: 502 });
    const out = createWriteStream(tmp);
    let n = 0;
    try {
      for await (const chunk of res.body) {
        n += chunk.length;
        if (n > maxBytes) throw new StudioError(`result exceeded generation.download.max_bytes (${maxBytes}) while streaming`, { code: 'DOWNLOAD_REFUSED', status: 502 });
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      }
    } finally { await new Promise((r) => out.end(r)); }
    if (!n) throw new StudioError('download was empty', { code: 'DOWNLOAD_FAILED', status: 502 });
    renameSync(tmp, dest);
    return { bytes: n, content_type: ct };
  } catch (e) {
    rmSync(tmp, { force: true });
    if (ac.signal.aborted && !signal?.aborted) throw new StudioError('download timed out', { code: 'DOWNLOAD_FAILED', status: 504 });
    throw e;
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}
