import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { AntigravityUsageService } from './usage.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('AntigravityUsageService', () => {
  it('decrypts cached quotas while hiding account identity and credentials', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-'));
    temporaryDirectories.push(directory);
    const databasePath = path.join(directory, 'cloud_accounts.db');
    const keyPath = path.join(directory, '.mk');
    const key = crypto.randomBytes(32);
    fs.writeFileSync(keyPath, key.toString('hex'));
    const quota = JSON.stringify({
      subscription_tier: 'PRO',
      models: { 'gemini-3.1-pro': { percentage: 98, resetTime: new Date(Date.now() + 3_600_000).toISOString(), display_name: 'Gemini 3.1 Pro' } },
      quota_groups: [{ display_name: 'Gemini Models', buckets: [{ display_name: 'Weekly limit', remaining_fraction: 0.95, reset_time: new Date(Date.now() + 86_400_000).toISOString() }] }],
    });
    const db = new Database(databasePath);
    db.exec('CREATE TABLE accounts (id TEXT, email TEXT, token_json TEXT, quota_json TEXT, status TEXT, created_at INTEGER)');
    db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?)').run(
      'private-account-id', 'private@example.com', 'secret-token', encrypt(quota, key), 'active', 1,
    );
    db.close();

    const report = new AntigravityUsageService(databasePath, keyPath).report();
    expect(report).toContain('Account 1 · PRO');
    expect(report).toContain('Gemini 3.1 Pro: *98% remaining*');
    expect(report).toContain('Weekly limit: *95% remaining*');
    expect(report).not.toContain('private@example.com');
    expect(report).not.toContain('private-account-id');
    expect(report).not.toContain('secret-token');
  });
});

function encrypt(value: string, key: Buffer): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `agm_enc_v1:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`;
}
