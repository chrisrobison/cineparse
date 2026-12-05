import { createReadStream, createWriteStream, statSync, openSync, readSync, closeSync, symlinkSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, basename, extname, isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ffprobeJson, summarizeProbe } from './ffmpeg.js';
import { StudioError, badRequest } from './util/errors.js';

/** Streaming sha-256 (constant memory). */
export async function sha256File(path, { onProgress, signal } = {}) {
  const size = statSync(path).size;
  const h = createHash('sha256');
  let n = 0;
  const rs = createReadStream(path, { highWaterMark: 1 << 20, signal });
  for await (const chunk of rs) { h.update(chunk); n += chunk.length; onProgress?.(size ? n / size : 1); }
  return h.digest('hex');
}
/** Fast, clearly-labelled partial fingerprint: size + first/last 1 MiB + mtime. NOT a content hash. */
export function partialHash(path) {
  const st = statSync(path);
  const h = createHash('sha256');
  h.update(`size=${st.size};mtime=${Math.floor(st.mtimeMs)};`);
  const fd = openSync(path, 'r');
  try {
    const len = Math.min(1 << 20, st.size);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, 0); h.update(buf);
    if (st.size > len) { readSync(fd, buf, 0, len, st.size - len); h.update(buf); }
  } finally { closeSync(fd); }
  return h.digest('hex');
}

export function uniqueName(project, filename) {
  const ext = extname(filename), base = basename(filename, ext);
  let name = filename, i = 1;
  while (existsSync(project.path('sources', name))) name = `${base}-${++i}${ext}`;
  return name;
}

/**
 * Import a local video. mode: 'reference' (default; stores absolute path), 'symlink', 'copy'.
 * The original file is never modified. Idempotent: same content hash in the project returns the existing source.
 */
export async function importSource(project, filePath, { mode = 'reference', hash = 'full', signal, onProgress } = {}) {
  if (!['reference', 'symlink', 'copy'].includes(mode)) throw badRequest(`invalid import mode "${mode}"`);
  if (!filePath || !isAbsolute(resolve(filePath))) throw badRequest('path required');
  const abs = resolve(filePath);
  let st;
  try { st = statSync(abs); } catch { throw new StudioError(`File not found: ${abs}`, { code: 'FILE_NOT_FOUND', status: 404 }); }
  if (!st.isFile()) throw new StudioError(`Not a regular file: ${abs}`, { code: 'NOT_A_FILE' });
  let probe;
  try { probe = summarizeProbe(await ffprobeJson(abs, signal)); } catch (e) {
    if (e.code === 'NO_VIDEO') throw new StudioError(`${basename(abs)} has no video stream`, { code: 'NO_VIDEO' });
    if (e.code === 'EXEC_NOT_FOUND' || e.name === 'AbortError') throw e;
    throw new StudioError(`${basename(abs)} is not a readable media file (ffprobe failed)`, { code: 'NOT_A_VIDEO' });
  }
  const hashKind = hash === 'fast' ? 'partial' : 'sha256';
  const digest = hashKind === 'partial' ? partialHash(abs) : await sha256File(abs, { signal, onProgress });
  const dup = project.db.get('SELECT id FROM sources WHERE hash=? AND hash_kind=?', digest, hashKind);
  if (dup) return { source: project.sourceRow(dup.id), duplicate: true };

  const id = project.nextId('source');
  let path_kind = 'external', abs_path = abs, rel_path = null;
  if (mode !== 'reference') {
    const name = uniqueName(project, basename(abs));
    const dest = project.path('sources', name);
    if (mode === 'copy') {
      // stream copy; progress is cheap to skip for the copy itself
      await pipeline(createReadStream(abs), createWriteStream(dest), { signal });
      path_kind = 'copied';
    } else { symlinkSync(abs, dest); path_kind = 'symlink'; }
    rel_path = `sources/${name}`; abs_path = mode === 'symlink' ? abs : null;
  }
  const v = probe.video, a = probe.audio[0];
  project.db.run(`INSERT INTO sources(id,filename,path_kind,abs_path,rel_path,original_path,size_bytes,mtime_ms,hash,hash_kind,probe,duration,start_time,
      fps_avg,fps_r,width,height,sar,dar,rotation,vcodec,acodec,bit_rate,has_audio,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  id, basename(abs), path_kind, abs_path, rel_path, abs, st.size, Math.floor(st.mtimeMs), digest, hashKind, JSON.stringify(probe), probe.duration, v.start_time,
  v.avg_frame_rate, v.r_frame_rate, v.width, v.height, v.sar, v.dar_value, v.rotation, v.codec, a?.codec ?? null, probe.bit_rate, a ? 1 : 0, new Date().toISOString());
  project.touch();
  project.recordEvent('source.added', { id, filename: basename(abs), mode: path_kind });
  project.emit('source.added', { id, filename: basename(abs) });
  return { source: project.sourceRow(id), duplicate: false };
}
