// Small HTTP helpers: JSON, errors, static files with Range support, path safety, SSE.
import { createReadStream, statSync, realpathSync } from 'node:fs';
import { extname, sep } from 'node:path';
import { StudioError } from '../util/errors.js';

export const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.ts': 'video/mp2t',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.csv': 'text/csv; charset=utf-8', '.pdf': 'application/pdf', '.otio': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.ffconcat': 'text/plain; charset=utf-8', '.mjs ': 'text/javascript',
};

export function sendJson(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(s), 'Cache-Control': 'no-store' });
  res.end(s);
}
export function sendError(res, e) {
  const status = e instanceof StudioError ? e.status : 500;
  if (status >= 500 && !(e instanceof StudioError)) console.error(e);
  if (res.headersSent) { res.end(); return; }
  sendJson(res, status, { error: { code: e.code || 'INTERNAL', message: e.message, details: e.details } });
}

export async function readJson(req, limit = 1 << 20) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new StudioError('Request body too large', { code: 'TOO_LARGE', status: 413 }); chunks.push(c); }
  if (!n) return {};
  try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (v === null || typeof v !== 'object') throw 0; return v; } catch { throw new StudioError('Invalid JSON body', { code: 'BAD_JSON' }); }
}

/** Decode + validate a URL path remainder; returns segments. Rejects traversal, NULs, backslashes. */
export function safeSegments(rest) {
  let decoded;
  try { decoded = decodeURIComponent(rest); } catch { throw new StudioError('Bad URL encoding', { code: 'BAD_PATH' }); }
  if (decoded.includes('\0') || decoded.includes('\\')) throw new StudioError('Bad path', { code: 'BAD_PATH', status: 400 });
  const segs = decoded.split('/').filter((s) => s !== '');
  if (segs.some((s) => s === '..' || s === '.')) throw new StudioError('Path traversal rejected', { code: 'BAD_PATH', status: 400 });
  return segs;
}

/** Serve a file with Range support. `root` (optional) is re-verified after symlink resolution. */
export function serveFile(req, res, abs, { root, cache = 'no-cache', download } = {}) {
  let st;
  try { st = statSync(abs); } catch { throw new StudioError('Not found', { code: 'NOT_FOUND', status: 404 }); }
  if (!st.isFile()) throw new StudioError('Not found', { code: 'NOT_FOUND', status: 404 });
  if (root) {
    const real = realpathSync(abs), realRoot = realpathSync(root);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new StudioError('Forbidden', { code: 'FORBIDDEN', status: 403 });
  }
  const type = MIME[extname(abs).toLowerCase()] || 'application/octet-stream';
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache, ETag: etag, 'Last-Modified': st.mtime.toUTCString(), 'X-Content-Type-Options': 'nosniff' };
  if (download) headers['Content-Disposition'] = `attachment; filename="${download.replace(/"/g, '')}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  const range = req.headers.range;
  let start = 0, end = st.size - 1, status = 200;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (m[1] === '' && m[2] === '')) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    if (m[1] === '') { start = Math.max(0, st.size - Number(m[2])); } else { start = Number(m[1]); if (m[2] !== '') end = Math.min(end, Number(m[2])); }
    if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const rs = createReadStream(abs, { start, end });
  rs.on('error', () => res.destroy());
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}

export function openSse(req, res, bus, { project, lastId = 0 }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  const send = (ev) => res.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  res.write(`event: hello\ndata: ${JSON.stringify({ type: 'hello', ts: new Date().toISOString(), last_id: bus.seq, project: project ?? null })}\n\n`);
  if (lastId) for (const ev of bus.since(lastId, project)) send(ev);
  const on = (ev) => { if (!project || ev.project === project) send(ev); };
  bus.on('event', on);
  const hb = setInterval(() => res.write(': ping\n\n'), 15000);
  const done = () => { clearInterval(hb); bus.off('event', on); };
  req.on('close', done); res.on('close', done);
}

/** raw request body (binary uploads), size-limited */
export async function readBuffer(req, limit) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new StudioError(`Request body too large (max ${limit} bytes)`, { code: 'TOO_LARGE', status: 413 }); chunks.push(c); }
  return Buffer.concat(chunks);
}
