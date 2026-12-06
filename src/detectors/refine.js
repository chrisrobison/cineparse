// Second deterministic detector pass. scdet's score is a contrast-sensitive frame difference, so in dark / low-contrast shots a real hard cut can
// stay below the threshold. Here every frame (64x36 gray) is normalised to zero mean / unit variance (std floored so black frames do not explode),
// the distance between consecutive normalised frames is compared with a rolling median of the preceding distances, and a candidate must be
//   - a spike (>= spike_ratio x rolling median AND >= min_distance), and
//   - STABLE on both sides: frames within `stable_frames` before the cut resemble each other, as do frames after it, much more than across it
// which rejects flashes, camera shake and fades. A second guard drops scdet cuts that are only a changing background behind a static subject.
import { runFfmpeg, seekPosition } from '../ffmpeg.js';
import { round6 } from '../util/time.js';

const median = (a) => { if (!a.length) return 0; const s = Float64Array.from(a).sort(); return s[s.length >> 1]; };

/** stream normalised frames: returns { pts, frames: Float32Array[] (normalised), raw: Uint8Array[] } */
export async function scanNormalised(path, { source, origin, scanFrom, scanTo, width, signal, onProgress }) {
  const W = width, H = Math.max(8, Math.round((width * 9) / 16)), N = W * H;
  const pts = [], frames = [], raw = [];
  const ptsQueue = [];
  let pending = Buffer.alloc(0);
  const dur = scanTo - scanFrom;
  const proc = () => {
    while (ptsQueue.length && pending.length >= N) {
      const f = Uint8Array.prototype.slice.call(pending, 0, N); pending = pending.subarray(N);
      let m = 0; for (let i = 0; i < N; i++) m += f[i]; m /= N;
      let v = 0; for (let i = 0; i < N; i++) v += (f[i] - m) ** 2;
      const sd = Math.max(Math.sqrt(v / N), 3);          // floor: flat/black frames stay flat instead of amplifying noise
      const z = new Float32Array(N); for (let i = 0; i < N; i++) z[i] = (f[i] - m) / sd;
      pts.push(ptsQueue.shift()); frames.push(z); raw.push(f);
    }
  };
  const args = [];
  if (scanFrom > 0) args.push('-ss', seekPosition(source, scanFrom));
  args.push('-t', String(round6(dur)), '-copyts', '-i', path, '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `settb=AVTB,scale=${W}:${H}:flags=area,format=gray,showinfo`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-');
  await runFfmpeg(args, {
    signal, loglevel: 'info',
    onStdout: (c) => { pending = pending.length ? Buffer.concat([pending, c]) : c; proc(); if (pts.length % 500 === 0) onProgress?.(Math.min(1, ((pts[pts.length - 1] ?? 0) - scanFrom) / dur)); },
    onStderrLine: (line) => { const mm = /Parsed_showinfo.*\bn:\s*\d+\s+pts:\s*(-?\d+)\s/.exec(line); if (mm) { ptsQueue.push(Number(mm[1]) / 1e6 - origin); proc(); } },
  });
  proc();
  return { pts, frames, raw, W, H };
}

const dist = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]); return d / a.length; };

/**
 * Pure candidate search over normalised frames. Returns [{ index, time, distance, median, before, after, ratio }] (index = first frame of the new shot).
 */
export function findRefinedCuts({ pts, frames }, cfg) {
  const n = frames.length, K = cfg.stable_frames, out = [];
  if (n < 2 * K + 2) return out;
  const d = new Float64Array(n); for (let i = 1; i < n; i++) d[i] = dist(frames[i - 1], frames[i]);
  const win = Math.max(8, K * 3);
  for (let i = K; i < n - K; i++) {
    if (d[i] < cfg.min_distance) continue;
    if (d[i] < d[i - 1] || d[i] < d[i + 1]) continue;   // local maximum only
    const hist = []; for (let j = Math.max(1, i - win); j < i; j++) hist.push(d[j]);
    for (let j = i + 1; j <= Math.min(n - 1, i + win); j++) hist.push(d[j]);
    const med = Math.max(median(hist), 0.02);
    if (d[i] < cfg.spike_ratio * med) continue;
    // stability: the spread inside each side must be well below the jump
    let before = 0, after = 0;
    for (let j = 1; j <= K; j++) { before = Math.max(before, dist(frames[i - 1], frames[i - 1 - j])); after = Math.max(after, dist(frames[i], frames[i + j])); }
    if (before > cfg.stable_ratio * d[i] || after > cfg.stable_ratio * d[i]) continue;
    // and the content across the cut stays different a few frames later (not a one-frame flash)
    const across = dist(frames[i - 1 - Math.min(K, i - 1)], frames[Math.min(n - 1, i + K)]);
    if (across < 0.6 * d[i]) continue;
    out.push({ index: i, time: pts[i], distance: d[i], median: med, before, after, ratio: d[i] / med });
  }
  return out;
}

