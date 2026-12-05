// Deterministic media stages: audio (16k mono wav + silencedetect), proxy (H.264/AAC faststart), shot previews (opt-in).
import { renameSync, existsSync } from 'node:fs';
import { runFfmpeg, seekPosition } from '../ffmpeg.js';
import { hashObject } from '../util/stable.js';
import { configHash } from '../config.js';
import { pool } from '../util/proc.js';
import { round6 } from '../util/time.js';
import { j } from '../db/db.js';

const now = () => new Date().toISOString();

function upsertAsset(project, id, kind, name, rel, meta, hash) {
  project.db.run(`INSERT INTO assets(id,kind,name,path,meta,input_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET path=excluded.path, meta=excluded.meta, input_hash=excluded.input_hash, updated_at=excluded.updated_at`, id, kind, name, rel, j(meta), hash, now(), now());
}

export const audioStage = {
  name: 'audio', version: 1, deps: ['probe'], scope: 'source', configKey: 'audio',
  async isValid({ project, source }) { const s = project.sourceRow(source.id); return !s.has_audio || existsSync(project.path('audio', `${source.id}.wav`)); },
  async run({ project, source, config, signal, progress, log }) {
    const row = project.sourceRow(source.id);
    if (!row.has_audio) { log(`${row.id}: no audio stream`); return { has_audio: false, silences: 0 }; }
    const wav = project.path('audio', `${row.id}.wav`), tmp = project.path('audio', `${row.id}.part.wav`);
    await runFfmpeg(['-i', project.sourcePath(row), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(config.sample_rate), '-c:a', 'pcm_s16le', '-f', 'wav', '-y', tmp],
      { signal, durationSec: row.duration, onProgress: (f) => progress(f * 0.7, 'extracting audio') });
    renameSync(tmp, wav);
    const silences = [];
    let open = null;
    await runFfmpeg(['-i', wav, '-af', `silencedetect=noise=${config.silence_db}dB:d=${config.silence_min}`, '-f', 'null', '-'], {
      signal, loglevel: 'info', durationSec: row.duration, onProgress: (f) => progress(0.7 + f * 0.3, 'detecting silence'),
      onStderrLine: (line) => {
        let m;
        if ((m = /silence_start:\s*(-?[\d.]+)/.exec(line))) open = Math.max(0, Number(m[1]));
        else if ((m = /silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/.exec(line))) { silences.push({ start: open ?? Number(m[1]) - Number(m[2]), end: Number(m[1]), duration: Number(m[2]) }); open = null; }
      },
    });
    if (open != null) { const end = row.duration; silences.push({ start: open, end, duration: round6(end - open), open_ended: true }); }
    project.db.tx(() => {
      project.db.run('DELETE FROM audio_events WHERE source_id=?', row.id);
      for (const s of silences) project.db.run('INSERT INTO audio_events(source_id,kind,start,end,duration,data) VALUES (?,?,?,?,?,?)', row.id, 'silence', s.start, s.end, s.duration, j({ noise_db: config.silence_db }));
      upsertAsset(project, `audio:${row.id}`, 'audio', `${row.id}.wav`, `audio/${row.id}.wav`, { sample_rate: config.sample_rate, channels: 1 }, null);
    });
    project.atomicWrite(project.path('audio', `${row.id}.silence.json`), JSON.stringify({ source_id: row.id, noise_db: config.silence_db, min_duration: config.silence_min, silences }, null, 2));
    log(`audio ${row.id}: ${silences.length} silent intervals`);
    return { has_audio: true, silences: silences.length, wav: `audio/${row.id}.wav`, hashable: { silences } };
  },
};

export const proxyStage = {
  name: 'proxy', version: 1, deps: ['probe'], scope: 'source', configKey: 'proxy',
  async isValid({ project, source }) { return existsSync(project.path('proxies', `${source.id}.mp4`)); },
  async run({ project, source, config, signal, progress, log }) {
    const row = project.sourceRow(source.id);
    const out = project.path('proxies', `${row.id}.mp4`), tmp = project.path('proxies', `${row.id}.part.mp4`);
    const h = Math.min(config.height, row.height);
    await runFfmpeg(['-i', project.sourcePath(row), '-map', '0:v:0', '-map', '0:a:0?', '-vf', `scale=-2:${h - (h % 2)},format=yuv420p`, '-c:v', 'libx264', '-preset', config.preset, '-crf', String(config.crf),
      '-c:a', 'aac', '-b:a', config.audio_bitrate, '-movflags', '+faststart', '-f', 'mp4', '-y', tmp], { signal, durationSec: row.duration, onProgress: (f) => progress(f, 'encoding proxy') });
    renameSync(tmp, out);
    upsertAsset(project, `proxy:${row.id}`, 'proxy', `${row.id}.mp4`, `proxies/${row.id}.mp4`, { height: h }, null);
    log(`proxy ${row.id} written`);
    return { path: `proxies/${row.id}.mp4`, height: h };
  },
};

export const previewsStage = {
  name: 'previews', version: 1, deps: ['detect'], scope: 'source', configKey: 'previews', units: true,
  async run({ project, source, config, signal, progress, force, extra }) {
    const row = project.sourceRow(source.id);
    const src = project.sourcePath(row);
    let shots = project.db.all('SELECT * FROM shots WHERE source_id=? ORDER BY start', row.id);
    if (extra.shotIds) shots = shots.filter((s) => extra.shotIds.includes(s.id));
    const ext = config.format === 'gif' ? 'gif' : 'mp4';
    const hashOf = (s) => hashObject({ v: previewsStage.version, src: row.hash, start: s.start, end: s.end, cfg: configHash('previews', config) });
    const stale = shots.filter((s) => force || project.unit('previews', s.id)?.input_hash !== hashOf(s) || !existsSync(project.path('shots', s.id, `preview.${ext}`)));
    let done = 0;
    const { errors } = await pool(stale, 2, async (s) => {
      const dir = project.ensureDir('shots', s.id);
      const out = `${dir}/preview.${ext}`, tmp = `${dir}/.part.${ext}`;
      const dur = Math.min(s.duration, config.max_seconds);
      const vf = ext === 'gif' ? `fps=${config.fps},scale=${config.width}:-2:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse` : `fps=${config.fps},scale=${config.width}:-2,format=yuv420p`;
      const enc = ext === 'gif' ? ['-f', 'gif'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-movflags', '+faststart', '-f', 'mp4'];
      await runFfmpeg(['-ss', seekPosition(row, s.start), '-t', String(round6(dur)), '-i', src, '-map', '0:v:0', '-an', '-vf', vf, ...enc, '-y', tmp], { signal });
      renameSync(tmp, out);
      upsertAsset(project, `preview:${s.id}`, 'preview', `${s.id}.${ext}`, project.rel(out), { shot_id: s.id, seconds: dur }, hashOf(s));
      project.setUnit('previews', s.id, hashOf(s), { path: project.rel(out) });
      progress(++done / stale.length, s.id);
    }, { signal });
    if (errors.length) throw new Error(`${errors.length} previews failed (first: ${errors[0].item.id}: ${errors[0].error.message})`);
    return { processed: stale.length, skipped: shots.length - stale.length, total: shots.length, noop: stale.length === 0 };
  },
};
