import { VsElement } from '../util/element.js';
import { esc, icon, clamp, debounce } from '../util/dom.js';
import { state, prefs, selectShot, setMulti, thumbUrl } from '../store.js';
import { tc, dur, pad4 } from '../util/time.js';
import { setReview } from '../actions.js';
import { transLabel } from './vs-inspector.js';
import { sem, analysisOf, sceneOfShot } from '../sem.js';
import { ENUMS, human } from '../util/fmt.js';

const SORTS = [['index', 'Shot #'], ['scene', 'Scene'], ['loc', 'Location'], ['framing', 'Framing'], ['movement', 'Camera movement'], ['tod', 'Time of day'], ['astatus', 'Analysis status'], ['start', 'Start'], ['duration', 'Duration'], ['detection_score', 'Detection score'], ['review_status', 'Review status'], ['transition_in', 'Transition in'], ['transition_out', 'Transition out'], ['frames', 'Frames'], ['id', 'ID'], ['notes', 'Notes']];
const astatus = (a) => (!a.exists ? 'none' : a.status === 'error' ? 'error' : a.needs_review ? 'review' : a.user_edited ? 'edited' : 'analyzed');
const ASTAT = { none: 'not analyzed', error: 'failed', review: 'review', edited: 'edited', analyzed: 'analyzed' };
const val = (s, f) => {
  if (f === 'frames') return (s.frames || []).length;
  if (f === 'scene') return sceneOfShot(s.id)?.start ?? 1e9;
  if (['loc', 'framing', 'movement', 'tod'].includes(f)) return analysisOf(s.id)[f] ?? '\uffff';
  if (f === 'astatus') return astatus(analysisOf(s.id));
  return s[f] ?? '';
};
const LIST_H = 46, GAP = 8;

