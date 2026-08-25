import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentRuntime, isBotServiceControlCommand } from './agent-runtime.js';
import type { AbortManager } from './abort.js';
import { config, normalizeJid } from './config.js';
import type { BotDatabase } from './database.js';
import type { JobManager } from './jobs.js';
import { renderResearchPdf } from './pdf.js';
import type { ProxyClient } from './proxy-client.js';
import { toolProgressDetail, toolProgressLabel, type TaskProgress } from './progress.js';
import type { WorkQueue } from './queue.js';
import type { WebResearchService } from './research.js';
import { answerIdentifiesRequestedUrl, isUrlFactCheck, safeConversationName, suggestCommand } from './text.js';
import type {
  BackgroundJob, Conversation, ForegroundTask, ForegroundTaskKind, ScheduledTask, StoredMessage,
} from './types.js';
import { AntigravityUsageService } from './usage.js';

export type TaskOutcome = 'completed' | 'failed' | 'stopped' | 'interrupted';

export interface TaskAdmission {
  accepted: boolean;
  position: number;
  taskId: string;
}

export interface EnqueueOptions {
  conversationId?: number;
  kind?: ForegroundTaskKind;
  sourceMessageId?: string;
  onStarted?: () => Promise<void> | void;
}

type Respond = (text: string) => Promise<void>;
type SendFile = (path: string, filename: string, caption: string) => Promise<void>;
type Settled = (outcome: TaskOutcome) => Promise<void>;

const COMMANDS = [
  '/help', '/status', '/usage', '/stats', '/models', '/switch', '/chat', '/tasks', '/task', '/stop', '/steer',
  '/jobs', '/job', '/cancel', '/researchpdf', '/remember', '/memory', '/forget', '/reminders',
  '/reminder', '/schedule', '/schedules', '/fallback', '/reset', '/add', '/remove', '/users',
  '/addgroup', '/removegroup', '/groupid',
] as const;

export class BotService {
  private readonly steering = new Map<string, (message: string) => void>();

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

