import { EventEmitter } from 'node:events';

/** In-process event bus. Feeds SSE; keeps a ring buffer for Last-Event-ID replay. */
export class EventBus extends EventEmitter {
  constructor(size = 500) { super(); this.setMaxListeners(100); this.seq = 0; this.ring = []; this.size = size; }
  publish(type, project, data = {}) {
    const ev = { id: ++this.seq, type, project: project ?? null, ts: new Date().toISOString(), data };
    this.ring.push(ev);
    if (this.ring.length > this.size) this.ring.shift();
    this.emit('event', ev);
    return ev;
  }
  since(id, project) { return this.ring.filter((e) => e.id > id && (!project || e.project === project)); }
}
export const globalBus = new EventBus();
