import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { state, navigate } from '../store.js';
import { sem, resolvedFor } from '../sem.js';
import { runAi, KINDS } from '../ai-run.js';

const BTNS = [
  ['analyze', 'image_analysis', 'Sends reference frames of each shot to the image-analysis model'],
  ['transcribe', 'speech_transcription', 'Transcribes the audio track (runs the audio stage first)'],
  ['discover', null, 'Groups mentions into proposed characters, locations, props and vehicles; proposes merges. Works without a provider (labels + local visual features)'],
  ['consolidate', null, 'Builds one profile per location (description by the text model when selected, else deterministic)'],
  ['scenes', null, 'Groups shots into narrative scenes with explainable boundary scores. Works without a provider'],
  ['pipeline', null, 'Runs analyze, transcribe, discover, consolidate and scenes in order (after showing a cost estimate)'],
];

/** AI run buttons: each opens the cost preflight first. Honest provider status per capability. */
class VsAiRun extends VsElement {
  init() {
    ['sem:ai', 'job', 'project'].forEach((t) => this.sub(t, () => this.render()));
    this.listen(this, 'click', (e) => {
      const b = e.target.closest('[data-ai]');
      if (b) return runAi(b.dataset.ai, { force: this.querySelector('.ai-force')?.checked || undefined });
      if (e.target.closest('.ai-cfg')) { e.preventDefault(); navigate('ai'); }
    });
  }
  render() {
    const busy = state.job.running || !state.sources.length;
    const miss = BTNS.filter(([, cap]) => cap && sem.ai && !resolvedFor(cap)?.configured).map(([k, cap]) => ({ k, cap, why: resolvedFor(cap)?.reason }));
    const noProv = sem.providers && !sem.providers.length;
    this.innerHTML = `<div class="run-btns" role="group" aria-label="AI actions">
      ${BTNS.map(([k, , tip]) => `<button class="btn ${k === 'pipeline' ? 'btn-primary' : ''}" data-ai="${k}" ${busy ? 'disabled' : ''} title="${esc(tip)}">${esc(KINDS[k].label)}</button>`).join('')}
      <label class="inl"><input type="checkbox" class="ai-force"> Force (ignore caches)</label></div>
      ${noProv ? '<div class="empty-inline ai-hint">No AI provider is configured. Everything in Phase 1 works without one, and scene/asset grouping runs with local signals only. <button class="btn btn-sm btn-primary ai-cfg">Configure a provider</button></div>'
        : miss.length ? `<p class="small dim ai-hint">${miss.map((m) => `<b>${esc(KINDS[m.k].label)}</b> will be skipped: no provider selected for ${esc(m.cap)}${m.why ? ` (${esc(m.why)})` : ''}.`).join(' ')} <button class="btn btn-sm ai-cfg">Select providers</button></p>` : ''}`;
  }
}
customElements.define('vs-ai-run', VsAiRun);
