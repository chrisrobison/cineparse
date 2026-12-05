import { VsElement } from '../util/element.js';
import { esc, debounce } from '../util/dom.js';
import { api } from '../api.js';
import { state, prefs, toast, seek, selectShot, source } from '../store.js';
import { sem, loadDialogue, lineIndexAt, configured, assetOf } from '../sem.js';
import { runAi } from '../ai-run.js';
import { formDialog, confirmDialog } from '../ui.js';
import { tc, parseTc, dur } from '../util/time.js';

const EXPORTS = [['srt', 'SRT'], ['vtt', 'VTT'], ['json', 'Transcript JSON']];

/** Dialogue: transcript with timestamps, editing, speaker mapping, search, current-line follow, exports. */
class VsDialoguePage extends VsElement {
  init() {
    this.f = { q: '', speaker: '', kind: '', edited: false }; this.editing = null; this.curId = null; this.words = !!prefs.get('dlgWords');
    this.innerHTML = `<div class="dlgp">
      <div class="dlg-bar"><h1>Dialogue</h1><span class="dlg-info dim"></span><span class="grow"></span>
        <input type="search" class="d-q" placeholder="Search text" aria-label="Search dialogue">
        <select class="d-spk" aria-label="Filter by speaker"></select><select class="d-kind" aria-label="Filter by kind"><option value="">All kinds</option><option>speech</option><option>music</option><option>sfx</option></select>
        <label class="inl"><input type="checkbox" class="d-ed"> edited</label><label class="inl"><input type="checkbox" class="d-words"> words</label><label class="inl"><input type="checkbox" class="d-follow"> follow</label>
        <button class="btn btn-sm" data-a="add">Add line…</button>
        <button class="btn btn-primary btn-sm" data-a="transcribe">Transcribe</button>
        <span class="exp-links" aria-label="Export transcript"></span></div>
      <div class="dlg-body"><aside class="dlg-left"><div class="dlg-player"><vs-player></vs-player></div><section class="panel"><h2>Speakers</h2><div class="spk-body"></div></section></aside>
        <div class="dlg-list" role="list" aria-label="Transcript" tabindex="0"></div></div></div>`;
    this.listEl = this.querySelector('.dlg-list');
    this.querySelector('.d-follow').checked = prefs.get('dlgFollow') !== false;
    this.querySelector('.d-words').checked = this.words;
    ['sem:dialogue', 'sem:assets', 'sem:analysis'].forEach((t) => this.sub(t, () => { if (!this.editing) this.paint(); }));
    this.sub('time', () => this.mark());
    this.sub('job', () => this.paintBar());
    this.sub('project', () => this.paintBar());
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'input', debounce((e) => { if (e.target.matches('.d-q')) { this.f.q = e.target.value.trim().toLowerCase(); this.paintList(); } }, 120));
    this.listen(this, 'change', (e) => this.change(e));
    this.listen(this, 'keydown', (e) => this.key(e));
    this.listen(this, 'focusout', (e) => { if (e.target.matches('.dl-edit')) this.commitEdit(e.target, true); });
    this.paint();
  }
  get follow() { return this.querySelector('.d-follow').checked; }

  paint() { this.paintBar(); this.paintSpeakers(); this.paintList(); }
  paintBar() {
    const src = source(); const noAudio = state.sources.length && state.sources.every((s) => s.has_audio === false);
    const tr = this.querySelector('[data-a=transcribe]'); tr.disabled = state.job.running || !state.sources.length || noAudio; tr.title = noAudio ? 'The source has no audio track' : 'Transcribe the audio track (cost estimate shown first)';
    this.querySelector('.dlg-info').textContent = sem.linesLoaded ? `${sem.lines.length} lines` : 'Loading…';
    this.querySelector('.exp-links').innerHTML = EXPORTS.map(([f, l]) => `<a class="btn btn-sm" href="${esc(api.transcriptUrl(state.slug, f, state.sources.length > 1 ? state.sourceId : undefined))}" download="transcript.${f === 'json' ? 'json' : f}" ${sem.lines.length ? '' : 'aria-disabled="true" tabindex="-1" style="opacity:.45;pointer-events:none"'}>${l}</a>`).join('');
    void src;
  }
  paintSpeakers() {
    const el = this.querySelector('.spk-body'), sp = sem.speakers;
    const chars = sem.assets.filter((a) => a.type === 'character' && a.status !== 'rejected' && !a.merged_into);
    const sel = this.querySelector('.d-spk'); const cur = this.f.speaker;
    const labels = [...new Set(sem.lines.map((l) => l.speaker_label))];
    sel.innerHTML = `<option value="">All speakers</option>${labels.map((l) => `<option value="${esc(l)}" ${l === cur ? 'selected' : ''}>${esc(l)}</option>`).join('')}`;
    if (!sp.length) { el.innerHTML = '<p class="dim small">No speakers yet. Speaker labels exist only when the transcription provider returns them; otherwise every line is "unknown" (diarization is not performed here). You can still assign a speaker or character per line.</p>'; return; }
    el.innerHTML = `<table class="tbl spk-tbl"><thead><tr><th>Speaker</th><th class="r">Lines</th><th class="r">Time</th><th>Character</th></tr></thead><tbody>${sp.map((s) => `<tr data-src="${esc(s.source_id)}" data-label="${esc(s.label)}"><td><b>${esc(s.label)}</b> <button class="btn btn-sm btn-icon" data-a="spk-rename" aria-label="Rename speaker ${esc(s.label)}" title="Rename">✎</button></td><td class="r">${s.lines}</td><td class="r">${dur(s.seconds)}</td>
      <td><select class="spk-char" aria-label="Character for speaker ${esc(s.label)}"><option value="">– none –</option>${chars.map((c) => `<option value="${esc(c.id)}" ${s.character_id === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></td></tr>`).join('')}</tbody></table>
      <p class="dim small">Mapping a speaker to a character applies to all its lines (and future ones). ${chars.length ? '' : 'Confirm or create character assets first.'}</p>`;
  }
  filtered() {
    const f = this.f;
    return sem.lines.filter((l) => (!f.speaker || l.speaker_label === f.speaker) && (!f.kind || l.kind === f.kind) && (!f.edited || l.edited || l.origin === 'manual') && (!f.q || `${l.text} ${l.character_name || ''} ${l.speaker_label}`.toLowerCase().includes(f.q)));
  }
  lineHtml(l) {
    const chars = sem.assets.filter((a) => a.type === 'character' && a.status !== 'rejected' && !a.merged_into);
    const cur = l.character_id ? `char:${l.character_id}` : `label:${l.speaker_label}`;
    const labels = [...new Set(['unknown', ...sem.speakers.map((s) => s.label), l.speaker_label])];
    const spans = (l.shot_ids || []).length > 1;
    const who = l.character_name || (l.speaker_label !== 'unknown' ? l.speaker_label : null);
    const words = this.words && l.words?.length ? `<div class="dl-w">${l.words.map((w, i) => `<button class="w" data-a="seek" data-t="${w.start}" data-i="${i}" title="${tc(w.start)}–${tc(w.end)}">${esc(w.word)}</button>`).join(' ')}</div>` : '';
    return `<button class="dl-t mono" data-a="seek" data-t="${l.start}" title="Seek to ${tc(l.start)}">${tc(l.start, true).slice(3)}</button>
      <select class="dl-spk" data-a="spk" aria-label="Speaker for line ${esc(l.id)}"><optgroup label="Speaker label">${labels.map((x) => `<option value="label:${esc(x)}" ${cur === `label:${x}` ? 'selected' : ''}>${esc(x)}</option>`).join('')}</optgroup><optgroup label="Character">${chars.map((c) => `<option value="char:${esc(c.id)}" ${cur === `char:${c.id}` ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup></select>
      <div class="dl-x"><div class="dl-text" data-a="edit" tabindex="0" role="button" aria-label="Edit text of line ${esc(l.id)}" title="Click to edit">${who ? `<b class="dl-who">${esc(who)}:</b> ` : ''}${esc(l.text.trim()) || '<span class="unk">(empty)</span>'}</div>${words}
        <div class="dl-b">${l.kind !== 'speech' ? `<span class="chip">${esc(l.kind)}</span>` : ''}${l.edited ? '<span class="chip chip-warn" title="Edited by you: re-transcription keeps it">edited</span>' : ''}${l.origin === 'manual' ? '<span class="chip chip-warn" title="Added by hand">manual</span>' : ''}${spans ? `<span class="chip chip-cut" title="This line spans ${l.shot_ids.length} shots: ${esc(l.shot_ids.join(', '))}">spans ${l.shot_ids.length} shots</span>` : ''}${l.confidence != null ? `<span class="dim small" title="confidence from the provider's average log-probability">${Math.round(l.confidence * 100)}%</span>` : ''}</div></div>
      <span class="dl-act">${l.edited && l.machine_text ? `<button class="btn btn-sm btn-icon" data-a="revert" aria-label="Revert line to machine text" title="Revert to machine text">↶</button>` : ''}<button class="btn btn-sm btn-icon" data-a="del" aria-label="Delete line ${esc(l.id)}" title="Delete">×</button></span>`;
  }
  paintList() {
    const el = this.listEl;
    if (!sem.linesLoaded) { el.innerHTML = '<div class="skeleton" style="height:80px;margin:8px"></div>'; return; }
    if (!sem.lines.length) {
      const prov = configured('speech_transcription');
      el.innerHTML = `<div class="empty-card"><h3>No transcript yet</h3><p>${prov ? 'Run <b>Transcribe</b> to create timestamped dialogue from the audio track (a cost estimate is shown first).' : 'Transcription needs a speech-transcription provider. Nothing is transcribed without one, and no dialogue is ever invented.'}</p>
        ${prov ? '<button class="btn btn-primary" data-a="transcribe">Transcribe</button>' : '<button class="btn btn-primary" data-a="cfg">Configure a provider</button>'} <button class="btn" data-a="add">Add a line by hand</button></div>`; return;
    }
    const rows = this.filtered();
    el.innerHTML = rows.length ? rows.map((l) => `<div class="dl ${l.kind !== 'speech' ? 'k-' + l.kind : ''}" role="listitem" data-id="${esc(l.id)}">${this.lineHtml(l)}</div>`).join('') : '<p class="empty-inline">No lines match the filters.</p>';
    this.curId = null; this.mark(true);
  }
  mark(force) {
    if (!sem.lines.length) return;
    const i = lineIndexAt(state.time), l = sem.lines[i], on = l && l.start <= state.time + 1e-3 ? l : null;
    const id = on?.id ?? null;
    if (id !== this.curId || force) {
      this.listEl.querySelector('.dl.cur')?.classList.remove('cur');
      this.curId = id;
      const row = id && this.listEl.querySelector(`.dl[data-id="${CSS.escape(id)}"]`);
      if (row) { row.classList.add('cur'); if (this.follow && !this.editing) row.scrollIntoView({ block: 'nearest' }); }
    }
    if (this.words && on?.words?.length) {
      const row = this.listEl.querySelector('.dl.cur'); const cw = on.words.findIndex((w) => state.time >= w.start && state.time < w.end);
      row?.querySelectorAll('.w').forEach((b, k) => b.classList.toggle('cw', k === cw));
    }
  }
  change(e) {
    const t = e.target;
    if (t.matches('.d-spk')) { this.f.speaker = t.value; return this.paintList(); }
    if (t.matches('.d-kind')) { this.f.kind = t.value; return this.paintList(); }
    if (t.matches('.d-ed')) { this.f.edited = t.checked; return this.paintList(); }
    if (t.matches('.d-follow')) { prefs.set('dlgFollow', t.checked); return; }
    if (t.matches('.d-words')) { this.words = t.checked; prefs.set('dlgWords', t.checked); return this.paintList(); }
    if (t.matches('.dl-spk')) return this.setSpeaker(t.closest('.dl').dataset.id, t.value);
    if (t.matches('.spk-char')) {
      const tr = t.closest('tr');
      api.putSpeaker(state.slug, { source: tr.dataset.src, label: tr.dataset.label, character_id: t.value || null }).then(() => { toast('Speaker mapping saved', 'success'); loadDialogue(); }).catch((er) => toast(er.message, 'error'));
    }
  }
  async setSpeaker(id, v) {
    const [kind, val] = [v.slice(0, v.indexOf(':')), v.slice(v.indexOf(':') + 1)];
    try { const body = kind === 'char' ? { character_id: val } : { speaker_label: val, character_id: null }; const r = await api.patchLine(state.slug, id, body); this.apply(r.line); toast('Speaker updated', 'success'); } catch (e) { toast(e.message, 'error'); this.paintList(); }
  }
  apply(line) {
    const i = sem.lines.findIndex((x) => x.id === line.id);
    if (i >= 0) sem.lines[i] = { ...sem.lines[i], ...line, shot_ids: line.shot_ids ?? sem.lines[i].shot_ids };
    const row = this.listEl.querySelector(`.dl[data-id="${CSS.escape(line.id)}"]`); if (row && i >= 0) row.innerHTML = this.lineHtml(sem.lines[i]);
    this.curId = null; this.mark(true);
  }
  startEdit(row) {
    const id = row.dataset.id, l = sem.lines.find((x) => x.id === id); if (!l || this.editing) return;
    this.editing = id;
    const box = row.querySelector('.dl-text');
    box.outerHTML = `<textarea class="dl-edit" rows="2" aria-label="Edit text (Enter saves, Escape cancels)">${esc(l.text.trim())}</textarea>`;
    const ta = row.querySelector('.dl-edit'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  }
  async commitEdit(ta, fromBlur) {
    if (this.editing == null) return;
    const id = this.editing, l = sem.lines.find((x) => x.id === id), row = ta.closest('.dl'); this.editing = null;
    const text = ta.value.trim();
    if (!l || text === l.text.trim() || ta.dataset.cancel) { row.innerHTML = this.lineHtml(l); return; }
    try { const r = await api.patchLine(state.slug, id, { text }); this.apply(r.line); toast('Line saved (kept across re-transcription)', 'success'); } catch (e) { toast(e.message, 'error'); row.innerHTML = this.lineHtml(l); }
    void fromBlur;
  }
  key(e) {
    const ta = e.target.closest?.('.dl-edit');
    if (ta) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); this.commitEdit(ta); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); ta.dataset.cancel = '1'; this.commitEdit(ta); }
      e.stopPropagation(); return;
    }
    const t = e.target.closest?.('.dl-text');
    if (t && (e.key === 'Enter' || e.key === 'F2')) { e.preventDefault(); this.startEdit(t.closest('.dl')); }
  }
  async click(e) {
    const a = e.target.closest('[data-a]'); if (!a) return;
    const row = a.closest('.dl'), id = row?.dataset.id;
    switch (a.dataset.a) {
      case 'seek': return seek(Number(a.dataset.t) + 0.001, 'ui');
      case 'edit': return this.startEdit(row);
      case 'transcribe': return runAi('transcribe');
      case 'cfg': location.hash = `#/project/${encodeURIComponent(state.slug)}/ai`; return;
      case 'revert': try { const r = await api.revertLine(state.slug, id); this.apply(r.line); toast('Reverted to the machine text', 'success'); } catch (er) { toast(er.message, 'error'); } return;
      case 'del': {
        if (!(await confirmDialog({ title: 'Delete line?', message: 'The line is removed from the transcript and exports. A machine line is remembered so re-transcription does not bring it back.', confirmLabel: 'Delete', danger: true }))) return;
        try { await api.deleteLine(state.slug, id); toast('Line deleted', 'success'); await loadDialogue(); } catch (er) { toast(er.message, 'error'); } return;
      }
      case 'add': {
        const src = state.sourceId || state.sources[0]?.id; if (!src) return;
        const v = await formDialog({ title: 'Add dialogue line', message: 'Manual lines survive re-transcription.', fields: [
          { name: 'start', label: 'Start (seconds or mm:ss.s)', value: state.time.toFixed(2), required: true }, { name: 'end', label: 'End', value: (state.time + 2).toFixed(2), required: true },
          { name: 'text', label: 'Text', type: 'textarea', rows: 3, required: true }, { name: 'speaker_label', label: 'Speaker label', value: 'unknown' }, { name: 'kind', label: 'Kind', type: 'select', options: [['speech', 'speech'], ['music', 'music'], ['sfx', 'sfx']] }],
          validate: (x) => (Number.isNaN(parseTc(x.start)) || Number.isNaN(parseTc(x.end)) ? 'Times must be numbers or mm:ss.s' : parseTc(x.end) <= parseTc(x.start) ? 'End must be after start' : null) }); if (!v) return;
        try { await api.addLine(state.slug, { source_id: src, start: parseTc(v.start), end: parseTc(v.end), text: v.text.trim(), speaker_label: v.speaker_label.trim() || 'unknown', kind: v.kind }); toast('Line added', 'success'); await loadDialogue(); } catch (er) { toast(er.message, 'error'); }
        return;
      }
      case 'spk-rename': {
        const tr = a.closest('tr'); const from = tr.dataset.label;
        const v = await formDialog({ title: `Rename speaker ${from}`, fields: [{ name: 'to', label: 'New label', value: from, required: true }] }); if (!v || v.to.trim() === from) return;
        try { await api.renameSpeaker(state.slug, { source: tr.dataset.src, from, to: v.to.trim() }); toast('Speaker renamed on all its lines', 'success'); await loadDialogue(); } catch (er) { toast(er.message, 'error'); }
        return;
      }
      default: return undefined;
    }
  }
}
customElements.define('vs-dialogue-page', VsDialoguePage);
export { selectShot, assetOf };
