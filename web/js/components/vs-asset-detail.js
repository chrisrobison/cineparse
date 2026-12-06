import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast, goEntity, selectShot, seek, thumbUrl } from '../store.js';
import { sem, loadAssets, loadProposals, sceneOfShot, resolveAsset } from '../sem.js';
import { runAi } from '../ai-run.js';
import { formDialog, confirmDialog, openLightbox, dialog } from '../ui.js';
import { ALL_TYPES, TYPE_LABEL, typePage, human, hslFor } from '../util/fmt.js';
import { tc, dur, clockTime } from '../util/time.js';

const VARIANT_DEFAULT = { character: 'wardrobe_variant', location: 'location_variant', location_variant: 'location_variant' };
const GROUPS = [['by_view_direction', 'View direction'], ['by_camera_angle', 'Camera angle'], ['by_framing', 'Framing'], ['by_interior_exterior', 'Interior / exterior'], ['by_time_of_day', 'Time of day'], ['by_lighting', 'Lighting']];

/** Asset detail: reference images, description, variants, linked shots, appearances, operations; plus location profile and layout. */
class VsAssetDetail extends VsElement {
  init() {
    this.id = this.getAttribute('asset'); this.page = this.getAttribute('page');
    this.data = null; this.profile = null; this.history = null; this.group = 'by_view_direction';
    this.sub('sem:assets', () => this.load(true));
    this.sub('sem:locations', () => this.load(true));
    this.sub('sem:proposals', () => this.load(true));
    this.sub('sem:scenes', () => this.paint());
    this.listen(this, 'click', (e) => { const t = e.target.closest('[data-adtab]'); if (t) { this.tab = t.dataset.adtab; this.paint(); return; } this.click(e); });
    this.listen(this, 'change', (e) => { if (e.target.matches('.grp-sel')) { this.group = e.target.value; this.paint(); } });
    this.listen(this, 'keydown', (e) => { if (e.key === 'Escape' && !document.querySelector('vs-dialog:not([hidden]),vs-lightbox:not([hidden])')) this.close(); });
    this.load();
  }
  close() { goEntity(this.page, null); }
  async load(quiet) {
    const id = this.id;
    if (!state.slug) return;
    try {
      const r = await api.asset(state.slug, id);
      if (id !== this.id) return;
      if (r.resolved_id && r.resolved_id !== id) { toast(`${id} was merged: showing ${r.resolved_id}`, 'info'); goEntity(typePage(sem.assetById.get(r.resolved_id)?.type || r.asset.type), r.resolved_id, { replace: true }); return; }
      this.data = r.asset; this.error = null;
      this.profile = null;
      if (['location', 'location_variant', 'interior_set', 'exterior_set'].includes(r.asset.type)) { try { this.profile = (await api.location(state.slug, id)).profile; } catch (e) { this.profile = { error: e.message }; } }
      try { this.history = (await api.assetHistory(state.slug, id)).history; } catch { this.history = []; }
    } catch (e) { this.error = e.message; if (!quiet) toast(e.message, 'error'); }
    this.paint();
  }
  paint() {
    this.paintBase();
    const ad = this.querySelector('.ad'); if (!ad || !this.data) return;
    const tab = this.tab || 'source', head = ad.querySelector('.ad-head');
    head.insertAdjacentHTML('afterend', `<div class="ad-tabs" role="tablist"><button role="tab" class="${tab === 'source' ? 'on' : ''}" aria-selected="${tab === 'source'}" data-adtab="source">Source &amp; links</button><button role="tab" class="${tab === 'production' ? 'on' : ''}" aria-selected="${tab === 'production'}" data-adtab="production">Production</button></div>`);
    if (tab === 'production') { for (const c of [...ad.children]) if (!c.matches('.ad-head,.ad-tabs')) c.remove(); ad.insertAdjacentHTML('beforeend', `<vs-canon-panel asset="${esc(this.id)}"></vs-canon-panel>`); }
  }
  paintBase() {
    const a = this.data, slug = encodeURIComponent(state.slug);
    if (this.error) { this.innerHTML = `<div class="ad"><div class="ad-head"><button class="btn btn-sm" data-a="close">Close</button></div><div class="err-box">${esc(this.error)}</div></div>`; return; }
    if (!a) { this.innerHTML = '<div class="ad"><div class="skeleton" style="height:160px"></div></div>'; return; }
    const st = a.stats || {}, links = (a.links || []), active = links.filter((l) => l.state !== 'unlinked'), removed = links.filter((l) => l.state === 'unlinked');
    const scenes = [...new Map(active.map((l) => sceneOfShot(l.shot_id)).filter(Boolean).map((s) => [s.id, s])).values()];
    const locked = state.job.running;
    this.innerHTML = `<div class="ad">
      <div class="ad-head"><div><h2>${esc(a.name)} ${a.name_edited ? '<i class="mk" title="Renamed by you; discovery keeps it">✎</i>' : ''}</h2>
        <div><span class="chip">${esc(TYPE_LABEL[a.type] || a.type)}</span> <span class="chip st-chip st-${a.status}">${a.status}</span> ${a.origin !== 'discovered' ? `<span class="chip chip-warn">${esc(a.origin)}</span>` : ''} <span class="dim small mono">${esc(a.id)}</span></div></div>
        <span class="grow"></span><button class="btn btn-sm btn-icon" data-a="close" aria-label="Close detail" title="Close (Esc)">×</button></div>
      <div class="btns">
        ${a.status !== 'confirmed' ? '<button class="btn btn-sm btn-primary" data-a="confirm">Confirm</button>' : ''}
        ${a.status !== 'rejected' ? '<button class="btn btn-sm btn-danger-o" data-a="reject" title="Hide it everywhere; discovery will not re-propose it">Reject</button>' : ''}
        ${a.status !== 'proposed' ? '<button class="btn btn-sm" data-a="restore" title="Back to proposed">Restore to proposed</button>' : ''}
        <button class="btn btn-sm" data-a="rename">Rename</button><button class="btn btn-sm" data-a="desc">Edit description</button>
        <button class="btn btn-sm" data-a="merge" title="Merge this asset into another of the same type">Merge into…</button>
        <button class="btn btn-sm" data-a="absorb" title="Merge another asset into this one">Absorb another…</button>
        <button class="btn btn-sm" data-a="split" ${active.length ? '' : 'disabled'} title="Move some shots to a new asset">Split / separate…</button>
        <button class="btn btn-sm" data-a="variant">New variant…</button></div>
      ${a.merged_into ? `<div class="warn-box">This asset was merged into <a href="#/project/${slug}/${typePage(sem.assetById.get(a.merged_into)?.type || a.type)}/${esc(a.merged_into)}">${esc(a.merged_into)}</a>.</div>` : ''}
      ${(a.aliases || []).length ? `<div class="small">Also known as (merged): ${a.aliases.map((x) => `<span class="chip mono" title="This id still resolves here">${esc(x)}</span>`).join(' ')}</div>` : ''}
      ${(a.labels || []).length ? `<div class="small dim">Mention labels that resolve here: ${a.labels.map((x) => `<span class="chip">${esc(x)}</span>`).join(' ')}</div>` : ''}
      <section class="det-sec"><h3>Description ${a.description_edited ? '<i class="mk" title="edited by you">✎</i>' : ''}</h3>${a.description ? `<p>${esc(a.description)}</p>` : '<p class="dim">No description. Add one with "Edit description".</p>'}</section>
      <section class="det-sec"><h3>Reference images <span class="dim">(${(a.images || []).length})</span> <button class="btn btn-sm" data-a="upload">Upload image…</button></h3>${(a.images || []).length ? `<div class="ref-imgs">${a.images.map((im, i) => `<figure><button class="ref-img" data-a="lb" data-i="${i}" aria-label="Enlarge image ${i + 1}"><img src="${esc(im.url)}" alt="${esc(a.name)} reference ${i + 1}" loading="lazy"></button><figcaption class="small dim">${im.kind === 'upload' ? 'uploaded' : `frame ${esc(im.shot_id || '')}`}${im.note ? ' · ' + esc(im.note) : ''} <button class="btn btn-sm btn-icon" data-a="rm-img" data-img="${im.id}" aria-label="Remove image ${i + 1}">×</button></figcaption></figure>`).join('')}</div>` : '<p class="dim">No reference images. Upload one (JPEG, PNG, WebP or GIF, up to 15 MiB).</p>'}</section>
      <section class="det-sec"><h3>Appearances</h3>
        <div class="kv"><span class="k">Shots</span><span class="v">${st.shots ?? 0}</span></div><div class="kv"><span class="k">Screen time</span><span class="v">${st.screen_time_seconds != null ? dur(st.screen_time_seconds) : '-'} <span class="dim small">(sum of linked shot durations)</span></span></div>
        <div class="kv"><span class="k">First appearance</span><span class="v">${st.first_appearance ? `<button class="lnk" data-a="seek" data-shot="${esc(st.first_appearance.shot_id)}">${esc(st.first_appearance.shot_id)} · ${tc(st.first_appearance.start, false)}</button>` : '<span class="unk">none</span>'}</span></div>
        <div class="kv"><span class="k">Last appearance</span><span class="v">${st.last_appearance ? `<button class="lnk" data-a="seek" data-shot="${esc(st.last_appearance.shot_id)}">${esc(st.last_appearance.shot_id)} · ${tc(st.last_appearance.start, false)}</button>` : '<span class="unk">none</span>'}</span></div>
        <div class="kv"><span class="k">Scenes</span><span class="v">${scenes.length ? scenes.map((s) => `<a class="chip" href="#/project/${slug}/scenes/${esc(s.id)}">${esc(s.name || s.id)}</a>`).join(' ') : '<span class="unk">none</span>'}</span></div></section>
      ${(a.children || []).length || a.parent_id ? `<section class="det-sec"><h3>Variants</h3>${a.parent_id ? `<div class="small">Variant of <a href="#/project/${slug}/${typePage(sem.assetById.get(a.parent_id)?.type || a.type)}/${esc(a.parent_id)}">${esc(sem.assetById.get(resolveAsset(a.parent_id))?.name || a.parent_id)}</a></div>` : ''}${(a.children || []).map((c) => { const ch = sem.assetById.get(resolveAsset(c)); return `<a class="chip" href="#/project/${slug}/${typePage(ch?.type || a.type)}/${esc(c)}">${esc(ch?.name || c)}</a>`; }).join(' ')}</section>` : ''}
      ${(a.proposals || []).length ? `<section class="det-sec"><h3>Open merge proposals</h3>${a.proposals.map((p) => `<div class="small"><a href="#/project/${slug}/${this.page}/proposals">${esc(p.a.name)} ↔ ${esc(p.b.name)}</a> · ${Math.round(p.score * 100)}%</div>`).join('')}</section>` : ''}
      ${this.profile ? this.locationHtml(a) : ''}
      <section class="det-sec"><h3>Linked shots <span class="dim">(${active.length})</span> <button class="btn btn-sm" data-a="link" title="Link the shots currently selected in the timeline">Link selected shot(s)</button></h3>
        ${active.length ? `<div class="link-grid">${active.map((l) => this.linkHtml(l)).join('')}</div>` : '<p class="dim">No shots are linked. Select shots and use "Link selected shot(s)".</p>'}
        ${removed.length ? `<details class="removed"><summary>${removed.length} removed link(s)</summary><p class="dim small">You removed these automatic links; discovery will not recreate them.</p>${removed.map((l) => `<span class="chip">${esc(l.shot_id)} <button class="btn btn-sm" data-a="relink" data-shot="${esc(l.shot_id)}">Re-link</button></span>`).join(' ')}</details>` : ''}</section>
      <section class="det-sec"><h3>History</h3>${(this.history || []).length ? `<table class="tbl"><tbody>${this.history.slice(0, 12).map((x) => `<tr><td class="mono small">${esc((x.ts || '').slice(0, 16).replace('T', ' '))}</td><td>${esc(x.actor)}</td><td><span class="chip">${esc(x.op)}</span></td><td class="dim small">${esc(JSON.stringify(x.data ?? {}).slice(0, 90))}</td></tr>`).join('')}</tbody></table>` : '<p class="dim small">No manual edits recorded.</p>'}</section>
    </div>`;
    this.querySelectorAll('.btns .btn').forEach((b) => { if (locked && false) b.disabled = true; });
    this.paintLayout();
  }
  linkHtml(l) {
    const sh = state.byId.get(l.shot_id), th = sh ? thumbUrl(sh) : l.thumbnail_url;
    return `<div class="link-cell"><button class="lk" data-a="seek" data-shot="${esc(l.shot_id)}" title="${esc(l.shot_id)} · ${tc(l.start)} · ${l.role}${l.confidence != null ? ' · conf ' + Number(l.confidence).toFixed(2) : ''}${l.basis ? ' · ' + l.basis : ''}">${th ? `<img src="${esc(th)}" alt="" loading="lazy">` : '<span class="noimg"></span>'}<span class="lk-t mono">${tc(l.start, false)}</span></button>
      <div class="lk-m small"><span class="chip ${l.origin === 'manual' ? 'chip-warn' : ''}">${l.origin}</span> <button class="btn btn-sm btn-icon" data-a="unlink" data-shot="${esc(l.shot_id)}" data-role="${esc(l.role)}" aria-label="Unlink ${esc(l.shot_id)}" title="Unlink">×</button></div></div>`;
  }

