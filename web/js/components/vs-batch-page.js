import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, bus, prefs, toast, goEntity } from '../store.js';
import { SseClient } from '../sse.js';
import { prod } from '../prod.js';
import { sem } from '../sem.js';
import { pickFile, confirmDialog } from '../ui.js';
import { gateAdvice, SPEND, FREE, CR, crn } from '../gen.js';
import { VList } from '../util/vlist.js';
import { moneyText, typePage } from '../util/fmt.js';
import { ago } from '../util/time.js';

const SPEND_STAGES = new Set(['prompts_polish', 'generate']);
const BST = { queued: 'chip', running: 'chip-run', done: 'chip-ok', finished_with_errors: 'chip-warn', paused: 'chip-warn', cancelled: 'chip-warn', failed: 'chip-fail', pending: 'chip', ok: 'chip-ok' };
const stageList = () => (state.caps?.stages || []).map((s) => ({ name: s.name, spends: !!s.ai || SPEND_STAGES.has(s.name) }));
const chip = (s) => `<span class="chip ${BST[s] || ''}">${esc(String(s).replace(/_/g, ' '))}</span>`;
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Alias-map problems found in a bible (derived only from the file itself). */
export function aliasWarnings(b) {
  const out = [], names = new Map();
  for (const e of b.entries || []) names.set(norm(e.name), e.stable_id);
  for (const [alias, sid] of Object.entries(b.aliases || {})) { const n = names.get(norm(alias)); if (n && n !== sid) out.push(`"${alias}" is the name of ${n} but the alias map sends it to ${sid}: imports would link it to the wrong asset.`); }
  const claim = new Map();
  for (const e of b.entries || []) for (const a of e.aliases || []) { const k = norm(a); if (claim.has(k) && claim.get(k) !== e.stable_id) out.push(`The alias "${a}" is claimed by both ${claim.get(k)} and ${e.stable_id}.`); else claim.set(k, e.stable_id); }
  for (const e of b.entries || []) if (e.parent && !(b.entries || []).some((x) => x.stable_id === e.parent)) out.push(`${e.stable_id} has the parent ${e.parent}, which is not in this bible.`);
  return out;
}

