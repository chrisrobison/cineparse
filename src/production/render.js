// Rendered review videos: side-by-side comparison of the ORIGINAL shot with generated takes, and an assembly preview of chosen takes in shot order.
// ffmpeg is driven with argument arrays; labels (drawtext) are best-effort: when the ffmpeg build cannot draw text the render is repeated without labels.
import { mkdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { runFfmpeg, ffprobeJson, summarizeProbe } from '../ffmpeg.js';
import { badRequest, notFound } from '../util/errors.js';
import { hashObject } from '../util/stable.js';
import { selectShots, filterFrom } from '../util/selection.js';
import { round6 } from '../util/time.js';
import { sceneShotIds } from './shotdata.js';
import { makeCtx } from './prompts.js';
import { takeView, getTake } from './media.js';

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const safeLabel = (s) => String(s ?? '').replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 40);
const drawLabel = (text, { bottom = false } = {}) => `drawtext=text='${safeLabel(text)}':x=8:y=${bottom ? 'h-th-8' : '8'}:fontsize=h/20:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=4`;
async function withLabelFallback(build, run, wantLabels) {
  if (!wantLabels) return { labels: false, ...(await run(build(false))) };
  try { return { labels: true, ...(await run(build(true))) }; } catch (e) {
    if (/drawtext|font|Fontconfig|No such filter/i.test(String(e.message))) return { labels: false, labels_note: 'this ffmpeg build cannot draw text; rendered without labels', ...(await run(build(false))) };
    throw e;
  }
}
const sourceOfShot = (project, shotId) => {
  const s = project.db.get('SELECT * FROM shots WHERE id=?', shotId);
  if (!s) throw notFound(`Shot ${shotId}`);
  return { shot: s, source: project.sourceRow(s.source_id), file: project.sourcePath(project.sourceRow(s.source_id)) };
};
const probeAudio = async (path) => { try { return summarizeProbe(await ffprobeJson(path)).audio.length > 0; } catch { return false; } };

/**
 * comparison_render: [original shot | take 1 | take 2 ...] side by side, same height, same timeline.
 * opts: { shot_id, take_ids (default: the chosen take, else the newest take), height, fps, label, audio: original|take|none, fit: none|trim, force }
 * fit none: every panel plays for the longest duration (shorter ones hold their last frame); trim: cut to the ORIGINAL shot duration.
 */
