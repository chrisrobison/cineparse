// Generated-media management (Phase 3: IMPORT ONLY; Phase 4 generation plugs into the same tables, see GENERATORS below).
// import = copy (never move/modify the original) + sha256 dedupe + ffprobe + thumbnail/poster/proxy + sidecar JSON.
// A take attaches a media file to a shot: status pending -> generated -> approved | rejected, one chosen take per (shot, kind).
import { createReadStream, mkdirSync, copyFileSync, writeFileSync, existsSync, statSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, extname, join, dirname } from 'node:path';
import { ffprobeJson, summarizeProbe, runFfmpeg } from '../ffmpeg.js';
import { j, unj } from '../db/db.js';
import { badRequest, notFound, conflict } from '../util/errors.js';
import { redactSecrets } from '../util/stable.js';
import { audit } from '../semantic/audit.js';
import { requireAsset } from '../semantic/catalog.js';
import { addReference } from './canon.js';

const now = () => new Date().toISOString();
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi']);
export const TAKE_STATUSES = ['pending', 'generated', 'approved', 'rejected'];
const FLOW = { pending: ['generated', 'rejected'], generated: ['approved', 'rejected', 'pending'], approved: ['generated', 'rejected'], rejected: ['generated', 'pending'] };
const ASSET_PROMPT_MEDIA_KIND = { character_reference_image: 'character_ref', character_turnaround_sheet: 'turnaround', location_establishing_image: 'location_ref' };
export const MEDIA_KINDS = ['keyframe', 'video', 'character_ref', 'turnaround', 'location_ref', 'other'];
/** Phase 4 interface (NOT implemented): a generator turns a prompt row (+ reference images) into media files that are then imported like any other file. */
export const GENERATORS = { implemented: true, provider: 'openart', note: 'generation: POST /generate/estimate then /generate/submit (CLI: generate estimate|submit); results land here as takes with generator "openart". Manual import (POST /media/import) is unchanged.' };

