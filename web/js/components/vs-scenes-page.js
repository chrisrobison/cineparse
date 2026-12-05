import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast, seek, selectShot, thumbUrl, goEntity, shotPos } from '../store.js';
import { sem, loadScenes, setFocusScene, linesOverlapping, assetOf } from '../sem.js';
import { runAi } from '../ai-run.js';
import { dialog, formDialog, confirmDialog, openLightbox } from '../ui.js';
import { tc, dur, pad4 } from '../util/time.js';
import { hslFor, typePage } from '../util/fmt.js';

const sceneTitle = (sc) => sc.name || sc.id;

/** Scenes: list, detail (shots strip, dialogue, contact sheet, boundary explanation) and manual scene/sequence operations. */
class VsScenesPage extends VsElement {
  init() {
    this.detail = null; this.detailId = null; this.seqFilter = ''; this.props = null;
    this.innerHTML = `<div class="scn">
      <div class="scn-bar"><h1>Scenes</h1><span class="scn-info dim"></span><span class="grow"></span>
        <select class="scn-seq" aria-label="Filter by sequence"></select>
        <button class="btn btn-sm" data-a="new-seq">Sequences…</button>
        <button class="btn btn-sm" data-a="new-scene" title="Move the selected shots into a new scene">New scene from selected shots</button>
        <button class="btn btn-sm" data-a="sheets" title="One contact sheet per scene">Scene contact sheets</button>
        <button class="btn btn-primary btn-sm" data-a="identify" title="Group shots into scenes. Works without an AI provider (uses visual similarity, cuts, audio gaps, dialogue)">Identify scenes</button></div>
      <div class="scn-body"><div class="scn-list" role="listbox" aria-label="Scenes"></div><div class="scn-detail" aria-live="polite"></div></div></div>`;
    this.list = this.querySelector('.scn-list'); this.det = this.querySelector('.scn-detail');
    ['sem:scenes', 'sem:assets', 'sem:analysis'].forEach((t) => this.sub(t, () => { this.syncRoute(); this.paintList(); this.loadDetail(true); }));
    this.sub('sem:dialogue', () => this.paintDetail());
    this.sub('route', () => this.syncRoute());
    this.sub('selection', () => this.paintStripSel());
    this.sub('job', () => this.paintBar());
    this.sub('shots', () => this.paintDetail());
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => { if (e.target.matches('.scn-seq')) { this.seqFilter = e.target.value; this.paintList(); } if (e.target.matches('.seq-pick')) this.setSequence(e.target.value); });
    this.listen(this, 'keydown', (e) => { const c = e.target.closest?.('.scn-card'); if (c && (e.key === 'Enter' || e.key === ' ') && e.target === c) { e.preventDefault(); this.select(c.dataset.id); } });
    this.listen(this, 'dragstart', (e) => { const t = e.target.closest?.('.sh-th'); if (!t) return; const ids = state.multi.has(t.dataset.id) ? [...state.multi] : [t.dataset.id]; e.dataTransfer.setData('application/x-vs-shots', JSON.stringify(ids)); e.dataTransfer.effectAllowed = 'move'; });
    this.listen(this, 'dragover', (e) => { const c = e.target.closest?.('.scn-card'); if (c && e.dataTransfer.types.includes('application/x-vs-shots')) { e.preventDefault(); c.classList.add('drop'); } });
    this.listen(this, 'dragleave', (e) => e.target.closest?.('.scn-card')?.classList.remove('drop'));
    this.listen(this, 'drop', (e) => {
      const c = e.target.closest?.('.scn-card'); if (!c) return; c.classList.remove('drop');
      const raw = e.dataTransfer.getData('application/x-vs-shots'); if (!raw) return; e.preventDefault();
      this.move(c.dataset.id, JSON.parse(raw));
    });
    this.paintList(); this.paintBar(); this.syncRoute();
    if (state.slug) api.sequenceProposals(state.slug).then((r) => { this.props = r.proposals; this.paintBar(); }).catch(() => {});
  }
  cleanup() { setFocusScene(null); }

  get cur() { return sem.sceneById.get(this.detailId) || null; }
  syncRoute() {
    if (!state.slug) return;
    const id = state.route.entity;
    const real = id && sem.sceneById.has(id) ? id : null;
    if (id && !real && sem.scenesLoaded) {
      const r = sem.scenes.find((s) => s.id === id); void r;
      api.scene(state.slug, id).then((x) => { if (x.resolved_id && x.resolved_id !== id) { toast(`${id} was merged into ${x.resolved_id}`, 'info'); goEntity('scenes', x.resolved_id, { replace: true }); } }).catch(() => goEntity('scenes', null, { replace: true }));
      return;
    }
    if (real && real !== this.detailId) { this.detailId = real; setFocusScene(real); this.loadDetail(); const sc = sem.sceneById.get(real); if (sc && Math.abs(state.time - sc.start) > 0.01 && !(state.time >= sc.start && state.time < sc.end)) seek(sc.start, 'ui'); this.paintList(); }
    else if (!id && this.detailId) { this.detailId = null; this.detail = null; setFocusScene(null); this.paintList(); this.paintDetail(); }
    else if (!id && !this.detailId && sem.scenes.length) { /* nothing selected yet */ this.paintDetail(); }
  }
  select(id) { goEntity('scenes', id); }

  paintBar() {
    const busy = state.job.running;
    this.querySelectorAll('.scn-bar .btn').forEach((b) => { b.disabled = busy && ['identify', 'sheets'].includes(b.dataset.a); });
    const un = sem.unassigned;
    this.querySelector('.scn-info').textContent = sem.scenesLoaded ? `${sem.scenes.length} scenes${un ? ` · ${un} shot${un > 1 ? 's' : ''} unassigned (identify scenes to place them)` : ''}` : 'Loading…';
    const sel = this.querySelector('.scn-seq');
    sel.hidden = !sem.sequences.length;
    sel.innerHTML = `<option value="">All sequences</option>${sem.sequences.map((q) => `<option value="${esc(q.id)}" ${q.id === this.seqFilter ? 'selected' : ''}>${esc(q.name || q.id)}</option>`).join('')}<option value="none" ${this.seqFilter === 'none' ? 'selected' : ''}>No sequence</option>`;
  }
  paintList() {
    this.paintBar();
    if (!sem.scenesLoaded) { this.list.innerHTML = '<div class="skeleton" style="height:90px;margin:6px"></div>'; this.paintDetail(); return; }
    let sc = sem.scenes;
    if (this.seqFilter) sc = sc.filter((s) => (this.seqFilter === 'none' ? !s.sequence_id : s.sequence_id === this.seqFilter));
    if (!sem.scenes.length) {
      this.list.innerHTML = `<div class="empty-card"><h3>No scenes yet</h3><p>Scenes group shots by location, characters, time of day, visual similarity, audio gaps and dialogue continuity. Identifying them works <b>without</b> an AI provider (using the signals available); a text model, if selected, only adjudicates close calls and writes titles and summaries.</p>
        ${state.shots.length ? '<button class="btn btn-primary" data-a="identify">Identify scenes</button>' : '<p class="dim">There are no shots yet: run the pipeline from the Overview page.</p>'}</div>`;
      this.paintDetail(); return;
    }
    this.list.innerHTML = sc.map((s) => {
      const th = s.thumbnail_url ? `${s.thumbnail_url}?v=${state.frameEpoch}` : null;
      const seq = s.sequence_id ? sem.sequences.find((q) => q.id === s.sequence_id) : null;
      const chars = (s.characters || []).slice(0, 3);
      return `<div class="scn-card ${s.id === this.detailId ? 'sel' : ''}" role="option" tabindex="0" aria-selected="${s.id === this.detailId}" data-id="${esc(s.id)}">
        <div class="scn-th">${th ? `<img src="${esc(th)}" alt="" loading="lazy">` : '<span class="noimg">no frames</span>'}<span class="scn-n">${esc(s.id.replace('scene_', '#'))}</span></div>
        <div class="scn-meta"><div class="scn-t ${s.name ? '' : 'dim'}">${esc(sceneTitle(s))}${s.name_edited ? ' <i class="mk" title="Name edited by you">✎</i>' : ''}${s.origin === 'manual' ? ' <span class="chip chip-warn" title="Created by hand">manual</span>' : ''}${s.pinned_shots?.length ? ` <span class="chip" title="${s.pinned_shots.length} shot(s) placed by hand stay here when scenes are re-identified">${s.pinned_shots.length} pinned</span>` : ''}</div>
          <div class="dim small mono">${tc(s.start, false)} – ${tc(s.end, false)} · ${dur(s.duration)} · ${s.shot_count} shots</div>
          ${s.summary ? `<div class="scn-sum small">${esc(s.summary)}${s.summary_edited ? ' <i class="mk" title="Summary edited by you">✎</i>' : ''}</div>` : ''}
          <div class="scn-chips">${s.location ? `<span class="chip">${esc(s.location.name)}</span>` : ''}${chars.map((c) => `<span class="chip chip-char" style="--c:${hslFor(c.asset_id, 40, 40)}">${esc(c.name)}</span>`).join('')}${(s.characters || []).length > 3 ? `<span class="dim small">+${s.characters.length - 3}</span>` : ''}${seq ? `<span class="chip chip-seq">${esc(seq.name || seq.id)}</span>` : ''}</div></div></div>`;
    }).join('') || '<p class="empty-inline">No scenes in this sequence.</p>';
    this.paintDetail();
  }

  async loadDetail(quiet) {
    const id = this.detailId; if (!id) return;
    try {
      const r = await api.scene(state.slug, id);
      if (id !== this.detailId) return;
      this.detail = r.scene; this.paintDetail();
    } catch (e) { if (!quiet) toast(e.message, 'error'); }
  }
  paintDetail() {
    const sc = this.detail && this.detail.id === this.detailId ? this.detail : null;
    if (!this.detailId || !sc) {
      this.det.innerHTML = this.detailId ? '<div class="skeleton" style="height:120px"></div>' : (sem.scenes.length ? '<div class="empty-inline">Select a scene to see its shots, dialogue, contact sheet and why its boundary was placed. Selecting a scene seeks the video and highlights it on the timeline.</div>' : '');
      return;
    }
    const slug = encodeURIComponent(state.slug), listIdx = sem.scenes.findIndex((s) => s.id === sc.id);
    const lines = linesOverlapping(sc.start, sc.end).filter((l) => l.kind !== 'music' || true);
    const th = sc.contact_sheet_url;
    this.det.innerHTML = `
      <div class="det-head"><h2 class="${sc.name ? '' : 'dim'}">${esc(sceneTitle(sc))} ${sc.name_edited ? '<i class="mk" title="Name edited by you; re-identification keeps it">✎ edited</i>' : ''} ${sc.origin === 'manual' ? '<span class="chip chip-warn">manual</span>' : ''}</h2>
        <div class="btns"><button class="btn btn-sm" data-a="rename">Rename</button><button class="btn btn-sm" data-a="summary">Edit summary</button>
          <button class="btn btn-sm" data-a="split" title="Start a new scene at the selected shot">Split at selected shot</button>
          <button class="btn btn-sm" data-a="merge-prev" ${listIdx <= 0 ? 'disabled' : ''}>Merge into previous</button><button class="btn btn-sm" data-a="merge-next" ${listIdx < 0 || listIdx >= sem.scenes.length - 1 ? 'disabled' : ''}>Merge next into this</button>
          <button class="btn btn-sm" data-a="move-here" title="Move the selected shots into this scene">Move selected shots here</button>
          <button class="btn btn-sm btn-danger-o" data-a="delete">Delete</button></div></div>
      <div class="det-player"><vs-player></vs-player></div>
      <div class="kv"><span class="k">Time</span><span class="v mono">${tc(sc.start)} – ${tc(sc.end)} · ${dur(sc.duration)} · ${sc.shot_count} shots</span></div>
      <div class="kv"><span class="k">Sequence</span><span class="v"><select class="seq-pick" aria-label="Sequence of this scene"><option value="">none</option>${sem.sequences.map((q) => `<option value="${esc(q.id)}" ${q.id === sc.sequence_id ? 'selected' : ''}>${esc(q.name || q.id)}</option>`).join('')}</select></span></div>
      <div class="kv"><span class="k">Locations</span><span class="v">${(sc.locations || []).length ? sc.locations.map((l) => `<a class="chip" href="#/project/${slug}/locations/${esc(l.asset_id)}">${esc(l.name)} <span class="dim">${l.shots}</span></a>`).join(' ') : '<span class="unk">none identified</span>'}</span></div>
      <div class="kv"><span class="k">Characters</span><span class="v">${(sc.characters || []).length ? sc.characters.map((c) => `<a class="chip chip-char" style="--c:${hslFor(c.asset_id, 40, 40)}" href="#/project/${slug}/characters/${esc(c.asset_id)}">${esc(c.name)} <span class="dim">${c.shots}</span></a>`).join(' ') : '<span class="unk">none identified</span>'}</span></div>
      <section class="det-sec"><h3>Summary ${sc.summary_edited ? '<i class="mk" title="edited by you">✎ edited</i>' : ''}</h3>${sc.summary ? `<p>${esc(sc.summary)}</p>` : '<p class="dim">No summary. Add one with "Edit summary", or select a text-generation provider and re-identify scenes.</p>'}</section>
      <section class="det-sec"><h3>Shots <span class="dim">(${sc.shots?.length || sc.shot_count}) · drag onto another scene to move; click / Ctrl / Shift to select</span></h3><div class="shot-strip2" role="listbox" aria-multiselectable="true" aria-label="Shots in this scene">${(sc.shots || []).map((s) => this.shotThumb(s, sc)).join('')}</div></section>
      <section class="det-sec"><h3>Dialogue <span class="dim">${lines.length ? `(${lines.length})` : ''}</span></h3>${lines.length ? `<div class="dlg-ex">${lines.slice(0, 8).map((l) => `<button class="dlg-mini" data-a="seek" data-t="${l.start}"><span class="mono dim">${tc(l.start, false)}</span> <b>${esc(l.character_name || (l.speaker_label !== 'unknown' ? l.speaker_label : ''))}</b> ${esc(l.text.trim())}</button>`).join('')}${lines.length > 8 ? `<a href="#/project/${slug}/dialogue">+${lines.length - 8} more in the Dialogue page</a>` : ''}</div>` : `<p class="dim">${sem.lines.length ? 'No dialogue in this scene.' : 'No transcript yet (Dialogue page → Transcribe).'}</p>`}</section>
      <section class="det-sec"><h3>Contact sheet</h3>${th ? `<img class="scn-sheet" src="${esc(th)}?v=${state.frameEpoch}" alt="Contact sheet of ${esc(sceneTitle(sc))}" data-a="sheet" tabindex="0">` : '<p class="dim">No contact sheet for this scene yet. <button class="btn btn-sm" data-a="sheet-gen">Generate scene sheet</button></p>'}</section>
      <section class="det-sec"><h3>Why this scene starts here</h3>${this.boundaryHtml(sc.boundary_before, sc)}
        ${(sc.shots || []).filter((s, i) => i > 0 && s.boundary_before).length ? `<details class="inner-cuts"><summary>Cuts inside this scene (${(sc.shots || []).filter((s, i) => i > 0 && s.boundary_before).length}): scores below the threshold</summary>${(sc.shots || []).filter((s, i) => i > 0 && s.boundary_before).map((s) => `<div class="cut-row"><b>Shot ${esc(this.idx(s.id))}</b> ${this.boundaryHtml(s.boundary_before, sc, true)}</div>`).join('')}</details>` : ''}</section>`;
    this.paintStripSel();
  }
  idx(id) { const sh = state.byId.get(id); return sh ? pad4(sh.index) : id; }
  shotThumb(s, sc) {
    const sh = state.byId.get(s.id), th = sh ? thumbUrl(sh) : null;
    return `<button class="sh-th" role="option" draggable="true" data-id="${esc(s.id)}" title="Shot ${esc(this.idx(s.id))} · ${tc(s.start)} · ${s.duration.toFixed(2)}s · ${s.membership === 'manual' ? 'placed by hand (pinned)' : 'automatic'}">
      ${th ? `<img src="${esc(th)}" alt="" loading="lazy" draggable="false">` : '<span class="noimg"></span>'}<span class="sh-n">${esc(this.idx(s.id))}</span>${s.membership === 'manual' ? '<i class="pin" title="pinned">📌</i>' : ''}</button>`;
  }
  paintStripSel() {
    this.querySelectorAll('.sh-th').forEach((b) => { const on = state.multi.has(b.dataset.id); b.classList.toggle('sel', on); b.classList.toggle('cur', b.dataset.id === state.selected); b.setAttribute('aria-selected', on); });
  }
  boundaryHtml(b, sc, compact) {
    if (!b) return `<p class="dim small">${sc.origin === 'manual' ? 'This scene boundary was set by hand.' : 'No boundary score is stored for this cut (first scene of the source, or shots were moved by hand).'}</p>`;
    const pct = Math.round(b.score * 100), th = Math.round((b.threshold ?? 0.5) * 100);
    const rs = b.reasons || [];
    return `<div class="bnd"><div class="bnd-score"><span class="bar bnd-bar" title="score ${b.score?.toFixed?.(3)} vs threshold ${b.threshold}"><i style="width:${pct}%"></i><u style="left:${th}%"></u></span><span>score <b>${b.score?.toFixed?.(2)}</b> ${b.threshold != null ? `vs threshold ${b.threshold}` : ''} → <span class="chip ${b.decision === 'boundary' ? 'chip-ok' : ''}">${esc(b.decision || '')}</span></span></div>
      ${compact ? `<span class="dim small">${rs.filter((r) => r.available).sort((a, c) => (c.weight * (c.evidence ?? 0)) - (a.weight * (a.evidence ?? 0))).slice(0, 2).map((r) => esc(r.signal + ': ' + (r.detail || ''))).join(' · ')}</span>` : `<table class="tbl"><thead><tr><th>Signal</th><th class="r">Weight</th><th>Says "new scene"</th><th>Detail</th></tr></thead><tbody>${rs.map((r) => `<tr class="${r.available ? '' : 'muted-row'}"><td>${esc(r.signal)}${r.signal === 'manual' ? ' <i class="mk">✎</i>' : ''}</td><td class="r">${r.weight ?? ''}</td><td>${r.available && r.evidence != null ? `<span class="score" title="${r.evidence}"><i style="width:${Math.round(r.evidence * 100)}%"></i></span> ${r.evidence.toFixed(2)}` : '<span class="unk">not available</span>'}</td><td class="dim">${esc(r.detail || '')}</td></tr>`).join('')}</tbody></table>
      <p class="dim small">score = Σ weight × evidence ÷ Σ weight of available signals; signals that are not available never dilute the score.</p>`}</div>`;
  }

  // ------------------------------------------------------------ actions
  async click(e) {
    const card = e.target.closest('.scn-card'); if (card) return this.select(card.dataset.id);
    const th = e.target.closest('.sh-th');
    if (th) { selectShot(th.dataset.id, { mode: e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'range' : 'single', origin: 'scene' }); return; }
    if (e.target.closest('.scn-sheet')) { const sc = this.detail; return openLightbox([{ url: `${sc.contact_sheet_url}?v=${state.frameEpoch}`, caption: sceneTitle(sc) }]); }
    const a = e.target.closest('[data-a]'); if (!a) return;
    const act = a.dataset.a, sc = this.detail;
    try {
      switch (act) {
        case 'identify': return runAi('scenes');
        case 'seek': return seek(Number(a.dataset.t), 'ui');
        case 'sheets': { await api.sceneSheets(state.slug, {}); toast('Generating scene contact sheets…', 'info'); break; }
        case 'sheet-gen': { await api.sceneSheets(state.slug, { scenes: [sc.id] }); toast('Generating scene sheet…', 'info'); break; }
        case 'new-seq': return this.sequencesDialog();
        case 'new-scene': {
          const ids = [...state.multi]; if (!ids.length) return toast('Select shots first (click shots in the strip or the timeline)', 'warn');
          const v = await formDialog({ title: 'New scene from selected shots', message: `${ids.length} shot${ids.length > 1 ? 's' : ''} will be moved into a new scene (pinned: re-identification keeps them there).`, fields: [{ name: 'name', label: 'Name (optional)' }] }); if (!v) return;
          const r = await api.createScene(state.slug, { shots: ids, ...(v.name ? { name: v.name } : {}) }); await loadScenes(); this.select(r.scene.id); toast('Scene created', 'success'); break;
        }
        case 'rename': { const v = await formDialog({ title: 'Rename scene', fields: [{ name: 'name', label: 'Name', value: sc.name || '', placeholder: sc.id, help: 'Leave blank to clear your name (a machine title may return on re-identification).' }] }); if (!v) return; await api.patchScene(state.slug, sc.id, { name: v.name.trim() || null }); toast('Scene renamed (kept across re-identification)', 'success'); break; }
        case 'summary': { const v = await formDialog({ title: 'Edit summary', fields: [{ name: 'summary', label: 'Summary', type: 'textarea', rows: 6, value: sc.summary || '' }] }); if (!v) return; await api.patchScene(state.slug, sc.id, { summary: v.summary.trim() || null }); toast('Summary saved (never overwritten by the model)', 'success'); break; }
        case 'delete': { if (!(await confirmDialog({ title: 'Delete scene?', message: `Delete ${sceneTitle(sc)}? Its shots become unassigned until scenes are identified again.`, confirmLabel: 'Delete', danger: true }))) return; await api.deleteScene(state.slug, sc.id); this.detailId = null; this.detail = null; goEntity('scenes', null); toast('Scene deleted', 'success'); break; }
        case 'split': {
          const at = state.selected; if (!at || !sc.shot_ids.includes(at)) return toast('Select a shot inside this scene: the new scene starts at it', 'warn');
          if (at === sc.shot_ids[0]) return toast('Pick a shot after the first one', 'warn');
          const r = await api.splitScene(state.slug, sc.id, at); await loadScenes(); this.select(r.scenes[1].id); toast('Scene split', 'success'); break;
        }
        case 'merge-prev': case 'merge-next': {
          const i = sem.scenes.findIndex((s) => s.id === sc.id); const other = sem.scenes[i + (act === 'merge-prev' ? -1 : 1)]; if (!other) return;
          const [keep, from] = act === 'merge-prev' ? [other, sc] : [sc, other];
          if (!(await confirmDialog({ title: 'Merge scenes?', message: `Merge ${sceneTitle(from)} into ${sceneTitle(keep)}? The merged id stays resolvable.`, confirmLabel: 'Merge', danger: true }))) return;
          await api.mergeScenes(state.slug, keep.id, from.id); await loadScenes(); this.select(keep.id); toast('Scenes merged', 'success'); break;
        }
        case 'move-here': { const ids = [...state.multi].filter((id) => !sc.shot_ids.includes(id)); if (!ids.length) return toast('Select shots that are not already in this scene', 'warn'); await this.move(sc.id, ids); return; }
        default: return;
      }
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
    await loadScenes(); this.loadDetail(true);
  }
  async move(sceneId, ids) {
    if (!ids.length) return;
    try { await api.moveShots(state.slug, sceneId, ids); toast(`${ids.length} shot${ids.length > 1 ? 's' : ''} moved to ${sceneTitle(sem.sceneById.get(sceneId) || { id: sceneId })} (pinned)`, 'success'); await loadScenes(); this.loadDetail(true); } catch (e) { toast(e.message, 'error', { timeout: 9000 }); }
  }
  async setSequence(id) { try { await api.patchScene(state.slug, this.detailId, { sequence_id: id || null }); await loadScenes(); this.loadDetail(true); } catch (e) { toast(e.message, 'error'); } }

  async sequencesDialog() {
    const render = () => `${sem.sequences.length ? `<table class="tbl"><thead><tr><th>Sequence</th><th>Scenes</th><th>Time</th><th></th></tr></thead><tbody>${sem.sequences.map((q) => `<tr><td><b>${esc(q.name || q.id)}</b><div class="dim small">${esc(q.summary || '')}</div></td><td>${(q.scene_ids || []).map((id) => esc(sceneTitle(sem.sceneById.get(id) || { id }))).join(', ') || '<span class="dim">empty</span>'}</td><td class="mono small">${tc(q.start ?? 0, false)}–${tc(q.end ?? 0, false)}</td><td><button type="button" class="btn btn-sm" data-q="edit" data-id="${esc(q.id)}">Edit</button> <button type="button" class="btn btn-sm btn-danger-o" data-q="del" data-id="${esc(q.id)}">Delete</button></td></tr>`).join('')}</tbody></table>` : '<p class="dim">No sequences yet. A sequence groups consecutive scenes (for example everything in one location).</p>'}
      <h4>Suggestions <span class="dim">(runs of consecutive scenes sharing a location or characters; nothing is created automatically)</span></h4>${(this.props || []).length ? this.props.map((p, i) => `<div class="seq-prop"><span>${(p.scene_ids || []).map((id) => esc(sceneTitle(sem.sceneById.get(id) || { id }))).join(' → ')}<br><span class="dim small">${esc(p.note || (p.reasons || []).join('; '))}</span></span><button type="button" class="btn btn-sm" data-q="prop" data-i="${i}">Create</button></div>`).join('') : '<p class="dim small">None.</p>'}`;
    let ctl;
    const reopen = () => { ctl.el.querySelector('.seq-body').innerHTML = render(); };
    const done = dialog({ title: 'Sequences', wide: true, html: `<div class="seq-body">${render()}</div><button type="button" class="btn btn-sm btn-primary" data-q="new">New sequence…</button>`, actions: [{ id: 'close', label: 'Close', cancel: true }],
      mount: (el, c) => { ctl = c; el.addEventListener('click', async (ev) => {
        const b = ev.target.closest('[data-q]'); if (!b) return;
        try {
          if (b.dataset.q === 'new') { if (await this.editSequence(null)) reopen(); }
          else if (b.dataset.q === 'edit') { if (await this.editSequence(sem.sequences.find((q) => q.id === b.dataset.id))) reopen(); }
          else if (b.dataset.q === 'del') { await api.deleteSequence(state.slug, b.dataset.id); await loadScenes(); reopen(); }
          else if (b.dataset.q === 'prop') { const p = this.props[Number(b.dataset.i)]; await api.createSequence(state.slug, { name: `Sequence ${sem.sequences.length + 1}`, scene_ids: p.scene_ids }); await loadScenes(); reopen(); }
        } catch (er) { toast(er.message, 'error'); }
      }); } });
    await done; this.paintList();
  }
  async editSequence(q) {
    const v = await formDialog({ title: q ? 'Edit sequence' : 'New sequence', wide: true,
      fields: [{ name: 'name', label: 'Name', value: q?.name || '', required: true }, { name: 'summary', label: 'Summary', type: 'textarea', rows: 2, value: q?.summary || '' }],
      html: `<fieldset class="dlg-fs"><legend>Scenes</legend><div class="seq-scenes">${sem.scenes.map((s) => `<label class="inl"><input type="checkbox" name="sc_${esc(s.id)}" ${q?.scene_ids?.includes(s.id) ? 'checked' : ''}> ${esc(sceneTitle(s))} <span class="dim small">${tc(s.start, false)}</span></label>`).join('')}</div></fieldset>`,
      mount: (f) => { this._seqForm = f; } });
    if (!v) return false;
    const ids = sem.scenes.filter((s) => this._seqForm.elements[`sc_${s.id}`]?.checked).map((s) => s.id);
    if (q) await api.patchSequence(state.slug, q.id, { name: v.name, summary: v.summary, scene_ids: ids }); else await api.createSequence(state.slug, { name: v.name, summary: v.summary, scene_ids: ids });
    await loadScenes(); return true;
  }
}
customElements.define('vs-scenes-page', VsScenesPage);
