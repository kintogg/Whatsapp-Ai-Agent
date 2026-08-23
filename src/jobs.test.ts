import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotDatabase } from './database.js';
import { JobManager, type JobController, type JobUnitState } from './jobs.js';

const temporaryDirectories: string[] = [];

class FakeController implements JobController {
  readonly states = new Map<string, JobUnitState>();
  readonly outputs = new Map<string, string>();
  readonly stopped: string[] = [];

  async start(unit: string, _command: string, _workspace: string, outputPath: string): Promise<void> {
    this.states.set(unit, { loadState: 'loaded', activeState: 'active', subState: 'running', result: 'success', exitCode: null });
    fs.writeFileSync(outputPath, this.outputs.get(unit) ?? '', { mode: 0o600 });
  }

  async inspect(unit: string): Promise<JobUnitState> {
    return this.states.get(unit)!;
  }

  async stop(unit: string): Promise<void> {
    this.stopped.push(unit);
  }
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function setup(): { directory: string; db: BotDatabase; controller: FakeController; manager: JobManager; conversationId: number } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-jobs-'));
  temporaryDirectories.push(directory);
  const db = new BotDatabase(path.join(directory, 'bot.sqlite3'));
  const conversationId = db.ensureUser('owner@s.whatsapp.net').id;
  const controller = new FakeController();
  const manager = new JobManager(db, path.join(directory, 'output'), controller);
  return { directory, db, controller, manager, conversationId };
}

describe('persistent background jobs', () => {
  it('starts, lists, and protects jobs by owner', async () => {
    const { db, controller, manager, conversationId, directory } = setup();
    const job = await manager.start('owner@s.whatsapp.net', conversationId, 'sleep 30', directory);
    expect(manager.list('owner@s.whatsapp.net', false)[0]?.id).toBe(job.id);
    expect(() => manager.resolve(job.id.slice(0, 8), 'other@s.whatsapp.net', false)).toThrow('Job not found');
    expect(manager.resolve(job.id.slice(0, 8), 'other@s.whatsapp.net', true).id).toBe(job.id);
    controller.states.set(job.systemdUnit, { loadState: 'loaded', activeState: 'activating', subState: 'start', result: 'success', exitCode: null });
    await manager.reconcile();
    expect(db.job(job.id)?.status).toBe('running');
    db.close();
  });

  it('reconciles completion after a database reopen and queues one notification', async () => {
    const { db, controller, manager, conversationId, directory } = setup();
    const job = await manager.start('owner@s.whatsapp.net', conversationId, 'long task', directory);
    fs.writeFileSync(path.join(directory, 'output', `${job.id}.log`), 'finished successfully');
    controller.states.set(job.systemdUnit, { loadState: 'loaded', activeState: 'active', subState: 'exited', result: 'success', exitCode: 0 });
    db.close();

    const reopened = new BotDatabase(path.join(directory, 'bot.sqlite3'));
    const recovered = new JobManager(reopened, path.join(directory, 'output'), controller);
    await recovered.reconcile();
    expect(reopened.job(job.id)).toMatchObject({ status: 'completed', exitCode: 0, outputTail: 'finished successfully' });
    expect(recovered.pendingNotifications().map((entry) => entry.id)).toEqual([job.id]);
    recovered.markNotified(job.id);
    expect(recovered.pendingNotifications()).toEqual([]);
    reopened.close();
  });

  it('records failures and cancellation', async () => {
    const { db, controller, manager, conversationId, directory } = setup();
    const failed = await manager.start('owner@s.whatsapp.net', conversationId, 'false', directory);
    controller.states.set(failed.systemdUnit, { loadState: 'loaded', activeState: 'failed', subState: 'failed', result: 'exit-code', exitCode: 7 });
    await manager.reconcile();
    expect(db.job(failed.id)).toMatchObject({ status: 'failed', exitCode: 7 });

    const running = await manager.start('owner@s.whatsapp.net', conversationId, 'sleep 30', directory);
    await manager.cancel(running.id.slice(0, 8), 'owner@s.whatsapp.net', false);
    expect(db.job(running.id)?.status).toBe('cancelled');
    expect(controller.stopped).toContain(running.systemdUnit);
    db.close();
  });
});
