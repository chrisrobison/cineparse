import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast, selectShot } from '../store.js';
import { sem, sceneOfShot } from '../sem.js';
import { prod, runJob, jobError, loadTakes } from '../prod.js';
import { pad4, bytes, ago } from '../util/time.js';
import { download } from '../util/fmt.js';

/** Generated media: every take of the project, manifest export, and an assembly PREVIEW (Phase 4 does the real assembly). */
class VsMediaPage extends VsElement {
  init() {
    this.f = { status: '', kind: '', chosen: '' }; this.result = null;
    this.innerHTML = `<div class="page-pad med"><div class="pagehead"><h1>Generated media</h1><span class="dim small">Clips and images you generated elsewhere and imported. Import them on a shot in Production.</span><span class="grow"></span><button class="btn" data-a="manifest">Export media manifest</button></div>
      <div class="med-sum panel"></div>
      <section class="panel"><h2>Takes</h2><div class="med-filters"></div><div class="med-table"></div></section>
      <section class="panel med-asm"><h2>Assembly preview <span class="chip chip-warn">preview only</span></h2></section>
      <section class="panel"><h2>Generation <span class="phase-badge">Phase 4</span></h2><p class="dim">Generating images and video from inside this app, and validating an assembled cut against the original, arrive in Phase 4. Until then: copy a prompt in Production, generate in your external tool, and import the result.</p>
        <div class="btns"><button class="btn" disabled title="Phase 4: not implemented">Generate with a provider (Phase 4)</button><button class="btn" disabled title="Phase 4: not implemented">Validate assembly (Phase 4)</button></div></section></div>`;
    ['prod:takes', 'prod:status', 'sem:scenes'].forEach((t) => this.sub(t, () => this.paint()));
    this.sub('job', () => this.paintAsm());
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => { const k = e.target.dataset.f; if (k) { this.f[k] = e.target.value; this.paintTable(); } if (e.target.name === 'scope') this.syncScope(); });
    this.paint(); this.paintAsm();
  }
  paint() {
    const ts = prod.takes, by = {}; for (const t of ts) by[t.status] = (by[t.status] || 0) + 1;
    const shotsWith = new Set(ts.map((t) => t.shot_id)).size, chosen = new Set(ts.filter((t) => t.chosen).map((t) => t.shot_id)).size;
    this.querySelector('.med-sum').innerHTML = !prod.takesLoaded ? '<div class="skeleton" style="height:40px"></div>' : `<div class="cont-stats"><span title="Distinct imported files, including reference images. One file can be used by several takes."><b>${prod.status?.media ?? '?'}</b> media file${prod.status?.media === 1 ? '' : 's'}</span><span title="A take attaches a media file to a shot"><b>${ts.length}</b> take${ts.length === 1 ? '' : 's'}</span><span><b>${shotsWith}</b> shot${shotsWith === 1 ? '' : 's'} with a take</span><span><b>${chosen}</b> of ${state.shots.length} shots with a chosen take</span>${Object.entries(by).map(([k, v]) => `<span class="dim">${v} ${k}</span>`).join('')}</div>`;
    this.querySelector('.med-filters').innerHTML = `<label class="inl">Status <select data-f="status"><option value="">All</option>${['pending', 'generated', 'approved', 'rejected'].map((x) => `<option ${this.f.status === x ? 'selected' : ''}>${x}</option>`).join('')}</select></label><label class="inl">Kind <select data-f="kind"><option value="">All</option><option value="video" ${this.f.kind === 'video' ? 'selected' : ''}>video</option><option value="keyframe" ${this.f.kind === 'keyframe' ? 'selected' : ''}>keyframe</option></select></label><label class="inl">Chosen <select data-f="chosen"><option value="">All</option><option value="1" ${this.f.chosen === '1' ? 'selected' : ''}>chosen only</option></select></label>`;
    this.paintTable(); this.paintAsm();
  }
  paintTable() {
    const el = this.querySelector('.med-table'), slug = encodeURIComponent(state.slug);
    const ts = prod.takes.filter((t) => (!this.f.status || t.status === this.f.status) && (!this.f.kind || t.kind === this.f.kind) && (!this.f.chosen || t.chosen))
      .sort((a, b) => (state.byId.get(a.shot_id)?.start ?? 0) - (state.byId.get(b.shot_id)?.start ?? 0) || a.take_no - b.take_no);
    if (!prod.takes.length) { el.innerHTML = '<div class="empty-card"><h3>No takes yet</h3><p>Open a shot in Production and import a generated clip or image. Drag and drop works on the Takes panel.</p><a class="btn btn-primary" href="#/project/' + slug + '/production">Open Production</a></div>'; return; }
    el.innerHTML = `<table class="tbl"><thead><tr><th></th><th>Shot</th><th>Take</th><th>Status</th><th>Rating</th><th>Prompt</th><th>Generator</th><th>File</th><th>Added</th></tr></thead><tbody>${ts.map((t) => { const m = t.media, sh = state.byId.get(t.shot_id); return `<tr><td>${m?.thumb_url ? `<img class="med-th" src="${esc(m.thumb_url)}" alt="" loading="lazy">` : ''}</td><td><a href="#/project/${slug}/production/${esc(t.shot_id)}" data-open="${esc(t.shot_id)}">${sh ? pad4(sh.index) : esc(t.shot_id)}</a></td><td>#${t.take_no} ${t.kind}${t.chosen ? ' <b class="tk-gold">&#9733;</b>' : ''}</td><td><span class="chip ${t.status === 'approved' ? 'chip-ok' : t.status === 'rejected' ? 'chip-fail' : ''}">${t.status}</span></td><td>${t.rating ? '&#9733;'.repeat(t.rating) : ''}</td><td class="small">${t.prompt_id ? `${esc(t.prompt_id)} v${t.prompt_version ?? '?'}` : '<span class="dim">none</span>'}</td><td class="small">${esc([t.generator, t.model].filter(Boolean).join(' / '))}</td><td class="small dim">${m ? `${esc(m.original_name)} · ${bytes(m.size_bytes)}${m.duration ? ` · ${m.duration.toFixed(1)} s` : ''}` : 'no media'}</td><td class="small dim">${esc(ago(t.created_at))}</td></tr>`; }).join('') || '<tr><td colspan="9" class="dim">No takes match the filters.</td></tr>'}</tbody></table>`;
  }

  // ------------------------------------------------------------ assembly preview
  paintAsm() {
    const el = this.querySelector('.med-asm'); if (!el) return;
    const keep = {}; for (const x of el.querySelectorAll('select,input')) if (x.name) keep[x.name] = x.type === 'checkbox' ? x.checked : x.value;
    const r = this.result, busy = state.job.running;
    el.innerHTML = `<h2>Assembly preview <span class="chip chip-warn">preview only</span></h2>
      <p class="dim small">Joins the <b>chosen</b> take of each shot, in shot order, at the <b>original</b> shot durations, into one MP4 so you can judge rhythm. It is a rough preview: proper assembly and validation are Phase 4. Shots are always in the original order; choose which take plays by choosing it in Production.</p>
      <div class="asm-form"><label class="fld">Shots<select name="scope"><option value="all">All shots</option><option value="scene">One scene</option><option value="range">Shot range</option><option value="sel">Selected shots (${state.multi.size})</option></select></label>
        <label class="fld scope-scene" hidden>Scene<select name="scene">${sem.scenes.map((s) => `<option value="${esc(s.id)}">${esc(s.name || s.id)}</option>`).join('')}</select></label>
        <span class="scope-range" hidden><label class="fld">From<select name="from">${state.shots.map((s) => `<option value="${esc(s.id)}">${pad4(s.index)}</option>`).join('')}</select></label> <label class="fld">To<select name="to">${state.shots.map((s, i) => `<option value="${esc(s.id)}" ${i === Math.min(state.shots.length - 1, 9) ? 'selected' : ''}>${pad4(s.index)}</option>`).join('')}</select></label></span>
        <label class="fld">Fit to the original duration<select name="fit"><option value="hold">hold: pad short takes with the last frame, cut long ones</option><option value="trim">trim: cut long takes, never pad (short takes are flagged and run short)</option><option value="speed">speed: retime each take to the shot duration</option><option value="natural">natural: each take at its own length</option></select></label>
        <label class="fld">Shots without a chosen take<select name="missing"><option value="skip">skip them</option><option value="original">use the original footage</option><option value="placeholder">black placeholder</option></select></label>
        <label class="fld">Audio<select name="audio"><option value="none">none</option><option value="takes">from the takes</option><option value="original">from the original</option></select></label>
        <label class="inl"><input type="checkbox" name="watermark" checked> PREVIEW watermark</label></div>
      <div class="btns"><button class="btn btn-primary" data-a="asm" ${busy || !prod.takes.some((t) => t.chosen) ? 'disabled' : ''} title="${prod.takes.some((t) => t.chosen) ? '' : 'No shot has a chosen take yet'}">Build preview</button></div>
      <div class="asm-plan small dim"></div><vs-job-bar stages="assembly_preview" label="Assembling preview"></vs-job-bar>
      ${r ? `<h4>Result</h4><video class="cmp3-result" controls preload="metadata" src="${esc(r.url)}"></video><div class="small dim">${r.duration?.toFixed(2)} s &middot; ${r.used} shot${r.used === 1 ? '' : 's'} used${r.skipped_shots?.length ? `, ${r.skipped_shots.length} skipped` : ''}${r.short_shots?.length ? `, <b class="bad">${r.short_shots.length} short take${r.short_shots.length === 1 ? '' : 's'} not padded</b>` : ''} &middot; <a href="${esc(r.url)}" download>download</a></div>
        <details><summary class="small">Timeline of the preview</summary><table class="tbl"><thead><tr><th>Shot</th><th>Used</th><th>Seconds</th><th>Note</th></tr></thead><tbody>${(r.timeline || []).map((x) => `<tr><td>${esc(x.shot_id)}</td><td>${esc(x.use)}</td><td>${Number(x.duration).toFixed(2)}</td><td class="dim small">${esc(x.note || '')}${x.short ? ' <span class="chip chip-warn">short</span>' : ''}</td></tr>`).join('')}</tbody></table></details>` : ''}`;
    for (const x of el.querySelectorAll('select,input')) if (x.name in keep) { if (x.type === 'checkbox') x.checked = keep[x.name]; else x.value = keep[x.name]; }
    this.syncScope();
    const chosen = prod.takes.filter((t) => t.chosen).length;
    el.querySelector('.asm-plan').textContent = `${chosen} chosen take${chosen === 1 ? '' : 's'} across ${state.shots.length} shots.`;
  }
  syncScope() { const el = this.querySelector('.med-asm'), s = el.querySelector('[name=scope]'); if (!s) return; el.querySelector('.scope-scene').hidden = s.value !== 'scene'; el.querySelector('.scope-range').hidden = s.value !== 'range'; }
  selection() {
    const el = this.querySelector('.med-asm'), v = (n) => el.querySelector(`[name=${n}]`).value, scope = v('scope');
    if (scope === 'scene') return { scene_id: v('scene') };
    if (scope === 'range') { const a = state.byId.get(v('from')), b = state.byId.get(v('to')); const [lo, hi] = a.index <= b.index ? [a, b] : [b, a]; return { shots: `${lo.id}-${hi.id}` }; }
    if (scope === 'sel') return { shot_ids: [...state.multi] };
    return {};
  }
  async click(e) {
    const open = e.target.closest('[data-open]'); if (open) { selectShot(open.dataset.open, { origin: 'media' }); return; }
    const a = e.target.closest('[data-a]'); if (!a) return;
    if (a.dataset.a === 'manifest') { try { const r = await api.exportProject(state.slug, 'media_manifest'); toast(`Manifest written to ${r.rel}`, 'success'); if (r.url) download(r.url); } catch (er) { toast(er.message, 'error', { timeout: 9000 }); } return; }
    if (a.dataset.a === 'asm') {
      const el = this.querySelector('.med-asm'), v = (n) => el.querySelector(`[name=${n}]`).value;
      const body = { ...this.selection(), fit: v('fit'), missing: v('missing'), audio: v('audio'), watermark: el.querySelector('[name=watermark]').checked };
      a.disabled = true;
      try {
        const { job, output } = await runJob(() => api.assemble(state.slug, body), 'assembly_preview');
        if (job.status !== 'finished' || !output?.url) toast(`Assembly preview: ${jobError(job) || job.status}`, 'error', { timeout: 10000 });
        else { this.result = output; toast('Assembly preview ready', 'success'); }
      } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
      this.paintAsm();
    }
  }
}
customElements.define('vs-media-page', VsMediaPage);
export { sceneOfShot, loadTakes };
