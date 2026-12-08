# cineparse

Video analysis and production breakdown studio. Decompose any video into shots, reference frames, contact sheets, narrative scenes, locations, characters and dialogue, and keep every result editable and reproducible.

- **Phase 1 (deterministic, no AI):** probe, shot detection (hard cuts, fades, dissolves), reference frames, contact sheets, audio silence detection, manual boundary editing, exports, local web UI and API.
- **Phase 2 (optional AI):** structured shot analysis, asset catalog, location consolidation, narrative scenes, transcription and dialogue. Providers: OpenAI-compatible HTTP (remote or local), plus Codex CLI and Claude Code CLI shell-outs that use your existing subscription logins.
- **Phase 3 (production tools):** visual styles, canon + reinterpretation layer, deterministic versioned prompt generation (8 kinds, generator profiles), continuity notes, storyboards (HTML + real PDF), generated-media takes, comparison and assembly previews, batch prompt export. Works with no AI provider; an LLM is only an optional polish step. The Production view shows each shot's original beside its prompts and imported takes.
- **Phase 4 (generation and assembly):** OpenArt image/video generation (through the `claude` CLI) behind an estimate/confirm gate, continuity validation, automatic assembly with audio sync, season batch runs and the series bible. Implemented end to end: backend, CLI, REST and web UI (see "Phase 4" below).

The app is fully usable with no AI provider configured. Zero npm dependencies. The CLI command is `video-studio`.

Requirements: Node >= 22.13 (uses built-in `node:sqlite`), `ffmpeg` and `ffprobe` (>= 6, tested with 9.0.1) on `PATH` (override with `FFMPEG_PATH` / `FFPROBE_PATH`). Contact sheet labels use ffmpeg's `drawtext` + a system font; without them HTML sheets are generated instead (see `GET /api/capabilities`).

```
git clone https://github.com/chrisrobison/cineparse && cd cineparse   # no npm install needed
npm test                      # node:test, generates synthetic videos with ffmpeg (about 30 s)
bin/video-studio help
```

## CLI quick start

```
bin/video-studio import "episode.mp4" --project show        # reference by path (originals are never modified); --copy / --symlink / --fast-hash
bin/video-studio run --project show --audio                  # probe > detect > frames > contact_sheets (+ audio)
bin/video-studio status
bin/video-studio shots --review manual
bin/video-studio detect --threshold 8 --min-duration 0.4     # re-detect (manual/reviewed shots are preserved)
bin/video-studio detect --range 120-300                      # re-detect only a time range
bin/video-studio shot split shot_0012 00:01:02.5             # also: merge, insert, remove, move, review, note
bin/video-studio extract --frames 7 --guard-ms 150           # only stale shots are re-extracted
bin/video-studio sheets --per-page 40
bin/video-studio proxy && bin/video-studio previews --format gif
bin/video-studio export --format json|csv|otio|ffmpeg|html|bundle
bin/video-studio serve --port 8080                           # REST + SSE + media on 127.0.0.1
```

Phase 2 (optional; keys live in `~/.config/video-studio/providers.json`, mode 0600, or in `VIDEO_STUDIO_KEY_<ID>` env vars; override the directory with `VIDEO_STUDIO_HOME`):
```
bin/video-studio providers add openai --base-url https://api.openai.com/v1 --capabilities image_analysis,text_generation,speech_transcription \
    --api-key-env OPENAI_API_KEY --model image_analysis=gpt-4o-mini --model text_generation=gpt-4o-mini --model speech_transcription=whisper-1 \
    --price gpt-4o-mini=0.15,0.6                                # prices are USD per 1M tokens; unpriced models give cost "unknown", never a guess
bin/video-studio providers test openai
bin/video-studio providers use image_analysis openai:gpt-4o-mini      # per-project selection (also: text_generation, speech_transcription, ...)
bin/video-studio cost estimate                               # pre-flight estimate for all AI stages (no network)
bin/video-studio analyze --dry-run                           # estimate only;  analyze [--max-cost 2] runs it (resumable after a cap or Ctrl-C)
bin/video-studio transcribe && bin/video-studio assets discover && bin/video-studio locations consolidate && bin/video-studio scenes identify
bin/video-studio run --ai --max-cost 5                       # deterministic pipeline + all AI stages, with a cost pre-flight (--dry-run to just look)
bin/video-studio assets list|proposals|merge|rename|confirm|reject ...   scenes list|merge|split|sheets   dialogue   spend
bin/video-studio export --format srt|vtt|transcript|scenes_csv|catalog_json|catalog_csv
```
Plain `run` stays deterministic. AI stages without a provider print "skipped - provider not configured" and nothing else changes. Spending caps: `config set ai.limits.total_usd=5` (project) and `providers limit monthly_usd 20` (all projects).
`--project` defaults to the most recently updated project. Projects live in `projects/<slug>/` (override with `--home <dir>` or `VIDEO_STUDIO_PROJECTS`). Ctrl-C cancels the running stage cleanly.

