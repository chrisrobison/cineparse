// Continuity context for `analyze`: a running per-project "known entities" list built from the analyses of EARLIER shots (canonical labels with
// short visual descriptors, and reference frames for the most frequent characters) plus optional user cast hints (analyze.cast).
// It is derived state, recomputed before every batch from the database; only its COARSE inputs (continuity on/off, epoch, cast hints) are part of
// the analyze cache key (through the analyze config hash), so a new label appearing never invalidates earlier results.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { normLabel } from './catalog.js';
import { effectiveData, framesOf } from './analysis.js';
import { labelSimilarity } from './discover.js';
import { CROWD_WORDS, isCrowdLabel, kindOf } from './entity-kind.js';

export { CROWD_WORDS, isCrowdLabel, kindOf };

const MAX_IMG = 5 * 1024 * 1024;
const top1 = (m) => [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))[0]?.[0] ?? null;
const bump = (m, k) => { if (k) m.set(k, (m.get(k) ?? 0) + 1); };
const clip = (s, n) => (String(s ?? '').length > n ? String(s).slice(0, n - 1) + '…' : String(s ?? ''));

export function castHints(config) {
  return (config.cast ?? []).filter((c) => c?.name).map((c) => ({ name: String(c.name).trim(), description: String(c.description ?? '').trim(), images: (c.images ?? []).map(String) }));
}
/** hint images are user files: absolute paths or project-relative; only real, small image files are read */
export function loadHintImage(project, p) {
  try {
    const abs = isAbsolute(p) ? p : resolve(project.dir, p);
    if (!existsSync(abs) || statSync(abs).size > MAX_IMG) return null;
    const buffer = readFileSync(abs);
    const png = buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const jpg = buffer[0] === 0xff && buffer[1] === 0xd8;
    if (!png && !jpg) return null;
    return { buffer, mime: png ? 'image/png' : 'image/jpeg', note: `cast hint ${p}` };
  } catch { return null; }
}

/** analyses of shots that come strictly before `before` ({ source_id, start }), in time order */
function earlierAnalyses(project, before) {
  const rows = before
    ? project.db.all(`SELECT a.shot_id, a.machine_data, a.user_data, s.start, s.end FROM shot_analysis a JOIN shots s ON s.id=a.shot_id WHERE a.status='ok' AND (s.source_id<? OR (s.source_id=? AND s.start<?)) ORDER BY s.source_id, s.start`, before.source_id, before.source_id, before.start)
    : project.db.all(`SELECT a.shot_id, a.machine_data, a.user_data, s.start, s.end FROM shot_analysis a JOIN shots s ON s.id=a.shot_id WHERE a.status='ok' ORDER BY s.source_id, s.start`);
  return rows.map((r) => ({ shot_id: r.shot_id, d: unj(r.user_data) ?? unj(r.machine_data) })).filter((r) => r.d);
}

/**
 * -> { characters, locations, props, text, refs: [{ label, shot_id, frame }], hash, counts }
 * `refs` are candidate reference frames (frame rows) in priority order; the caller loads the images.
 */
