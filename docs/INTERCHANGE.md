# Interchange formats and project directory

## Project directory

```
projects/<slug>/
  project.json            DERIVED export of the whole project (see below)
  project.sqlite          AUTHORITATIVE store (+ -wal/-shm while open)
  sources/                copied/symlinked videos (empty when sources are referenced externally)
  proxies/                <source_id>.mp4  H.264/AAC faststart proxy (opt-in stage)
  audio/                  <source_id>.wav (16 kHz mono) + <source_id>.silence.json
  shots/shot_0001/
    metadata.json         DERIVED: the shot JSON incl. frames (same shape as project.json shots[])
    thumbnail.jpg         copy of the middle frame thumbnail
    frames/01_first.jpg 01_first.thumb.jpg 02_p25.jpg ... full-resolution JPEGs + thumbnails
    preview.mp4|gif       opt-in animated preview
    analysis.json         DERIVED (Phase 2): effective + machine analysis, evidence, raw model text (written only for analysed shots)
    prompts.json          RESERVED (Phase 3)
  scenes/                 scene_001.jpg ... scene contact sheets (Phase 2)
  assets/<characters|locations|props|vehicles|<type>s>/<asset_id>/001.jpg   asset reference images (Phase 2; uploads and copied shot frames)
  contact-sheets/         shot_0001.jpg, <source>_overall_p001.jpg, <source>_range_<a>_<b>_p001.jpg (.html when drawtext is unavailable)
  transcripts/            RESERVED (transcripts are exported on demand to exports/)
  generated/              imported media (generated/<media_id>/), compare/ and assembly/ preview renders, assemble/ (automatic assembly: <name>.mp4, <name>.ffmetadata, seg/ cached segments)
  exports/                project.json shots.csv timeline.otio report.html ffmpeg/ bundle-<slug>-<ts>/ transcript.srt transcript.vtt transcript.json scenes.csv catalog.json catalog.csv
  logs/                   <stage>.log project.log
  cache/                  pts_<source>.f64 (frame timestamp index), labels/ (sheet label text), provider_calls/<id>.json.gz (raw provider responses, no image bytes, no keys)
```

**Authority rule.** Only `project.sqlite` is read as truth. `project.json` and `metadata.json` are rewritten from it after every shot edit, detection and frame extraction; hand edits are overwritten. All paths stored in the DB (frames, sheets, assets) are project-relative. External sources are stored as absolute paths; `export --format bundle` copies them into `sources/` and rewrites the paths so the directory is fully portable (the bundle is itself a valid project: copy it into any `projects/` directory or point `VIDEO_STUDIO_PROJECTS` at its parent).

## project.json (schema `video-studio.project`, `schema_version` 4)

**Migration note (v1 -> v2).** `schema_version` was bumped from 1 to 2 because `scenes` and `dialogue` (always `[]` in v1) now carry data and new top-level keys were added. All changes are additive: every v1 key keeps its name, type and meaning, so a v1 reader that ignores unknown keys keeps working; a v1 reader that assumed `scenes`/`dialogue` are empty must be updated. `db_schema_version` is now 2. New/changed keys: `scenes`, `sequences`, `dialogue`, `speakers`, `shot_analysis`, `catalog`, `location_profiles` (shapes below). Files exported with schema_version 1 are not re-importable differently: there is no importer in either version (the SQLite file / bundle is the portable form).

**Migration note (v3 -> v4).** `schema_version` is 4 and `db_schema_version` 7 because a top-level `generation` object was added (everything else unchanged; v3 consumers keep working if they ignore unknown keys). `generation` = `{ note, settings{generation,validate,assemble,batch}, generation_jobs[{id,kind,status,blocked,shot_id,asset_id,prompt_id,prompt_version,profile_id,model,mode,params (exactly what was sent),prompt_text,refs,plan,estimate_id,credits_est,credits_actual,creation_id,outputs,take_ids,drift,notes,error,...}] (the raw submit blob is omitted), generation_estimates[], credit_ledger[], take_validations[{take_id,cache_key,status,score,summary,checks,versions,override,...}], assembly_runs[{id,status,scope,options,report,output_rel,...}], series_links[] }`. Database upgrade: opening a project with an older database applies migration 7 automatically (additive: seven new tables, no existing table changes); there is no downgrade. Signed upload URLs and credentials are never stored, so they cannot be exported.

