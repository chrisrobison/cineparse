import { getDetector } from '../detectors/index.js';
import { loadPtsIndex } from './probe.js';
import { applyDetection } from '../shots.js';
import { writeDerived } from '../derived.js';
import { parseRange } from '../util/time.js';

export const detectStage = {
  name: 'detect', version: 1, deps: ['probe'], scope: 'source', configKey: 'detect',
  hashExtra: ({ config }) => ({ detector: getDetector(config.detector).version }),
  async isValid({ project, source }) { return project.db.get('SELECT COUNT(*) n FROM shots WHERE source_id=?', source.id).n > 0; },
  async run({ project, source, config, signal, progress, log, extra }) {
    const detector = getDetector(config.detector);
    const row = project.sourceRow(source.id);
    const range = extra.range ? parseRange(extra.range) : null;
    const path = project.sourcePath(row);
    const ptsIndex = loadPtsIndex(project, row);
    if (range && !project.db.get('SELECT 1 x FROM shots WHERE source_id=?', row.id)) throw new Error('Range re-detection needs an existing full detection first (run detect without a range)');
    progress(0, range ? `detecting ${range.from}-${range.to}s` : 'detecting');
    const { boundaries, meta } = await detector.detect({ path, source: row, ptsIndex }, config, { signal, range, onProgress: (f) => progress(f * 0.95, 'analyzing') });
    const params = { ...config, range };
    const res = applyDetection(project, row.id, { boundaries, range, detector: detector.name, params, minDuration: config.min_duration });
    writeDerived(project);
    project.emit('shots.changed', { op: 'detect', source_id: row.id, ...res.summary, range });
    log(`detect ${row.id}${range ? ` [${range.from}-${range.to}]` : ''}: ${res.summary.total} shots (${boundaries.length} boundaries from ${detector.name})`, meta);
    const shots = project.db.all('SELECT start,end FROM shots WHERE source_id=? ORDER BY start', row.id).map((s) => [s.start, s.end]);
    return { detector: detector.name, ...res.summary, boundaries: boundaries.length, meta, hashable: { shots } };
  },
};