  // ------------------------------------------------------------ location profile
  locationHtml(a) {
    const p = this.profile;
    if (p.error) return `<section class="det-sec"><h3>Location profile</h3><div class="err-box">${esc(p.error)}</div></section>`;
    const org = p.organized?.[this.group] || {};
    const byShot = new Map((p.views || []).map((v) => [v.shot_id, v]));
    const elem = (title, arr) => `<div class="el-col"><h4>${title}</h4>${arr?.length ? `<ul>${arr.map((x) => `<li><span class="chip ${x.basis === 'observed' ? 'chip-ok' : ''}" title="${x.basis}">${x.basis === 'observed' ? 'obs' : 'inf'}</span> ${esc(x.label)} <span class="dim small">×${x.count}</span></li>`).join('')}</ul>` : '<span class="unk">none recorded</span>'}</div>`;
    return `<section class="det-sec loc"><h3>Location profile <button class="btn btn-sm" data-a="consolidate" ${state.job.running ? 'disabled' : ''}>Consolidate locations</button></h3>
      <div class="kv"><span class="k">Description</span><span class="v">${p.description ? esc(p.description) : '<span class="unk">none (run Consolidate locations)</span>'}${p.description ? ` <span class="chip" title="${p.description_by === 'deterministic' ? 'Built from extracted facts by a fixed template' : 'Written by the text model from the extracted facts only'}">${p.description_by === 'deterministic' ? 'deterministic' : esc(p.description_by || '')}</span>` : ''}${p.stale ? ' <span class="chip chip-warn" title="analysis changed since this profile was built">stale</span>' : ''}</span></div>
      <div class="kv"><span class="k">Coverage</span><span class="v">${p.shots} shot${p.shots === 1 ? '' : 's'} · ${p.appearances} appearance${p.appearances === 1 ? '' : 's'} · ${p.analyzed_shots} analyzed</span></div>
      <h4>Views organised by <select class="grp-sel" aria-label="Organise views by">${GROUPS.map(([k, l]) => `<option value="${k}" ${k === this.group ? 'selected' : ''}>${l}</option>`).join('')}</select></h4>
      ${Object.keys(org).length ? Object.entries(org).map(([g, ids]) => `<div class="view-grp"><div class="vg-t"><b>${esc(human(g))}</b> <span class="dim small">${ids.length} shot${ids.length === 1 ? '' : 's'}</span></div><div class="vg-i">${ids.slice(0, 24).map((id) => { const v = byShot.get(id); return `<button class="lk sm" data-a="seek" data-shot="${esc(id)}" title="${esc(id)} · ${v ? tc(v.start, false) : ''}">${v?.thumbnail_url ? `<img src="${esc(v.thumbnail_url)}" alt="" loading="lazy">` : '<span class="noimg"></span>'}</button>`; }).join('')}${ids.length > 24 ? `<span class="dim small">+${ids.length - 24}</span>` : ''}</div></div>`).join('') : '<p class="dim small">No analyzed shot reports this property. Analyze the shots first.</p>'}
      <h4>Elements seen</h4><div class="el-cols">${elem('Architecture', p.elements?.architecture)}${elem('Furniture', p.elements?.furniture)}${elem('Entrances / exits', p.elements?.entrances_exits)}</div>
      <h4>Spatial layout <span class="chip">tentative</span></h4>
      ${p.layout ? `<div class="layout-box"></div><p class="small dim">Schematic only. Positions are derived from the spatial relations reported in shot analyses (left of, behind, ...), not measured: there is no scale or exact coordinates. ${(p.layout.notes || []).map(esc).join(' ')}</p>${(p.layout.conflicts || []).length ? `<div class="warn-box small"><b>Conflicting observations:</b> ${p.layout.conflicts.map((c) => esc(`${c.a} ${c.relation} ${c.b}: ${c.note || ''}`)).join('; ')}</div>` : ''}`
        : `<div class="empty-inline layout-none"><b>No layout available.</b><br>${esc(p.layout_reason || 'insufficient evidence')}</div>`}</section>`;
  }
  paintLayout() {
    const box = this.querySelector('.layout-box'); if (!box || !this.profile?.layout) return;
    box.innerHTML = layoutSvg(this.profile.layout);
  }

