// Continuity bible: one portable document per project with the canonical records of every character / location / prop / vehicle
// (source description, style adaptation, locked canon, primary reference, wardrobe), the active style, and the deterministic continuity report.
// JSON for tools, a self-contained HTML page for people (reference images copied next to it). Never includes provider settings or secrets.
import { mkdirSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { redactSecrets } from '../util/stable.js';
import { activeStyleId, resolveStyle, styleView } from './styles.js';
import { adaptableAssets, canonicalRecord, listWardrobeOverrides } from './canon.js';
import { continuityReport } from './continuity.js';
import { makeCtx } from './prompts.js';
import { LOCATION_TYPES } from '../semantic/catalog.js';

export function buildBible(project, { styleId, sceneId, range, shots, includeReport = true } = {}) {
  const style = resolveStyle(project, styleId ?? activeStyleId(project));
  const ctx = makeCtx(project);
  const assets = adaptableAssets(project);
  const rec = (a) => canonicalRecord(project, a.id, { styleId: style.id, ctx });
  const group = (pred) => assets.filter(pred).map(rec);
  const report = includeReport ? continuityReport(project, { sceneId, range, shots, ctx }) : null;
  return redactSecrets({
    schema: 'video-studio.continuity-bible', schema_version: 1, exported_at: new Date().toISOString(),
    project: { name: project.info().name, slug: project.slug },
    style: styleView(project, style.id),
    characters: group((a) => a.type === 'character'),
    locations: group((a) => LOCATION_TYPES.includes(a.type)),
    props: group((a) => a.type === 'prop'), vehicles: group((a) => a.type === 'vehicle'), creatures: group((a) => a.type === 'creature'),
    wardrobe_overrides: listWardrobeOverrides(project),
    continuity: report ? { summary: report.summary, findings: report.findings, note: report.note } : null,
    rules: { wardrobe_resolution: ['override (shot, then scene)', 'wardrobe variant linked to the shot', 'locked signature_wardrobe canon', 'observed in the shot analysis', 'carried from an earlier shot of the same scene (inferred)', 'unknown (nothing asserted)'], basis: 'observed | inferred | unknown | adapted' },
  });
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function buildBibleHtml(b, imgOf) {
  const canon = (c) => (c.locked?.length ? `<ul>${c.locked.map((l) => `<li><b>${esc(l.label)}</b>: ${esc(l.value)} <i>(locked)</i></li>`).join('')}</ul>` : '');
  const card = (r) => {
    const img = imgOf(r.primary_reference);
    return `<section class="card" id="${esc(r.id)}"><div class="ph">${img ? `<img src="${esc(img)}" alt="${esc(r.name)}">` : '<em>no reference image</em>'}</div><div><h3>${esc(r.name)} <small>${esc(r.id)} &middot; ${esc(r.type)}</small></h3>
<p><b>${esc(b.style.name)}:</b> ${esc(r.adaptation.text)} <small>(${esc(r.adaptation.stored ? `adaptation v${r.adaptation.version}, ${r.adaptation.by ?? ''}` : 'template fallback')})</small></p>
${r.source?.text ? `<p><b>Source:</b> ${esc(r.source.text)}</p>` : ''}${canon(r.canon ?? {})}
${r.wardrobe_variants?.length ? `<p><b>Wardrobe variants:</b> ${r.wardrobe_variants.map((v) => esc(`${v.name}: ${v.description ?? ''}`)).join(' | ')}</p>` : ''}
${r.wardrobe_observed?.length ? `<p><b>Observed wardrobe:</b> ${r.wardrobe_observed.map((w) => esc(`${w.text} (${w.shots} shot(s))`)).join(' | ')}</p>` : ''}</div></section>`;
  };
  const sec = (t, list) => (list.length ? `<h2>${t}</h2>${list.map(card).join('')}` : '');
  const f = b.continuity?.findings ?? [];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Continuity bible - ${esc(b.project.name)}</title><style>body{font:14px/1.45 system-ui,Helvetica,Arial,sans-serif;max-width:980px;margin:24px auto;padding:0 16px;color:#111}h1{margin-bottom:0}h2{border-bottom:1px solid #ccc;padding-bottom:4px;margin-top:32px}.card{display:flex;gap:16px;border:1px solid #ddd;border-radius:6px;padding:12px;margin:12px 0}.ph{flex:0 0 220px}.ph img{width:220px;height:auto}h3{margin:0 0 6px}small{color:#666;font-weight:400}li{margin:2px 0}.f{font-size:13px}.warning{color:#a40}</style></head><body>
<h1>Continuity bible</h1><p>${esc(b.project.name)} &middot; style: <b>${esc(b.style.name)}</b> (v${b.style.version})<br><small>${esc(b.style.rendered)}</small></p>
${sec('Characters', b.characters)}${sec('Locations', b.locations)}${sec('Props', b.props)}${sec('Vehicles', b.vehicles)}${sec('Creatures', b.creatures)}
${b.continuity ? `<h2>Continuity findings</h2><p>${esc(b.continuity.summary.warnings)} warning(s), ${esc(b.continuity.summary.info)} note(s) across ${esc(b.continuity.summary.compared)} compared shot pair(s).</p><ul class="f">${f.map((x) => `<li class="${esc(x.severity)}"><b>${esc(x.shot_id)}</b> (${esc(x.kind)}, ${esc(x.basis)}): ${esc(x.message)}</li>`).join('')}</ul>` : ''}
</body></html>`;
}
export function exportBible(project, o = {}) {
  const b = buildBible(project, o);
  const rel = `exports/continuity-bible`;
  const dir = project.path(rel);
  mkdirSync(join(dir, 'img'), { recursive: true });
  const copied = new Map();
  const imgOf = (ref) => {
    if (!ref?.path) return null;
    if (copied.has(ref.path)) return copied.get(ref.path);
    const src = project.path(ref.path);
    if (!existsSync(src)) return null;
    const name = `${ref.id}_${basename(ref.path)}`;
    copyFileSync(src, join(dir, 'img', name));
    copied.set(ref.path, `img/${name}`);
    return `img/${name}`;
  };
  writeFileSync(join(dir, 'bible.json'), JSON.stringify(b, null, 2));
  writeFileSync(join(dir, 'index.html'), buildBibleHtml(b, imgOf));
  project.recordEvent('export', { format: 'continuity_bible', path: rel });
  project.emit('export.finished', { format: 'continuity_bible', rel });
  return { format: 'continuity_bible', path: dir, rel, files: ['bible.json', 'index.html', 'img/'], url: `/media/${project.slug}/${rel}/index.html`, json_url: `/media/${project.slug}/${rel}/bible.json` };
}
