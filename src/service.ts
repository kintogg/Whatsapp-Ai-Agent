import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { AgentRuntime, isBotServiceControlCommand } from './agent-runtime.js';
import type { AbortManager } from './abort.js';
import { config, normalizeJid } from './config.js';
import type { BotDatabase } from './database.js';
import type { JobManager } from './jobs.js';
import { renderResearchPdf } from './pdf.js';
import type { ProxyClient } from './proxy-client.js';
import { toolProgressLabel, type TaskProgress } from './progress.js';
import type { WorkQueue } from './queue.js';
import type { WebResearchService } from './research.js';
import { answerIdentifiesRequestedUrl, isUrlFactCheck, safeConversationName } from './text.js';
import type { StoredMessage } from './types.js';
import type { BackgroundJob } from './types.js';
import { AntigravityUsageService } from './usage.js';

export class BotService {
  constructor(
    private readonly db: BotDatabase,
    private readonly proxy: ProxyClient,
    private readonly queue: WorkQueue,
    private readonly webResearch: WebResearchService,
    private readonly jobs: JobManager,
    private readonly aborts: AbortManager,
    private readonly agentWorkspace: string,
    private readonly pdfDir: string,
    private readonly maxTurns: number,
    private readonly maxChars: number,
  ) {}

  async command(jid: string, text: string): Promise<string | null> {
    const conversation = this.db.ensureUser(jid);
    const [rawCommand = '', ...args] = text.trim().split(/\s+/);
    const command = rawCommand.toLowerCase();
    if (command === '/help') {
      const adminCommands = jid === config.adminJid ? '\n/add <number>\n/remove <number>' : '';
      return `/status\n/usage\n/models\n/switch [number|model-id]\n/chat list\n/chat new <name>\n/chat use <name>\n/jobs\n/job <id>\n/cancel <id>\n/stop\n/researchpdf <topic>\n/reset [confirm]${adminCommands}`;
    }
    if (command === '/status') {
      return `Chat: ${conversation.name}\nModel: ${conversation.model ?? this.proxy.defaultModel() ?? 'not available'}\nProxy: ${this.proxy.isHealthy() ? 'online' : 'offline'}\nAgent: Antigravity-style root (automatic)\nWorkspace: ${this.workspaceFor(jid, conversation.name)}\nQueue: ${this.queue.size()}`;
    }
    if (command === '/usage') {
      return new AntigravityUsageService(config.antigravityDatabasePath, config.antigravityMasterKeyPath).report();
    }
    if (command === '/jobs') {
      const jobs = this.jobs.list(jid, jid === config.adminJid);
      return jobs.length ? jobs.map(formatJobLine).join('\n') : 'No background jobs found.';
    }
    if (command === '/job') {
      try {
        const job = this.jobs.resolve(args[0] ?? '', jid, jid === config.adminJid);
        const output = await this.jobs.liveOutput(job);
        return formatJobDetails(job, output);
      } catch (error) {
        return error instanceof Error ? error.message : 'Could not inspect the job.';
      }
    }
    if (command === '/cancel') {
      try {
        const job = await this.jobs.cancel(args[0] ?? '', jid, jid === config.adminJid);
        return `Cancelled job ${shortJobId(job.id)}.`;
      } catch (error) {
        return error instanceof Error ? error.message : 'Could not cancel the job.';
      }
    }
    if (command === '/stop') {
      return this.aborts.stop(jid) ? 'Stopping your active request…' : 'You have no active request to stop.';
    }
    if (command === '/models' || (command === '/switch' && args.length === 0)) {
      const models = this.proxy.modelList();
      return models.length ? models.map((model, index) => `${index + 1}. ${model.id}`).join('\n') : 'No models are currently available.';
    }
    if (command === '/switch') {
      const models = this.proxy.modelList();
      const value = args.join(' ');
      const number = Number.parseInt(value, 10);
      const model = Number.isInteger(number) && String(number) === value ? models[number - 1]?.id : models.find((entry) => entry.id === value)?.id;
      if (!model) {
        return 'Unknown model. Send /models to see valid choices.';
      }
      this.db.setModel(conversation.id, model);
      return `Model changed to ${model} for chat “${conversation.name}”.`;
    }
    if (command === '/chat' && args[0]?.toLowerCase() === 'list') {
      return this.db.listConversations(jid).map((chat) => `${chat.id === conversation.id ? '→' : ' '} ${chat.name}`).join('\n');
    }
    if (command === '/chat' && args[0]?.toLowerCase() === 'new') {
      const name = safeConversationName(args.slice(1).join(' '));
      if (!name) {
        return 'Use a name of 1–40 letters, numbers, spaces, dots, dashes, or underscores.';
      }
      try {
        this.db.createConversation(jid, name);
        return `Created and opened chat “${name}”.`;
      } catch {
        return `A chat named “${name}” already exists.`;
      }
    }
    if (command === '/chat' && args[0]?.toLowerCase() === 'use') {
      const name = safeConversationName(args.slice(1).join(' '));
      if (!name) {
        return 'Use a name of 1–40 letters, numbers, spaces, dots, dashes, or underscores.';
      }
      const created = this.db.useOrCreateConversation(jid, name);
      return created ? `Chat “${name}” did not exist, so I created and opened it.` : `Opened chat “${name}”.`;
    }
    if (command === '/reset' && args[0]?.toLowerCase() === 'confirm') {
      return this.db.confirmReset(jid) ? 'The active chat was cleared.' : 'Confirmation expired. Send /reset again.';
    }
    if (command === '/reset') {
      this.db.requestReset(jid);
      return 'This clears the active chat. Send /reset confirm within 60 seconds.';
    }
    if (command === '/add' || command === '/remove') {
      if (jid !== config.adminJid) return 'Only the main admin can manage access.';
      const digits = args.join('').replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 15) return `Usage: ${command} <country-code-and-number>`;
      const target = normalizeJid(digits);
      if (command === '/remove' && target === config.adminJid) return 'The main admin cannot be removed.';
      this.db.setAccessOverride(target, command === '/add');
      return command === '/add' ? `Access granted to +${digits}.` : `Access removed from +${digits}.`;
    }
    return 'Unknown command. Send /help.';
  }

  enqueueQuestion(
    jid: string,
    text: string,
    imagePath: string | null,
    respond: (text: string) => Promise<void>,
    sendFile: (path: string, filename: string, caption: string) => Promise<void>,
    onSettled: () => Promise<void> = async () => undefined,
    progress?: TaskProgress,
  ): boolean {
    return this.queue.enqueue(async () => {
      let succeeded = false;
      let stopped = false;
      let restartRequested = false;
      let abortController: AbortController | null = null;
      try {
        await progress?.update('Thinking');
        const conversation = this.db.ensureUser(jid);
        const model = conversation.model ?? this.proxy.defaultModel();
        if (!model) {
          await respond('The AI service is unavailable right now. Please try again shortly.');
          return;
        }
        this.db.addMessage(conversation.id, 'user', text, imagePath);
        await this.compactIfNeeded(conversation.id, model);
        const refreshed = this.db.activeConversation(jid)!;
        const context = this.contextWindow(this.db.messages(conversation.id));
        const workspace = this.workspaceFor(jid, refreshed.name);
        const runtime = new AgentRuntime(this.webResearch, workspace);
        const controller = this.aborts.register(jid, conversation.id);
        abortController = controller;
        const factCheck = isUrlFactCheck(text);
        let usedWebSearch = false;
        const executeTool = async (name: string, argumentsJson: string): Promise<string> => {
          if (name === 'search_web') usedWebSearch = true;
          await progress?.update(toolProgressLabel(name, argumentsJson));
          const result = await runtime.execute(name, argumentsJson, {
            sendFile,
            scheduleReminder: async (delaySeconds, message) =>
              this.db.scheduleReminder(jid, conversation.id, message, delaySeconds),
            startBackgroundJob: async (command, cwd) => {
              if (isBotServiceControlCommand(command)) throw new Error('Use defer_bot_restart for wa-ai-bot.service.');
              return (await this.jobs.start(jid, conversation.id, command, cwd)).id;
            },
            deferBotRestart: async () => { restartRequested = true; },
          }, controller.signal);
          await progress?.update('Reviewing the results');
          return result;
        };
        const requestContext = factCheck ? [context.at(-1)!] : context;
        const requestConversation = factCheck ? { ...refreshed, summary: '', summaryThroughId: 0 } : refreshed;
        let answer = await this.proxy.agentComplete(
          model, requestConversation, requestContext, imagePath, workspace, runtime.toolDefinitions(), executeTool,
          (stage, detail) => {
            this.aborts.updateStage(jid, stage);
            return progress?.update(stage, detail) ?? Promise.resolve();
          },
          controller.signal,
        );
        if (factCheck && (!usedWebSearch || !answerIdentifiesRequestedUrl(text, answer))) {
          console.warn('Rejected an ungrounded URL fact-check response; retrying with isolated context');
          usedWebSearch = false;
          answer = await this.proxy.agentComplete(
            model, requestConversation, requestContext, imagePath, workspace, runtime.toolDefinitions(), executeTool,
            (stage, detail) => {
              this.aborts.updateStage(jid, stage);
              return progress?.update(stage, detail) ?? Promise.resolve();
            },
            controller.signal,
          );
        }
        if (factCheck && (!usedWebSearch || !answerIdentifiesRequestedUrl(text, answer))) {
          const fallback = 'I could not reliably inspect that exact link, so I will not guess or answer about a different topic. Please send a screenshot or paste the post text and I can verify the claim.';
          this.db.addMessage(conversation.id, 'assistant', fallback);
          await respond(fallback);
          return;
        }
        this.db.addMessage(conversation.id, 'assistant', answer);
        await respond(answer);
        succeeded = true;
      } catch (error) {
        if (abortController?.signal.aborted) {
          stopped = true;
          return;
        }
        console.error('AI request failed:', error instanceof Error ? error.message : 'unknown error');
        await respond('I could not complete that request. Please try again shortly.');
      } finally {
        if (abortController) this.aborts.clear(jid, abortController);
        await (stopped ? progress?.cancel() : succeeded ? progress?.complete() : progress?.fail())?.catch(() => undefined);
        await onSettled().catch(() => undefined);
        if (succeeded && restartRequested) await deferSelfRestart().catch((error) =>
          console.error('Deferred bot restart failed:', error instanceof Error ? error.message : 'unknown error'));
      }
    });
  }

  enqueueResearchPdf(
    jid: string,
    request: string,
    respond: (text: string) => Promise<void>,
    sendDocument: (path: string, filename: string, caption: string) => Promise<void>,
    onSettled: () => Promise<void> = async () => undefined,
    progress?: TaskProgress,
  ): boolean {
    return this.queue.enqueue(async () => {
      let pdfPath: string | null = null;
      let succeeded = false;
      try {
        await progress?.update('Understanding the request');
        const conversation = this.db.ensureUser(jid);
        const model = conversation.model ?? this.proxy.defaultModel();
        if (!model) {
          await respond('The AI service is unavailable right now. Please try again shortly.');
          return;
        }
        this.db.addMessage(conversation.id, 'user', request);
        await this.compactIfNeeded(conversation.id, model);
        const context = this.contextWindow(this.db.messages(conversation.id));
        const query = await this.proxy.resolveResearchQuery(model, request, context);
        if (!query) throw new Error('Could not determine a research topic');
        await progress?.update('Researching the web');
        const sources = await this.webResearch.research(query);
        await progress?.update('Writing the report');
        const report = await this.proxy.researchReport(model, query, sources);
        this.db.addMessage(conversation.id, 'assistant', report);
        await progress?.update('Creating the PDF');
        pdfPath = await renderResearchPdf(report, this.pdfDir);
        await progress?.update('Sending the PDF');
        await sendDocument(pdfPath, 'research-report.pdf', `Research report: ${query}\nSources used: ${sources.length}`);
        succeeded = true;
      } catch (error) {
        console.error('PDF research failed:', error instanceof Error ? error.message : 'unknown error');
        await respond('I could not complete the web research PDF. Please try again shortly.');
      } finally {
        if (pdfPath) await fs.rm(pdfPath, { force: true }).catch(() => undefined);
        await (succeeded ? progress?.complete() : progress?.fail())?.catch(() => undefined);
        await onSettled().catch(() => undefined);
      }
    });
  }

  private contextWindow(messages: StoredMessage[]): StoredMessage[] {
    const selected: StoredMessage[] = [];
    let characters = 0;
    for (let index = messages.length - 1; index >= 0 && selected.length < this.maxTurns * 2; index -= 1) {
      const message = messages[index];
      if (!message || characters + message.content.length > this.maxChars) {
        break;
      }
      selected.unshift(message);
      characters += message.content.length;
    }
    return selected;
  }

  private workspaceFor(jid: string, conversationName: string): string {
    const user = jid.replace(/\D/g, '') || 'user';
    return path.join(this.agentWorkspace, 'chats', user, conversationName);
  }

  private async compactIfNeeded(conversationId: number, model: string): Promise<void> {
    const messages = this.db.messages(conversationId);
    const kept = this.contextWindow(messages);
    if (kept.length === messages.length) {
      return;
    }
    const firstKeptId = kept[0]?.id ?? Number.MAX_SAFE_INTEGER;
    const current = this.db.conversationById(conversationId);
    const older = messages.filter((message) => message.id > current.summaryThroughId && message.id < firstKeptId);
    if (older.length === 0) {
      return;
    }
    try {
      const summary = await this.proxy.summarize(model, current.summary, older);
      this.db.setSummary(conversationId, summary, older.at(-1)!.id);
    } catch {
      // A failed memory compaction must not block the user's actual response.
    }
  }
}

