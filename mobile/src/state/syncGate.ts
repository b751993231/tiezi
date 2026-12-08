/**
 * Coalescing runner for sync passes.
 *
 * A sync pass only publishes the local store as it stood when the pass
 * started. Work that lands mid-pass — a clipboard capture upserted right
 * after the opening pass of an app open, an edit during a long pull —
 * asks for another pass, and that request must not be dropped just
 * because a pass is already running. Dropping it was the bug behind
 * "copied on the phone, but the desktop only received it after
 * switching away and back": the capture's upload pass was swallowed by
 * the still-running opening pass, so the fresh item sat in the local
 * store until the next foreground happened to sync again.
 *
 * run() while a pass is in flight queues exactly one more pass (using
 * the newest task handed in) and returns a promise that resolves once
 * the queue has fully drained, so a caller that must not touch the
 * store mid-pass — the capture upsert — can wait for a truly idle
 * moment instead of racing the publisher.
 */
export class SyncGate {
  private running = false;
  private again = false;
  private pendingTask: (() => Promise<void>) | null = null;
  private waiters: Array<() => void> = [];

  get isRunning(): boolean {
    return this.running;
  }

  async run(task: () => Promise<void>): Promise<void> {
    if (this.running) {
      this.again = true;
      this.pendingTask = task;
      return new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    this.running = true;
    let current = task;
    try {
      do {
        this.again = false;
        this.pendingTask = null;
        await current();
        if (this.pendingTask) current = this.pendingTask;
      } while (this.again);
    } finally {
      this.running = false;
      this.pendingTask = null;
      const waiters = this.waiters;
      this.waiters = [];
      for (const resolve of waiters) resolve();
    }
  }
}
