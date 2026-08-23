import fs from 'node:fs/promises';
import path from 'node:path';
import { AbortManager } from './abort.js';
import { config } from './config.js';
import { BotDatabase } from './database.js';
import { JobManager } from './jobs.js';
import { interruptedText } from './progress.js';
import { ProxyClient } from './proxy-client.js';
import { WorkQueue } from './queue.js';
import { WebResearchService } from './research.js';
import { BotService, type TaskOutcome } from './service.js';
import { startWhatsApp } from './whatsapp.js';

await fs.mkdir(config.dataDir, { recursive: true, mode: 0o700 });
await fs.mkdir(config.imageDir, { recursive: true, mode: 0o700 });
await fs.mkdir(config.pdfDir, { recursive: true, mode: 0o700 });

const db = new BotDatabase(config.databasePath);
const interruptedAtStartup = db.interruptOpenForegroundTasks();
if (interruptedAtStartup > 0) console.warn(`Marked ${interruptedAtStartup} unfinished task(s) as interrupted after restart`);
const recoveredSchedules = db.recoverRunningScheduledTasks();
if (recoveredSchedules > 0) console.warn(`Rescheduled ${recoveredSchedules} interrupted scheduled task(s)`);

const proxy = new ProxyClient(config.proxyUrl, config.proxyApiKey, config.requestTimeoutMs);
await Promise.race([proxy.refreshModels(), delay(10_000)]).catch(() => undefined);
const refreshTimer = setInterval(() => void proxy.refreshModels(), 60_000);
refreshTimer.unref();

const cleanup = async (): Promise<void> => {
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - config.imageRetentionHours * 3_600;
  const imagePaths = db.purgeExpiredImages(cutoff);
  db.purgeExpiredDocuments(cutoff);
  db.purgeProcessedMessages(now - 30 * 86_400);
  db.purgeTelemetry(now - 90 * 86_400);
  await Promise.all(imagePaths.map((imagePath) => fs.rm(imagePath, { force: true })));
  await cleanupStaleDocumentDirectories(Date.now() - 60 * 60_000);
};
await cleanup();
const cleanupTimer = setInterval(() => void cleanup().catch((error) =>
  console.error('Retention cleanup failed:', safeError(error))), 60 * 60_000);
cleanupTimer.unref();

const queue = new WorkQueue(config.maxQueue);
const webResearch = new WebResearchService();
const jobs = new JobManager(db, path.join(config.dataDir, 'jobs'));
const aborts = new AbortManager();
const service = new BotService(
  db, proxy, queue, webResearch, jobs, aborts,
  config.agentWorkspace, config.pdfDir, config.maxTurns, config.maxContextChars,
);
const whatsapp = await startWhatsApp(db, service);

const isAllowed = (jid: string): boolean => {
  if (jid === config.adminJid) return true;
  return db.accessOverride(jid) ?? config.allowedJids.has(jid);
};

const recoverProgress = async (): Promise<void> => {
  if (!whatsapp.isReady()) return;
  for (const task of db.pendingInterruptedTaskNotifications()) {
    const started = (task.startedAt ?? task.createdAt) * 1_000;
    const message = interruptedText(started);
    try {
      if (task.progressJid && task.progressMessageId) {
        await whatsapp.editText(task.progressJid, task.progressMessageId, message)
          .catch(() => whatsapp.sendText(task.ownerJid, `${message}\nTask: ${task.id.slice(0, 8)}`));
      } else {
        await whatsapp.sendText(task.ownerJid, `${message}\nTask: ${task.id.slice(0, 8)}`);
      }
      db.markForegroundTaskNotified(task.id);
    } catch (error) {
      console.error('Interrupted task notification failed:', safeError(error));
    }
  }
};
void recoverProgress();
const recoveryTimer = setInterval(() => void recoverProgress(), 10_000);
recoveryTimer.unref();

let checkingJobs = false;
const checkJobs = async (): Promise<void> => {
  if (checkingJobs) return;
  checkingJobs = true;
  try {
    await jobs.reconcile();
    for (const job of jobs.pendingNotifications()) {
      if (!isAllowed(job.ownerJid)) {
        jobs.markNotified(job.id);
        continue;
      }
      const duration = Math.max(0, (job.completedAt ?? Math.floor(Date.now() / 1000)) - job.startedAt);
      const output = job.outputTail.trim().slice(-3_000);
      const details = output ? `\n\nOutput tail:\n\`\`\`\n${output}\n\`\`\`` : '';
      try {
        await whatsapp.sendText(job.ownerJid,
          `Background job ${job.id.slice(0, 8)} ${job.status} after ${formatDuration(duration)}.\n` +
          `Exit code: ${job.exitCode ?? '—'}${details}`);
        jobs.markNotified(job.id);
      } catch (error) {
        console.error('Job notification failed:', safeError(error));
      }
    }
  } finally {
    checkingJobs = false;
  }
};
await checkJobs();
const jobTimer = setInterval(() => void checkJobs().catch((error) =>
  console.error('Job reconciliation failed:', safeError(error))), 5_000);
