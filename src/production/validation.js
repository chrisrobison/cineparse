// Continuity validation of takes (generated OR imported). Two layers:
//  - deterministic (always available, free): ffprobe duration/resolution/aspect/audio, frozen frames, black frames, flicker, cut inside the take
//  - AI (optional, image_analysis provider): identity, wardrobe, location, framing, camera movement judged from <= validate.sample_frames frames in ONE call per take.
// Every check is { id, kind, status: pass|warn|fail|unknown, score: 0..1|null, basis: observed|inferred, message, evidence:[{t?,frame?,note}], details }.
// Results are stored per (take, cache_key) in take_validations; a user override (accept/reject) never changes the stored checks.
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { j, unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { badRequest, notFound, isAbort } from '../util/errors.js';
import { runFfmpeg } from '../ffmpeg.js';
import { optionalClient } from '../providers/gateway.js';
import { makeCtx } from './prompts.js';
import { shotData, resolveWardrobe, sceneShotIds } from './shotdata.js';
import { audit } from '../semantic/audit.js';
import { sourceAspect } from './profiles.js';

export const VALIDATION_VERSION = 1;
export const STATUSES = ['pass', 'warn', 'fail', 'unknown'];
export const AI_CHECKS = ['identity', 'wardrobe', 'location', 'framing', 'camera_movement'];
export const DETERMINISTIC_CHECKS = ['duration', 'resolution', 'aspect', 'frozen_frames', 'black_frames', 'flicker', 'internal_cut', 'audio'];
const now = () => new Date().toISOString();
const rank = { pass: 0, unknown: 1, warn: 2, fail: 3 };
const worst = (list) => list.reduce((w, c) => (rank[c.status] > rank[w] ? c.status : w), 'pass');
const r3 = (n) => Math.round(n * 1000) / 1000;
const chk = (id, kind, status, message, extra = {}) => ({ id, kind, status, score: extra.score ?? null, basis: extra.basis ?? 'observed', message, evidence: extra.evidence ?? [], details: extra.details ?? null });

// ---------------------------------------------------------------- deterministic
async function scanFreezeBlack(file, cfg, signal) {
  const freezes = [], blacks = [];
  let cur = null;
  await runFfmpeg(['-i', file, '-an', '-vf', `freezedetect=n=${cfg.frozen.max_diff}:d=${cfg.frozen.min_seconds},blackdetect=d=${cfg.black.min_seconds}:pix_th=${(cfg.black.luma / 255).toFixed(3)}`, '-f', 'null', '-'], {
    signal, loglevel: 'info',
    onStderrLine: (l) => {
      let m;
      if ((m = /freeze_start: ([\d.]+)/.exec(l))) cur = { start: Number(m[1]) };
      else if ((m = /freeze_end: ([\d.]+)/.exec(l)) && cur) { cur.end = Number(m[1]); freezes.push(cur); cur = null; }
      else if ((m = /black_start:([\d.]+) black_end:([\d.]+)/.exec(l))) blacks.push({ start: Number(m[1]), end: Number(m[2]) });
    },
  });
  return { freezes, blacks, open: cur };
}
async function scanFrames(file, signal) {
  const frames = [];
  let f = null;
  await runFfmpeg(['-i', file, '-an', '-vf', "select='gte(scene,0)',signalstats,metadata=print:file=-", '-f', 'null', '-'], {
    signal, onStdoutLine: (l) => {
      let m;
      if ((m = /^frame:\d+\s+pts:\S+\s+pts_time:([\d.]+)/.exec(l))) { f = { t: Number(m[1]), scene: 0, yavg: null }; frames.push(f); }
      else if (f && (m = /scene_score=([\d.]+)/.exec(l))) f.scene = Number(m[1]);
      else if (f && (m = /signalstats\.YAVG=([\d.]+)/.exec(l))) f.yavg = Number(m[1]);
    },
  });
  return frames;
}
export async function deterministicChecks(project, take, media, { expected, cfg, signal }) {
  const out = [];
  const isVideo = media.media_type === 'video';
  const file = project.path(media.path);
  // duration
  if (isVideo && expected.duration) {
    const ratio = media.duration / expected.duration;
    const st = ratio < cfg.min_duration_ratio || ratio > cfg.max_duration_ratio ? 'fail' : (ratio < 0.8 || ratio > 1.6 ? 'warn' : 'pass');
    out.push(chk('duration', 'deterministic', st, `take lasts ${r3(media.duration)} s, the original shot ${r3(expected.duration)} s (ratio ${r3(ratio)}); assembly fit mode decides how it is fitted`, { score: st === 'pass' ? 1 : st === 'warn' ? 0.6 : 0.2, details: { take: media.duration, shot: expected.duration, ratio: r3(ratio) } }));
  } else out.push(chk('duration', 'deterministic', 'unknown', isVideo ? 'the shot has no duration to compare with' : 'a still image has no duration'));
  // resolution + aspect
  if (media.width && media.height) {
    const ar = media.width / media.height;
    out.push(chk('resolution', 'deterministic', media.height >= 360 ? 'pass' : 'warn', `${media.width}x${media.height}`, { score: media.height >= 360 ? 1 : 0.5, details: { width: media.width, height: media.height, fps: media.fps } }));
    if (expected.aspect) {
      const diff = Math.abs(ar - expected.aspect) / expected.aspect;
      const st = diff <= cfg.aspect_tolerance ? 'pass' : diff <= 0.25 ? 'warn' : 'fail';
      out.push(chk('aspect', 'deterministic', st, `aspect ${r3(ar)} vs original ${r3(expected.aspect)}${st === 'pass' ? '' : ': the assembly will crop or pad (see assemble.fit and the profile aspect note)'}`, { score: st === 'pass' ? 1 : st === 'warn' ? 0.6 : 0.2, details: { take: r3(ar), original: r3(expected.aspect), diff: r3(diff) } }));
    } else out.push(chk('aspect', 'deterministic', 'unknown', 'the original aspect is unknown'));
  } else { out.push(chk('resolution', 'deterministic', 'unknown', 'no resolution in the media metadata')); out.push(chk('aspect', 'deterministic', 'unknown', 'no resolution in the media metadata')); }
  // image: black check on the single frame is covered by the AI/frame stats; keep video-only scans
  if (!isVideo) {
    for (const id of ['frozen_frames', 'black_frames', 'flicker', 'internal_cut', 'audio']) out.push(chk(id, 'deterministic', 'unknown', 'not applicable to a still image'));
    return out;
  }
  const dur = media.duration || 0;
  const { freezes, blacks, open } = await scanFreezeBlack(file, cfg, signal);
  if (open) freezes.push({ start: open.start, end: dur });
  const frozen = freezes.reduce((n, x) => n + Math.max(0, x.end - x.start), 0);
  const fr = dur ? frozen / dur : 0;
  out.push(chk('frozen_frames', 'deterministic', fr > 0.5 ? 'fail' : freezes.length ? 'warn' : 'pass', freezes.length ? `${freezes.length} frozen span(s), ${r3(frozen)} s (${Math.round(fr * 100)}% of the take)` : 'no frozen frames', { score: r3(1 - Math.min(1, fr * 2)), evidence: freezes.map((x) => ({ t: x.start, note: `frozen ${r3(x.start)}-${r3(x.end)} s` })), details: { spans: freezes } }));
  const black = blacks.reduce((n, x) => n + Math.max(0, x.end - x.start), 0);
  const br = dur ? black / dur : 0;
  out.push(chk('black_frames', 'deterministic', br > 0.5 ? 'fail' : blacks.length ? 'warn' : 'pass', blacks.length ? `${blacks.length} black span(s), ${r3(black)} s` : 'no black frames', { score: r3(1 - Math.min(1, br * 2)), evidence: blacks.map((x) => ({ t: x.start, note: `black ${r3(x.start)}-${r3(x.end)} s` })), details: { spans: blacks } }));
  const frames = await scanFrames(file, signal);
  const cuts = frames.filter((f, i) => i > 0 && f.scene >= cfg.scene_cut.threshold / 100);
  out.push(chk('internal_cut', 'deterministic', cuts.length ? 'warn' : 'pass', cuts.length ? `${cuts.length} hard cut(s) inside the take (a take should be one continuous shot)` : 'no cut inside the take', { score: cuts.length ? 0.4 : 1, evidence: cuts.map((f) => ({ t: f.t, note: `cut (score ${r3(f.scene)})` })) }));
  let jumps = 0; const jt = [];
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1], b = frames[i];
    if (a.yavg == null || b.yavg == null || b.scene >= cfg.scene_cut.threshold / 100) continue;
    if (Math.abs(b.yavg - a.yavg) > cfg.flicker.luma_jump) { jumps++; if (jt.length < 8) jt.push(b.t); }
  }
  const jf = frames.length > 1 ? jumps / (frames.length - 1) : 0;
  out.push(chk('flicker', 'deterministic', jf >= cfg.flicker.fail_fraction ? 'fail' : jf >= cfg.flicker.warn_fraction ? 'warn' : 'pass', jumps ? `${jumps} abrupt brightness change(s) between frames (${Math.round(jf * 100)}% of frames)` : 'no brightness flicker', { score: r3(1 - Math.min(1, jf * 3)), evidence: jt.map((t) => ({ t, note: 'brightness jump' })), details: { jumps, fraction: r3(jf) } }));
  out.push(chk('audio', 'deterministic', media.has_audio ? 'pass' : (expected.dialogue ? 'warn' : 'pass'), media.has_audio ? `audio present (${media.acodec})` : expected.dialogue ? 'the take has no audio but the original shot has speech (use assemble audio mode "original" or "mix")' : 'no audio track (fine: the original episode audio can be used)', { score: media.has_audio || !expected.dialogue ? 1 : 0.5, details: { has_audio: !!media.has_audio, dialogue_in_shot: !!expected.dialogue } }));
  return out;
}

