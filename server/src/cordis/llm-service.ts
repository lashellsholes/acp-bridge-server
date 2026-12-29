import { Context, Service } from '@deepseek-ai/cordis';
import { safeOutboundFetch, validateOutboundBaseUrl } from '../config.js';
import { badRequest } from '../errors.js';
import { iterSseEvents } from '../sse.js';
import type { DirectApiProvider } from '../types.js';
import type {
  LlmAdapter,
  LlmMessage,
  LlmStreamChunk,
  LlmStreamRequest,
  LlmToolCall,
  LlmUsage,
} from './types.js';

const DEFAULT_CONTEXT_WINDOW_RULES: Array<[RegExp, number]> = [
  [/^gemini-2\.5|^gemini-2\.0|^gemini-1\.5-pro/i, 1_000_000],
  [/^gpt-4\.1/i, 1_047_576],
  [/^gpt-5/i, 400_000],
  [/^claude-(sonnet-4|opus-4|3-7|3-5)/i, 200_000],
  [/^o[134](?:[.-]|$)/i, 200_000],
  [/^deepseek-(chat|reasoner|v3|r1)/i, 128_000],
  [/^kimi|^moonshot/i, 256_000],
  [/^qwen3|^qwen-max|^qwen-plus/i, 131_072],
  [/^gpt-4o/i, 128_000],
];

/**
 * Strip single- or multi-segment gateway/vendor prefixes (e.g. `openrouter/openai/gpt-5.4` -> `gpt-5.4`).
 */
export function normalizeModelId(model: string): string {
  return model.trim().replace(/^.*\//, '');
}

function normalizeGeminiBaseUrl(rawUrl: string): string {
  return rawUrl.replace(/\/+$/, '').replace(/\/v1beta$/i, '');
}

/**
 * Safely parse a JSON tool argument string into a plain non-null, non-array object.
 * Prevents crashes on `JSON.parse("null")` / primitives / arrays and avoids HTTP 400
 * on Anthropic (`tool_use.input`) and Gemini (`functionCall.args`) APIs.
 */
export function parseToolArgsObject(
  raw: string | undefined,
  opts?: { preserveRawOnInvalid?: boolean },
): Record<string, unknown> {
  const trimmed = (raw || '').trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return opts?.preserveRawOnInvalid ? { raw: parsed } : {};
  } catch {
    return opts?.preserveRawOnInvalid ? { raw: raw ?? '' } : {};
  }
}

/**
 * Built-in zero-dependency fetch adapter for OpenAI-compatible Chat Completions APIs
 * (DeepSeek / OpenAI / OpenRouter / NewAPI / Ollama / vLLM).
 */
function formatDowngradedToolCall(tc: { function: { name: string; arguments: string } }): string {
  return `[Tool call: ${tc.function.name}(${(tc.function.arguments || '').slice(0, 300)})]`;
}

function formatDowngradedToolResult(content: string): string {
  return `[Tool result: ${content}]`;
}

export class OpenAiCompatibleLlmAdapter implements LlmAdapter {
  readonly format = 'openai-compatible';
  readonly displayName = 'OpenAI 兼容接口（内置）';

