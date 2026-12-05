import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';

const INFO = {
  prompts: ['Phase 3', 'Prompts', 'Production prompts generated per shot from the analysis.', ['Versioned prompt templates', 'One production prompt per shot', 'Requires an AI provider']],
  generated: ['Phase 4', 'Generated media', 'Media generated from the production prompts.', ['Generated image/video per shot', 'Generated track on the timeline', 'Requires an AI provider']],
};

/** Placeholder page for features that arrive in later phases (honest empty state, no mock data). */
class VsPhasePage extends VsElement {
  render() {
    const page = this.getAttribute('page'), [phase, title, desc, items] = INFO[page] || ['Later phase', page, '', []];
    this.innerHTML = `<div class="page-pad"><h1>${esc(title)}</h1><vs-empty-state phase="${phase}" heading="${esc(title)} are not available yet" description="${esc(desc)}"></vs-empty-state></div>`;
    this.querySelector('vs-empty-state').items = items; this.querySelector('vs-empty-state').render();
  }
}
customElements.define('vs-phase-page', VsPhasePage);
