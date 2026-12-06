import http from 'node:http';
import { readdirSync, statSync, existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep, basename, dirname, extname } from 'node:path';
import { Workspace, REPO_ROOT, slugify } from '../workspace.js';
import { JobManager } from '../jobs.js';
import { globalBus } from '../events.js';
import { importSource } from '../sources.js';
import { capabilities } from '../ffmpeg.js';
import { listDetectors } from '../detectors/index.js';
import { DEFAULT_PIPELINE, STAGES, AI_STAGES, PRODUCTION_STAGES, PRODUCTION_AI_STAGES } from '../stages/index.js';
import { KIND_NAMES } from '../production/components.js';
import { checkStale } from '../production/prompts.js';
import { CAPABILITIES, adapterTypes } from '../providers/index.js';
import { INTERCHANGE_SCHEMA_VERSION } from '../exporters/json.js';
import { dryRunPipeline, preflightAi, runStages, runPipeline, retryFailed, pipelineStatus, stageRuns, runnerFor } from '../pipeline.js';
import { listShots, getShot, updateShotMeta, splitShot, mergeShots, insertBoundary, removeBoundary, moveBoundary } from '../shots.js';
import { shotJson } from '../shotjson.js';
import { exportProject, FORMATS, SEMANTIC_FORMATS, PRODUCTION_FORMATS } from '../exporters/index.js';
import { unj } from '../db/db.js';
import { validateSettings } from '../config.js';
import { badRequest, notFound, StudioError } from '../util/errors.js';
import { parseTime } from '../util/time.js';
import { sendJson, sendError, readJson, readBuffer, safeSegments, serveFile, openSse } from './http.js';
import { addSemanticRoutes } from './routes-semantic.js';
import { addProductionRoutes } from './routes-production.js';
import { addGenerationRoutes } from './routes-generation.js';
import { addValidationRoutes } from './routes-validation.js';
import { addAssembleRoutes } from './routes-assemble.js';
import { addBatchRoutes } from './routes-batch.js';

const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.ts', '.mts', '.m2ts', '.mpg', '.mpeg', '.wmv', '.flv', '.ogv', '.3gp']);
const providerCapabilities = () => Object.entries(CAPABILITIES).map(([name, c]) => ({ name, ...c }));
export const MEDIA_DIRS = new Set(['proxies', 'audio', 'shots', 'scenes', 'assets', 'contact-sheets', 'transcripts', 'generated', 'exports']);
const PLAYABLE_V = new Set(['h264', 'vp8', 'vp9', 'av1']);
const PLAYABLE_A = new Set(['aac', 'mp3', 'opus', 'vorbis']);

export function fsRoots() {
  const env = process.env.VIDEO_STUDIO_ROOTS;
  const roots = env ? env.split(':').filter(Boolean) : [homedir(), process.cwd(), tmpdir(), '/Volumes'];
  return [...new Set(roots.map((r) => { try { return realpathSync(r); } catch { return null; } }).filter(Boolean))];
}
const inRoots = (p, roots) => roots.some((r) => p === r || p.startsWith(r + sep));

