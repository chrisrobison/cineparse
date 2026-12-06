import { VsElement } from '../util/element.js';
import { esc, icon, clamp } from '../util/dom.js';
import { state, bus, prefs, seek, selectShot, setRange, duration, fps, frameDur, shotIndexAt, thumbUrl, selectedShot, shotPos, goEntity } from '../store.js';
import { sem, setFocusScene, analysisOf } from '../sem.js';
import { dotState, STATUS_LABEL } from '../prod.js';
import { shotJobState } from '../gen.js';
import { hslFor } from '../util/fmt.js';
import { splitAtPlayhead, insertBoundaryAt, mergeShot, removeBoundaryOf, moveBoundary, reExtract, setReview } from '../actions.js';
import { openRedetect } from '../ui.js';
import { tc, pad4 } from '../util/time.js';

const LABEL_W = 104, RULER_H = 22, GAP = 3, OV_H = 10;
const TRACKS = [
  { id: 'shots', label: 'Shots', h: 38, color: '#3f5977' },
  { id: 'scenes', label: 'Scenes', h: 20, color: '#675784', empty: 'No scenes yet: run "Identify scenes" (Scenes page)' },
  { id: 'locations', label: 'Locations', h: 20, color: '#3a746d', empty: 'No location data: analyze shots first' },
  { id: 'characters', label: 'Characters', h: 32, color: '#876c42', empty: 'No character links: analyze shots, then "Discover assets"' },
  { id: 'dialogue', label: 'Dialogue', h: 20, color: '#456d8e', empty: 'No dialogue: run "Transcribe" (Dialogue page)' },
  { id: 'generated', label: 'Generated', h: 18, color: '#414754', empty: 'No prompts yet: open Production and generate prompts' },
];
let y = RULER_H + GAP;
for (const t of TRACKS) { t.y = y; y += t.h + GAP; }
const TOTAL_H = y + OV_H + 4;
const SHOTS = TRACKS[0];
const C = { bg: '#1d222a', lane: '#21262f', grid: '#303944', text: '#adb7c7', dim: '#8795aa', sel: '#5789c1', multi: '#4a76a8', head: '#f48b79', auto: '#3f5977', reviewed: '#5fbf8f', manual: '#e4b957' };
const STEPS = [[0.05, 5], [0.1, 5], [0.2, 4], [0.5, 5], [1, 5], [2, 4], [5, 5], [10, 5], [15, 3], [30, 6], [60, 6], [120, 4], [300, 5], [600, 5], [900, 3], [1800, 6], [3600, 6], [7200, 4]];

const GEN_COLOR = { none: '#414754', draft: '#c9a042', approved: '#4da36f', stale: '#c9703a', take: '#4a8fd8', job_queued: '#6a5f8f', job_running: '#d08a2e', job_failed: '#b03a3a', job_unknown: '#9a7a2a' };
/** generation job states are drawn with a dashed outline so they never read as take/prompt states */
const JOB_LABEL = { job_queued: 'Generation queued (confirmed, waiting)', job_running: 'Generation running (credits charged)', job_failed: 'Generation failed', job_unknown: 'Generation outcome unknown (may be charged)' };
const imgCache = new Map();