## HTTP API
`docs/API.md` is the authoritative contract (every endpoint, JSON shapes, SSE events, media URLs). Summary: `/api/projects[...]` (projects, sources, config, shots + edit ops, detect/extract/sheets/audio/proxy/previews/pipeline jobs, stage runs, exports, assets), `/api/events` (SSE), `/api/fs` (sandboxed file browser), `/media/<project>/...` (frames, sheets, video with Range). Binds `127.0.0.1`; Host/Origin checks; path traversal protected.

## Web UI
`bin/video-studio serve --port 8080` and open <http://127.0.0.1:8080/>. The UI is vanilla ES modules + native Web Components in `web/` (no build step, no npm dependencies); it is served by the same server, so the API, SSE and media share one origin.

1. **Projects screen**: create a project from a server-side video path (type it or use *Browse...*, which uses `GET /api/fs`; import mode reference / symlink / copy, optional fast hash, optional default pipeline run) or open / delete an existing one.
2. **Overview**: source metadata (resolution, fps, VFR, codecs, duration), shot statistics, Run pipeline / Detect / Extract / Contact sheets / Audio / Proxy / Retry, live per-stage progress (SSE) with cancel and errors, stage-run and job history (cached vs ran), settings form (`/config`), capabilities and the Export panel (json, csv, otio, ffmpeg, html, bundle).
3. **Shots**: *Player* (video, transport, neighbouring-shot strip) or *Browser* (grid/list, text + field filters, sorting, multi-select, bulk review status, virtualised). The inspector (right) edits review status, notes and tags and offers split / merge / remove boundary / re-extract / re-detect range. The Canvas timeline (bottom) supports zoom, pan, scrub, range selection, boundary dragging and a context menu.
4. **Contact sheets**: overall and per-shot sheets with paging, zoom and regenerate.
5. **Phase 2 pages** (real data once analysis has run; otherwise empty states with a call to action): AI settings (providers, per-capability selection, caps, cost estimates), Scenes, Characters / Locations / Props / Vehicles (with merge proposals, auto-merge review and audit history), Dialogue.
6. **Phase 3 pages**: Production (per-shot original, prompt components with observed/inferred/adapted badges, versions and diffs, takes, side-by-side compare), Prompts (batch tools), Styles, Cast & Sets (locked attributes, adaptations, references), Continuity, Storyboard (HTML + PDF), Profiles, Generated media.
7. **Phase 4 pages**: Generate (estimate, confirm gate, job console with live status and credit use), per-take and per-shot Validation (deterministic and optional AI continuity checks with overrides), Assembly (audio modes, sync report, diff, OTIO/EDL/ffconcat/chapter exports), Batch (season runs with an aggregated estimate gate) and Series bible import/export. Nothing is spent until you confirm an estimate; the same actions remain available from the CLI and the API in docs/API.md.

No mock data is ever shown.

State lives in the URL hash (`#/project/<slug>/<page>/<shot_id>`, pages include overview shots sheets scenes characters locations props vehicles dialogue prompts generated production styles continuity storyboard profiles export) so a reload restores it; zoom, layout sizes, grid/list, sort and loop/mute are kept in `localStorage` (`vs.prefs.v1`). Destructive operations (merge, remove boundary, delete project) use an in-page confirmation, never native dialogs.

**Keyboard shortcuts** (press `?` in the app): `Space`/`K` play-pause, `L` play / faster, `J` back 1 s, `<-`/`->` frame step (Shift 1 s, Alt 10 frames), `[` `]` or `,` `.` previous/next shot, `Home`/`End`, `S` split at playhead, `B`/`Enter` insert boundary, `Delete` remove boundary, `M` merge next (Shift+M previous), `R` mark reviewed, `I`/`O` set range in/out, `D` re-detect range, `Esc` clear range, `+` `-` `0` zoom / fit, `F` follow playhead. Timeline: Ctrl/Cmd+wheel or pinch zooms, wheel pans, drag a track to select a range, drag a boundary to move it, double-click to insert a boundary, right-click for the context menu.

