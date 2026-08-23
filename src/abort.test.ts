import { describe, expect, it } from 'vitest';
import { AbortManager } from './abort.js';

describe('AbortManager', () => {
  it('stops and clears only the matching active request', () => {
    const manager = new AbortManager();
    const first = manager.register('owner@s.whatsapp.net', 1, 'task-one');
    expect(manager.stop('owner@s.whatsapp.net')).toBe(true);
    expect(first.signal.aborted).toBe(true);
    manager.clear('owner@s.whatsapp.net', first);
    expect(manager.stop('owner@s.whatsapp.net')).toBe(false);
  });

  it('does not let an older request clear its replacement', () => {
    const manager = new AbortManager();
    const first = manager.register('owner@s.whatsapp.net', 1, 'task-one');
    const second = manager.register('owner@s.whatsapp.net', 2, 'task-two');
    expect(first.signal.aborted).toBe(true);
    manager.clear('owner@s.whatsapp.net', first);
    expect(manager.stop('owner@s.whatsapp.net')).toBe(true);
    expect(second.signal.aborted).toBe(true);
  });
});