// ---------------------------------------------------------------- expectations (from the original shot data)
export function expectationsFor(project, shotId, ctx = makeCtx(project)) {
  const sd = shotData(ctx, shotId);
  if (!sd) throw notFound(`Shot ${shotId}`);
  const src = project.sourceRow(sd.shot.source_id);
  const dar = sourceAspect(src);
  const dialogue = project.db.get(`SELECT 1 x FROM dialogue WHERE source_id=? AND end>? AND start<? AND kind='speech' LIMIT 1`, sd.shot.source_id, sd.shot.start, sd.shot.end);
  const cast = sd.cast.map((c) => ({ name: c.name, wardrobe: (() => { try { return resolveWardrobe(ctx, shotId, c)?.text ?? null; } catch { return null; } })() }));
  const loc = sd.location.asset?.name ?? sd.location.label?.value ?? null;
  const cam = sd.a?.camera?.movement?.value ?? null;
  const framing = sd.a?.camera?.framing?.value ?? null;
  return { duration: sd.shot.duration, aspect: dar, dialogue: !!dialogue, cast, location: loc, camera_movement: cam && cam !== 'unknown' ? cam : null, framing: framing && framing !== 'unknown' ? framing : null, shot_id: shotId };
}

// ---------------------------------------------------------------- AI layer
const AI_SCHEMA = { name: 'take_validation', schema: { type: 'object', additionalProperties: false, required: ['checks'], properties: { checks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'status', 'score', 'observed'], properties: {
  id: { type: 'string', enum: AI_CHECKS }, status: { type: 'string', enum: ['pass', 'warn', 'fail', 'unknown'] }, score: { type: 'number', minimum: 0, maximum: 1 }, observed: { type: 'string' }, inferred: { type: 'boolean' }, frames: { type: 'array', items: { type: 'integer' } } } } } } } };
