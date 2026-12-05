// Dialogue lives independently of shots (lines may span cuts). Shot association is a time-overlap QUERY, never stored.
// Manual work is sticky: edited / manually added / deleted lines survive re-transcription (see transcribe.js insertMachineLines).
import { j, unj } from '../db/db.js';
import { badRequest, notFound } from '../util/errors.js';
import { audit } from './audit.js';
import { resolveId, assetRow } from './catalog.js';

const now = () => new Date().toISOString();
const KINDS = ['speech', 'music', 'sfx'];

export function dialogueView(project, d, { withShots = false } = {}) {
  const ch = d.character_id ? assetRow(project, resolveId(project, d.character_id)) : null;
  const out = {
    id: d.id, source_id: d.source_id, start: d.start, end: d.end, text: d.text, speaker_label: d.speaker ?? 'unknown', character_id: ch?.id ?? d.character_id ?? null, character_name: ch?.name ?? null,
    confidence: d.confidence, words: unj(d.words), edited: !!d.edited, origin: d.origin, kind: d.kind, language: d.language, machine_text: d.machine_text, created_at: d.created_at, updated_at: d.updated_at,
  };
  if (withShots) out.shot_ids = shotsForLine(project, d).map((s) => s.id);
  return out;
}
export const shotsForLine = (project, d) => project.db.all('SELECT id FROM shots WHERE source_id=? AND end>? AND start<? ORDER BY start', d.source_id, d.start, d.end);

export function listDialogue(project, q = {}) {
  const w = [`kind<>'deleted'`], p = [];
  if (q.source) { w.push('source_id=?'); p.push(q.source); }
  if (q.from != null) { w.push('end>?'); p.push(Number(q.from)); }
  if (q.to != null) { w.push('start<?'); p.push(Number(q.to)); }
  if (q.q) { w.push('text LIKE ?'); p.push(`%${q.q}%`); }
  if (q.speaker) { w.push('speaker=?'); p.push(q.speaker); }
  if (q.character) { w.push('character_id=?'); p.push(q.character); }
  if (q.kind) { w.push('kind=?'); p.push(q.kind); }
  if (q.edited != null) w.push(`edited=${String(q.edited) === 'true' ? 1 : 0}`);
  if (q.shot) {
    const s = project.db.get('SELECT * FROM shots WHERE id=?', q.shot);
    if (!s) throw notFound(`Shot ${q.shot}`);
    w.push('source_id=? AND end>? AND start<?'); p.push(s.source_id, s.start, s.end);
  }
  const where = `WHERE ${w.join(' AND ')}`;
  const total = project.db.get(`SELECT COUNT(*) n FROM dialogue ${where}`, ...p).n;
  const limit = Math.min(Number(q.limit) || 1000, 10000), offset = Number(q.offset) || 0;
  const rows = project.db.all(`SELECT * FROM dialogue ${where} ORDER BY source_id, start, id LIMIT ? OFFSET ?`, ...p, limit, offset);
  return { total, limit, offset, lines: rows.map((r) => dialogueView(project, r, { withShots: String(q.with_shots) === '1' || q.with_shots === true })) };
}
export function getLine(project, id) { const r = project.db.get('SELECT * FROM dialogue WHERE id=?', id); if (!r || r.kind === 'deleted') throw notFound(`Dialogue ${id}`); return r; }

