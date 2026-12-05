import { writeFileSync, readFileSync, statSync } from 'node:fs';
import { ffprobeJson, summarizeProbe, scanVideoPackets } from '../ffmpeg.js';
import { j } from '../db/db.js';
import { round6 } from '../util/time.js';

const ptsCache = new Map();
/** Sorted per-frame PTS (seconds, source timeline starting at 0) written by the probe stage. */
export function loadPtsIndex(project, source) {
  const row = typeof source === 'string' ? project.sourceRow(source) : source;
  if (!row.pts_index) throw new Error(`Source ${row.id} has no PTS index; run the probe stage`);
  const file = project.path(row.pts_index);
  const key = file + ':' + statSync(file).mtimeMs;
  let a = ptsCache.get(key);
  if (!a) {
    const b = readFileSync(file);
    a = new Float64Array(b.buffer, b.byteOffset, b.byteLength / 8).slice();
    ptsCache.set(key, a);
  }
  return a;
}

function median(sorted) { return sorted.length ? sorted[sorted.length >> 1] : 0; }

/** VFR if more than 1% of frame deltas deviate >10% from the median delta (or r_frame_rate and avg_frame_rate disagree strongly). */
export function analyzeTimestamps(pts) {
  const deltas = [];
  for (let i = 1; i < pts.length; i++) deltas.push(pts[i] - pts[i - 1]);
  const sorted = Float64Array.from(deltas).sort();
  const med = median(sorted);
  let dev = 0;
  for (const d of deltas) if (Math.abs(d - med) > 0.1 * med) dev++;
  return { median_delta: med, deviant_fraction: deltas.length ? dev / deltas.length : 0, min_delta: sorted[0] ?? 0, max_delta: sorted[sorted.length - 1] ?? 0 };
}

export const probeStage = {
  name: 'probe', version: 1, deps: [], scope: 'source', configKey: 'probe',
  async isValid({ project, source }) { return !!source.pts_index && !!source.end_time; },
  async run({ project, source, signal, progress, log }) {
    const path = project.sourcePath(source);
    progress(0.02, 'ffprobe');
    const summary = summarizeProbe(await ffprobeJson(path, signal));
    const v = summary.video;
    progress(0.05, 'scanning packet timestamps');
    const { pts: absPts, lastDuration } = await scanVideoPackets(path, { signal, durationSec: summary.duration, onProgress: (f) => progress(0.05 + f * 0.9, 'scanning packets') });
    if (!absPts.length) throw new Error('no video packets found');
    const origin = Math.min(v.start_time || 0, absPts[0]);
    const pts = absPts.map((x) => round6(x - origin));
    const stats = analyzeTimestamps(pts);
    const lastDur = lastDuration > 0 ? lastDuration : stats.median_delta;
    const endTime = round6(pts[pts.length - 1] + lastDur);
    const rr = v.r_frame_rate, avg = v.avg_frame_rate;
    const isVfr = stats.deviant_fraction > 0.01 || (rr && avg && Math.abs(rr - avg) / rr > 0.02);
    const fpsAvg = avg || (pts.length > 1 ? (pts.length - 1) / (pts[pts.length - 1] - pts[0]) : null);
    const rel = `cache/pts_${source.id}.f64`;
    writeFileSync(project.path(rel), Buffer.from(Float64Array.from(pts).buffer));
    project.db.run(`UPDATE sources SET probe=?, duration=?, start_time=?, end_time=?, fps_avg=?, fps_r=?, is_vfr=?, frame_count=?, width=?, height=?, sar=?, dar=?, rotation=?,
      vcodec=?, acodec=?, bit_rate=?, has_audio=?, pts_index=? WHERE id=?`,
    j({ ...summary, timestamps: stats }), summary.duration, origin, endTime, fpsAvg, rr, isVfr ? 1 : 0, pts.length, v.width, v.height, v.sar, v.dar_value, v.rotation,
    v.codec, summary.audio[0]?.codec ?? null, summary.bit_rate, summary.audio.length ? 1 : 0, rel, source.id);
    log(`probed ${source.id}: ${v.width}x${v.height} ${fpsAvg?.toFixed(3)}fps frames=${pts.length} end=${endTime}s vfr=${!!isVfr}`);
    return { duration: summary.duration, end_time: endTime, frame_count: pts.length, is_vfr: !!isVfr, fps_avg: fpsAvg, start_time: origin, pts_index: rel };
  },
};