  async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    validateOutboundBaseUrl(req.provider.baseUrl);
    const base = req.provider.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const messages: LlmMessage[] = [];
    if (req.systemPrompt.trim()) {
      messages.push({ role: 'system', content: req.systemPrompt });
    }
    // Preserve reasoning_content ONLY within the active user turn (F-21: deepseek-reasoner tool loops)
    let lastUserIdx = -1;
    for (let i = req.messages.length - 1; i >= 0; i--) {
      if (req.messages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const allowToolBlocks = req.tools.length > 0;
    let lastWasDowngradedTool = false;
    for (let i = 0; i < req.messages.length; i++) {
      const m = req.messages[i];
      if (!allowToolBlocks && m.role === 'tool') {
        const toolText = formatDowngradedToolResult(m.content);
        if (lastWasDowngradedTool && messages.length > 0 && messages[messages.length - 1].role === 'user') {
          messages[messages.length - 1] = {
            role: 'user',
            content: `${messages[messages.length - 1].content}\n${toolText}`,
          };
        } else {
          messages.push({ role: 'user', content: toolText });
        }
        lastWasDowngradedTool = true;
        continue;
      }
      if (
        !allowToolBlocks &&
        m.role === 'user' &&
        lastWasDowngradedTool &&
        messages.length > 0 &&
        messages[messages.length - 1].role === 'user'
      ) {
        messages[messages.length - 1] = {
          role: 'user',
          content: `${messages[messages.length - 1].content}\n\n${m.content}`,
        };
        lastWasDowngradedTool = false;
        continue;
      }
      lastWasDowngradedTool = false;

      const keepReasoning = i > lastUserIdx;
      const stripReasoning = !keepReasoning && m.reasoning_content !== undefined;
      const hasThoughtSignature = Boolean(m.tool_calls?.some((tc) => tc.thoughtSignature !== undefined));
      const flattenTools = !allowToolBlocks && m.tool_calls !== undefined;
      if (!stripReasoning && !hasThoughtSignature && !flattenTools) {
        messages.push(m);
      } else {
        const { reasoning_content, tool_calls, ...rest } = m;
        const toolSummary =
          flattenTools && tool_calls && tool_calls.length > 0
            ? tool_calls.map((tc) => formatDowngradedToolCall(tc)).join('\n')
            : '';
        const nextContent = flattenTools
          ? [rest.content, toolSummary].filter((s) => s && s.trim()).join('\n')
          : rest.content;
        messages.push({
          ...rest,
          content: nextContent,
          ...(keepReasoning && reasoning_content !== undefined ? { reasoning_content } : {}),
          ...(!flattenTools && tool_calls
            ? {
                tool_calls: tool_calls.map(({ thoughtSignature: _sig, ...tcRest }) => tcRest),
              }
            : {}),
        });
      }
    }

    const normalizedModel = normalizeModelId(req.model);
    const isOpenAiReasoningModel = /^(?:o[134](?:[.-]|$)|gpt-5(?:[.-]|$))/i.test(normalizedModel);
    const body: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.temperature !== undefined && !isOpenAiReasoningModel) {
      body.temperature = req.temperature;
    }
    if (req.maxTokens !== undefined) {
      if (isOpenAiReasoningModel) {
        body.max_completion_tokens = req.maxTokens;
      } else {
        body.max_tokens = req.maxTokens;
      }
    }
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    const res = await safeOutboundFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(req.apiKey ? { Authorization: `Bearer ${req.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '');
      throw new Error(`OpenAI 兼容接口返回 HTTP ${res.status}: ${errText.slice(0, 400)}`);
    }

    const tcMap = new Map<number, { id: string; name: string; arguments: string; hasRealId: boolean }>();
    const idToSlot = new Map<string, number>();
    const indexToSlot = new Map<number, number>();
    let nextFallbackIdx = 0;
    let lastActiveSlot = 0;
    const allocateFreshSlot = (): number => {
      while (tcMap.has(nextFallbackIdx)) nextFallbackIdx++;
      const slot = nextFallbackIdx;
      nextFallbackIdx++;
      return slot;
    };
    let usage: LlmUsage | undefined;

    for await (const frame of iterSseEvents(res.body, req.signal)) {
      const data = frame.data.trim();
      if (!data) continue;
      if (data === '[DONE]') continue;

      let chunk: any;
      try {
        chunk = JSON.parse(data);
      } catch {
        if (frame.event === 'error') {
          throw new Error(`OpenAI 兼容流式响应错误: ${data.slice(0, 400)}`);
        }
        continue;
      }

      if (chunk.error) {
        const errMsg =
          typeof chunk.error === 'string'
            ? chunk.error
            : chunk.error.message || JSON.stringify(chunk.error);
        throw new Error(`OpenAI 兼容流式响应错误: ${errMsg}`);
      }

      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens,
          outputTokens: chunk.usage.completion_tokens,
          totalTokens: chunk.usage.total_tokens,
          cachedTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
        };
      }

      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;

      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning.length > 0) {
        yield { type: 'thought-delta', text: reasoning };
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        yield { type: 'text-delta', text: delta.content };
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const tcId = typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : '';
          let slot: number;
          if (tcId && idToSlot.has(tcId)) {
            slot = idToSlot.get(tcId)!;
          } else if (typeof tc.index === 'number') {
            const mappedIdx = indexToSlot.get(tc.index) ?? tc.index;
            const existing = tcMap.get(mappedIdx);
            if (existing && tcId && existing.hasRealId && existing.id !== tcId) {
              slot = allocateFreshSlot();
              idToSlot.set(tcId, slot);
              indexToSlot.set(tc.index, slot);
            } else {
              slot = mappedIdx;
              if (tcId) idToSlot.set(tcId, slot);
              indexToSlot.set(tc.index, slot);
              if (slot >= nextFallbackIdx) nextFallbackIdx = slot + 1;
            }
          } else if (tcId) {
            slot = allocateFreshSlot();
            idToSlot.set(tcId, slot);
          } else {
            slot = tcMap.size > 0 ? lastActiveSlot : allocateFreshSlot();
          }
          lastActiveSlot = slot;

          const cur = tcMap.get(slot) ?? {
            id: tcId || `call_${slot}_${Date.now()}`,
            name: '',
            arguments: '',
            hasRealId: Boolean(tcId),
          };
          if (tcId) {
            cur.id = tcId;
            cur.hasRealId = true;
          }
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.arguments += tc.function.arguments;
          tcMap.set(slot, cur);
        }
      }
    }

    const toolCalls: LlmToolCall[] = Array.from(tcMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => ({ id: v.id, name: v.name, arguments: v.arguments }));

    for (const tc of toolCalls) {
      yield { type: 'tool-call', toolCall: tc };
    }
    if (usage) {
      yield { type: 'usage', usage };
    }
    yield { type: 'finish', reason: toolCalls.length > 0 ? 'tool_calls' : 'stop' };
  }

  async listModels(provider: DirectApiProvider, apiKey: string): Promise<string[]> {
    validateOutboundBaseUrl(provider.baseUrl);
    const base = provider.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
    const url = base.endsWith('/models') ? base : `${base}/models`;
    const r = await safeOutboundFetch(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${r.status}`);
    }
    const j = (await r.json()) as { data?: Array<{ id?: string }> };
    return (j.data || []).map((m) => String(m.id || '')).filter(Boolean).sort();
  }
}

