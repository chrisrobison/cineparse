# SQLite schema (project.sqlite)

One database per project. WAL mode, `foreign_keys=ON`. Defined in `src/db/migrations.js`; applied versions are recorded in `schema_migrations(version, name, applied_at)`. Migrations are append-only. Current version: **3** (`phase1_core`, `phase2_semantic`, `cli_subscription_providers`). Version 3 adds `provider_calls.billing_mode` (`metered` default | `subscription`) and an index on it. Versions 2 and 3 only add columns/tables (existing projects migrate in place on open; nothing is dropped or rewritten).

Timestamps (`start`, `end`, `time`, ...) are **seconds on the source PTS timeline** (0 = first video frame), REAL. Dates are ISO-8601 UTC strings. `*_path` columns are relative to the project directory unless stated.

Legend: **P1** used in Phase 1, **RESERVED** created now, unused until a later phase.

| table | status | purpose |
|---|---|---|
| `schema_migrations` | P1 | applied migrations |
| `project` | P1 | single row (`id='project'`): name, slug, settings JSON (config overrides), counters JSON (id allocation) |
| `sources` | P1 | imported videos + probe results |
| `shots` | P1 | shot ranges (authoritative) |
| `shot_frames` | P1 | reference frames per shot |
| `unit_state` | P1 | per-unit cache state (frames per shot, sheet pages, previews) |
| `stage_runs` | P1 | processing history / cache validity |
| `events` | P1 | event + log record |
| `assets`, `asset_links` | P1 (generated artifacts) / RESERVED (character, location, prop, vehicle kinds) | contact sheets, previews, proxy, audio; Phase 2 library assets |
| `audio_events` | P1 | silence intervals from silencedetect |
| `scenes` | P2 | narrative scenes (extended in v2: `source_id, sequence_id, name_edited, summary_edited, origin, merged_into`) |
| `scene_shots` | P2 | shot -> scene membership (`origin` auto/manual; manual = pinned) |
| `scene_boundaries` | P2 | one row per cut: score, threshold, decision, `reasons` JSON (explanations) |
| `sequences` | P2 | named groups of scenes (`scenes.sequence_id`) |
| `dialogue` | P2 | transcript lines (extended: `character_id, confidence, words, edited, machine_text, kind, language, origin, updated_at`; `speaker` holds the speaker label; `shot_id` is unused: shots are found by time overlap) |
| `speakers` | P2 | (source, speaker label) -> character asset |
| `shot_analysis` | P2 | one row per shot: `machine_data` (validated), `raw` (capped model text), `user_data` (manual edit, wins), `needs_review`, cache hashes, `f_*` filter columns |
| `shot_embeddings` | P2 | cached per-shot vectors (`local-visual-features` or `provider:<id>:<model>`) |
| `catalog_assets` | P2 | asset catalog (10 types; `status` proposed/confirmed/rejected; `merged_into` alias) |
| `catalog_labels` | P2 | normalised mention label -> asset (makes discovery sticky) |
| `catalog_asset_links` | P2 | asset <-> shot links (`origin` auto/manual, `state` active/unlinked tombstone, `mention_key`) |
| `catalog_asset_images` | P2 | asset reference images (`kind` upload/shot_frame) |
| `catalog_merge_proposals` | P2 | merge proposals with score, rationale JSON, method, status |
| `location_profiles` | P2 | stored consolidated location profile + generator |
| `prompt_versions` | P2 | versioned prompt templates actually used (`id = <name>@<n>`; sources in `src/prompts/`) |
| `provider_calls` | P2 | every provider request: provider id, model, capability, stage, unit, tokens, images, audio seconds, `cost` (USD, NULL = unpriced or subscription), `billing_mode` (v3), `cost_basis`, latency, attempts, error, `response_path` (gz raw response) |
| `audit_log` | P2 | every manual semantic edit (actor user/system, op, entity, data) |

The Phase 1 `assets`/`asset_links` tables keep **generated artifacts** (sheets, proxies, audio, previews, scene sheets with `kind='scene_sheet'`); the Phase 2 asset *catalog* uses the `catalog_*` tables (and `/catalog/...` endpoints) to avoid any collision.

**Authority and stickiness (Phase 2).** `shot_analysis.user_data` is never touched by a machine pass; a changed machine version replaces `machine_data` and sets `needs_review`. `catalog_*` rows with `name_edited/description_edited`, `status<>'proposed'`, manual links and tombstones are never overwritten by discovery. `scene_shots.origin='manual'` shots stay in their scene on re-identification. `dialogue.edited/origin='manual'`/`kind='deleted'` (tombstone) rows survive re-transcription. `unit_state` additionally holds per-unit caches for `transcribe` (per audio chunk), `assets_compare` (LLM pair verdicts), `scene_boundary`, `scene_summary`.

