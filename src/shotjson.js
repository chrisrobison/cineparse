import { unj } from './db/db.js';
import { timecode, round6 } from './util/time.js';

export function frameJson(project, f) {
  return {
    id: f.id, idx: f.idx, role: f.role, time: f.time, target_time: f.target_time,
    path: f.path, url: `/media/${project.slug}/${f.path}`, thumb_path: f.thumb_path, thumb_url: `/media/${project.slug}/${f.thumb_path}`,
    width: f.width, height: f.height, thumb_width: f.thumb_width, thumb_height: f.thumb_height,
    luma: f.luma, dhash: f.dhash, ahash: f.ahash, redundant: !!f.redundant, duplicate_of: f.duplicate_of, flags: unj(f.flags, []),
  };
}

export function framesOf(project, shotId) { return project.db.all('SELECT * FROM shot_frames WHERE shot_id=? ORDER BY idx', shotId); }

/** Canonical shot representation, shared by API, exports and metadata.json. `sources` = Map(id -> row) for fps lookups. */
export function shotJson(project, s, { frames = true, sources } = {}) {
  const src = sources?.get(s.source_id) ?? project.sourceRow(s.source_id);
  const fps = src.fps_avg || null;
  const fr = frames ? framesOf(project, s.id) : null;
  const mid = fr?.find((f) => f.role === 'middle') ?? fr?.[Math.floor((fr?.length ?? 0) / 2)];
  return {
    id: s.id, source_id: s.source_id, index: s.idx,
    start: round6(s.start), end: round6(s.end), duration: round6(s.duration),
    start_timecode: timecode(s.start), end_timecode: timecode(s.end),
    start_frame: fps ? Math.round(s.start * fps) : null, end_frame: fps ? Math.round(s.end * fps) : null,
    detection_score: s.detection_score, transition_in: s.transition_in, transition_out: s.transition_out,
    review_status: s.review_status, detector: s.detector, raw_scores: unj(s.raw_scores), params: unj(s.params),
    notes: s.notes ?? '', tags: unj(s.tags, []), revision: s.revision,
    thumbnail_url: mid ? `/media/${project.slug}/${mid.thumb_path}` : null,
    frames: fr ? fr.map((f) => frameJson(project, f)) : undefined,
    created_at: s.created_at, updated_at: s.updated_at,
  };
}
