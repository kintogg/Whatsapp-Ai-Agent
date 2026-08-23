import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;
export const MAX_DOCUMENT_TEXT_CHARACTERS = 30_000;

export type DocumentKind = 'pdf' | 'text' | 'markdown' | 'json' | 'csv' | 'docx';
export type DocumentErrorCode = 'unsupported' | 'too_large' | 'encrypted' | 'empty' | 'extraction_failed';

export class DocumentExtractionError extends Error {
  constructor(
    public readonly code: DocumentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DocumentExtractionError';
  }
}

export interface ExtractedDocument {
  kind: DocumentKind;
  text: string;
  truncated: boolean;
  inputBytes: number;
}

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
}

interface ProcessOptions {
  maxStdoutBytes: number;
  maxStderrBytes: number;
  timeoutMs: number;
}

export type DocumentProcessRunner = (
  command: string,
  args: string[],
  options: ProcessOptions,
) => Promise<ProcessResult>;

export interface ExtractDocumentOptions {
  stream: Readable;
  mimeType?: string | null;
  filename?: string | null;
  tempRoot?: string;
  maxInputBytes?: number;
  maxTextCharacters?: number;
  processRunner?: DocumentProcessRunner;
}

const MIME_KINDS = new Map<string, DocumentKind>([
  ['application/pdf', 'pdf'],
  ['text/plain', 'text'],
  ['text/markdown', 'markdown'],
  ['text/x-markdown', 'markdown'],
  ['application/json', 'json'],
  ['text/json', 'json'],
  ['text/csv', 'csv'],
  ['application/csv', 'csv'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
]);

const EXTENSION_KINDS = new Map<string, DocumentKind>([
  ['.pdf', 'pdf'],
  ['.txt', 'text'],
  ['.md', 'markdown'],
  ['.markdown', 'markdown'],
  ['.json', 'json'],
  ['.csv', 'csv'],
  ['.docx', 'docx'],
]);

const KIND_EXTENSIONS: Record<DocumentKind, string> = {
  pdf: '.pdf',
  text: '.txt',
  markdown: '.md',
  json: '.json',
  csv: '.csv',
  docx: '.docx',
};

export async function extractDocument(options: ExtractDocumentOptions): Promise<ExtractedDocument> {
  const kind = identifyDocumentKind(options.mimeType, options.filename);
  const maxInputBytes = Math.min(MAX_DOCUMENT_BYTES, positiveInteger(options.maxInputBytes, MAX_DOCUMENT_BYTES));
  const maxTextCharacters = Math.min(
    MAX_DOCUMENT_TEXT_CHARACTERS,
    positiveInteger(options.maxTextCharacters, MAX_DOCUMENT_TEXT_CHARACTERS),
  );
  const tempRoot = options.tempRoot ?? os.tmpdir();
  await fsp.mkdir(tempRoot, { recursive: true, mode: 0o700 });
  const directory = await fsp.mkdtemp(path.join(tempRoot, 'wa-document-'));
  const inputPath = path.join(directory, `input${KIND_EXTENSIONS[kind]}`);

  try {
    const inputBytes = await saveBoundedStream(options.stream, inputPath, maxInputBytes);
    if (inputBytes === 0) {
      throw new DocumentExtractionError('empty', 'The document is empty.');
    }

    const runner = options.processRunner ?? runProcess;
    const extracted = await extractByKind(kind, inputPath, maxTextCharacters, runner);
    const normalized = normalizeExtractedText(extracted.text, kind);
    if (!normalized) {
      throw new DocumentExtractionError('empty', 'The document contains no readable text.');
    }
    const truncated = extracted.truncated || normalized.length > maxTextCharacters;
    return {
      kind,
      text: normalized.slice(0, maxTextCharacters),
      truncated,
      inputBytes,
    };
  } finally {
    await fsp.rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function identifyDocumentKind(mimeType?: string | null, filename?: string | null): DocumentKind {
  const normalizedMime = mimeType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const fromMime = MIME_KINDS.get(normalizedMime);
  if (fromMime) return fromMime;

  const extension = filename ? path.extname(filename).toLowerCase() : '';
  const fromExtension = EXTENSION_KINDS.get(extension);
  if (fromExtension && (!normalizedMime || normalizedMime === 'application/octet-stream')) return fromExtension;

  throw new DocumentExtractionError(
    'unsupported',
    'Unsupported document format. Send a PDF, TXT, Markdown, JSON, CSV, or DOCX file.',
  );
}

async function saveBoundedStream(stream: Readable, filename: string, maxBytes: number): Promise<number> {
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer | string, encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        callback(new DocumentExtractionError('too_large', `Document exceeds the ${formatMegabytes(maxBytes)}MB input limit.`));
        return;
      }
      callback(null, buffer);
    },
  });
  await pipeline(stream, limiter, fs.createWriteStream(filename, { mode: 0o600 }));
  return bytes;
}