export function sha256File(path) {
  return new Promise((resolve, reject) => { const h = createHash('sha256'); createReadStream(path).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject); });
}
const url = (project, rel) => (rel ? `/media/${project.slug}/${rel}` : null);
export function mediaView(project, m) {
  if (!m) return null;
  return { id: m.id, kind: m.kind, media_type: m.media_type, path: m.path, url: url(project, m.path), original_name: m.original_name, size_bytes: m.size_bytes, hash: m.hash, mime: m.mime,
    width: m.width, height: m.height, duration: m.duration, fps: m.fps, vcodec: m.vcodec, acodec: m.acodec, has_audio: !!m.has_audio,
    thumb_url: url(project, m.thumb_path), poster_url: url(project, m.poster_path), proxy_url: url(project, m.proxy_path), asset_id: m.asset_id, prompt_id: m.prompt_id ?? null, prompt_version: m.prompt_version ?? null, sidecar: unj(m.sidecar), created_at: m.created_at };
}
export function takeView(project, t) {
  const m = t.media_id ? project.db.get('SELECT * FROM media WHERE id=?', t.media_id) : null;
  return { id: t.id, shot_id: t.shot_id, take_no: t.take_no, kind: t.kind, status: t.status, chosen: !!t.chosen, rating: t.rating, notes: t.notes, continuity_notes: t.continuity_notes,
    prompt_id: t.prompt_id, prompt_version: t.prompt_version, prompt_text: t.prompt_text, generator: t.generator, model: t.model, seed: t.seed, settings: unj(t.settings), media: mediaView(project, m), created_at: t.created_at, updated_at: t.updated_at };
}
/** resolve a prompt link: { id, version, text } for an existing prompt (active version when none given); throws BAD_REQUEST when it does not exist */
export function resolvePromptRef(project, prompt_id, prompt_version) {
  if (typeof prompt_id !== 'string' || !prompt_id) throw badRequest('prompt_id must be a string');
  if (prompt_version != null && !Number.isInteger(Number(prompt_version))) throw badRequest('prompt_version must be an integer');
  const row = prompt_version != null ? project.db.get('SELECT id, version, text, kind FROM prompts WHERE id=? AND version=?', prompt_id, Number(prompt_version)) : project.db.get('SELECT id, version, text, kind FROM prompts WHERE id=? AND active=1', prompt_id);
  if (!row) throw badRequest(`prompt ${prompt_id}${prompt_version != null ? ` v${prompt_version}` : ''} not found`);
  return row;
}
/** record (or clear, with ref=null) which prompt produced a media file: DB columns + the media sidecar */
export function setMediaPrompt(project, mediaId, ref) {
  const m = project.db.get('SELECT * FROM media WHERE id=?', mediaId);
  if (!m) throw notFound(`Media ${mediaId}`);
  project.db.run('UPDATE media SET prompt_id=?, prompt_version=? WHERE id=?', ref?.id ?? null, ref?.version ?? null, mediaId);
  const sc = unj(m.sidecar);
  if (sc) {
    const next = { ...sc, prompt_id: ref?.id ?? null, prompt_version: ref?.version ?? null, prompt_text: ref?.text ?? null };
    project.db.run('UPDATE media SET sidecar=? WHERE id=?', j(next), mediaId);
    try { writeFileSync(project.path(dirname(m.path), 'sidecar.json'), JSON.stringify(next, null, 2)); } catch { /* best effort */ }
  }
}
export function updateMedia(project, id, { prompt_id, prompt_version } = {}) {
  if (!project.db.get('SELECT 1 FROM media WHERE id=?', id)) throw notFound(`Media ${id}`);
  if (prompt_id === undefined) throw badRequest('nothing to update (prompt_id, prompt_version)');
  setMediaPrompt(project, id, prompt_id ? resolvePromptRef(project, prompt_id, prompt_version) : null);
  changed(project, 'media.update', { media_id: id });
  return getMedia(project, id);
}
const takeRow = (project, id) => { const t = project.db.get('SELECT * FROM takes WHERE id=?', id); if (!t) throw notFound(`Take ${id}`); return t; };
const changed = (project, op, extra = {}) => project.emit('media.changed', { op, ...extra });

async function makeDerivatives(project, m, cfg, dir, signal) {
  const out = {};
  const src = project.path(m.path);
  const thumb = `${dir}/thumb.jpg`;
  const seekArgs = m.media_type === 'video' ? ['-ss', String(Math.max(0, Math.min((m.duration ?? 0) / 2, (m.duration ?? 0) - 0.05)))] : [];
  await runFfmpeg(['-y', ...seekArgs, '-i', src, '-frames:v', '1', '-vf', `scale='min(${cfg.thumb_width},iw)':-2`, '-q:v', '4', project.path(thumb)], { signal });
  out.thumb_path = thumb;
  if (m.media_type === 'video') {
    const poster = `${dir}/poster.jpg`;
    await runFfmpeg(['-y', ...seekArgs, '-i', src, '-frames:v', '1', '-vf', `scale='min(1280,iw)':-2`, '-q:v', '3', project.path(poster)], { signal });
    out.poster_path = poster;
    const probe = unj(m.probe)?.video ?? {};
    const need = cfg.proxy === 'always' || (cfg.proxy === 'auto' && ((m.height ?? 0) > cfg.proxy_height * 1.5 || !['h264'].includes(m.vcodec) || (probe.pix_fmt && probe.pix_fmt !== 'yuv420p')));
    if (need && cfg.proxy !== 'never') {
      const proxy = `${dir}/proxy.mp4`;
      const args = ['-y', '-i', src, '-vf', `scale=-2:'min(${cfg.proxy_height},ih)'`, '-c:v', 'libx264', '-crf', String(cfg.crf), '-preset', cfg.preset, '-pix_fmt', 'yuv420p', ...(m.has_audio ? ['-c:a', 'aac', '-b:a', '96k'] : ['-an']), '-movflags', '+faststart', project.path(proxy)];
      await runFfmpeg(args, { signal });
      out.proxy_path = proxy;
    }
  }
  return out;
}