/**
 * Built-in zero-dependency fetch adapter for Anthropic Messages API.
 */
export class AnthropicLlmAdapter implements LlmAdapter {
  readonly format = 'anthropic';
  readonly displayName = 'Anthropic 消息接口（内置）';

  async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    validateOutboundBaseUrl(req.provider.baseUrl);
    const base = req.provider.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/v1/messages')
      ? base
      : base.endsWith('/v1')
        ? `${base}/messages`
        : `${base}/v1/messages`;

    const msgs: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];
    const pushTurn = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>) => {
      if (blocks.length === 0) return;
      const prev = msgs[msgs.length - 1];
      if (prev && prev.role === role) {
        prev.content.push(...blocks);
      } else {
        msgs.push({ role, content: [...blocks] });
      }
    };

    const allowToolBlocks = req.tools.length > 0;
    for (const m of req.messages) {
      if (m.role === 'user') {
        pushTurn('user', [{ type: 'text', text: m.content }]);
      } else if (m.role === 'assistant') {
        const blocks: Array<Record<string, unknown>> = [];
        if (m.content && m.content.trim().length > 0) {
          blocks.push({ type: 'text', text: m.content });
        }
        if (m.tool_calls) {
          for (const tc of m.tool_calls) {
            if (allowToolBlocks) {
              const input = parseToolArgsObject(tc.function.arguments);
              blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
            } else {
              blocks.push({
                type: 'text',
                text: formatDowngradedToolCall(tc),
              });
            }
          }
        }
        pushTurn('assistant', blocks);
      } else if (m.role === 'tool') {
        if (allowToolBlocks) {
          pushTurn('user', [
            { type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content },
          ]);
        } else {
          pushTurn('user', [{ type: 'text', text: formatDowngradedToolResult(m.content) }]);
        }
      }
    }

    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxTokens ?? 4096,
      stream: true,
      messages: msgs,
    };
    if (req.systemPrompt.trim()) body.system = req.systemPrompt;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const res = await safeOutboundFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(req.apiKey ? { 'x-api-key': req.apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Anthropic 接口返回 HTTP ${res.status}: ${errText.slice(0, 400)}`);
    }

    const blockTools = new Map<number, { id: string; name: string; arguments: string }>();
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;

    for await (const frame of iterSseEvents(res.body, req.signal)) {
      const data = frame.data.trim();
      if (!data) continue;
      let ev: any;
      try {
        ev = JSON.parse(data);
      } catch {
        if (frame.event === 'error') {
          throw new Error(`Anthropic 流式响应错误: ${data.slice(0, 400)}`);
        }
        continue;
      }
      if (ev.type === 'error') {
        const errType = ev.error?.type ? `${ev.error.type}: ` : '';
        const errMsg = ev.error?.message || JSON.stringify(ev.error || ev);
        throw new Error(`Anthropic 流式响应错误 (${errType}${errMsg})`);
      } else if (ev.type === 'message_start' && ev.message?.usage) {
        inputTokens = ev.message.usage.input_tokens || 0;
        cachedTokens = ev.message.usage.cache_read_input_tokens || 0;
      } else if (ev.type === 'message_delta' && ev.usage) {
        outputTokens = ev.usage.output_tokens || 0;
      } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
        blockTools.set(ev.index, {
          id: ev.content_block.id,
          name: ev.content_block.name,
          arguments: '',
        });
      } else if (ev.type === 'content_block_delta' && ev.delta) {
        if (ev.delta.type === 'text_delta' && ev.delta.text) {
          yield { type: 'text-delta', text: ev.delta.text };
        } else if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
          yield { type: 'thought-delta', text: ev.delta.thinking };
        } else if (ev.delta.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string') {
          const cur = blockTools.get(ev.index);
          if (cur) cur.arguments += ev.delta.partial_json;
        }
      }
    }

    const toolCalls = Array.from(blockTools.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v);

    for (const tc of toolCalls) {
      yield { type: 'tool-call', toolCall: tc };
    }
    if (inputTokens > 0 || outputTokens > 0) {
      yield {
        type: 'usage',
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          cachedTokens: cachedTokens || undefined,
        },
      };
    }
    yield { type: 'finish', reason: toolCalls.length > 0 ? 'tool_calls' : 'stop' };
  }

  async listModels(provider: DirectApiProvider, apiKey: string): Promise<string[]> {
    validateOutboundBaseUrl(provider.baseUrl);
    const base = provider.baseUrl.replace(/\/+$/, '').replace(/\/messages$/i, '');
    const url = base.endsWith('/models')
      ? base
      : base.endsWith('/v1')
        ? `${base}/models`
        : `${base}/v1/models`;
    const r = await safeOutboundFetch(url, {
      headers: {
        'anthropic-version': '2023-06-01',
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${r.status}`);
    }
    const j = (await r.json()) as { data?: Array<{ id?: string }> };
    return (j.data || []).map((m) => String(m.id || '')).filter(Boolean).sort();
  }
}

