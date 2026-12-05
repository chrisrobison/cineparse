// Reference frame extraction: per-shot units, cached by (source hash, shot geometry, frames config).
import { mkdirSync, renameSync, readFileSync, copyFileSync, existsSync } from 'node:fs';
import { runFfmpeg, seekPosition } from '../ffmpeg.js';
import { loadPtsIndex } from './probe.js';
import { dHash, aHash, hamming, grayStats } from '../extract/phash.js';
import { hashObject } from '../util/stable.js';
import { nearestIndex, round6 } from '../util/time.js';
import { pool } from '../util/proc.js';
import { configHash } from '../config.js';
import { j } from '../db/db.js';
import { writeShotMetadata } from '../derived.js';

const now = () => new Date().toISOString();
const GRAY = 64;

/** width/height from a JPEG buffer (SOF marker). */
export function jpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return { width: null, height: null };
}

export const roleFor = (p) => (p === 0 ? 'first' : p === 1 ? 'last' : p === 0.5 ? 'middle' : `p${Math.round(p * 100)}`);

export function shotUnitHash(source, shot, cfg) {
  return hashObject({ v: framesStage.version, src: source.hash, start: shot.start, end: shot.end, cfg: configHash('frames', cfg) });
}

/** Plan target frame timestamps (snapped to real frame PTS), kept `guard` away from the transitions. */
export function planFrames(shot, cfg, pts, frameDur) {
  let guard = cfg.guard_ms / 1000;
  const dur = shot.end - shot.start;
  guard = Math.min(guard, Math.max(0, (dur - frameDur) / 4));
  let lo = shot.start + guard, hi = shot.end - frameDur - guard;
  if (hi < lo) lo = hi = shot.start + Math.max(0, (dur - frameDur) / 2);
  return cfg.positions.map((p) => {
    const target = lo + p * (hi - lo);
    let i = nearestIndex(pts, target);
    while (i > 0 && pts[i] < shot.start - 1e-6) i++;
    while (i > 0 && pts[i] >= shot.end - 1e-6) i--;
    if (pts[i] < lo - 1e-9 && i + 1 < pts.length && pts[i + 1] <= Math.max(hi, lo) + frameDur / 2 && pts[i + 1] < shot.end - 1e-6) i++;   // never closer than the guard
    if (pts[i] > hi + 1e-9 && i > 0 && pts[i - 1] >= shot.start - 1e-6 && pts[i - 1] >= lo - frameDur / 2) i--;
    return { p, role: roleFor(p), target, time: pts[i], index: i };
  });
}

