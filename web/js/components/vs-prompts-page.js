import { VsElement } from '../util/element.js';
import { esc, debounce } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast, navigate, selectShot, goEntity } from '../store.js';
import { sem, sceneOfShot, assetOf, configured } from '../sem.js';
import { prod, loadPrompts, generatePrompts, runJob, jobError, KIND_LABEL, SHOT_KINDS, ASSET_KINDS, profileById } from '../prod.js';
import { dialog, confirmDialog } from '../ui.js';
import { typePage } from '../util/fmt.js';
import { pad4 } from '../util/time.js';

const ROW = 30;
const ALL_KINDS = [...SHOT_KINDS, ...ASSET_KINDS];
/** Prompts: summary, bulk regenerate / polish / approve, batch export, and a virtualized table of every active prompt. */
class VsPromptsPage extends VsElement {
  init() {
    this.f = { kind: '', status: '', stale: false, q: '', scene: '', author: '', target: '', orphaned: '' };
    this.checked = new Set(); this.rows = [];
    this.innerHTML = `<div class="page-pad pr3"><div class="pagehead"><h1>Prompts</h1><span class="dim small">Every active prompt of the project. Open a shot in Production to read its components and copy text.</span></div>
      <div class="pr3-sum panel"></div>
      <div class="pr3-tools"><section class="panel pr3-regen"><h2>Generate or regenerate</h2><div class="pr3-regen-body"></div></section><section class="panel pr3-exp"><h2>Batch export</h2><div class="pr3-exp-body"></div></section></div>
      <section class="panel"><div class="pr3-filters"></div><div class="pr3-bulk"></div>
        <div class="pr3-head" role="row"><span></span><span>Target</span><span>Kind</span><span>Status</span><span>Author</span><span class="r">Chars</span><span>Text</span></div>
        <div class="pr3-scroll" tabindex="0" aria-label="Prompts table"><div class="pr3-spacer"></div></div><div class="small dim pr3-foot"></div></section></div>`;
    this.scroll = this.querySelector('.pr3-scroll'); this.spacer = this.querySelector('.pr3-spacer');
    this.listen(this.scroll, 'scroll', () => this.paintRows());
    this.ro = new ResizeObserver(() => this.paintRows()); this.ro.observe(this.scroll);
    ['prod:prompts', 'prod:status', 'prod:profiles', 'sem:ai', 'sem:scenes'].forEach((t) => this.sub(t, () => this.paintAll()));
    this.sub('job', () => this.paintRegen());
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => this.change(e));
    this.listen(this, 'input', debounce((e) => { if (e.target.matches('.pf-q')) { this.f.q = e.target.value.trim().toLowerCase(); this.apply(); } }, 120));
    this.paintAll();
  }
  cleanup() { this.ro?.disconnect(); }
  paintAll() { this.paintSummary(); this.paintRegen(); this.paintExport(); this.paintFilters(); this.apply(); }
  paintSummary() {
    const ps = prod.prompts, by = (fn) => ps.filter(fn).length;
    const kinds = ALL_KINDS.map((k) => [k, by((p) => p.kind === k)]).filter(([, n]) => n);
    this.querySelector('.pr3-sum').innerHTML = !prod.promptsLoaded ? '<div class="skeleton" style="height:40px"></div>' : `<div class="cont-stats"><span><b>${ps.length}</b> active prompts</span><span><b>${by((p) => p.status === 'draft')}</b> draft</span><span><b class="${by((p) => p.status === 'approved') ? '' : 'dim'}">${by((p) => p.status === 'approved')}</b> approved</span><span><b class="${by((p) => p.status === 'stale') ? 'bad' : 'dim'}">${by((p) => p.status === 'stale')}</b> stale</span><span><b>${by((p) => p.pending_review)}</b> awaiting review</span>${by((p) => p.orphaned) ? `<span title="Profile deleted: filter by Profile, Orphaned"><b class="bad">${by((p) => p.orphaned)}</b> orphaned</span>` : ''}<span><b>${by((p) => p.author === 'user')}</b> edited by you</span><span><b>${by((p) => p.target_type === 'asset')}</b> for assets</span></div>
      <div class="chips-row" style="margin-top:6px">${kinds.map(([k, n]) => `<span class="chip">${esc(KIND_LABEL[k])} ${n}</span>`).join(' ')}</div>`;
  }
  scopeFields(prefix) {
    return `<div class="pr3-scope" role="group" aria-label="Scope"><label class="fld">Scope<select name="${prefix}scope"><option value="all">All shots${prefix === 'g' ? ' and assets' : ''}</option><option value="stale">Stale prompts only</option><option value="scene">One scene</option><option value="range">Shot range</option><option value="sel">Selected shots (${state.multi.size})</option></select></label>
      <label class="fld scope-scene" hidden>Scene<select name="${prefix}scene">${sem.scenes.map((s) => `<option value="${esc(s.id)}">${esc(s.name || s.id)}</option>`).join('')}</select></label>
      <span class="scope-range" hidden><label class="fld">From<select name="${prefix}from">${state.shots.map((s) => `<option value="${esc(s.id)}">${pad4(s.index)}</option>`).join('')}</select></label><label class="fld">To<select name="${prefix}to">${state.shots.map((s, i) => `<option value="${esc(s.id)}" ${i === Math.min(state.shots.length - 1, 9) ? 'selected' : ''}>${pad4(s.index)}</option>`).join('')}</select></label></span></div>`;
  }
  paintRegen() {
    const el = this.querySelector('.pr3-regen-body'); if (!el) return;
    const keep = this.snapshotForm(el);
    const polishOk = configured('text_generation'), busy = state.job.running;
    el.innerHTML = `${this.scopeFields('g')}<fieldset class="pr3-kinds"><legend>Kinds</legend>${ALL_KINDS.map((k) => `<label class="inl"><input type="checkbox" name="gk_${k}" checked> ${esc(KIND_LABEL[k])}</label>`).join(' ')}</fieldset>
      <div class="btns"><button class="btn btn-primary" data-a="regen" ${busy ? 'disabled' : ''}>Regenerate</button>
        <button class="btn" data-a="polish" ${polishOk && !busy ? '' : 'disabled'} title="${polishOk ? 'Polish the filtered prompts with the text model (estimate first)' : 'Polish requires a text provider. Configure one in AI & Providers; everything else works without it.'}">Polish${polishOk ? '' : ' (requires text provider)'}</button></div>
      <p class="small dim">Regenerating is free and deterministic. Your edits and approved prompts are never overwritten: a newer machine version is stored beside them for review.</p>
      <vs-job-bar stages="prompts_generate,prompts_polish" label="Working on prompts"></vs-job-bar>`;
    this.restoreForm(el, keep); this.syncScope(el);
  }
  paintExport() {
    const el = this.querySelector('.pr3-exp-body'); if (!el) return;
    const keep = this.snapshotForm(el), last = this.lastExport;
    el.innerHTML = `${this.scopeFields('e')}<fieldset class="pr3-kinds"><legend>Kinds</legend>${ALL_KINDS.map((k) => `<label class="inl"><input type="checkbox" name="ek_${k}" checked> ${esc(KIND_LABEL[k])}</label>`).join(' ')}</fieldset>
      <label class="fld">Status<select name="estatus"><option value="">any</option><option>draft</option><option>approved</option><option>stale</option></select></label>
      <label class="inl"><input type="checkbox" name="erefs" checked> Include reference image paths</label>
      <div class="btns"><button class="btn btn-primary" data-a="export">Export prompts</button></div>
      <p class="small dim">Writes <span class="mono">prompts.json</span>, <span class="mono">prompts.csv</span>, one text file per kind and one copy-paste file per prompt.</p>
      ${last ? this.exportResult(last) : ''}`;
    this.restoreForm(el, keep); this.syncScope(el);
  }
  exportResult(r) {
    const base = r.url ? r.url.replace(/[^/]*$/, '') : null;
    const files = (r.files || []).map((f) => String(f).split('/').slice(-1)[0]);
    const rel = (r.files || []).map((f) => String(f));
    return `<div class="ok-box"><b>${r.count ?? ''} prompts exported</b> to <span class="mono small">${esc(r.rel)}</span><br>${base ? `<a href="${esc(base)}prompts.json" download>prompts.json</a> &middot; <a href="${esc(base)}prompts.csv" download>prompts.csv</a>` : ''}
      ${files.length ? `<details><summary class="small">${files.length} files</summary><div class="exp-files">${rel.map((f, i) => base ? `<a class="small" href="${esc(base + f.replace(/^.*?exports\/prompts\/[^/]+\//, ''))}" download>${esc(f.replace(/^.*?exports\/prompts\/[^/]+\//, ''))}</a>` : `<span class="small">${esc(files[i])}</span>`).join('')}</div></details>` : ''}</div>`;
  }
  snapshotForm(el) { const o = {}; for (const x of el.querySelectorAll('select,input')) if (x.name) o[x.name] = x.type === 'checkbox' ? x.checked : x.value; return o; }
  restoreForm(el, o) { for (const x of el.querySelectorAll('select,input')) if (x.name in o) { if (x.type === 'checkbox') x.checked = o[x.name]; else x.value = o[x.name]; } }
  syncScope(el) { for (const p of ['g', 'e']) { const s = el.querySelector(`[name=${p}scope]`); if (!s) continue; el.querySelector('.scope-scene').hidden = s.value !== 'scene'; el.querySelector('.scope-range').hidden = s.value !== 'range'; } }
  /** turn a scope form into API selection fields */
  selection(el, p) {
    const v = (n) => el.querySelector(`[name=${p}${n}]`)?.value, scope = v('scope');
    if (scope === 'scene') return { scene_id: v('scene') };
    if (scope === 'range') { const a = state.byId.get(v('from')), b = state.byId.get(v('to')); const [lo, hi] = a.index <= b.index ? [a, b] : [b, a]; return { shots: `${lo.id}-${hi.id}` }; }
    if (scope === 'sel') return { shot_ids: [...state.multi] };
    if (scope === 'stale') return { shot_ids: [...new Set(prod.prompts.filter((x) => x.status === 'stale' && x.target_type === 'shot').map((x) => x.target_id))], _staleOnly: true };
    return {};
  }
  kindsOf(el, p) { return ALL_KINDS.filter((k) => el.querySelector(`[name=${p}k_${k}]`)?.checked); }

  // ------------------------------------------------------------ table
  paintFilters() {
    const el = this.querySelector('.pr3-filters'); const keep = this.querySelector('.pf-q')?.value ?? this.f.q;
    el.innerHTML = `<label class="inl">Kind <select data-f="kind"><option value="">All</option>${ALL_KINDS.map((k) => `<option value="${k}" ${this.f.kind === k ? 'selected' : ''}>${esc(KIND_LABEL[k])}</option>`).join('')}</select></label>
      <label class="inl">Status <select data-f="status"><option value="">All</option>${['draft', 'approved', 'stale'].map((x) => `<option ${this.f.status === x ? 'selected' : ''}>${x}</option>`).join('')}</select></label>
      <label class="inl">Author <select data-f="author"><option value="">All</option><option ${this.f.author === 'machine' ? 'selected' : ''}>machine</option><option ${this.f.author === 'user' ? 'selected' : ''}>user</option></select></label>
      <label class="inl">Scene <select data-f="scene"><option value="">All</option>${sem.scenes.map((s) => `<option value="${esc(s.id)}" ${this.f.scene === s.id ? 'selected' : ''}>${esc(s.name || s.id)}</option>`).join('')}</select></label>
      <label class="inl">Target <select data-f="target"><option value="">Shots and assets</option><option value="shot" ${this.f.target === 'shot' ? 'selected' : ''}>Shots</option><option value="asset" ${this.f.target === 'asset' ? 'selected' : ''}>Assets</option></select></label>
      <label class="inl" title="Prompts built for a generator profile that was deleted">Profile <select data-f="orphaned"><option value="">All</option><option value="yes" ${this.f.orphaned === 'yes' ? 'selected' : ''}>Orphaned (profile deleted)</option><option value="no" ${this.f.orphaned === 'no' ? 'selected' : ''}>Profile exists</option></select></label>
      <label class="inl"><input type="checkbox" data-f="stale" ${this.f.stale ? 'checked' : ''}> stale only</label>
      <input type="search" class="pf-q" placeholder="Search shot id, asset or text" aria-label="Search prompts" value="${esc(keep)}">`;
  }
  apply() {
    const f = this.f;
    this.rows = prod.prompts.filter((p) => (!f.kind || p.kind === f.kind) && (!f.status || p.status === f.status) && (!f.stale || p.status === 'stale') && (!f.author || p.author === f.author) && (!f.orphaned || (f.orphaned === 'yes') === !!p.orphaned) && (!f.target || p.target_type === f.target)
      && (!f.scene || (p.target_type === 'shot' && sceneOfShot(p.target_id)?.id === f.scene)) && (!f.q || `${p.target_id} ${assetOf(p.target_id)?.name || ''} ${p.text}`.toLowerCase().includes(f.q)))
      .sort((a, b) => (a.target_type === b.target_type ? (state.byId.get(a.target_id)?.start ?? 0) - (state.byId.get(b.target_id)?.start ?? 0) || a.target_id.localeCompare(b.target_id) || a.kind.localeCompare(b.kind) : a.target_type === 'shot' ? -1 : 1));
    this.querySelector('.pr3-foot').textContent = `${this.rows.length} of ${prod.prompts.length} prompts${this.checked.size ? ` · ${this.checked.size} checked` : ''}`;
    this.paintBulk(); this.paintRows();
  }
  paintBulk() {
    const n = [...this.checked].filter((id) => prod.prompts.find((p) => p.id === id)).length;
    this.querySelector('.pr3-bulk').innerHTML = `<label class="inl"><input type="checkbox" class="chk-all" aria-label="Check all shown"> check all ${this.rows.length} shown</label><button class="btn btn-sm btn-primary" data-a="approve" ${n ? '' : 'disabled'}>Approve ${n || ''} checked</button><button class="btn btn-sm" data-a="uncheck" ${n ? '' : 'disabled'}>Clear</button><span class="small dim">Stale prompts cannot be approved; regenerate them first.</span>`;
  }
  paintRows() {
    const h = this.scroll.clientHeight || 400, top = this.scroll.scrollTop;
    this.spacer.style.height = `${this.rows.length * ROW}px`;
    const a = Math.max(0, Math.floor(top / ROW) - 3), b = Math.min(this.rows.length - 1, Math.ceil((top + h) / ROW) + 3);
    const slug = encodeURIComponent(state.slug); let html = '';
    for (let i = a; i <= b; i++) {
      const p = this.rows[i], sh = state.byId.get(p.target_id), asset = p.target_type === 'asset' ? assetOf(p.target_id) : null;
      const link = sh ? `<a href="#/project/${slug}/production/${esc(sh.id)}" data-open="${esc(sh.id)}">${pad4(sh.index)} <span class="dim mono small">${esc(sh.id)}</span></a>` : asset ? `<a href="#/project/${slug}/${typePage(asset.type)}/${esc(asset.id)}">${esc(asset.name)}</a>` : esc(p.target_id);
      html += `<div class="pr3-row st-${p.status}" style="top:${i * ROW}px" role="row"><input type="checkbox" data-chk="${esc(p.id)}" ${this.checked.has(p.id) ? 'checked' : ''} aria-label="Check ${esc(p.id)}"><span class="ellip">${link}</span><span class="ellip">${esc(KIND_LABEL[p.kind] || p.kind)}</span>
        <span><span class="chip ${p.status === 'approved' ? 'chip-ok' : p.status === 'stale' ? 'chip-fail' : ''}">${p.status}</span>${p.orphaned ? ` <span class="chip chip-warn" title="The generator profile ${esc(p.profile_id)} was deleted. Regenerate with an existing profile; this prompt is kept for reference.">orphaned</span>` : ''}${p.pending_review ? ' <b class="rv" title="newer machine version waiting">!</b>' : ''}</span><span>${p.author === 'user' ? '&#9998; you' : 'machine'}</span><span class="r mono small">${p.chars}</span><span class="ellip dim" title="${esc(p.text.slice(0, 400))}">${esc(p.text)}</span></div>`;
    }
    this.spacer.innerHTML = html;
  }

  // ------------------------------------------------------------ events
  change(e) {
    const t = e.target;
    if (t.dataset.f) { this.f[t.dataset.f] = t.type === 'checkbox' ? t.checked : t.value; return this.apply(); }
    if (t.dataset.chk) { if (t.checked) this.checked.add(t.dataset.chk); else this.checked.delete(t.dataset.chk); return this.paintBulk(); }
    if (t.matches('.chk-all')) { for (const p of this.rows) { if (t.checked) this.checked.add(p.id); else this.checked.delete(p.id); } this.paintRows(); return this.paintBulk(); }
    if (t.name?.endsWith('scope')) this.syncScope(t.closest('div[class^=pr3-]') || this);
  }
  async click(e) {
    const open = e.target.closest('[data-open]'); if (open) { selectShot(open.dataset.open, { origin: 'prompts' }); return; }
    const a = e.target.closest('[data-a]'); if (!a) return;
    const act = a.dataset.a;
    try {
      if (act === 'uncheck') { this.checked.clear(); this.paintRows(); return this.paintBulk(); }
      if (act === 'approve') return this.approve();
      if (act === 'regen') return this.regen(a);
      if (act === 'polish') return this.polish();
      if (act === 'export') return this.export(a);
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
  }
  async approve() {
    const ids = [...this.checked].map((id) => prod.prompts.find((p) => p.id === id)).filter(Boolean);
    let ok = 0, skipped = 0, firstErr = '';
    for (const p of ids) { if (p.status === 'approved') { continue; } try { await api.promptOp(state.slug, p.id, 'approve'); ok++; } catch (er) { skipped++; firstErr ||= er.message; } }
    toast(`${ok} approved${skipped ? `, ${skipped} skipped (${firstErr})` : ''}`, skipped ? 'warn' : 'success', { timeout: 7000 });
    this.checked.clear(); await loadPrompts();
  }
  async regen(btn) {
    const el = this.querySelector('.pr3-regen-body'), sel = this.selection(el, 'g'), kinds = this.kindsOf(el, 'g');
    if (!kinds.length) return toast('Pick at least one kind', 'warn');
    const body = { kinds, ...sel }; delete body._staleOnly;
    if (sel._staleOnly) {
      const staleAssets = prod.prompts.some((x) => x.status === 'stale' && x.target_type === 'asset');
      if (!sel.shot_ids.length && !staleAssets) return toast('There are no stale prompts', 'info');
      body.assets = staleAssets; if (!sel.shot_ids.length) { body.shot_ids = []; body.kinds = kinds.filter((k) => ASSET_KINDS.includes(k)); }
      else if (!staleAssets) body.kinds = kinds.filter((k) => SHOT_KINDS.includes(k));
    } else if (sel.scene_id || sel.shots || sel.shot_ids) body.assets = true;
    const dry = await api.promptsGenerate(state.slug, { ...body, dry_run: true });
    if (!(await confirmDialog({ title: 'Regenerate prompts?', message: `${dry.targets} target${dry.targets === 1 ? '' : 's'} (${dry.shots} shots, ${dry.assets} assets), ${kinds.length} kind${kinds.length === 1 ? '' : 's'}. Free and deterministic. Edited and approved prompts are kept; new text is stored beside them.`, confirmLabel: 'Regenerate' }))) return;
    btn.disabled = true; await generatePrompts(body); btn.disabled = false;
  }
  async polish() {
    const ids = this.rows.filter((p) => !this.f.status || true).map((p) => p.id).slice(0, 50);
    const target = this.checked.size ? [...this.checked] : ids;
    const est = (await api.promptsPolish(state.slug, { ids: target, dry_run: true })).estimate || {};
    const v = await dialog({ title: 'Polish prompts?', message: `A text model rewrites ${est.prompts ?? target.length} prompts for fluency (the filtered list, at most 50, or your checked rows). Locked attributes and names must survive or the result is refused. Already polished prompts are skipped.`, html: `<div class="kv"><span class="k">Calls</span><span class="v">${est.calls ?? '?'}</span></div><div class="kv"><span class="k">Tokens in / out</span><span class="v">${est.input_tokens ?? '?'} / ${est.output_tokens ?? '?'}</span></div><div class="kv"><span class="k">Estimated cost</span><span class="v">${est.cost_usd == null ? 'unpriced (never guessed)' : '$' + Number(est.cost_usd).toFixed(4)}</span></div>`, fields: est.cost_usd == null ? [{ name: 'allow', label: 'Run even though the cost is unknown', type: 'checkbox', value: false }] : [], okLabel: 'Polish' });
    if (!v) return;
    if (est.cost_usd == null && !v.values.allow) return toast('Not run: the cost is unknown.', 'warn');
    const { job } = await runJob(() => api.promptsPolish(state.slug, { ids: target, allow_unpriced: est.cost_usd == null }), 'prompts_polish');
    toast(job.status === 'finished' ? 'Polish finished' : `Polish: ${jobError(job) || job.status}`, job.status === 'finished' ? 'success' : 'error', { timeout: 8000 });
    loadPrompts();
  }
  async export(btn) {
    const el = this.querySelector('.pr3-exp-body'), sel = this.selection(el, 'e'), kinds = this.kindsOf(el, 'e');
    if (!kinds.length) return toast('Pick at least one kind', 'warn');
    const body = { kinds, with_refs: el.querySelector('[name=erefs]').checked, status: el.querySelector('[name=estatus]').value || undefined, ...sel }; delete body._staleOnly;
    if (sel._staleOnly) body.status = 'stale';
    btn.disabled = true;
    try { const r = await api.promptsExport(state.slug, body); this.lastExport = r; this.paintExport(); toast(`${r.count ?? ''} prompts exported`, 'success'); } finally { btn.disabled = false; }
  }
}
customElements.define('vs-prompts-page', VsPromptsPage);
export { navigate, goEntity, profileById };
