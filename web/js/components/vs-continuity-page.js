import { VsElement } from '../util/element.js';
import { esc, debounce } from '../util/dom.js';
import { api } from '../api.js';
import { state, navigate, thumbUrl, toast, selectShot, goEntity } from '../store.js';
import { sem, sceneOfShot } from '../sem.js';
import { prod, loadContinuity } from '../prod.js';
import { human } from '../util/fmt.js';
import { pad4 } from '../util/time.js';

const SEV = ['warning', 'info'];
/** Continuity report: findings grouped by scene and severity; click a finding to open that shot in Production. */
class VsContinuityPage extends VsElement {
  init() {
    this.f = { sev: '', kind: '', basis: '', scene: '', q: '' };
    this.tab = state.route.entity === 'validation' ? 'validation' : 'report';
    this.innerHTML = `<div class="page-pad cont"><div class="seg cont-tabs" role="tablist" aria-label="Continuity views"><button role="tab" data-ct="report">Shot-to-shot continuity</button><button role="tab" data-ct="validation">Take validation</button></div><div class="cont-val" hidden><div class="pagehead"><h1>Take validation</h1><span class="dim small">Do the generated takes match the original shots and each other? Observed measurements are labelled apart from model inferences; unknown is never a pass.</span></div><vs-val-report></vs-val-report></div><div class="cont-rep"><div class="pagehead"><h1>Continuity</h1><span class="dim small">What must match between neighbouring shots of a scene. Deterministic: the same analysis always gives the same report.</span><span class="grow"></span>
      <button class="btn" data-a="refresh">Refresh</button><button class="btn" data-a="bible">Export continuity bible</button></div>
      <div class="cont-sum"></div><div class="cont-filters"></div><div class="cont-list"></div><div class="cont-bible"></div></div></div>`;
    ['prod:continuity', 'sem:scenes'].forEach((t) => this.sub(t, () => this.paint()));
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => { const k = e.target.dataset.f; if (k) { this.f[k] = e.target.value; this.paintList(); } });
    this.listen(this, 'input', debounce((e) => { if (e.target.matches('.cf-q')) { this.f.q = e.target.value.trim().toLowerCase(); this.paintList(); } }, 120));
    this.listen(this, 'click', (e) => { const t = e.target.closest('[data-ct]'); if (t) goEntity('continuity', t.dataset.ct === 'validation' ? 'validation' : null); });
    this.sub('route', () => { this.tab = state.route.entity === 'validation' ? 'validation' : 'report'; this.paintTab(); });
    if (!prod.continuityLoaded) loadContinuity();
    this.paintTab();
    this.paint();
  }
  paintTab() {
    this.querySelectorAll('[data-ct]').forEach((b) => { const on = b.dataset.ct === this.tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
    this.querySelector('.cont-val').hidden = this.tab !== 'validation'; this.querySelector('.cont-rep').hidden = this.tab === 'validation';
  }
  paint() {
    const r = prod.continuity, sum = this.querySelector('.cont-sum');
    if (!prod.continuityLoaded) { sum.innerHTML = '<div class="skeleton" style="height:60px"></div>'; return; }
    const s = r.summary || {};
    sum.innerHTML = `<div class="panel cont-stats"><span><b>${s.shots}</b> shots</span><span><b>${s.compared}</b> compared with a neighbour</span><span><b class="${s.warnings ? 'warn-t' : ''}">${s.warnings}</b> warnings</span><span><b>${s.info}</b> notes</span><span><b>${s.requirements}</b> carried-over requirements</span>
      <span class="dim small">${Object.entries(s.by_kind || {}).map(([k, v]) => `${esc(human(k))}: ${v}`).join(' · ')}</span></div>
      <p class="small dim">${esc(r.note || '')}</p>${s.compared < s.shots * 0.5 ? `<div class="warn-box small">Only ${s.compared} of ${s.shots} shots could be compared: shots need a scene and an analysis. Run <a href="#/project/${encodeURIComponent(state.slug)}/scenes">scene identification</a> and shot analysis for a fuller report.</div>` : ''}`;
    const kinds = [...new Set(r.findings.map((f) => f.kind))], scenes = sem.scenes.filter((sc) => r.findings.some((f) => f.scene_id === sc.id));
    this.querySelector('.cont-filters').innerHTML = `<label class="inl">Severity <select data-f="sev"><option value="">All</option>${SEV.map((x) => `<option ${this.f.sev === x ? 'selected' : ''}>${x}</option>`).join('')}</select></label>
      <label class="inl">Kind <select data-f="kind"><option value="">All</option>${kinds.map((x) => `<option value="${esc(x)}" ${this.f.kind === x ? 'selected' : ''}>${esc(human(x))}</option>`).join('')}</select></label>
      <label class="inl" title="observed: both shots directly observed. inferred: at least one side is an inference">Basis <select data-f="basis"><option value="">All</option><option ${this.f.basis === 'observed' ? 'selected' : ''}>observed</option><option ${this.f.basis === 'inferred' ? 'selected' : ''}>inferred</option></select></label>
      <label class="inl">Scene <select data-f="scene"><option value="">All</option>${scenes.map((sc) => `<option value="${esc(sc.id)}" ${this.f.scene === sc.id ? 'selected' : ''}>${esc(sc.name || sc.id)}</option>`).join('')}</select></label>
      <input type="search" class="cf-q" placeholder="Search messages" aria-label="Search findings" value="${esc(this.f.q)}">`;
    this.paintList();
  }
  paintList() {
    const el = this.querySelector('.cont-list'); if (!prod.continuityLoaded) return;
    const { sev, kind, basis, scene, q } = this.f;
    const fs = prod.contFindings.filter((f) => (!sev || f.severity === sev) && (!kind || f.kind === kind) && (!basis || f.basis === basis) && (!scene || f.scene_id === scene) && (!q || f.message.toLowerCase().includes(q)));
    if (!prod.contFindings.length) { el.innerHTML = '<div class="empty-card"><h3>No continuity findings</h3><p>Nothing differs between neighbouring shots of a scene, or there is not enough analysis yet to compare them.</p></div>'; return; }
    if (!fs.length) { el.innerHTML = '<p class="empty-inline">No findings match the filters.</p>'; return; }
    const groups = new Map();
    for (const f of fs) { const k = f.scene_id || '(no scene)'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(f); }
    const slug = encodeURIComponent(state.slug);
    el.innerHTML = [...groups].map(([sid, list]) => {
      const sc = sem.sceneById.get(sid), warn = list.filter((f) => f.severity === 'warning').length;
      return `<section class="panel cont-grp"><h3>${sc ? `<a href="#/project/${slug}/scenes/${esc(sid)}">${esc(sc.name || sid)}</a>` : esc(sid)} <span class="dim small">${list.length} finding${list.length > 1 ? 's' : ''}${warn ? `, <span class="warn-t">${warn} warning${warn > 1 ? 's' : ''}</span>` : ''}</span></h3>
        ${list.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'warning' ? -1 : 1)).map((f) => this.row(f)).join('')}</section>`;
    }).join('');
  }
  row(f) {
    const sh = state.byId.get(f.shot_id), pv = state.byId.get(f.prev_shot_id);
    const th = (s) => (s && thumbUrl(s) ? `<img src="${esc(thumbUrl(s))}" alt="" loading="lazy">` : '<span class="noimg"></span>');
    return `<button class="cf sev-${esc(f.severity)}" data-shot="${esc(f.shot_id)}" aria-label="${esc(f.severity)}: ${esc(f.message)}. Open shot ${esc(f.shot_id)} in Production">
      <span class="cf-th">${th(pv)}<i>&rarr;</i>${th(sh)}</span>
      <span class="cf-m"><span class="chip ${f.severity === 'warning' ? 'chip-warn' : ''}">${esc(f.severity)}</span> <span class="chip">${esc(human(f.kind))}</span> <span class="basis basis-${esc(f.basis)}" title="${f.basis === 'observed' ? 'Both shots directly observed or linked to canonical assets' : 'At least one side is an inference'}">${esc(f.basis)}</span>
        <span class="mono small dim">${sh ? pad4(pv?.index ?? 0) + ' &rarr; ' + pad4(sh.index) : esc(f.shot_id)}</span><br>${esc(f.message)}</span></button>`;
  }
  async click(e) {
    const c = e.target.closest('.cf'); if (c) { selectShot(c.dataset.shot, { origin: 'cont' }); return navigate('production', state.slug, c.dataset.shot); }
    const a = e.target.closest('[data-a]'); if (!a) return;
    if (a.dataset.a === 'refresh') { await loadContinuity(); return toast('Report refreshed', 'success', { timeout: 1800 }); }
    if (a.dataset.a === 'bible') {
      try { const r = await api.exportProject(state.slug, 'continuity_bible'); const html = (r.files || []).find((x) => /index\.html$/.test(x)); const base = r.url ? r.url.replace(/[^/]*$/, '') : null; this.querySelector('.cont-bible').innerHTML = `<div class="ok-box">Continuity bible written to <span class="mono">${esc(r.rel)}</span>. ${base ? `<a href="${esc(base)}index.html" target="_blank" rel="noopener">Open the HTML bible</a> &middot; <a href="${esc(base)}bible.json" download>download bible.json</a>` : 'Find it in the project exports folder.'}</div>`; toast('Continuity bible exported', 'success'); } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
    }
  }
}
customElements.define('vs-continuity-page', VsContinuityPage);
export { selectShot, sceneOfShot };