function shortJobId(id: string): string {
  return id.slice(0, 8);
}

function formatJobLine(job: BackgroundJob): string {
  const command = job.command.replace(/\s+/g, ' ').slice(0, 80);
  return `${shortJobId(job.id)} · ${job.status} · ${command}`;
}

function formatJobDetails(job: BackgroundJob, output: string): string {
  const elapsed = Math.max(0, (job.completedAt ?? Math.floor(Date.now() / 1000)) - job.startedAt);
  const outputText = output.trim() ? `\n\nOutput tail:\n\`\`\`\n${output.slice(-3500)}\n\`\`\`` : '';
  return `Job: ${shortJobId(job.id)}\nStatus: ${job.status}\nElapsed: ${formatJobDuration(elapsed)}\n` +
    `Exit code: ${job.exitCode ?? '—'}\nWorkspace: ${job.workspace}\nCommand: ${job.command.slice(0, 1000)}${outputText}`;
}

function formatJobDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

async function deferSelfRestart(): Promise<void> {
  const unit = `wa-ai-self-restart-${Date.now()}`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn('systemd-run', [
      `--unit=${unit}`, '--quiet', '--collect', '--on-active=5s',
      '/bin/systemctl', 'restart', 'wa-ai-bot.service',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr || `systemd-run exited ${code}`)));
  });
}
