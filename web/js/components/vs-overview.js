import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { state, toast, refreshProject, navigate } from '../store.js';
import { runPipeline, runDetect, runExtract, runSheets, runAudio, runProxy, retryFailed } from '../actions.js';
import { pickFile } from '../ui.js';
import { api } from '../api.js';
import { sem } from '../sem.js';
import { clock, bytes, dur, tc } from '../util/time.js';

const kv = (k, v, title) => `<div class="kv"><span class="k">${k}</span><span class="v" ${title ? `title="${esc(title)}"` : ''}>${v}</span></div>`;

/** Overview page: source metadata, shot statistics, processing actions + progress, settings, export and capabilities. */
class VsOverview extends VsElement {
  init() {
    ['project', 'shots', 'job', 'sem:ai'].forEach((t) => this.sub(t, () => this.paintDynamic()));
    this.innerHTML = `<div class="page-pad overview">
      <div class="ov-head"><h1 class="ov-title"></h1><span class="grow"></span><button class="btn add-src">Add video…</button></div>
      <div class="ov-cols">
        <div class="ov-col">
          <section class="panel"><h2>Source</h2><div class="src-body"></div></section>
          <section class="panel"><h2>Shots</h2><div class="stats-body"></div></section>
          <section class="panel"><h2>Capabilities</h2><div class="caps-body"></div></section>
        </div>
        <div class="ov-col">
          <section class="panel"><h2>Processing</h2>
            <div class="run-btns" role="group" aria-label="Processing actions">
              <button class="btn btn-primary" data-r="pipeline" title="probe, detect, frames, contact sheets">Run pipeline</button>
              <button class="btn" data-r="detect">Detect</button><button class="btn" data-r="extract">Extract frames</button><button class="btn" data-r="sheets">Contact sheets</button>
              <button class="btn" data-r="audio">Audio</button><button class="btn" data-r="proxy">Proxy</button><button class="btn" data-r="retry">Retry failed</button>
              <label class="inl"><input type="checkbox" class="force"> Force (ignore caches)</label></div>
            <vs-progress></vs-progress></section>
          <section class="panel"><h2>Production pipeline <a class="small" href="#/project/${encodeURIComponent(state.slug || '')}/production">Open Production</a></h2><vs-prod-pipeline></vs-prod-pipeline></section>
          <section class="panel"><h2>AI analysis <a class="small" href="#/project/${encodeURIComponent(state.slug || '')}/ai">AI &amp; Providers</a></h2><vs-ai-run></vs-ai-run></section>
          <section class="panel"><h2>Settings</h2><vs-config-form></vs-config-form></section>
          <section class="panel"><h2>Export</h2><vs-export-panel></vs-export-panel></section>
        </div></div></div>`;
    this.listen(this, 'click', (e) => this.click(e));
    this.paintDynamic();
  }
  force() { return this.querySelector('.force').checked; }
  async click(e) {
    if (e.target.closest('.add-src')) {
      const p = await pickFile(); if (!p) return;
      try { const r = await api.addSource(state.slug, { path: p, mode: 'reference' }); toast(r.duplicate ? 'That video is already in the project' : 'Video added', r.duplicate ? 'warn' : 'success'); refreshProject(); } catch (er) { toast(er.message, 'error'); }
      return;
    }
    const b = e.target.closest('[data-r]'); if (!b) return;
    const force = this.force() || undefined;
    ({ pipeline: () => runPipeline({ force }), detect: () => runDetect({ force }), extract: () => runExtract({ force }), sheets: () => runSheets({ force }), audio: () => runAudio({ force }), proxy: () => runProxy({ force }), retry: () => retryFailed() })[b.dataset.r]();
  }
  paintDynamic() {
    if (!state.project) { this.querySelector('.ov-title').innerHTML = '<span class="skeleton" style="display:inline-block;width:200px;height:24px"></span>'; return; }
    this.querySelector('.ov-title').textContent = state.project.name;
    this.querySelectorAll('.run-btns button').forEach((b) => { b.disabled = state.job.running || !state.sources.length; });
    this.querySelector('.src-body').innerHTML = state.sources.length ? state.sources.map((s) => this.source(s)).join('<hr>') : '<p class="dim">No source video yet. Use "Add video…".</p>';
    this.querySelector('.stats-body').innerHTML = this.stats();
    this.querySelector('.caps-body').innerHTML = this.caps();
  }
  source(s) {
    const probed = s.duration != null;
    return `<h3 class="mono">${esc(s.filename)}</h3>${probed ? '' : '<p class="phase-note">Not probed yet. Run the pipeline to read resolution, fps and codecs.</p>'}
      ${kv('Resolution', probed || s.width ? `${s.width}×${s.height}${s.dar ? ` <span class="dim">(DAR ${Number(s.dar).toFixed(3)}${s.rotation ? `, rot ${s.rotation}°` : ''})</span>` : ''}` : '-')}
      ${kv('Frame rate', s.fps_avg ? `${Number(s.fps_avg).toFixed(3)} fps` : '-')}
      ${kv('Variable frame rate', s.is_vfr == null ? '-' : s.is_vfr ? '<span class="chip chip-warn">VFR</span> times use real frame PTS' : 'No (constant)', 'VFR flag from probe')}
      ${kv('Codecs', `${esc(s.video_codec || '-')} / ${esc(s.audio_codec || (s.has_audio === false ? 'no audio' : '-'))}`)}
      ${kv('Duration', probed ? `${clock(s.duration)} <span class="dim mono">(${tc(s.end_time ?? s.duration)})</span>` : '-')}
      ${kv('Frames', s.frame_count ?? '-')}
      ${kv('Size', `${bytes(s.size_bytes)}${s.bit_rate ? ` · ${(s.bit_rate / 1000).toFixed(0)} kb/s` : ''}`)}
      ${kv('Storage', `${esc(s.path_kind)}`, s.path)}
      ${kv('Hash', `<span class="mono">${esc((s.hash || '').slice(0, 12))}…</span> <span class="dim">${esc(s.hash_kind || '')}</span>`, s.hash)}
      ${kv('Browser playback', s.browser_playable ? '<span class="chip chip-ok">native</span>' : s.proxy_url ? '<span class="chip chip-ok">proxy</span>' : '<span class="chip chip-warn">needs proxy</span>')}
      ${s.proxy_url ? kv('Proxy', 'available') : ''}`;
  }
  stats() {
    const a = state.shots;
    if (!a.length) return '<p class="dim">No shots yet. Run the pipeline (or Detect) to find shot boundaries.</p>';
    const ds = a.map((s) => s.duration).sort((x, y) => x - y), tot = ds.reduce((x, y) => x + y, 0);
    const med = ds.length % 2 ? ds[(ds.length - 1) / 2] : (ds[ds.length / 2 - 1] + ds[ds.length / 2]) / 2;
    const by = (f) => a.reduce((m, s) => { m[s[f]] = (m[s[f]] || 0) + 1; return m; }, {});
    const chips = (o) => Object.entries(o).map(([k, v]) => `<span class="chip">${esc(k)} ${v}</span>`).join(' ');
    const withFrames = a.filter((s) => (s.frames || []).length).length, red = a.reduce((n, s) => n + (s.frames || []).filter((f) => f.redundant).length, 0);
    return `${kv('Shot count', `<b>${a.length}</b>`)}${kv('Mean / median', `${(tot / a.length).toFixed(2)}s / ${med.toFixed(2)}s`)}${kv('Shortest / longest', `${dur(ds[0])} / ${dur(ds.at(-1))}`)}
      ${kv('Review status', chips(by('review_status')))}${kv('Transitions in', chips(by('transition_in')))}${kv('With frames', `${withFrames} / ${a.length}${red ? ` <span class="dim">(${red} redundant frames)</span>` : ''}`)}
      <p><a class="btn btn-sm" href="#/project/${encodeURIComponent(state.slug)}/shots">Open shots</a></p>`;
  }
  caps() {
    const c = state.caps; if (!c) return '<div class="skeleton" style="height:60px"></div>';
    const ok = (b) => `<span class="chip chip-${b ? 'ok' : 'warn'}">${b ? 'yes' : 'no'}</span>`;
    return `${kv('FFmpeg', `<span class="small">${esc((c.ffmpeg || '').split(' ').slice(0, 3).join(' '))}</span>`, c.ffmpeg)}${kv('drawtext', ok(c.drawtext), c.font || '')}
      ${kv('Sheet labels', esc(c.contact_sheet_labels))}${kv('Filters', Object.entries(c.filters || {}).map(([k, v]) => `<span class="chip chip-${v ? 'ok' : 'warn'}">${esc(k)}</span>`).join(' '))}
      ${kv('Detectors', (c.detectors || []).map((d) => `<span class="chip">${esc(d.name)} v${d.version}</span>`).join(' '))}
      ${kv('Stages', (c.stages || []).map((s) => `<span class="chip" title="deps: ${esc((s.deps || []).join(', ') || 'none')}">${esc(s.name)}</span>`).join(' '))}
      ${kv('AI stages', (c.ai_stages || []).map((s) => `<span class="chip">${esc(s)}</span>`).join(' ') || '-')}
      ${kv('AI providers', sem.providers ? (sem.providers.length ? `${sem.providers.length} configured` : '<span class="chip chip-warn">none configured</span>') : '-')}`;
  }
}
customElements.define('vs-overview', VsOverview);
