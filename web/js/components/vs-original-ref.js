import { VsElement } from '../util/element.js';
import { esc, icon } from '../util/dom.js';
import { state, bus, prefs, setTime, source, selectedShot, frameUrl, toast } from '../store.js';
import { openLightbox } from '../ui.js';
import { copyText } from '../util/clip.js';
import { absPath } from '../prod.js';
import { tc, dur } from '../util/time.js';
import { runProxy } from '../actions.js';

/** The ORIGINAL shot: a looping, start/end-clamped segment of the source video plus its reference frames. */
class VsOriginalRef extends VsElement {
  init() {
    this.loop = prefs.get('prodLoop') !== false; this.rate = 1;
    this.innerHTML = `<div class="orig">
      <div class="orig-stage"><video playsinline preload="auto" aria-label="Original shot segment"></video><div class="orig-tag">ORIGINAL</div><div class="player-msg" hidden></div></div>
      <div class="orig-bar" role="group" aria-label="Original shot transport">
        <button class="btn btn-icon o-play" aria-label="Play">${icon('play', 16)}</button>
        <input class="scrub o-scrub" type="range" min="0" max="1000" value="0" step="1" aria-label="Position within the shot">
        <span class="o-time mono"></span>
        <button class="btn btn-icon o-loop" aria-pressed="true" aria-label="Loop the shot" title="Loop the shot segment">${icon('loop')}</button>
        <button class="btn btn-icon o-mute" aria-pressed="false" aria-label="Mute" title="Mute">${icon('mute')}</button>
        <select class="o-rate" aria-label="Playback speed"><option value="0.25">0.25x</option><option value="0.5">0.5x</option><option value="1" selected>1x</option><option value="2">2x</option></select>
      </div>
      <div class="orig-frames" role="list" aria-label="Reference frames"></div></div>`;
    const q = (s) => this.querySelector(s);
    this.v = q('video'); this.v.muted = prefs.get('prodMuted') !== false; this.msg = q('.player-msg'); this.scrub = q('.o-scrub');
    this.listen(this.v, 'loadedmetadata', () => { this.ready = true; this.msg.hidden = true; this.toStart(); });
    this.listen(this.v, 'error', () => this.showError());
    this.listen(this.v, 'play', () => { this.tick(); this.paint(); });
    this.listen(this.v, 'pause', () => this.paint());
    this.listen(this.v, 'click', () => this.toggle());
    this.listen(q('.o-play'), 'click', () => this.toggle());
    this.listen(q('.o-loop'), 'click', () => { this.loop = !this.loop; prefs.set('prodLoop', this.loop); this.paint(); });
    this.listen(q('.o-mute'), 'click', () => { this.v.muted = !this.v.muted; prefs.set('prodMuted', this.v.muted); this.paint(); });
    this.listen(q('.o-rate'), 'change', (e) => { this.rate = Number(e.target.value); this.v.playbackRate = this.rate; });
    this.listen(this.scrub, 'input', () => { const sh = this.shot; if (!sh) return; this.v.currentTime = sh.start + (this.scrub.value / 1000) * sh.duration; this.paint(); });
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this.querySelector('.msg-host') || this, 'click', (e) => { if (e.target.closest('.msg-proxy')) runProxy(); });
    this.sub('selection', () => this.setShot());
    this.sub('shots', () => this.setShot(true));
    this.sub('project', (e) => { if (['loaded', 'updated'].includes(e.kind)) { this.load(); this.setShot(); } });
    this.sub('player:cmd', (c) => { if (c.cmd === 'toggle') this.toggle(); if (c.cmd === 'pause') this.v.pause(); });
    this.load(); this.setShot();
  }
  cleanup() { this.v?.pause(); cancelAnimationFrame(this.raf); }
  get shot() { return selectedShot(); }
  load() {
    const s = source(); if (!s) return;
    if (this.src !== s.video_url) { this.src = s.video_url; this.ready = false; this.v.src = s.video_url; }
  }
  showError() {
    const s = source();
    this.msg.hidden = false;
    this.msg.innerHTML = `<div><strong>The source video cannot be played in the browser.</strong><p>${esc(s ? `${s.video_codec || '?'} / ${s.audio_codec || 'no audio'}` : 'No source')}. ${s?.proxy_url ? '' : 'Generate an H.264 proxy to play it here.'}</p>${s && !s.proxy_url ? '<button class="btn btn-primary msg-proxy">Generate proxy</button>' : ''}</div>`;
  }
  setShot(keepPos) {
    const sh = this.shot; if (!sh) { this.paintFrames(); return; }
    if (this.curId !== sh.id) { this.curId = sh.id; this.v.pause(); this.toStart(); }
    else if (!keepPos) this.toStart();
    this.paintFrames(); this.paint();
  }
  toStart() { const sh = this.shot; if (sh && this.ready) { try { this.v.currentTime = sh.start + 0.0005; } catch { /* not ready */ } } this.paint(); }
  toggle() {
    const sh = this.shot; if (!sh) return;
    if (this.v.paused) { if (this.v.currentTime < sh.start - 0.05 || this.v.currentTime >= sh.end - 0.04) this.toStart(); this.v.playbackRate = this.rate; this.v.play().catch((e) => { if (e.name !== 'AbortError') this.showError(); }); } else this.v.pause();
  }
  tick() {
    cancelAnimationFrame(this.raf);
    const loop = () => {
      if (this.v.paused) return;
      const sh = this.shot, t = this.v.currentTime;
      if (sh && (t >= sh.end - 0.03 || t < sh.start - 0.1)) { if (this.loop) { this.v.currentTime = sh.start + 0.0005; } else { this.v.pause(); this.v.currentTime = Math.max(sh.start, sh.end - 0.05); } }
      else if (sh) setTime(t, 'video');
      this.paint();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }
  paint() {
    const sh = this.shot; if (!sh) return;
    const rel = Math.max(0, Math.min(sh.duration, this.v.currentTime - sh.start));
    this.querySelector('.o-time').textContent = `${rel.toFixed(2)} / ${sh.duration.toFixed(2)} s`;
    this.scrub.value = Math.round((rel / sh.duration) * 1000); this.scrub.style.setProperty('--p', `${(rel / sh.duration) * 100}%`);
    const b = this.querySelector('.o-play'); const playing = !this.v.paused; b.innerHTML = icon(playing ? 'pause' : 'play', 16); b.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    const lp = this.querySelector('.o-loop'); lp.classList.toggle('on', this.loop); lp.setAttribute('aria-pressed', this.loop);
    const mu = this.querySelector('.o-mute'); mu.innerHTML = icon(this.v.muted ? 'muted' : 'mute'); mu.setAttribute('aria-pressed', this.v.muted);
  }
  paintFrames() {
    const sh = this.shot, el = this.querySelector('.orig-frames');
    const frames = sh?.frames || [];
    el.innerHTML = frames.length ? frames.map((f, i) => `<figure class="of" role="listitem"><button class="of-img" data-i="${i}" title="${esc(f.role)} · ${tc(f.time)}. Click: seek the player here. Double-click: enlarge." aria-label="Reference frame ${esc(f.role)}"><img src="${esc(frameUrl(f.thumb_url, sh))}" alt="" loading="lazy"></button>
      <figcaption class="small dim">${esc(f.role)}<span class="of-act"><button class="lnk" data-cp="${i}" title="Copy the file path on this machine">path</button> <a href="${esc(frameUrl(f.url, sh))}" download title="Download the full-size frame">save</a></span></figcaption></figure>`).join('')
      : '<p class="dim small">No reference frames for this shot. Re-extract them from the inspector.</p>';
  }
  click(e) {
    const sh = this.shot; if (!sh) return;
    const img = e.target.closest('.of-img');
    if (img) {
      const f = sh.frames[Number(img.dataset.i)];
      if (e.detail >= 2) return openLightbox(sh.frames.map((x) => ({ url: frameUrl(x.url, sh), caption: `${sh.id} · ${x.role} · ${tc(x.time)}` })), Number(img.dataset.i));
      this.v.pause(); if (this.ready) this.v.currentTime = f.time; this.paint(); return;
    }
    const cp = e.target.closest('[data-cp]');
    if (cp) { const f = sh.frames[Number(cp.dataset.cp)]; copyText(absPath(f.path), `path of the ${f.role} frame`); }
  }
}
customElements.define('vs-original-ref', VsOriginalRef);
export { dur, toast };
