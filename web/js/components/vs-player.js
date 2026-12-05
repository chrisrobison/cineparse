import { VsElement } from '../util/element.js';
import { esc, icon } from '../util/dom.js';
import { state, bus, prefs, seek, setTime, setPlaying, source, duration, frameDur, shotAt, selectShot, selectedShot, shotPos, thumbUrl } from '../store.js';
import { tc, clock, pad4 } from '../util/time.js';
import { runProxy } from '../actions.js';
import { sem, lineAt } from '../sem.js';

/** HTML5 video + transport bar + neighbouring-shot strip, synced to the shared playhead (store.time). */
class VsPlayer extends VsElement {
  init() {
    this.rate = 1; this.quality = 'auto'; this.scrubbing = false; this.stripN = 5;
    this.innerHTML = `
      <div class="player-stage"><video playsinline preload="metadata" aria-label="Video"></video>
        <div class="player-tc" aria-live="off"></div><div class="player-sub" aria-hidden="true"></div>
        <div class="player-msg" hidden></div></div>
      <div class="transport" role="group" aria-label="Transport">
        <button class="btn btn-icon t-play" aria-label="Play" title="Play / pause (Space)"></button>
        <button class="btn btn-icon t-prev" aria-label="Previous shot" title="Previous shot ([)">${icon('prev')}</button>
        <button class="btn btn-icon t-fb" aria-label="Back one frame" title="Back one frame (←)">${icon('stepb')}</button>
        <button class="btn btn-icon t-ff" aria-label="Forward one frame" title="Forward one frame (→)">${icon('stepf')}</button>
        <button class="btn btn-icon t-next" aria-label="Next shot" title="Next shot (])">${icon('next')}</button>
        <input class="scrub" type="range" min="0" max="1000" step="1" value="0" aria-label="Seek">
        <span class="t-time" aria-label="Current time and duration"></span>
        <button class="btn btn-icon t-loop" aria-label="Loop current shot" aria-pressed="false" title="Loop current shot">${icon('loop')}</button>
        <button class="btn btn-icon t-cc" aria-label="Show dialogue captions" aria-pressed="false" title="Captions from the transcript (only when a transcript exists)">CC</button>
        <button class="btn btn-icon t-mute" aria-label="Mute" aria-pressed="false" title="Mute">${icon('mute')}</button>
        <select class="t-rate" aria-label="Playback speed"><option value="0.5">0.5x</option><option value="1" selected>1x</option><option value="1.5">1.5x</option><option value="2">2x</option><option value="4">4x</option></select>
        <select class="t-q" aria-label="Video quality" hidden><option value="auto">Auto</option><option value="source">Source</option><option value="proxy">Proxy</option></select>
      </div>
      <div class="shot-strip" role="listbox" aria-label="Neighbouring shots"></div>`;
    const q = (s) => this.querySelector(s);
    this.v = q('video'); this.msg = q('.player-msg'); this.tcEl = q('.player-tc'); this.scrub = q('.scrub');
    this.v.muted = !!prefs.get('muted'); this.v.loop = false;
    this.loop = !!prefs.get('loop');

    const v = this.v;
    this.listen(v, 'loadedmetadata', () => { this.msg.hidden = true; v.playbackRate = this.rate; if (state.time > 0) v.currentTime = state.time + 0.0005; this.paint(); });
    this.listen(v, 'error', () => this.showError());
    this.listen(v, 'play', () => { setPlaying(true); this.tick(); this.paintPlay(); });
    this.listen(v, 'pause', () => { setPlaying(false); this.paintPlay(); });
    this.listen(v, 'ended', () => { setPlaying(false); this.paintPlay(); });
    this.listen(v, 'click', () => this.toggle());
    this.listen(this, 'click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.classList.contains('t-play')) this.toggle();
      else if (b.classList.contains('t-prev')) this.relShot(-1);
      else if (b.classList.contains('t-next')) this.relShot(1);
      else if (b.classList.contains('t-fb')) { this.pause(); this.stepFrame(-1); }
      else if (b.classList.contains('t-ff')) { this.pause(); this.stepFrame(1); }
      else if (b.classList.contains('t-loop')) { this.loop = !this.loop; prefs.set('loop', this.loop); this.paint(); }
      else if (b.classList.contains('t-mute')) { v.muted = !v.muted; prefs.set('muted', v.muted); this.paint(); }
      else if (b.classList.contains('msg-proxy')) runProxy();
      else if (b.classList.contains('msg-src')) { this.quality = 'source'; this.loadSource(true); }
      const c = e.target.closest('.strip-cell'); if (c) selectShot(c.dataset.id, { origin: 'strip' });
    });
    this.listen(this, 'keydown', (e) => { const c = e.target.closest?.('.strip-cell'); if (c && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopPropagation(); selectShot(c.dataset.id, { origin: 'strip' }); } });
    this.listen(this.scrub, 'input', () => { this.scrubbing = true; seek((this.scrub.value / 1000) * duration(), 'scrub'); });
    this.listen(this.scrub, 'change', () => { this.scrubbing = false; });
    this.listen(q('.t-rate'), 'change', (e) => { this.rate = Number(e.target.value); v.playbackRate = this.rate; });
    this.listen(q('.t-q'), 'change', (e) => { this.quality = e.target.value; this.loadSource(true); });