## sources
`id` (`video_001`), `filename`, `path_kind` (`external` | `copied` | `symlink`), `abs_path` (external reference or symlink target), `rel_path` (inside project, e.g. `sources/x.mp4`), `original_path`, `size_bytes`, `mtime_ms`, `hash` + `hash_kind` (`sha256` streaming full-content hash, or `partial` = size+mtime+first/last MiB, a fingerprint not a content hash), `probe` (JSON: container, video/audio stream summaries, packet timestamp stats), `duration` (container), `start_time` (timeline origin, first video PTS), `end_time` (last frame PTS + frame duration, relative to origin), `fps_avg`, `fps_r`, `is_vfr`, `frame_count`, `width`, `height`, `sar`, `dar`, `rotation`, `vcodec`, `acodec`, `bit_rate`, `has_audio`, `pts_index` (path of the Float64 PTS file in `cache/`), `created_at`.
Bundles rewrite `path_kind='copied'`, `rel_path`, and null `abs_path`/`original_path`.

## shots
`id` (`shot_0001`, never reused), `source_id`, `idx` (1-based order within source), `start`, `end`, `duration`, `detection_score` (0..1, score of the boundary that starts the shot; 1 for source start and manual boundaries), `transition_in`, `transition_out` (`hard_cut` | `fade_in` | `fade_out` | `dissolve` | `start` | `end` | `manual`), `review_status` (`auto` | `reviewed` | `manual`; the latter two are locked against re-detection), `detector`, `raw_scores` (JSON: detector name/kind and raw numbers, e.g. `{kind:'hard_cut',detector:'scdet',score:29.057,mafd:...}`), `params` (JSON: the detect config used + range), `notes`, `tags` (JSON array), `revision` (bumped when geometry changes), `created_at`, `updated_at`.

## shot_frames
`id` (`shot_0001_f1`), `shot_id` (cascade), `idx`, `role` (`first`, `p25`, `middle`, `p75`, `last`, `pNN`), `time` (actual frame PTS), `target_time` (planned), `path`, `thumb_path`, `width`, `height`, `thumb_width`, `thumb_height`, `luma`, `dhash`, `ahash` (16 hex chars = 64 bit), `redundant`, `duplicate_of` (frame id), `flags` (JSON: `nudged`, `near_black`, `flat_or_blended`), `created_at`.

## unit_state
`(stage, unit_id)` PK, `input_hash`, `status`, `output` JSON, `updated_at`. `frames`/`previews`: unit = shot id. `contact_sheets`: unit = sheet key (`video_001:overall:p1`, `shot:shot_0001`, `video_001:range:a-b:p1`).

## stage_runs
`id`, `stage`, `scope` (source id; `video_001@10-60` for a range detect; `''` for project scope), `stage_version`, `input_hash`, `config_hash`, `model_id` (null in Phase 1), `output_hash`, `deps` (JSON `{depStage: output_hash}`), `status` (`queued` | `running` | `succeeded` | `cached` | `failed` | `cancelled` | `skipped`), `progress`, `message`, `error`, `output` (JSON), `attempt`, `started_at`, `finished_at`.

## events
`id`, `ts`, `level`, `type` (`log`, `stage.*`, `shots.changed`, `source.added`, `export`), `stage`, `run_id`, `data` JSON. Progress ticks are not stored.

## assets / asset_links
`assets(id, kind, name, path, meta JSON, input_hash, created_at, updated_at)`. Phase 1 kinds: `contact_sheet` (id `sheet:<unit key>`, meta `{source_id, kind: overall|shot|range, shots, page, pages, format: jpg|html, cols}`), `preview` (`preview:<shot>`), `proxy` (`proxy:<source>`), `audio` (`audio:<source>`). `asset_links(asset_id, target_type, target_id, role)` links sheets to the shots they contain.

## audio_events
`id`, `source_id`, `kind` (`silence`), `start`, `end`, `duration`, `data` JSON.

