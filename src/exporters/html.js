import { shotJson } from '../shotjson.js';
import { timecode } from '../util/time.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Report written to <project>/exports/report.html; image links are relative (../shots/...) so the project dir stays portable. */
export function buildHtmlReport(project) {
  const info = project.row();
  const sources = project.sources();
  const sm = new Map(sources.map((s) => [s.id, s]));
  const secs = sources.map((src) => {
    const rows = project.db.all('SELECT * FROM shots WHERE source_id=? ORDER BY start', src.id).map((r) => shotJson(project, r, { frames: true, sources: sm }));
    const body = rows.map((s) => {
      const imgs = s.frames.map((f) => `<a href="../${esc(f.path)}"><img loading="lazy" src="../${esc(f.thumb_path)}" title="${esc(f.role)} @ ${timecode(f.time)}${f.redundant ? ' (redundant)' : ''}"></a>`).join('');
      return `<tr><td><b>${s.id}</b><br><small>#${s.index}</small></td><td>${timecode(s.start)}<br>${timecode(s.end)}</td><td>${s.duration.toFixed(3)}s</td><td>${esc(s.transition_in)} / ${esc(s.transition_out)}</td>
<td>${s.detection_score == null ? '' : s.detection_score.toFixed(2)}</td><td>${esc(s.review_status)}</td><td class="f">${imgs}</td><td>${esc(s.notes)}</td></tr>`;
    }).join('\n');
    const sheets = project.db.all(`SELECT path, meta FROM assets WHERE kind='contact_sheet' ORDER BY id`).filter((a) => JSON.parse(a.meta || '{}').source_id === src.id && JSON.parse(a.meta).kind === 'overall' && a.path.endsWith('.jpg'))
      .map((a) => `<a href="../${esc(a.path)}"><img class="sheet" src="../${esc(a.path)}"></a>`).join('');
    return `<h2>${esc(src.id)} - ${esc(src.filename)}</h2>
<p>${src.width}x${src.height} &middot; ${src.fps_avg ? src.fps_avg.toFixed(3) : '?'} fps${src.is_vfr ? ' (VFR)' : ''} &middot; ${timecode(src.end_time ?? src.duration)} &middot; ${esc(src.vcodec)}/${esc(src.acodec || 'no audio')} &middot; ${rows.length} shots &middot; ${esc(src.hash_kind)} ${src.hash.slice(0, 16)}...</p>
<div>${sheets}</div>
<table><thead><tr><th>Shot</th><th>Start / End</th><th>Dur</th><th>In / Out</th><th>Score</th><th>Review</th><th>Frames</th><th>Notes</th></tr></thead><tbody>${body}</tbody></table>`;
  }).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(info.name)} - production report</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;background:#fafafa;color:#222}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:4px 8px;vertical-align:top;text-align:left}
.f img{height:64px;margin-right:4px}.sheet{max-width:100%;margin:6px 0}small{color:#777}</style></head><body>
<h1>${esc(info.name)}</h1><p>Generated ${new Date().toISOString()} &middot; ${sources.length} source(s)</p>
${secs}</body></html>`;
}
