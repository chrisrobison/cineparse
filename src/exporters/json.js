import { readFileSync } from 'node:fs';
import { unj } from '../db/db.js';
import { shotJson } from '../shotjson.js';
import { redactSecrets } from '../util/stable.js';
import { SCHEMA_VERSION } from '../db/migrations.js';
import { REPO_ROOT } from '../workspace.js';
import { join } from 'node:path';
import { listScenes, listSequences } from '../semantic/scenes.js';
import { listDialogue, listSpeakers } from '../semantic/dialogue.js';
import { buildCatalogJson } from './semantic.js';
import { proposals } from '../semantic/catalog.js';
import { unj as _unj } from '../db/db.js';
import { buildProductionJson } from '../production/exports.js';
import { buildPhase4Json } from '../production/exports4.js';

export const INTERCHANGE_SCHEMA_VERSION = 4;   // 4: `generation` section (OpenArt jobs, estimates, credit ledger, validations, assembly runs, series links; additive). 3: `production` section (styles, adaptations, canon, references, prompts, media/takes manifest; additive). 2: scenes, sequences, dialogue, speakers, shot analysis, asset catalog, location profiles (all additive; v1 readers ignore them)
let pkgVersion = '0.0.0';
try { pkgVersion = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version; } catch { /* optional */ }

const stripUrls = (o) => { for (const k of ['url', 'thumb_url', 'thumbnail_url']) delete o[k]; return o; };

/** Complete portable project representation (see docs/INTERCHANGE.md). Built FROM the database; never secrets. */
export function buildProjectJson(project, { portable = false } = {}) {
  const info = project.row();
  const sources = project.sources();
  const sm = new Map(sources.map((s) => [s.id, s]));
  const srcJson = sources.map((s) => {
    const o = project.sourceJson(s);
    delete o.has_proxy;
    if (portable) { o.path = o.path_kind === 'external' ? null : o.path; o.original_path = null; }
    return o;
  });
  const shots = project.db.all('SELECT * FROM shots ORDER BY source_id, start').map((s) => {
    const o = stripUrls(shotJson(project, s, { frames: true, sources: sm }));
    o.frames = o.frames.map((f) => stripUrls(f));
    return o;
  });
  const runs = project.db.all(`SELECT r.* FROM stage_runs r WHERE r.id IN (SELECT MAX(id) FROM stage_runs WHERE status IN ('succeeded','cached') GROUP BY stage, scope) ORDER BY r.id`)
    .map((r) => ({ id: r.id, stage: r.stage, scope: r.scope, stage_version: r.stage_version, input_hash: r.input_hash, config_hash: r.config_hash, model_id: r.model_id, status: r.status, started_at: r.started_at, finished_at: r.finished_at, deps: unj(r.deps) }));
  const assets = project.db.all(`SELECT a.id,a.kind,a.name,a.path,a.meta,a.input_hash,a.created_at FROM assets a ORDER BY a.id`)
    .map((a) => ({ id: a.id, kind: a.kind, name: a.name, path: a.path, meta: unj(a.meta), input_hash: a.input_hash, created_at: a.created_at,
      links: project.db.all('SELECT target_type, target_id, role FROM asset_links WHERE asset_id=?', a.id) }));
  const silences = project.db.all(`SELECT source_id,start,end,duration FROM audio_events WHERE kind='silence' ORDER BY source_id,start`);
  return redactSecrets({
    schema: 'video-studio.project',
    schema_version: INTERCHANGE_SCHEMA_VERSION,
    db_schema_version: SCHEMA_VERSION,
    generator: { name: 'video-studio', version: pkgVersion },
    exported_at: new Date().toISOString(),
    project: { name: info.name, slug: info.slug, created_at: info.created_at, updated_at: info.updated_at, config: project.fullConfig() },
    sources: srcJson,
    shots,
    scenes: listScenes(project, { include_merged: true }).map((x) => { const o = stripUrls(x); delete o.contact_sheet_url; return o; }),
    sequences: listSequences(project),
    dialogue: listDialogue(project, { limit: 10000 }).lines,
    speakers: listSpeakers(project),
    shot_analysis: project.db.all('SELECT * FROM shot_analysis ORDER BY shot_id').map((r) => ({ shot_id: r.shot_id, status: r.status, model: r.model_id, prompt_version: r.prompt_version, needs_review: !!r.needs_review, machine: _unj(r.machine_data), user_edit: _unj(r.user_data), error: r.error })),
    catalog: { ...buildCatalogJson(project), merge_proposals: proposals(project) },
    location_profiles: project.db.all('SELECT asset_id,data,generated_by,updated_at FROM location_profiles ORDER BY asset_id').map((r) => ({ asset_id: r.asset_id, ..._unj(r.data), generated_by: r.generated_by })),
    audio_events: { silences },
    assets,
    production: buildProductionJson(project),
    generation: buildPhase4Json(project),
    stage_runs: runs,
  });
}