## Phase 3 tables (migration 5 `phase3_production`, SCHEMA_VERSION 5)
* `styles(id, name, builtin, current_version, archived, ...)`, `style_versions(style_id, version, data JSON, rendered, data_hash, note)`, `shot_style_overrides(shot_id, style_id)`.
* `asset_canon(asset_id, fields JSON {key:{value,locked}}, version)`.
* `asset_adaptations(id, asset_id, style_id, version, text, author template|machine|user, active, needs_review, approved, source_hash, source_snapshot, style_version, provider, model, usage, parent_version)`; unique (asset, style, version); append-only.
* `canon_references(id, asset_id, source_type shot_frame|upload|generated, source_ref, path, role, is_primary, wardrobe_asset_id, note)`; unique partial index: one primary per asset.
* `wardrobe_overrides(id, character_id, scope_type shot|scene, scope_id, variant_id, text)`; unique (character, scope).
* `prompt_components(target_type, target_id, component, ord, machine_text, text, sources JSON {refs, locked_literals, names}, basis observed|inferred|unknown|adapted, flags, protected_text, enabled, edited, needs_review, hash)`.
* `prompts(id, version, target_type shot|asset, target_id, kind, profile_id, style_id, style_version, components_hash, text, negative_text, status draft|approved|stale, author machine|user, parent_version, active, needs_review, meta JSON)`; primary key (id, version), append-only.
* `media(id, kind, media_type, path, original_name, original_path, size_bytes, hash UNIQUE, mime, width, height, duration, fps, vcodec, acodec, has_audio, probe, thumb_path, poster_path, proxy_path, sidecar, asset_id)`.
* `takes(id, shot_id, media_id, take_no, kind keyframe|video, status pending|generated|approved|rejected, chosen, rating, notes, continuity_notes, prompt_id, prompt_version, generator, model, seed, settings, prompt_text)`.

## Phase 4 tables (migration 7 `phase4_generation_validation_assembly`, SCHEMA_VERSION 7)
* `generation_jobs(id, kind image|video, shot_id, asset_id, prompt_id, prompt_version, prompt_kind, profile_id, provider, model, mode, params JSON (exactly what is sent to OpenArt), prompt_text, refs JSON, plan JSON, openart_project_id, folder_id, estimate_id, batch_id, status, blocked, blocked_at, credits_est, credits_actual, credits_approximate, balance_before, balance_after, creation_id, resource_ids, outputs JSON, take_ids JSON, seed, attempts, error, error_code, drift JSON, notes JSON, raw JSON (capped submit info; never a signed URL), submit_started_at, submitted_at, finished_at, created_at, updated_at)`. `submit_started_at` set and `creation_id` null while `confirmed` means an interrupted submit (becomes `unknown` on restart).
* `generation_estimates(id, kind, job_ids JSON, items JSON, credits_total, balance, cap JSON, status open|used|expired|stale|cancelled, created_at, expires_at, used_at)`.
* `credit_ledger(id, ts, job_id, kind reserve|charge|note, credits, balance_before, balance_after, approximate, note)`. A global JSONL ledger (`credit-ledger.jsonl` beside the user providers file) records reservations across projects for the global cap.
* `openart_refs(hash, project_id, reference JSON, uploaded_at)`: reference images already uploaded to OpenArt (content hash + OpenArt project). Never stores signed upload URLs.
* `take_validations(id, take_id, cache_key, status, score, summary JSON, checks JSON, versions JSON, override accept|reject|null, override_note, overridden_at, created_at; UNIQUE(take_id, cache_key))`: continuity validation results (see API.md "Continuity validation"). The latest row per take is the current one.
* `assembly_runs(id asm_NNN, status running|done|failed|cancelled, scope JSON, options JSON, report JSON (the assembly report, see API.md), output_rel, duration, cache_key, created_at)`. Outputs are files under `generated/assemble/` (`<name>.mp4`, `<name>.ffmetadata`, cached segments in `seg/`).
* `series_links(stable_id PK, asset_id, kind, origin exported|imported|matched, bible_hash, snapshot JSON, updated_at)`: stable series ids; `snapshot` = the values the bible last wrote (name, description, aliases, canon, adaptation), used to detect manual edits on import.
* Batches are NOT in a project database: `<projects root>/.batches/batch_NNN.json` (see API.md "Batches").
* `provider_calls` rows with provider `openart-shim` count the claude calls of the shim (subscription billing, no USD).
* Caches (files, not tables): `cache/openart/catalog.json`, `cache/openart/forms/<model>__<mode>.json`, `cache/openart/profiles.json`, scratch dirs under `cache/openart/scratch` (deleted per call).

## Derived files (not tables)
`project.json` (see INTERCHANGE.md) and `shots/<id>/metadata.json` are regenerated from these tables after edits and stage completion.
