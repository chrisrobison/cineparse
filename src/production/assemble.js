// Phase 4 automatic assembly: chosen takes (with fallbacks) -> one mp4 with audio sync, transitions from the original shots, chapters,
// a per-shot assembly report with sync/drift verification, a diff against the original timing, and OTIO / EDL / ffconcat / chapter exports.
// (The Phase 3 `assemble preview` renderer in render.js is a quick review cut; this is the real assembler.)
//
// Pipeline: every shot becomes a NORMALISED SEGMENT (same size/fps/codec/audio format, exactly its planned duration) cached by input hash under
// generated/assemble/seg/; the segments are then joined in ONE ffmpeg pass (concat; xfade for dissolves; dips for fades), optionally loudnorm'ed, with
// scene chapters. Audio is always hard-cut with micro-fades so its total length equals the video's, which keeps picture and sound in sync.
import { mkdirSync, existsSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { j, unj } from '../db/db.js';
import { runFfmpeg, ffprobeJson, summarizeProbe, FFMPEG } from '../ffmpeg.js';
import { runProcess } from '../util/proc.js';
import { badRequest, notFound } from '../util/errors.js';
import { hashObject } from '../util/stable.js';
import { selectShots, filterFrom } from '../util/selection.js';
import { round6 } from '../util/time.js';
import { sceneShotIds } from './shotdata.js';
import { makeCtx } from './prompts.js';
import { sourceAspect } from './profiles.js';

export const ASSEMBLY_VERSION = 1;
export const AUDIO_MODES = ['original', 'take', 'mix', 'silent'];
export const FIT_MODES = ['hold', 'trim', 'speed', 'natural'];
const now = () => new Date().toISOString();
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const atempoChain = (speed) => { const out = []; let f = speed; while (f > 2) { out.push('atempo=2'); f /= 2; } while (f < 0.5) { out.push('atempo=0.5'); f /= 0.5; } out.push(`atempo=${round6(f)}`); return out.join(','); };
let xfadeOk = null;
async function hasXfade() {
  if (xfadeOk == null) { try { const r = await runProcess(FFMPEG(), ['-hide_banner', '-filters'], { collectStdout: true }); xfadeOk = /\bxfade\b/.test(r.stdout.toString('utf8')); } catch { xfadeOk = false; } }
  return xfadeOk;
}
const probeStreams = async (file, signal) => { const s = summarizeProbe(await ffprobeJson(file, signal)); return s; };

// ---------------------------------------------------------------- plan
function bestTake(project, shotId, kind, how) {
  const base = `SELECT t.id take_id, t.rating, m.* FROM takes t JOIN media m ON m.id=t.media_id WHERE t.shot_id=? AND t.kind=? AND t.status<>'rejected'`;
  if (how === 'chosen') return project.db.get(`${base} AND t.chosen=1`, shotId, kind);
  if (how === 'approved') return project.db.get(`${base} AND t.status='approved' ORDER BY t.rating DESC, t.take_no DESC`, shotId, kind);
  if (how === 'best_rated') return project.db.get(`${base} AND t.rating IS NOT NULL ORDER BY t.rating DESC, t.take_no DESC`, shotId, kind);
  return null;
}
export function resolveOptions(project, o = {}) {
  const base = project.config('assemble');
  const cfg = { ...base, ...Object.fromEntries(Object.entries(o).filter(([k, v]) => v != null && ['fit', 'aspect_fit', 'width', 'height', 'fps', 'codec', 'crf', 'preset', 'missing', 'transitions', 'dissolve_seconds', 'fade_seconds', 'fallback', 'chapters', 'drift_tolerance', 'name'].includes(k))), audio: { ...base.audio, ...(typeof o.audio === 'object' && o.audio ? o.audio : {}), ...(typeof o.audio === 'string' ? { mode: o.audio } : {}), ...(o.audio_mode ? { mode: o.audio_mode } : {}), ...(o.loudnorm != null ? { loudnorm: !!o.loudnorm } : {}) } };
  if (!FIT_MODES.includes(cfg.fit)) throw badRequest(`fit must be ${FIT_MODES.join('|')}`);
  if (!AUDIO_MODES.includes(cfg.audio.mode)) throw badRequest(`audio mode must be ${AUDIO_MODES.join('|')}`);
  if (!['skip', 'original', 'placeholder'].includes(cfg.missing)) throw badRequest('missing must be skip|original|placeholder');
  if (!['libx264', 'libx265'].includes(cfg.codec)) throw badRequest('codec must be libx264|libx265');
  return cfg;
}
export function selectScope(project, o = {}) {
  const f = filterFrom(project, { shotIds: o.shotIds, shots: o.shots, range: o.range });
  let ids = f.shotIds;
  const scope = {};
  if (o.scene_id) { if (!project.db.get('SELECT 1 FROM scenes WHERE id=?', o.scene_id)) throw notFound(`Scene ${o.scene_id}`); ids = sceneShotIds(makeCtx(project), o.scene_id); scope.scene_id = o.scene_id; }
  const shots = selectShots(project, { shotIds: ids, range: f.range, sourceIds: o.source_id ? [o.source_id] : undefined });
  if (!shots.length) throw badRequest('the selection contains no shots');
  return { shots, scope: { ...scope, shots: o.shots ?? null, range: o.range ?? null, source_id: o.source_id ?? null } };
}
/** deterministic plan: what is used for every shot, where it lands on the timeline, how it is fitted and joined (no rendering) */
export function planAssembly(project, o = {}) {
  const cfg = resolveOptions(project, o);
  const { shots, scope } = selectScope(project, o);
  const first = project.sourceRow(shots[0].source_id);
  const ar = sourceAspect(first) ?? 4 / 3;
  const H = even(cfg.height ?? Math.min(first.height ?? 480, 480));
  const W = even(cfg.width ?? H * ar);
  const order = ['chosen', ...(cfg.fallback ?? [])];
  const items = [];
  for (const s of shots) {
    const src = project.sourceRow(s.source_id);
    let take = null, via = null;
    for (const how of order) { take = bestTake(project, s.id, 'video', how); if (take) { via = how; break; } }
    let it;
    if (take) it = { use: 'video_take', via, take_id: take.take_id, media: take, file: project.path(take.path), natural: take.duration, has_audio: !!take.has_audio };
    else {
      const img = bestTake(project, s.id, 'keyframe', 'chosen');
      if (img) it = { use: 'keyframe_take', via: 'chosen', take_id: img.take_id, media: img, file: project.path(img.path), has_audio: false };
      else if (cfg.missing === 'original') it = { use: 'original', file: project.sourcePath(src), has_audio: !!src.has_audio };
      else if (cfg.missing === 'placeholder') it = { use: 'placeholder', has_audio: false };
      else it = { use: 'skipped' };
    }
    items.push({ shot: s, source: src, ...it });
  }
  const used = items.filter((x) => x.use !== 'skipped');
  if (!used.length) throw badRequest('no shot has a usable take (and missing=skip): choose takes, add fallback sources, or use missing=original|placeholder');
  // durations + fit
  let t0 = 0;
  const timeline = items.map((p, idx) => {
    const L = p.shot.duration;
    const r = { index: idx, shot_id: p.shot.id, scene_id: project.db.get('SELECT scene_id FROM scene_shots WHERE shot_id=?', p.shot.id)?.scene_id ?? null, use: p.use, via: p.via ?? null, take_id: p.take_id ?? null, media_id: p.media?.id ?? null, media_file: p.media?.path ?? null,
      original_start: round6(p.shot.start), original_duration: L, planned_start: round6(t0), planned_duration: L, duration: L, speed: null, notes: [] };
    if (p.use === 'skipped') { r.duration = 0; r.planned_duration = 0; r.notes.push('no usable take: shot skipped (the timeline shifts)'); return r; }
    if (p.use === 'video_take') {
      const N = p.natural, diff = round6(N - L), fits = Math.abs(diff) < 0.04;
      if (p.via !== 'chosen') r.notes.push(`no chosen take: used the ${p.via === 'approved' ? 'best approved' : 'best rated'} take ${p.take_id}`);
      if (fits) r.notes.push('matches the shot duration');
      else if (cfg.fit === 'natural') { r.duration = N; r.notes.push(diff > 0 ? `take is ${diff}s longer than the shot (kept)` : `take is ${-diff}s shorter than the shot (kept)`); }
      else if (cfg.fit === 'speed') { r.speed = round6(N / L); r.notes.push(`take retimed x${r.speed.toFixed(2)} to the shot duration`); }
      else if (cfg.fit === 'trim') { r.duration = Math.min(N, L); r.notes.push(diff > 0 ? `take trimmed by ${diff}s` : `take is ${-diff}s SHORT: not padded (trim)`); }
      else r.notes.push(diff > 0 ? `take trimmed by ${diff}s to the shot duration` : `take is ${-diff}s shorter: last frame held`);
      r.natural_duration = N; r.fit = fits ? 'exact' : cfg.fit;
    } else if (p.use === 'keyframe_take') r.notes.push('no video take: the chosen keyframe image is held for the shot duration');
    else if (p.use === 'original') r.notes.push('no take: the original shot is used');
    else if (p.use === 'placeholder') r.notes.push('no take: placeholder');
    r.duration = round6(r.duration);
    t0 += r.duration;
    return r;
  });
  // joins (transition between neighbours = the incoming shot's transition_in of the original, only inside one source and when both shots are used)
  const usedTl = timeline.filter((x) => x.use !== 'skipped');
  usedTl.forEach((x, i) => {
    x.transition_in = 'cut';
    if (i === 0 || cfg.transitions === 'cut') return;
    const prev = usedTl[i - 1], a = items[prev.index], b = items[x.index];
    if (a.shot.source_id !== b.shot.source_id || a.shot.end !== b.shot.start && Math.abs(a.shot.end - b.shot.start) > 0.05) return;
    const t = b.shot.transition_in;
    if (t === 'dissolve') x.transition_in = 'dissolve';
    else if (t === 'fade' || t === 'fade_in' || t === 'fade_out') x.transition_in = 'fade';
  });
  usedTl.forEach((x, i) => {
    const prev = usedTl[i - 1];
    x.transition_seconds = i === 0 || x.transition_in === 'cut' ? 0 : x.transition_in === 'dissolve' ? round6(Math.min(cfg.dissolve_seconds, x.duration / 2, prev.duration / 2)) : round6(Math.min(cfg.fade_seconds, x.duration / 2, prev.duration / 2));
    if (x.transition_in !== 'cut' && x.transition_seconds <= 0) x.transition_in = 'cut';
  });
  const total = round6(timeline.reduce((n, x) => n + x.duration, 0));
  // chapters from scenes
  const chapters = [];
  for (const x of timeline) {
    if (x.use === 'skipped') continue;
    const last = chapters.at(-1);
    if (x.scene_id && last?.scene_id === x.scene_id) { last.end = round6(x.planned_start + x.duration); last.shots.push(x.shot_id); }
    else chapters.push({ scene_id: x.scene_id, title: x.scene_id ? (project.db.get('SELECT name FROM scenes WHERE id=?', x.scene_id)?.name ?? x.scene_id) : `Shots from ${x.shot_id}`, start: x.planned_start, end: round6(x.planned_start + x.duration), shots: [x.shot_id] });
  }
  const key = hashObject({ v: ASSEMBLY_VERSION, W, H, cfg: [cfg.fps, cfg.codec, cfg.crf, cfg.preset, cfg.aspect_fit, cfg.audio, cfg.chapters, cfg.fit], tl: timeline.map((x) => [x.shot_id, x.use, x.take_id, items[x.index].media?.hash ?? null, x.duration, x.speed, x.transition_in, x.transition_seconds]) }).slice(0, 24);
  return { cfg, scope, width: W, height: H, items, timeline, chapters, total, key, source: { id: first.id, aspect: ar } };
}

// ---------------------------------------------------------------- segments
async function renderSegment(project, plan, p, tl, { signal }) {
  const { cfg, width: W, height: H } = plan;
  const skey = hashObject({ v: ASSEMBLY_VERSION, W, H, fps: cfg.fps, af: cfg.aspect_fit, a: cfg.audio.mode, ms: cfg.audio.fade_ms, duck: cfg.audio.duck_db, gain: cfg.audio.take_gain_db, use: tl.use, media: p.media?.hash ?? p.shot.id, ss: p.shot.start, d: tl.duration, sp: tl.speed, fi: tl.transition_in === 'fade' ? tl.transition_seconds : 0, fo: tl.fade_out ?? 0, orig: p.use === 'original' ? p.file : null, sref: plan.items[tl.index].source.id, ostart: p.shot.start }).slice(0, 24);
  const dir = project.ensureDir('generated', 'assemble', 'seg');
  const out = join(dir, `${skey}.mp4`), side = join(dir, `${skey}.json`);
  if (existsSync(out) && existsSync(side)) return { file: out, cached: true, ...JSON.parse(readFileSync(side, 'utf8')) };
  const D = tl.duration, sp = tl.speed;
  const origFile = project.sourcePath(plan.items[tl.index].source);
  const args = ['-y'];
  // input 0 = picture
  if (p.use === 'video_take') args.push('-i', p.file);
  else if (p.use === 'keyframe_take') args.push('-loop', '1', '-t', String(D), '-i', p.file);
  else if (p.use === 'original') args.push('-ss', String(p.shot.start), '-t', String(D), '-i', origFile);
  else args.push('-f', 'lavfi', '-t', String(D), '-i', `color=c=0x202020:s=${W}x${H}:r=${cfg.fps}`);
  // input 1 = original episode audio for this shot (for original / mix)
  const wantOrig = ['original', 'mix'].includes(cfg.audio.mode);
  const origAudio = wantOrig ? (p.use === 'original' ? 0 : (args.push('-ss', String(p.shot.start), '-t', String(D), '-i', origFile), 1)) : null;
  const fit = cfg.aspect_fit === 'crop' ? `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}` : `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`;
  const fades = [];
  if (tl.transition_in === 'fade') fades.push(`fade=t=in:st=0:d=${tl.transition_seconds}`);
  if (tl.fade_out) fades.push(`fade=t=out:st=${round6(D - tl.fade_out)}:d=${tl.fade_out}`);
  const vf = `[0:v]${fit},setsar=1${sp ? `,setpts=${round6(1 / sp)}*(PTS-STARTPTS)` : ''},fps=${cfg.fps},tpad=stop_mode=clone:stop_duration=${D},trim=duration=${D},setpts=PTS-STARTPTS${fades.length ? ',' + fades.join(',') : ''},format=yuv420p[v]`;
  const ms = cfg.audio.fade_ms / 1000;
  const norm = (label, src, speedChain = '') => `${src}aresample=48000,aformat=channel_layouts=stereo${speedChain ? ',' + speedChain : ''},apad,atrim=duration=${D},asetpts=PTS-STARTPTS[${label}]`;
  const silence = (label) => `anullsrc=r=48000:cl=stereo,atrim=duration=${D},asetpts=PTS-STARTPTS[${label}]`;
  const takeSrc = p.use === 'video_take' && p.has_audio ? norm('t', '[0:a:0]', `${sp ? atempoChain(sp) + ',' : ''}volume=${cfg.audio.take_gain_db}dB`.replace(/,$/, '')) : null;
  const origSrc = wantOrig && plan.items[tl.index].source.has_audio ? norm('o', `[${origAudio}:a:0]`) : null;
  const chains = [vf];
  let aLabel;
  switch (cfg.audio.mode) {
    case 'silent': chains.push(silence('a0')); aLabel = 'a0'; break;
    case 'take': chains.push(takeSrc ?? silence('t')); aLabel = 't'; break;
    case 'original': chains.push(origSrc ?? silence('o')); aLabel = 'o'; break;
    default: // mix: take audio ducked under the original (dialogue stays on top)
      if (takeSrc && origSrc) chains.push(takeSrc, origSrc, `[o]asplit=2[o1][o2]`, `[t][o1]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=300:makeup=1[td]`, `[td]volume=${cfg.audio.duck_db}dB[td2]`, `[td2][o2]amix=inputs=2:normalize=0[a0]`), aLabel = 'a0';
      else if (origSrc) { chains.push(origSrc); aLabel = 'o'; } else if (takeSrc) { chains.push(takeSrc); aLabel = 't'; } else { chains.push(silence('a0')); aLabel = 'a0'; }
  }
  chains.push(`[${aLabel}]afade=t=in:st=0:d=${ms},afade=t=out:st=${round6(Math.max(0, D - ms))}:d=${ms}[a]`);
  args.push('-filter_complex', chains.join(';'), '-map', '[v]', '-map', '[a]', '-t', String(D), '-c:v', cfg.codec, '-crf', '14', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', out);
  await runFfmpeg(args, { signal });
  const pr = await probeStreams(out, signal);
  const meta = { duration_actual: round6(pr.duration), audio_streams: pr.audio.length };
  writeFileSync(side, JSON.stringify(meta));
  return { file: out, cached: false, ...meta };
}

// ---------------------------------------------------------------- run
export async function runAssembly(project, o = {}, { signal, progress = () => {} } = {}) {
  const plan = planAssembly(project, o);
  const { cfg, timeline, items } = plan;
  const name = String(o.name ?? cfg.name ?? `assembly_${plan.key.slice(0, 10)}`).replace(/[^\w.-]+/g, '_');
  const rel = `generated/assemble/${name}.mp4`;
  const out = project.path(rel);
  if (!o.force) {
    const prev = project.db.get(`SELECT * FROM assembly_runs WHERE cache_key=? AND status='done' ORDER BY created_at DESC LIMIT 1`, plan.key);
    if (prev && existsSync(project.path(prev.output_rel))) return { ...runView(project, prev), cached: true };
  }
  const id = project.nextId('asm');
  project.db.run('INSERT INTO assembly_runs(id,status,scope,options,cache_key,created_at) VALUES (?,?,?,?,?,?)', id, 'running', j(plan.scope), j({ ...cfg, width: plan.width, height: plan.height }), plan.key, now());
  project.emit('assembly.started', { run_id: id, shots: timeline.length });
  try {
    const usedTl = timeline.filter((x) => x.use !== 'skipped');
    // a segment that is followed by a fade join dips out too
    usedTl.forEach((x, i) => { const n = usedTl[i + 1]; if (n?.transition_in === 'fade') x.fade_out = n.transition_seconds; });
    const segs = [];
    for (let i = 0; i < usedTl.length; i++) {
      signal?.throwIfAborted?.();
      progress(0.02 + 0.6 * (i / usedTl.length), `segment ${usedTl[i].shot_id}`);
      const tl = usedTl[i];
      segs.push(await renderSegment(project, plan, items[tl.index], tl, { signal }));
    }
    // join
    const xf = await hasXfade();
    const args = ['-y'];
    for (const s of segs) args.push('-i', s.file);
    let metaIdx = null;
    const joinNotes = [];
    if (cfg.chapters && plan.chapters.length) {
      const meta = join(project.ensureDir('generated', 'assemble'), `${name}.ffmetadata`);
      writeFileSync(meta, chaptersFfmetadata(plan.chapters));
      args.push('-i', meta); metaIdx = segs.length;
    }
    const chains = [];
    let acc = '[0:v]', accLen = usedTl[0].duration;
    for (let i = 1; i < usedTl.length; i++) {
      const tl = usedTl[i], lbl = `[x${i}]`;
      if (tl.transition_in === 'dissolve' && xf) {
        const d = tl.transition_seconds;
        chains.push(`${acc}tpad=stop_mode=clone:stop_duration=${d}[p${i}]`, `[p${i}][${i}:v]xfade=transition=fade:duration=${d}:offset=${round6(accLen)}${lbl}`);
      } else {
        if (tl.transition_in === 'dissolve') { tl.transition_in = 'cut'; joinNotes.push(`${tl.shot_id}: this ffmpeg has no xfade filter: dissolve rendered as a cut`); }
        chains.push(`${acc}[${i}:v]concat=n=2:v=1:a=0${lbl}`);
      }
      acc = lbl; accLen = round6(accLen + tl.duration);
    }
    chains.push(`${acc}null[vout]`);
    const ins = segs.map((_, i) => `[${i}:a]`).join('');
    const ln = cfg.audio.loudnorm ? `,loudnorm=I=${cfg.audio.i}:TP=${cfg.audio.tp}:LRA=${cfg.audio.lra}` : '';
    chains.push(`${ins}concat=n=${segs.length}:v=0:a=1${ln}[aout]`);
    args.push('-filter_complex', chains.join(';'), '-map', '[vout]', '-map', '[aout]', ...(metaIdx != null ? ['-map_metadata', String(metaIdx), '-map_chapters', String(metaIdx)] : []),
      '-c:v', cfg.codec, '-crf', String(cfg.crf), '-preset', cfg.preset, '-pix_fmt', 'yuv420p', '-r', String(cfg.fps), '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-movflags', '+faststart', out);
    mkdirSync(dirname(out), { recursive: true });
    progress(0.65, 'joining');
    await runFfmpeg(args, { signal, durationSec: plan.total, onProgress: (x) => progress(0.65 + x * 0.3, 'joining') });
    // ---- verification
    const pr = await probeStreams(out, signal);
    const v = pr.video[0], a = pr.audio[0];
    const report = buildReport(project, plan, segs, usedTl, { out, rel, pr, v, a, joinNotes });
    project.db.run(`UPDATE assembly_runs SET status='done', report=?, output_rel=?, duration=? WHERE id=?`, j(report), rel, report.sync.video_duration, id);
    project.emit('assembly.finished', { run_id: id, rel, ok: report.sync.ok });
    project.emit('media.changed', { op: 'assembly', rel });
    return runView(project, project.db.get('SELECT * FROM assembly_runs WHERE id=?', id));
  } catch (e) {
    project.db.run(`UPDATE assembly_runs SET status=? WHERE id=?`, signal?.aborted ? 'cancelled' : 'failed', id);
    project.db.run('UPDATE assembly_runs SET report=? WHERE id=?', j({ error: e.message }), id);
    project.emit('assembly.failed', { run_id: id, error: e.message });
    throw e;
  }
}
const chaptersFfmetadata = (chs) => `;FFMETADATA1\n${chs.map((c) => `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${Math.round(c.start * 1000)}\nEND=${Math.max(Math.round(c.end * 1000), Math.round(c.start * 1000) + 1)}\ntitle=${String(c.title).replace(/[=;#\\\n]/g, ' ')}\n`).join('')}`;

function buildReport(project, plan, segs, usedTl, { out, rel, pr, v, a, joinNotes }) {
  const { cfg } = plan;
  const tol = cfg.drift_tolerance;
  let t = 0;
  const shots = plan.timeline.map((x) => {
    if (x.use === 'skipped') return { ...x, actual_start: null, actual_duration: 0, drift: null };
    const i = usedTl.indexOf(x), seg = segs[i];
    const r = { ...x, actual_start: round6(t), actual_duration: seg.duration_actual, drift: round6(seg.duration_actual - x.duration), segment_cached: seg.cached,
      audio: { mode: cfg.audio.mode, source: cfg.audio.mode === 'silent' ? 'silence' : cfg.audio.mode === 'original' ? 'original episode audio' : cfg.audio.mode === 'take' ? (plan.items[x.index].use === 'video_take' && plan.items[x.index].has_audio ? 'take audio' : 'silence (take has no audio)') : 'take ducked under original' } };
    t += seg.duration_actual; return r;
  });
  const vd = round6(Number(v?.duration ?? pr.duration)), ad = a ? round6(Number(a.duration ?? pr.duration)) : null;
  const planned = plan.total;
  const maxSeg = Math.max(0, ...shots.filter((s) => s.drift != null).map((s) => Math.abs(s.drift)));
  const overlapShift = 0;
  const warnings = [];
  if (ad != null && Math.abs(vd - ad) > tol) warnings.push(`audio and video lengths differ by ${round6(Math.abs(vd - ad))}s`);
  if (Math.abs(vd - planned) > Math.max(tol, 1 / cfg.fps * 2)) warnings.push(`output is ${round6(vd - planned)}s off the planned length`);
  if (maxSeg > tol) warnings.push(`a segment drifted ${round6(maxSeg)}s from its plan`);
  const sync = { planned_total: planned, video_duration: vd, audio_duration: ad, av_delta: ad == null ? null : round6(ad - vd), total_drift: round6(vd - planned), max_segment_drift: round6(maxSeg), tolerance: tol, overlap_shift: overlapShift, ok: warnings.length === 0, warnings };
  const orig = shots.reduce((n, s) => n + s.original_duration, 0);   // every selected shot, skipped ones included
  return { schema: 'video-studio.assembly-report', version: ASSEMBLY_VERSION, output: { rel, width: v?.width ?? plan.width, height: v?.height ?? plan.height, fps: cfg.fps, vcodec: v?.codec ?? null, acodec: a?.codec ?? null, duration: vd, has_audio: !!a },
    options: { fit: cfg.fit, aspect_fit: cfg.aspect_fit, audio: cfg.audio, transitions: cfg.transitions, missing: cfg.missing, fallback: cfg.fallback, codec: cfg.codec, crf: cfg.crf, loudnorm: cfg.audio.loudnorm },
    sync, original_total: round6(orig), shots, chapters: plan.chapters, counts: { shots: shots.length, used: usedTl.length, skipped: shots.length - usedTl.length, by_use: Object.fromEntries([...new Set(shots.map((s) => s.use))].map((u) => [u, shots.filter((s) => s.use === u).length])) }, notes: joinNotes, key: plan.key, built_at: now() };
}
function runView(project, r) {
  if (!r) return null;
  const report = unj(r.report, null);
  return { id: r.id, status: r.status, scope: unj(r.scope, null), options: unj(r.options, null), output_rel: r.output_rel, url: r.output_rel ? `/media/${project.slug}/${r.output_rel}` : null, duration: r.duration, cache_key: r.cache_key, created_at: r.created_at, report, sync_ok: report?.sync?.ok ?? null };
}
export function listRuns(project) { return project.db.all('SELECT * FROM assembly_runs ORDER BY created_at DESC, id DESC').map((r) => { const v = runView(project, r); return { ...v, report: undefined, shots: v.report?.counts?.shots ?? null }; }); }
export function getRun(project, id = 'latest') {
  const r = id === 'latest' ? project.db.get(`SELECT * FROM assembly_runs WHERE status='done' ORDER BY created_at DESC, id DESC LIMIT 1`) : project.db.get('SELECT * FROM assembly_runs WHERE id=?', id);
  if (!r) throw notFound(id === 'latest' ? 'Assembly run (none yet: run assemble first)' : `Assembly run ${id}`);
  return runView(project, r);
}

// ---------------------------------------------------------------- diff against the original timing
export function diffRun(project, id = 'latest', { tolerance } = {}) {
  const run = getRun(project, id);
  if (!run.report?.shots) throw badRequest(`run ${run.id} has no report (status ${run.status})`);
  const tol = tolerance ?? run.report.sync.tolerance;
  let origCum = 0;
  const shots = run.report.shots.map((s) => {
    const r = { shot_id: s.shot_id, use: s.use, original_start: s.original_start, original_duration: s.original_duration, assembled_start: s.actual_start, assembled_duration: s.actual_duration ?? 0 };
    r.duration_delta = round6(r.assembled_duration - s.original_duration);
    r.start_shift = s.actual_start == null ? null : round6(s.actual_start - origCum);   // where it lands vs. where it sits when the selection is played back to back at original durations
    origCum += s.original_duration;   // skipped shots still occupy original time, so later shots show a negative shift
    r.status = s.use === 'skipped' ? 'missing' : Math.abs(r.duration_delta) <= tol && Math.abs(r.start_shift ?? 0) <= tol ? 'match' : 'changed';
    return r;
  });
  const changed = shots.filter((s) => s.status !== 'match');
  return { run_id: run.id, tolerance: tol, original_total: run.report.original_total, assembled_total: run.report.sync.video_duration, total_delta: round6(run.report.sync.video_duration - run.report.original_total), max_start_shift: Math.max(0, ...shots.map((s) => Math.abs(s.start_shift ?? 0))), counts: { match: shots.length - changed.length, changed: changed.filter((s) => s.status === 'changed').length, missing: changed.filter((s) => s.status === 'missing').length }, shots };
}

// ---------------------------------------------------------------- exports
const tcOf = (sec, fps) => { const f = Math.round(sec * fps), r = Math.round(fps); const fr = f % r, s = Math.floor(f / r) % 60, m = Math.floor(f / r / 60) % 60, h = Math.floor(f / r / 3600); return [h, m, s, fr].map((x) => String(x).padStart(2, '0')).join(':'); };
export function buildEdl(project, run) {
  const rp = run.report, fps = rp.output.fps;
  const lines = [`TITLE: ${project.row().name} assembly ${run.id}`, 'FCM: NON-DROP FRAME', ''];
  let n = 0;
  const shots = rp.shots.filter((s) => s.use !== 'skipped');
  shots.forEach((s, i) => {
    const dur = s.actual_duration, recIn = s.actual_start, recOut = round6(recIn + dur);
    const isTake = s.use === 'video_take' || s.use === 'keyframe_take';
    const srcIn = isTake ? 0 : s.original_start, srcOut = round6(srcIn + (s.speed ? dur * s.speed : dur));
    const reel = (isTake ? `T${String(s.take_id ?? '').replace(/\D/g, '').padStart(4, '0')}` : s.use === 'original' ? 'ORIG' : 'BLK').slice(0, 8).padEnd(8);
    const trans = s.transition_in === 'dissolve' ? `D    ${String(Math.round((s.transition_seconds ?? 0) * fps)).padStart(3, '0')}` : 'C       ';
    n++;
    if (s.transition_in === 'dissolve' && i > 0) { const p = shots[i - 1]; lines.push(`${String(n).padStart(3, '0')}  ${(p.use === 'original' ? 'ORIG' : `T${String(p.take_id ?? '').replace(/\D/g, '').padStart(4, '0')}`).padEnd(8)} V     C        ${tcOf(p.use === 'original' ? p.original_start + p.actual_duration : p.actual_duration, fps)} ${tcOf(p.use === 'original' ? p.original_start + p.actual_duration : p.actual_duration, fps)} ${tcOf(recIn, fps)} ${tcOf(recIn, fps)}`); }
    lines.push(`${String(n).padStart(3, '0')}  ${reel} V     ${trans} ${tcOf(srcIn, fps)} ${tcOf(srcOut, fps)} ${tcOf(recIn, fps)} ${tcOf(recOut, fps)}`);
    lines.push(`* FROM CLIP NAME: ${s.media_file ?? (s.use === 'original' ? 'original episode' : s.use)}`, `* SHOT: ${s.shot_id}${s.take_id ? ` TAKE: ${s.take_id}` : ''}${s.speed ? ` SPEED: x${s.speed}` : ''}`);
    if (rp.output.has_audio) { n++; lines.push(`${String(n).padStart(3, '0')}  ${reel} AA    C        ${tcOf(srcIn, fps)} ${tcOf(srcOut, fps)} ${tcOf(recIn, fps)} ${tcOf(recOut, fps)}`, `* AUDIO: ${rp.options.audio.mode}`); }
    lines.push('');
  });
  return lines.join('\n');
}
export function buildAssemblyOtio(project, run) {
  const rp = run.report, fps = rp.output.fps;
  const rt = (value, rate = fps) => ({ OTIO_SCHEMA: 'RationalTime.1', rate, value: round6(value) });
  const tr = (start, dur, rate = fps) => ({ OTIO_SCHEMA: 'TimeRange.1', duration: rt(dur * rate, rate), start_time: rt(start * rate, rate) });
  const vclips = [], aclips = [];
  const shots = rp.shots.filter((s) => s.use !== 'skipped');
  shots.forEach((s, i) => {
    const isTake = s.use === 'video_take' || s.use === 'keyframe_take';
    const src = project.sourceRow(project.db.get('SELECT source_id FROM shots WHERE id=?', s.shot_id).source_id);
    const ref = (isTake && s.media_file) ? { name: s.media_file, target_url: s.media_file } : { name: src.filename, target_url: src.rel_path ?? src.filename };
    const srcStart = isTake ? 0 : s.original_start;
    const meta = { video_studio: { shot_id: s.shot_id, scene_id: s.scene_id, use: s.use, take_id: s.take_id, fit: s.fit ?? null, notes: s.notes, planned_start: s.planned_start, actual_start: s.actual_start, original_start: s.original_start, original_duration: s.original_duration } };
    if (s.transition_in === 'dissolve' && i > 0) vclips.push({ OTIO_SCHEMA: 'Transition.1', name: `dissolve ${s.shot_id}`, transition_type: 'SMPTE_Dissolve', in_offset: rt((s.transition_seconds / 2) * fps), out_offset: rt((s.transition_seconds / 2) * fps), metadata: {} });
    vclips.push({ OTIO_SCHEMA: 'Clip.1', name: s.shot_id, source_range: tr(srcStart, s.speed ? s.actual_duration * s.speed : s.actual_duration), media_reference: { OTIO_SCHEMA: 'ExternalReference.1', name: ref.name, target_url: ref.target_url, available_range: null, available_image_bounds: null, metadata: {} },
      effects: s.speed ? [{ OTIO_SCHEMA: 'LinearTimeWarp.1', name: 'retime', effect_name: 'LinearTimeWarp', time_scalar: s.speed, metadata: {} }] : [], markers: [], enabled: true, metadata: meta });
    if (rp.output.has_audio) {
      const orig = rp.options.audio.mode === 'original' || (rp.options.audio.mode === 'mix');
      const aref = orig || !isTake ? { name: src.filename, target_url: src.rel_path ?? src.filename, start: s.original_start } : { name: s.media_file, target_url: s.media_file, start: 0 };
      aclips.push({ OTIO_SCHEMA: 'Clip.1', name: `${s.shot_id} audio (${rp.options.audio.mode})`, source_range: tr(aref.start, s.actual_duration), media_reference: { OTIO_SCHEMA: 'ExternalReference.1', name: aref.name, target_url: aref.target_url, available_range: null, available_image_bounds: null, metadata: {} }, effects: [], markers: [], enabled: true, metadata: { video_studio: { shot_id: s.shot_id, audio_mode: rp.options.audio.mode } } });
    }
  });
  const track = (name, kind, children) => ({ OTIO_SCHEMA: 'Track.1', name, kind, source_range: null, effects: [], markers: [], enabled: true, metadata: {}, children });
  const markers = rp.chapters.map((c) => ({ OTIO_SCHEMA: 'Marker.2', name: c.title, color: 'GREEN', comment: `scene ${c.scene_id ?? '-'}: shots ${c.shots.join(', ')}`, marked_range: tr(c.start, c.end - c.start), metadata: { video_studio: { scene_id: c.scene_id } } }));
  return { OTIO_SCHEMA: 'Timeline.1', name: `${project.row().name} assembly ${run.id}`, global_start_time: rt(0), tracks: { OTIO_SCHEMA: 'Stack.1', name: 'tracks', source_range: null, effects: [], markers, enabled: true, metadata: {}, children: [track('Video', 'Video', vclips), ...(aclips.length ? [track('Audio', 'Audio', aclips)] : [])] }, metadata: { video_studio: { assembly_run: run.id, output: rp.output.rel, audio_mode: rp.options.audio.mode, note: 'media paths are project-relative (generated/...) or the original source path; times are frames at the output fps' } } };
}
export function buildFfconcat(project, run) {
  const rp = run.report;
  const q = (p) => `'${String(p).replace(/'/g, "'\\''")}'`;
  const lines = ['ffconcat version 1.0', `# assembly ${run.id}: picture only, cuts only; fit/speed/transitions/audio are NOT applied (use the rendered ${rp.output.rel})`];
  for (const s of rp.shots.filter((x) => x.use !== 'skipped')) {
    if (s.use === 'video_take' || s.use === 'keyframe_take') lines.push(`file ${q(project.path(s.media_file))}`, 'inpoint 0', `outpoint ${s.actual_duration}`);
    else if (s.use === 'original') { const src = project.sourceRow(project.db.get('SELECT source_id FROM shots WHERE id=?', s.shot_id).source_id); lines.push(`file ${q(project.sourcePath(src))}`, `inpoint ${s.original_start}`, `outpoint ${round6(s.original_start + s.actual_duration)}`); }
    else lines.push(`# ${s.shot_id}: placeholder (no media)`);
  }
  return lines.join('\n') + '\n';
}
export function exportAssembly(project, format, { run_id = 'latest', out } = {}) {
  const run = getRun(project, run_id);
  if (!run.report?.shots) throw badRequest(`run ${run.id} has no report`);
  const fmts = { otio: ['assembly.otio', () => JSON.stringify(buildAssemblyOtio(project, run), null, 2)], edl: ['assembly.edl', () => buildEdl(project, run)], ffmpeg: ['assembly.ffconcat', () => buildFfconcat(project, run)], chapters: ['assembly.ffmetadata', () => chaptersFfmetadata(run.report.chapters)] };
  if (!fmts[format]) throw badRequest(`unknown assembly export format "${format}"`, { allowed: Object.keys(fmts) });
  const [def, build] = fmts[format];
  const dir = project.ensureDir('exports', 'assembly');
  const path = resolve(out || join(dir, `${run.id}_${def}`));
  mkdirSync(dirname(path), { recursive: true });
  const text = build();
  writeFileSync(path, text);
  return { format, run_id: run.id, path, rel: path.startsWith(project.path('exports')) ? `exports/assembly/${run.id}_${def}` : null, url: path.startsWith(project.path('exports')) ? `/media/${project.slug}/exports/assembly/${run.id}_${def}` : null, bytes: Buffer.byteLength(text) };
}
void statSync;
