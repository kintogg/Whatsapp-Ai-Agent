import { describe, expect, it, vi } from 'vitest';
import { WorkQueue } from './queue.js';

const tick = async (): Promise<void> => { await new Promise((resolve) => setTimeout(resolve, 0)); };

describe('WorkQueue', () => {
  it('continues after one task rejects', async () => {
    const queue = new WorkQueue(3);
    const order: string[] = [];
    queue.enqueue({ id: 'one', owner: 'a', cancel: async () => undefined, run: async () => { order.push('one'); throw new Error('boom'); } });
    queue.enqueue({ id: 'two', owner: 'a', cancel: async () => undefined, run: async () => { order.push('two'); } });
    await tick();
    await tick();
    expect(order).toEqual(['one', 'two']);
    expect(queue.size()).toBe(0);
  });

  it('reports positions and cancels queued work without running it', async () => {
    const queue = new WorkQueue(3);
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const cancelled = vi.fn(async () => undefined);
    const run = vi.fn(async () => undefined);
    expect(queue.enqueue({ id: 'active', owner: 'a', cancel: async () => undefined, run: async () => blocker })).toEqual({ accepted: true, position: 1 });
    expect(queue.enqueue({ id: 'waiting', owner: 'a', cancel: cancelled, run })).toEqual({ accepted: true, position: 2 });
    expect(queue.position('waiting')).toBe(2);
    expect(await queue.cancel('waiting', 'a')).toBe(true);
    expect(cancelled).toHaveBeenCalledOnce();
    release();
    await tick();
    expect(run).not.toHaveBeenCalled();
  });

  it('drains accepted tasks before running a deferred restart action', async () => {
    const queue = new WorkQueue(3);
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    queue.enqueue({ id: 'active', owner: 'a', cancel: async () => undefined, run: async () => { await blocker; order.push('active'); } });
    queue.enqueue({ id: 'waiting', owner: 'a', cancel: async () => undefined, run: async () => { order.push('waiting'); } });
    expect(queue.restartAfterDrain(async () => { order.push('restart'); })).toBe(true);
    expect(queue.enqueue({ id: 'late', owner: 'a', cancel: async () => undefined, run: async () => undefined }).accepted).toBe(false);
    release();
    await tick();
    await tick();
    expect(order).toEqual(['active', 'waiting', 'restart']);
  });

  it('cancels a pending restart action during shutdown', async () => {
    const queue = new WorkQueue(2);
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const restart = vi.fn(async () => undefined);
    queue.enqueue({ id: 'active', owner: 'a', cancel: async () => undefined, run: async () => blocker });
    queue.restartAfterDrain(restart);
    const shutdown = queue.shutdown(1_000);
    release();
    await shutdown;
    await tick();
    expect(restart).not.toHaveBeenCalled();
  });

  it('honors one overall shutdown deadline even when cancellation never resolves', async () => {
    const queue = new WorkQueue(2);
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    queue.enqueue({ id: 'active', owner: 'a', cancel: async () => undefined, run: async () => blocker });
    queue.enqueue({ id: 'stuck-cancel', owner: 'a', cancel: async () => new Promise<void>(() => undefined), run: async () => undefined });
    const startedAt = Date.now();
    await queue.shutdown(40);
    expect(Date.now() - startedAt).toBeLessThan(250);
    release();
  });
});
