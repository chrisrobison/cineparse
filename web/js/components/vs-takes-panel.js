import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast, bus, prefs, setRouteTake } from '../store.js';
import { prod, shotStatus, loadTakes, promptsOf, KIND_LABEL, runJob } from '../prod.js';
import { dialog, confirmDialog, formDialog, pickFile, openLightbox } from '../ui.js';
import { chooseSource, importMedia } from '../util/import-media.js';
import { copyText } from '../util/clip.js';
import { absPath } from '../prod.js';
import { bytes, ago } from '../util/time.js';
import { openGenerate } from '../ui.js';
import { SPEND, driftBadge, driftText, CR, crn, gen } from '../gen.js';
import { val, valBadge } from '../validation.js';

const ST = { pending: 'chip', generated: 'chip-run', approved: 'chip-ok', rejected: 'chip-fail' };
/** selected take for the comparison player (shared through the bus) */
export const sel = { takeId: null };
/** remember the take shown in the comparison player per shot, so a reload restores it */
export const rememberTake = (shotId, takeId) => { if (shotId && takeId) prefs.set('prodTakes', { ...(prefs.get('prodTakes') || {}), [shotId]: takeId }); };

/** Takes of ONE shot: strip of generated media with status, chosen star, rating and notes; import by path, upload or drag-drop. */
class VsTakesPanel extends VsElement {
  init() {
    this.shotId = null; this.dragDepth = 0;
    this.innerHTML = `<section class="tk" aria-label="Takes"><div class="tk-head"><h3>Takes <span class="tk-n dim"></span></h3><span class="grow"></span>
      <button class="btn btn-sm btn-primary" data-a="generate" title="Generate takes with OpenArt: choose a model, see the free estimate, then confirm. Spends real credits only after you confirm.">Generate… ${SPEND}</button>
      <button class="btn btn-sm" data-a="import" title="Import a generated image or video (server file or browser upload)">Import media…</button>
      <button class="btn btn-sm" data-a="pending" title="Track a generation that is still running or not imported yet">New pending take</button></div>
      <div class="tk-body"></div><div class="tk-drop" hidden><div>Drop generated video or image files to import them as takes</div></div></section>`;
    this.body = this.querySelector('.tk-body');
    ['prod:takes', 'prod:prompts', 'val:list'].forEach((t) => this.sub(t, () => this.paint()));
    this.sub('prod:seltake', () => this.paintSel());
    this.sub('route', () => { if (state.route.takeId && state.route.shotId === this.shotId) this.paint(); });
    this.listen(this, 'click', (e) => this.click(e));
    const tk = this.querySelector('.tk');
    this.listen(tk, 'dragenter', (e) => { if (!this.hasFiles(e)) return; e.preventDefault(); this.dragDepth++; this.querySelector('.tk-drop').hidden = false; });
    this.listen(tk, 'dragover', (e) => { if (this.hasFiles(e)) e.preventDefault(); });
    this.listen(tk, 'dragleave', () => { if (--this.dragDepth <= 0) { this.dragDepth = 0; this.querySelector('.tk-drop').hidden = true; } });
    this.listen(tk, 'drop', async (e) => {
      if (!this.hasFiles(e)) return; e.preventDefault(); this.dragDepth = 0; this.querySelector('.tk-drop').hidden = true;
      const files = [...e.dataTransfer.files]; if (!files.length || !this.shotId) return;
      await importMedia({ shotId: this.shotId }, { files });
    });
    this.paint();
  }
  hasFiles(e) { return [...(e.dataTransfer?.types || [])].includes('Files'); }
  setShot(id) { if (id === this.shotId) return; this.shotId = id; sel.takeId = null; this.paint(); }
  get takes() { return prod.takesByShot.get(this.shotId) || []; }

