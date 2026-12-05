// Prompt templates are versioned in files (one module per template, each exporting NAME, PROMPT_VERSION, system, build*).
// Bump PROMPT_VERSION whenever the wording or the expected output changes: it is part of every analysis cache key.
import { j } from '../db/db.js';
import * as analyze from './analyze_shot.js';
import * as repair from './repair_json.js';
import * as analyzeBatch from './analyze_batch.js';
import * as compare from './compare_assets.js';
import * as location from './location_description.js';
import * as scene from './scene_refine.js';

export const TEMPLATES = { analyze, analyzeBatch, repair, compare, location, scene };
export const versionId = (t) => `${t.NAME}@${t.PROMPT_VERSION}`;

/** record the template text in prompt_versions (idempotent) and return its id */
export function registerPrompt(project, t) {
  const id = versionId(t);
  project.db.run(`INSERT OR IGNORE INTO prompt_versions(id,name,version,template,meta,created_at) VALUES (?,?,?,?,?,?)`,
    id, t.NAME, t.PROMPT_VERSION, t.system, j({ file: `src/prompts/${t.FILE}` }), new Date().toISOString());
  return id;
}
