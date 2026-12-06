// Storyboards: an HTML page set and a real PDF (see pdf.js) from the same panel data. Scope: whole project, a scene, a shot range or shot ids.
// Pure read of project data; writes only under exports/storyboard/<name>/.
import { mkdirSync, writeFileSync, copyFileSync, readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { selectShots, filterFrom } from '../util/selection.js';
import { badRequest, notFound } from '../util/errors.js';
import { PdfDoc, wrapText, jpegInfo, textWidth } from './pdf.js';
import { shotData, sceneShotIds, sceneOf } from './shotdata.js';
import { makeCtx } from './prompts.js';
import { known } from './shotdata.js';
import { redactSecrets } from '../util/stable.js';

export const PAGE_SIZES = { letter: [612, 792], a4: [595.28, 841.89] };
const GRID = { 1: [1, 1], 2: [2, 1], 3: [3, 1], 4: [2, 2], 6: [3, 2], 8: [4, 2], 9: [3, 3], 12: [4, 3] };
export const PANEL_COUNTS = Object.keys(GRID).map(Number);
const tc = (s) => { const m = Math.floor(s / 60), x = s - m * 60; return `${String(m).padStart(2, '0')}:${x.toFixed(1).padStart(4, '0')}`; };
const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, '')}...` : s);

/** effective layout options: request > project config `storyboard` */
export function layoutOptions(project, o = {}) {
  const c = { ...project.config('storyboard') };
  for (const k of Object.keys(c)) if (o[k] !== undefined && o[k] !== null) c[k] = o[k];
  if (!GRID[c.panels_per_page]) throw badRequest(`panels_per_page must be one of ${PANEL_COUNTS.join(', ')}`);
  if (!PAGE_SIZES[c.page]) throw badRequest(`page must be one of ${Object.keys(PAGE_SIZES).join(', ')}`);
  if (!['landscape', 'portrait'].includes(c.orientation)) throw badRequest('orientation must be landscape or portrait');
  if (c.aspect !== 'source' && !/^\d+(\.\d+)?:\d+(\.\d+)?$/.test(String(c.aspect))) throw badRequest('aspect must be "source" or like "4:3"');
  return c;
}
export function storyboardPanels(project, { shotIds, shots: shotsSpec, sceneId, range, opts }) {
  const ctx = makeCtx(project);
  const f = filterFrom(project, { shotIds, shots: shotsSpec, range });
  let ids = f.shotIds; range = f.range;
  if (sceneId) { if (!project.db.get('SELECT 1 FROM scenes WHERE id=?', sceneId)) throw notFound(`Scene ${sceneId}`); ids = sceneShotIds(ctx, sceneId); }
  const shots = ids ? ids.map((i) => project.db.get('SELECT * FROM shots WHERE id=?', i)).filter(Boolean) : selectShots(project, { range });
  if (!shots.length) throw badRequest('the selection contains no shots');
  return shots.map((s) => {
    const sd = shotData(ctx, s.id);
    const fr = project.db.all('SELECT role,path FROM shot_frames WHERE shot_id=? ORDER BY idx', s.id);
    const mid = fr.find((f) => f.role === 'middle') ?? fr[Math.floor(fr.length / 2)];
    const a = sd.a;
    const cam = [known(a?.camera?.framing), known(a?.camera?.angle), known(a?.camera?.movement)].filter(Boolean).map((x) => x.value.replace(/_/g, ' '));
    const action = sd.cast.filter((c) => c.action).map((c) => `${c.name}: ${c.action.value}`).join(' ');
    const dlg = project.db.all(`SELECT speaker,text FROM dialogue WHERE shot_id=? AND kind='speech' ORDER BY start`, s.id).map((d) => `${d.speaker ? `${d.speaker}: ` : ''}${d.text}`);
    const pr = opts.include_prompts ? project.db.get(`SELECT id,text,meta FROM prompts WHERE target_type='shot' AND target_id=? AND kind=? AND active=1`, s.id, opts.prompt_kind) : null;
    // the excerpt skips the project style block (identical on every panel); a polished or edited text has no component map and is shown as is
    const styleChars = pr ? (JSON.parse(pr.meta || '{}').components?.find((c) => c.key === 'style' && c.included)?.final_chars ?? 0) : 0;
    return {
      shot_id: s.id, scene: sd.scene ? { id: sd.scene.id, name: sd.scene.name } : null, start: s.start, end: s.end, duration: s.duration, timecode: `${tc(s.start)} - ${tc(s.end)}`,
      frame_path: mid?.path ?? null, camera: cam.join(' / '), location: sd.location.asset?.name ?? sd.location.label?.value ?? '', characters: sd.cast.map((c) => c.name),
      action, dialogue: opts.include_dialogue ? dlg : [], prompt: pr ? { id: pr.id, text: clip(styleChars && pr.text.length > styleChars + 20 ? pr.text.slice(styleChars).trim() : pr.text, opts.prompt_excerpt_chars) } : null, analyzed: !!a,
    };
  });
}
function pagesOf(panels, n) { const out = []; for (let i = 0; i < panels.length; i += n) out.push(panels.slice(i, i + n)); return out; }
const aspectRatio = (opts, project, panel) => { if (opts.aspect === 'source') { const f = project.db.get('SELECT width,height FROM shot_frames WHERE shot_id=? LIMIT 1', panel?.shot_id); return f?.width && f?.height ? f.width / f.height : 4 / 3; } const [a, b] = String(opts.aspect).split(':').map(Number); return a / b; };

// ---------------------------------------------------------------- PDF
export function renderPdf(project, panels, opts, { title }) {
  let [pw, ph] = PAGE_SIZES[opts.page];
  if (opts.orientation === 'landscape') [pw, ph] = [ph, pw];
  const doc = new PdfDoc({ title, subject: 'Storyboard', creator: 'video-studio' });
  const [cols, rows] = GRID[opts.panels_per_page];
  const M = 30, HEAD = 26, GAP = 12;
  const cellW = (pw - 2 * M - GAP * (cols - 1)) / cols;
  const cellH = (ph - 2 * M - HEAD - GAP * (rows - 1)) / rows;
  const pages = pagesOf(panels, opts.panels_per_page);
  pages.forEach((group, pi) => {
    const page = doc.addPage(pw, ph);
    page.text(M, M - 4, title, { size: 11, bold: true });
    const pg = `Page ${pi + 1} of ${pages.length}`;
    page.text(pw - M - textWidth(pg, 9), M - 4, pg, { size: 9, color: [0.4, 0.4, 0.4] });
    page.line(M, M + 2, pw - M, M + 2, { stroke: [0.7, 0.7, 0.7] });
    group.forEach((p, i) => {
      const cx = M + (i % cols) * (cellW + GAP), cy = M + HEAD + Math.floor(i / cols) * (cellH + GAP);
      const ratio = aspectRatio(opts, project, p);
      const imgH = Math.min(cellH * 0.62, cellW / ratio), imgW = Math.min(cellW, imgH * ratio);
      page.rect(cx, cy, cellW, cellH, { stroke: [0.8, 0.8, 0.8] });
      page.rect(cx + 4, cy + 4, imgW, imgH, { fill: [0.93, 0.93, 0.93] });
      let drawn = false;
      if (p.frame_path) { const f = project.path(p.frame_path); if (existsSync(f)) { try { page.image(readFileSync(f), cx + 4, cy + 4, imgW, imgH); drawn = true; } catch { /* not a JPEG: leave the grey box */ } } }
      if (!drawn) page.text(cx + 8, cy + 4 + imgH / 2, 'no frame', { size: 8, color: [0.5, 0.5, 0.5] });
      let y = cy + 4 + imgH + 4;
      const tw = cellW - 8, size = cellW < 190 ? 6.5 : 7.5;
      page.text(cx + 4, y + size, `${p.shot_id}  ${p.timecode}  ${p.duration.toFixed(1)}s`, { size, bold: true }); y += size * 1.4;
      const bottom = cy + cellH - 3;
      const lines = [[p.scene ? `Scene ${p.scene.name ?? p.scene.id}${p.location ? ` | ${p.location}` : ''}` : p.location, null], [p.camera, [0.25, 0.25, 0.25]], [p.characters.length ? `Cast: ${p.characters.join(', ')}` : '', null], [p.action ? `Action: ${p.action}` : '', null],
        ...p.dialogue.map((d) => [`"${d}"`, [0.1, 0.2, 0.5]]), [p.prompt ? `Prompt: ${p.prompt.text}` : '', [0.35, 0.35, 0.35]]];
      for (const [t, color] of lines) {
        if (!t) continue;
        const left = Math.floor((bottom - y) / (size * 1.25));
        if (left < 1) break;
        y = page.paragraph(cx + 4, y, t, tw, { size, color: color ?? [0, 0, 0], maxLines: Math.min(left, t.startsWith('Prompt:') ? 6 : t.startsWith('Action:') ? 3 : 2) });
      }
    });
  });
  return { buffer: doc.build(), pages: pages.length };
}

// ---------------------------------------------------------------- HTML
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const CSS = (opts, ratio) => `*{box-sizing:border-box}body{font:12px/1.35 system-ui,Helvetica,Arial,sans-serif;margin:0;color:#111;background:#eee}
.page{width:${opts.orientation === 'landscape' ? '11in' : '8.5in'};min-height:${opts.orientation === 'landscape' ? '8.5in' : '11in'};margin:12px auto;padding:.4in;background:#fff;page-break-after:always;break-after:page}
.head{display:flex;justify-content:space-between;border-bottom:1px solid #bbb;padding-bottom:4px;margin-bottom:10px;font-weight:600}.head span:last-child{font-weight:400;color:#666}
.grid{display:grid;gap:12px;grid-template-columns:repeat(${GRID[opts.panels_per_page][0]},1fr)}
.panel{border:1px solid #ccc;padding:4px;overflow:hidden}.panel .img{aspect-ratio:${ratio};background:#eee;display:flex;align-items:center;justify-content:center;overflow:hidden}.panel img{width:100%;height:100%;object-fit:contain}
.meta{font-weight:600;margin-top:4px}.cam{color:#444}.dlg{color:#1a3380}.prompt{color:#555;font-size:11px}nav{max-width:11in;margin:12px auto}
@media print{body{background:#fff}.page{margin:0;box-shadow:none}nav{display:none}@page{size:${opts.page} ${opts.orientation};margin:0}}`;
function panelHtml(p, img) {
  return `<div class="panel" data-shot="${esc(p.shot_id)}"><div class="img">${img ? `<img src="${esc(img)}" alt="${esc(p.shot_id)}">` : '<em>no frame</em>'}</div>
<div class="meta">${esc(p.shot_id)} &middot; ${esc(p.timecode)} &middot; ${p.duration.toFixed(1)}s</div>
${p.scene || p.location ? `<div>${p.scene ? `Scene ${esc(p.scene.name ?? p.scene.id)}` : ''}${p.location ? ` | ${esc(p.location)}` : ''}</div>` : ''}${p.camera ? `<div class="cam">${esc(p.camera)}</div>` : ''}
${p.characters.length ? `<div>Cast: ${esc(p.characters.join(', '))}</div>` : ''}${p.action ? `<div>Action: ${esc(p.action)}</div>` : ''}${p.dialogue.map((d) => `<div class="dlg">&ldquo;${esc(d)}&rdquo;</div>`).join('')}${p.prompt ? `<div class="prompt">Prompt: ${esc(p.prompt.text)}</div>` : ''}</div>`;
}
export function renderHtml(project, panels, opts, { title, dir }) {
  mkdirSync(join(dir, 'img'), { recursive: true });
  const imgs = new Map();
  for (const p of panels) {
    if (!p.frame_path) continue;
    const src = project.path(p.frame_path);
    if (!existsSync(src)) continue;
    const name = `${p.shot_id}${basename(p.frame_path).slice(basename(p.frame_path).lastIndexOf('.'))}`;
    copyFileSync(src, join(dir, 'img', name)); imgs.set(p.shot_id, `img/${name}`);
  }
  const pages = pagesOf(panels, opts.panels_per_page);
  const ratio = aspectRatio(opts, project, panels[0]);
  const sect = (g, i) => `<section class="page" id="page-${i + 1}"><div class="head"><span>${esc(title)}</span><span>Page ${i + 1} of ${pages.length}</span></div><div class="grid">${g.map((p) => panelHtml(p, imgs.get(p.shot_id))).join('\n')}</div></section>`;
  const doc = (body, t) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(t)}</title><style>${CSS(opts, ratio)}</style></head><body>${body}</body></html>`;
  const files = [];
  const names = pages.map((_, i) => `page-${String(i + 1).padStart(3, '0')}.html`);
  pages.forEach((g, i) => { writeFileSync(join(dir, names[i]), doc(`<nav><a href="index.html">All pages</a>${i ? ` | <a href="${names[i - 1]}">Previous</a>` : ''}${i < pages.length - 1 ? ` | <a href="${names[i + 1]}">Next</a>` : ''}</nav>${sect(g, i)}`, `${title} - page ${i + 1}`)); files.push(names[i]); });
  writeFileSync(join(dir, 'index.html'), doc(`<nav>${names.map((n, i) => `<a href="${n}">${i + 1}</a>`).join(' | ')}</nav>${pages.map(sect).join('\n')}`, title));
  files.unshift('index.html');
  return { pages: pages.length, files };
}

/** build a storyboard. opts: { format: 'html'|'pdf'|'both', shotIds, sceneId, range, name, ...layout overrides } */
export function buildStoryboard(project, o = {}) {
  const format = o.format ?? 'pdf';
  if (!['html', 'pdf', 'both'].includes(format)) throw badRequest('format must be html, pdf or both');
  const opts = layoutOptions(project, o);
  const panels = storyboardPanels(project, { shotIds: o.shotIds, shots: o.shots, sceneId: o.sceneId, range: o.range, opts });
  const scope = o.sceneId ? `Scene ${o.sceneId}` : o.range ? `Shots ${o.range}` : o.shotIds ? `${o.shotIds.length} shot(s)` : 'Whole project';
  const title = [opts.title || project.info?.().name || project.slug, scope].filter(Boolean).join(' - ');
  const slug = String(o.name ?? `${o.sceneId ?? (o.range ? `range-${o.range}` : 'all')}`).replace(/[^\w.-]+/g, '_');
  const rel = `exports/storyboard/${slug}`;
  const dir = project.path(rel);
  mkdirSync(dir, { recursive: true });
  const out = { format, rel, path: dir, panels: panels.length, scope, layout: { panels_per_page: opts.panels_per_page, page: opts.page, orientation: opts.orientation, aspect: opts.aspect }, files: [] };
  if (format === 'html' || format === 'both') { const h = renderHtml(project, panels, opts, { title, dir }); out.pages = h.pages; out.files.push(...h.files); out.url = `/media/${project.slug}/${rel}/index.html`; }
  if (format === 'pdf' || format === 'both') { const p = renderPdf(project, panels, opts, { title }); writeFileSync(join(dir, 'storyboard.pdf'), p.buffer); out.pages = p.pages; out.files.push('storyboard.pdf'); out.pdf_url = `/media/${project.slug}/${rel}/storyboard.pdf`; out.bytes = p.buffer.length; if (format === 'pdf') out.url = out.pdf_url; }
  project.recordEvent('export', redactSecrets({ format: `storyboard-${format}`, path: rel, panels: panels.length }));
  project.emit('export.finished', { format: `storyboard-${format}`, rel });
  return out;
}
export { sceneOf };
