import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, bus, prefs, toast, goEntity } from '../store.js';
import { sem, sceneOfShot } from '../sem.js';
import { prod, loadTakes } from '../prod.js';
import { confirmDialog } from '../ui.js';
import { VList } from '../util/vlist.js';
import { bytes, ago, pad4 } from '../util/time.js';
import { FREE } from '../gen.js';

const FIT = { hold: 'hold: pad a short take with its last frame, cut a long one to the shot length', trim: 'trim: cut a long take but never pad; a short take stays short and is flagged', speed: 'speed: retime the whole take (picture and sound) to the shot length', natural: 'natural: every take plays at its own length; the timeline can drift from the original' };
const AUDIO = { original: 'The original episode audio of each shot (the remake takes are picture only).', take: "The take's own audio (silence for a take without audio).", mix: "The take's audio ducked under the original (sidechain), so the original dialogue stays on top.", silent: 'A silent audio track (picture only, but the file still has an audio stream).' };
const POLICY = { approved: 'best approved video take', best_rated: 'best rated video take' };
const PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'];
const ms = (s) => (s == null ? '-' : `${s >= 0 ? '+' : ''}${(s * 1000).toFixed(0)} ms`);
const sec = (s) => (s == null ? '-' : `${Number(s).toFixed(2)}`);
const USE = { video_take: 'video take', keyframe_take: 'keyframe held', original: 'ORIGINAL', placeholder: 'placeholder', skipped: 'skipped' };

