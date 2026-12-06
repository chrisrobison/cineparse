// Versioned migrations. Append only; never edit an applied migration.
// Tables marked RESERVED are created now (so Phase 2+ is additive) but unused in Phase 1.
export const MIGRATIONS = [
  {
    version: 1,
    name: 'phase1_core',
    sql: `
CREATE TABLE project (
  id TEXT PRIMARY KEY CHECK (id = 'project'),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  settings TEXT NOT NULL DEFAULT '{}',
  counters TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE sources (
  id TEXT PRIMARY KEY,                 -- video_001
  filename TEXT NOT NULL,
  path_kind TEXT NOT NULL CHECK (path_kind IN ('external','copied','symlink')),
  abs_path TEXT,                       -- external reference (null when inside project)
  rel_path TEXT,                       -- relative to project dir for copied/symlink
  original_path TEXT,                  -- where it was imported from
  size_bytes INTEGER NOT NULL,
  mtime_ms INTEGER,
  hash TEXT NOT NULL,
  hash_kind TEXT NOT NULL CHECK (hash_kind IN ('sha256','partial')),
  probe TEXT,                          -- full ffprobe summary JSON
  duration REAL, start_time REAL DEFAULT 0, end_time REAL,   -- end_time: last frame pts + frame duration (timeline starts at 0)
  fps_avg REAL, fps_r REAL, is_vfr INTEGER, frame_count INTEGER,
  width INTEGER, height INTEGER, sar REAL, dar REAL, rotation INTEGER,
  vcodec TEXT, acodec TEXT, bit_rate INTEGER, has_audio INTEGER,
  pts_index TEXT,                      -- relative path of Float64 pts index (cache/)
  created_at TEXT NOT NULL
);

CREATE TABLE shots (
  id TEXT PRIMARY KEY,                 -- shot_0001 (never reused)
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,                -- order within source
  start REAL NOT NULL, end REAL NOT NULL, duration REAL NOT NULL,   -- seconds on source PTS timeline
  detection_score REAL,                -- normalized 0..1
  transition_in TEXT NOT NULL, transition_out TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'auto' CHECK (review_status IN ('auto','reviewed','manual')),
  detector TEXT, raw_scores TEXT, params TEXT,
  notes TEXT DEFAULT '', tags TEXT DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_shots_source ON shots(source_id, idx);
CREATE INDEX idx_shots_start ON shots(source_id, start);

CREATE TABLE shot_frames (
  id TEXT PRIMARY KEY,                 -- shot_0001_f1
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL, role TEXT NOT NULL,
  time REAL NOT NULL, target_time REAL,
  path TEXT NOT NULL, thumb_path TEXT NOT NULL,   -- relative to project dir
  width INTEGER, height INTEGER, thumb_width INTEGER, thumb_height INTEGER,
  luma REAL, dhash TEXT, ahash TEXT,
  redundant INTEGER NOT NULL DEFAULT 0, duplicate_of TEXT,
  flags TEXT DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_frames_shot ON shot_frames(shot_id, idx);

-- Per-unit cache state (unit = shot for frames, sheet key for contact sheets...). Enables selective invalidation.
CREATE TABLE unit_state (
  stage TEXT NOT NULL, unit_id TEXT NOT NULL,
  input_hash TEXT NOT NULL, status TEXT NOT NULL, output TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (stage, unit_id)
);

CREATE TABLE stage_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stage TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',      -- source id, 'source@a-b' for range runs, '' for project scope
  stage_version INTEGER NOT NULL,
  input_hash TEXT, config_hash TEXT, model_id TEXT,
  output_hash TEXT, deps TEXT,         -- JSON {depStage: output_hash}
  status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','cached','failed','cancelled','skipped')),
  progress REAL DEFAULT 0, message TEXT, error TEXT, output TEXT,
  attempt INTEGER DEFAULT 1,
  started_at TEXT, finished_at TEXT
);
CREATE INDEX idx_runs_stage ON stage_runs(stage, scope, id);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL, level TEXT NOT NULL, type TEXT NOT NULL,
  stage TEXT, run_id INTEGER, data TEXT
);

-- Generated artifacts (contact sheets, previews, proxy, audio). Phase 2 adds characters/locations/props/vehicles here.
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                  -- contact_sheet | preview | proxy | audio | (reserved) character | location | prop | vehicle
  name TEXT, path TEXT, meta TEXT,
  input_hash TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE asset_links (
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL,           -- shot | source | scene
  target_id TEXT NOT NULL, role TEXT,
  PRIMARY KEY (asset_id, target_type, target_id)
);

CREATE TABLE audio_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                  -- silence
  start REAL NOT NULL, end REAL, duration REAL, data TEXT
);

-- RESERVED (Phase 2+): created now so later phases are additive.
CREATE TABLE scenes (
  id TEXT PRIMARY KEY, name TEXT, start_shot_id TEXT, end_shot_id TEXT,
  summary TEXT, meta TEXT, created_at TEXT, updated_at TEXT
);
CREATE TABLE dialogue (
  id TEXT PRIMARY KEY, source_id TEXT, shot_id TEXT, start REAL, end REAL,
  speaker TEXT, text TEXT, meta TEXT, created_at TEXT
);
CREATE TABLE prompt_versions (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL,
  template TEXT NOT NULL, meta TEXT, created_at TEXT NOT NULL,
  UNIQUE (name, version)
);
CREATE TABLE provider_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL, model_id TEXT, stage_run_id INTEGER,
  prompt_version_id TEXT, request_hash TEXT, status TEXT,
  tokens_in INTEGER, tokens_out INTEGER, cost REAL, latency_ms INTEGER,
  error TEXT, created_at TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    name: 'phase2_semantic',
    sql: `
-- Provider call tracking: the reserved table is extended (provider = provider id, prompt_version_id = "<name>@<n>").
ALTER TABLE provider_calls ADD COLUMN capability TEXT;
ALTER TABLE provider_calls ADD COLUMN stage TEXT;
ALTER TABLE provider_calls ADD COLUMN unit_id TEXT;
ALTER TABLE provider_calls ADD COLUMN images INTEGER;
ALTER TABLE provider_calls ADD COLUMN audio_seconds REAL;
ALTER TABLE provider_calls ADD COLUMN cost_basis TEXT;          -- tokens | per_image | audio_minutes | null (unknown price -> cost NULL)
ALTER TABLE provider_calls ADD COLUMN attempts INTEGER;
ALTER TABLE provider_calls ADD COLUMN response_path TEXT;       -- cache/provider_calls/<id>.json.gz (project relative)
ALTER TABLE provider_calls ADD COLUMN response_bytes INTEGER;
CREATE INDEX idx_calls_created ON provider_calls(created_at);

-- Structured shot analysis. DB is authoritative; shots/<id>/analysis.json is derived.
CREATE TABLE shot_analysis (
  shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok','error')),   -- outcome of the latest machine pass
  machine_data TEXT,             -- validated JSON of the latest successful machine pass
  raw TEXT,                      -- raw model text of the latest pass (capped)
  error TEXT,
  input_hash TEXT, frames_hash TEXT, shot_start REAL, shot_end REAL, shot_revision INTEGER,
  model_id TEXT, provider_id TEXT, prompt_version TEXT, config_hash TEXT, evidence TEXT,
  user_data TEXT,                -- user-edited version (wins over machine_data)
  user_edited_at TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0,   -- a newer machine version exists beside a user edit
  analyzed_at TEXT, updated_at TEXT NOT NULL,
  f_location TEXT, f_time_of_day TEXT, f_framing TEXT, f_angle TEXT, f_movement TEXT, f_lighting TEXT,
  f_characters TEXT, f_props TEXT, f_interior_exterior TEXT          -- denormalised filter columns of the effective data
);
CREATE INDEX idx_analysis_source ON shot_analysis(source_id);

CREATE TABLE shot_embeddings (
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,            -- local-visual-features | provider:<id>:<model>
  vector TEXT NOT NULL, input_hash TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (shot_id, kind)
);

-- Asset catalog (the Phase 1 "assets" table keeps generated artifacts: sheets, proxies, previews).
CREATE TABLE catalog_assets (
  id TEXT PRIMARY KEY,           -- character_001, location_002, ...
  type TEXT NOT NULL CHECK (type IN ('character','wardrobe_variant','location','location_variant','interior_set','exterior_set','prop','vehicle','creature','background_element')),
  name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','rejected')),
  name_edited INTEGER NOT NULL DEFAULT 0, description_edited INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL DEFAULT 'discovered',   -- discovered | manual | split
  parent_id TEXT REFERENCES catalog_assets(id) ON DELETE SET NULL,
  merged_into TEXT,              -- alias: this id now resolves to merged_into
  meta TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_catalog_type ON catalog_assets(type, status);
CREATE TABLE catalog_labels (   -- normalised mention label -> asset (makes discovery sticky)
  type TEXT NOT NULL, label_norm TEXT NOT NULL, asset_id TEXT NOT NULL REFERENCES catalog_assets(id) ON DELETE CASCADE,
  PRIMARY KEY (type, label_norm)
);
CREATE TABLE catalog_asset_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id TEXT NOT NULL REFERENCES catalog_assets(id) ON DELETE CASCADE,
  path TEXT NOT NULL, kind TEXT NOT NULL,       -- upload | shot_frame
  shot_id TEXT, frame_id TEXT, note TEXT, created_at TEXT NOT NULL
);
CREATE TABLE catalog_asset_links (
  asset_id TEXT NOT NULL REFERENCES catalog_assets(id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  confidence REAL, basis TEXT, bbox TEXT,
  origin TEXT NOT NULL DEFAULT 'auto',          -- auto | manual
  state TEXT NOT NULL DEFAULT 'active',         -- active | unlinked (sticky tombstone for an auto link the user removed)
  mention_key TEXT,                             -- normalised label this link came from (stickiness key)
  updated_at TEXT NOT NULL,
  PRIMARY KEY (asset_id, shot_id, role)
);
CREATE INDEX idx_links_shot ON catalog_asset_links(shot_id);
CREATE TABLE catalog_merge_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL, a_id TEXT NOT NULL, b_id TEXT NOT NULL,
  score REAL NOT NULL, rationale TEXT, method TEXT NOT NULL,   -- deterministic | llm
  llm_verdict TEXT,
  status TEXT NOT NULL DEFAULT 'open',          -- open | accepted | dismissed
  dismissed_by TEXT,                            -- user | llm
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (a_id, b_id)
);
CREATE TABLE location_profiles (
  asset_id TEXT PRIMARY KEY REFERENCES catalog_assets(id) ON DELETE CASCADE,
  data TEXT NOT NULL, input_hash TEXT, generated_by TEXT, updated_at TEXT NOT NULL
);

-- Scenes (the reserved table is extended); membership is a separate table so shot edits can keep it consistent.
ALTER TABLE scenes ADD COLUMN source_id TEXT;
ALTER TABLE scenes ADD COLUMN sequence_id TEXT;
ALTER TABLE scenes ADD COLUMN name_edited INTEGER NOT NULL DEFAULT 0;
ALTER TABLE scenes ADD COLUMN summary_edited INTEGER NOT NULL DEFAULT 0;
ALTER TABLE scenes ADD COLUMN origin TEXT NOT NULL DEFAULT 'auto';     -- auto | manual
ALTER TABLE scenes ADD COLUMN merged_into TEXT;
CREATE TABLE scene_shots (
  shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
  scene_id TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
  origin TEXT NOT NULL DEFAULT 'auto',          -- auto | manual (manual = pinned, survives re-identification)
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_scene_shots_scene ON scene_shots(scene_id);
CREATE TABLE scene_boundaries (
  shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,   -- the shot that starts after the boundary
  prev_shot_id TEXT, source_id TEXT NOT NULL,
  score REAL NOT NULL, threshold REAL NOT NULL, decision TEXT NOT NULL,   -- boundary | continue
  reasons TEXT NOT NULL, computed_at TEXT NOT NULL
);
CREATE TABLE sequences (
  id TEXT PRIMARY KEY, name TEXT, summary TEXT, meta TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

-- Dialogue (the reserved table is extended). \`speaker\` holds the speaker label. shot_id is unused: shots are derived by time overlap.
ALTER TABLE dialogue ADD COLUMN character_id TEXT;
ALTER TABLE dialogue ADD COLUMN confidence REAL;
ALTER TABLE dialogue ADD COLUMN words TEXT;
ALTER TABLE dialogue ADD COLUMN edited INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dialogue ADD COLUMN machine_text TEXT;
ALTER TABLE dialogue ADD COLUMN kind TEXT NOT NULL DEFAULT 'speech';   -- speech | music | sfx (only from provider output)
ALTER TABLE dialogue ADD COLUMN language TEXT;
ALTER TABLE dialogue ADD COLUMN origin TEXT NOT NULL DEFAULT 'machine'; -- machine | manual
ALTER TABLE dialogue ADD COLUMN updated_at TEXT;
CREATE INDEX idx_dialogue_time ON dialogue(source_id, start);
CREATE TABLE speakers (
  source_id TEXT NOT NULL, label TEXT NOT NULL, character_id TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY (source_id, label)
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL, actor TEXT NOT NULL,        -- user | system
  op TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT, data TEXT
);
CREATE INDEX idx_audit_entity ON audit_log(entity_type, entity_id);
`,
  },
  {
    version: 3,
    name: 'cli_subscription_providers',
    sql: `
-- Subscription-backed CLI providers (codex-cli / claude-cli): cost stays NULL and billing_mode marks the row; tokens come from the CLI's own usage report.
ALTER TABLE provider_calls ADD COLUMN billing_mode TEXT;   -- NULL/'metered' = per-token API billing | 'subscription' = plan usage, no USD cost
CREATE INDEX idx_calls_billing ON provider_calls(billing_mode);
`,
  },
  {
    version: 4,
    name: 'catalog_merge_log',
    sql: `
-- Every asset merge (manual or automatic) with the data needed to undo it. status: merged (manual) | auto_merged (made by discovery, awaiting review) | undone | kept (an auto merge the user acknowledged)
CREATE TABLE catalog_merges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id TEXT NOT NULL, from_id TEXT NOT NULL, type TEXT,
  kind TEXT NOT NULL, status TEXT NOT NULL,
  evidence TEXT, undo TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_merges_status ON catalog_merges(status);
CREATE INDEX idx_merges_target ON catalog_merges(target_id);
`,
  },
  {
    version: 5,
    name: 'phase3_production',
    sql: `
-- Visual styles: a style has versions (data = structured fields, rendered = the style paragraph). Built-ins are seeded from code and get a new version when the code changes.
CREATE TABLE styles (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, builtin INTEGER NOT NULL DEFAULT 0, current_version INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE style_versions (
  style_id TEXT NOT NULL REFERENCES styles(id) ON DELETE CASCADE, version INTEGER NOT NULL,
  data TEXT NOT NULL, rendered TEXT NOT NULL, data_hash TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (style_id, version)
);
CREATE TABLE shot_style_overrides (
  shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE, style_id TEXT NOT NULL, updated_at TEXT NOT NULL
);

-- Canonical look (fixed attributes, optionally locked) per catalog asset. fields = { key: { value, locked } }.
CREATE TABLE asset_canon (
  asset_id TEXT PRIMARY KEY REFERENCES catalog_assets(id) ON DELETE CASCADE,
  fields TEXT NOT NULL DEFAULT '{}', version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
);
-- Reinterpretation layer: creative target description per (asset, style); append-only versions, exactly one active per pair.
CREATE TABLE asset_adaptations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id TEXT NOT NULL REFERENCES catalog_assets(id) ON DELETE CASCADE, style_id TEXT NOT NULL, version INTEGER NOT NULL,
  text TEXT NOT NULL, author TEXT NOT NULL CHECK (author IN ('user','machine','template')),
  active INTEGER NOT NULL DEFAULT 0, needs_review INTEGER NOT NULL DEFAULT 0, approved INTEGER NOT NULL DEFAULT 0,
  source_hash TEXT, source_snapshot TEXT, style_version INTEGER, provider TEXT, model TEXT, usage TEXT, parent_version INTEGER, note TEXT, created_at TEXT NOT NULL,
  UNIQUE (asset_id, style_id, version)
);
CREATE INDEX idx_adapt_active ON asset_adaptations(asset_id, style_id, active);
-- Canonical references (chosen reference images); at most one primary per asset.
CREATE TABLE canon_references (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id TEXT NOT NULL REFERENCES catalog_assets(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('shot_frame','upload','generated')), source_ref TEXT,
  path TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'reference', is_primary INTEGER NOT NULL DEFAULT 0,
  wardrobe_asset_id TEXT, note TEXT, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_canon_primary ON canon_references(asset_id) WHERE is_primary=1;
CREATE TABLE wardrobe_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT, character_id TEXT NOT NULL, scope_type TEXT NOT NULL CHECK (scope_type IN ('shot','scene')), scope_id TEXT NOT NULL,
  variant_id TEXT, text TEXT, created_at TEXT NOT NULL, UNIQUE (character_id, scope_type, scope_id)
);

-- Prompt components (kind independent): machine_text = latest deterministic output, text = effective (user edit wins), enabled = included in assembly.
CREATE TABLE prompt_components (
  target_type TEXT NOT NULL, target_id TEXT NOT NULL, component TEXT NOT NULL, ord INTEGER NOT NULL,
  machine_text TEXT, text TEXT, sources TEXT, basis TEXT NOT NULL, flags TEXT, protected_text TEXT,
  enabled INTEGER NOT NULL DEFAULT 1, edited INTEGER NOT NULL DEFAULT 0, needs_review INTEGER NOT NULL DEFAULT 0, hash TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY (target_type, target_id, component)
);
-- Versioned prompts: (id, version) append-only; one active version per id.
CREATE TABLE prompts (
  id TEXT NOT NULL, version INTEGER NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('shot','asset')), target_id TEXT NOT NULL,
  kind TEXT NOT NULL, profile_id TEXT NOT NULL, style_id TEXT, style_version INTEGER,
  components_hash TEXT NOT NULL, text TEXT NOT NULL, negative_text TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft','approved','stale')), author TEXT NOT NULL CHECK (author IN ('machine','user')),
  parent_version INTEGER, active INTEGER NOT NULL DEFAULT 0, needs_review INTEGER NOT NULL DEFAULT 0,
  meta TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (id, version)
);
CREATE INDEX idx_prompts_target ON prompts(target_type, target_id, kind);
CREATE INDEX idx_prompts_active ON prompts(active, target_type);

-- Generated media (imported files; originals are copied, never modified) and the takes that attach them to shots.
CREATE TABLE media (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('keyframe','video','character_ref','turnaround','location_ref','other')),
  media_type TEXT NOT NULL CHECK (media_type IN ('image','video')),
  path TEXT NOT NULL, original_name TEXT, original_path TEXT, size_bytes INTEGER, hash TEXT NOT NULL UNIQUE, mime TEXT,
  width INTEGER, height INTEGER, duration REAL, fps REAL, vcodec TEXT, acodec TEXT, has_audio INTEGER, probe TEXT,
  thumb_path TEXT, poster_path TEXT, proxy_path TEXT, sidecar TEXT, asset_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE takes (
  id TEXT PRIMARY KEY, shot_id TEXT NOT NULL, media_id TEXT REFERENCES media(id) ON DELETE SET NULL,
  take_no INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('keyframe','video')),
  status TEXT NOT NULL CHECK (status IN ('pending','generated','approved','rejected')), chosen INTEGER NOT NULL DEFAULT 0,
  rating INTEGER, notes TEXT, continuity_notes TEXT, prompt_id TEXT, prompt_version INTEGER,
  generator TEXT, model TEXT, seed TEXT, settings TEXT, prompt_text TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_takes_shot ON takes(shot_id, kind, take_no);
`,
  },
  {
    version: 6,
    name: 'media_prompt_link',
    sql: `
-- which prompt (id + exact version) produced a media file; for reference images of an asset this is the link (assets have no takes)
ALTER TABLE media ADD COLUMN prompt_id TEXT;
ALTER TABLE media ADD COLUMN prompt_version INTEGER;
`,
  },
  {
    version: 7,
    name: 'phase4_generation_validation_assembly',
    sql: `
-- OpenArt generation jobs. status: draft | estimated | confirmed | submitted | running | succeeded | failed | cancelled | unknown.
-- 'confirmed' + blocked (parallel_limit | insufficient_credits | rate_limited | credit_cap | price_changed | spend_cap) = waiting, resumable.
-- 'unknown' = a submit whose outcome is not known (possibly charged): reconciled through the creation list, never resubmitted blindly.
CREATE TABLE generation_jobs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('image','video')),
  shot_id TEXT, asset_id TEXT, prompt_id TEXT, prompt_version INTEGER, prompt_kind TEXT, profile_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'openart', model TEXT NOT NULL, mode TEXT NOT NULL,
  params TEXT NOT NULL, prompt_text TEXT, refs TEXT, plan TEXT, openart_project_id TEXT, folder_id TEXT,
  estimate_id TEXT, batch_id TEXT, status TEXT NOT NULL, blocked TEXT, blocked_at TEXT,
  credits_est INTEGER, credits_actual INTEGER, credits_approximate INTEGER NOT NULL DEFAULT 1, balance_before INTEGER, balance_after INTEGER,
  creation_id TEXT, resource_ids TEXT, outputs TEXT, take_ids TEXT, seed TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, error TEXT, error_code TEXT, drift TEXT, notes TEXT, raw TEXT,
  submit_started_at TEXT, submitted_at TEXT, finished_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_genjobs_status ON generation_jobs(status);
CREATE INDEX idx_genjobs_shot ON generation_jobs(shot_id);
CREATE INDEX idx_genjobs_estimate ON generation_jobs(estimate_id);
-- an estimate is the price confirmation: submit needs its id; it expires and is single use
CREATE TABLE generation_estimates (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, job_ids TEXT NOT NULL, items TEXT NOT NULL, credits_total INTEGER NOT NULL, balance INTEGER, cap TEXT,
  status TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
);
CREATE TABLE credit_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, job_id TEXT, kind TEXT NOT NULL, credits INTEGER NOT NULL,
  balance_before INTEGER, balance_after INTEGER, approximate INTEGER NOT NULL DEFAULT 1, note TEXT
);
-- reference images already uploaded to OpenArt (content hash + OpenArt project) so they are uploaded once
CREATE TABLE openart_refs (hash TEXT NOT NULL, project_id TEXT NOT NULL, reference TEXT NOT NULL, uploaded_at TEXT NOT NULL, PRIMARY KEY (hash, project_id));
-- continuity validation per take; (take_id, cache_key) is the cache identity, override = the user's accept/reject
CREATE TABLE take_validations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, take_id TEXT NOT NULL, cache_key TEXT NOT NULL, status TEXT NOT NULL, score REAL,
  summary TEXT, checks TEXT NOT NULL, versions TEXT, override TEXT, override_note TEXT, overridden_at TEXT, created_at TEXT NOT NULL,
  UNIQUE (take_id, cache_key)
);
CREATE INDEX idx_validations_take ON take_validations(take_id);
CREATE TABLE assembly_runs (
  id TEXT PRIMARY KEY, status TEXT NOT NULL, scope TEXT, options TEXT, report TEXT, output_rel TEXT, duration REAL, cache_key TEXT, created_at TEXT NOT NULL
);
-- series bible links: a stable id (shared between episodes) to the local asset, with the snapshot imported last (manual edits are detected against it)
CREATE TABLE series_links (
  stable_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, kind TEXT NOT NULL, origin TEXT NOT NULL, bible_hash TEXT, snapshot TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX idx_series_asset ON series_links(asset_id);
`,
  },
];

export function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  const done = new Set(db.all('SELECT version FROM schema_migrations').map((r) => r.version));
  const applied = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.version)) continue;
    db.tx(() => {
      db.exec(m.sql);
      db.run('INSERT INTO schema_migrations(version,name,applied_at) VALUES (?,?,?)', m.version, m.name, new Date().toISOString());
    });
    applied.push(m.version);
  }
  return applied;
}
export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
