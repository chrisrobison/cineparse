// `transcribe`: speech_transcription provider over the Phase 1 audio extraction, chunked into overlapping windows and stitched.
import { existsSync, rmSync } from 'node:fs';
import { pool } from '../util/proc.js';
import { isAbort } from '../util/errors.js';
import { hashObject } from '../util/stable.js';
import { runFfmpeg } from '../ffmpeg.js';
import { requireClient, modelIdFor } from '../providers/gateway.js';
import { isCapError } from '../providers/errors.js';
import { wavInfo, planChunks, stitchSegments, offsetSegments, insertMachineLines, readFileBuf } from '../semantic/transcribe.js';

export const TRANSCRIBE_VERSION = 1;

/** chunk plan for a source (shared with the cost estimate) */
export function chunkPlan(project, source, config, record) {
  const wav = project.path('audio', `${source.id}.wav`);
  if (!existsSync(wav)) return null;
  const info = wavInfo(wav);
  const maxMib = record?.max_upload_mib ?? config.max_upload_mib;
  return { wav, info, ...planChunks(info.duration, { chunkSeconds: config.chunk_seconds, overlapSeconds: config.overlap_seconds, byteRate: info.byteRate, maxBytes: maxMib * 1024 * 1024 }) };
}

export const transcribeStage = {
  name: 'transcribe', version: TRANSCRIBE_VERSION, deps: ['audio'], scope: 'source', configKey: 'transcribe', units: true, ai: true,
  modelId: (ctx) => modelIdFor(ctx.project, 'speech_transcription'),
  async run({ project, source, config, signal, progress, log, force, runId, extra, configHash: cfgHash }) {
    const row = project.sourceRow(source.id);
    if (!row.has_audio) return { has_audio: false, noop: true, message: 'source has no audio stream' };
    if (!existsSync(project.path('audio', `${row.id}.wav`))) throw new Error('audio has not been extracted (run the audio stage first)');
    const modelId = modelIdFor(project, 'speech_transcription');
    const out = { chunks: 0, transcribed: 0, cached: 0, partial: false };
    // the provider record may lower the upload limit; resolve it lazily (the plan needs it, caching does not)
    let client = null;
    const getClient = () => (client ??= requireClient(project, 'speech_transcription', { stage: 'transcribe', signal, runId, allowUnpriced: !!extra.allow_unpriced }));
    const plan = chunkPlan(project, row, config, modelId ? getClientRecord(project) : null);
    out.chunks = plan.chunks.length; out.duration = plan.info.duration; out.window = plan.window; out.overlap = plan.overlap;
    const hashFor = (c) => hashObject({ v: TRANSCRIBE_VERSION, src: row.hash, sr: plan.info.sampleRate, c: [c.start, c.length], overlap: plan.overlap, model: modelId, lang: config.language, prompt: config.prompt, grans: config.granularities, temp: config.temperature });
    const results = new Array(plan.chunks.length).fill(null);
    const todo = [];
    plan.chunks.forEach((c, i) => {
      const u = project.unit('transcribe', `${row.id}:c${c.index}`);
      if (!force && modelId && u && u.input_hash === hashFor(c)) { results[i] = { chunk: c, segments: JSON.parse(u.output).segments, language: JSON.parse(u.output).language }; out.cached++; } else todo.push(c);
    });
    let stopped = null, done = 0, firstErr = null;
    if (todo.length) {
      const cl = getClient();
      const hashFor2 = (c) => hashObject({ v: TRANSCRIBE_VERSION, src: row.hash, sr: plan.info.sampleRate, c: [c.start, c.length], overlap: plan.overlap, model: `${cl.record.id}:${cl.model}`, lang: config.language, prompt: config.prompt, grans: config.granularities, temp: config.temperature });
      const { errors } = await pool(todo, config.concurrency, async (c) => {
        if (stopped) return;
        const tmp = project.path('cache', `${row.id}_c${c.index}.part.wav`);
        project.ensureDir('cache');
        try {
          await runFfmpeg(['-ss', String(c.start), '-t', String(c.length), '-i', plan.wav, '-c:a', 'pcm_s16le', '-ac', '1', '-f', 'wav', '-y', tmp], { signal });
          const buffer = readFileBuf(tmp);
          const res = await cl.call('transcribe', { file: { buffer, name: `${row.id}_c${c.index}.wav`, mime: 'audio/wav' }, language: config.language ?? undefined, prompt: config.prompt ?? undefined, temperature: config.temperature, granularities: config.granularities },
            { unit: `${row.id}:c${c.index}`, audioSeconds: c.length, estimate: { audioSeconds: c.length } });
          const segments = offsetSegments(res.segments, c.start);
          const i = c.index;
          results[i] = { chunk: c, segments, language: res.language };
          project.setUnit('transcribe', `${row.id}:c${c.index}`, hashFor2(c), { segments, language: res.language });
          out.transcribed++;
        } catch (e) {
          if (isAbort(e)) throw e;
          if (isCapError(e)) { stopped = e; return; }
          firstErr ??= e; throw e;
        } finally { rmSync(tmp, { force: true }); progress(++done / todo.length, `chunk ${c.index + 1}/${plan.chunks.length}`); }
      }, { signal });
      if (errors.length) throw errors[0].error;
    }
    if (stopped || results.some((r) => !r)) {
      out.partial = true; out.stopped = stopped ? 'spend_cap' : 'incomplete';
      out.message = `stopped: ${stopped?.message ?? 'some chunks missing'}. ${results.filter(Boolean).length}/${plan.chunks.length} chunks transcribed; re-run to resume (finished chunks are cached).`;
      return out;
    }
    const stitched = stitchSegments(results, plan.overlap);
    const finalHash = hashObject({ stitched: stitched.map((s) => [s.start, s.end, s.text, s.speaker ?? null]) });
    const fin = project.unit('transcribe', `${row.id}:final`);
    const have = project.db.get(`SELECT COUNT(*) n FROM dialogue WHERE source_id=? AND origin='machine'`, row.id).n;
    const language = results.find((r) => r.language)?.language ?? null;
    if (!force && fin?.input_hash === finalHash && (have > 0 || !stitched.length)) {
      return { ...out, lines: stitched.length, noop: out.transcribed === 0, hashable: dialogueHash(project, row.id) };
    }
    const ins = insertMachineLines(project, row.id, stitched, { language });
    project.setUnit('transcribe', `${row.id}:final`, finalHash, { lines: stitched.length });
    project.emit('dialogue.changed', { op: 'transcribe', ids: [], source_id: row.id, summary: ins });
    log(`transcribe ${row.id}: ${ins.inserted} lines (${ins.kept_manual} manual lines kept)`);
    return { ...out, lines: stitched.length, ...ins, language, hashable: dialogueHash(project, row.id) };
  },
};
function getClientRecord(project) {
  try { return requireClient(project, 'speech_transcription').record; } catch { return null; }
}
const dialogueHash = (project, sid) => hashObject(project.db.all(`SELECT id,start,end,text,speaker FROM dialogue WHERE source_id=? ORDER BY start,id`, sid));
