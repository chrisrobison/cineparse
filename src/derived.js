// Derived JSON files, written FROM the SQLite database (the single source of truth). Never read back.
import { mkdirSync } from 'node:fs';
import { buildProjectJson } from './exporters/json.js';
import { shotJson } from './shotjson.js';
import { redactSecrets } from './util/stable.js';

export function writeShotMetadata(project, ids) {
  const sources = new Map(project.sources().map((s) => [s.id, s]));
  for (const id of ids) {
    const row = project.db.get('SELECT * FROM shots WHERE id=?', id);
    if (!row) continue;
    const dir = project.path('shots', id);
    mkdirSync(dir, { recursive: true });
    const sj = shotJson(project, row, { frames: true, sources });
    delete sj.thumbnail_url;
    project.atomicWrite(project.path('shots', id, 'metadata.json'), JSON.stringify(redactSecrets(sj), null, 2));
  }
}
export function writeDerived(project, { shotIds } = {}) {
  project.atomicWrite(project.path('project.json'), JSON.stringify(buildProjectJson(project), null, 2));
  writeShotMetadata(project, shotIds ?? project.db.all('SELECT id FROM shots').map((r) => r.id));
}