/** Shot browser: filter/sort, grid & list, virtualised rendering, multi-select, bulk review. */
class VsShots extends VsElement {
  init() {
    this.f = { q: '', review: '', trans: '', minDur: '', maxDur: '', minScore: '', frames: '', loc: '', chr: '', framing: '', movement: '', light: '', tod: '', astatus: '', scene: '' };
    this.nodes = new Map(); this.rows = []; this.cols = 1; this.rowH = LIST_H;
    this.innerHTML = `
      <div class="shots-bar" role="search">
        <input type="search" class="f-q" placeholder="Search id, notes, tags, #" aria-label="Search shots">
        <select class="f-review" aria-label="Filter by review status"><option value="">Any review</option><option>auto</option><option>reviewed</option><option>manual</option></select>
        <select class="f-trans" aria-label="Filter by transition"><option value="">Any transition</option><option value="hard_cut">Hard cut</option><option value="fade_in">Fade in</option><option value="fade_out">Fade out</option><option value="dissolve">Dissolve</option><option value="manual">Manual</option></select>
        <label class="inl">Dur <input type="number" class="f-minDur" min="0" step="0.1" placeholder="min" aria-label="Minimum duration (s)"> – <input type="number" class="f-maxDur" min="0" step="0.1" placeholder="max" aria-label="Maximum duration (s)"></label>
        <label class="inl">Score ≥ <input type="number" class="f-minScore" min="0" max="1" step="0.05" placeholder="0–1" aria-label="Minimum detection score"></label>
        <select class="f-frames" aria-label="Filter by frames"><option value="">Frames: any</option><option value="yes">With frames</option><option value="no">Without frames</option></select>
        <span class="grow"></span>
        <select class="f-sort" aria-label="Sort by">${SORTS.map(([k, l]) => `<option value="${k}">Sort: ${l}</option>`).join('')}</select>
        <button class="btn btn-icon f-dir" aria-label="Toggle sort direction" title="Toggle sort direction"></button>
        <button class="btn btn-sm f-reset" title="Clear all filters">Reset</button>
        <div class="seg seg-sm" role="group" aria-label="View mode"><button class="v-grid" aria-label="Grid view" title="Grid">${icon('grid')}</button><button class="v-list" aria-label="List view" title="List">${icon('list')}</button></div>
      </div>
      <div class="shots-bar shots-bar2" role="search" aria-label="Analysis filters">
        <select class="f-scene" aria-label="Filter by scene"></select><select class="f-loc" aria-label="Filter by location"></select><select class="f-chr" aria-label="Filter by character"></select>
        <select class="f-framing" aria-label="Filter by framing"></select><select class="f-movement" aria-label="Filter by camera movement"></select><select class="f-light" aria-label="Filter by lighting"></select><select class="f-tod" aria-label="Filter by time of day"></select>
        <select class="f-astatus" aria-label="Filter by analysis status"><option value="">Analysis: any</option><option value="analyzed">Analyzed</option><option value="none">Not analyzed</option><option value="review">Needs review</option><option value="edited">Edited by me</option><option value="error">Failed</option></select>
        <span class="grow"></span><span class="seg seg-sm" role="group" aria-label="List columns"><button class="c-basic" title="Detection columns">Detect cols</button><button class="c-an" title="Analysis columns">Analysis cols</button></span>
        <span class="an-hint dim small"></span>
      </div>
      <div class="shots-bulk" hidden></div>
      <div class="list-head" hidden></div>
      <div class="shots-scroll" tabindex="0" role="listbox" aria-multiselectable="true" aria-label="Shots"><div class="shots-spacer"></div></div>
      <div class="shots-foot dim" aria-live="polite"></div>`;
    this.sc = this.querySelector('.shots-scroll'); this.spacer = this.querySelector('.shots-spacer');
    this.q('.f-sort').value = prefs.get('sort');
    this.fillAnalysisFilters();
    this.listen(this, 'input', debounce((e) => { if (e.target.matches('.shots-bar input')) this.readFilters(); }, 120));
    this.listen(this, 'change', (e) => {
      if (e.target.matches('.shots-bar select:not(.f-sort),.shots-bar input')) this.readFilters();
      if (e.target.matches('.f-sort')) { prefs.set('sort', e.target.value); this.update(); }
    });
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'dblclick', (e) => { const c = e.target.closest('[data-id]'); if (c && this.contains(c)) { selectShot(c.dataset.id, { origin: 'browser' }); this.dispatchEvent(new CustomEvent('open-player', { bubbles: true })); } });
    this.listen(this.sc, 'scroll', () => this.requestRender());
    this.listen(this.sc, 'keydown', (e) => this.key(e));
    this.ro = new ResizeObserver(() => { if (!this.hidden) this.requestRender(true); }); this.ro.observe(this.sc);
    this.sub('shots', () => this.update());
    ['sem:analysis', 'sem:scenes'].forEach((t) => this.sub(t, () => { this.fillAnalysisFilters(); this.update(); }));
    this.sub('selection', () => { this.paintSel(); this.paintBulk(); this.scrollToSel(); });
    this.sub('project', (e) => { if (['loaded', 'closed'].includes(e.kind)) this.update(); });
    this.sub('ui', () => this.activate());
    this.update();
  }
  cleanup() { this.ro?.disconnect(); }
  q(s) { return this.querySelector(s); }
  activate() { if (!this.hidden) { this.requestRender(true); this.scrollToSel(); } }

  readFilters() {
    const g = (s) => this.q(s).value;
    this.f = { q: g('.f-q').trim().toLowerCase(), review: g('.f-review'), trans: g('.f-trans'), minDur: g('.f-minDur'), maxDur: g('.f-maxDur'), minScore: g('.f-minScore'), frames: g('.f-frames'), loc: g('.f-loc'), chr: g('.f-chr'), framing: g('.f-framing'), movement: g('.f-movement'), light: g('.f-light'), tod: g('.f-tod'), astatus: g('.f-astatus'), scene: g('.f-scene') };
    this.update();
  }
  resetFilters() {
    ['.f-q', '.f-review', '.f-trans', '.f-minDur', '.f-maxDur', '.f-minScore', '.f-frames', '.f-loc', '.f-chr', '.f-framing', '.f-movement', '.f-light', '.f-tod', '.f-astatus', '.f-scene'].forEach((s) => { this.q(s).value = ''; });
    this.readFilters();
  }
  /** Analysis filter options come from the real analyses/scenes (nothing is offered that no shot has). */
  fillAnalysisFilters() {
    const an = [...sem.an.values()].filter((a) => a.exists);
    const uniq = (f) => [...new Set(an.map(f).flat().filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b)));
    const set = (sel, first, opts) => { const el = this.q(sel), cur = el.value; el.innerHTML = `<option value="">${first}</option>${opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}`; el.value = [...el.options].some((o) => o.value === cur) ? cur : ''; };
    set('.f-scene', 'Scene: any', [['unassigned', 'Unassigned'], ...sem.scenes.map((sc) => [sc.id, sc.name || sc.id])]);
    set('.f-loc', 'Location: any', uniq((a) => a.loc).map((x) => [x, x]));
    set('.f-chr', 'Character: any', uniq((a) => a.chars.map((c) => c.label)).map((x) => [x, x]));
    const en = (list, f) => { const present = new Set(an.map((a) => a[f]).filter(Boolean)); return [...list.filter((x) => present.has(x)), ...[...present].filter((x) => !list.includes(x))].map((x) => [x, human(x)]); };
    set('.f-framing', 'Framing: any', en(ENUMS.framing, 'framing')); set('.f-movement', 'Movement: any', en(ENUMS.movement, 'movement'));
    set('.f-light', 'Lighting: any', en(ENUMS.light_type, 'light')); set('.f-tod', 'Time of day: any', en(ENUMS.tod, 'tod'));
    this.q('.an-hint').textContent = sem.anLoaded && !an.length ? 'No shot has been analyzed yet: analysis filters will fill in after you run Analyze.' : '';
    this.q('.c-basic').classList.toggle('on', prefs.get('listCols') !== 'analysis'); this.q('.c-an').classList.toggle('on', prefs.get('listCols') === 'analysis');
    this.readFiltersQuiet();
  }
  readFiltersQuiet() { const g = (s) => this.q(s).value; Object.assign(this.f, { loc: g('.f-loc'), chr: g('.f-chr'), framing: g('.f-framing'), movement: g('.f-movement'), light: g('.f-light'), tod: g('.f-tod'), scene: g('.f-scene') }); }
  filtered() {
    const f = this.f;
    const minD = f.minDur === '' ? null : Number(f.minDur), maxD = f.maxDur === '' ? null : Number(f.maxDur), minS = f.minScore === '' ? null : Number(f.minScore);
    return state.shots.filter((s) => {
      if (f.review && s.review_status !== f.review) return false;
      if (f.trans && s.transition_in !== f.trans && s.transition_out !== f.trans) return false;
      if (minD != null && s.duration < minD) return false;
      if (maxD != null && s.duration > maxD) return false;
      if (minS != null && (s.detection_score ?? 0) < minS) return false;
      if (f.frames === 'yes' && !(s.frames || []).length) return false;
      if (f.frames === 'no' && (s.frames || []).length) return false;
      if (f.loc || f.chr || f.framing || f.movement || f.light || f.tod || f.astatus) {
        const a = analysisOf(s.id);
        if (f.astatus && astatus(a) !== f.astatus) return false;
        if (f.loc && a.loc !== f.loc) return false;
        if (f.chr && !(a.chars || []).some((c) => c.label === f.chr)) return false;
        if (f.framing && a.framing !== f.framing) return false;
        if (f.movement && a.movement !== f.movement) return false;
        if (f.light && a.light !== f.light) return false;
        if (f.tod && a.tod !== f.tod) return false;
      }
      if (f.scene) { const sc = sceneOfShot(s.id); if (f.scene === 'unassigned' ? sc : sc?.id !== f.scene) return false; }
      if (f.q) {
        const an = analysisOf(s.id);
        const hay = `${an.loc || ''} ${(an.chars || []).map((c) => c.label).join(' ')} ${an.desc || ''} ${s.id} ${s.index} ${pad4(s.index)} ${s.notes || ''} ${(s.tags || []).join(' ')} ${s.start_timecode} ${transLabel(s.transition_in)} ${transLabel(s.transition_out)} ${s.review_status}`.toLowerCase();
        if (!f.q.split(/\s+/).every((w) => hay.includes(w))) return false;
      }
      return true;
    });
  }
  update() {
    const field = prefs.get('sort'), dir = prefs.get('sortDir');
    const rows = this.filtered();
    if (field !== 'index' || dir !== 1) rows.sort((a, b) => { const x = val(a, field), y = val(b, field); return (x < y ? -1 : x > y ? 1 : a.index - b.index) * dir; });
    this.rows = rows;
    const view = prefs.get('shotsView');
    this.q('.v-grid').classList.toggle('on', view === 'grid'); this.q('.v-list').classList.toggle('on', view === 'list');
    this.q('.f-dir').textContent = dir === 1 ? '↑' : '↓';
    this.q('.f-sort').value = field;
    this.q('.shots-foot').textContent = state.slug ? `Showing ${rows.length} of ${state.shots.length} shots${state.multi.size > 1 ? ` · ${state.multi.size} selected` : ''}` : '';
    const head = this.q('.list-head'); head.hidden = view !== 'list';
    const anCols = prefs.get('listCols') === 'analysis';
    head.classList.toggle('an', anCols);
    const cols = anCols ? [['index', '#'], ['duration', 'Dur'], ['scene', 'Scene'], ['loc', 'Location'], ['chars', 'Characters'], ['framing', 'Framing'], ['movement', 'Move'], ['tod', 'Time'], ['astatus', 'Analysis']] : [['index', '#'], ['start', 'Start'], ['duration', 'Duration'], ['transition_in', 'Transition'], ['review_status', 'Review'], ['frames', 'Frames'], ['detection_score', 'Score']];
    if (view === 'list') head.innerHTML = `<span class="c-chk"></span><span class="c-th"></span>${cols.map(([k, l]) => (k === 'chars' ? `<span class="c-chars">${l}</span>` : `<button class="c-${k}" data-sort="${k}" aria-label="Sort by ${l}">${l}${field === k ? (dir === 1 ? ' ↑' : ' ↓') : ''}</button>`)).join('')}${anCols ? '' : '<span class="c-an">Analysis</span>'}`;
    this.nodes.forEach((n) => n.remove()); this.nodes.clear();
    this.paintBulk();
    this.requestRender(true);
  }
  requestRender(force) { if (force) this.force = true; if (this.rq) return; this.rq = requestAnimationFrame(() => { this.rq = 0; this.render(); }); }

  layout() {
    const W = this.sc.clientWidth - 2;
    if (prefs.get('shotsView') === 'list') { this.cols = 1; this.cellW = W; this.rowH = LIST_H; this.cellH = LIST_H - 2; return; }
    const min = 168;
    this.cols = Math.max(1, Math.floor((W - GAP + GAP) / (min + GAP)));
    this.cellW = Math.floor((W - GAP * (this.cols + 1)) / this.cols);
    this.cellH = Math.round(this.cellW * 0.75) + 40 + (sem.an.size ? 34 : 0);
    this.rowH = this.cellH + GAP;
  }
  render() {
    if (this.hidden || !this.isConnected) return;
    if (this.force) { this.nodes.forEach((n) => n.remove()); this.nodes.clear(); this.force = false; }
    this.layout();
    const view = prefs.get('shotsView'), n = this.rows.length;
    const totalRows = Math.ceil(n / this.cols);
    this.spacer.style.height = `${totalRows * this.rowH + GAP}px`;
    if (!n) { this.spacer.innerHTML = `<div class="empty-inline">${state.slug ? (state.shots.length ? 'No shots match the current filters.' : 'No shots yet. Run detection from the Overview page.') : ''}</div>`; return; }
    this.spacer.querySelector('.empty-inline')?.remove();
    const top = this.sc.scrollTop, vh = this.sc.clientHeight;
    const r0 = Math.max(0, Math.floor(top / this.rowH) - 2), r1 = Math.min(totalRows - 1, Math.ceil((top + vh) / this.rowH) + 2);
    const i0 = r0 * this.cols, i1 = Math.min(n - 1, (r1 + 1) * this.cols - 1);
    for (const [i, node] of this.nodes) if (i < i0 || i > i1) { node.remove(); this.nodes.delete(i); }
    const frag = document.createDocumentFragment();
    for (let i = i0; i <= i1; i++) {
      if (this.nodes.has(i)) continue;
      const s = this.rows[i];
      const el = document.createElement('div');
      el.className = view === 'list' ? (prefs.get('listCols') === 'analysis' ? 'row an' : 'row') : 'cell';
      el.setAttribute('role', 'option'); el.id = `sh-${s.id}`; el.dataset.id = s.id; el.dataset.i = i;
      const r = Math.floor(i / this.cols), c = i % this.cols;
      el.style.cssText = `top:${GAP + r * this.rowH}px;left:${view === 'list' ? 0 : GAP + c * (this.cellW + GAP)}px;width:${view === 'list' ? '100%' : this.cellW + 'px'};height:${this.cellH}px`;
      el.innerHTML = view === 'list' ? this.rowHtml(s) : this.cellHtml(s);
      this.nodes.set(i, el); frag.append(el);
    }
    this.spacer.append(frag);
    this.paintSel();
  }
  cellHtml(s) {
    const th = thumbUrl(s), fr = (s.frames || []).length;
    return `<div class="cell-thumb">${th ? `<img src="${esc(th)}" alt="" loading="lazy" decoding="async">` : '<span class="noimg">no frames</span>'}
      <span class="cell-n">${pad4(s.index)}</span><span class="st st-${s.review_status}" title="${s.review_status}">${s.review_status}</span><span class="cell-d">${s.duration.toFixed(2)}s</span></div>
      <div class="cell-meta"><span class="mono">${s.start_timecode || tc(s.start)}</span><span>${esc(transLabel(s.transition_in))}${fr ? '' : ' · no frames'}</span></div>${this.cellAn(s)}`;
  }
  cellAn(s) {
    if (!sem.an.size) return '';
    const a = analysisOf(s.id), sc = sceneOfShot(s.id);
    if (!a.exists) return `<div class="cell-an dim"><span class="unk">not analyzed</span>${sc ? ` · ${esc(sc.name || sc.id)}` : ''}</div>`;
    return `<div class="cell-an" title="${esc(a.desc || '')}"><div class="ca-1">${a.loc ? esc(a.loc) : '<span class="unk">location unknown</span>'}${sc ? ` <span class="dim">· ${esc(sc.name || sc.id)}</span>` : ''}</div><div class="ca-2 dim">${a.chars.length ? esc(a.chars.map((c) => c.label).join(', ')) : 'no characters'}</div>
      <div class="ca-3">${[a.framing, a.movement, a.tod].filter(Boolean).map((x) => `<span class="chip">${esc(human(x))}</span>`).join('')}${a.needs_review ? '<span class="chip chip-warn">review</span>' : a.user_edited ? '<span class="chip chip-warn">edited</span>' : ''}</div></div>`;
  }
  rowHtml(s) {
    const th = thumbUrl(s), fr = s.frames || [], red = fr.filter((f) => f.redundant).length, sc = s.detection_score ?? 0;
    if (prefs.get('listCols') === 'analysis') {
      const a = analysisOf(s.id), scn = sceneOfShot(s.id), st = astatus(a);
      return `<span class="c-chk"><input type="checkbox" tabindex="-1" aria-label="Select shot ${pad4(s.index)}"></span>
        <span class="c-th">${th ? `<img src="${esc(th)}" alt="" loading="lazy" decoding="async">` : '<span class="noimg"></span>'}</span>
        <span class="c-index"><i class="rv rv-${s.review_status}" title="review: ${s.review_status}"></i>${pad4(s.index)}</span><span class="c-duration">${s.duration.toFixed(2)}s</span>
        <span class="c-scene ellip" title="${esc(scn?.name || scn?.summary || '')}">${scn ? esc(scn.name || scn.id) : '<span class="unk">–</span>'}</span>
        <span class="c-loc ellip">${a.loc ? esc(a.loc) : '<span class="unk">–</span>'}</span>
        <span class="c-chars ellip" title="${esc((a.chars || []).map((c) => c.label).join(', '))}">${(a.chars || []).length ? esc(a.chars.map((c) => c.label).join(', ')) : '<span class="unk">–</span>'}</span>
        <span class="c-framing">${a.framing ? esc(human(a.framing)) : '<span class="unk">–</span>'}</span><span class="c-movement">${a.movement ? esc(human(a.movement)) : '<span class="unk">–</span>'}</span><span class="c-tod">${a.tod ? esc(human(a.tod)) : '<span class="unk">–</span>'}</span>
        <span class="c-astatus"><span class="chip chip-${st === 'analyzed' ? 'ok' : st === 'none' ? 'dim' : st === 'error' ? 'fail' : 'warn'}">${ASTAT[st]}</span></span>`;
    }
    return `<span class="c-chk"><input type="checkbox" tabindex="-1" aria-label="Select shot ${pad4(s.index)}"></span>
      <span class="c-th">${th ? `<img src="${esc(th)}" alt="" loading="lazy" decoding="async">` : '<span class="noimg"></span>'}</span>
      <span class="c-index">${pad4(s.index)}</span><span class="c-start mono">${s.start_timecode || tc(s.start)}</span><span class="c-duration">${dur(s.duration)}</span>
      <span class="c-transition_in">${esc(transLabel(s.transition_in))} → ${esc(transLabel(s.transition_out))}</span>
      <span class="c-review_status"><span class="badge badge-${s.review_status}">${s.review_status}</span></span>
      <span class="c-frames">${fr.length || '-'}${red ? ` <em title="${red} redundant frame(s)">(${red} dup)</em>` : ''}</span>
      <span class="c-detection_score"><span class="score"><i style="width:${Math.round(sc * 100)}%"></i></span> ${sc.toFixed(2)}</span><span class="c-an">${(() => { const st = astatus(analysisOf(s.id)); return `<span class="chip chip-${st === 'analyzed' ? 'ok' : st === 'none' ? 'dim' : st === 'error' ? 'fail' : 'warn'}">${ASTAT[st]}</span>`; })()}</span>`;
  }
  paintSel() {
    for (const node of this.nodes.values()) {
      const id = node.dataset.id, on = state.multi.has(id), cur = id === state.selected;
      node.classList.toggle('sel', on); node.classList.toggle('cur', cur);
      node.setAttribute('aria-selected', on);
      const cb = node.querySelector('input[type=checkbox]'); if (cb) cb.checked = on;
    }
    if (state.selected) this.sc.setAttribute('aria-activedescendant', `sh-${state.selected}`);
  }
  paintBulk() {
    const el = this.q('.shots-bulk'), n = state.multi.size;
    this.q('.shots-foot').textContent = state.slug ? `Showing ${this.rows.length} of ${state.shots.length} shots${n > 1 ? ` · ${n} selected` : ''}` : '';
    el.hidden = n < 2;
    if (n >= 2) el.innerHTML = `<b>${n} shots selected</b> <label>Set review status <select class="bulk-sel" aria-label="Bulk review status"><option>reviewed</option><option>auto</option><option>manual</option></select></label> <button class="btn btn-sm btn-primary bulk-apply">Apply to selection</button> <button class="btn btn-sm bulk-clear">Clear selection</button> <button class="btn btn-sm bulk-all">Select all filtered (${this.rows.length})</button>`;
  }
  scrollToSel() {
    if (this.hidden || !state.selected) return;
    const i = this.rows.findIndex((s) => s.id === state.selected); if (i < 0) return;
    this.layout();
    const r = Math.floor(i / this.cols), y0 = GAP + r * this.rowH, y1 = y0 + this.cellH;
    if (y0 < this.sc.scrollTop) this.sc.scrollTop = y0 - GAP; else if (y1 > this.sc.scrollTop + this.sc.clientHeight) this.sc.scrollTop = y1 - this.sc.clientHeight + GAP;
    this.requestRender();
  }
  click(e) {
    const t = e.target;
    const sortBtn = t.closest('[data-sort]');
    if (sortBtn) { const k = sortBtn.dataset.sort; if (prefs.get('sort') === k) prefs.set('sortDir', -prefs.get('sortDir')); else { prefs.set('sort', k); prefs.set('sortDir', 1); } return this.update(); }
    if (t.closest('.c-basic')) { prefs.set('listCols', 'basic'); prefs.set('shotsView', 'list'); this.fillAnalysisFilters(); return this.update(); }
    if (t.closest('.c-an') && t.closest('.seg')) { prefs.set('listCols', 'analysis'); prefs.set('shotsView', 'list'); this.fillAnalysisFilters(); return this.update(); }
    if (t.closest('.v-grid')) { prefs.set('shotsView', 'grid'); return this.update(); }
    if (t.closest('.v-list')) { prefs.set('shotsView', 'list'); return this.update(); }
    if (t.closest('.f-dir')) { prefs.set('sortDir', -prefs.get('sortDir')); return this.update(); }
    if (t.closest('.f-reset')) return this.resetFilters();
    if (t.closest('.bulk-apply')) return setReview(state.multi, this.q('.bulk-sel').value);
    if (t.closest('.bulk-clear')) return setMulti([state.selected]);
    if (t.closest('.bulk-all')) return setMulti(this.rows.map((s) => s.id));
    const c = t.closest('[data-id]');
    if (c && this.sc.contains(c)) {
      this.sc.focus({ preventScroll: true });
      const id = c.dataset.id;
      if (e.ctrlKey || e.metaKey || t.matches('input[type=checkbox]')) selectShot(id, { mode: 'toggle', origin: 'browser' });
      else if (e.shiftKey) selectShot(id, { mode: 'range', origin: 'browser' });
      else selectShot(id, { mode: 'single', origin: 'browser' });
    }
  }
  key(e) {
    const view = prefs.get('shotsView'), cols = view === 'list' ? 1 : this.cols;
    const cur = Math.max(0, this.rows.findIndex((s) => s.id === state.selected));
    let to = null;
    switch (e.key) {
      case 'ArrowDown': to = cur + cols; break; case 'ArrowUp': to = cur - cols; break;
      case 'ArrowRight': if (view === 'grid') to = cur + 1; break; case 'ArrowLeft': if (view === 'grid') to = cur - 1; break;
      case 'PageDown': to = cur + cols * Math.max(1, Math.floor(this.sc.clientHeight / this.rowH)); break;
      case 'PageUp': to = cur - cols * Math.max(1, Math.floor(this.sc.clientHeight / this.rowH)); break;
      case 'Home': to = 0; break; case 'End': to = this.rows.length - 1; break;
      case 'Enter': e.preventDefault(); e.stopPropagation(); this.dispatchEvent(new CustomEvent('open-player', { bubbles: true })); return;
      case ' ': e.preventDefault(); e.stopPropagation(); selectShot(state.selected, { mode: 'toggle', seekTo: false, origin: 'browser' }); return;
      case 'a': case 'A': if (e.ctrlKey || e.metaKey) { e.preventDefault(); setMulti(this.rows.map((s) => s.id)); } return;
      default: return;
    }
    if (to == null) return;
    e.preventDefault(); e.stopPropagation();
    const s = this.rows[clamp(to, 0, this.rows.length - 1)];
    if (s) selectShot(s.id, { mode: e.shiftKey ? 'range' : 'single', origin: 'browser' });
  }
}
customElements.define('vs-shots', VsShots);
