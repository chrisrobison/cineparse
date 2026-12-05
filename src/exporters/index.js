import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { buildProjectJson } from './json.js';
import { buildShotsCsv } from './csv.js';
import { buildOtio } from './otio.js';
import { buildFfmpegExport } from './ffmpeg.js';
import { buildHtmlReport } from './html.js';
import { exportBundle } from './bundle.js';
import { badRequest } from '../util/errors.js';
import { writeDerived } from '../derived.js';
import { SEMANTIC_FORMATS, buildSrt, buildVtt, buildTranscriptJson, buildScenesCsv, buildCatalogJson, buildCatalogCsv } from './semantic.js';

export const FORMATS = ['json', 'csv', 'otio', 'ffmpeg', 'html', 'bundle'];
/** Phase 2 formats (kept in a separate list so Phase 1 `export_formats` is unchanged) */
export { SEMANTIC_FORMATS };

/** Export to <project>/exports (or an explicit `out` path). Returns { format, path, rel, files? }. */
export async function exportProject(project, format, { out, signal, onProgress, source } = {}) {
  if (!FORMATS.includes(format) && !SEMANTIC_FORMATS.includes(format)) throw badRequest(`Unknown export format "${format}". Use: ${[...FORMATS, ...SEMANTIC_FORMATS].join(', ')}`);
  const ex = project.ensureDir('exports');
  const target = (def) => resolve(out || join(ex, def));
  const write = (def, text) => { const p = target(def); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); return p; };
  let path, files;
  switch (format) {
    case 'json': writeDerived(project, {}); path = write('project.json', JSON.stringify(buildProjectJson(project), null, 2)); break;
    case 'srt': path = write('transcript.srt', buildSrt(project, { source })); break;
    case 'vtt': path = write('transcript.vtt', buildVtt(project, { source })); break;
    case 'transcript': path = write('transcript.json', JSON.stringify(buildTranscriptJson(project, { source }), null, 2)); break;
    case 'scenes_csv': path = write('scenes.csv', buildScenesCsv(project)); break;
    case 'catalog_json': path = write('catalog.json', JSON.stringify(buildCatalogJson(project), null, 2)); break;
    case 'catalog_csv': path = write('catalog.csv', buildCatalogCsv(project)); break;
    case 'csv': path = write('shots.csv', buildShotsCsv(project)); break;
    case 'otio': path = write('timeline.otio', JSON.stringify(buildOtio(project), null, 2)); break;
    case 'html': path = write('report.html', buildHtmlReport(project)); break;
    case 'ffmpeg': { const r = buildFfmpegExport(project, target('ffmpeg')); path = r.dir; files = r.files; break; }
    case 'bundle': {
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const r = await exportBundle(project, target(`bundle-${project.slug}-${stamp}`), { signal, onProgress });
      path = r.dir; files = r.sources_copied; break;
    }
  }
  const rel = path.startsWith(project.dir) ? project.rel(path) : null;
  project.recordEvent('export', { format, path: rel ?? path });
  project.emit('export.finished', { format, rel });
  return { format, path, rel, url: rel && format !== 'bundle' && format !== 'ffmpeg' ? `/media/${project.slug}/${rel}` : null, files };
}
