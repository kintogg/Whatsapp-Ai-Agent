import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderResearchPdf } from './pdf.js';
import { ProxyClient } from './proxy-client.js';
import { WebResearchService } from './research.js';

const proxy = new ProxyClient(process.env.PROXY_URL || 'http://127.0.0.1:8045/v1', process.env.PROXY_API_KEY || '', 180_000);
await proxy.refreshModels();
const model = proxy.defaultModel();
if (!model) throw new Error('No proxy model available');
const liveAnswer = await proxy.complete(
  model,
  { id: 0, jid: 'smoke', name: 'smoke', model, summary: '', summaryThroughId: 0, fallbackEnabled: true },
  [{ id: 1, role: 'user', content: 'What is the current price of Bitcoin? Search the web and cite the source.', imagePath: null }],
);
const sources = await new WebResearchService(2).research('Ethereum layer 2 rollups official documentation');
const report = await proxy.researchReport(model, 'Ethereum layer 2 rollups', sources);
const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-research-smoke-'));
try {
  const pdfPath = await renderResearchPdf(report, outputDir);
  const data = await fs.readFile(pdfPath);
  if (data.subarray(0, 5).toString() !== '%PDF-') throw new Error('Renderer did not create a PDF');
  process.stdout.write(JSON.stringify({
    model,
    nativeSearchCharacters: liveAnswer.length,
    nativeSearchGrounded: /searched for you|citations|https?:\/\//i.test(liveAnswer),
    sources: sources.length,
    reportCharacters: report.length,
    pdfBytes: data.length,
  }) + '\n');
} finally {
  await fs.rm(outputDir, { recursive: true, force: true });
}