async function extractByKind(
  kind: DocumentKind,
  filename: string,
  maxCharacters: number,
  runner: DocumentProcessRunner,
): Promise<{ text: string; truncated: boolean }> {
  if (kind === 'pdf') return extractPdf(filename, maxCharacters, runner);
  if (kind === 'docx') return extractDocx(filename, maxCharacters, runner);
  return readTextPrefix(filename, maxCharacters);
}

async function extractPdf(
  filename: string,
  maxCharacters: number,
  runner: DocumentProcessRunner,
): Promise<{ text: string; truncated: boolean }> {
  const signature = await readPrefix(filename, 5);
  if (signature.toString('ascii') !== '%PDF-') {
    throw new DocumentExtractionError('unsupported', 'The uploaded file is not a valid PDF.');
  }

  let result: ProcessResult;
  try {
    result = await runner('pdftotext', ['-q', '-enc', 'UTF-8', filename, '-'], {
      maxStdoutBytes: Math.max(64_000, maxCharacters * 4),
      maxStderrBytes: 8_000,
      timeoutMs: 120_000,
    });
  } catch (error) {
    throw commandFailure('PDF extraction is unavailable because pdftotext could not be started.', error);
  }
  if (result.code !== 0) {
    if (/password|encrypted|decrypt|permission/i.test(result.stderr)) {
      throw new DocumentExtractionError('encrypted', 'This PDF is password-protected or encrypted.');
    }
    throw new DocumentExtractionError('extraction_failed', 'The PDF could not be read. It may be damaged or image-only.');
  }
  return { text: result.stdout, truncated: result.outputTruncated };
}

async function extractDocx(
  filename: string,
  maxCharacters: number,
  runner: DocumentProcessRunner,
): Promise<{ text: string; truncated: boolean }> {
  const signature = await readPrefix(filename, 4);
  if (signature.equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) {
    throw new DocumentExtractionError('encrypted', 'This DOCX file is password-protected or encrypted.');
  }
  if (signature[0] !== 0x50 || signature[1] !== 0x4b) {
    throw new DocumentExtractionError('unsupported', 'The uploaded file is not a valid DOCX document.');
  }

  let result: ProcessResult;
  try {
    result = await runner('unzip', ['-p', filename, 'word/document.xml'], {
      maxStdoutBytes: Math.min(2_000_000, Math.max(256_000, maxCharacters * 24)),
      maxStderrBytes: 8_000,
      timeoutMs: 60_000,
    });
  } catch (error) {
    throw commandFailure('DOCX extraction is unavailable because unzip could not be started.', error);
  }
  if (result.code !== 0) {
    if (/password|encrypted|incorrect password/i.test(result.stderr)) {
      throw new DocumentExtractionError('encrypted', 'This DOCX file is password-protected or encrypted.');
    }
    throw new DocumentExtractionError('extraction_failed', 'The DOCX file could not be read. It may be damaged or unsupported.');
  }
  return { text: docxXmlToText(result.stdout), truncated: result.outputTruncated };
}

