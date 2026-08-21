export class WorkQueue {
  private active = false;
  private readonly pending: Array<() => Promise<void>> = [];

  constructor(private readonly maxPending: number) {}

  enqueue(job: () => Promise<void>): boolean {
    if (this.active && this.pending.length >= this.maxPending) {
      return false;
    }
    this.pending.push(job);
    void this.drain();
    return true;
  }

  size(): number {
    return this.pending.length + (this.active ? 1 : 0);
  }

  private async drain(): Promise<void> {
    if (this.active) {
      return;
    }
    this.active = true;
    try {
      while (this.pending.length > 0) {
        const job = this.pending.shift();
        if (job) {
          await job();
        }
      }
    } finally {
      this.active = false;
    }
  }
}
