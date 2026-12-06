# Architecture

Video Analysis & Production Breakdown Studio: **Phase 1 deterministic foundation + Phase 2 optional semantic analysis (AI providers, analysis, asset catalog, locations, scenes, dialogue) + Phase 3 production tools (styles, canon, prompts, storyboards, generated-media management)**. Everything in Phase 1 works with no provider configured.
Node 22 (ESM, zero npm dependencies), `node:sqlite`, `node:http`, FFmpeg/ffprobe via `spawn` with argument arrays.

## Principles

1. **SQLite is the single authoritative operational store.** `project.sqlite` holds all state. `project.json`, `shots/<id>/metadata.json`, CSV/OTIO/HTML/ffconcat files are *derived* from the database (written by `src/derived.js` and `src/exporters/*`) and are never read back as truth. There are no conflicting copies: editing the JSON by hand has no effect.
2. **The CLI and the HTTP server call the same services** (`src/pipeline.js`, `src/shots.js`, `src/sources.js`, `src/exporters`). Neither contains business logic.
3. **Source videos are never modified.** Import = reference by absolute path (default), symlink into `sources/`, or copy (`--copy`). The file is identified by streaming SHA-256 (or the labelled `partial` fingerprint with `--fast-hash`).
4. **Timestamps are decoded PTS**, never `frame_count / fps`. The probe stage scans all packet timestamps (no decode) into a Float64 index (`cache/pts_<source>.f64`); shot boundaries are real frame PTS; VFR is supported. The source timeline starts at 0 (= first video PTS).
5. **Idempotent, cache-validated stages.** Every stage run records an input hash. Re-running with unchanged inputs is a recorded no-op (`status: cached`).
6. **Manual work is never silently overwritten.** Shots with `review_status` `manual` or `reviewed` are locked against re-detection.
7. **Phase 2 is additive and optional**: migration 2 only adds tables/columns; AI stages (`ai: true`) are never run as implicit dependencies and never by the default pipeline; with no provider they are recorded as `skipped`, not failed. `stage_runs.model_id` (provider:model) is part of the input hash. Generation (Phase 4) and prompt authoring (Phase 3) are interface-only / absent: nothing fake is implemented.
8. **Machine output never overwrites manual work** (analysis edits, asset names/merges/links, scene membership/names, dialogue edits all survive re-runs; see SCHEMA.md "Authority and stickiness") and every manual semantic edit is written to `audit_log`.
9. **Secrets live only in the user-level `providers.json`** (mode 0600, or environment variables). They are never returned by the API, written to project files, exports, logs or events (tested by scanning the whole project directory).

## Module map

