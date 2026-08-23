import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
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
    expect(db.dueReminders(now + 3)).toEqual([{ id, jid: conversation.jid, message: 'do something', dueAt: now + 2 }]);

    db.markReminderDelivered(id, now + 3);
    expect(db.dueReminders(now + 4)).toEqual([]);
    db.close();
  });
});

describe('access overrides', () => {
  it('persists grants and revocations', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-access-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const jid = '15551234567@s.whatsapp.net';
    expect(db.accessOverride(jid)).toBeUndefined();
    db.setAccessOverride(jid, true);
    expect(db.accessOverride(jid)).toBe(true);
    db.setAccessOverride(jid, false);
    expect(db.accessOverride(jid)).toBe(false);
    db.close();
  });
});

describe('conversation selection', () => {
  it('creates a missing chat and reuses it on later selections', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-chat-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const jid = '15551234567@s.whatsapp.net';
    db.ensureUser(jid);

    expect(db.useOrCreateConversation(jid, 'research')).toBe(true);
    expect(db.activeConversation(jid)?.name).toBe('research');
    expect(db.useOrCreateConversation(jid, 'RESEARCH')).toBe(false);
    expect(db.listConversations(jid).filter((chat) => chat.name.toLowerCase() === 'research')).toHaveLength(1);
    db.close();
  });
});

describe('safe reset confirmation', () => {
  it('clears the originally confirmed chat after the active chat changes', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-reset-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const jid = '15551234567@s.whatsapp.net';
    const first = db.ensureUser(jid);
    db.addMessage(first.id, 'user', 'clear this');
    db.requestReset(jid);
    const second = db.createConversation(jid, 'other');
    db.addMessage(second.id, 'user', 'keep this');

    expect(db.confirmReset(jid)).toBe(true);
    expect(db.messages(first.id)).toEqual([]);
    expect(db.messages(second.id)).toHaveLength(1);
    db.close();
  });
});

describe('database migrations', () => {
  it('upgrades the original conversation and user-state schema without data loss', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-migration-'));
    temporaryDirectories.push(directory);
    const filename = path.join(directory, 'bot.sqlite3');
    const legacy = new Database(filename);
    legacy.exec(`
      CREATE TABLE conversations (
        id INTEGER PRIMARY KEY, jid TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE,
        model TEXT, summary TEXT NOT NULL DEFAULT '', summary_through_id INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()), UNIQUE(jid, name)
      );
      CREATE TABLE user_state (
        jid TEXT PRIMARY KEY, active_conversation_id INTEGER NOT NULL REFERENCES conversations(id),
        pending_image_path TEXT, reset_until INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE outbox (
        id TEXT PRIMARY KEY, jid TEXT NOT NULL, text TEXT NOT NULL,
        retries INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT (unixepoch()),
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      INSERT INTO conversations (id, jid, name, summary) VALUES (1, '123@s.whatsapp.net', 'default', 'saved context');
      INSERT INTO user_state (jid, active_conversation_id) VALUES ('123@s.whatsapp.net', 1);
    `);
    legacy.close();

    const upgraded = new BotDatabase(filename);
    expect(upgraded.activeConversation('123@s.whatsapp.net')).toMatchObject({
      id: 1, name: 'default', summary: 'saved context', fallbackEnabled: true,
    });
    upgraded.requestReset('123@s.whatsapp.net');
    expect(upgraded.confirmReset('123@s.whatsapp.net')).toBe(true);
    upgraded.enqueueFileOutbox('migrated-file', '123@s.whatsapp.net', '/tmp/file.pdf', 'file.pdf', 'caption');
    expect(upgraded.getPendingOutbox(2_000_000_000)[0]?.kind).toBe('file');
    upgraded.close();
  });
});

describe('scheduled task recovery', () => {
  it('requeues a schedule that was running when the service stopped', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-schedule-recovery-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const conversation = db.ensureUser('123@s.whatsapp.net');
    db.scheduleTask('abcd-1234', conversation.jid, conversation.id, 'continue work', 'in', 60, 100);
    expect(db.claimScheduledTask('abcd-1234', 100, 100, true)).toBe(true);
    expect(db.recoverRunningScheduledTasks(1_000)).toBe(1);
    expect(db.getScheduledTask('abcd-1234')).toMatchObject({
      paused: false, nextRunAt: 1_060, lastRunStatus: 'interrupted',
    });
    db.close();
  });

  it('does not claim a recurring schedule again while its previous run is active', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-schedule-overlap-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const conversation = db.ensureUser('123@s.whatsapp.net');
    db.scheduleTask('beef-1234', conversation.jid, conversation.id, 'repeat work', 'every', 60, 100);
    expect(db.claimScheduledTask('beef-1234', 100, 160, false)).toBe(true);
    expect(db.claimScheduledTask('beef-1234', 160, 220, false)).toBe(false);
    db.close();
  });
});

describe('durable outbox ordering', () => {
  it('holds later chunks behind the oldest message for each user', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-outbox-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    db.enqueueOutbox('a1', 'a@s.whatsapp.net', 'first');
    db.enqueueOutbox('a2', 'a@s.whatsapp.net', 'second');
    db.enqueueOutbox('b1', 'b@s.whatsapp.net', 'other user');

    expect(db.getPendingOutbox(2_000_000_000).map((item) => item.id)).toEqual(['a1', 'b1']);
    db.retryOutbox('a1', 1, 2_000_000_100);
    expect(db.getPendingOutbox(2_000_000_000).map((item) => item.id)).toEqual(['b1']);
    db.markOutboxDelivered('a1');
    expect(db.getPendingOutbox(2_000_000_000).map((item) => item.id)).toEqual(['a2', 'b1']);
    db.close();
  });

  it('stores staged file metadata and returns it as the queue head', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-file-outbox-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    db.enqueueFileOutbox('file1', 'a@s.whatsapp.net', '/safe/report.pdf', 'report.pdf', 'Ready');
    expect(db.getPendingOutbox(2_000_000_000)[0]).toMatchObject({
      id: 'file1', kind: 'file', filePath: '/safe/report.pdf', filename: 'report.pdf', caption: 'Ready',
    });
    db.close();
  });
});

describe('access revocation cleanup', () => {
  it('pauses schedules, cancels reminders, and discards queued delivery', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-revoke-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const conversation = db.ensureUser('123@s.whatsapp.net');
    db.scheduleTask('dead-1234', conversation.jid, conversation.id, 'later', 'every', 60, 100);
    db.scheduleReminder(conversation.jid, conversation.id, 'remember', 60);
    db.enqueueFileOutbox('file1', conversation.jid, '/safe/queued.pdf', 'queued.pdf', 'Ready');

    expect(db.pauseScheduledTasksForUser(conversation.jid)).toBe(1);
    expect(db.cancelRemindersForUser(conversation.jid)).toBe(1);
    expect(db.discardOutboxForUser(conversation.jid)).toEqual(['/safe/queued.pdf']);
    expect(db.getScheduledTask('dead-1234')?.paused).toBe(true);
    expect(db.listReminders(conversation.jid)).toEqual([]);
    expect(db.getPendingOutbox(2_000_000_000)).toEqual([]);
    db.close();
  });
});
