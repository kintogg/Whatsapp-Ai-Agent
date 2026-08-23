import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { BotDatabase } from './database.js';
import type { BackgroundJob } from './types.js';

const MAX_ACTIVE_OUTPUT_BYTES = 2 * 1024 * 1024;
const OUTPUT_TAIL_BYTES = 8000;
const TRUNCATION_NOTICE = Buffer.from('[older background-job output truncated]\n', 'utf8');

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

type ProcessRunner = (command: string, args: string[]) => Promise<ProcessResult>;

export interface JobUnitState {
  loadState: string;
  activeState: string;
  subState: string;
  result: string;
  exitCode: number | null;
}

export interface JobController {
  start(unit: string, command: string, workspace: string, outputPath: string): Promise<void>;
  inspect(unit: string): Promise<JobUnitState>;
  stop(unit: string): Promise<void>;
}

export interface CancelOwnerResult {
  cancelled: number;
  failedJobIds: string[];
}

export class SystemdJobController implements JobController {
  constructor(private readonly runner: ProcessRunner = runProcess) {}

  async start(unit: string, command: string, workspace: string, outputPath: string): Promise<void> {
    await fs.writeFile(outputPath, '', { mode: 0o600 });
    const result = await this.runner('systemd-run', [
      `--unit=${unit}`, '--remain-after-exit', '--quiet',
      `--working-directory=${workspace}`,
      '--property=Type=exec',
      '--property=MemoryHigh=300M',
      '--property=MemoryMax=450M',
      '--property=TasksMax=128',
      '--property=CPUWeight=20',
      '--property=IOWeight=20',
      '--property=Nice=10',
      '--property=OOMScoreAdjust=500',
      '--property=OOMPolicy=stop',
      '--slice=wa-ai-jobs.slice',
      `--property=StandardOutput=append:${outputPath}`,
      `--property=StandardError=append:${outputPath}`,
      '--setenv=HOME=/root', `--setenv=AGENT_WORKSPACE=${workspace}`,
      '/bin/bash', '-lc', `umask 002; ${command}`,
    ]);
    if (result.code !== 0) throw new Error(result.stderr || 'systemd-run failed');
  }

  async inspect(unit: string): Promise<JobUnitState> {
    const result = await this.runner('systemctl', [
      'show', unit, '--no-pager',
      '--property=LoadState,ActiveState,SubState,Result,ExecMainStatus',
    ]);
    if (result.code !== 0) {
      return { loadState: 'not-found', activeState: 'inactive', subState: 'dead', result: 'unknown', exitCode: null };
    }
    const values = new Map(result.stdout.split(/\r?\n/).map((line) => {
      const split = line.indexOf('=');
      return split < 0 ? [line, ''] : [line.slice(0, split), line.slice(split + 1)];
    }));
    const rawExit = values.get('ExecMainStatus');
    return {
      loadState: values.get('LoadState') ?? 'unknown',
      activeState: values.get('ActiveState') ?? 'unknown',
      subState: values.get('SubState') ?? 'unknown',
      result: values.get('Result') ?? 'unknown',
      exitCode: rawExit && /^\d+$/.test(rawExit) ? Number(rawExit) : null,
    };
  }

  async stop(unit: string): Promise<void> {
    const stopped = await this.runner('systemctl', ['stop', unit]);
    if (stopped.code !== 0 && !/not[- ]found|not loaded|could not be found/i.test(stopped.stderr)) {
      throw new Error(stopped.stderr || `systemctl stop exited ${stopped.code}`);
    }
    await this.runner('systemctl', ['reset-failed', unit]);
  }
}

export class JobManager {
  constructor(
    private readonly db: BotDatabase,
    private readonly outputDir: string,
    private readonly controller: JobController = new SystemdJobController(),
  ) {}

  async start(ownerJid: string, conversationId: number, command: string, workspace: string): Promise<BackgroundJob> {
    const normalizedCommand = command.trim();
    if (!normalizedCommand) throw new Error('command is required');
    if (normalizedCommand.length > 32_000) throw new Error('command is too long');
    if (this.db.runningJobs().length >= 1) {
      throw new Error('A background job is already running. Wait for it to finish or use /cancel before starting another.');
    }
    const id = randomUUID();
    const systemdUnit = `wa-ai-job-${id.replace(/-/g, '')}.service`;
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(this.outputDir, { recursive: true, mode: 0o700 });
    this.db.createJob({ id, ownerJid, conversationId, command: normalizedCommand, workspace, systemdUnit });
    try {
      await this.controller.start(systemdUnit, normalizedCommand, workspace, this.outputPath(id));
    } catch (error) {
      this.db.finishJob(id, 'failed', null, error instanceof Error ? error.message : 'Could not launch job');
      this.db.markJobNotified(id);
      throw error;
    }
    return this.db.job(id)!;
  }

  list(requesterJid: string, isAdmin: boolean): BackgroundJob[] {
    return this.db.listJobs(isAdmin ? undefined : requesterJid, 20);
  }