**Component map** (Phase 1 shell shown; every page and panel is one custom element, one file per element in `web/js/components/`, named after its tag, e.g. `vs-production-page.js`): `vs-app` (shell, splitters, global keys) · `vs-titlebar` · `vs-sidebar` · `vs-welcome` + `vs-file-browser` · `vs-overview` (+ `vs-progress`, `vs-config-form`, `vs-export-panel`) · `vs-shots-page` (+ `vs-player`, `vs-shots`) · `vs-inspector` · `vs-timeline` · `vs-sheets` · `vs-phase-page` + `vs-empty-state` · `vs-export-page` · overlays `vs-toasts`, `vs-confirm`, `vs-lightbox`, `vs-shortcuts`, `vs-redetect`. Shared modules: `api.js` (REST client), `sse.js` (EventSource with reconnect/replay), `store.js` (state, event bus, routing, selection/time), `actions.js` (edits + jobs), `ui.js` (overlay entry points), `util/`.

Test: `node --test test/web-smoke.test.js` (every file under `web/` is served with the right type and the static import graph resolves).

## Subscription providers (Codex CLI, Claude Code CLI)

Use your ChatGPT or Claude subscription instead of API tokens by shelling out to the official CLIs (sign in once in a terminal with `codex login` / `claude auth login`; no key is entered here).

```
video-studio providers detect                       # installed / version / logged in (no tokens shown)
video-studio providers add codex  --kind codex-cli  [--command /path/codex] [--model m] [--batch-size 4]
video-studio providers add claude --kind claude-cli [--allowed-tool Read] [--mcp-config /abs/file.json]
video-studio providers test codex                   # one tiny real call (uses a little quota)
video-studio providers limit -p myproj max_calls 200   # also max_tokens, total_usd, monthly_usd
video-studio cost estimate --stages analyze         # calls, tokens, time; "subscription", never "$0"
video-studio analyze --provider codex
```

The web UI has "Add Codex CLI" / "Add Claude Code CLI" on the AI & Providers page, with a status badge (Re-check), a tiny-call test button and call/token caps. Subscription usage has no per-token charge but counts against your plan's rate limits; on a rate-limit message the run pauses and can be resumed. Several shots are analysed per call because every CLI call has a large fixed overhead.

Security: the app only spawns the CLIs and never reads or copies their credentials (`~/.codex/auth.json`, Claude keychain). API-key environment variables are removed from the child environment. Codex runs read-only and ephemeral; Claude may only `Read` the per-call folder of downscaled frames. `--mcp-config` / `mcp_config_path` is off by default and lets the model call those MCP servers' tools; enable it only for servers you trust.

Real smoke test (opt-in, uses your subscription): `VS_REAL_CLI=1 npm run smoke:cli-providers [codex|claude]`. The normal test suite uses fake `codex` / `claude` shims (`test/helpers/fake-cli*.js`).

Limitations: embeddings, transcription and diarization are not offered by the CLIs; latency is seconds per call; token counts come from what each CLI reports; estimates use a configurable per-call overhead.

## Running behind Apache + PHP (no babysitting)
The Node server can run as a worker that you never start by hand. Apache serves the static UI from `web/` and sends `/api/*` to a PHP front controller (`api/public/index.php`). PHP answers the plain read routes itself (projects, sources, shots, scenes, catalog, dialogue, takes, media ...; see `docs/PHP_API.md`) and forwards everything else to the Node worker, first making sure the worker is running. `/api/events` (SSE) and `/media/*` (video with Range) are proxied by Apache straight to the worker. No PHP is ever executed from `web/`, and PHP never generates HTML.

```
deploy/install.sh            # render config, install + load the two launchd agents (no sudo)
deploy/install.sh apache     # also link the vhost into /etc/apache2/other and reload Apache (sudo)
deploy/install.sh uninstall
npm run parity               # diff every PHP-owned route against the Node worker (stack must be running)
```
UI: <http://localhost:8088/> (override with `PORT=`). Worker: `127.0.0.1:8787` only (`WORKER_PORT=`). PHP-FPM pool: `127.0.0.1:9001` (`FPM_PORT=`).

Two per-user launchd agents (both run as you, not `_www`, so the `claude` / `codex` logins and the project files just work):
* `com.cineparse.php`: a dedicated PHP-FPM pool, always on (launchd restarts it).
* `com.cineparse.worker`: the Node worker. It starts on demand when PHP writes `run/wake` (`WatchPaths`) and is restarted if it crashes (non-zero exit). A request that arrives while the worker is down waits for it to come up (typically well under a second).

Logs are in `run/` (`worker.log`, `php-fpm.log`, `php-error.log`, `apache-error.log`). `bin/video-studio serve` still works on its own for development.

