import { describe, expect, it, vi } from 'vitest';
import { adaptAgentTools, assistantText, compactAgentContext, createAntigravityModel, stripHistoricalImages } from './pi-harness.js';
import type { AgentMessage } from '@earendil-works/pi-agent-core';

describe('Pi Antigravity integration', () => {
  it('builds a model routed exclusively through Antigravity Manager', () => {
    const model = createAntigravityModel('gemini-3.1-pro-high', 'http://127.0.0.1:8045/v1/');
    expect(model.provider).toBe('antigravity-manager');
    expect(model.baseUrl).toBe('http://127.0.0.1:8045/v1');
    expect(model.api).toBe('openai-completions');
    expect(model.input).toEqual(['text', 'image']);
  });

  it('adapts existing bot tools to Pi and preserves their arguments', async () => {
    const execute = vi.fn(async () => '{"ok":true}');
    const [tool] = adaptAgentTools([{
      type: 'function',
      function: { name: 'search_web', description: 'Search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    }], execute);
    const result = await tool!.execute('call-1', { query: 'Pi harness' });
    expect(execute).toHaveBeenCalledWith('search_web', '{"query":"Pi harness"}');
    expect(result.content).toEqual([{ type: 'text', text: '{"ok":true}' }]);
  });
});

it('compacts large completed tool turns without splitting tool-call/result pairs', () => {
  const messages: AgentMessage[] = [{ role: 'user', content: 'Complete the deployment.', timestamp: 1 }];
  for (let index = 0; index < 20; index += 1) {
    messages.push({
      role: 'assistant', api: 'openai-completions', provider: 'test', model: 'test', timestamp: index + 2,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse', content: [{ type: 'toolCall', id: `call-${index}`, name: 'shell_command', arguments: { command: `step ${index}` } }],
    });
    messages.push({
      role: 'toolResult', toolCallId: `call-${index}`, toolName: 'shell_command', isError: false,
      timestamp: index + 2, details: {}, content: [{ type: 'text', text: `result ${index} ${'x'.repeat(8_000)}` }],
    });
  }
  const compacted = compactAgentContext(messages, 45_000);
  expect(compacted).not.toBe(messages);
  expect(JSON.stringify(compacted).length).toBeLessThan(80_000);
  expect(compacted[0]).toMatchObject({ role: 'user', content: 'Complete the deployment.' });
  expect(compacted[1]).toMatchObject({ role: 'user' });
  const keptCalls = new Set(compacted.filter((message) => message.role === 'assistant')
    .flatMap((message) => message.content.filter((block) => block.type === 'toolCall').map((block) => block.id)));
  for (const result of compacted.filter((message) => message.role === 'toolResult')) expect(keptCalls.has(result.toolCallId)).toBe(true);
});

it('removes large image payloads after the first model turn', () => {
  const messages: AgentMessage[] = [{
    role: 'user', timestamp: 1, content: [
      { type: 'text', text: 'Read this screenshot' },
      { type: 'image', mimeType: 'image/jpeg', data: 'x'.repeat(2_000_000) },
    ],
  }];
  const stripped = stripHistoricalImages(messages);
  expect(JSON.stringify(stripped).length).toBeLessThan(1_000);
  expect(stripped[0]).toMatchObject({ role: 'user' });
});

it('strictly bounds a newest turn with huge tool arguments and output', () => {
  const messages: AgentMessage[] = [
    { role: 'user', content: 'Complete the long task.', timestamp: 1 },
    {
      role: 'assistant', api: 'openai-completions', provider: 'test', model: 'test', timestamp: 2,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'huge-call', name: 'shell_command', arguments: { command: 'x'.repeat(1_000_000) } }],
    },
    {
      role: 'toolResult', toolCallId: 'huge-call', toolName: 'shell_command', isError: false,
      timestamp: 3, details: {}, content: [{ type: 'text', text: 'y'.repeat(1_000_000) }],
    },
  ];
  const compacted = compactAgentContext(messages, 20_000);
  expect(JSON.stringify(compacted).length).toBeLessThanOrEqual(20_000);
  expect(JSON.stringify(compacted)).not.toContain('x'.repeat(100_000));
  expect(JSON.stringify(compacted)).not.toContain('y'.repeat(100_000));
});

it('keeps the complete terminal answer even when persistent history is compacted', () => {
  const fullText = 'answer '.repeat(8_000);
  const terminal: Extract<AgentMessage, { role: 'assistant' }> = {
    role: 'assistant', api: 'openai-completions', provider: 'test', model: 'test', timestamp: 2,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop', content: [{ type: 'text', text: fullText }],
  };
  const compacted = compactAgentContext([{ role: 'user', content: 'write a long answer', timestamp: 1 }, terminal], 40_000);
  const stored = compacted.find((message) => message.role === 'assistant');
  expect(stored && stored.role === 'assistant' ? assistantText(stored).length : 0).toBeLessThan(fullText.trim().length);
  expect(assistantText(terminal)).toBe(fullText.trim());
});