/**
 * Built-in zero-dependency fetch adapter for Google Gemini Generative Language API.
 */
export class GeminiLlmAdapter implements LlmAdapter {
  readonly format = 'gemini';
  readonly displayName = 'Google Gemini 原生接口（内置）';

  async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    validateOutboundBaseUrl(req.provider.baseUrl);
    const base = normalizeGeminiBaseUrl(req.provider.baseUrl);
    const normalizedModel = req.model.trim().replace(/^models\//, '');
    const url = `${base}/v1beta/models/${encodeURIComponent(normalizedModel)}:streamGenerateContent?alt=sse`;

    const allowToolBlocks = req.tools.length > 0;
    const toolNameById = new Map<string, string>();
    const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
    for (const m of req.messages) {
      if (m.role === 'user') {
        const prev = contents[contents.length - 1];
        if (prev && prev.role === 'user') {
          prev.parts.push({ text: m.content });
        } else {
          contents.push({ role: 'user', parts: [{ text: m.content }] });
        }
      } else if (m.role === 'assistant') {
        const parts: Array<Record<string, unknown>> = [];
        if (m.content) parts.push({ text: m.content });
        if (m.tool_calls) {
          for (const tc of m.tool_calls) {
            toolNameById.set(tc.id, tc.function.name);
            if (allowToolBlocks) {
              const args = parseToolArgsObject(tc.function.arguments);
              const fnCall: Record<string, unknown> = {
                ...(tc.id ? { id: tc.id } : {}),
                name: tc.function.name,
                args,
              };
              parts.push({
                functionCall: fnCall,
                ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
              });
            } else {
              parts.push({
                text: formatDowngradedToolCall(tc),
              });
            }
          }
        }
        if (parts.length > 0) {
          const prev = contents[contents.length - 1];
          if (prev && prev.role === 'model') {
            prev.parts.push(...parts);
          } else {
            contents.push({ role: 'model', parts });
          }
        }
      } else if (m.role === 'tool') {
        const part: Record<string, unknown> = allowToolBlocks
          ? {
              functionResponse: {
                ...(m.tool_call_id ? { id: m.tool_call_id } : {}),
                name:
                  (m.tool_call_id && toolNameById.get(m.tool_call_id)) || m.tool_call_id || 'tool',
                response: { result: m.content },
              },
            }
          : { text: formatDowngradedToolResult(m.content) };
        const prev = contents[contents.length - 1];
        if (prev && prev.role === 'user') {
          prev.parts.push(part);
        } else {
          contents.push({ role: 'user', parts: [part] });
        }
      }
    }

    const body: Record<string, unknown> = { contents };
    if (req.systemPrompt.trim()) {
      body.systemInstruction = { parts: [{ text: req.systemPrompt }] };
    }
    if (req.temperature !== undefined || req.maxTokens !== undefined) {
      const generationConfig: Record<string, unknown> = {};
      if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
      if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
      body.generationConfig = generationConfig;
    }
    if (req.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    const res = await safeOutboundFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(req.apiKey ? { 'x-goog-api-key': req.apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini 接口返回 HTTP ${res.status}: ${errText.slice(0, 400)}`);
    }

    const toolCalls: LlmToolCall[] = [];
    let usage: LlmUsage | undefined;
    let emittedOutput = false;
    let blockReason = '';

    for await (const frame of iterSseEvents(res.body, req.signal)) {
      const data = frame.data.trim();
      if (!data) continue;
      let ev: any;
      try {
        ev = JSON.parse(data);
      } catch {
        if (frame.event === 'error') {
          throw new Error(`Gemini 流式响应错误: ${data.slice(0, 400)}`);
        }
        continue;
      }
      if (ev.error) {
        const errMsg =
          typeof ev.error === 'string'
            ? ev.error
            : ev.error.message || JSON.stringify(ev.error);
        throw new Error(`Gemini 流式响应错误: ${errMsg}`);
      }
      if (ev.promptFeedback?.blockReason && !blockReason) {
        blockReason = String(ev.promptFeedback.blockReason);
      }
      if (ev.usageMetadata) {
        usage = {
          inputTokens: ev.usageMetadata.promptTokenCount,
          outputTokens: ev.usageMetadata.candidatesTokenCount,
          totalTokens: ev.usageMetadata.totalTokenCount,
          cachedTokens: ev.usageMetadata.cachedContentTokenCount,
        };
      }
      const parts = ev.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (typeof part.text === 'string' && part.text.length > 0) {
          emittedOutput = true;
          if (part.thought) {
            yield { type: 'thought-delta', text: part.text };
          } else {
            yield { type: 'text-delta', text: part.text };
          }
        }
        if (part.functionCall?.name) {
          emittedOutput = true;
          const rawId =
            typeof part.functionCall.id === 'string' && part.functionCall.id.trim()
              ? part.functionCall.id.trim()
              : `gemini_call_${Date.now()}_${toolCalls.length}`;
          const rawArgs =
            part.functionCall.args &&
            typeof part.functionCall.args === 'object' &&
            !Array.isArray(part.functionCall.args)
              ? part.functionCall.args
              : {};
          const thoughtSignature =
            typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
              ? part.thoughtSignature
              : undefined;
          toolCalls.push({
            id: rawId,
            name: part.functionCall.name,
            arguments: JSON.stringify(rawArgs),
            ...(thoughtSignature ? { thoughtSignature } : {}),
          });
        }
      }
    }

    if (!emittedOutput && toolCalls.length === 0 && blockReason) {
      throw new Error(`Gemini 请求被安全策略拦截 (blockReason=${blockReason})`);
    }

    for (const tc of toolCalls) {
      yield { type: 'tool-call', toolCall: tc };
    }
    if (usage) {
      yield { type: 'usage', usage };
    }
    yield { type: 'finish', reason: toolCalls.length > 0 ? 'tool_calls' : 'stop' };
  }

  async listModels(provider: DirectApiProvider, apiKey: string): Promise<string[]> {
    validateOutboundBaseUrl(provider.baseUrl);
    const base = normalizeGeminiBaseUrl(provider.baseUrl);
    const url = `${base}/v1beta/models`;
    const r = await safeOutboundFetch(url, {
      headers: apiKey ? { 'x-goog-api-key': apiKey } : {},
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${r.status}`);
    }
    const j = (await r.json()) as { models?: Array<{ name?: string }> };
    return (j.models || [])
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean)
      .sort();
  }
}

