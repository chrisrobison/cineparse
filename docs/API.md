# HTTP API (authoritative contract for the web frontend)

Start: `bin/video-studio serve [--port 8080] [--host 127.0.0.1]`. Default bind is `127.0.0.1`. Everything is JSON unless noted. Base URL examples use `http://127.0.0.1:8080`.

* **Project key** `:p` is the project **slug** (`GET /api/projects` -> `projects[].slug`).
* **Times** are seconds (float) on the source PTS timeline. Request fields named `time`, `from`, `to` accept a number or a string (`"12.5"`, `"01:02.5"`, `"00:01:02.500"`).
* **Long operations** (`detect`, `extract`, `sheets`, `audio`, `proxy`, `previews`, `pipeline/run`, `pipeline/retry`, `export` with `bundle`) return **202** with a `job`; progress and completion arrive over **SSE**; poll `GET .../pipeline/status` as fallback. **One job per project at a time**: starting another returns **409 `BUSY`**. Shot edits, source import, invalidate and project delete are also refused with 409 `BUSY` while a job runs.
* **Cross-origin**: the server rejects non-GET requests whose `Origin` host differs from `Host`, and any request whose `Host` is not `127.0.0.1`/`localhost`/`[::1]` (unless bound to a non-loopback host). Serve the frontend from this server (`web/`), do not use a separate dev origin.

## Errors

Non-2xx responses: `{ "error": { "code": "BAD_REQUEST", "message": "human readable", "details": {...optional} } }`

| status | codes |
|---|---|
| 400 | `BAD_REQUEST`, `BAD_JSON`, `BAD_PATH`, `BAD_NAME`, `NO_VIDEO`, `NOT_A_VIDEO`, `NOT_A_FILE`, `AMBIGUOUS_SOURCE`, `NO_SOURCES`, `UNKNOWN_STAGE`, `UNKNOWN_DETECTOR`, `NOT_PROBED` |
| 403 | `FORBIDDEN` (path outside allowed roots, bad Host/Origin, symlink escape) |
| 404 | `NOT_FOUND`, `FILE_NOT_FOUND`, `NO_JOB` |
| 405 | `METHOD` |
| 402 | `INSUFFICIENT_CREDITS`, `CREDIT_CAP` (generation: balance too low / credit cap would be exceeded) |
| 409 | `BUSY`, `EXISTS`, `CONFLICT`, `SOURCE_MISSING`, and the generation gate: `ESTIMATE_REQUIRED`, `ESTIMATE_UNKNOWN`, `ESTIMATE_EXPIRED`, `ESTIMATE_USED`, `ESTIMATE_STALE`, `PRICE_CHANGED` |
| 413 | `TOO_LARGE` (body > 1 MiB) |
| 416 | (media Range not satisfiable, empty body) |
| 500 | `INTERNAL`, `PROCESS_FAILED`, `STAGE_FAILED` |

## Meta

### `GET /api/health`
`{ "ok": true, "version": "0.1.0", "node": "v22...", "projects_root": "/abs/projects", "time": "ISO" }`

### `GET /api/capabilities`
```json
{ "ffmpeg": "ffmpeg version 9.0.1 ...", "drawtext": true, "font": "/System/Library/Fonts/Supplemental/Arial.ttf",
  "contact_sheet_labels": "drawtext",            // or "html" when drawtext/font unavailable
  "filters": { "scdet": true, "silencedetect": true, "xstack": true },
  "detectors": [ { "name": "scdet", "version": 1 } ],
  "stages": [ { "name": "probe", "version": 1, "deps": [], "scope": "source" }, ... ],
  "default_pipeline": ["probe","detect","frames","contact_sheets"],
  "export_formats": ["json","csv","otio","ffmpeg","html","bundle"],
  "semantic_export_formats": ["srt","vtt","transcript","scenes_csv","catalog_json","catalog_csv"],   // Phase 2, accepted by POST /export
  "ai_stages": ["analyze","transcribe","assets_discover","locations_consolidate","scenes_identify"],
  "provider_capabilities": [ { "name": "image_analysis", "implemented": true, "...": "..." } ],
  "adapter_types": ["openai-compatible"], "interchange_schema_version": 2 }
```
Stage names: `probe`, `detect`, `frames`, `contact_sheets`, `audio`, `proxy`, `previews` (deterministic) and the Phase 2 AI stages `analyze`, `transcribe`, `assets_discover`, `locations_consolidate`, `scenes_identify`. Each `stages[]` entry also carries `soft_deps` (stages that are ordered before it when requested in the same run, but not required) and `ai` (true = may call a provider; never run implicitly as a dependency). Provider-capability objects: `{ name, implemented, ... }` (`speaker_diarization` is passthrough only; `image_generation`/`video_generation` are interface-only placeholders for Phase 4 and cannot be selected).

### `GET /api/fs?path=<abs dir>[&hidden=1]`
Filesystem browser for choosing local videos. Without `path`: `{ path: null, parent: null, roots: [...], entries: [ {name, path, type:"dir"} ] }` (the roots). With `path`:
`{ "path": "/real/abs", "parent": "/abs|null", "roots": [...], "entries": [ {"name","path","type":"dir"}, {"name","path","type":"video","size":123,"mtime":"ISO"} ] }` (dirs first, videos filtered by extension, dotfiles hidden unless `hidden=1`).
**Restriction**: the symlink-resolved path must lie inside the allowed roots: `$VIDEO_STUDIO_ROOTS` (colon separated) or by default the user's home, the server's working directory, the OS temp dir and `/Volumes`. Otherwise **403**. The same roots gate `POST .../sources`.

## Projects

### `GET /api/projects`
`{ "projects": [ { "name", "slug", "created_at", "updated_at", "schema_version", "sources": 1, "shots": 370, "duration": 1294.89 } ] }` (most recently updated first)

### `POST /api/projects`  -> 201
Body `{ "name": "My Show", "sources": [ { "path": "/abs/video.mp4", "mode": "reference|symlink|copy", "hash": "full|fast" } ] }` (`sources` optional; entries may be plain path strings). If any import fails the project is removed and the error returned. 409 `EXISTS` if the slug exists.
Response: the project view (below) plus `"added": [ {...source, "duplicate": false} ]`.

### `GET /api/projects/:p`  -> project view
```json
{ "project": { "name","slug","created_at","updated_at","schema_version":1,"sources":1,"shots":370,"duration":1294.89 },
  "sources": [ <Source> ],
  "config": { "probe":{}, "detect":{...}, "frames":{...}, "sheets":{...}, "audio":{...}, "proxy":{...}, "previews":{...}, "pipeline":{...} },
  "job": { "running": false, "job": null, "history": [ <Job> ] } }
```

### `DELETE /api/projects/:p`  -> `{ "deleted": "slug" }` (removes the project directory; 409 while a job runs)

### `GET /api/projects/:p/config` -> `{ "config": {...effective config...} }`
### `PUT /api/projects/:p/config`
Body `{ "config": { "detect": { "threshold": 8 } } }` (or the sections object directly). **Deep-merged** into the project defaults and persisted. Unknown sections/keys -> 400 with `details.allowed`. Returns `{ "config": {...effective...} }`. Emits SSE `config.changed`.
Config defaults:
```json
{ "probe": {},
  "detect": { "detector": "scdet", "threshold": 10, "width": 320, "min_duration": 0.5, "preroll": 1,
              "fades": { "enabled": true, "black_luma": 16, "min_black_frames": 2, "contrast_luma": 40 },
              "dissolves": { "enabled": true, "threshold": 20, "lag_seconds": 0.4, "path_ratio": 0.6, "contrast": 2.5 } },
  "frames": { "positions": [0,0.25,0.5,0.75,1], "guard_ms": 100, "thumb_width": 320, "jpeg_quality": 2, "hash": "dhash",
              "dup_distance": 4, "min_luma": 12, "min_stddev": 3, "retries_per_frame": 3, "concurrency": 4 },
  "sheets": { "per_page": 30, "columns": 6, "cell_width": 320, "per_shot": true, "overall": true, "label_size": 14 },
  "audio": { "sample_rate": 16000, "silence_db": -35, "silence_min": 0.5 },
  "proxy": { "height": 480, "crf": 26, "preset": "veryfast", "audio_bitrate": "96k" },
  "previews": { "format": "mp4", "max_seconds": 3, "width": 320, "fps": 12 },
  "pipeline": { "concurrency": 1, "retries": 0 } }
```

## Sources

`<Source>`:
```json
{ "id": "video_001", "filename": "x.mp4", "path_kind": "external|copied|symlink", "path": "...", "original_path": "...",
  "size_bytes": 37221384, "hash": "<64 hex>", "hash_kind": "sha256|partial",
  "duration": 1294.93, "start_time": 0, "end_time": 1294.89, "fps_avg": 29.97, "fps_r": 29.97, "is_vfr": false, "frame_count": 38808,
  "width": 480, "height": 360, "sar": 1, "dar": 1.3333, "rotation": 0, "video_codec": "h264", "audio_codec": "aac", "bit_rate": 229950,
  "has_audio": true, "probe": { ... } , "has_proxy": false, "created_at": "ISO",
  "browser_playable": true, "video_url": "/media/<p>/video/video_001", "proxy_url": null }
```
`duration`, `end_time`, `fps_*`, `is_vfr`, `frame_count` are `null` until the `probe` stage has run. `end_time` is the true end of the last frame (use it as the timeline length).

* `GET /api/projects/:p/sources` -> `{ "sources": [ <Source> ] }`
* `GET /api/projects/:p/sources/:s` -> `{ "source": <Source> }`
* `POST /api/projects/:p/sources` body `{ "path": "/abs/video.mp4", "mode": "reference|symlink|copy", "hash": "full|fast" }` -> **201** `{ "source": <Source>, "duplicate": false }`, or **200** with `"duplicate": true` when the same content hash is already in the project. Errors: 404 `FILE_NOT_FOUND`, 403 outside roots, 400 `NOT_A_VIDEO` / `NO_VIDEO`. The file is validated with ffprobe and hashed (streaming SHA-256) synchronously; large files make this call slow. No uploads: the path is server-side.

## Shots

`<Shot>`:
```json
{ "id": "shot_0083", "source_id": "video_001", "index": 78,
  "start": 299.299, "end": 300.533567, "duration": 1.234567,
  "start_timecode": "00:04:59.299", "end_timecode": "00:05:00.534", "start_frame": 8970, "end_frame": 9007,
  "detection_score": 0.424975, "transition_in": "hard_cut", "transition_out": "hard_cut",
  "review_status": "auto", "detector": "scdet",
  "raw_scores": { "kind": "hard_cut", "detector": "scdet", "score": 16.999, "mafd": 17.009 },
  "params": { "...detect config..." : 0, "range": null },
  "notes": "", "tags": [], "revision": 2,
  "thumbnail_url": "/media/<p>/shots/shot_0083/frames/03_middle.thumb.jpg",   // null until frames exist
  "frames": [ <Frame> ],                                                         // omitted when ?frames=0
  "created_at": "ISO", "updated_at": "ISO" }
```
`<Frame>`: `{ id, idx, role ("first"|"p25"|"middle"|"p75"|"last"|"pNN"), time, target_time, path, url, thumb_path, thumb_url, width, height, thumb_width, thumb_height, luma, dhash, ahash, redundant (bool), duplicate_of (frame id|null), flags ([] | "nudged" | "near_black" | "flat_or_blended") }`.
`transition_*` in `hard_cut | fade_in | fade_out | dissolve | start | end | manual`; `review_status` in `auto | reviewed | manual` (`reviewed`/`manual` shots are locked against re-detection). Shot ids are stable and never reused but not necessarily in time order after re-detection or splits; **order by `start`/`index`**. `index` is 1-based within the source and renumbered after edits.

### `GET /api/projects/:p/shots`
Query: `source`, `from`, `to` (shots overlapping the time window), `review_status`, `transition` (matches in or out), `min_duration`, `max_duration`, `q` (substring of id/notes/tags), `has_frames` (`true|false`), Phase 2 filters (all optional, ANDed; they read the *effective* analysis, i.e. a user edit wins over the machine version): `location` (substring of the location label), `character`, `prop` (substring), `time_of_day`, `framing`, `angle`, `movement`, `lighting`, `interior_exterior` (exact enum values, see below), `has_analysis` (`true|false`), `analysis_status` (`ok|error`), `needs_review` (`true|false`), `asset` (catalog asset id, active links only), `scene` (scene id), `unassigned` (`true` = shots without a scene), `limit` (default 500, max 5000), `offset`, `frames=0` (omit frames for light listings).
-> `{ "total": 370, "limit": 500, "offset": 0, "shots": [ <Shot> ] }` ordered by source then start.

### `GET /api/projects/:p/shots/:id` -> `{ "shot": <Shot> }` (404 if unknown)

### Edits (all synchronous, 409 `BUSY` during a job, 400 on invalid input, 404 unknown shot)
Edited shots become `review_status: "manual"`; adjacent transitions become `"manual"`; the frames/previews of affected shots are deleted (re-create with `POST .../extract`); SSE `shots.changed` is emitted. Times snap to the nearest real frame PTS.