**Migration note (v2 -> v3).** `schema_version` is 3 because a top-level `production` object was added (all other keys unchanged, so v2 consumers keep working if they ignore unknown keys). `production` = `{ styles{active, styles[{id,name,builtin,versions[...]}], shot_overrides[]}, canon[{asset_id, fields}], adaptations[{asset_id, style_id, version, author, active, approved, text}], references[{asset_id, path, role, is_primary, ...}], wardrobe_overrides[], profiles[], prompt_components[], prompts[{id, version, target_type, target_id, kind, profile_id, style_id, style_version, status, author, active, text, negative_text, meta}], takes[], media[{id, kind, media_type, path, hash, width, height, duration, ...}] }`. Absent or empty lists mean "nothing produced yet". Config exported for the new sections is `production`, `storyboard`, `media`, `render`, `assembly`. Secrets are never exported (same `redactSecrets` pass).

Secrets: never included. Every object passes through `redactSecrets` (drops keys matching `api_key|token|secret|password|credential|authorization|bearer`), and only known config sections are exported. Phase 1 stores no secrets at all.

```jsonc
{
  "schema": "video-studio.project",
  "schema_version": 3,              // interchange version; additive changes keep it, breaking changes bump it
  "db_schema_version": 2,
  "generator": { "name": "video-studio", "version": "0.1.0" },
  "exported_at": "2026-12-04T02:56:43.053Z",
  "project": { "name": "sample", "slug": "sample", "created_at": "...", "updated_at": "...",
               "config": { "probe": {}, "detect": {...}, "frames": {...}, "sheets": {...}, "audio": {...}, "proxy": {...}, "previews": {...}, "pipeline": {...} } },
  "sources": [{
    "id": "video_001", "filename": "x.mp4", "path_kind": "external|copied|symlink",
    "path": "/abs/path or sources/x.mp4", "original_path": "/abs/path|null",
    "size_bytes": 37221384, "hash": "<hex>", "hash_kind": "sha256|partial",
    "duration": 1294.933333, "start_time": 0, "end_time": 1294.8936,   // end_time = last frame PTS + frame duration
    "fps_avg": 29.97, "fps_r": 29.97, "is_vfr": false, "frame_count": 38808,
    "width": 480, "height": 360, "sar": 1, "dar": 1.3333, "rotation": 0,
    "video_codec": "h264", "audio_codec": "aac", "bit_rate": 229950, "has_audio": true,
    "probe": { /* container, video{...}, audio[...], timestamps{median_delta,deviant_fraction,...} */ },
    "created_at": "..."
  }],
  "shots": [{
    "id": "shot_0001", "source_id": "video_001", "index": 1,
    "start": 0, "end": 11.178, "duration": 11.178,                 // seconds, PTS timeline
    "start_timecode": "00:00:00.000", "end_timecode": "00:00:11.178",
    "start_frame": 0, "end_frame": 335,                           // round(seconds * fps_avg); informational for VFR
    "detection_score": 1,                                         // 0..1 normalised
    "transition_in": "start", "transition_out": "dissolve",       // hard_cut|fade_in|fade_out|dissolve|start|end|manual
    "review_status": "auto",                                      // auto|reviewed|manual
    "detector": "scdet",
    "raw_scores": { "kind": "hard_cut", "detector": "scdet", "score": 29.057, "mafd": 29.1 },   // raw detector output, shape depends on detector
    "params": { /* detect config used, range */ },
    "notes": "", "tags": [], "revision": 1,
    "frames": [{ "id": "shot_0001_f1", "idx": 1, "role": "first", "time": 0.1, "target_time": 0.1,
                 "path": "shots/shot_0001/frames/01_first.jpg", "thumb_path": "shots/shot_0001/frames/01_first.thumb.jpg",
                 "width": 480, "height": 360, "thumb_width": 320, "thumb_height": 240,
                 "luma": 102.26, "dhash": "e8720a964f0ff8b3", "ahash": "01477dbf7e7e0007",
                 "redundant": false, "duplicate_of": null, "flags": [] }],
    "created_at": "...", "updated_at": "..."
  }],
  "scenes": [ <Scene> ],            // API.md "Scenes": id, name, summary, source_id, sequence_id, shot_ids, start/end, locations, characters, pinned_shots, boundary_before{score,threshold,decision,reasons}, merged_into (merged scenes are included, with merged_into set); no URLs
  "sequences": [ { "id", "name", "summary", "scene_ids", "start", "end" } ],
  "dialogue": [ <Line> ],           // API.md "Dialogue": independent of shots; join to shots by time overlap
  "speakers": [ { "source_id", "label", "lines", "seconds", "character_id", "character_name" } ],
  "shot_analysis": [ { "shot_id", "status", "model", "prompt_version", "needs_review", "machine": <Analysis>|null, "user_edit": <Analysis>|null, "error" } ],   // effective = user_edit ?? machine
  "catalog": { "schema": "video-studio.catalog", "schema_version": 1, "assets": [ <Asset detail> incl. links/aliases/labels; merged and rejected assets included ], "merge_proposals": [ <Proposal> ] },
  "location_profiles": [ { "asset_id", ...<LocationProfile> (layout is null with layout_reason unless there is spatial evidence) } ],
  "audio_events": { "silences": [{ "source_id": "video_001", "start": 2, "end": 4.000063, "duration": 2.000062 }] },
  "assets": [{ "id": "sheet:video_001:overall:p1", "kind": "contact_sheet", "name": "...", "path": "contact-sheets/...", "meta": {}, "input_hash": "...", "created_at": "...", "links": [{ "target_type": "shot", "target_id": "shot_0001", "role": "contains" }] }],
  "stage_runs": [{ "id": 9, "stage": "detect", "scope": "video_001", "stage_version": 1, "input_hash": "...", "config_hash": "...", "model_id": null, "status": "succeeded", "started_at": "...", "finished_at": "...", "deps": { "probe": "..." } }]   // latest successful run per (stage, scope)
}
```