/**
 * Import a file as generated media. Options: { path, kind, shot_id, asset_id, role, generator, model, seed, settings, prompt_id, prompt_version, prompt_text, notes, rating, status, sidecar, as_reference }.
 * Duplicate content (same sha256) is not copied again: the existing media is returned (duplicate: true) and, with shot_id, attached as a new take unless already attached to that shot.
 */
export async function importMedia(project, o = {}, { signal } = {}) {
  const cfg = project.config('media');
  if (!o.path || typeof o.path !== 'string') throw badRequest('path required');
  if (!existsSync(o.path) || !statSync(o.path).isFile()) throw badRequest(`not a file: ${o.path}`);
  const ext = extname(o.path).toLowerCase();
  if (!IMAGE_EXT.has(ext) && !VIDEO_EXT.has(ext)) throw badRequest(`unsupported file type "${ext}" (images: ${[...IMAGE_EXT].join(' ')}; video: ${[...VIDEO_EXT].join(' ')})`);
  if (o.kind && !MEDIA_KINDS.includes(o.kind)) throw badRequest(`kind must be one of ${MEDIA_KINDS.join(', ')}`);
  if (o.shot_id && !project.db.get('SELECT 1 FROM shots WHERE id=?', o.shot_id)) throw notFound(`Shot ${o.shot_id}`);
  if (o.asset_id) o.asset_id = requireAsset(project, o.asset_id).id;
  for (const k of ['generator', 'model', 'seed', 'notes', 'prompt_id', 'prompt_text']) if (o[k] != null && typeof o[k] !== 'string' && typeof o[k] !== 'number') throw badRequest(`${k} must be a string`);
  if (o.rating != null && !(Number.isInteger(o.rating) && o.rating >= 1 && o.rating <= 5)) throw badRequest('rating must be an integer 1-5');
  const pref = o.prompt_id ? resolvePromptRef(project, o.prompt_id, o.prompt_version) : null;
  if (pref) { o.prompt_version = pref.version; o.prompt_text ??= pref.text; }
  // an asset reference made from a reference prompt is filed under the matching media kind
  if (pref && o.asset_id && !o.shot_id && !o.kind && ASSET_PROMPT_MEDIA_KIND[pref.kind] && IMAGE_EXT.has(ext)) o.kind = ASSET_PROMPT_MEDIA_KIND[pref.kind];
  const hash = await sha256File(o.path);
  let m = project.db.get('SELECT * FROM media WHERE hash=?', hash);
  let duplicate = !!m;
  if (!m) {
    const probe = summarizeProbe(await ffprobeJson(o.path, signal));
    const isVideo = VIDEO_EXT.has(ext);
    const id = project.nextId('media');
    const dir = `generated/${id}`;
    mkdirSync(project.path(dir), { recursive: true });
    const name = `${basename(o.path, ext).replace(/[^\w.-]+/g, '_')}${ext}`;
    const rel = `${dir}/${name}`;
    copyFileSync(o.path, project.path(rel));
    const v = probe.video;
    const row = { id, kind: o.kind ?? (isVideo ? 'video' : 'keyframe'), media_type: isVideo ? 'video' : 'image', path: rel, original_name: basename(o.path), original_path: o.path, size_bytes: statSync(o.path).size, hash,
      mime: isVideo ? `video/${ext.slice(1)}` : `image/${ext.slice(1).replace('jpg', 'jpeg')}`, width: v.display_width, height: v.display_height, duration: isVideo ? probe.duration : null, fps: isVideo ? v.avg_frame_rate : null,
      vcodec: v.codec, acodec: probe.audio[0]?.codec ?? null, has_audio: probe.audio.length ? 1 : 0, probe: j(probe), asset_id: o.asset_id ?? null, prompt_id: pref?.id ?? null, prompt_version: pref?.version ?? null };
    if (isVideo && !(row.duration > 0)) throw badRequest('video has no readable duration');
    const der = await makeDerivatives(project, { ...row, probe: row.probe }, cfg, dir, signal);
    const sidecar = redactSecrets({ schema: 'video-studio.media', schema_version: 1, imported_at: now(), original_name: row.original_name, hash, kind: row.kind, media_type: row.media_type, width: row.width, height: row.height, duration: row.duration, fps: row.fps,
      generator: o.generator ?? null, model: o.model ?? null, seed: o.seed ?? null, settings: o.settings ?? null, prompt_id: o.prompt_id ?? null, prompt_version: o.prompt_version ?? null, prompt_text: o.prompt_text ?? null, extra: o.sidecar ?? null });
    writeFileSync(project.path(dir, 'sidecar.json'), JSON.stringify(sidecar, null, 2));
    project.db.run(`INSERT INTO media(id,kind,media_type,path,original_name,original_path,size_bytes,hash,mime,width,height,duration,fps,vcodec,acodec,has_audio,probe,thumb_path,poster_path,proxy_path,sidecar,asset_id,prompt_id,prompt_version,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      row.id, row.kind, row.media_type, row.path, row.original_name, row.original_path, row.size_bytes, hash, row.mime, row.width, row.height, row.duration, row.fps, row.vcodec, row.acodec, row.has_audio, row.probe, der.thumb_path ?? null, der.poster_path ?? null, der.proxy_path ?? null, j(sidecar), row.asset_id, row.prompt_id, row.prompt_version, now());
    m = project.db.get('SELECT * FROM media WHERE id=?', id);
  }
  // re-importing known content with a prompt link records the link on the existing media (the latest explicit link wins)
  if (duplicate && pref && (m.prompt_id !== pref.id || m.prompt_version !== pref.version)) { setMediaPrompt(project, m.id, pref); m = project.db.get('SELECT * FROM media WHERE id=?', m.id); }
  const res = { media: mediaView(project, m), duplicate, take: null, reference: null };
  if (o.shot_id) {
    const kind = m.media_type === 'video' ? 'video' : 'keyframe';
    const exist = project.db.get('SELECT * FROM takes WHERE shot_id=? AND media_id=?', o.shot_id, m.id);
    if (exist) res.take = takeView(project, exist);
    else res.take = createTake(project, o.shot_id, { kind, media_id: m.id, status: o.status ?? 'generated', rating: o.rating, notes: o.notes, prompt_id: o.prompt_id, prompt_version: o.prompt_version, prompt_text: o.prompt_text, generator: o.generator, model: o.model, seed: o.seed, settings: o.settings });
  }
  if (o.asset_id && !o.shot_id) {
    project.db.run('UPDATE media SET asset_id=? WHERE id=?', o.asset_id, m.id);
    if (o.as_reference !== false && m.media_type === 'image') res.reference = addReference(project, o.asset_id, { media_id: m.id, role: o.role ?? 'reference', primary: o.primary });
  }
  audit(project, { op: 'media.import', entity_type: 'media', entity_id: m.id, data: { duplicate, shot_id: o.shot_id ?? null, asset_id: o.asset_id ?? null } });
  changed(project, 'import', { media_id: m.id, shot_id: o.shot_id ?? null, duplicate });
  return res;
}

// ---------------------------------------------------------------- takes
export function createTake(project, shotId, { kind, media_id = null, status = 'pending', rating, notes, continuity_notes, prompt_id, prompt_version, prompt_text, generator, model, seed, settings } = {}) {
  if (!project.db.get('SELECT 1 FROM shots WHERE id=?', shotId)) throw notFound(`Shot ${shotId}`);
  if (!['keyframe', 'video'].includes(kind)) throw badRequest('kind must be keyframe or video');
  if (!TAKE_STATUSES.includes(status)) throw badRequest(`status must be one of ${TAKE_STATUSES.join(', ')}`);
  if (media_id) { const m = project.db.get('SELECT media_type FROM media WHERE id=?', media_id); if (!m) throw notFound(`Media ${media_id}`); if ((kind === 'video') !== (m.media_type === 'video')) throw badRequest(`a ${kind} take needs ${kind === 'video' ? 'video' : 'image'} media`); }
  if (status !== 'pending' && !media_id) throw badRequest('only a pending take can have no media');
  const id = project.nextId('take');
  const no = (project.db.get('SELECT MAX(take_no) n FROM takes WHERE shot_id=? AND kind=?', shotId, kind).n ?? 0) + 1;
  if (prompt_id && prompt_version == null) prompt_version = project.db.get('SELECT version FROM prompts WHERE id=? AND active=1', prompt_id)?.version ?? null;
  if (prompt_id && prompt_text == null) prompt_text = project.db.get('SELECT text FROM prompts WHERE id=? AND version=?', prompt_id, prompt_version)?.text ?? null;
  project.db.run(`INSERT INTO takes(id,shot_id,media_id,take_no,kind,status,chosen,rating,notes,continuity_notes,prompt_id,prompt_version,generator,model,seed,settings,prompt_text,created_at,updated_at) VALUES (?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, shotId, media_id, no, kind, status, rating ?? null, notes ?? null, continuity_notes ?? null, prompt_id ?? null, prompt_version ?? null, generator ?? null, model ?? null, seed != null ? String(seed) : null, j(settings ?? null), prompt_text ?? null, now(), now());
  writeSidecarForTake(project, id);
  changed(project, 'take.create', { take_id: id, shot_id: shotId });
  return takeView(project, takeRow(project, id));
}
export function attachMedia(project, takeId, mediaId) {
  const t = takeRow(project, takeId);
  const m = project.db.get('SELECT * FROM media WHERE id=?', mediaId);
  if (!m) throw notFound(`Media ${mediaId}`);
  if ((t.kind === 'video') !== (m.media_type === 'video')) throw badRequest(`a ${t.kind} take needs ${t.kind === 'video' ? 'video' : 'image'} media`);
  project.db.run(`UPDATE takes SET media_id=?, status=CASE WHEN status='pending' THEN 'generated' ELSE status END, updated_at=? WHERE id=?`, mediaId, now(), takeId);
  writeSidecarForTake(project, takeId);
  changed(project, 'take.attach', { take_id: takeId, media_id: mediaId });
  return takeView(project, takeRow(project, takeId));
}
export function listTakes(project, { shot_id, kind, status, chosen } = {}) {
  const w = [], a = [];
  if (shot_id) { w.push('shot_id=?'); a.push(shot_id); }
  if (kind) { w.push('kind=?'); a.push(kind); }
  if (status) { w.push('status=?'); a.push(status); }
  if (chosen != null) { w.push('chosen=?'); a.push(String(chosen) === 'true' || chosen === 1 || chosen === true ? 1 : 0); }
  return project.db.all(`SELECT * FROM takes ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY shot_id, kind, take_no`, ...a).map((t) => takeView(project, t));
}
export const getTake = (project, id) => takeView(project, takeRow(project, id));
export function setTakeStatus(project, id, status) {
  const t = takeRow(project, id);
  if (!TAKE_STATUSES.includes(status)) throw badRequest(`status must be one of ${TAKE_STATUSES.join(', ')}`);
  if (status === t.status) return takeView(project, t);
  if (!FLOW[t.status].includes(status)) throw conflict(`a ${t.status} take cannot become ${status} (allowed: ${FLOW[t.status].join(', ')})`);
  if (status !== 'pending' && !t.media_id) throw conflict('this take has no media yet');
  project.db.run('UPDATE takes SET status=?, chosen=CASE WHEN ? IN (\'rejected\',\'pending\') THEN 0 ELSE chosen END, updated_at=? WHERE id=?', status, status, now(), id);
  writeSidecarForTake(project, id);
  changed(project, 'take.status', { take_id: id, status, shot_id: t.shot_id });
  return getTake(project, id);
}
/** choose a take: the only chosen take of its (shot, kind); it becomes approved. Rejected takes cannot be chosen. */
export function chooseTake(project, id) {
  const t = takeRow(project, id);
  if (t.status === 'rejected') throw conflict('a rejected take cannot be chosen; un-reject it first (status generated)');
  if (!t.media_id) throw conflict('this take has no media yet');
  project.db.tx(() => {
    project.db.run('UPDATE takes SET chosen=0, updated_at=? WHERE shot_id=? AND kind=? AND chosen=1 AND id<>?', now(), t.shot_id, t.kind, id);
    project.db.run(`UPDATE takes SET chosen=1, status='approved', updated_at=? WHERE id=?`, now(), id);
  });
  for (const o of project.db.all('SELECT id FROM takes WHERE shot_id=? AND kind=?', t.shot_id, t.kind)) writeSidecarForTake(project, o.id);
  audit(project, { op: 'take.choose', entity_type: 'take', entity_id: id, data: { shot_id: t.shot_id } });
  changed(project, 'take.choose', { take_id: id, shot_id: t.shot_id });
  return getTake(project, id);
}
export function unchooseTake(project, id) { const t = takeRow(project, id); project.db.run('UPDATE takes SET chosen=0, updated_at=? WHERE id=?', now(), id); writeSidecarForTake(project, id); changed(project, 'take.choose', { take_id: id, shot_id: t.shot_id }); return getTake(project, id); }
export function rejectTake(project, id, { note } = {}) {
  takeRow(project, id);
  if (note) updateTake(project, id, { notes: note });
  return setTakeStatus(project, id, 'rejected');
}
export function updateTake(project, id, { rating, notes, continuity_notes, generator, model, seed, prompt_id, prompt_version } = {}) {
  const t = takeRow(project, id);
  if (rating !== undefined && rating !== null && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) throw badRequest('rating must be an integer 1-5 (or null to clear)');
  for (const [k, v] of [['notes', notes], ['continuity_notes', continuity_notes], ['generator', generator], ['model', model]]) if (v !== undefined && v !== null && typeof v !== 'string') throw badRequest(`${k} must be a string`);
  if (seed !== undefined && seed !== null && typeof seed !== 'string' && typeof seed !== 'number') throw badRequest('seed must be a string or number');
  const sets = [], a = [];
  if (rating !== undefined) { sets.push('rating=?'); a.push(rating); }
  if (notes !== undefined) { sets.push('notes=?'); a.push(notes); }
  if (continuity_notes !== undefined) { sets.push('continuity_notes=?'); a.push(continuity_notes); }
  // generation metadata can be corrected after import
  if (generator !== undefined) { sets.push('generator=?'); a.push(generator || null); }
  if (model !== undefined) { sets.push('model=?'); a.push(model || null); }
  if (seed !== undefined) { sets.push('seed=?'); a.push(seed === null || seed === '' ? null : String(seed)); }
  if (prompt_id !== undefined) {
    if (!prompt_id) { sets.push('prompt_id=?', 'prompt_version=?', 'prompt_text=?'); a.push(null, null, null); } else {
      const row = resolvePromptRef(project, prompt_id, prompt_version);
      sets.push('prompt_id=?', 'prompt_version=?', 'prompt_text=?'); a.push(prompt_id, row.version, row.text);
    }
  } else if (prompt_version !== undefined) throw badRequest('prompt_version needs prompt_id');
  void t;
  if (!sets.length) throw badRequest('nothing to update (rating, notes, continuity_notes, generator, model, seed, prompt_id, prompt_version)');
  project.db.run(`UPDATE takes SET ${sets.join(',')}, updated_at=? WHERE id=?`, ...a, now(), id);
  writeSidecarForTake(project, id);
  changed(project, 'take.update', { take_id: id });
  return getTake(project, id);
}
export function deleteTake(project, id) {
  const t = takeRow(project, id);
  project.db.run('DELETE FROM takes WHERE id=?', id);
  changed(project, 'take.delete', { take_id: id, shot_id: t.shot_id });
  return { deleted: id };
}
/** the take file's sidecar (generated/<media>/take_<id>.json) mirrors the DB record so the folder is self-describing */
function writeSidecarForTake(project, id) {
  const t = project.db.get('SELECT * FROM takes WHERE id=?', id);
  const m = t?.media_id ? project.db.get('SELECT path FROM media WHERE id=?', t.media_id) : null;
  if (!m) return;
  const v = takeView(project, t);
  const data = redactSecrets({ schema: 'video-studio.take', schema_version: 1, take_id: v.id, shot_id: v.shot_id, kind: v.kind, take_no: v.take_no, status: v.status, chosen: v.chosen, rating: v.rating, notes: v.notes, continuity_notes: v.continuity_notes,
    prompt_id: v.prompt_id, prompt_version: v.prompt_version, prompt_text: v.prompt_text, generator: v.generator, model: v.model, seed: v.seed, settings: v.settings, media_hash: v.media?.hash, updated_at: v.updated_at });
  try { writeFileSync(join(dirname(project.path(m.path)), `${id}.json`), JSON.stringify(data, null, 2)); } catch { /* sidecars are best effort */ }
}
export function listMedia(project, { kind, media_type, asset_id, shot_id, asset, shot, limit = 500, offset = 0 } = {}) {
  asset_id ||= asset; shot_id ||= shot; // the HTTP API documents ?asset= and ?shot=
  limit = Number(limit) || 500; offset = Number(offset) || 0;
  const w = [], a = [];
  if (kind) { w.push('m.kind=?'); a.push(kind); }
  if (media_type) { w.push('m.media_type=?'); a.push(media_type); }
  if (asset_id) { w.push('m.asset_id=?'); a.push(asset_id); }
  if (shot_id) { w.push('m.id IN (SELECT media_id FROM takes WHERE shot_id=?)'); a.push(shot_id); }
  const rows = project.db.all(`SELECT m.* FROM media m ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY m.created_at, m.id`, ...a);
  return { total: rows.length, media: rows.slice(offset, offset + Math.min(limit, 2000)).map((m) => mediaView(project, m)) };
}
export const getMedia = (project, id) => { const m = project.db.get('SELECT * FROM media WHERE id=?', id); if (!m) throw notFound(`Media ${id}`); return { ...mediaView(project, m), takes: project.db.all('SELECT * FROM takes WHERE media_id=?', id).map((t) => takeView(project, t)) }; };
/** the take set of a shot with the chosen take per kind (the storyboard / compare / assemble source of truth) */
export function shotTakes(project, shotId) {
  if (!project.db.get('SELECT 1 FROM shots WHERE id=?', shotId)) throw notFound(`Shot ${shotId}`);
  const takes = listTakes(project, { shot_id: shotId });
  return { shot_id: shotId, takes, chosen: { keyframe: takes.find((t) => t.kind === 'keyframe' && t.chosen) ?? null, video: takes.find((t) => t.kind === 'video' && t.chosen) ?? null } };
}
export function mediaManifest(project) {
  const media = project.db.all('SELECT * FROM media ORDER BY id').map((m) => mediaView(project, m));
  const takes = project.db.all('SELECT * FROM takes ORDER BY shot_id, kind, take_no').map((t) => { const v = takeView(project, t); return { ...v, media: v.media ? { id: v.media.id, hash: v.media.hash, path: v.media.path } : null }; });
  return { schema: 'video-studio.media-manifest', schema_version: 1, exported_at: now(), media: media.map(({ url, thumb_url, poster_url, proxy_url, ...r }) => r), takes };
}
export const _readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
