import { StageRunner } from './runner.js';
import { probeStage } from './probe.js';
import { detectStage } from './detect.js';
import { framesStage } from './frames.js';
import { sheetsStage } from './sheets.js';
import { audioStage, proxyStage, previewsStage } from './media.js';
import { analyzeStage } from './analyze.js';
import { transcribeStage } from './transcribe.js';
import { assetsDiscoverStage, locationsStage, scenesStage } from './semantic.js';

/** order matters: deps must be registered first */
export const STAGES = [probeStage, detectStage, framesStage, sheetsStage, audioStage, proxyStage, previewsStage, analyzeStage, transcribeStage, assetsDiscoverStage, locationsStage, scenesStage];
export const DEFAULT_PIPELINE = ['probe', 'detect', 'frames', 'contact_sheets'];
/** AI stages (may call providers / cost money). Never part of the default pipeline; `run --ai` / pipeline `ai:true` appends these in order. */
export const AI_STAGES = ['analyze', 'transcribe', 'assets_discover', 'locations_consolidate', 'scenes_identify'];
export function createRunner(project) {
  const r = new StageRunner(project);
  for (const s of STAGES) r.register(s);
  return r;
}