Notes: shot `start`/`end` are the contract for all consumers. Shots of one source tile `[0, end_time]` without gaps. `raw_scores` is detector specific (`scdet`: `{kind:'hard_cut', detector:'scdet', score, mafd}`; fade: `{kind:'fade', black_start, black_end, black_frames, luma_before, luma_after, cut_in_score, cut_out_score}`; dissolve: `{kind:'dissolve', peak, path_ratio, baseline, span:[a,b], lag_frames}`; manual boundary: `{kind:'manual', op:'split', from}`; merged shots add `merged:[ids]`).

## Phase 2 exports

* `transcript.srt` (SubRip, CRLF, `HH:MM:SS,mmm --> HH:MM:SS,mmm`, speech lines only, `Name: text` when the character or speaker label is known), `transcript.vtt` (WebVTT, `.` milliseconds, `&`/`<` escaped), `transcript.json` (`{schema:"video-studio.transcript", schema_version:1, speakers, lines:[<Line> with shot_ids]}`). Deleted lines are never exported; edited text is.
* `scenes.csv`: `scene_id,name,summary,source_id,sequence_id,start,end,duration,start_timecode,end_timecode,shot_count,shot_ids,locations,characters,dialogue_lines` (lists `;`-separated, RFC 4180 quoting, CRLF).
* `catalog.json` (`{schema:"video-studio.catalog", schema_version:1, assets:[<Asset detail>]}`) and `catalog.csv` (`asset_id,type,name,status,origin,description,parent_id,merged_into,shot_count,first_appearance,last_appearance,screen_time,shot_ids`; first/last appearance are timecodes, screen time in seconds; only active links count).
* No export contains provider keys, headers, `providers.json` content or raw provider responses; every JSON export passes through `redactSecrets`.

## shots.csv
Header: `shot_id,source_id,index,start,end,duration,start_timecode,end_timecode,start_frame,end_frame,detection_score,transition_in,transition_out,review_status,detector,notes,tags,thumbnail` (RFC 4180 quoting, CRLF line ends, `tags` joined with `;`, `thumbnail` = project-relative path).

## timeline.otio
OpenTimelineIO JSON: `Timeline.1` > `Stack.1` > one `Track.1` (`kind: "Video"`) > one `Clip.1` per shot (ordered by source then start). `source_range` is `TimeRange.1` of `RationalTime.1 {value: frames, rate: fps_avg}` with `value = round(seconds * rate)` (contiguous: duration = `round(end*rate) - round(start*rate)`); `media_reference` is `ExternalReference.1` (`target_url`: `file://` URL of the source, or the project-relative path for copied sources; `available_range` from `end_time`). Exact seconds, shot id, review status and transitions are in `metadata.video_studio`. For VFR sources the rate is the average fps (frame values are approximate; use the seconds in metadata).