## Documentation
* `docs/ARCHITECTURE.md` modules, stage interface, cache/hash rules, detection algorithm
* `docs/SCHEMA.md` SQLite schema and migrations
* `docs/INTERCHANGE.md` project directory layout, `project.json`, CSV, OTIO, ffmpeg, bundle
* `docs/API.md` HTTP API
* `docs/PHP_API.md` which routes PHP owns, the fallback rule, the parity harness, and why writes stay in Node

## Architecture notes
SQLite (`project.sqlite`) is the only authoritative store; `project.json` and `shots/*/metadata.json` are derived. CLI and server share the same services. Stages are `probe > detect > frames > contact_sheets`, plus `audio`, `proxy`, `previews`; each run records stage version, config hash, source hash and upstream hashes, so unchanged inputs are a cached no-op and an edit to one shot re-runs only that shot. Timestamps are decoded PTS (VFR safe).

## Roadmap
* **Done:** Phase 1 (deterministic breakdown, editing, exports), Phase 2 (optional AI analysis, assets, locations, scenes, dialogue, providers incl. Codex/Claude CLI), Phase 3 (styles, canon, prompts, continuity, storyboards, takes, comparison, assembly preview), each with CLI, API and web UI.
* **Done:** Phase 4 (OpenArt generation, continuity validation, automatic assembly with audio sync, batch processing of whole seasons, series bible), with CLI, API and web UI. The project is now in end-to-end real-world testing, driving a shot-for-shot AI remake of an animated pilot episode.
* **Later:** alternative detectors (PySceneDetect, TransNetV2), richer exports, collaboration.

## Extending
**Add a detector** (e.g. PySceneDetect or TransNetV2; not shipped):
```js
import { registerDetector } from './src/detectors/index.js';
registerDetector({
  name: 'transnetv2', version: 1,
  async detect({ path, source, ptsIndex }, config, { signal, onProgress, range }) {
    // run your tool via spawn() with an argument array, map its frames to ptsIndex entries
    return { boundaries: [{ time /* PTS seconds, a real frame PTS */, strength /* 0..1 */, kind: 'hard_cut', in_type: 'hard_cut', out_type: 'hard_cut', raw: { /* raw scores */ } }], meta: {} };
  },
});
// then: video-studio detect --detector transnetv2   (or config detect.detector)
```
Min-duration enforcement, persistence, manual-shot preservation and caching are handled for you. Note `config.detect` keys are validated; add new keys to `DEFAULT_CONFIG.detect` in `src/config.js`.

**Add a stage**: create `src/stages/<name>.js` exporting a stage object (see `docs/ARCHITECTURE.md`), register it in `src/stages/index.js`. Bump `version` when output semantics change; that invalidates caches.

**Add a provider type**: implement the adapter interface documented in `src/providers/capabilities.js` (see `src/providers/openai-compatible.js`) and call `registerAdapterType(name, factory)` from `src/providers/registry.js`; users then add records with `type: "<name>"`. Keep credentials outside the project directory (they are read from `providers.json`/env only); exports redact secret-looking keys. Tests use a mock OpenAI server in `test/helpers/mock-openai.js` (never shipped as a feature).

## Known limitations
* **Phase 2** (see also `docs/ARCHITECTURE.md` "Honest gaps"): analysis quality is exactly the model's; the validator guarantees structure, enums and evidence rules, not truth. Camera movement/character action are only reported with >= 2 distinct frames. Scene detection is heuristic: on the synthetic test film (mock labels) it reaches precision/recall 1.0 with analysis and over-segments (precision 0.2, recall 1.0) from visual similarity alone; real footage will be harder, so scene boundaries are always explained and editable. Asset discovery groups by normalised label; with a text model, near-duplicates are merged automatically only under strict guards (LLM verdict >= 0.9, a second signal, never co-occurring, never overriding a user decision), every such merge is listed under *auto-merges* and undoable (`assets auto-merged`, `assets unmerge`); without a model nothing is merged. Continuity makes analyze batches sequential (slower wall-clock, far fewer fragmented characters/locations); scene boundaries need two agreeing signals and a minimum scene length. Wardrobe/location variants are manual only. No music/speech segmentation and no diarization beyond provider labels. Video-native model input is not implemented (ordered frames are sent instead). Cost figures are estimates; actual usage depends on provider tokenisation. `image_embedding` uses a deterministic local colour/histogram vector unless a CLIP-style endpoint is configured. Audio time is assumed equal to timeline time.
* In-shot cuts in dark or low-contrast shots are found by the `detect.refine` pass (on by default); it can still miss cuts between near-identical dark frames and, rarely, split a fast whip-pan; set `detect.refine.enabled: false` to get the previous behaviour.
* Estimates are estimates: the codex time model is `20 s + 6.5 s x images per call`, scaled by your own recorded calls; text-only call time ignores prompt size.
* Dissolve detection is heuristic (lagged frame distance); on real animation it finds clear crossfades but can miss slow dissolves and occasionally flags fast palette shifts. Hard cuts rely on ffmpeg `scdet` (very reliable on real content; a cut immediately after another change can score low and is then caught by the lag-distance check).
* Fade detection only recognises fades through black.
* `-ss` seeking is relative to the container start; sources where audio and video start at very different times may be off by that difference (detection uses a 1 s preroll for ranges).
* With `pipeline.concurrency > 1`, shot numbering across sources follows completion order (ids stay stable afterwards).
* Imports hash the whole file synchronously (use `--fast-hash` / `hash: "fast"` for multi-GB files; it is a labelled fingerprint, not a content hash).
* Frames of a re-detected or edited shot are deleted until `extract` runs again.

