import Database from 'better-sqlite3';
import type { BackgroundJob, BackgroundJobStatus, Conversation, StoredMessage } from './types.js';

interface StateRow {
  active_conversation_id: number;
  pending_image_path: string | null;
  reset_until: number;
}

export interface DueReminder {
  id: number;
  jid: string;
  message: string;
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
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        UNIQUE(jid, name)
      );
      CREATE TABLE IF NOT EXISTS user_state (
        jid TEXT PRIMARY KEY,
        active_conversation_id INTEGER NOT NULL REFERENCES conversations(id),
        pending_image_path TEXT,
        reset_until INTEGER NOT NULL DEFAULT 0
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
    `);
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
    return this.db.prepare(`
      SELECT c.id, c.jid, c.name, c.model, c.summary, c.summary_through_id AS summaryThroughId
      FROM user_state s JOIN conversations c ON c.id = s.active_conversation_id WHERE s.jid = ?
    `).get(jid) as Conversation | undefined;
  }

  conversationById(id: number): Conversation {
    const row = this.db.prepare(`SELECT id, jid, name, model, summary, summary_through_id AS summaryThroughId
      FROM conversations WHERE id = ?`).get(id) as Conversation | undefined;
    if (!row) {
      throw new Error('Conversation not found');
    }
    return row;
  }

  listConversations(jid: string): Conversation[] {
    return this.db.prepare(`SELECT id, jid, name, model, summary, summary_through_id AS summaryThroughId
      FROM conversations WHERE jid = ? ORDER BY name`).all(jid) as Conversation[];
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

  setModel(conversationId: number, model: string): void {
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
    this.db.prepare('UPDATE user_state SET reset_until = ? WHERE jid = ?').run(Math.floor(Date.now() / 1000) + 60, jid);
  }

  confirmReset(jid: string): boolean {
    const state = this.db.prepare('SELECT reset_until FROM user_state WHERE jid = ?').get(jid) as Pick<StateRow, 'reset_until'> | undefined;
    if (!state || state.reset_until < Math.floor(Date.now() / 1000)) {
      return false;
    }
    const conversation = this.activeConversation(jid)!;
    const transaction = this.db.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conversation.id);
      this.db.prepare("UPDATE conversations SET summary = '', summary_through_id = 0 WHERE id = ?").run(conversation.id);
      this.db.prepare('UPDATE user_state SET reset_until = 0, pending_image_path = NULL WHERE jid = ?').run(jid);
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
    return this.db.prepare(`SELECT id, jid, message FROM reminders
      WHERE delivered_at IS NULL AND due_at <= ? ORDER BY due_at, id LIMIT 100`).all(nowSeconds) as DueReminder[];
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
    return this.listJobs(undefined, 1000).filter((job) => job.status === 'running');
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

  imageForMessage(messageId: string): { path: string; mimeType: string } | undefined {
    return this.db.prepare('SELECT path, mime_type AS mimeType FROM image_messages WHERE whatsapp_message_id = ?').get(messageId) as { path: string; mimeType: string } | undefined;
  }

  purgeExpiredImages(cutoffSeconds: number): string[] {
    const rows = this.db.prepare('SELECT path FROM image_messages WHERE created_at < ?').all(cutoffSeconds) as Array<{ path: string }>;
    this.db.prepare('DELETE FROM image_messages WHERE created_at < ?').run(cutoffSeconds);
    return rows.map((row) => row.path);
  }

  close(): void {
    this.db.close();
  }
}
