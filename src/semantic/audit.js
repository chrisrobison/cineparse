import { j, unj } from '../db/db.js';
const now = () => new Date().toISOString();
/** every semantic change (manual or system) is recorded here; never read back as truth */
export function audit(project, { actor = 'user', op, entity_type, entity_id = null, data = null }) {
  project.db.run('INSERT INTO audit_log(ts,actor,op,entity_type,entity_id,data) VALUES (?,?,?,?,?,?)', now(), actor, op, entity_type, entity_id, j(data));
}
export function auditLog(project, { entity_type, entity_id, limit = 100, before } = {}) {
  const w = [], p = [];
  if (entity_type) { w.push('entity_type=?'); p.push(entity_type); }
  if (entity_id) { w.push('entity_id=?'); p.push(entity_id); }
  if (before) { w.push('id<?'); p.push(Number(before)); }
  return project.db.all(`SELECT * FROM audit_log ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...p, Math.min(Number(limit) || 100, 1000)).map((r) => ({ ...r, data: unj(r.data) }));
}