/** fraction of textured 8x8 blocks that are (almost) unchanged between the frames around a cut: high = static subject with a changing background */
export function staticFraction(rawA, rawB, W, H) {
  const bs = 8; let textured = 0, same = 0;
  for (let by = 0; by + bs <= H; by += bs) for (let bx = 0; bx + bs <= W; bx += bs) {
    let mn = 255, mx = 0, diff = 0;
    for (let y = 0; y < bs; y++) for (let x = 0; x < bs; x++) { const k = (by + y) * W + bx + x; const a = rawA[k]; mn = Math.min(mn, a); mx = Math.max(mx, a); diff += Math.abs(a - rawB[k]); }
    if (mx - mn < 12) continue;
    textured++; if (diff / (bs * bs) < 6) same++;
  }
  return textured ? same / textured : 0;
}

/**
 * Apply the refine pass to a scdet boundary list. Returns { added: [...boundaries], dropped: [...boundaries], stats }.
 * `scan`: result of scanNormalised; hard: existing boundaries (not modified here).
 */
export function refineBoundaries(scan, hard, cfg, { dt, inRange }) {
  const added = [], dropped = [];
  const cands = findRefinedCuts(scan, cfg);
  for (const c of cands) {
    if (!inRange(c.time)) continue;
    if (hard.some((h) => Math.abs(h.time - c.time) <= 3 * dt)) continue;       // already found by another pass
    if ([...hard, ...added].some((h) => Math.abs(h.time - c.time) < (cfg.min_shot_seconds ?? 0))) continue;   // would leave a sliver
    added.push({ time: c.time, strength: Math.min(1, 0.5 + c.ratio / 40), kind: 'hard_cut', in_type: 'refined_cut', out_type: 'refined_cut', detector: 'refine',
      raw: { detector: 'refine', distance: round6(c.distance), rolling_median: round6(c.median), ratio: round6(c.ratio), stable_before: round6(c.before), stable_after: round6(c.after) } });
  }
  if (cfg.timelapse_guard) {
    // a time-lapse behind a static subject: SEVERAL low-score scdet cuts in a short window whose frames keep a static textured part. A lone
    // cut is never dropped (a real cut between two similar framings also leaves part of the picture unchanged), so the guard needs a cluster.
    const idxOf = (t) => { let lo = 0, hi = scan.pts.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (scan.pts[m] < t - 1e-6) lo = m + 1; else hi = m; } return lo; };
    const cand = [];
    for (const h of hard) {
      if (h.kind !== 'hard_cut' || h.raw?.detector !== 'scdet' || h.raw.score > cfg.guard_max_score) continue;
      const i = idxOf(h.time);
      if (i < 1 || i >= scan.raw.length) continue;
      const sf = staticFraction(scan.raw[i - 1], scan.raw[i], scan.W, scan.H);
      if (sf >= cfg.guard_static_fraction) cand.push({ h, sf });
    }
    for (const c of cand) {
      if (cand.filter((o) => o !== c && Math.abs(o.h.time - c.h.time) <= (cfg.guard_window ?? 2)).length >= (cfg.guard_min_cluster ?? 2)) { dropped.push(c.h); c.h.raw.static_fraction = round6(c.sf); }
    }
  }
  return { added, dropped, stats: { candidates: cands.length, added: added.length, dropped: dropped.length } };
}