/** Batch and series: season batches (stages, concurrency, aggregated estimate + single confirm, SSE progress) and the series bible (export, dry-run import diff, links). */
class VsBatchPage extends VsElement {
  init() {
    this.tab = 'batches'; this.list = []; this.cur = null; this.est = null; this.busy = {}; this.f = { stages: null, concurrency: '', gen: { prompt_kind: 'image_to_video', mc: '' } };
    this.bible = null; this.dry = null; this.accept = new Set(); this.links = null; this.exported = null; this.alerts = [];
    this.innerHTML = `<div class="page-pad bt"><div class="pagehead"><h1>Batch and series</h1><span class="dim small">Queue many episodes, then share cast and sets between them.</span><span class="grow"></span><div class="seg" role="tablist" aria-label="Sections"><button role="tab" data-tab="batches">Batches</button><button role="tab" data-tab="series">Series bible</button></div></div><div class="bt-body"></div></div>`;
    this.body = this.querySelector('.bt-body');
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => this.change(e));
    this.sub('route', () => this.syncRoute());
    this.sub('sem:assets', () => { if (this.tab === 'series' && this.vl && this.links) this.vl.set(this.links); });
    this.sub('project', () => { if (this.tab === 'series' && !this.links && state.slug) this.loadLinks(); });
    this.sub('series:imported', () => { this.links = null; if (this.tab === 'series') this.loadLinks(); });
    this.sse = new SseClient({ onStatus: () => {}, onEvent: (t, m) => this.onEvent(t, m) }); this.sse.connect(null);   // workspace-level events: batch.* carry project: null
    this.syncRoute(true);
  }
  cleanup() { this.sse?.close(); this.vl?.destroy(); clearTimeout(this.rt); }
  syncRoute() {
    const en = state.route.entity;
    if (en === 'series') this.tab = 'series'; else { this.tab = 'batches'; }
    this.cur = null; this.est = null;
    if (en && en !== 'series') this.openBatch(en); else this.paint();
    if (this.tab === 'series' && !this.links) this.loadLinks();
    if (!en) this.loadList();
  }
  async loadList() { try { this.list = (await api.batches()).batches || []; } catch (e) { toast(e.message, 'error'); } if (!this.cur && this.tab === 'batches') this.paint(); }
  async openBatch(id) {
    try { this.cur = (await api.batch(id)).batch; if (!this.f.stages || this.f.forBatch !== id) { this.f.stages = [...(this.cur.options?.stages || this.cur.stages || [])]; this.f.concurrency = this.cur.options?.concurrency ?? ''; this.f.forBatch = id; } } catch (e) { toast(e.message, 'error'); this.cur = null; }
    this.paint();
  }
  onEvent(type, msg) {
    if (!type.startsWith('batch.')) return;
    const d = msg.data || {}, id = d.batch_id || d.batch?.id;
    if (type === 'batch.item.progress' && this.cur && this.cur.id === id) {
      const it = this.cur.items.find((x) => x.id === d.item_id); if (it) { it.progress = d.progress; it.stage_now = d.stage; it.message = d.message; it.status = 'running'; }
      this.softPaint(); return;
    }
    clearTimeout(this.rt); this.rt = setTimeout(() => { if (this.cur && this.cur.id === id) this.openBatch(id); else if (!this.cur) this.loadList(); }, 250);
    if (type === 'batch.finished') toast(`Batch ${id} ${String(d.status).replace(/_/g, ' ')}`, d.status === 'done' ? 'success' : 'warn', { timeout: 7000 });
    if (type === 'batch.failed') toast(`Batch ${id} failed: ${d.error}`, 'error', { timeout: 10000 });
    if (type === 'batch.item.failed') toast(`Batch item ${d.item_id} failed: ${d.error || ''}`, 'error', { timeout: 8000 });
  }
  softPaint() { if (this.vl && this.cur) this.vl.set(this.cur.items); }
  paint() {
    this.querySelectorAll('[data-tab]').forEach((b) => { const on = b.dataset.tab === this.tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
    this.vl?.destroy(); this.vl = null;
    if (this.tab === 'series') return this.paintSeries();
    return this.cur ? this.paintDetail() : this.paintList();
  }

  // ------------------------------------------------------------ batch list + new batch
  paintList() {
    const stages = stageList(), sel = new Set(this.f.newStages || state.config?.batch?.stages || ['probe', 'detect', 'frames', 'contact_sheets']);
    this.body.innerHTML = `<div class="bt-cols"><section class="panel"><h2>Batches</h2>${this.list.length ? `<table class="tbl"><caption class="sr">Batches</caption><thead><tr><th>Batch</th><th>Status</th><th>Stages</th><th class="r">Items</th><th>Progress</th><th>Updated</th></tr></thead><tbody>${this.list.map((b) => { const c = b.counts || {}, n = b.items || 0; return `<tr><td><a href="#/project/${encodeURIComponent(state.slug)}/batch/${esc(b.id)}"><b>${esc(b.name || b.id)}</b></a><br><span class="mono small dim">${esc(b.id)}</span></td><td>${chip(b.status)}</td><td class="small">${esc((b.stages || []).join(', '))}</td><td class="r">${n}</td><td class="small">${c.done || 0} done${c.failed ? `, <span class="bad">${c.failed} failed</span>` : ''}${c.running ? `, ${c.running} running` : ''}${c.pending ? `, ${c.pending} pending` : ''}</td><td class="small dim">${esc(ago(b.updated_at))}</td></tr>`; }).join('')}</tbody></table>` : '<div class="empty-card"><h3>No batches yet</h3><p>Import a folder or glob of episode videos to run the same stages on all of them.</p></div>'}</section>
      <form class="panel" data-form="new" novalidate><h2>New batch</h2>
        <label class="fld">Videos: a file, a folder (recursive) or a glob like <span class="mono">/shows/futurama/**/*.mp4</span><span class="path-row"><input type="text" name="nb_path" class="nb-path" autocomplete="off" placeholder="/absolute/path/or/glob" value="${esc(this.f.newPath || '')}"><button type="button" class="btn" data-a="browse">Browse…</button></span></label>
        <label class="fld">Name (optional)<input type="text" name="nb_name" class="nb-name" autocomplete="off" value="${esc(this.f.newName || '')}"></label>
        <fieldset><legend>Stages</legend><div class="bt-stages">${stages.map((s) => `<label class="inl" title="${s.spends ? 'Spends money or credits: needs an aggregated estimate and one confirmation before the run' : 'Free'}"><input type="checkbox" name="nb_st_${esc(s.name)}" data-ns="${esc(s.name)}" ${sel.has(s.name) ? 'checked' : ''}> ${esc(s.name)}${s.spends ? ' <span class="spend-mark">spends</span>' : ''}</label>`).join('') || '<span class="dim small">Loading stages…</span>'}</div></fieldset>
        <label class="fld">Concurrency (items at once)<input type="number" name="nb_conc" class="nb-conc" min="1" max="8" value="${esc(this.f.newConc ?? state.config?.batch?.concurrency ?? 1)}"></label>
        <div class="btns"><button type="button" class="btn btn-primary" data-a="import" ${this.busy.import ? 'disabled' : ''}>${this.busy.import ? 'Importing…' : 'Create batch'}</button></div><p class="small dim">Creating a batch only lists the videos; nothing runs, and nothing is spent, until you run it.</p></form></div>`;
  }

  // ------------------------------------------------------------ batch detail
  paintDetail() {
    const b = this.cur, stages = stageList(), sel = new Set(this.f.stages || []), spends = [...sel].some((s) => stages.find((x) => x.name === s)?.spends);
    const c = b.counts || {}, running = b.running || b.status === 'running';
    this.body.innerHTML = `<div class="btns"><a class="btn btn-sm" href="#/project/${encodeURIComponent(state.slug)}/batch">&larr; All batches</a><h2 class="grow">${esc(b.name || b.id)} ${chip(b.status)} <span class="mono small dim">${esc(b.id)}</span></h2></div>
      ${b.error ? `<pre class="err-box">${esc(b.error)}</pre>` : ''}
      <div class="panel"><div class="bt-stat small"><span><b>${(b.items || []).length}</b> item(s)</span><span class="chip chip-ok">${c.done || 0} done</span><span class="chip chip-run">${c.running || 0} running</span><span class="chip">${c.pending || 0} pending</span><span class="chip ${c.failed ? 'chip-fail' : ''}">${c.failed || 0} failed</span><span class="chip ${c.cancelled ? 'chip-warn' : ''}">${c.cancelled || 0} cancelled</span></div>
        <fieldset><legend>Stages to run</legend><div class="bt-stages">${stages.map((s) => `<label class="inl"><input type="checkbox" name="bd_st_${esc(s.name)}" data-bs="${esc(s.name)}" ${sel.has(s.name) ? 'checked' : ''} ${running ? 'disabled' : ''}> ${esc(s.name)}${s.spends ? ' <span class="spend-mark">spends</span>' : ''}</label>`).join('')}</div>
        <label class="inl">Concurrency <input type="number" name="bd_conc" data-bc min="1" max="8" value="${esc(this.f.concurrency)}" ${running ? 'disabled' : ''}></label></fieldset>
        ${[...sel].includes('generate') ? `<fieldset><legend>Generation defaults for every item</legend><div class="fld-grid"><label class="fld">Prompt kind<select name="bd_kind" data-gk><option ${this.f.gen.prompt_kind === 'image_to_video' ? 'selected' : ''}>image_to_video</option><option ${this.f.gen.prompt_kind === 'text_to_video' ? 'selected' : ''}>text_to_video</option><option ${this.f.gen.prompt_kind === 'shot_keyframe' ? 'selected' : ''}>shot_keyframe</option></select></label><label class="fld">Model:mode (empty = each project's default)<input type="text" name="bd_mc" data-gm value="${esc(this.f.gen.mc)}" placeholder="vivix-w1:image2video" autocomplete="off"></label></div></fieldset>` : ''}
        <div class="btns">${spends ? `<button class="btn btn-primary" data-a="estimate" ${running || this.busy.est ? 'disabled' : ''}>${this.busy.est ? 'Estimating…' : 'Estimate the whole batch'} ${FREE}</button>` : `<button class="btn btn-primary" data-a="run" ${running || this.busy.run ? 'disabled' : ''}>Run batch ${FREE}</button>`}
          <button class="btn btn-danger-o" data-a="cancel" ${running ? '' : 'disabled'}>Cancel batch</button><button class="btn" data-a="retry" ${c.failed || c.cancelled ? '' : 'disabled'}>Retry failed items</button><button class="btn" data-a="summary">Summary</button></div>
        ${spends && !this.est ? '<p class="small warn-t">This selection includes stages that spend money or credits. Estimate first; the run only starts after you confirm the aggregated estimate once.</p>' : ''}</div>
      <div class="bt-est">${this.est ? this.estHtml(this.est) : ''}</div><div class="bt-sum"></div>
      <div class="vhead bt-row"><span>Item</span><span>Status</span><span>Stages</span><span>Progress</span><span></span></div><div class="bt-items" style="height:46vh"></div>`;
    this.vl = new VList(this.querySelector('.bt-items'), { rowH: 52, label: 'Batch items', empty: 'No items.', row: (it) => {
      const sg = Object.entries(it.stages || {}), pct = Math.round((it.progress ?? (it.status === 'done' ? 1 : 0)) * 100);
      return `<div class="bt-row" data-item="${esc(it.id)}"><span class="ellip" title="${esc(it.path)}"><b>${esc(it.name)}</b><br><span class="dim small">${it.project_slug ? `<a href="#/project/${encodeURIComponent(it.project_slug)}/overview">${esc(it.project_slug)}</a>` : 'not imported yet'}</span></span><span>${chip(it.status)}${it.attempts > 1 ? ` <span class="dim small">x${it.attempts}</span>` : ''}</span><span class="small">${sg.map(([k, v]) => `<span class="chip ${BST[v.status] || ''}" title="${esc(v.error || '')}">${esc(k)}</span>`).join(' ')}</span><span><span class="bar"><i class="${it.status === 'failed' ? 'bad' : ''}" style="width:${pct}%"></i></span> <span class="small dim">${esc(it.stage_now || '')} ${pct}%</span>${it.error ? `<div class="small bad ellip" title="${esc(it.error)}">${esc(it.error)}</div>` : ''}</span><span class="btns">${['running'].includes(it.status) ? '<button class="btn btn-sm btn-danger-o" data-a="itemcancel">Cancel</button>' : ''}${['failed', 'cancelled'].includes(it.status) ? '<button class="btn btn-sm" data-a="itemretry">Retry</button>' : ''}</span></div>`;
    } });
    this.vl.set(b.items || []);
  }
  estHtml(e) {
    const exp = Date.parse(e.expires_at) - Date.now(), expired = !(exp > 0);
    const t = e.total || {};
    return `<section class="panel bt-estimate" aria-label="Aggregated estimate"><h2>Aggregated estimate ${e.spends ? SPEND : ''}</h2>
      <div class="gm-sum"><div class="gm-stat gm-total"><span class="k">Credits (estimate)</span><b>${crn(t.credits)}</b><span class="u">credits</span></div><div class="gm-stat"><span class="k">AI calls</span><b>${t.ai_calls ?? 0}</b><span class="u">${t.ai_cost_usd == null ? 'cost unknown or subscription' : moneyText(t.ai_cost_usd)}</span></div><div class="gm-stat"><span class="k">Global credit cap</span><b class="small-b">${e.global_cap?.global_cap == null ? 'none' : CR(e.global_cap.global_cap)}</b></div><div class="gm-stat"><span class="k">Valid</span><b class="mono ${expired ? 'bad' : ''}">${expired ? 'expired' : `${Math.floor(exp / 60000)} min`}</b></div></div>
      <div class="bt-estitems">${(e.items || []).map((i) => `<div class="small bt-ei"><b>${esc(i.name)}</b> ${i.note ? `<span class="dim">${esc(i.note)}</span>` : ''}${i.ai ? ` AI ${i.ai.calls} call(s) ${i.ai.cost_usd == null ? '' : moneyText(i.ai.cost_usd)} ${i.ai.within_caps === false ? '<span class="chip chip-fail">over cap</span>' : ''}${i.ai.unconfigured ? ' <span class="chip chip-warn">no provider</span>' : ''}` : ''}${i.generate ? (i.generate.error ? ` <span class="err-text">${esc(i.generate.error)}</span>` : ` generation: <b>${crn(i.generate.credits)} credits</b> for ${i.generate.jobs} job(s)${i.generate.errors ? ` <span class="chip chip-warn">${i.generate.errors} item(s) not generatable</span>` : ''}`) : ''}</div>`).join('')}</div>
      <div class="btns"><button class="btn" data-a="estimate" ${this.busy.est ? 'disabled' : ''}>Estimate again ${FREE}</button><button class="btn btn-primary btn-lg" data-a="confirmrun" ${expired || this.busy.run ? 'disabled' : ''}>${this.busy.run ? 'Starting…' : `Run batch${t.credits ? ` and spend about ${crn(t.credits)} credits` : ''}`}</button></div>
      <p class="small dim">One confirmation covers the whole batch. Every item's own gate still re-quotes prices and checks the caps before anything is sent.</p></section>`;
  }
  stagesBody() {
    const b = { stages: [...(this.f.stages || [])] };
    if (this.f.concurrency !== '' && this.f.concurrency != null) b.concurrency = Number(this.f.concurrency);
    return b;
  }

  // ------------------------------------------------------------ series bible
  async loadLinks() { if (!state.slug) return; try { this.links = (await api.seriesLinks(state.slug)).links || []; } catch (e) { this.links = []; toast(e.message, 'error'); } if (this.tab === 'series') this.paintSeries(); }
  paintSeries() {
    const b = this.bible, d = this.dry, warns = b ? aliasWarnings(b) : [];
    this.body.innerHTML = `<div class="bt-cols"><div><section class="panel"><h2>Export</h2><p class="small dim">Writes this project's cast and sets (with stable ids) to a bible file you can import into the other episodes.</p>
        <div class="fld-grid"><label class="fld">Series name (optional)<input type="text" name="se_name" class="se-name" autocomplete="off" value="${esc(this.f.seName || '')}"></label><label class="fld">Style<select name="se_style" class="se-style"><option value="">none</option>${prod.styles.map((s) => `<option value="${esc(s.id)}" ${prod.activeStyle === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label></div>
        <div class="btns"><button class="btn btn-primary" data-a="sexport" ${this.busy.sx ? 'disabled' : ''}>${this.busy.sx ? 'Exporting…' : 'Export series bible'}</button></div>
        ${this.exported ? `<div class="ok-box small">Exported ${this.exported.bible.entries.length} entries (hash <span class="mono">${esc(String(this.exported.bible.bible_hash || '').slice(0, 12))}</span>) to <span class="mono">${esc(this.exported.rel)}</span>. <a href="${esc(this.exported.url)}" download="series-bible.json">Download series-bible.json</a></div>${aliasWarnings(this.exported.bible).map((w) => `<div class="warn-box small">${esc(w)}</div>`).join('')}` : ''}</section>
      <section class="panel"><h2>Import</h2><p class="small dim">Choose a bible file, review a dry run (nothing is written), then apply. A field you edited by hand after the last import is kept unless you tick it.</p>
        <label class="fld">Bible file (.json)<input type="file" name="se_file" class="se-file" accept=".json,application/json"></label>
        ${b ? `<div class="small"><b>${esc(b.series?.name || 'unnamed series')}</b> from <span class="mono">${esc(b.source_project || '?')}</span> · ${(b.entries || []).length} entries · ${Object.keys(b.aliases || {}).length} alias(es) · exported ${esc(b.exported_at || '')}</div>${warns.map((w) => `<div class="warn-box small"><b>Alias map:</b> ${esc(w)}</div>`).join('')}${b.note ? `<p class="small dim">${esc(b.note)}</p>` : ''}<div class="btns"><button class="btn btn-primary" data-a="dry" ${this.busy.dry ? 'disabled' : ''}>${this.busy.dry ? 'Comparing…' : 'Preview changes (dry run)'}</button></div>` : ''}
        ${this.impErr ? `<div class="err-box" role="alert">${esc(this.impErr)}</div>` : ''}${d ? this.dryHtml(d) : ''}</section></div>
      <section class="panel"><h2>Links <span class="dim small">${this.links ? this.links.length : '…'}</span></h2><p class="small dim">Which local asset each stable id points to in this project.</p><div class="vhead se-row"><span>Stable id</span><span>Local asset</span><span>Origin</span><span>Updated</span></div><div class="se-links" style="height:50vh"></div></section></div>`;
    this.vl = new VList(this.querySelector('.se-links'), { rowH: 28, label: 'Series links', empty: this.links ? 'No links yet. Export a bible (or import one) to create stable ids.' : 'Loading…', row: (l) => { const a = sem.assetById.get(l.asset_id); return `<div class="se-row"><span class="mono small ellip">${esc(l.stable_id)}</span><span class="small">${a ? `<a href="#/project/${encodeURIComponent(state.slug)}/${typePage(a.type)}/${esc(a.id)}">${esc(a.name)}</a>` : `<span class="mono">${esc(l.asset_id)}</span>`}</span><span><span class="chip ${l.origin === 'imported' ? 'chip-run' : l.origin === 'matched' ? 'chip-warn' : ''}" title="${l.origin === 'matched' ? 'Matched by name or alias, not by stable id: verify' : ''}">${esc(l.origin)}</span></span><span class="dim small">${esc(ago(l.updated_at))}</span></div>`; } });
    this.vl.set(this.links || []);
  }
  dryHtml(d) {
    const list = (items, f) => (items.length ? `<ul class="small">${items.slice(0, 200).map(f).join('')}</ul>` : '<p class="dim small">none</p>');
    const keptKeys = (d.kept || []).map((k) => `${k.stable_id}:${k.field}`);
    return `<div class="series-diff"><h3>Dry run <span class="chip">nothing written yet</span></h3>
      <h4>Will be added (${d.created.length})</h4>${list(d.created, (x) => `<li><span class="chip chip-ok">new</span> ${esc(x.name)} <span class="mono dim">${esc(x.stable_id)}</span></li>`)}
      <h4>Matched by name or alias, not by id (${d.matched.length})</h4>${d.matched.length ? '<p class="small warn-t">Verify these: a local asset whose name matches was linked. Its existing values count as your edits.</p>' : ''}${list(d.matched, (x) => `<li><span class="chip chip-warn">matched</span> ${esc(x.name || x.asset_id)} <span class="mono dim">${esc(x.stable_id)} &rarr; ${esc(x.asset_id)}</span></li>`)}
      <h4>Will be updated (${d.updated.length})</h4>${list(d.updated, (x) => `<li><span class="mono">${esc(x.stable_id)}</span> ${(x.fields || []).map((f) => `<span class="chip">${esc(f)}</span>`).join(' ')}</li>`)}
      <h4>Unchanged (${d.unchanged.length})</h4>
      <h4>Kept because you edited them (${(d.kept || []).length}) ${keptKeys.length ? `<button class="btn btn-sm" data-a="allkept">${keptKeys.every((k) => this.accept.has(k)) ? 'Untick all' : 'Take the bible value for all'}</button>` : ''}</h4>
      ${(d.kept || []).length ? `<table class="tbl"><thead><tr><th>Take bible</th><th>Asset</th><th>Field</th><th>Yours (kept)</th><th>Bible</th></tr></thead><tbody>${d.kept.map((k) => { const key = `${k.stable_id}:${k.field}`; return `<tr><td><input type="checkbox" name="kp_${esc(key)}" data-accept="${esc(key)}" ${this.accept.has(key) ? 'checked' : ''} aria-label="Take the bible's value for ${esc(k.field)} of ${esc(k.stable_id)}"></td><td class="mono small">${esc(k.stable_id)}</td><td>${esc(k.field)}</td><td class="small">${esc(typeof k.local === 'string' ? k.local : JSON.stringify(k.local))}<div class="dim">${esc(k.reason || '')}</div></td><td class="small">${esc(typeof k.incoming === 'string' ? k.incoming : JSON.stringify(k.incoming))}</td></tr>`; }).join('')}</tbody></table>` : '<p class="dim small">No manual edits would be overwritten.</p>'}
      <div class="btns"><button class="btn btn-primary" data-a="apply" ${this.busy.apply ? 'disabled' : ''}>${this.busy.apply ? 'Applying…' : `Apply import (${d.created.length} new, ${d.updated.length} updated${this.accept.size ? `, ${this.accept.size} conflict(s) taken from the bible` : ''})`}</button></div></div>`;
  }

  // ------------------------------------------------------------ events
  change(e) {
    const t = e.target;
    if (t.matches('.se-file')) return this.readBible(t.files?.[0]);
    if (t.dataset.accept) { if (t.checked) this.accept.add(t.dataset.accept); else this.accept.delete(t.dataset.accept); return this.paintSeries(); }
    if (t.dataset.bs !== undefined) { const s = new Set(this.f.stages); if (t.checked) s.add(t.dataset.bs); else s.delete(t.dataset.bs); this.f.stages = [...s]; this.est = null; return this.paintDetail(); }
    if (t.dataset.ns !== undefined) { const s = new Set(this.f.newStages || state.config?.batch?.stages || []); if (t.checked) s.add(t.dataset.ns); else s.delete(t.dataset.ns); this.f.newStages = [...s]; return; }
    if (t.matches('[data-bc]')) { this.f.concurrency = t.value; return; }
    if (t.matches('[data-gk]')) { this.f.gen.prompt_kind = t.value; this.est = null; return; }
    if (t.matches('[data-gm]')) { this.f.gen.mc = t.value.trim(); this.est = null; return; }
    if (t.matches('.nb-path')) this.f.newPath = t.value; if (t.matches('.nb-name')) this.f.newName = t.value; if (t.matches('.nb-conc')) this.f.newConc = t.value;
  }
  async readBible(file) {
    this.impErr = null; this.dry = null; this.bible = null; this.accept = new Set();
    if (file) { try { this.bible = JSON.parse(await file.text()); if (this.bible?.schema !== 'video-studio.series-bible') throw new Error(`Not a series bible (schema "${this.bible?.schema}")`); } catch (e) { this.impErr = `Cannot read this file: ${e.message}`; this.bible = null; } }
    this.paintSeries();
  }
  async click(e) {
    const tab = e.target.closest('[data-tab]'); if (tab) { goEntity('batch', tab.dataset.tab === 'series' ? 'series' : null); return; }
    const a = e.target.closest('[data-a]'); if (!a || a.disabled) return;
    const run = async (k, fn) => { this.busy[k] = true; this.paint(); try { return await fn(); } catch (er) { toast(`${er.message}${gateAdvice(er) ? ' ' + gateAdvice(er) : ''}`, 'error', { timeout: 12000 }); this.lastErr = er; } finally { this.busy[k] = false; this.paint(); } };
    const id = this.cur?.id, item = e.target.closest('[data-item]')?.dataset.item;
    switch (a.dataset.a) {
      case 'browse': { const p = await pickFile({ title: 'Choose a video, or a folder of videos', hint: 'Open a folder and press "Use this folder", or pick a file. You can also type a glob into the field.', dirs: true }); if (p) { this.f.newPath = p; this.syncNewForm(); this.paintList(); } return; }
      case 'import': {
        const form = this.querySelector('[data-form=new]'), path = form.querySelector('.nb-path').value.trim(); if (!path) return toast('Enter a path, folder or glob first', 'warn');
        const stages = [...form.querySelectorAll('[data-ns]:checked')].map((x) => x.dataset.ns), body = { stages, concurrency: Number(form.querySelector('.nb-conc').value) || undefined, name: form.querySelector('.nb-name').value.trim() || undefined };
        if (/[*?]/.test(path)) body.glob = path; else body.path = path;
        const r = await run('import', () => api.batchImport(body)); if (r) { this.f.newName = ''; this.f.newPath = ''; toast(`Batch created with ${r.batch.items.length} item(s). Nothing has run yet.`, 'success'); goEntity('batch', r.batch.id); } return;
      }
      case 'estimate': { const r = await run('est', () => api.batchEstimate(id, { ...this.stagesBody(), ...(this.f.stages.includes('generate') ? { generate: { defaults: { prompt_kind: this.f.gen.prompt_kind, ...(this.f.gen.mc.includes(':') ? { model: this.f.gen.mc.split(':')[0], mode: this.f.gen.mc.split(':')[1] } : {}) } } } : {}) })); if (r) { this.est = r.estimate; this.paintDetail(); } return; }
      case 'run': { const r = await run('run', () => api.batchRun(id, this.stagesBody())); if (r) toast('Batch started', 'success'); return; }
      case 'confirmrun': {
        const e2 = this.est; if (!e2 || this.busy.run) return;
        const ok = await confirmDialog({ title: `Run the whole batch${e2.total?.credits ? ` and spend ${crn(e2.total.credits)} credits` : ''}?`, confirmLabel: e2.total?.credits ? `Spend ${crn(e2.total.credits)} credits` : 'Run batch', danger: true,
          message: `${(e2.items || []).length} item(s), stages: ${e2.stages.join(', ')}. Generation: ${CR(e2.total?.credits || 0)} (estimate). AI calls: ${e2.total?.ai_calls ?? 0}${e2.total?.ai_cost_usd != null ? ` (${moneyText(e2.total.ai_cost_usd)})` : ' (cost unknown or subscription)'}. Global credit cap: ${e2.global_cap?.global_cap == null ? 'none' : CR(e2.global_cap.global_cap)}. One confirmation covers every item; each item still re-checks its price and cap.` });
        if (!ok) return;
        const r = await run('run', () => api.batchRun(id, { ...this.stagesBody(), confirm_estimate_id: e2.id })); if (r) { this.est = null; toast('Batch started', 'success'); } return;
      }
      case 'cancel': await run('c', () => api.batchCancel(id)); return this.openBatch(id);
      case 'retry': await run('r', () => api.batchRetry(id)); toast('Failed items are pending again; run the batch to retry them', 'info'); return this.openBatch(id);
      case 'itemcancel': await run('ic', () => api.batchItemCancel(id, item)); return this.openBatch(id);
      case 'itemretry': await run('ir', () => api.batchItemRetry(id, item)); toast('Item is pending again; run the batch to retry it', 'info'); return this.openBatch(id);
      case 'summary': { const r = await run('s', () => api.batchSummary(id)); if (r) { const s = r.summary; this.querySelector('.bt-sum').innerHTML = `<section class="panel"><h2>Summary</h2><div class="small">${s.totals.shots} shot(s), ${crn(s.totals.credits)} credits, ${Math.round(s.totals.duration_s || 0)} s of processing · ${s.failures.length} failure(s)</div>${s.failures.map((f) => `<div class="err-box small"><b>${esc(f.name)}</b>: ${esc(f.error)}</div>`).join('')}<table class="tbl"><thead><tr><th>Item</th><th>Status</th><th class="r">Shots</th><th class="r">Takes</th><th class="r">Credits</th></tr></thead><tbody>${s.items.map((i) => `<tr><td>${esc(i.name)}</td><td>${chip(i.status)}</td><td class="r">${i.shots ?? ''}</td><td class="r">${i.takes ?? ''}</td><td class="r">${i.credits ?? ''}</td></tr>`).join('')}</tbody></table></section>`; } return; }
      case 'sexport': { const r = await run('sx', () => api.seriesExport(state.slug, { name: this.querySelector('.se-name')?.value.trim() || undefined, style_id: this.querySelector('.se-style')?.value || undefined })); if (r) { this.exported = r; this.links = null; this.loadLinks(); toast('Series bible exported', 'success'); } return; }
      case 'dry': { this.impErr = null; const r = await run('dry', () => api.seriesImport(state.slug, { bible: this.bible, dry_run: true })); if (r) { this.dry = r; this.accept = new Set(); } else this.impErr = this.lastErr?.message; return this.paintSeries(); }
      case 'allkept': { const keys = (this.dry.kept || []).map((k) => `${k.stable_id}:${k.field}`); if (keys.every((k) => this.accept.has(k))) this.accept = new Set(); else this.accept = new Set(keys); return this.paintSeries(); }
      case 'apply': {
        const d = this.dry; if (!d) return;
        if (!(await confirmDialog({ title: 'Apply the series import?', confirmLabel: 'Apply import', message: `${d.created.length} asset(s) are added and ${d.updated.length} updated. ${this.accept.size ? `${this.accept.size} field(s) you edited are replaced by the bible's value.` : 'Fields you edited are kept.'} History is preserved (descriptions are stored as new versions).` }))) return;
        const r = await run('apply', () => api.seriesImport(state.slug, { bible: this.bible, dry_run: false, accept: [...this.accept] }));
        if (r) { toast(`Imported: ${r.created.length} added, ${r.updated.length} updated, ${(r.kept || []).length} kept`, 'success'); this.dry = null; this.accept = new Set(); this.links = null; this.loadLinks(); } else this.impErr = this.lastErr?.message; return this.paintSeries();
      }
      default:
    }
  }
  syncNewForm() { const f = this.querySelector('[data-form=new]'); if (!f) return; this.f.newName = f.querySelector('.nb-name').value; this.f.newConc = f.querySelector('.nb-conc').value; this.f.newStages = [...f.querySelectorAll('[data-ns]:checked')].map((x) => x.dataset.ns); }
}
customElements.define('vs-batch-page', VsBatchPage);
export { bus, prefs };
