// Server-Sent Events client with automatic reconnect and replay (Last-Event-ID / ?last_id=).
const TYPES = ['hello', 'project.created', 'project.deleted', 'config.changed', 'source.added',
  'job.started', 'job.finished', 'job.failed', 'job.cancelled',
  'pipeline.started', 'pipeline.finished', 'pipeline.failed', 'pipeline.cancelled',
  'stage.started', 'stage.progress', 'stage.finished', 'stage.cached', 'stage.failed', 'stage.cancelled',
  'shots.changed', 'shots.invalidated', 'frames.updated', 'sheets.updated', 'export.finished',
  'stage.skipped', 'stage.rate_limited', 'cost.updated', 'spend.cap_hit', 'analysis.updated', 'assets.changed', 'catalog.proposals', 'locations.updated', 'scenes.changed', 'dialogue.changed',
  'style.changed', 'canon.changed', 'profiles.changed', 'prompts.updated', 'prompts.components', 'prompts.stale', 'media.changed',
  // Phase 4: generation (payload.source === 'generation'), validation, assembly, series, batch
  'job.estimated', 'job.confirmed', 'job.submitted', 'job.progress', 'job.succeeded', 'job.unknown', 'job.blocked', 'job.drift', 'credits.updated', 'credits.warning', 'cap.hit',
  'validation.updated', 'assembly.started', 'assembly.finished', 'assembly.failed', 'series.imported',
  'batch.created', 'batch.estimated', 'batch.started', 'batch.item.started', 'batch.item.progress', 'batch.item.finished', 'batch.item.failed', 'batch.item.cancelled', 'batch.finished', 'batch.failed'];

export class SseClient {
  /** @param {{onEvent:(type:string,msg:object)=>void,onStatus:(s:'connecting'|'open'|'lost')=>void}} h */
  constructor(h) { this.h = h; this.es = null; this.lastId = 0; this.slug = null; this.retry = 0; this.timer = null; this.closed = true; }

  connect(slug) {
    this.close();
    this.closed = false; this.slug = slug; this.lastId = 0; this.retry = 0;
    this._open();
  }

  _open() {
    clearTimeout(this.timer);
    this.h.onStatus(this.retry ? 'lost' : 'connecting');
    const q = new URLSearchParams();
    if (this.slug) q.set('project', this.slug);
    if (this.lastId) q.set('last_id', this.lastId);
    const es = new EventSource(`/api/events?${q}`);
    this.es = es;
    es.onopen = () => { this.retry = 0; };
    for (const t of TYPES) {
      es.addEventListener(t, (ev) => {
        let msg = {};
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (ev.lastEventId) this.lastId = Math.max(this.lastId, Number(ev.lastEventId) || 0);
        if (t === 'hello') { const reconnected = this.retry > 0 || this.wasLost; this.wasLost = false; this.h.onStatus('open'); this.h.onEvent('hello', { ...msg, reconnected }); return; }
        this.h.onEvent(t, msg);
      });
    }
    es.onerror = () => {
      this.wasLost = true;
      this.h.onStatus('lost');
      es.close();
      if (this.closed) return;
      this.retry++;
      this.timer = setTimeout(() => this._open(), Math.min(10000, 500 * 2 ** Math.min(this.retry, 5)));
    };
  }

  close() {
    this.closed = true; clearTimeout(this.timer);
    if (this.es) { this.es.close(); this.es = null; }
  }
}
