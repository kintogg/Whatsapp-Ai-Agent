export type ChatRole = 'user' | 'assistant';

export interface StoredMessage {
  id: number;
  role: ChatRole;
  content: string;
  imagePath: string | null;
}

export interface Conversation {
  id: number;
  jid: string;
  name: string;
  model: string | null;
  fallbackEnabled: boolean;
  summary: string;
  summaryThroughId: number;
}

export interface ProxyModel {
  id: string;
}

export interface ResearchSource {
  title: string;
  url: string;
  excerpt: string;
}

export interface ImageReference {
  path: string;
  mimeType: string;
}

export type BackgroundJobStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface BackgroundJob {
  id: string;
  ownerJid: string;
  conversationId: number;
  command: string;
  workspace: string;
  systemdUnit: string;
  status: BackgroundJobStatus;
  startedAt: number;
  completedAt: number | null;
  exitCode: number | null;
  outputTail: string;
  notifiedAt: number | null;
}


export interface ScheduledTask {
  id: string;
  jid: string;
  conversationId: number;
  prompt: string;
  scheduleType: 'in' | 'every';
  scheduleDuration: number;
  nextRunAt: number;
  paused: boolean;
  lastRunStatus: string | null;
  lastError: string | null;
  createdAt: number;
}

export interface Memory {
  id: number;
  jid: string;
  fact: string;
  createdAt: number;
}

export interface OutgoingMessage {
  id: string;
  jid: string;
  kind: 'text' | 'file';
  text: string;
  filePath: string | null;
  filename: string | null;
  caption: string;
  retries: number;
  nextAttempt: number;
  createdAt: number;
}

export type ForegroundTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';
export type ForegroundTaskKind = 'agent' | 'research' | 'scheduled';

export interface ForegroundTask {
  id: string;
  ownerJid: string;
  conversationId: number;
  kind: ForegroundTaskKind;
  status: ForegroundTaskStatus;
  stage: string;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  lastActivityAt: number;
  progressJid: string | null;
  progressMessageId: string | null;
  sourceMessageId: string | null;
  notifiedAt: number | null;
}

export interface StoredDocument {
  whatsappMessageId: string;
  filename: string;
  mimeType: string;
  content: string;
  createdAt: number;
}
