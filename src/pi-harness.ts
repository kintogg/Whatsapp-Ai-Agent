import fs from 'node:fs/promises';
import { Agent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core';
import { streamSimple as streamAntigravity } from '@earendil-works/pi-ai/api/openai-completions';
import type { AssistantMessage, ImageContent, Model } from '@earendil-works/pi-ai';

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
  signal?: AbortSignal;
  modelId: string;
  systemPrompt: string;
  prompt: string;
  imagePath: string | null;
  toolDefinitions: Array<Record<string, unknown>>;
  executeTool: (name: string, argumentsJson: string) => Promise<string>;
  onActivity?: (stage: string, detail?: string) => Promise<void>;
  registerSteering?: (steer: (message: string) => void) => () => void;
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
    let modelRequests = 0;
    let terminalAssistant: AssistantMessage | undefined;
    let agent!: Agent;
    agent = new Agent({
      initialState: {
        systemPrompt: options.systemPrompt,
        model,
        thinkingLevel: 'off',
        tools,
        messages: [],
      },
      streamFn: (activeModel, context, streamOptions) => {
        modelRequests += 1;
        return streamAntigravity(activeModel as Model<'openai-completions'>, context, {
          ...streamOptions,
          apiKey: this.apiKey || 'unused',
          headers: this.apiKey ? streamOptions?.headers : { ...streamOptions?.headers, authorization: null },
          timeoutMs: this.timeoutMs,
          maxRetries: 0,
          cacheRetention: 'none',
        });
      },
      transformContext: async (messages) => {
        if (modelRequests === 0) return messages;
        const prepared = stripHistoricalImages(messages);
        const compacted = compactAgentContext(prepared);
        if (compacted !== messages) await options.onActivity?.('Condensing task history');
        return compacted;
      },
      prepareNextTurnWithContext: async ({ context, newMessages }) => {
        const prepared = stripHistoricalImages(context.messages);
        const compacted = compactAgentContext(prepared);
        if (compacted === context.messages && prepared === context.messages) return undefined;
        newMessages.splice(0, newMessages.length, ...compacted);
        agent.state.messages = compacted;
        await options.onActivity?.('Condensing task history');
        return { context: { ...context, messages: compacted } };
      },
      toolExecution: 'sequential',
      steeringMode: 'all',
    });

    agent.subscribe(async (event) => {
      if (event.type === 'turn_end' && event.message.role === 'assistant' &&
        !event.message.content.some((block) => block.type === 'toolCall')) {
        terminalAssistant = event.message;
      }
      if (!options.onActivity || event.type !== 'message_update') return;
      const update = event.assistantMessageEvent;
      if (update.type === 'thinking_start') {
        await options.onActivity('Thinking');
      } else if (update.type === 'thinking_delta') {
        // The elapsed ticker already shows that work is continuing. Do not expose
        // private chain-of-thought text in WhatsApp progress updates.
      } else if (update.type === 'thinking_end') {
        await options.onActivity('Reviewing the approach');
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
    const abort = (): void => agent.abort();
    const unregisterSteering = options.registerSteering?.((message) => {
      agent.steer({
        role: 'user',
        content: `USER STEERING UPDATE (apply this to the current task):\n${message}`,
        timestamp: Date.now(),
      });
    });
    if (options.signal?.aborted) throw new Error('Request stopped by user');
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      await agent.prompt(options.prompt, images);
    } finally {
      options.signal?.removeEventListener('abort', abort);
      unregisterSteering?.();
    }
    if (options.signal?.aborted) throw new Error('Request stopped by user');
    const final = terminalAssistant ?? [...agent.state.messages].reverse().find((message) => message.role === 'assistant');
    if (!final || final.role !== 'assistant') throw new Error(agent.state.errorMessage || 'Pi returned no assistant message');
    if (final.stopReason === 'error' || final.stopReason === 'aborted') {
      throw new Error(final.errorMessage || `Pi stopped with ${final.stopReason}`);
    }
    const text = assistantText(final);
    if (!text) throw new Error('Pi returned no final text');
    return text;
  }
}

export function assistantText(message: AssistantMessage): string {
  return message.content.filter((block) => block.type === 'text').map((block) => block.text).join('').trim();
}

const CONTEXT_CHARACTER_BUDGET = 180_000;
const CHECKPOINT_CHARACTER_BUDGET = 12_000;
const MESSAGE_CHARACTER_BUDGET = 30_000;

export function compactAgentContext(messages: AgentMessage[], budget = CONTEXT_CHARACTER_BUDGET): AgentMessage[] {
  if (messages.length === 0) return messages;
  const perMessageBudget = Math.max(1_000, Math.min(MESSAGE_CHARACTER_BUDGET, Math.floor(budget / 3)));
  const bounded = messages.map((message) => boundMessage(message, perMessageBudget));
  const wasBounded = bounded.some((message, index) => message !== messages[index]);
  if (contextSize(bounded) <= budget) return wasBounded ? bounded : messages;
  const first = bounded[0];
  if (!first) return messages;
  const groups: AgentMessage[][] = [];
  for (const message of bounded.slice(1)) {
    if (message.role === 'assistant' || groups.length === 0) groups.push([message]);
    else groups.at(-1)!.push(message);
  }
  const kept: AgentMessage[][] = [];
  let replacedOversizedGroup = false;
  const checkpointReserve = Math.min(CHECKPOINT_CHARACTER_BUDGET, Math.max(1_000, Math.floor(budget / 4)));
  let used = contextSize([first]) + checkpointReserve;
  while (groups.length > 0) {
    const group = groups.at(-1)!;
    const available = Math.max(1_000, budget - used);
    const normalized = contextSize(group) > available && kept.length === 0
      ? [checkpointMessage('MOST RECENT OVERSIZED TOOL TURN', summarizeDroppedContext(group), available)]
      : group;
    const size = contextSize(normalized);
    if (kept.length > 0 && used + size > budget) break;
    groups.pop();
    kept.unshift(normalized);
    used += size;
    if (normalized !== group) replacedOversizedGroup = true;
  }
  if (groups.length === 0 && !replacedOversizedGroup) return wasBounded ? bounded : messages;
  const result = [
    first,
    ...(groups.length > 0 ? [checkpointMessage('OLDER TASK HISTORY', summarizeDroppedContext(groups.flat()), checkpointReserve)] : []),
    ...kept.flat(),
  ];
  return fitContextBudget(result, budget);
}

export function stripHistoricalImages(messages: AgentMessage[]): AgentMessage[] {
  let changed = false;
  const stripped = messages.map((message): AgentMessage => {
    if (message.role !== 'user' || !Array.isArray(message.content) ||
      !message.content.some((block) => block.type === 'image')) return message;
    changed = true;
    return {
      ...message,
      content: message.content.map((block) => block.type === 'image'
        ? { type: 'text' as const, text: '[The request image was supplied on the first model turn.]' }
        : block),
    };
  });
  return changed ? stripped : messages;
}

function contextSize(messages: AgentMessage[]): number {
  try { return JSON.stringify(messages).length; } catch { return Number.MAX_SAFE_INTEGER; }
}

function boundMessage(message: AgentMessage, budget = MESSAGE_CHARACTER_BUDGET): AgentMessage {
  if (message.role === 'user' && typeof message.content === 'string') {
    return contextSize([message]) <= budget ? message : {
      ...message, content: truncateMiddle(message.content, Math.max(200, budget - 300), 'middle omitted'),
    };
  }
  if (message.role === 'user') {
    if (typeof message.content === 'string') return message;
    const blockBudget = Math.max(200, Math.floor((budget - 300) / Math.max(1, message.content.length)));
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type === 'image') {
        changed = true;
        return { type: 'text' as const, text: '[Historical request image omitted after the first model turn.]' };
      }
      if (block.text.length <= blockBudget) return block;
      changed = true;
      return { ...block, text: truncateMiddle(block.text, blockBudget, 'text omitted') };
    });
    return changed ? { ...message, content } : message;
  }
  if (message.role === 'assistant') {
    const blockBudget = Math.max(300, Math.floor((budget - 1_000) / Math.max(1, message.content.length)));
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type === 'text' && block.text.length > blockBudget) {
        changed = true;
        return { ...block, text: truncateMiddle(block.text, blockBudget, 'assistant text omitted') };
      }
      if (block.type === 'thinking' && block.thinking.length > blockBudget) {
        changed = true;
        return { ...block, thinking: truncateMiddle(block.thinking, blockBudget, 'thinking omitted') };
      }
      if (block.type === 'toolCall' && compactJson(block.arguments, Number.MAX_SAFE_INTEGER).length > blockBudget) {
        changed = true;
        return { ...block, arguments: { _truncated: compactJson(block.arguments, blockBudget) } };
      }
      return block;
    });
    return changed ? { ...message, content } : message;
  }
  if (message.role === 'toolResult') {
    const blockBudget = Math.max(300, Math.floor((budget - 500) / Math.max(1, message.content.length)));
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type === 'image') {
        changed = true;
        return { type: 'text' as const, text: '[Tool image omitted from older task context.]' };
      }
      if (block.text.length <= blockBudget) return block;
      changed = true;
      return { ...block, text: truncateMiddle(block.text, blockBudget, 'tool output omitted') };
    });
    if (!changed) return message;
    return {
      ...message,
      content,
    };
  }
  return message;
}

