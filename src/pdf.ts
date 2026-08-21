import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import PDFDocument from 'pdfkit';

export async function renderResearchPdf(markdown: string, outputDir: string): Promise<string> {
  await fsp.mkdir(outputDir, { recursive: true, mode: 0o700 });
  const outputPath = path.join(outputDir, `research-${crypto.randomUUID()}.pdf`);
  const document = new PDFDocument({
    size: 'A4', margin: 52,
    info: { Title: firstHeading(markdown), Creator: 'WhatsApp AI Research Bot' },
  });
  try {
    const fontPath = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
    await fsp.access(fontPath);
    document.registerFont('Body', fontPath).font('Body');
  } catch {
    document.font('Helvetica');
  }
  const stream = fs.createWriteStream(outputPath, { mode: 0o600 });
  const completed = new Promise<void>((resolve, reject) => {
    stream.once('finish', resolve);
    stream.once('error', reject);
    document.once('error', reject);
  });
  document.pipe(stream);
  document.fontSize(10.5).fillColor('#202124');
  let inCode = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.trim().startsWith('```')) { inCode = !inCode; continue; }
    if (!line.trim()) { document.moveDown(0.45); continue; }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1]!.length;
      document.moveDown(level === 1 ? 0.7 : 0.45).fontSize(level === 1 ? 20 : level === 2 ? 15 : 12)
        .fillColor('#17365d').text(stripMarkdown(heading[2]!)).moveDown(0.25).fontSize(10.5).fillColor('#202124');
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.+)$/);
    if (bullet) { document.text(`•  ${stripMarkdown(bullet[1]!)}`, { indent: 12, paragraphGap: 4 }); continue; }
    const numbered = line.match(/^\s*(\d+[.)])\s+(.+)$/);
    if (numbered) { document.text(`${numbered[1]} ${stripMarkdown(numbered[2]!)}`, { indent: 12, paragraphGap: 4 }); continue; }
    const text = stripMarkdown(line.replace(/^>\s?/, ''));
    const url = text.match(/https?:\/\/\S+/)?.[0];
    document.fontSize(inCode ? 9 : 10.5).fillColor(inCode ? '#343a40' : '#202124')
      .text(text, { paragraphGap: 5, lineGap: 1.5, link: url });
  }
  document.end();
  await completed;
  return outputPath;
}

function stripMarkdown(value: string): string {
  return value.replace(/\*\*(.*?)\*\*/g, '$1').replace(/__(.*?)__/g, '$1').replace(/`([^`]+)`/g, '$1')
    .replace(/\[(.*?)\]\((https?:\/\/[^)]+)\)/g, '$1 — $2');
}

function firstHeading(markdown: string): string {
  return stripMarkdown(markdown.match(/^#\s+(.+)$/m)?.[1] ?? 'Research Report');
}