/** strict validation of a model answer: throws on anything malformed (the take then gets "unknown" AI checks, never a guessed pass) */
export function parseAiAnswer(json, { wanted, frameCount }) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.checks)) throw new Error('answer has no checks array');
  const seen = new Set(), out = [];
  for (const c of json.checks) {
    if (!c || typeof c !== 'object') throw new Error('check is not an object');
    if (!wanted.includes(c.id)) throw new Error(`unexpected check id "${c.id}"`);
    if (seen.has(c.id)) throw new Error(`duplicate check "${c.id}"`);
    if (!STATUSES.includes(c.status)) throw new Error(`bad status "${c.status}" for ${c.id}`);
    if (typeof c.score !== 'number' || !(c.score >= 0 && c.score <= 1)) throw new Error(`bad score for ${c.id}`);
    if (typeof c.observed !== 'string' || !c.observed.trim()) throw new Error(`missing observation for ${c.id}`);
    const frames = c.frames ?? [];
    if (!Array.isArray(frames) || frames.some((x) => !Number.isInteger(x) || x < 1 || x > frameCount)) throw new Error(`bad frame reference for ${c.id}`);
    if ((c.status === 'pass' || c.status === 'fail') && !frames.length) throw new Error(`${c.id}: a ${c.status} verdict needs evidence frames`);
    seen.add(c.id); out.push({ id: c.id, status: c.status, score: c.score, observed: c.observed.trim().slice(0, 600), inferred: c.inferred === true, frames });
  }
  for (const w of wanted) if (!seen.has(w)) throw new Error(`missing check "${w}"`);
  return out;
}
async function sampleFrames(project, media, n, edge, signal) {
  const dir = project.path('cache', 'validate', hashObject([media.id, n, edge]).slice(0, 10));
  mkdirSync(dir, { recursive: true });
  const dur = media.duration || 0, files = [];
  const times = media.media_type === 'image' || !dur ? [0] : Array.from({ length: n }, (_, i) => r3(dur * (i + 0.5) / n));
  for (let i = 0; i < times.length; i++) {
    const f = join(dir, `f${i + 1}.jpg`);
    await runFfmpeg(['-y', ...(times[i] ? ['-ss', String(times[i])] : []), '-i', project.path(media.path), '-frames:v', '1', '-vf', `scale='min(${edge},iw)':-2`, '-q:v', '4', f], { signal });
    files.push({ file: f, t: times[i] });
  }
  return files;
}
export function aiClientFor(project, opts = {}) { return project.config('validate').ai === 'off' ? null : optionalClient(project, 'image_analysis', { stage: 'validate', ...opts }); }
export function estimateValidation(project, takeIds, { client = aiClientFor(project) } = {}) {
  const cfg = project.config('validate');
  const takes = takeIds.map((id) => takeRow(project, id));
  const frames = takes.reduce((n, t) => n + (t.kind === 'video' ? cfg.sample_frames : 1), 0);
  if (!client) return { ai_available: false, takes: takes.length, calls: 0, images: 0, cost_usd: 0, note: 'no image_analysis provider selected (or validate.ai is off): only deterministic checks run (free)' };
  const inTok = takes.length * (900 + (client.overheadTokens ?? 0)) + frames * 700, outTok = takes.length * cfg.expected_output_tokens;
  return { ai_available: true, provider: client.record.id, model: client.model, subscription: client.subscription, takes: takes.length, calls: takes.length, images: frames, tokens_in: inTok, tokens_out: outTok, cost_usd: client.subscription ? null : client.estimate({ inputTokens: inTok, outputTokens: outTok, images: frames }), note: client.subscription ? 'subscription provider: no USD, counted against call/token caps' : 'cost_usd null = unpriced model' };
}
async function aiChecks(project, take, media, expected, { client, cfg, signal }) {
  const wanted = cfg.ai_checks.filter((c) => AI_CHECKS.includes(c));
  const frames = await sampleFrames(project, media, cfg.sample_frames, cfg.max_image_edge, signal);
  const bits = [`Shot to check: a live-action remake take of an animated shot. Frames are numbered 1..${frames.length} in time order.`,
    `Expected characters: ${expected.cast.length ? expected.cast.map((c) => `${c.name}${c.wardrobe ? ` wearing ${c.wardrobe}` : ''}`).join('; ') : 'none stated'}.`,
    `Expected location: ${expected.location ?? 'not stated'}. Expected framing: ${expected.framing ?? 'not stated'}. Expected camera movement: ${expected.camera_movement ?? 'not stated'}.`,
    `For EACH of these checks return one entry: ${wanted.join(', ')}. status pass|warn|fail|unknown, score 0..1, "observed" = what you actually see (one sentence), "inferred": true if your verdict is a guess, "frames": the frame numbers that are your evidence. Use "unknown" when the frames cannot show it (e.g. camera movement from one frame). A pass or fail needs evidence frames. Do not invent details.`];
  const res = await client.call('analyzeImages', { system: 'You are a strict continuity supervisor. Reply with JSON only.', prompt: bits.join('\n'), images: frames.map((f) => ({ buffer: readFileSync(f.file), mime: 'image/jpeg' })), jsonSchema: AI_SCHEMA, temperature: 0, maxTokens: cfg.expected_output_tokens + 300, signal }, { unit: take.id, images: frames.length, estimate: { inputTokens: 1000 + frames.length * 700, outputTokens: cfg.expected_output_tokens, images: frames.length } });
  const parsed = parseAiAnswer(res.json, { wanted, frameCount: frames.length });
  return { checks: parsed.map((c) => chk(c.id, 'ai', c.status, c.observed, { score: c.score, basis: c.inferred ? 'inferred' : 'observed', evidence: c.frames.map((n) => ({ frame: n, t: frames[n - 1].t, note: `frame ${n}` })) })), model: client.id, call_id: res.call_id };
}

