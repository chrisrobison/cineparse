import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, bus, prefs, toast, goEntity } from '../store.js';
import { sem, sceneOfShot } from '../sem.js';
import { prod, KIND_LABEL, SHOT_KINDS, tryApi } from '../prod.js';
import { gen, CR, crn, SPEND, FREE, statusChip, driftBadge, driftText, STATUS_HELP, HIDDEN_BY_DEFAULT, ACTIVE, loadGenStatus, loadJobs, loadLedger, loadModels, loadProfiles, refreshCatalog, refreshBalance, modelModes, mediaOfKind, balanceAsOf, profileOf, connectorHint } from '../gen.js';
import { cancelGenJob, retryGenJob, reconcileGen, resolveGenJob, fetchGenJob, resumeGen } from '../gen-actions.js';
import { openGenerate, confirmDialog } from '../ui.js';
import { creditsCell, stageStrip } from './vs-gen-jobs.js';
import { VList } from '../util/vlist.js';
import { ago, pad4 } from '../util/time.js';
import { copyText } from '../util/clip.js';

const TABS = [['health', 'Health and settings'], ['credits', 'Credits'], ['jobs', 'Jobs'], ['models', 'Models'], ['batch', 'Batch generate']];
const KINDS = [...SHOT_KINDS, 'character_reference_image', 'character_turnaround_sheet', 'location_establishing_image'];
const MAX_EST = 200;
const gauge = (cap) => {
  if (!cap || cap.project_cap == null) return `<div class="gauge-none small dim">No per-project cap is set${cap?.global_cap != null ? '' : '. Set one under Health and settings to stop a run at a limit.'}</div>`;
  const f = Math.min(1, (cap.committed || 0) / cap.project_cap), warn = state.config?.generation?.warn_fractions || [0.5, 0.8, 0.95];
  return `<div class="gauge" role="meter" aria-valuemin="0" aria-valuemax="${cap.project_cap}" aria-valuenow="${cap.committed || 0}" aria-label="Credits committed against the project cap"><i class="${f >= 0.95 ? 'bad' : f >= 0.8 ? 'warn' : ''}" style="width:${(f * 100).toFixed(1)}%"></i>${warn.map((w) => `<b style="left:${w * 100}%" title="warning at ${Math.round(w * 100)}%"></b>`).join('')}</div>
    <div class="small"><b>${crn(cap.committed)}</b> of ${CR(cap.project_cap)} committed (${(f * 100).toFixed(0)}%) · ${CR(cap.remaining)} remaining${cap.global_cap != null ? ` · global cap ${CR(cap.global_cap)} (${CR(cap.global_committed)} committed)` : ''}</div>`;
};

