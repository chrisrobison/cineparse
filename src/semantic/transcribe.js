// Transcription helpers: chunk planning, overlap stitching (timestamp offset math), machine-line insertion that respects manual edits.
import { readFileSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { j } from '../db/db.js';

const now = () => new Date().toISOString();

/** duration (s), sample rate, bytes/second of a PCM wav, from its header (no decode) */
export function wavInfo(path) {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(4096); const n = readSync(fd, head, 0, 4096, 0);
    const b = head.subarray(0, n);
    if (b.subarray(0, 4).toString() !== 'RIFF' || b.subarray(8, 12).toString() !== 'WAVE') throw new Error('not a RIFF/WAVE file');
    const byteRate = b.readUInt32LE(28), sampleRate = b.readUInt32LE(24);
    const i = b.indexOf('data');
    if (i < 0) throw new Error('wav data chunk not found');
    let size = b.readUInt32LE(i + 4);
    const total = statSync(path).size;
    if (size === 0xffffffff || size === 0 || i + 8 + size > total) size = total - (i + 8);
    return { duration: size / byteRate, sampleRate, byteRate, dataOffset: i + 8 };
  } finally { closeSync(fd); }
}

/**
 * Overlapping windows [start, start+length) that each stay below the provider's upload limit.
 * Windows advance by (length - overlap); the last window ends exactly at `duration`.
 */
export function planChunks(duration, { chunkSeconds, overlapSeconds, byteRate, maxBytes }) {
  let W = chunkSeconds;
  if (maxBytes && byteRate) W = Math.min(W, Math.floor((maxBytes - 4096) / byteRate));
  if (W < 10) throw new Error(`upload limit too small for a ${Math.round(byteRate)} B/s wav (max window ${W}s)`);
  const O = Math.min(overlapSeconds, Math.floor(W / 2) - 1 > 0 ? Math.floor(W / 2) - 1 : 0);
  const chunks = [];
  if (duration <= W) return { window: W, overlap: O, chunks: [{ index: 0, start: 0, length: duration }] };
  for (let s = 0, i = 0; ; i++) {
    const length = Math.min(W, duration - s);
    chunks.push({ index: i, start: Math.round(s * 1e6) / 1e6, length: Math.round(length * 1e6) / 1e6 });
    if (s + W >= duration - 1e-6) break;
    s += W - O;
  }
  return { window: W, overlap: O, chunks };
}

/**
 * Merge per-chunk segment lists (timestamps already absolute) into one ordered list. Inside every overlap zone the cut is its middle:
 * chunk i keeps segments whose midpoint lies before it, chunk i+1 keeps the rest. No segment is duplicated or lost at a seam.
 * results: [{ chunk: {index,start,length}, segments:[{start,end,text,...}] }] ordered by chunk index.
 */
export function stitchSegments(results, overlap) {
  const out = [];
  results.forEach((r, k) => {
    const next = results[k + 1], prevR = results[k - 1];
    const hi = next ? next.chunk.start + overlap / 2 : Infinity;
    const lo = prevR ? r.chunk.start + overlap / 2 : -Infinity;
    for (const s of r.segments) {
      const mid = (s.start + s.end) / 2;
      if (mid >= lo && mid < hi) out.push(s);
    }
  });
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}
export const offsetSegments = (segments, by) => segments.map((s) => ({ ...s, start: round(s.start + by), end: round(s.end + by), words: s.words ? s.words.map((w) => ({ ...w, start: round(w.start + by), end: round(w.end + by) })) : null }));
const round = (x) => Math.round(x * 1e6) / 1e6;

/** sound/music annotations only when the provider output itself says so (e.g. "[MUSIC]", "(applause)", "♪ ... ♪") */
export function classifyText(text) {
  const t = text.trim();
  if (/^[♪♫\s]+.*[♪♫\s]*$/.test(t) && /[♪♫]/.test(t)) return 'music';
  if (/^[\[(].*[\])]$/.test(t)) return /music|song|singing|♪/i.test(t) ? 'music' : 'sfx';
  return 'speech';
}

/**
 * Replace the machine-written lines of a source with `segments`, keeping every manual line (edited, added or deleted by hand).
 * A new machine line that overlaps a kept manual line by more than half of its own duration is dropped.
 */
export function insertMachineLines(project, sourceId, segments, { language = null } = {}) {
  const out = { inserted: 0, kept_manual: 0, dropped_overlapping_manual: 0, removed_machine: 0 };
  project.db.tx(() => {
    out.removed_machine = project.db.run(`DELETE FROM dialogue WHERE source_id=? AND origin='machine' AND edited=0`, sourceId).changes;
    const manual = project.db.all(`SELECT start,end FROM dialogue WHERE source_id=?`, sourceId);
    out.kept_manual = manual.length;
    const map = new Map(project.db.all('SELECT label, character_id FROM speakers WHERE source_id=?', sourceId).map((r) => [r.label, r.character_id]));
    for (const s of segments) {
      if (!s.text) continue;
      const dur = Math.max(1e-6, s.end - s.start);
      const ov = manual.reduce((a, m) => a + Math.max(0, Math.min(m.end, s.end) - Math.max(m.start, s.start)), 0);
      if (ov / dur > 0.5) { out.dropped_overlapping_manual++; continue; }
      const id = project.nextId('dialogue'), t = now();
      const label = s.speaker ?? 'unknown';
      const conf = s.avg_logprob != null ? Math.max(0, Math.min(1, Math.exp(s.avg_logprob))) : null;
      project.db.run(`INSERT INTO dialogue(id,source_id,start,end,speaker,text,meta,created_at,character_id,confidence,words,edited,machine_text,kind,language,origin,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, sourceId, s.start, s.end, label, s.text, j({ no_speech_prob: s.no_speech_prob ?? null, avg_logprob: s.avg_logprob ?? null }), t, map.get(label) ?? null, conf == null ? null : Math.round(conf * 1e4) / 1e4, j(s.words ?? null), 0, s.text, classifyText(s.text), language, 'machine', t);
      out.inserted++;
    }
  });
  return out;
}
export const readFileBuf = (p) => readFileSync(p);
