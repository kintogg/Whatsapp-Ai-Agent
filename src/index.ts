import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { BotDatabase } from './database.js';
import { ProxyClient } from './proxy-client.js';
import { WorkQueue } from './queue.js';
import { WebResearchService } from './research.js';
import { JobManager } from './jobs.js';
import { AbortManager } from './abort.js';
import { BotService } from './service.js';
import { startWhatsApp } from './whatsapp.js';

await fs.mkdir(config.dataDir, { recursive: true, mode: 0o700 });
await fs.mkdir(config.imageDir, { recursive: true, mode: 0o700 });
const db = new BotDatabase(config.databasePath);
const proxy = new ProxyClient(config.proxyUrl, config.proxyApiKey, config.requestTimeoutMs);
await proxy.refreshModels();
const refreshTimer = setInterval(() => void proxy.refreshModels(), 60_000);
refreshTimer.unref();

const cleanup = async (): Promise<void> => {
  const cutoff = Math.floor(Date.now() / 1000) - config.imageRetentionHours * 3600;
  const paths = db.purgeExpiredImages(cutoff);
  db.purgeProcessedMessages(Math.floor(Date.now() / 1000) - 30 * 24 * 3600);
  await Promise.all(paths.map((imagePath) => fs.rm(imagePath, { force: true })));
};
await cleanup();
const cleanupTimer = setInterval(() => void cleanup(), 60 * 60_000);
cleanupTimer.unref();

const queue = new WorkQueue(config.maxQueue);
const webResearch = new WebResearchService();
const jobs = new JobManager(db, path.join(config.dataDir, 'jobs'));
const aborts = new AbortManager();
const service = new BotService(db, proxy, queue, webResearch, jobs, aborts, config.agentWorkspace, config.pdfDir, config.maxTurns, config.maxContextChars);
const whatsapp = await startWhatsApp(db, service);
let checkingJobs = false;
const checkJobs = async (): Promise<void> => {
  if (checkingJobs) return;
  checkingJobs = true;
  try {
    await jobs.reconcile();
    for (const job of jobs.pendingNotifications()) {
      const duration = Math.max(0, (job.completedAt ?? Math.floor(Date.now() / 1000)) - job.startedAt);
      const output = job.outputTail.trim().slice(-3000);
      const details = output ? `\n\nOutput tail:\n\`\`\`\n${output}\n\`\`\`` : '';
      try {
        await whatsapp.sendText(job.ownerJid,
          `Background job ${job.id.slice(0, 8)} ${job.status} after ${formatDuration(duration)}.` +
          `\nExit code: ${job.exitCode ?? '—'}${details}`);
        jobs.markNotified(job.id);
      } catch (error) {
        console.error('Job notification failed:', error instanceof Error ? error.message : 'unknown error');
      }
    }
  } finally {
    checkingJobs = false;
  }
};
await checkJobs();
const jobTimer = setInterval(() => void checkJobs(), 5_000);
jobTimer.unref();
let deliveringReminders = false;
const deliverReminders = async (): Promise<void> => {
  if (deliveringReminders) return;
  deliveringReminders = true;
  try {
    for (const reminder of db.dueReminders()) {
      try {
        await whatsapp.sendText(reminder.jid, `⏰ Reminder: ${reminder.message}`);
        db.markReminderDelivered(reminder.id);
      } catch (error) {
        console.error('Reminder delivery failed:', error instanceof Error ? error.message : 'unknown error');
      }
    }
  } finally {
    deliveringReminders = false;
  }
};
await deliverReminders();
const reminderTimer = setInterval(() => void deliverReminders(), 5_000);
reminderTimer.unref();

const shutdown = (): void => {
  clearInterval(refreshTimer);
  clearInterval(cleanupTimer);
  clearInterval(reminderTimer);
  clearInterval(jobTimer);
  whatsapp.stop();
  db.close();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
