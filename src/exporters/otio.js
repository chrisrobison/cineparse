// OpenTimelineIO (.otio JSON). Single video track; one Clip per shot; times are RationalTime(frames, fps) from real PTS.
const rt = (value, rate) => ({ OTIO_SCHEMA: 'RationalTime.1', rate, value });
const tr = (start, dur, rate) => ({ OTIO_SCHEMA: 'TimeRange.1', duration: rt(dur, rate), start_time: rt(start, rate) });

export function buildOtio(project) {
  const sources = new Map(project.sources().map((s) => [s.id, s]));
  const children = [];
  for (const s of project.db.all('SELECT * FROM shots ORDER BY source_id,start')) {
    const src = sources.get(s.source_id);
    const rate = src.fps_avg || src.fps_r || 25;
    const a = Math.round(s.start * rate), b = Math.round(s.end * rate);
    const availEnd = Math.round((src.end_time ?? s.end) * rate);
    children.push({
      OTIO_SCHEMA: 'Clip.1', name: s.id, source_range: tr(a, Math.max(1, b - a), rate),
      media_reference: {
        OTIO_SCHEMA: 'ExternalReference.1', name: src.filename, available_range: tr(0, availEnd, rate),
        target_url: src.rel_path ? src.rel_path : (src.abs_path ? `file://${encodeURI(src.abs_path)}` : src.filename), available_image_bounds: null, metadata: { video_studio: { source_id: src.id, hash: src.hash, hash_kind: src.hash_kind } },
      },
      effects: [], markers: [], enabled: true,
      metadata: { video_studio: { shot_id: s.id, source_id: s.source_id, start_seconds: s.start, end_seconds: s.end, review_status: s.review_status, transition_in: s.transition_in, transition_out: s.transition_out, detection_score: s.detection_score, vfr: !!src.is_vfr } },
    });
  }
  const info = project.row();
  return {
    OTIO_SCHEMA: 'Timeline.1', name: info.name, global_start_time: null,
    tracks: { OTIO_SCHEMA: 'Stack.1', name: 'tracks', source_range: null, effects: [], markers: [], enabled: true, metadata: {},
      children: [{ OTIO_SCHEMA: 'Track.1', name: 'Shots', kind: 'Video', source_range: null, effects: [], markers: [], enabled: true, metadata: {}, children }] },
    metadata: { video_studio: { project: info.slug, note: 'start_time values are frame indices at the source average fps; exact seconds are in clip metadata' } },
  };
}
