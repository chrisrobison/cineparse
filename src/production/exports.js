// Phase 3 interchange: the `production` section of project.json (schema_version 3) and the production export formats.
import { unj } from '../db/db.js';
import { redactSecrets } from '../util/stable.js';
import { stylesExport } from './styles.js';
import { customProfiles } from './profiles.js';
import { mediaManifest } from './media.js';

const JSON_COLS = new Set(['meta', 'sources', 'flags', 'usage', 'source_snapshot', 'settings', 'probe', 'sidecar', 'data', 'fields', 'canon', 'attributes', 'locked']);
const rows = (project, sql) => project.db.all(sql).map((r) => { const o = {}; for (const [k, v] of Object.entries(r)) o[k] = JSON_COLS.has(k) && typeof v === 'string' ? (unj(v) ?? v) : v; return o; });

/** everything Phase 3 stores, as plain data (no URLs, no provider settings). Media FILES are not in here, only their manifest (path + sha256). */
export function buildProductionJson(project) {
  const manifest = mediaManifest(project);
  return redactSecrets({
    note: 'Phase 3 production data. Texts are authoritative; prompts/prompt_components are derived and can be regenerated (user edits and approvals are kept in the version history).',
    settings: { production: project.config('production'), storyboard: project.config('storyboard'), media: project.config('media'), render: project.config('render'), assembly: project.config('assembly') },
    styles: stylesExport(project),
    shot_style_overrides: rows(project, 'SELECT * FROM shot_style_overrides ORDER BY shot_id'),
    generator_profiles: customProfiles(project),
    asset_canon: rows(project, 'SELECT * FROM asset_canon ORDER BY asset_id'),
    asset_adaptations: rows(project, 'SELECT * FROM asset_adaptations ORDER BY asset_id, style_id, version'),
    canon_references: rows(project, 'SELECT * FROM canon_references ORDER BY asset_id, id'),
    wardrobe_overrides: rows(project, 'SELECT * FROM wardrobe_overrides ORDER BY id'),
    prompt_components: rows(project, 'SELECT * FROM prompt_components ORDER BY target_type, target_id, ord'),
    prompts: rows(project, 'SELECT * FROM prompts ORDER BY id, version'),
    media: manifest.media, takes: manifest.takes,
  });
}