// ---------------------------------------------------------------- per take
const takeRow = (project, id) => { const t = project.db.get('SELECT * FROM takes WHERE id=?', id); if (!t) throw notFound(`Take ${id}`); return t; };
const summarize = (checks) => {
  const scored = checks.filter((c) => c.score != null);
  const status = worst(checks);
  const known = checks.filter((c) => c.status !== 'unknown');
  return { status: known.length ? status : 'unknown', score: scored.length ? r3(scored.reduce((n, c) => n + c.score, 0) / scored.length) : null, counts: Object.fromEntries(STATUSES.map((s) => [s, checks.filter((c) => c.status === s).length])) };
};
function viewRow(r, take) {
  if (!r) return null;
  const checks = unj(r.checks, []);
  const ov = r.override ?? null;
  return { id: r.id, take_id: r.take_id, shot_id: take?.shot_id ?? null, cache_key: r.cache_key, status: r.status, effective_status: ov === 'accept' ? 'accepted' : ov === 'reject' ? 'rejected' : r.status, score: r.score, summary: unj(r.summary, null), checks, versions: unj(r.versions, null), override: ov, override_note: r.override_note, overridden_at: r.overridden_at, created_at: r.created_at };
}
export function latestValidation(project, takeId) {
  const t = takeRow(project, takeId);
  return viewRow(project.db.get('SELECT * FROM take_validations WHERE take_id=? ORDER BY id DESC LIMIT 1', takeId), t);
}
export async function validateTake(project, takeId, { force = false, ai = 'auto', client, signal, ctx = makeCtx(project) } = {}) {
  const take = takeRow(project, takeId);
  if (!take.media_id) throw badRequest(`take ${takeId} has no media attached yet`);
  const media = project.db.get('SELECT * FROM media WHERE id=?', take.media_id);
  const cfg = project.config('validate');
  const expected = expectationsFor(project, take.shot_id, ctx);
  const useAi = ai !== false && ai !== 'off' && cfg.ai !== 'off';
  client = useAi ? (client ?? aiClientFor(project, { signal })) : null;
  const versions = { validation: VALIDATION_VERSION, ai_model: client?.id ?? null };
  const det = { dur: cfg.min_duration_ratio, dur2: cfg.max_duration_ratio, tol: cfg.aspect_tolerance, fz: cfg.frozen, bl: cfg.black, sc: cfg.scene_cut, fl: cfg.flicker };
  const cache_key = hashObject({ media: media.hash, expected, det, v: VALIDATION_VERSION, ai: client ? { m: client.id, c: cfg.ai_checks, n: cfg.sample_frames } : null }).slice(0, 24);
  const hit = project.db.get('SELECT * FROM take_validations WHERE take_id=? AND cache_key=?', takeId, cache_key);
  if (hit && !force) return { ...viewRow(hit, take), cached: true };
  const checks = await deterministicChecks(project, take, media, { expected, cfg, signal });
  let ai_status = client ? 'ok' : (useAi ? 'not_configured' : 'off'), ai_error = null;
  if (client) {
    try { const r = await aiChecks(project, take, media, expected, { client, cfg, signal }); checks.push(...r.checks); versions.ai_call = r.call_id; }
    catch (e) {
      if (isAbort(e)) throw e;
      ai_status = e.code === 'SPEND_CAP' ? 'cap_hit' : e.message?.startsWith('answer') || /check|status|score|frame|observation/.test(e.message ?? '') ? 'invalid_output' : 'error';
      ai_error = e.message;
      for (const id of cfg.ai_checks) checks.push(chk(id, 'ai', 'unknown', `AI check not available: ${ai_error}`, { basis: 'inferred' }));
    }
  } else if (useAi) for (const id of cfg.ai_checks) checks.push(chk(id, 'ai', 'unknown', 'not configured: select an image_analysis provider (ai.selection) to enable AI continuity checks', { basis: 'inferred' }));
  const sum = { ...summarize(checks), ai: ai_status, ai_error, expected };
  const prev = project.db.get('SELECT override, override_note FROM take_validations WHERE take_id=? ORDER BY id DESC LIMIT 1', takeId);
  project.db.run('INSERT OR REPLACE INTO take_validations(take_id, cache_key, status, score, summary, checks, versions, override, override_note, overridden_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', takeId, cache_key, sum.status, sum.score, j(sum), j(checks), j(versions), null, null, null, now());
  void prev;
  const row = project.db.get('SELECT * FROM take_validations WHERE take_id=? AND cache_key=?', takeId, cache_key);
  project.emit('validation.updated', { take_id: takeId, shot_id: take.shot_id, status: row.status, ai: ai_status });
  return { ...viewRow(row, take), cached: false };
}
export function overrideValidation(project, takeId, { override, note } = {}) {
  if (override != null && !['accept', 'reject'].includes(override)) throw badRequest('override must be "accept", "reject" or null');
  const t = takeRow(project, takeId);
  const r = project.db.get('SELECT id FROM take_validations WHERE take_id=? ORDER BY id DESC LIMIT 1', takeId);
  if (!r) throw badRequest(`take ${takeId} has not been validated yet`);
  project.db.run('UPDATE take_validations SET override=?, override_note=?, overridden_at=? WHERE id=?', override ?? null, override ? (note ?? null) : null, override ? now() : null, r.id);
  audit(project, { op: 'validation.override', entity_type: 'take', entity_id: takeId, data: { override, note } });
  project.emit('validation.updated', { take_id: takeId, shot_id: t.shot_id, override });
  return latestValidation(project, takeId);
}

