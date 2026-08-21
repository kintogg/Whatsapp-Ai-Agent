import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotDatabase } from './database.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('persistent reminders', () => {
  it('stores, finds, and marks a reminder without blocking', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-reminder-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const conversation = db.ensureUser('123@s.whatsapp.net');
    const now = Math.floor(Date.now() / 1000);
    const id = db.scheduleReminder(conversation.jid, conversation.id, 'do something', 2);

    expect(db.dueReminders(now)).toEqual([]);
    expect(db.dueReminders(now + 3)).toEqual([{ id, jid: conversation.jid, message: 'do something' }]);

    db.markReminderDelivered(id, now + 3);
    expect(db.dueReminders(now + 4)).toEqual([]);
    db.close();
  });
});
