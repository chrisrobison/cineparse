// Per-project cache of the OpenArt catalog, form schemas and the generator profiles built from them (cache/openart/*). Synchronous reads:
// the Phase 3 profile lookup (getProfile) is synchronous and resolves "openart:<model>:<mode>" ids through here.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { profileFromForm, profileIdFor, isOpenArtProfileId, parseProfileId } from './openart-profiles.js';

const dir = (project) => project.path('cache', 'openart');
const read = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const write = (f, o) => { mkdirSync(join(f, '..'), { recursive: true }); const t = `${f}.tmp`; writeFileSync(t, JSON.stringify(o)); renameSync(t, f); };
const safe = (s) => String(s).replace(/[^\w.-]+/g, '_');

export const readCatalog = (project) => read(join(dir(project), 'catalog.json'));
export const writeCatalog = (project, c) => write(join(dir(project), 'catalog.json'), { fetched_at: new Date().toISOString(), ...c });
export const readForm = (project, model, mode) => read(join(dir(project), 'forms', `${safe(model)}__${safe(mode)}.json`));
export const writeForm = (project, form) => write(join(dir(project), 'forms', `${safe(form.model)}__${safe(form.mode)}.json`), { fetched_at: new Date().toISOString(), form });
export const isFresh = (c, hours) => !!c?.fetched_at && Date.now() - Date.parse(c.fetched_at) < hours * 3600 * 1000;

/** build + store the profile of one model/mode from a fetched form (catalog entry optional) */
export function storeProfile(project, form) {
  const cat = readCatalog(project);
  const m = cat?.models?.find((x) => x.id === form.model);
  const credits = m?.modes?.find((x) => x.mode === form.mode)?.credits ?? null;
  writeForm(project, form);
  const profile = profileFromForm(form.model, form.mode, form, { displayName: m?.name, credits });
  const f = join(dir(project), 'profiles.json');
  const all = read(f) ?? {};
  all[profile.id] = profile;
  write(f, all);
  return profile;
}
export const readProfile = (project, id) => (isOpenArtProfileId(id) ? (read(join(dir(project), 'profiles.json')) ?? {})[id] ?? null : null);
export const listOpenArtProfiles = (project) => Object.values(read(join(dir(project), 'profiles.json')) ?? {});
export const cachedFormFor = (project, id) => { const p = parseProfileId(id); return p ? readForm(project, p.model, p.mode)?.form ?? null : null; };
export { profileIdFor, existsSync, readdirSync };