export function buildKnownEntities(project, config, { before = null } = {}) {
  const chars = new Map(), locs = new Map(), props = new Map();
  for (const { shot_id, d } of earlierAnalyses(project, before)) {
    const solo = (d.characters ?? []).length === 1;
    for (const ch of d.characters ?? []) {
      const key = normLabel(ch.label?.value);
      if (!key) continue;
      const o = chars.get(key) ?? { key, labels: new Map(), kinds: new Map(), wardrobe: new Map(), shots: [], solo: null };
      bump(o.labels, ch.label.value); bump(o.kinds, kindOf(ch));
      if (ch.wardrobe?.value && ch.wardrobe.value !== 'unknown') bump(o.wardrobe, ch.wardrobe.value);
      o.shots.push(shot_id);
      if (solo && ch.label.basis && !o.solo) o.solo = shot_id;
      chars.set(key, o);
    }
    const ll = d.location?.label?.value;
    const lk = ll && ll !== 'unknown' ? normLabel(ll) : null;
    if (lk) {
      const o = locs.get(lk) ?? { key: lk, labels: new Map(), shots: [], arch: new Map(), ie: new Map() };
      bump(o.labels, ll); o.shots.push(shot_id);
      for (const a of [...(d.location.architecture ?? []), ...(d.location.furniture ?? [])].slice(0, 4)) bump(o.arch, a.value);
      if (d.location.interior_exterior?.value && d.location.interior_exterior.value !== 'unknown') bump(o.ie, d.location.interior_exterior.value);
      locs.set(lk, o);
    }
    for (const p of d.props ?? []) { const k = normLabel(p.value); if (!k) continue; const o = props.get(k) ?? { key: k, labels: new Map(), shots: [] }; bump(o.labels, p.value); o.shots.push(shot_id); props.set(k, o); }
  }
  const cast = castHints(config);
  const out = { characters: [], locations: [], props: [], refs: [] };
  const castKeys = cast.map((c) => normLabel(c.name));
  // characters seen so far, minus crowds and one-off extras; cast hints take their canonical names
  const seen = [...chars.values()].map((o) => {
    const kind = top1(o.kinds);
    return { key: o.key, label: top1(o.labels), kind, count: new Set(o.shots).size, descriptor: clip(top1(o.wardrobe) ?? '', 70), solo: o.solo, shot: o.shots[0] };
  }).filter((c) => c.kind !== 'crowd' && c.kind !== 'extra');
  const used = new Set();
  for (const [i, c] of cast.entries()) {
    const hit = seen.find((s) => !used.has(s.key) && (s.key === castKeys[i] || labelSimilarity(s.key, castKeys[i]) >= 0.8));
    if (hit) used.add(hit.key);
    out.characters.push({ label: c.name, kind: 'named', descriptor: clip(c.description || hit?.descriptor || '', 90), count: hit?.count ?? 0, cast: true, solo: hit?.solo ?? null, shot: hit?.shot ?? null, hintImages: c.images });
  }
  const rest = seen.filter((s) => !used.has(s.key)).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, Math.max(0, config.continuity_max_characters - out.characters.length));
  out.characters.push(...rest.map((s) => ({ ...s, cast: false })));
  out.locations = [...locs.values()].map((o) => ({ label: top1(o.labels), count: new Set(o.shots).size, descriptor: clip([top1(o.ie), ...[...o.arch.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0])].filter(Boolean).join(', '), 90) }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, config.continuity_max_locations);
  out.props = [...props.values()].map((o) => ({ label: top1(o.labels), count: new Set(o.shots).size })).filter((p) => p.count >= 2).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, config.continuity_max_props);

  // reference frames: cast-hint images first, then the most frequent named/recurring characters (frame of a shot where they appear alone, else their first shot)
  const refMax = config.continuity_ref_images ?? 0;
  for (const c of out.characters) {
    if (out.refs.length >= refMax) break;
    for (const p of c.hintImages ?? []) { if (out.refs.length >= refMax) break; out.refs.push({ label: c.label, hint: p }); }
  }
  for (const c of out.characters) {
    if (out.refs.length >= refMax) break;
    if (c.cast && c.hintImages?.length) continue;
    const sid = c.solo ?? c.shot;
    if (!sid || c.count < 2) continue;
    const fr = framesOf(project, sid);
    const f = fr.find((x) => x.role === 'middle') ?? fr[Math.floor(fr.length / 2)];
    if (f) out.refs.push({ label: c.label, shot_id: sid, frame: f });
  }
  const line = (c) => `- ${c.label}${c.kind ? ` [${c.kind}]` : ''}${c.descriptor ? `: ${c.descriptor}` : ''}${c.count ? ` (seen in ${c.count} shot${c.count === 1 ? '' : 's'})` : c.cast ? ' (cast hint)' : ''}`;
  const parts = [];
  if (out.characters.length) parts.push(`Known characters:\n${out.characters.map(line).join('\n')}`);
  if (out.locations.length) parts.push(`Known locations:\n${out.locations.map((l) => `- ${l.label}${l.descriptor ? `: ${l.descriptor}` : ''} (seen in ${l.count} shot${l.count === 1 ? '' : 's'})`).join('\n')}`);
  if (out.props.length) parts.push(`Known props: ${out.props.map((p) => p.label).join('; ')}`);
  out.text = parts.length ? `CONTINUITY CONTEXT - entities already identified earlier in this video (the context is only for naming; describe what is visible in THIS shot):
${parts.join('\n')}
Rules: reuse an existing label exactly as written if the entity is the same; create a new label only if it is genuinely new; use entity_kind "crowd" for unnamed groups (one entry per group) instead of individual characters.` : '';
  out.hash = hashObject({ c: out.characters.map((c) => [c.label, c.kind]), l: out.locations.map((l) => l.label) });
  out.counts = { characters: out.characters.length, locations: out.locations.length, props: out.props.length, refs: out.refs.length };
  return out;
}

/** load the reference images of a context (hint files + stored frames); entries that cannot be read are dropped */
export function loadRefs(project, ctx, which = 'full') {
  const refs = [], images = [];
  for (const r of ctx.refs) {
    let im = null;
    if (r.hint) im = loadHintImage(project, r.hint);
    else if (r.frame) { try { const rel = which === 'thumb' ? r.frame.thumb_path : r.frame.path; im = { buffer: readFileSync(project.path(rel)), mime: 'image/jpeg', note: `reference ${r.frame.id}`, width: which === 'thumb' ? r.frame.thumb_width : r.frame.width, height: which === 'thumb' ? r.frame.thumb_height : r.frame.height }; } catch { im = null; } }
    if (im) { refs.push({ label: r.label }); images.push(im); }
  }
  return { refs, images };
}
