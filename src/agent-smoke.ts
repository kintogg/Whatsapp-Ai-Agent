import fs from 'node:fs/promises';
import { AgentRuntime } from './agent-runtime.js';
import { ProxyClient } from './proxy-client.js';
import { WebResearchService } from './research.js';

const workspace = '/root/wa-agent';
const marker = `${workspace}/agent-smoke.txt`;
await fs.mkdir(workspace, { recursive: true });
await fs.rm(marker, { force: true });
const proxy = new ProxyClient(process.env.PROXY_URL || 'http://127.0.0.1:8045/v1', process.env.PROXY_API_KEY || '', 180_000);
await proxy.refreshModels();
const model = proxy.defaultModel();
if (!model) throw new Error('No proxy model available');
const runtime = new AgentRuntime(new WebResearchService(2), workspace);
let greetingToolCalls = 0;
await proxy.agentComplete(
  model,
  { id: 0, jid: 'smoke', name: 'smoke', model, summary: '', summaryThroughId: 0, fallbackEnabled: true },
  [
    { id: 1, role: 'user', content: 'Create and send hello.txt.', imagePath: null },
    { id: 2, role: 'user', content: 'What OS is this?', imagePath: null },
    { id: 3, role: 'user', content: 'Hey', imagePath: null },
  ],
  null,
  workspace,
  runtime.toolDefinitions(),
  async () => { greetingToolCalls += 1; return JSON.stringify({ error: 'No tool was expected for a greeting' }); },
);
if (greetingToolCalls !== 0) throw new Error('Agent resumed a stale task for a greeting');
const answer = await proxy.agentComplete(
  model,
  { id: 0, jid: 'smoke', name: 'smoke', model, summary: '', summaryThroughId: 0, fallbackEnabled: true },
  [
    { id: 1, role: 'user', content: 'Research Ethereum layer 2 rollups.', imagePath: null },
    { id: 2, role: 'assistant', content: '# Ethereum Layer 2 Rollups\nAn older completed report.', imagePath: null },
    { id: 3, role: 'user', content: `Use shell_command to write exactly ROOT_AGENT_OK to ${marker}, then read it back with a command and report success. Do not discuss Ethereum.`, imagePath: null },
  ],
  null,
  workspace,
  runtime.toolDefinitions(),
  (name, args) => runtime.execute(name, args, {
    sendFile: async () => undefined,
    scheduleReminder: async () => 1,
    startBackgroundJob: async () => 'smoke-job',
    deferBotRestart: async () => undefined,
  }),
);
try {
  const markerText = await fs.readFile(marker, 'utf8');
  if (markerText.trim() !== 'ROOT_AGENT_OK') throw new Error('Agent did not create the expected marker');
  process.stdout.write(JSON.stringify({ model, greetingToolCalls, marker: markerText.trim(), answerCharacters: answer.length }) + '\n');
} finally {
  await fs.rm(marker, { force: true });
}