export async function renderComparison(project, o = {}, { signal, progress = () => {} } = {}) {
  const cfg = { ...project.config('render'), ...Object.fromEntries(Object.entries(o).filter(([k, v]) => v != null && ['height', 'fps', 'label', 'audio', 'fit', 'gap', 'crf', 'preset'].includes(k))) };
  if (!o.shot_id) throw badRequest('shot_id required');
  const { shot, source, file } = sourceOfShot(project, o.shot_id);
  let ids = o.take_ids;
  if (!ids?.length) {
    const t = project.db.get(`SELECT id FROM takes WHERE shot_id=? AND media_id IS NOT NULL ORDER BY chosen DESC, take_no DESC LIMIT 1`, shot.id);
    if (!t) throw badRequest(`shot ${shot.id} has no take with media to compare; import one first`);
    ids = [t.id];
  }
  if (ids.length > 4) throw badRequest('at most 4 takes can be compared at once');
  const takes = ids.map((id) => { const t = getTake(project, id); if (t.shot_id !== shot.id) throw badRequest(`take ${id} belongs to ${t.shot_id}, not ${shot.id}`); if (!t.media) throw badRequest(`take ${id} has no media`); return t; });
  const H = even(cfg.height);
  const ratio = source.dar && source.dar > 0 ? source.dar : (source.width / source.height);
  const W = even(H * ratio);
  const durs = [shot.duration, ...takes.map((t) => (t.media.media_type === 'video' ? t.media.duration : shot.duration))];
  const D = round6(cfg.fit === 'trim' ? shot.duration : Math.max(...durs));
  const key = hashObject({ shot: [shot.id, shot.start, shot.end], takes: takes.map((t) => [t.id, t.media.hash]), cfg: [H, cfg.fps, cfg.label, cfg.audio, cfg.fit, cfg.gap], v: 1 });
  const rel = `generated/compare/${shot.id}_${key.slice(0, 10)}.mp4`;
  const out = project.path(rel);
  mkdirSync(project.path('generated/compare'), { recursive: true });
  const res = { shot_id: shot.id, take_ids: ids, rel, path: out, url: `/media/${project.slug}/${rel}`, width: 0, height: H, duration: D, fit: cfg.fit, cached: false };
  const posterRel = rel.replace(/\.mp4$/, '.jpg');
  if (existsSync(out) && statSync(out).size > 0 && !o.force) { res.cached = true; res.poster_url = `/media/${project.slug}/${posterRel}`; res.width = W * (takes.length + 1) + cfg.gap * takes.length; return res; }
  const origAudio = await probeAudio(file);
  const takeAudio = takes.map((t) => !!t.media.has_audio);
  const panel = (i, label, withLabels) => `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${cfg.fps},tpad=stop_mode=clone:stop_duration=${D},trim=duration=${D},setpts=PTS-STARTPTS${withLabels && cfg.label ? `,${drawLabel(label)}` : ''}`;
  const build = (labels) => {
    const args = ['-y', '-ss', String(shot.start), '-t', String(shot.duration), '-i', file];
    for (const t of takes) { if (t.media.media_type === 'image') args.push('-loop', '1', '-t', String(D)); args.push('-i', project.path(t.media.path)); }
    const chains = [`[0:v]${panel(0, 'Original', labels)}[v0]`, ...takes.map((t, i) => `[${i + 1}:v]${panel(i + 1, `Take ${t.take_no}`, labels)}[v${i + 1}]`)];
    const gap = cfg.gap > 0 ? cfg.gap : 0;
    const n = takes.length + 1;
    const vin = Array.from({ length: n }, (_, i) => `[v${i}]`).join('');
    if (gap) chains.push(`${Array.from({ length: n }, (_, i) => `[v${i}]${i < n - 1 ? `pad=iw+${gap}:ih:0:0:black[p${i}]` : 'null[p' + i + ']'}`).join(';')};${Array.from({ length: n }, (_, i) => `[p${i}]`).join('')}hstack=inputs=${n}[v]`);
    else chains.push(`${vin}hstack=inputs=${n}[v]`);
    let audioMap = [];
    const wantAudio = cfg.audio === 'original' ? (origAudio ? '0:a:0' : null) : cfg.audio === 'take' ? (takeAudio[0] ? '1:a:0' : null) : null;
    if (wantAudio) { chains.push(`[${wantAudio}]aresample=48000,apad,atrim=duration=${D},asetpts=PTS-STARTPTS[a]`); audioMap = ['-map', '[a]', '-c:a', 'aac', '-b:a', '128k']; }
    args.push('-filter_complex', chains.join(';'), '-map', '[v]', ...audioMap, '-t', String(D), '-c:v', 'libx264', '-crf', String(cfg.crf), '-preset', cfg.preset, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out);
    return args;
  };
  progress(0.1, 'rendering comparison');
  const r = await withLabelFallback(build, async (args) => { await runFfmpeg(args, { signal, durationSec: D, onProgress: (f) => progress(0.1 + f * 0.85, 'rendering comparison') }); return {}; }, true);
  await runFfmpeg(['-y', '-ss', String(Math.min(D / 2, Math.max(0, D - 0.1))), '-i', out, '-frames:v', '1', '-q:v', '3', project.path(posterRel)], { signal });
  const pr = summarizeProbe(await ffprobeJson(out, signal));
  Object.assign(res, { width: pr.video.width, height: pr.video.height, duration: round6(pr.duration), labels: r.labels, ...(r.labels_note ? { labels_note: r.labels_note } : {}), poster_url: `/media/${project.slug}/${posterRel}`, panels: ['original', ...takes.map((t) => t.id)] });
  project.emit('media.changed', { op: 'comparison', shot_id: shot.id, rel });
  return res;
}

/** side-by-side comparison data for a UI (no rendering): original frames + clip range, and every take with its prompt and notes */
export function compareView(project, shotId, takeIds) {
  const { shot, source } = sourceOfShot(project, shotId);
  const frames = project.db.all('SELECT id,role,time,thumb_path,path FROM shot_frames WHERE shot_id=? ORDER BY idx', shotId).map((f) => ({ id: f.id, role: f.role, time: f.time, url: `/media/${project.slug}/${f.path}`, thumb_url: `/media/${project.slug}/${f.thumb_path}` }));
  let takes = project.db.all('SELECT * FROM takes WHERE shot_id=? ORDER BY kind, take_no', shotId).map((t) => takeView(project, t));
  if (takeIds?.length) takes = takes.filter((t) => takeIds.includes(t.id));
  const prompts = project.db.all(`SELECT id,kind,version,status FROM prompts WHERE target_type='shot' AND target_id=? AND active=1`, shotId);
  return { shot_id: shotId, original: { source_id: source.id, start: shot.start, end: shot.end, duration: shot.duration, aspect: source.dar ?? source.width / source.height, frames, clip_url: `/media/${project.slug}/video/${source.id}`, clip_note: 'the source video; play from start to end (media-fragment: #t=start,end)' },
    takes, prompts, render: { endpoint: `/api/projects/${project.slug}/compare/render`, job: 'comparison_render' } };
}