/** Generation console: connection and settings, credit ledger, jobs, model catalog and batch generation. Every spend still goes through estimate + confirmation. */
class VsGenPage extends VsElement {
  init() {
    this.tab = prefs.get('genTab') || 'health'; this.f = { status: '', shot: '', model: '', kind: '', batch: '', hideEst: true }; this.busy = {}; this.checked = gen.checkedAt || 0;
    this.innerHTML = `<div class="page-pad gp"><div class="pagehead"><h1>Generation console</h1><span class="dim small">OpenArt image and video generation. Every spend needs a free estimate and your explicit confirmation.</span><span class="grow"></span><div class="gp-bal" role="status"></div></div>
      <div class="seg gp-tabs" role="tablist" aria-label="Console sections">${TABS.map(([k, l]) => `<button role="tab" data-tab="${k}">${l}</button>`).join('')}</div><div class="gp-banner"></div><div class="gp-body"></div><aside class="gp-drawer" hidden aria-label="Job details"></aside></div>`;
    this.body = this.querySelector('.gp-body');
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => this.change(e));
    this.listen(this, 'input', (e) => { if (e.target.closest('[data-form=settings]')) this.dirty = true; if (e.target.matches('[data-f]') && e.target.type === 'search') { this.f[e.target.dataset.f] = e.target.value.trim(); this.paintJobsList(); } });
    this.listen(this, 'keydown', (e) => { if (e.key === 'Escape' && !this.querySelector('.gp-drawer').hidden) { e.stopPropagation(); this.closeDrawer(); } });
    ['gen:status', 'gen:credits', 'gen:models'].forEach((t) => this.sub(t, () => this.paintAll()));
    this.sub('gen:jobs', () => { this.paintBanner(); this.paintBal(); if (this.tab === 'jobs') this.paintJobsList(); if (this.tab === 'credits') this.paintCredits(); this.paintDrawer(); });
    this.sub('gen:cap', () => this.paintBanner());
    this.sub('route', () => this.syncRoute());
    this.sub('prod:takes', () => { if (this.tab === 'batch') this.paintBatch(); });
    if (!gen.jobsLoaded) loadJobs(); if (!gen.ledgerLoaded) loadLedger(); if (!gen.models) loadModels(); if (!gen.profilesLoaded) loadProfiles();
    this.syncRoute(true);
    const go = () => { if (!gen.checkedAt) this.checkConnection(true); };
    if (state.project && !state.loadingProject) setTimeout(go, 400); else this.sub('project', (e) => { if (e.kind === 'loaded') setTimeout(go, 400); });
  }
  cleanup() { this.vl?.destroy(); this.ledgerVl?.destroy(); }
  syncRoute(first) {
    const en = state.route.entity;
    if (en && TABS.some(([k]) => k === en)) { this.tab = en; this.jobId = null; }
    else if (en) { this.tab = 'jobs'; this.jobId = en; }
    else if (!first) this.jobId = null;
    this.paintAll();
  }
  paintAll() { this.paintBal(); this.paintBanner(); this.paintTabs(); if (!(this.tab === 'health' && this.dirty && this.querySelector('[data-form=settings]'))) this.paintBody(); this.paintDrawer(); }
  paintTabs() { this.querySelectorAll('[data-tab]').forEach((b) => { const on = b.dataset.tab === this.tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); }); }
  paintBal() {
    const el = this.querySelector('.gp-bal'); if (!el) return;
    el.innerHTML = `<b>${gen.balance ? crn(gen.balance.value) : '-'}</b> credits <span class="dim small">${gen.balance ? `as of ${new Date(gen.balance.at).toLocaleTimeString()} (${esc(gen.balance.from)})` : 'not read yet'}</span> <button class="btn btn-sm" data-a="bal" ${this.busy.bal ? 'disabled' : ''} title="Read the live balance from OpenArt (one claude call, free)">${this.busy.bal ? 'Reading…' : 'Refresh balance'}</button>`;
  }
  paintBanner() {
    const el = this.querySelector('.gp-banner'); if (!el) return;
    const waiting = [...gen.jobs.values()].filter((j) => j.status === 'confirmed'), unk = [...gen.jobs.values()].filter((j) => j.status === 'unknown');
    const capBlocked = waiting.filter((j) => j.blocked === 'credit_cap' || j.blocked === 'spend_cap').length;
    const out = [];
    if (gen.statusErr) out.push(`<div class="err-box" role="alert"><b>Cannot read the generation status:</b> ${esc(gen.statusErr)}</div>`);
    if (capBlocked || gen.capHit) out.push(`<div class="warn-box" role="alert"><b>The run stopped at the credit cap.</b> ${capBlocked || gen.capHit?.blocked_jobs?.length || 0} confirmed job(s) are waiting and nothing more is spent. Raise the cap under Health and settings, then <button class="btn btn-sm btn-primary" data-a="resume">Resume ${SPEND}</button></div>`);
    else if (waiting.length) out.push(`<div class="warn-box small"><b>${waiting.length} confirmed job(s) are waiting</b> ${esc([...new Set(waiting.map((j) => j.blocked).filter(Boolean))].join(', ') || 'for a free slot')}. <button class="btn btn-sm" data-a="resume">Resume ${SPEND}</button></div>`);
    if (unk.length) out.push(`<div class="warn-box small"><b>${unk.length} job(s) have an unknown outcome</b> (possibly charged). <button class="btn btn-sm btn-primary" data-a="reconcile">Reconcile ${FREE}</button></div>`);
    el.innerHTML = out.join('');
  }
  paintBody() {
    this.vl?.destroy(); this.ledgerVl?.destroy(); this.vl = this.ledgerVl = null;
    ({ health: () => this.paintHealth(), credits: () => this.paintCredits(), jobs: () => this.paintJobs(), models: () => this.paintModels(), batch: () => this.paintBatch() })[this.tab]?.();
  }

  // ------------------------------------------------------------ health + settings
  async checkConnection(auto) {
    if (this.busy.conn) return; this.busy.conn = true; this.paintBody();
    try {
      await loadGenStatus(true); gen.checkedAt = Date.now(); gen.connErr = null;
      if (gen.status?.account) { try { const r = await api.openartProjects(state.slug); gen.oaProjects = r.projects; if (gen.status.settings.project_id || r.selected) { const f = await api.openartFolders(state.slug, gen.status.settings.project_id || undefined); gen.oaFolders = f.folders; } } catch (e) { gen.oaErr = e.message; } }
      if (!auto) toast('OpenArt connection checked', 'success', { timeout: 2500 });
    } catch (e) { gen.connErr = e.message; gen.checkedAt = Date.now(); }
    this.busy.conn = false; this.paintAll();
  }
  paintHealth() {
    const s = gen.status, g = state.config?.generation || {}, set = s?.settings || {};
    const live = !!s?.account, par = s?.plan?.parallel;
    const noConn = gen.statusErr || (gen.checkedAt && !live);
    const cli = s?.provider?.command || g.claude_command;
    const models = gen.models?.models || [];
    const modeOpts = (kind) => {
      const cur = (set.models?.[kind] || g.models?.[kind]) || {}, curv = cur.model ? `${cur.model}:${cur.mode}` : '', opts = modelModes(mediaOfKind(kind));
      return `<select name="gs_model_${kind}" data-m="${kind}" aria-label="Default model for ${esc(KIND_LABEL[kind] || kind)}">${curv && !opts.some((o) => `${o.id}:${o.mode}` === curv) ? `<option value="${esc(curv)}" selected>${esc(curv)} (current)</option>` : ''}${opts.map((o) => `<option value="${esc(o.id)}:${esc(o.mode)}" ${`${o.id}:${o.mode}` === curv ? 'selected' : ''}>${esc(o.name)} · ${esc(o.mode)} · ${crn(o.credits)} credits</option>`).join('')}</select>`;
    };
    const projOpts = gen.oaProjects || [], fldOpts = gen.oaFolders || [];
    this.body.innerHTML = `<div class="gp-cols"><div>
      <section class="panel"><h2>Connection</h2>
        <div class="kv"><span class="k">claude CLI</span><span class="v mono small">${esc(cli || 'auto-detect (claude on PATH)')}</span></div>
        <div class="kv"><span class="k">OpenArt connector</span><span class="v">${this.busy.conn ? 'checking…' : live ? '<span class="chip chip-ok">connected</span>' : noConn ? '<span class="chip chip-fail">not reachable</span>' : '<span class="chip">not checked</span>'}</span></div>
        ${live ? `<div class="kv"><span class="k">Plan</span><span class="v">${esc(s.plan?.plan?.name || s.account.plan || '-')}</span></div><div class="kv"><span class="k">Balance</span><span class="v"><b>${crn(s.account.credits)}</b> credits</span></div>
        ${par ? `<div class="kv"><span class="k">Parallel limit</span><span class="v">${par.totalLimit} total (${par.imageLimit} image, ${par.videoLimit} video) · running ${par.totalRunning}</span></div>` : ''}` : ''}
        <div class="btns"><button class="btn btn-primary" data-a="check" ${this.busy.conn ? 'disabled' : ''} title="Reads your OpenArt account and plan through the claude CLI (free)">Check connection ${FREE}</button></div>
        ${noConn ? `<div class="empty-card"><h3>OpenArt not connected</h3><p>${esc(gen.connErr || gen.statusErr || 'The connector did not answer.')}</p><p>Run ${connectorHint}, then check again. The app never reads your Claude or OpenArt login; the claude CLI holds it.</p></div>` : ''}
        <p class="small dim">${esc(s?.note || '')}</p></section>
      <section class="panel"><h2>Catalog</h2><div class="kv"><span class="k">Fetched</span><span class="v">${gen.models?.fetched_at ? `${esc(new Date(gen.models.fetched_at).toLocaleString())}${gen.models.stale ? ' <span class="chip chip-warn">stale</span>' : ''}` : 'never'}</span></div><div class="kv"><span class="k">Models / profiles</span><span class="v">${models.length} / ${gen.profiles.length}</span></div>
        <div class="btns"><button class="btn" data-a="catalog" ${this.busy.cat ? 'disabled' : ''}>${this.busy.cat ? 'Fetching…' : 'Refresh catalog and default forms'} ${FREE}</button></div></section>
      <section class="panel"><h2>Credit cap</h2>${gauge(gen.cap)}</section></div>
      <form class="panel gp-set" data-form="settings" novalidate><h2>Settings <span class="dim small">saved to this project's generation config</span></h2>
        <div class="fld-grid">
          <label class="fld">OpenArt project<select name="gs_project" data-s="project_id"><option value="">account default</option>${set.project_id && !projOpts.some((p) => p.id === set.project_id) ? `<option value="${esc(set.project_id)}" selected>${esc(set.project_id)}</option>` : ''}${projOpts.map((p) => `<option value="${esc(p.id)}" ${p.id === set.project_id ? 'selected' : ''} ${p.can_generate === false ? 'disabled' : ''}>${esc(p.name)}${p.is_default ? ' (default)' : ''}</option>`).join('')}</select></label>
          <label class="fld">Folder<select name="gs_folder" data-s="folder_id"><option value="">Uncategorized</option>${set.folder_id && !fldOpts.some((p) => p.id === set.folder_id) ? `<option value="${esc(set.folder_id)}" selected>${esc(set.folder_id)}</option>` : ''}${fldOpts.map((p) => `<option value="${esc(p.id)}" ${p.id === set.folder_id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
          <label class="fld">Concurrency<input type="number" name="gs_concurrency" data-s="concurrency" min="1" max="8" value="${esc(set.concurrency ?? g.concurrency ?? 2)}"></label>
          <label class="fld">Estimate valid for (minutes)<input type="number" name="gs_ttl" data-s="estimate_ttl_minutes" min="1" value="${esc(g.estimate_ttl_minutes ?? 15)}"></label>
          <label class="fld">Max variants per job<input type="number" name="gs_maxvar" data-s="max_variants" min="1" max="8" value="${esc(g.max_variants ?? 4)}"></label>
          <label class="fld">Start frame<select name="gs_start" data-s="start_frame">${['keyframe', 'source_frame', 'previous_last_frame'].map((v) => `<option ${v === (g.start_frame || 'keyframe') ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
          <label class="fld gm-wide">claude command (empty = auto-detect)<input type="text" name="gs_cmd" data-s="claude_command" value="${esc(g.claude_command || '')}" autocomplete="off"></label>
          <label class="fld">claude model<input type="text" name="gs_cmodel" data-s="claude_model" value="${esc(g.claude_model || 'haiku')}" autocomplete="off"></label></div>
        <h3>Default models per prompt kind</h3><div class="fld-grid gs-models">${KINDS.map((k) => `<label class="fld">${esc(KIND_LABEL[k] || k)}${modeOpts(k)}</label>`).join('')}</div>
        <h3>Credit limits</h3><div class="fld-grid">
          <label class="fld">This project: max credits (empty = no cap)<input type="number" name="gs_cap" data-s="max_credits" min="0" value="${esc(set.max_credits ?? g.max_credits ?? '')}" placeholder="no cap"></label>
          <label class="fld">All projects: global max credits<input type="number" name="gs_gcap" data-g="max_credits" min="0" value="${esc(gen.cap?.global_cap ?? '')}" placeholder="no cap"></label>
          <label class="fld">Warn at (% of cap, comma separated)<input type="text" name="gs_warn" data-s="warn_fractions" value="${esc((g.warn_fractions || [0.5, 0.8, 0.95]).map((x) => Math.round(x * 100)).join(', '))}" autocomplete="off"></label></div>
        <div class="gs-err form-err" role="alert"></div>
        <div class="btns"><button type="submit" class="btn btn-primary" data-a="save" ${this.busy.save ? 'disabled' : ''}>${this.busy.save ? 'Saving…' : 'Save settings'}</button><button type="button" class="btn" data-a="loadoa" ${this.busy.oa ? 'disabled' : ''}>Load OpenArt projects and folders ${FREE}</button></div></form></div>`;
    this.querySelector('[data-form=settings]').addEventListener('submit', (e) => { e.preventDefault(); this.save(); });
  }
  async save() {
    const f = this.querySelector('[data-form=settings]'), err = f.querySelector('.gs-err'); err.textContent = ''; this.busy.save = true;
    const num = (v) => (v === '' ? null : Number(v));
    const patch = {};
    for (const el of f.querySelectorAll('[data-s]')) {
      const k = el.dataset.s, v = el.value;
      patch[k] = ['concurrency', 'estimate_ttl_minutes', 'max_variants'].includes(k) ? Number(v) : k === 'max_credits' ? num(v) : k === 'warn_fractions' ? v.split(',').map((x) => x.trim()).filter(Boolean).map((x) => Number(x) / 100) : v === '' ? null : v;
    }
    if (patch.claude_model === null) delete patch.claude_model;
    patch.models = {}; for (const el of f.querySelectorAll('[data-m]')) { const [model, mode] = el.value.split(':'); if (model && mode) patch.models[el.dataset.m] = { model, mode }; }
    try {
      const r = await api.putConfig(state.slug, { generation: patch });
      const g = f.querySelector('[data-g]'); if (g && num(g.value) !== (gen.cap?.global_cap ?? null)) await api.putGlobalLimits({ max_credits: num(g.value) });
      this.dirty = false; state.config = r.config || state.config; toast('Generation settings saved', 'success'); await loadGenStatus(false);
    } catch (e) { err.textContent = e.message; toast(e.message, 'error', { timeout: 9000 }); }
    this.busy.save = false; this.paintBody();
  }

  // ------------------------------------------------------------ credits
  paintCredits() {
    if (this.tab !== 'credits') return;
    const led = gen.ledger, charged = led.filter((l) => l.kind === 'charge').reduce((n, l) => n + (l.credits || 0), 0);
    const est = [...gen.jobs.values()].filter((j) => ['submitted', 'running', 'succeeded', 'unknown'].includes(j.status));
    const estSum = est.reduce((n, j) => n + (j.credits_est || 0), 0), actSum = est.reduce((n, j) => n + (j.credits_actual || 0), 0), approx = est.some((j) => j.credits_approximate);
    const keep = this.ledgerVl; this.ledgerVl?.destroy();
    this.body.innerHTML = `<div class="gp-cols"><section class="panel"><h2>Cap</h2>${gauge(gen.cap)}<h3>Totals</h3>
        <div class="kv"><span class="k">Confirmed spends (estimates)</span><span class="v"><b>${crn(estSum)}</b> credits</span></div><div class="kv"><span class="k">Charged (actual, ${approx ? 'approximate' : 'balance delta'})</span><span class="v"><b>${approx ? '~' : ''}${crn(actSum)}</b> credits</span></div><div class="kv"><span class="k">Ledger charge lines</span><span class="v">${crn(charged)} credits</span></div>
        <table class="tbl"><caption class="sr">Credits by job status</caption><thead><tr><th>Status</th><th class="r">Jobs</th><th class="r">Credits</th></tr></thead><tbody>${gen.by_status.map((b) => `<tr><td>${esc(b.status)}</td><td class="r">${b.jobs}</td><td class="r">${crn(b.credits)}</td></tr>`).join('') || '<tr><td colspan="3" class="dim">nothing yet</td></tr>'}</tbody></table>
        <p class="small dim">${esc(gen.ledgerNote)}</p></section>
      <section class="panel"><h2>Ledger <span class="dim small">${led.length} line(s)</span></h2><div class="vhead gp-led"><span>Time</span><span>Kind</span><span>Job</span><span>Shot</span><span class="r">Credits</span><span class="r">Balance</span><span>Note</span></div><div class="gp-ledger" style="height:48vh"></div></section></div>`;
    this.ledgerVl = new VList(this.querySelector('.gp-ledger'), { rowH: 28, label: 'Credit ledger', empty: 'No credit movements yet.', row: (l) => {
      const j = gen.jobs.get(l.job_id);
      return `<div class="gp-led"><span class="small">${esc(new Date(l.ts).toLocaleString())}</span><span><span class="chip ${l.kind === 'charge' ? 'chip-warn' : ''}" title="${l.kind === 'reserve' ? 'Reserved against the cap before submit' : l.kind === 'charge' ? 'Actual charge: balance delta around the submit' : 'Note'}">${esc(l.kind)}</span></span><span class="mono small">${esc(l.job_id || '')}</span><span class="small">${esc(j?.shot_id || j?.asset_id || '')}</span><span class="r mono">${l.approximate ? '~' : ''}${crn(l.credits)}</span><span class="r mono small">${l.balance_before != null ? `${crn(l.balance_before)} → ${crn(l.balance_after)}` : ''}</span><span class="small ellip" title="${esc(l.note || '')}">${esc(l.note || '')}</span></div>`;
    } });
    this.ledgerVl.set([...led].reverse()); void keep;
  }

  // ------------------------------------------------------------ jobs
  jobs() {
    const { status, shot, model, kind, batch, hideEst } = this.f;
    return [...gen.jobs.values()].filter((j) => (!hideEst || !HIDDEN_BY_DEFAULT.has(j.status) || status === j.status) && (!status || j.status === status) && (!shot || (j.shot_id || j.asset_id || '').toLowerCase().includes(shot.toLowerCase())) && (!model || `${j.model}:${j.mode}` === model) && (!kind || j.kind === kind) && (!batch || j.batch_id === batch)).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  }
  paintJobs() {
    const all = [...gen.jobs.values()], models = [...new Set(all.map((j) => `${j.model}:${j.mode}`))], batches = [...new Set(all.map((j) => j.batch_id).filter(Boolean))], sts = [...new Set(all.map((j) => j.status))];
    this.body.innerHTML = `<div class="gp-filters"><label class="inl">Status <select name="jf_status" data-f="status"><option value="">all</option>${['estimated', 'confirmed', 'submitted', 'running', 'succeeded', 'failed', 'cancelled', 'unknown'].map((s) => `<option ${this.f.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
      <label class="inl">Shot / asset <input type="search" name="jf_shot" data-f="shot" placeholder="id contains" value="${esc(this.f.shot)}" aria-label="Filter by shot or asset id"></label>
      <label class="inl">Model <select name="jf_model" data-f="model"><option value="">all</option>${models.map((m) => `<option value="${esc(m)}" ${this.f.model === m ? 'selected' : ''}>${esc(m.replace(':', ' · '))}</option>`).join('')}</select></label>
      <label class="inl">Kind <select name="jf_kind" data-f="kind"><option value="">all</option><option ${this.f.kind === 'video' ? 'selected' : ''}>video</option><option ${this.f.kind === 'image' ? 'selected' : ''}>image</option></select></label>
      <label class="inl">Batch <select name="jf_batch" data-f="batch"><option value="">all</option>${batches.map((m) => `<option ${this.f.batch === m ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
      <label class="inl"><input type="checkbox" name="jf_hide" data-f="hideEst" ${this.f.hideEst ? 'checked' : ''}> hide unconfirmed estimates</label><span class="grow"></span><span class="small dim gp-count"></span>
      ${gen.jobs.size ? '' : ''}${sts.length ? '' : ''}</div>
      <div class="vhead gp-job"><span>Job</span><span>Status</span><span>Target</span><span>Model</span><span>Credits</span><span>Drift</span><span>Updated</span></div><div class="gp-jobs" style="height:56vh"></div>`;
    this.vl = new VList(this.querySelector('.gp-jobs'), { rowH: 34, label: 'Generation jobs', empty: gen.jobsLoaded ? 'No generation jobs match. Estimate and confirm a generation on the Production page.' : 'Loading…',
      cls: (j) => (j.id === this.jobId ? 'sel' : ''), onClick: (j, i, ev) => { if (ev.target.closest('a')) return; goEntity('generation', j.id); },
      row: (j) => `<div class="gp-job"><span class="mono small">${esc(j.id)}</span><span>${statusChip(j)}</span><span class="small">${j.shot_id ? `<a href="#/project/${encodeURIComponent(state.slug)}/production/${esc(j.shot_id)}" >${esc(j.shot_id)}</a>` : esc(j.asset_id || '')}</span><span class="small ellip">${esc(j.model)} <span class="dim">${esc(j.mode)}</span></span><span class="small">${creditsCell(j)}</span><span>${driftBadge(j.drift)}</span><span class="dim small">${esc(ago(j.updated_at || j.created_at))}</span></div>` });
    this.paintJobsList();
  }
  paintJobsList() {
    if (this.tab !== 'jobs' || !this.vl) return;
    const list = this.jobs(); this.vl.set(list);
    const c = this.querySelector('.gp-count'); if (c) c.textContent = `${list.length} of ${gen.jobs.size} job(s)`;
  }
  openJob(id) { this.jobId = id; this.paintDrawer(); }
  closeDrawer() { this.jobId = null; goEntity('generation', this.tab === 'jobs' ? 'jobs' : this.tab, { replace: true }); }
  paintDrawer() {
    const d = this.querySelector('.gp-drawer'); if (!d) return;
    const j = this.jobId ? gen.jobs.get(this.jobId) : null;
    d.hidden = !this.jobId;
    if (!this.jobId) { d.innerHTML = ''; return; }
    if (!j) { d.innerHTML = `<div class="gd-head"><h3>${esc(this.jobId)}</h3><button class="btn btn-icon" data-a="closedrawer" aria-label="Close details">&times;</button></div><p class="dim">${gen.jobsLoaded ? 'No such job in this project.' : 'Loading…'}</p>`; return; }
    const kv = (k, v) => (v == null || v === '' ? '' : `<div class="kv"><span class="k">${k}</span><span class="v">${v}</span></div>`);
    d.innerHTML = `<div class="gd-head"><h3>${esc(j.id)} ${statusChip(j)}</h3><button class="btn btn-icon" data-a="closedrawer" aria-label="Close details">&times;</button></div>
      ${['submitted', 'running', 'succeeded'].includes(j.status) ? stageStrip(j) : ''}
      ${j.error ? `<pre class="err-box">${esc(j.error)}</pre>${j.error_code ? `<div class="mono small dim">${esc(j.error_code)}</div>` : ''}` : ''}
      ${j.drift ? `<div class="warn-box small"><b>Drift</b> ${driftBadge(j.drift)}<pre class="pp3-text">${esc(driftText(j.drift))}</pre></div>` : ''}
      ${kv('Target', j.shot_id ? `<a href="#/project/${encodeURIComponent(state.slug)}/production/${esc(j.shot_id)}">${esc(j.shot_id)}</a>` : esc(j.asset_id || ''))}${kv('Kind', `${esc(j.kind)} · ${esc(j.prompt_kind || '')}`)}${kv('Model / mode', `${esc(j.model)} ${esc(j.mode)}`)}${kv('Estimate (credits)', crn(j.credits_est))}${kv(`Actual (${j.credits_approximate ? 'approximate' : 'balance delta'})`, j.credits_actual != null ? `${j.credits_approximate ? '~' : ''}${crn(j.credits_actual)} credits` : 'not known')}${kv('Balance before / after', j.balance_before != null ? `${crn(j.balance_before)} → ${crn(j.balance_after)}` : '')}
      ${kv('Creation id', j.creation_id ? `<button class="lnk mono" data-copy="${esc(j.creation_id)}">${esc(j.creation_id)}</button>` : '')}${kv('Estimate', esc(j.estimate_id || ''))}${kv('Batch', esc(j.batch_id || ''))}${kv('Prompt', j.prompt_id ? `${esc(j.prompt_id)} v${j.prompt_version}` : '')}${kv('Attempts', j.attempts)}${kv('Created', j.created_at && new Date(j.created_at).toLocaleString())}${kv('Submitted', j.submitted_at && new Date(j.submitted_at).toLocaleString())}${kv('Finished', j.finished_at && new Date(j.finished_at).toLocaleString())}
      ${(j.take_ids || []).length ? `<h4>Takes</h4>${j.take_ids.map((t) => `<a class="chip" href="#/project/${encodeURIComponent(state.slug)}/production/${esc(j.shot_id || '')}/${esc(t)}">${esc(t)}</a>`).join(' ')}` : ''}
      <h4>Parameters</h4><pre class="pp3-text mono small">${esc(JSON.stringify(j.params || {}, null, 2))}</pre>
      <h4>Prompt text sent</h4><pre class="pp3-text">${esc(j.prompt_text || '')}</pre>
      <h4>References</h4>${(j.refs || []).length ? `<ul class="gm-refs">${j.refs.map((r) => `<li><span class="chip">${esc(r.field || r.role || '')}</span> ${esc(r.source || '')}${r.locked ? ' <span class="chip chip-ok">locked</span>' : ''}</li>`).join('')}</ul>` : '<p class="dim small">none</p>'}
      <h4>Status history (raw notes)</h4>${(j.notes || []).length ? `<ol class="gd-notes small">${j.notes.map((n) => `<li><span class="dim mono">${esc(new Date(n.at).toLocaleTimeString())}</span> ${esc(n.note)}</li>`).join('')}</ol>` : '<p class="dim small">no notes</p>'}
      ${(j.outputs || []).length ? `<h4>Outputs</h4>${j.outputs.map((o) => `<div class="small mono">${esc(o.resource_id || '')} ${esc(o.media_id || '')} ${o.duplicate ? '(duplicate of an existing file)' : ''} ${o.bytes ? Math.round(o.bytes / 1024) + ' KB' : ''}</div>`).join('')}` : ''}
      <div class="btns gd-act">${['confirmed', 'submitted', 'running', 'estimated'].includes(j.status) ? `<button class="btn btn-sm btn-danger-o" data-a="cancel">${['confirmed', 'estimated'].includes(j.status) ? 'Cancel' : 'Request cancel (best effort)'}</button>` : ''}${j.status === 'unknown' ? '<button class="btn btn-sm btn-primary" data-a="reconcile">Reconcile</button><button class="btn btn-sm" data-a="resolve">Resolve manually…</button>' : ''}${['failed', 'cancelled'].includes(j.status) ? `<button class="btn btn-sm" data-a="retry">Retry (new estimate) ${SPEND}</button>` : ''}${j.creation_id && !(j.take_ids || []).length ? '<button class="btn btn-sm" data-a="fetch">Fetch result</button>' : ''}</div>`;
  }

  // ------------------------------------------------------------ models
  paintModels() {
    const q = (this.f.mq || '').toLowerCase(), media = this.f.mm || '';
    const rows = modelModes(media).filter((m) => !q || `${m.id} ${m.name} ${m.mode}`.toLowerCase().includes(q));
    this.body.innerHTML = `<div class="gp-filters"><input type="search" name="mq" data-mf="mq" placeholder="Search models" aria-label="Search models" value="${esc(this.f.mq || '')}"><label class="inl">Media <select name="mm" data-mf="mm"><option value="">all</option><option ${media === 'video' ? 'selected' : ''}>video</option><option ${media === 'image' ? 'selected' : ''}>image</option></select></label><span class="grow"></span>
      <span class="small dim">catalog ${gen.models?.fetched_at ? esc(new Date(gen.models.fetched_at).toLocaleString()) : 'not fetched'}${gen.models?.stale ? ' (stale)' : ''}</span>
      <button class="btn" data-a="catalog" ${this.busy.cat ? 'disabled' : ''}>${this.busy.cat ? 'Fetching…' : 'Refresh catalog'} ${FREE}</button><button class="btn" data-a="allforms" title="Fetch the form schema of EVERY model (a background job; free, read-only)">Fetch all forms ${FREE}</button></div>
      ${rows.length ? `<table class="tbl"><thead><tr><th>Model</th><th>Mode</th><th>Media</th><th class="r">Credits per job (live)</th><th>Limits (from the form schema)</th></tr></thead><tbody>${rows.map((m) => { const p = profileOf(m.id, m.mode), o = p?.openart; return `<tr><td><b>${esc(m.name)}</b><br><span class="mono small dim">${esc(m.id)}</span></td><td>${esc(m.mode)}<br><span class="dim small">${esc(m.description || '')}</span></td><td>${esc(m.media)}</td><td class="r"><b>${crn(m.credits)}</b> credits ${m.affordable === false ? '<span class="chip chip-fail">not affordable</span>' : ''}</td><td class="small">${p ? `${p.durations ? `duration ${p.durations.min}-${p.durations.max} s · ` : ''}${p.aspect_ratios?.length ? `aspects ${esc(p.aspect_ratios.join(' '))} · ` : ''}${p.max_prompt_chars ? `prompt ≤ ${p.max_prompt_chars} chars · ` : ''}${o?.slots?.length ? `slots ${esc(o.slots.map((s) => s.field).join(', '))}` : 'no ref slots'}${o?.unknown?.length ? ` <span class="dim" title="${esc(o.unknown.join('\n'))}">(${o.unknown.length} unstated)</span>` : ''}` : '<span class="dim">profile not fetched (Fetch all forms)</span>'}</td></tr>`; }).join('')}</tbody></table>` : `<div class="empty-card"><h3>No models in the catalog</h3><p>${gen.models?.note ? esc(gen.models.note) : 'Fetch the catalog to see live prices.'}</p><button class="btn btn-primary" data-a="catalog">Fetch catalog ${FREE}</button></div>`}`;
  }

  // ------------------------------------------------------------ batch generation
  paintBatch() {
    const b = this.f.b || (this.f.b = { scope: 'missing', kind: 'image_to_video', scene: '', from: 1, to: 1 });
    const shots = this.batchShots(), kinds = SHOT_KINDS;
    const capLeft = gen.cap?.remaining;
    this.body.innerHTML = `<section class="panel"><h2>Batch generation <span class="dim small">many shots, one aggregated estimate, one confirmation</span></h2>
      <div class="fld-grid">
        <label class="fld">Shots<select name="bg_scope" data-bf="scope"><option value="missing" ${b.scope === 'missing' ? 'selected' : ''}>All shots without a take</option><option value="scene" ${b.scope === 'scene' ? 'selected' : ''}>A scene</option><option value="range" ${b.scope === 'range' ? 'selected' : ''}>A range of shot numbers</option><option value="selection" ${b.scope === 'selection' ? 'selected' : ''}>The shots selected in the timeline (${state.multi.size})</option></select></label>
        ${b.scope === 'scene' ? `<label class="fld">Scene<select name="bg_scene" data-bf="scene"><option value="">choose…</option>${sem.scenes.map((s) => `<option value="${esc(s.id)}" ${b.scene === s.id ? 'selected' : ''}>${esc(s.name || s.id)} (${s.shot_count})</option>`).join('')}</select></label>` : ''}
        ${b.scope === 'range' ? `<label class="fld">From shot no.<input type="number" name="bg_from" data-bf="from" min="1" value="${esc(b.from)}"></label><label class="fld">To shot no.<input type="number" name="bg_to" data-bf="to" min="1" value="${esc(b.to)}"></label>` : ''}
        <label class="fld">Prompt kind<select name="bg_kind" data-bf="kind">${kinds.map((k) => `<option value="${k}" ${b.kind === k ? 'selected' : ''}>${esc(KIND_LABEL[k] || k)}</option>`).join('')}</select></label></div>
      <p class="small"><b>${shots.length}</b> shot(s) selected${shots.length > MAX_EST ? `; one estimate covers at most ${MAX_EST}, so the first ${MAX_EST} are used` : ''}. ${b.scope === 'missing' ? 'A shot counts as missing when it has no take with media of this kind.' : ''} Credit cap remaining: ${capLeft == null ? 'no cap' : CR(capLeft)}.</p>
      <p class="small dim">Next you choose the model, see one aggregated estimate with every item, the sum and the cap check, and confirm once. Each job still re-checks price and cap at submit; if the cap is reached mid-run, the remaining jobs wait and can be resumed after you raise it.</p>
      <div class="btns"><button class="btn btn-primary" data-a="batchgo" ${shots.length ? '' : 'disabled'}>Choose model and estimate ${shots.length} shot(s)… ${FREE}</button></div></section>
      <section class="panel"><h2>Jobs by status</h2><div class="gp-counts">${Object.entries(gen.counts).map(([k, v]) => `<span class="chip ${esc(({ failed: 'chip-fail', succeeded: 'chip-ok', unknown: 'chip-warn' })[k] || '')}">${esc(k)} ${v}</span>`).join(' ') || '<span class="dim small">no jobs yet</span>'}</div></section>`;
  }
  batchShots() {
    const b = this.f.b; if (!b) return [];
    const video = mediaOfKind(b.kind) === 'video';
    const hasTake = (id) => (prod.takesByShot.get(id) || []).some((t) => t.media && (video ? t.kind === 'video' : t.kind === 'keyframe'));
    let list = state.shots;
    if (b.scope === 'missing') list = list.filter((s) => !hasTake(s.id));
    else if (b.scope === 'scene') list = b.scene ? list.filter((s) => sceneOfShot(s.id)?.id === b.scene) : [];
    else if (b.scope === 'range') list = list.filter((s) => s.index >= Number(b.from) && s.index <= Number(b.to));
    else list = list.filter((s) => state.multi.has(s.id));
    return list;
  }

  // ------------------------------------------------------------ events
  change(e) {
    const t = e.target;
    if (t.closest('[data-form=settings]')) this.dirty = true;
    if (t.dataset.f !== undefined && t.type !== 'search') { this.f[t.dataset.f] = t.type === 'checkbox' ? t.checked : t.value; return this.paintBody(); }
    if (t.dataset.mf !== undefined) { this.f[t.dataset.mf] = t.value; return this.paintModels(); }
    if (t.dataset.bf !== undefined) { this.f.b[t.dataset.bf] = t.value; return this.paintBatch(); }
    if (t.dataset.s === 'project_id' && this.tab === 'health') this.loadFolders(t.value);
  }
  async loadFolders(pid) { try { const f = await api.openartFolders(state.slug, pid || undefined); gen.oaFolders = f.folders; this.paintHealth(); } catch (e) { toast(e.message, 'error'); } }
  async click(e) {
    const tab = e.target.closest('[data-tab]'); if (tab) { this.dirty = false; this.tab = tab.dataset.tab; prefs.set('genTab', this.tab); goEntity('generation', this.tab === 'health' ? null : this.tab); return; }
    const cp = e.target.closest('[data-copy]'); if (cp) return copyText(cp.dataset.copy, 'creation id');
    const a = e.target.closest('[data-a]'); if (!a || a.disabled) return;
    const j = this.jobId ? gen.jobs.get(this.jobId) : null;
    const run = async (k, fn) => { this.busy[k] = true; this.paintAll(); try { return await fn(); } catch (er) { toast(er.message, 'error', { timeout: 10000 }); } finally { this.busy[k] = false; this.paintAll(); } };
    switch (a.dataset.a) {
      case 'bal': return run('bal', async () => { await refreshBalance(); toast('Balance read from OpenArt', 'success', { timeout: 2000 }); });
      case 'check': return this.checkConnection(false);
      case 'catalog': return run('cat', async () => { const r = await refreshCatalog(); toast(`Catalog fetched: ${r.models} model(s), ${r.profiles.length} profile(s)${r.errors?.length ? `, ${r.errors.length} error(s)` : ''}`, r.errors?.length ? 'warn' : 'success'); });
      case 'allforms': return run('cat', async () => { await refreshCatalog({ forms: 'all' }); toast('Fetching every model form in the background; profiles update when it finishes', 'info', { timeout: 6000 }); });
      case 'loadoa': return run('oa', async () => { const r = await api.openartProjects(state.slug); gen.oaProjects = r.projects; const f = await api.openartFolders(state.slug, gen.status?.settings?.project_id || undefined); gen.oaFolders = f.folders; });
      case 'resume': return resumeGen();
      case 'reconcile': return reconcileGen();
      case 'closedrawer': return this.closeDrawer();
      case 'cancel': return j && cancelGenJob(j);
      case 'resolve': return j && resolveGenJob(j);
      case 'retry': return j && retryGenJob(j);
      case 'fetch': return j && fetchGenJob(j);
      case 'batchgo': { const ids = this.batchShots().slice(0, MAX_EST).map((s) => s.id); return openGenerate({ kind: 'shot', shotIds: ids, promptKind: this.f.b.kind, batch: true, title: `Batch: generate ${ids.length} shot(s)` }); }
      default:
    }
  }
}
customElements.define('vs-gen-page', VsGenPage);
export { confirmDialog, tryApi, STATUS_HELP, ACTIVE, loadLedger, balanceAsOf, pad4 };
