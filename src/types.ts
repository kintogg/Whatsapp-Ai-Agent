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