export class LlmService extends Service {
  private readonly adapters = new Map<string, LlmAdapter>();
  private readonly customContextWindows = new Map<string, number>();

  constructor(ctx: Context) {
    super(ctx, 'llm');
    // Register default zero-dependency adapters (replaceable by plugins via registerAdapter)
    this.adapters.set('openai-compatible', new OpenAiCompatibleLlmAdapter());
    this.adapters.set('anthropic', new AnthropicLlmAdapter());
    this.adapters.set('gemini', new GeminiLlmAdapter());
  }

  registerAdapter(adapter: LlmAdapter, ownerCtx?: Context): () => void {
    const prev = this.adapters.get(adapter.format);
    const scope = ownerCtx ?? this.ctx;
    const dispose = scope.effect(() => {
      this.adapters.set(adapter.format, adapter);
      return () => {
        if (this.adapters.get(adapter.format) === adapter) {
          if (prev) this.adapters.set(adapter.format, prev);
          else this.adapters.delete(adapter.format);
        }
      };
    }, `llm.registerAdapter(${adapter.format})`);
    return () => {
      void dispose();
    };
  }

  getAdapter(format: string): LlmAdapter | undefined {
    return this.adapters.get(format);
  }

  listAdapters(): Array<{ format: string; displayName: string }> {
    return Array.from(this.adapters.values()).map((a) => ({
      format: a.format,
      displayName: a.displayName,
    }));
  }