function changed(project, op, ids, sourceId) { project.touch(); project.emit('dialogue.changed', { op, ids, source_id: sourceId }); }
function checkTimes(start, end) {
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw badRequest('start/end must be numbers with 0 <= start < end (seconds)');
}
function checkChar(project, id) {
  if (id === null || id === undefined) return null;
  const a = assetRow(project, resolveId(project, id));
  if (!a) throw notFound(`Asset ${id}`);
  if (a.type !== 'character') throw badRequest(`${a.id} is a ${a.type}, not a character`);
  return a.id;
}
export function addLine(project, { source_id, start, end, text, speaker_label = 'unknown', character_id = null, kind = 'speech' }) {
  const src = project.sourceRow(project.resolveSourceId(source_id));
  checkTimes(start, end);
  if (typeof text !== 'string' || !text.trim()) throw badRequest('text required');
  if (!KINDS.includes(kind)) throw badRequest(`kind must be one of ${KINDS.join(', ')}`);
  const cid = checkChar(project, character_id);
  const id = project.nextId('dialogue'), t = now();
  project.db.run(`INSERT INTO dialogue(id,source_id,start,end,speaker,text,meta,created_at,character_id,confidence,words,edited,machine_text,kind,language,origin,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, src.id, start, end, speaker_label, text.trim(), null, t, cid, null, null, 1, null, kind, null, 'manual', t);
  audit(project, { op: 'dialogue.add', entity_type: 'dialogue', entity_id: id, data: { start, end, text } });
  changed(project, 'add', [id], src.id);
  return dialogueView(project, project.db.get('SELECT * FROM dialogue WHERE id=?', id), { withShots: true });
}
export function updateLine(project, id, patch) {
  const d = getLine(project, id);
  const sets = [], vals = [], diff = {};
  if (patch.text !== undefined) { if (typeof patch.text !== 'string' || !patch.text.trim()) throw badRequest('text must be a non-empty string (use DELETE to remove a line)'); sets.push('text=?'); vals.push(patch.text.trim()); diff.text = [d.text, patch.text.trim()]; }
  if (patch.speaker_label !== undefined) { if (typeof patch.speaker_label !== 'string' || !patch.speaker_label.trim()) throw badRequest('speaker_label must be a non-empty string'); sets.push('speaker=?'); vals.push(patch.speaker_label.trim()); diff.speaker_label = [d.speaker, patch.speaker_label.trim()];
    if (patch.character_id === undefined) { const m = project.db.get('SELECT character_id FROM speakers WHERE source_id=? AND label=?', d.source_id, patch.speaker_label.trim()); if (m) { sets.push('character_id=?'); vals.push(m.character_id); } } }
  if (patch.character_id !== undefined) { sets.push('character_id=?'); vals.push(checkChar(project, patch.character_id)); diff.character_id = [d.character_id, patch.character_id]; }
  if (patch.kind !== undefined) { if (!KINDS.includes(patch.kind)) throw badRequest(`kind must be one of ${KINDS.join(', ')}`); sets.push('kind=?'); vals.push(patch.kind); }
  if (patch.start !== undefined || patch.end !== undefined) { const s = patch.start ?? d.start, e = patch.end ?? d.end; checkTimes(s, e); sets.push('start=?', 'end=?'); vals.push(s, e); diff.time = [[d.start, d.end], [s, e]]; }
  if (!sets.length) throw badRequest('nothing to update (text, speaker_label, character_id, kind, start, end)');
  project.db.tx(() => { project.db.run(`UPDATE dialogue SET ${sets.join(',')}, edited=1, updated_at=? WHERE id=?`, ...vals, now(), id); audit(project, { op: 'dialogue.edit', entity_type: 'dialogue', entity_id: id, data: diff }); });
  changed(project, 'update', [id], d.source_id);
  return dialogueView(project, project.db.get('SELECT * FROM dialogue WHERE id=?', id), { withShots: true });
}
export function revertLine(project, id) {
  const d = getLine(project, id);
  if (d.origin !== 'machine' || d.machine_text == null) throw badRequest('only machine-transcribed lines can be reverted');
  project.db.run('UPDATE dialogue SET text=?, edited=0, updated_at=? WHERE id=?', d.machine_text, now(), id);
  audit(project, { op: 'dialogue.revert', entity_type: 'dialogue', entity_id: id });
  changed(project, 'update', [id], d.source_id);
  return dialogueView(project, project.db.get('SELECT * FROM dialogue WHERE id=?', id), { withShots: true });
}
export function deleteLine(project, id) {
  const d = getLine(project, id);
  project.db.tx(() => {
    if (d.origin === 'manual') project.db.run('DELETE FROM dialogue WHERE id=?', id);
    else project.db.run(`UPDATE dialogue SET kind='deleted', edited=1, updated_at=? WHERE id=?`, now(), id);   // tombstone: re-transcription must not bring it back
    audit(project, { op: 'dialogue.delete', entity_type: 'dialogue', entity_id: id, data: { text: d.text } });
  });
  changed(project, 'delete', [id], d.source_id);
  return { deleted: id };
}

// ---- speakers
export function listSpeakers(project, source) {
  const w = [`kind<>'deleted'`], p = [];
  if (source) { w.push('source_id=?'); p.push(source); }
  const rows = project.db.all(`SELECT source_id, COALESCE(speaker,'unknown') AS label, COUNT(*) lines, SUM(end-start) seconds FROM dialogue WHERE ${w.join(' AND ')} GROUP BY source_id, label ORDER BY source_id, lines DESC`, ...p);
  return rows.map((r) => {
    const m = project.db.get('SELECT character_id FROM speakers WHERE source_id=? AND label=?', r.source_id, r.label);
    const a = m?.character_id ? assetRow(project, resolveId(project, m.character_id)) : null;
    return { source_id: r.source_id, label: r.label, lines: r.lines, seconds: Math.round(r.seconds * 1e3) / 1e3, character_id: a?.id ?? null, character_name: a?.name ?? null };
  });
}
export function setSpeakerCharacter(project, source, label, characterId) {
  const src = project.sourceRow(project.resolveSourceId(source));
  const cid = checkChar(project, characterId);
  project.db.tx(() => {
    project.db.run(`INSERT INTO speakers(source_id,label,character_id,updated_at) VALUES (?,?,?,?) ON CONFLICT(source_id,label) DO UPDATE SET character_id=excluded.character_id, updated_at=excluded.updated_at`, src.id, label, cid, now());
    project.db.run(`UPDATE dialogue SET character_id=?, updated_at=? WHERE source_id=? AND COALESCE(speaker,'unknown')=?`, cid, now(), src.id, label);
    audit(project, { op: 'speaker.map', entity_type: 'speaker', entity_id: `${src.id}:${label}`, data: { character_id: cid } });
  });
  changed(project, 'speaker', [], src.id);
  return listSpeakers(project, src.id).find((s) => s.label === label) ?? { source_id: src.id, label, lines: 0, seconds: 0, character_id: cid, character_name: null };
}
export function renameSpeaker(project, source, from, to) {
  const src = project.sourceRow(project.resolveSourceId(source));
  if (typeof to !== 'string' || !to.trim()) throw badRequest('"to" must be a non-empty string');
  project.db.tx(() => {
    const n = project.db.run(`UPDATE dialogue SET speaker=?, updated_at=? WHERE source_id=? AND COALESCE(speaker,'unknown')=? AND kind<>'deleted'`, to.trim(), now(), src.id, from).changes;
    const m = project.db.get('SELECT character_id FROM speakers WHERE source_id=? AND label=?', src.id, from);
    if (m) { project.db.run('DELETE FROM speakers WHERE source_id=? AND label=?', src.id, from); project.db.run('INSERT OR REPLACE INTO speakers(source_id,label,character_id,updated_at) VALUES (?,?,?,?)', src.id, to.trim(), m.character_id, now()); }
    audit(project, { op: 'speaker.rename', entity_type: 'speaker', entity_id: `${src.id}:${from}`, data: { to: to.trim(), lines: n } });
  });
  changed(project, 'speaker', [], src.id);
  return listSpeakers(project, src.id);
}
export { j };
