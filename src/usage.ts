import crypto from 'node:crypto';
import fs from 'node:fs';
import Database from 'better-sqlite3';

interface QuotaModel {
  percentage?: number;
  resetTime?: string;
  display_name?: string;
}

interface QuotaBucket {
  display_name?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

interface QuotaGroup {
  display_name?: string;
  buckets?: QuotaBucket[];
}

interface QuotaData {
  models?: Record<string, QuotaModel>;
  subscription_tier?: string;
  quota_groups?: QuotaGroup[];
}

interface AccountRow {
  quota_json: string | null;
  status: string | null;
}

const ENCRYPTED_PREFIX = 'agm_enc_v1:';

export class AntigravityUsageService {
  constructor(
    private readonly databasePath: string,
    private readonly masterKeyPath: string,
  ) {}

  report(): string {
    try {
      return this.readReport();
    } catch {
      return 'Antigravity usage is unavailable right now. Please open Manager and refresh the account quotas, then try /usage again.';
    }
  }

  private readReport(): string {
    const keyHex = fs.readFileSync(this.masterKeyPath, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/i.test(keyHex)) throw new Error('Unsupported master-key format');
    const key = Buffer.from(keyHex, 'hex');
    const db = new Database(this.databasePath, { readonly: true, fileMustExist: true });
    let rows: AccountRow[];
    try {
      rows = db.prepare(`SELECT quota_json, status FROM accounts ORDER BY created_at, id`).all() as AccountRow[];
    } finally {
      db.close();
    }

    try {
      const sections = rows.map((row, index) => this.accountSection(index + 1, row, key));
      const updatedAt = fs.statSync(this.databasePath).mtime;
      return `*Antigravity Usage*\n${rows.length} account${rows.length === 1 ? '' : 's'} · cached ${formatRelativeTime(updatedAt)}\n\n${sections.join('\n\n')}`;
    } finally {
      key.fill(0);
    }
  }

  private accountSection(number: number, row: AccountRow, key: Buffer): string {
    if (!row.quota_json) return `*Account ${number}*\nNo quota snapshot available.`;
    const quota = JSON.parse(decryptQuota(row.quota_json, key)) as QuotaData;
    const tier = quota.subscription_tier?.trim() || 'Unknown tier';
    const status = row.status && row.status !== 'active' ? ` · ${row.status.replace(/_/g, ' ')}` : '';
    const lines = [`*Account ${number} · ${tier}*${status}`];

    const modelGroups = new Map<string, { names: string[]; percentage: number; reset: string }>();
    const models = Object.entries(quota.models ?? {}).sort((left, right) =>
      modelName(left[0], left[1]).localeCompare(modelName(right[0], right[1])));
    for (const [id, model] of models) {
      if (!Number.isFinite(model.percentage)) continue;
      const label = modelName(id, model);
      const percentage = Math.round(model.percentage!);
      const reset = formatReset(model.resetTime);
      const signature = `${percentage}|${reset}`;
      const existing = modelGroups.get(signature);
      if (existing) existing.names.push(label);
      else modelGroups.set(signature, { names: [label], percentage, reset });
    }
    for (const group of modelGroups.values()) {
      const label = group.names.length <= 2 ? group.names.join(', ') : `${group.names.length} model quotas`;
      lines.push(`• ${label}: *${group.percentage}% remaining*${group.reset}`);
    }

    for (const group of quota.quota_groups ?? []) {
      const groupName = group.display_name?.trim() || 'Detailed quota';
      for (const bucket of group.buckets ?? []) {
        if (!Number.isFinite(bucket.remaining_fraction)) continue;
        const bucketName = bucket.display_name?.trim() || readableWindow(bucket.window);
        lines.push(`• ${groupName} — ${bucketName}: *${Math.round(bucket.remaining_fraction! * 100)}% remaining*${formatReset(bucket.reset_time)}`);
      }
    }

    if (lines.length === 1) lines.push('No quota details available.');
    return lines.join('\n');
  }
}

function decryptQuota(value: string, key: Buffer): string {
  const payload = value.startsWith(ENCRYPTED_PREFIX) ? value.slice(ENCRYPTED_PREFIX.length) : value;
  if (payload.startsWith('{')) return payload;
  const [ivHex, tagHex, ciphertextHex, extra] = payload.split(':');
  if (!ivHex || !tagHex || !ciphertextHex || extra !== undefined) throw new Error('Invalid encrypted quota');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertextHex, 'hex')), decipher.final()]).toString('utf8');
}

function modelName(id: string, model: QuotaModel): string {
  if (model.display_name?.trim()) return model.display_name.trim();
  return id.replace(/^models\//, '').split(/[-_]/).map((part) =>
    /^(ai|gpt)$/i.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
}

function readableWindow(window?: string): string {
  if (!window) return 'Limit';
  return window.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function formatReset(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return ` · resets ${formatDuration(date.getTime() - Date.now())}`;
}

function formatRelativeTime(date: Date): string {
  const elapsed = Date.now() - date.getTime();
  return elapsed <= 30_000 ? 'now' : `${formatDuration(elapsed)} ago`;
}

function formatDuration(milliseconds: number): string {
  if (milliseconds <= 30_000) return 'now';
  const minutes = Math.ceil(milliseconds / 60_000);
  if (minutes < 60) return `in ${minutes}m`.replace(/^in /, '');
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  if (hours < 24) return `${hours}h${remainingMinutes ? ` ${remainingMinutes}m` : ''}`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}
