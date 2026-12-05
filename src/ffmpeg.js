// FFmpeg/ffprobe wrapper. Argument arrays only, streamed output, incremental parsing.
import { existsSync } from 'node:fs';
import { runProcess } from './util/proc.js';
import { StudioError } from './util/errors.js';
import { round6 } from './util/time.js';

export const FFMPEG = () => process.env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE = () => process.env.FFPROBE_PATH || 'ffprobe';

const QUIET = ['-nostdin', '-hide_banner', '-nostats'];

/**
 * Run ffmpeg. `args` is the part after global flags. If durationSec and onProgress are given,
 * `-progress pipe:2` is used (stderr) so stdout stays free for raw/metadata output.
 */
export function runFfmpeg(args, { signal, cwd, durationSec, onProgress, onStdout, onStdoutLine, onStderrLine, loglevel = 'error', collectStdout } = {}) {
  const full = [...QUIET, '-loglevel', loglevel];
  const wantProgress = !!onProgress && durationSec > 0;
  if (wantProgress) full.push('-progress', 'pipe:2');
  full.push(...args);
  return runProcess(FFMPEG(), full, {
    signal, cwd, onStdout, onStdoutLine, collectStdout,
    onStderrLine: (line) => {
      if (wantProgress) {
        const m = /^out_time_(?:us|ms)=(-?\d+)/.exec(line);
        if (m) { onProgress(Math.max(0, Math.min(1, Number(m[1]) / 1e6 / durationSec))); return; }
        if (/^(frame|fps|stream_\d|bitrate|total_size|out_time|dup_frames|drop_frames|speed|progress)=/.test(line)) return;
      }
      onStderrLine?.(line);
    },
  });
}

export async function ffprobeJson(path, signal) {
  const r = await runProcess(FFPROBE(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_error', path], { signal, collectStdout: true });
  try { return JSON.parse(r.stdout.toString('utf8')); } catch { throw new StudioError(`ffprobe returned invalid JSON for ${path}`, { code: 'PROBE_FAILED' }); }
}

/** Stream all video packets (no decode): returns sorted pts array, last frame duration. */
export async function scanVideoPackets(path, { signal, onProgress, durationSec } = {}) {
  const pts = [];
  let lastDur = 0, maxPts = -Infinity, lastCount = 0;

  await runProcess(FFPROBE(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', path], {
    signal,
    onStdoutLine: (line) => {
      const [p, d] = line.split(',');
      const pt = Number(p);
      if (p === 'N/A' || Number.isNaN(pt)) return;
      pts.push(pt);
      const dur = Number(d);
      if (pt > maxPts) { maxPts = pt; lastDur = Number.isNaN(dur) ? 0 : dur; }
      if (++lastCount % 20000 === 0 && onProgress && durationSec) onProgress(Math.min(1, pt / durationSec));
    },
  });
  pts.sort((a, b) => a - b);

  return { pts: Float64Array.from(pts), lastDuration: lastDur };
}

/** Distil ffprobe JSON into the fields we store. */
export function summarizeProbe(json) {
  const v = json.streams?.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1) || json.streams?.find((s) => s.codec_type === 'video');
  const a = json.streams?.filter((s) => s.codec_type === 'audio') || [];
  if (!v) throw new StudioError('File has no video stream', { code: 'NO_VIDEO' });
  const rat = (s) => { if (!s || s === '0/0') return null; const [n, d] = s.split('/').map(Number); return d ? n / d : n || null; };
  let rotation = 0;
  const sd = (v.side_data_list || []).find((x) => 'rotation' in x);
  if (sd) rotation = ((Math.round(sd.rotation) % 360) + 360) % 360;
  else if (v.tags?.rotate) rotation = ((Number(v.tags.rotate) % 360) + 360) % 360;
  const sar = v.sample_aspect_ratio && v.sample_aspect_ratio !== '0:1' ? v.sample_aspect_ratio.split(':').map(Number) : [1, 1];
  const sarF = sar[1] ? sar[0] / sar[1] : 1;
  const swap = rotation === 90 || rotation === 270;
  const dispW = swap ? v.height : v.width, dispH = swap ? v.width : v.height;
  return {
    container: json.format?.format_name,
    container_start: Number(json.format?.start_time) || 0,
    duration: Number(json.format?.duration) || Number(v.duration) || null,
    bit_rate: Number(json.format?.bit_rate) || null,
    video: {
      index: v.index, codec: v.codec_name, profile: v.profile, pix_fmt: v.pix_fmt,
      width: v.width, height: v.height, display_width: dispW, display_height: dispH,
      sar: sarF, sar_string: `${sar[0]}:${sar[1]}`, dar: v.display_aspect_ratio || null,
      dar_value: round6((dispW * sarF) / dispH), rotation,
      r_frame_rate: rat(v.r_frame_rate), avg_frame_rate: rat(v.avg_frame_rate),
      r_frame_rate_str: v.r_frame_rate, avg_frame_rate_str: v.avg_frame_rate,
      time_base: v.time_base, start_time: Number(v.start_time) || 0,
      nb_frames: v.nb_frames ? Number(v.nb_frames) : null, bit_rate: Number(v.bit_rate) || null,
      color_space: v.color_space || null,
    },
    audio: a.map((s) => ({ index: s.index, codec: s.codec_name, sample_rate: Number(s.sample_rate) || null, channels: s.channels, channel_layout: s.channel_layout, bit_rate: Number(s.bit_rate) || null, language: s.tags?.language || null })),
  };
}

let capsCache = null;
export async function capabilities() {
  if (capsCache) return capsCache;
  const caps = { ffmpeg: null, filters: {}, drawtext: false, font: null };
  try {
    const v = await runProcess(FFMPEG(), ['-hide_banner', '-version'], { collectStdout: true });
    caps.ffmpeg = v.stdout.toString().split('\n')[0];
    const f = await runProcess(FFMPEG(), ['-hide_banner', '-filters'], { collectStdout: true });
    for (const line of f.stdout.toString().split('\n')) {
      const m = /^\s*[T.][S.][C.]?\s+(\w+)\s/.exec(line);
      if (m) caps.filters[m[1]] = true;
    }
  } catch (e) { caps.error = e.message; }
  caps.drawtext = !!caps.filters.drawtext;
  caps.font = [process.env.VIDEO_STUDIO_FONT, '/System/Library/Fonts/Supplemental/Arial.ttf', '/System/Library/Fonts/Helvetica.ttc', '/System/Library/Fonts/Menlo.ttc',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/dejavu/DejaVuSans.ttf', '/Library/Fonts/Arial.ttf', 'C:/Windows/Fonts/arial.ttf']
    .find((p) => p && existsSync(p)) || null;
  caps.labels = caps.drawtext && !!caps.font ? 'drawtext' : 'html';
  capsCache = caps;
  return caps;
}

/** Value for `-ss` (input option) that lands on source-timeline time t (timeline origin = first video PTS; ffmpeg seeks relative to container start). */
export function seekPosition(source, t) {
  let cs = 0;
  try { cs = JSON.parse(source.probe || '{}').container_start || 0; } catch { /* default */ }
  return String(round6(Math.max(0, t + ((source.start_time || 0) - cs))));
}
