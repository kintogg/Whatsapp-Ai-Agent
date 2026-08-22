import path from 'node:path';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function intValue(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

const dataDir = process.env.DATA_DIR?.trim() || '/var/lib/wa-ai-bot';
const allowedJids = new Set(required('ALLOWED_JIDS').split(',').map((value) => value.trim()).filter(Boolean).map(normalizeJid));
const firstAllowedJid = allowedJids.values().next().value as string | undefined;

export const config = {
  proxyUrl: (process.env.PROXY_URL?.trim() || 'http://127.0.0.1:8045/v1').replace(/\/$/, ''),
  proxyApiKey: process.env.PROXY_API_KEY?.trim() || '',
  allowedJids,
  adminJid: normalizeJid(process.env.ADMIN_JID?.trim() || firstAllowedJid || required('ADMIN_JID')),
  dataDir,
  authDir: path.join(dataDir, 'auth'),
  imageDir: path.join(dataDir, 'images'),
  pdfDir: path.join(dataDir, 'pdf-exports'),
  agentWorkspace: process.env.AGENT_WORKSPACE?.trim() || '/root/wa-agent',
  antigravityDatabasePath: process.env.ANTIGRAVITY_DB_PATH?.trim() || '/var/lib/antigravity/.antigravity-agent/cloud_accounts.db',
  antigravityMasterKeyPath: process.env.ANTIGRAVITY_MASTER_KEY_PATH?.trim() || '/var/lib/antigravity/.config/Antigravity Manager/.mk',
  databasePath: path.join(dataDir, 'bot.sqlite3'),
  maxQueue: intValue('MAX_QUEUE', 10),
  maxTurns: intValue('MAX_TURNS', 20),
  maxContextChars: intValue('MAX_CONTEXT_CHARS', 60_000),
  requestTimeoutMs: intValue('REQUEST_TIMEOUT_MS', 180_000),
  maxImageBytes: intValue('MAX_IMAGE_BYTES', 10 * 1024 * 1024),
  imageRetentionHours: intValue('IMAGE_RETENTION_HOURS', 24),
};

export function normalizeJid(value: string): string {
  if (value.includes('@')) {
    return value;
  }
  return `${value.replace(/\D/g, '')}@s.whatsapp.net`;
}
