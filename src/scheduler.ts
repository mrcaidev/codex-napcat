type Task = () => Promise<void>;

export class Scheduler {
  private waiting = new Map<string, Task[]>();
  private running = new Set<string>();
  private idle = new Set<() => void>();
  private paused = false;

  private capacity: number;
  private perSession: number;
  private onError: () => void;

  constructor(capacity: number, perSession: number, onError: () => void) {
    this.capacity = capacity;
    this.perSession = perSession;
    this.onError = onError;
  }

  add(key: string, task: Task) {
    const queue = this.waiting.get(key) ?? [];
    if (queue.length >= this.perSession) return false;
    queue.push(task);
    this.waiting.set(key, queue);
    this.pump();
    return true;
  }

  pause() { this.paused = true; }
  resume() {
    this.paused = false;
    this.pump();
  }

  drain() {
    if (!this.running.size) return Promise.resolve();
    return new Promise<void>(resolve => this.idle.add(resolve));
  }

  private pump() {
    if (this.paused) return;
    for (const [key, queue] of this.waiting) {
      if (this.running.size >= this.capacity) return;
      if (this.running.has(key)) continue;
      const task = queue.shift()!;
      this.waiting.delete(key);
      if (queue.length) this.waiting.set(key, queue);
      this.running.add(key);
      void Promise.resolve().then(task).catch(this.onError).finally(() => {
        this.running.delete(key);
        if (!this.running.size) {
          for (const resolve of this.idle) resolve();
          this.idle.clear();
        }
        this.pump();
      });
    }
  }
}

export class SlidingWindow {
  private hits = new Map<string, number[]>();

  private windowMs: number;
  private limit: number;

  constructor(windowMs: number, limit: number) {
    this.windowMs = windowMs;
    this.limit = limit;
  }

  // Updated keys move to the end. The oldest active key establishes the pruning boundary.
  allow(key: string, now = performance.now()) {
    const cutoff = now - this.windowMs;
    for (const [peer, timestamps] of this.hits) {
      if (timestamps.at(-1)! > cutoff) break;
      this.hits.delete(peer);
    }
    const active = (this.hits.get(key) ?? []).filter(time => time > cutoff);
    if (active.length >= this.limit) return false;
    active.push(now);
    this.hits.delete(key);
    this.hits.set(key, active);
    return true;
  }
}