  async command(jid: string, text: string, actorJid = jid): Promise<string | null> {
    const conversation = this.db.ensureUser(jid);
    const [rawCommand = '', ...args] = text.trim().split(/\s+/);
    const command = rawCommand.toLowerCase();
    const isAdmin = actorJid === config.adminJid;

    if (command === '/help') return this.helpText(isAdmin);

    if (command === '/status') {
      const active = this.aborts.current(jid);
      const queued = this.db.listForegroundTasks(jid, 20).filter((task) => task.status === 'queued').length;
      const runningJobs = this.jobs.list(jid, isAdmin).filter((job) => job.status === 'running').length;
      const taskLine = active
        ? `Task: ${shortId(active.taskId)} · ${active.stage} · ${formatDuration(Math.floor((Date.now() - active.startedAt) / 1000))}`
        : queued > 0 ? `Task: ${queued} queued` : 'Task: idle';
      const workspace = isAdmin ? `\nWorkspace: ${this.workspaceFor(jid, conversation.name)}` : '';
      return `Chat: ${conversation.name}\nModel: ${this.selectedModel(conversation)}\n` +
        `Antigravity: ${this.proxy.isHealthy() ? 'online' : 'offline'}\n${taskLine}\n` +
        `Queue: ${this.queue.size()} total\nBackground jobs: ${runningJobs} running${workspace}`;
    }

    if (command === '/usage') {
      return new AntigravityUsageService(config.antigravityDatabasePath, config.antigravityMasterKeyPath).report();
    }

    if (command === '/stats') return this.statsText(jid);

    if (command === '/tasks') {
      const tasks = this.db.listForegroundTasks(jid, 10);
      return tasks.length
        ? `Recent tasks\n${tasks.map((task) => formatTaskLine(task, this.queue.position(task.id))).join('\n')}`
        : 'No agent tasks yet.';
    }

    if (command === '/task') {
      try {
        const task = this.resolveTask(jid, args[0] ?? '');
        return formatTaskDetails(task, this.queue.position(task.id));
      } catch (error) {
        return errorMessage(error, 'Could not inspect that task.');
      }
    }

    if (command === '/stop') return this.stopTask(jid, args[0]);

    if (command === '/steer') {
      const instruction = args.join(' ').trim();
      if (!instruction) return 'Usage: /steer <change or additional instruction for the running task>';
      if (instruction.length > 4_000) return 'Steering instruction is too long. Keep it under 4,000 characters.';
      const active = this.aborts.current(jid);
      const steer = active ? this.steering.get(active.taskId) : undefined;
      if (!active || !steer) return 'There is no running agent task to steer.';
      steer(instruction);
      this.db.updateForegroundTaskStage(active.taskId, 'Steering update received');
      return `Steering update sent to task ${shortId(active.taskId)}. It will apply after the current tool step.`;
    }

    if (command === '/jobs') {
      const listed = this.jobs.list(jid, isAdmin);
      return listed.length ? listed.map(formatJobLine).join('\n') : 'No background jobs found.';
    }

    if (command === '/job') {
      try {
        const job = this.jobs.resolve(args[0] ?? '', jid, isAdmin);
        return formatJobDetails(job, await this.jobs.liveOutput(job));
      } catch (error) {
        return errorMessage(error, 'Could not inspect the job.');
      }
    }

    if (command === '/cancel') {
      try {
        const job = await this.jobs.cancel(args[0] ?? '', jid, isAdmin);
        return `Cancelled background job ${shortId(job.id)}.`;
      } catch (error) {
        return errorMessage(error, 'Could not cancel the job.');
      }
    }

    if (command === '/models' || (command === '/switch' && args.length === 0)) return this.modelsText(conversation);

    if (command === '/switch') {
      const value = args.join(' ').trim();
      if (value.toLowerCase() === 'auto') {
        this.db.setModel(conversation.id, null);
        return `Automatic model selection enabled for chat “${conversation.name}”.\nCurrent choice: ${this.proxy.defaultModel() ?? 'unavailable'}`;
      }
      const models = this.proxy.modelList();
      const number = Number.parseInt(value, 10);
      const model = Number.isInteger(number) && String(number) === value
        ? models[number - 1]?.id
        : models.find((entry) => entry.id.toLowerCase() === value.toLowerCase())?.id;
      if (!model) return 'Unknown model. Send /models, then use /switch <number> or /switch auto.';
      this.db.setModel(conversation.id, model);
      return `Model changed to ${model} for chat “${conversation.name}”.`;
    }

    if (command === '/chat' && args[0]?.toLowerCase() === 'list') {
      return this.db.listConversations(jid)
        .map((chat) => `${chat.id === conversation.id ? '→' : ' '} ${chat.name} · ${this.selectedModel(chat)}`).join('\n');
    }

    if (command === '/chat' && args[0]?.toLowerCase() === 'new') {
      const name = safeConversationName(args.slice(1).join(' '));
      if (!name) return 'Usage: /chat new <name>\nNames can use letters, numbers, spaces, dots, dashes, and underscores.';
      try {
        this.db.createConversation(jid, name);
        return `Created and opened chat “${name}”. It now has its own context, model, and workspace.`;
      } catch {
        return `A chat named “${name}” already exists. Use /chat use ${name}`;
      }
    }

    if (command === '/chat' && args[0]?.toLowerCase() === 'use') {
      const name = safeConversationName(args.slice(1).join(' '));
      if (!name) return 'Usage: /chat use <name>';
      const created = this.db.useOrCreateConversation(jid, name);
      return created
        ? `Chat “${name}” did not exist, so I created and opened it. It starts with fresh context.`
        : `Opened chat “${name}”. Its previous context and model are active.`;
    }

    if (command === '/chat') return 'Usage: /chat list, /chat new <name>, or /chat use <name>';

    if (command === '/remember') {
      const fact = args.join(' ').trim();
      if (!fact) return 'Usage: /remember <preference or stable fact>';
      if (fact.length > 1_000) return 'Memory is too long. Keep it under 1,000 characters.';
      const existing = this.db.listMemories(jid);
      if (existing.some((memory) => memory.fact.toLowerCase() === fact.toLowerCase())) return 'That memory is already saved.';
      if (existing.length >= 50) return 'Memory is full (50 items). Use /forget <number> first.';
      const id = this.db.addMemory(jid, fact);
      return `Saved global memory ${id}: ${fact}\nThis is available in all of your chats.`;
    }

    if (command === '/memory') {
      const memories = this.db.listMemories(jid);
      return memories.length ? `Global memory (shared across your chats)\n${memories.map((item) => `${item.id}. ${item.fact}`).join('\n')}` : 'No global memory yet. Use /remember <fact>.';
    }

    if (command === '/forget') {
      const value = args[0]?.toLowerCase();
      if (value === 'all') {
        this.db.clearMemories(jid);
        return 'All saved memory was removed.';
      }
      const id = Number.parseInt(value ?? '', 10);
      return Number.isInteger(id) && this.db.forgetMemory(id, jid)
        ? `Removed memory ${id}.`
        : 'Memory not found. Use /memory to list saved items.';
    }

    if (command === '/reminders') {
      const reminders = this.db.listReminders(jid);
      return reminders.length
        ? reminders.map((item) => `${item.id}. ${formatDue(item.dueAt)} · ${item.message.slice(0, 160)}`).join('\n')
        : 'No pending reminders.';
    }

    if (command === '/reminder' && args[0]?.toLowerCase() === 'cancel') {
      const id = Number.parseInt(args[1] ?? '', 10);
      return Number.isInteger(id) && this.db.cancelReminder(id, jid)
        ? `Cancelled reminder ${id}.`
        : 'Reminder not found. Use /reminders to list pending reminders.';
    }

    if (command === '/schedule') return this.scheduleCommand(jid, conversation, args);

    if (command === '/schedules') {
      const schedules = this.db.listScheduledTasks(jid);
      return schedules.length ? schedules.map(formatScheduleLine).join('\n') : 'No scheduled agent tasks.';
    }

    if (command === '/fallback') {
      const value = args[0]?.toLowerCase();
      if (value !== 'on' && value !== 'off') {
        return `Fallback is ${conversation.fallbackEnabled ? 'on' : 'off'} for chat “${conversation.name}”.\nUsage: /fallback on|off`;
      }
      this.db.setFallbackEnabled(conversation.id, value === 'on');
      return `Model fallback is now ${value} for chat “${conversation.name}”.`;
    }

    if (command === '/reset' && args[0]?.toLowerCase() === 'confirm') {
      return this.db.confirmReset(jid) ? 'The selected chat was cleared.' : 'Confirmation expired. Send /reset again.';
    }

    if (command === '/reset') {
      this.db.requestReset(jid);
      return `This will clear chat “${conversation.name}” only. Send /reset confirm within 60 seconds.`;
    }

    if (command === '/add' || command === '/remove') {
      if (!isAdmin) return 'Only the main admin can manage access.';
      const digits = args.join('').replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 15) return `Usage: ${command} <country-code-and-number>`;
      const target = normalizeJid(digits);
      if (command === '/remove' && target === config.adminJid) return 'The main admin cannot be removed.';
      this.db.setAccessOverride(target, command === '/add');
      if (command === '/remove') {
        this.aborts.stop(target);
        await this.queue.cancelAll(target);
        const jobCancellation = await this.jobs.cancelOwner(target);
        this.db.pauseScheduledTasksForUser(target);
        this.db.cancelRemindersForUser(target);
        const stagedFiles = this.db.discardOutboxForUser(target);
        await Promise.all(stagedFiles.map((filePath) => fs.rm(filePath, { force: true }).catch(() => undefined)));
        if (jobCancellation.failedJobIds.length > 0) {
          const jobs = jobCancellation.failedJobIds.map(shortId).join(', ');
          return `Access removed from +${digits}. Foreground work, reminders, and schedules were stopped.\n` +
            `Warning: background job ${jobs} could not be confirmed stopped and may still be running. ` +
            `Use /cancel ${shortId(jobCancellation.failedJobIds[0]!)} as admin and verify with /jobs.`;
        }
      }
      return command === '/add' ? `Access granted to +${digits}.` :
        `Access removed from +${digits}. Foreground work, background jobs, reminders, and schedules were stopped.`;
    }

