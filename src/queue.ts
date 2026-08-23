interface QueueEntry {
  id: string;
  owner: string;
  run: () => Promise<void>;
  cancel: (reason: 'user' | 'shutdown') => Promise<void>;
}

export interface QueueAdmission {
  accepted: boolean;
  position: number;
}

export class WorkQueue {
  private active: QueueEntry | null = null;
  private readonly pending: QueueEntry[] = [];
  private accepting = true;
  private afterDrainAction: (() => Promise<void>) | null = null;

  constructor(private readonly maxPending: number) {}

  enqueue(entry: QueueEntry): QueueAdmission {
    if (!this.accepting || (this.active && this.pending.length >= this.maxPending)) {
      return { accepted: false, position: 0 };
    }
    this.pending.push(entry);
    const position = this.pending.length + (this.active ? 1 : 0);
    void this.drain();
    return { accepted: true, position };
  }

  size(): number {
    return this.pending.length + (this.active ? 1 : 0);
  }

  position(id: string): number | null {
    if (this.active?.id === id) return 1;
    const index = this.pending.findIndex((entry) => entry.id === id);
    return index < 0 ? null : index + (this.active ? 2 : 1);
  }

  async cancel(id: string, owner: string): Promise<boolean> {
    const index = this.pending.findIndex((entry) => entry.id === id && entry.owner === owner);
    if (index < 0) return false;
    const [entry] = this.pending.splice(index, 1);
    if (entry) await entry.cancel('user').catch(() => undefined);
    return true;
  }

  async cancelLatest(owner: string): Promise<string | null> {
    for (let index = this.pending.length - 1; index >= 0; index -= 1) {
      const entry = this.pending[index];
      if (entry?.owner !== owner) continue;
      this.pending.splice(index, 1);
      await entry.cancel('user').catch(() => undefined);
      return entry.id;
    }
    return null;
  }

  async cancelAll(owner: string): Promise<string[]> {
    const cancelled: string[] = [];
    for (let index = this.pending.length - 1; index >= 0; index -= 1) {
      const entry = this.pending[index];
      if (entry?.owner !== owner) continue;
      this.pending.splice(index, 1);
      cancelled.push(entry.id);
      await entry.cancel('user').catch(() => undefined);
    }
    return cancelled;
  }

  async shutdown(timeoutMs = 8_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    this.accepting = false;
    this.afterDrainAction = null;
    const pending = this.pending.splice(0);
    await settleBeforeDeadline(
      Promise.all(pending.map(async (entry) => entry.cancel('shutdown').catch(() => undefined))).then(() => undefined),
      deadline,
    );
    if (!this.active) return;
    await settleBeforeDeadline(
      new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (!this.active) {
            clearInterval(timer);
            resolve();
          }
        }, 50);
        timer.unref();
      }),
      deadline,
    );
  }

  restartAfterDrain(action: () => Promise<void>): boolean {
    if (this.afterDrainAction) return false;
    this.accepting = false;
    this.afterDrainAction = action;
    if (!this.active && this.pending.length === 0) void this.runAfterDrainAction();
    return true;
  }

  private async drain(): Promise<void> {
    if (this.active) return;
    try {
      while (this.pending.length > 0) {
        const entry = this.pending.shift();
        if (!entry) continue;
        this.active = entry;
        try {
          await entry.run();
        } catch (error) {
          console.error('Queued task failed:', error instanceof Error ? error.message : 'unknown error');
        } finally {
          this.active = null;
        }
      }
    } finally {
      this.active = null;
      if (this.pending.length > 0) void this.drain();
      else void this.runAfterDrainAction();
    }
  }

  private async runAfterDrainAction(): Promise<void> {
    const action = this.afterDrainAction;
    if (!action || this.active || this.pending.length > 0) return;
    this.afterDrainAction = null;
    try {
      await action();
    } catch (error) {
      this.accepting = true;
      console.error('Deferred restart scheduling failed:', error instanceof Error ? error.message : 'unknown error');
    }
  }
}

async function settleBeforeDeadline(work: Promise<void>, deadline: number): Promise<void> {
  const remaining = Math.max(0, deadline - Date.now());
  if (remaining === 0) return;
  await Promise.race([
    work,
    new Promise<void>((resolve) => setTimeout(resolve, remaining)),
  ]);
}
