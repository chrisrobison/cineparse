// Default detector: ffmpeg scdet (hard cuts) + luma ramp / black-run analysis (fades through black)
// + lagged-frame-distance analysis on tiny gray frames (dissolves).
// All timestamps are decoded PTS (settb=AVTB => exact microseconds), source timeline starting at 0.
import { runFfmpeg, seekPosition } from '../ffmpeg.js';
import { lowerBound, round6 } from '../util/time.js';
import { scanNormalised, refineBoundaries } from './refine.js';

const TW = 32, TH = 24, FRAME_BYTES = TW * TH;

/** Run scdet on [scanFrom, scanTo] and stream parsed per-frame scores. */
export async function scanScdet(path, { source, origin, scanFrom, scanTo, width, signal, onProgress }) {
  const frames = []; // {t, score, mafd} for every frame (score kept for >=1 only)
  let cur = null;
  const dur = scanTo - scanFrom;
  const args = [];
  if (scanFrom > 0) args.push('-ss', seekPosition(source, scanFrom));
  args.push('-t', String(round6(dur)), '-copyts', '-i', path, '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `settb=AVTB,scale=${width}:-2:flags=bilinear,scdet=t=1:s=0,metadata=print:file=-`, '-f', 'null', '-');
  await runFfmpeg(args, {
    signal, durationSec: dur, onProgress,
    onStdoutLine: (line) => {
      let m;
      if ((m = /^frame:\d+\s+pts:(-?\d+)/.exec(line))) cur = { t: Number(m[1]) / 1e6 - origin, score: 0, mafd: 0 };
      else if (cur && (m = /^lavfi\.scd\.mafd=([\d.]+)/.exec(line))) cur.mafd = Number(m[1]);
      else if (cur && (m = /^lavfi\.scd\.score=([\d.]+)/.exec(line))) { cur.score = Number(m[1]); if (cur.score >= 1) frames.push(cur); cur = null; }
    },
  });
  return frames;
}

/** Stream 32x24 gray frames + exact PTS (showinfo) and compute per-frame luma, consecutive and lagged distances. */
export async function scanTiny(path, { source, origin, scanFrom, scanTo, lag, signal, onProgress }) {
  const pts = [], luma = [], d1 = [], dL = [];
  const ring = []; // last 2*lag+1 frames
  const ptsQueue = [];
  let pending = Buffer.alloc(0), prev = null, n = 0;
  const dur = scanTo - scanFrom;

  const process_ = () => {
    while (ptsQueue.length && pending.length >= FRAME_BYTES) {
      const f = Uint8Array.prototype.slice.call(pending, 0, FRAME_BYTES);
      pending = pending.subarray(FRAME_BYTES);
      const t = ptsQueue.shift();
      let sum = 0; for (let i = 0; i < FRAME_BYTES; i++) sum += f[i];
      let d = 0;
      if (prev) { for (let i = 0; i < FRAME_BYTES; i++) d += Math.abs(f[i] - prev[i]); d /= FRAME_BYTES; }
      pts.push(t); luma.push(sum / FRAME_BYTES); d1.push(d); dL.push(NaN);
      prev = f;
      ring.push(f);
      if (ring.length > 2 * lag + 1) ring.shift();
      if (ring.length === 2 * lag + 1) {
        const a = ring[0], b = ring[2 * lag];
        let dd = 0; for (let i = 0; i < FRAME_BYTES; i++) dd += Math.abs(a[i] - b[i]);
        dL[n - lag] = dd / FRAME_BYTES;
      }
      n++;
    }
  };
  const args = [];
  if (scanFrom > 0) args.push('-ss', seekPosition(source, scanFrom));
  args.push('-t', String(round6(dur)), '-copyts', '-i', path, '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `settb=AVTB,scale=${TW}:${TH}:flags=area,format=gray,showinfo`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-');
  await runFfmpeg(args, {
    signal, loglevel: 'info',
    onStdout: (c) => { pending = pending.length ? Buffer.concat([pending, c]) : c; process_(); if (pts.length % 500 === 0) onProgress?.(Math.min(1, ((pts[pts.length - 1] ?? 0) - (scanFrom)) / dur)); },
    onStderrLine: (line) => {
      const m = /Parsed_showinfo.*\bn:\s*\d+\s+pts:\s*(-?\d+)\s/.exec(line);
      if (m) { ptsQueue.push(Number(m[1]) / 1e6 - origin); process_(); }
    },
  });
  process_();
  return { pts, luma, d1, dL };
}

const median = (a) => { if (!a.length) return 0; const s = Float64Array.from(a).sort(); return s[s.length >> 1]; };

export function findBlackRuns(tiny, cfg, { fps, atStart, atEnd }) {
  const { pts, luma } = tiny;
  const runs = [];
  let i = 0;
  const dt = 1 / (fps || 25);
  while (i < pts.length) {
    if (luma[i] >= cfg.black_luma) { i++; continue; }
    let j = i; while (j + 1 < pts.length && luma[j + 1] < cfg.black_luma) j++;
    const n = j - i + 1;
    const touchesStart = i === 0, touchesEnd = j === pts.length - 1;
    if (n >= cfg.min_black_frames && !(touchesStart && atStart) && !(touchesEnd && atEnd) && !touchesStart && !touchesEnd) {
      const around = (from, to) => { let m = 0; for (let k = Math.max(0, from); k < Math.min(pts.length, to); k++) m = Math.max(m, luma[k]); return m; };
      const w = Math.max(2, Math.round(0.5 / dt));
      const before = around(i - w, i), after = around(j + 1, j + 1 + w);
      if (Math.max(before, after) >= cfg.contrast_luma) {
        const m = Math.min(pts.length - 1, i + Math.ceil(n / 2));
        runs.push({ a: i, b: j, start: pts[i], end: j + 1 < pts.length ? pts[j + 1] : pts[j] + dt, mid: pts[m], before, after, frames: n });
      }
    }
    i = j + 1;
  }
  return runs;
}

export function findDissolves(tiny, cfg, L, blockers) {
  const { pts, d1, dL } = tiny;
  const out = [];
  const isBlocked = (t) => blockers.some(([a, b]) => t >= a && t <= b);
  for (let i = L; i < pts.length - L; i++) {
    const v = dL[i];
    if (!(v >= cfg.threshold)) continue;
    let isMax = true;
    for (let k = Math.max(L, i - L); k <= Math.min(pts.length - L - 1, i + L); k++) if (dL[k] > v || (dL[k] === v && k < i)) { isMax = false; break; }
    if (!isMax) continue;
    let path = 0; for (let k = i - L + 1; k <= i + L; k++) path += d1[k];
    if (path <= 0 || v / path < cfg.path_ratio) continue;
    const bg = []; for (let k = Math.max(L, i - 6 * L); k <= Math.min(pts.length - L - 1, i + 6 * L); k++) bg.push(dL[k]);
    const base = median(bg);
    if (base > 0 && v < cfg.contrast * base) continue;
    if (isBlocked(pts[i])) continue;
    // locate the transition: first frame where the cumulative frame-to-frame change reaches half of the window total
    let cum = 0, c = i;
    for (let k = i - L + 1; k <= i + L; k++) { cum += d1[k]; if (cum >= path / 2) { c = k; break; } }
    let maxStep = 0; for (let k = i - L + 1; k <= i + L; k++) maxStep = Math.max(maxStep, d1[k]);
    // one frame step carrying most of the change is a hard cut that scdet's score missed (e.g. cut right after another change)
    const missedCut = maxStep >= 0.6 * path;
    let first = i - L + 1, last = i + L;
    while (first < c && d1[first] < 0.25 * (path / (2 * L))) first++;
    while (last > c && d1[last] < 0.25 * (path / (2 * L))) last--;
    out.push({ index: c, time: pts[c], peak: v, ratio: v / path, baseline: base, span: [pts[Math.max(0, first - 1)], pts[last]], missedCut, maxStep });
    // suppress other candidates on the same plateau
    i += L;
  }
  return out;
}

export const scdetDetector = {
  name: 'scdet',
  version: 2,   // 2: refine pass (detect.refine) is on by default
  async detect({ path, source, ptsIndex }, cfg, { signal, onProgress, range } = {}) {
    const origin = source.start_time || 0;
    const endTime = source.end_time;
    const from = range ? Math.max(0, range.from) : 0, to = range ? Math.min(endTime, range.to) : endTime;
    const scanFrom = Math.max(0, from - (range ? cfg.preroll : 0));
    const scanTo = Math.min(endTime, to + 0.25);
    const fps = source.fps_avg || 25;
    const dt = 1 / fps;
    const L = Math.max(2, Math.round(cfg.dissolves.lag_seconds * fps));
    const wantTiny = cfg.fades.enabled || cfg.dissolves.enabled;
    let p1 = 0, p2 = 0;
    const rep = () => onProgress?.(wantTiny ? (p1 + p2) / 2 : p1);
    const [scd, tiny] = await Promise.all([
      scanScdet(path, { source, origin, scanFrom, scanTo, width: cfg.width, signal, onProgress: (f) => { p1 = f; rep(); } }),
      wantTiny ? scanTiny(path, { source, origin, scanFrom, scanTo, lag: L, signal, onProgress: (f) => { p2 = f; rep(); } }) : null,
    ]);
    const firstPts = ptsIndex[0] ?? 0;
    const inRange = (t) => t >= from - 1e-6 && t < to - 1e-6 && (range ? t > from - 1e-6 : t > firstPts + 1e-6);
    const warnings = [];
    let hard = scd.filter((f) => f.score >= cfg.threshold && inRange(f.t)).map((f) => ({ time: f.t, strength: Math.min(1, f.score / 40), kind: 'hard_cut', in_type: 'hard_cut', out_type: 'hard_cut', raw: { detector: 'scdet', score: f.score, mafd: f.mafd } }));
    const blockers = [];
    let fadeCount = 0, dissolveCount = 0;
    if (cfg.fades.enabled && tiny) {
      const runs = findBlackRuns(tiny, cfg.fades, { fps, atStart: scanFrom <= firstPts + 1e-6, atEnd: scanTo >= endTime - 1e-3 });
      for (const r of runs) {
        const tol = 2.5 * dt;
        const cutIn = hard.find((h) => Math.abs(h.time - r.start) <= tol);
        const cutOut = hard.find((h) => Math.abs(h.time - r.end) <= tol);
        hard = hard.filter((h) => h !== cutIn && h !== cutOut && !(h.time > r.start && h.time < r.end));
        blockers.push([r.start - 1, r.end + 1]);
        if (!inRange(r.mid)) continue;
        fadeCount++;
        hard.push({
          time: r.mid, strength: Math.min(1, Math.max(r.before, r.after) / 100 + 0.5), kind: 'fade',
          in_type: cutOut ? 'hard_cut' : 'fade_in', out_type: cutIn ? 'hard_cut' : 'fade_out',
          raw: { detector: 'scdet+luma', black_start: r.start, black_end: r.end, black_frames: r.frames, luma_before: r.before, luma_after: r.after, cut_in_score: cutIn?.raw.score ?? null, cut_out_score: cutOut?.raw.score ?? null },
        });
      }
    }
    if (cfg.dissolves.enabled && tiny) {
      const near = scd.filter((f) => f.score >= cfg.threshold).map((f) => [f.t - (L + 2) * dt, f.t + (L + 2) * dt]);
      for (const d of findDissolves(tiny, cfg.dissolves, L, [...blockers, ...near])) {
        if (!inRange(d.time)) continue;
        if (d.missedCut) {
          hard.push({ time: d.time, strength: Math.min(1, d.maxStep / 40), kind: 'hard_cut', in_type: 'hard_cut', out_type: 'hard_cut', raw: { detector: 'lagdiff', score: d.maxStep, window_change: d.peak } });
          continue;
        }
        dissolveCount++;
        hard.push({ time: d.time, strength: Math.min(1, d.peak / (3 * cfg.dissolves.threshold)), kind: 'dissolve', in_type: 'dissolve', out_type: 'dissolve',
          raw: { detector: 'scdet+lagdiff', peak: d.peak, path_ratio: d.ratio, baseline: d.baseline, span: d.span.map(round6), lag_frames: L } });
      }
    }
    let refineStats = null;
    if (cfg.refine?.enabled) {
      const scan = await scanNormalised(path, { source, origin, scanFrom, scanTo, width: cfg.refine.width, signal });
      const r = refineBoundaries(scan, hard, cfg.refine, { dt, inRange });
      if (r.dropped.length) hard = hard.filter((h) => !r.dropped.includes(h));
      hard.push(...r.added);
      refineStats = r.stats;
    }
    hard.sort((a, b) => a.time - b.time);
    // collapse boundaries closer than one frame pair (keep strongest)
    const out = [];
    for (const b of hard) {
      const last = out[out.length - 1];
      if (last && b.time - last.time < 2 * dt) { if (b.strength > last.strength) out[out.length - 1] = b; } else out.push(b);
    }
    for (const b of out) b.time = round6(b.time);
    if (tiny && Math.abs(tiny.pts.length - (lowerBound(ptsIndex, scanTo) - lowerBound(ptsIndex, scanFrom))) > 3 + 0.02 * tiny.pts.length) warnings.push('decoded frame count differs from packet count');
    return { boundaries: out, meta: { scanned: [scanFrom, scanTo], frames_scanned: tiny?.pts.length ?? null, hard_candidates: scd.length, fades: fadeCount, dissolves: dissolveCount, lag_frames: L, refine: refineStats, warnings } };
  },
};