## ffmpeg/ (exports/ffmpeg)
* `segments.ffconcat`: concat-demuxer script (`file '<path>'`, `inpoint`, `outpoint` in seconds on the container timeline); use with `-f concat -safe 0`.
* `segments.json`: `{schema:'video-studio.segments', version:1, segments:[{id, source_id, file, start, end, duration}]}`.
* `cut-shots.mjs`: dependency-free Node script (spawn with argument arrays) that writes `clips/<shot_id>.mp4`; `--copy` for stream copy (keyframe-snapped), default re-encodes H.264 CRF 18 (frame accurate); `--only a,b`, `--out dir`.

## report.html
Single HTML file (inline CSS), per-source table with relative links (`../shots/...`, `../contact-sheets/...`); keep it inside `exports/` of the project (or a bundle) for the links to resolve. All text is HTML-escaped.

## bundle
`exports/bundle-<slug>-<yyyymmddhhmmss>/` (or `--out <dir>`, must be empty): `project.sqlite` (VACUUM INTO copy), `project.json`, `sources/` (originals copied in), `shots/`, `contact-sheets/`, `audio/`, `proxies/`, `scenes/`, `assets/`, `transcripts/`, `generated/`, `cache/pts_*.f64`. Logs, exports and other cache files are excluded.

## Phase 3 exports

* `exports/prompts/<name>/`: `prompts.json` (`schema:"video-studio.prompts"`), `prompts.csv` (`prompt_id,version,target_type,target_id,kind,profile,style,status,author,chars,text,negative_text,reference_images`; CRLF), `kinds/<kind>.txt`, `copy/<target>__<kind>.txt`. With `with_refs` the JSON lists reference image paths (primary canon reference first, limited to the profile's slots).
* `exports/storyboard/<name>/`: `index.html`, `page-NNN.html`, `img/` and `storyboard.pdf` (PDF 1.4, JPEG frames). HTML is escaped and script-free.
* `exports/continuity-bible/`: `bible.json` (`schema:"video-studio.continuity-bible"`), `index.html`, `img/`.
* `exports/styles.json` (`schema:"video-studio.styles"`), `exports/media-manifest.json` (`schema:"video-studio.media-manifest"`: media with hashes and takes with ratings, notes, chosen flags).
* Bundle: `generated/` (imported media, takes' sidecars, comparison and assembly renders) is copied unless `options.include_generated` is `false`.
* Generated media directory (inside the project): `generated/<media_id>/{<file>, thumb.jpg, poster.jpg, proxy.mp4, sidecar.json, <take_id>.json}`, `generated/comparisons/`, `generated/assembly/`.

## Phase 4 files

* **Assembly exports** (`POST /assemble/export`, `assemble export`) under `exports/assembly/<run>_assembly.<ext>`:
  * `.otio` - OpenTimelineIO JSON. `Timeline.1` with tracks `Video` (one `Clip.1` per shot, `ExternalReference.1` with a project-relative `target_url` for takes or the source path for original segments, `source_range` in frames at the output fps; dissolves as `Transition.1` with `SMPTE_Dissolve` and in/out offsets; retimed takes carry a `LinearTimeWarp.1` effect) and `Audio` (when the output has audio), scene chapters as `Marker.2` on the stack, `metadata.video_studio` with shot/scene/take ids and the plan notes.
  * `.edl` - CMX3600: `TITLE:`, `FCM: NON-DROP FRAME`, numbered events `NNN  REEL  V|AA  C|D nnn  srcIn srcOut recIn recOut` at the output fps, `* FROM CLIP NAME:` and `* SHOT:` comment lines; contiguous record times. Dissolves are written as the usual two-line `C` + `D` form.
  * `.ffconcat` - `ffconcat version 1.0` list (`file`, `inpoint`, `outpoint`) of the take/original segments: picture only, cuts only.
  * `.ffmetadata` - `;FFMETADATA1` chapters (milliseconds), the same chapters that are muxed into the mp4.
* **Assembly report** (`assembly_runs.report`, `GET /assemble/runs/:id`): schema `video-studio.assembly-report` version 1 (see API.md).
* **Series bible** (`exports/series-bible.json`): schema `video-studio.series-bible` version 1 (see API.md). Stable ids are the exchange key between episodes.
* **Batch summary**: schema `video-studio.batch-summary` version 1; batch state files `<projects root>/.batches/batch_NNN.json`.