/** Multitrack canvas timeline: ruler, shot blocks (with thumbnails), placeholder tracks, playhead, range selection, boundary editing. */
class VsTimeline extends VsElement {
  init() {
    this.pps = prefs.get('tlPps'); this.t0 = 0; this.W = 600; this.mode = null; this.hover = null; this.raf = 0;
    this.innerHTML = `
      <div class="tl-bar" role="toolbar" aria-label="Timeline tools">
        <button class="btn btn-icon" data-c="zoomOut" aria-label="Zoom out" title="Zoom out (-)">${icon('minus')}</button>
        <button class="btn btn-icon" data-c="zoomIn" aria-label="Zoom in" title="Zoom in (+)">${icon('plus')}</button>
        <button class="btn btn-sm" data-c="fit" aria-label="Fit whole video" title="Fit (0)">Fit</button>
        <button class="btn btn-sm tl-follow" data-c="follow" aria-pressed="true" title="Playhead follow (F)">Follow</button>
        <span class="sep"></span>
        <button class="btn btn-sm" data-c="insert" title="Insert boundary at playhead (B)">Insert cut</button>
        <button class="btn btn-sm" data-c="split" title="Split shot at playhead (S)">${icon('split', 12)} Split</button>
        <button class="btn btn-sm" data-c="merge" title="Merge selected shot with next (M)">${icon('merge', 12)} Merge</button>
        <button class="btn btn-sm" data-c="remove" title="Remove boundary at start of selected shot (Delete)">Remove cut</button>
        <span class="sep"></span>
        <span class="range-info" hidden></span>
        <span class="tb-spacer"></span>
        <span class="legend" aria-hidden="true"><i style="background:${C.auto}"></i>auto <i style="background:${C.reviewed}"></i>reviewed <i style="background:${C.manual}"></i>manual</span>
        <span class="tl-time mono" aria-label="Playhead time"></span>
      </div>
      <div class="tl-wrap"><canvas tabindex="0" role="application" aria-label="Timeline canvas. Use the player keyboard shortcuts to navigate and edit; press ? for help."></canvas><div class="tl-tip" hidden></div><div class="tl-ctx" role="menu" hidden></div></div>`;
    this.cv = this.querySelector('canvas'); this.ctx = this.cv.getContext('2d');
    this.wrap = this.querySelector('.tl-wrap'); this.tip = this.querySelector('.tl-tip'); this.menu = this.querySelector('.tl-ctx');
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(this.wrap);

    const cv = this.cv;
    this.listen(cv, 'pointerdown', (e) => this.down(e));
    this.listen(cv, 'pointermove', (e) => this.move(e));
    this.listen(cv, 'pointerup', (e) => this.up(e));
    this.listen(cv, 'pointercancel', (e) => this.up(e, true));
    this.listen(cv, 'pointerleave', () => { if (!this.mode) { this.hover = null; this.tip.hidden = true; this.draw(); } });
    this.listen(cv, 'wheel', (e) => this.wheel(e), { passive: false });
    this.listen(cv, 'dblclick', (e) => this.dbl(e));
    this.listen(cv, 'contextmenu', (e) => this.ctxmenu(e));
    this.listen(document, 'pointerdown', (e) => { if (!this.menu.hidden && !this.menu.contains(e.target)) this.menu.hidden = true; });
    this.listen(document, 'keydown', (e) => { if (e.key === 'Escape') { if (!this.menu.hidden) this.menu.hidden = true; if (this.mode === 'boundary') { this.mode = null; this.drag = null; this.draw(); } } }, true);
    this.listen(this.querySelector('.tl-bar'), 'click', (e) => this.bar(e));
    this.listen(this.menu, 'click', (e) => this.menuClick(e));

    this.sub('time', ({ t, origin }) => { this.paintTime(); if (origin !== 'tl' && (origin !== 'video' || prefs.get('tlFollow'))) this.ensureVisible(t, origin === 'video'); this.requestDraw(); });
    this.sub('selection', ({ origin } = {}) => { const s = selectedShot(); if (s && origin && origin !== 'tl' && origin !== 'video') this.ensureRangeVisible(s.start, s.end); this.paintBar(); this.requestDraw(); });
    this.sub('shots', () => { this.clampView(); this.requestDraw(); });
    this.sub('range', () => { this.paintBar(); this.requestDraw(); });
    this.sub('pending', () => { this.requestDraw(); });
    this.sub('job', () => this.paintBar());
    this.sub('project', (e) => { if (e.kind === 'loaded') { if (prefs.get('tlFit')) this.fit(); this.paintBar(); } this.requestDraw(); });
    this.sub('ui', () => this.resize());
    this.sub('timeline:cmd', ({ cmd }) => this.cmd(cmd));
    this.sub('player', () => this.requestDraw());
    ['sem:scenes', 'sem:analysis', 'sem:links', 'sem:dialogue', 'sem:assets'].forEach((t) => this.sub(t, () => { this.buildData(); this.requestDraw(); }));
    ['prod:prompts', 'prod:takes', 'gen:jobs'].forEach((t) => this.sub(t, () => { this.buildData(); this.requestDraw(); }));
    this.sub('sem:focus', () => { const sc = sem.sceneById.get(sem.focusScene); if (sc) this.ensureRangeVisible(sc.start, sc.end); this.requestDraw(); });
    this.sub('project', (e) => { if (['loaded', 'updated'].includes(e.kind)) { this.buildData(); this.requestDraw(); } });
    this.buildData();
    this.resize(); this.paintBar(); this.paintTime();
  }
  cleanup() { this.ro?.disconnect(); cancelAnimationFrame(this.raf); }