async function extractOne({ srcPath, source, t, cfg, outFull, outThumb, signal }) {
  const sarFix = Math.abs((source.sar || 1) - 1) > 0.01 ? `scale=trunc(iw*${source.sar}/2)*2:ih,setsar=1,` : '';
  const gray = [];
  await runFfmpeg(['-ss', seekPosition(source, t - 0.0005), '-i', srcPath, '-map', '0:v:0', '-an', '-sn',
    '-filter_complex', `[0:v:0]${sarFix}split=3[a][b][c];[b]scale=${cfg.thumb_width}:-2:flags=lanczos[bt];[c]scale=${GRAY}:${GRAY}:flags=area,format=gray[cg]`,
    '-map', '[a]', '-frames:v', '1', '-q:v', String(cfg.jpeg_quality), '-f', 'image2', '-update', '1', '-y', outFull,
    '-map', '[bt]', '-frames:v', '1', '-q:v', '3', '-f', 'image2', '-update', '1', '-y', outThumb,
    '-map', '[cg]', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'],
  { signal, onStdout: (c) => gray.push(c) });
  const g = Buffer.concat(gray);
  if (g.length < GRAY * GRAY) throw new Error(`no frame decoded at t=${t}s`);
  return g.subarray(0, GRAY * GRAY);
}

export async function extractShotFrames(project, source, shot, cfg, { signal } = {}) {
  const pts = loadPtsIndex(project, source);
  const frameDur = 1 / (source.fps_avg || 25);
  const srcPath = project.sourcePath(source);
  const plan = planFrames(shot, cfg, pts, frameDur);
  const dir = project.ensureDir('shots', shot.id, 'frames');
  const results = [];
  for (let k = 0; k < plan.length; k++) {
    const item = plan[k];
    const base = `${String(k + 1).padStart(2, '0')}_${item.role}`;
    const tmpFull = `${dir}/.part_full.jpg`, tmpThumb = `${dir}/.part_thumb.jpg`;
    // candidate times: planned frame, then nudges toward the interior of the shot
    const dirn = item.p < 0.5 ? 1 : item.p > 0.5 ? -1 : 0;
    const cands = [item.index];
    for (let a = 1; a <= cfg.retries_per_frame; a++) {
      const step = Math.max(1, Math.round((0.2 * a) / frameDur));
      const di = dirn === 0 ? (a % 2 ? step : -step) : dirn * step;
      const idx = Math.min(pts.length - 1, Math.max(0, item.index + di));
      if (pts[idx] >= shot.start - 1e-6 && pts[idx] < shot.end - 1e-6 && !cands.includes(idx)) cands.push(idx);
    }
    let best = null, lastCi = null;
    for (const ci of cands) {
      lastCi = ci;
      const g = await extractOne({ srcPath, source, t: pts[ci], cfg, outFull: tmpFull, outThumb: tmpThumb, signal });
      const st = grayStats(g);
      const bad = st.mean < cfg.min_luma || st.stddev < cfg.min_stddev;
      if (!best || (best.bad && !bad) || (best.bad && bad && st.stddev > best.st.stddev)) best = { ci, g, st, bad };
      if (!bad) break;
    }
    // the winning attempt was not the last one written: re-extract it
    if (best.ci !== lastCi) await extractOne({ srcPath, source, t: pts[best.ci], cfg, outFull: tmpFull, outThumb: tmpThumb, signal });
    renameSync(tmpFull, `${dir}/${base}.jpg`);
    renameSync(tmpThumb, `${dir}/${base}.thumb.jpg`);
    const size = jpegSize(readFileSync(`${dir}/${base}.jpg`)), tsize = jpegSize(readFileSync(`${dir}/${base}.thumb.jpg`));
    const flags = [];
    if (best.bad) flags.push(best.st.mean < cfg.min_luma ? 'near_black' : 'flat_or_blended');
    if (best.ci !== item.index) flags.push('nudged');
    results.push({
      idx: k + 1, role: item.role, time: pts[best.ci], target_time: round6(item.target),
      path: project.rel(`${dir}/${base}.jpg`), thumb_path: project.rel(`${dir}/${base}.thumb.jpg`),
      ...size, thumb_width: tsize.width, thumb_height: tsize.height,
      luma: round6(best.st.mean), dhash: dHash(best.g, GRAY, GRAY), ahash: aHash(best.g, GRAY, GRAY), flags,
    });
  }
  // redundancy by dHash hamming distance
  const keep = [];
  for (const r of results) {
    const dup = keep.find((k) => hamming(k.dhash, r.dhash) <= cfg.dup_distance);
    r.redundant = dup ? 1 : 0; r.duplicate_of = dup ? `${shot.id}_f${dup.idx}` : null;
    if (!dup) keep.push(r);
  }
  return results;
}

function persistFrames(project, shot, results) {
  project.db.tx(() => {
    project.db.run('DELETE FROM shot_frames WHERE shot_id=?', shot.id);
    for (const r of results) {
      project.db.run(`INSERT INTO shot_frames(id,shot_id,idx,role,time,target_time,path,thumb_path,width,height,thumb_width,thumb_height,luma,dhash,ahash,redundant,duplicate_of,flags,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, `${shot.id}_f${r.idx}`, shot.id, r.idx, r.role, r.time, r.target_time, r.path, r.thumb_path, r.width, r.height, r.thumb_width, r.thumb_height,
      r.luma, r.dhash, r.ahash, r.redundant, r.duplicate_of, j(r.flags), now());
    }
  });
  const mid = results.find((r) => r.role === 'middle') ?? results[Math.floor(results.length / 2)];
  if (mid) copyFileSync(project.path(mid.thumb_path), project.path('shots', shot.id, 'thumbnail.jpg'));
}

function unitOk(project, shot, unit, hash, cfg) {
  if (!unit || unit.input_hash !== hash) return false;
  const rows = project.db.all('SELECT path FROM shot_frames WHERE shot_id=?', shot.id);
  return rows.length === cfg.positions.length && rows.every((r) => existsSync(project.path(r.path)));
}

export const framesStage = {
  name: 'frames', version: 1, deps: ['detect'], scope: 'source', configKey: 'frames', units: true,
  async run({ project, source, config, signal, progress, log, force, extra }) {
    const row = project.sourceRow(source.id);
    let shots = project.db.all('SELECT * FROM shots WHERE source_id=? ORDER BY start', row.id);
    if (extra.shotIds) shots = shots.filter((s) => extra.shotIds.includes(s.id));
    const stale = shots.filter((s) => force || !unitOk(project, s, project.unit('frames', s.id), shotUnitHash(row, s, config), config));
    let done = 0, changed = [];
    const { errors } = await pool(stale, config.concurrency, async (shot) => {
      const results = await extractShotFrames(project, row, shot, config, { signal });
      persistFrames(project, shot, results);
      project.setUnit('frames', shot.id, shotUnitHash(row, shot, config), { frames: results.length });
      changed.push(shot.id);
      progress(++done / stale.length, `${shot.id} (${done}/${stale.length})`);
    }, { signal });
    writeShotMetadata(project, changed);
    project.emit('frames.updated', { source_id: row.id, shots: changed });
    if (errors.length) {
      for (const e of errors) project.log('error', `frames ${e.item.id}: ${e.error.message}`, undefined, 'frames');
      throw new Error(`${errors.length} of ${stale.length} shots failed (first: ${errors[0].item.id}: ${errors[0].error.message}). Completed shots are cached; retry resumes the rest.`);
    }
    log(`frames ${row.id}: processed ${stale.length}, cached ${shots.length - stale.length}`);
    return { processed: stale.length, skipped: shots.length - stale.length, total: shots.length, noop: stale.length === 0 };
  },
};
