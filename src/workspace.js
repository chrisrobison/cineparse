import { mkdirSync, readdirSync, existsSync, rmSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Project } from './project.js';
import { StudioError, notFound } from './util/errors.js';
import { globalBus } from './events.js';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const slugify = (s) => String(s).normalize('NFKD').replace(/[^\w.\- ]+/g, '').trim().replace(/\s+/g, '-').replace(/^[.\-]+/, '').slice(0, 80).toLowerCase();

/** A workspace is a directory holding project directories (default: <repo>/projects). */
export class Workspace {
  constructor(root = process.env.VIDEO_STUDIO_PROJECTS || join(REPO_ROOT, 'projects'), { bus = globalBus } = {}) {
    this.root = resolve(root);
    this.bus = bus;
    this.open_ = new Map();
    mkdirSync(this.root, { recursive: true });
  }
  dirOf(slug) {
    if (!slug || slug !== slugify(slug) || slug.includes('/')) throw new StudioError(`Invalid project name "${slug}"`, { code: 'BAD_NAME' });
    return join(this.root, slug);
  }
  exists(slug) { return existsSync(join(this.root, slug, 'project.sqlite')); }
  create(name) {
    const slug = slugify(name);
    if (!slug) throw new StudioError('Project name must contain letters or digits', { code: 'BAD_NAME' });
    const p = Project.create(this.dirOf(slug), name, { bus: this.bus });
    this.open_.set(slug, p);
    p.emit('project.created', { name, slug });
    return p;
  }
  open(slug) {
    let p = this.open_.get(slug);
    if (p) return p;
    if (!this.exists(slug)) throw notFound(`Project "${slug}"`);
    p = new Project(this.dirOf(slug), { bus: this.bus });
    this.open_.set(slug, p);
    return p;
  }
  list() {
    const out = [];
    for (const name of readdirSync(this.root)) {
      if (!this.exists(name)) continue;
      const p = this.open(name);
      out.push(p.info());
    }
    return out.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  }
  /** --project resolution: explicit, else the sole project, else the most recently updated. */
  resolve(slug) {
    if (slug) return this.open(slugify(slug) === slug ? slug : slugify(slug));
    const l = this.list();
    if (!l.length) throw new StudioError('No projects yet. Create one: video-studio import <video> --project <name>', { code: 'NO_PROJECTS' });
    return this.open(l[0].slug);
  }
  delete(slug) {
    const dir = this.dirOf(slug);
    if (!this.exists(slug)) throw notFound(`Project "${slug}"`);
    this.open_.get(slug)?.close();
    this.open_.delete(slug);
    rmSync(dir, { recursive: true, force: true });
    this.bus.publish('project.deleted', slug, { slug });
  }
  closeAll() { for (const p of this.open_.values()) p.close(); this.open_.clear(); }
}
export const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