| request | body | response |
|---|---|---|
| `PATCH /shots/:id` | any of `{ "review_status": "auto|reviewed|manual", "notes": "text", "tags": ["a"] }` | `{ "shot": <Shot> }` (no invalidation) |
| `POST /shots/:id/split` | `{ "time": 3.0 }` (must be strictly inside the shot) | `{ "shots": [ <left (keeps id)>, <right (new id)> ] }` |
| `POST /shots/:id/merge` | `{ "direction": "next" \| "prev" }` (default `next`) | `{ "shot": <merged, keeps the earlier shot's id>, "removed": ["shot_id"] }` |
| `POST /shots/:id/move` | `{ "edge": "start" \| "end", "time": 3.2 }` (moves the boundary shared with the previous/next shot; must stay strictly between the neighbours' outer edges) | `{ "shots": [ <a>, <b> ] }` |
| `POST /boundaries` | `{ "source": "video_001", "time": 9 }` (`source` optional when the project has one) | **201** `{ "shots": [left, right] }` |
| `POST /boundaries/remove` | `{ "source": "video_001", "time": 9 }` (boundary at that frame; merges with previous) | `{ "shot": <merged>, "removed": [ids] }` |

## Processing (all -> **202** `{ "job": <Job> }`)

Common body fields: `source` (one id) or `sources` (array) - optional; omitted = all sources (single-source ops like `detect` need `source` when the project has several, else 400 `AMBIGUOUS_SOURCE`); `config`: **sectioned** overrides for this run only, e.g. `{ "detect": { "threshold": 8 } }` (validated like PUT config; anything else is 400); `persist: true` additionally stores `config` as project defaults; `force: true` ignores caches.
Dependencies are run automatically (`detect` runs `probe` first, etc.).

| endpoint | body extras | notes |
|---|---|---|
| `POST /detect` | `range`: `{ "from": 10, "to": 60 }` or `"10-60"` | full detect, or **range re-detection**: replaces only non-locked shots whose boundaries lie inside the range; needs an existing full detection. |
| `POST /extract` | `shots`: `["shot_0001", ...]` | reference frames + thumbnails + hashes; only stale shots are processed. |
| `POST /sheets` | `range`: `{ "from_shot": "shot_0010", "to_shot": "shot_0050" }` | contact sheets (per-shot + overall pages, or a range). |
| `POST /audio` | | 16 kHz mono wav + silence intervals. |
| `POST /proxy` | | H.264/AAC faststart proxy (`proxies/<source>.mp4`); then `Source.proxy_url` is set and `/media/<p>/video/<id>` serves it when the source is not browser playable. |
| `POST /previews` | `shots`, `config: {previews: {format: "gif"}}` | animated per-shot previews (`shots/<id>/preview.mp4|gif`). |
| `POST /pipeline/run` | `stages` (default `["probe","detect","frames","contact_sheets"]`), `force` (`true` or array of stage names), `retries`; Phase 2: `ai` (bool), `dry_run` (bool), `max_cost_usd`, `allow_unpriced` | full or partial pipeline. **The default run never calls a provider.** `ai: true` appends the five AI stages (`analyze, transcribe, assets_discover, locations_consolidate, scenes_identify`) and first computes a cost estimate: refuses with **402 `COST_LIMIT`** (no job is created; `error.details.estimate` carries the estimate) when the estimated cost exceeds `max_cost_usd`, or the remaining spend-cap budget, or is unknown while `max_cost_usd` is set (unless `allow_unpriced`). `dry_run: true` returns **200** `{ "dry_run": true, "stages", "ai_stages", "deterministic_stages", "estimate": <Estimate>|null, "note" }` and runs nothing. AI stages without a configured provider are reported as `skipped` (see Phase 2), never `failed`. |
| `POST /pipeline/retry` | `retries` | re-run every stage whose latest run is `failed`/`skipped`. |
| `POST /invalidate` | `{ "source", "from", "to", "stages": ["frames","contact_sheets","previews"] }` -> **200** `{ "invalidated_shots": [ids], "stages": [...] }` | selective cache invalidation for shots overlapping the range (synchronous, not a job). Next `extract`/`sheets` rebuilds only those. |

`<Job>`: `{ "id": "a1b2c3d4", "kind": "pipeline|detect|extract|sheets|audio|proxy|previews|retry|export-bundle|analyze|transcribe|assets_discover|locations_consolidate|scenes_identify|scene_sheets", "status": "running|finished|finished_with_errors|failed|cancelled", "started_at": "ISO", "finished_at": "ISO|null", "results": null | [ { "stage","scope","status":"succeeded|cached|failed|skipped","run_id","error" } ], "error": null | "message" }`.

* `POST /api/projects/:p/pipeline/cancel` -> `{ "job": <Job> }` (aborts ffmpeg; 404 `NO_JOB` if idle). Final status `cancelled`.
* `GET /api/projects/:p/pipeline/status` ->
`{ "stages": [names], "default_pipeline": [...], "latest_runs": [ { "id","stage","scope","status","progress","message","error","attempt","started_at","finished_at" } ] (latest per stage+scope), "failed": [ { "id","stage","scope","error" } ], "running": bool, "job": <Job>|null, "history": [ <Job> (last 20, newest first) ] }`
* `GET /api/projects/:p/stage-runs?stage=&scope=&status=&limit=100` -> `{ "runs": [ { "id","stage","scope","stage_version","input_hash","config_hash","model_id","output_hash","deps":{},"status","progress","message","error","output":{},"attempt","started_at","finished_at" } ] }` (newest first). `status: "cached"` = skipped because inputs were unchanged.
* `GET /api/projects/:p/log?limit=100&since=<event id>&type=` -> `{ "events": [ { "id","ts","level","type","stage","run_id","data" } ] }` (oldest first among the returned).

## Assets, sheets, exports

* `GET /api/projects/:p/assets[?kind=]` and `GET /api/projects/:p/sheets[?kind=overall|shot|range]` -> `{ "assets"|"sheets": [ { "id","kind","name","path","url","meta","created_at","updated_at","links":[{target_type,target_id,role}] } ] }`. Contact sheet `meta`: `{ source_id, kind, shots:[ids], page, pages, format:"jpg"|"html", cols }`; `url` is `/media/<p>/contact-sheets/...`.
* `POST /api/projects/:p/export` body `{ "format": "json|csv|otio|ffmpeg|html|bundle" }` -> **200** `{ "format", "path": "/abs", "rel": "exports/shots.csv", "url": "/media/<p>/exports/shots.csv" | null, "files": [...]|undefined }` (`ffmpeg` writes a directory `exports/ffmpeg/`, `url` null); `bundle` -> **202** `{job}`; on completion `job.results` is the result object `{ format, path, rel, url, files }` (not an array) and `GET /exports` lists `bundle-<slug>-<ts>/`. Custom `out` paths are rejected over HTTP.
* `GET /api/projects/:p/exports` -> `{ "exports": [ { "name","type":"file|dir","size","mtime","url" } ] }`

## Media (GET/HEAD only)

| URL | content |
|---|---|
| `/media/<p>/video/<source_id>[?quality=auto\|source\|proxy]` | the video, **HTTP Range supported** (`206`, `Content-Range`, `Accept-Ranges: bytes`, suffix and open ranges, `416` when unsatisfiable). `auto` (default) serves the proxy only if it exists and the source is not browser-playable (h264/vp8/vp9/av1 + aac/mp3/opus/vorbis in mp4/mov/webm/mkv). The server resolves the path from the source id; arbitrary paths are never served. |
| `/media/<p>/shots/<shot_id>/frames/01_first.jpg` | full-resolution frame (`Frame.url`) |
| `/media/<p>/shots/<shot_id>/frames/01_first.thumb.jpg` | thumbnail (`Frame.thumb_url`, `Shot.thumbnail_url`) |
| `/media/<p>/shots/<shot_id>/thumbnail.jpg` | shot thumbnail copy |
| `/media/<p>/shots/<shot_id>/preview.mp4` or `.gif` | animated preview (after `previews`) |
| `/media/<p>/contact-sheets/<name>.jpg` (`.html`) | contact sheets |
| `/media/<p>/audio/<source_id>.wav`, `/proxies/<id>.mp4`, `/exports/<file>` | other generated media |

Only the directories `proxies audio shots scenes assets contact-sheets transcripts generated exports` are served. `project.sqlite`, `sources/`, `cache/`, `logs/` and anything outside are never exposed; `..`, encoded `..`, backslashes and NUL are rejected (400/403/404) and symlink targets are re-checked against the project root. Image/media responses carry `ETag` and `Cache-Control: no-cache` (frames change when shots are edited; append `?v=<shot.revision>` if you want to bust caches yourself).

Static frontend: any other `GET` path is served from `web/` (`/` -> `web/index.html`; extension-less unknown paths fall back to `index.html` when it exists; a small notice page is shown when `web/index.html` is missing).

## Server-Sent Events: `GET /api/events[?project=<slug>]`

`Content-Type: text/event-stream`. Each message:
```
id: 42
event: stage.progress
data: {"id":42,"type":"stage.progress","project":"sample","ts":"2026-12-04T02:56:43.053Z","data":{...payload...}}
```
`id` is a global monotonic counter; reconnect with the `Last-Event-ID` header (or `?last_id=`) to replay up to the last 500 events. A `: ping` comment is sent every 15 s. First message: `event: hello` with `data: {"type":"hello","ts","last_id","project"}` (not part of the ring buffer). With `?project=` only that project's events are delivered; without it all projects (`project` field says which).

| event | payload `data` |
|---|---|
| `project.created` / `project.deleted` | `{ name, slug }` / `{ slug }` |
| `config.changed` | `{ config }` |
| `source.added` | `{ id, filename }` |
| `job.started` / `job.finished` / `job.failed` / `job.cancelled` | `<Job>` |
| `pipeline.started` | `{ stages, sources }` |
| `pipeline.finished` | `{ stages, results: [ {stage,scope,status,run_id,error} ] }` |
| `pipeline.failed` / `pipeline.cancelled` | `{ stages, error }` |
| `stage.started` | `{ stage, scope, run_id, attempt }` |
| `stage.progress` | `{ stage, scope, run_id, progress: 0..1, message }` (throttled ~150 ms) |
| `stage.finished` / `stage.cached` | `{ stage, scope, run_id, output }` (`cached`: `{stage, scope, run_id}` when skipped by hash) |
| `stage.failed` | `{ stage, scope, run_id, error, attempt, will_retry }` |
| `stage.cancelled` | `{ stage, scope, run_id }` |
| `shots.changed` | `{ op: "split\|merge\|move\|update\|detect", source_id, affected:[ids], removed:[ids], created:[ids] }` (detect: `{op, source_id, total, created, changed, removed, preserved_manual, range}`) - refetch the shot list |
| `shots.invalidated` | `{ source_id, shots:[ids], stages }` |
| `frames.updated` | `{ source_id, shots:[ids] }` - frames (re)generated |
| `sheets.updated` | `{ source_id, sheets:[keys] }` |
| `export.finished` | `{ format, rel }` |
| `stage.skipped` | `{ stage, scope, run_id, reason, code: "PROVIDER_NOT_CONFIGURED" }` - an AI stage had no provider; not an error |
| `cost.updated` | `{ call_id, stage, capability, provider, model, status: "ok\|error\|cancelled", cost_usd (null = unpriced), tokens_in, tokens_out, project_total_usd, project_month_usd, global_total_usd, global_month_usd }` (throttled to ~5/s; always sent for failed calls) |
| `spend.cap_hit` | `{ scope: "project\|global", period: "total\|monthly", limit, spent, estimated (null if unknown), reason: "cap\|price_unknown", stage }` |
| `analysis.updated` | `{ shot_id, status?, needs_review?, user_edited?, reverted? }` - refetch `GET /shots/:id/analysis` |
| `assets.changed` | `{ op: "create\|update\|confirmed\|rejected\|proposed\|merge\|split\|link\|unlink\|image_add\|image_remove\|proposal_accept\|proposal_dismiss\|discover", ids:[asset ids], ... }` - refetch the catalog |
| `catalog.proposals` | `{ open: <number of open merge proposals> }` |
| `locations.updated` | `{ ids:[location asset ids] }` |
| `scenes.changed` | `{ op: "identify\|create\|move\|split\|merge\|update\|delete\|sequence", ids:[scene ids], ... }` - refetch scenes |
| `job.estimated` / `job.confirmed` / `job.submitted` / `job.progress` / `job.succeeded` / `job.failed` / `job.cancelled` / `job.unknown` / `job.blocked` / `job.drift` | **generation events, see Phase 4.** Payload has `source: "generation"`. NOTE: `job.failed` and `job.cancelled` are ALSO emitted for the project job lifecycle (payload `<Job>`, no `source` field): tell them apart by `data.source === "generation"` |
| `validation.updated` | `{ take_id, shot_id, status?, ai?, override? }` (Phase 4 continuity validation) |
| `credits.updated` / `credits.warning` / `cap.hit` | generation credit events (Phase 4) |
| `dialogue.changed` | `{ op: "transcribe\|add\|update\|delete\|speaker", ids:[dialogue ids], source_id }` |

Phase 2 note: a `stage.finished` for an AI stage that stopped on a spend cap has `output.partial: true` and `output.message`; the matching `pipeline.finished.results[]` item then has `partial: true`.

A typical frontend loop: open SSE for the project; on `shots.changed`/`frames.updated`/`sheets.updated` refetch `GET /shots`; on `stage.progress` update bars; on `job.*` refresh `pipeline/status`.

## Phase 2: semantic analysis (providers, analysis, catalog, locations, scenes, dialogue)

**Design rules the UI can rely on**

* **Everything works without a provider.** AI stages (`analyze`, `transcribe`, `assets_discover`, `locations_consolidate`, `scenes_identify`) are *optional*. When a stage needs a provider that is not selected/configured, its stage run ends with `status: "skipped"`, `error`/`message` = `"provider not configured for <capability>: <reason>"` and a `stage.skipped` SSE event; the job still ends `finished` (not failed). Downstream stages of the same run are skipped with an explanatory message. `scenes_identify` and `assets_discover` (edits) work with no provider at all; `scenes_identify` then uses only the signals it has (visual similarity, transitions, audio gaps, dialogue if present) and says which in each boundary's `reasons`.
* **Database authoritative, manual edits sticky.** Machine output never overwrites a manual edit. Re-running a stage keeps: analysis edits (a new machine version is stored beside them and flagged `needs_review`), asset names/descriptions/status/merges/links, scene membership/names/summaries, dialogue text/speaker edits and deletions. Edits are allowed while a job runs (they are atomic and the machine pass never clobbers them); they do not return 409.
* **Provenance.** Every analysis leaf is `{ "value": ..., "basis": "observed" | "inferred" | "unknown", "note"?: string }`. Enum fields are normalised by code (synonyms mapped, unknown values become `unknown` with a warning). Camera movement and character action require temporal evidence (>= 2 distinct frames): a single still always yields `unknown` regardless of what the model claimed.
* **Costs.** Every provider call is stored (`provider_calls`: tokens, cost in USD from the configurable price table, latency, error, compressed raw response). A model with no price gives `cost_usd: null` (never guessed). Spending caps (project and global, total and monthly) are enforced *before* every call; hitting one stops the stage with `output.partial = true` and is resumable (finished work is cached).
* Ids: `character_001`, `location_001`, `prop_001`, `vehicle_001`, ... (assets), `scene_001`, `sequence_001`, `dialogue_001`. IDs are never reused. Merged asset/scene ids stay resolvable (`GET` on a merged id returns the survivor in `resolved_id`; `GET /catalog/aliases`).
* Errors use the standard envelope. Additional codes: `402 COST_LIMIT` (pre-flight), `409 EXISTS` (provider id taken), `501 NOT_IMPLEMENTED`.

### Providers (user level, shared by all projects)

Config file: `$VIDEO_STUDIO_HOME/providers.json` (default `~/.config/video-studio/providers.json`, mode 0600). API keys can instead come from the environment (`api_key_env` or `VIDEO_STUDIO_KEY_<ID>`; env wins). **No endpoint, export, log or event ever returns a key**: `api_key` is returned as `"********"`, headers as masked values; sending `"********"` back on update keeps the stored key.

`<Provider>`:
```json
{ "id": "openai", "type": "openai-compatible", "name": "OpenAI", "base_url": "https://api.openai.com/v1",
  "api_key": "********", "has_api_key": true, "key_source": "file|env|none", "api_key_env": null,
  "capabilities": ["image_analysis","text_generation","speech_transcription","text_embedding","image_embedding"],
  "models": { "image_analysis": "gpt-4o-mini" },                       // default model per capability
  "prices": { "gpt-4o-mini": { "input_per_1m": 0.15, "output_per_1m": 0.6, "per_image": null, "per_minute": null, "per_call": null }, "*": {} },  // USD; "*" = fallback
  "json_mode": "auto|json_schema|json_object|none",                    // auto: json_schema -> json_object -> plain text, learned per adapter
  "token_param": "max_tokens|max_completion_tokens", "omit_temperature": false,
  "timeout_ms": 120000, "max_retries": 2, "retry_base_ms": 500, "concurrency": 4, "max_upload_mib": 24,
  "headers": { "X-Org": "********" },
  "image_embeddings": { "path": "/embeddings_image", "style": "data_url_array|jina_objects" } }   // optional CLIP-style endpoint
```
`base_url` includes the version prefix (`.../v1`). A provider may only declare implemented capabilities (`image_analysis, text_generation, text_embedding, image_embedding, speech_transcription`); `image_embedding` requires `image_embeddings`. `video_analysis` (no portable API), `image_generation`, `video_generation` (Phase 4) are interface-only; `speaker_diarization` is passthrough (labels are used only if the transcription response really contains `segment.speaker`, otherwise `"unknown"`).

| endpoint | body / result |
|---|---|
| `GET /api/providers` | `{ "providers": [<Provider>], "adapter_types": ["openai-compatible"], "capabilities": [...], "global_limits": { "total_usd": null, "monthly_usd": null }, "config_dir": "/abs" }` |
| `POST /api/providers` -> 201 | `<Provider>` fields (`id` `[a-z0-9][a-z0-9_-]{0,39}` and `base_url` required) -> `{ "provider": <Provider> }`; 400 invalid, 409 `EXISTS` |
| `GET /api/providers/:id` | `{ "provider": <Provider> }` (404) |
| `PUT /api/providers/:id` | partial update (merged over the stored record) -> `{ "provider": <Provider> }` |
| `DELETE /api/providers/:id` | `{ "deleted": id }` |
| `POST /api/providers/:id/test` | calls `GET <base_url>/models`: `{ "ok": bool, "status": 200\|401\|null, "latency_ms", "message", "auth_ok": bool\|null, "models": [ids]\|null }` (always 200; failures are in `ok:false`, with the key redacted from `message`) |
| `GET /api/ai/limits`, `PUT /api/ai/limits` `{ "limits": { "total_usd": 50, "monthly_usd": 10 } }` | global caps (`null` = none), stored in providers.json; spending across all projects is summed from an append-only ledger in the same directory |

#### Subscription CLI providers (`codex-cli`, `claude-cli`)

Two extra provider types run the vendor's official CLI and use its own OAuth login (ChatGPT / Claude subscription) instead of an API key. `kind` is accepted as an alias of `type`. The app only spawns the CLI (argument arrays, no shell); it never reads, copies or stores the CLI's credentials, and `api_key` / `base_url` are rejected for these types. Provider fields:

```json
{ "id": "codex", "type": "codex-cli", "kind": "codex-cli", "billing_mode": "subscription",
  "command": null,                       // absolute path; null = find "codex" / "claude" on PATH
  "model": null,                         // null = CLI default (no --model flag)
  "capabilities": ["image_analysis","text_generation"],   // embeddings, transcription, diarization are rejected
  "batch_size": 4, "concurrency": 1, "max_image_edge": 1024,   // shots per call; frames downscaled by ffmpeg (null/0 = original)
  "timeout_ms": 180000, "max_retries": 1, "retry_base_ms": 2000,
  "overhead_tokens": 15000, "seconds_per_call": 10,            // estimate inputs (claude-cli defaults 5000 / 8)
  "extra_args": [],                      // allow-listed only: codex -c model_reasoning_effort|model_verbosity|model_reasoning_summary=..., claude --effort
  "allowed_tools": ["Read"],             // claude-cli only; Read/Glob/Grep unless mcp_config_path is set
  "mcp_config_path": null }              // claude-cli only; absolute existing file; off by default
```

* `GET /api/providers/detect?kind=codex-cli|claude-cli&command=<path>` -> `{ "detected": [ { kind, label, installed, path, version, logged_in: bool|null, auth_method, plan, detail, billing_warning, checked_at } ], "by_provider": { "<id>": <same> } }`. Runs `--version` and the CLI's own status command; never returns tokens, e-mail or organisation. `billing_warning` is set when the CLI is signed in with an API key (that would bill the API, not the subscription).
* `POST /api/providers/:id/detect` -> the same object for one stored provider.
* `POST /api/providers/:id/test` for CLI types does a real tiny round trip: `{ ok, installed, logged_in, latency_ms, usage: {input_tokens, output_tokens}, rate_limited, message }`. It consumes a little subscription quota.
* `GET /api/providers` also returns `cli_kinds`.
* Limits (`GET/PUT /api/ai/limits`, `PUT /api/projects/:p/ai` `limits`) accept `max_calls` and `max_tokens` (integers or `null`) next to `total_usd` / `monthly_usd`, per project and global. Subscription calls have no USD cost and are checked against these two instead; hitting one throws `SPEND_CAP` with `details.metric` = `calls` or `tokens`.
* Spend: `<Spend>.subscription` = `{ "project": {calls, tokens_in, tokens_out}, "global": {calls, tokens} }`; `by_model` rows and `/ai/calls` rows carry `billing_mode` (`metered` | `subscription`); subscription calls have `cost: null` and are not counted as `unpriced`.
* Estimate (`POST /api/projects/:p/ai/estimate`): subscription stages report `cost_usd: null` (never `0`), `billing_mode`, `est_seconds`; `calls = ceil(pending / batch_size)`; tokens include `overhead_tokens` per call. `total` adds `billing` (`subscription|metered|mixed|none`), `subscription` (`{calls, tokens}`), `est_seconds`; the estimate adds `usage_caps` and `within_usage_caps`.
* Stage output `stopped` is `spend_cap | usage_cap | rate_limited` (status stays `succeeded` with `partial: true`, resumable by re-running). A CLI rate-limit message pauses the run (event `stage.rate_limited`); an auth failure (for example `oauth_org_not_allowed`) fails the run once with the CLI's message verbatim and is not retried.

### Per-project AI selection, cost, spend

* `GET /api/projects/:p/ai` -> `{ "selection": { "<capability>": { "provider": "id", "model": "name" } }, "resolved": [ { "capability", "selected": {provider,model}|null, "configured": bool, "reason": string|null, "price_known"?: bool } ], "limits": { "total_usd", "monthly_usd" }, "spend": <Spend> }` (`resolved` lists every selectable capability: `image_analysis, text_generation, text_embedding, image_embedding, speech_transcription`).
* `PUT /api/projects/:p/ai` body `{ "selection"?: { "image_analysis": { "provider": "openai", "model": "gpt-4o-mini" }, "text_generation": null, ... }, "limits"?: { "total_usd": 5, "monthly_usd": null } }` -> same shape as GET. `selection` **replaces** the whole selection (omit or `null` a capability to unselect it); a missing `model` falls back to the provider's `models[capability]`. Unknown capability -> 400. The selection is also visible in `config.ai.selection` (ids and model names only).
* `GET /api/projects/:p/ai/spend` -> `<Spend>`:
```json
{ "month": "2026-12",
  "project": { "total_usd": 0.0123, "month_usd": 0.0123, "calls": 12, "unpriced_calls": 0, "tokens_in": 9000, "tokens_out": 3000 },
  "global":  { "total_usd": 1.2, "month_usd": 0.4, "calls": 120 },
  "by_model": [ { "provider", "model", "capability", "calls", "tokens_in", "tokens_out", "cost_usd": null|number, "errors" } ],
  "limits": { "project": { "total_usd": null, "monthly_usd": null }, "global": { "total_usd": null, "monthly_usd": null } } }
```
* `GET /api/projects/:p/ai/calls?stage=&capability=&status=&provider=&limit=100&offset=` -> `{ "calls": [ { id, provider, model_id, capability, stage, unit_id, status: "ok|error|cancelled", tokens_in, tokens_out, images, audio_seconds, cost (USD|null), cost_basis, latency_ms, attempts, error, response_path, response_bytes, created_at } ] }` (newest first).
* `GET /api/projects/:p/ai/calls/:id` -> `{ "call": {...}, "response": { "request": {summary, no image bytes}, "response": <provider JSON>, "text", "error" } | null }` (stored gzip-compressed in `cache/provider_calls/<id>.json.gz`, capped at 512 KiB, with `{truncated:true}` when larger).
* `POST /api/projects/:p/ai/estimate` body `{ "stages"?: [ai stage names] (default all five), "sources"?: [ids], "shots"?: [ids | "shot_0003-shot_0010" | "3-10"], "range"?: "10-60" (seconds; shots that START inside [from,to)), "force"?: bool }` -> **200** `<Estimate>` (400 for a non-AI stage, 404 for an unknown shot). The selection narrows every stage (`selection: { shots, of, filtered }` is echoed), the time model is per call: `base + seconds_per_image x images` (codex ~105 s for a 4-shot call with ~13 images), scaled by the ratio actual/predicted over this project's recorded calls, so `est_seconds` follows the batch size and the number of frames:
```json
{ "stages": [ { "stage": "analyze", "capability": "image_analysis", "configured": true, "provider": "openai", "model": "gpt-4o-mini",
                "calls": 370, "input_tokens": 1200000, "output_tokens": 259000, "images": 1500, "audio_seconds": 0,
                "units": { "shots_total": 370, "to_analyze": 370, "cached": 0, "no_frames": 0 },
                "assumptions": ["...human readable..."], "cost_usd": 0.33 | null, "price_known": true } ],
  "total": { "calls", "input_tokens", "output_tokens", "images", "audio_seconds", "cost_usd": number|null, "cost_usd_known_part", "unpriced_stages": [] },
  "currency": "USD", "unconfigured": [ { "stage", "capability" } ], "resolved": [...], "spend": <Spend>,
  "remaining_budget_usd": null|number, "within_caps": true|false|null, "note": "...",
  "selection": { "shots": 53, "of": 407, "filtered": true },
  "cap_plan": { "has_caps": true, "exceeds": true, "remaining": { "calls": 30, "tokens": null, "usd": null }, "needed": {...},
                "stages": [ { "stage": "analyze", "fits": false, "short_of": ["calls"], "calls": { "need": 14, "window": 16, "used_before": 0 } } ],
                "wont_fit": ["assets_discover"], "message": "Estimate exceeds the remaining cap (...): assets_discover will not fully fit and will stop PARTIAL. ..." | null } }
```
`cap_plan` (all caps: project/global calls, tokens, USD) divides the remaining headroom between the stages by cumulative `ai.reserve` shares (a stage may also use what earlier stages left, but cannot starve later ones) and lists the stages that will not fit entirely. `POST /pipeline/run` with `ai:true` returns the same text as `cap_warning: { message, wont_fit, cap_plan }` next to `job` (the run still starts; it stops PARTIAL and is resumable). The web UI shows `cap_plan.message` as a banner in the estimate dialog.
Only work that is still pending is counted (cached units cost nothing). `cost_usd: null` means an unpriced model; never a guess. The estimate performs no network calls.

### Running AI stages (all -> **202** `{ "job": <Job> }`)

Common body: `sources`/`source` (analyze, transcribe), `shots` (ids, `a-b` ranges; analyze and scenes_identify honour it), `range` (`"10-60"` seconds; same stages), `force` (bool), `config` (per-run overrides, sectioned: `analyze`, `transcribe`, `assets`, `locations`, `scenes`), `persist` (save `config`), `allow_unpriced` (bool: proceed under a spend cap with an unpriced model), `dry_run` (bool: **200** `{ "dry_run": true, "estimate": <Estimate> }` instead of a job).

| endpoint | stage | notes |
|---|---|---|
| `POST /api/projects/:p/analyze` | `analyze` | needs `image_analysis`. Per shot: picks <= `analyze.max_frames` (default 5) frames in time order after dropping frames flagged redundant by the perceptual hash, sends them with the versioned prompt, validates (hand-written strict validator), repairs **once** on invalid output (text-only call), else stores the error (`status:"error"`, raw kept, nothing stored as truth). Cached per shot by (frames hash, shot boundaries, prompt version, model, config hash). Concurrency `analyze.concurrency` (2). |
| `POST /api/projects/:p/transcribe` | `transcribe` | needs `speech_transcription`; uses the Phase 1 wav (runs `audio` first). Overlapping windows (`transcribe.chunk_seconds` 600, `overlap_seconds` 5, shortened to stay under `max_upload_mib`), stitched in the middle of each overlap. Per-chunk cache => resumable after a cap/cancel. Existing manual dialogue is kept. Sources without audio: no-op. |
| `POST /api/projects/:p/catalog/discover` | `assets_discover` | deterministic grouping; crowd entries (`entity_kind: crowd`) never become character assets (one `Crowd` background element or nothing, `assets.crowd`), single-shot `extra`s are skipped (`assets.extra_policy`). Ambiguous pairs get text verdicts **batched** (`assets.llm_batch_size` pairs per call, pair ids) and, when an `image_analysis` provider is selected, an image-aware second look (reference frames, `assets.image_verify_pairs` pairs per call). With an LLM, a verdict `same` with confidence >= `assets.auto_merge_confidence` (0.9) **and** (characters/locations) the second signal (visual similarity >= `assets.auto_merge_visual`, or the two never share a shot; sharing a shot is a hard veto) is merged automatically and recorded as `auto_merged` (see *Auto-merges*). Never overrides a user decision; with no LLM nothing is merged. Location pairs are merged in `locations_consolidate`. |
| `POST /api/projects/:p/locations/consolidate` | `locations_consolidate` | runs **before** scenes: location merge proposals are image-verified in batches and auto-merged under the rules above (text verdict alone is never enough for a location when an image provider exists); profiles are rebuilt, descriptions written `locations.llm_batch_size` locations per call (else deterministic). |
| `POST /api/projects/:p/scenes/identify` | `scenes_identify` | deterministic scoring over **consolidated location ids** + shot visual similarity + character overlap + audio/dialogue/transition; a boundary needs the score AND `scenes.min_signals` (2) agreeing signals (evidence >= `signal_evidence`); the location signal is down-weighted (`location_unreliable_scale`) and not counted when nearly every shot has its own location (`location_max_unique_ratio`). Scenes shorter than `min_scene_shots` AND `min_scene_seconds` are merged across the weaker boundary (reason `min_length`). Optional text model: ambiguous cuts adjudicated in windows (`llm_window` per call), summaries `llm_batch` per call. `shots`/`range` re-identify only that part (other shots and manual pins untouched; recorded under its own run scope). Works with no provider. |
| `POST /api/projects/:p/scenes/sheets` | (job `scene_sheets`) | body `{ "scenes"?: [ids], "force"?: bool }`; one contact sheet per scene (`scenes/<scene_id>.jpg`, same renderer as Phase 1). |

Stage dependencies: `analyze` <- `frames`; `transcribe` <- `audio`; `assets_discover` <- `analyze`; `locations_consolidate` <- `assets_discover`; `scenes_identify` <- `frames`, soft: `analyze, assets_discover, locations_consolidate, audio, transcribe`. AI stages are never run implicitly as a dependency of a deterministic stage. When an upstream stage was skipped, failed or stopped on a cap, downstream stages of the same run are skipped.

`stage_runs`/`job.results[]` items for a capped stage: `{ stage, scope, status: "succeeded", partial: true, message: "stopped: project total spending cap reached ... re-run to resume" }`; `stage_runs.output` has `{ partial: true, stopped: "spend_cap", cap: {scope,period,limit,spent,estimated,reason,stage}, analyzed, cached, calls_skipped_cap, ... }`. Re-running resumes (only unfinished units call the provider). `stopped` is `spend_cap | usage_cap | rate_limited | stage_budget`; `stage_budget` means the stage used its `ai.reserve` share of a multi-stage `run --ai` and does **not** block the later stages. `GET /pipeline/status` has `partial: [ { stage, scope, run_id, stopped, message, resume } ]` where `resume` is the one-line instruction (e.g. `raise the call/token cap, then re-run: video-studio analyze (finished units are cached; only the rest is done)`); the CLI prints it as `PARTIAL ...` lines.

### Shot analysis

`<Analysis>` (the `analysis` / `machine` / `user` value; every leaf is `<Tag> = {value, basis, note?}`):
```json
{ "schema_version": 1, "shot_id": "shot_0001",
  "description": <Tag text>,
  "location": { "label": <Tag>, "candidate_id": "location_003|null (derived from the catalog)", "interior_exterior": <Tag>, "view_direction": <Tag>,
                "architecture": [<Tag>], "furniture": [<Tag>], "entrances_exits": [<Tag>],
                "spatial_relations": [ { "subject": "desk", "relation": "left_of", "object": "door", "basis": "observed|inferred" } ] },
  "characters": [ { "label": <Tag>, "character_id": "character_002|absent (derived)", "position": <Tag>, "expression": <Tag>, "action": <Tag>, "wardrobe": <Tag> } ],
  "camera": { "framing": <Tag enum>, "angle": <Tag enum>, "movement": <Tag enum>, "lens_category": <Tag enum> },
  "lighting": { "type": <Tag enum>, "quality": <Tag enum>, "direction": <Tag enum> },
  "time_of_day": <Tag enum>, "props": [<Tag>], "vehicles": [<Tag>], "foreground": <Tag>, "background": <Tag>, "visual_effects": [<Tag>], "confidence": 0.0-1.0|null }
```
Enums (`unknown` is always allowed): `framing` extreme_wide, wide, full, medium_wide, medium, medium_close, close_up, extreme_close_up, over_the_shoulder, insert; `angle` eye_level, low, high, overhead, dutch; `movement` static, pan, tilt, zoom, dolly, tracking, handheld, crane; `lens_category` wide, normal, telephoto, macro, fisheye; `lighting.type` natural, artificial, mixed, practical, neon, firelight, moonlight; `lighting.quality` hard, soft, high_key, low_key, flat, dramatic; `lighting.direction` front, back, side, top, bottom, ambient, mixed; `time_of_day` dawn, morning, day, afternoon, dusk, night; `interior_exterior` interior, exterior, mixed; `spatial_relations[].relation` left_of, right_of, in_front_of, behind, next_to, opposite, above, below, inside.

`<AnalysisView>` (all analysis endpoints):
```json
{ "shot_id": "shot_0001", "exists": true, "status": "ok|error", "error": null|"...",
  "analysis": <Analysis> | null,        // EFFECTIVE version = user edit if present, else machine
  "machine": <Analysis> | null, "user": <Analysis> | null, "user_edited": false, "user_edited_at": null,
  "needs_review": false,                // a newer machine version exists beside a user edit
  "stale": { "boundaries": false, "frames": false, "prompt": false, "model": false|null, "any": false } | null,   // would a re-run recompute it? (model: null when no provider is selected)
  "meta": { "provider": "openai", "model": "openai:gpt-4o-mini", "prompt_version": "analyze_shot@1", "analyzed_at": "ISO", "input_hash": "...",
            "evidence": { "temporal": "multi_frame|static_by_hash|single_frame", "frames_sent": 3, "frame_ids": [], "frames_total": 5, "frame_times": [], "repaired": false, "warnings": [] } },
  "warnings": ["camera.angle: normalised \"eye level\" -> eye_level"] }
```
When no analysis exists: `{ "shot_id", "exists": false, "status": null, "analysis": null, "machine": null, "user": null, "user_edited": false, "needs_review": false, "stale": null, "error": null }`.

* `GET /api/projects/:p/shots/:id/analysis` -> `<AnalysisView>` (404 unknown shot).
* `PUT /api/projects/:p/shots/:id/analysis` body `{ "analysis": <full Analysis> }` or `{ "patch": { ...partial deep-merged onto the effective version... } }` -> `<AnalysisView>` + `validation_warnings: []`. Validated like model output: structural errors -> **400** `{ error: { code: "BAD_REQUEST", details: { errors: [...] } } }`; unknown enum values are normalised to `unknown` with a warning. A patch needs an existing analysis (else send a full document).
* `POST /api/projects/:p/shots/:id/analysis/review` body `{ "action": "keep" | "accept" }` -> `<AnalysisView>`: `keep` = clear the review flag and keep my edit; `accept` = drop my edit and use the new machine version.
* `DELETE /api/projects/:p/shots/:id/analysis/edit` -> `<AnalysisView>` (drop the user edit, back to the machine version; 400 if none).
* `GET /api/projects/:p/analysis?source=&status=&needs_review=&user_edited=&limit=500&offset=` -> `{ "analyses": [<AnalysisView>] }` (only shots that have a row; use `GET /shots?has_analysis=false` for the rest).
* Derived file: `shots/<id>/analysis.json` (`{schema:"video-studio.shot-analysis", derived:true, analysis, machine, meta, raw: {text}|null, ...}`); edits to it are ignored.

#### Continuity (analyze)

Analyze batches are **sequential** by default (`analyze.continuity_sequential`), because each batch now receives a running *known entities* list built from the analyses of earlier shots: canonical character/location/prop labels with short visual descriptors (up to `continuity_max_characters` 20 / `locations` 16 / `props` 10) and up to `continuity_ref_images` (3) reference frames of the most frequent named characters, placed after the shot frames (`analyze_batch@2`, `analyze_shot@2`). The model is told to reuse an existing label exactly if it is the same entity and to emit `entity_kind` (`named | recurring | extra | crowd`; optional) so unnamed groups become one `crowd` entry. Optional `analyze.cast: [{ name, description?, images?: [paths] }]` seeds canonical names. Trade-off: sequential batches cost wall-clock time (no concurrency) in exchange for far fewer fragmented assets; set `continuity_sequential: false` for speed (batches then do not see each other) or `continuity: false` for the old behaviour. The cache key contains only the coarse inputs (`continuity` on/off, `continuity_epoch`, `cast`) through the analyze config hash, never the evolving list, so a new label never invalidates earlier results; bump `continuity_epoch` to force a re-analysis with the full context.

### Asset catalog

Types: `character, wardrobe_variant, location, location_variant, interior_set, exterior_set, prop, vehicle, creature, background_element`. Status: `proposed` (machine-found, unreviewed), `confirmed`, `rejected` (hidden from lists/scenes, but remembered so discovery never re-proposes it). `origin`: `discovered | manual | split`. Discovery only proposes `character, location, prop, vehicle`; `wardrobe_variant, location_variant, interior_set, exterior_set, creature, background_element` exist as manual-only types (no automatic variant discovery is implemented).

`<Asset>`:
```json
{ "id": "character_001", "type": "character", "name": "Fry", "description": "", "status": "proposed|confirmed|rejected",
  "name_edited": false, "description_edited": false, "origin": "discovered|manual|split", "parent_id": null, "merged_into": null,
  "meta": {}, "created_at": "ISO", "updated_at": "ISO",
  "images": [ { "id": 1, "kind": "upload|shot_frame", "path": "assets/characters/character_001/001.jpg", "url": "/media/<p>/assets/characters/character_001/001.jpg", "shot_id": null, "frame_id": null, "note": null, "created_at": "ISO" } ],   // upload = user file; shot_frame = a Phase 1 frame (send shot_id/frame_id, no body)
  "thumbnail_url": "...|null",
  "stats": { "shots": 3, "screen_time_seconds": 4.5,                         // DERIVED from the active shot links, never stored
            "first_appearance": { "shot_id", "source_id", "start" } | null, "last_appearance": { "shot_id", "source_id", "start", "end" } | null },
  "children": ["location_005"] }
```
`GET /catalog/assets/:id` additionally has (`detail`): `links: [ { shot_id, role: "appears|setting|present", confidence, basis, bbox, origin: "auto|manual", state: "active|unlinked", start, end, duration, source_id, thumbnail_url } ]` (`unlinked` = a tombstone: the user removed an automatic link and discovery must not recreate it), `aliases: [merged ids]`, `proposals: [<Proposal>]` (open ones involving it), `labels: [normalised labels that resolve to this asset]`.

`<Proposal>`: `{ id (int), type, a: { id, name, type, status, thumbnail_url, shots }, b: {...}, score: 0..1, rationale: { label_similarity, visual_similarity|null, visual_kind: "local-visual-features|provider-embedding", co_occurring_shots: [], matched_labels: [], weights, factors: ["human readable"] }, method: "deterministic|llm", llm_verdict: null|{ verdict: "same|different|uncertain", confidence, reason }, status: "open|accepted|dismissed", dismissed_by: null|"user"|"llm", created_at, updated_at }`. **Proposals never merge anything by themselves.** Two characters that appear in the same shot are heavily penalised (they cannot be the same person).

| endpoint | notes |
|---|---|
| `GET /catalog/assets?type=&status=&q=&parent_id=&include_merged=true` | -> `{ "assets": [<Asset>], "types": [...] }` (merged assets are hidden unless `include_merged=true`; `rejected` ones are included unless you filter by `status`) |
| `POST /catalog/assets` -> 201 | `{ type, name, description?, parent_id? }` -> `{ "asset": <Asset detail> }`; always `origin:"manual"`, `status:"confirmed"` |
| `GET /catalog/assets/:id` | `{ "asset": <Asset detail>, "resolved_id": "survivor id" }` (a merged id returns the merged asset with `merged_into` set; use `resolved_id`) |
| `PATCH /catalog/assets/:id` | `{ name?, description?, parent_id? }` -> `{ "asset": <Asset> }` (rename/description edits are sticky) |
| `POST /catalog/assets/:id/confirm` / `/reject` / `/restore` | -> `{ "asset": <Asset detail> }` (`restore` = back to `proposed`) |
| `POST /catalog/assets/:id/merge` | `{ "from": "<asset id>" }` -> `{ "asset" }`: `from` becomes an alias of `:id` (same type required), links/images/labels move over; both audited |
| `POST /catalog/assets/:id/split` | `{ "shots": [ids], "name"?, "role"? }` -> **201** `{ "source": <Asset>, "created": <Asset> }`: moves the links of those shots to a new asset (sticky) |
| `POST /catalog/assets/:id/link` / `unlink` | `{ "shot": id, "role"?, "confidence"?, "basis"? }` / `{ "shot": id, "role"? }` -> `{ "asset": <Asset detail> }`; manual links are sticky; unlinking an automatic link leaves a tombstone |
| `POST /catalog/assets/:id/images?filename=ref.jpg&note=&shot_id=&frame_id=` | **raw image bytes as the request body** (`Content-Type: image/*`, max 15 MiB, validated by magic bytes: jpeg/png/webp/gif), **or no body with `frame_id=<frame id, e.g. shot_0001_f2>`** to reference an existing frame (it is copied; `kind: shot_frame`; unknown frame is 404, neither bytes nor `frame_id` is 400) -> **201** `{ "image": {id,kind,path,url,shot_id,frame_id,note,created_at} }`; stored under `assets/<characters|locations|props|vehicles|<type>s>/<id>/NNN.ext` |
| `DELETE /catalog/assets/:id/images/:imageId` | -> `{ "removed": imageId }` (row and file) |
| `GET /catalog/assets/:id/history?limit=100` | audit trail `[ { id, ts, actor: "user|system", op, entity_type, entity_id, data } ]` |
| `GET /catalog/proposals?status=open&type=&asset=` | `{ "proposals": [<Proposal>] }` (highest score first) |
| `POST /catalog/proposals/:id/accept` | `{ "keep"?: "a" \| "b" }` -> `{ "asset": <survivor> }` (merges the pair; survivor = `keep`, default `a`; 409 if not open) |
| `POST /catalog/proposals/:id/dismiss` | -> `{ "proposal": <Proposal> }`; stays dismissed across re-discovery |
| `GET /catalog/aliases` | `{ "aliases": { "<merged id>": "<survivor id>" } }` |
| `GET /catalog/auto-merges?status=auto_merged\|kept\|undone\|merged\|all&kind=auto\|manual&limit=` | the **recently auto-merged** review list, newest first: `{ "merges": [ { id, kind, status, type, target: {id,name,type,status}, from: {...}, evidence: { verdict: {verdict, confidence, reason, verified_by?}, signals: [...], label_similarity, visual_similarity }, created_at, updated_at } ] }` |
| `POST /catalog/auto-merges/:id/undo` | restores the merged asset (links, images, labels, aliases, children, names) exactly as before -> `{ merge, target, restored }`; the pair is recorded as **user-dismissed** so it is never proposed or auto-merged again (404 unknown, 409 already undone) |
| `POST /catalog/auto-merges/:id/keep` | accept the merge: status `kept`, leaves the review list -> `{ merge }` |
| `POST /catalog/assets/:id/unmerge` | `{ "from": "<asset id>" }` or `{ "merge_id": n }` -> same as undo for any merge made by this version (manual merges included) |

### Locations

* `GET /api/projects/:p/locations` -> `{ "locations": [ { "asset": <Asset>, "profile": <LocationProfile> } ] }` (non-rejected, non-merged assets of types `location, location_variant, interior_set, exterior_set`).
* `GET /api/projects/:p/locations/:id` -> `{ "asset": <Asset detail>, "profile": <LocationProfile> }` (400 if the asset is not a location type).

`<LocationProfile>`:
```json
{ "asset_id": "location_001", "name": "Planet Express office", "shots": 3, "appearances": 3, "analyzed_shots": 3,
  "views": [ { "shot_id", "source_id", "start", "end", "thumbnail_url", "analyzed", "framing", "angle", "movement", "interior_exterior", "time_of_day", "lighting": {"type","quality","direction"}, "view_direction" } ],
  "reference_views": [ <view> (distinct angle/framing/time combinations, max 12) ],
  "organized": { "by_camera_angle": { "eye_level": ["shot_0001"] }, "by_framing": {}, "by_time_of_day": {}, "by_interior_exterior": {}, "by_lighting": {}, "by_view_direction": {} },
  "elements": { "architecture": [ { "label", "shots": [ids], "count", "basis": "observed|inferred" } ], "furniture": [], "entrances_exits": [] },
  "layout": null | { "status": "tentative", "elements": [ { "id": "e1", "label": "desk", "kind": "door|window|furniture|architecture", "status": "observed|inferred|unobserved", "shots": [ids] } ],
                     "relations": [ { "a": "e1", "relation": "left_of", "b": "e2", "basis": "observed|inferred", "count": 2, "shots": [ids] } ],
                     "conflicts": [ { "a", "b", "relation", "note" } ], "notes": ["..."] },
  "layout_reason": "insufficient evidence for a layout: need at least 2 distinct spatial relations between at least 3 distinct elements; found 0 ..." | null,
  "description": "text", "description_by": "deterministic|<provider:model>", "stale": false, "updated_at": "ISO|null", "input_hash": "..." }
```
`layout` is **only** built from spatial relations reported in shot analyses (thresholds `locations.min_relations` 2 and `locations.min_elements` 3); otherwise `layout: null` with `layout_reason`. No coordinates or scale are ever implied. Element `status`: `observed` = listed as seen, `inferred` = listed but only inferred, `unobserved` = appears only inside a relation. `appearances` = number of separate runs of consecutive shots (a location revisited in non-adjacent shots is one location with several appearances). `description_by` says whether the text came from the text model or the deterministic template (the model is only given the extracted facts and must not add any).

### Scenes and sequences

`<Scene>`:
```json
{ "id": "scene_001", "name": null, "summary": null, "source_id": "video_001", "sequence_id": null, "origin": "auto|manual", "merged_into": null,
  "name_edited": false, "summary_edited": false,
  "shot_ids": ["shot_0001"], "shot_count": 6, "start_shot_id", "end_shot_id", "start": 0, "end": 7.2, "duration": 7.2, "start_timecode": "00:00:00.000", "end_timecode": "00:00:07.200",
  "location": { "asset_id", "name", "shots" } | null, "locations": [ { "asset_id", "name", "shots" } ], "characters": [ { "asset_id", "name", "shots" } ], "dialogue_lines": 12,
  "pinned_shots": [ids],        // membership set by hand: re-identification keeps these in this scene
  "boundary_before": { "score": 0.71, "threshold": 0.5, "decision": "boundary|continue", "reasons": [<Reason>] } | null,   // the cut before the scene's first shot
  "thumbnail_url": "...|null", "contact_sheet_url": "/media/<p>/scenes/scene_001.jpg|null", "created_at", "updated_at",
  "shots": [ { "id", "start", "end", "duration", "membership": "auto|manual", "boundary_before": { "score", "decision", "reasons" } | null } ]   // only with ?detail=1 and in single-scene responses
}
```
`<Reason>`: `{ "signal": "location|characters|time_of_day|visual|audio|dialogue|establishing|transition|llm|manual", "weight": 0.3, "available": true, "evidence": 0..1|null, "detail": "human readable" }`. `evidence` is how strongly the signal says "a new scene starts here" (1 = strong); `available:false` signals are excluded from the weighted mean (a missing signal never dilutes the score). `score = sum(weight*evidence)/sum(weight of available signals)`; `decision = boundary` when `score >= threshold` (`scenes.threshold`, default 0.5) unless a dialogue line spans the cut (forced join). Shots are compared with the last `scenes.lookback` (4) shots of the open scene, and a cut to an unseen location is softened when the *next* shot returns to the open scene's location/look, so A-B-A-B intercutting stays one scene. `llm` reasons appear when the text model adjudicated a near-threshold cut (confidence >= `scenes.llm_min_confidence`). `manual` reasons mean the decision comes from a user edit or from pinned shots.

| endpoint | notes |
|---|---|
| `GET /scenes?source=&sequence=&include_merged=true&detail=1` | `{ "scenes": [<Scene>] (by source, start), "unassigned_shots": <count> }` |
| `POST /scenes` -> 201 | `{ "shots": [ids (one source)], "name"?, "summary"? }` -> `{ "scene": <Scene detail> }` (moves those shots into a new scene, pinned) |
| `GET /scenes/:id` | `{ "scene": <Scene detail>, "resolved_id" }` |
| `PATCH /scenes/:id` | `{ name?, summary?, sequence_id? }` (`null` clears; user text is never overwritten by the model) -> `{ "scene" }` |
| `DELETE /scenes/:id` | `{ "deleted", "unassigned_shots": [ids] }` |
| `POST /scenes/:id/move-shots` | `{ "shots": [ids] }` -> `{ "scene" }`; shots (and their unmoved neighbours) become pinned. A scene left empty is removed. |
| `POST /scenes/:id/split` | `{ "at_shot": id }` -> **201** `{ "scenes": [<Scene>, <Scene>] }` (the new scene starts at `at_shot`; 400 at the first shot) |
| `POST /scenes/:id/merge` | `{ "from": scene id }` -> `{ "scene" }` (`from` stays resolvable via `resolved_id`) |
| `GET /scenes/boundaries?source=&decision=boundary|continue` | `{ "boundaries": [ { shot_id, prev_shot_id, source_id, score, threshold, decision, reasons } ] }` one per cut (keyed by the shot AFTER the cut) |
| `GET /scenes/unassigned` | `{ "shots": [ { id, source_id, start, end } ] }` (new shots created by Phase 1 edits wait for the next `scenes_identify`) |
| `GET/POST /sequences`, `PATCH/DELETE /sequences/:id` | `<Sequence>` = `{ id: "sequence_001", name, summary, scene_ids, start, end, created_at, updated_at }`; POST `{ name, summary?, scene_ids? }` -> 201 `{ "sequence" }`; PATCH `{ name?, summary?, scene_ids? }`; lists are `{ "sequences": [...] }` |
| `GET /sequences/proposals` | `{ "proposals": [ { scene_ids, reasons: [...], note } ] }` runs of consecutive scenes sharing a location or characters (suggestions only) |

Phase 1 interplay: `POST /shots/:id/split` makes the new shot join the scene of the shot it was split from; `merge` keeps the earlier shot's scene; shots created by re-detection are unassigned until `scenes_identify`; scenes left without shots are removed (their audit entry stays).

### Dialogue and speakers

Dialogue is independent of shots (lines span cuts). A line's shots are computed by time overlap (`with_shots=1` adds `shot_ids`; `shot=<id>` filters lines overlapping a shot). Audio time = timeline time. **Not implemented / not claimed:** music-vs-speech segmentation and speaker diarization (labels pass through only if the provider returns them; otherwise `"unknown"`); `sfx`/`music` lines exist only when the provider's own output marks them (`[MUSIC]`, `(door slams)`, `♪ ... ♪`).

`<Line>`: `{ "id": "dialogue_001", "source_id", "start", "end", "text", "speaker_label": "unknown|SPEAKER_00|<edited>", "character_id": null|"character_001", "character_name", "confidence": 0..1|null (derived from avg_logprob when returned), "words": [ {word,start,end} ]|null, "edited": false, "origin": "machine|manual", "kind": "speech|music|sfx", "language": "en"|null, "machine_text": "original machine text"|null, "created_at", "updated_at", "shot_ids"?: [ids] }`.

| endpoint | notes |
|---|---|
| `GET /dialogue?source=&from=&to=&q=&speaker=&character=&kind=&edited=true&shot=&with_shots=1&limit=1000&offset=` | `{ "total", "limit", "offset", "lines": [<Line>] }` ordered by time |
| `POST /dialogue` -> 201 | `{ source_id, start, end, text, speaker_label?, character_id?, kind? }` -> `{ "line" }` (manual lines survive re-transcription) |
| `PATCH /dialogue/:id` | `{ text?, speaker_label?, character_id?, kind?, start?, end? }` -> `{ "line" }`; marks `edited` (re-transcription keeps it and drops any new machine line overlapping it by > 50%) |
| `DELETE /dialogue/:id` | `{ "deleted" }`; a machine line is tombstoned so re-transcription does not bring it back |
| `POST /dialogue/:id/revert` | restores `machine_text` -> `{ "line" }` |
| `GET /speakers?source=` | `{ "speakers": [ { source_id, label, lines, seconds, character_id, character_name } ] }` |
| `PUT /speakers` | `{ "source": id, "label": "SPEAKER_00", "character_id": "character_001"|null }` -> `{ "speaker" }`; applies to all lines with that label (and future ones); the asset must be a character |
| `POST /speakers/rename` | `{ "source", "from", "to" }` -> `{ "speakers" }` |
| `GET /transcript?format=srt|vtt|json&source=` | direct download (`application/x-subrip`, `text/vtt`, JSON `{schema:"video-studio.transcript", lines, speakers}`); speech lines only for srt/vtt, prefixed `Name: ` when a character/speaker is known |

### Exports (Phase 2 formats)

`POST /api/projects/:p/export` accepts, besides the Phase 1 formats, `srt` (`exports/transcript.srt`), `vtt` (`transcript.vtt`), `transcript` (`transcript.json`), `scenes_csv` (`scenes.csv`: scene_id,name,summary,source_id,sequence_id,start,end,duration,start_timecode,end_timecode,shot_count,shot_ids,locations,characters,dialogue_lines), `catalog_json` (`catalog.json`, all assets incl. merged/rejected with links), `catalog_csv` (`catalog.csv`). Optional body `source` limits srt/vtt/transcript to one source. Response shape is the Phase 1 one (`{format, path, rel, url, files}`). `project.json` (schema_version 2) additionally contains `scenes`, `sequences`, `dialogue`, `speakers`, `shot_analysis`, `catalog` (+ merge proposals) and `location_profiles`; see INTERCHANGE.md. Exports never contain provider keys or headers.

### Audit log

`GET /api/projects/:p/audit?entity_type=asset|scene|dialogue|analysis|speaker|sequence&entity_id=&limit=100` -> `{ "entries": [ { id, ts, actor, op, entity_type, entity_id, data } ] }` (newest first). Every manual semantic edit is recorded.

### Config sections added

`GET/PUT /config` now also has: `ai { selection, limits{total_usd,monthly_usd,max_calls,max_tokens}, reserve{stage: share}, timing{image_base_seconds 20, seconds_per_image 6.5, text_seconds, learn, learn_min_calls 3, learn_window 40} }`, `analyze { max_frames, dedup, image: "full|thumb", detail, temperature, max_output_tokens, expected_output_tokens, tokens_per_image, repair, concurrency }`, `assets { llm: "auto|off", propose_threshold 0.6, llm_band 0.45, llm_max_pairs 120, llm_batch_size 20, image_verify "auto|off", image_verify_pairs 6, image_frames_per_asset 2, auto_merge true, auto_merge_confidence 0.9, auto_merge_visual 0.6, crowd "single|skip", extra_policy "keep|skip_single|skip", min_confidence 0.2, text_embedding_weight }`, `locations { llm, llm_batch_size 8, min_relations, min_elements }`, `scenes { threshold, lookback, weights{...}, visual_low, visual_high, silence_min, dialogue_gap, llm, llm_margin, llm_min_confidence, min_signals 2, signal_evidence 0.6, min_scene_shots 3, min_scene_seconds 6, location_max_unique_ratio 0.5, location_unreliable_scale 0.25, llm_window 8, llm_batch 8 }`, `analyze` additionally `{ continuity true, continuity_sequential true, continuity_epoch 1, continuity_max_characters 20, continuity_max_locations 16, continuity_max_props 10, continuity_ref_images 3, cast [] }`, `detect.refine { enabled true, min_shot_seconds 0.5, width 64, spike_ratio 4, min_distance 0.5, stable_frames 4, stable_ratio 0.5, timelapse_guard true, guard_max_score 40, guard_static_fraction 0.15, guard_window 2, guard_min_cluster 2 }`, `transcribe { chunk_seconds, overlap_seconds, language, prompt, temperature, granularities, max_upload_mib, concurrency }`. Changing a value that is part of a stage's cache key (everything except `concurrency`, `expected_output_tokens`, `ai.limits`) invalidates that stage's cache on the next run, never manual data. `PUT /config` with `ai.selection` merges; use `PUT /ai` to remove a selection.

## Phase 3: production tools (styles, canon, prompts, storyboards, generated media)

Everything here is additive (migrations 5 `phase3_production`, 6 `media_prompt_link`) and works with **no AI provider**. Prompt assembly is deterministic; the LLM is an optional polish / reinterpretation step. All routes are under `/api/projects/:p`. Errors use the usual `{ "error": { code, message, details? } }` envelope: 400 `BAD_REQUEST`, 404 `NOT_FOUND`, 409 `CONFLICT`/`BUSY`, 501 `NOT_IMPLEMENTED`. Jobs return **202** `{ "job": <Job> }` (409 `BUSY` when one is already running); poll `GET /pipeline/status` (`history[0]` is the finished job, `results[]` has `{stage, scope, status, run_id, error}`) or follow SSE.

### Concepts

* **Style**: versioned visual style (`medium, camera_look, color, lighting, texture, tone, additions, negative[]`; `GET /styles/:id` returns `fields_spec`). Six built-in presets (read-only: `photorealistic-live-action`, `cinematic-science-fiction`, `claymation`, `stop-motion`, `anime`, `black-and-white-film`); custom styles are created `from` a preset. One style is **project-active** (`config.production.style`); a shot may have an **override**. Editing creates a new version only when the fields really change. Prompts remember `style_id` + `style_version` and turn **stale** when either changes.
* **Source vs adaptation**: the analysis/catalog description of an asset is the *source* (never edited by this layer). The *adaptation* is the creative target description per (asset, style); versioned (`author`: `template|machine|user`), one active per pair. Prompts use the adaptation only. Without a provider a deterministic template adaptation is used. A user-written or approved adaptation is never displaced: a newer machine version is stored beside it with `needs_review: true`.
* **Canon**: per-asset fixed attributes `{ key: { value, locked } }` (`GET /production/assets/:id/canon` returns `fields_spec` per asset type: character `age_range, build, hair, skin_tone, signature_wardrobe, distinguishing_marks`; location `era_style, key_features, color_palette, signature_elements`; prop/vehicle/creature `appearance, size_scale, materials, distinguishing_marks`). A **locked** attribute needs a value and is inserted **verbatim** into every prompt of that asset; the polish/adaptation validators refuse output that drops it.
* **Basis** of every prompt component: `observed` (read from the analysis), `inferred` (carried/derived, e.g. wardrobe carried from an earlier shot), `adapted` (from the reinterpretation layer or style), `unknown` (never asserted; the component is omitted and flagged, e.g. `camera_movement_unknown`).
* **Wardrobe resolution** (first match wins; `GET /shots/:shot/wardrobe` lists `rules`): 1 override (shot, then scene), 2 wardrobe variant linked to the shot, 3 locked `signature_wardrobe` canon, 4 observed in the shot analysis, 5 carried from an earlier shot of the same scene (`production.continuity_lookback`, basis `inferred`), 6 unknown.
* **Prompt kinds** (8, `GET /prompts/kinds`): `character_reference_image`, `character_turnaround_sheet` (target asset, image profile), `location_establishing_image` (asset), `shot_keyframe` (image profile), `image_to_video`, `camera_movement`, `character_performance` (video i2v profile), `text_to_video` (t2v profile). Kinds with nothing to say (e.g. `camera_movement` when the movement is unknown, `character_performance` with no characters) are skipped and reported as `skipped`.
* **Components** (fixed order): `style, location, characters, wardrobe, composition, action, camera_movement, lighting, continuity`. Stored per target in `prompt_components`; user text (`edited`) and `enabled` toggles survive regeneration.
* **Prompt versions**: `(id, version)` append-only, one `active`. `status`: `draft | approved | stale`. A **user-edited or approved active version is sticky**: regeneration with changed inputs stores a new `machine` version with `needs_review: true` beside it and marks the active one `stale`; `restore` copies an old version forward as a new `user` version; `dismiss-review` accepts the current state.
* **Generator profiles** (`GET /profiles`): `{ id, name, media: image|video, max_prompt_chars, supports_negative_prompt, reference_image_slots{max, roles[]}, durations{min,max,allowed[]|null}, aspect_ratios[], supports_image_to_video, supports_first_last_frame, supports_audio, prompt_style{join}, component_priority[] }`. Built-ins are generic only: `generic-image` (1500 chars), `generic-video-i2v` (1000), `generic-video-t2v` (800). **No vendor profile (e.g. OpenArt) ships**: real limits could not be verified, so none are invented; add your own with `POST /profiles`. Fitting: components are dropped lowest priority first (default order, highest kept first: composition, characters, action, style, wardrobe, location, camera_movement, negative, lighting, continuity); the last component that still partly fits is cut to whole sentences (>= 120 chars). Locked text is never cut; if it alone exceeds the limit the prompt is returned `over_limit` and flagged. Every drop is recorded in `meta.fit.dropped` / `meta.fit.truncated`.
* **Aspect / duration derivation** (video prompts, `meta.production`): `aspect {source, chosen, exact, note}` nearest profile ratio to the source display aspect; `duration {action: ok|trim|split|none, source_duration, requested_duration, pieces[{start,end,duration,requested_duration}], notes[], hold?}`; long shots are split at even or dialogue-aligned points, short ones "generate N s and trim".

### Styles

| route | body / result |
|---|---|
| `GET /styles[?archived=true]` | `{ active, styles:[{id,name,builtin,current_version,archived,rendered,...}] }` |
| `POST /styles` -> 201 | `{ name, from?, fields? , note? }` -> `{ style }` (400 without `medium` unless `from`; 409 duplicate name) |
| `GET /styles/:id[?version=n]` | `{ style, fields_spec }` |
| `PUT /styles/:id` | `{ fields: {...}, note? }` -> `{ style }` (409 for built-ins) |
| `GET /styles/:id/history` | `{ history:[{version,data,rendered,note,created_at}] }` |
| `POST /styles/:id/archive` | `{ archived?: true }` (built-in / active style refused) |
| `PUT /styles/active` | `{ style_id }` -> `{ style }`; prompts become stale |
| `GET /styles/export` | `{ schema:'video-studio.styles', ... }` (also export format `styles_json`) |
| `GET/PUT /shots/:shot/style` | `PUT { style_id | null }` -> `{ shot_id, style_id, effective }`; GET `{ shot_id, override, effective }` |

### Canon, adaptations, references, wardrobe

| route | notes |
|---|---|
| `GET /production/assets[?type=character,location][&style=id]` | list of assets with adaptation / canon / reference summary |
| `GET /production/assets/:id[?style=id]` | full canonical record (source, canon, adaptation, references, flags) |
| `GET/PUT /production/assets/:id/canon` | `PUT { fields: { hair: { value, locked } } }`; 400 locking without a value |
| `POST /production/assets/:id/canon/lock` | `{ keys:[...], locked?: true }` |
| `GET /production/assets/:id/adaptations[?style=id]` | `{ adaptation: { asset_id, name, style_id, style_version, source{text,...}, adaptation{effective_text, effective_by, stored, active, versions[], pending_review}, flags{source_changed, style_changed, no_adaptation}, canon } }` |
| `PUT /production/assets/:id/adaptations` | `{ text, style_id? }` stores a `user` version |
| `POST .../adaptations/activate` `{version}`, `/approve`, `/dismiss-review` | |
| `POST /adaptations/generate` | `{ style_id?, assets?:[ids], types?:[...], force?, llm?, dry_run?, allow_unpriced? }`. Default: deterministic template, synchronous `{ style_id, stored, unchanged, kept_user, assets }`; it is recorded as an `adaptations_generate` stage run (status `succeeded` when something was written, `cached` when nothing changed; `message` summarises) so the Overview shows it. `llm:true` -> job `adaptations_generate` (batched, template floor first, locked attributes validated, rejected items listed). `dry_run:true` -> `{ estimate, stage_estimate }` |
| `GET/POST /production/assets/:id/references` | POST `{ frame_id | media_id | path?, role?, primary?, wardrobe_asset_id?, note? }` -> 201 `{ reference }` (first reference becomes primary; a video contributes its poster) |
| `PUT /production/assets/:id/references/:ref/primary`, `DELETE .../references/:ref` | exactly one primary per asset |
| `GET/POST /wardrobe/overrides`, `DELETE /wardrobe/overrides/:id` | `{ character_id, scope_type: shot|scene, scope_id, variant_id? | text? }` |
| `GET /shots/:shot/wardrobe` | `{ shot_id, wardrobe:[{character, text, basis, source}], rules[6] }` |

### Profiles

`GET /profiles` -> `{ profiles, defaults{image,video,t2v}, fields, components }`; `POST /profiles` (201) / `PUT /profiles/:id` / `DELETE /profiles/:id` for custom profiles (stored in `config.production.profiles`; built-ins cannot be changed; unknown fields and out-of-range values are 400). SSE `profiles.changed`. **Deleting a profile orphans its prompts** deterministically: nothing is deleted or reassigned; the active version of every prompt built with it turns `stale` with the reason `profile <id> was deleted` (`meta.stale.reasons`), the response lists `orphaned_prompts[]`, `GET /prompts?orphaned=true` and the Prompts page filter (Profile: Orphaned) find them, and re-creating a profile with the same id clears it. Regenerate with an existing profile to replace them.

### Prompts

| route | notes |
|---|---|
| `GET /prompts/kinds` | `{ kinds:[{kind,target,media,profile_setting,components,description}], components }` |
| `POST /prompts/generate` | `{ shot_ids?, shots?:"shot_0001-shot_0010", range?:"0-180", scene_id?, kinds?, assets?:false, style_id?, profile_id?, dry_run? }` -> job `prompts_generate` (free, deterministic, per-target units); `dry_run` -> `{ targets, shots, assets, kinds, cost_usd:0 }` |
| `POST /prompts/polish` | `{ ids?, kinds?, status?, max_prompts?=50, dry_run?, allow_unpriced? }`. No text provider -> **409 `PROVIDER_NOT_CONFIGURED`** (prompts unchanged). `dry_run` -> `{ estimate{configured, prompts, calls, input_tokens, output_tokens, cost_usd}, stage_estimate }`. Otherwise job `prompts_polish`: validator refuses output that drops a locked attribute or a character/location name, is empty or too long; accepted text is stored as a new `machine` version with `meta.polish`; user/approved versions are never displaced; already polished prompts are not candidates again |
| `POST /prompts/check-stale` | `{ persist?: true }` -> `{ checked, stale, prompts:[{id,target_id,kind,stale,reasons[]}] }` |
| `GET /prompts` | filters `target_type, kind, status, profile, style, target, needs_review, orphaned (true\|false), all_versions, limit, offset` -> `{ total, prompts:[<Prompt>] }`. Every prompt has `orphaned`: its generator profile no longer exists. |
| `GET /prompts/:id[?version=n&refs=true]` | `{ prompt }` |
| `PUT /prompts/:id` | `{ text, negative_text? }` -> new `user` version (400 empty) |
| `GET /prompts/:id/history` | `{ id, versions:[{version,author,status,active,needs_review,parent_version,chars,style_version,created_at,text}] }` |
| `GET /prompts/:id/diff?from=1&to=2` | word-level `{ from,to,diff:[{op:equal|insert|delete,text}], summary{inserted_words,deleted_words}, identical }` (`to` defaults to active) |
| `POST /prompts/:id/approve` / `unapprove` / `dismiss-review` | approve of a stale prompt -> 409 |
| `POST /prompts/:id/restore` | `{ version }` -> new `user` version |
| `GET /prompts/:id/references` | reference image paths for the prompt (primary canon reference first, trimmed to the profile slots) |
| `GET /shots/:shot/prompts` | all active prompts of a shot |
| `GET /shots/:shot/production[?profile=id]` | `{ shot_id, profile, aspect, duration, cast, wardrobe, flags... }` derivation data for the shot |
| `GET /prompt-components/:type/:target` | `type` = `shot|asset`: `{ components:[{component, ord, text, machine_text, enabled, edited, needs_review, basis, sources:[{type,id,field?}], flags:[{code,message}], protected_text, locked_literals[], names[], omitted}] }` |
| `PUT /prompt-components/:type/:target/:component` | `{ text? , enabled? , reset? }` |
| `POST /prompts/export` | see Exports |

**Prompt object**: `{ id, version, target_type, target_id, kind, profile_id, style_id, style_version, status, author, active, needs_review, parent_version, text, negative_text, chars, components_hash, meta, created_at, pending_review, version_count }`. `meta`: `{ components:[{key, included, reason?, basis, chars, final_chars}], fit{limit,length,dropped[],truncated[],over_limit}, warnings[], required_literals[], required_names[], production{aspect,duration}, polish? , restored_from? }`. `components_hash` covers the recipe version, style, profile and component texts, so unchanged inputs never create a new version.

### Continuity

* `GET /continuity[?shots=..&scene=..&range=..]` -> `{ summary{shots, compared, findings,...}, shots:[{shot_id, scene_id, prev_shot_id, requirements:[...], skipped_reason?}], findings:[{shot_id, prev_shot_id, scene_id, kind, severity, message, basis, data}] }`. Deterministic (same input, same output). Finding kinds: `wardrobe_change`, `location_change`, `time_of_day_change`, `interior_exterior_change`, `lighting_change` (plus character-presence notes); `basis` is only `observed` or `inferred`.
* `GET /shots/:shot/continuity` -> notes for one shot (what must match the previous shot).
* `GET /continuity/bible[?style=&scene=&range=]` -> `{ schema:'video-studio.continuity-bible', ... characters, locations, props, vehicles, style, wardrobe, references }` (secrets never included). Written to disk by export format `continuity_bible`.

### Storyboards

`POST /storyboard` `{ format?: "html"|"pdf"|"both" (default both), scene_id?, range?, shots?, shot_ids?, panels_per_page?: 1|2|3|4|6|8|9|12, page?: "letter"|"a4", orientation?: "landscape"|"portrait", aspect?: "source"|"4:3", include_prompts?, include_dialogue?, prompt_kind?, prompt_excerpt_chars?, title?, name?, async? }` -> 200 `{ format, rel, path, panels, pages, scope, layout, files[], url?, pdf_url? }` (404 unknown scene, 400 bad layout). `async:true` -> job `storyboard`. Output: `exports/storyboard/<name>/` with `index.html`, `page-NNN.html`, `img/` (copied frames; HTML is escaped, no scripts) and `storyboard.pdf` (real PDF 1.4 written by a pure-JS writer, embedded JPEG frames, Helvetica). Defaults live in `config.storyboard`.

### Generated media and takes

A **media** row is an imported file (copied into `generated/<media_id>/`, original untouched, SHA-256 dedupe, ffprobe metadata, `thumb.jpg`, `poster.jpg` for video, optional `proxy.mp4`, `sidecar.json`). A **take** attaches media to a shot: `kind keyframe|video`, `take_no` per (shot, kind), `status pending|generated|approved|rejected`, `chosen`, `rating 1-5`, `notes`, `continuity_notes`, `prompt_id/version/text`, `generator, model, seed, settings`. A take sidecar `generated/<media_id>/<take_id>.json` mirrors it.

| route | notes |
|---|---|
| `POST /media/import` | `{ path (inside VIDEO_STUDIO_ROOTS), shot_id?, asset_id?, kind?, role?, generator?, model?, seed?, prompt_id?, prompt_version?, notes?, rating?, status?, settings?, as_reference?, primary? }` -> 201 `{ media, take, duplicate }`; duplicate hash returns the existing media and attaches a take to the given shot |
| `POST /media/upload?filename=..&shot_id=..&kind=..` | raw body (<= 2 GiB), same query keys as import |
| `GET /media[?kind=&media_type=&shot=&asset=&limit=&offset=]`, `GET /media/:id`, `GET /media-manifest` | media: `{ id, kind, media_type, path, url, width, height, duration, fps, vcodec, acodec, has_audio, hash, thumb_url, poster_url, proxy_url, asset_id, prompt_id, prompt_version, sidecar, ... }`. `prompt_id`/`prompt_version` record which prompt produced the file (the link for asset reference images, which have no takes; shot takes carry their own). `GET /production/status.media` counts media FILES; one file can back several takes (`takes.total`). |
| `PUT /media/:id` | `{ prompt_id: string\|null, prompt_version? }` sets or clears the prompt link (version defaults to the active one; unknown prompt -> 400). Import (`/media/import`, `/media/upload?...&prompt_id=&prompt_version=`) validates and stores the same link; re-importing known content (same sha256) WITH a prompt id records the link on the existing media. Reference-prompt imports for an asset are filed as media kind `character_ref` / `turnaround` / `location_ref`; `GET .../references` reports `prompt_id`/`prompt_version` of generated references. Import `status` may be `pending\|generated\|approved\|rejected` (default `generated`). |
| `GET /shots/:shot/takes` | `{ shot_id, takes[], chosen:{keyframe,video} }` |
| `POST /shots/:shot/takes` | `{ kind?, notes?, prompt_id?... }` creates a `pending` take (no media yet) |
| `GET /takes[?shot=&kind=&status=&chosen=]`, `GET/PUT/DELETE /takes/:id` | `PUT { rating, notes, continuity_notes, generator, model, seed, prompt_id, prompt_version }` (any subset; generation metadata and the prompt link can be corrected after import; `prompt_id` snapshots that version's text, `prompt_id: null` unlinks; 400 empty body / rating outside 1-5 / unknown prompt) |
| `POST /takes/:id/choose` / `unchoose` | one chosen per (shot, kind); choosing marks it `approved`; pending or rejected -> 409 |
| `POST /takes/:id/reject` `{ note? }`, `POST /takes/:id/status` `{ status }` | allowed: pending -> generated/rejected; generated -> approved/rejected/pending; approved -> generated/rejected; rejected -> generated/pending (else 409) |
| `POST /takes/:id/attach` `{ media_id }` | attaches media to a pending take (type must match the take kind) |
| `GET /shots/:shot/compare[?take_ids=a,b]` | `{ shot_id, original{start,end,duration,aspect,frames[],clip_url}, takes[], prompts[], render{endpoint,job} }` data for a side-by-side UI |
| `POST /compare/render` | `{ shot_id, take_ids? (max 4), height?, fps?, label?, audio?: original|take|none, fit?: none|trim|hold, gap? }` -> job `comparison_render`: original and takes hstacked; `generated/comparisons/...mp4` + `.jpg` poster; result `{rel, url, width, height, duration, fit, cached}`; cached by input hash; labels fall back to none if drawtext is unavailable |
| `POST /assemble/preview` | `{ shot_ids? | shots? | range? | scene_id?, missing?: skip|original|placeholder, fit?: hold|trim|natural, audio?: none|takes|original, width?, height?, fps?, watermark?, name? }` -> job `assembly_preview`: chosen video take (else chosen keyframe held, else the `missing` policy) per shot in shot order at the ORIGINAL shot durations; output `generated/assembly/<name>.mp4`; result `{rel,url,used,skipped_shots[],short_shots[],timeline:[{shot_id,use: video_take|keyframe_take|original|placeholder,duration,note,short?,speed?}],duration}`. **fit**: `hold` pads a short take with its last frame and cuts a long one to the shot duration; `trim` cuts a long take but NEVER pads: a short take runs at its natural length, is flagged (`short`, `short_shots`) and the cut is shorter than the original there; `speed` retimes (video and audio) each take to the shot duration; `natural` plays every take at its own length. Unknown `fit` fails the job; fails with "no shot has a chosen take" when nothing is usable |
| `POST /generate/:media` | **501 `NOT_IMPLEMENTED`** (Phase 4). `GET /production/status` shows `generators.implemented:false` |
| `GET /production/status` | `{ style, prompts{active,approved,stale,orphaned,pending_review}, media (files), takes{total,chosen,by_status}, generators, export_formats }` |

### Exports (Phase 3 formats)

`POST /export` additionally accepts `format` in `prompts`, `storyboard_html`, `storyboard_pdf`, `continuity_bible`, `styles_json`, `media_manifest`, plus `options{...}` (prompts: `shot_ids, shots, range, scene_id, kinds, status, with_refs, name, targets: shots|characters|locations`; storyboard: the storyboard options; `bundle`: `include_generated` default true). `POST /prompts/export` is the same with a flat body. Response `{ format, path, rel, url, files[], count? }`.

* `prompts`: `exports/prompts/<name>/` with `prompts.json` (`{schema:'video-studio.prompts', with_reference_images, prompts:[{prompt_id, version, target, kind, profile, style, status, text, negative_text, reference_images:[paths]}]}`), `prompts.csv` (CRLF, RFC 4180), `kinds/<kind>.txt` (all prompts of a kind, separated), `copy/<target>__<kind>.txt` (one file per prompt for copy-paste into a generator).
* `continuity_bible`: `exports/continuity-bible/{bible.json,index.html,img/}`. `styles_json`: `exports/styles.json`. `media_manifest`: `exports/media-manifest.json`. `project.json`: schema_version 3, see INTERCHANGE.md. No export contains provider keys.

### SSE events (Phase 3)

| event | `data` |
|---|---|
| `style.changed` | `{ id?, version?, op: create|edit|use|archive|restore|shot_override, new_version?, shot_id?, style_id? }` |
| `canon.changed` | `{ op, ids?, ... }` canon, adaptations, references, wardrobe overrides |
| `profiles.changed` | `{ id, removed? }` |
| `prompts.updated` | `{ op: generate|edit|approve|restore|dismiss_review|polish, id?, version?, created?, replaced?, needs_review?, count? }` |
| `prompts.components` | `{ target_type, target_id, component }` |
| `prompts.stale` | `{ count, ids[<=200] }` emitted (debounced 400 ms) after style/canon/profile/analysis/scene/shot/location/dialogue changes when prompts turned stale |
| `media.changed` | `{ op: import|take.*|comparison|assembly, ... }` (comparison: `{shot_id, rel}`, assembly: `{rel}`) |
| `export.finished` | `{ format, rel }` |

### Pipeline stages (Phase 3)

`prompts_generate` (free; per-target units, never skipped at stage level), `adaptations_generate` (AI, optional), `prompts_polish` (AI, optional; "skipped" when no text provider), `storyboard`, `comparison_render`, `assembly_preview`. None runs as an implicit dependency; `AI_STAGES` is unchanged (`GET /api/capabilities` also returns `production_stages`, `production_ai_stages`, `production_export_formats`, `prompt_kinds`, `generation:{implemented:false}`). `POST /pipeline/estimate` knows `adaptations_generate` and `prompts_polish`. Cache keys are hashes of inputs (analysis, style version, canon, adaptation, profile, recipe version), so unchanged inputs are `cached`.

### Config sections added

`production { style, image_profile, video_profile, t2v_profile, profiles{}, kinds[], continuity_lookback 3, polish{batch_size 6, temperature 0.4, max_output_tokens 1500, concurrency 1}, adapt{batch_size 6, temperature 0.5, max_output_tokens 1500} }`, `storyboard { panels_per_page 6, aspect "4:3", include_prompts, include_dialogue, prompt_kind, prompt_excerpt_chars 240, page "letter", orientation "landscape", title }`, `media { thumb_width 480, proxy "auto", proxy_height 480, crf 24, preset }`, `render { height 360, fps 24, label, audio "original", fit "none", crf, preset, gap 8 }`, `assembly { width, height, fps 24, fit "hold" (hold|trim|speed|natural), audio "none" (none|takes|original), missing "skip" (skip|original|placeholder), crf, preset, watermark }`.

## Generation (Phase 4)

OpenArt image/video generation, driven by the `claude` CLI and the OpenArt connector (the "shim"). The app never reads Claude or OpenArt credentials: the `claude` CLI holds the connector login. **Spending is gated**: `POST /generate/estimate` prices jobs (read-only, free) and returns an `estimate_id`; `POST /generate/submit` needs `confirm_estimate_id` of a fresh, unexpired, unused estimate. Everything below is under `/api/projects/:p`.

Credits are charged by OpenArt at submit. The per-job `credits_actual` is the account balance delta around the submit (approximate when jobs overlap; `credits_approximate` says so).

### Gate errors (every endpoint that can spend)
| status | code | meaning |
|---|---|---|
| 409 | `ESTIMATE_REQUIRED` | no `confirm_estimate_id` |
| 409 | `ESTIMATE_UNKNOWN` / `ESTIMATE_USED` / `ESTIMATE_EXPIRED` / `ESTIMATE_STALE` | not an estimate of this project / already confirmed / older than `generation.estimate_ttl_minutes` (15) / invalidated (prompt or price changed) |
| 409 | `PRICE_CHANGED` | re-quote at confirm differs from the estimate (`details.changed[{job,was,now}]`); the estimate becomes `stale`, estimate again |
| 402 | `INSUFFICIENT_CREDITS` | OpenArt balance < estimate (`details.needed`, `details.balance`) |
| 402 | `CREDIT_CAP` | would exceed `generation.max_credits` or the global cap (`details.cap`) |
| 400 | `BAD_REQUEST` | nothing generatable (all items errored; `details.errors[{spec,error,error_code}]`), bad params for the model form, unknown model/mode |
| 502 | `OPENART_*`, `PROVIDER_*` | connector/CLI failure: `OPENART_ERROR`, `OPENART_UNAVAILABLE` (connector not connected), `PROVIDER_NOT_INSTALLED`, `PROVIDER_AUTH`, `PROVIDER_RATE_LIMITED` (Claude plan limit), `PROVIDER_TIMEOUT` |

Refusals during a run (parallel limit, OpenArt rate limit, insufficient credits at submit, Claude usage limit) do **not** fail jobs: the job stays `confirmed` with `blocked` set and is resumable (`POST /generate/resume`).

### OpenArt account, catalog, profiles
| method path | body / query | response |
|---|---|---|
| GET `/openart/status` | `?live=1` also queries OpenArt | `{ provider:{configured,id,claude_model,command}, settings:{project_id,folder_id,models,max_credits,concurrency}, credits:<CapStatus>, catalog:{fetched_at,stale}, account?:{plan,credits}, plan?:{plan,parallel}, note }` |
| GET `/openart/balance` | | `{ balance, plan, parallel:{totalLimit,imageLimit,videoLimit,totalRunning,...}\|null, credits:<CapStatus> }` (the account email/uid are never returned) |
| GET `/openart/projects` | | `{ projects:[{id,name,is_default,can_generate}], selected }` |
| GET `/openart/folders` | `?project_id=` (default: configured) | `{ project_id, folders:[{id,name,...}], selected }` |
| GET `/openart/models` | `?q=&media=image\|video&refresh=1` | `{ fetched_at, stale, ttl_hours, balance, models:[{id,name,description,modes:[{mode,media,credits,affordable}]}], defaults:{<prompt kind>:{model,mode}} }` from the cache (`cache/openart/catalog.json`); `refresh=1` re-fetches |
| GET `/openart/profiles` | | `{ profiles:[<Profile>] }` real generator profiles built from model form schemas |
| POST `/openart/profiles/refresh` | `{ forms:"defaults"\|"all"\|"none", models?:["id"\|"id:mode"] }` | `defaults`/`none`: **200** `{ fetched_at, balance, models, modes, profiles:[ids], errors:[{model,mode,error}] }`. `all`: **202** job `openart_refresh` (fetches every model's form) |

**Profiles**: id `openart:<model>:<mode>` (usable anywhere a profile id is: `prompts generate --profile`, `profiles show`). `dynamic: true`, plus an `openart` block `{ model, mode, form_hash, fetched_at, params:{prompt,negative,duration,aspect,resolution,count,seed,audio,enhance}, resolutions, slots:[{field,role,array?,max}], required, variants, default_credits, unknown:[notes] }`. Only limits present in the form schema are claimed (aspects, duration range, `max_prompt_chars` from `maxLength`, reference slots such as `startFrame`/`endFrame`/`visualReferences` with `maxItems`). When the schema is silent (for example no prompt `maxLength`) a conservative default is used and the gap is listed in `openart.unknown`. Catalog + forms are cached for `generation.catalog_ttl_hours`.

### Estimate
`POST /generate/estimate` -> **200** `{ estimate: <Estimate> }`. Body, either:
* `{ jobs: [<JobSpec>] }` (max 200), or
* `{ shots: ["S0001",..] | "S0001-S0005" | "a,b", range?:"10-60", scene?:"scene id", assets?:["asset id"], defaults:{<JobSpec fields>} }`.

`JobSpec`: `{ shot_id | asset_id | prompt_id, prompt_kind?, model?, mode?, profile?, prompt_version?, count? (<= generation.max_variants), seed?, aspect?, duration?, resolution?, start_frame?: "keyframe"|"source_frame"|"previous_last_frame", refs?: [{media_id|path, role}], params?: {raw form overrides}, openart_project_id?, folder_id?, style_id? }`. Defaults: kind `image_to_video` for shots, `character_reference_image` for assets; model/mode from `generation.models[prompt_kind]`.

What it does (all free): resolves the prompt (the active Phase 3 prompt for the target and profile; one is generated if missing), fits it to the profile (truncated at a sentence boundary to the model's limit, warning added), chooses duration from the shot duration (clamped to the model's range, warning for splits), maps 4:3 to the nearest supported aspect (with the crop/pad note), drops the negative prompt when unsupported, fills reference slots in priority order (explicit refs, start frame, locked character refs first, other characters, location), **uploads reference images to OpenArt** (free; a quote with a reference needs a real id; cached per content hash and OpenArt project), builds and validates params against the form schema, and prices every job with `openart_model_cost` (one claude call per 10 jobs).

`<Estimate>`:
```json
{ "estimate_id": "est_9f2c...", "status": "open|used|expired|stale|cancelled", "kind": "job", "credits_total": 50, "jobs": 2,
  "balance": 4588, "affordable": true,
  "cap": { "project_cap": 500, "committed": 0, "global_cap": null, "global_committed": 0, "remaining": 500, "requested": 50, "would_exceed": false, "fraction": 0.1, "warnings": [] },
  "within_cap": true, "created_at": "...", "expires_at": "...", "expires_in_seconds": 899,
  "items": [ { "job_id": "genjob_001", "shot_id": "S0001", "asset_id": null, "prompt_kind": "text_to_video", "profile": "openart:vivix-w1:text2video", "model": "vivix-w1", "mode": "text2video",
      "credits": 25, "count": 1, "affordable": true, "params": { "prompt": "...", "duration": 5, "aspectRatio": "4:3" },
      "prompt": { "id": "P0007", "version": 2, "text": "...", "negative": null, "hash": "..." },
      "refs": [ { "role": "first_frame", "field": "startFrame", "source": "chosen keyframe take", "asset_id": null, "locked": false, "hash": "...", "openart_ref_id": "upload:..." } ],
      "plan": { "duration": { }, "aspect": "4:3", "requested_duration": 5 }, "warnings": ["..."], "quote_config": { } },
    { "error": "...", "error_code": "BAD_PARAMS", "spec": { } } ],
  "errors": 1, "confirm": { "endpoint": "POST /api/projects/<p>/generate/submit", "body": { "confirm_estimate_id": "est_..." }, "note": "..." } }
```
Items with `error` cannot be submitted (they have no job); the estimate covers only the good items. Job rows are created with status `estimated`. `GET /generate/estimates/:id` returns the same view (`status` becomes `expired` after `expires_at`); `POST /generate/estimates/:id/cancel` -> `{ estimate_id, cancelled_jobs }`.

### Submit
`POST /generate/submit` `{ confirm_estimate_id }` -> **202** `{ job:<Job>, confirmed:{estimate_id,credits_total,balance,cap,job_ids}, jobs:[<GenerationJob>] }`.
Synchronously (before any job exists) the gate runs: unknown/expired/used/stale estimate (409), re-quote of every job (409 `PRICE_CHANGED`), balance (402), caps (402). Then jobs are `confirmed` and a project job `generate` (kind of the app-level `<Job>`; progress via SSE and `GET /generate/jobs`) runs them: concurrency `generation.concurrency` and the plan's parallel limit (`openart/balance.parallel`), one claude call per submit, polls all running jobs in one claude call every `generation.poll_seconds`, downloads results app-side, imports takes.

Convenience: `POST /generate/image` and `POST /generate/video` take one `JobSpec` (+ `shot_id`/`asset_id`). **Without** `confirm_estimate_id` they only estimate: **200** `{ submitted:false, estimate, next }`. With it they submit like `/generate/submit` (202). `POST /generate/resume` (202 job) continues confirmed/blocked/running jobs and first reconciles `unknown` ones. `POST /generate/reconcile` -> `{ checked, adopted:[ids], completed:[ids], failed:[ids], still_unknown:[{job_id,why}] }`.

### Jobs
`GET /generate/jobs?status=&shot_id=&asset_id=&estimate_id=&batch_id=&kind=&limit=&offset=` -> `{ total, counts:{status:n}, jobs:[<GenerationJob>], credits:<CapStatus> }`. `GET /generate/jobs/:id` -> `{ job }`.

`<GenerationJob>`:
```json
{ "id": "genjob_001", "kind": "image|video",
  "status": "draft|estimated|confirmed|submitted|running|succeeded|failed|cancelled|unknown",
  "blocked": null, "shot_id": "S0001", "asset_id": null, "prompt_id": "P0007", "prompt_version": 2, "prompt_kind": "text_to_video", "profile_id": "openart:vivix-w1:text2video",
  "provider": "openart", "model": "vivix-w1", "mode": "text2video", "params": { }, "prompt_text": "...", "refs": [ ], "plan": { "warnings": [ ], "count": 1 },
  "openart_project_id": "proj_example", "folder_id": null, "estimate_id": "est_...", "batch_id": null,
  "credits_est": 25, "credits_actual": 25, "credits_approximate": false, "balance_before": 4647, "balance_after": 4622,
  "creation_id": "<OpenArt historyId>", "outputs": [ { "resource_id": "...", "url": "https://cdn.openart.ai/...", "media_id": "M0012", "duplicate": false, "bytes": 2700000 } ],
  "take_ids": ["T0004"], "seed": null, "attempts": 1, "error": null, "error_code": null,
  "drift": null, "notes": [ { "at": "...", "note": "..." } ],
  "submitted_at": "...", "finished_at": "...", "created_at": "...", "updated_at": "..." }
```
`blocked` (only with `confirmed`): `parallel_limit` | `rate_limited` | `claude_rate_limited` | `insufficient_credits` | `credit_cap` | `price_changed` | `spend_cap`; `error` holds the message. `parallel_limit`/`rate_limited`/`claude_rate_limited` are retried automatically after `generation.block_retry_seconds`; the others wait for the user (`resume`).
`unknown` = the submit's outcome is not known (timeout, lost result, app killed during submit, poll timeout, cancel after submit). It is counted as possibly charged and is **never resubmitted automatically**: `reconcile` looks it up in the OpenArt creation list (model, mode, prompt, time window) and re-attaches it; after 60 s without a match it becomes `failed` `NOT_FOUND_AT_PROVIDER` (not charged).
`drift`: non-null when what OpenArt recorded differs from what the app sent: `{ prompt?:{sent,recorded}, aspect?, resolution?, references?:{sent,recorded}, params?:{<key>:{sent,recorded}} }`. The Claude turn is a tool-call shim; this check catches a model that altered the call. The same data is on the take (`settings.openart.drift`).

| method path | body | response |
|---|---|---|
| POST `/generate/jobs/:id/cancel` | | `{ job }`. Before submit: `cancelled` (nothing spent). After submit: best effort only, the connector has no cancel tool; the job becomes `unknown`/`CANCEL_UNSUPPORTED` and may still complete |
| POST `/generate/jobs/:id/fetch` | | `{ job, creation_status }`: status check + download + take import for a job with a creation id (spends nothing; use after a failed download) |
| POST `/generate/jobs/:id/resolve` | `{ action:"adopt", history_id }` \| `{ action:"abandon" }` \| `{ action:"resubmit" }` | `{ job }` for `unknown` jobs. `resubmit` only after you verified in OpenArt that nothing was created |
| GET `/generate/credits` | | `{ cap:<CapStatus>, ledger:[{id,ts,job_id,kind:reserve\|charge\|note,credits,balance_before,balance_after,approximate,note}], by_status:[{status,jobs,credits}], note }` |

`<CapStatus>`: `{ project_cap, committed, global_cap, global_committed, remaining, requested, would_exceed, fraction, warnings[] }`. `committed` counts `credits_actual` (else `credits_est`) of submitted/running/succeeded/unknown jobs. Caps: `generation.max_credits` (per project) and `limits.max_credits` in the user providers file (global, all projects; `PUT /api/ai/limits`).

**Imported takes**: each downloaded file is imported through the normal media import (sha256 dedupe, ffprobe metadata auto-filled: width, height, duration, fps, codecs, audio) as a take on the shot (kind `keyframe` for images, `video`) linked to the prompt id + exact version, `generator: "openart"`, `model`, `prompt_text`, and `settings.openart = { model, mode, profile, params, creation_id, resource_id, openart_project_id, folder_id, credits_est, credits_actual, credits_approximate, estimate_id, job_id, drift, refs, output_metadata, variant }`. For asset jobs the image becomes a reference image of the asset. Downloads: http(s) only to hosts in `generation.download.allow_hosts` (default `cdn.openart.ai`, `*.openart.ai`), no redirects, no credentials/cookies, size cap `generation.download.max_bytes`, content type must be `video/*` or `image/*`.

### Generation SSE events
All carry `source: "generation"`.
| event | `data` |
|---|---|
| `job.estimated` | `{ source, estimate:<Estimate> }` |
| `job.confirmed` | `{ source, job:<GenerationJob> }` |
| `job.submitted` | `{ source, job }` (has `creation_id`) |
| `job.progress` | `{ source, job }` (status `submitted`/`running`; emitted at each poll) |
| `job.succeeded` | `{ source, job }` (has `take_ids`, `outputs`) |
| `job.failed` / `job.cancelled` | `{ source, job }` (also emitted without `source` by the app job lifecycle) |
| `job.unknown` | `{ source, job }` (needs reconcile) |
| `job.blocked` | `{ source, job }` (`job.blocked` reason) |
| `job.drift` | `{ source, job_id, drift }` |
| `credits.updated` | `{ source, balance (null if unknown), committed, project_cap, global_cap, remaining }` |
| `credits.warning` | `{ source, fraction, committed, project_cap }` (once per threshold in `generation.warn_fractions`) |
| `cap.hit` | `{ source, cap:<CapStatus>, blocked_jobs:[ids] }` (a batch stops mid-way; confirmed jobs stay `confirmed`/`blocked: credit_cap`, resumable after raising the cap) |
| `profiles.changed` | `{ source:"openart", count }` |

### Stage `generate`
Registered stage (`POST /pipeline/run {stages:["generate"]}` or CLI `run`) with `extra.generate = { confirm_estimate_id }` or `{ resume: true }`. Without a confirmed estimate it **fails** (it can never spend by itself). Config key `generation`.

### Settings: `config.generation`
`provider "openart"`, `project_id` (default null = your OpenArt default project), `folder_id` (null = Uncategorized), `models` `{ <prompt kind>: { model, mode } }` (defaults: keyframes/reference images `byte-plus-seedream-5-5:text2image`, videos `vivix-w1:image2video|text2video`; checked against the live catalog at estimate time), `claude_command` (null = auto-detect `claude`), `claude_model` (`haiku`), `shim_timeout_ms`, `max_credits` (null), `warn_fractions` `[0.5,0.8,0.95]`, `concurrency` 2, `poll_seconds` 8, `poll_timeout_minutes` 45, `estimate_ttl_minutes` 15, `catalog_ttl_hours` 24, `start_frame` `keyframe`, `resolution`, `seed`, `max_variants` 4, `verify` true, `block_retry_seconds` 30, `upload.max_bytes` (20 MiB), `download.{max_bytes, allow_hosts, timeout_ms}`. No secrets live here. Provider record (optional, `PUT /api/providers/openart` with `{ type:"openart", claude_model?, command?, timeout_ms? }`): no base_url or key is accepted. Also reserved for later steps: `validate`, `assemble`, `batch`.

### CLI
```
generate estimate (--shot id | --shots a-b | --range a-b | --scene id | --asset id | --assets a,b) [--prompt-kind k --model m --mode md --profile openart:m:md --count n --seed n --aspect a --duration s --resolution r --start-frame keyframe|source_frame|previous_last_frame --prompt id] [--json]
generate image|video <selection> [--confirm est_id]     # estimate only, unless --confirm
generate submit <estimate_id> | resume | reconcile | status [job] | list [--status --shot --asset --estimate --kind] | cancel <job|est_id> | fetch <job> | resolve <job> --action adopt|abandon|resubmit [--history id] | credits
openart status [--live] | balance | projects | folders [--project id] | models [--q text --refresh] | profiles [list | refresh [--all] [--models a,b]]
```
Exit code 1 on gate errors with the same messages as the API.

## Continuity validation (Phase 4)

Checks a take (generated OR imported) against the original shot. Deterministic checks are free and always run; AI checks run only when an `image_analysis` provider is selected for the project (`ai.selection`) and `validate.ai` is not `off`. All endpoints are synchronous (deterministic: well under a second to a few seconds per take; with AI: one provider call per take) and under `/api/projects/:p`.

| method path | body | response |
|---|---|---|
| POST `/validate/takes/:id` | `{ force?: bool, ai?: false }` | `{ validation: <Validation> }` (`cached: true` when the cache key matched) |
| GET `/validate/takes/:id` | | `{ validation: <Validation>\|null }` latest stored |
| POST `/validate/takes/:id/override` | `{ override: "accept"\|"reject"\|null, note? }` | `{ validation }`; the checks are never changed, only `override`/`effective_status` |
| POST `/validate/shots/:id` | `{ force?, ai?, all?: bool }` | `{ shot_id, summary:<Summary>, takes:[<Validation>] }`; takes = chosen or generated/approved, not rejected (`all:true` = every take with media) |
| GET `/validate/shots/:id` | | same shape from stored results, no processing |
| POST `/validate/scenes/:id` | `{ force?, ai? }` | `{ scene_id, summary, shots:[{shot_id,summary}], cross:{checks:[<Check>], compared}, takes }` |
| GET `/validate/scenes/:id` | | `{ scene_id, summary, shots }` stored only |
| POST `/validate/estimate` | `{ takes:[ids] }` or `{ shot_id }` | `{ estimate:{ ai_available, provider?, model?, subscription?, takes, calls, images, tokens_in, tokens_out, cost_usd (null = unpriced/subscription), note } }` (caps are enforced by the provider gateway like other AI stages; a cap hit makes the AI checks `unknown` with `summary.ai:"cap_hit"`) |
| GET `/validate` | `?status=pass\|warn\|fail\|unknown\|accepted\|rejected` | `{ validations:[<Validation>] }` latest per take |

`<Check>`: `{ id, kind: "deterministic"|"ai"|"cross", status: "pass"|"warn"|"fail"|"unknown", score: 0..1|null, basis: "observed"|"inferred", message, evidence:[{t?: seconds in the take, frame?: 1-based sampled frame, note}], details }`.
Deterministic ids: `duration` (vs the original shot, ratio limits `validate.min/max_duration_ratio`), `resolution`, `aspect` (vs the source display aspect, tolerance `validate.aspect_tolerance`), `frozen_frames` (ffmpeg freezedetect), `black_frames` (blackdetect), `internal_cut` (scene score), `flicker` (frame-to-frame luma jumps), `audio` (presence; warn when the original shot has speech and the take has none). Stills only get resolution/aspect. AI ids: `identity`, `wardrobe`, `location`, `framing`, `camera_movement` (the expectations come from the original shot's analysis, canon and wardrobe resolution; `unknown` when the frames cannot show it). The model answer is validated strictly (ids, status enum, score 0..1, evidence frame numbers in range, pass/fail need evidence, no missing/duplicate ids); malformed output is rejected: AI checks become `unknown` and `summary.ai = "invalid_output"` (deterministic results are kept). Cross checks (scene): `format_consistency`, `audio_consistency`, `color_jump` between consecutive chosen video takes.

`<Validation>`: `{ id, take_id, shot_id, cache_key, status (worst known check), effective_status (status | "accepted" | "rejected" after override), score (mean of scored checks), summary:{status,score,counts:{pass,warn,fail,unknown},ai:"ok"|"not_configured"|"off"|"invalid_output"|"cap_hit"|"error",ai_error,expected:{duration,aspect,dialogue,cast:[{name,wardrobe}],location,camera_movement,framing}}, checks:[<Check>], versions:{validation,ai_model,ai_call}, override, override_note, overridden_at, created_at, cached? }`. `<Summary>`: `{ status, takes, counts, score }` (overrides applied: accept counts as pass, reject as fail).
Cache key = hash(media sha256, expectations of the shot, deterministic thresholds, validation version, AI model + checks + frame count): a new media file, a changed wardrobe/location/analysis, a changed threshold or a different AI model re-validates; otherwise the stored row is returned. Rows are kept per (take, cache_key) in `take_validations`.
SSE: `validation.updated` `{ take_id, shot_id, status?, ai?, override? }`. Config `validate`: `sample_frames 5, min/max_duration_ratio 0.5/2.5, aspect_tolerance 0.03, frozen{min_seconds,max_diff}, black{luma,min_seconds}, scene_cut{threshold}, flicker{luma_jump,warn_fraction,fail_fraction}, ai auto|off, ai_checks[], max_image_edge 768, expected_output_tokens`.
CLI: `validate take <id> | shot <id> | scene <id> [--force --no-ai --json]`, `validate override <take> accept|reject|clear [--note t]`, `validate estimate <take...>`, `validate list [--status s]`.

## Automatic assembly (Phase 4)

Builds the remake as one mp4 from the chosen takes, keeps picture and sound in sync, and reports exactly what was done per shot. (`POST /assemble/preview` of Phase 3 is the quick review cut and is unchanged.) Free and deterministic; no provider needed.

| method path | body | response |
|---|---|---|
| POST `/assemble/plan` | `<AssembleOptions>` | `{ plan:{ width, height, total, key, options, scope, timeline:[<TimelineItem>], chapters:[<Chapter>] } }` (nothing rendered) |
| POST `/assemble/run` | `<AssembleOptions>` + `force?` | **202** `{ job }` (project job `assemble`, stage `assemble`: `stage.progress` events, cancel with `POST /pipeline/cancel`); the result is read from `GET /assemble/runs/latest`. Invalid options are a synchronous 400 |
| GET `/assemble/runs` | | `{ runs:[{id,status,scope,options,output_rel,url,duration,cache_key,created_at,sync_ok,shots}] }` newest first |
| GET `/assemble/runs/:id` | `:id` may be `latest` | `{ run:{ ...above, report:<Report> } }` |
| GET `/assemble/runs/:id/diff` | `?tolerance=s` | `{ diff:<Diff> }` |
| POST `/assemble/export` | `{ format:"otio"\|"edl"\|"ffmpeg"\|"chapters", run_id?="latest" }` | `{ format, run_id, path, rel, url, bytes }` (file under `exports/assembly/`) |

`<AssembleOptions>` (all optional; defaults from `config.assemble`): `scene_id | shots | range | source_id` (scope; default all shots), `fit: "hold"|"trim"|"speed"|"natural"` (Phase 3 meaning: hold pads a short take with its last frame and cuts a long one; trim never pads; speed retimes the whole take to the shot duration; natural keeps every take's own length and lets the timeline drift), `aspect_fit: "pad"|"crop"`, `width, height, fps, codec: "libx264"|"libx265", crf, preset`, `missing: "original"|"skip"|"placeholder"` (shot without any usable take: use the original segment / leave it out / grey placeholder), `fallback: ["approved","best_rated"]` (order after the chosen take: best approved video take, best rated video take; a chosen keyframe image is held when no video take exists), `transitions: "source"|"cut"`, `dissolve_seconds, fade_seconds`, `audio_mode: "original"|"take"|"mix"|"silent"`, `loudnorm: bool` (EBU R128 on the final mix, targets `assemble.audio.i/tp/lra`), `audio: { fade_ms, duck_db, take_gain_db, ... }`, `chapters: bool`, `drift_tolerance` (s), `name`, `force`.

Audio: `original` = the original episode audio of each shot; `take` = the take's own audio (silence if it has none); `mix` = take audio ducked under the original (sidechain compression, `duck_db`) so dialogue stays on top; `silent` = a silent audio track. Every segment gets micro-fades (`fade_ms`) at its joins. Audio is always hard-cut at segment boundaries so its total length equals the picture's. Transitions: with `transitions:"source"` the incoming shot's `transition_in` from detection is mapped inside one source between adjacent shots: `dissolve` -> crossfade (the previous shot is extended by the overlap so the timeline length is unchanged), `fade` -> dip through black. Chapters: one per scene (shots without a scene get one each), written into the mp4.

`<TimelineItem>`: `{ index, shot_id, scene_id, use: "video_take"|"keyframe_take"|"original"|"placeholder"|"skipped", via: "chosen"|"approved"|"best_rated"|null, take_id, media_id, media_file, original_start, original_duration, planned_start, planned_duration, duration, natural_duration?, fit?: "exact"|<fit>, speed (retime factor)|null, transition_in: "cut"|"dissolve"|"fade", transition_seconds, notes:[string] }`. `<Chapter>`: `{ scene_id, title, start, end, shots:[ids] }`.

`<Report>` (stored in `assembly_runs.report`): `{ schema:"video-studio.assembly-report", version:1, output:{rel,width,height,fps,vcodec,acodec,duration,has_audio}, options, sync:{ planned_total, video_duration, audio_duration, av_delta, total_drift, max_segment_drift, tolerance, ok, warnings:[string] }, original_total, shots:[<TimelineItem> + { actual_start, actual_duration, drift, segment_cached, audio:{mode,source} }], chapters, counts:{shots,used,skipped,by_use}, notes, key, built_at }`. Verification: every segment is probed (`actual_duration` vs the plan, drift) and the final file is probed (video and audio stream durations vs each other and vs the plan; `sync.ok` is false with a warning when audio/video differ, the total is off, or a segment drifted more than `tolerance`).
`<Diff>`: `{ run_id, tolerance, original_total, assembled_total, total_delta, max_start_shift, counts:{match,changed,missing}, shots:[{ shot_id, use, original_start, original_duration, assembled_start, assembled_duration, duration_delta, start_shift, status:"match"|"changed"|"missing" }] }` (`original_total` counts every selected shot including skipped ones, so a skipped shot shows as a negative `total_delta` and shifts later shots by `start_shift`).
Runs are cached by `cache_key` (take media hashes, plan, options); segments are cached individually under `generated/assemble/seg/`, so changing one take re-renders only that shot. SSE: `assembly.started` `{run_id, shots}`, `assembly.finished` `{run_id, rel, ok}`, `assembly.failed` `{run_id, error}` plus the normal `stage.*`/`job.*` events.

Exports (`INTERCHANGE.md` has the details): `otio` (Video track with one Clip per shot pointing at the take file or the original, `Transition.1` for dissolves, `LinearTimeWarp` for retimed takes, an Audio track, scene markers on the stack), `edl` (CMX3600, NON-DROP FRAME, `C`/`D` events, audio `AA` events, `* FROM CLIP NAME` / `* SHOT` comments), `ffmpeg` (`.ffconcat` list of the take/original segments with in/out points: picture only, cuts only, for quick re-assembly outside the app), `chapters` (`.ffmetadata`).
Config `assemble`: `source, fallback[], missing, fit, aspect_fit, width, height, fps 24, codec, crf 20, preset, chapters, transitions, dissolve_seconds 0.5, fade_seconds 0.6, audio{mode,loudnorm,i,tp,lra,fade_ms,duck_db,take_gain_db}, drift_tolerance 0.05, name`.
CLI: `assemble plan|run [--scene id | --shots a-b | --range a-b] [--fit f --audio-mode m --no-loudnorm --missing m --transitions t --fps n --width n --height n --crf n --name n --force]`, `assemble runs`, `assemble report [run]`, `assemble diff [run]`, `assemble export --format otio|edl|ffmpeg|chapters [--run id --out path]`.

## Batches / seasons (Phase 4)

A batch is a queue of source videos; each video becomes its own project, run through a list of stages with a global concurrency. State is a workspace-level file (`<projects root>/.batches/batch_NNN.json`), so batch endpoints have no `:p`. Batch runs are independent of the per-project job slot (they own the projects they create).

| method path | body | response |
|---|---|---|
| POST `/api/batches/import` | `{ path \| paths[] \| glob, name?, stages?, concurrency? }` | **201** `{ batch:<BatchView> }`. `path` = a video, a directory (recursive) or a glob (`*`, `**`, `?`); non-video files are ignored; must be inside the browsable roots (403 otherwise); nothing matched = 400 |
| GET `/api/batches` | | `{ batches:[<BatchLine>] }` |
| GET `/api/batches/:id` | | `{ batch:<BatchView> }` |
| POST `/api/batches/:id/estimate` | `{ stages?, generate?: { defaults:{<JobSpec fields>} } }` | `{ estimate:<BatchEstimate> }` |
| POST `/api/batches/:id/run` | `{ stages?, concurrency?, confirm_estimate_id? }` | **202** `{ batch:<BatchLine>, started:true }` (409 `BUSY`-style conflict if already running) |
| POST `/api/batches/:id/cancel` | | `{ batch }` (running items are aborted; never-started items stay `pending`, resumable) |
| POST `/api/batches/:id/retry` | `{ items?: [item ids] }` | `{ retried, batch }` failed/cancelled items go back to `pending`; call `run` again |
| POST `/api/batches/:id/items/:item/cancel` / `.../retry` | | `{ item, cancelling? }` / `{ retried, batch }` |
| GET `/api/batches/:id/summary` | | `{ summary:<Summary> }` |

`<BatchLine>`: `{ id, name, status: "queued"|"running"|"done"|"finished_with_errors"|"paused"|"cancelled"|"failed", created_at, updated_at, stages, items, counts:{pending,running,done,failed,cancelled} }`. `<BatchView>` adds `options:{stages,concurrency,retries}`, `estimate`, `error`, `running`, and `items:[{ id: "item_001", path, name, project_slug, imported, status: "pending"|"running"|"done"|"failed"|"cancelled", stages:{<stage>:{status,error}}, attempts, error, progress, started_at, finished_at, duration_s }]`.
Default stages: `config.batch.stages` (`probe, detect, frames, contact_sheets`; all registered stages are allowed, including `analyze`, `assemble`, `generate`). Resumability: items that are `done` are skipped unless the run asks for stages they have not completed (so "free stages first, then generate" works); items interrupted by a crash/restart (`running`) are re-queued; stages are hash-cached, so only unfinished work is redone. A failing item never stops the others.
**Spending stages** (AI stages, `adaptations_generate`, `prompts_polish`, `generate`) need `confirm_estimate_id`: 409 `ESTIMATE_REQUIRED` / `ESTIMATE_UNKNOWN` / `ESTIMATE_EXPIRED` (15 min) / `ESTIMATE_MISMATCH` (other stages), 402 `CREDIT_CAP` (batch credits over the global cap). `<BatchEstimate>`: `{ id: "best_...", stages, created_at, expires_at, spends, total:{ ai_calls, ai_cost_usd (null = unknown/subscription), credits }, global_cap, items:[{ item_id, name, project_slug, note?, ai?:{calls,cost_usd,billing,within_caps,unconfigured}, generate?:{ estimate_id, credits, jobs, errors } | { error } }] }`. Items without shots yet get a `note` (run the free stages first). For `generate`, every item gets a normal generation estimate (all its shots, `defaults` per job); confirming the batch estimate confirms each of them (the per-item gates still re-quote prices and check caps), so credits are still spent only after the user confirmed once. `<Summary>`: `{ schema:"video-studio.batch-summary", version:1, batch_id, name, status, stages, counts, totals:{shots,credits,duration_s}, failures:[{item_id,name,error}], items:[{ item_id, name, path, project_slug, status, attempts, error, duration_s, stages, shots, takes, credits }] }`.
SSE (on `/api/events` WITHOUT `?project=`, `project: null`): `batch.created` `{batch}`, `batch.estimated` `{batch_id, estimate}`, `batch.started` `{batch_id, stages, concurrency, items}`, `batch.item.started` `{batch_id,item_id}`, `batch.item.progress` `{batch_id,item_id,stage,progress,message}`, `batch.item.finished` / `batch.item.failed` / `batch.item.cancelled` `{batch_id,item_id,project?,error?}`, `batch.finished` `{batch_id,status,counts}`, `batch.failed` `{batch_id,error}`. The per-project events (`stage.*`, `job.*`, `credits.*`) are also emitted on each item's project.
CLI: `batch import <dir|glob...> [--stages a,b --concurrency n --name n]`, `batch list`, `batch show <id>`, `batch estimate <id> [--stages a,b]`, `batch run <id> [--stages --concurrency --confirm est_id]` (exit 1 if any item failed), `batch cancel <id> [item]`, `batch retry <id> [item...]`, `batch summary <id>`. Config `batch`: `concurrency 1, stages, mode "project_per_source", retries`.

## Series bible (Phase 4)

Shares the cast/sets between the episode projects of one series. Every catalog asset gets a **stable id** (`<type>:<slug>`, wardrobe variants `wardrobe_variant:<parent slug>/<slug>`, `-2` suffix on collisions) kept in `series_links`; the same id in every episode project identifies the same character/location/prop.

| method path | body | response |
|---|---|---|
| POST `/series/export` | `{ style_id?, types?: [asset types], name? }` | `{ bible:<Bible>, rel:"exports/series-bible.json", url }` |
| POST `/series/import` | `{ bible, dry_run?: bool, accept?: ["stable_id" \| "stable_id:field"], style_id? }` | `<ImportResult>` (400 for a bible with a wrong schema/version, duplicate or malformed ids) |
| GET `/series/links` | | `{ links:[{stable_id, asset_id, kind, origin: "exported"\|"imported"\|"matched", updated_at}] }` |

`<Bible>`: `{ schema:"video-studio.series-bible", schema_version:1, exported_at, series:{name}, source_project, style_id, bible_hash, entries:[{ stable_id, type, name, description, parent: stable_id|null, aliases:[normalised labels], canon:{<field>:{value,locked}}, adaptation:{style_id,text}|null (only user-written or approved descriptions), local_ids:[ids in the exporting project] }], aliases:{<normalised name or alias>:stable_id}, note }`. Reference images are not embedded.
**Import rules (never silently overwrite manual edits).** An entry is matched to a local asset by stable id, else by name/alias of the same type (a local asset that was only auto-linked by this project's own id scheme is reported under `matched` and its non-empty values are treated as the user's), else created (`origin: "series"`). Fields synced: `name`, `description`, `aliases` (added, never removed), `canon` (per field value + lock), `adaptation` (stored as a new user version; history stays). For each field the project remembers what the bible last put there (`series_links.snapshot`): a field still equal to that snapshot (or empty) is updated; a field the user changed since is **kept** and returned in `kept`; `accept` takes the bible's value for a conflict. `dry_run` computes everything and writes nothing. `<ImportResult>`: `{ dry_run, created:[{stable_id,asset_id,name}], matched:[...], updated:[{stable_id,asset_id,fields:[...]}], unchanged:[stable_id], kept:[{stable_id,asset_id,field,local,incoming,reason}], id_map:{stable_id:asset_id|null} }`. SSE: `series.imported` `{created,updated,kept}` and `assets.changed` `{op:"series_import"}`.
CLI: `series export [--out file --style id --types a,b --name n]`, `series import <file> [--dry-run --accept id[:field],...] [--style id]`, `series links`.

## Not provided yet
Unknown endpoints return 404 `NOT_FOUND`.
