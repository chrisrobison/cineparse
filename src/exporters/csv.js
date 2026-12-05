import { timecode } from '../util/time.js';
import { shotJson } from '../shotjson.js';

export const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const SHOT_CSV_COLUMNS = ['shot_id', 'source_id', 'index', 'start', 'end', 'duration', 'start_timecode', 'end_timecode', 'start_frame', 'end_frame', 'detection_score', 'transition_in', 'transition_out', 'review_status', 'detector', 'notes', 'tags', 'thumbnail'];

export function buildShotsCsv(project) {
  const sm = new Map(project.sources().map((s) => [s.id, s]));
  const lines = [SHOT_CSV_COLUMNS.join(',')];
  for (const row of project.db.all('SELECT * FROM shots ORDER BY source_id,start')) {
    const s = shotJson(project, row, { frames: true, sources: sm });
    const mid = s.frames.find((f) => f.role === 'middle') ?? s.frames[0];
    lines.push([s.id, s.source_id, s.index, s.start, s.end, s.duration, timecode(s.start), timecode(s.end), s.start_frame, s.end_frame, s.detection_score, s.transition_in, s.transition_out,
      s.review_status, s.detector, s.notes, s.tags.join(';'), mid?.thumb_path ?? ''].map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
