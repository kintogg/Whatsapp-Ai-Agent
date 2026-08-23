import { describe, expect, it, vi } from 'vitest';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import type { BotDatabase } from './database.js';

process.env.ALLOWED_JIDS ??= '15551234567@s.whatsapp.net';
process.env.ADMIN_JID ??= '15551234567@s.whatsapp.net';

describe('WhatsApp progress delivery', () => {
  it('coalesces update storms and never holds task settlement behind a dead socket', async () => {
    vi.useFakeTimers();
    try {
      const { liveProgress } = await import('./whatsapp.js');
      const sendMessage = vi.fn(() => new Promise<never>(() => undefined));
      const socket = { sendMessage } as unknown as WASocket;
      const db = { bindForegroundTaskProgress: vi.fn() } as unknown as BotDatabase;
      const quoted = { key: { id: 'incoming', remoteJid: '15551234567@s.whatsapp.net' } } as WAMessage;
      const progress = liveProgress(() => socket, '15551234567@s.whatsapp.net', quoted, db);
      await progress.bind('12345678-task');
      for (let index = 0; index < 500; index += 1) await progress.update(`Step ${index}`);

      let settled = false;
      const stopping = progress.cancel().then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(6_100);
      await stopping;
      expect(settled).toBe(true);
      expect(sendMessage.mock.calls.length).toBeLessThanOrEqual(2);
      await vi.advanceTimersByTimeAsync(5_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
