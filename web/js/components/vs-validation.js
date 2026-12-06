import { VsElement } from '../util/element.js';
import { esc, debounce } from '../util/dom.js';
import { api } from '../api.js';
import { state, bus, toast, thumbUrl, goEntity } from '../store.js';
import { sem, sceneOfShot } from '../sem.js';
import { prod, loadTakes } from '../prod.js';
import { dialog } from '../ui.js';
import { val, valBadge, basisTag, worst, SEV_ORDER, putValidation, loadValidations } from '../validation.js';
import { sel } from './vs-takes-panel.js';
import { VList } from '../util/vlist.js';
import { moneyText, human } from '../util/fmt.js';
import { pad4 } from '../util/time.js';

const scoreBar = (s) => (s == null ? '<span class="dim">-</span>' : `<span class="score" title="${(s * 100).toFixed(0)}%"><i style="width:${Math.round(s * 100)}%"></i></span> <span class="mono small">${s.toFixed(2)}</span>`);
const fmtT = (t) => `${Number(t).toFixed(2)}s`;

/** Validation of the SELECTED take (Production page): run free deterministic checks, run AI checks after a cost dialog, evidence that seeks the take, accept/reject override. */
class VsValPanel extends VsElement {
  init() {
    this.est = null; this.busy = null; this.takeId = null;
    this.listen(this, 'click', (e) => this.click(e));
    this.sub('prod:seltake', () => { this.takeId = sel.takeId; this.est = null; this.paint(); this.loadEst(); });
    ['val:list', 'prod:takes'].forEach((t) => this.sub(t, () => this.paint()));
    this.takeId = sel.takeId; this.paint(); this.loadEst();
  }
  get take() { return prod.takes.find((t) => t.id === this.takeId) || null; }
  async loadEst() {
    const t = this.take; if (!t?.media || !state.slug) return;
    const id = t.id;
    try { const r = await api.valEstimate(state.slug, { takes: [id] }); if (id === this.takeId) { this.est = r.estimate; this.paint(); } } catch (e) { this.est = { ai_available: false, note: e.message }; this.paint(); }
  }
  paint() {
    const t = this.take;
    if (!t) { this.innerHTML = ''; return; }
    const v = val.byTake.get(t.id), est = this.est;
    const aiOk = est?.ai_available;
    this.innerHTML = `<section class="vp" aria-label="Continuity validation of take ${t.take_no}"><div class="tk-head"><h3>Validation <span class="dim">take #${t.take_no}</span> ${v ? valBadge(v.effective_status) : '<span class="chip">not validated</span>'}</h3><span class="grow"></span>
      <button class="btn btn-sm btn-primary" data-a="det" ${!t.media || this.busy ? 'disabled' : ''} title="Duration, resolution, aspect, frozen/black frames, cuts, flicker, audio. Free, no provider needed.">${this.busy === 'det' ? 'Checking…' : 'Run checks'} <span class="free-mark">free</span></button>
      <button class="btn btn-sm" data-a="ai" ${!t.media || this.busy || !aiOk ? 'disabled' : ''} title="${aiOk ? 'Identity, wardrobe, location, framing, camera movement via your image-analysis provider (cost estimate first)' : esc(est?.note || 'No image-analysis provider is selected for this project. Select one on the AI & Providers page.')}">${this.busy === 'ai' ? 'Running AI…' : 'Run AI checks…'}</button></div>
      ${!t.media ? '<p class="dim small">This take has no media yet.</p>' : !aiOk && est ? `<p class="small dim">AI checks are off: ${esc(est.note || 'no image-analysis provider is selected for this project')} (the deterministic checks work without it).</p>` : ''}
      ${v ? this.body(v, t) : t.media ? '<p class="dim small">Run the free checks to compare this take with the original shot.</p>' : ''}</section>`;
  }
  body(v, t) {
    const s = v.summary || {}, c = s.counts || {}, e = s.expected || {};
    return `<div class="vp-sum small"><span class="chip chip-ok">${c.pass || 0} pass</span> <span class="chip chip-warn">${c.warn || 0} warn</span> <span class="chip chip-fail">${c.fail || 0} fail</span> <span class="chip">${c.unknown || 0} unknown</span> score ${scoreBar(v.score)}
        ${s.ai && s.ai !== 'ok' ? `<span class="chip ${s.ai === 'not_configured' || s.ai === 'off' ? '' : 'chip-warn'}" title="${esc(s.ai_error || '')}">AI: ${esc(s.ai.replace(/_/g, ' '))}</span>` : '<span class="chip chip-run">AI checks ran</span>'}${v.cached ? ' <span class="chip">cached</span>' : ''}${s.ai_error ? ` <span class="warn-t">${esc(s.ai_error)}</span>` : ''}</div>
      <table class="tbl vp-tbl"><thead><tr><th>Check</th><th>Result</th><th>Score</th><th>Basis</th><th>Detail and evidence</th></tr></thead><tbody>${(v.checks || []).map((k) => `<tr><td><b>${esc(human(k.id))}</b><br><span class="dim small">${esc(k.kind)}</span></td><td>${valBadge(k.status)}</td><td>${scoreBar(k.score)}</td><td>${basisTag(k.basis)}</td>
        <td class="small">${esc(k.message || '')}${(k.evidence || []).length ? `<div class="vp-ev">${k.evidence.map((x) => `${x.t != null ? `<button class="btn btn-sm vp-seek" data-seek="${x.t}" title="Seek the take to ${fmtT(x.t)}">&#9654; ${fmtT(x.t)}</button>` : x.frame != null ? `<span class="chip" title="Sampled frame ${x.frame}">frame ${x.frame}</span>` : ''}${x.note ? ` <span class="dim">${esc(x.note)}</span>` : ''}`).join('<br>')}</div>` : ''}</td></tr>`).join('')}</tbody></table>
      <details class="small"><summary>What the original shot expects</summary><div class="dim">${esc(JSON.stringify(e))}</div></details>
      <div class="vp-ov"><b>Your call:</b> ${v.override ? `<span class="chip ${v.override === 'accept' ? 'chip-ok' : 'chip-fail'}">${v.override === 'accept' ? 'accepted' : 'rejected'}</span> <span class="dim small">${esc(v.override_note || '')}</span>` : '<span class="dim small">no override</span>'}
        <button class="btn btn-sm" data-a="ov" title="Accept or reject this take regardless of its checks, with a note. The checks themselves never change.">Override…</button>${v.override ? '<button class="btn btn-sm" data-a="ovclear">Clear override</button>' : ''}</div>`;
  }
  async click(e) {
    const sk = e.target.closest('[data-seek]'); if (sk) { bus.emit('take:seek', { takeId: this.takeId, t: Number(sk.dataset.seek) }); return; }
    const b = e.target.closest('[data-a]'); if (!b || b.disabled) return;
    const t = this.take; if (!t) return;
    try {
      if (b.dataset.a === 'det') { this.busy = 'det'; this.paint(); putValidation((await api.valTake(state.slug, t.id, { ai: false, force: true })).validation); }
      else if (b.dataset.a === 'ai') await this.runAi(t);
      else if (b.dataset.a === 'ov') await this.override(t);
      else if (b.dataset.a === 'ovclear') putValidation((await api.valOverride(state.slug, t.id, { override: null })).validation);
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
    this.busy = null; this.paint();
  }
  async runAi(t) {
    const r = await api.valEstimate(state.slug, { takes: [t.id] }), e = r.estimate;
    const ok = await dialog({ title: 'Run AI continuity checks?', okLabel: 'Run AI checks', message: 'An image-analysis model looks at sampled frames of this take. The answer is validated strictly; malformed output is rejected and the AI checks become "unknown". Observed measurements and model inferences are labelled apart.',
      html: `<div class="kv"><span class="k">Provider</span><span class="v">${esc(e.provider || '-')}${e.model ? ` / ${esc(e.model)}` : ''}${e.subscription ? ' (subscription CLI)' : ''}</span></div><div class="kv"><span class="k">Calls / images</span><span class="v">${e.calls ?? '?'} / ${e.images ?? '?'}</span></div><div class="kv"><span class="k">Tokens in / out</span><span class="v">${e.tokens_in ?? '?'} / ${e.tokens_out ?? '?'}</span></div><div class="kv"><span class="k">Estimated cost</span><span class="v">${e.cost_usd == null ? 'unpriced or subscription (never guessed)' : moneyText(e.cost_usd)}</span></div>${e.note ? `<p class="small dim">${esc(e.note)}</p>` : ''}` });
    if (!ok) return;
    this.busy = 'ai'; this.paint();
    putValidation((await api.valTake(state.slug, t.id, { force: true })).validation);
  }
  async override(t) {
    const cur = val.byTake.get(t.id);
    const r = await dialog({ title: `Override validation of take #${t.take_no}`, okLabel: 'Save', fields: [{ name: 'override', label: 'Decision', type: 'select', value: cur?.override || 'accept', options: [['accept', 'Accept this take (counts as pass)'], ['reject', 'Reject this take (counts as fail)']] }, { name: 'note', label: 'Note (why)', type: 'textarea', rows: 3, value: cur?.override_note || '' }] });
    if (!r) return;
    putValidation((await api.valOverride(state.slug, t.id, { override: r.values.override, note: r.values.note || undefined })).validation);
    toast('Override saved (the checks are unchanged)', 'success');
  }
}
customElements.define('vs-val-panel', VsValPanel);

/** Continuity page tab: take validation rollups per scene and shot, cross-take warnings, severity filter, link to Production. */
class VsValReport extends VsElement {
  init() {
    this.f = { sev: '', scene: '' }; this.busy = null;
    this.innerHTML = `<div class="vr"><div class="vr-bar"></div><div class="vr-sum"></div><div class="vr-cross"></div><div class="vr-list" style="height:46vh"></div></div>`;
    this.vl = new VList(this.querySelector('.vr-list'), { rowH: 30, label: 'Validated takes', empty: 'No validated takes match. Run the free checks on a take in Production, or validate a scene here.',
      row: (r) => (r.head ? `<div class="vr-h">${r.html}</div>` : this.row(r)) });
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => { const k = e.target.dataset.vf; if (k) { this.f[k] = e.target.value; this.paint(); } });
    ['val:list', 'prod:takes', 'sem:scenes'].forEach((t) => this.sub(t, () => this.paint()));
    if (!val.loaded) loadValidations();
    this.paint();
  }
  cleanup() { this.vl?.destroy(); }
  rows() {
    const { sev, scene } = this.f;
    const items = val.list.map((v) => ({ v, shot: state.byId.get(v.shot_id), sc: sceneOfShot(v.shot_id) })).filter((x) => x.shot && (!sev || x.v.effective_status === sev) && (!scene || x.sc?.id === scene));
    items.sort((a, b) => a.shot.start - b.shot.start || a.v.take_id.localeCompare(b.v.take_id));
    const out = []; let cur = null;
    for (const x of items) {
      const key = x.sc?.id || '(no scene)';
      if (key !== cur) {
        cur = key; const grp = items.filter((y) => (y.sc?.id || '(no scene)') === key), w = worst(grp.map((y) => y.v.effective_status));
        out.push({ head: true, html: `<b>${esc(x.sc?.name || key)}</b> ${valBadge(w)} <span class="dim small">${grp.length} take${grp.length > 1 ? 's' : ''} in ${new Set(grp.map((y) => y.shot.id)).size} shot(s)</span>` });
      }
      out.push(x);
    }
    return out;
  }
  row({ v, shot }) {
    const bad = (v.checks || []).filter((k) => k.status === 'fail' || k.status === 'warn');
    return `<a class="vr-row" href="#/project/${encodeURIComponent(state.slug)}/production/${esc(shot.id)}/${esc(v.take_id)}" title="Open in Production"><span class="mono">shot ${pad4(shot.index)}</span><span class="mono dim">${esc(v.take_id)}</span>${valBadge(v.effective_status)}${v.override ? `<span class="chip ${v.override === 'accept' ? 'chip-ok' : 'chip-fail'}">${esc(v.override)}ed</span>` : '<span></span>'}<span>${scoreBar(v.score)}</span><span class="small ellip">${bad.map((k) => `${esc(k.id)} (${esc(k.status)})`).join(', ') || '<span class="dim">no issues</span>'}</span></a>`;
  }
  paint() {
    const scenes = sem.scenes, counts = {};
    for (const v of val.list) counts[v.effective_status] = (counts[v.effective_status] || 0) + 1;
    const hasTakes = prod.takes.filter((t) => t.media).length;
    this.querySelector('.vr-bar').innerHTML = `<label class="inl">Severity <select name="vr_sev" data-vf="sev"><option value="">All</option>${['fail', 'warn', 'unknown', 'pass', 'accepted', 'rejected'].map((s) => `<option ${this.f.sev === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
      <label class="inl">Scene <select name="vr_scene" data-vf="scene"><option value="">All</option>${scenes.map((s) => `<option value="${esc(s.id)}" ${this.f.scene === s.id ? 'selected' : ''}>${esc(s.name || s.id)}</option>`).join('')}</select></label>
      <span class="grow"></span>
      <button class="btn" data-a="scene" ${this.busy || !this.f.scene ? 'disabled' : ''} title="${this.f.scene ? 'Free deterministic checks for every take of the scene, plus adjacent-take checks' : 'Pick a scene first'}">${this.busy === 'scene' ? 'Checking…' : 'Validate scene'} <span class="free-mark">free</span></button>
      <button class="btn btn-primary" data-a="all" ${this.busy || !hasTakes ? 'disabled' : ''} title="Free deterministic checks for every shot that has a take with media (one request per shot)">${this.busy === 'all' ? `Checking… ${this.prog || ''}` : `Validate all ${new Set(prod.takes.filter((t) => t.media).map((t) => t.shot_id)).size} shot(s)`} <span class="free-mark">free</span></button>`;
    this.querySelector('.vr-sum').innerHTML = `<div class="panel cont-stats"><span><b>${val.list.length}</b> validated take${val.list.length === 1 ? '' : 's'} of ${hasTakes}</span>${['fail', 'warn', 'unknown', 'pass', 'accepted', 'rejected'].map((s) => (counts[s] ? `<span>${valBadge(s)} <b>${counts[s]}</b></span>` : '')).join('')}</div>${!hasTakes ? '<div class="empty-card"><h3>No takes with media yet</h3><p>Generate or import takes on the Production page, then validate them here.</p></div>' : ''}`;
    const cs = [...val.cross.entries()].filter(([sid]) => !this.f.scene || sid === this.f.scene);
    this.querySelector('.vr-cross').innerHTML = cs.length ? `<div class="panel"><h3>Adjacent takes (cross-take checks)</h3>${cs.map(([sid, c]) => `<div class="small"><b>${esc(sem.sceneById.get(sid)?.name || sid)}</b> <span class="dim">${c.compared} adjacent pair(s) compared</span> ${(c.checks || []).length ? (c.checks || []).map((k) => `<div class="vr-x">${valBadge(k.status)} <b>${esc(human(k.id))}</b> ${basisTag(k.basis)} ${esc(k.message)}</div>`).join('') : '<span class="dim">no cross-take findings</span>'}</div>`).join('')}</div>` : '';
    this.vl.set(this.rows());
  }
  async click(e) {
    const b = e.target.closest('[data-a]'); if (!b || b.disabled) return;
    try {
      if (b.dataset.a === 'scene') {
        this.busy = 'scene'; this.paint();
        const r = await api.valScene(state.slug, this.f.scene, { ai: false }); (r.takes || []).forEach(putValidation); val.cross.set(this.f.scene, r.cross || { checks: [], compared: 0 });
        toast(`Scene checked: ${r.summary?.takes ?? (r.takes || []).length} take(s), worst ${r.summary?.status || 'n/a'}`, 'success');
      } else if (b.dataset.a === 'all') {
        this.busy = 'all'; const ids = [...new Set(prod.takes.filter((t) => t.media).map((t) => t.shot_id))]; let i = 0;
        for (const id of ids) { this.prog = `${++i}/${ids.length}`; this.paint(); const r = await api.valShot(state.slug, id, { ai: false }); (r.takes || []).forEach(putValidation); }
        toast(`Checked ${ids.length} shot(s) (free checks only)`, 'success');
      }
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
    this.busy = null; this.paint();
  }
}
customElements.define('vs-val-report', VsValReport);
export { debounce, goEntity, thumbUrl, SEV_ORDER, loadTakes };