async function readTextPrefix(filename: string, maxCharacters: number): Promise<{ text: string; truncated: boolean }> {
  const stat = await fsp.stat(filename);
  const maxBytes = Math.max(64_000, maxCharacters * 4);
  const bytesToRead = Math.min(stat.size, maxBytes);
  const buffer = Buffer.alloc(bytesToRead);
  const handle = await fsp.open(filename, 'r');
  try {
    if (bytesToRead > 0) await handle.read(buffer, 0, bytesToRead, 0);
  } finally {
    await handle.close();
  }

  if (buffer.includes(0)) {
    throw new DocumentExtractionError('unsupported', 'The uploaded file appears to be binary, not readable text.');
  }
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  if (looksBinary(text)) {
    throw new DocumentExtractionError('unsupported', 'The uploaded file appears to be binary, not readable text.');
  }
  return { text, truncated: stat.size > bytesToRead || text.length > maxCharacters };
}

function docxXmlToText(xml: string): string {
  return decodeXmlEntities(xml
    .replace(/<w:tab\b[^>]*\/?\s*>/gi, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/?\s*>/gi, '\n')
    .replace(/<\/w:(?:p|tr)>/gi, '\n')
    .replace(/<\/w:tc>/gi, '\t')
    .replace(/<[^>]+>/g, ''));
}

function decodeXmlEntities(value: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return value.replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi, (entity, decimal, hexadecimal, name) => {
    if (decimal) return safeCodePoint(Number.parseInt(decimal, 10), entity);
    if (hexadecimal) return safeCodePoint(Number.parseInt(hexadecimal, 16), entity);
    return named[String(name).toLowerCase()] ?? entity;
  });
}

function safeCodePoint(value: number, fallback: string): string {
  try {
    return Number.isInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : fallback;
  } catch {
    return fallback;
  }
}

function normalizeExtractedText(value: string, kind: DocumentKind): string {
  const normalized = value.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  if (kind !== 'docx') return normalized.trim();
  return normalized
    .replace(/\t/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function looksBinary(value: string): boolean {
  if (!value) return false;
  let suspicious = 0;
  for (const character of value.slice(0, 8_000)) {
    const code = character.charCodeAt(0);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 12 && code !== 13) || code === 0xfffd) suspicious += 1;
  }
  return suspicious > Math.max(8, Math.floor(Math.min(value.length, 8_000) * 0.02));
}

async function readPrefix(filename: string, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const handle = await fsp.open(filename, 'r');
  try {
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function runProcess(command: string, args: string[], options: ProcessOptions): Promise<ProcessResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout: Buffer = Buffer.alloc(0);
    let stderr: Buffer = Buffer.alloc(0);
    let outputTruncated = false;
    const append = (current: Buffer, chunk: Buffer, limit: number, markTruncated: boolean): Buffer => {
      if (current.length >= limit) {
        if (markTruncated) outputTruncated = true;
        return current;
      }
      if (current.length + chunk.length > limit && markTruncated) outputTruncated = true;
      return Buffer.concat([current, chunk.subarray(0, Math.max(0, limit - current.length))]);
    };
    child.stdout.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk, options.maxStdoutBytes, true); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk, options.maxStderrBytes, false); });
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs);
    timer.unref();
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (signal === 'SIGKILL') {
        reject(new DocumentExtractionError('extraction_failed', 'Document extraction timed out.'));
        return;
      }
      resolve({ code, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), outputTruncated });
    });
  });
}

function commandFailure(message: string, error: unknown): DocumentExtractionError {
  if (error instanceof DocumentExtractionError) return error;
  return new DocumentExtractionError('extraction_failed', message);
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value ?? 0) > 0 ? Math.floor(value!) : fallback;
}

function formatMegabytes(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  return Number.isInteger(megabytes) ? String(megabytes) : megabytes.toFixed(1);
}
