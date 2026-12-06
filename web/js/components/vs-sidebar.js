import { VsElement } from '../util/element.js';
import { state } from '../store.js';
import { sem, assetCount } from '../sem.js';
import { prod } from '../prod.js';
import { PAGE_TYPES } from '../util/fmt.js';

const GROUPS = [
  ['PROJECT', [['overview', 'Overview'], ['shots', 'Shots', 'shots'], ['sheets', 'Contact sheets'], ['scenes', 'Scenes', 'scenes']]],
  ['ASSETS', [['characters', 'Characters', 'characters'], ['locations', 'Locations', 'locations'], ['props', 'Props', 'props'], ['vehicles', 'Vehicles', 'vehicles']]],
  ['PRODUCTION', [['production', 'Production'], ['prompts', 'Prompts', 'prompts'], ['generated', 'Generated media', 'media'], ['styles', 'Styles'], ['continuity', 'Continuity', 'cont'], ['storyboard', 'Storyboard'], ['profiles', 'Profiles']]],
  ['ANALYSIS', [['dialogue', 'Dialogue', 'dialogue'], ['ai', 'AI & Providers'], ['export', 'Export']]],
];

const count = (k) => {
  switch (k) {
    case 'shots': return state.allShots.length;
    case 'scenes': return sem.scenesLoaded ? sem.scenes.length : null;
    case 'dialogue': return sem.linesLoaded ? sem.lines.length : null;
    case 'prompts': return prod.promptsLoaded ? prod.prompts.length : null;
    case 'media': return prod.status ? prod.status.media : null;   // media FILES (one file can be several takes); takes are in the tooltip and on the page
    case 'cont': return prod.continuityLoaded ? (prod.continuity?.summary?.warnings ?? 0) : null;
    default: return sem.assetsLoaded ? assetCount(PAGE_TYPES[k]) : null;
  }
};

class VsSidebar extends VsElement {
  init() { ['project', 'route', 'shots', 'sem:scenes', 'sem:assets', 'sem:dialogue', 'sem:proposals', 'prod:prompts', 'prod:takes', 'prod:status', 'prod:continuity'].forEach((t) => this.sub(t, () => this.render())); }
  render() {
    if (!state.slug) { this.innerHTML = ''; return; }
    const slug = encodeURIComponent(state.slug);
    this.setAttribute('aria-label', 'Project navigation');
    this.innerHTML = GROUPS.map(([g, items]) => `<div class="nav-group"><div class="nav-h">${g}</div>${items.map(([id, label, badge]) => {
      const active = state.route.page === id;
      let b = '';
      if (badge === 'P3') b = '<span class="nav-phase" title="Available in Phase 3">P3</span>';
      else if (badge) { const n = count(badge); const tip = badge === 'media' && n != null ? ` title="${n} media file${n === 1 ? '' : 's'} (${prod.takes.length} take${prod.takes.length === 1 ? '' : 's'} on shots)"` : ''; b = `<span class="nav-count ${n === 0 ? 'zero' : ''}" ${n == null ? 'aria-hidden="true"' : ''}${tip}>${n ?? ''}</span>`; }
      const extra = id === 'characters' && sem.proposals.length ? ` title="${sem.proposals.length} open merge proposal(s)"` : '';
      return `<a class="nav-item ${active ? 'active' : ''}" href="#/project/${slug}/${id}" ${active ? 'aria-current="page"' : ''}${extra}><span>${label}</span>${b}</a>`;
    }).join('')}</div>`).join('');
  }
}
customElements.define('vs-sidebar', VsSidebar);
