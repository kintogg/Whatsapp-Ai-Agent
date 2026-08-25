import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AbortManager } from './abort.js';
import { BotDatabase } from './database.js';
import type { JobManager } from './jobs.js';
import type { ProxyClient } from './proxy-client.js';
import { WorkQueue } from './queue.js';
import { WebResearchService } from './research.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('BotService task coordination', () => {
  it('keeps queued work bound to the chat active when the message arrived', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-service-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const jid = '15551234567@s.whatsapp.net';
    process.env.ALLOWED_JIDS = jid;
    process.env.ADMIN_JID = jid;
    const { BotService } = await import('./service.js');
    const original = db.ensureUser(jid);
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let calls = 0;
    const seenChats: string[] = [];
    const proxy = {
      defaultModel: () => 'gemini-test',
      hasModel: () => true,
      fallbackModel: () => null,
      modelList: () => [{ id: 'gemini-test' }],
      isHealthy: () => true,
      summarize: async () => 'summary',
      agentComplete: async (_model: string, conversation: { name: string }) => {
        calls += 1;
        seenChats.push(conversation.name);
        if (calls === 1) await firstBlocked;
        return `answer ${calls}`;
      },
    } as unknown as ProxyClient;
    const jobs = { list: () => [] } as unknown as JobManager;
    const service = new BotService(
      db, proxy, new WorkQueue(10), new WebResearchService(), jobs, new AbortManager(),
      path.join(directory, 'workspace'), path.join(directory, 'pdf'), 20, 60_000,
    );
    const responses: string[] = [];
    const respond = async (text: string): Promise<void> => { responses.push(text); };
    const sendFile = async (): Promise<void> => undefined;
    let secondSettled!: () => void;
    const finished = new Promise<void>((resolve) => { secondSettled = resolve; });

    service.enqueueQuestion(jid, 'first request', null, respond, sendFile);
    service.enqueueQuestion(jid, 'second request', null, respond, sendFile, async () => { secondSettled(); });
    const other = db.createConversation(jid, 'other');
    releaseFirst();
    await finished;

    expect(seenChats).toEqual(['default', 'default']);
    expect(db.messages(original.id).map((message) => message.content)).toEqual([
      'first request', 'answer 1', 'second request', 'answer 2',
    ]);
    expect(db.messages(other.id)).toEqual([]);
    expect(responses).toEqual(['answer 1', 'answer 2']);
    expect(db.listForegroundTasks(jid).every((task) => task.status === 'completed')).toBe(true);
    db.close();
  });

  it('reports queued work as interrupted when a service shutdown cancels it', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-service-shutdown-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const jid = '15551234567@s.whatsapp.net';
    process.env.ALLOWED_JIDS = jid;
    process.env.ADMIN_JID = jid;
    const { BotService } = await import('./service.js');
    db.ensureUser(jid);
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const proxy = {
      defaultModel: () => 'gemini-test', hasModel: () => true, fallbackModel: () => null,
      modelList: () => [{ id: 'gemini-test' }], isHealthy: () => true, summarize: async () => 'summary',
      agentComplete: async () => { await firstBlocked; return 'finished'; },
    } as unknown as ProxyClient;
    const queue = new WorkQueue(10);
    const jobs = { list: () => [] } as unknown as JobManager;
    const service = new BotService(
      db, proxy, queue, new WebResearchService(), jobs, new AbortManager(),
      path.join(directory, 'workspace'), path.join(directory, 'pdf'), 20, 60_000,
    );
    const outcomes: string[] = [];
    let firstSettled!: () => void;
    const firstFinished = new Promise<void>((resolve) => { firstSettled = resolve; });
    service.enqueueQuestion(jid, 'active', null, async () => undefined, async () => undefined, async () => { firstSettled(); });
    const waiting = service.enqueueQuestion(jid, 'queued', null, async () => undefined, async () => undefined,
      async (outcome) => { outcomes.push(outcome); }, undefined, { kind: 'scheduled' });

    await queue.shutdown(30);
    expect(outcomes).toEqual(['interrupted']);
    expect(db.foregroundTask(waiting.taskId)?.status).toBe('interrupted');
    releaseFirst();
    await firstFinished;
    db.close();
  });

  it('does not resume or mislabel a running or completed one-time schedule', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-service-schedule-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const jid = '15551234567@s.whatsapp.net';
    process.env.ALLOWED_JIDS = jid;
    process.env.ADMIN_JID = jid;
    const { BotService } = await import('./service.js');
    const conversation = db.ensureUser(jid);
    const id = 'abcdef12-3456-7890-abcd-ef1234567890';
    const due = Math.floor(Date.now() / 1000) - 10;
    db.scheduleTask(id, jid, conversation.id, 'one time task', 'in', 60, due);
    expect(db.claimScheduledTask(id, due, due, true)).toBe(true);
    const jobs = { list: () => [] } as unknown as JobManager;
    const service = new BotService(
      db, {
        defaultModel: () => 'gemini-test', hasModel: () => true, modelList: () => [], isHealthy: () => true,
      } as unknown as ProxyClient,
      new WorkQueue(10), new WebResearchService(), jobs, new AbortManager(),
      path.join(directory, 'workspace'), path.join(directory, 'pdf'), 20, 60_000,
    );

    expect(await service.command(jid, `/schedule resume ${id.slice(0, 8)}`)).toContain('running now');
    expect(await service.command(jid, '/schedules')).toContain('running now');
    db.updateScheduledTaskAfterRun(id, due, 'completed');
    expect(await service.command(jid, `/schedule resume ${id.slice(0, 8)}`)).toContain('already finished');
    expect(await service.command(jid, '/schedules')).toContain('finished · completed');
    expect(db.getScheduledTask(id)?.paused).toBe(true);
    db.close();
  });

  it('warns the admin when access is revoked but a background job may still be running', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-service-revoke-'));
    temporaryDirectories.push(directory);
    const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const adminJid = '15551234567@s.whatsapp.net';
    process.env.ALLOWED_JIDS = adminJid;
    process.env.ADMIN_JID = adminJid;
    db.ensureUser(adminJid);
    const { BotService } = await import('./service.js');
    const failedId = 'deadbeef-3456-7890-abcd-ef1234567890';
    const jobs = {
      list: () => [],
      cancelOwner: async () => ({ cancelled: 0, failedJobIds: [failedId] }),
    } as unknown as JobManager;
    const service = new BotService(
      db, {
        defaultModel: () => 'gemini-test', hasModel: () => true, modelList: () => [], isHealthy: () => true,
      } as unknown as ProxyClient,
      new WorkQueue(10), new WebResearchService(), jobs, new AbortManager(),
      path.join(directory, 'workspace'), path.join(directory, 'pdf'), 20, 60_000,
    );

    const response = await service.command(adminJid, '/remove +15557654321');
    expect(response).toContain('may still be running');
    expect(response).toContain('/cancel deadbeef');
    expect(db.accessOverride('15557654321@s.whatsapp.net')).toBe(false);
    const group = '120363123456789012@g.us';
    expect(await service.command(adminJid, `/addgroup ${group}`)).toContain('Group access granted');
    expect(db.accessOverride(group)).toBe(true);
    expect(await service.command(group, '/removegroup ' + group, '15557654321@s.whatsapp.net'))
      .toBe('Only the main admin can manage group access.');
    db.close();
  });
});