  // ---------- track data (all derived from real API data; empty lanes say why)
  buildData() {
    const src = state.sources.length > 1 ? state.sourceId : null;
    const scenes = sem.scenes.filter((sc) => !src || sc.source_id === src).map((sc, i) => ({ start: sc.start, end: sc.end, id: sc.id, label: sc.name || sc.id, scene: sc, color: hslFor(sc.sequence_id || `s${i % 2}`, 36 + (i % 2) * 5, 30) }));
    const locs = []; let cur = null;
    for (const sh of state.shots) {
      const a = analysisOf(sh.id), label = a.exists ? a.loc : null;
      if (label && cur && cur.label === label && Math.abs(cur.end - sh.start) < 0.01) { cur.end = sh.end; cur.shots++; } else if (label) { cur = { start: sh.start, end: sh.end, label, shots: 1, id: a.locId, color: hslFor(label, 36, 36) }; locs.push(cur); } else cur = null;
    }
    const chars = []; let cc = null;
    for (const sh of state.shots) {
      const list = (sem.shotAssets.get(sh.id) || []).filter((x) => x.asset.type === 'character' && x.asset.status !== 'rejected').map((x) => x.asset).sort((a, b) => a.name.localeCompare(b.name));
      const key = list.map((a) => a.id).join('|');
      if (!list.length) { cc = null; continue; }
      if (cc && cc.key === key && Math.abs(cc.end - sh.start) < 0.01) cc.end = sh.end; else { cc = { start: sh.start, end: sh.end, key, assets: list, label: list.map((a) => a.name).join(', ') }; chars.push(cc); }
    }
    const lines = sem.lines.filter((l) => !src || l.source_id === src).map((l) => ({ start: l.start, end: l.end, label: l.text.trim(), line: l, id: l.id }));
    let maxLine = 0; for (const l of lines) maxLine = Math.max(maxLine, l.end - l.start);
    const gen = []; let any = false;
    for (const sh of state.shots) { const js = shotJobState(sh.id), k = js ? `job_${js.state}` : dotState(sh.id); if (k !== 'none') any = true; gen.push({ start: sh.start, end: sh.end, id: sh.id, shotId: sh.id, label: JOB_LABEL[k] || STATUS_LABEL[k], key: k, color: GEN_COLOR[k], job: !!js }); }
    this.data = { scenes, locations: locs, characters: chars, dialogue: lines, generated: any ? gen : [], maxLine };
  }
  /** index of the first item that may be visible at t (items sorted by start; lines may overlap, hence maxLine) */
  firstIdx(arr, t, back = 0) {
    let lo = 0, hi = arr.length - 1, ans = arr.length;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (arr[m].start >= t - back) { ans = m; hi = m - 1; } else lo = m + 1; }
    return ans;
  }
  itemAt(id, t) {
    const arr = this.data?.[id]; if (!arr?.length) return null;
    const back = id === 'dialogue' ? this.data.maxLine : 0;
    let best = null;
    for (let i = Math.max(0, this.firstIdx(arr, t, back) - 1); i < arr.length && arr[i].start <= t; i++) if (arr[i].end > t) best = arr[i];
    return best;
  }
  clip(text, w) {
    const { ctx } = this; if (w < 24) return '';
    const full = ctx.measureText(text).width; if (full <= w) return text;
    const n = Math.max(1, Math.floor((text.length * (w - 8)) / full)); return n < 2 ? '' : `${text.slice(0, n - 1)}…`;
  }
  drawLane(tr, t1) {
    const { ctx } = this; const arr = this.data[tr.id];
    if (!arr.length) {
      ctx.fillStyle = 'rgba(135,149,170,.5)'; ctx.font = 'italic 10px ui-sans-serif, system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(state.slug ? tr.empty : '', LABEL_W + (this.W - LABEL_W) / 2, tr.y + tr.h / 2 + 0.5); return;
    }
    ctx.font = '10px ui-sans-serif, system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    const back = tr.id === 'dialogue' ? this.data.maxLine : 0;
    let lastX = -9;
    for (let i = this.firstIdx(arr, this.t0, back); i < arr.length; i++) {
      const it = arr[i]; if (it.start > t1) break;
      const x0 = this.X(it.start), x1 = this.X(it.end), w = x1 - x0;
      if (x1 < LABEL_W) continue;
      if (w < 1.2 && x0 - lastX < 1) continue; lastX = x0;
      const bw = Math.max(1, w - (w > 4 ? 1.5 : 0));
      const hot = (tr.id === 'dialogue' && state.time >= it.start && state.time < it.end) || (tr.id === 'scenes' && it.id === sem.focusScene);
      if (tr.id === 'characters') {
        const k = Math.min(4, it.assets.length), rh = (tr.h - 2) / k;
        it.assets.slice(0, 4).forEach((a, j) => { ctx.fillStyle = hslFor(a.id, 44, 46); ctx.fillRect(x0, tr.y + 1 + j * rh, bw, rh - 1); });
        if (w > 40) { ctx.fillStyle = '#fff'; ctx.save(); ctx.beginPath(); ctx.rect(x0, tr.y, bw, tr.h); ctx.clip(); const names = it.assets.slice(0, 4).map((a) => a.name); names.forEach((n, j) => { const lh = (tr.h - 2) / k; if (lh >= 9) ctx.fillText(this.clip(n, w - 6), Math.max(x0, LABEL_W) + 3, tr.y + 1 + j * lh + lh / 2 + 0.5); }); ctx.restore(); }
        continue;
      }
      ctx.fillStyle = hot ? '#8f7fc9' : tr.id === 'dialogue' ? (it.line.edited ? '#6f7e43' : '#456d8e') : it.color || tr.color;
      if (w > 6) { ctx.beginPath(); ctx.roundRect(x0, tr.y + 1, bw, tr.h - 2, 2); ctx.fill(); } else ctx.fillRect(x0, tr.y + 1, bw, tr.h - 2);
      if (it.job && w > 2) { ctx.save(); ctx.setLineDash([3, 2]); ctx.strokeStyle = '#ffe2a8'; ctx.lineWidth = 1.25; ctx.strokeRect(x0 + 0.6, tr.y + 1.6, Math.max(1, bw - 1.2), tr.h - 3.2); ctx.restore(); }
      if (hot && tr.id === 'scenes') { ctx.strokeStyle = '#d8ccff'; ctx.lineWidth = 1.5; ctx.strokeRect(x0 + 0.75, tr.y + 1.75, Math.max(1, bw - 1.5), tr.h - 3.5); }
      if (w > 30) {
        ctx.fillStyle = '#eef3fa'; const vx = Math.max(x0, LABEL_W);
        ctx.fillText(this.clip(it.label, x1 - vx - 6), vx + 4, tr.y + tr.h / 2 + 0.5);
      }
    }
  }
  drawSceneBounds(t1) {
    const { ctx } = this; const sc = this.data.scenes; if (!sc.length) return;
    ctx.strokeStyle = 'rgba(170,150,230,.75)'; ctx.lineWidth = 1.5; ctx.beginPath();
    for (let i = this.firstIdx(sc, this.t0); i < sc.length; i++) {
      if (sc[i].start > t1) break;
      const x = Math.round(this.X(sc[i].start)) + 0.5;
      ctx.moveTo(x, TRACKS[1].y - 1); ctx.lineTo(x, TOTAL_H - OV_H - 3);
    }
    ctx.stroke();
    const f = sem.sceneById.get(sem.focusScene);
    if (f) { const x0 = this.X(f.start), x1 = this.X(f.end); ctx.fillStyle = 'rgba(143,127,201,.16)'; ctx.fillRect(x0, RULER_H, x1 - x0, TOTAL_H - OV_H - 3 - RULER_H); }
  }

  // ---------- geometry
  get vis() { return Math.max(1e-6, (this.W - LABEL_W) / this.pps); }
  X(t) { return LABEL_W + (t - this.t0) * this.pps; }
  T(x) { return this.t0 + (x - LABEL_W) / this.pps; }
  fitPps() { return Math.max(0.01, (this.W - LABEL_W - 6) / Math.max(1, duration())); }
  clampView() {
    const d = duration();
    this.pps = clamp(this.pps, this.fitPps() * 0.999, 3000);
    this.t0 = clamp(this.t0, 0, Math.max(0, d - this.vis + 8 / this.pps));
    if (this.vis >= d) this.t0 = 0;
  }
  fit() { this.pps = this.fitPps(); this.t0 = 0; prefs.set('tlFit', true); this.requestDraw(); }
  zoomAt(x, f) {
    const t = this.T(x);
    this.pps = clamp(this.pps * f, this.fitPps(), 3000);
    this.t0 = t - (x - LABEL_W) / this.pps;
    this.clampView();
    const isFit = this.pps <= this.fitPps() * 1.001;
    prefs.set('tlFit', isFit); prefs.set('tlPps', this.pps);
    this.requestDraw();
  }
  pan(dt) { this.t0 += dt; this.clampView(); this.requestDraw(); }
  ensureVisible(t, flip) {
    if (t >= this.t0 && t <= this.t0 + this.vis * (flip ? 0.96 : 1)) return;
    this.t0 = flip ? t - this.vis * 0.08 : t - this.vis * 0.3; this.clampView();
  }
  ensureRangeVisible(a, b) {
    if (a >= this.t0 && b <= this.t0 + this.vis) return;
    if (b > this.t0 && a < this.t0 + this.vis) return; // partly visible is enough
    this.t0 = (a + b) / 2 - this.vis / 2; this.clampView();
  }
  resize() {
    const r = this.wrap.getBoundingClientRect();
    this.W = Math.max(200, Math.floor(r.width));
    const dpr = window.devicePixelRatio || 1;
    this.cv.style.width = `${this.W}px`; this.cv.style.height = `${TOTAL_H}px`;
    this.cv.width = Math.round(this.W * dpr); this.cv.height = Math.round(TOTAL_H * dpr);
    this.dpr = dpr;
    if (prefs.get('tlFit')) this.pps = this.fitPps();
    this.clampView(); this.draw();
  }
  requestDraw() { if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.draw(); }); }

  // ---------- drawing
  thumb(s) {
    const url = thumbUrl(s); if (!url) return null;
    let im = imgCache.get(url);
    if (!im) {
      im = new Image(); im.decoding = 'async'; im.onload = () => this.requestDraw(); im.src = url;
      imgCache.set(url, im);
      if (imgCache.size > 400) imgCache.delete(imgCache.keys().next().value);
    }
    return im.complete && im.naturalWidth ? im : null;
  }
  draw() {
    const { ctx, W } = this;
    const dpr = window.devicePixelRatio || 1;
    if (this.cv.width !== Math.round(W * dpr)) { this.cv.width = Math.round(W * dpr); this.cv.height = Math.round(TOTAL_H * dpr); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, TOTAL_H);
    ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, TOTAL_H);
    const dur = duration(), t1 = this.t0 + this.vis;
    // lanes
    for (const tr of TRACKS) { ctx.fillStyle = C.lane; ctx.fillRect(LABEL_W, tr.y, W - LABEL_W, tr.h); }
    ctx.save(); ctx.beginPath(); ctx.rect(LABEL_W, 0, W - LABEL_W, TOTAL_H); ctx.clip();
    this.drawRuler(t1, dur);
    this.drawShots(t1);
    for (const tr of TRACKS.slice(1)) {
      this.drawLane(tr, t1);
    }
    this.drawSceneBounds(t1);
    // end of media
    if (dur) { const xe = this.X(dur); if (xe < W) { ctx.fillStyle = 'rgba(0,0,0,.3)'; ctx.fillRect(xe, RULER_H, W - xe, TOTAL_H); } }
    this.drawRange();
    // playhead
    const px = this.X(state.time);
    if (px >= LABEL_W - 6 && px <= W + 6) {
      ctx.strokeStyle = C.head; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(px, RULER_H - 6); ctx.lineTo(px, TOTAL_H - OV_H - 3); ctx.stroke();
      ctx.fillStyle = C.head; ctx.beginPath(); ctx.moveTo(px - 5, RULER_H - 12); ctx.lineTo(px + 5, RULER_H - 12); ctx.lineTo(px, RULER_H - 5); ctx.fill();
    }
    this.drawOverview(dur);
    ctx.restore();
    // labels column (above clip)
    ctx.fillStyle = C.bg; ctx.fillRect(0, 0, LABEL_W, TOTAL_H);
    ctx.font = '11px ui-sans-serif, system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    for (const tr of TRACKS) { ctx.fillStyle = tr.id === 'shots' ? '#c5cedc' : C.text; ctx.fillText(tr.label, 12, tr.y + tr.h / 2 + 0.5); ctx.fillStyle = tr.color; ctx.fillRect(2, tr.y + 3, 3, tr.h - 6); }
    ctx.fillStyle = C.grid; ctx.fillRect(LABEL_W - 1, 0, 1, TOTAL_H);
    if (state.pending.size) this.requestDraw();
  }
  drawRuler(t1, dur) {
    const { ctx, W } = this;
    ctx.fillStyle = '#191d24'; ctx.fillRect(LABEL_W, 0, W - LABEL_W, RULER_H);
    let step = STEPS[STEPS.length - 1];
    for (const s of STEPS) if (s[0] * this.pps >= 80) { step = s; break; }
    const [major, div] = step, minor = major / div;
    const fd = frameDur();
    ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left'; ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
    if (this.pps * fd >= 6) { // frame ticks
      ctx.strokeStyle = '#2b323c'; ctx.beginPath();
      for (let n = Math.floor(this.t0 / fd); n * fd <= t1; n++) { const x = Math.round(this.X(n * fd)) + 0.5; ctx.moveTo(x, RULER_H - 4); ctx.lineTo(x, RULER_H); }
      ctx.stroke();
    }
    ctx.strokeStyle = '#3b4552'; ctx.beginPath();
    for (let i = Math.floor(this.t0 / minor); i * minor <= t1; i++) {
      const t = i * minor; if (t < 0) continue;
      const x = Math.round(this.X(t)) + 0.5, isMajor = i % div === 0;
      ctx.moveTo(x, RULER_H - (isMajor ? 10 : 5)); ctx.lineTo(x, RULER_H);
    }
    ctx.stroke();
    ctx.fillStyle = C.dim;
    ctx.strokeStyle = C.grid;
    for (let i = Math.floor(this.t0 / major); i * major <= t1; i++) {
      const t = i * major; if (t < 0) continue;
      const x = Math.round(this.X(t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, RULER_H); ctx.lineTo(x, TOTAL_H - OV_H - 3); ctx.stroke();
      ctx.fillText(this.label(t, major), x + 3, 10);
    }
  }
  label(t, step) {
    const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
    const ss = step < 1 ? s.toFixed(step < 0.1 ? 2 : 1).padStart(step < 0.1 ? 5 : 4, '0') : String(Math.floor(s)).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
  }
  drawShots(t1) {
    const { ctx, W } = this;
    const a = state.shots; if (!a.length) {
      ctx.fillStyle = 'rgba(173,183,199,.6)'; ctx.font = '11px ui-sans-serif, system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(state.slug ? 'No shots yet. Run detection from the Overview page.' : 'Open a project to see its timeline', LABEL_W + (W - LABEL_W) / 2, SHOTS.y + SHOTS.h / 2);
      return;
    }
    let i0 = Math.max(0, shotIndexAt(this.t0));
    const d = this.drag; const dragPos = d ? shotPos(d.id) : -2;
    const { y: ty, h } = SHOTS;
    ctx.font = '10px ui-sans-serif, system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    const tm = performance.now();
    for (let i = i0; i < a.length; i++) {
      const s = a[i]; if (s.start > t1) break;
      let st = s.start, en = s.end;
      if (d) { if (i === dragPos) st = d.cur; else if (i === dragPos - 1) en = d.cur; }
      const x0 = this.X(st), x1 = this.X(en), w = x1 - x0;
      if (x1 < LABEL_W) continue;
      const isSel = s.id === state.selected, isMulti = state.multi.has(s.id);
      ctx.fillStyle = isSel ? C.sel : isMulti ? C.multi : C.auto;
      const bw = Math.max(1, w - (w > 4 ? 1.5 : 0));
      if (w > 8) { ctx.beginPath(); ctx.roundRect(x0, ty, bw, h, 2); ctx.fill(); } else ctx.fillRect(x0, ty, bw, h);
      if (w > 10) {
        if (s.review_status !== 'auto') { ctx.fillStyle = s.review_status === 'manual' ? C.manual : C.reviewed; ctx.fillRect(x0 + 1, ty + h - 3, Math.max(1, bw - 2), 3); }
        const vx = Math.max(x0, LABEL_W), vw = x1 - vx; // sticky label while the block is partly scrolled out
        let tx = vx + 5;
        if (vw >= 70) {
          const im = this.thumb(s);
          if (im) { const th = h - 8, tw = Math.min(th * (im.naturalWidth / im.naturalHeight), vw - 28); ctx.drawImage(im, vx + 3, ty + 3, tw, th); tx = vx + tw + 8; }
        }
        if (x1 - tx >= 14) { ctx.fillStyle = '#d9e5f4'; ctx.fillText(String(s.index), tx, ty + (h - 3) / 2 + 0.5); }
      }
      if (isSel) { ctx.strokeStyle = '#a9cdf6'; ctx.lineWidth = 1; ctx.strokeRect(x0 + 0.5, ty + 0.5, Math.max(1, bw - 1), h - 1); }
      const pend = state.pending.get(s.id);
      if (pend) { ctx.fillStyle = pend === 'error' ? 'rgba(239,103,103,.45)' : `rgba(244,139,121,${0.18 + 0.15 * Math.sin(tm / 160)})`; ctx.fillRect(x0, ty, bw, h); }
    }
    // boundary handles (hover / drag)
    const hb = d ? { id: d.id, x: this.X(d.cur) } : this.hover?.boundary ? { id: this.hover.boundary.id, x: this.X(this.hover.boundary.start) } : null;
    if (hb) {
      ctx.strokeStyle = d ? C.head : '#fff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(hb.x, ty - 3); ctx.lineTo(hb.x, ty + h + 3); ctx.stroke();
      if (d) { const label = tc(d.cur); ctx.font = '10px ui-monospace, monospace'; const tw = ctx.measureText(label).width + 10; ctx.fillStyle = '#10151e'; ctx.fillRect(clamp(hb.x - tw / 2, LABEL_W, W - tw), ty - 17, tw, 14); ctx.fillStyle = '#fff'; ctx.textAlign = 'left'; ctx.fillText(label, clamp(hb.x - tw / 2, LABEL_W, W - tw) + 5, ty - 10); }
    }
  }
  drawRange() {
    const r = state.range; if (!r) return;
    const { ctx } = this;
    const x0 = this.X(r.from), x1 = this.X(r.to);
    ctx.fillStyle = 'rgba(104,161,229,.2)'; ctx.fillRect(x0, 0, x1 - x0, TOTAL_H - OV_H - 3);
    ctx.fillStyle = '#76b0f2'; ctx.fillRect(x0 - 1, 0, 2, TOTAL_H - OV_H - 3); ctx.fillRect(x1 - 1, 0, 2, TOTAL_H - OV_H - 3);
  }
  drawOverview(dur) {
    const { ctx, W } = this;
    const y0 = TOTAL_H - OV_H - 2, w = W - LABEL_W;
    ctx.fillStyle = '#171b21'; ctx.fillRect(LABEL_W, y0, w, OV_H);
    if (!dur || this.vis >= dur - 1e-6) return;
    this.ov = { x: LABEL_W + (this.t0 / dur) * w, w: Math.max(14, (this.vis / dur) * w), y0 };
    ctx.fillStyle = '#4b5b73'; ctx.beginPath(); ctx.roundRect(this.ov.x, y0 + 1, this.ov.w, OV_H - 2, 3); ctx.fill();
    ctx.fillStyle = C.head; ctx.fillRect(LABEL_W + (state.time / dur) * w - 0.5, y0, 1.5, OV_H);
  }

  // ---------- hit testing & interaction
  pos(e) { const r = this.cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  hit(x, y) {
    if (x < LABEL_W) return { zone: 'label' };
    if (y >= TOTAL_H - OV_H - 3 && duration() > this.vis + 1e-6) return { zone: 'overview' };
    if (y < RULER_H) return { zone: 'ruler' };
    const track = TRACKS.find((t) => y >= t.y - 1 && y <= t.y + t.h + 1) || null;
    const out = { zone: 'track', track, t: this.T(x) };
    if (track && ['scenes', 'locations', 'characters', 'dialogue', 'generated'].includes(track.id)) out.item = this.itemAt(track.id, out.t);
    if (track?.id === 'shots') {
      const i = shotIndexAt(out.t);
      if (i >= 0) {
        const s = state.shots[i]; out.shot = s;
        // nearest boundary (shot starts) within 5px, excluding the first shot
        const cand = [i, i + 1].map((k) => state.shots[k]).filter(Boolean);
        for (const c of cand) if (shotPos(c.id) > 0 && Math.abs(this.X(c.start) - x) <= 5) out.boundary = c;
      }
    }
    return out;
  }
  snap(t) { const f = fps(); return clamp(Math.round(t * f) / f, 0, Math.max(0, duration() - frameDur())); }
  seekX(x) { seek(this.snapFloor(this.T(x)), 'tl'); }
  snapFloor(t) { const f = fps(); return clamp(Math.floor(t * f + 1e-6) / f, 0, Math.max(0, duration() - frameDur())); }
  down(e) {
    this.menu.hidden = true;
    const { x, y } = this.pos(e);
    if (e.button === 1) { e.preventDefault(); this.mode = 'pan'; this.panStart = { x, t0: this.t0 }; this.cv.setPointerCapture(e.pointerId); return; }
    if (e.button !== 0) return;
    this.cv.focus({ preventScroll: true });
    const h = this.hit(x, y);
    if (h.zone === 'label') return;
    this.cv.setPointerCapture(e.pointerId);
    if (h.zone === 'overview') { this.mode = 'ov'; const dur = duration(), w = this.W - LABEL_W; const on = this.ov && x >= this.ov.x && x <= this.ov.x + this.ov.w; this.ovGrab = on ? x - this.ov.x : this.ov.w / 2; this.ovMove(x); return; }
    if (h.zone === 'ruler') { this.mode = 'scrub'; this.seekX(x); return; }
    if (h.boundary) { this.mode = 'boundary'; this.drag = { id: h.boundary.id, orig: h.boundary.start, cur: h.boundary.start }; this.draw(); return; }
    this.mode = 'press'; this.press = { x, y, t: this.T(x), h, mod: e.ctrlKey || e.metaKey, shift: e.shiftKey };
  }
  ovMove(x) { const dur = duration(), w = this.W - LABEL_W; this.t0 = ((x - this.ovGrab - LABEL_W) / w) * dur; this.clampView(); this.requestDraw(); }
  move(e) {
    const { x, y } = this.pos(e);
    switch (this.mode) {
      case 'scrub': return this.seekX(clamp(x, LABEL_W, this.W));
      case 'pan': this.t0 = this.panStart.t0 - (x - this.panStart.x) / this.pps; this.clampView(); return this.requestDraw();
      case 'ov': return this.ovMove(x);
      case 'boundary': {
        const i = shotPos(this.drag.id), s = state.shots[i], p = state.shots[i - 1], fd = frameDur();
        this.drag.cur = clamp(this.snap(this.T(x)), p.start + fd, s.end - fd);
        this.edgeScroll(x);
        return this.draw();
      }
      case 'press':
        if (Math.abs(x - this.press.x) > 4) { this.mode = 'range'; }
        else return;
      // fallthrough
      case 'range': {
        this.edgeScroll(x);
        setRange({ from: this.snap(this.press.t), to: this.snap(this.T(clamp(x, LABEL_W, this.W))) });
        return;
      }
      default: break;
    }
    // hover
    const h = this.hit(x, y);
    const prevB = this.hover?.boundary?.id;
    this.hover = h;
    this.cv.style.cursor = h.boundary ? 'col-resize' : h.zone === 'ruler' ? 'ew-resize' : h.zone === 'overview' ? 'grab' : h.zone === 'track' && (h.track?.id === 'shots' || h.item) ? 'pointer' : 'crosshair';
    if (h.shot) {
      const s = h.shot;
      this.tip.hidden = false;
      this.tip.innerHTML = h.boundary ? `Drag to move cut · ${tc(h.boundary.start)}` : `<b>Shot ${pad4(s.index)}</b> · ${tc(s.start)} · ${s.duration.toFixed(2)}s · ${s.review_status}${s.transition_in && s.transition_in !== 'hard_cut' ? ' · in: ' + esc(s.transition_in) : ''}`;
      this.tip.style.left = `${clamp(x + 12, 0, this.W - 220)}px`; this.tip.style.top = `${y + 18}px`;
    } else if (h.item) {
      const it = h.item; this.tip.hidden = false;
      const extra = h.track.id === 'scenes' ? ` · ${it.scene.shot_count} shots${it.scene.location ? ' · ' + esc(it.scene.location.name) : ''}` : h.track.id === 'dialogue' ? ` · ${esc(it.line.character_name || (it.line.speaker_label !== 'unknown' ? it.line.speaker_label : 'unknown speaker'))}${it.line.edited ? ' · edited' : ''}` : h.track.id === 'locations' ? ` · ${it.shots} shot${it.shots > 1 ? 's' : ''}` : h.track.id === 'generated' ? ' · click to select the shot' : '';
      this.tip.innerHTML = `<b>${esc(it.label.slice(0, 80))}</b> · ${tc(it.start, false)}–${tc(it.end, false)}${extra}`;
      this.tip.style.left = `${clamp(x + 12, 0, this.W - 260)}px`; this.tip.style.top = `${y + 18}px`;
    } else if (h.zone === 'track') { this.tip.hidden = false; this.tip.textContent = tc(h.t); this.tip.style.left = `${clamp(x + 12, 0, this.W - 120)}px`; this.tip.style.top = `${y + 18}px`; }
    else this.tip.hidden = true;
    if (prevB !== h.boundary?.id || h.item) this.requestDraw();
  }
  edgeScroll(x) { if (x > this.W - 20) this.pan(this.vis * 0.02); else if (x < LABEL_W + 20) this.pan(-this.vis * 0.02); }
  async up(e, cancelled) {
    const mode = this.mode; this.mode = null;
    try { this.cv.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
    if (mode === 'boundary') {
      const d = this.drag; this.drag = null;
      const s = state.byId.get(d.id);
      if (!cancelled && s && Math.abs(d.cur - d.orig) >= frameDur() * 0.5) { await moveBoundary(d.id, d.cur); }
      this.draw();
    } else if (mode === 'press' && !cancelled) {
      const p = this.press;
      if (p.h.shot && p.mod) selectShot(p.h.shot.id, { mode: 'toggle', origin: 'tl' });
      else if (p.h.shot && p.shift && state.selected) selectShot(p.h.shot.id, { mode: 'range', origin: 'tl' });
      else if (p.h.item) this.clickItem(p.h.track.id, p.h.item);
      else seek(this.snapFloor(p.t), 'tl');
    }
  }
  clickItem(track, it) {
    if (track === 'generated') { selectShot(it.shotId, { origin: 'tl' }); seek(this.snapFloor(it.start + 1e-3), 'tl'); return; }
    seek(this.snapFloor(it.start + 1e-3), 'tl');
    if (track === 'scenes') setFocusScene(it.id);
  }
  wheel(e) {
    e.preventDefault();
    const { x } = this.pos(e);
    if (e.ctrlKey || e.metaKey || e.altKey) this.zoomAt(clamp(x, LABEL_W, this.W), Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0045)));
    else { const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY; this.pan((d * (e.deltaMode === 1 ? 20 : 1)) / this.pps); }
  }
  dbl(e) {
    const { x, y } = this.pos(e); const h = this.hit(x, y);
    if (h.zone === 'track' && h.track?.id === 'shots' && h.shot && !h.boundary) insertBoundaryAt(this.snap(h.t));
  }
  cmd(c) {
    const cx = clamp(this.X(state.time), LABEL_W, this.W);
    if (c === 'zoomIn') this.zoomAt(cx, 1.6);
    else if (c === 'zoomOut') this.zoomAt(cx, 1 / 1.6);
    else if (c === 'fit') this.fit();
    else if (c === 'follow') { prefs.set('tlFollow', !prefs.get('tlFollow')); this.paintBar(); }
  }

  // ---------- toolbar + context menu
  bar(e) {
    const b = e.target.closest('button'); if (!b) return;
    const c = b.dataset.c, sel = selectedShot();
    if (['zoomIn', 'zoomOut', 'fit', 'follow'].includes(c)) this.cmd(c);
    else if (c === 'insert') insertBoundaryAt();
    else if (c === 'split') splitAtPlayhead();
    else if (c === 'merge') sel && mergeShot(sel.id, 'next');
    else if (c === 'remove') sel && removeBoundaryOf(sel.id);
    else if (c === 'redetect') openRedetect(state.range);
    else if (c === 'clear') setRange(null);
  }
  paintBar() {
    const f = this.querySelector('.tl-follow'); f.classList.toggle('on', !!prefs.get('tlFollow')); f.setAttribute('aria-pressed', !!prefs.get('tlFollow'));
    const ri = this.querySelector('.range-info'), r = state.range;
    ri.hidden = !r;
    if (r) ri.innerHTML = `Range <b class="mono">${tc(r.from)}</b> – <b class="mono">${tc(r.to)}</b> (${(r.to - r.from).toFixed(2)}s) <button class="btn btn-sm btn-primary" data-c="redetect" ${state.job.running ? 'disabled' : ''} title="Re-detect shots inside this range (D)">Re-detect range…</button> <button class="btn btn-icon btn-sm" data-c="clear" aria-label="Clear range" title="Clear range (Esc)">${icon('close', 10)}</button>`;
  }
  paintTime() { this.querySelector('.tl-time').textContent = tc(state.time); }
  ctxmenu(e) {
    e.preventDefault();
    const { x, y } = this.pos(e); const h = this.hit(x, y);
    if (h.zone !== 'track' || !h.shot) return;
    const s = h.shot; seek(this.snapFloor(h.t), 'tl'); selectShot(s.id, { mode: 'single', seekTo: false, origin: 'tl' });
    this.ctxShot = s; this.ctxT = this.snap(h.t);
    const i = shotPos(s.id), items = [
      ['split', `Split here (${tc(this.ctxT)})`], ['merge-prev', 'Merge with previous', i <= 0], ['merge-next', 'Merge with next', i >= state.shots.length - 1],
      ['remove', 'Remove start boundary', i <= 0], ['sep'], ['reextract', 'Re-extract frames'], ['reviewed', 'Mark reviewed'],
      ['range-shot', 'Select this shot as range'], ['redetect', 'Re-detect range…', !state.range],
    ];
    this.menu.innerHTML = items.map(([id, label, dis]) => (id === 'sep' ? '<hr>' : `<button role="menuitem" data-m="${id}" ${dis ? 'disabled' : ''}>${esc(label)}</button>`)).join('');
    const wr = this.wrap.getBoundingClientRect();
    this.menu.hidden = false;
    this.menu.style.left = `${clamp(e.clientX - wr.left, 0, this.W - 190)}px`;
    this.menu.style.top = `${clamp(e.clientY - wr.top, 0, 40)}px`;
    this.menu.querySelector('button:not([disabled])')?.focus();
  }
  menuClick(e) {
    const b = e.target.closest('button[data-m]'); if (!b) return;
    this.menu.hidden = true;
    const s = this.ctxShot, m = b.dataset.m;
    if (m === 'split') splitAtPlayhead(this.ctxT);
    else if (m === 'merge-prev') mergeShot(s.id, 'prev');
    else if (m === 'merge-next') mergeShot(s.id, 'next');
    else if (m === 'remove') removeBoundaryOf(s.id);
    else if (m === 'reextract') reExtract(state.multi.size > 1 ? state.multi : [s.id]);
    else if (m === 'reviewed') setReview(state.multi.size ? state.multi : [s.id], 'reviewed');
    else if (m === 'range-shot') setRange({ from: s.start, to: s.end });
    else if (m === 'redetect') openRedetect(state.range);
  }
}
customElements.define('vs-timeline', VsTimeline);
