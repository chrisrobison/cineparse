// Project-scope semantic stages: asset discovery, location consolidation, scene identification.
import { modelIdFor } from '../providers/gateway.js';
import { discoverAssets, catalogDigest, analysisDigest } from '../semantic/discover.js';
import { consolidateLocations } from '../semantic/locations.js';
import { identifyScenes } from '../semantic/scenes.js';
import { hashObject } from '../util/stable.js';
import { configHash } from '../config.js';

const shotGeometry = (p) => hashObject(p.db.all('SELECT id,start,end,revision FROM shots ORDER BY source_id,start'));
const allowUnpriced = (extra) => !!extra?.allow_unpriced;

export const assetsDiscoverStage = {
  name: 'assets_discover', version: 1, deps: ['analyze'], scope: 'project', configKey: 'assets', ai: true,
  modelId: (ctx) => [modelIdFor(ctx.project, 'text_generation'), modelIdFor(ctx.project, 'image_embedding'), modelIdFor(ctx.project, 'text_embedding')].filter(Boolean).join('+') || null,
  hashExtra: ({ project }) => ({ analyses: analysisDigest(project) }),
  async run({ project, config, signal, progress, runId, extra }) {
    const r = await discoverAssets(project, { config, signal, progress, runId, allowUnpriced: allowUnpriced(extra) });
    return { ...r, hashable: { catalog: catalogDigest(project) } };
  },
};
export const locationsStage = {
  name: 'locations_consolidate', version: 1, deps: ['assets_discover'], scope: 'project', configKey: 'locations', ai: true,
  modelId: (ctx) => modelIdFor(ctx.project, 'text_generation'),
  hashExtra: ({ project }) => ({ catalog: catalogDigest(project), analyses: analysisDigest(project), assets: configHash('assets', project.config('assets')) }),
  async run({ project, config, signal, progress, runId, extra }) {
    return consolidateLocations(project, { config, signal, progress, runId, allowUnpriced: allowUnpriced(extra) });
  },
};
export const scenesStage = {
  name: 'scenes_identify', version: 1, deps: ['frames'], softDeps: ['analyze', 'assets_discover', 'locations_consolidate', 'audio', 'transcribe'], scope: 'project', configKey: 'scenes', ai: true,
  modelId: (ctx) => modelIdFor(ctx.project, 'text_generation'),
  hashExtra: ({ project }) => ({ catalog: catalogDigest(project), analyses: analysisDigest(project), geometry: shotGeometry(project),
    dialogue: hashObject(project.db.all(`SELECT id,start,end,text FROM dialogue WHERE kind<>'deleted' ORDER BY source_id,start`)),
    silences: hashObject(project.db.all(`SELECT source_id,start,end FROM audio_events ORDER BY source_id,start`)) }),
  async run({ project, config, signal, progress, runId, extra }) {
    return identifyScenes(project, { config, signal, progress, runId, allowUnpriced: allowUnpriced(extra), range: extra?.range ?? null, shotIds: extra?.shotIds ?? null });
  },
};
