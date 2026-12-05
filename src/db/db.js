import { DatabaseSync } from './sqlite.js';
import { migrate } from './migrations.js';

export class DB {
  constructor(file) {
    this.file = file;
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
    this.stmts = new Map();
    this.depth = 0;
    this.applied = migrate(this);
  }
  stmt(sql) {
    let s = this.stmts.get(sql);
    if (!s) { s = this.raw.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }
  exec(sql) { this.raw.exec(sql); }
  run(sql, ...p) { return this.stmt(sql).run(...p); }
  get(sql, ...p) { return this.stmt(sql).get(...p); }
  all(sql, ...p) { return this.stmt(sql).all(...p); }
  /** Synchronous transaction (nestable via savepoints). */
  tx(fn) {
    const name = `sp${this.depth}`;
    this.raw.exec(this.depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
    this.depth++;
    try {
      const r = fn();
      this.depth--;
      this.raw.exec(this.depth === 0 ? 'COMMIT' : `RELEASE ${name}`);
      return r;
    } catch (e) {
      this.depth--;
      this.raw.exec(this.depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
      throw e;
    }
  }
  close() { try { this.raw.close(); } catch { /* already closed */ } }
}
export const j = (v) => (v === undefined ? null : JSON.stringify(v));
export const unj = (s, d = null) => { if (s == null) return d; try { return JSON.parse(s); } catch { return d; } };
