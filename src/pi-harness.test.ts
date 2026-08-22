import { describe, expect, it, vi } from 'vitest';
import { adaptAgentTools, createAntigravityModel } from './pi-harness.js';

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
