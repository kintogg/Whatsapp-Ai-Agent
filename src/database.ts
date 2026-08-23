import Database from 'better-sqlite3';
import type {
  BackgroundJob, BackgroundJobStatus, Conversation, ForegroundTask, ForegroundTaskKind,
  ForegroundTaskStatus, OutgoingMessage, ScheduledTask, StoredDocument, StoredMessage,
} from './types.js';

interface StateRow {
  active_conversation_id: number;
  pending_image_path: string | null;
  reset_until: number;
  reset_conversation_id: number | null;
}

type ConversationRow = Omit<Conversation, 'fallbackEnabled'> & { fallbackEnabled: number };

export interface DueReminder {
  id: number;
  jid: string;
  message: string;
  dueAt: number;
}

export class BotDatabase {
  private readonly db: Database.Database;

  constructor(filename: string) {
    this.db = new Database(filename);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY,
        jid TEXT NOT NULL,
        name TEXT NOT NULL COLLATE NOCASE,
        model TEXT,
        summary TEXT NOT NULL DEFAULT '',
        summary_through_id INTEGER NOT NULL DEFAULT 0,
        fallback_enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        UNIQUE(jid, name)
      );
      CREATE TABLE IF NOT EXISTS user_state (
        jid TEXT PRIMARY KEY,
        active_conversation_id INTEGER NOT NULL REFERENCES conversations(id),
        pending_image_path TEXT,
        reset_until INTEGER NOT NULL DEFAULT 0,
        reset_conversation_id INTEGER REFERENCES conversations(id)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY,
        conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        image_path TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS messages_conversation_id_idx ON messages(conversation_id, id);
      CREATE TABLE IF NOT EXISTS image_messages (
        whatsapp_message_id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE TABLE IF NOT EXISTS processed_messages (
        whatsapp_message_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY,
        jid TEXT NOT NULL,
        conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        message TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        delivered_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS reminders_due_idx ON reminders(due_at) WHERE delivered_at IS NULL;
      CREATE TABLE IF NOT EXISTS access_overrides (
        jid TEXT PRIMARY KEY,
        allowed INTEGER NOT NULL CHECK(allowed IN (0, 1)),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        owner_jid TEXT NOT NULL,
        conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        command TEXT NOT NULL,
        workspace TEXT NOT NULL,
        systemd_unit TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'cancelled')),
        started_at INTEGER NOT NULL DEFAULT (unixepoch()),
        completed_at INTEGER,
        exit_code INTEGER,
        output_tail TEXT NOT NULL DEFAULT '',
        notified_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS jobs_owner_idx ON jobs(owner_jid, started_at DESC);
      CREATE INDEX IF NOT EXISTS jobs_pending_notification_idx ON jobs(completed_at)
        WHERE status != 'running' AND notified_at IS NULL;
      CREATE TABLE IF NOT EXISTS telemetry (
        id INTEGER PRIMARY KEY,
        jid TEXT NOT NULL,
        success INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        model TEXT NOT NULL,
        tool_calls INTEGER NOT NULL,
        token_estimate INTEGER NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS telemetry_jid_time_idx ON telemetry(jid, created_at);
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        jid TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'text',
        text TEXT NOT NULL,
        file_path TEXT,
        filename TEXT,
        caption TEXT NOT NULL DEFAULT '',
        retries INTEGER NOT NULL DEFAULT 0,
        next_attempt INTEGER NOT NULL DEFAULT (unixepoch()),
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY,
        jid TEXT NOT NULL,
        fact TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS memories_jid_idx ON memories(jid);
      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id TEXT PRIMARY KEY,
        jid TEXT NOT NULL,
        conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        prompt TEXT NOT NULL,
        schedule_type TEXT NOT NULL CHECK(schedule_type IN ('in', 'every')),
        schedule_duration INTEGER NOT NULL,
        next_run_at INTEGER NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0,
        last_run_status TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS scheduled_tasks_next_run_idx ON scheduled_tasks(next_run_at) WHERE paused = 0;
      CREATE TABLE IF NOT EXISTS foreground_tasks (
        id TEXT PRIMARY KEY,
        owner_jid TEXT NOT NULL,
        conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('agent', 'research', 'scheduled')),
        status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed', 'stopped', 'interrupted')),
        stage TEXT NOT NULL DEFAULT 'Queued',
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        started_at INTEGER,
        completed_at INTEGER,
        last_activity_at INTEGER NOT NULL DEFAULT (unixepoch()),
        progress_jid TEXT,
        progress_message_id TEXT,
        source_message_id TEXT,
        notified_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS foreground_tasks_owner_idx ON foreground_tasks(owner_jid, created_at DESC);
      CREATE INDEX IF NOT EXISTS foreground_tasks_open_idx ON foreground_tasks(status, created_at)
        WHERE status IN ('queued', 'running');
      CREATE TABLE IF NOT EXISTS document_messages (
        whatsapp_message_id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);
    this.ensureColumn('conversations', 'fallback_enabled', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('user_state', 'reset_conversation_id', 'INTEGER REFERENCES conversations(id)');
    this.ensureColumn('outbox', 'kind', "TEXT NOT NULL DEFAULT 'text'");
    this.ensureColumn('outbox', 'file_path', 'TEXT');
    this.ensureColumn('outbox', 'filename', 'TEXT');
    this.ensureColumn('outbox', 'caption', "TEXT NOT NULL DEFAULT ''");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((entry) => entry.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  ensureUser(jid: string): Conversation {
    const current = this.activeConversation(jid);
    if (current) {
      return current;
    }
    const transaction = this.db.transaction(() => {
      const result = this.db.prepare('INSERT INTO conversations (jid, name) VALUES (?, ?)').run(jid, 'default');
      this.db.prepare('INSERT INTO user_state (jid, active_conversation_id) VALUES (?, ?)').run(jid, Number(result.lastInsertRowid));
    });
    transaction();
    return this.activeConversation(jid)!;
  }

  activeConversation(jid: string): Conversation | undefined {
    const row = this.db.prepare(`
      SELECT c.id, c.jid, c.name, c.model, c.summary, c.summary_through_id AS summaryThroughId, c.fallback_enabled = 1 AS fallbackEnabled
      FROM user_state s JOIN conversations c ON c.id = s.active_conversation_id WHERE s.jid = ?
    `).get(jid) as ConversationRow | undefined;
    return row ? conversationFromRow(row) : undefined;
  }

  conversationById(id: number): Conversation {
    const row = this.db.prepare(`SELECT id, jid, name, model, summary, summary_through_id AS summaryThroughId,
      fallback_enabled = 1 AS fallbackEnabled
      FROM conversations WHERE id = ?`).get(id) as ConversationRow | undefined;
    if (!row) {
      throw new Error('Conversation not found');
    }
    return conversationFromRow(row);
  }

  listConversations(jid: string): Conversation[] {
    const rows = this.db.prepare(`SELECT id, jid, name, model, summary, summary_through_id AS summaryThroughId,
      fallback_enabled = 1 AS fallbackEnabled
      FROM conversations WHERE jid = ? ORDER BY name`).all(jid) as ConversationRow[];
    return rows.map(conversationFromRow);
  }

  createConversation(jid: string, name: string): Conversation {
    const transaction = this.db.transaction(() => {
      const result = this.db.prepare('INSERT INTO conversations (jid, name) VALUES (?, ?)').run(jid, name);
      this.db.prepare('UPDATE user_state SET active_conversation_id = ?, pending_image_path = NULL WHERE jid = ?')
        .run(Number(result.lastInsertRowid), jid);
    });
    transaction();
    return this.activeConversation(jid)!;
  }

  useConversation(jid: string, name: string): boolean {
    const row = this.db.prepare('SELECT id FROM conversations WHERE jid = ? AND name = ? COLLATE NOCASE').get(jid, name) as { id: number } | undefined;
    if (!row) {
      return false;
    }
    this.db.prepare('UPDATE user_state SET active_conversation_id = ?, pending_image_path = NULL WHERE jid = ?').run(row.id, jid);
    return true;
  }

  useOrCreateConversation(jid: string, name: string): boolean {
    return this.db.transaction(() => {
      const existing = this.db.prepare('SELECT id FROM conversations WHERE jid = ? AND name = ? COLLATE NOCASE')
        .get(jid, name) as { id: number } | undefined;
      const id = existing?.id ?? Number(this.db.prepare('INSERT INTO conversations (jid, name) VALUES (?, ?)').run(jid, name).lastInsertRowid);
      this.db.prepare('UPDATE user_state SET active_conversation_id = ?, pending_image_path = NULL WHERE jid = ?').run(id, jid);
      return !existing;
    })();
  }

  setModel(conversationId: number, model: string | null): void {
    this.db.prepare('UPDATE conversations SET model = ? WHERE id = ?').run(model, conversationId);
  }

  addMessage(conversationId: number, role: 'user' | 'assistant', content: string, imagePath: string | null = null): number {
    const result = this.db.prepare('INSERT INTO messages (conversation_id, role, content, image_path) VALUES (?, ?, ?, ?)')
      .run(conversationId, role, content, imagePath);
    return Number(result.lastInsertRowid);
  }

  messages(conversationId: number): StoredMessage[] {
    return this.db.prepare(`SELECT id, role, content, image_path AS imagePath FROM messages
      WHERE conversation_id = ? ORDER BY id`).all(conversationId) as StoredMessage[];
  }

  recentMessages(conversationId: number, limit = 80): StoredMessage[] {
    const rows = this.db.prepare(`SELECT id, role, content, image_path AS imagePath FROM messages
      WHERE conversation_id = ? ORDER BY id DESC LIMIT ?`).all(conversationId, limit) as StoredMessage[];
    return rows.reverse();
  }

  messagesForCompaction(conversationId: number, afterId: number, beforeId: number, limit = 200): StoredMessage[] {
    return this.db.prepare(`SELECT id, role, content, image_path AS imagePath FROM messages
      WHERE conversation_id = ? AND id > ? AND id < ? ORDER BY id LIMIT ?`)
      .all(conversationId, afterId, beforeId, limit) as StoredMessage[];
  }

  latestImage(conversationId: number): string | null {
    const row = this.db.prepare(`SELECT image_path AS imagePath FROM messages
      WHERE conversation_id = ? AND image_path IS NOT NULL
      ORDER BY id DESC LIMIT 1`).get(conversationId) as { imagePath: string } | undefined;
    return row?.imagePath ?? null;
  }

  setSummary(conversationId: number, summary: string, throughId: number): void {
    this.db.prepare('UPDATE conversations SET summary = ?, summary_through_id = ? WHERE id = ?').run(summary, throughId, conversationId);
  }

  requestReset(jid: string): void {
    const conversation = this.activeConversation(jid);
    if (!conversation) return;
    this.db.prepare('UPDATE user_state SET reset_until = ?, reset_conversation_id = ? WHERE jid = ?')
      .run(Math.floor(Date.now() / 1000) + 60, conversation.id, jid);
  }

  confirmReset(jid: string): boolean {
    const state = this.db.prepare('SELECT reset_until, reset_conversation_id FROM user_state WHERE jid = ?')
      .get(jid) as Pick<StateRow, 'reset_until' | 'reset_conversation_id'> | undefined;
    if (!state?.reset_conversation_id || state.reset_until < Math.floor(Date.now() / 1000)) {
      return false;
    }
    const transaction = this.db.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(state.reset_conversation_id);
      this.db.prepare("UPDATE conversations SET summary = '', summary_through_id = 0 WHERE id = ?").run(state.reset_conversation_id);
      this.db.prepare(`UPDATE user_state SET reset_until = 0, reset_conversation_id = NULL,
        pending_image_path = CASE WHEN active_conversation_id = ? THEN NULL ELSE pending_image_path END
        WHERE jid = ?`).run(state.reset_conversation_id, jid);
    });
    transaction();
    return true;
  }

  setPendingImage(jid: string, imagePath: string | null): void {
    this.db.prepare('UPDATE user_state SET pending_image_path = ? WHERE jid = ?').run(imagePath, jid);
  }

  takePendingImage(jid: string): string | null {
    const row = this.db.prepare('SELECT pending_image_path FROM user_state WHERE jid = ?').get(jid) as Pick<StateRow, 'pending_image_path'> | undefined;
    if (!row?.pending_image_path) {
      return null;
    }
    this.setPendingImage(jid, null);
    return row.pending_image_path;
  }

  rememberImage(messageId: string, imagePath: string, mimeType: string): void {
    this.db.prepare('INSERT OR REPLACE INTO image_messages (whatsapp_message_id, path, mime_type) VALUES (?, ?, ?)')
      .run(messageId, imagePath, mimeType);
  }

  claimWhatsAppMessage(messageId: string): boolean {
    const result = this.db.prepare('INSERT OR IGNORE INTO processed_messages (whatsapp_message_id) VALUES (?)').run(messageId);
    return result.changes === 1;
  }

  purgeProcessedMessages(cutoffSeconds: number): void {
    this.db.prepare('DELETE FROM processed_messages WHERE created_at < ?').run(cutoffSeconds);
  }

  scheduleReminder(jid: string, conversationId: number, message: string, delaySeconds: number): number {
    const dueAt = Math.floor(Date.now() / 1000) + Math.min(31_536_000, Math.max(1, Math.floor(delaySeconds)));
    const result = this.db.prepare(`INSERT INTO reminders (jid, conversation_id, message, due_at)
      VALUES (?, ?, ?, ?)`).run(jid, conversationId, message, dueAt);
    return Number(result.lastInsertRowid);
  }

  dueReminders(nowSeconds = Math.floor(Date.now() / 1000)): DueReminder[] {
    return this.db.prepare(`SELECT id, jid, message, due_at AS dueAt FROM reminders
      WHERE delivered_at IS NULL AND due_at <= ? ORDER BY due_at, id LIMIT 100`).all(nowSeconds) as DueReminder[];
  }

  listReminders(jid: string): DueReminder[] {
    return this.db.prepare(`SELECT id, jid, message, due_at AS dueAt FROM reminders
      WHERE jid = ? AND delivered_at IS NULL ORDER BY due_at, id LIMIT 50`).all(jid) as DueReminder[];
  }

  cancelReminder(id: number, jid: string): boolean {
    return this.db.prepare('DELETE FROM reminders WHERE id = ? AND jid = ? AND delivered_at IS NULL').run(id, jid).changes === 1;
  }

  markReminderDelivered(id: number, deliveredAt = Math.floor(Date.now() / 1000)): void {
    this.db.prepare('UPDATE reminders SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL').run(deliveredAt, id);
  }

  accessOverride(jid: string): boolean | undefined {
    const row = this.db.prepare('SELECT allowed FROM access_overrides WHERE jid = ?').get(jid) as { allowed: number } | undefined;
    return row ? row.allowed === 1 : undefined;
  }

  setAccessOverride(jid: string, allowed: boolean): void {
    this.db.prepare(`INSERT INTO access_overrides (jid, allowed, updated_at) VALUES (?, ?, unixepoch())
      ON CONFLICT(jid) DO UPDATE SET allowed = excluded.allowed, updated_at = excluded.updated_at`).run(jid, allowed ? 1 : 0);
  }

  pauseScheduledTasksForUser(jid: string): number {
    return this.db.prepare(`UPDATE scheduled_tasks SET paused = 1,
      last_run_status = CASE WHEN last_run_status = 'running' THEN 'revoked' ELSE last_run_status END,
      last_error = 'User access was removed' WHERE jid = ? AND paused = 0`).run(jid).changes;
  }

  cancelRemindersForUser(jid: string): number {
    return this.db.prepare('DELETE FROM reminders WHERE jid = ? AND delivered_at IS NULL').run(jid).changes;
  }

  discardOutboxForUser(jid: string): string[] {
    const rows = this.db.prepare(`SELECT file_path AS filePath FROM outbox
      WHERE jid = ? AND kind = 'file' AND file_path IS NOT NULL`).all(jid) as Array<{ filePath: string }>;
    this.db.prepare('DELETE FROM outbox WHERE jid = ?').run(jid);
    return rows.map((row) => row.filePath);
  }

  listAccessOverrides(): Array<{ jid: string; allowed: boolean }> {
    const rows = this.db.prepare('SELECT jid, allowed FROM access_overrides ORDER BY updated_at DESC').all() as Array<{ jid: string; allowed: number }>;
    return rows.map((row) => ({ jid: row.jid, allowed: row.allowed === 1 }));
  }

  createJob(job: Pick<BackgroundJob, 'id' | 'ownerJid' | 'conversationId' | 'command' | 'workspace' | 'systemdUnit'>): void {
    this.db.prepare(`INSERT INTO jobs (id, owner_jid, conversation_id, command, workspace, systemd_unit, status)
      VALUES (?, ?, ?, ?, ?, ?, 'running')`).run(
      job.id, job.ownerJid, job.conversationId, job.command, job.workspace, job.systemdUnit,
    );
  }

  job(id: string): BackgroundJob | undefined {
    return this.db.prepare(`SELECT id, owner_jid AS ownerJid, conversation_id AS conversationId,
      command, workspace, systemd_unit AS systemdUnit, status, started_at AS startedAt,
      completed_at AS completedAt, exit_code AS exitCode, output_tail AS outputTail,
      notified_at AS notifiedAt FROM jobs WHERE id = ?`).get(id) as BackgroundJob | undefined;
  }

  jobsByPrefix(prefix: string): BackgroundJob[] {
    return this.db.prepare(`SELECT id, owner_jid AS ownerJid, conversation_id AS conversationId,
      command, workspace, systemd_unit AS systemdUnit, status, started_at AS startedAt,
      completed_at AS completedAt, exit_code AS exitCode, output_tail AS outputTail,
      notified_at AS notifiedAt FROM jobs WHERE id LIKE ? ORDER BY started_at DESC LIMIT 20`)
      .all(`${prefix}%`) as BackgroundJob[];
  }

  listJobs(ownerJid?: string, limit = 20): BackgroundJob[] {
    const columns = `id, owner_jid AS ownerJid, conversation_id AS conversationId, command, workspace,
      systemd_unit AS systemdUnit, status, started_at AS startedAt, completed_at AS completedAt,
      exit_code AS exitCode, output_tail AS outputTail, notified_at AS notifiedAt`;
    return (ownerJid
      ? this.db.prepare(`SELECT ${columns} FROM jobs WHERE owner_jid = ? ORDER BY started_at DESC LIMIT ?`).all(ownerJid, limit)
      : this.db.prepare(`SELECT ${columns} FROM jobs ORDER BY started_at DESC LIMIT ?`).all(limit)) as BackgroundJob[];
  }

  runningJobs(): BackgroundJob[] {
    const columns = `id, owner_jid AS ownerJid, conversation_id AS conversationId, command, workspace,
      systemd_unit AS systemdUnit, status, started_at AS startedAt, completed_at AS completedAt,
      exit_code AS exitCode, output_tail AS outputTail, notified_at AS notifiedAt`;
    return this.db.prepare(`SELECT ${columns} FROM jobs WHERE status = 'running' ORDER BY started_at`).all() as BackgroundJob[];
  }

  finishJob(id: string, status: Exclude<BackgroundJobStatus, 'running'>, exitCode: number | null, outputTail: string): void {
    this.db.prepare(`UPDATE jobs SET status = ?, completed_at = unixepoch(), exit_code = ?, output_tail = ?
      WHERE id = ? AND status = 'running'`).run(status, exitCode, outputTail.slice(-8000), id);
  }

  pendingJobNotifications(limit = 100): BackgroundJob[] {
    const columns = `id, owner_jid AS ownerJid, conversation_id AS conversationId, command, workspace,
      systemd_unit AS systemdUnit, status, started_at AS startedAt, completed_at AS completedAt,
      exit_code AS exitCode, output_tail AS outputTail, notified_at AS notifiedAt`;
    return this.db.prepare(`SELECT ${columns} FROM jobs WHERE status != 'running' AND notified_at IS NULL
      ORDER BY completed_at, started_at LIMIT ?`).all(limit) as BackgroundJob[];
  }

  markJobNotified(id: string): void {
    this.db.prepare(`UPDATE jobs SET notified_at = unixepoch() WHERE id = ? AND notified_at IS NULL`).run(id);
  }

  createForegroundTask(task: {
    id: string; ownerJid: string; conversationId: number; kind: ForegroundTaskKind;
    sourceMessageId?: string | null;
  }): void {
    this.db.prepare(`INSERT INTO foreground_tasks
      (id, owner_jid, conversation_id, kind, status, stage, source_message_id)
      VALUES (?, ?, ?, ?, 'queued', 'Queued', ?)`).run(
      task.id, task.ownerJid, task.conversationId, task.kind, task.sourceMessageId ?? null,
    );
  }

  startForegroundTask(id: string): boolean {
    return this.db.prepare(`UPDATE foreground_tasks SET status = 'running', stage = 'Starting',
      started_at = unixepoch(), last_activity_at = unixepoch() WHERE id = ? AND status = 'queued'`).run(id).changes === 1;
  }

  updateForegroundTaskStage(id: string, stage: string): void {
    this.db.prepare(`UPDATE foreground_tasks SET stage = ?, last_activity_at = unixepoch()
      WHERE id = ? AND status IN ('queued', 'running')`).run(stage.slice(0, 160), id);
  }

  bindForegroundTaskProgress(id: string, progressJid: string, progressMessageId: string | null): void {
    this.db.prepare(`UPDATE foreground_tasks SET progress_jid = ?,
      progress_message_id = COALESCE(?, progress_message_id) WHERE id = ?`).run(progressJid, progressMessageId, id);
  }

  finishForegroundTask(id: string, status: Extract<ForegroundTaskStatus, 'completed' | 'failed' | 'stopped' | 'interrupted'>, stage: string): boolean {
    return this.db.prepare(`UPDATE foreground_tasks SET status = ?, stage = ?, completed_at = unixepoch(),
      last_activity_at = unixepoch() WHERE id = ? AND status IN ('queued', 'running')`).run(status, stage.slice(0, 160), id).changes === 1;
  }

  deleteForegroundTask(id: string): void {
    this.db.prepare(`DELETE FROM foreground_tasks WHERE id = ? AND status = 'queued'`).run(id);
  }

  foregroundTask(id: string): ForegroundTask | undefined {
    return this.db.prepare(`SELECT ${foregroundTaskColumns()} FROM foreground_tasks WHERE id = ?`).get(id) as ForegroundTask | undefined;
  }

  foregroundTasksByPrefix(prefix: string, ownerJid: string): ForegroundTask[] {
    return this.db.prepare(`SELECT ${foregroundTaskColumns()} FROM foreground_tasks
      WHERE owner_jid = ? AND id LIKE ? ORDER BY created_at DESC LIMIT 20`).all(ownerJid, `${prefix}%`) as ForegroundTask[];
  }

  listForegroundTasks(ownerJid: string, limit = 10): ForegroundTask[] {
    return this.db.prepare(`SELECT ${foregroundTaskColumns()} FROM foreground_tasks
      WHERE owner_jid = ? ORDER BY created_at DESC LIMIT ?`).all(ownerJid, limit) as ForegroundTask[];
  }

  openForegroundTask(ownerJid: string): ForegroundTask | undefined {
    return this.db.prepare(`SELECT ${foregroundTaskColumns()} FROM foreground_tasks
      WHERE owner_jid = ? AND status IN ('running', 'queued')
      ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, created_at LIMIT 1`).get(ownerJid) as ForegroundTask | undefined;
  }

  interruptOpenForegroundTasks(): number {
    return this.db.prepare(`UPDATE foreground_tasks SET status = 'interrupted', stage = 'Interrupted by service restart',
      completed_at = unixepoch(), last_activity_at = unixepoch(), notified_at = NULL
      WHERE status IN ('queued', 'running')`).run().changes;
  }

  pendingInterruptedTaskNotifications(limit = 100): ForegroundTask[] {
    return this.db.prepare(`SELECT ${foregroundTaskColumns()} FROM foreground_tasks
      WHERE status = 'interrupted' AND notified_at IS NULL ORDER BY completed_at LIMIT ?`).all(limit) as ForegroundTask[];
  }

  markForegroundTaskNotified(id: string): void {
    this.db.prepare('UPDATE foreground_tasks SET notified_at = unixepoch() WHERE id = ? AND notified_at IS NULL').run(id);
  }

  imageForMessage(messageId: string): { path: string; mimeType: string } | undefined {
    return this.db.prepare('SELECT path, mime_type AS mimeType FROM image_messages WHERE whatsapp_message_id = ?').get(messageId) as { path: string; mimeType: string } | undefined;
  }

  rememberDocument(document: Omit<StoredDocument, 'createdAt'>): void {
    this.db.prepare(`INSERT OR REPLACE INTO document_messages
      (whatsapp_message_id, filename, mime_type, content) VALUES (?, ?, ?, ?)`).run(
      document.whatsappMessageId, document.filename, document.mimeType, document.content,
    );
  }

  documentForMessage(messageId: string): StoredDocument | undefined {
    return this.db.prepare(`SELECT whatsapp_message_id AS whatsappMessageId, filename, mime_type AS mimeType,
      content, created_at AS createdAt FROM document_messages WHERE whatsapp_message_id = ?`).get(messageId) as StoredDocument | undefined;
  }

  purgeExpiredImages(cutoffSeconds: number): string[] {
    const rows = this.db.prepare('SELECT path FROM image_messages WHERE created_at < ?').all(cutoffSeconds) as Array<{ path: string }>;
    this.db.prepare('DELETE FROM image_messages WHERE created_at < ?').run(cutoffSeconds);
    return rows.map((row) => row.path);
  }

  purgeExpiredDocuments(cutoffSeconds: number): void {
    this.db.prepare('DELETE FROM document_messages WHERE created_at < ?').run(cutoffSeconds);
  }

  scheduleTask(id: string, jid: string, conversationId: number, prompt: string, type: 'in' | 'every', duration: number, nextRunAt: number): void {
    this.db.prepare(`INSERT INTO scheduled_tasks (id, jid, conversation_id, prompt, schedule_type, schedule_duration, next_run_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, jid, conversationId, prompt, type, duration, nextRunAt);
  }

  listScheduledTasks(jid?: string): ScheduledTask[] {
    const columns = `id, jid, conversation_id AS conversationId, prompt, schedule_type AS scheduleType,
      schedule_duration AS scheduleDuration, next_run_at AS nextRunAt, paused, last_run_status AS lastRunStatus,
      last_error AS lastError, created_at AS createdAt`;
    const rows = jid
      ? this.db.prepare(`SELECT ${columns} FROM scheduled_tasks WHERE jid = ? ORDER BY created_at DESC`).all(jid)
      : this.db.prepare(`SELECT ${columns} FROM scheduled_tasks ORDER BY created_at DESC`).all();
    return (rows as any[]).map(r => ({ ...r, paused: r.paused === 1 }));
  }

  getScheduledTask(id: string): ScheduledTask | undefined {
    const columns = `id, jid, conversation_id AS conversationId, prompt, schedule_type AS scheduleType,
      schedule_duration AS scheduleDuration, next_run_at AS nextRunAt, paused, last_run_status AS lastRunStatus,
      last_error AS lastError, created_at AS createdAt`;
    const row = this.db.prepare(`SELECT ${columns} FROM scheduled_tasks WHERE id = ?`).get(id) as any;
    return row ? { ...row, paused: row.paused === 1 } : undefined;
  }

  scheduledTasksByPrefix(prefix: string, jid: string): ScheduledTask[] {
    return this.listScheduledTasks(jid).filter((task) => task.id.startsWith(prefix));
  }

  setTaskPaused(id: string, paused: boolean): void {
    this.db.prepare('UPDATE scheduled_tasks SET paused = ? WHERE id = ?').run(paused ? 1 : 0, id);
  }

  deleteScheduledTask(id: string): void {
    this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
  }

  dueScheduledTasks(nowSeconds = Math.floor(Date.now() / 1000)): ScheduledTask[] {
    const columns = `id, jid, conversation_id AS conversationId, prompt, schedule_type AS scheduleType,
      schedule_duration AS scheduleDuration, next_run_at AS nextRunAt, paused, last_run_status AS lastRunStatus,
      last_error AS lastError, created_at AS createdAt`;
    const rows = this.db.prepare(`SELECT ${columns} FROM scheduled_tasks
      WHERE paused = 0 AND next_run_at <= ? ORDER BY next_run_at LIMIT 50`).all(nowSeconds);
    return (rows as any[]).map(r => ({ ...r, paused: r.paused === 1 }));
  }

  updateScheduledTaskAfterRun(id: string, nextRunAt: number, status: string, error: string | null = null): void {
    this.db.prepare(`UPDATE scheduled_tasks SET next_run_at = ?, last_run_status = ?, last_error = ?
      WHERE id = ?`).run(nextRunAt, status, error, id);
  }

  claimScheduledTask(id: string, expectedRunAt: number, nextRunAt: number, pause: boolean): boolean {
    return this.db.prepare(`UPDATE scheduled_tasks SET next_run_at = ?, paused = ?,
      last_run_status = 'running', last_error = NULL
      WHERE id = ? AND paused = 0 AND next_run_at = ? AND COALESCE(last_run_status, '') != 'running'`)
      .run(nextRunAt, pause ? 1 : 0, id, expectedRunAt).changes === 1;
  }

  recoverRunningScheduledTasks(nowSeconds = Math.floor(Date.now() / 1000)): number {
    return this.db.prepare(`UPDATE scheduled_tasks SET paused = 0, next_run_at = ?,
      last_run_status = 'interrupted', last_error = 'Service restarted during the scheduled run'
      WHERE last_run_status = 'running'`).run(nowSeconds + 60).changes;
  }

  addMemory(jid: string, fact: string): number {
    const result = this.db.prepare('INSERT INTO memories (jid, fact) VALUES (?, ?)').run(jid, fact);
    return Number(result.lastInsertRowid);
  }
  listMemories(jid: string): { id: number, fact: string }[] {
    return this.db.prepare('SELECT id, fact FROM memories WHERE jid = ? ORDER BY id ASC').all(jid) as any[];
  }
  forgetMemory(id: number, jid: string): boolean {
    const result = this.db.prepare('DELETE FROM memories WHERE id = ? AND jid = ?').run(id, jid);
    return result.changes > 0;
  }
  clearMemories(jid: string): void {
    this.db.prepare('DELETE FROM memories WHERE jid = ?').run(jid);
  }

  enqueueOutbox(id: string, jid: string, text: string): void {
    this.db.prepare("INSERT INTO outbox (id, jid, kind, text) VALUES (?, ?, 'text', ?)").run(id, jid, text);
  }

  enqueueFileOutbox(id: string, jid: string, filePath: string, filename: string, caption: string): void {
    this.db.prepare(`INSERT INTO outbox (id, jid, kind, text, file_path, filename, caption)
      VALUES (?, ?, 'file', '', ?, ?, ?)`).run(id, jid, filePath, filename, caption);
  }

  getPendingOutbox(nowSeconds = Math.floor(Date.now() / 1000), limit = 100): OutgoingMessage[] {
    return this.db.prepare(`SELECT o.id, o.jid, o.kind, o.text, o.file_path AS filePath,
      o.filename, o.caption, o.retries, o.next_attempt AS nextAttempt, o.created_at AS createdAt
      FROM outbox o
      WHERE o.next_attempt <= ?
        AND NOT EXISTS (SELECT 1 FROM outbox earlier WHERE earlier.jid = o.jid AND earlier.rowid < o.rowid)
      ORDER BY o.rowid ASC LIMIT ?`).all(nowSeconds, limit) as OutgoingMessage[];
  }
  markOutboxDelivered(id: string): void {
    this.db.prepare('DELETE FROM outbox WHERE id = ?').run(id);
  }
  retryOutbox(id: string, retries: number, nextAttempt: number): void {
    this.db.prepare('UPDATE outbox SET retries = ?, next_attempt = ? WHERE id = ?').run(retries, nextAttempt, id);
  }

  setFallbackEnabled(conversationId: number, enabled: boolean): void {
    this.db.prepare('UPDATE conversations SET fallback_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, conversationId);
  }

  recordTelemetry(jid: string, success: boolean, latencyMs: number, model: string, toolCalls: number, tokens: number): void {
    this.db.prepare('INSERT INTO telemetry (jid, success, latency_ms, model, tool_calls, token_estimate) VALUES (?, ?, ?, ?, ?, ?)')
      .run(jid, success ? 1 : 0, latencyMs, model, toolCalls, tokens);
  }

  getStats(jid: string, sinceSeconds: number): { requests: number, success: number, latencyMs: number, tools: number, tokens: number } {
    const row = this.db.prepare(`
      SELECT COUNT(*) as requests, SUM(success) as success, AVG(latency_ms) as latencyMs, SUM(tool_calls) as tools, SUM(token_estimate) as tokens
      FROM telemetry WHERE jid = ? AND created_at >= ?
    `).get(jid, sinceSeconds) as any;
    return {
      requests: row.requests || 0,
      success: row.success || 0,
      latencyMs: row.latencyMs || 0,
      tools: row.tools || 0,
      tokens: row.tokens || 0
    };
  }

  purgeTelemetry(cutoffSeconds: number): void {
    this.db.prepare('DELETE FROM telemetry WHERE created_at < ?').run(cutoffSeconds);
  }

  close(): void {
    this.db.close();
  }
}

function foregroundTaskColumns(): string {
  return `id, owner_jid AS ownerJid, conversation_id AS conversationId, kind, status, stage,
    created_at AS createdAt, started_at AS startedAt, completed_at AS completedAt,
    last_activity_at AS lastActivityAt, progress_jid AS progressJid,
    progress_message_id AS progressMessageId, source_message_id AS sourceMessageId,
    notified_at AS notifiedAt`;
}

function conversationFromRow(row: ConversationRow): Conversation {
  return { ...row, fallbackEnabled: row.fallbackEnabled === 1 };
}