  resolve(prefix: string, requesterJid: string, isAdmin: boolean): BackgroundJob {
    const normalized = prefix.trim().toLowerCase();
    if (!/^[a-f0-9-]{4,36}$/.test(normalized)) throw new Error('Use at least four characters from the job ID.');
    const matches = this.db.jobsByPrefix(normalized).filter((job) => isAdmin || job.ownerJid === requesterJid);
    if (matches.length === 0) throw new Error('Job not found.');
    if (matches.length > 1) throw new Error('Job ID prefix is ambiguous; provide more characters.');
    return matches[0]!;
  }

  async cancel(prefix: string, requesterJid: string, isAdmin: boolean): Promise<BackgroundJob> {
    const job = this.resolve(prefix, requesterJid, isAdmin);
    if (job.status !== 'running') throw new Error(`Job is already ${job.status}.`);
    await this.controller.stop(job.systemdUnit);
    const state = await this.controller.inspect(job.systemdUnit);
    if (unitMayStillBeRunning(state)) {
      throw new Error('The job did not stop; it is still marked as running. Try /cancel again shortly.');
    }
    const tail = await this.readOutputTail(job.id);
    this.db.finishJob(job.id, 'cancelled', null, tail);
    const cancelled = this.db.job(job.id)!;
    if (cancelled.status !== 'cancelled') {
      throw new Error(`The job became ${cancelled.status} before cancellation completed.`);
    }
    this.db.markJobNotified(job.id);
    await this.removeOutput(job.id);
    return this.db.job(job.id)!;
  }

  async cancelOwner(ownerJid: string): Promise<CancelOwnerResult> {
    let cancelled = 0;
    const failedJobIds: string[] = [];
    for (const job of this.db.runningJobs().filter((entry) => entry.ownerJid === ownerJid)) {
      try {
        await this.controller.stop(job.systemdUnit);
        const state = await this.controller.inspect(job.systemdUnit);
        if (unitMayStillBeRunning(state)) {
          failedJobIds.push(job.id);
          continue;
        }
        const tail = await this.readOutputTail(job.id);
        this.db.finishJob(job.id, 'cancelled', null, tail);
        this.db.markJobNotified(job.id);
        await this.removeOutput(job.id);
        cancelled += 1;
      } catch (error) {
        failedJobIds.push(job.id);
        console.error('Could not stop revoked user background job:', safeJobError(error));
      }
    }
    return { cancelled, failedJobIds };
  }

  async reconcile(): Promise<void> {
    for (const job of this.db.runningJobs()) {
      await this.compactActiveOutput(job.id);
      const state = await this.controller.inspect(job.systemdUnit).catch(() => null);
      if (!state || state.activeState === 'activating' || (state.activeState === 'active' && state.subState !== 'exited')) continue;
      const success = state.loadState !== 'not-found' && state.activeState !== 'failed' &&
        state.result !== 'failed' && state.exitCode === 0;
      const tail = await this.readOutputTail(job.id);
      this.db.finishJob(job.id, success ? 'completed' : 'failed', state.exitCode, tail);
      await this.controller.stop(job.systemdUnit).catch(() => undefined);
      await this.removeOutput(job.id);
    }
  }

  pendingNotifications(): BackgroundJob[] {
    return this.db.pendingJobNotifications();
  }

  markNotified(id: string): void {
    this.db.markJobNotified(id);
  }

  async liveOutput(job: BackgroundJob): Promise<string> {
    return job.status === 'running' ? this.readOutputTail(job.id) : job.outputTail;
  }

  private outputPath(id: string): string {
    return path.join(this.outputDir, `${id}.log`);
  }

  private async readOutputTail(id: string): Promise<string> {
    try {
      const filename = this.outputPath(id);
      const stat = await fs.stat(filename);
      const length = Math.min(stat.size, OUTPUT_TAIL_BYTES);
      if (length === 0) return '';
      const handle = await fs.open(filename, 'r');
      try {
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, stat.size - length);
        return buffer.toString('utf8');
      } finally {
        await handle.close();
      }
    } catch {
      return '';
    }
  }

  private async compactActiveOutput(id: string): Promise<void> {
    const filename = this.outputPath(id);
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      handle = await fs.open(filename, 'r+');
      const stat = await handle.stat();
      if (stat.size <= MAX_ACTIVE_OUTPUT_BYTES) return;
      const length = Math.min(stat.size, OUTPUT_TAIL_BYTES);
      const tail = Buffer.alloc(length);
      await handle.read(tail, 0, length, stat.size - length);
      await handle.truncate(0);
      await handle.write(TRUNCATION_NOTICE, 0, TRUNCATION_NOTICE.length, 0);
      await handle.write(tail, 0, tail.length, TRUNCATION_NOTICE.length);
    } catch {
      // Output maintenance must never make an otherwise healthy job fail.
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private async removeOutput(id: string): Promise<void> {
    await fs.rm(this.outputPath(id), { force: true }).catch(() => undefined);
  }
}

function unitMayStillBeRunning(state: JobUnitState): boolean {
  return state.activeState === 'active' || state.activeState === 'activating' ||
    state.activeState === 'reloading' || state.activeState === 'deactivating';
}

function safeJobError(error: unknown): string {
  return (error instanceof Error ? error.message : 'unknown error')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 500);
}

async function runProcess(command: string, args: string[]): Promise<ProcessResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const append = (current: string, chunk: Buffer): string => (current + chunk.toString('utf8')).slice(-20_000);
    child.stdout.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}
