// Contact sheets: per-shot (its frames) and overall / range pages (one frame per shot), labelled with shot id + timecode.
// Labels use ffmpeg drawtext when available (+ a font file); otherwise a labelled HTML sheet is generated instead.
import { writeFileSync, renameSync, existsSync, rmSync } from 'node:fs';
import { runFfmpeg, capabilities } from '../ffmpeg.js';
import { hashObject } from '../util/stable.js';
import { timecode } from '../util/time.js';
import { pool } from '../util/proc.js';
import { configHash } from '../config.js';
import { j } from '../db/db.js';

const now = () => new Date().toISOString();
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** cells: [{ image (abs path), label, width, height }] -> writes outPath (.jpg or .html). Returns { path, kind }. */
export async function renderSheet(project, cells, { cols, cellWidth, labelSize, outPath, signal }) {
  const caps = await capabilities();
  cols = Math.max(1, Math.min(cols, cells.length));
  if (caps.labels !== 'drawtext') {
    const html = outPath.replace(/\.jpg$/, '.html');
    const body = cells.map((c) => `<figure><img src="${esc(project.rel(c.image).replace(/^/, '../'))}" width="${cellWidth}"><figcaption>${esc(c.label)}</figcaption></figure>`).join('\n');
    project.atomicWrite(html, `<!doctype html><meta charset="utf-8"><title>Contact sheet</title><style>body{background:#111;color:#fff;font:${labelSize}px monospace;display:grid;grid-template-columns:repeat(${cols},${cellWidth}px);gap:6px}figure{margin:0}</style>\n${body}\n`);
    return { path: html, kind: 'html' };
  }
  const H = Math.max(2, 2 * Math.round(Math.max(...cells.map((c) => (c.width && c.height ? (cellWidth * c.height) / c.width : (cellWidth * 9) / 16))) / 2));
  const LH = Math.round(labelSize * 2);
  const labelDir = project.ensureDir('cache', 'labels');
  const filters = [];
  const inputs = [];
  cells.forEach((c, i) => {
    const name = `l_${hashObject(c.label).slice(0, 16)}.txt`;
    writeFileSync(`${labelDir}/${name}`, c.label);
    inputs.push('-i', c.image);
    filters.push(`[${i}:v]scale=${cellWidth}:${H}:force_original_aspect_ratio=decrease,pad=${cellWidth}:${H + LH}:(ow-iw)/2:0:color=0x151515,drawtext=fontfile='${caps.font}':textfile=${name}:fontcolor=white:fontsize=${labelSize}:x=6:y=${H + Math.round((LH - labelSize) / 2) - 1}[c${i}]`);
  });
  let last = '[c0]';
  if (cells.length > 1) {
    const layout = cells.map((_, i) => `${(i % cols) * cellWidth}_${Math.floor(i / cols) * (H + LH)}`).join('|');
    filters.push(`${cells.map((_, i) => `[c${i}]`).join('')}xstack=inputs=${cells.length}:layout=${layout}:fill=0x151515[out]`);
    last = '[out]';
  }
  const tmp = outPath.replace(/\.jpg$/, '.part.jpg');
  await runFfmpeg([...inputs, '-filter_complex', filters.join(';'), '-map', last, '-frames:v', '1', '-q:v', '3', '-f', 'image2', '-update', '1', '-y', tmp], { signal, cwd: labelDir });
  renameSync(tmp, outPath);
  return { path: outPath, kind: 'jpg' };
}

function frameCells(project, rows) {
  return rows.map((r) => ({ image: project.path(r.thumb_path), width: r.thumb_width, height: r.thumb_height }));
}

function saveAsset(project, key, outRel, meta, hash, shotIds) {
  const id = `sheet:${key}`;
  project.db.run(`INSERT INTO assets(id,kind,name,path,meta,input_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET path=excluded.path, meta=excluded.meta, input_hash=excluded.input_hash, updated_at=excluded.updated_at`, id, 'contact_sheet', key, outRel, j(meta), hash, now(), now());
  project.db.run('DELETE FROM asset_links WHERE asset_id=?', id);
  for (const s of shotIds) project.db.run('INSERT OR IGNORE INTO asset_links(asset_id,target_type,target_id,role) VALUES (?,?,?,?)', id, 'shot', s, 'contains');
}