export function createApp({ workspace = new Workspace(), bus = workspace.bus, webRoot = join(REPO_ROOT, 'web'), jobs = new JobManager(), version = '0.1.0' } = {}) {
  const routes = [];
  // opts.raw = max bytes: the body is NOT parsed as JSON; the handler receives ctx.raw (Buffer)
  const add = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
    routes.push({ method, re, keys, handler, opts });
  };
  // prompts turn "stale" when their inputs change: debounce per project, then re-evaluate (emits prompts.stale when something went stale)
  const STALE_TRIGGERS = new Set(['style.changed', 'canon.changed', 'profiles.changed', 'assets.changed', 'analysis.updated', 'scenes.changed', 'shots.changed', 'locations.updated', 'dialogue.changed']);
  const staleTimers = new Map();
  bus.on('event', (ev) => {
    if (!ev.project || !STALE_TRIGGERS.has(ev.type)) return;
    clearTimeout(staleTimers.get(ev.project));
    const t = setTimeout(() => {
      staleTimers.delete(ev.project);
      try { const p = workspace.open(ev.project); if (p.db.get('SELECT 1 x FROM prompts LIMIT 1')) checkStale(p, { persist: true }); } catch { /* project closed or removed */ }
    }, 400);
    t.unref?.();
    staleTimers.set(ev.project, t);
  });
  const proj = (ctx) => workspace.open(ctx.params.p);
  const idle = (p) => { if (jobs.current(p.slug)) throw new StudioError(`A job (${jobs.current(p.slug).kind}) is running; wait for it or cancel it`, { code: 'BUSY', status: 409 }); };
  const decorateSource = (p, s) => {
    const o = p.sourceJson(s);
    const playable = PLAYABLE_V.has(s.vcodec) && (!s.acodec || PLAYABLE_A.has(s.acodec)) && /mp4|mov|webm|matroska/.test(o.probe?.container || '');
    return { ...o, browser_playable: !!playable, video_url: `/media/${p.slug}/video/${s.id}`, proxy_url: o.has_proxy ? `/media/${p.slug}/video/${s.id}?quality=proxy` : null };
  };
  const projectView = (p) => ({ project: p.info(), sources: p.sources().map((s) => decorateSource(p, s)), config: p.fullConfig(), job: jobs.status(p.slug) });
  const sourcesFrom = (p, body) => {
    const ids = body.sources ?? (body.source ? [body.source] : null);
    return ids ? ids.map((i) => p.sourceRow(i).id) : undefined;
  };
  const overridesOf = (p, body) => {
    const o = body.config ?? {};
    validateSettings(o);
    if (body.persist && Object.keys(o).length) p.setConfig(o);
    return o;
  };
  const startJob = (p, kind, fn) => ({ status: 202, body: { job: jobs.start(p, kind, fn) } });

  // ---------- meta
  add('GET', '/api/health', async () => ({ body: { ok: true, version, node: process.version, projects_root: workspace.root, time: new Date().toISOString() } }));
  add('GET', '/api/capabilities', async () => {
    const c = await capabilities();
    return { body: { ffmpeg: c.ffmpeg, drawtext: c.drawtext, font: c.font, contact_sheet_labels: c.labels, filters: { scdet: !!c.filters.scdet, silencedetect: !!c.filters.silencedetect, xstack: !!c.filters.xstack }, detectors: listDetectors(), stages: STAGES.map((s) => ({ name: s.name, version: s.version, deps: s.deps, soft_deps: s.softDeps ?? [], scope: s.scope, ai: !!s.ai })), default_pipeline: DEFAULT_PIPELINE, export_formats: FORMATS, semantic_export_formats: SEMANTIC_FORMATS, production_export_formats: PRODUCTION_FORMATS, production_stages: PRODUCTION_STAGES, production_ai_stages: PRODUCTION_AI_STAGES, prompt_kinds: KIND_NAMES, generation: { implemented: true, provider: 'openart', via: 'claude CLI connector shim', gate: 'estimate -> confirm_estimate_id', docs: 'docs/API.md#generation-phase-4' }, ai_stages: AI_STAGES, provider_capabilities: providerCapabilities(), adapter_types: adapterTypes(), interchange_schema_version: INTERCHANGE_SCHEMA_VERSION } };
  });
  add('GET', '/api/fs', async (ctx) => {
    const roots = fsRoots();
    if (!ctx.query.path) return { body: { path: null, parent: null, roots, entries: roots.map((r) => ({ name: r, path: r, type: 'dir' })) } };
    let real;
    try { real = realpathSync(resolve(ctx.query.path)); } catch { throw notFound('Path'); }
    if (!inRoots(real, roots)) throw new StudioError('Path is outside the browsable roots (set VIDEO_STUDIO_ROOTS to change them)', { code: 'FORBIDDEN', status: 403 });
    if (!statSync(real).isDirectory()) throw badRequest('Not a directory');
    const hidden = ctx.query.hidden === '1';
    const entries = [];
    for (const name of readdirSync(real)) {
      if (!hidden && name.startsWith('.')) continue;
      const p = join(real, name);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) entries.push({ name, path: p, type: 'dir' });
      else if (st.isFile() && VIDEO_EXT.has(extname(name).toLowerCase())) entries.push({ name, path: p, type: 'video', size: st.size, mtime: st.mtime.toISOString() });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    const parent = inRoots(dirname(real), roots) && dirname(real) !== real ? dirname(real) : null;
    return { body: { path: real, parent, roots, entries } };
  });

  // ---------- projects
  add('GET', '/api/projects', async () => ({ body: { projects: workspace.list() } }));
  add('POST', '/api/projects', async (ctx) => {
    const b = ctx.body;
    if (!b.name || typeof b.name !== 'string') throw badRequest('name required');
    const p = workspace.create(b.name);
    const added = [];
    try {
      for (const s of b.sources ?? []) {
        const spec = typeof s === 'string' ? { path: s } : s;
        const r = await importSource(p, spec.path, { mode: spec.mode, hash: spec.hash });
        added.push({ ...decorateSource(p, r.source), duplicate: r.duplicate });
      }
    } catch (e) { workspace.delete(p.slug); throw e; }
    return { status: 201, body: { ...projectView(p), added } };
  });
  add('GET', '/api/projects/:p', async (ctx) => ({ body: projectView(proj(ctx)) }));
  add('DELETE', '/api/projects/:p', async (ctx) => {
    const p = proj(ctx); idle(p);
    workspace.delete(p.slug);
    return { body: { deleted: ctx.params.p } };
  });
  add('GET', '/api/projects/:p/config', async (ctx) => ({ body: { config: proj(ctx).fullConfig() } }));
  add('PUT', '/api/projects/:p/config', async (ctx) => ({ body: { config: proj(ctx).setConfig(ctx.body.config ?? ctx.body) } }));

  // ---------- sources
  add('GET', '/api/projects/:p/sources', async (ctx) => { const p = proj(ctx); return { body: { sources: p.sources().map((s) => decorateSource(p, s)) } }; });
  add('POST', '/api/projects/:p/sources', async (ctx) => {
    const p = proj(ctx); idle(p);
    if (!ctx.body.path) throw badRequest('path required (absolute server-side path)');
    const roots = fsRoots();
    let real; try { real = realpathSync(resolve(ctx.body.path)); } catch { throw new StudioError(`File not found: ${ctx.body.path}`, { code: 'FILE_NOT_FOUND', status: 404 }); }
    if (!inRoots(real, roots)) throw new StudioError('Path is outside the allowed roots (set VIDEO_STUDIO_ROOTS to change them)', { code: 'FORBIDDEN', status: 403 });
    const r = await importSource(p, real, { mode: ctx.body.mode, hash: ctx.body.hash });
    return { status: r.duplicate ? 200 : 201, body: { source: decorateSource(p, r.source), duplicate: r.duplicate } };
  });
  add('GET', '/api/projects/:p/sources/:s', async (ctx) => { const p = proj(ctx); return { body: { source: decorateSource(p, p.sourceRow(ctx.params.s)) } }; });

  // ---------- shots
  add('GET', '/api/projects/:p/shots', async (ctx) => {
    const p = proj(ctx);
    const { total, limit, offset, rows } = listShots(p, ctx.query);
    const sm = new Map(p.sources().map((s) => [s.id, s]));
    const frames = ctx.query.frames !== '0';
    return { body: { total, limit, offset, shots: rows.map((r) => shotJson(p, r, { frames, sources: sm })) } };
  });
  add('GET', '/api/projects/:p/shots/:id', async (ctx) => { const p = proj(ctx); return { body: { shot: shotJson(p, getShot(p, ctx.params.id)) } }; });
  add('PATCH', '/api/projects/:p/shots/:id', async (ctx) => { const p = proj(ctx); idle(p); return { body: { shot: updateShotMeta(p, ctx.params.id, ctx.body) } }; });
  add('POST', '/api/projects/:p/shots/:id/split', async (ctx) => { const p = proj(ctx); idle(p); return { body: splitShot(p, ctx.params.id, parseTime(ctx.body.time)) }; });
  add('POST', '/api/projects/:p/shots/:id/merge', async (ctx) => { const p = proj(ctx); idle(p); return { body: mergeShots(p, ctx.params.id, ctx.body.direction ?? 'next') }; });
  add('POST', '/api/projects/:p/shots/:id/move', async (ctx) => { const p = proj(ctx); idle(p); return { body: moveBoundary(p, ctx.params.id, ctx.body.edge, parseTime(ctx.body.time)) }; });
  add('POST', '/api/projects/:p/boundaries', async (ctx) => { const p = proj(ctx); idle(p); return { status: 201, body: insertBoundary(p, p.resolveSourceId(ctx.body.source), parseTime(ctx.body.time)) }; });
  add('POST', '/api/projects/:p/boundaries/remove', async (ctx) => { const p = proj(ctx); idle(p); return { body: removeBoundary(p, p.resolveSourceId(ctx.body.source), parseTime(ctx.body.time)) }; });

  // ---------- processing (all return 202 + job; progress over SSE)
  add('POST', '/api/projects/:p/detect', async (ctx) => {
    const p = proj(ctx); const b = ctx.body; const overrides = overridesOf(p, b);
    const sid = p.resolveSourceId(b.source);
    return startJob(p, 'detect', ({ signal }) => runStages(p, ['detect'], { sourceIds: [sid], overrides: { detect: overrides.detect }, force: b.force === true, signal, extra: b.range ? { detect: { range: b.range } } : {} }));
  });
  add('POST', '/api/projects/:p/extract', async (ctx) => {
    const p = proj(ctx); const b = ctx.body; const overrides = overridesOf(p, b);
    if (b.shots) for (const id of b.shots) getShot(p, id);
    return startJob(p, 'extract', ({ signal }) => runStages(p, ['frames'], { sourceIds: sourcesFrom(p, b), overrides: { frames: overrides.frames }, force: b.force ? ['frames'] : false, signal, extra: b.shots ? { frames: { shotIds: b.shots } } : {} }));
  });
  add('POST', '/api/projects/:p/sheets', async (ctx) => {
    const p = proj(ctx); const b = ctx.body; const overrides = overridesOf(p, b);
    return startJob(p, 'sheets', ({ signal }) => runStages(p, ['contact_sheets'], { sourceIds: sourcesFrom(p, b), overrides: { sheets: overrides.sheets }, force: b.force ? ['contact_sheets'] : false, signal, extra: b.range ? { contact_sheets: { range: b.range } } : {} }));
  });
  for (const [route, stage, key] of [['audio', 'audio', 'audio'], ['proxy', 'proxy', 'proxy'], ['previews', 'previews', 'previews']]) {
    add('POST', `/api/projects/:p/${route}`, async (ctx) => {
      const p = proj(ctx); const b = ctx.body; const overrides = overridesOf(p, b);
      return startJob(p, stage, ({ signal }) => runStages(p, [stage], { sourceIds: sourcesFrom(p, b), overrides: { [key]: overrides[key] }, force: b.force ? [stage] : false, signal, extra: b.shots ? { [stage]: { shotIds: b.shots } } : {} }));
    });
  }
  add('POST', '/api/projects/:p/pipeline/run', async (ctx) => {
    const p = proj(ctx); const b = ctx.body; const overrides = overridesOf(p, b);
    const opts = { stages: b.stages, sourceIds: sourcesFrom(p, b), overrides, force: b.force === true ? true : (Array.isArray(b.force) ? b.force : false), retries: b.retries, ai: b.ai === true, maxCostUsd: b.max_cost_usd, allowUnpriced: b.allow_unpriced === true, shots: b.shots, range: b.range };
    if (b.dry_run === true) return { body: dryRunPipeline(p, opts) };
    const est = opts.ai ? preflightAi(p, opts) : null;   // refuses (402 COST_LIMIT) BEFORE a job is created
    const r = startJob(p, 'pipeline', ({ signal }) => runPipeline(p, { ...opts, signal }));
    // up-front warning: stages that will not fit the remaining call/token/spend cap are listed (the run still starts and stops PARTIAL, resumable)
    if (est?.cap_plan?.message) r.body.cap_warning = { message: est.cap_plan.message, wont_fit: est.cap_plan.wont_fit, cap_plan: est.cap_plan };
    return r;
  });
  add('POST', '/api/projects/:p/pipeline/cancel', async (ctx) => ({ body: { job: jobs.cancel(proj(ctx).slug) } }));
  add('POST', '/api/projects/:p/pipeline/retry', async (ctx) => { const p = proj(ctx); return startJob(p, 'retry', ({ signal }) => retryFailed(p, { signal, retries: ctx.body.retries })); });
  add('GET', '/api/projects/:p/pipeline/status', async (ctx) => { const p = proj(ctx); return { body: { ...pipelineStatus(p), ...jobs.status(p.slug) } }; });
  add('POST', '/api/projects/:p/invalidate', async (ctx) => {
    const p = proj(ctx); idle(p); const b = ctx.body;
    const stages = b.stages ?? ['frames', 'contact_sheets', 'previews'];
    for (const st of stages) if (!['frames', 'contact_sheets', 'previews'].includes(st)) throw badRequest(`stage "${st}" has no per-shot cache; use pipeline/run with force`);
    const shots = runnerFor(p).invalidate({ sourceId: p.resolveSourceId(b.source), from: b.from != null ? parseTime(b.from) : undefined, to: b.to != null ? parseTime(b.to) : undefined, stages });
    return { body: { invalidated_shots: shots, stages } };
  });
  add('GET', '/api/projects/:p/stage-runs', async (ctx) => ({ body: { runs: stageRuns(proj(ctx), { stage: ctx.query.stage, scope: ctx.query.scope, status: ctx.query.status, limit: Number(ctx.query.limit) || 100 }) } }));
  add('GET', '/api/projects/:p/log', async (ctx) => ({ body: { events: proj(ctx).events({ limit: Math.min(Number(ctx.query.limit) || 100, 1000), sinceId: Number(ctx.query.since) || 0, type: ctx.query.type }) } }));

  // ---------- assets / sheets / exports
  const assetJson = (p, a) => ({ id: a.id, kind: a.kind, name: a.name, path: a.path, url: `/media/${p.slug}/${a.path}`, meta: unj(a.meta), created_at: a.created_at, updated_at: a.updated_at,
    links: p.db.all('SELECT target_type,target_id,role FROM asset_links WHERE asset_id=?', a.id) });
  add('GET', '/api/projects/:p/assets', async (ctx) => {
    const p = proj(ctx);
    const rows = ctx.query.kind ? p.db.all('SELECT * FROM assets WHERE kind=? ORDER BY id', ctx.query.kind) : p.db.all('SELECT * FROM assets ORDER BY id');
    return { body: { assets: rows.map((a) => assetJson(p, a)) } };
  });
  add('GET', '/api/projects/:p/sheets', async (ctx) => {
    const p = proj(ctx);
    return { body: { sheets: p.db.all(`SELECT * FROM assets WHERE kind='contact_sheet' ORDER BY id`).map((a) => assetJson(p, a)).filter((a) => !ctx.query.kind || a.meta?.kind === ctx.query.kind) } };
  });
  add('POST', '/api/projects/:p/export', async (ctx) => {
    const p = proj(ctx); const fmt = ctx.body.format;
    if (!FORMATS.includes(fmt) && !SEMANTIC_FORMATS.includes(fmt) && !PRODUCTION_FORMATS.includes(fmt)) throw badRequest(`format must be one of ${[...FORMATS, ...SEMANTIC_FORMATS, ...PRODUCTION_FORMATS].join(', ')}`);
    if (ctx.body.out) throw badRequest('custom output paths are not accepted over HTTP; exports go to <project>/exports');
    if (fmt === 'bundle') return startJob(p, 'export-bundle', ({ signal }) => exportProject(p, 'bundle', { signal, options: ctx.body.options ?? {} }));
    return { body: await exportProject(p, fmt, { source: ctx.body.source ? p.resolveSourceId(ctx.body.source) : undefined, options: ctx.body.options ?? {} }) };
  });
  add('GET', '/api/projects/:p/exports', async (ctx) => {
    const p = proj(ctx); const dir = p.path('exports');
    const files = existsSync(dir) ? readdirSync(dir).map((name) => { const st = statSync(join(dir, name)); return { name, type: st.isDirectory() ? 'dir' : 'file', size: st.size, mtime: st.mtime.toISOString(), url: st.isFile() ? `/media/${p.slug}/exports/${encodeURIComponent(name)}` : null }; }) : [];
    return { body: { exports: files } };
  });

  addSemanticRoutes({ add, proj, idle, startJob, workspace, jobs, fsRoots, inRoots });
  addProductionRoutes({ add, proj, idle, startJob, fsRoots, inRoots });
  addGenerationRoutes({ add, proj, idle, startJob });
  addValidationRoutes({ add, proj });
  addAssembleRoutes({ add, proj, idle, startJob });
  addBatchRoutes({ add, proj, workspace, inRoots, fsRoots });

  // ---------- media + static
  function serveMedia(req, res, rest) {
    const segs = safeSegments(rest);
    const [slug, top, ...tail] = segs;
    if (!slug || !top) throw notFound('Media');
    if (slug !== slugify(slug)) throw badRequest('bad project');
    const p = workspace.open(slug);
    if (top === 'video') {
      const src = p.sourceRow(tail[0]);
      const url = new URL(req.url, 'http://x');
      const q = url.searchParams.get('quality') || 'auto';
      const proxy = p.path('proxies', `${src.id}.mp4`);
      const dec = decorateSource(p, src);
      const useProxy = existsSync(proxy) && (q === 'proxy' || (q === 'auto' && !dec.browser_playable));
      return serveFile(req, res, useProxy ? proxy : p.sourcePath(src), { cache: 'no-cache' });
    }
    if (!MEDIA_DIRS.has(top)) throw new StudioError('Not found', { code: 'NOT_FOUND', status: 404 });
    return serveFile(req, res, join(p.dir, top, ...tail), { root: p.dir });
  }
  function serveStatic(req, res, pathname) {
    const segs = safeSegments(pathname);
    let abs = join(webRoot, ...segs);
    if (!segs.length) abs = join(webRoot, 'index.html');
    if (!existsSync(abs) || statSync(abs).isDirectory()) {
      const index = join(webRoot, 'index.html');
      if (!extname(pathname) && existsSync(index)) abs = index;
      else if (!segs.length) {
        const body = '<!doctype html><meta charset="utf-8"><title>Video Studio</title><body style="font:16px system-ui;margin:2rem"><h1>Video Studio API</h1><p>The web UI has not been built yet (web/index.html is missing). The REST API is live: <a href="/api/health">/api/health</a>, <a href="/api/projects">/api/projects</a>. See docs/API.md.</p>';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(body);
      } else throw notFound('File');
    }
    return serveFile(req, res, abs, { root: webRoot });
  }

  const hostOk = (req, port) => {
    const h = (req.headers.host || '').toLowerCase();
    if (!h) return false;
    const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
    return app.allowAnyHost || ['127.0.0.1', 'localhost', '[::1]'].includes(name) || (app.extraHosts || []).includes(name);
  };

  async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!hostOk(req)) throw new StudioError('Invalid Host header', { code: 'FORBIDDEN', status: 403 });
      const origin = req.headers.origin;
      if (origin && req.method !== 'GET' && req.method !== 'HEAD') {
        let oh; try { oh = new URL(origin).host; } catch { oh = ''; }
        if (oh !== req.headers.host) throw new StudioError('Cross-origin request rejected', { code: 'FORBIDDEN', status: 403 });
      }
      const pathname = url.pathname;
      if (pathname === '/api/events' && req.method === 'GET') {
        const project = url.searchParams.get('project') || undefined;
        if (project) workspace.open(project);
        return openSse(req, res, bus, { project, lastId: Number(req.headers['last-event-id']) || Number(url.searchParams.get('last_id')) || 0 });
      }
      if (pathname.startsWith('/media/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new StudioError('Method not allowed', { code: 'METHOD', status: 405 });
        return serveMedia(req, res, pathname.slice('/media/'.length));
      }
      if (pathname.startsWith('/api/')) {
        for (const r of routes) {
          if (r.method !== req.method) continue;
          const m = r.re.exec(pathname);
          if (!m) continue;
          const params = {};
          r.keys.forEach((k, i) => { try { params[k] = decodeURIComponent(m[i + 1]); } catch { throw badRequest('bad URL encoding'); } });
          const hasBody = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
          const raw = r.opts.raw && hasBody ? await readBuffer(req, r.opts.raw) : null;
          const body = hasBody && !raw ? await readJson(req) : {};
          const out = await r.handler({ params, query: Object.fromEntries(url.searchParams), body, raw, req });
          if (out.text !== undefined) {
            res.writeHead(out.status ?? 200, { 'Content-Type': out.contentType ?? 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(out.text), 'Cache-Control': 'no-store', ...(out.filename ? { 'Content-Disposition': `attachment; filename="${out.filename}"` } : {}) });
            return res.end(out.text);
          }
          return sendJson(res, out.status ?? 200, out.body);
        }
        const known = routes.some((r) => r.re.test(pathname));
        throw new StudioError(known ? 'Method not allowed' : 'Unknown API endpoint', { code: known ? 'METHOD' : 'NOT_FOUND', status: known ? 405 : 404 });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new StudioError('Method not allowed', { code: 'METHOD', status: 405 });
      return serveStatic(req, res, pathname);
    } catch (e) { sendError(res, e); }
  }
  const app = { handler, workspace, bus, jobs, routes, allowAnyHost: false, extraHosts: [] };
  return app;
}

export function startServer({ port = 8080, host = '127.0.0.1', ...opts } = {}) {
  const app = createApp(opts);
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') app.allowAnyHost = true;
  const server = http.createServer(app.handler);
  return new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(port, host, () => res({ server, app, port: server.address().port, host, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) }));
  });
}
export { basename };