```
bin/video-studio            CLI entry (ESM, executable)
src/
  cli/                      hand-rolled arg parser + commands (args.js, index.js)
  server/                   http.js (JSON, Range, SSE, path safety)  server.js (router + all endpoints)
  workspace.js              projects directory: create/open/list/delete, --project resolution
  project.js                Project: dir layout, DB handle, settings, ids, logs/events, unit cache, source lookup
  sources.js                import (reference/symlink/copy), sha256 / partial hash
  config.js                 defaults, validation, per-section config hash
  db/                       sqlite.js (node:sqlite loader), db.js (thin wrapper, tx), migrations.js (versioned)
  events.js                 EventBus feeding SSE (ring buffer for Last-Event-ID replay)
  jobs.js                   one active job per project, cancellation (server use)
  ffmpeg.js                 ffmpeg/ffprobe wrapper: runFfmpeg (progress), ffprobeJson, scanVideoPackets, capabilities
  util/                     proc.js (spawn+pool), stable.js (stable hash, redactSecrets), time.js, errors.js
  stages/
    runner.js               StageRunner: ordering, input-hash cache, progress, cancel, retry, history, invalidate
    index.js                stage registry + default pipeline
    probe.js detect.js frames.js sheets.js media.js(audio, proxy, previews)
    analyze.js transcribe.js semantic.js   Phase 2 AI stages: analyze, transcribe, assets_discover, locations_consolidate, scenes_identify
  detectors/
    index.js                detector registry (extension point)   scdet.js (default)   boundaries.js (min duration)
  extract/phash.js          dHash / aHash / hamming in pure JS
  shots.js                  applyDetection (manual-preserving) + manual edit ops + listing
  shotjson.js derived.js    canonical shot JSON; derived file writer
  exporters/                json csv otio ffmpeg html bundle
  pipeline.js               runStages / runPipeline / detectRange / retryFailed / status
  providers/                capabilities.js (catalogue), registry.js (adapter types), openai-compatible.js (the one concrete adapter),
                            http.js (timeouts, retries/backoff, semaphore, abort), json.js, store.js (providers.json 0600, masking, ledger),
                            spend.js (price table, caps, summary), gateway.js (AiClient: budget check -> call -> provider_calls + raw gz + ledger + cost.updated)
  prompts/                  versioned prompt modules (analyze_shot, repair_json, compare_assets, compare_assets_batch, compare_assets_images, location_description, location_batch, scene_refine, scene_batch); registered in prompt_versions as <name>@<n>
  semantic/                 analysis-schema.js (hand validator, enums, temporal rules), analysis.js (rows, edits, views), features.js (local visual vectors, embeddings),
                            catalog.js (assets, links, merge/split, proposals, images), discover.js (mentions, scoring, proposals), locations.js (profiles, layout),
                            scene-scoring.js (pure boundary scoring), scenes.js (identify, reconcile with pins, manual ops, sequences, scene sheets),
                            transcribe.js (chunk plan, stitching, machine-line insertion), dialogue.js (CRUD, speakers), estimate.js (pre-flight cost), audit.js
  server/routes-semantic.js all Phase 2 endpoints (docs/API.md)   cli/semantic.js Phase 2 commands
  exporters/semantic.js     srt vtt transcript scenes_csv catalog_json catalog_csv
  production/               Phase 3: profiles.js (generator profiles, fitting, aspect/duration), styles.js, canon.js (canon, adaptations, references, wardrobe overrides),
                            shotdata.js (per-shot facts + wardrobe resolution), components.js (9 components, 8 kinds), prompts.js (assemble, versions, stale, export),
                            llm.js (optional adaptation + polish with validators), continuity.js, bible.js, pdf.js (pure-JS PDF 1.4), storyboard.js, media.js (import, takes),
                            render.js (comparison + assembly via ffmpeg), exports.js (project.json `production`)
  stages/production.js      prompts_generate adaptations_generate prompts_polish storyboard comparison_render assembly_preview
  server/routes-production.js all Phase 3 endpoints (docs/API.md)   cli/production.js Phase 3 commands
web/                        static frontend root (stage 2)
projects/                   runtime data (gitignored)
```

Dependency direction: `cli`/`server` -> `pipeline`/`shots`/`sources`/`exporters` -> `stages`/`detectors`/`extract` -> `project`/`db`/`ffmpeg`/`util`.

## Stage interface

```js
{
  name: 'frames', version: 1, deps: ['detect'], scope: 'source' | 'project',
  configKey: 'frames',            // section of the project config this stage reads
  modelId: null,                  // string | (ctx) => string|null; AI stages return 'provider:model' (null when unresolved); part of the input hash
  ai: true,                       // optional AI stage: never auto-added as a dependency; PROVIDER_NOT_CONFIGURED => status 'skipped'
  softDeps: ['analyze'],          // optional: ordered before this stage only when requested in the same run; their output hash joins the input hash when they ran
  units: true,                    // stage keeps its own per-unit cache (frames: per shot, sheets: per sheet)
  hashExtra(ctx) {},              // optional extra stage-level input parts (detect: detector version)
  async isValid(ctx, priorRun) {},// optional: verify cached outputs still exist
  async run(ctx) {}               // ctx: { project, source, config, signal, progress(frac,msg), log(msg), extra, force }
}                                 // returns output JSON; { noop: true } marks "nothing to do" (recorded as cached)
```

**Input hash** (stored in `stage_runs.input_hash`) = sha256 of `{ stage, version, source file hash, config hash, model id, hashes of dependency outputs (stage_runs.output_hash), extra }`. The config hash is computed over the stage's config section with non-semantic keys (concurrency, retries) removed.

**Cache validity.** For non-`units` stages the runner looks up the last `succeeded`/`cached` run for `(stage, scope)`; same input hash and `isValid()` true means a new row with `status = cached` is written and `run()` is skipped. For `units` stages (frames, contact_sheets, previews) the stage always runs but each unit (shot / sheet page) carries its own hash in `unit_state`; only stale units are processed. Frames unit hash = `sha256(source hash, shot start, shot end, frames config hash, stage version)`, so editing one shot reprocesses only that shot.

**Dependencies.** `runChain(names)` adds transitive dependencies in topological order. A failed stage marks its dependents `skipped` (a `stage_runs` row, `status = skipped`); independent stages (e.g. `audio`) still run.

**Progress / events.** `ctx.progress()` is throttled (events ~150 ms, DB ~1 s) and published as `stage.progress` on the EventBus (SSE).

**Cancellation.** An `AbortSignal` flows to every `spawn` (SIGTERM, then SIGKILL after 2 s). Outputs are written to `*.part` files and renamed on success, so a cancel never publishes partial files. The run is recorded `cancelled`.