export const sheetsStage = {
  name: 'contact_sheets', version: 1, deps: ['frames'], scope: 'source', configKey: 'sheets', units: true,
  async run({ project, source, config, signal, progress, log, force, extra }) {
    const caps = await capabilities();
    const cfgHash = hashObject({ c: configHash('sheets', config), labels: caps.labels });
    const shots = project.db.all('SELECT * FROM shots WHERE source_id=? ORDER BY start', source.id);
    const frames = new Map();
    for (const s of shots) frames.set(s.id, project.db.all('SELECT * FROM shot_frames WHERE shot_id=? ORDER BY idx', s.id));
    const ready = shots.filter((s) => frames.get(s.id).length);
    const jobs = [];
    const ext = caps.labels === 'drawtext' ? 'jpg' : 'html';
    const mkPage = (keyBase, nameBase, list, kind) => {
      const pages = Math.max(1, Math.ceil(list.length / config.per_page));
      for (let pg = 0; pg < pages; pg++) {
        const slice = list.slice(pg * config.per_page, (pg + 1) * config.per_page);
        const key = `${keyBase}:p${pg + 1}`;
        const out = `contact-sheets/${nameBase}_p${String(pg + 1).padStart(3, '0')}.${ext}`;
        const cells = slice.map((s) => { const fr = frames.get(s.id); const m = fr.find((f) => f.role === 'middle') ?? fr[Math.floor(fr.length / 2)]; return { shot: s, frame: m }; });
        const hash = hashObject({ v: sheetsStage.version, cfg: cfgHash, cells: cells.map((c) => [c.shot.id, c.shot.start, c.shot.end, c.frame.time, c.frame.dhash]) });
        jobs.push({ key, out, hash, kind, shotIds: slice.map((s) => s.id), page: pg + 1, pages, build: () => cells.map((c) => ({ ...frameCells(project, [c.frame])[0], label: `${c.shot.id}  ${timecode(c.shot.start)}` })) });
      }
    };
    if (extra.range) {
      const a = shots.findIndex((s) => s.id === extra.range.from_shot), b = shots.findIndex((s) => s.id === extra.range.to_shot);
      if (a < 0 || b < 0 || b < a) throw new Error(`invalid shot range ${extra.range.from_shot}..${extra.range.to_shot}`);
      mkPage(`${source.id}:range:${extra.range.from_shot}-${extra.range.to_shot}`, `${source.id}_range_${extra.range.from_shot}_${extra.range.to_shot}`, ready.filter((s) => shots.indexOf(s) >= a && shots.indexOf(s) <= b), 'range');
    } else {
      if (config.overall && ready.length) mkPage(`${source.id}:overall`, `${source.id}_overall`, ready, 'overall');
      if (config.per_shot) {
        for (const s of ready) {
          const fr = frames.get(s.id);
          const hash = hashObject({ v: sheetsStage.version, cfg: cfgHash, f: fr.map((f) => [f.time, f.dhash]), start: s.start });
          jobs.push({ key: `shot:${s.id}`, out: `contact-sheets/${s.id}.${ext}`, hash, kind: 'shot', shotIds: [s.id], page: 1, pages: 1, cols: fr.length,
            build: () => fr.map((f, i) => ({ ...frameCells(project, [f])[0], label: `${s.id} #${i + 1} ${f.role}  ${timecode(f.time)}` })) });
        }
      }
    }
    const stale = jobs.filter((jb) => force || project.unit('contact_sheets', jb.key)?.input_hash !== jb.hash || !existsSync(project.path(jb.out)));
    let done = 0;
    const { errors } = await pool(stale, 2, async (jb) => {
      const cells = jb.build();
      const res = await renderSheet(project, cells, { cols: jb.cols ?? config.columns, cellWidth: config.cell_width, labelSize: config.label_size, outPath: project.path(jb.out), signal });
      saveAsset(project, jb.key, project.rel(res.path), { source_id: source.id, kind: jb.kind, shots: jb.shotIds, page: jb.page, pages: jb.pages, format: res.kind, cols: jb.cols ?? config.columns }, jb.hash, jb.shotIds);
      project.setUnit('contact_sheets', jb.key, jb.hash, { path: project.rel(res.path) });
      progress(++done / stale.length, jb.key);
    }, { signal });
    // prune stale overall pages / sheets of removed shots
    if (!extra.range) {
      const live = new Set(jobs.map((jb) => `sheet:${jb.key}`));
      for (const a of project.db.all(`SELECT id,path,meta FROM assets WHERE kind='contact_sheet'`)) {
        const m = JSON.parse(a.meta || '{}');
        if (m.source_id !== source.id || m.kind === 'range' || live.has(a.id)) continue;
        rmSync(project.path(a.path), { force: true });
        project.db.run('DELETE FROM assets WHERE id=?', a.id);
        project.clearUnits('contact_sheets', [a.id.slice(6)]);
      }
    }
    if (errors.length) throw new Error(`${errors.length} contact sheets failed (first: ${errors[0].item.key}: ${errors[0].error.message})`);
    project.emit('sheets.updated', { source_id: source.id, sheets: stale.map((s) => s.key) });
    log(`contact sheets ${source.id}: built ${stale.length}, cached ${jobs.length - stale.length} (${caps.labels})`);
    return { processed: stale.length, skipped: jobs.length - stale.length, total: jobs.length, label_mode: caps.labels, noop: stale.length === 0 };
  },
};
