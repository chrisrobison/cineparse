import { VsElement } from '../util/element.js';
import { state } from '../store.js';
import { sem, assetCount } from '../sem.js';
import { prod } from '../prod.js';
import { PAGE_TYPES } from '../util/fmt.js';
import { gen, activeJobs, crn, refreshBalance } from '../gen.js';
import { toast } from '../store.js';

const GROUPS = [
  ['PROJECT', [['overview', 'Overview'], ['shots', 'Shots', 'shots'], ['sheets', 'Contact sheets'], ['scenes', 'Scenes', 'scenes']]],
  ['ASSETS', [['characters', 'Characters', 'characters'], ['locations', 'Locations', 'locations'], ['props', 'Props', 'props'], ['vehicles', 'Vehicles', 'vehicles']]],
  ['PRODUCTION', [['production', 'Production'], ['prompts', 'Prompts', 'prompts'], ['generated', 'Generated media', 'media'], ['styles', 'Styles'], ['continuity', 'Continuity', 'cont'], ['storyboard', 'Storyboard'], ['profiles', 'Profiles'], ['generation', 'Generation', 'gen'], ['assembly', 'Assembly'], ['batch', 'Batch']]],
  ['ANALYSIS', [['dialogue', 'Dialogue', 'dialogue'], ['ai', 'AI & Providers'], ['export', 'Export']]],
];

const count = (k) => {
  switch (k) {
    case 'shots': return state.allShots.length;
    case 'scenes': return sem.scenesLoaded ? sem.scenes.length : null;
    case 'dialogue': return sem.linesLoaded ? sem.lines.length : null;
    case 'prompts': return prod.promptsLoaded ? prod.prompts.length : null;
    case 'media': return prod.status ? prod.status.media : null;   // media FILES (one file can be several takes); takes are in the tooltip and on the page
    case 'gen': return gen.jobsLoaded ? activeJobs().length : null;
    case 'cont': return prod.continuityLoaded ? (prod.continuity?.summary?.warnings ?? 0) : null;
    default: return sem.assetsLoaded ? assetCount(PAGE_TYPES[k]) : null;
  }
};

class VsSidebar extends VsElement {
  init() { ['project', 'route', 'shots', 'sem:scenes', 'sem:assets', 'sem:dialogue', 'sem:proposals', 'prod:prompts', 'prod:takes', 'prod:status', 'prod:continuity', 'gen:jobs', 'gen:credits'].forEach((t) => this.sub(t, () => this.render()));
    this.listen(this, 'click', async (e) => { const b = e.target.closest('[data-bal]'); if (!b) return; b.disabled = true; try { await refreshBalance(); } catch (er) { toast(er.message, 'error', { timeout: 8000 }); } this.render(); }); }
  render() {
    if (!state.slug) { this.innerHTML = ''; return; }
    const slug = encodeURIComponent(state.slug);
    this.setAttribute('aria-label', 'Project navigation');
    this.innerHTML = GROUPS.map(([g, items]) => `<div class="nav-group"><div class="nav-h">${g}</div>${items.map(([id, label, badge]) => {
      const active = state.route.page === id;
      let b = '';
      if (badge === 'P3') b = '<span class="nav-phase" title="Available in Phase 3">P3</span>';
      else if (badge) { const n = count(badge); const tip = badge === 'gen' ? ` title="${n} active generation job(s)"` : badge === 'media' && n != null ? ` title="${n} media file${n === 1 ? '' : 's'} (${prod.takes.length} take${prod.takes.length === 1 ? '' : 's'} on shots)"` : ''; b = `<span class="nav-count ${n === 0 ? 'zero' : badge === 'gen' ? 'nav-live' : ''}" ${n == null ? 'aria-hidden="true"' : ''}${tip}>${n ?? ''}</span>`; }
      const extra = id === 'characters' && sem.proposals.length ? ` title="${sem.proposals.length} open merge proposal(s)"` : '';
      return `<a class="nav-item ${active ? 'active' : ''}" href="#/project/${slug}/${id}" ${active ? 'aria-current="page"' : ''}${extra}><span>${label}</span>${b}</a>`;
    }).join('')}</div>`).join('') + this.credits();
  }
  /** small cached balance widget: never polls OpenArt; "Refresh" reads it once on demand */
  credits() {
    const b = gen.balance, cap = gen.cap;
    return `<div class="nav-credits" role="status" aria-label="OpenArt credits"><div class="nav-h">CREDITS</div><div><b>${b ? crn(b.value) : '-'}</b> <span class="dim">credits</span></div><div class="small dim">${b ? `balance as of ${new Date(b.at).toLocaleTimeString()}` : 'balance not read yet'}</div>${cap?.project_cap != null ? `<div class="small dim">cap left ${crn(cap.remaining)}</div>` : ''}<button class="btn btn-sm" data-bal title="Read the live balance from OpenArt (one call)">Refresh</button></div>`;
  }
}
customElements.define('vs-sidebar', VsSidebar);