// ---------------------------------------------------------------- shot / scene / cross-take
const rollup = (views) => {
  const eff = views.map((v) => v.effective_status === 'accepted' ? 'pass' : v.effective_status === 'rejected' ? 'fail' : v.status);
  const status = eff.length ? worst(eff.map((s) => ({ status: s }))) : 'unknown';
  const scored = views.filter((v) => v.score != null);
  return { status, takes: views.length, counts: Object.fromEntries(STATUSES.map((s) => [s, eff.filter((x) => x === s).length])), score: scored.length ? r3(scored.reduce((n, v) => n + v.score, 0) / scored.length) : null };
};
const takesOfShot = (project, shotId, { all = false } = {}) => project.db.all(`SELECT * FROM takes WHERE shot_id=? AND media_id IS NOT NULL ${all ? '' : `AND (chosen=1 OR status IN ('generated','approved')) AND status<>'rejected'`} ORDER BY kind, take_no`, shotId);
export async function validateShot(project, shotId, opts = {}) {
  if (!project.db.get('SELECT 1 FROM shots WHERE id=?', shotId)) throw notFound(`Shot ${shotId}`);
  const ctx = opts.ctx ?? makeCtx(project);
  const takes = takesOfShot(project, shotId, { all: opts.all });
  const results = [];
  for (const t of takes) { opts.signal?.throwIfAborted?.(); results.push(await validateTake(project, t.id, { ...opts, ctx })); }
  return { shot_id: shotId, summary: rollup(results), takes: results };
}
export function shotSummary(project, shotId) {
  const views = takesOfShot(project, shotId, { all: true }).map((t) => latestValidation(project, t.id)).filter(Boolean);
  return { shot_id: shotId, summary: rollup(views), takes: views };
}
async function edgeColor(file, last, signal) {
  const buf = [];
  await runFfmpeg([...(last ? ['-sseof', '-0.2'] : []), '-i', file, '-vf', 'scale=1:1:flags=area', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { signal, onStdout: (d) => buf.push(d) });
  const b = Buffer.concat(buf); return b.length >= 3 ? [b[0], b[1], b[2]] : null;
}
/** chosen take of each shot of a scene, in order: format consistency + visual jump between consecutive takes (a jump is expected across a real cut, so it is only a note unless extreme) */
export async function crossTakeChecks(project, shotIds, { signal } = {}) {
  const rows = shotIds.map((id) => project.db.get(`SELECT t.id, t.shot_id, m.* FROM takes t JOIN media m ON m.id=t.media_id WHERE t.shot_id=? AND t.kind='video' AND t.chosen=1`, id)).filter(Boolean);
  const out = [];
  if (rows.length < 2) return { checks: out, compared: rows.length, note: 'fewer than two chosen video takes: nothing to compare' };
  const fmts = new Set(rows.map((r) => `${r.width}x${r.height}@${Math.round(r.fps ?? 0)}`));
  out.push(chk('format_consistency', 'cross', fmts.size === 1 ? 'pass' : 'warn', fmts.size === 1 ? `all ${rows.length} chosen takes are ${[...fmts][0]}` : `chosen takes differ in size/fps: ${[...fmts].join(', ')} (assembly scales them to the output size)`, { score: fmts.size === 1 ? 1 : 0.6, details: { formats: [...fmts] } }));
  const audio = new Set(rows.map((r) => !!r.has_audio));
  out.push(chk('audio_consistency', 'cross', audio.size === 1 ? 'pass' : 'warn', audio.size === 1 ? (rows[0].has_audio ? 'all takes have audio' : 'no take has audio') : 'some takes have audio and some do not (use assemble audio mode "original" or "mix")', { score: audio.size === 1 ? 1 : 0.6 }));
  for (let i = 1; i < rows.length; i++) {
    signal?.throwIfAborted?.();
    const [a, b] = [await edgeColor(project.path(rows[i - 1].path), true, signal), await edgeColor(project.path(rows[i].path), false, signal)];
    if (!a || !b) { out.push(chk('color_jump', 'cross', 'unknown', `${rows[i - 1].shot_id} -> ${rows[i].shot_id}: could not read frames`)); continue; }
    const d = Math.sqrt(a.reduce((n, v, k) => n + (v - b[k]) ** 2, 0)) / 441.7;
    out.push(chk('color_jump', 'cross', d > 0.6 ? 'warn' : 'pass', `${rows[i - 1].shot_id} -> ${rows[i].shot_id}: mean colour jump ${r3(d)} between the last and first frame${d > 0.6 ? ' (large: check the grade/lighting)' : ''}`, { score: r3(1 - Math.min(1, d)), details: { from: rows[i - 1].shot_id, to: rows[i].shot_id, jump: r3(d) } }));
  }
  return { checks: out, compared: rows.length };
}
export async function validateScene(project, sceneId, opts = {}) {
  const ctx = opts.ctx ?? makeCtx(project);
  if (!project.db.get('SELECT 1 FROM scenes WHERE id=?', sceneId)) throw notFound(`Scene ${sceneId}`);
  const ids = sceneShotIds(ctx, sceneId);
  const shots = [];
  for (const id of ids) { opts.signal?.throwIfAborted?.(); shots.push(await validateShot(project, id, { ...opts, ctx })); }
  const cross = await crossTakeChecks(project, ids, opts);
  return { scene_id: sceneId, summary: rollup(shots.flatMap((s) => s.takes)), shots: shots.map((s) => ({ shot_id: s.shot_id, summary: s.summary })), cross, takes: shots.flatMap((s) => s.takes) };
}
export function sceneSummary(project, sceneId) {
  const ids = sceneShotIds(makeCtx(project), sceneId);
  const shots = ids.map((id) => shotSummary(project, id));
  return { scene_id: sceneId, summary: rollup(shots.flatMap((s) => s.takes)), shots: shots.map((s) => ({ shot_id: s.shot_id, summary: s.summary })) };
}
export function listValidations(project, { status } = {}) {
  const rows = project.db.all(`SELECT v.* FROM take_validations v JOIN (SELECT take_id, MAX(id) mid FROM take_validations GROUP BY take_id) l ON l.mid=v.id`);
  const takes = new Map(project.db.all('SELECT id, shot_id FROM takes').map((t) => [t.id, t]));
  return rows.map((r) => viewRow(r, takes.get(r.take_id))).filter((v) => !status || v.status === status || v.effective_status === status);
}
void rmSync;
