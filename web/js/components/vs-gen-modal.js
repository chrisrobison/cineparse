import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, bus, toast, thumbUrl } from '../store.js';
import { prod, promptsOf, SHOT_KINDS, KIND_LABEL, kindsForAsset } from '../prod.js';
import { sem, assetOf } from '../sem.js';
import { gen, CR, crn, SPEND, FREE, loadModels, loadProfiles, refreshCatalog, loadJobs, loadLedger, setBalance, modelModes, profileOf, mediaOfKind, gateAdvice, jobsOfShot, ACTIVE, balanceAsOf, driftBadge } from '../gen.js';
import { confirmDialog } from '../ui.js';
import { pad4 } from '../util/time.js';

const START_FRAMES = [['keyframe', 'Chosen keyframe take (rejected if none is chosen)'], ['source_frame', 'Source frame of the original shot'], ['previous_last_frame', 'Last frame of the previous shot']];
const MAX_JOBS = 200;
const fmtv = (v) => (v && typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Estimate summary used by the Generate flow. Credits always carry their unit; an estimate is never shown as an actual. */
export function estimateSummaryHtml(est) {
  const cap = est.cap || {}, after = est.balance != null ? est.balance - est.credits_total : null;
  const capTxt = cap.project_cap == null && cap.global_cap == null ? 'no cap set' : `${cap.remaining != null ? CR(cap.remaining) + ' remaining' : 'n/a'} of ${cap.project_cap != null ? CR(cap.project_cap) + ' (project)' : CR(cap.global_cap) + ' (global)'}, ${CR(cap.committed)} committed`;
  return `<div class="gm-sum" role="group" aria-label="Estimate summary">
    <div class="gm-stat gm-total"><span class="k">Estimated total</span><b>${crn(est.credits_total)}</b><span class="u">credits (estimate)</span></div>
    <div class="gm-stat"><span class="k">Jobs</span><b>${est.jobs}</b><span class="u">${est.items.filter((i) => !i.error).reduce((n, i) => n + (i.count || 1), 0)} output(s)</span></div>
    <div class="gm-stat"><span class="k">Balance now</span><b>${crn(est.balance)}</b><span class="u">credits${after != null ? `, about ${crn(after)} after` : ''}</span></div>
    <div class="gm-stat"><span class="k">Credit cap</span><b class="small-b">${esc(capTxt)}</b></div>
    <div class="gm-stat"><span class="k">Valid for</span><b class="gm-exp mono" data-exp="${esc(est.expires_at || '')}">--:--</b></div>
    <div class="gm-chips"><span class="chip ${est.affordable ? 'chip-ok' : 'chip-fail'}">${est.affordable ? 'affordable' : 'NOT affordable (balance too low)'}</span> <span class="chip ${est.within_cap ? 'chip-ok' : 'chip-fail'}">${est.within_cap ? 'within cap' : 'EXCEEDS the credit cap'}</span> <span class="chip">estimate ${esc(est.status)}</span></div></div>`;
}

function itemHtml(it) {
  if (it.error) return `<div class="gm-item gm-item-err"><b>${esc(it.spec?.shot_id || it.spec?.asset_id || 'item')}</b> cannot be generated and is not part of the total: <span class="err-text">${esc(it.error)}</span> <span class="mono small dim">${esc(it.error_code || '')}</span></div>`;
  const shot = it.shot_id ? state.byId.get(it.shot_id) : null, asset = it.asset_id ? assetOf(it.asset_id) : null;
  const p = it.params || {}, pl = it.plan || {}, dp = pl.duration && typeof pl.duration === 'object' ? pl.duration : null;
  const reqDur = p.duration ?? pl.requested_duration;
  const other = Object.entries(p).filter(([k]) => k !== 'prompt');
  return `<details class="gm-item" ${it.warnings?.length ? 'open' : ''}><summary><b>${shot ? `Shot ${pad4(shot.index)}` : asset ? esc(asset.name) : esc(it.shot_id || it.asset_id)}</b> <span class="dim mono small">${esc(it.job_id)}</span> · ${esc(it.model)} <span class="dim">${esc(it.mode)}</span> · <b>${crn(it.credits)} credits</b>${it.count > 1 ? ` (${it.count} variants)` : ''}${it.warnings?.length ? ` <span class="chip chip-warn">${it.warnings.length} note${it.warnings.length > 1 ? 's' : ''}</span>` : ''}${it.affordable === false ? ' <span class="chip chip-fail">not affordable</span>' : ''}</summary>
    ${it.warnings?.length ? `<ul class="gm-warn">${it.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
    <div class="gm-cols"><div>
      <h4>Plan</h4>
      ${shot && reqDur != null ? `<div class="kv"><span class="k">Duration</span><span class="v">clip ${esc(reqDur)} s vs shot ${shot.duration.toFixed(2)} s${Number(reqDur) < shot.duration - 0.05 ? ' <span class="chip chip-warn">shorter than the shot</span>' : Number(reqDur) > shot.duration + 0.05 ? ' <span class="chip chip-warn">longer: needs trimming</span>' : ''}</span></div>` : ''}
      ${p.aspectRatio || pl.aspect ? `<div class="kv"><span class="k">Aspect</span><span class="v">${esc(p.aspectRatio ?? pl.aspect)}${pl.aspect && p.aspectRatio && pl.aspect !== p.aspectRatio ? ` (plan: ${esc(pl.aspect)})` : ''}</span></div>` : ''}
      ${dp ? `<div class="small dim">${Object.entries(dp).map(([k, v]) => `${esc(k)}: ${esc(fmtv(v))}`).join(' · ')}</div>` : ''}
      <div class="small dim gm-params">${other.map(([k, v]) => `<span class="chip">${esc(k)} ${esc(fmtv(v))}</span>`).join(' ')}</div>
      <h4>Reference and start-frame slots</h4>
      ${(it.refs || []).length ? `<ul class="gm-refs">${it.refs.map((r) => `<li><span class="chip">${esc(r.field || r.role)}</span> <span class="chip">${esc(r.role)}</span> ${esc(r.source || '')}${r.locked ? ' <span class="chip chip-ok" title="Locked canon reference: kept as is">locked character ref</span>' : ''}${r.asset_id ? ` <span class="mono small dim">${esc(r.asset_id)}</span>` : ''}</li>`).join('')}</ul>` : '<p class="dim small">No reference images: the prompt text alone is sent.</p>'}
    </div><div>
      <h4>Exact prompt sent ${it.prompt?.id ? `<span class="dim mono small">${esc(it.prompt.id)} v${it.prompt.version}</span>` : ''}</h4>
      <pre class="gm-prompt-text" tabindex="0" aria-label="Exact prompt text that will be sent (read-only)">${esc(p.prompt ?? it.prompt?.text ?? '')}</pre>
      <p class="dim small">Read-only. OpenArt records the prompt it received; if that differs, the take gets a ${driftBadge({ prompt: {} })} badge.</p>
    </div></div></details>`;
}

/** Generate flow: 1 configure, 2 free estimate, 3 explicit confirm. Nothing is submitted without a fresh estimate id and a click on the cost-labelled button + a confirmation dialog. */
class VsGenModal extends VsElement {
  init() {
    this.hidden = true; this.o = null; this.est = null; this.res = null; this.err = null; this.submitting = false; this.estimating = false;
    this.sub('gen:open', (o) => this.open(o));
    ['gen:models'].forEach((t) => this.sub(t, () => { if (!this.hidden && !this.est) this.paint(); }));
    this.sub('prod:prompts', () => this.checkEstimate());
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => this.change(e));
    this.listen(this, 'keydown', (e) => this.keydown(e));
  }
  cleanup() { clearInterval(this.timer); }
  get cls() { return mediaOfKind(this.cfg?.prompt_kind); }
  open(o) {
    if (!state.slug) return;
    this.o = o; this.est = null; this.res = null; this.err = null; this.submitting = false; this.estimating = false;
    const asset = o.kind === 'asset';
    const kinds = asset ? kindsForAsset(assetOf(o.assetId)?.type) : SHOT_KINDS;
    const kind = o.promptKind && kinds.includes(o.promptKind) ? o.promptKind : (asset ? kinds[0] : 'image_to_video');
    this.cfg = { prompt_kind: kind, mc: '', count: o.count || 1, duration: '', aspect: '', resolution: '', start_frame: '', seed: '' };
    { const sid = o.shotId || o.shot_id || (o.shotIds || [])[0], hasKf = sid && (prod.takesByShot.get(sid) || []).some((t) => t.kind === 'keyframe' && t.chosen && t.media);
      if (!asset && sid && !hasKf && (state.config?.generation?.start_frame || 'keyframe') === 'keyframe') this.cfg.start_frame = 'source_frame'; }   // the backend rejects a keyframe start with no chosen keyframe
    this.cfg.mc = o.model ? `${o.model}:${o.mode}` : this.defaultMc(kind);
    this.hidden = false; this.prevFocus = document.activeElement;
    this.paint();
    if (!gen.models) loadModels(); if (!gen.profilesLoaded) loadProfiles();
    this.querySelector('select,input,button')?.focus();
  }
  defaultMc(kind) { const d = gen.models?.defaults?.[kind] || gen.status?.settings?.models?.[kind] || gen.defaults?.[kind]; return d ? `${d.model}:${d.mode}` : ''; }
  close() {
    if (this.submitting) return;
    if (this.est?.status === 'open' && !this.res) api.genEstimateCancel(state.slug, this.est.estimate_id).catch(() => {});
    clearInterval(this.timer); this.hidden = true; this.replaceChildren(); this.est = null;
    try { this.prevFocus?.focus?.(); } catch { /* gone */ }
  }
  keydown(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); return; }
    // Enter never submits anything here (the confirm button is only ever activated by a deliberate click/press on it)
    if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); return; }
    if (e.key === 'Tab') {
      const els = [...this.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea,a[href],summary,[tabindex="0"]')].filter((x) => x.offsetParent !== null);
      if (!els.length) return; const i = els.indexOf(document.activeElement);
      if (e.shiftKey && i <= 0) { e.preventDefault(); els.at(-1).focus(); } else if (!e.shiftKey && i === els.length - 1) { e.preventDefault(); els[0].focus(); }
    }
  }
  get targets() { return this.o.kind === 'asset' ? [{ asset_id: this.o.assetId }] : (this.o.shotIds || []).map((id) => ({ shot_id: id })); }
  specs() {
    const c = this.cfg, [model, mode] = c.mc.split(':');
    return this.targets.map((t) => {
      const s = { ...t, prompt_kind: c.prompt_kind, count: Number(c.count) || 1 };
      if (model && mode) { s.model = model; s.mode = mode; }
      if (c.duration !== '' && this.cls === 'video') s.duration = Number(c.duration);
      if (c.aspect) s.aspect = c.aspect;
      if (c.resolution) s.resolution = c.resolution;
      if (c.start_frame && this.cls === 'video') s.start_frame = c.start_frame;
      if (c.seed !== '') s.seed = Number(c.seed);
      return s;
    });
  }

  // ------------------------------------------------------------ painting
  frame(body, foot) {
    const step = this.res ? 4 : this.est ? 3 : 2, n = this.targets.length;
    const title = this.o.title || (this.o.kind === 'asset' ? `Generate a reference image for ${assetOf(this.o.assetId)?.name || this.o.assetId}` : n === 1 ? `Generate for shot ${pad4(state.byId.get(this.targets[0].shot_id)?.index ?? 0)}` : `Generate for ${n} shots`);
    this.innerHTML = `<div class="modal-back gm-back"><div class="modal gm modal-wide" role="dialog" aria-modal="true" aria-labelledby="gm-t">
      <div class="modal-head"><h3 id="gm-t">${esc(title)} ${SPEND}</h3><button class="btn btn-icon" data-a="close" aria-label="Close" ${this.submitting ? 'disabled' : ''}>&times;</button></div>
      <ol class="gm-steps" aria-label="Steps"><li class="${step === 1 || step === 2 ? 'on' : 'done'}">1 Settings</li><li class="${step === 3 ? 'on' : step > 3 ? 'done' : ''}">2 Estimate <em>(free)</em></li><li class="${step === 4 ? 'on' : ''}">3 Confirm <em>(spends credits)</em></li></ol>
      <div class="gm-body" aria-live="polite">${body}</div><div class="gm-foot modal-actions">${foot}</div></div></div>`;
    this.startTimer();
  }
  paint() {
    if (this.hidden || !this.o) return;
    if (this.res) return this.paintDone();
    if (this.est) return this.paintEstimate();
    this.paintConfigure();
  }
  paintConfigure() {
    const c = this.cfg, asset = this.o.kind === 'asset', kinds = asset ? kindsForAsset(assetOf(this.o.assetId)?.type) : SHOT_KINDS;
    const modes = modelModes(this.cls), [cm, cmode] = c.mc.split(':');
    const prof = profileOf(cm, cmode), op = prof?.openart;
    const maxVar = gen.status?.settings?.max_variants ?? state.config?.generation?.max_variants ?? 4;
    const mcOpts = modes.map((m) => `<option value="${esc(m.id)}:${esc(m.mode)}" ${`${m.id}:${m.mode}` === c.mc ? 'selected' : ''}>${esc(m.name)} · ${esc(m.mode)} · ${crn(m.credits)} credits/job${m.affordable === false ? ' (not affordable)' : ''}</option>`);
    if (c.mc && !modes.some((m) => `${m.id}:${m.mode}` === c.mc)) mcOpts.unshift(`<option value="${esc(c.mc)}" selected>${esc(c.mc.replace(':', ' · '))} (settings default; not in the fetched catalog)</option>`);
    const sh1 = !asset && this.targets.length === 1 ? state.byId.get(this.targets[0].shot_id) : null;
    const durs = prof?.durations;
    const pr = !asset && sh1 ? promptsOf('shot', sh1.id).get(c.prompt_kind) : asset ? promptsOf('asset', this.o.assetId).get(c.prompt_kind) : null;
    const busyShots = !asset ? this.targets.filter((t) => jobsOfShot(t.shot_id).some((j) => ACTIVE.has(j.status))) : [];
    const kf = sh1 && (prod.takesByShot.get(sh1.id) || []).find((t) => t.kind === 'keyframe' && t.chosen && t.media);
    this.frame(`
      ${!gen.models || !gen.models.models?.length ? `<div class="warn-box small">The OpenArt model catalog is empty or not fetched yet. <button class="btn btn-sm" data-a="catalog">Fetch catalog (free, read-only)</button> ${gen.status?.provider ? '' : ''}</div>` : `<p class="dim small">Live credits per job come from the OpenArt catalog fetched ${esc(gen.models.fetched_at ? new Date(gen.models.fetched_at).toLocaleString() : 'never')}${gen.models.stale ? ' (stale)' : ''}. Balance: ${esc(balanceAsOf())}.</p>`}
      ${busyShots.length ? `<div class="warn-box small"><b>${busyShots.length} selected shot${busyShots.length > 1 ? 's' : ''} already ${busyShots.length > 1 ? 'have' : 'has'} an active generation job.</b> Generating again creates another job and spends credits again.</div>` : ''}
      ${this.targets.length > MAX_JOBS ? `<div class="warn-box small">An estimate covers at most ${MAX_JOBS} jobs; only the first ${MAX_JOBS} of ${this.targets.length} selected shots are used.</div>` : ''}
      <div class="fld-grid gm-cfg">
        <label class="fld">Prompt kind<select name="gm_kind" data-f="prompt_kind">${kinds.map((k) => `<option value="${k}" ${k === c.prompt_kind ? 'selected' : ''}>${esc(KIND_LABEL[k] || k)}</option>`).join('')}</select></label>
        <label class="fld gm-wide">OpenArt model and mode<select name="gm_model" data-f="mc">${mcOpts.join('') || '<option value="">(none available)</option>'}</select></label>
        <label class="fld">Variants (max ${maxVar})<input type="number" name="gm_count" data-f="count" min="1" max="${maxVar}" step="1" value="${esc(c.count)}"></label>
        ${this.cls === 'video' ? `<label class="fld">Clip duration, s (blank = fit the shot)<input type="number" name="gm_duration" data-f="duration" min="1" step="1" placeholder="auto${sh1 ? ` (shot ${sh1.duration.toFixed(2)} s)` : ''}" value="${esc(c.duration)}"></label>` : ''}
        <label class="fld">Aspect ratio<select name="gm_aspect" data-f="aspect"><option value="">auto (nearest to the source)</option>${(prof?.aspect_ratios || []).map((a) => `<option ${a === c.aspect ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select></label>
        ${op?.resolutions?.length ? `<label class="fld">Resolution<select name="gm_resolution" data-f="resolution"><option value="">default</option>${op.resolutions.map((a) => `<option ${a === c.resolution ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select></label>` : ''}
        ${this.cls === 'video' ? `<label class="fld gm-wide">Start frame<select name="gm_start" data-f="start_frame"><option value="">project default (${esc(state.config?.generation?.start_frame || 'keyframe')})</option>${START_FRAMES.map(([v, l]) => `<option value="${v}" ${v === c.start_frame ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>` : ''}
        <label class="fld">Seed (optional)<input type="number" name="gm_seed" data-f="seed" step="1" value="${esc(c.seed)}" placeholder="random"></label>
      </div>
      <div class="gm-prof"><h4>Model limits (from the live form schema)</h4>${prof ? `<div class="small">${[
        op?.slots?.length ? `reference slots: ${op.slots.map((s) => `${esc(s.field)}${s.max ? ` (max ${s.max})` : ''}`).join(', ')}` : 'no reference-image slots',
        durs ? `duration ${durs.min}-${durs.max} s` : 'no duration parameter', prof.aspect_ratios?.length ? `aspects ${prof.aspect_ratios.join(', ')}` : '', prof.max_prompt_chars ? `prompt up to ${prof.max_prompt_chars} chars` : '',
        prof.supports_negative_prompt === false ? 'no negative prompt' : '', prof.supports_audio ? 'audio' : ''].filter(Boolean).join(' · ')}</div>${op?.unknown?.length ? `<details class="small dim"><summary>${op.unknown.length} limit(s) the schema does not state</summary><ul>${op.unknown.map((u) => `<li>${esc(u)}</li>`).join('')}</ul></details>` : ''}` : `<p class="dim small">No profile is cached for ${esc(c.mc || 'this model')} yet, so limits are unknown here. The estimate step checks the parameters against the model form and reports problems.</p>`}</div>
      ${this.cls === 'video' ? `<div class="gm-frames"><h4>Start frame candidates</h4><div class="gm-thumbs">${sh1 ? `<figure class="${(c.start_frame || state.config?.generation?.start_frame || 'keyframe') === 'keyframe' ? 'on' : ''}">${kf ? `<img src="${esc(kf.media.thumb_url || kf.media.poster_url || kf.media.url)}" alt="">` : '<span class="noimg">none</span>'}<figcaption>chosen keyframe take${kf ? ` #${kf.take_no}` : ': none chosen'}</figcaption></figure><figure class="${c.start_frame === 'source_frame' ? 'on' : ''}">${thumbUrl(sh1) ? `<img src="${esc(thumbUrl(sh1))}" alt="">` : '<span class="noimg">none</span>'}<figcaption>source frame</figcaption></figure>` : '<span class="dim small">Per-shot start frames are resolved for every shot at estimate time.</span>'}</div><p class="dim small">Which references fill which slot (locked character references first) is shown per job in the estimate.</p></div>` : ''}
      ${sh1 || asset ? `<div class="gm-pr"><h4>Prompt on file ${pr ? `<span class="dim mono small">${esc(pr.id)} v${pr.version} · ${esc(pr.status)}</span>` : ''}</h4>${pr ? `<pre class="gm-prompt-text" tabindex="0" aria-label="Prompt on file (read-only)">${esc(pr.text)}</pre><p class="dim small">The exact text that is sent (fitted to the model's limit) is shown after estimating. Edit prompts on the Production page.</p>` : '<p class="dim small">No prompt of this kind exists yet; the estimate generates one (deterministic, free).</p>'}</div>` : `<p class="dim small">The prompts on file for each selected shot are resolved at estimate time (missing ones are generated, free).</p>`}
      ${this.err ? `<div class="err-box" role="alert">${esc(this.err.message)}${this.err.details?.errors ? `<ul>${this.err.details.errors.map((x) => `<li>${esc(x.error)} <span class="mono small">${esc(x.error_code || '')}</span></li>`).join('')}</ul>` : ''}</div>` : ''}`,
    `<span class="grow small dim">Estimating is free and read-only. Nothing is spent until you confirm the estimate.</span><button class="btn" data-a="close">Cancel</button><button class="btn btn-primary" data-a="estimate" ${this.estimating || !c.mc ? 'disabled' : ''}>${this.estimating ? 'Estimating…' : 'Estimate cost'} ${FREE}</button>`);
  }
  paintEstimate() {
    const est = this.est, items = est.items || [], good = items.filter((i) => !i.error);
    const exp = est.status !== 'open' || (est.expires_at && Date.parse(est.expires_at) <= Date.now());
    const reasons = [];
    if (exp) reasons.push(est.status === 'open' ? 'the estimate expired' : `the estimate is ${est.status}`);
    if (!est.affordable) reasons.push('your balance is lower than the total');
    if (!est.within_cap) reasons.push('it would exceed the credit cap');
    if (!good.length) reasons.push('no job can be generated');
    const cap = est.cap || {}, over = cap.remaining != null && est.credits_total > cap.remaining;
    let fit = ''; if (over) { let sum = 0, k = 0; for (const it of good) { if (sum + it.credits > cap.remaining) break; sum += it.credits; k++; } fit = `<div class="warn-box small"><b>Only the first ${k} of ${good.length} job(s) (${CR(sum)}) fit in the ${CR(cap.remaining)} left under the cap.</b> The server refuses an estimate that exceeds the cap as a whole. Raise the cap in the <a href="#/project/${encodeURIComponent(state.slug)}/generation">Generation console</a> or estimate fewer shots.</div>`; }
    const warns = [...(cap.warnings || [])];
    const errBox = this.err ? `<div class="err-box" role="alert"><b>${esc(this.err.code || 'Error')}:</b> ${esc(this.err.message)}${gateAdvice(this.err) ? `<br><b>Next:</b> ${esc(gateAdvice(this.err))}` : ''}</div>` : '';
    const total = est.credits_total;
    this.frame(`${estimateSummaryHtml(est)}${warns.length ? `<div class="warn-box small">${warns.map(esc).join('<br>')}</div>` : ''}${fit}${errBox}
      ${items.some((i) => i.error) ? `<p class="small"><span class="chip chip-fail">${items.filter((i) => i.error).length} item(s) cannot be generated</span> They are excluded from the total.</p>` : ''}
      <div class="gm-items">${items.map(itemHtml).join('')}</div>`,
    `<span class="grow small ${reasons.length ? 'bad' : 'dim'}" role="status">${reasons.length ? `Cannot confirm: ${esc(reasons.join('; '))}.` : `Confirming spends about ${crn(total)} credits from your OpenArt balance.`}</span>
      <button class="btn" data-a="back" ${this.submitting ? 'disabled' : ''}>Change settings</button>
      <button class="btn" data-a="estimate" ${this.submitting || this.estimating ? 'disabled' : ''}>${this.estimating ? 'Estimating…' : exp ? 'Estimate again' : 'Re-estimate'} ${FREE}</button>
      <button class="btn btn-primary btn-lg gm-confirm" data-a="confirm" ${reasons.length || this.submitting ? 'disabled' : ''} aria-label="Generate for ${crn(total)} credits (spends credits)">${this.submitting ? 'Submitting…' : `Generate for ${crn(total)} credits`}</button>`);
  }
  paintDone() {
    const r = this.res, jobs = r.jobs || [];
    this.frame(`<div class="ok-box" role="status"><b>Submitted ${jobs.length} job${jobs.length === 1 ? '' : 's'} for ${CR(r.confirmed?.credits_total ?? this.est?.credits_total)}.</b> Credits are charged by OpenArt as each job is sent; the actual amount is shown on each job (approximate when jobs overlap). Progress appears on the shot and in the Generation console; the result arrives as a new take.</div>
      <ul class="gm-done">${jobs.map((j) => `<li><span class="mono">${esc(j.id)}</span> ${esc(j.shot_id || j.asset_id || '')} ${esc(j.model)} · ${esc(j.status)}</li>`).join('')}</ul>`,
    `<a class="btn" href="#/project/${encodeURIComponent(state.slug)}/generation">Open Generation console</a><button class="btn btn-primary" data-a="close">Close</button>`);
  }
  startTimer() {
    clearInterval(this.timer);
    const el = this.querySelector('.gm-exp'); if (!el) return;
    const tick = () => {
      const ms = Date.parse(el.dataset.exp) - Date.now();
      if (!(ms > 0)) { el.textContent = 'expired'; el.classList.add('bad'); clearInterval(this.timer); if (this.est?.status === 'open' && !this.submitting) { this.est = { ...this.est, status: 'expired' }; this.paint(); } return; }
      const s = Math.floor(ms / 1000); el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; el.classList.toggle('warn-t', s < 120);
    };
    tick(); this.timer = setInterval(tick, 1000);
  }

  // ------------------------------------------------------------ actions
  change(e) {
    const f = e.target.dataset.f; if (!f || !this.cfg) return;
    this.cfg[f] = e.target.value;
    if (f === 'prompt_kind') { this.cfg.mc = this.defaultMc(this.cfg.prompt_kind); this.cfg.duration = ''; this.cfg.start_frame = ''; this.cfg.aspect = ''; this.cfg.resolution = ''; this.paint(); }
    else if (f === 'mc') { this.cfg.aspect = ''; this.cfg.resolution = ''; this.paint(); }
  }
  async click(e) {
    const b = e.target.closest('[data-a]'); if (!b || b.disabled) return;
    switch (b.dataset.a) {
      case 'close': return this.close();
      case 'back': if (this.est?.status === 'open') api.genEstimateCancel(state.slug, this.est.estimate_id).catch(() => {}); this.est = null; this.err = null; return this.paint();
      case 'catalog': b.disabled = true; try { await refreshCatalog(); this.cfg.mc = this.cfg.mc || this.defaultMc(this.cfg.prompt_kind); toast('Model catalog fetched', 'success'); } catch (er) { toast(er.message, 'error', { timeout: 9000 }); } return this.paint();
      case 'estimate': return this.estimate();
      case 'confirm': return this.confirmSpend();
      default:
    }
  }
  async estimate() {
    if (this.estimating || this.submitting) return;
    if (this.est?.status === 'open') api.genEstimateCancel(state.slug, this.est.estimate_id).catch(() => {});
    this.estimating = true; this.err = null; this.paint();
    try {
      const specs = this.specs().slice(0, MAX_JOBS);
      const r = await api.genEstimate(state.slug, { jobs: specs });
      this.est = r.estimate;
      if (this.est.balance != null) setBalance(this.est.balance, 'estimate');
    } catch (er) { this.est = null; this.err = er; toast(er.message, 'error', { timeout: 9000 }); }
    this.estimating = false; this.paint();
  }
  async checkEstimate() {
    if (this.hidden || !this.est || this.est.status !== 'open' || this.submitting) return;
    try { const r = await api.genEstimateGet(state.slug, this.est.estimate_id); if (r.estimate.status !== 'open' && this.est) { this.est = { ...this.est, status: r.estimate.status }; this.paint(); toast('The estimate is no longer valid (a prompt changed). Estimate again.', 'warn'); } } catch { /* ignore */ }
  }
  async confirmSpend() {
    if (this.submitting || !this.est || this.est.status !== 'open') return;      // double-submit + stale protection
    const est = this.est, good = est.items.filter((i) => !i.error), cap = est.cap || {};
    const models = [...new Set(good.map((i) => `${i.model} ${i.mode}`))].join(', '), outputs = good.reduce((n, i) => n + (i.count || 1), 0);
    const ok = await confirmDialog({ title: `Spend ${crn(est.credits_total)} credits?`, confirmLabel: `Spend ${crn(est.credits_total)} credits`, danger: true,
      message: `Model: ${models}. Jobs: ${good.length} (${outputs} output${outputs === 1 ? '' : 's'}). Total: ${CR(est.credits_total)} (estimate; the actual charge is read from your balance afterwards). Balance: ${CR(est.balance)}. Credit cap: ${cap.project_cap == null && cap.global_cap == null ? 'none set' : `${CR(cap.remaining)} remaining`}. This is real money; credits are charged by OpenArt and are not refunded by this app.` });
    if (!ok || this.submitting || !this.est || this.est.status !== 'open') return;
    this.submitting = true; this.err = null; this.paint();
    try {
      this.res = await api.genSubmit(state.slug, est.estimate_id);
      toast(`Submitted ${this.res.jobs?.length || 0} generation job(s)`, 'success', { timeout: 5000 });
      this.est = { ...est, status: 'used' };
      loadJobs(); loadLedger();
    } catch (er) {
      this.err = er;
      const st = { ESTIMATE_EXPIRED: 'expired', ESTIMATE_USED: 'used', ESTIMATE_STALE: 'stale', ESTIMATE_UNKNOWN: 'stale', PRICE_CHANGED: 'stale' }[er.code];
      if (st) this.est = { ...this.est, status: st };
      if (er.code === 'INSUFFICIENT_CREDITS' && er.details?.balance != null) setBalance(er.details.balance, 'event');
      toast(er.message, 'error', { timeout: 12000 });
    }
    this.submitting = false; this.paint();
    if (this.res) this.querySelector('[data-a=close]')?.focus();
  }
}
customElements.define('vs-gen-modal', VsGenModal);
export { sem };
