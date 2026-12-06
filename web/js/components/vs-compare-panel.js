import { VsElement } from '../util/element.js';
import { esc, icon, setIcon } from '../util/dom.js';
import { api } from '../api.js';
import { state, bus, prefs, toast, source, selectedShot, setRouteTake, CMP_MODES } from '../store.js';
import { prod, runJob, jobError } from '../prod.js';
import { sel, rememberTake } from './vs-takes-panel.js';
import { formDialog } from '../ui.js';

const BROWSER_VCODEC = new Set(['h264', 'vp8', 'vp9', 'av1']);
const playable = (m) => (m.vcodec && !BROWSER_VCODEC.has(m.vcodec) && m.proxy_url ? m.proxy_url : m.url);

/** Original segment vs a take: synchronized play/pause/seek, speed-ratio info, wipe overlay, and a server-rendered comparison video. */
class VsComparePanel extends VsElement {
  init() {
    this.shotId = null; this.cmp = null; this.mode = (CMP_MODES.includes(state.route.cmpMode) && state.route.cmpMode) || prefs.get('cmpMode') || 'side'; this.sync = prefs.get('cmpSync') || 'same'; this.renders = new Map(); this.rate = 1;
    this.innerHTML = `<section class="cmp3" aria-label="Compare original and take">
      <div class="tk-head"><h3>Compare</h3><span class="grow"></span>
        <label class="inl">Take <select class="c-take" aria-label="Take to compare"></select></label>
        <div class="seg seg-sm" role="group" aria-label="Compare mode"><button data-mode="side">Side by side</button><button data-mode="wipe">Wipe</button></div></div>
      <div class="cmp3-body"></div></section>`;
    this.body = this.querySelector('.cmp3-body');
    this.listen(this.querySelector('.c-take'), 'change', (e) => { sel.takeId = e.target.value; rememberTake(this.shotId, sel.takeId); setRouteTake(sel.takeId); bus.emit('prod:seltake'); });
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'input', (e) => { if (e.target.matches('.c-scrub')) this.seekRel((e.target.value / 1000) * this.origDur()); if (e.target.matches('.c-wipe')) this.setWipe(e.target.value); });
    this.listen(this, 'change', (e) => { if (e.target.matches('.c-sync')) { this.sync = e.target.value; prefs.set('cmpSync', this.sync); this.paintInfo(); } if (e.target.matches('.c-rate')) { this.rate = Number(e.target.value); this.applyRate(); } });
    this.sub('prod:seltake', () => this.build());
    this.sub('take:seek', ({ takeId, t }) => this.seekTake(takeId, t));
    this.sub('route', () => { const m = state.route.cmpMode; if (m && m !== this.mode) { this.mode = m; this.build(); } });
    this.sub('prod:takes', () => this.load());
    this.sub('selection', () => this.pause());
    this.sub('player:cmd', (c) => { if (c.cmd === 'pause') this.pause(); });
    this.build();
  }
  cleanup() { cancelAnimationFrame(this.raf); }
  /** validation evidence: select the take (when needed) and seek its player to t seconds; the original follows proportionally */
  seekTake(takeId, t) {
    if (sel.takeId !== takeId) { sel.takeId = takeId; bus.emit('prod:seltake'); }
    this.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const apply = () => {
      const shot = this.shot; if (!this.vt || !this.vo || !shot) return;
      this.pause(); const td = this.vt.duration || this.info?.td || 0, tt = Math.max(0, Math.min(t, Math.max(0, td - 0.04)));
      this.vt.currentTime = tt; this.vo.currentTime = shot.start + Math.min(shot.duration, td ? tt * (shot.duration / td) : tt); this.paint();
    };
    let tries = 0; const go = () => { if (!this.vt) return tries++ < 90 && requestAnimationFrame(go); if (this.vt.readyState >= 1) apply(); else this.vt.addEventListener('loadedmetadata', apply, { once: true }); };
    requestAnimationFrame(go);
  }
  setShot(id) { if (id === this.shotId) return; this.shotId = id; this.cmp = null; this.pause(); this.load(); }
  get takes() { return (prod.takesByShot.get(this.shotId) || []).filter((t) => t.media); }
  get take() { return this.takes.find((t) => t.id === sel.takeId) || null; }
  get shot() { return state.byId.get(this.shotId); }
  origDur() { return this.shot?.duration || 1; }
  async load() {
    if (!this.shotId || !state.slug) return;
    const id = this.shotId;
    try { const r = await api.compare(state.slug, id); if (id !== this.shotId) return; this.cmp = r; } catch (e) { this.cmp = null; }
    this.build();
  }

  build() {
    cancelAnimationFrame(this.raf); this.vo = this.vt = null;
    const takes = this.takes, t = this.take, shot = this.shot;
    const selEl = this.querySelector('.c-take');
    selEl.innerHTML = takes.map((x) => `<option value="${x.id}" ${x.id === sel.takeId ? 'selected' : ''}>#${x.take_no} ${x.kind}${x.chosen ? ' (chosen)' : ''}</option>`).join('') || '<option>no takes</option>';
    selEl.disabled = !takes.length;
    this.querySelectorAll('[data-mode]').forEach((b) => { b.classList.toggle('on', b.dataset.mode === this.mode); b.disabled = !t; });
    if (!shot) { this.body.innerHTML = ''; return; }
    if (!t) { this.body.innerHTML = `<div class="empty-inline">${this.shotId ? 'No take with media to compare yet. Import a generated clip or image, then it appears here next to the original.' : ''}</div>${this.renderHtml()}`; return; }
    const m = t.media, isVid = m.media_type === 'video', src = source();
    const ct = this.cmp?.takes?.find((x) => x.id === t.id)?.media || m;
    const od = shot.duration, td = ct.duration;
    this.body.innerHTML = `
      <div class="cmp3-stage ${this.mode}" data-mode="${this.mode}">
        <figure class="cmp3-pane"><video class="v-o" playsinline preload="auto" muted aria-label="Original shot"></video><figcaption>ORIGINAL</figcaption></figure>
        <figure class="cmp3-pane cmp3-take">${isVid ? `<video class="v-t" playsinline preload="auto" muted aria-label="Generated take"></video>` : `<img class="v-t" alt="Generated take" src="${esc(m.url)}">`}<figcaption>TAKE #${t.take_no}</figcaption></figure>
        ${this.mode === 'wipe' ? '<input class="c-wipe" type="range" min="0" max="100" value="50" aria-label="Wipe position between original and take">' : ''}
      </div>
      <div class="cmp3-bar" role="group" aria-label="Synchronized transport">
        <button class="btn btn-icon c-play" aria-label="Play both">${icon('play', 16)}</button>
        <input class="scrub c-scrub" type="range" min="0" max="1000" value="0" aria-label="Position (original time)">
        <span class="mono small c-time"></span>
        <select class="c-rate" aria-label="Speed"><option value="0.5">0.5x</option><option value="1" selected>1x</option><option value="2">2x</option></select>
        <label class="inl small">Time <select class="c-sync" aria-label="How take time maps to original time"><option value="same" ${this.sync === 'same' ? 'selected' : ''}>same seconds</option><option value="stretch" ${this.sync === 'stretch' ? 'selected' : ''}>match length</option></select></label>
      </div>
      <div class="cmp3-info small" role="status"></div>
      <div class="cmp3-render"></div>`;
    this.vo = this.body.querySelector('.v-o'); this.vt = isVid ? this.body.querySelector('.v-t') : null;
    this.vo.src = src.video_url; this.vo.addEventListener('loadedmetadata', () => { this.vo.currentTime = shot.start + 0.0005; this.paint(); }, { once: true });
    if (this.vt) { this.vt.src = playable(m); this.vt.addEventListener('loadedmetadata', () => { this.vt.currentTime = 0; this.paint(); }, { once: true }); }
    this.vo.addEventListener('click', () => this.toggle()); this.vt?.addEventListener('click', () => this.toggle());
    this.info = { od, td }; this.paintInfo(); this.paint();
    this.body.querySelector('.cmp3-render').innerHTML = this.renderHtml();
    this.setWipe(50);
  }
  paintInfo() {
    const el = this.body.querySelector('.cmp3-info'); if (!el || !this.info) return;
    const { od, td } = this.info, t = this.take, m = t.media;
    const bits = [];
    if (td && od) {
      const r = td / od;
      bits.push(`Take <b>${td.toFixed(2)} s</b> vs original <b>${od.toFixed(2)} s</b> &middot; ratio <b>${r.toFixed(2)}x</b>. ${Math.abs(r - 1) < 0.03 ? 'Lengths match.' : r < 1 ? `The take is shorter: hold its last frame, or slow it by ${(1 / r).toFixed(2)}x to fill the shot.` : `The take is longer: trim it, or speed it up ${r.toFixed(2)}x to fit the shot.`}${this.sync === 'stretch' ? ` Playing the take at ${r.toFixed(2)}x to match.` : ''}`);
    } else if (m.media_type === 'image') bits.push('A keyframe image has no duration; compare it with the original frames.');
    const oa = this.shot ? (source()?.dar || source()?.width / source()?.height) : null, ta = m.width && m.height ? m.width / m.height : null;
    if (oa && ta) bits.push(`Aspect: original ${oa.toFixed(3)}, take ${ta.toFixed(3)}${Math.abs(oa - ta) > 0.02 ? ' <span class="chip chip-warn">differs; panes are letterboxed</span>' : ''}`);
    el.innerHTML = bits.join('<br>');
  }
  setWipe(v) { const tk = this.body.querySelector('.cmp3-take'); if (tk && this.mode === 'wipe') tk.style.clipPath = `inset(0 0 0 ${v}%)`; }

  // ---------------- synchronized transport
  toggle() { if (!this.vo) return; (this.vo.paused ? this.play() : this.pause()); }
  play() {
    const shot = this.shot; if (!shot || !this.vo) return;
    if (this.vo.currentTime >= shot.end - 0.05 || this.vo.currentTime < shot.start - 0.1) this.seekRel(0);
    this.applyRate(); this.vo.play().catch(() => {}); this.vt?.play().catch(() => {}); this.tick(); this.paint();
  }
  pause() { this.vo?.pause(); this.vt?.pause(); cancelAnimationFrame(this.raf); this.paint(); }
  applyRate() { if (!this.vo) return; this.vo.playbackRate = this.rate; if (this.vt) this.vt.playbackRate = Math.min(16, Math.max(0.0625, this.rate * this.ratio())); }
  ratio() { return this.sync === 'stretch' && this.info?.td && this.info?.od ? this.info.td / this.info.od : 1; }
  /** seek both players to a position relative to the original shot start */
  seekRel(r) {
    const shot = this.shot; if (!shot || !this.vo) return;
    r = Math.max(0, Math.min(shot.duration, r));
    this.vo.currentTime = shot.start + r;
    if (this.vt) { const td = this.info?.td || this.vt.duration || 0; this.vt.currentTime = Math.min(Math.max(0, td - 0.04), r * this.ratio()); }
    this.paint();
  }
  tick() {
    cancelAnimationFrame(this.raf);
    const loop = () => {
      const shot = this.shot; if (!shot || !this.vo || this.vo.paused) return;
      const rel = this.vo.currentTime - shot.start;
      if (rel >= shot.duration - 0.03) { this.seekRel(0); }
      else if (this.vt) {
        const want = rel * this.ratio(), td = this.vt.duration || Infinity;
        if (want >= td - 0.03) { if (!this.vt.paused) this.vt.pause(); } else {
          if (this.vt.paused) this.vt.play().catch(() => {});
          if (Math.abs(this.vt.currentTime - want) > 0.2) this.vt.currentTime = want;
        }
      }
      this.paint(); this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }
  paint() {
    const shot = this.shot, b = this.body?.querySelector('.c-play'); if (!shot || !this.vo || !b) return;
    const rel = Math.max(0, Math.min(shot.duration, this.vo.currentTime - shot.start));
    this.body.querySelector('.c-scrub').value = Math.round((rel / shot.duration) * 1000); this.body.querySelector('.c-scrub').style.setProperty('--p', `${(rel / shot.duration) * 100}%`);
    this.body.querySelector('.c-time').textContent = `${rel.toFixed(2)} / ${shot.duration.toFixed(2)} s`;
    const pl = !this.vo.paused; setIcon(b, pl ? 'pause' : 'play', 16); b.setAttribute('aria-label', pl ? 'Pause both' : 'Play both');
  }

  // ---------------- rendered comparison video
  renderHtml() {
    const r = this.renders.get(this.shotId), t = this.take;
    return `<div class="cmp3-rend"><div class="pp3-sec-h"><h4>Rendered comparison</h4><button class="btn btn-sm btn-primary" data-a="render" ${t ? '' : 'disabled'} title="${t ? 'Render original and take side by side into one video file' : 'Needs a take with media'}">Render comparison video…</button></div>
      <vs-job-bar stages="comparison_render" label="Rendering comparison"></vs-job-bar>
      ${r ? `<video class="cmp3-result" controls preload="metadata" src="${esc(r.url)}" ${r.poster_url ? `poster="${esc(r.poster_url)}"` : ''}></video><div class="small dim">${r.width}x${r.height}, ${r.duration?.toFixed(2)} s, fit ${esc(r.fit)}${r.cached ? ' (cached: same inputs as an earlier render)' : ''} &middot; <a href="${esc(r.url)}" download>download</a></div>` : '<p class="dim small">Not rendered yet. Rendering needs ffmpeg and takes a few seconds.</p>'}</div>`;
  }
  async click(e) {
    const mode = e.target.closest('[data-mode]'); if (mode && mode.closest('.seg')) { this.mode = mode.dataset.mode; prefs.set('cmpMode', this.mode); if (sel.takeId) setRouteTake(sel.takeId, this.mode); this.pause(); this.build(); return; }
    if (e.target.closest('.c-play')) return this.toggle();
    if (e.target.closest('[data-a=render]')) return this.render();
  }
  async render() {
    const t = this.take; if (!t) return;
    const v = await formDialog({ title: 'Render comparison video', message: 'Original and take are placed side by side in one MP4 (needs ffmpeg). Identical inputs reuse the cached file.', fields: [
      { name: 'height', label: 'Height (px)', type: 'number', value: 360, min: 120, max: 1080, step: 10 },
      { name: 'audio', label: 'Audio', type: 'select', value: 'original', options: [['original', 'original shot'], ['take', 'the take'], ['none', 'none']] },
      { name: 'fit', label: 'When lengths differ', type: 'select', value: 'none', options: [['none', 'play as is'], ['trim', 'trim to the shorter'], ['hold', 'hold the last frame']] },
      { name: 'label', label: 'Burn in labels (ORIGINAL / TAKE)', type: 'checkbox', value: true }], okLabel: 'Render' });
    if (!v) return;
    try {
      const { job, output } = await runJob(() => api.renderCompare(state.slug, { shot_id: this.shotId, take_ids: [t.id], height: v.height || undefined, audio: v.audio, fit: v.fit, label: v.label }), 'comparison_render');
      if (job.status === 'cancelled' || /cancel/i.test(jobError(job) || '')) { toast('Render cancelled', 'warn'); return; }
      if (job.status !== 'finished' || !output?.url) { toast(`Render failed: ${jobError(job) || job.status}`, 'error', { timeout: 9000 }); return; }
      this.renders.set(this.shotId, output); toast('Comparison video ready', 'success');
      const host = this.body.querySelector('.cmp3-render'); if (host) host.innerHTML = this.renderHtml(); else this.build();
      this.body.querySelector('.cmp3-result')?.scrollIntoView({ block: 'nearest' });
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
  }
}
customElements.define('vs-compare-panel', VsComparePanel);
export { selectedShot };
