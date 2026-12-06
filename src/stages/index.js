import { StageRunner } from './runner.js';
import { probeStage } from './probe.js';
import { detectStage } from './detect.js';
import { framesStage } from './frames.js';
import { sheetsStage } from './sheets.js';
import { audioStage, proxyStage, previewsStage } from './media.js';
import { analyzeStage } from './analyze.js';
import { transcribeStage } from './transcribe.js';
import { assetsDiscoverStage, locationsStage, scenesStage } from './semantic.js';
import { PRODUCTION_STAGE_DEFS } from './production.js';

/** order matters: deps must be registered first */
export const STAGES = [probeStage, detectStage, framesStage, sheetsStage, audioStage, proxyStage, previewsStage, analyzeStage, transcribeStage, assetsDiscoverStage, locationsStage, scenesStage, ...PRODUCTION_STAGE_DEFS];
export const DEFAULT_PIPELINE = ['probe', 'detect', 'frames', 'contact_sheets'];
/** AI stages (may call providers / cost money). Never part of the default pipeline; `run --ai` / pipeline `ai:true` appends these in order. */
export const AI_STAGES = ['analyze', 'transcribe', 'assets_discover', 'locations_consolidate', 'scenes_identify'];
/** Phase 3 stages. Free: prompts_generate, storyboard, comparison_render, assembly_preview. AI (optional, never default): adaptations_generate, prompts_polish. */
export const PRODUCTION_STAGES = PRODUCTION_STAGE_DEFS.map((d) => d.name);
export const PRODUCTION_AI_STAGES = ['adaptations_generate', 'prompts_polish'];
export function createRunner(project) {
  const r = new StageRunner(project);
  for (const s of STAGES) r.register(s);
  return r;
}