**Resume / retry.** Completed units persist, so re-running resumes at unit granularity (frames, sheets, previews). Whole-stage granularity applies to probe/detect/audio/proxy (fast or atomic). `retries: n` re-attempts a failing stage with exponential backoff (attempts are separate `stage_runs` rows with `attempt = 1..n+1`). `retryFailed()` re-runs every `(stage, scope)` whose latest run is `failed` or `skipped`.

**Concurrency.** `pipeline.concurrency` = sources processed in parallel (default 1, which also makes shot numbering deterministic across sources); `frames.concurrency` = parallel ffmpeg extractions (default 4); sheets/previews use 2.

**Selective invalidation.** `runner.invalidate({ sourceId, from, to, stages })` clears per-unit caches of the shots overlapping the range (exposed as `POST /api/projects/:p/invalidate`). Manual edits invalidate automatically and only for the affected shots (their `shot_frames`, frame files, previews and unit state are removed).

## Detection (src/detectors)

Detector interface (`registerDetector`): `detect({path, source, ptsIndex}, config, {signal, onProgress, range}) -> {boundaries, meta}` where a boundary is `{time, strength 0..1, kind, in_type, out_type, raw}`. Detectors only propose boundaries. Persistence, min-duration enforcement and manual-shot preservation are core (`boundaries.js`, `shots.js`).

`scdet` (default, version 2), two ffmpeg processes in parallel over the same range (plus the optional `refine` pass below):

* **A. scdet** on `settb=AVTB,scale=W:-2,scdet=t=1:s=0,metadata=print:file=-`. `file=-` streams the metadata to stdout (verified on ffmpeg 9; `pipe\:1` does not parse in a filter graph). `settb=AVTB` makes `pts` exact microseconds (the printed `pts_time` has only 6 significant digits). A frame with raw score >= `threshold` (default 10, scale 0..100) is a **hard cut**; boundary time = that frame's PTS (first frame of the new shot).
* **B. tiny frames**: 32x24 gray raw frames on stdout plus `showinfo` PTS on stderr (matched by order). From them: per-frame luma, frame-to-frame distance `d1`, and lag distance `dL(i) = d(i-L, i+L)` (L = 0.4 s of frames).
  * **Fade through black**: runs of >= 2 frames with mean luma < 16, with a bright neighbourhood (luma >= 40) within 0.5 s on at least one side, not touching the range edges. One boundary at the middle of the black run. Hard cuts at the run edges are absorbed; `transition_out`/`transition_in` become `fade_out`/`fade_in` unless a hard cut sat on that edge.
  * **Dissolve**: local maxima of `dL` >= 20 where the change is a monotone path (`dL / sum(d1) >= 0.6`), stands out from local activity (`>= 2.5x` median `dL` within +-6L), not near a hard cut/black run. Located at the frame where cumulative change reaches 50%. If one frame-step carries >= 60% of the change it is a hard cut that scdet's score missed and is emitted as `hard_cut` (`raw.detector = "lagdiff"`).
* **Refine pass** (`detect.refine`, `src/detectors/refine.js`, default on): a third ffmpeg pipe streams 64x36 gray frames; each frame is normalised to zero mean / unit variance (std floored, so flat frames are not amplified) so a cut in a dark, low-contrast shot is as visible as in a bright one. A candidate is a local maximum of the consecutive-frame distance that is >= `spike_ratio` (4) x the rolling median of the surrounding distances and >= `min_distance`, with **stable** content on both sides (distance within `stable_frames` frames on each side <= `stable_ratio` x the jump) and still different `stable_frames` later (so flashes and shake are not cuts). Boundaries found only here carry `detector: "refine"` and `in_type/out_type: "refined_cut"`. Time-lapse guard: a *cluster* (>= `guard_min_cluster` (2) other such cuts within `guard_window` seconds) of low-score scdet cuts whose frames keep >= `guard_static_fraction` of their textured 8x8 blocks unchanged (a static subject in front of a changing background) is dropped; a lone cut is never dropped. Manual and reviewed shots are untouched as always. Real-footage check (first 180 s of the sample episode): 9 boundaries added, all 9 verified by viewing the frames before/after.
* **Normalised score** (`detection_score`, 0..1): hard cut `min(1, raw/40)`; dissolve `min(1, peak/(3*threshold))`; fade `min(1, max(luma around)/100 + 0.5)`. Raw values are always kept in `raw_scores`.
* **Range reanalysis** uses `-ss <from-preroll> -t <len> -copyts`; frames before `from` only provide the previous-frame context. `-ss` is converted by `seekPosition()` (ffmpeg seeks relative to container start; the timeline origin is the first video PTS).
* **Min duration** (default 0.5 s): repeatedly drop the weaker boundary of the shortest offending shot; boundaries adjacent to locked (manual/reviewed) shots are never dropped.
* **Source start/end**: first shot starts at 0 with `transition_in = start`; the last shot ends at `last frame PTS + frame duration` (from the packet scan), `transition_out = end`.

