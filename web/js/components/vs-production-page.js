import { VsElement } from '../util/element.js';
import { esc, isTyping, debounce } from '../util/dom.js';
import { api } from '../api.js';
import { state, bus, prefs, navigate, selectShot, thumbUrl, toast, selectedShot } from '../store.js';
import { sem, sceneOfShot, analysisOf } from '../sem.js';
import { prod, shotStatus, dotState, STATUS_LABEL, profileById, sessionProfile, setSessionProfile, styleById, generatePrompts, promptsOf } from '../prod.js';
import { copyText } from '../util/clip.js';
import { tc, pad4, dur } from '../util/time.js';
import { confirmDialog } from '../ui.js';

const CELL = 76;
const STATUSES = [['', 'All statuses'], ['none', 'No prompt'], ['draft', 'Prompt draft'], ['approved', 'Prompt approved'], ['stale', 'Prompt stale'], ['take', 'Take chosen'], ['notake', 'No chosen take']];
const dotCls = (id) => `dot-${dotState(id)}`;

/** Production workspace: the original next to prompts, takes and comparison for one shot, with a filmstrip and filters. */
class VsProductionPage extends VsElement {
  init() {
    this.f = { scene: prefs.get('prodScene') || '', status: prefs.get('prodStatus') || '' };
    this.innerHTML = `<div class="prod">
      <div class="prod-bar"></div>
      <div class="prod-filters"></div>
      <div class="prod-strip" role="listbox" aria-label="Shots" tabindex="0"><div class="prod-strip-spacer"></div></div>
      <div class="prod-banners"></div>
      <div class="prod-body">
        <div class="prod-col prod-left">
          <vs-original-ref></vs-original-ref>
          <div class="prod-cont"></div>
          <vs-gen-jobs></vs-gen-jobs>
          <vs-takes-panel></vs-takes-panel>
          <vs-val-panel></vs-val-panel>
          <vs-compare-panel></vs-compare-panel>
        </div>
        <div class="prod-col prod-right"><vs-prompt-panel target-type="shot"></vs-prompt-panel></div>
      </div></div>`;
    this.strip = this.querySelector('.prod-strip'); this.spacer = this.querySelector('.prod-strip-spacer');
    this.listen(this.strip, 'scroll', () => this.paintStrip());
    this.listen(this.strip, 'click', (e) => { const c = e.target.closest('.pcell'); if (c) selectShot(c.dataset.id, { origin: 'prod' }); });
    this.listen(this.strip, 'keydown', (e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); this.step(e.key === 'ArrowLeft' ? -1 : 1); } });
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => this.change(e));
    this.listen(document, 'keydown', (e) => this.key(e));
    this.ro = new ResizeObserver(() => this.paintStrip()); this.ro.observe(this.strip);
    this.sub('selection', () => this.onSelect());
    this.sub('shots', () => { this.paintAll(); });
    ['prod:prompts', 'prod:takes'].forEach((t) => this.sub(t, () => { this.paintBar(); this.paintStrip(); this.paintBanners(); }));
    ['prod:styles', 'prod:profiles', 'sem:ai'].forEach((t) => this.sub(t, () => { this.paintBar(); this.paintFilters(); this.paintBanners(); }));
    ['prod:continuity', 'sem:analysis', 'sem:scenes'].forEach((t) => this.sub(t, () => { this.paintBar(); this.paintCont(); this.paintFilters(); }));
    this.sub('prod:style', () => this.loadStyleOverride());
    this.sub('project', (e) => { if (['loaded', 'updated'].includes(e.kind)) this.paintAll(); });
    this.onSelect(true);
  }
  cleanup() { this.ro?.disconnect(); }
  get shot() { return selectedShot(); }
  list() {
    const { scene, status } = this.f;
    return state.shots.filter((s) => {
      if (scene && sceneOfShot(s.id)?.id !== scene) return false;
      if (status) { const st = shotStatus(s.id); const key = status === 'take' ? st.take : status === 'notake' ? !st.take : st.key === status && !(status === 'none' && false); if (!key) return false; }
      return true;
    });
  }
  paintAll() { this.paintBar(); this.paintFilters(); this.paintStrip(); this.paintCont(); this.paintBanners(); this.syncChildren(); }
  onSelect(first) {
    const sh = this.shot; this.override = null;
    this.syncChildren(); this.paintBar(); this.paintCont(); this.scrollToSel(first); this.paintStrip();
    this.loadStyleOverride(); this.wardrobe = null;
    if (first) { this.paintFilters(); this.paintBanners(); }
    void sh;
  }
  syncChildren() {
    const id = this.shot?.id || null;
    this.querySelector('vs-prompt-panel')?.setTarget('shot', id);
    this.querySelector('vs-gen-jobs')?.setShot(id);
    this.querySelector('vs-takes-panel')?.setShot(id);
    this.querySelector('vs-compare-panel')?.setShot(id);
  }
  async loadStyleOverride() {
    const id = this.shot?.id; if (!id || !state.slug) return;
    try { const r = await api.shotStyle(state.slug, id); if (id !== this.shot?.id) return; this.override = r; this.paintBar(); this.paintFilters(); } catch { /* optional */ }
  }

  // ------------------------------------------------------------ painting
  paintBar() {
    const sh = this.shot, bar = this.querySelector('.prod-bar'); if (!bar) return;
    if (!sh) { bar.innerHTML = '<span class="dim">No shots in this project yet. Run detection from the Overview page.</span>'; return; }
    const list = this.list(), i = list.findIndex((s) => s.id === sh.id), sc = sceneOfShot(sh.id), an = analysisOf(sh.id), st = shotStatus(sh.id);
    const eff = this.override?.effective, ov = this.override?.override;
    const take = st.chosen.map((t) => `${t.kind} #${t.take_no}`).join(', ');
    bar.innerHTML = `<div class="btn-pair"><button class="btn" data-a="prev" aria-label="Previous shot (K or Left arrow)" title="Previous shot (K / &larr;)" ${i <= 0 && list.length ? 'disabled' : ''}>&#9664;</button><button class="btn" data-a="next" aria-label="Next shot (J or Right arrow)" title="Next shot (J / &rarr;)" ${i >= list.length - 1 ? 'disabled' : ''}>&#9654;</button></div>
      <div class="prod-title"><h2>Shot ${pad4(sh.index)} <span class="dim mono small">${esc(sh.id)}</span></h2>
        <div class="small dim">${tc(sh.start, false)}&ndash;${tc(sh.end, false)} &middot; ${dur(sh.duration)}${sc ? ` &middot; <a href="#/project/${encodeURIComponent(state.slug)}/scenes/${esc(sc.id)}">${esc(sc.name || sc.id)}</a>` : ''}${an.exists && an.loc ? ` &middot; ${esc(an.loc)}` : ''}${an.exists && an.chars?.length ? ` &middot; ${esc(an.chars.map((c) => c.label).join(', '))}` : ''}</div></div>
      <div class="prod-status" role="status" aria-label="Generation status">
        <span class="sdot ${dotCls(sh.id)}" aria-hidden="true"></span><b>${esc(STATUS_LABEL[dotState(sh.id)])}</b>
        <span class="dim small">${st.n ? `${st.approved}/${st.n} approved` : ''}${st.stale ? `, ${st.stale} stale` : ''}${st.review ? `, ${st.review} to review` : ''} &middot; ${st.takes ? `${st.takes} take${st.takes > 1 ? 's' : ''}${take ? ` (chosen: ${esc(take)})` : ', none chosen'}` : 'no takes'}</span></div>
      <span class="grow"></span>
      ${ov ? `<span class="chip chip-warn" title="This shot overrides the project style">override: ${esc(eff?.name || '')}</span>` : ''}`;
  }
  paintFilters() {
    const el = this.querySelector('.prod-filters'); if (!el) return;
    const scenes = sem.scenes;
    const prof = (cls, label, pred) => {
      const cur = sessionProfile(cls), opts = prod.profiles.filter(pred);
      return `<label class="inl small">${label} <select class="p-prof" name="p_prof_${cls}" data-cls="${cls}" aria-label="${label} profile for this session">${opts.map((p) => `<option value="${esc(p.id)}" ${p.id === cur ? 'selected' : ''}>${esc(p.name)}${p.id === prod.profileDefaults[cls] ? ' (project default)' : ''}</option>`).join('')}</select></label>`;
    };
    const n = this.list().length, ov = this.override?.override, genOpen = !!el.querySelector('.prod-gen[open]');
    el.innerHTML = `<label class="inl small">Scene <select class="f-scene" name="f_scene" aria-label="Filter by scene"><option value="">All scenes</option>${scenes.map((s) => `<option value="${esc(s.id)}" ${s.id === this.f.scene ? 'selected' : ''}>${esc(s.name || s.id)} (${s.shot_count})</option>`).join('')}</select></label>
      <label class="inl small">Status <select class="f-status" name="f_status" aria-label="Filter by status">${STATUSES.map(([v, l]) => `<option value="${v}" ${v === this.f.status ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="inl small"><input type="checkbox" class="f-stale" name="f_stale" ${this.f.status === 'stale' ? 'checked' : ''}> stale only</label>
      <span class="small dim">${n}/${state.shots.length}</span>
      <span class="grow"></span><details class="prod-gen" ${genOpen ? 'open' : ''}><summary class="small" title="Style of this shot and the generator profiles used for prompts">Style &amp; generator <span class="dim">${esc(styleById(ov?.style_id ?? ov ?? prod.activeStyle)?.name || 'project style')}</span></summary><div class="prod-gen-pop">
      <label class="inl small" title="Style used for this shot's prompts">Style
        <select class="p-style" name="p_style" aria-label="Style for this shot"><option value="">${esc(styleById(prod.activeStyle)?.name || prod.activeStyle || 'project style')} (project)</option>${prod.styles.filter((s) => s.id !== prod.activeStyle).map((s) => `<option value="${esc(s.id)}" ${ov?.style_id === s.id || ov === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
      ${prof('image', 'Image', (p) => p.media === 'image')}${prof('video', 'Video', (p) => p.media === 'video')}${prof('t2v', 'T2V', (p) => p.media === 'video')}
      <a class="small" href="#/project/${encodeURIComponent(state.slug)}/profiles" title="Edit generator profiles">profiles</a></div></details>
      <span class="small dim kbd-hint" title="Keyboard">&#8592;/&#8594; or K/J: shots &middot; Space: play original &middot; C: copy prompt</span>`;
  }
  paintBanners() {
    const el = this.querySelector('.prod-banners'); if (!el) return;
    const out = [];
    if (!state.shots.length) out.push('<div class="empty-card"><h3>No shots yet</h3><p>Run shot detection from the Overview page first.</p></div>');
    else if (prod.stylesLoaded && !prod.activeStyle) out.push(`<div class="warn-box"><b>No style selected.</b> Prompts are written in the project style. <a class="btn btn-sm btn-primary" href="#/project/${encodeURIComponent(state.slug)}/styles">Choose a style</a></div>`);
    else if (prod.promptsLoaded && !prod.prompts.length && state.shots.length) out.push(`<div class="empty-card"><h3>No prompts yet</h3><p>Production prompts are assembled from the shot analysis, canon and the project style. This is deterministic and free; no AI provider is needed.</p><button class="btn btn-primary" data-a="genall" ${state.job.running ? 'disabled' : ''}>Generate prompts for all ${state.shots.length} shots</button> <vs-job-bar stages="prompts_generate" label="Generating prompts"></vs-job-bar></div>`);
    el.innerHTML = out.join('');
  }
  paintCont() {
    const el = this.querySelector('.prod-cont'), sh = this.shot; if (!el) return;
    if (!sh) { el.innerHTML = ''; return; }
    const c = prod.contByShot.get(sh.id), fs = prod.contFindings.filter((f) => f.shot_id === sh.id);
    const slug = encodeURIComponent(state.slug);
    if (!prod.continuityLoaded) { el.innerHTML = ''; return; }
    const reqs = c?.requirements || [], warns = [...(c?.warnings || []), ...fs.filter((f) => !(c?.warnings || []).some((w) => w.message === f.message))];
    el.innerHTML = `<details class="cont3" ${warns.length || reqs.length ? 'open' : ''}><summary>Continuity <span class="dim small">${warns.length ? `${warns.length} note${warns.length > 1 ? 's' : ''}` : ''}${warns.length && reqs.length ? ', ' : ''}${reqs.length ? `${reqs.length} carried-over requirement${reqs.length > 1 ? 's' : ''}` : ''}${!warns.length && !reqs.length ? 'nothing to match' : ''}</span></summary>
      ${c?.skipped_reason ? `<p class="dim small">${esc(c.skipped_reason)}</p>` : ''}
      ${warns.map((f) => `<div class="cont-f sev-${esc(f.severity || 'info')}"><span class="chip ${f.severity === 'warning' ? 'chip-warn' : ''}">${esc(f.severity || 'info')}</span> ${esc(f.message)} <span class="basis basis-${esc(f.basis || 'unknown')}" title="${f.basis === 'observed' ? 'Both shots directly observed' : 'At least one side is an inference'}">${esc(f.basis || '')}</span></div>`).join('')}
      ${reqs.length ? `<h4>Must match the previous shot${c.prev_shot_id ? ` (<a href="#/project/${slug}/production/${esc(c.prev_shot_id)}">${esc(c.prev_shot_id)}</a>)` : ''}</h4><ul class="cont-req">${reqs.map((r) => `<li><span class="chip">${esc(r.kind)}</span> ${esc(r.text)} <span class="basis basis-${esc(r.basis || 'unknown')}">${esc(r.basis || '')}</span></li>`).join('')}</ul>` : ''}
      <details class="ward3"><summary class="small">Wardrobe resolution</summary><div class="ward-body small dim">Loading…</div></details>
      <a class="small" href="#/project/${slug}/continuity">Open the continuity report</a></details>`;
    const w = el.querySelector('.ward3'); w.addEventListener('toggle', () => { if (w.open) this.loadWardrobe(); });
  }
  async loadWardrobe() {
    const id = this.shot?.id, body = this.querySelector('.ward-body'); if (!id || !body) return;
    try {
      const r = await api.shotWardrobe(state.slug, id); if (id !== this.shot?.id) return;
      body.innerHTML = r.wardrobe.length ? `<ul>${r.wardrobe.map((x) => `<li><b>${esc(x.character?.name || x.character || '')}</b>: ${esc(x.text || 'unknown')} <span class="basis basis-${esc(x.basis)}">${esc(x.basis)}</span> <span class="dim">${esc(typeof x.source === 'string' ? x.source : x.source?.type ? `${x.source.type}${x.source.id ? ' ' + x.source.id : ''}` : '')}</span></li>`).join('')}</ul>` : '<p class="dim">No characters with wardrobe in this shot.</p>';
      body.insertAdjacentHTML('beforeend', `<details><summary>Resolution order</summary><ol>${r.rules.map((x) => `<li>${esc(x)}</li>`).join('')}</ol></details>`);
    } catch (e) { body.innerHTML = `<div class="err-box">${esc(e.message)}</div>`; }
  }

  // ------------------------------------------------------------ filmstrip (virtualized)
  paintStrip() {
    const list = this.list(), w = this.strip.clientWidth || 600;
    this.spacer.style.width = `${list.length * CELL}px`;
    const x0 = this.strip.scrollLeft, a = Math.max(0, Math.floor(x0 / CELL) - 2), b = Math.min(list.length - 1, Math.ceil((x0 + w) / CELL) + 2);
    const sel = state.selected; let html = '';
    for (let i = a; i <= b; i++) {
      const s = list[i], th = thumbUrl(s), st = shotStatus(s.id);
      html += `<button class="pcell ${s.id === sel ? 'sel' : ''}" style="left:${i * CELL}px" role="option" aria-selected="${s.id === sel}" data-id="${esc(s.id)}" title="Shot ${pad4(s.index)} · ${esc(STATUS_LABEL[dotState(s.id)])}${st.stale ? ' (stale)' : ''}">
        ${th ? `<img src="${esc(th)}" alt="" loading="lazy" decoding="async">` : '<span class="noimg"></span>'}<span class="pn">${pad4(s.index)}</span><span class="pdot ${dotCls(s.id)}"></span>${st.take ? '<b class="pstar">&#9733;</b>' : ''}${st.stale ? '<b class="pstale">!</b>' : ''}</button>`;
    }
    this.spacer.innerHTML = html;
  }
  scrollToSel(instant) {
    const list = this.list(), i = list.findIndex((s) => s.id === state.selected); if (i < 0) return;
    const x = i * CELL, w = this.strip.clientWidth;
    if (x < this.strip.scrollLeft + 8 || x + CELL > this.strip.scrollLeft + w - 8) this.strip.scrollTo({ left: Math.max(0, x - w / 2 + CELL / 2), behavior: instant ? 'auto' : 'smooth' });
  }

  // ------------------------------------------------------------ navigation + actions
  step(d) {
    const list = this.list(); if (!list.length) return;
    const i = list.findIndex((s) => s.id === state.selected);
    let n;
    if (i >= 0) n = list[Math.max(0, Math.min(list.length - 1, i + d))];
    else { const idx = state.shots.findIndex((s) => s.id === state.selected); n = d > 0 ? list.find((s) => state.shots.indexOf(s) > idx) || list.at(-1) : [...list].reverse().find((s) => state.shots.indexOf(s) < idx) || list[0]; }
    if (n && n.id !== state.selected) selectShot(n.id, { origin: 'prod' });
  }
  key(e) {
    if (state.route.page !== 'production' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTyping()) return;
    if (document.querySelector('vs-confirm:not([hidden]),vs-dialog:not([hidden]),vs-lightbox:not([hidden]),vs-file-browser:not([hidden]),vs-shortcuts:not([hidden]),vs-gen-modal:not([hidden])')) return;
    const k = e.key;
    if (k === 'ArrowRight' || k === 'j' || k === 'J') { e.preventDefault(); this.step(1); }
    else if (k === 'ArrowLeft' || k === 'k' || k === 'K') { e.preventDefault(); this.step(-1); }
    else if (k === ' ' && !['BUTTON', 'A', 'SELECT', 'SUMMARY'].includes(document.activeElement?.tagName)) { e.preventDefault(); bus.emit('player:cmd', { cmd: 'toggle' }); }
    else if (k === 'c' || k === 'C') { const p = this.querySelector('vs-prompt-panel')?.curPrompt; if (p) { e.preventDefault(); copyText(p.text, 'the prompt'); } }
  }
  async click(e) {
    const a = e.target.closest('[data-a]'); if (!a) return;
    if (a.dataset.a === 'prev') return this.step(-1);
    if (a.dataset.a === 'next') return this.step(1);
    if (a.dataset.a === 'genall') { a.disabled = true; await generatePrompts({}); this.paintBanners(); }
  }
  async change(e) {
    const t = e.target;
    if (t.matches('.f-scene')) { this.f.scene = t.value; prefs.set('prodScene', t.value); this.paintFilters(); this.paintStrip(); }
    else if (t.matches('.f-status')) { this.f.status = t.value; prefs.set('prodStatus', t.value); this.paintFilters(); this.paintStrip(); }
    else if (t.matches('.f-stale')) { this.f.status = t.checked ? 'stale' : ''; prefs.set('prodStatus', this.f.status); this.paintFilters(); this.paintStrip(); }
    else if (t.matches('.p-prof')) { setSessionProfile(t.dataset.cls, t.value === prod.profileDefaults[t.dataset.cls] ? null : t.value); toast('Session profile changed. Regenerate prompts to fit the new profile.', 'info', { timeout: 3000 }); }
    else if (t.matches('.p-style')) {
      const sh = this.shot; if (!sh) return;
      try { await api.setShotStyle(state.slug, sh.id, t.value || null); toast(t.value ? 'Style override set. This shot\'s prompts are now stale; regenerate them.' : 'Style override removed. Regenerate this shot\'s prompts.', 'warn', { timeout: 6000 }); this.loadStyleOverride(); } catch (er) { toast(er.message, 'error'); }
    }
  }
}
customElements.define('vs-production-page', VsProductionPage);
export { navigate, confirmDialog, debounce, promptsOf, profileById };
