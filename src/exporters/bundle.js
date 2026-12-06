// Portable bundle: a self-contained project directory (media + derived data + SQLite) that opens anywhere.
import { cp, mkdir, copyFile, readdir, rm } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { DB } from '../db/db.js';
import { buildProjectJson } from './json.js';
import { StudioError } from '../util/errors.js';

const COPY_DIRS = ['proxies', 'audio', 'shots', 'scenes', 'assets', 'contact-sheets', 'transcripts'];

export async function exportBundle(project, outDir, { includeSources = true, includeGenerated = true, signal, onProgress } = {}) {
  const dirs = includeGenerated ? [...COPY_DIRS, 'generated'] : COPY_DIRS;
  if (existsSync(outDir) && (await readdir(outDir)).length) throw new StudioError(`Bundle directory is not empty: ${outDir}`, { code: 'EXISTS', status: 409 });
  await mkdir(outDir, { recursive: true });
  for (const d of ['sources', 'cache', 'logs', 'exports']) await mkdir(join(outDir, d), { recursive: true });
  project.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const dbFile = join(outDir, 'project.sqlite');
  project.db.exec(`VACUUM INTO '${dbFile.replace(/'/g, "''")}'`);
  const steps = dirs.length + 2 + project.sources().length;
  let n = 0;
  const tick = () => onProgress?.(++n / steps);
  for (const d of dirs) { if (existsSync(project.path(d))) await cp(project.path(d), join(outDir, d), { recursive: true, dereference: true }); tick(); }
  for (const f of await readdir(project.path('cache')).catch(() => [])) if (f.startsWith('pts_')) await copyFile(project.path('cache', f), join(outDir, 'cache', f));
  tick();
  const copied = [];
  const db = new DB(dbFile);
  try {
    for (const s of project.sources()) {
      signal?.throwIfAborted?.();
      if (!includeSources) { tick(); continue; }
      const src = project.sourcePath(s);
      let name = s.rel_path ? basename(s.rel_path) : s.filename;
      const base = basename(name, extname(name));
      for (let i = 2; existsSync(join(outDir, 'sources', name)); i++) name = `${base}-${i}${extname(s.filename)}`;
      await copyFile(src, join(outDir, 'sources', name));
      db.run(`UPDATE sources SET path_kind='copied', rel_path=?, abs_path=NULL, original_path=NULL WHERE id=?`, `sources/${name}`, s.id);
      copied.push(name); tick();
    }
    db.run(`UPDATE project SET settings=settings`);
  } finally { db.close(); }
  // project.json for the bundle reflects the rewritten paths
  const { Project } = await import('../project.js');
  const b = new Project(outDir);
  try { writeFileSync(join(outDir, 'project.json'), JSON.stringify(buildProjectJson(b, { portable: false }), null, 2)); } finally { b.close(); }
  await rm(join(outDir, 'project.sqlite-wal'), { force: true });
  await rm(join(outDir, 'project.sqlite-shm'), { force: true });
  return { dir: outDir, sources_copied: copied, generated_included: includeGenerated };
}