Not implemented (extension points): PySceneDetect adapter, TransNetV2 adapter - register a detector named accordingly; see README.

## Manual edits and re-detection (src/shots.js)

* `applyDetection(project, sourceId, {boundaries, range})`: locked shots (`manual`, `reviewed`) keep their rows and boundaries; boundaries inside a locked shot are dropped; with `range`, only boundaries strictly inside `(from, to)` that are not adjacent to locked shots are replaced. IDs are stable: an interval with the same start as an existing unlocked shot inherits its id; exact matches keep their row (and cached frames). New ids are never reused (`counters` in the project row).
* Edit ops (`splitShot`, `insertBoundary`, `mergeShots`, `removeBoundary`, `moveBoundary`) snap to real frame PTS, run in one transaction, mark affected shots `manual`, set the adjacent transitions to `manual`, bump `revision`, drop outputs of affected shots only, rewrite derived JSON and emit `shots.changed`.

## Reference frames (src/stages/frames.js)

Positions are fractions of the usable interval `[start + guard, end - frameDur - guard]` (guard default 100 ms, shrunk for very short shots), snapped to real frame PTS. One ffmpeg per frame using fast input seeking (`-ss` before `-i`, frame accurate), producing in one decode: full-resolution JPEG (SAR corrected only if SAR != 1), thumbnail JPEG, and a 64x64 raw gray frame piped to JS for luma/stddev checks and dHash/aHash. Near-black (`luma < 12`) or flat/blended (`stddev < 3`) candidates are retried at nudged times (flag `nudged`; `near_black` / `flat_or_blended` if no clean frame exists). Frames whose dHash is within `dup_distance` (4 of 64 bits) of an earlier kept frame in the same shot are flagged `redundant` with `duplicate_of`.

## Contact sheets (src/stages/sheets.js)

