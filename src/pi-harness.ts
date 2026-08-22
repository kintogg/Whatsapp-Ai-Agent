import fs from 'node:fs/promises';
import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import { streamSimple as streamAntigravity } from '@earendil-works/pi-ai/api/openai-completions';
import type { ImageContent, Model } from '@earendil-works/pi-ai';

interface FunctionDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface ToolDefinition {
  type?: unknown;
  function?: Partial<FunctionDefinition>;
}

export interface PiRunOptions {
  modelId: string;
  systemPrompt: string;
  prompt: string;
  imagePath: string | null;
  toolDefinitions: Array<Record<string, unknown>>;
  executeTool: (name: string, argumentsJson: string) => Promise<string>;
  onActivity?: (stage: string, detail?: string) => Promise<void>;
}

export class PiAgentHarness {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly timeoutMs: number,
  ) {}

  async run(options: PiRunOptions): Promise<string> {
    const model = createAntigravityModel(options.modelId, this.baseUrl);
    const tools = adaptAgentTools(options.toolDefinitions, options.executeTool);
    let toolTurns = 0;
    let thinking = '';
    let lastThinkingUpdate = 0;
    const agent = new Agent({
      initialState: {
        systemPrompt: options.systemPrompt,
        model,
        thinkingLevel: 'off',
        tools,
        messages: [],
      },
      streamFn: (activeModel, context, streamOptions) => streamAntigravity(
        activeModel as Model<'openai-completions'>,
        context,
        {
          ...streamOptions,
          apiKey: this.apiKey || 'unused',
          headers: this.apiKey ? streamOptions?.headers : { ...streamOptions?.headers, authorization: null },
          timeoutMs: this.timeoutMs,
          maxRetries: 0,
          cacheRetention: 'none',
        },
      ),
      toolExecution: 'sequential',
      prepareNextTurnWithContext: ({ context, toolResults }) => {
        if (!toolResults.length || ++toolTurns < 12) return undefined;
        return {
          context: {
            ...context,
            tools: [],
            messages: [...context.messages, {
              role: 'user',
              content: 'Stop calling tools and provide the final result now, including what you changed and the verification performed.',
              timestamp: Date.now(),
            }],
          },
        };
      },
    });

    agent.subscribe(async (event) => {
      if (!options.onActivity || event.type !== 'message_update') return;
      const update = event.assistantMessageEvent;
      if (update.type === 'thinking_start') {
        thinking = '';
        lastThinkingUpdate = 0;
        await options.onActivity('Thinking');
      } else if (update.type === 'thinking_delta') {
        thinking += update.delta;
        if (Date.now() - lastThinkingUpdate >= 1_500) {
          lastThinkingUpdate = Date.now();
          await options.onActivity('Thinking', thinking);
        }
      } else if (update.type === 'thinking_end') {
        thinking = update.content;
        await options.onActivity('Thinking', thinking);
      } else if (update.type === 'toolcall_start') {
        await options.onActivity('Preparing a tool');
      } else if (update.type === 'text_start') {
        await options.onActivity('Writing the response');
      }
    });

    const images: ImageContent[] = options.imagePath ? [{
      type: 'image',
      data: (await fs.readFile(options.imagePath)).toString('base64'),
      mimeType: 'image/jpeg',
    }] : [];
    await agent.prompt(options.prompt, images);
    const final = [...agent.state.messages].reverse().find((message) => message.role === 'assistant');
    if (!final || final.role !== 'assistant') throw new Error(agent.state.errorMessage || 'Pi returned no assistant message');
    if (final.stopReason === 'error' || final.stopReason === 'aborted') {
      throw new Error(final.errorMessage || `Pi stopped with ${final.stopReason}`);
    }
    const text = final.content.filter((block) => block.type === 'text').map((block) => block.text).join('').trim();
    if (!text) throw new Error('Pi returned no final text');
    return text;
  }
}

export function createAntigravityModel(id: string, baseUrl: string): Model<'openai-completions'> {
  return {
    id,
    name: id,
    api: 'openai-completions',
    provider: 'antigravity-manager',
    baseUrl: baseUrl.replace(/\/+$/, ''),
    reasoning: false,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 136_000,
    maxTokens: 32_768,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsUsageInStreaming: false,
      supportsStrictMode: false,
      supportsOpenAIGrammarTools: false,
      supportsLongCacheRetention: false,
      maxTokensField: 'max_tokens',
    },
  };
}

export function adaptAgentTools(
  definitions: Array<Record<string, unknown>>,
  executeTool: (name: string, argumentsJson: string) => Promise<string>,
): AgentTool[] {
  return definitions.map((raw) => {
    const definition = raw as ToolDefinition;
    const name = definition.function?.name;
    const description = definition.function?.description;
    const parameters = definition.function?.parameters;
    if (definition.type !== 'function' || !name || !description || !parameters) {
      throw new Error('Invalid agent tool definition');
    }
    return {
      name,
      label: name.replace(/_/g, ' '),
      description,
      parameters: parameters as AgentTool['parameters'],
      executionMode: 'sequential',
      execute: async (_toolCallId, args) => ({
        content: [{ type: 'text', text: await executeTool(name, JSON.stringify(args)) }],
        details: {},
      }),
    };
  });
}