    if (command === '/addgroup' || command === '/removegroup') {
      if (!isAdmin) return 'Only the main admin can manage group access.';
      const target = normalizeGroupJid(args.join('').trim());
      if (!target) return `Usage: ${command} <group-jid>\nRun /groupid inside the group to obtain it.`;
      this.db.setAccessOverride(target, command === '/addgroup');
      if (command === '/removegroup') {
        this.aborts.stop(target);
        await this.queue.cancelAll(target);
        await this.jobs.cancelOwner(target);
        this.db.pauseScheduledTasksForUser(target);
        this.db.cancelRemindersForUser(target);
        const stagedFiles = this.db.discardOutboxForUser(target);
        await Promise.all(stagedFiles.map((filePath) => fs.rm(filePath, { force: true }).catch(() => undefined)));
      }
      return command === '/addgroup'
        ? `Group access granted to ${target}. Mention me or reply to one of my messages inside that group.`
        : `Group access removed from ${target}. Its active and queued work was stopped.`;
    }

    if (command === '/groupid') {
      if (!isAdmin) return 'Only the main admin can inspect group IDs.';
      return jid.endsWith('@g.us') ? `Group JID: ${jid}` : 'Run /groupid inside the WhatsApp group.';
    }

    if (command === '/users') {
      if (!isAdmin) return 'Only the main admin can manage access.';
      const overrides = this.db.listAccessOverrides();
      const configured = [...config.allowedJids].map((entry) => formatAccessEntry(entry, entry === config.adminJid ? 'admin' : 'allowed'));
      const dynamic = overrides.map((entry) => formatAccessEntry(entry.jid, entry.allowed ? 'allowed' : 'blocked'));
      return [...configured, ...dynamic].join('\n') || 'No users configured.';
    }