jobTimer.unref();

let deliveringReminders = false;
const deliverReminders = async (): Promise<void> => {
  if (deliveringReminders) return;
  deliveringReminders = true;
  try {
    for (const reminder of db.dueReminders()) {
      if (!isAllowed(reminder.jid)) {
        db.cancelReminder(reminder.id, reminder.jid);
        continue;
      }
      try {
        await whatsapp.sendText(reminder.jid, `⏰ Reminder: ${reminder.message}`);
        db.markReminderDelivered(reminder.id);
      } catch (error) {
        console.error('Reminder delivery failed:', safeError(error));
      }
    }
  } finally {
    deliveringReminders = false;
  }
};
await deliverReminders();
const reminderTimer = setInterval(() => void deliverReminders().catch((error) =>
  console.error('Reminder loop failed:', safeError(error))), 5_000);
reminderTimer.unref();

let deliveringSchedules = false;
const deliverSchedules = async (): Promise<void> => {
  if (deliveringSchedules) return;
  deliveringSchedules = true;
  try {
    for (const task of db.dueScheduledTasks()) {
      if (!isAllowed(task.jid)) {
        db.setTaskPaused(task.id, true);
        continue;
      }
      const now = Math.floor(Date.now() / 1000);
      const nextRunAt = task.scheduleType === 'every'
        ? Math.max(now, task.nextRunAt) + task.scheduleDuration
        : task.nextRunAt;
      if (!db.claimScheduledTask(task.id, task.nextRunAt, nextRunAt, task.scheduleType === 'in')) continue;
      const onSettled = async (outcome: TaskOutcome): Promise<void> => {
        if (outcome === 'interrupted') {
          db.updateScheduledTaskAfterRun(task.id, Math.floor(Date.now() / 1000) + 60, 'interrupted', 'Service restarted during the scheduled run');
          if (task.scheduleType === 'in') db.setTaskPaused(task.id, false);
          return;
        }
        const settledNextRun = task.scheduleType === 'every'
          ? Math.max(nextRunAt, Math.floor(Date.now() / 1000) + task.scheduleDuration)
          : nextRunAt;
        db.updateScheduledTaskAfterRun(task.id, settledNextRun, outcome, outcome === 'failed' ? 'Agent task failed' : null);
      };
      try {
        const admission = service.enqueueQuestion(
          task.jid,
          task.prompt,
          null,
          (answer) => whatsapp.sendText(task.jid, answer),
          (filePath, filename, caption) => whatsapp.sendFile(task.jid, filePath, filename, caption),
          onSettled,
          undefined,
          { conversationId: task.conversationId, kind: 'scheduled' },
        );
        if (!admission.accepted) {
          const retryAt = now + 60;
          db.updateScheduledTaskAfterRun(task.id, retryAt, 'queue-full', 'Task queue was full');
          if (task.scheduleType === 'in') db.setTaskPaused(task.id, false);
        }
      } catch (error) {
        const retryAt = now + 60;
        db.updateScheduledTaskAfterRun(task.id, retryAt, 'failed', safeError(error));
        if (task.scheduleType === 'in') db.setTaskPaused(task.id, false);
      }
    }
  } finally {
    deliveringSchedules = false;
  }
};
await deliverSchedules();
const scheduleTimer = setInterval(() => void deliverSchedules().catch((error) =>
  console.error('Schedule loop failed:', safeError(error))), 5_000);
scheduleTimer.unref();

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.warn(`Graceful shutdown requested by ${signal}`);
  clearInterval(refreshTimer);
  clearInterval(cleanupTimer);
  clearInterval(reminderTimer);
  clearInterval(scheduleTimer);
  clearInterval(jobTimer);
  clearInterval(recoveryTimer);
  const hardExit = setTimeout(() => process.exit(1), 15_000);
  whatsapp.pause();
  aborts.stopAll('Service shutdown');
  await queue.shutdown(8_000).catch(() => undefined);
  db.interruptOpenForegroundTasks();
  await whatsapp.stop().catch(() => undefined);
  db.close();
  clearTimeout(hardExit);
  process.exit(0);
};
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'unknown error';
  return message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 500);
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref();
  });
}

async function cleanupStaleDocumentDirectories(cutoffMs: number): Promise<void> {
  const root = path.resolve(config.dataDir);
  let entries: import('node:fs').Dirent<string>[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(entries.filter((entry) => entry.isDirectory() && /^wa-document-[a-z0-9]+$/i.test(entry.name)).map(async (entry) => {
    const candidate = path.resolve(root, entry.name);
    if (path.dirname(candidate) !== root) return;
    try {
      const stat = await fs.stat(candidate);
      if (stat.mtimeMs < cutoffMs) await fs.rm(candidate, { recursive: true, force: true });
    } catch {
      // A concurrent extraction or cleanup may have removed it already.
    }
  }));
}
