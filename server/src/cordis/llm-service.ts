import { Context, Service } from '@deepseek-ai/cordis';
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
  [/^o[134](-|$)/i, 200_000],
  [/^deepseek-(chat|reasoner|v3|r1)/i, 128_000],
  [/^kimi|^moonshot/i, 256_000],
  [/^qwen3|^qwen-max|^qwen-plus/i, 131_072],
  [/^gpt-4o/i, 128_000],
];

/**
 * Built-in zero-dependency fetch adapter for OpenAI-compatible Chat Completions APIs
 * (DeepSeek / OpenAI / OpenRouter / NewAPI / Ollama / vLLM).
 */
export class OpenAiCompatibleLlmAdapter implements LlmAdapter {
  readonly format = 'openai-compatible';
  readonly displayName = 'OpenAI 兼容接口（内置）';

  async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    const base = req.provider.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const messages: LlmMessage[] = [];
    if (req.systemPrompt.trim()) {
      messages.push({ role: 'system', content: req.systemPrompt });
    }
    messages.push(...req.messages);

    const body: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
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

    const res = await fetch(url, {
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

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const tcMap = new Map<number, { id: string; name: string; arguments: string }>();
    let usage: LlmUsage | undefined;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;

        let chunk: any;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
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
            const idx = typeof tc.index === 'number' ? tc.index : 0;
            const cur = tcMap.get(idx) ?? {
              id: tc.id || `call_${idx}_${Date.now()}`,
              name: '',
              arguments: '',
            };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.arguments += tc.function.arguments;
            tcMap.set(idx, cur);
          }
        }
      }
    }

    const toolCalls = Array.from(tcMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v);

    for (const tc of toolCalls) {
      yield { type: 'tool-call', toolCall: tc };
    }
    if (usage) {
      yield { type: 'usage', usage };
    }
    yield { type: 'finish', reason: toolCalls.length > 0 ? 'tool_calls' : 'stop' };
  }

  async listModels(provider: DirectApiProvider, apiKey: string): Promise<string[]> {
    const base = provider.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/models') ? base : `${base}/models`;
    const r = await fetch(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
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
    const base = req.provider.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/v1/messages')
      ? base
      : base.endsWith('/v1')
        ? `${base}/messages`
        : `${base}/v1/messages`;

    const msgs: Array<Record<string, unknown>> = [];
    for (const m of req.messages) {
      if (m.role === 'user') {
        msgs.push({ role: 'user', content: m.content });
      } else if (m.role === 'assistant') {
        const blocks: Array<Record<string, unknown>> = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        if (m.tool_calls) {
          for (const tc of m.tool_calls) {
            let input: unknown = {};
            try {
              input = JSON.parse(tc.function.arguments || '{}');
            } catch {
              input = {};
            }
            blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
          }
        }
        msgs.push({ role: 'assistant', content: blocks.length ? blocks : m.content });
      } else if (m.role === 'tool') {
        msgs.push({
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content }],
        });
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

    const res = await fetch(url, {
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

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const blockTools = new Map<number, { id: string; name: string; arguments: string }>();
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        let ev: any;
        try {
          ev = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
        }
        if (ev.type === 'message_start' && ev.message?.usage) {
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
    const base = provider.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
    const r = await fetch(url, {
      headers: {
        'anthropic-version': '2023-06-01',
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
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
    const base = req.provider.baseUrl.replace(/\/+$/, '');
    const url = `${base}/v1beta/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse${
      req.apiKey ? `&key=${encodeURIComponent(req.apiKey)}` : ''
    }`;

    const contents: Array<Record<string, unknown>> = [];
    for (const m of req.messages) {
      if (m.role === 'user') {
        contents.push({ role: 'user', parts: [{ text: m.content }] });
      } else if (m.role === 'assistant') {
        const parts: Array<Record<string, unknown>> = [];
        if (m.content) parts.push({ text: m.content });
        if (m.tool_calls) {
          for (const tc of m.tool_calls) {
            let args: unknown = {};
            try {
              args = JSON.parse(tc.function.arguments || '{}');
            } catch {
              args = {};
            }
            parts.push({ functionCall: { name: tc.function.name, args } });
          }
        }
        contents.push({ role: 'model', parts });
      } else if (m.role === 'tool') {
        contents.push({
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: m.tool_call_id || 'tool',
                response: { result: m.content },
              },
            },
          ],
        });
      }
    }

    const body: Record<string, unknown> = { contents };
    if (req.systemPrompt.trim()) {
      body.systemInstruction = { parts: [{ text: req.systemPrompt }] };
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

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini 接口返回 HTTP ${res.status}: ${errText.slice(0, 400)}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const toolCalls: LlmToolCall[] = [];
    let usage: LlmUsage | undefined;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        let ev: any;
        try {
          ev = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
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
            if (part.thought) {
              yield { type: 'thought-delta', text: part.text };
            } else {
              yield { type: 'text-delta', text: part.text };
            }
          }
          if (part.functionCall?.name) {
            toolCalls.push({
              id: `gemini_call_${Date.now()}_${toolCalls.length}`,
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args || {}),
            });
          }
        }
      }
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
    const base = provider.baseUrl.replace(/\/+$/, '');
    const url = `${base}/v1beta/models${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ''}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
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
    const normalized = model.trim().replace(/^[^/]+\//, '');
    for (const [pattern, size] of DEFAULT_CONTEXT_WINDOW_RULES) {
      if (pattern.test(normalized)) return size;
    }
    return 128_000;
  }

  stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    const format = req.provider.apiFormat || 'openai-compatible';
    const adapter = this.adapters.get(format);
    if (!adapter) {
      throw new Error(`未注册协议格式 "${format}" 对应的 LLM 适配器`);
    }
    return this.ctx.waterfall('llm/stream', req, () => adapter.stream(req));
  }

  async listModels(provider: DirectApiProvider, apiKey: string): Promise<string[]> {
    const format = provider.apiFormat || 'openai-compatible';
    const adapter = this.adapters.get(format);
    if (!adapter || !adapter.listModels) {
      throw new Error(`协议格式 "${format}" 暂不支持自动拉取模型列表`);
    }
    return await adapter.listModels(provider, apiKey);
  }
}
