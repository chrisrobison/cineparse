# PHP API layer

Apache serves the static UI. Every `/api/*` request goes to `api/public/index.php`, which either answers it from PHP
or forwards it to the Node worker (making sure the worker is running first). The contract for both is `docs/API.md`.

```
request ─> guards (Host / Origin, same as Node) ─> PHP route?  yes ─> answer, header X-Served-By: php
                                                              no / Fallback ─> ensure worker ─> forward, X-Served-By: node
```

## The fallback rule

A PHP route answers only when it is sure. Anything unexpected throws `Fallback`, and the request is forwarded to Node:
unknown project, unknown id, bad `type` / `status` filter, non-numeric number, negative paging, a database whose
`schema_migrations` max version differs from `Workspace::SCHEMA_VERSION`, or any unexpected PHP error. Consequences:

* error responses (404, 400 ...) always come from Node, so their shape cannot drift;
* when a migration lands in Node, every PHP route silently hands over to Node until `SCHEMA_VERSION` and the PHP code are updated;
* PHP never writes a project database (it opens it `SQLITE_OPEN_READONLY`).

## Routes owned by PHP

| Area | Routes |
|---|---|
| Worker | `GET /api/worker/status`, `POST /api/worker/start` |
| Projects | `GET /api/projects` |
| Sources | `GET /api/projects/:p/sources`, `.../sources/:s` |
| Shots | `GET /api/projects/:p/shots` (all filters), `.../shots/:id` |
| History | `GET /api/projects/:p/stage-runs`, `.../log` |
| Scenes | `GET .../scenes`, `.../scenes/boundaries`, `.../scenes/unassigned`, `.../scenes/:id`, `.../sequences` |
| Catalog | `GET .../catalog/assets`, `.../catalog/assets/:id`, `.../catalog/assets/:id/history`, `.../catalog/aliases`, `.../catalog/proposals`, `.../catalog/auto-merges`, `.../audit` |
| Dialogue | `GET .../dialogue`, `.../speakers` |
| Takes / media | `GET .../takes`, `.../takes/:id`, `.../shots/:shot/takes`, `.../media`, `.../media/:id`, `.../series/links` |

Everything else is forwarded to Node, for one of these reasons:

* **needs project config** (`DEFAULT_CONFIG` merging and validation in `src/config.js`): `config`, the project view, `ai`, `analysis`, `styles`, `profiles`, `prompts`, `production/*`, `continuity`, `generate/*`, `validate/*`;
* **needs in-memory worker state**: the project view and `pipeline/status` include the running job;
* **runs an external tool**: `capabilities` (ffmpeg), `providers/detect`, `openart/*` (the `claude` CLI);
* **every write** (see below).

## Why writes stay in Node

Even the smallest write (`PATCH /shots/:id` notes or tags) does more than update a row: `afterEdit` rebuilds the derived
`project.json` and `shots/*/metadata.json`, re-syncs scene membership and boundaries using project config, emits the
`shots.changed` event that feeds SSE, and triggers the stale-prompt check. Those listeners and the one-job-per-project
lock live in the worker's process. Doing the row update in PHP would mean either porting the scene engine and the derived
files, or calling Node for all the side effects, and in both cases duplicating validation for no gain. So the worker
owns mutation, events and derived state; PHP owns routing, supervision and the plain reads.

## Parity harness

`npm run parity` (stack running) requests every PHP-owned GET route through Apache/PHP and straight from the worker and
requires identical status and JSON (key order ignored, numbers compared with a tolerance) and the expected `X-Served-By`.
URLs come from `test/parity/cases.mjs`; a path starting with `~` is an expected fallback (Node must answer it, identically).

To move a route to PHP: read the Node handler and the service function behind it, port the happy path into
`api/src/*.php`, register it in `api/src/routes/*.php` (static paths before `:id` patterns), add cases to
`test/parity/cases.mjs` (including filters, an unknown id as a `~` case, and merged/edge records), and run `npm run parity`.
Reproduce JavaScript behaviour on purpose: `Js::round` is `Math.round`, `Js::numOr` is `Number(x) || default`,
`Request::q()` is string truthiness, JSON columns decode to objects so `{}` stays `{}`.