    const suggestion = suggestCommand(command, COMMANDS);
    return suggestion ? `Unknown command. Did you mean ${suggestion}?` : 'Unknown command. Send /help.';
  }

  enqueueQuestion(
    jid: string,
    text: string,
    imagePath: string | null,
    respond: Respond,
    sendFile: SendFile,
    onSettled: Settled = async () => undefined,
    progress?: TaskProgress,
    options: EnqueueOptions = {},
  ): TaskAdmission {
    const captured = this.captureConversation(jid, options.conversationId);
    const taskId = randomUUID();
    const kind = options.kind ?? 'agent';
    this.db.createForegroundTask({ id: taskId, ownerJid: jid, conversationId: captured.id, kind, sourceMessageId: options.sourceMessageId });
    void progress?.bind(taskId).catch(() => undefined);

    const admission = this.queue.enqueue({
      id: taskId,
      owner: jid,
      cancel: async (reason) => {
        const outcome: TaskOutcome = reason === 'shutdown' ? 'interrupted' : 'stopped';
        this.db.finishForegroundTask(taskId, outcome, reason === 'shutdown' ? 'Interrupted by service restart' : 'Cancelled while queued');
        await finishProgress(progress, outcome);
        await onSettled(outcome).catch(() => undefined);
      },
      run: async () => {
        if (!this.db.startForegroundTask(taskId)) return;
        let outcome: TaskOutcome = 'failed';
        let restartRequested = false;
        let controller: AbortController | null = null;
        let model = captured.model ?? this.proxy.defaultModel() ?? '';
        let toolCalls = 0;
        let answerCharacters = 0;
        const startedAt = Date.now();
        try {
          controller = this.aborts.register(jid, captured.id, taskId);
          await options.onStarted?.();
          const update = async (stage: string, detail?: string): Promise<void> => {
            this.db.updateForegroundTaskStage(taskId, stage);
            this.aborts.updateStage(jid, stage);
            await progress?.update(stage, detail);
          };
          await update('Starting');
          model = this.availableModel(captured);
          if (!model) {
            const reason = captured.model && !captured.fallbackEnabled
              ? `Selected model ${captured.model} is unavailable and fallback is off. Use /models or /fallback on.`
              : 'Antigravity is unavailable right now. Your request was not lost; please try again shortly.';
            await respond(reason);
            return;
          }
          if (captured.model && captured.model !== model) await update(`Using ${model}; selected model is unavailable`);
          this.db.addMessage(captured.id, 'user', text, imagePath);
          await update('Preparing context');
          await this.compactIfNeeded(captured.id, model, controller.signal);
          const currentConversation = this.db.conversationById(captured.id);
          const context = this.contextWindow(this.db.recentMessages(captured.id, Math.max(80, this.maxTurns * 4)));
          const workspace = this.workspaceFor(jid, captured.name);
          const runtime = new AgentRuntime(this.webResearch, workspace);
          const factCheck = isUrlFactCheck(text);
          let usedGrounding = false;
          const executeTool = async (name: string, argumentsJson: string): Promise<string> => {
            toolCalls += 1;
            if (name === 'search_web' || name === 'fetch_url') usedGrounding = true;
            await update(toolProgressLabel(name, argumentsJson), toolProgressDetail(name, argumentsJson));
            const result = await runtime.execute(name, argumentsJson, {
              sendFile,
              scheduleReminder: async (delaySeconds, message) => this.db.scheduleReminder(jid, captured.id, message, delaySeconds),
              startBackgroundJob: async (command, cwd) => {
                if (isBotServiceControlCommand(command)) throw new Error('Use defer_bot_restart for wa-ai-bot.service.');
                return (await this.jobs.start(jid, captured.id, command, cwd)).id;
              },
              deferBotRestart: async () => { restartRequested = true; },
            }, controller!.signal);
            await update('Reviewing the results');
            return result;
          };
          const requestContext = factCheck ? [context.at(-1)!] : context;
          const requestConversation = factCheck
            ? { ...currentConversation, summary: '', summaryThroughId: 0 }
            : currentConversation;
          const memories = this.db.listMemories(jid).map((memory) => memory.fact);
          const runModel = async (selectedModel: string): Promise<string> => this.proxy.agentComplete(
            selectedModel, requestConversation, requestContext, imagePath, workspace,
            runtime.toolDefinitions(), executeTool, update, controller!.signal, memories,
            (steer) => {
              this.steering.set(taskId, steer);
              return () => {
                if (this.steering.get(taskId) === steer) this.steering.delete(taskId);
              };
            },
          );
          await update('Thinking');
          let answer: string;
          try {
            answer = await runModel(model);
          } catch (error) {
            const fallback = currentConversation.fallbackEnabled && toolCalls === 0
              ? this.proxy.fallbackModel(model)
              : null;
            if (!fallback || controller.signal.aborted) throw error;
            await update(`Retrying with ${fallback}`);
            model = fallback;
            answer = await runModel(model);
          }
          if (factCheck && (!usedGrounding || !answerIdentifiesRequestedUrl(text, answer))) {
            usedGrounding = false;
            await update('Verifying the exact link');
            answer = await runModel(model);
          }
          if (factCheck && (!usedGrounding || !answerIdentifiesRequestedUrl(text, answer))) {
            answer = 'I could not reliably inspect that exact link, so I will not guess or answer about a different topic. Send a screenshot or paste the post text and I can verify it.';
          }
          if (controller.signal.aborted) throw new Error('Request stopped by user');
          answerCharacters = answer.length;
          this.db.addMessage(captured.id, 'assistant', answer);
          await update('Sending the answer');
          await respond(answer);
          outcome = 'completed';
        } catch (error) {
          if (controller?.signal.aborted) {
            outcome = isServiceInterruption(controller.signal) ? 'interrupted' : 'stopped';
          } else {
            console.error('AI request failed:', safeError(error));
            await respond(friendlyRequestFailure(error)).catch(() => undefined);
          }
        } finally {
          if (controller) this.aborts.clear(jid, controller);
          this.steering.delete(taskId);
          this.db.finishForegroundTask(taskId, outcome, outcomeStage(outcome));
          this.db.recordTelemetry(jid, outcome === 'completed', Date.now() - startedAt, model || 'unavailable', toolCalls,
            Math.ceil((text.length + answerCharacters) / 4));
          await finishProgress(progress, outcome);
          await onSettled(outcome).catch(() => undefined);
          if (outcome === 'completed' && restartRequested) {
            this.queue.restartAfterDrain(deferSelfRestart);
          }
        }
      },
    });
    if (!admission.accepted) this.db.deleteForegroundTask(taskId);
    return { ...admission, taskId };
  }

  enqueueResearchPdf(
    jid: string,
    request: string,
    respond: Respond,
    sendDocument: SendFile,
    onSettled: Settled = async () => undefined,
    progress?: TaskProgress,
    options: EnqueueOptions = {},
  ): TaskAdmission {
    const captured = this.captureConversation(jid, options.conversationId);
    const taskId = randomUUID();
    this.db.createForegroundTask({ id: taskId, ownerJid: jid, conversationId: captured.id, kind: 'research', sourceMessageId: options.sourceMessageId });
    void progress?.bind(taskId).catch(() => undefined);
    const admission = this.queue.enqueue({
      id: taskId,
      owner: jid,
      cancel: async (reason) => {
        const outcome: TaskOutcome = reason === 'shutdown' ? 'interrupted' : 'stopped';
        this.db.finishForegroundTask(taskId, outcome, reason === 'shutdown' ? 'Interrupted by service restart' : 'Cancelled while queued');
        await finishProgress(progress, outcome);
        await onSettled(outcome).catch(() => undefined);
      },
      run: async () => {
        if (!this.db.startForegroundTask(taskId)) return;
        const startedAt = Date.now();
        let outcome: TaskOutcome = 'failed';
        let pdfPath: string | null = null;
        let controller: AbortController | null = null;
        let model = captured.model ?? this.proxy.defaultModel() ?? '';
        try {
          controller = this.aborts.register(jid, captured.id, taskId);
          await options.onStarted?.();
          const update = async (stage: string): Promise<void> => {
            this.db.updateForegroundTaskStage(taskId, stage);
            this.aborts.updateStage(jid, stage);
            await progress?.update(stage);
          };
          model = this.availableModel(captured);
          if (!model) {
            const reason = captured.model && !captured.fallbackEnabled
              ? `Selected model ${captured.model} is unavailable and fallback is off. Use /models or /fallback on.`
              : 'Antigravity is unavailable right now. Please try again shortly.';
            await respond(reason);
            return;
          }
          if (captured.model && captured.model !== model) await update(`Using ${model}; selected model is unavailable`);
          this.db.addMessage(captured.id, 'user', request);
          await update('Preparing context');
          await this.compactIfNeeded(captured.id, model, controller.signal);
          const context = this.contextWindow(this.db.recentMessages(captured.id, Math.max(80, this.maxTurns * 4)));
          await update('Understanding the request');
          const query = await this.proxy.resolveResearchQuery(model, request, context, controller.signal);
          if (!query) throw new Error('Could not determine a research topic');
          await update('Researching the web');
          const sources = await this.webResearch.research(query, controller.signal);
          await update('Writing the report');
          const report = await this.proxy.researchReport(model, query, sources, controller.signal);
          this.db.addMessage(captured.id, 'assistant', report);
          await update('Creating the PDF');
          pdfPath = await renderResearchPdf(report, this.pdfDir);
          if (controller.signal.aborted) throw new Error('Request stopped by user');
          await update('Sending the PDF');
          await sendDocument(pdfPath, 'research-report.pdf', `Research report: ${query}\nSources used: ${sources.length}`);
          if (controller.signal.aborted) throw new Error('Request stopped by user');
          outcome = 'completed';
        } catch (error) {
          if (controller?.signal.aborted) outcome = isServiceInterruption(controller.signal) ? 'interrupted' : 'stopped';
          else {
            console.error('PDF research failed:', safeError(error));
            await respond('I could not complete the research PDF. Check /status, then try again.').catch(() => undefined);
          }
        } finally {
          if (controller) this.aborts.clear(jid, controller);
          if (pdfPath) await fs.rm(pdfPath, { force: true }).catch(() => undefined);
          this.db.finishForegroundTask(taskId, outcome, outcomeStage(outcome));
          this.db.recordTelemetry(jid, outcome === 'completed', Date.now() - startedAt, model || 'unavailable', 1, Math.ceil(request.length / 4));
          await finishProgress(progress, outcome);
          await onSettled(outcome).catch(() => undefined);
        }
      },
    });
    if (!admission.accepted) this.db.deleteForegroundTask(taskId);
    return { ...admission, taskId };
  }

  private helpText(isAdmin: boolean): string {
    const admin = isAdmin ? '\n\nAdmin\n/add <number> · /remove <number>\n' +
      '/groupid · /addgroup <group-jid> · /removegroup <group-jid>\n/users' : '';
    return `Send any normal message to run the full VPS agent. Long tasks can keep using tools until they finish.\n\n` +
      `Chats & models\n/chat list · /chat new <name> · /chat use <name>\n/models · /switch <number|model-id|auto>\n/fallback on|off\n\n` +
      `Work\n/status · /tasks · /task <id> · /stop [id]\n/steer <update for running task>\n/jobs · /job <id> · /cancel <id>\n/researchpdf <topic>\n\n` +
      `Global memory & time\n/remember <fact> · /memory · /forget <id|all>\n/reminders · /reminder cancel <id>\n/schedule in <2h> <request>\n/schedule every <1d> <request> · /schedules\n\n` +
      `Account\n/usage · /stats · /reset${admin}`;
  }

  private modelsText(conversation: Conversation): string {
    const models = this.proxy.modelList();
    if (models.length === 0) return 'No models are available from Antigravity right now.';
    const active = conversation.model ?? this.proxy.defaultModel();
    return `Models for chat “${conversation.name}”\n` + models.map((model, index) =>
      `${model.id === active ? '→' : ' '} ${index + 1}. ${model.id}`).join('\n') +
      `\n\nUse /switch <number> or /switch auto.`;
  }

  private statsText(jid: string): string {
    const now = Math.floor(Date.now() / 1000);
    const day = this.db.getStats(jid, now - 86_400);
    const week = this.db.getStats(jid, now - 7 * 86_400);
    return `Agent usage\nLast 24h: ${formatStats(day)}\nLast 7d: ${formatStats(week)}`;
  }

  private async stopTask(jid: string, prefix?: string): Promise<string> {
    if (prefix) {
      try {
        const task = this.resolveTask(jid, prefix);
        if (task.status === 'queued' && await this.queue.cancel(task.id, jid)) return `Stopped queued task ${shortId(task.id)}.`;
        if (task.status === 'running' && this.aborts.stopTask(jid, task.id)) return `Stopping task ${shortId(task.id)}…`;
        return `Task ${shortId(task.id)} is already ${task.status}.`;
      } catch (error) {
        return errorMessage(error, 'Task not found.');
      }
    }
    const active = this.aborts.current(jid);
    if (active && this.aborts.stop(jid)) return `Stopping task ${shortId(active.taskId)}…`;
    const queued = await this.queue.cancelLatest(jid);
    return queued ? `Stopped queued task ${shortId(queued)}.` : 'You have no running or queued agent task.';
  }

  private scheduleCommand(jid: string, conversation: Conversation, args: string[]): string {
    const action = args[0]?.toLowerCase();
    if (action === 'in' || action === 'every') {
      const duration = parseDuration(args[1] ?? '');
      const prompt = args.slice(2).join(' ').trim();
      if (!duration || !prompt) return `Usage: /schedule ${action} <10m|2h|1d> <request>`;
      const id = randomUUID();
      const nextRunAt = Math.floor(Date.now() / 1000) + duration;
      this.db.scheduleTask(id, jid, conversation.id, prompt, action, duration, nextRunAt);
      return `${action === 'in' ? 'Scheduled once' : 'Scheduled repeatedly'}: ${shortId(id)}\n` +
        `${formatDue(nextRunAt)} in chat “${conversation.name}”\n${prompt.slice(0, 500)}`;
    }
    if (action === 'pause' || action === 'resume' || action === 'delete') {
      try {
        const task = this.resolveSchedule(jid, args[1] ?? '');
        if (action === 'delete') {
          this.db.deleteScheduledTask(task.id);
          return `Deleted schedule ${shortId(task.id)}.`;
        }
        if (action === 'resume' && task.lastRunStatus === 'running') {
          return `Schedule ${shortId(task.id)} is running now and cannot be resumed again.`;
        }
        if (action === 'resume' && task.scheduleType === 'in' && task.lastRunStatus) {
          return `One-time schedule ${shortId(task.id)} already finished with status “${task.lastRunStatus}”. ` +
            'Create a new /schedule in request to run it again.';
        }
        if (task.paused === (action === 'pause')) {
          return `Schedule ${shortId(task.id)} is already ${task.paused ? 'paused' : 'active'}.`;
        }
        this.db.setTaskPaused(task.id, action === 'pause');
        return `${action === 'pause' ? 'Paused' : 'Resumed'} schedule ${shortId(task.id)}.`;
      } catch (error) {
        return errorMessage(error, 'Schedule not found.');
      }
    }
    return 'Usage:\n/schedule in <2h> <request>\n/schedule every <1d> <request>\n/schedule pause|resume|delete <id>\n/schedules';
  }

  private resolveTask(jid: string, prefix: string): ForegroundTask {
    const normalized = prefix.trim().toLowerCase();
    if (!/^[a-f0-9-]{4,36}$/.test(normalized)) throw new Error('Use at least four characters from the task ID.');
    const matches = this.db.foregroundTasksByPrefix(normalized, jid);
    if (matches.length === 0) throw new Error('Task not found.');
    if (matches.length > 1) throw new Error('Task ID is ambiguous; provide more characters.');
    return matches[0]!;
  }

  private resolveSchedule(jid: string, prefix: string): ScheduledTask {
    const normalized = prefix.trim().toLowerCase();
    if (!/^[a-f0-9-]{4,36}$/.test(normalized)) throw new Error('Use at least four characters from the schedule ID.');
    const matches = this.db.scheduledTasksByPrefix(normalized, jid);
    if (matches.length === 0) throw new Error('Schedule not found.');
    if (matches.length > 1) throw new Error('Schedule ID is ambiguous; provide more characters.');
    return matches[0]!;
  }

  private captureConversation(jid: string, conversationId?: number): Conversation {
    const conversation = conversationId === undefined ? this.db.ensureUser(jid) : this.db.conversationById(conversationId);
    if (conversation.jid !== jid) throw new Error('Conversation does not belong to this user');
    return { ...conversation };
  }

  private selectedModel(conversation: Conversation): string {
    if (!conversation.model) return `${this.proxy.defaultModel() ?? 'not available'} (auto)`;
    if (this.proxy.hasModel(conversation.model)) return conversation.model;
    const fallback = this.proxy.defaultModel();
    return conversation.fallbackEnabled && fallback
      ? `${conversation.model} (unavailable; will use ${fallback})`
      : `${conversation.model} (unavailable; fallback off)`;
  }

  private availableModel(conversation: Conversation): string {
    if (conversation.model && this.proxy.hasModel(conversation.model)) return conversation.model;
    if (conversation.model && !conversation.fallbackEnabled) return '';
    return this.proxy.defaultModel() ?? '';
  }

  private contextWindow(messages: StoredMessage[]): StoredMessage[] {
    const selected: StoredMessage[] = [];
    let characters = 0;
    for (let index = messages.length - 1; index >= 0 && selected.length < this.maxTurns * 2; index -= 1) {
      const message = messages[index];
      if (!message || characters + message.content.length > this.maxChars) break;
      selected.unshift(message);
      characters += message.content.length;
    }
    return selected;
  }

  private workspaceFor(jid: string, conversationName: string): string {
    const user = jid.replace(/\D/g, '') || 'user';
    return path.join(this.agentWorkspace, 'chats', user, conversationName);
  }

  private async compactIfNeeded(conversationId: number, model: string, signal?: AbortSignal): Promise<void> {
    const recent = this.db.recentMessages(conversationId, Math.max(80, this.maxTurns * 4));
    const kept = this.contextWindow(recent);
    const current = this.db.conversationById(conversationId);
    const firstKeptId = kept[0]?.id ?? Number.MAX_SAFE_INTEGER;
    const older = this.db.messagesForCompaction(conversationId, current.summaryThroughId, firstKeptId, 200);
    if (older.length === 0) return;
    try {
      const summary = await this.proxy.summarize(model, current.summary, older, signal);
      this.db.setSummary(conversationId, summary.slice(0, 24_000), older.at(-1)!.id);
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
}

async function finishProgress(progress: TaskProgress | undefined, outcome: TaskOutcome): Promise<void> {
  if (!progress) return;
  if (outcome === 'completed') await progress.complete().catch(() => undefined);
  else if (outcome === 'stopped') await progress.cancel().catch(() => undefined);
  else if (outcome === 'interrupted') await progress.interrupt().catch(() => undefined);
  else await progress.fail().catch(() => undefined);
}

function isServiceInterruption(signal: AbortSignal): boolean {
  return /service.*(?:restart|shutdown)|(?:restart|shutdown).*service/i.test(String(signal.reason ?? ''));
}

function outcomeStage(outcome: TaskOutcome): string {
  if (outcome === 'completed') return 'Completed';
  if (outcome === 'stopped') return 'Stopped by user';
  if (outcome === 'interrupted') return 'Interrupted by service restart';
  return 'Failed';
}

function parseDuration(value: string): number | null {
  const match = value.trim().match(/^(\d+)(s|m|h|d|w)$/i);
  if (!match) return null;
  const amount = Number.parseInt(match[1]!, 10);
  const multiplier = ({ s: 1, m: 60, h: 3_600, d: 86_400, w: 604_800 } as Record<string, number>)[match[2]!.toLowerCase()]!;
  const seconds = amount * multiplier;
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 31_536_000 ? seconds : null;
}

function formatTaskLine(task: ForegroundTask, position: number | null): string {
  const queue = task.status === 'queued' && position ? ` · queue #${position}` : '';
  return `${shortId(task.id)} · ${task.status}${queue} · ${task.stage}`;
}

function formatTaskDetails(task: ForegroundTask, position: number | null): string {
  const elapsed = Math.max(0, (task.completedAt ?? Math.floor(Date.now() / 1000)) - (task.startedAt ?? task.createdAt));
  const idle = Math.max(0, Math.floor(Date.now() / 1000) - task.lastActivityAt);
  return `Task: ${shortId(task.id)}\nStatus: ${task.status}${position ? ` (queue #${position})` : ''}\n` +
    `Stage: ${task.stage}\nKind: ${task.kind}\nElapsed: ${formatDuration(elapsed)}\nLast activity: ${formatDuration(idle)} ago`;
}

function formatJobLine(job: BackgroundJob): string {
  const command = job.command.replace(/\s+/g, ' ').slice(0, 80);
  return `${shortId(job.id)} · ${job.status} · ${command}`;
}

function formatJobDetails(job: BackgroundJob, output: string): string {
  const elapsed = Math.max(0, (job.completedAt ?? Math.floor(Date.now() / 1000)) - job.startedAt);
  const outputText = output.trim() ? `\n\nOutput tail:\n\`\`\`\n${output.slice(-3500)}\n\`\`\`` : '';
  return `Job: ${shortId(job.id)}\nStatus: ${job.status}\nElapsed: ${formatDuration(elapsed)}\n` +
    `Exit code: ${job.exitCode ?? '—'}\nWorkspace: ${job.workspace}\nCommand: ${job.command.slice(0, 1000)}${outputText}`;
}

function formatScheduleLine(task: ScheduledTask): string {
  const state = task.lastRunStatus === 'running'
    ? 'running now'
    : task.scheduleType === 'in' && task.paused && task.lastRunStatus
      ? `finished · ${task.lastRunStatus}`
      : task.paused ? 'paused' : formatDue(task.nextRunAt);
  return `${shortId(task.id)} · ${task.scheduleType} · ${state}\n  ${task.prompt.replace(/\s+/g, ' ').slice(0, 180)}`;
}

function formatStats(stats: { requests: number; success: number; latencyMs: number; tools: number; tokens: number }): string {
  if (stats.requests === 0) return 'no requests';
  const success = Math.round(stats.success / stats.requests * 100);
  return `${stats.requests} requests · ${success}% completed · avg ${formatDuration(Math.round(stats.latencyMs / 1000))} · ${stats.tools} tool calls`;
}

function formatDue(timestamp: number): string {
  const seconds = timestamp - Math.floor(Date.now() / 1000);
  if (seconds <= 0) return 'due now';
  return `in ${formatDuration(seconds)}`;
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60 ? ` ${seconds % 60}s` : ''}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function normalizeGroupJid(value: string): string | null {
  const normalized = value.toLowerCase();
  return /^\d+(?:-\d+)?@g\.us$/.test(normalized) ? normalized : null;
}

function formatAccessEntry(jid: string, state: string): string {
  return jid.endsWith('@g.us') ? `${state} group · ${jid}` : `${state} · +${jid.replace(/\D/g, '')}`;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function safeError(error: unknown): string {
  const value = error instanceof Error ? error.message : 'unknown error';
  return value.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 500);
}

function friendlyRequestFailure(error: unknown): string {
  const message = safeError(error);
  if (/413|too large|context/i.test(message)) return 'The task context became too large to send. I saved its chat history; start a new task or use /reset if you want a clean context.';
  if (/429|quota|rate.?limit/i.test(message)) return 'All available Antigravity routes are busy or quota-limited. Please try again shortly.';
  if (/timeout|timed out/i.test(message)) return 'The AI route timed out, but the bot is still online. Please retry the request.';
  return 'I could not complete that request. Send /status to check the service, then try again.';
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