/** Assembly: scope, take policy, fit, transitions, output and AUDIO mode, then run with progress; report, sync summary, diff, exports, past runs. Free (no credits). */
class VsAssemblyPage extends VsElement {
  init() {
    const saved = (prefs.get('asmOpts') || {})[state.slug] || {};
    this.o = { scope: 'project', scene: '', from: 1, to: 1, fallback: ['approved', 'best_rated'], missing: 'original', fit: 'hold', aspect_fit: 'pad', transitions: 'source', audio_mode: 'original', loudnorm: true, chapters: true, codec: 'libx264', ...saved };
    this.busy = null; this.runs = []; this.run = null; this.diff = null; this.plan = null; this.exports = {}; this.cmp = new Set(); this.problems = false;
    this.innerHTML = `<div class="page-pad asm"><div class="pagehead"><h1>Assembly</h1><span class="dim small">Builds the remake as one video from the chosen takes, keeps picture and sound in sync and reports what it did per shot. ${FREE}</span></div>
      <div class="asm-cols"><form class="panel asm-form" novalidate></form><div class="asm-main"><div class="asm-prog"></div><div class="asm-plan"></div><div class="asm-result"></div><div class="asm-runs panel"></div></div></div></div>`;
    this.form = this.querySelector('.asm-form');
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => this.change(e));
    this.listen(this.form, 'submit', (e) => e.preventDefault());
    ['progress', 'job'].forEach((t) => this.sub(t, () => this.paintProg()));
    this.sub('asm:event', (e) => this.onAsm(e));
    this.sub('route', () => this.syncRoute());
    this.sub('prod:takes', () => { if (!this.run) this.paintForm(); });
    this.paintForm(); this.paintProg();
    const go = () => this.loadRuns().then(() => this.syncRoute(true));
    if (state.slug) go(); else { let done = false; this.sub('project', () => { if (!done && state.slug) { done = true; go(); } }); }   // a deep-link reload mounts the page before the project is known
  }
  cleanup() { this.vl?.destroy(); }
  async loadRuns() { if (!state.slug) return; try { this.runs = (await api.asmRuns(state.slug)).runs || []; } catch (e) { toast(e.message, 'error'); } this.paintRuns(); }
  async syncRoute() {
    const id = state.route.entity;
    if (id && id !== this.run?.id) await this.openRun(id, true);
    else if (!id && this.run && !this.fromRun) { this.run = null; this.diff = null; this.paintResult(); }
  }
  opts() {
    const o = this.o, out = { fit: o.fit, aspect_fit: o.aspect_fit, missing: o.missing, fallback: o.fallback, transitions: o.transitions, audio_mode: o.audio_mode, loudnorm: !!o.loudnorm, chapters: !!o.chapters, codec: o.codec };
    if (o.scope === 'scene' && o.scene) out.scene_id = o.scene; else if (o.scope === 'range') out.range = `${o.from}-${o.to}`; else if (o.scope === 'selection') out.shots = [...state.multi];
    for (const k of ['width', 'height', 'fps', 'crf', 'dissolve_seconds', 'fade_seconds', 'drift_tolerance']) if (o[k] !== '' && o[k] != null) out[k] = Number(o[k]);
    if (o.preset) out.preset = o.preset; if (o.name) out.name = o.name; if (o.force) out.force = true;
    return out;
  }
  save() { prefs.set('asmOpts', { ...(prefs.get('asmOpts') || {}), [state.slug]: { ...this.o, force: false } }); }

  // ------------------------------------------------------------ form
  paintForm() {
    const o = this.o, c = state.config?.assemble || {}, a = c.audio || {};
    const nTakes = new Set(prod.takes.filter((t) => t.chosen && t.media).map((t) => t.shot_id)).size;
    const ph = (v, fb) => (v != null && v !== '' ? `placeholder="${esc(v)} (config)"` : `placeholder="${fb}"`);
    this.form.innerHTML = `<h2>Options</h2>
      <fieldset><legend>Scope</legend><div class="fld-grid"><label class="fld">Shots<select name="as_scope" data-o="scope"><option value="project" ${o.scope === 'project' ? 'selected' : ''}>The whole project</option><option value="scene" ${o.scope === 'scene' ? 'selected' : ''}>A scene</option><option value="range" ${o.scope === 'range' ? 'selected' : ''}>A range of shot numbers</option><option value="selection" ${o.scope === 'selection' ? 'selected' : ''}>Selected shots (${state.multi.size})</option></select></label>
        ${o.scope === 'scene' ? `<label class="fld">Scene<select name="as_scene" data-o="scene"><option value="">choose…</option>${sem.scenes.map((s) => `<option value="${esc(s.id)}" ${o.scene === s.id ? 'selected' : ''}>${esc(s.name || s.id)}</option>`).join('')}</select></label>` : ''}
        ${o.scope === 'range' ? `<label class="fld">From<input type="number" name="as_from" data-o="from" min="1" value="${esc(o.from)}"></label><label class="fld">To<input type="number" name="as_to" data-o="to" min="1" value="${esc(o.to)}"></label>` : ''}</div>
        <p class="small dim">${nTakes} shot(s) have a chosen video or keyframe take.</p></fieldset>
      <fieldset><legend>Which take is used</legend><ol class="asm-policy"><li><span class="chip chip-ok">1</span> the <b>chosen</b> take (always first)</li>${o.fallback.map((k, i) => `<li><span class="chip">${i + 2}</span> the ${esc(POLICY[k])} <button type="button" class="btn btn-sm" data-pol="up" data-k="${k}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">&uarr;</button><button type="button" class="btn btn-sm" data-pol="down" data-k="${k}" ${i === o.fallback.length - 1 ? 'disabled' : ''} aria-label="Move down">&darr;</button><button type="button" class="btn btn-sm" data-pol="off" data-k="${k}">remove</button></li>`).join('')}
        ${Object.keys(POLICY).filter((k) => !o.fallback.includes(k)).map((k) => `<li class="dim"><span class="chip">-</span> ${esc(POLICY[k])} (off) <button type="button" class="btn btn-sm" data-pol="on" data-k="${k}">add</button></li>`).join('')}</ol>
        <label class="fld">When a shot has no usable take<select name="as_missing" data-o="missing"><option value="original" ${o.missing === 'original' ? 'selected' : ''}>use the original segment (source fallback)</option><option value="skip" ${o.missing === 'skip' ? 'selected' : ''}>leave the shot out</option><option value="placeholder" ${o.missing === 'placeholder' ? 'selected' : ''}>grey placeholder</option></select></label></fieldset>
      <fieldset><legend>Fit and transitions</legend><label class="fld">Fit mode<select name="as_fit" data-o="fit">${Object.keys(FIT).map((k) => `<option ${o.fit === k ? 'selected' : ''}>${k}</option>`).join('')}</select></label><p class="small dim">${esc(FIT[o.fit])}</p>
        <div class="fld-grid"><label class="fld">Aspect<select name="as_aspect" data-o="aspect_fit"><option ${o.aspect_fit === 'pad' ? 'selected' : ''}>pad</option><option ${o.aspect_fit === 'crop' ? 'selected' : ''}>crop</option></select></label><label class="fld">Transitions<select name="as_trans" data-o="transitions"><option value="source" ${o.transitions === 'source' ? 'selected' : ''}>mapped from the source</option><option value="cut" ${o.transitions === 'cut' ? 'selected' : ''}>hard cuts only</option></select></label>
        <label class="fld">Dissolve (s)<input type="number" step="0.1" min="0" name="as_diss" data-o="dissolve_seconds" ${ph(c.dissolve_seconds, '0.5')} value="${esc(o.dissolve_seconds ?? '')}"></label><label class="fld">Fade (s)<input type="number" step="0.1" min="0" name="as_fade" data-o="fade_seconds" ${ph(c.fade_seconds, '0.6')} value="${esc(o.fade_seconds ?? '')}"></label></div>
        <p class="small dim">A dissolve in the original becomes a crossfade (the previous shot is extended by the overlap, so the length is unchanged); a fade dips through black.</p></fieldset>
      <fieldset><legend>Output</legend><div class="fld-grid"><label class="fld">Width<input type="number" name="as_w" data-o="width" ${ph(c.width, 'source')} value="${esc(o.width ?? '')}"></label><label class="fld">Height<input type="number" name="as_h" data-o="height" ${ph(c.height, 'source')} value="${esc(o.height ?? '')}"></label>
        <label class="fld">FPS<input type="number" name="as_fps" data-o="fps" ${ph(c.fps, '24')} value="${esc(o.fps ?? '')}"></label><label class="fld">Codec<select name="as_codec" data-o="codec"><option ${o.codec === 'libx264' ? 'selected' : ''}>libx264</option><option ${o.codec === 'libx265' ? 'selected' : ''}>libx265</option></select></label>
        <label class="fld">CRF<input type="number" name="as_crf" data-o="crf" min="0" max="51" ${ph(c.crf, '20')} value="${esc(o.crf ?? '')}"></label><label class="fld">Preset<select name="as_preset" data-o="preset"><option value="">config (${esc(c.preset || 'veryfast')})</option>${PRESETS.map((p) => `<option ${o.preset === p ? 'selected' : ''}>${p}</option>`).join('')}</select></label>
        <label class="fld">Name (optional)<input type="text" name="as_name" data-o="name" value="${esc(o.name || '')}" autocomplete="off"></label><label class="fld">Drift tolerance (s)<input type="number" step="0.01" min="0" name="as_tol" data-o="drift_tolerance" ${ph(c.drift_tolerance, '0.05')} value="${esc(o.drift_tolerance ?? '')}"></label></div>
        <label class="inl"><input type="checkbox" name="as_chap" data-o="chapters" ${o.chapters ? 'checked' : ''}> chapters (one per scene)</label></fieldset>
      <fieldset role="radiogroup" aria-label="Audio mode"><legend>Audio mode</legend>${Object.keys(AUDIO).map((k) => `<label class="asm-aud"><input type="radio" name="as_audio" data-o="audio_mode" value="${k}" ${o.audio_mode === k ? 'checked' : ''}> <b>${k}</b><span class="dim small"> ${esc(AUDIO[k])}</span></label>`).join('')}
        <label class="inl"><input type="checkbox" name="as_loud" data-o="loudnorm" ${o.loudnorm ? 'checked' : ''}> loudness-normalize the final mix (EBU R128: ${esc(a.i ?? -16)} LUFS)</label><p class="small dim">Audio is always hard-cut at segment boundaries so its length equals the picture's; every joint gets a micro-fade.</p></fieldset>
      <label class="inl"><input type="checkbox" name="as_force" data-o="force" ${o.force ? 'checked' : ''}> force re-render (ignore the cache)</label>
      <div class="btns"><button type="button" class="btn" data-a="plan" ${this.busy ? 'disabled' : ''}>Preview plan (nothing rendered)</button><button type="button" class="btn btn-primary" data-a="run" ${this.busy || state.job.running ? 'disabled' : ''} title="${state.job.running ? 'Another job is running in this project' : 'Render the assembly (free: no credits)'}">Run assembly ${FREE}</button></div>`;
  }
  change(e) {
    const t = e.target, k = t.dataset.o; if (!k) return;
    this.o[k] = t.type === 'checkbox' ? t.checked : t.value; this.save();
    if (['scope', 'fit'].includes(k)) this.paintForm();
  }

  // ------------------------------------------------------------ run + progress
  stage() { return [...state.stages.values()].find((r) => r.stage === 'assemble'); }
  paintProg() {
    const el = this.querySelector('.asm-prog'); if (!el) return;
    const r = this.stage(), job = state.job.job, running = state.job.running && (job?.kind === 'assemble' || r?.status === 'running');
    if (!running && !this.starting) { el.innerHTML = this.err ? `<div class="err-box" role="alert"><b>${/cancel/i.test(this.err) ? 'Assembly cancelled' : 'Assembly failed'}:</b> ${esc(this.err)}</div>` : ''; this.paintFormBtns(); return; }
    const pct = Math.round((r?.progress ?? 0) * 100);
    el.innerHTML = `<div class="panel" role="status"><div class="btns"><b>Assembling…</b> <span class="dim small">${esc(r?.message || 'starting')}</span><span class="grow"></span><button class="btn btn-sm btn-danger-o" data-a="cancel">Cancel assembly</button></div><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="Assembly progress"><i style="width:${Math.max(3, pct)}%"></i></div><span class="small dim">${pct}%</span></div>`;
    this.paintFormBtns();
  }
  paintFormBtns() { const b = this.form?.querySelector('[data-a=run]'); if (b) b.disabled = !!(this.busy || state.job.running || this.starting); }
  onAsm(e) {
    if (e.type === 'assembly.failed') { this.err = e.error; this.starting = false; const cx = /cancel/i.test(e.error || ''); toast(cx ? 'Assembly cancelled; nothing was kept' : `Assembly failed: ${e.error}`, cx ? 'info' : 'error', { timeout: 12000 }); this.paintProg(); }
    if (e.type === 'assembly.finished') { this.err = null; this.starting = false; this.loadRuns().then(() => { goEntity('assembly', e.run_id); toast(e.ok ? 'Assembly finished' : 'Assembly finished with sync warnings', e.ok ? 'success' : 'warn'); }); }
  }
  async click(e) {
    const pol = e.target.closest('[data-pol]');
    if (pol) { const k = pol.dataset.k, f = this.o.fallback, i = f.indexOf(k), op = pol.dataset.pol; if (op === 'up' && i > 0) [f[i - 1], f[i]] = [f[i], f[i - 1]]; else if (op === 'down' && i < f.length - 1) [f[i + 1], f[i]] = [f[i], f[i + 1]]; else if (op === 'off') f.splice(i, 1); else if (op === 'on') f.push(k); this.save(); return this.paintForm(); }
    const op = e.target.closest('[data-open]'); if (op) return goEntity('assembly', op.dataset.open);
    const a = e.target.closest('[data-a]'); if (!a || a.disabled) return;
    try {
      switch (a.dataset.a) {
        case 'plan': this.busy = 'plan'; this.paintForm(); this.plan = (await api.asmPlan(state.slug, this.opts())).plan; this.paintPlan(); break;
        case 'run': {
          if (this.starting) return; this.starting = true; this.err = null; this.paintProg();
          await api.asmStart(state.slug, this.opts()); toast('Assembly started', 'info', { timeout: 2500 }); break;
        }
        case 'cancel': await api.cancel(state.slug); toast('Cancel requested', 'warn'); break;
        case 'problems': this.problems = !this.problems; this.paintResult(); break;
        case 'export': await this.doExport(a.dataset.f); break;
        case 'compare': return this.compare();
        case 'closecmp': this.cmpView = null; this.paintRuns(); break;
        case 'back': this.run = null; this.diff = null; goEntity('assembly', null); break;
        default:
      }
    } catch (er) { this.starting = false; toast(er.message, 'error', { timeout: 10000 }); this.err = a.dataset.a === 'run' ? er.message : this.err; }
    this.busy = null; this.paintForm(); this.paintProg();
  }
  async doExport(fmt) {
    if (!this.run) return;
    const r = await api.asmExport(state.slug, fmt, this.run.id);
    (this.exports[this.run.id] ||= {})[fmt] = r; toast(`${fmt} exported (${bytes(r.bytes)})`, 'success'); this.paintResult();
  }

  // ------------------------------------------------------------ plan preview
  paintPlan() {
    const el = this.querySelector('.asm-plan'), p = this.plan;
    if (!p) { el.innerHTML = ''; return; }
    const by = {}; for (const t of p.timeline) by[t.use] = (by[t.use] || 0) + 1;
    const orig = p.timeline.reduce((n, t) => n + (t.original_duration || 0), 0), plan = p.timeline.reduce((n, t) => n + (t.planned_duration || 0), 0);
    el.innerHTML = `<section class="panel"><h2>Plan <span class="dim small">nothing rendered yet</span></h2>
      <div class="asm-chips">${Object.entries(by).map(([k, v]) => `<span class="chip ${k === 'video_take' ? 'chip-ok' : k === 'original' || k === 'placeholder' || k === 'skipped' ? 'chip-warn' : ''}">${esc(USE[k] || k)} ${v}</span>`).join(' ')}<span class="chip">${p.width}x${p.height}</span><span class="chip">planned ${sec(plan)} s of ${sec(orig)} s original</span><span class="chip">${(p.chapters || []).length} chapter(s)</span></div>
      <div class="asm-planlist">${p.timeline.filter((t) => t.use !== 'video_take' || t.via !== 'chosen' || t.notes?.length).slice(0, 80).map((t) => `<div class="small"><b>shot ${pad4(t.index + 1)}</b> <span class="mono dim">${esc(t.shot_id)}</span> ${esc(USE[t.use] || t.use)}${t.via ? ` via ${esc(t.via)}` : ''} ${(t.notes || []).map((n) => `<span class="warn-t">${esc(n)}</span>`).join('; ')}</div>`).join('') || '<p class="dim small">Every shot uses its chosen video take with no notes.</p>'}</div></section>`;
  }

  // ------------------------------------------------------------ run result
  async openRun(id, quiet) {
    try {
      const r = (await api.asmGet(state.slug, id)).run; this.run = r; this.fromRun = true; this.diff = null; this.cmpView = null;
      this.paintResult(); this.loadDiff(r.id);
    } catch (e) { if (!quiet) toast(e.message, 'error'); this.run = null; this.paintResult(); }
  }
  async loadDiff(id) { try { const d = (await api.asmDiff(state.slug, id)).diff; if (this.run?.id === id) { this.diff = d; this.paintResult(); } } catch (e) { this.diffErr = e.message; } }
  problemRows(r) { const tol = r.report?.sync?.tolerance ?? 0.05; return (r.report?.shots || []).filter((s) => s.use !== 'video_take' || (s.via && s.via !== 'chosen') || Math.abs(s.drift || 0) > tol || (s.notes || []).length); }
  paintResult() {
    this.vl?.destroy(); this.vl = null;
    const el = this.querySelector('.asm-result'), r = this.run;
    if (!r) { el.innerHTML = ''; this.paintRuns(); return; }
    const rep = r.report || {}, sy = rep.sync || {}, d = this.diff, ex = this.exports[r.id] || {};
    const rows = this.problems ? this.problemRows(r) : rep.shots || [];
    el.innerHTML = `<section class="panel"><div class="btns"><button class="btn btn-sm" data-a="back">&larr; All runs</button><h2 class="grow">Run <span class="mono">${esc(r.id)}</span> ${r.status === 'succeeded' || r.status === 'finished' ? '' : `<span class="chip chip-fail">${esc(r.status)}</span>`}</h2><span class="dim small">${esc(ago(r.created_at))}</span></div>
      ${r.url ? `<video class="asm-video" controls preload="metadata" src="${esc(r.url)}" aria-label="Assembled video"></video>` : '<p class="dim">No output file.</p>'}
      <div class="asm-sync"><h3>Sync summary ${sy.ok ? '<span class="chip chip-ok">in sync</span>' : '<span class="chip chip-fail">sync problems</span>'}</h3>
        <div class="fld-grid asm-kv"><div class="kv"><span class="k">Planned total</span><span class="v">${sec(sy.planned_total)} s</span></div><div class="kv"><span class="k">Video / audio length</span><span class="v">${sec(sy.video_duration)} / ${sec(sy.audio_duration)} s</span></div><div class="kv"><span class="k">A/V delta</span><span class="v">${ms(sy.av_delta)}</span></div><div class="kv"><span class="k">Cumulative drift</span><span class="v">${ms(sy.total_drift)}</span></div><div class="kv"><span class="k">Worst segment drift</span><span class="v">${ms(sy.max_segment_drift)} <span class="dim">(tolerance ${ms(sy.tolerance)})</span></span></div>
        ${d ? `<div class="kv"><span class="k">Original runtime</span><span class="v">${sec(d.original_total)} s</span></div><div class="kv"><span class="k">Assembled runtime</span><span class="v">${sec(d.assembled_total)} s</span></div><div class="kv"><span class="k">Runtime delta vs original</span><span class="v"><b>${ms(d.total_delta)}</b></span></div><div class="kv"><span class="k">Shots matching / changed / missing</span><span class="v">${d.counts.match} / ${d.counts.changed} / ${d.counts.missing}</span></div><div class="kv"><span class="k">Largest start shift</span><span class="v">${ms(d.max_start_shift)}</span></div>` : '<div class="dim small">Loading the diff against the original…</div>'}</div>
        ${(sy.warnings || []).length ? `<ul class="warn-box small">${sy.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}${(rep.notes || []).length ? `<p class="small dim">${rep.notes.map(esc).join(' · ')}</p>` : ''}</div>
      <div class="asm-exp"><h3>Exports</h3><div class="btns">${[['otio', 'OTIO'], ['edl', 'EDL (CMX3600)'], ['ffmpeg', 'ffconcat list'], ['chapters', 'Chapters (ffmetadata)']].map(([f, l]) => `<button class="btn btn-sm" data-a="export" data-f="${f}">${l}</button>${ex[f] ? `<a class="btn btn-sm btn-primary" href="${esc(ex[f].url)}" download>Download ${esc(ex[f].rel.split('/').pop())}</a>` : ''}`).join(' ')}</div></div>
      <h3>Report: one line per shot <label class="inl small"><input type="checkbox" name="as_prob" data-a="problems" ${this.problems ? 'checked' : ''}> problems only (not a chosen video take, drift over tolerance, or notes) · ${this.problemRows(r).length} of ${(rep.shots || []).length}</label></h3>
      <div class="vhead asm-row"><span>#</span><span>Shot</span><span>Take used</span><span>Fit</span><span>Source range</span><span>Output range</span><span class="r">Drift</span><span>Warnings</span></div><div class="asm-rep" style="height:44vh"></div></section>`;
    this.vl = new VList(el.querySelector('.asm-rep'), { rowH: 30, label: 'Assembly report', empty: this.problems ? 'No problems: every shot used its chosen take, in sync.' : 'The report has no shots.', row: (s) => {
      const tol = sy.tolerance ?? 0.05, bad = Math.abs(s.drift || 0) > tol;
      return `<div class="asm-row"><span class="mono small">${pad4((s.index ?? 0) + 1)}</span><span><a href="#/project/${encodeURIComponent(state.slug)}/production/${esc(s.shot_id)}">${esc(s.shot_id)}</a></span><span class="small">${esc(USE[s.use] || s.use)}${s.via && s.via !== 'chosen' ? ` <span class="chip chip-warn">${esc(s.via)}</span>` : ''} <span class="mono dim">${esc(s.take_id || '')}</span></span><span class="small">${esc(s.fit || '')}${s.speed ? ` x${Number(s.speed).toFixed(3)}` : ''}</span><span class="mono small">${sec(s.original_start)} +${sec(s.original_duration)}</span><span class="mono small">${sec(s.actual_start)} +${sec(s.actual_duration)}</span><span class="r mono small ${bad ? 'bad' : ''}">${ms(s.drift)}</span><span class="small ellip" title="${esc((s.notes || []).join('; '))}">${esc((s.notes || []).join('; '))}</span></div>`;
    } });
    this.vl.set(rows); this.paintRuns();
  }

  // ------------------------------------------------------------ past runs + compare
  paintRuns() {
    const el = this.querySelector('.asm-runs'); if (!el) return;
    el.innerHTML = `<h2>Past assemblies <span class="dim small">${this.runs.length}</span></h2>${this.runs.length ? `<table class="tbl"><caption class="sr">Assembly runs</caption><thead><tr><th><span class="sr">compare</span></th><th>Run</th><th>When</th><th>Scope</th><th class="r">Length</th><th class="r">Shots</th><th>Sync</th><th></th></tr></thead><tbody>${this.runs.map((r) => `<tr class="${r.id === this.run?.id ? 'cur' : ''}"><td><input type="checkbox" name="cmp_${esc(r.id)}" data-cmp="${esc(r.id)}" ${this.cmp.has(r.id) ? 'checked' : ''} aria-label="Select ${esc(r.id)} to compare"></td><td class="mono small">${esc(r.id)}</td><td class="small">${esc(ago(r.created_at))}</td><td class="small">${esc(r.scope ? (typeof r.scope === 'string' ? r.scope : r.scope.label || JSON.stringify(r.scope)) : 'all shots')}</td><td class="r">${r.duration != null ? sec(r.duration) + ' s' : '-'}</td><td class="r">${r.shots ?? ''}</td><td>${r.sync_ok == null ? '' : `<span class="chip ${r.sync_ok ? 'chip-ok' : 'chip-fail'}">${r.sync_ok ? 'ok' : 'warnings'}</span>`}${r.status !== 'succeeded' && r.status !== 'finished' ? ` <span class="chip chip-fail">${esc(r.status)}</span>` : ''}</td><td><button class="btn btn-sm" data-open="${esc(r.id)}">Open</button></td></tr>`).join('')}</tbody></table><div class="btns"><button class="btn btn-sm" data-a="compare" ${this.cmp.size === 2 ? '' : 'disabled'} title="Select exactly two runs">Compare selected (${this.cmp.size}/2)</button></div>${this.cmpView || ''}` : '<div class="empty-card"><h3>No assemblies yet</h3><p>Choose the options and run an assembly. It is free and deterministic; unchanged takes are cached.</p></div>'}`;
    el.querySelectorAll('[data-cmp]').forEach((c) => c.addEventListener('change', () => { if (c.checked) this.cmp.add(c.dataset.cmp); else this.cmp.delete(c.dataset.cmp); if (this.cmp.size > 2) { this.cmp.delete([...this.cmp][0]); } this.paintRuns(); }));
  }
  async compare() {
    const [a, b] = [...this.cmp];
    try {
      const [ra, rb] = (await Promise.all([api.asmGet(state.slug, a), api.asmGet(state.slug, b)])).map((x) => x.run);
      const mb = new Map((rb.report?.shots || []).map((s) => [s.shot_id, s]));
      const rows = (ra.report?.shots || []).map((s) => ({ a: s, b: mb.get(s.shot_id) })).filter(({ a: x, b: y }) => !y || x.take_id !== y.take_id || x.use !== y.use || x.fit !== y.fit || Math.abs((x.actual_duration || 0) - (y.actual_duration || 0)) > 0.02);
      const ta = ra.report?.sync?.video_duration, tb = rb.report?.sync?.video_duration;
      this.cmpView = `<div class="asm-cmp"><h3>${esc(a)} vs ${esc(b)} <button class="btn btn-sm" data-a="closecmp">Close</button></h3><p class="small">Runtime ${sec(ta)} s vs ${sec(tb)} s (${ms(tb - ta)}). ${rows.length} shot(s) differ in take, use, fit or length.</p>${rows.length ? `<table class="tbl"><thead><tr><th>Shot</th><th>${esc(a)}</th><th>${esc(b)}</th></tr></thead><tbody>${rows.slice(0, 200).map(({ a: x, b: y }) => `<tr><td class="mono">${esc(x.shot_id)}</td><td class="small">${esc(USE[x.use] || x.use)} ${esc(x.take_id || '')} ${esc(x.fit || '')} ${sec(x.actual_duration)} s</td><td class="small">${y ? `${esc(USE[y.use] || y.use)} ${esc(y.take_id || '')} ${esc(y.fit || '')} ${sec(y.actual_duration)} s` : '<span class="dim">not in this run</span>'}</td></tr>`).join('')}</tbody></table>` : '<p class="dim">The two runs are identical shot for shot.</p>'}</div>`;
      this.paintRuns();
    } catch (e) { toast(e.message, 'error'); }
  }
}
customElements.define('vs-assembly-page', VsAssemblyPage);
export { confirmDialog, loadTakes, sceneOfShot, bus };
