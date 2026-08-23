import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DocumentExtractionError,
  extractDocument,
  identifyDocumentKind,
  type DocumentProcessRunner,
} from './documents.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

async function tempRoot(): Promise<string> {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'wa-document-test-'));
  temporaryDirectories.push(directory);
  return directory;
}

function runner(result: Partial<Awaited<ReturnType<DocumentProcessRunner>>>): DocumentProcessRunner {
  return vi.fn(async () => ({
    code: 0,
    stdout: '',
    stderr: '',
    outputTruncated: false,
    ...result,
  }));
}

describe('document type identification', () => {
  it('supports the bounded document formats and generic MIME extension fallback', () => {
    expect(identifyDocumentKind('application/pdf', 'wrong.txt')).toBe('pdf');
    expect(identifyDocumentKind('text/plain', 'note.txt')).toBe('text');
    expect(identifyDocumentKind('application/octet-stream', 'report.docx')).toBe('docx');
    expect(identifyDocumentKind(null, 'data.csv')).toBe('csv');
  });

  it('rejects unsupported formats with a clear typed error', () => {
    expect(() => identifyDocumentKind('application/zip', 'archive.zip')).toThrowError(
      expect.objectContaining({ code: 'unsupported' }),
    );
  });
});

describe('streamed document extraction', () => {
  it.each([
    ['text/plain', 'note.txt', 'hello\nworld', 'text'],
    ['text/markdown', 'note.md', '# Heading', 'markdown'],
    ['application/json', 'data.json', '{"ok":true}', 'json'],
    ['text/csv', 'data.csv', 'a,b\n1,2', 'csv'],
  ] as const)('extracts %s directly without a subprocess', async (mimeType, filename, content, kind) => {
    const processRunner = vi.fn<DocumentProcessRunner>();
    const result = await extractDocument({
      stream: Readable.from([content]),
      mimeType,
      filename,
      tempRoot: await tempRoot(),
      processRunner,
    });
    expect(result).toMatchObject({ kind, text: content, truncated: false, inputBytes: Buffer.byteLength(content) });
    expect(processRunner).not.toHaveBeenCalled();
  });

  it('uses argument-safe pdftotext extraction and recognizes encrypted PDFs', async () => {
    const processRunner = runner({ stdout: 'First page\nSecond page' });
    const result = await extractDocument({
      stream: Readable.from([Buffer.from('%PDF-1.7\nmock')]),
      mimeType: 'application/pdf',
      tempRoot: await tempRoot(),
      processRunner,
    });
    expect(result.text).toBe('First page\nSecond page');
    expect(processRunner).toHaveBeenCalledWith(
      'pdftotext',
      expect.arrayContaining(['-q', '-enc', 'UTF-8', '-']),
      expect.objectContaining({ timeoutMs: 120_000 }),
    );

    const encryptedRunner = runner({ code: 1, stderr: 'Command Line Error: Incorrect password' });
    await expect(extractDocument({
      stream: Readable.from([Buffer.from('%PDF-1.7\nmock')]),
      mimeType: 'application/pdf',
      tempRoot: await tempRoot(),
      processRunner: encryptedRunner,
    })).rejects.toMatchObject({ code: 'encrypted' });
  });

  it('extracts DOCX XML with paragraphs, tabs, breaks, and decoded entities', async () => {
    const xml = '<?xml version="1.0"?><w:document><w:body>' +
      '<w:p><w:r><w:t>Hello &amp; goodbye</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>Value&#58;</w:t><w:tab/><w:t>42</w:t><w:br/><w:t>&lt;done&gt;</w:t></w:r></w:p>' +
      '</w:body></w:document>';
    const processRunner = runner({ stdout: xml });
    const result = await extractDocument({
      stream: Readable.from([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00])]),
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      tempRoot: await tempRoot(),
      processRunner,
    });
    expect(result.text).toBe('Hello & goodbye\nValue: 42\n<done>');
    expect(processRunner).toHaveBeenCalledWith(
      'unzip',
      expect.arrayContaining(['-p', 'word/document.xml']),
      expect.objectContaining({ timeoutMs: 60_000 }),
    );
  });

  it('enforces the input cap while streaming and removes every partial temporary file', async () => {
    const root = await tempRoot();
    await expect(extractDocument({
      stream: Readable.from([Buffer.alloc(8), Buffer.alloc(8)]),
      mimeType: 'text/plain',
      tempRoot: root,
      maxInputBytes: 10,
    })).rejects.toMatchObject({ code: 'too_large' });
    expect(await fsp.readdir(root)).toEqual([]);
  });

  it('cleans up after a source stream failure', async () => {
    const root = await tempRoot();
    const source = new Readable({
      read() {
        this.push('partial');
        this.destroy(new Error('connection lost'));
      },
    });
    await expect(extractDocument({
      stream: source,
      mimeType: 'text/plain',
      tempRoot: root,
    })).rejects.toThrow('connection lost');
    expect(await fsp.readdir(root)).toEqual([]);
  });

  it('bounds extracted output and rejects empty or binary text', async () => {
    const long = 'x'.repeat(40_000);
    const bounded = await extractDocument({
      stream: Readable.from([long]),
      mimeType: 'text/plain',
      tempRoot: await tempRoot(),
      maxTextCharacters: 30_000,
    });
    expect(bounded.text).toHaveLength(30_000);
    expect(bounded.truncated).toBe(true);

    await expect(extractDocument({
      stream: Readable.from(['   \n\t']),
      mimeType: 'text/plain',
      tempRoot: await tempRoot(),
    })).rejects.toMatchObject({ code: 'empty' });

    await expect(extractDocument({
      stream: Readable.from([Buffer.from([0, 1, 2, 3])]),
      mimeType: 'text/plain',
      tempRoot: await tempRoot(),
    })).rejects.toMatchObject({ code: 'unsupported' });
  });

  it('rejects spoofed PDF and DOCX signatures before invoking tools', async () => {
    const processRunner = vi.fn<DocumentProcessRunner>();
    await expect(extractDocument({
      stream: Readable.from(['not a PDF']),
      mimeType: 'application/pdf',
      tempRoot: await tempRoot(),
      processRunner,
    })).rejects.toMatchObject({ code: 'unsupported' });
    await expect(extractDocument({
      stream: Readable.from(['not a zip']),
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      tempRoot: await tempRoot(),
      processRunner,
    })).rejects.toMatchObject({ code: 'unsupported' });
    await expect(extractDocument({
      stream: Readable.from([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00])]),
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      tempRoot: await tempRoot(),
      processRunner,
    })).rejects.toMatchObject({ code: 'encrypted' });
    expect(processRunner).not.toHaveBeenCalled();
  });
});
