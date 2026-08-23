import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotDatabase } from './database.js';
import { JobManager, SystemdJobController, type JobController, type JobUnitState } from './jobs.js';

const temporaryDirectories: string[] = [];

class FakeController implements JobController {
  readonly states = new Map<string, JobUnitState>();
  readonly outputs = new Map<string, string>();
  readonly stopped: string[] = [];
  deactivateOnStop = true;

  async start(unit: string, _command: string, _workspace: string, outputPath: string): Promise<void> {
    this.states.set(unit, { loadState: 'loaded', activeState: 'active', subState: 'running', result: 'success', exitCode: null });
    fs.writeFileSync(outputPath, this.outputs.get(unit) ?? '', { mode: 0o600 });
  }

  async inspect(unit: string): Promise<JobUnitState> {
    return this.states.get(unit)!;
  }

  async stop(unit: string): Promise<void> {
    this.stopped.push(unit);
    if (this.deactivateOnStop) {
      this.states.set(unit, { loadState: 'loaded', activeState: 'inactive', subState: 'dead', result: 'success', exitCode: null });
    }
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
  it('starts systemd jobs with resource limits suited to the small VPS', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-systemd-job-'));
    temporaryDirectories.push(directory);
    const calls: Array<{ command: string; args: string[] }> = [];
    const controller = new SystemdJobController(async (command, args) => {
      calls.push({ command, args });
      return { code: 0, stdout: '', stderr: '' };
    });

    await controller.start('test.service', 'echo ok', directory, path.join(directory, 'output.log'));

    expect(calls[0]?.command).toBe('systemd-run');
    expect(calls[0]?.args).toEqual(expect.arrayContaining([
      '--property=MemoryHigh=300M',
      '--property=MemoryMax=450M',
      '--property=TasksMax=128',
      '--property=CPUWeight=20',
      '--property=IOWeight=20',
      '--property=Nice=10',
      '--property=OOMScoreAdjust=500',
      '--property=OOMPolicy=stop',
      '--slice=wa-ai-jobs.slice',
    ]));
  });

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

  it('stops all running jobs when an owner loses access', async () => {
    const { db, controller, manager, conversationId, directory } = setup();
    const running = await manager.start('owner@s.whatsapp.net', conversationId, 'sleep 30', directory);
    expect(await manager.cancelOwner('owner@s.whatsapp.net')).toEqual({ cancelled: 1, failedJobIds: [] });
    expect(db.job(running.id)?.status).toBe('cancelled');
    expect(controller.stopped).toContain(running.systemdUnit);
    db.close();
  });

  it('reports a revoked owner job that systemd could not stop', async () => {
    const { db, controller, manager, conversationId, directory } = setup();
    const running = await manager.start('owner@s.whatsapp.net', conversationId, 'sleep 30', directory);
    controller.deactivateOnStop = false;

    expect(await manager.cancelOwner('owner@s.whatsapp.net')).toEqual({
      cancelled: 0,
      failedJobIds: [running.id],
    });
    expect(db.job(running.id)?.status).toBe('running');
    db.close();
  });

  it('does not mark a job cancelled until systemd reports it inactive', async () => {
    const { db, controller, manager, conversationId, directory } = setup();
    const running = await manager.start('owner@s.whatsapp.net', conversationId, 'sleep 30', directory);
    controller.deactivateOnStop = false;

    await expect(manager.cancel(running.id.slice(0, 8), 'owner@s.whatsapp.net', false))
      .rejects.toThrow('did not stop');
    expect(db.job(running.id)?.status).toBe('running');
    db.close();
  });

  it('bounds active logs while preserving their final 8KB', async () => {
    const { db, controller, manager, conversationId, directory } = setup();
    const running = await manager.start('owner@s.whatsapp.net', conversationId, 'noisy task', directory);
    const expectedTail = `${'z'.repeat(7990)}FINAL-TAIL`;
    const outputPath = path.join(directory, 'output', `${running.id}.log`);
    fs.writeFileSync(outputPath, `${'x'.repeat(2 * 1024 * 1024)}${expectedTail}`);

    await manager.reconcile();

    const compacted = fs.readFileSync(outputPath, 'utf8');
    expect(fs.statSync(outputPath).size).toBeLessThan(2 * 1024 * 1024);
    expect(compacted).toContain('[older background-job output truncated]');
    expect(compacted.endsWith(expectedTail)).toBe(true);
    expect(db.job(running.id)?.status).toBe('running');
    db.close();
  });
});