  registerContextWindow(modelId: string, tokens: number, ownerCtx?: Context): () => void {
    const scope = ownerCtx ?? this.ctx;
    const prev = this.customContextWindows.get(modelId);
    const dispose = scope.effect(() => {
      this.customContextWindows.set(modelId, tokens);
      return () => {
        if (prev !== undefined) this.customContextWindows.set(modelId, prev);
        else this.customContextWindows.delete(modelId);
      };
    }, `llm.contextWindow(${modelId})`);
    return () => {
      void dispose();
    };
  }

  getContextWindow(model: string, override?: number): number {
    if (override && Number.isFinite(override) && override >= 1024) return override;
    const exact = this.customContextWindows.get(model);
    if (exact) return exact;
    const normalized = normalizeModelId(model);
    for (const [pattern, size] of DEFAULT_CONTEXT_WINDOW_RULES) {
      if (pattern.test(normalized)) return size;
    }
    return 128_000;
  }

  stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    const format = req.provider.apiFormat || 'openai-compatible';
    const adapter = this.adapters.get(format);
    if (!adapter) {
      throw badRequest(`未注册协议格式 "${format}" 对应的 LLM 适配器`);
    }
    return this.ctx.waterfall('llm/stream', req, () => adapter.stream(req));
  }

  async listModels(provider: DirectApiProvider, apiKey: string): Promise<string[]> {
    const format = provider.apiFormat || 'openai-compatible';
    const adapter = this.adapters.get(format);
    if (!adapter || !adapter.listModels) {
      throw badRequest(`协议格式 "${format}" 暂不支持自动拉取模型列表`);
    }
    return await adapter.listModels(provider, apiKey);
  }
}
