// Phase 2 exporters: SRT, WebVTT, transcript JSON, scenes CSV, catalog JSON/CSV. Built from the database; never include provider secrets.
import { csvCell } from './csv.js';
import { timecode } from '../util/time.js';
import { listDialogue, listSpeakers } from '../semantic/dialogue.js';
import { listScenes } from '../semantic/scenes.js';
import { assetView } from '../semantic/catalog.js';
import { redactSecrets } from '../util/stable.js';

export const SEMANTIC_FORMATS = ['srt', 'vtt', 'transcript', 'scenes_csv', 'catalog_json', 'catalog_csv'];

const pad = (n, w) => String(n).padStart(w, '0');
export function cueTime(sec, sep) {
  const ms = Math.round(Math.max(0, sec) * 1000);
  return `${pad(Math.floor(ms / 3600000), 2)}:${pad(Math.floor(ms / 60000) % 60, 2)}:${pad(Math.floor(ms / 1000) % 60, 2)}${sep}${pad(ms % 1000, 3)}`;
}
function cues(project, { source, includeNonSpeech = false } = {}) {
  const lines = listDialogue(project, { source, limit: 10000 }).lines.filter((l) => includeNonSpeech || l.kind === 'speech');
  return lines.map((l) => {
    let text = l.text.replace(/\r?\n+/g, '\n').replace(/\n{2,}/g, '\n');
    const who = l.character_name ?? (l.speaker_label && l.speaker_label !== 'unknown' ? l.speaker_label : null);
    return { start: l.start, end: Math.max(l.end, l.start + 0.001), text: who ? `${who}: ${text}` : text };
  });
}
export function buildSrt(project, opts) {
  return cues(project, opts).map((c, i) => `${i + 1}\r\n${cueTime(c.start, ',')} --> ${cueTime(c.end, ',')}\r\n${c.text.replace(/\n/g, '\r\n')}\r\n`).join('\r\n');
}
export function buildVtt(project, opts) {
  const body = cues(project, opts).map((c, i) => `${i + 1}\n${cueTime(c.start, '.')} --> ${cueTime(c.end, '.')}\n${c.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/-->/g, '--&gt;')}\n`).join('\n');
  return `WEBVTT\n\n${body}`;
}
export function buildTranscriptJson(project, opts = {}) {
  const { lines } = listDialogue(project, { source: opts.source, limit: 10000, with_shots: true });
  return { schema: 'video-studio.transcript', schema_version: 1, exported_at: new Date().toISOString(), speakers: listSpeakers(project, opts.source), lines };
}

export const SCENE_CSV_COLUMNS = ['scene_id', 'name', 'summary', 'source_id', 'sequence_id', 'start', 'end', 'duration', 'start_timecode', 'end_timecode', 'shot_count', 'shot_ids', 'locations', 'characters', 'dialogue_lines'];
export function buildScenesCsv(project) {
  const out = [SCENE_CSV_COLUMNS.join(',')];
  for (const s of listScenes(project)) {
    out.push([s.id, s.name, s.summary, s.source_id, s.sequence_id, s.start, s.end, s.duration, s.start_timecode, s.end_timecode, s.shot_count, s.shot_ids.join(';'),
      s.locations.map((l) => l.name).join(';'), s.characters.map((c) => c.name).join(';'), s.dialogue_lines].map(csvCell).join(','));
  }
  return out.join('\r\n') + '\r\n';
}
export function buildCatalogJson(project) {
  const assets = project.db.all('SELECT * FROM catalog_assets ORDER BY type, id').map((a) => assetView(project, a, { detail: true }));
  return redactSecrets({ schema: 'video-studio.catalog', schema_version: 1, exported_at: new Date().toISOString(), assets });
}
export const CATALOG_CSV_COLUMNS = ['asset_id', 'type', 'name', 'status', 'origin', 'description', 'parent_id', 'merged_into', 'shot_count', 'first_appearance', 'last_appearance', 'screen_time', 'shot_ids'];
export function buildCatalogCsv(project) {
  const out = [CATALOG_CSV_COLUMNS.join(',')];
  for (const a of project.db.all('SELECT * FROM catalog_assets ORDER BY type, id')) {
    const d = assetView(project, a, { detail: true });
    const st = d.stats;
    out.push([d.id, d.type, d.name, d.status, d.origin, d.description, d.parent_id, d.merged_into, st.shots, st.first_appearance ? timecode(st.first_appearance.start) : '', st.last_appearance ? timecode(st.last_appearance.end ?? st.last_appearance.start) : '', st.screen_time_seconds, d.links.filter((l) => l.state === 'active').map((l) => l.shot_id).join(';')].map(csvCell).join(','));
  }
  return out.join('\r\n') + '\r\n';
}