## Phase 3 quick start (production tools)

```
video-studio styles list | use photorealistic-live-action | create "Noir" --from black-and-white-film
video-studio adapt generate [--llm] ; adapt lock <asset> hair="short spiky orange hair"
video-studio prompts generate --range 0-180 [--kinds shot_keyframe,image_to_video]
video-studio prompts list|show|edit|approve|history|diff|restore <id> ; prompts check-stale
video-studio prompts polish --dry-run          # optional LLM; clean "not configured" without a provider
video-studio prompts export --name batch1 --with-refs
video-studio continuity report ; storyboard --format both --scene scene_001
video-studio media import clip.mp4 --shot shot_0001 --model x ; media choose <take>
video-studio compare render --shot shot_0001 ; assemble preview --missing original
video-studio profiles list|add|remove
```
Everything is documented in `docs/API.md` (Phase 3). Prompts are deterministic and editable; edits are sticky; nothing is sent to a provider unless you run `adapt generate --llm` or `prompts polish`. Generator profiles are generic (no vendor limits are claimed): define your generator's limits with `profiles add`. Notes: the sidebar "Generated media" count is media FILES (takes are shown on the page); the assembly preview `fit` is `hold` (pad short takes), `trim` (never pad, short takes are flagged), `speed` (retime) or `natural`; deleting a generator profile marks its prompts stale and *orphaned* (filter on the Prompts page); a Production URL such as `#/project/x/production/shot_0004/take_003/wipe` restores the shot, selected take and compare mode on reload.

## Phase 4: generation with OpenArt (via the claude CLI)

```bash
video-studio openart balance                      # needs `claude` logged in with the OpenArt connector enabled
video-studio openart profiles refresh             # catalog + form schemas -> openart:<model>:<mode> profiles
video-studio prompts generate --shots S0001-S0005 --profile openart:vivix-w1:image2video
video-studio generate estimate --shots S0001-S0005 --prompt-kind text_to_video --model vivix-w1 --mode text2video
video-studio generate submit est_xxxxxxxx         # the estimate id is the confirmation; nothing is spent before this
video-studio generate list; video-studio generate credits
```
Results are downloaded and imported as takes (metadata filled in, linked to the prompt version). Cost control: an estimate is single use and expires after 15 minutes; `generation.max_credits` (project) and `limits.max_credits` (global) cap spend; a batch stops at the cap and resumes later (`generate resume`). Security model and what is verified: docs/ARCHITECTURE.md ("Phase 4"). API: docs/API.md ("Generation (Phase 4)"). Phase 4 also adds (docs/API.md has the endpoints, shapes and SSE events):
```bash
video-studio validate shot S0001                  # deterministic checks (+ AI checks when an image_analysis provider is selected)
video-studio assemble run --audio-mode original   # chosen takes -> mp4, audio sync report; then: assemble report | diff | export --format otio|edl|ffmpeg|chapters
video-studio batch import ./season --stages probe,detect,frames; video-studio batch run batch_001
video-studio series export --out bible.json; video-studio series import bible.json --dry-run
```
Phase 4 status: implemented in the backend, CLI, REST API and web UI (generation gate and job console, validation, assembly, batch and series pages). Recent fixes came from browser verification of the UI. Next is running a full episode through the pipeline and tuning prompts, validation thresholds and assembly from real results.

## License

MIT. See [LICENSE](LICENSE). Source videos and generated media are never included in this repository; you are responsible for the rights to any footage you analyse or remake.
