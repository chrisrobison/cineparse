import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast, selectShot } from '../store.js';
import { sem, configured, sceneOfShot } from '../sem.js';
import { prod, styleById, loadStyles, runJob, jobError, tryApi, kindsForAsset } from '../prod.js';
import { dialog, formDialog, confirmDialog, openLightbox, openGenerate } from '../ui.js';
import { SPEND } from '../gen.js';
import { chooseSource, importMedia } from '../util/import-media.js';
import { basis3 } from './vs-prompt-panel.js';
import { ago, pad4 } from '../util/time.js';

const BY = { template: 'template (deterministic)', machine: 'text model', user: 'you' };
/** Production canon of ONE asset: source vs adaptation, locked attributes, wardrobe, reference images, reference-image prompts and generated media. */
class VsCanonPanel extends VsElement {
  init() {
    this.id = this.getAttribute('asset'); this.d = null; this.err = null; this.wr = null; this.media = [];
    this.innerHTML = '<div class="cn"></div>';
    ['prod:styles', 'sem:ai'].forEach((t) => this.sub(t, () => this.load(true)));
    this.sub('prod:canon', () => this.load(true)); this.sub('prod:media', () => this.load(true)); this.sub('sem:assets', () => this.load(true));
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => { if (e.target.matches('.cn-wshot')) { this.wshot = e.target.value; this.loadWardrobe(); } });
    this.load();
  }
  get root() { return this.querySelector('.cn'); }
  async load(quiet) {
    if (!state.slug || !this.id) return;
    const id = this.id;
    try {
      const [r, m, w] = await Promise.all([api.pAsset(state.slug, id), api.mediaList(state.slug, { asset: id }).catch(() => ({ media: [] })), api.wardrobeOverrides(state.slug).catch(() => ({ overrides: [] }))]);
      if (id !== this.id) return;
      this.d = r.asset; this.media = m.media || []; this.overrides = (w.overrides || []).filter((o) => o.character_id === id); this.err = null;
    } catch (e) { this.err = e.message; if (!quiet) toast(e.message, 'error'); }
    this.paint(); if (this.d?.type === 'character') this.loadWardrobe();
  }
  linkedShots() { return (sem.links.get(this.id) || []).map((l) => l.shot_id).filter((s) => state.byId.has(s)); }
  paint() {
    const el = this.root, a = this.d;
    if (this.err) { el.innerHTML = `<div class="warn-box"><b>No production record.</b> ${esc(this.err)}</div>`; return; }
    if (!a) { el.innerHTML = '<div class="skeleton" style="height:140px"></div>'; return; }
    const style = styleById(prod.activeStyle);
    const ad = a.adaptation || {}, locked = (a.canon?.locked || []).length;
    el.innerHTML = `<div class="cn-style small dim">Production for style <b>${esc(style?.name || prod.activeStyle || 'none')}</b>. Source facts are never edited here; the adaptation is the creative target that prompts use.</div>
      ${this.sourceHtml(a)}<div class="cn-adapt"></div>${this.canonHtml(a)}${a.type === 'character' ? '<div class="cn-ward"></div>' : ''}<div class="cn-refs"></div>
      <section class="det-sec"><h3>Reference-image prompts</h3>${kindsForAsset(a.type).length ? '<vs-prompt-panel target-type="asset"></vs-prompt-panel>' : '<p class="dim small">This asset type has no reference-image prompt kinds (characters and locations do).</p>'}</section>
      <section class="det-sec"><h3>Generated reference media</h3><div class="btns"><button class="btn btn-sm btn-primary" data-a="import">Import a generated image…</button>${kindsForAsset(a.type).length ? `<button class="btn btn-sm" data-a="generate" title="Generate a reference image with OpenArt: free estimate first, then an explicit confirmation. Spends real credits only after you confirm.">Generate reference image… ${SPEND}</button>` : ''}</div><div class="cn-media"></div></section>
      <section class="det-sec"><h3>Continuity bible</h3><p class="small dim">Characters, locations, props, vehicles, wardrobe and references in one export.</p><a class="btn btn-sm" href="#/project/${encodeURIComponent(state.slug)}/continuity">Continuity page</a> <button class="btn btn-sm" data-a="bible">Export continuity bible</button><div class="cn-bible small"></div></section>`;
    this.root.querySelector('vs-prompt-panel')?.setTarget('asset', this.id);
    this.paintAdapt(); this.paintRefs(); this.paintMedia(); this.paintWard();
    void ad; void locked;
  }
  sourceHtml(a) {
    const s = a.source || {};
    return `<section class="det-sec"><h3>Source <span class="chip">observed, read-only</span></h3><p>${esc(s.description || s.effective_description || '') || '<span class="dim">no source description</span>'}</p>
      ${s.effective_description && s.effective_description !== s.description ? `<p class="small dim">Catalog description (${esc(s.effective_by)}): ${esc(s.effective_description)}</p>` : ''}
      ${(s.observed_wardrobe || a.wardrobe_observed || []).length ? `<p class="small">Observed wardrobe: ${(a.wardrobe_observed || s.observed_wardrobe).map((w) => `<span class="chip">${esc(w.text)}${w.shots ? ` &times;${w.shots}` : ''}</span>`).join(' ')}</p>` : ''}</section>`;
  }
  async paintAdapt() {
    const host = this.root.querySelector('.cn-adapt'); if (!host) return;
    let ad; try { ad = (await api.adaptation(state.slug, this.id)).adaptation; } catch (e) { host.innerHTML = `<div class="err-box">${esc(e.message)}</div>`; return; }
    this.ad = ad; const A = ad.adaptation, fl = ad.flags || {}, llm = configured('text_generation');
    host.innerHTML = `<section class="det-sec"><h3>Adaptation <span class="chip chip-warn">${esc(BY[A.active?.author] || A.effective_by)}</span> ${A.active?.approved ? '<span class="chip chip-ok">approved</span>' : ''} <span class="dim small">v${A.active?.version ?? '-'}</span></h3>
      ${fl.source_changed ? '<div class="warn-box small">The source description changed since this adaptation was written.</div>' : ''}${fl.style_changed ? '<div class="warn-box small">The style changed since this adaptation was written. Regenerate it for the active style.</div>' : ''}${fl.no_adaptation ? '<div class="warn-box small">No adaptation yet: prompts fall back to the source name.</div>' : ''}
      <div class="cn-adtext" tabindex="0">${esc(A.effective_text) || '<span class="dim">empty</span>'}</div>
      ${A.pending_review ? `<div class="review-banner">A newer machine version was stored beside your text. <div class="btns"><button class="btn btn-sm btn-primary" data-a="ad-activate-pending">Use it</button><button class="btn btn-sm" data-a="ad-dismiss">Keep mine</button></div></div>` : ''}
      <div class="btns"><button class="btn btn-sm" data-a="ad-edit">Edit</button><button class="btn btn-sm" data-a="ad-approve" ${A.active?.approved ? 'disabled' : ''}>Approve</button>
        <button class="btn btn-sm" data-a="ad-template" title="Rewrite from the style's template. Your own and approved text is never replaced.">Generate from template</button>
        <button class="btn btn-sm" data-a="ad-llm" ${llm ? '' : 'disabled'} title="${llm ? 'Ask the text model to reinterpret the asset in this style (estimate first)' : 'Requires a text provider. Configure one in AI & Providers.'}">Generate with text model${llm ? '' : ' (requires text provider)'}</button></div>
      ${(A.versions || []).length > 1 ? `<details><summary class="small">${A.versions.length} versions</summary><table class="tbl"><tbody>${A.versions.slice().reverse().map((v) => `<tr><td>v${v.version}</td><td>${esc(v.author)}${v.approved ? ' (approved)' : ''}${v.needs_review ? ' <span class="chip chip-warn">review</span>' : ''}</td><td class="small dim">${esc(ago(v.created_at))}</td><td class="small">${esc((v.text || '').slice(0, 90))}</td><td>${v.active ? '<span class="chip chip-ok">active</span>' : `<button class="btn btn-sm" data-a="ad-use" data-v="${v.version}">Use</button>`}</td></tr>`).join('')}</tbody></table></details>` : ''}</section>`;
  }
  canonHtml(a) {
    const f = a.canon?.fields || {};
    return `<section class="det-sec"><h3>Locked attributes <span class="dim small">(${(a.canon?.locked || []).length} locked)</span></h3><p class="small dim">A locked attribute is inserted <b>verbatim</b> into every prompt of this asset and polish may never drop it. A lock needs a value.</p>
      <form class="cn-canon" onsubmit="return false">${Object.entries(f).map(([k, x]) => `<div class="cn-f"><label class="fld">${esc(x.label || k)}<input type="text" name="v_${esc(k)}" value="${esc(x.value)}" autocomplete="off"></label><label class="inl cn-lock" title="Lock this attribute"><input type="checkbox" name="l_${esc(k)}" ${x.locked ? 'checked' : ''}> lock</label></div>`).join('')}
      <div class="btns"><button class="btn btn-sm btn-primary" data-a="canon-save">Save attributes</button><span class="small dim">Version ${a.canon?.version ?? 0}${a.canon?.updated_at ? ', ' + esc(ago(a.canon.updated_at)) : ''}. Saving makes prompts of this asset stale.</span></div></form></section>`;
  }
  async loadWardrobe() {
    const shots = this.linkedShots(); if (!shots.length) { this.wr = { none: true }; this.paintWard(); return; }
    this.wshot = this.wshot && shots.includes(this.wshot) ? this.wshot : shots[0];
    try { this.wr = await api.shotWardrobe(state.slug, this.wshot); } catch (e) { this.wr = { error: e.message }; }
    this.paintWard();
  }
  paintWard() {
    const host = this.root.querySelector('.cn-ward'); if (!host) return;
    const a = this.d, shots = this.linkedShots(), vars = a.wardrobe_variants || [];
    const mine = (this.wr?.wardrobe || []).filter((w) => (w.character?.id || w.character_id || w.asset_id) === this.id || w.character === this.id || w.character?.name === a.name);
    host.innerHTML = `<section class="det-sec"><h3>Wardrobe</h3>
      ${vars.length ? `<div class="small">Variants: ${vars.map((v) => `<span class="chip" title="${esc(v.description || '')}">${esc(v.name)}${v.shots?.length ? ` (${v.shots.length} shots)` : ''}</span>`).join(' ')}</div>` : '<p class="small dim">No wardrobe variants. Create one from the asset\'s "New variant…" button.</p>'}
      <h4>Resolution per shot</h4>${shots.length ? `<label class="inl small">Shot <select class="cn-wshot" aria-label="Shot to resolve wardrobe for">${shots.slice(0, 200).map((id) => `<option value="${esc(id)}" ${id === this.wshot ? 'selected' : ''}>${pad4(state.byId.get(id).index)}</option>`).join('')}</select></label>
        ${this.wr?.error ? `<div class="err-box">${esc(this.wr.error)}</div>` : mine.length ? mine.map((w) => `<div class="small">${esc(w.text || 'unknown')} ${basis3(w.basis)} <span class="dim">${esc(typeof w.source === 'string' ? w.source : w.source?.type || '')}</span></div>`).join('') : '<div class="small dim">No wardrobe resolved for this character in that shot.</div>'}
        <details><summary class="small">Resolution order</summary><ol class="small">${(this.wr?.rules || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ol></details>` : '<p class="small dim">Link this character to shots first.</p>'}
      <h4>Overrides</h4>${(this.overrides || []).length ? `<ul class="small">${this.overrides.map((o) => `<li>${esc(o.scope_type)} ${esc(o.scope_id)}: ${esc(o.text || o.variant_name || o.variant_id)} <button class="lnk" data-a="ov-del" data-id="${o.id}">remove</button></li>`).join('')}</ul>` : '<p class="small dim">No overrides.</p>'}
      <button class="btn btn-sm" data-a="ov-add">Add override…</button></section>`;
  }
  paintRefs() {
    const host = this.root.querySelector('.cn-refs'); if (!host) return;
    const a = this.d, refs = a.references || [];
    const shots = this.linkedShots(), frames = shots.slice(0, 40).map((id) => { const s = state.byId.get(id); const f = (s.frames || []).find((x) => x.role === 'middle') || s.frames?.[0]; return f ? { id: f.id, url: f.thumb_url, label: `frame of shot ${pad4(s.index)}` } : null; }).filter(Boolean).slice(0, 12);
    const linked = new Set(shots), seen = new Set();
    const takeCands = [...prod.takes].filter((t) => t.media && (t.media.poster_url || t.media.thumb_url)).sort((x, y) => (linked.has(y.shot_id) - linked.has(x.shot_id)) || (y.chosen - x.chosen)).filter((t) => (seen.has(t.media.id) ? false : (seen.add(t.media.id), true))).slice(0, 12);
    host.innerHTML = `<section class="det-sec"><h3>Reference images <span class="dim small">(${refs.length})</span></h3>
      ${refs.length ? `<div class="cn-refgrid">${refs.map((r) => `<figure class="cn-ref ${r.is_primary ? 'prim' : ''}"><button class="of-img" data-a="ref-lb" data-url="${esc(r.url)}" aria-label="Enlarge reference"><img src="${esc(r.url)}" alt="" loading="lazy"></button><figcaption class="small">${r.is_primary ? '<b class="tk-gold" title="Primary reference: used in prompts">&#9733; primary</b>' : `<button class="lnk" data-a="ref-primary" data-id="${r.id}">make primary</button>`} <span class="dim">${esc(r.source_type)}</span>${r.prompt_id ? ` <span class="chip" title="Made from this prompt version">${esc(r.prompt_id)} v${r.prompt_version ?? '?'}</span>` : ''} <button class="lnk bad" data-a="ref-del" data-id="${r.id}">remove</button></figcaption></figure>`).join('')}</div>` : '<p class="dim small">No reference image yet. Pick a source frame below, or import an image you generated.</p>'}
      <details ${refs.length ? '' : 'open'}><summary class="small">Choose from source frames (${frames.length})</summary><div class="cn-cand">${frames.map((f) => `<button class="cand" data-a="ref-frame" data-id="${esc(f.id)}" title="Use this ${esc(f.label)} as a reference"><img src="${esc(f.url)}" alt="${esc(f.label)}" loading="lazy"></button>`).join('') || '<span class="dim small">This asset is not linked to shots with frames.</span>'}</div></details>
      <details><summary class="small">Choose from generated takes (${takeCands.length})</summary><div class="cn-cand">${takeCands.map((t) => `<button class="cand" data-a="ref-take" data-id="${esc(t.media.id)}" title="Use take #${t.take_no} of ${esc(t.shot_id)} (${esc(t.media.original_name || '')}${t.media.media_type === 'video' ? ', its poster frame' : ''}) as a reference"><img src="${esc(t.media.poster_url || t.media.thumb_url)}" alt="Take ${t.take_no} of ${esc(t.shot_id)}" loading="lazy"></button>`).join('') || '<span class="dim small">No generated takes yet. Import one on a shot in Production.</span>'}</div></details></section>`;
  }
  paintMedia() {
    const host = this.root.querySelector('.cn-media'); if (!host) return;
    const refMedia = new Set((this.d.references || []).filter((r) => r.source_type === 'generated').map((r) => r.source_ref));
    host.innerHTML = this.media.length ? `<div class="cn-refgrid">${this.media.map((m) => `<figure class="cn-ref"><button class="of-img" data-a="ref-lb" data-url="${esc(m.url)}"><img src="${esc(m.thumb_url || m.poster_url || m.url)}" alt="" loading="lazy"></button><figcaption class="small">${esc(m.original_name)}${m.prompt_id ? ` <span class="chip" title="Made from this prompt version">${esc(m.prompt_id)} v${m.prompt_version ?? '?'}</span>` : ''}<br>${refMedia.has(m.id) ? '<span class="chip chip-ok">is a reference</span>' : `<button class="lnk" data-a="ref-media" data-id="${m.id}">use as reference</button>`}</figcaption></figure>`).join('')}</div>` : '<p class="dim small">No generated media attached to this asset. Copy a reference-image prompt above, generate the image in your tool, then import it here.</p>';
  }
  async click(e) {
    const a = e.target.closest('[data-a]'); if (!a) return;
    const act = a.dataset.a, slug = state.slug, id = this.id;
    const done = async (m) => { if (m) toast(m, 'success'); await this.load(true); };
    try {
      switch (act) {
        case 'ref-lb': return openLightbox([{ url: a.dataset.url, caption: this.d.name }], 0);
        case 'generate': return openGenerate({ kind: 'asset', assetId: id });
        case 'import': { const s = await chooseSource(); if (s) { await importMedia({ assetId: id }, s); await this.load(true); } return; }
        case 'bible': { const r = await api.exportProject(slug, 'continuity_bible'); const base = r.url?.replace(/[^/]*$/, ''); this.root.querySelector('.cn-bible').innerHTML = base ? `<a href="${esc(base)}index.html" target="_blank" rel="noopener">Open HTML</a> &middot; <a href="${esc(base)}bible.json" download>bible.json</a>` : esc(r.rel); return toast('Continuity bible exported', 'success'); }
        case 'ref-primary': await api.primaryReference(slug, id, a.dataset.id); return done('Primary reference set (prompts of this asset use it)');
        case 'ref-del': if (!(await confirmDialog({ title: 'Remove this reference?', message: 'The reference record is removed.', confirmLabel: 'Remove', danger: true }))) return; await api.deleteReference(slug, id, a.dataset.id); return done('Reference removed');
        case 'ref-frame': await api.addReference(slug, id, { frame_id: a.dataset.id }); return done('Reference added');
        case 'ref-take': await api.addReference(slug, id, { media_id: a.dataset.id }); return done('Reference added from a take (a video contributes its poster frame)');
        case 'ref-media': await api.addReference(slug, id, { media_id: a.dataset.id }); return done('Reference added');
        case 'canon-save': {
          const f = this.querySelector('.cn-canon').elements, fields = {};
          for (const k of Object.keys(this.d.canon.fields)) fields[k] = { value: f[`v_${k}`].value, locked: f[`l_${k}`].checked };
          await api.putCanon(slug, id, fields); return done('Attributes saved. Prompts using them are now stale.');
        }
        case 'ad-edit': { const v = await formDialog({ title: 'Edit adaptation', message: 'Your text is kept: a newer machine version is stored beside it rather than replacing it.', fields: [{ name: 'text', label: 'Adaptation', type: 'textarea', rows: 6, value: this.ad.adaptation.effective_text }], okLabel: 'Save' }); if (!v) return; await api.putAdaptation(slug, id, { text: v.text }); await this.paintAdapt(); return toast('Adaptation saved', 'success'); }
        case 'ad-approve': await api.adaptationOp(slug, id, 'approve'); await this.paintAdapt(); return toast('Adaptation approved', 'success');
        case 'ad-dismiss': await api.adaptationOp(slug, id, 'dismiss-review'); await this.paintAdapt(); return;
        case 'ad-use': await api.adaptationOp(slug, id, 'activate', { version: Number(a.dataset.v) }); await this.paintAdapt(); return toast('Version activated', 'success');
        case 'ad-activate-pending': { const v = this.ad.adaptation.versions.find((x) => x.needs_review && !x.active); if (!v) return; await api.adaptationOp(slug, id, 'activate', { version: v.version }); await this.paintAdapt(); return; }
        case 'ad-template': { const r = await api.adaptGenerate(slug, { assets: [id], force: true }); await this.paintAdapt(); return toast(r.kept_user?.length ? 'Your own/approved text was kept; nothing replaced it' : `Template adaptation written (${r.stored ?? 0} written)`, 'success'); }
        case 'ad-llm': return this.llm();
        case 'ov-del': await api.deleteWardrobeOverride(slug, a.dataset.id); return done('Override removed');
        case 'ov-add': return this.addOverride();
        default:
      }
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
  }
  async llm() {
    const slug = state.slug, id = this.id;
    const est = await api.adaptGenerate(slug, { assets: [id], force: true, dry_run: true });
    const e = est.estimate || {};
    const v = await dialog({ title: 'Generate the adaptation with the text model?', message: 'The model reinterprets the source in the active style. Locked attributes must survive; rejected output falls back to the template. Your own and approved text is never displaced.', html: `<div class="kv"><span class="k">Assets</span><span class="v">${e.assets ?? e.prompts ?? 1}</span></div><div class="kv"><span class="k">Calls</span><span class="v">${e.calls ?? '?'}</span></div><div class="kv"><span class="k">Estimated cost</span><span class="v">${e.cost_usd == null ? 'unpriced (never guessed)' : '$' + Number(e.cost_usd).toFixed(4)}</span></div>`, fields: e.cost_usd == null ? [{ name: 'allow', label: 'Run even though the cost is unknown', type: 'checkbox', value: false }] : [], okLabel: 'Generate' });
    if (!v) return;
    if (e.cost_usd == null && !v.values.allow) return toast('Not run: the cost is unknown.', 'warn');
    const { job } = await runJob(() => api.adaptGenerate(slug, { assets: [id], force: true, llm: true, allow_unpriced: e.cost_usd == null }), 'adaptations_generate');
    toast(job.status === 'finished' ? 'Adaptation generated' : `Adaptation: ${jobError(job) || job.status}`, job.status === 'finished' ? 'success' : 'error', { timeout: 8000 });
    await this.paintAdapt();
  }
  async addOverride() {
    const shots = this.linkedShots(), vars = this.d.wardrobe_variants || [];
    const v = await formDialog({ title: 'Wardrobe override', message: 'Overrides win over every other wardrobe rule for the chosen shot or scene.', fields: [
      { name: 'scope', label: 'Applies to', type: 'select', value: 'shot', options: [['shot', 'one shot'], ['scene', 'a whole scene']] },
      { name: 'shot', label: 'Shot', type: 'select', options: shots.map((s) => [s, pad4(state.byId.get(s).index)]) },
      { name: 'scene', label: 'Scene', type: 'select', options: sem.scenes.map((s) => [s.id, s.name || s.id]) },
      { name: 'variant', label: 'Wardrobe variant', type: 'select', options: [['', '(none: use the text below)'], ...vars.map((x) => [x.id, x.name])] },
      { name: 'text', label: 'Or describe the wardrobe', type: 'textarea', rows: 2 }], okLabel: 'Save override' });
    if (!v) return;
    await api.addWardrobeOverride(state.slug, { character_id: this.id, scope_type: v.scope, scope_id: v.scope === 'shot' ? v.shot : v.scene, variant_id: v.variant || undefined, text: v.text || undefined });
    toast('Override saved', 'success'); await this.load(true);
  }
}
customElements.define('vs-canon-panel', VsCanonPanel);
export { selectShot, sceneOfShot, tryApi, loadStyles };
