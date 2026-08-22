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
}

interface UsageAggregate {
  name: string;
  percentages: number[];
  resetTimes: string[];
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
      rows = db.prepare(`SELECT quota_json FROM accounts ORDER BY created_at, id`).all() as AccountRow[];
    } finally {
      db.close();
    }

    try {
      const quotas = rows
        .filter((row): row is { quota_json: string } => Boolean(row.quota_json))
        .map((row) => JSON.parse(decryptQuota(row.quota_json, key)) as QuotaData);
      const updatedAt = fs.statSync(this.databasePath).mtime;
      return `*Antigravity Usage*\n${rows.length} account${rows.length === 1 ? '' : 's'} · cached ${formatRelativeTime(updatedAt)}\n\n${this.aggregateReport(quotas, rows.length)}`;
    } finally {
      key.fill(0);
    }
  }

  private aggregateReport(quotas: QuotaData[], accountCount: number): string {
    const models = new Map<string, UsageAggregate>();
    const buckets = new Map<string, UsageAggregate>();

    for (const quota of quotas) {
      for (const [id, model] of Object.entries(quota.models ?? {})) {
        if (!Number.isFinite(model.percentage)) continue;
        addAggregate(models, id, modelName(id, model), model.percentage!, model.resetTime);
      }
      for (const group of quota.quota_groups ?? []) {
        const groupName = group.display_name?.trim() || 'Detailed quota';
        for (const bucket of group.buckets ?? []) {
          if (!Number.isFinite(bucket.remaining_fraction)) continue;
          const bucketName = bucket.display_name?.trim() || readableWindow(bucket.window);
          const name = `${groupName} — ${bucketName}`;
          addAggregate(buckets, name, name, bucket.remaining_fraction! * 100, bucket.reset_time);
        }
      }
    }

    const modelLines = [...models.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((item) => aggregateLine(item, accountCount));
    const bucketLines = [...buckets.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((item) => aggregateLine(item, accountCount));
    const sections: string[] = [];
    sections.push(modelLines.length ? `*Model averages across ${accountCount} accounts*\n${modelLines.join('\n')}` : '*Model averages*\nNo model quotas available.');
    if (bucketLines.length) sections.push(`*Detailed quota averages*\n${bucketLines.join('\n')}`);
    return sections.join('\n\n');
  }
}

function addAggregate(target: Map<string, UsageAggregate>, key: string, name: string, percentage: number, resetTime?: string): void {
  const item = target.get(key) ?? { name, percentages: [], resetTimes: [] };
  item.percentages.push(percentage);
  if (resetTime) item.resetTimes.push(resetTime);
  target.set(key, item);
}

function aggregateLine(item: UsageAggregate, accountCount: number): string {
  const average = Math.round(item.percentages.reduce((sum, value) => sum + value, 0) / item.percentages.length);
  const coverage = item.percentages.length === accountCount ? '' : ` · ${item.percentages.length}/${accountCount} accounts`;
  return `• ${item.name}: *${average}% avg remaining*${coverage}${formatNextReset(item.resetTimes)}`;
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

function formatNextReset(values: string[]): string {
  const timestamps = values.map((value) => new Date(value).getTime()).filter(Number.isFinite);
  if (!timestamps.length) return '';
  return ` · next reset ${formatDuration(Math.min(...timestamps) - Date.now())}`;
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
