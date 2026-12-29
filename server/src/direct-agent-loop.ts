import type { Context } from '@deepseek-ai/cordis';
import { parseToolArgsObject } from './cordis/llm-service.js';
import type { LlmMessage, LlmToolCall, LlmUsage } from './cordis/types.js';
import type { DirectApiProvider } from './types.js';

export { parseToolArgsObject };

export interface DirectAgentLoopParams {
  provider: DirectApiProvider;
  apiKey: string;
  sessionId: string;
  cwd: string;
  model: string;
  toolsMode: 'chat-only' | 'coding-agent';
  systemPrompt: string;
  getMessages: () => LlmMessage[];
  maxSteps: number;
  signal: AbortSignal;
  readonly?: boolean;
  forbiddenTools?: ReadonlySet<string>;
  llmMeta?: Record<string, unknown>;
}

export interface DirectAgentLoopHooks {
  onTextDelta?: (text: string) => Promise<void> | void;
  onThoughtDelta?: (text: string) => Promise<void> | void;
  onStepUsage?: (
    stepUsage: LlmUsage,
    cumulativeUsage: LlmUsage,
    contextWindow: number,
  ) => Promise<void> | void;
  onDisallowedTool?: (
    toolCall: LlmToolCall,
    parsedArgs: Record<string, unknown>,
    reason: string,
  ) => Promise<string> | string;
  executeTool: (
    toolCall: LlmToolCall,
    parsedArgs: Record<string, unknown>,
  ) => Promise<string>;
}

export interface DirectAgentLoopResult {
  stopReason: 'end_turn' | 'cancelled' | 'max_turn_requests';
  finalText: string;
  steps: number;
  usage?: LlmUsage;
}

function sumOptionalToken(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}

function mergeUsage(prev: LlmUsage | undefined, next: LlmUsage): LlmUsage {
  if (!prev) return { ...next };
  return {
    inputTokens: sumOptionalToken(prev.inputTokens, next.inputTokens),
    outputTokens: sumOptionalToken(prev.outputTokens, next.outputTokens),
    totalTokens: sumOptionalToken(prev.totalTokens, next.totalTokens),
    cachedTokens: sumOptionalToken(prev.cachedTokens, next.cachedTokens),
  };
}

/**
 * Single authoritative Direct-API multi-step agentic execution loop shared by
 * `DirectApiAgent` and `SubagentsService.runDirectApiSubagent`.
 */
export async function runDirectAgentLoop(
  ctx: Context,
  params: DirectAgentLoopParams,
  hooks: DirectAgentLoopHooks,
): Promise<DirectAgentLoopResult> {
  const maxSteps = Math.max(1, params.maxSteps);
  let cumulativeUsage: LlmUsage | undefined;
  let finalText = '';
  let stepsExecuted = 0;

  for (let step = 0; step < maxSteps; step++) {
    if (params.signal.aborted) {
      return { stopReason: 'cancelled', finalText, steps: stepsExecuted, usage: cumulativeUsage };
    }
    stepsExecuted = step + 1;

    const contextWindow = ctx.llm.getContextWindow(params.model, params.provider.contextWindow);
    const rawTools =
      params.toolsMode === 'coding-agent'
        ? ctx.tools
            .listDefinitions()
            .filter((t) => !params.forbiddenTools?.has(t.name))
            .filter((t) => !params.readonly || !t.mutating)
        : [];

    const assembled = await ctx.context.assemble({
      provider: params.provider,
      sessionId: params.sessionId,
      cwd: params.cwd,
      model: params.model,
      toolsMode: params.toolsMode,
      systemPrompt: params.systemPrompt,
      messages: params.getMessages(),
      tools: rawTools,
      contextWindow,
      step,
      signal: params.signal,
    });

    if (params.signal.aborted) {
      return { stopReason: 'cancelled', finalText, steps: stepsExecuted, usage: cumulativeUsage };
    }

    let assistantText = '';
    let assistantThought = '';
    const toolCalls: LlmToolCall[] = [];
    let stepUsage: LlmUsage | undefined;

    const stream = ctx.llm.stream({
      provider: params.provider,
      apiKey: params.apiKey,
      model: params.model,
      systemPrompt: assembled.systemPrompt,
      messages: assembled.messages,
      tools: assembled.tools,
      temperature: params.provider.temperature,
      maxTokens: params.provider.maxTokens,
      signal: params.signal,
      sessionId: params.sessionId,
      ...(params.llmMeta ? { meta: params.llmMeta } : {}),
    });

    for await (const chunk of stream) {
      if (params.signal.aborted) {
        return { stopReason: 'cancelled', finalText, steps: stepsExecuted, usage: cumulativeUsage };
      }
      if (chunk.type === 'thought-delta') {
        assistantThought += chunk.text;
        await hooks.onThoughtDelta?.(chunk.text);
      } else if (chunk.type === 'text-delta') {
        assistantText += chunk.text;
        await hooks.onTextDelta?.(chunk.text);
      } else if (chunk.type === 'tool-call') {
        toolCalls.push(chunk.toolCall);
      } else if (chunk.type === 'usage') {
        stepUsage = chunk.usage;
      }
    }

    if (params.signal.aborted) {
      return { stopReason: 'cancelled', finalText, steps: stepsExecuted, usage: cumulativeUsage };
    }

    if (stepUsage) {
      cumulativeUsage = mergeUsage(cumulativeUsage, stepUsage);
      await hooks.onStepUsage?.(stepUsage, cumulativeUsage, contextWindow);
    }

    finalText = assistantText;

    if (toolCalls.length === 0 || params.toolsMode !== 'coding-agent') {
      params.getMessages().push({ role: 'assistant', content: assistantText });
      return { stopReason: 'end_turn', finalText, steps: stepsExecuted, usage: cumulativeUsage };
    }

    params.getMessages().push({
      role: 'assistant',
      content: assistantText || '',
      ...(assistantThought ? { reasoning_content: assistantThought } : {}),
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        function: { name: tc.name, arguments: tc.arguments },
      })),
    });

    const allowedToolNames = new Set(assembled.tools.map((t) => t.name));
    const completedToolIds = new Set<string>();
    try {
      for (const tc of toolCalls) {
        if (params.signal.aborted) break;
        const parsedArgs = parseToolArgsObject(tc.arguments, { preserveRawOnInvalid: true });
        const isDisallowed =
          params.toolsMode !== 'coding-agent' ||
          Boolean(params.forbiddenTools?.has(tc.name)) ||
          !allowedToolNames.has(tc.name);

        let output: string;
        if (isDisallowed) {
          const reason = `Tool "${tc.name}" is not permitted in this execution context`;
          output = hooks.onDisallowedTool
            ? await hooks.onDisallowedTool(tc, parsedArgs, reason)
            : `Error: ${reason}`;
        } else {
          output = await hooks.executeTool(tc, parsedArgs);
        }

        params.getMessages().push({
          role: 'tool',
          tool_call_id: tc.id,
          content: output,
        });
        completedToolIds.add(tc.id);
      }
    } finally {
      const liveMessages = params.getMessages();
      for (const tc of toolCalls) {
        if (!completedToolIds.has(tc.id)) {
          liveMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: params.signal.aborted
              ? 'Error: Cancelled by user'
              : 'Error: Tool execution interrupted',
          });
        }
      }
    }

    if (params.signal.aborted) {
      return { stopReason: 'cancelled', finalText, steps: stepsExecuted, usage: cumulativeUsage };
    }
  }

  return { stopReason: 'max_turn_requests', finalText, steps: stepsExecuted, usage: cumulativeUsage };
}