function checkpointMessage(label: string, summary: string, budget: number): AgentMessage {
  const prefix = `TASK CHECKPOINT — ${label} (continue the original request):\n`;
  return {
    role: 'user',
    content: `${prefix}${truncateMiddle(summary || 'Earlier work was compacted.', Math.max(200, budget - prefix.length - 300), 'checkpoint omitted')}`,
    timestamp: Date.now(),
  };
}

function fitContextBudget(messages: AgentMessage[], budget: number): AgentMessage[] {
  let result = messages;
  while (contextSize(result) > budget && result.length > 2) result = [result[0]!, ...result.slice(2)];
  if (contextSize(result) <= budget) return result;
  const summary = summarizeDroppedContext(result);
  return [checkpointMessage('BOUNDED TASK STATE', summary, Math.max(1_000, budget - 500))];
}

function truncateMiddle(value: string, limit: number, label: string): string {
  if (value.length <= limit) return value;
  const marker = `\n…[${label}]…\n`;
  const available = Math.max(0, limit - marker.length);
  const start = Math.floor(available / 2);
  return `${value.slice(0, start)}${marker}${value.slice(-(available - start))}`;
}

function summarizeDroppedContext(messages: AgentMessage[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall') lines.push(`Tool ${block.name}: ${compactJson(block.arguments, 700)}`);
        if (block.type === 'text' && block.text.trim()) lines.push(`Assistant: ${compactText(block.text, 700)}`);
      }
    } else if (message.role === 'toolResult') {
      const text = message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
      lines.push(`${message.toolName} result${message.isError ? ' (error)' : ''}: ${compactText(text, 1_200)}`);
    }
  }
  return lines.join('\n').slice(-CHECKPOINT_CHARACTER_BUDGET) || 'Earlier tools ran; their verbose output was omitted.';
}

function compactJson(value: unknown, limit: number): string {
  try { return compactText(JSON.stringify(value), limit); } catch { return '[unserializable arguments]'; }
}

function compactText(value: string, limit: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.floor(limit / 2))} … ${text.slice(-Math.floor(limit / 2))}`;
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
