// Detector registry. A detector is:
//   { name, version, defaults?, async detect(input, config, { signal, onProgress, range }) -> { boundaries, meta } }
//   input = { path, source (DB row), ptsIndex (Float64Array, seconds, source timeline starting at 0) }
//   boundaries = [{ time, strength (0..1), kind: 'hard_cut'|'fade'|'dissolve', in_type, out_type, raw: {...} }]
// Min-duration enforcement and persistence are NOT the detector's job (see src/detectors/boundaries.js + src/shots.js).
// Extension points (documented, not implemented): PySceneDetect adapter, TransNetV2 adapter.
import { scdetDetector } from './scdet.js';
import { StudioError } from '../util/errors.js';

const registry = new Map();
export function registerDetector(d) {
  if (!d?.name || typeof d.detect !== 'function') throw new Error('detector needs {name, detect()}');
  registry.set(d.name, d);
}
export function getDetector(name) {
  const d = registry.get(name);
  if (!d) throw new StudioError(`Unknown detector "${name}". Available: ${[...registry.keys()].join(', ')}`, { code: 'UNKNOWN_DETECTOR' });
  return d;
}
export const listDetectors = () => [...registry.values()].map((d) => ({ name: d.name, version: d.version }));
registerDetector(scdetDetector);
