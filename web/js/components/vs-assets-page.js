import { VsElement } from '../util/element.js';
import { esc, icon, debounce } from '../util/dom.js';
import { api } from '../api.js';
import { state, prefs, toast, goEntity } from '../store.js';
import { sem, loadAssets, loadProposals, resolveAsset } from '../sem.js';
import { runAi } from '../ai-run.js';
import { formDialog, dialog } from '../ui.js';
import { ALL_TYPES, TYPE_LABEL, PAGE_TYPES, typePage, hslFor, human } from '../util/fmt.js';
import { clock, tc, clockTime } from '../util/time.js';

const TITLES = { characters: 'Characters', locations: 'Locations', props: 'Props', vehicles: 'Vehicles' };
const STATUSES = ['proposed', 'confirmed', 'rejected'];

/** Asset browser for one asset group (characters / locations / props / vehicles) with merge-proposal queue and audit history tabs. */
class VsAssetsPage extends VsElement {
  init() {
    this.page = this.getAttribute('page');
    this.q = ''; this.type = ''; this.statuses = new Set(prefs.get('assetStatus') || ['proposed', 'confirmed']);
    this.innerHTML = `<div class="ast">
      <div class="ast-bar"><h1>${esc(TITLES[this.page])}</h1><span class="ast-info dim"></span><span class="grow"></span>
        <div class="seg" role="tablist" aria-label="Asset views"><button role="tab" data-t="">Assets</button><button role="tab" data-t="proposals">Merge proposals <span class="np"></span></button><button role="tab" data-t="history">History</button></div></div>
      <div class="ast-tools"></div>
      <div class="ast-body"><div class="ast-main" tabindex="-1"></div><div class="ast-side" hidden></div></div></div>`;
    this.main = this.querySelector('.ast-main'); this.side = this.querySelector('.ast-side');
    this.tools = this.querySelector('.ast-tools');
    ['sem:assets', 'sem:proposals'].forEach((t) => this.sub(t, () => this.paint()));
    this.sub('route', () => this.paint());
    this.sub('job', () => this.paintTools());
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'input', debounce((e) => { if (e.target.matches('.a-q')) { this.q = e.target.value.trim().toLowerCase(); this.paintList(); } }, 120));
    this.listen(this, 'change', (e) => { if (e.target.matches('.a-type')) { this.type = e.target.value; this.paintList(); } });
    this.listen(this, 'keydown', (e) => { const c = e.target.closest?.('.ac'); if (c && e.target === c && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); goEntity(this.page, c.dataset.id); } });
    this.paint();
  }
  get tab() { const e = state.route.entity; return e === 'proposals' || e === 'history' ? e : ''; }
  get types() { return PAGE_TYPES[this.page]; }

  paint() {
    this.querySelectorAll('.ast-bar [role=tab]').forEach((b) => { const on = b.dataset.t === this.tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
    const mine = sem.proposals.filter((p) => this.types.includes(p.type) || (this.page === 'characters' && !Object.values(PAGE_TYPES).flat().includes(p.type)));
    this.querySelector('.np').textContent = mine.length ? `(${mine.length})` : '';
    const n = sem.assets.filter((a) => this.types.includes(a.type));
    this.querySelector('.ast-info').textContent = sem.assetsLoaded ? `${n.filter((a) => a.status !== 'rejected').length} ${TITLES[this.page].toLowerCase()}${n.some((a) => a.status === 'rejected') ? ` · ${n.filter((a) => a.status === 'rejected').length} rejected` : ''}` : 'Loading…';
    const ent = state.route.entity;
    const assetId = !this.tab && ent ? ent : null;
    this.paintTools();
    this.querySelector('.ast-body').classList.toggle('with-side', !!assetId);
    if (this.tab === 'proposals') { this.side.hidden = true; this.paintProposals(mine); }
    else if (this.tab === 'history') { this.side.hidden = true; this.paintHistory(); }
    else { this.paintList(); this.paintSide(assetId); }
  }
  paintTools() {
    if (this.tab) { this.tools.innerHTML = ''; return; }
    const busy = state.job.running;
    this.tools.innerHTML = `<input type="search" class="a-q" placeholder="Search name or description" aria-label="Search assets" value="${esc(this.q)}">
      <span class="chips-f" role="group" aria-label="Status filter">${STATUSES.map((s) => `<button class="btn btn-sm st-btn ${this.statuses.has(s) ? 'on' : ''}" data-st="${s}" aria-pressed="${this.statuses.has(s)}">${s}</button>`).join('')}</span>
      <select class="a-type" aria-label="Asset type"><option value="">${esc(TITLES[this.page])} types</option>${ALL_TYPES.map((t) => `<option value="${t}" ${this.type === t ? 'selected' : ''}>${TYPE_LABEL[t]}</option>`).join('')}<option value="*" ${this.type === '*' ? 'selected' : ''}>All types</option></select>
      <span class="grow"></span>
      <div class="seg seg-sm" role="group" aria-label="View mode"><button class="v-g ${prefs.get('assetsView') !== 'list' ? 'on' : ''}" aria-label="Grid" title="Grid">${icon('grid')}</button><button class="v-l ${prefs.get('assetsView') === 'list' ? 'on' : ''}" aria-label="List" title="List">${icon('list')}</button></div>
      <button class="btn btn-sm" data-a="new">New ${esc(TITLES[this.page].toLowerCase().replace(/s$/, ''))}…</button>
      <button class="btn btn-sm" data-a="discover" ${busy ? 'disabled' : ''} title="Group analysis mentions into proposed assets and merge proposals">Discover assets</button>
      ${this.page === 'locations' ? `<button class="btn btn-sm" data-a="consolidate" ${busy ? 'disabled' : ''} title="Build location profiles">Consolidate locations</button>` : ''}`;
  }
  filtered() {
    const types = this.type === '*' ? ALL_TYPES : this.type ? [this.type] : this.types;
    return sem.assets.filter((a) => types.includes(a.type) && this.statuses.has(a.status) && (!this.q || `${a.name} ${a.description}`.toLowerCase().includes(this.q)));
  }
  paintList() {
    if (this.tab) return;
    if (!sem.assetsLoaded) { this.main.innerHTML = '<div class="skeleton" style="height:100px;margin:6px"></div>'; return; }
    const all = sem.assets.filter((a) => (this.type === '*' ? ALL_TYPES : this.type ? [this.type] : this.types).includes(a.type));
    const list = this.filtered(), view = prefs.get('assetsView') === 'list' ? 'list' : 'grid';
    if (!all.length) {
      const analyzed = [...sem.an.values()].filter((a) => a.exists).length;
      this.main.innerHTML = `<div class="empty-card"><h3>No ${esc(TITLES[this.page].toLowerCase())} yet</h3><p>${analyzed ? `${analyzed} shot${analyzed > 1 ? 's are' : ' is'} analyzed. Run <b>Discover assets</b> to group the characters, locations, props and vehicles they mention into proposed assets (it works without a provider). You can also add assets by hand.` : 'Assets are discovered from shot analysis. Analyze shots first (this needs an image-analysis provider), then run Discover assets. You can also add assets by hand.'}</p>
        <button class="btn btn-primary" data-a="discover">Discover assets</button> <button class="btn" data-a="new">Add one manually</button> ${analyzed ? '' : '<button class="btn" data-a="cfg">Configure a provider</button>'}</div>`;
      return;
    }
    const sel = state.route.entity;
    this.main.className = `ast-main ${view}`;
    this.main.innerHTML = list.length ? list.map((a) => {
      const th = a.thumbnail_url ? `${a.thumbnail_url}` : null, st = a.stats || {};
      return `<div class="ac st-${a.status} ${a.id === sel ? 'sel' : ''}" role="button" tabindex="0" data-id="${esc(a.id)}" aria-label="${esc(a.name)}, ${a.status}">
        <div class="ac-th">${th ? `<img src="${esc(th)}" alt="" loading="lazy">` : `<span class="noimg" style="background:${hslFor(a.id, 22, 22)}">${esc((a.name || '?')[0].toUpperCase())}</span>`}</div>
        <div class="ac-m"><div class="ac-t">${esc(a.name)} ${a.name_edited ? '<i class="mk" title="Renamed by you">✎</i>' : ''}</div>
          <div class="ac-s"><span class="chip st-chip st-${a.status}">${a.status}</span>${this.types.length > 1 || this.type ? `<span class="chip">${esc(TYPE_LABEL[a.type])}</span>` : ''}${a.origin === 'manual' ? '<span class="chip chip-warn">manual</span>' : ''}${a.parent_id ? '<span class="chip" title="variant of ' + esc(a.parent_id) + '">variant</span>' : ''}</div>
          <div class="dim small">${st.shots ?? 0} shot${st.shots === 1 ? '' : 's'}${st.screen_time_seconds ? ` · ${st.screen_time_seconds.toFixed(1)}s on screen` : ''}</div>
          ${view === 'list' && a.description ? `<div class="dim small ac-d">${esc(a.description)}</div>` : ''}</div></div>`;
    }).join('') : '<p class="empty-inline">No assets match the filters (status filter: ' + [...this.statuses].join(', ') + ').</p>';
  }
  async paintSide(id) {
    if (!id) { this.side.hidden = true; this.side.replaceChildren(); this.sideId = null; return; }
    this.side.hidden = false;
    if (this.sideId === id) return;
    this.sideId = id;
    const el = document.createElement('vs-asset-detail'); el.setAttribute('asset', id); el.setAttribute('page', this.page);
    this.side.replaceChildren(el);
  }

  // ------------------------------------------------------------ merge proposals
  paintProposals(list) {
    this.main.className = 'ast-main proposals';
    if (!list.length) {
      this.main.innerHTML = `<div class="empty-card"><h3>No open merge proposals</h3><p>Proposals suggest that two discovered assets are the same character, location, prop or vehicle (label similarity, visual similarity, and an optional text-model verdict). Nothing is ever merged automatically. Run <b>Discover assets</b> after analyzing shots to generate them.</p><button class="btn" data-a="discover">Discover assets</button></div>`; return;
    }
    const side = (x, k) => `<div class="pp-side"><div class="pp-label">${k.toUpperCase()}</div>${x.thumbnail_url ? `<img src="${esc(x.thumbnail_url)}" alt="${esc(x.name)}">` : `<span class="noimg">no image</span>`}<div><a href="#/project/${encodeURIComponent(state.slug)}/${typePage(x.type)}/${esc(x.id)}"><b>${esc(x.name)}</b></a></div><div class="dim small">${esc(TYPE_LABEL[x.type] || x.type)} · <span class="chip st-chip st-${x.status}">${x.status}</span> · ${x.shots} shot${x.shots === 1 ? '' : 's'}</div></div>`;
    this.main.innerHTML = list.map((p) => {
      const r = p.rationale || {}, v = p.llm_verdict;
      return `<article class="pp" data-id="${p.id}" aria-label="Merge proposal ${esc(p.a.name)} and ${esc(p.b.name)}">
        ${side(p.a, 'a')}<div class="pp-mid"><div class="pp-score" title="similarity score"><b>${Math.round(p.score * 100)}%</b><span class="bar"><i style="width:${Math.round(p.score * 100)}%"></i></span></div>
          <ul class="pp-why small">${(r.factors || []).map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
          <div class="dim small">label ${r.label_similarity != null ? r.label_similarity.toFixed(2) : '-'} · visual ${r.visual_similarity != null ? `${r.visual_similarity.toFixed(2)} (${esc((r.visual_kind || '').replace(/-/g, ' '))})` : 'n/a'}${(r.co_occurring_shots || []).length ? ` · <span class="bad">appear together in ${r.co_occurring_shots.length} shot(s)</span>` : ''} · ${esc(p.method)}</div>
          ${v ? `<div class="small">Text model: <span class="chip">${esc(v.verdict)}</span> ${v.confidence != null ? `(${Number(v.confidence).toFixed(2)})` : ''} ${esc(v.reason || '')}</div>` : ''}
          <div class="pp-act"><label class="inl">Keep <select class="pp-keep" aria-label="Which asset survives"><option value="a">A: ${esc(p.a.name)}</option><option value="b">B: ${esc(p.b.name)}</option></select></label>
            <button class="btn btn-sm btn-primary" data-pp="accept">Merge</button><button class="btn btn-sm" data-pp="dismiss">Not the same</button><button class="btn btn-sm" data-pp="compare">Compare images…</button></div></div>${side(p.b, 'b')}</article>`;
    }).join('');
  }
  async compare(p) {
    const [a, b] = await Promise.all([api.asset(state.slug, p.a.id), api.asset(state.slug, p.b.id)]);
    const col = (x) => `<div class="cmp-col"><h4>${esc(x.name)}</h4><div class="cmp-imgs">${[...x.images.map((i) => i.url), ...(x.images.length ? [] : (x.links || []).slice(0, 6).map((l) => l.thumbnail_url))].filter(Boolean).slice(0, 8).map((u) => `<img src="${esc(u)}" alt="">`).join('') || '<span class="noimg">no images</span>'}</div><p class="small dim">${esc(x.description || 'no description')}</p></div>`;
    await dialog({ title: 'Compare', wide: true, html: `<div class="cmp">${col(a.asset)}${col(b.asset)}</div>`, actions: [{ id: 'close', label: 'Close', cancel: true }] });
  }

  // ------------------------------------------------------------ history
  async paintHistory() {
    this.main.className = 'ast-main history';
    this.main.innerHTML = '<div class="skeleton" style="height:80px"></div>';
    try {
      const r = await api.audit(state.slug, { entity_type: 'asset', limit: 300 });
      if (this.tab !== 'history') return;
      this.main.innerHTML = r.entries.length ? `<p class="dim small">Every manual edit to the catalog (rename, merge, link, confirm...) is recorded, newest first. Merged ids stay resolvable.</p><table class="tbl"><thead><tr><th>Time</th><th>Actor</th><th>Operation</th><th>Asset</th><th>Details</th></tr></thead><tbody>${r.entries.map((x) => {
        const a = sem.assetById.get(resolveAsset(x.entity_id)); const page = a ? typePage(a.type) : this.page;
        return `<tr><td class="mono small">${clockTime(x.ts)}<br>${esc((x.ts || '').slice(0, 10))}</td><td>${esc(x.actor)}</td><td><span class="chip">${esc(x.op)}</span></td><td><a href="#/project/${encodeURIComponent(state.slug)}/${page}/${esc(x.entity_id)}">${esc(a?.name || x.entity_id)}</a> <span class="dim small mono">${esc(x.entity_id)}</span>${a && resolveAsset(x.entity_id) !== x.entity_id ? ` <span class="chip">now ${esc(a.name)}</span>` : ''}</td><td><details><summary class="dim small">${esc(JSON.stringify(x.data ?? {}).slice(0, 80))}</summary><pre class="json">${esc(JSON.stringify(x.data ?? {}, null, 1))}</pre></details></td></tr>`;
      }).join('')}</tbody></table>` : '<div class="empty-card"><h3>No history yet</h3><p>Manual catalog edits and discovery events will be listed here.</p></div>';
    } catch (e) { this.main.innerHTML = `<div class="err-box">${esc(e.message)}</div>`; }
  }

  // ------------------------------------------------------------ actions
  async click(e) {
    const tab = e.target.closest('.ast-bar [role=tab]'); if (tab) return goEntity(this.page, tab.dataset.t || null);
    const st = e.target.closest('.st-btn');
    if (st) { const s = st.dataset.st; if (this.statuses.has(s)) this.statuses.delete(s); else this.statuses.add(s); prefs.set('assetStatus', [...this.statuses]); this.paintTools(); return this.paintList(); }
    if (e.target.closest('.v-g')) { prefs.set('assetsView', 'grid'); this.paintTools(); return this.paintList(); }
    if (e.target.closest('.v-l')) { prefs.set('assetsView', 'list'); this.paintTools(); return this.paintList(); }
    const card = e.target.closest('.ac'); if (card) return goEntity(this.page, card.dataset.id);
    const a = e.target.closest('[data-a]');
    if (a) {
      switch (a.dataset.a) {
        case 'discover': return runAi('discover');
        case 'consolidate': return runAi('consolidate');
        case 'cfg': return goEntity('ai', null);
        case 'new': return this.create();
        default: return;
      }
    }
    const pp = e.target.closest('[data-pp]');
    if (pp) {
      const art = pp.closest('.pp'), id = Number(art.dataset.id), p = sem.proposals.find((x) => x.id === id); if (!p) return;
      try {
        if (pp.dataset.pp === 'compare') return this.compare(p);
        if (pp.dataset.pp === 'accept') { const keep = art.querySelector('.pp-keep').value; await api.acceptProposal(state.slug, id, { keep }); toast(`Merged: ${(keep === 'a' ? p.b : p.a).name} is now an alias of ${(keep === 'a' ? p.a : p.b).name}`, 'success'); }
        if (pp.dataset.pp === 'dismiss') { await api.dismissProposal(state.slug, id); toast('Dismissed: it will not be proposed again', 'success'); }
        await Promise.all([loadAssets(), loadProposals()]);
      } catch (er) { toast(er.message, 'error'); }
    }
  }
  async create() {
    const defType = PAGE_TYPES[this.page][0];
    const v = await formDialog({ title: 'New asset', message: 'Manually created assets are confirmed immediately and never overwritten by discovery.', fields: [
      { name: 'type', label: 'Type', type: 'select', value: defType, options: ALL_TYPES.map((t) => [t, TYPE_LABEL[t]]) }, { name: 'name', label: 'Name', required: true }, { name: 'description', label: 'Description', type: 'textarea', rows: 3 }] });
    if (!v) return;
    try { const r = await api.createAsset(state.slug, { type: v.type, name: v.name.trim(), description: v.description.trim() || undefined }); await loadAssets(); toast('Asset created', 'success'); goEntity(typePage(v.type), r.asset.id); } catch (er) { toast(er.message, 'error'); }
  }
}
customElements.define('vs-assets-page', VsAssetsPage);
export { human, clock, tc };