/** ffmpeg atempo chain playing audio `speed` times faster (each atempo stage is limited to 0.5..2) */
function atempoChain(speed) { const out = []; let f = speed; while (f > 2) { out.push('atempo=2'); f /= 2; } while (f < 0.5) { out.push('atempo=0.5'); f /= 0.5; } out.push(`atempo=${round6(f)}`); return out.join(','); }

/**
 * assembly preview: chosen takes concatenated in shot order at the ORIGINAL shot durations (a review cut, not a final render).
 * opts: { shotIds|shots|range|scene_id, width, height, fps, fit: hold|trim|speed|natural, audio: none|takes|original, missing: skip|original|placeholder, watermark, name, force }
 * Per shot the clip used is the chosen video take, else the chosen keyframe image (held), else the `missing` policy.
 */
export async function renderAssembly(project, o = {}, { signal, progress = () => {} } = {}) {
  const cfg = { ...project.config('assembly'), ...Object.fromEntries(Object.entries(o).filter(([k, v]) => v != null && ['width', 'height', 'fps', 'fit', 'audio', 'missing', 'watermark', 'crf', 'preset'].includes(k))) };
  if (!['hold', 'trim', 'speed', 'natural'].includes(cfg.fit)) throw badRequest('fit must be hold|trim|speed|natural');
  const f = filterFrom(project, { shotIds: o.shotIds, shots: o.shots, range: o.range });
  let ids = f.shotIds;
  if (o.scene_id) { if (!project.db.get('SELECT 1 FROM scenes WHERE id=?', o.scene_id)) throw notFound(`Scene ${o.scene_id}`); ids = sceneShotIds(makeCtx(project), o.scene_id); }
  const shots = selectShots(project, { shotIds: ids, range: f.range });
  if (!shots.length) throw badRequest('the selection contains no shots');
  const first = project.sourceRow(shots[0].source_id);
  const H = even(cfg.height ?? Math.min(first.height ?? 480, 480));
  const W = even(cfg.width ?? H * (first.dar > 0 ? first.dar : first.width / first.height));
  const plan = [];
  for (const s of shots) {
    const v = project.db.get(`SELECT t.id take_id, m.* FROM takes t JOIN media m ON m.id=t.media_id WHERE t.shot_id=? AND t.kind='video' AND t.chosen=1`, s.id);
    const im = !v && project.db.get(`SELECT t.id take_id, m.* FROM takes t JOIN media m ON m.id=t.media_id WHERE t.shot_id=? AND t.kind='keyframe' AND t.chosen=1`, s.id);
    const src = sourceOfShot(project, s.id);
    if (v) plan.push({ shot: s, use: 'video_take', take_id: v.take_id, media: v, file: project.path(v.path), duration: s.duration, natural: v.duration });
    else if (im) plan.push({ shot: s, use: 'keyframe_take', take_id: im.take_id, media: im, file: project.path(im.path), duration: s.duration });
    else if (cfg.missing === 'original') plan.push({ shot: s, use: 'original', file: src.file, seek: s.start, duration: s.duration, original: true });
    else if (cfg.missing === 'placeholder') plan.push({ shot: s, use: 'placeholder', duration: s.duration });
    else plan.push({ shot: s, use: 'skipped', duration: 0, skipped: true });
  }
  const used = plan.filter((p) => !p.skipped);
  if (!used.length) throw badRequest('no shot has a chosen take (and missing=skip): choose takes first, or use missing=original/placeholder');
  const key = hashObject({ plan: plan.map((p) => [p.shot.id, p.use, p.media?.hash ?? null, p.duration]), cfg: [W, H, cfg.fps, cfg.fit, cfg.audio, cfg.watermark], v: 1 });
  const name = String(o.name ?? `assembly_${key.slice(0, 10)}`).replace(/[^\w.-]+/g, '_');
  const rel = `generated/assembly/${name}.mp4`;
  const out = project.path(rel);
  mkdirSync(project.path('generated/assembly'), { recursive: true });
  const ptr = join(project.path('generated/assembly'), `${name}.key`);
  let t0 = 0;
  const timeline = plan.map((p) => {
    const isTake = p.use === 'video_take', diff = isTake ? round6(p.natural - p.duration) : 0, fits = Math.abs(diff) < 0.04;
    // fit: hold = pad a short take with its last frame, cut a long one; trim = cut a long take, NEVER pad (a short take plays at its natural length and is flagged);
    //      speed = retime the whole take to the shot duration; natural = every take at its own length
    const dur = p.skipped ? 0 : !isTake || fits ? p.duration : cfg.fit === 'natural' ? p.natural : cfg.fit === 'trim' ? Math.min(p.natural, p.duration) : p.duration;
    const r = { shot_id: p.shot.id, use: p.use, take_id: p.take_id ?? null, start: round6(t0), duration: round6(dur), shot_duration: p.shot.duration };
    if (isTake) {
      if (fits) r.note = 'matches the shot duration';
      else if (cfg.fit === 'natural') r.note = diff > 0 ? `take is ${diff}s longer than the shot (kept)` : `take is ${-diff}s shorter than the shot (kept)`;
      else if (cfg.fit === 'speed') { r.speed = round6(p.natural / p.duration); r.note = `take retimed x${r.speed.toFixed(2)} to the shot duration (${diff > 0 ? 'sped up' : 'slowed down'})`; }
      else if (diff > 0) r.note = `take trimmed by ${diff}s to the shot duration`;
      else if (cfg.fit === 'trim') { r.short = true; r.note = `take is ${-diff}s SHORT: not padded (trim), the cut runs ${-diff}s shorter than the original here`; }
      else r.note = `take is ${-diff}s shorter: last frame held`;
    }
    if (p.use === 'keyframe_take') r.note = 'still image held for the shot duration (no video take chosen)';
    if (p.use === 'original') r.note = 'no take chosen: original shot used';
    if (p.use === 'placeholder') r.note = 'no take chosen: placeholder';
    if (p.skipped) r.note = 'no take chosen: shot skipped';
    t0 += dur; return r;
  });
  const total = round6(t0);
  const res = { rel, path: out, url: `/media/${project.slug}/${rel}`, width: W, height: H, fps: cfg.fps, duration: total, shots: shots.length, used: used.length, skipped_shots: plan.filter((p) => p.skipped).map((p) => p.shot.id), missing_policy: cfg.missing, fit: cfg.fit, short_shots: timeline.filter((x) => x.short).map((x) => x.shot_id), audio: cfg.audio, timeline, cached: false, key };
  if (existsSync(out) && existsSync(ptr) && !o.force && (await import('node:fs')).readFileSync(ptr, 'utf8') === key) { res.cached = true; return res; }
  const audioFor = await Promise.all(used.map(async (p) => (cfg.audio === 'none' ? false : p.use === 'video_take' ? !!p.media.has_audio : p.original ? probeAudio(p.file) : false)));
  const build = (labels) => {
    const args = ['-y'];
    const chains = [];
    used.forEach((p, i) => {
      const tl = timeline.find((x) => x.shot_id === p.shot.id);
      const D = tl.duration;
      if (p.use === 'video_take') args.push('-i', p.file);
      else if (p.use === 'keyframe_take') args.push('-loop', '1', '-t', String(D), '-i', p.file);
      else if (p.use === 'original') args.push('-ss', String(p.seek), '-t', String(D), '-i', p.file);
      else args.push('-f', 'lavfi', '-t', String(D), '-i', `color=c=0x202020:s=${W}x${H}:r=${cfg.fps}`);
      const tlSpeed = tl.speed ?? null;
      const wm = labels && cfg.watermark ? `,${drawLabel(`PREVIEW ${p.shot.id}${p.use === 'placeholder' ? ' NO TAKE' : ''}`, { bottom: true })}` : '';
      chains.push(`[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1${tlSpeed ? `,setpts=${round6(1 / tlSpeed)}*(PTS-STARTPTS)` : ''},fps=${cfg.fps},tpad=stop_mode=clone:stop_duration=${D},trim=duration=${D},setpts=PTS-STARTPTS${wm}[v${i}]`);
      if (cfg.audio !== 'none') chains.push(audioFor[i] ? `[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo${tlSpeed ? `,${atempoChain(tlSpeed)}` : ''},apad,atrim=duration=${D},asetpts=PTS-STARTPTS[a${i}]` : `anullsrc=r=48000:cl=stereo,atrim=duration=${D},asetpts=PTS-STARTPTS[a${i}]`);
    });
    const withA = cfg.audio !== 'none';
    chains.push(`${used.map((_, i) => `[v${i}]${withA ? `[a${i}]` : ''}`).join('')}concat=n=${used.length}:v=1:a=${withA ? 1 : 0}[v]${withA ? '[a]' : ''}`);
    args.push('-filter_complex', chains.join(';'), '-map', '[v]', ...(withA ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '128k'] : ['-an']), '-c:v', 'libx264', '-crf', String(cfg.crf), '-preset', cfg.preset, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out);
    return args;
  };
  progress(0.05, `assembling ${used.length} shot(s)`);
  const r = await withLabelFallback(build, async (args) => { await runFfmpeg(args, { signal, durationSec: total, onProgress: (x) => progress(0.05 + x * 0.9, 'assembling') }); return {}; }, !!cfg.watermark);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(ptr, key);
  const pr = summarizeProbe(await ffprobeJson(out, signal));
  Object.assign(res, { duration_actual: round6(pr.duration), watermark: !!r.labels, ...(r.labels_note ? { labels_note: r.labels_note } : {}) });
  project.emit('media.changed', { op: 'assembly', rel });
  return res;
}
