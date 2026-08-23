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
