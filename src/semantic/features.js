// Visual similarity features. "local-visual-features" is a deterministic, dependency-free vector computed in JS from a 32x24 RGB decode
// of each reference frame thumbnail: a 4x3 grid of mean colours (36 dims, 0..1) followed by a joint 4x4x4 colour histogram (64 dims, sums to 1).
// It captures layout + palette (good for "same set / same lighting"), NOT identity: it cannot tell two people apart.
// Provider image embeddings (CLIP-style endpoint, if configured) are stored under kind "provider:<id>:<model>".
import { runFfmpeg } from '../ffmpeg.js';
import { hashObject } from '../util/stable.js';
import { pool } from '../util/proc.js';
import { j, unj } from '../db/db.js';
import { framesOf } from './analysis.js';
import { hamming } from '../extract/phash.js';

export const LOCAL_KIND = 'local-visual-features';
const W = 32, H = 24;

export function vectorFromRgb(buf) {
  if (buf.length < W * H * 3) throw new Error('short raw frame');
  const grid = new Array(36).fill(0), cnt = new Array(12).fill(0), hist = new Array(64).fill(0);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 3, r = buf[o], g = buf[o + 1], b = buf[o + 2];
    const cell = Math.floor(y / (H / 3)) * 4 + Math.floor(x / (W / 4));
    grid[cell * 3] += r; grid[cell * 3 + 1] += g; grid[cell * 3 + 2] += b; cnt[cell]++;
    hist[(r >> 6) * 16 + (g >> 6) * 4 + (b >> 6)]++;
  }
  for (let c = 0; c < 12; c++) for (let k = 0; k < 3; k++) grid[c * 3 + k] = grid[c * 3 + k] / cnt[c] / 255;
  const tot = W * H;
  return [...grid, ...hist.map((h) => h / tot)].map((v) => Math.round(v * 1e5) / 1e5);
}
export function localSimilarity(a, b) {
  let hi = 0, gd = 0;
  for (let i = 0; i < 36; i++) gd += Math.abs(a[i] - b[i]);
  for (let i = 36; i < 100; i++) hi += Math.min(a[i], b[i]);
  return 0.6 * hi + 0.4 * Math.max(0, 1 - 2 * (gd / 36));
}
export function cosine(a, b) {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}
export const similarityOf = (kind, a, b) => (kind === LOCAL_KIND ? localSimilarity(a, b) : cosine(a, b));
export function meanVector(vs) {
  const out = new Array(vs[0].length).fill(0);
  for (const v of vs) for (let i = 0; i < v.length; i++) out[i] += v[i] / vs.length;
  return out;
}

async function frameVector(project, frame, signal) {
  const r = await runFfmpeg(['-i', project.path(frame.thumb_path), '-vf', `scale=${W}:${H}:flags=area`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { signal, collectStdout: true });
  return vectorFromRgb(r.stdout);
}
const frameKey = (frames) => hashObject(frames.map((f) => [f.id, f.time, f.dhash, f.thumb_path]));

export function getEmbedding(project, shotId, kind) {
  const r = project.db.get('SELECT * FROM shot_embeddings WHERE shot_id=? AND kind=?', shotId, kind);
  return r ? { vector: unj(r.vector), input_hash: r.input_hash } : null;
}
function putEmbedding(project, shotId, kind, vector, hash) {
  project.db.run(`INSERT INTO shot_embeddings(shot_id,kind,vector,input_hash,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(shot_id,kind) DO UPDATE SET vector=excluded.vector,input_hash=excluded.input_hash,updated_at=excluded.updated_at`, shotId, kind, j(vector), hash, new Date().toISOString());
}
/** compute (cached by frame hashes) the local feature vector of each shot; shots without frames are skipped */
export async function ensureLocalFeatures(project, shots, { signal, concurrency = 4 } = {}) {
  const out = new Map();
  const r1 = await pool(shots, concurrency, async (shot) => {
    const frames = framesOf(project, shot.id).filter((f) => !f.redundant);
    if (!frames.length) return;
    const key = frameKey(frames);
    const hit = getEmbedding(project, shot.id, LOCAL_KIND);
    if (hit && hit.input_hash === key) { out.set(shot.id, hit.vector); return; }
    const vecs = [];
    for (const f of frames.slice(0, 5)) vecs.push(await frameVector(project, f, signal));
    const v = meanVector(vecs).map((x) => Math.round(x * 1e5) / 1e5);
    putEmbedding(project, shot.id, LOCAL_KIND, v, key);
    out.set(shot.id, v);
  }, { signal });
  if (r1.errors.length) throw r1.errors[0].error;
  return out;
}
/** provider image embeddings (CLIP-style endpoint). Uses up to 3 frames per shot; mean vector. Enforces caps through the client. */
export async function ensureProviderEmbeddings(project, shots, client, { signal, concurrency = 2 } = {}) {
  const kind = `provider:${client.record.id}:${client.model}`;
  const out = new Map();
  const r2 = await pool(shots, concurrency, async (shot) => {
    const frames = framesOf(project, shot.id).filter((f) => !f.redundant).slice(0, 3);
    if (!frames.length) return;
    const key = frameKey(frames);
    const hit = getEmbedding(project, shot.id, kind);
    if (hit && hit.input_hash === key) { out.set(shot.id, hit.vector); return; }
    const { readFileSync } = await import('node:fs');
    const images = frames.map((f) => ({ buffer: readFileSync(project.path(f.thumb_path)), mime: 'image/jpeg' }));
    const res = await client.call('embedImages', { images }, { unit: shot.id, images: images.length, estimate: { images: images.length } });
    const v = meanVector(res.vectors);
    putEmbedding(project, shot.id, kind, v, key);
    out.set(shot.id, v);
  }, { signal });
  if (r2.errors.length) throw r2.errors[0].error;
  return { kind, vectors: out };
}
/** perceptual-hash similarity 0..1 between the middle frames of two shots (used by scene scoring when features are missing) */
export function dhashSimilarity(project, shotA, shotB) {
  const mid = (id) => { const fr = framesOf(project, id); return fr.find((f) => f.role === 'middle') ?? fr[Math.floor(fr.length / 2)]; };
  const a = mid(shotA), b = mid(shotB);
  if (!a?.dhash || !b?.dhash) return null;
  return 1 - hamming(a.dhash, b.dhash) / 64;
}
