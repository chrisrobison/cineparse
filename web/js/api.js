// Thin client for the HTTP API described in docs/API.md. Every method returns parsed JSON or throws ApiError.
export class ApiError extends Error {
  constructor(message, { code = 'ERROR', status = 0, details } = {}) {
    super(message); this.name = 'ApiError'; this.code = code; this.status = status; this.details = details;
  }
}

async function req(method, path, body, { signal } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method, signal,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError('Cannot reach the server (is it running?)', { code: 'NETWORK' });
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  if (!res.ok) {
    const e = json?.error;
    let msg = e?.message || `${method} ${path} failed (${res.status})`;
    if (e?.details?.allowed) msg += ` (allowed: ${[].concat(e.details.allowed).join(', ')})`;
    throw new ApiError(msg, { code: e?.code, status: res.status, details: e?.details });
  }
  return json;
}
const qs = (o) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o || {})) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
};
const P = (slug) => `/api/projects/${encodeURIComponent(slug)}`;

export const api = {
  health: () => req('GET', '/api/health'),
  capabilities: () => req('GET', '/api/capabilities'),
  fs: (path, hidden) => req('GET', `/api/fs${qs({ path, hidden: hidden ? 1 : '' })}`),
  projects: () => req('GET', '/api/projects'),
  createProject: (body) => req('POST', '/api/projects', body),
  project: (s) => req('GET', P(s)),
  deleteProject: (s) => req('DELETE', P(s)),
  getConfig: (s) => req('GET', `${P(s)}/config`),
  putConfig: (s, config) => req('PUT', `${P(s)}/config`, { config }),
  addSource: (s, body) => req('POST', `${P(s)}/sources`, body),

  shots: (s, q = {}) => req('GET', `${P(s)}/shots${qs({ limit: 5000, ...q })}`),
  shot: (s, id) => req('GET', `${P(s)}/shots/${id}`),
  patchShot: (s, id, body) => req('PATCH', `${P(s)}/shots/${id}`, body),
  split: (s, id, time) => req('POST', `${P(s)}/shots/${id}/split`, { time }),
  merge: (s, id, direction) => req('POST', `${P(s)}/shots/${id}/merge`, { direction }),
  move: (s, id, edge, time) => req('POST', `${P(s)}/shots/${id}/move`, { edge, time }),
  insertBoundary: (s, source, time) => req('POST', `${P(s)}/boundaries`, { source, time }),
  removeBoundary: (s, source, time) => req('POST', `${P(s)}/boundaries/remove`, { source, time }),

  detect: (s, body) => req('POST', `${P(s)}/detect`, body),
  extract: (s, body) => req('POST', `${P(s)}/extract`, body),
  sheets: (s, body) => req('POST', `${P(s)}/sheets`, body),
  audio: (s, body) => req('POST', `${P(s)}/audio`, body),
  proxy: (s, body) => req('POST', `${P(s)}/proxy`, body),
  previews: (s, body) => req('POST', `${P(s)}/previews`, body),
  pipelineRun: (s, body) => req('POST', `${P(s)}/pipeline/run`, body),
  pipelineRetry: (s, body) => req('POST', `${P(s)}/pipeline/retry`, body),
  cancel: (s) => req('POST', `${P(s)}/pipeline/cancel`, {}),
  status: (s) => req('GET', `${P(s)}/pipeline/status`),
  stageRuns: (s, q) => req('GET', `${P(s)}/stage-runs${qs(q)}`),
  log: (s, q) => req('GET', `${P(s)}/log${qs(q)}`),
  invalidate: (s, body) => req('POST', `${P(s)}/invalidate`, body),

  sheetList: (s, kind) => req('GET', `${P(s)}/sheets${qs({ kind })}`),
  exportProject: (s, format, extra) => req('POST', `${P(s)}/export`, { format, ...(extra || {}) }),
  exports: (s) => req('GET', `${P(s)}/exports`),

  // ---- Phase 2: providers (user level)
  providers: () => req('GET', '/api/providers'),
  createProvider: (body) => req('POST', '/api/providers', body),
  updateProvider: (id, body) => req('PUT', `/api/providers/${encodeURIComponent(id)}`, body),
  deleteProvider: (id) => req('DELETE', `/api/providers/${encodeURIComponent(id)}`),
  testProvider: (id) => req('POST', `/api/providers/${encodeURIComponent(id)}/test`, {}),
  detectProviders: (kind, command) => req('GET', `/api/providers/detect${kind ? `?kind=${encodeURIComponent(kind)}${command ? `&command=${encodeURIComponent(command)}` : ''}` : ''}`),
  detectProvider: (id) => req('POST', `/api/providers/${encodeURIComponent(id)}/detect`, {}),
  putGlobalLimits: (limits) => req('PUT', '/api/ai/limits', { limits }),
  // ---- per-project AI
  ai: (s) => req('GET', `${P(s)}/ai`),
  putAi: (s, body) => req('PUT', `${P(s)}/ai`, body),
  spend: (s) => req('GET', `${P(s)}/ai/spend`),
  calls: (s, q) => req('GET', `${P(s)}/ai/calls${qs(q)}`),
  estimate: (s, body) => req('POST', `${P(s)}/ai/estimate`, body),
  analyze: (s, body) => req('POST', `${P(s)}/analyze`, body),
  transcribe: (s, body) => req('POST', `${P(s)}/transcribe`, body),
  discover: (s, body) => req('POST', `${P(s)}/catalog/discover`, body),
  consolidate: (s, body) => req('POST', `${P(s)}/locations/consolidate`, body),
  identifyScenes: (s, body) => req('POST', `${P(s)}/scenes/identify`, body),
  sceneSheets: (s, body) => req('POST', `${P(s)}/scenes/sheets`, body || {}),
  // ---- analysis
  analyses: (s, q) => req('GET', `${P(s)}/analysis${qs({ limit: 5000, ...q })}`),
  analysis: (s, id) => req('GET', `${P(s)}/shots/${id}/analysis`),
  putAnalysis: (s, id, body) => req('PUT', `${P(s)}/shots/${id}/analysis`, body),
  reviewAnalysis: (s, id, action) => req('POST', `${P(s)}/shots/${id}/analysis/review`, { action }),
  revertAnalysis: (s, id) => req('DELETE', `${P(s)}/shots/${id}/analysis/edit`),
  // ---- catalog
  assets: (s, q) => req('GET', `${P(s)}/catalog/assets${qs(q)}`),
  asset: (s, id) => req('GET', `${P(s)}/catalog/assets/${encodeURIComponent(id)}`),
  createAsset: (s, body) => req('POST', `${P(s)}/catalog/assets`, body),
  patchAsset: (s, id, body) => req('PATCH', `${P(s)}/catalog/assets/${encodeURIComponent(id)}`, body),
  assetOp: (s, id, op, body) => req('POST', `${P(s)}/catalog/assets/${encodeURIComponent(id)}/${op}`, body || {}),
  deleteImage: (s, id, img) => req('DELETE', `${P(s)}/catalog/assets/${encodeURIComponent(id)}/images/${img}`),
  assetHistory: (s, id) => req('GET', `${P(s)}/catalog/assets/${encodeURIComponent(id)}/history?limit=100`),
  proposals: (s, q) => req('GET', `${P(s)}/catalog/proposals${qs({ status: 'open', ...q })}`),
  acceptProposal: (s, id, body) => req('POST', `${P(s)}/catalog/proposals/${id}/accept`, body || {}),
  dismissProposal: (s, id) => req('POST', `${P(s)}/catalog/proposals/${id}/dismiss`, {}),
  aliases: (s) => req('GET', `${P(s)}/catalog/aliases`),
  location: (s, id) => req('GET', `${P(s)}/locations/${encodeURIComponent(id)}`),
  // ---- scenes / sequences
  scenes: (s, q) => req('GET', `${P(s)}/scenes${qs(q)}`),
  scene: (s, id) => req('GET', `${P(s)}/scenes/${encodeURIComponent(id)}`),
  createScene: (s, body) => req('POST', `${P(s)}/scenes`, body),
  patchScene: (s, id, body) => req('PATCH', `${P(s)}/scenes/${encodeURIComponent(id)}`, body),
  deleteScene: (s, id) => req('DELETE', `${P(s)}/scenes/${encodeURIComponent(id)}`),
  moveShots: (s, id, shots) => req('POST', `${P(s)}/scenes/${encodeURIComponent(id)}/move-shots`, { shots }),
  splitScene: (s, id, at_shot) => req('POST', `${P(s)}/scenes/${encodeURIComponent(id)}/split`, { at_shot }),
  mergeScenes: (s, id, from) => req('POST', `${P(s)}/scenes/${encodeURIComponent(id)}/merge`, { from }),
  sequences: (s) => req('GET', `${P(s)}/sequences`),
  createSequence: (s, body) => req('POST', `${P(s)}/sequences`, body),
  patchSequence: (s, id, body) => req('PATCH', `${P(s)}/sequences/${encodeURIComponent(id)}`, body),
  deleteSequence: (s, id) => req('DELETE', `${P(s)}/sequences/${encodeURIComponent(id)}`),
  sequenceProposals: (s) => req('GET', `${P(s)}/sequences/proposals`),
  // ---- dialogue
  dialogue: (s, q) => req('GET', `${P(s)}/dialogue${qs({ with_shots: 1, limit: 1000, ...q })}`),
  addLine: (s, body) => req('POST', `${P(s)}/dialogue`, body),
  patchLine: (s, id, body) => req('PATCH', `${P(s)}/dialogue/${encodeURIComponent(id)}`, body),
  deleteLine: (s, id) => req('DELETE', `${P(s)}/dialogue/${encodeURIComponent(id)}`),
  revertLine: (s, id) => req('POST', `${P(s)}/dialogue/${encodeURIComponent(id)}/revert`, {}),
  speakers: (s, source) => req('GET', `${P(s)}/speakers${qs({ source })}`),
  putSpeaker: (s, body) => req('PUT', `${P(s)}/speakers`, body),
  renameSpeaker: (s, body) => req('POST', `${P(s)}/speakers/rename`, body),
  transcriptUrl: (s, format, source) => `${P(s)}/transcript${qs({ format, source })}`,
  audit: (s, q) => req('GET', `${P(s)}/audit${qs(q)}`),

  // ---- Phase 3: styles, profiles, canon, prompts, continuity, storyboards, media/takes
  styles: (s, q) => req('GET', `${P(s)}/styles${qs(q)}`),
  style: (s, id, version) => req('GET', `${P(s)}/styles/${encodeURIComponent(id)}${qs({ version })}`),
  createStyle: (s, body) => req('POST', `${P(s)}/styles`, body),
  putStyle: (s, id, body) => req('PUT', `${P(s)}/styles/${encodeURIComponent(id)}`, body),
  styleHistory: (s, id) => req('GET', `${P(s)}/styles/${encodeURIComponent(id)}/history`),
  archiveStyle: (s, id, archived = true) => req('POST', `${P(s)}/styles/${encodeURIComponent(id)}/archive`, { archived }),
  setActiveStyle: (s, style_id) => req('PUT', `${P(s)}/styles/active`, { style_id }),
  shotStyle: (s, shot) => req('GET', `${P(s)}/shots/${shot}/style`),
  setShotStyle: (s, shot, style_id) => req('PUT', `${P(s)}/shots/${shot}/style`, { style_id }),
  profiles: (s) => req('GET', `${P(s)}/profiles`),
  createProfile: (s, body) => req('POST', `${P(s)}/profiles`, body),
  putProfile: (s, id, body) => req('PUT', `${P(s)}/profiles/${encodeURIComponent(id)}`, body),
  deleteProfile: (s, id) => req('DELETE', `${P(s)}/profiles/${encodeURIComponent(id)}`),
  pAssets: (s, q) => req('GET', `${P(s)}/production/assets${qs(q)}`),
  pAsset: (s, id, style) => req('GET', `${P(s)}/production/assets/${encodeURIComponent(id)}${qs({ style })}`),
  canon: (s, id) => req('GET', `${P(s)}/production/assets/${encodeURIComponent(id)}/canon`),
  putCanon: (s, id, fields) => req('PUT', `${P(s)}/production/assets/${encodeURIComponent(id)}/canon`, { fields }),
  lockCanon: (s, id, keys, locked = true) => req('POST', `${P(s)}/production/assets/${encodeURIComponent(id)}/canon/lock`, { keys, locked }),
  adaptation: (s, id, style) => req('GET', `${P(s)}/production/assets/${encodeURIComponent(id)}/adaptations${qs({ style })}`),
  putAdaptation: (s, id, body) => req('PUT', `${P(s)}/production/assets/${encodeURIComponent(id)}/adaptations`, body),
  adaptationOp: (s, id, op, body) => req('POST', `${P(s)}/production/assets/${encodeURIComponent(id)}/adaptations/${op}`, body || {}),
  adaptGenerate: (s, body) => req('POST', `${P(s)}/adaptations/generate`, body || {}),
  references: (s, id) => req('GET', `${P(s)}/production/assets/${encodeURIComponent(id)}/references`),
  addReference: (s, id, body) => req('POST', `${P(s)}/production/assets/${encodeURIComponent(id)}/references`, body),
  primaryReference: (s, id, ref) => req('PUT', `${P(s)}/production/assets/${encodeURIComponent(id)}/references/${ref}/primary`, {}),
  deleteReference: (s, id, ref) => req('DELETE', `${P(s)}/production/assets/${encodeURIComponent(id)}/references/${ref}`),
  wardrobeOverrides: (s) => req('GET', `${P(s)}/wardrobe/overrides`),
  addWardrobeOverride: (s, body) => req('POST', `${P(s)}/wardrobe/overrides`, body),
  deleteWardrobeOverride: (s, id) => req('DELETE', `${P(s)}/wardrobe/overrides/${id}`),
  shotWardrobe: (s, shot) => req('GET', `${P(s)}/shots/${shot}/wardrobe`),

  promptKinds: (s) => req('GET', `${P(s)}/prompts/kinds`),
  promptsGenerate: (s, body) => req('POST', `${P(s)}/prompts/generate`, body || {}),
  promptsPolish: (s, body) => req('POST', `${P(s)}/prompts/polish`, body || {}),
  checkStale: (s, persist = true) => req('POST', `${P(s)}/prompts/check-stale`, { persist }),
  prompts: (s, q) => req('GET', `${P(s)}/prompts${qs({ limit: 5000, ...q })}`),
  prompt: (s, id, q) => req('GET', `${P(s)}/prompts/${id}${qs(q)}`),
  putPrompt: (s, id, body) => req('PUT', `${P(s)}/prompts/${id}`, body),
  promptHistory: (s, id) => req('GET', `${P(s)}/prompts/${id}/history`),
  promptDiff: (s, id, from, to) => req('GET', `${P(s)}/prompts/${id}/diff${qs({ from, to })}`),
  promptOp: (s, id, op, body) => req('POST', `${P(s)}/prompts/${id}/${op}`, body || {}),
  promptRefs: (s, id) => req('GET', `${P(s)}/prompts/${id}/references`),
  shotProduction: (s, shot, profile) => req('GET', `${P(s)}/shots/${shot}/production${qs({ profile })}`),
  components: (s, type, target) => req('GET', `${P(s)}/prompt-components/${type}/${encodeURIComponent(target)}`),
  putComponent: (s, type, target, comp, body) => req('PUT', `${P(s)}/prompt-components/${type}/${encodeURIComponent(target)}/${comp}`, body),
  promptsExport: (s, body) => req('POST', `${P(s)}/prompts/export`, body || {}),

  continuity: (s, q) => req('GET', `${P(s)}/continuity${qs(q)}`),
  shotContinuity: (s, shot) => req('GET', `${P(s)}/shots/${shot}/continuity`),
  bible: (s, q) => req('GET', `${P(s)}/continuity/bible${qs(q)}`),
  storyboard: (s, body) => req('POST', `${P(s)}/storyboard`, body || {}),

  productionStatus: (s) => req('GET', `${P(s)}/production/status`),
  mediaImport: (s, body) => req('POST', `${P(s)}/media/import`, body),
  mediaList: (s, q) => req('GET', `${P(s)}/media${qs({ limit: 2000, ...q })}`),
  mediaManifest: (s) => req('GET', `${P(s)}/media-manifest`),
  shotTakes: (s, shot) => req('GET', `${P(s)}/shots/${shot}/takes`),
  createTake: (s, shot, body) => req('POST', `${P(s)}/shots/${shot}/takes`, body || {}),
  takes: (s, q) => req('GET', `${P(s)}/takes${qs({ limit: 5000, ...q })}`),
  putTake: (s, id, body) => req('PUT', `${P(s)}/takes/${id}`, body),
  deleteTake: (s, id) => req('DELETE', `${P(s)}/takes/${id}`),
  takeOp: (s, id, op, body) => req('POST', `${P(s)}/takes/${id}/${op}`, body || {}),
  compare: (s, shot, ids) => req('GET', `${P(s)}/shots/${shot}/compare${qs({ take_ids: ids?.length ? ids.join(',') : '' })}`),
  renderCompare: (s, body) => req('POST', `${P(s)}/compare/render`, body),
  assemble: (s, body) => req('POST', `${P(s)}/assemble/preview`, body || {}),

  // ---- Phase 4: OpenArt generation (spends credits only through genSubmit with a confirmed estimate id)
  openartStatus: (s, live) => req('GET', `${P(s)}/openart/status${qs({ live: live ? 1 : '' })}`),
  openartBalance: (s) => req('GET', `${P(s)}/openart/balance`),
  openartProjects: (s) => req('GET', `${P(s)}/openart/projects`),
  openartFolders: (s, project_id) => req('GET', `${P(s)}/openart/folders${qs({ project_id })}`),
  openartModels: (s, q) => req('GET', `${P(s)}/openart/models${qs(q)}`),
  openartProfiles: (s) => req('GET', `${P(s)}/openart/profiles`),
  openartRefresh: (s, body) => req('POST', `${P(s)}/openart/profiles/refresh`, body || { forms: 'defaults' }),
  putProvider: (id, body) => req('PUT', `/api/providers/${encodeURIComponent(id)}`, body),
  globalLimits: () => req('GET', '/api/ai/limits'),
  genEstimate: (s, body) => req('POST', `${P(s)}/generate/estimate`, body),
  genEstimateGet: (s, id) => req('GET', `${P(s)}/generate/estimates/${encodeURIComponent(id)}`),
  genEstimateCancel: (s, id) => req('POST', `${P(s)}/generate/estimates/${encodeURIComponent(id)}/cancel`, {}),
  /** THE ONLY call that spends credits: needs the id of a fresh, unexpired, unused estimate (enforced by the server too). */
  genSubmit: (s, confirm_estimate_id) => req('POST', `${P(s)}/generate/submit`, { confirm_estimate_id }),
  genResume: (s) => req('POST', `${P(s)}/generate/resume`, {}),
  genReconcile: (s) => req('POST', `${P(s)}/generate/reconcile`, {}),
  genJobs: (s, q) => req('GET', `${P(s)}/generate/jobs${qs(q)}`),
  genJob: (s, id) => req('GET', `${P(s)}/generate/jobs/${encodeURIComponent(id)}`),
  genCancel: (s, id) => req('POST', `${P(s)}/generate/jobs/${encodeURIComponent(id)}/cancel`, {}),
  genFetch: (s, id) => req('POST', `${P(s)}/generate/jobs/${encodeURIComponent(id)}/fetch`, {}),
  genResolve: (s, id, body) => req('POST', `${P(s)}/generate/jobs/${encodeURIComponent(id)}/resolve`, body),
  genCredits: (s) => req('GET', `${P(s)}/generate/credits`),
  // ---- Phase 4: continuity validation (deterministic checks are free; AI checks only with a provider)
  valTake: (s, id, body) => req('POST', `${P(s)}/validate/takes/${id}`, body || {}),
  valTakeGet: (s, id) => req('GET', `${P(s)}/validate/takes/${id}`),
  valOverride: (s, id, body) => req('POST', `${P(s)}/validate/takes/${id}/override`, body),
  valShot: (s, id, body) => req('POST', `${P(s)}/validate/shots/${id}`, body || {}),
  valShotGet: (s, id) => req('GET', `${P(s)}/validate/shots/${id}`),
  valScene: (s, id, body) => req('POST', `${P(s)}/validate/scenes/${encodeURIComponent(id)}`, body || {}),
  valSceneGet: (s, id) => req('GET', `${P(s)}/validate/scenes/${encodeURIComponent(id)}`),
  valEstimate: (s, body) => req('POST', `${P(s)}/validate/estimate`, body),
  validations: (s, q) => req('GET', `${P(s)}/validate${qs(q)}`),
  // ---- Phase 4: assembly
  asmPlan: (s, body) => req('POST', `${P(s)}/assemble/plan`, body || {}),
  asmStart: (s, body) => req('POST', `${P(s)}/assemble/run`, body || {}),
  asmRuns: (s) => req('GET', `${P(s)}/assemble/runs`),
  asmGet: (s, id) => req('GET', `${P(s)}/assemble/runs/${encodeURIComponent(id)}`),
  asmDiff: (s, id, tolerance) => req('GET', `${P(s)}/assemble/runs/${encodeURIComponent(id)}/diff${qs({ tolerance })}`),
  asmExport: (s, format, run_id) => req('POST', `${P(s)}/assemble/export`, { format, run_id: run_id || 'latest' }),
  // ---- Phase 4: batches (workspace level) and series bible
  batches: () => req('GET', '/api/batches'),
  batch: (id) => req('GET', `/api/batches/${encodeURIComponent(id)}`),
  batchImport: (body) => req('POST', '/api/batches/import', body),
  batchEstimate: (id, body) => req('POST', `/api/batches/${encodeURIComponent(id)}/estimate`, body || {}),
  batchRun: (id, body) => req('POST', `/api/batches/${encodeURIComponent(id)}/run`, body || {}),
  batchCancel: (id) => req('POST', `/api/batches/${encodeURIComponent(id)}/cancel`, {}),
  batchRetry: (id, items) => req('POST', `/api/batches/${encodeURIComponent(id)}/retry`, items ? { items } : {}),
  batchItemCancel: (id, item) => req('POST', `/api/batches/${encodeURIComponent(id)}/items/${encodeURIComponent(item)}/cancel`, {}),
  batchItemRetry: (id, item) => req('POST', `/api/batches/${encodeURIComponent(id)}/items/${encodeURIComponent(item)}/retry`, {}),
  batchSummary: (id) => req('GET', `/api/batches/${encodeURIComponent(id)}/summary`),
  seriesExport: (s, body) => req('POST', `${P(s)}/series/export`, body || {}),
  seriesImport: (s, body) => req('POST', `${P(s)}/series/import`, body),
  seriesLinks: (s) => req('GET', `${P(s)}/series/links`),
  /** Upload a File/Blob as generated media (raw body). Query keys as POST /media/import. */
  async uploadMedia(s, file, q = {}) {
    let res;
    try {
      res = await fetch(`${P(s)}/media/upload${qs({ filename: file.name, ...q })}`, { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
    } catch { throw new ApiError('Cannot reach the server (is it running?)', { code: 'NETWORK' }); }
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(json?.error?.message || `Upload failed (${res.status})`, { code: json?.error?.code, status: res.status });
    return json;
  },
  /** Upload raw image bytes (File/Blob) as a reference image. */
  async uploadImage(s, id, file, { note, shot_id } = {}) {
    let res;
    try {
      res = await fetch(`${P(s)}/catalog/assets/${encodeURIComponent(id)}/images${qs({ filename: file.name, note, shot_id })}`, { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
    } catch { throw new ApiError('Cannot reach the server (is it running?)', { code: 'NETWORK' }); }
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(json?.error?.message || `Upload failed (${res.status})`, { code: json?.error?.code, status: res.status });
    return json;
  },
};