  // ------------------------------------------------------------ actions
  async click(e) {
    const a = e.target.closest('[data-a]'); if (!a) return;
    const d = this.data, act = a.dataset.a, slug = state.slug;
    const done = async (msg) => { if (msg) toast(msg, 'success'); await Promise.all([loadAssets(), loadProposals()]); await this.load(true); };
    try {
      switch (act) {
        case 'close': return this.close();
        case 'seek': return selectShot(a.dataset.shot, { origin: 'asset' });
        case 'lb': return openLightbox(d.images.map((im) => ({ url: im.url, caption: `${d.name} · ${im.kind}` })), Number(a.dataset.i));
        case 'confirm': await api.assetOp(slug, d.id, 'confirm'); return done('Confirmed');
        case 'reject': await api.assetOp(slug, d.id, 'reject'); return done('Rejected (hidden; discovery will not re-propose it)');
        case 'restore': await api.assetOp(slug, d.id, 'restore'); return done('Restored to proposed');
        case 'consolidate': return runAi('consolidate');
        case 'rename': { const v = await formDialog({ title: 'Rename', fields: [{ name: 'name', label: 'Name', value: d.name, required: true }] }); if (!v) return; await api.patchAsset(slug, d.id, { name: v.name.trim() }); return done('Renamed (sticky)'); }
        case 'desc': { const v = await formDialog({ title: 'Edit description', fields: [{ name: 'description', label: 'Description', type: 'textarea', rows: 6, value: d.description || '' }] }); if (!v) return; await api.patchAsset(slug, d.id, { description: v.description }); return done('Description saved (sticky)'); }
        case 'merge': case 'absorb': {
          const cands = sem.assets.filter((x) => x.id !== d.id && x.type === d.type && !x.merged_into && x.status !== 'rejected');
          if (!cands.length) return toast(`There is no other ${TYPE_LABEL[d.type].toLowerCase()} to merge with`, 'warn');
          const into = act === 'merge';
          const v = await formDialog({ title: into ? `Merge "${d.name}" into…` : `Merge another ${TYPE_LABEL[d.type].toLowerCase()} into "${d.name}"`, message: `The merged asset becomes an alias of the survivor; links, images and labels move over. Both are recorded in the history. Only assets of the same type can merge.`, fields: [{ name: 'other', label: into ? 'Survivor' : 'Asset to absorb', type: 'select', options: cands.map((x) => [x.id, `${x.name} (${x.status}, ${x.stats?.shots ?? 0} shots)`]) }], okLabel: 'Merge', danger: true }); if (!v) return;
          const other = sem.assetById.get(v.other);
          if (into) { await api.assetOp(slug, v.other, 'merge', { from: d.id }); toast(`${d.name} merged into ${other.name}`, 'success'); await Promise.all([loadAssets(), loadProposals()]); goEntity(typePage(other.type), other.id, { replace: true }); return; }
          await api.assetOp(slug, d.id, 'merge', { from: v.other }); return done(`${other.name} merged into ${d.name}`);
        }
        case 'split': {
          const active = d.links.filter((l) => l.state !== 'unlinked');
          const v = await formDialog({ title: `Split "${d.name}"`, message: 'Move the checked shots to a new asset (for example when two different people were grouped together). The move is sticky.', wide: true,
            fields: [{ name: 'name', label: 'Name of the new asset', value: `${d.name} (2)`, required: true }],
            html: `<div class="split-shots">${active.map((l) => { const sh = state.byId.get(l.shot_id); const th = sh ? thumbUrl(sh) : null; return `<label class="split-shot">${th ? `<img src="${esc(th)}" alt="">` : ''}<span><input type="checkbox" name="sh_${esc(l.shot_id)}"> ${esc(l.shot_id)}<br><span class="dim small mono">${tc(l.start, false)}</span></span></label>`; }).join('')}</div>`, okLabel: 'Split' }); if (!v) return;
          const shots = active.map((l) => l.shot_id).filter((id) => v[`sh_${id}`]);
          if (!shots.length) return toast('Check at least one shot to move', 'warn');
          const r = await api.assetOp(slug, d.id, 'split', { shots, name: v.name.trim() }); await Promise.all([loadAssets(), loadProposals()]); toast(`Created ${r.created.name}`, 'success'); await this.load(true); return;
        }
        case 'variant': {
          const v = await formDialog({ title: `New variant of "${d.name}"`, message: 'Variants (wardrobe, set or location variants) are created by hand; no automatic variant discovery exists.', fields: [{ name: 'type', label: 'Type', type: 'select', value: VARIANT_DEFAULT[d.type] || d.type, options: ALL_TYPES.map((t) => [t, TYPE_LABEL[t]]) }, { name: 'name', label: 'Name', required: true, placeholder: `${d.name}, winter outfit` }, { name: 'description', label: 'Description', type: 'textarea', rows: 3 }] }); if (!v) return;
          const r = await api.createAsset(slug, { type: v.type, name: v.name.trim(), description: v.description.trim() || undefined, parent_id: d.id }); await done('Variant created'); goEntity(typePage(v.type), r.asset.id); return;
        }
        case 'upload': {
          const v = await formDialog({ title: 'Upload reference image', fields: [{ name: 'file', label: 'Image file', type: 'file', accept: 'image/jpeg,image/png,image/webp,image/gif', required: true }, { name: 'note', label: 'Note (optional)' }] }); if (!v?.file) return;
          await api.uploadImage(slug, d.id, v.file, { note: v.note || undefined }); return done('Image uploaded');
        }
        case 'rm-img': { if (!(await confirmDialog({ title: 'Remove image?', message: 'The image file is deleted from the project.', confirmLabel: 'Remove', danger: true }))) return; await api.deleteImage(slug, d.id, Number(a.dataset.img)); return done('Image removed'); }
        case 'link': {
          const ids = [...state.multi]; if (!ids.length) return toast('Select one or more shots first', 'warn');
          for (const sh of ids) await api.assetOp(slug, d.id, 'link', { shot: sh }); return done(`Linked ${ids.length} shot${ids.length > 1 ? 's' : ''} (sticky)`);
        }
        case 'relink': await api.assetOp(slug, d.id, 'link', { shot: a.dataset.shot }); return done('Re-linked');
        case 'unlink': await api.assetOp(slug, d.id, 'unlink', { shot: a.dataset.shot, role: a.dataset.role }); return done('Unlinked');
        default: return;
      }
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
  }
}
customElements.define('vs-asset-detail', VsAssetDetail);

// ---------------------------------------------------------------- spatial layout (SVG schematic, observed vs inferred vs unobserved)
export function layoutSvg(layout) {
  const els = layout.elements || [], rels = layout.relations || [];
  if (!els.length) return '';
  const idx = new Map(els.map((e, i) => [e.id, i]));
  const X = [], Y = [];
  for (const r of rels) {
    if (!idx.has(r.a) || !idx.has(r.b)) continue;
    if (r.relation === 'left_of') X.push([r.a, r.b]); else if (r.relation === 'right_of') X.push([r.b, r.a]);
    else if (r.relation === 'behind') Y.push([r.a, r.b]); else if (r.relation === 'in_front_of') Y.push([r.b, r.a]);
  }
  const rank = (edges) => { const rk = Object.fromEntries(els.map((e) => [e.id, 0])); for (let it = 0; it <= els.length; it++) { let ch = false; for (const [a, b] of edges) if (rk[b] < rk[a] + 1) { rk[b] = rk[a] + 1; ch = true; } if (!ch) break; } return rk; };
  const rx = rank(X), ry = rank(Y), used = new Set(), pos = {};
  const inX = new Set(X.flat()), inY = new Set(Y.flat());
  els.forEach((e, i) => {
    let cx = inX.has(e.id) ? rx[e.id] : i % 3, cy = inY.has(e.id) ? ry[e.id] : Math.floor(i / 3) + (inX.has(e.id) ? 0 : 0);
    while (used.has(`${cx},${cy}`)) cy++;
    used.add(`${cx},${cy}`); pos[e.id] = { cx, cy };
  });
  const W = 168, H = 92, maxX = Math.max(...Object.values(pos).map((p) => p.cx)), maxY = Math.max(...Object.values(pos).map((p) => p.cy));
  const P = (id) => ({ x: 24 + pos[id].cx * W + W / 2 - 12, y: 20 + pos[id].cy * H + H / 2 - 8 });
  const width = 48 + (maxX + 1) * W, height = 40 + (maxY + 1) * H;
  const st = (s) => (s === 'observed' ? { stroke: '#8bb4e6', fill: '#243246', dash: '', op: 1 } : s === 'inferred' ? { stroke: '#d6b25e', fill: '#2c2a1f', dash: '6 3', op: 0.95 } : { stroke: '#7d8798', fill: 'none', dash: '2 3', op: 0.7 });
  const shape = (e, p) => {
    const s = st(e.status), a = `stroke="${s.stroke}" fill="${s.fill}" stroke-dasharray="${s.dash}" stroke-width="1.6" opacity="${s.op}"`;
    switch (e.kind) {
      case 'door': return `<rect x="${p.x - 26}" y="${p.y - 7}" width="52" height="14" rx="1" ${a}/><path d="M${p.x - 26} ${p.y + 7} A26 26 0 0 1 ${p.x} ${p.y + 31}" fill="none" stroke="${s.stroke}" stroke-dasharray="${s.dash || '3 3'}" opacity="${s.op * 0.7}"/>`;
      case 'window': return `<rect x="${p.x - 30}" y="${p.y - 6}" width="60" height="12" ${a}/><line x1="${p.x - 30}" y1="${p.y}" x2="${p.x + 30}" y2="${p.y}" stroke="${s.stroke}" opacity="${s.op}"/>`;
      case 'architecture': return `<rect x="${p.x - 32}" y="${p.y - 15}" width="64" height="30" ${a}/><path d="M${p.x - 32} ${p.y + 15}l30 -30M${p.x - 12} ${p.y + 15}l27 -27M${p.x + 8} ${p.y + 15}l24 -24" stroke="${s.stroke}" opacity="${s.op * 0.45}"/>`;
      default: return `<rect x="${p.x - 34}" y="${p.y - 17}" width="68" height="34" rx="8" ${a}/>`;
    }
  };
  const lines = rels.filter((r) => pos[r.a] && pos[r.b]).map((r) => {
    const A = P(r.a), B = P(r.b), mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2;
    return `<g class="rel"><line x1="${A.x}" y1="${A.y}" x2="${B.x}" y2="${B.y}" stroke="#5e6b82" stroke-width="1" stroke-dasharray="${r.basis === 'inferred' ? '4 3' : ''}" marker-end="url(#ah)"/><text x="${mx}" y="${my - 3}" text-anchor="middle" font-size="9" fill="#9aa8bd" paint-order="stroke" stroke="#12161c" stroke-width="3">${esc(r.relation.replace(/_/g, ' '))}${r.count > 1 ? ' ×' + r.count : ''}</text></g>`;
  }).join('');
  const nodes = els.map((e) => { const p = P(e.id); return `<g class="el el-${e.status}" role="img" aria-label="${esc(e.label)}, ${e.kind}, ${e.status}">${shape(e, p)}<text x="${p.x}" y="${p.y + (e.kind === 'door' ? 44 : 32)}" text-anchor="middle" font-size="10.5" fill="${e.status === 'unobserved' ? '#8793a6' : '#dbe5f3'}">${esc(e.label)}</text><title>${esc(e.label)} (${e.kind}, ${e.status}) in ${e.shots?.length || 0} shot(s)</title></g>`; }).join('');
  const legend = `<g transform="translate(8 ${height - 14})" font-size="9.5" fill="#9aa8bd"><rect width="16" height="8" fill="#243246" stroke="#8bb4e6" stroke-width="1.6"/><text x="22" y="8">observed</text><rect x="86" width="16" height="8" fill="#2c2a1f" stroke="#d6b25e" stroke-width="1.6" stroke-dasharray="4 2"/><text x="108" y="8">inferred</text><rect x="168" width="16" height="8" fill="none" stroke="#7d8798" stroke-dasharray="2 2"/><text x="190" y="8">unobserved (only named in a relation)</text></g>`;
  return `<svg class="layout-svg" viewBox="0 0 ${width} ${height + 6}" width="${width}" height="${height + 6}" role="group" aria-label="Schematic spatial layout (tentative)"><defs><marker id="ah" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0L7 3.5L0 7z" fill="#5e6b82"/></marker></defs>${lines}${nodes}${legend}</svg>`;
}
export { clockTime, hslFor, seek };
