import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, loadProjects, toast, navigate } from '../store.js';
import { clock, ago } from '../util/time.js';
import { pickFile, confirmDialog } from '../ui.js';

/** Welcome screen: project list + create-project form (import local videos by server path). */
class VsWelcome extends VsElement {
  init() {
    this.paths = []; this.busy = false;
    this.sub('project', (e) => { if (e.kind === 'list') this.paintList(); });
    this.render();
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'submit', (e) => { e.preventDefault(); this.create(); });
    this.listen(this, 'keydown', (e) => { if (e.key === 'Enter' && e.target.matches('.path-in')) { e.preventDefault(); this.addPath(e.target.value); } });
    loadProjects();
  }
  render() {
    this.innerHTML = `<div class="welcome">
      <section class="panel"><h2>Projects</h2><div class="proj-list" aria-live="polite"></div></section>
      <section class="panel"><h2>New project</h2>
        <form class="create" novalidate>
          <label>Name <input class="p-name" required placeholder="Episode 001" autocomplete="off"></label>
          <label>Video file(s) on this machine
            <span class="path-row"><input class="path-in mono" placeholder="/absolute/path/to/video.mp4" autocomplete="off" aria-label="Video path"><button type="button" class="btn add-path">Add</button><button type="button" class="btn btn-primary browse">Browse…</button></span></label>
          <ul class="chips" aria-label="Selected videos"></ul>
          <fieldset><legend>Import mode</legend>
            <label class="radio"><input type="radio" name="mode" value="reference" checked> Reference <span class="dim">(leave the original where it is; recommended)</span></label>
            <label class="radio"><input type="radio" name="mode" value="symlink"> Symlink into the project</label>
            <label class="radio"><input type="radio" name="mode" value="copy"> Copy into the project <span class="dim">(duplicates the file)</span></label></fieldset>
          <label class="radio"><input type="checkbox" class="p-fast"> Fast hash <span class="dim">(fingerprint instead of full SHA-256; for multi-GB files)</span></label>
          <label class="radio"><input type="checkbox" class="p-run" checked> Run the default pipeline after import <span class="dim">(probe, detect, frames, contact sheets)</span></label>
          <div class="form-err" role="alert"></div>
          <button class="btn btn-primary btn-lg go" type="submit">Create project</button>
        </form></section></div>`;
    this.paintChips(); this.paintList();
  }
  paintList() {
    const el = this.querySelector('.proj-list'); if (!el) return;
    if (!state.projectsLoaded) { el.innerHTML = '<div class="skeleton" style="height:56px"></div><div class="skeleton" style="height:56px;margin-top:8px"></div>'; return; }
    el.innerHTML = state.projects.length ? state.projects.map((p) => `<div class="proj-card">
      <a class="proj-open" href="#/project/${encodeURIComponent(p.slug)}/overview"><b>${esc(p.name)}</b><span class="dim">${p.shots} shots · ${p.sources} source${p.sources === 1 ? '' : 's'} · ${p.duration ? clock(p.duration) : 'not analysed'} · updated ${ago(p.updated_at)}</span></a>
      <a class="btn btn-sm" href="#/project/${encodeURIComponent(p.slug)}/shots">Shots</a>
      <button class="btn btn-sm btn-danger-o" data-del="${esc(p.slug)}" data-name="${esc(p.name)}" aria-label="Delete project ${esc(p.name)}">Delete</button></div>`).join('')
      : '<div class="empty-inline dim">No projects yet. Create one on the right by choosing a video.</div>';
  }
  paintChips() {
    this.querySelector('.chips').innerHTML = this.paths.map((p, i) => `<li><span class="mono" title="${esc(p)}">${esc(p.split('/').pop())}</span><button type="button" data-rm="${i}" aria-label="Remove ${esc(p)}">&times;</button></li>`).join('');
  }
  addPath(p) {
    p = (p || '').trim(); if (!p) return;
    if (!this.paths.includes(p)) this.paths.push(p);
    const n = this.querySelector('.p-name');
    if (!n.value) n.value = p.split('/').pop().replace(/\.[^.]+$/, '').replace(/[_.]+/g, ' ').trim();
    this.querySelector('.path-in').value = ''; this.paintChips();
  }
  async click(e) {
    const t = e.target;
    if (t.closest('.add-path')) return this.addPath(this.querySelector('.path-in').value);
    if (t.closest('.browse')) { const p = await pickFile(); if (p) this.addPath(p); return; }
    const rm = t.closest('[data-rm]'); if (rm) { this.paths.splice(Number(rm.dataset.rm), 1); return this.paintChips(); }
    const del = t.closest('[data-del]');
    if (del) {
      const ok = await confirmDialog({ title: 'Delete project?', message: `Delete "${del.dataset.name}" and all its generated data (frames, sheets, database)? Referenced source videos are not touched. This cannot be undone.`, confirmLabel: 'Delete project', danger: true });
      if (!ok) return;
      try { await api.deleteProject(del.dataset.del); toast('Project deleted', 'success'); } catch (er) { toast(er.message, 'error'); }
      loadProjects();
    }
  }
  async create() {
    if (this.busy) return;
    const q = (s) => this.querySelector(s), err = q('.form-err');
    const pending = q('.path-in').value.trim(); if (pending) this.addPath(pending);
    const name = q('.p-name').value.trim();
    err.textContent = '';
    if (!name) { err.textContent = 'Enter a project name.'; return q('.p-name').focus(); }
    const mode = this.querySelector('input[name=mode]:checked').value, hash = q('.p-fast').checked ? 'fast' : 'full';
    this.busy = true; const go = q('.go'); go.disabled = true; go.textContent = this.paths.length ? 'Importing… (hashing the file can take a while)' : 'Creating…';
    try {
      const r = await api.createProject({ name, sources: this.paths.map((path) => ({ path, mode, hash })) });
      toast(`Project "${r.project.name}" created`, 'success');
      if (this.paths.length && q('.p-run').checked) { try { await api.pipelineRun(r.project.slug, {}); } catch (er) { toast(`Pipeline not started: ${er.message}`, 'warn'); } }
      navigate('overview', r.project.slug, null);
    } catch (er) { err.textContent = er.message; toast(er.message, 'error'); }
    finally { this.busy = false; go.disabled = false; go.textContent = 'Create project'; }
  }
}
customElements.define('vs-welcome', VsWelcome);
