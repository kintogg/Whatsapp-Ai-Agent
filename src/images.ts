import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';

export async function saveImageStream(stream: NodeJS.ReadableStream, imageDir: string, maxBytes: number): Promise<string> {
  await fsp.mkdir(imageDir, { recursive: true, mode: 0o700 });
  const id = crypto.randomUUID();
  const originalPath = path.join(imageDir, `${id}.original`);
  const outputPath = path.join(imageDir, `${id}.jpg`);
  let bytes = 0;
  stream.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > maxBytes && 'destroy' in stream) {
      (stream as NodeJS.ReadableStream & { destroy(error: Error): void }).destroy(new Error('Image exceeds size limit'));
    }
  });
  try {
    await pipeline(stream, fs.createWriteStream(originalPath, { mode: 0o600 }));
    await sharp(originalPath, { limitInputPixels: 40_000_000 })
      .rotate()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80, mozjpeg: true })
      .toFile(outputPath);
    const stat = await fsp.stat(outputPath);
    if (stat.size > 2 * 1024 * 1024) {
      await sharp(outputPath).jpeg({ quality: 65, mozjpeg: true }).toFile(`${outputPath}.small`);
      await fsp.rename(`${outputPath}.small`, outputPath);
    }
    return outputPath;
  } finally {
    await fsp.rm(originalPath, { force: true });
  }
}