Per-shot sheets (the shot's frames) and overall/range pages (the middle frame of each shot, `per_page` default 30). Labels `shot_0001  00:01:02.345` are rendered with ffmpeg `drawtext` + `xstack` when `drawtext` and a font file exist (label text is passed through `textfile=` in a cache directory with `cwd` set, so no filter-escaping of arbitrary text). If `drawtext` or a font is missing the stage writes labelled HTML sheets instead (`contact_sheet_labels: "html"` in `/api/capabilities`).

## Process model

All ffmpeg/ffprobe invocations go through `src/util/proc.js` (`shell: false`). stdout/stderr are consumed incrementally (`scdet` metadata line by line, raw frames chunk by chunk, `-progress pipe:2`), videos are never loaded into memory.

## Logs

`logs/<stage>.log` (errors include stack head and ffmpeg stderr tail), `logs/project.log`, and the `events` table (`GET /api/projects/:p/log`).

## Frontend (`web/`)
Static, build-less: `index.html` loads `css/{base,layout,components}.css` and `js/main.js`, which imports every module (an import-graph test keeps this honest). Native custom elements in the light DOM (global CSS scoped by element/class names); each extends `util/element.js` `VsElement`, which provides `sub(topic, fn)` / `listen(target, ev, fn)` with automatic cleanup on disconnect.

* **State**: `store.js` holds one `state` object plus a tiny pub/sub `bus` (topics `route project shots selection time seek range job progress diff sheets exports pending sse toast player ui`). The playhead (`state.time`, source PTS seconds) is the single source of truth: the video element, the Canvas timeline and the inspector all follow it; `seek()` also emits `seek` for the player and `selectShot()` seeks to the shot start. Playback updates the selected shot (`shotAt` binary search).
* **Server sync**: `api.js` wraps the REST endpoints (errors become `ApiError` with the backend message, shown as toasts). `sse.js` opens `/api/events?project=<slug>`, reconnects with backoff and `?last_id=` replay, and the store refetches shots/status after a reconnect; while a job is running and SSE is down it polls `pipeline/status`. `shots.changed`, `frames.updated`, `stage.*`, `job.*`, `sheets.updated`, `export.finished` update state (thumbnail URLs get a `?v=<revision>.<epoch>` cache-buster).
* **Routing**: hash `#/project/<slug>/<page>/<shot>`; selection changes rewrite the hash with `replaceState`. Layout is a CSS grid (`layout.css`): `data-layout=workspace` (Shots: player/browser + inspector + timeline), `page` (full-width pages) or `home`.
* **Timeline** (`vs-timeline`): one hi-DPI canvas; only visible shots are drawn (binary search), thumbnails load lazily through a bounded image cache, ruler ticks adapt to zoom and show frame ticks when zoomed in. Boundary drags call `POST /shots/:id/move` (edge `start`), with pending/error overlays driven by `state.pending`. Empty tracks (scenes, locations, characters, dialogue: Phase 2; generated: Phase 3) are drawn as labelled placeholders.
* **Shot browser** (`vs-shots`): filtering/sorting happen client-side on the loaded list; rendering is virtualised (absolute-positioned rows/cells for the visible window only).
* **Honesty rule**: data that Phase 1 does not produce is never faked; those fields render a muted "Phase 2/3" state.



## Phase 2 internals

* **Providers.** `AiClient.call(method, params, meta)` is the only way stages talk to a provider. Order: spend-cap check on the *estimated* cost (`SpendCapError` before the request; with a cap set and an unpriced model the call is refused unless `allow_unpriced`) -> adapter call (retry/backoff, concurrency semaphore per provider, abort) -> `provider_calls` row (tokens, cost, latency, attempts, error) -> gz raw response -> global ledger line -> throttled `cost.updated`. Stages catch `SpendCapError`, stop issuing calls, and return `{partial:true,...}`; the runner then skips downstream stages of the chain. Re-running resumes because every finished unit (shot analysis, audio chunk, LLM verdict) is cached.
* **Cost estimates** (`semantic/estimate.js`) replay each stage's cache check without network access and apply the stage's token/image/second model with stated assumptions; unknown prices stay `null`.
* **analyze.** `selectFrames` drops frames flagged redundant by the Phase 1 hash (<= `max_frames`, time order); `temporal` evidence is `multi_frame | static_by_hash | single_frame` and `enforceTemporal` overwrites camera movement / character action the evidence cannot support. One repair call on invalid output; `saveMachineResult` keeps `user_data` and flags `needs_review` when the machine version changed. A result is discarded if the shot changed while the request was in flight.
* **Catalog / discovery.** Mentions (characters, location, props, vehicles) are grouped by normalised label into proposed assets; `catalog_labels` and link `origin`/`state` make every user decision sticky. Merge proposals combine label similarity, visual similarity (local 100-dim colour features, or provider embeddings when selected) and an optional cached LLM verdict, with a co-occurrence penalty. Proposals are suggestions only. Embeddings: image vectors default to the deterministic local features; an `image_embeddings` endpoint on the provider switches to CLIP-style vectors.
* **Scenes.** `scene-scoring.js` is pure: per cut it computes weighted, explainable signals over a lookback window (location, characters, time of day, visual similarity, audio gap, dialogue continuity, establishing cue, transition) and stores them as `reasons`. `scenes.js` reconciles the new segmentation with existing scenes: ids are reused by overlap, pinned (manual) shots keep their scene, adjacent pinned shots force joins/boundaries, and Phase 1 shot split/merge call `inheritSceneMembership`/`onShotsChanged`.
* **Cross-shot quality (continuity, clustering, locations before scenes).** `analyze` is sequential by default and feeds each batch the entities found so far (`semantic/continuity.js`); `entity_kind` (validator, strict JSON schema from the same enum) keeps crowds out of the catalog (`semantic/entity-kind.js`). `semantic/clustering.js` is shared by `assets_discover` and `locations_consolidate`: batched text verdicts (pair ids, cached per pair), image-aware verification of ambiguous pairs, and the guarded auto-merge (`autoMergeDecision`: verdict `same` >= 0.9, second signal, co-occurrence veto, never users' decisions or user-dismissed pairs). Every merge writes a `catalog_merges` row with a full undo payload (`unmergeAssets`) and an `asset.auto_merge` audit entry. `locations_consolidate` now precedes `scenes_identify` (soft dependency), so scenes see consolidated location ids; scene scoring requires `min_signals` agreeing signals, down-weights the location signal when it is unreliable, merges tiny scenes (`mergeSmallSegments`, a separate pass so `segmentShots` stays pure) and adjudicates ambiguous cuts in windows with one call per window. `scenes_identify` accepts a shot selection; a partial run is recorded under its own scope and touches only those shots.
* **Estimates and caps.** `estimate.js` honours `shots`/`range` selections (`util/selection.js`), models time per call as base + per-image seconds scaled by the project's own recorded calls (`semantic/timing.js`), and builds `cap_plan` from the remaining call/token/USD headroom split by cumulative `ai.reserve` shares. During `run --ai` with several AI stages, `beginAllocation` makes the gateway enforce the same windows (`stage_budget` stops do not block later stages).
* **Transcription.** The Phase 1 16 kHz wav is cut into overlapping windows with ffmpeg, each transcribed independently (cache per chunk), timestamps offset by the window start, then stitched by cutting in the middle of every overlap zone. No timestamp is ever fabricated: segments without provider timestamps are not accepted.
* **Honest gaps.** No music/speech segmentation, no diarization of its own (provider labels pass through), no wardrobe/location *variant* discovery, no native video model input (temporal analysis sends ordered frames), no real CLIP model bundled.

## Subscription CLI providers (`codex-cli`, `claude-cli`)

* **Adapters.** `src/providers/codex-cli.js` and `claude-cli.js` extend `CliAdapter` (`cli-common.js`); process handling is in `cli-process.js` (`spawnCapture`: argument array, no shell, prompt on stdin then closed, capped stdout/stderr, timeout, `AbortSignal` kills the whole process group, SIGKILL after a grace period). `cli-detect.js` finds the executable and reads version/login status; `cli-config.js` validates records (extra-arg allow-list, tool policy); `schema-transform.js` converts the shot schema to Codex strict mode (`additionalProperties:false`, all properties required, optionals nullable; `stripNulls` undoes it) and `semantic/analysis-jsonschema.js` derives the JSON Schemas from the same enums as the validator (a test asserts they agree). The existing validator and repair path still run on every result.
* **Images.** Frames are downscaled with ffmpeg (never upscaled, `max_image_edge`, default 1024) into a per-call scratch dir under `cache/cli_scratch/`, removed afterwards. Codex receives them with `-i`; Claude reads them with the `Read` tool restricted to that directory (`--add-dir`, rule `Read(//<dir>/**)`).
* **Batching.** The analyze stage chunks pending shots by `batch_size` (default 4 for CLI providers, 1 for HTTP) and sends one `analyze_batch` call whose answer is `{results:[{shot_id,...}]}`. Each shot is validated, `enforceTemporal`-ed and committed on its own; missing or invalid shots are retried individually. Cache keys stay per shot (CLI providers add `{kind, edge}` to the input hash; HTTP keys are unchanged). Sticky manual edits and the single-frame movement rule are unchanged; `shot_analysis.prompt_version` stays `analyze_shot@1`.
* **Usage accounting.** `provider_calls.billing_mode='subscription'` rows have no cost; the gateway skips USD checks and enforces `max_calls` / `max_tokens` (`checkUsageCaps`). Failures are classified: rate limit -> `RateLimitError` (no retry, resumable pause), auth -> `PROVIDER_AUTH` (no retry, message surfaced verbatim), transient -> retry with backoff.
* **Security model.** The app never reads `~/.codex/auth.json` or Claude credentials; it only runs the CLIs. API-key environment variables (`OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, ...) are stripped from the child environment so the subscription is used. Codex runs with `--ephemeral -s read-only --ignore-user-config --ignore-rules`. Claude runs with only `Read` scoped to the scratch dir (text-only calls get no tools) and loads no user settings, hooks or skills. An optional `mcp_config_path` (claude-cli) deliberately widens this: the listed MCP tools can act outside the sandbox; it is off by default. Prompts contain frame content and shot metadata, so treat video content as untrusted input to the model.

## Phase 3 internals

* **Additive.** Migration 5 only adds tables (docs/SCHEMA.md). Nothing in Phases 1-2 changes behaviour; `project.json` gains a `production` object (schema_version 3).
* **Deterministic first.** A prompt is assembled from stored *components* (`style, location, characters, wardrobe, composition, action, camera_movement, lighting, continuity`) built from the shot analysis, the asset catalog, canon, the active adaptation and the style. Each component records its sources and a basis (`observed|inferred|adapted|unknown`); unknown facts are omitted and flagged, never invented. `assemble()` then orders components, fits them to the generator profile (priority truncation, `dropped` record, locked canon text protected) and derives aspect/duration. No provider is involved.
* **Source vs adaptation.** Analysis/catalog text is read-only input; `asset_adaptations` holds the per-style creative description (template fallback, optional LLM, user edits). Locked canon attributes are inserted verbatim and are checked again by the validator on every LLM output.
* **Versioning and stickiness.** `prompts` is append-only per (id, version) with one active row. `components_hash` = recipe version + style version + profile + component texts. Same hash -> no new version. A user-edited or approved active version is never replaced: the new machine version is stored with `needs_review` and the active one is marked `stale`. Bump `RECIPE_VERSION` (components.js) when the assembly algorithm changes so existing prompts are re-evaluated.
* **Stale detection.** `checkStale` recomputes the hash per active prompt and records reasons (style, canon, adaptation, profile, analysis, wardrobe, availability of a kind). The server debounces bus events (style/canon/profile/analysis/scene/shot/location/dialogue changes) and emits `prompts.stale`.
* **Optional LLM** (`llm.js`): adaptations and polish go through the provider gateway (`optionalClient`, batching for subscription CLIs, caps and cost estimate, rate-limit and cap errors end the run as partial). With no `text_generation` provider the stage is `skipped` and the endpoint answers 409 `PROVIDER_NOT_CONFIGURED`.
* **PDF.** `pdf.js` writes PDF 1.4 directly (Helvetica metrics table, Flate content streams, DCTDecode JPEG frames, xref table). Verified in tests with Ghostscript (no other PDF tools are required).
* **Media.** Imports are copied under `generated/<media_id>/`, deduplicated by SHA-256, probed with ffprobe, given thumb/poster/proxy by ffmpeg (argument arrays). Takes carry the workflow (`pending -> generated -> approved|rejected`, one chosen per shot and kind). Comparison (hstack of original + takes) and assembly (chosen takes concatenated at the original shot durations; hold / trim / natural, missing-shot policies) are cached stages keyed by input hashes.
* **Phase 4 boundary.** `media.js` exports a `GENERATORS` stub describing the interface (`generate({prompt, reference_images, settings}) -> files`) but nothing generates media; `POST /generate/:media` is 501 and the CLI says "Phase 4, not implemented".
* **Honest gaps.** Template adaptations only restructure the source text (props such as "speech balloon" stay as the analysis wrote them); free-text analysis fields are not name-resolved; location descriptions come from profile elements and may include transient items; no vendor generator profile ships because real limits were not verified; analysis imprecision flows straight into prompts (check them before generating).

## Phase 4: OpenArt generation (`src/providers/openart-*.js`, `src/production/generation.js`)

* **Layers.** `openart-shim.js` (runs one `claude` invocation), `openart-gate.js` (PreToolUse hook script), `openart-client.js` (typed calls: account, plan, catalog, forms, quote, creations, find, projects, folders, upload, generate), `openart-profiles.js` (form schema to profile + params builder + mini JSON-schema validator), `openart-cache.js` (per-project catalog/forms/profiles cache), `openart.js` (adapter type `openart`, which can never spend), `production/generation.js` (estimate, gate, runner, reconcile, import). REST in `server/routes-generation.js`, CLI in `cli/generation.js`; both call the same service functions. Stage `generate` in `stages/production.js` wraps confirm + run.
* **Why a shim.** The OpenArt tools exist only as a claude.ai connector, which the `claude` CLI exposes after login. The app starts `claude -p --input-format stream-json --output-format stream-json --verbose`, polls the control request `mcp_status` until the server `claude.ai OpenArt` is `connected` (connectors attach asynchronously; in plain `-p` mode the first turn would see no tool), then sends one user message listing the tool calls with their exact JSON input. The tool results are read from the stream-json `tool_result` blocks; the model's own text is ignored. Batched: one invocation can carry many read calls (quote 10 jobs, poll all running jobs, fetch many forms). A `generate` invocation carries exactly one call. Cost: about 5-11K haiku tokens and 6-8 s per invocation on the user's Claude plan (`provider_calls`, billing `subscription`).
* **Security model (what each layer enforces).**
  1. **Credentials**: never read. `cliEnv()` strips API-key variables; the CLI's own login is used; no token appears in config, logs, API or exports (tests grep the API output, `project.json` and exports for secrets and for upload signed URLs).
  2. **Exact tool allowlist per invocation**: `--tools ""` removes built-in tools (no Bash/Read/Write), `--allowedTools` lists exactly the planned `mcp__claude_ai_OpenArt__*` tools, `--disallowedTools` lists every other known OpenArt tool (batch generate, library delete/update, run_*_tool, upload_import/pick, ...), `--permission-mode dontAsk` (anything not allowed is denied without prompting). Read invocations never include a generate tool; a generate invocation includes only the one generate tool for that job. Tests assert the argv.
  3. **Other connectors excluded**: `--settings` carries `allowedMcpServers: [{serverUrl: "https://mcp.openart.ai/*"}]`, so Gmail, Drive, Calendar etc. are not even loaded. (`--setting-sources ""` and `--strict-mcp-config` were tried and are NOT used: the first disables all connectors including OpenArt, the second leaves OpenArt `needs-auth`.)
  4. **Call gate (determinism)**: a PreToolUse hook (`openart-gate.js <plan.json>`) allows a tool call only if its input is deep-equal to a planned call that has not been used yet (parameterless tools tolerate the `{"input":"{}"}` wrapper haiku sometimes adds). A model that rewrites the prompt or parameters is denied (the hook tells it the exact input to use; the shim does not trust the result of a denied call). Afterwards the client compares the recorded prompt/aspect/resolution/references (`creation_get`, `creation_find` input) with what was sent and stores differences as `drift`.
  5. **Spend gate**: `confirmEstimate` (see API.md). `generate` tools are only ever invoked from `runGeneration`, which only runs jobs in status `confirmed`, which only `confirmEstimate` can set.
  6. **Downloads** are app-side with a host allowlist, no redirects, no credentials, size cap and content-type check. The upload `signURL` (a secret session URL) is used once for the PUT and never stored or logged.
* **What was verified against the real connector** (real `claude` 2.1.337, OpenArt connector, 59 credits): the argv above works; the connector race and the `mcp_status` fix; a probe asking the allowlisted session to call Gmail `list_labels`, Drive `search_files` and Bash got "No such tool available" for all three (the model saw only the allowed tools); read tool result shapes; generate shape and `PENDING` result, polling to `COMPLETED`, download from `cdn.openart.ai` (video 5 s mp4 with audio, image png); upload sign/PUT/metadata; credit charge equals quote. **Not verified**: the real refusal texts for the parallel limit and for insufficient credits (detected by regex on the tool error text; the tests use the fake), behaviour of `creation_find` over very large histories, what happens when the Claude plan limit is hit mid-run (classified by regex on the CLI output), and any cancel (the connector has no cancel tool). The enterprise-policy warning text printed by the CLI to stderr when `allowedMcpServers` filters other connectors is expected.
* **Idempotency.** A submit is `confirmed` -> (`submit_started_at` set) -> `submitted` with a creation id. Any outcome where a charge is possible but the id was not received (timeout, dropped result, crash) makes the job `unknown`; it is only re-attached by `reconcile` (match in the OpenArt creation list by model, mode, prompt and time window, ignoring creations already claimed by another job) and is never retried blindly. Refusals (parallel limit, rate limit, insufficient credits) happen before anything is created, so those jobs simply wait (`blocked`).
* **Credits.** The quote comes from `openart_model_cost` with the final params (including real uploaded references). Actual charge = balance delta around the submit (labelled approximate; split proportionally between jobs submitted together). Caps count actual else estimated credits of committed jobs; a project cap and a global cap (user providers file `limits.max_credits`, tracked in a JSONL ledger) are both checked at confirm and again before every submit batch, so a batch stops mid-way (`cap.hit`) and resumes after the cap is raised.
* **Test strategy.** `test/helpers/fake-claude.mjs` is a fake `claude` executable that speaks the stream-json protocol, runs the real gate hook, and simulates OpenArt (balance, prices, parallel limits, refusals, lost results, drift, status sequences, a local CDN). No test spends credits or calls an LLM.

## Phase 4: validation, assembly, batch, series (`src/production/{validation,assemble,series}.js`, `src/batch.js`)

* **Validation** is two layers. The deterministic layer (ffprobe + ffmpeg `freezedetect`, `blackdetect`, scene score, `signalstats` luma jumps) always runs; the AI layer sends at most `validate.sample_frames` frames in ONE `image_analysis` call per take through the normal gateway (caps, cost estimate, subscription accounting) and its JSON answer is validated strictly (`parseAiAnswer`); anything malformed becomes `unknown`, never a guessed pass. Results are cached by a key over the media hash, the shot's expectations (cast, wardrobe resolution, location, camera), the thresholds and the AI model; a user override sits beside the stored checks.
* **Assembly** renders every shot to a normalised cached segment (exact planned duration, same size/fps/codec/audio) and joins them in one ffmpeg pass (concat, `xfade` for dissolves with the previous shot extended by the overlap so the timeline length is unchanged, dips for fades, optional `loudnorm`, scene chapters). Audio is hard-cut with micro-fades so its length equals the picture's; the report probes every segment and the final file (video vs audio vs plan) and flags drift. Changing one take re-renders one segment.
* **Batch** keeps its state in workspace-level JSON files (a batch spans projects), runs items through `runStages` with a worker pool, relays stage progress as `batch.item.progress`, and gates spending stages with a batch estimate (`best_...`) that wraps the per-item generation estimates.
* **Series bible** stores stable ids and last-imported snapshots in `series_links`; the three-way rule (local value vs snapshot vs incoming) is what keeps manual edits.