  paint() {
    if (!this.shotId) { this.body.innerHTML = ''; return; }
    const ts = this.takes;
    this.querySelector('.tk-n').textContent = ts.length ? `(${ts.length}${ts.some((t) => t.chosen) ? ', chosen: ' + ts.filter((t) => t.chosen).map((t) => `${t.kind} #${t.take_no}`).join(', ') : ''})` : '';
    // default selection for compare: chosen video, else first video, else first take
    const routed = state.route.page === 'production' && state.route.shotId === this.shotId ? state.route.takeId : null;   // #/project/x/production/<shot>/<take>[/wipe]
    if (routed && prod.takesLoaded) { const rt = ts.find((t) => t.id === routed && t.media); if (rt && sel.takeId !== rt.id) { sel.takeId = rt.id; bus.emit('prod:seltake'); } else if (!rt && ts.length) setRouteTake(null); }
    if (!ts.find((t) => t.id === sel.takeId)) { const remembered = (prefs.get('prodTakes') || {})[this.shotId]; const d = ts.find((t) => t.id === remembered && t.media) || ts.find((t) => t.chosen && t.kind === 'video') || ts.find((t) => t.kind === 'video' && t.media) || ts.find((t) => t.media) || null; sel.takeId = d?.id || null; bus.emit('prod:seltake'); }
    if (!prod.takesLoaded) { this.body.innerHTML = '<div class="skeleton" style="height:90px"></div>'; return; }
    if (!ts.length) { this.body.innerHTML = `<div class="empty-card tk-empty"><h3>No takes yet</h3><p>Copy a prompt into your image or video generator, then import the result here as a take. Drag a file onto this panel, or use <b>Import media…</b>.</p><button class="btn btn-primary" data-a="import">Import a generated clip…</button></div>`; return; }
    this.body.innerHTML = `<div class="tk-grid">${ts.map((t) => this.card(t)).join('')}</div>`;
    this.paintSel();
  }
  card(t) {
    const m = t.media, shot = state.byId.get(t.shot_id);
    const poster = m?.poster_url || m?.thumb_url, dur = m?.duration, od = shot?.duration;
    const ratio = dur && od ? dur / od : null;
    const promptTag = t.prompt_id ? `<span class="chip" title="${esc((t.prompt_text || '').slice(0, 300))}">${esc(t.prompt_id)} v${t.prompt_version ?? '?'}</span>` : '<span class="dim small" title="Not recorded at import time">no prompt recorded</span>';
    return `<article class="tk-card ${t.chosen ? 'chosen' : ''} st-${t.status}" data-id="${t.id}" tabindex="0" aria-label="Take ${t.take_no}, ${t.kind}, ${t.status}${t.chosen ? ', chosen' : ''}">
      <button class="tk-th" data-a="select" title="${m ? 'Show in the comparison player' : 'No media attached yet'}">${poster ? `<img src="${esc(poster)}" alt="" loading="lazy">` : '<span class="noimg">no media</span>'}${t.chosen ? '<b class="tk-star" title="Chosen take">&#9733;</b>' : ''}<span class="tk-kind">${t.kind === 'video' ? 'video' : 'image'}</span>${dur ? `<span class="tk-dur">${dur.toFixed(1)} s</span>` : ''}</button>
      <div class="tk-m"><div class="tk-t"><b>#${t.take_no}</b> <span class="chip ${ST[t.status] || ''}">${esc(t.status)}</span></div>
        <div class="tk-rate" role="radiogroup" aria-label="Rating">${[1, 2, 3, 4, 5].map((n) => `<button class="star ${t.rating >= n ? 'on' : ''}" data-rate="${n}" role="radio" aria-checked="${t.rating === n}" aria-label="${n} star${n > 1 ? 's' : ''}">&#9733;</button>`).join('')}</div>
        <div class="small">${promptTag}</div>
        ${ratio ? `<div class="small dim" title="Take duration versus the original shot">${dur.toFixed(2)} s vs ${od.toFixed(2)} s &middot; ${ratio.toFixed(2)}x</div>` : ''}
        ${t.generator || t.model || t.seed ? `<div class="small dim ellip" title="generator / model / seed">${esc([t.generator, t.model, t.seed && `seed ${t.seed}`].filter(Boolean).join(' · '))}</div>` : ''}
        ${this.genMeta(t)}
        ${val.byTake.get(t.id) ? `<div class="small">${valBadge(val.byTake.get(t.id).effective_status)}</div>` : ''}
        ${t.notes ? `<div class="small dim ellip" title="${esc(t.notes)}">${esc(t.notes)}</div>` : ''}</div>
      <div class="tk-act">
        ${t.chosen ? '<button class="btn btn-sm on" data-a="unchoose" title="Remove the chosen mark">&#9733; Chosen</button>' : `<button class="btn btn-sm" data-a="choose" ${t.status === 'pending' || t.status === 'rejected' ? 'disabled' : ''} title="${t.status === 'pending' ? 'Attach media first' : t.status === 'rejected' ? 'Rejected takes cannot be chosen' : 'Choose this take for the shot (approves it)'}">&#9734; Choose</button>`}
        <button class="btn btn-sm" data-a="details" title="Metadata, prompt text, notes">Details</button>
        ${t.status === 'pending' ? '<button class="btn btn-sm" data-a="attach" title="Attach the generated file to this pending take">Attach…</button>' : ''}
        ${t.status !== 'rejected' ? '<button class="btn btn-sm" data-a="reject">Reject</button>' : '<button class="btn btn-sm" data-a="restore" title="Back to generated">Restore</button>'}
        <button class="btn btn-sm btn-danger-o" data-a="delete" aria-label="Delete take ${t.take_no}">&times;</button></div></article>`;
  }
  /** generation metadata of a take imported from OpenArt (settings.openart): model, estimate vs approximate actual credits, drift badge, creation id */
  genMeta(t) {
    const o = t.settings?.openart; if (!o) return '';
    return `<div class="small tk-gen" title="Generated with OpenArt (job ${esc(o.job_id || '')})"><span class="chip chip-run">OpenArt</span> ${esc(o.model || '')} <span class="dim">${esc(o.mode || '')}</span> ${driftBadge(o.drift)}<br><span class="dim">est ${crn(o.credits_est)}${o.credits_actual != null ? ` · actual ${o.credits_approximate ? '~' : ''}${crn(o.credits_actual)}` : ''} credits</span></div>`;
  }
  paintSel() { this.querySelectorAll('.tk-card').forEach((c) => c.classList.toggle('sel', c.dataset.id === sel.takeId)); }

  async click(e) {
    const rate = e.target.closest('[data-rate]');
    const card = e.target.closest('.tk-card');
    if (rate && card) { const t = this.takes.find((x) => x.id === card.dataset.id); const n = Number(rate.dataset.rate); return this.op(() => api.putTake(state.slug, t.id, { rating: t.rating === n ? null : n })); }
    const a = e.target.closest('[data-a]'); if (!a) return;
    const act = a.dataset.a, slug = state.slug;
    if (act === 'import') { const s = await chooseSource(); if (s && this.shotId) await importMedia({ shotId: this.shotId }, s); return; }
    if (act === 'generate') return this.shotId && openGenerate({ kind: 'shot', shotIds: [this.shotId] });
    if (act === 'pending') return this.newPending();
    const t = card && this.takes.find((x) => x.id === card.dataset.id); if (!t) return;
    switch (act) {
      case 'select': sel.takeId = t.id; rememberTake(this.shotId, t.id); setRouteTake(t.id); bus.emit('prod:seltake'); if (t.media?.media_type === 'image') openLightbox([{ url: t.media.url, caption: `Take #${t.take_no}` }], 0); return;
      case 'choose': return this.op(() => api.takeOp(slug, t.id, 'choose'), `Take #${t.take_no} chosen`);
      case 'unchoose': return this.op(() => api.takeOp(slug, t.id, 'unchoose'), 'Choice removed');
      case 'reject': { const v = await formDialog({ title: `Reject take #${t.take_no}?`, fields: [{ name: 'note', label: 'Why (optional)', type: 'textarea', rows: 2 }], okLabel: 'Reject' }); if (!v) return; return this.op(() => api.takeOp(slug, t.id, 'reject', { note: v.note || undefined }), 'Rejected'); }
      case 'restore': return this.op(() => api.takeOp(slug, t.id, 'status', { status: 'generated' }), 'Restored to generated');
      case 'delete': if (!(await confirmDialog({ title: 'Delete this take?', message: 'The take record is removed. The imported media file stays in the project.', confirmLabel: 'Delete', danger: true }))) return; return this.op(() => api.deleteTake(slug, t.id), 'Take deleted');
      case 'details': return this.details(t);
      case 'attach': return this.attach(t);
      default:
    }
  }
  async op(fn, ok) {
    try { await fn(); if (ok) toast(ok, 'success', { timeout: 2200 }); } catch (e) { toast(e.message, 'error', { timeout: 9000 }); }
    await loadTakes();
  }
  async newPending() {
    const prompts = [...promptsOf('shot', this.shotId).values()];
    const v = await formDialog({ title: 'Track a pending take', message: 'A pending take has no media yet. Attach the file when the generator finishes.', fields: [
      { name: 'kind', label: 'Kind', type: 'select', value: 'video', options: [['video', 'video clip'], ['keyframe', 'keyframe image']] },
      { name: 'prompt', label: 'Prompt used', type: 'select', options: [['', '(none)'], ...prompts.map((p) => [`${p.id}@${p.version}`, `${KIND_LABEL[p.kind] || p.kind} v${p.version}`])] },
      { name: 'generator', label: 'Generator' }, { name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }], okLabel: 'Create' });
    if (!v) return;
    const [pid, pver] = String(v.prompt || '').split('@');
    await this.op(() => api.createTake(state.slug, this.shotId, { kind: v.kind, prompt_id: pid || undefined, prompt_version: pver ? Number(pver) : undefined, generator: v.generator || undefined, notes: v.notes || undefined }), 'Pending take created');
  }
  async attach(t) {
    const s = await chooseSource({ imagesToo: t.kind === 'keyframe' }); if (!s) return;
    try {
      let r;
      if (s.path) r = await api.mediaImport(state.slug, { path: s.path, kind: t.kind });
      else r = await api.uploadMedia(state.slug, s.files[0], { kind: t.kind });
      await api.takeOp(state.slug, t.id, 'attach', { media_id: r.media.id });
      await api.takeOp(state.slug, t.id, 'status', { status: 'generated' }).catch(() => {});
      toast('Media attached', 'success');
    } catch (e) { toast(e.message, 'error', { timeout: 9000 }); }
    await loadTakes();
  }
  openartDetails(o) {
    const kv = (k, v) => (v == null || v === '' ? '' : `<div class="kv"><span class="k">${k}</span><span class="v">${v}</span></div>`);
    return `<h4>Generated with OpenArt</h4>${kv('Model / mode', `${esc(o.model)} ${esc(o.mode || '')}`)}${kv('Creation id', o.creation_id ? `<span class="mono">${esc(o.creation_id)}</span>` : '')}${kv('Job / estimate', `${esc(o.job_id || '')} ${esc(o.estimate_id || '')}`)}
      ${kv('Credits (estimate)', o.credits_est != null ? CR(o.credits_est) : '')}${kv('Credits (actual, approximate when jobs overlapped)', o.credits_actual != null ? `${o.credits_approximate ? '~' : ''}${CR(o.credits_actual)}` : 'not known')}${kv('Parameters', o.params ? `<span class="mono small">${esc(JSON.stringify(o.params))}</span>` : '')}
      ${o.drift ? `<div class="warn-box small"><b>Drift:</b> OpenArt recorded something different from what the app sent.<pre class="pp3-text">${esc(driftText(o.drift))}</pre></div>` : ''}`;
  }
  async details(t) {
    const m = t.media; const rows = [['Take', `#${t.take_no} (${t.kind})`], ['Status', t.status + (t.chosen ? ', chosen' : '')], ['Generator', t.generator], ['Model', t.model], ['Seed', t.seed], ['Prompt', t.prompt_id ? `${t.prompt_id} v${t.prompt_version ?? '?'}` : null],
      ['File', m?.original_name], ['Size', m ? bytes(m.size_bytes) : null], ['Resolution', m ? `${m.width}x${m.height}` : null], ['Duration', m?.duration ? `${m.duration.toFixed(3)} s` : null], ['Codec', m ? [m.vcodec, m.acodec].filter(Boolean).join(' / ') : null], ['Hash', m?.hash?.slice(0, 16)], ['Imported', m ? ago(m.created_at) : null]]
      .filter(([, v]) => v != null && v !== '');
    const v = await dialog({ title: `Take #${t.take_no} details`, wide: true, okLabel: 'Save changes',
      html: `<div class="tk-det">${rows.map(([k, x]) => `<div class="kv"><span class="k">${k}</span><span class="v">${esc(x)}</span></div>`).join('')}${t.settings?.openart ? this.openartDetails(t.settings.openart) : ''}${t.settings ? `<details><summary class="small">Raw settings</summary><div class="mono small">${esc(JSON.stringify(t.settings))}</div></details>` : ''}</div>
        ${t.prompt_text ? `<details><summary>Prompt text used</summary><pre class="pp3-text">${esc(t.prompt_text)}</pre><button class="btn btn-sm" type="button" data-copyprompt>Copy it</button></details>` : ''}
        ${m ? `<div class="btns"><button class="btn btn-sm" type="button" data-copypath>Copy file path</button> <a class="btn btn-sm" href="${esc(m.url)}" download>Download</a></div>` : ''}`,
      fields: [{ name: 'generator', label: 'Generator / tool', value: t.generator || '' }, { name: 'model', label: 'Model', value: t.model || '' }, { name: 'seed', label: 'Seed', value: t.seed ?? '' },
        { name: 'prompt', label: 'Prompt used', type: 'select', value: t.prompt_id ? `${t.prompt_id}@${t.prompt_version}` : '', options: [['', '(none / not recorded)'], ...[...promptsOf('shot', t.shot_id).values()].map((p) => [`${p.id}@${p.version}`, `${KIND_LABEL[p.kind] || p.kind}, ${p.id} v${p.version} (${p.author})`]), ...(t.prompt_id && ![...promptsOf('shot', t.shot_id).values()].some((p) => p.id === t.prompt_id && p.version === t.prompt_version) ? [[`${t.prompt_id}@${t.prompt_version}`, `${t.prompt_id} v${t.prompt_version} (recorded at import)`]] : [])] },
        { name: 'rating', label: 'Rating (1-5)', type: 'number', min: 1, max: 5, step: 1, value: t.rating ?? '' }, { name: 'notes', label: 'Notes', type: 'textarea', rows: 3, value: t.notes || '' }, { name: 'continuity_notes', label: 'Continuity notes', type: 'textarea', rows: 2, value: t.continuity_notes || '' }],
      mount: (form) => { form.addEventListener('click', (e) => { if (e.target.closest('[data-copyprompt]')) copyText(t.prompt_text, 'the prompt used'); if (e.target.closest('[data-copypath]')) copyText(absPath(m.path), 'file path'); }); } });
    if (!v) return;
    const f = v.values, [pid, pver] = String(f.prompt || '').split('@'), same = (pid || null) === (t.prompt_id || null) && (!pid || Number(pver) === t.prompt_version);
    await this.op(() => api.putTake(state.slug, t.id, { rating: f.rating || null, notes: f.notes, continuity_notes: f.continuity_notes, generator: f.generator, model: f.model, seed: f.seed === '' ? null : f.seed, ...(same ? {} : { prompt_id: pid || null, prompt_version: pver ? Number(pver) : undefined }) }), 'Saved');
  }
}
customElements.define('vs-takes-panel', VsTakesPanel);
export { pickFile, runJob, shotStatus };
