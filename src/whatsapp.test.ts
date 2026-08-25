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

  it('never replaces a status bubble on every tick when edits fail', async () => {
    vi.useFakeTimers();
    try {
      const { liveProgress } = await import('./whatsapp.js');
      const sendMessage = vi.fn((_jid: string, content: { edit?: unknown }) => content.edit
        ? Promise.reject(new Error('edit rejected'))
        : Promise.resolve({ key: { id: 'status-1', remoteJid: '15551234567@s.whatsapp.net', fromMe: true } }));
      const socket = { sendMessage } as unknown as WASocket;
      const db = { bindForegroundTaskProgress: vi.fn() } as unknown as BotDatabase;
      const quoted = { key: { id: 'incoming', remoteJid: '15551234567@s.whatsapp.net' } } as WAMessage;
      const progress = liveProgress(() => socket, '15551234567@s.whatsapp.net', quoted, db);
      await progress.bind('12345678-task');
      await progress.update('Thinking');
      await vi.advanceTimersByTimeAsync(1);
      await progress.update('Researching the web');
      await vi.advanceTimersByTimeAsync(30 * 60_000);

      const newMessages = sendMessage.mock.calls.filter((call) => !(call[1] as { edit?: unknown }).edit);
      expect(newMessages).toHaveLength(1);
      expect(sendMessage.mock.calls.length).toBeLessThanOrEqual(2);
      await progress.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats plain Stop and Cancel as task controls', async () => {
    const { naturalControlCommand } = await import('./whatsapp.js');
    expect(naturalControlCommand('Stop')).toBe('/stop');
    expect(naturalControlCommand('cancel!')).toBe('/stop');
    expect(naturalControlCommand('stop nginx')).toBeNull();
    expect(naturalControlCommand('continue')).toBeNull();
  });

  it('detects a group mention or reply directed at the bot', async () => {
    const { groupMessageTargetsBot } = await import('./whatsapp.js');
    const mention = { message: { extendedTextMessage: { text: '@bot hello', contextInfo: {
      mentionedJid: ['15550001111@s.whatsapp.net'],
    } } } } as WAMessage;
    const reply = { message: { extendedTextMessage: { text: 'continue', contextInfo: {
      participant: '15550001111:4@s.whatsapp.net', quotedMessage: { conversation: 'Earlier bot reply' },
    } } } } as WAMessage;
    const unrelated = { message: { conversation: 'hello everyone' } } as WAMessage;
    expect(groupMessageTargetsBot(mention, ['123456789012345@lid', '15550001111:9@s.whatsapp.net'])).toBe(true);
    expect(groupMessageTargetsBot(reply, ['123456789012345@lid', '15550001111@s.whatsapp.net'])).toBe(true);
    expect(groupMessageTargetsBot(unrelated, ['15550001111@s.whatsapp.net'])).toBe(false);
  });
});
