import { mkdirSync, existsSync, appendFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { DB, j, unj } from './db/db.js';
import { SCHEMA_VERSION } from './db/migrations.js';
import { DEFAULT_CONFIG, configFor, validateSettings } from './config.js';
import { deepMerge } from './util/stable.js';
import { StudioError, notFound } from './util/errors.js';
import { globalBus } from './events.js';

export const PROJECT_DIRS = ['sources', 'proxies', 'audio', 'shots', 'scenes', 'assets/characters', 'assets/locations', 'assets/props', 'assets/vehicles',
  'contact-sheets', 'transcripts', 'generated', 'exports', 'logs', 'cache'];
const now = () => new Date().toISOString();

export class Project {
  constructor(dir, { bus = globalBus } = {}) {
    this.dir = resolve(dir);
    this.slug = this.dir.split(sep).pop();
    this.bus = bus;
    this.db = new DB(join(this.dir, 'project.sqlite'));
    if (!this.db.get('SELECT id FROM project')) throw new StudioError(`Not a video-studio project: ${this.dir}`, { code: 'NOT_A_PROJECT' });
    this.derivedDirty = false;
  }
  static create(dir, name, { bus } = {}) {
    if (existsSync(join(dir, 'project.sqlite'))) throw new StudioError(`Project already exists: ${dir}`, { code: 'EXISTS', status: 409 });
    mkdirSync(dir, { recursive: true });
    for (const d of PROJECT_DIRS) mkdirSync(join(dir, d), { recursive: true });
    const db = new DB(join(dir, 'project.sqlite'));
    const t = now();
    db.run('INSERT INTO project(id,name,slug,created_at,updated_at,settings,counters) VALUES (?,?,?,?,?,?,?)', 'project', name, dir.split(sep).pop(), t, t, '{}', '{}');
    db.close();
    return new Project(dir, { bus });
  }
  close() { this.db.close(); }

  path(...p) { return join(this.dir, ...p); }
  rel(abs) { return relative(this.dir, abs).split(sep).join('/'); }
  ensureDir(...p) { const d = this.path(...p); mkdirSync(d, { recursive: true }); return d; }
  /** resolve a project-relative path, refusing escapes */
  safePath(rel) {
    const abs = resolve(this.dir, rel);
    if (abs !== this.dir && !abs.startsWith(this.dir + sep)) throw new StudioError('Path escapes project directory', { code: 'BAD_PATH' });
    return abs;
  }

  // ---- project row / settings
  row() { return this.db.get('SELECT * FROM project'); }
  info() {
    const r = this.row();
    return {
      name: r.name, slug: r.slug, created_at: r.created_at, updated_at: r.updated_at, schema_version: SCHEMA_VERSION,
      sources: this.db.get('SELECT COUNT(*) n FROM sources').n, shots: this.db.get('SELECT COUNT(*) n FROM shots').n,
      duration: this.db.get('SELECT COALESCE(SUM(COALESCE(end_time,duration)),0) d FROM sources').d,
    };
  }
  touch() { this.db.run('UPDATE project SET updated_at=?', now()); }
  settings() { return unj(this.row().settings, {}); }
  /** effective config (defaults + project settings) */
  fullConfig() { const s = this.settings(); const out = {}; for (const k of Object.keys(DEFAULT_CONFIG)) out[k] = configFor(s, k); return out; }
  config(section, overrides) { return configFor(this.settings(), section, overrides); }
  setConfig(patch) {
    validateSettings(patch);
    const merged = deepMerge(this.settings(), patch);
    this.db.run('UPDATE project SET settings=?, updated_at=?', JSON.stringify(merged), now());
    this.emit('config.changed', { config: this.fullConfig() });
    return this.fullConfig();
  }
  /** replace (not merge) the provider selection: { capability: {provider, model}|null }. null/absent = not selected. */
  setSelection(selection) {
    const clean = {};
    for (const [k, v] of Object.entries(selection ?? {})) if (v) clean[k] = v;
    validateSettings({ ai: { selection: clean } });
    const s = this.settings();
    s.ai = { ...(s.ai ?? {}), selection: clean };
    this.db.run('UPDATE project SET settings=?, updated_at=?', JSON.stringify(s), now());
    this.emit('config.changed', { config: this.fullConfig() });
    return clean;
  }
  nextId(kind) {
    return this.db.tx(() => {
      const c = unj(this.row().counters, {});
      c[kind] = (c[kind] || 0) + 1;
      this.db.run('UPDATE project SET counters=?', JSON.stringify(c));
      const pad = kind === 'shot' ? 4 : 3;
      return `${kind === 'source' ? 'video' : kind}_${String(c[kind]).padStart(pad, '0')}`;
    });
  }

  // ---- events / logs
  emit(type, data = {}) { return this.bus.publish(type, this.slug, data); }
  log(level, message, meta, stage) {
    const line = `${now()} ${level.toUpperCase()}${stage ? ' [' + stage + ']' : ''} ${message}${meta ? ' ' + JSON.stringify(meta) : ''}\n`;
    try { appendFileSync(this.path('logs', stage ? `${stage}.log` : 'project.log'), line); } catch { /* logs dir missing is non-fatal */ }
    if (level !== 'debug') this.db.run('INSERT INTO events(ts,level,type,stage,data) VALUES (?,?,?,?,?)', now(), level, 'log', stage ?? null, j({ message, ...meta }));
  }
  recordEvent(type, data, { level = 'info', stage = null, runId = null } = {}) {
    this.db.run('INSERT INTO events(ts,level,type,stage,run_id,data) VALUES (?,?,?,?,?,?)', now(), level, type, stage, runId, j(data));
  }
  events({ limit = 100, sinceId = 0, type } = {}) {
    const rows = type
      ? this.db.all('SELECT * FROM events WHERE id>? AND type=? ORDER BY id DESC LIMIT ?', sinceId, type, limit)
      : this.db.all('SELECT * FROM events WHERE id>? ORDER BY id DESC LIMIT ?', sinceId, limit);
    return rows.map((r) => ({ ...r, data: unj(r.data) })).reverse();
  }

  // ---- sources
  sourceRow(id) { const r = this.db.get('SELECT * FROM sources WHERE id=?', id); if (!r) throw notFound(`Source ${id}`); return r; }
  sources() { return this.db.all('SELECT * FROM sources ORDER BY id'); }
  /** absolute path of the source media (external reference or inside project) */
  sourcePath(s) {
    const row = typeof s === 'string' ? this.sourceRow(s) : s;
    const p = row.rel_path ? this.path(row.rel_path) : row.abs_path;
    if (!existsSync(p)) throw new StudioError(`Source file missing for ${row.id}: ${p}. Re-import it or restore the file.`, { code: 'SOURCE_MISSING', status: 409 });
    return p;
  }
  resolveSourceId(id) {
    if (id) return this.sourceRow(id).id;
    const all = this.sources();
    if (all.length === 1) return all[0].id;
    if (!all.length) throw new StudioError('Project has no sources; import a video first', { code: 'NO_SOURCES' });
    throw new StudioError(`Project has ${all.length} sources; specify one (${all.map((s) => s.id).join(', ')})`, { code: 'AMBIGUOUS_SOURCE' });
  }
  sourceJson(s) {
    return {
      id: s.id, filename: s.filename, path_kind: s.path_kind, path: s.rel_path || s.abs_path, original_path: s.original_path,
      size_bytes: s.size_bytes, hash: s.hash, hash_kind: s.hash_kind, duration: s.duration, end_time: s.end_time, start_time: s.start_time,
      fps_avg: s.fps_avg, fps_r: s.fps_r, is_vfr: s.is_vfr == null ? null : !!s.is_vfr, frame_count: s.frame_count,
      width: s.width, height: s.height, sar: s.sar, dar: s.dar, rotation: s.rotation, video_codec: s.vcodec, audio_codec: s.acodec,
      bit_rate: s.bit_rate, has_audio: s.has_audio == null ? null : !!s.has_audio, probe: unj(s.probe),
      has_proxy: existsSync(this.path('proxies', `${s.id}.mp4`)), created_at: s.created_at,
    };
  }

  // ---- unit cache
  unit(stage, id) { return this.db.get('SELECT * FROM unit_state WHERE stage=? AND unit_id=?', stage, id); }
  setUnit(stage, id, hash, output, status = 'done') {
    this.db.run(`INSERT INTO unit_state(stage,unit_id,input_hash,status,output,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(stage,unit_id) DO UPDATE SET input_hash=excluded.input_hash,status=excluded.status,output=excluded.output,updated_at=excluded.updated_at`,
    stage, id, hash, status, j(output), now());
  }
  clearUnits(stage, ids) {
    if (ids === 'all') this.db.run('DELETE FROM unit_state WHERE stage=?', stage);
    else for (const id of ids) this.db.run('DELETE FROM unit_state WHERE stage=? AND unit_id=?', stage, id);
  }

  // ---- derived files (JSON written FROM the database; never read back as truth)
  atomicWrite(abs, text) { const tmp = abs + '.tmp'; writeFileSync(tmp, text); renameSync(tmp, abs); }
  removePath(rel) { rmSync(this.safePath(rel), { recursive: true, force: true }); }
}