    this.sub('seek', ({ t, origin }) => {
      if (origin === 'video') return;
      if (Math.abs(v.currentTime - t) > 1e-3) { try { v.currentTime = Math.min(t + 0.0005, v.duration || t + 0.0005); } catch { /* not ready */ } }
      this.paint();
    });
    this.sub('time', () => { this.paint(); this.paintSub(); });
    this.sub('sem:dialogue', () => this.paintSub());
    this.listen(q('.t-cc'), 'click', () => { prefs.set('subs', prefs.get('subs') === false); this.paintSub(); });
    this.sub('selection', () => this.paintStrip());
    this.sub('shots', () => { this.paint(); this.paintStrip(); });
    this.sub('project', (e) => { if (['loaded', 'updated', 'config'].includes(e.kind)) { this.loadSource(); this.paint(); } });
    this.sub('player:cmd', (c) => this.cmd(c));
    this.sub('ui', () => this.paintStrip());
    this.ro = new ResizeObserver(() => this.paintStrip()); this.ro.observe(this.querySelector('.shot-strip'));
    this.loadSource();
    this.paint(); this.paintStrip();
  }
  cleanup() { this.v?.pause(); this.ro?.disconnect(); cancelAnimationFrame(this.raf); setPlaying(false); }

  loadSource(force) {
    const s = source();
    if (!s) return;
    const want = `${s.video_url}${this.quality === 'auto' ? '' : `?quality=${this.quality}`}#${s.proxy_url ? 'p' : 'n'}`;
    this.querySelector('.t-q').hidden = !s.proxy_url;
    if (this.cur === want && !force) return;
    this.cur = want;
    this.v.src = want.split('#')[0];
    this.msg.hidden = true;
  }
  showError() {
    const s = source();
    this.msg.hidden = false;
    this.msg.innerHTML = `<div><strong>This video cannot be played in the browser.</strong><p>${esc(s ? `${s.video_codec || '?'} / ${s.audio_codec || 'no audio'}${s.browser_playable ? '' : ' is not browser-playable'}` : 'No source')}. ${s?.proxy_url ? 'A proxy exists; pick it in the quality menu.' : 'Generate an H.264 proxy to play it here.'}</p>
      ${s && !s.proxy_url ? '<button class="btn btn-primary msg-proxy">Generate proxy</button>' : ''}${s?.proxy_url ? '' : ' <button class="btn msg-src">Retry source</button>'}</div>`;
  }

  toggle() { this.v.paused ? this.play() : this.pause(); }
  play() { if (state.time >= duration() - 0.05) seek(0, 'ui'); this.v.play().catch((e) => { if (e.name !== 'AbortError') this.showError(); }); }
  pause() { this.v.pause(); }
  cmd({ cmd }) {
    if (cmd === 'toggle') this.toggle();
    else if (cmd === 'pause') this.pause();
    else if (cmd === 'faster') {
      if (this.v.paused) { this.rate = 1; this.play(); } else this.rate = this.rate >= 4 ? 1 : this.rate * 2;
      this.v.playbackRate = this.rate; this.querySelector('.t-rate').value = String(this.rate);
    }
  }
  stepFrame(n) { const fd = frameDur(); seek(Math.round(state.time / fd + 1e-6) * fd + n * fd, 'ui'); }
  relShot(d) {
    const i = shotPos(state.selected), sh = shotAt(state.time);
    if (d < 0 && sh && state.time - sh.start > 0.25) return selectShot(sh.id, { origin: 'ui' });
    const n = state.shots[Math.max(0, Math.min(state.shots.length - 1, (i < 0 ? 0 : i) + d))];
    if (n) selectShot(n.id, { origin: 'ui' });
  }

  tick() {
    cancelAnimationFrame(this.raf);
    const loop = () => {
      if (this.v.paused || this.v.ended) return;
      let t = this.v.currentTime;
      const sh = shotAt(state.time);
      if (this.loop && sh && t >= sh.end - 0.02) { seek(sh.start, 'ui'); }
      else setTime(t, 'video');
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  paintSub() {
    const on = prefs.get('subs') !== false && sem.lines.length > 0, el = this.querySelector('.player-sub'), b = this.querySelector('.t-cc');
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); b.hidden = !sem.lines.length;
    const l = on ? lineAt(state.time) : null;
    const t = l && l.kind === 'speech' ? l.text.trim() : '';
    if (el.textContent !== t) el.textContent = t;
    el.hidden = !t;
  }
  paintPlay() {
    const b = this.querySelector('.t-play'); const playing = !this.v.paused;
    b.innerHTML = icon(playing ? 'pause' : 'play', 16); b.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  }
  paint() {
    const d = duration(), t = state.time, sh = shotAt(t);
    this.tcEl.textContent = `${sh ? `SHOT ${pad4(sh.index)}` : 'NO SHOTS'} · ${tc(t)}`;
    if (!this.scrubbing) { this.scrub.max = Math.max(1, Math.round(d * 1000)); this.scrub.value = Math.round(t * 1000); this.scrub.max = Math.max(1, Math.round(d * 1000)); }
    this.scrub.style.setProperty('--p', `${d ? (t / d) * 100 : 0}%`);
    this.scrub.setAttribute('aria-valuetext', `${clock(t)} of ${clock(d)}`);
    this.querySelector('.t-time').textContent = `${clock(t)} / ${clock(d)}`;
    const lp = this.querySelector('.t-loop'); lp.classList.toggle('on', this.loop); lp.setAttribute('aria-pressed', this.loop);
    const mu = this.querySelector('.t-mute'); mu.innerHTML = icon(this.v.muted ? 'muted' : 'mute'); mu.setAttribute('aria-pressed', this.v.muted); mu.setAttribute('aria-label', this.v.muted ? 'Unmute' : 'Mute');
    this.paintPlay();
  }
  paintStrip() {
    const el = this.querySelector('.shot-strip');
    const w = el.clientWidth || 360;
    let n = Math.max(3, Math.min(15, Math.floor((w + 5) / 72)));
    if (n % 2 === 0) n--;
    const i = Math.max(0, shotPos(state.selected));
    const half = (n - 1) / 2;
    let lo = Math.max(0, i - half), hi = Math.min(state.shots.length - 1, lo + n - 1);
    lo = Math.max(0, hi - n + 1);
    const cells = [];
    for (let k = lo; k <= hi; k++) {
      const s = state.shots[k]; const th = thumbUrl(s);
      cells.push(`<button class="strip-cell ${s.id === state.selected ? 'sel' : ''}" role="option" aria-selected="${s.id === state.selected}" data-id="${esc(s.id)}" title="Shot ${pad4(s.index)} · ${tc(s.start)}">
        ${th ? `<img src="${esc(th)}" alt="" loading="lazy" decoding="async">` : '<span class="noimg"></span>'}<span class="strip-n">${pad4(s.index)}</span></button>`);
    }
    el.innerHTML = cells.join('') || '<span class="dim">No shots yet. Run detection from the Overview page.</span>';
  }
}
customElements.define('vs-player', VsPlayer);
