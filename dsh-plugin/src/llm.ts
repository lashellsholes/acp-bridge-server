import type { Context } from '@deepseek-ai/cordis';
import {
  LlmAdapter,
  LlmError,
  type ContentBlock,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmModelReasoningInfo,
  type LlmProviderInfo,
  type LlmReasoningEffortInfo,
  type LlmResolvedModelInfo,
  type RequestMessage,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm';
import {
  AGENT_DISPLAY_NAMES,
  AcpBridgeClient,
  AcpBridgeHttpError,
  type BridgeApprovalMode,
  type BridgePendingPermission,
  type BridgePermissionMode,
  type BridgeProviderCapabilities,
  type BridgeSubagentRunRecord,
} from './client.js';
import type { BridgePermissionPolicy } from './subagent.js';

export interface AcpBridgeLlmOptions {
  readonly providerPrefix: string;
  readonly providerDisplayPrefix: string;
  readonly client: AcpBridgeClient;
  readonly configuredAgents: readonly string[];
  readonly permission: BridgePermissionPolicy;
  readonly timeoutMs: number;
  readonly contextWindow?: number;
  readonly defaultReasoningEffort?: string;
}

const DEFAULT_CONTEXT_WINDOW = 200_000;
const LOCAL_CAP_CACHE_TTL_MS = 30_000;

export const DEFAULT_REASONING_EFFORTS: readonly LlmReasoningEffortInfo[] = [
  { id: 'off', name: 'off', description: '关闭深度思考，优先快速响应' },
  { id: 'low', name: 'low', description: '低思考强度' },
  { id: 'medium', name: 'medium', description: '中等思考强度（均衡）' },
  { id: 'high', name: 'high', description: '高思考强度（适合复杂代码与排障）' },
  { id: 'xhigh', name: 'xhigh', description: '极高思考强度（目标代理不支持时自动回落至 high）' },
];

export function llmRouteForAgent(prefix: string, agentId: string): string {
  const cleanPrefix = prefix.trim().replace(/[-:]+$/, '') || 'acp-bridge';
  return `${cleanPrefix}-${agentId}`;
}

export function agentFromLlmRoute(route: string, prefix: string): string {
  const cleanPrefix = `${prefix.trim().replace(/[-:]+$/, '') || 'acp-bridge'}-`;
  if (route.startsWith(cleanPrefix)) {
    return route.slice(cleanPrefix.length);
  }
  return route;
}

function extractBlocksText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

export function buildBridgeChatPrompt(options: GenerateOptions): string {
  const turns: Array<{ role: 'user' | 'assistant'; text: string }> = [];

  for (const msg of options.messages) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    if (msg.role === 'user' && msg.source?.kind && msg.source.kind !== 'user') {
      continue;
    }
    const text = extractBlocksText(msg.content);
    if (!text) continue;
    turns.push({ role: msg.role, text });
  }

  const sections: string[] = [];
  if (options.system && options.system.trim()) {
    sections.push(options.system.trim());
  }

  if (turns.length === 0) {
    const fallback = options.messages
      .map((m: RequestMessage) => extractBlocksText(m.content))
      .filter(Boolean)
      .join('\n\n');
    if (fallback) sections.push(fallback);
    return sections.join('\n\n').trim();
  }

  if (turns.length === 1 && turns[0].role === 'user') {
    sections.push(turns[0].text);
    return sections.join('\n\n').trim();
  }

  const latest = turns[turns.length - 1];
  const prior = turns.slice(0, -1);
  if (prior.length > 0) {
    const historyLines = prior.map((t) =>
      t.role === 'user' ? `User:\n${t.text}` : `Assistant:\n${t.text}`,
    );
    sections.push(`Conversation history:\n\n${historyLines.join('\n\n---\n\n')}`);
  }
  sections.push(
    latest.role === 'user' ? `Current user request:\n${latest.text}` : latest.text,
  );
  return sections.join('\n\n').trim();
}

function formatPermissionDetail(cliId: string, perm: BridgePendingPermission, isReadonlyMode: boolean): {
  reason: string;
  displayReason: { en: string; zh: string };
} {
  let rawPreview = '';
  if (perm.rawInput !== undefined && perm.rawInput !== null) {
    try {
      const serialized =
        typeof perm.rawInput === 'string' ? perm.rawInput : JSON.stringify(perm.rawInput);
      rawPreview = serialized.length > 400 ? `${serialized.slice(0, 400)}...` : serialized;
    } catch {
      rawPreview = '';
    }
  }
  const detail = rawPreview ? `${perm.title} — ${rawPreview}` : perm.title;
  const en = isReadonlyMode
    ? `[Read-only session] Local ACP agent "${cliId}" requested "${perm.kind}": ${detail}`
    : `Local ACP agent "${cliId}" requested "${perm.kind}": ${detail}`;
  const zh = isReadonlyMode
    ? `【当前会话为只读模式】本地代理「${cliId}」请求执行「${perm.kind}」操作：${detail}`
    : `本地代理「${cliId}」请求执行「${perm.kind}」操作：${detail}`;
  return { reason: en, displayReason: { en, zh } };
}

function mapBridgeErrorToLlmError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  if (err instanceof AcpBridgeHttpError) {
    switch (err.category) {
      case 'aborted':
        return new LlmError(err.message, 'ABORTED', { cause: err });
      case 'auth':
        return new LlmError(err.message, 'AUTH', { cause: err, status: err.status });
      case 'timeout':
        return new LlmError(err.message, 'TIMEOUT', { cause: err });
      case 'network':
        return new LlmError(err.message, 'TRANSPORT', { cause: err });
      case 'http':
      default:
        return new LlmError(err.message, 'SERVER', {
          cause: err,
          ...(err.status > 0 ? { status: err.status } : {}),
        });
    }
  }
  const message = err instanceof Error ? err.message : String(err);
  return new LlmError(message, 'SERVER', { cause: err });
}

class AsyncChunkQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;
  private failure: unknown = undefined;
  private hasFailure = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter({ value: undefined as unknown as T, done: true });
    }
  }

  fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.failure = error;
    this.hasFailure = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter({ value: undefined as unknown as T, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()!;
        continue;
      }
      if (this.closed) {
        if (this.hasFailure) throw this.failure;
        return;
      }
      const next = await new Promise<IteratorResult<T>>((resolve) => {
        this.waiters.push(resolve);
      });
      if (next.done) {
        if (this.hasFailure) throw this.failure;
        return;
      }
      yield next.value;
    }
  }
}

export class AcpBridgeLlmAdapter extends LlmAdapter {
  private readonly contextWindow: number;
  private readonly capCache = new Map<string, { at: number; caps: BridgeProviderCapabilities }>();

  constructor(
    private readonly ctx: Context,
    private readonly opts: AcpBridgeLlmOptions,
  ) {
    super();
    this.contextWindow = opts.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const cliId = agentFromLlmRoute(provider, this.opts.providerPrefix);
    const cliLabel = AGENT_DISPLAY_NAMES[cliId.toLowerCase()] ?? cliId;
    return {
      id: provider,
      name: `${this.opts.providerDisplayPrefix} · ${cliLabel}`,
    };
  }

  private async fetchCapabilities(
    cliId: string,
    signal?: AbortSignal,
  ): Promise<BridgeProviderCapabilities | null> {
    const cached = this.capCache.get(cliId);
    if (cached && Date.now() - cached.at < LOCAL_CAP_CACHE_TTL_MS) {
      return cached.caps;
    }
    try {
      const lookupSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000);
      const caps = await this.opts.client.getProviderCapabilities(cliId, { signal: lookupSignal });
      this.capCache.set(cliId, { at: Date.now(), caps });
      return caps;
    } catch {
      return cached?.caps ?? null;
    }
  }

  private buildReasoningFromCaps(caps: BridgeProviderCapabilities | null): LlmModelReasoningInfo {
    if (caps && caps.efforts.length > 0) {
      const efforts: LlmReasoningEffortInfo[] = caps.efforts.map((e) => ({
        id: e.id,
        name: e.name,
        ...(e.description ? { description: e.description } : {}),
      }));
      const preferredDefault =
        caps.defaultEffort && efforts.some((e) => e.id === caps.defaultEffort)
          ? caps.defaultEffort
          : this.opts.defaultReasoningEffort &&
              efforts.some((e) => e.id === this.opts.defaultReasoningEffort)
            ? this.opts.defaultReasoningEffort
            : efforts[0].id;
      return {
        efforts,
        defaultEffort: preferredDefault,
      };
    }

    const defaultEffort = this.opts.defaultReasoningEffort?.trim();
    const validDefault =
      defaultEffort && DEFAULT_REASONING_EFFORTS.some((e) => e.id === defaultEffort)
        ? defaultEffort
        : 'medium';
    return {
      efforts: DEFAULT_REASONING_EFFORTS,
      defaultEffort: validDefault,
    };
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const cliId = agentFromLlmRoute(provider, this.opts.providerPrefix);
    const cliLabel = AGENT_DISPLAY_NAMES[cliId.toLowerCase()] ?? cliId;
    const caps = await this.fetchCapabilities(cliId);

    if (!caps) {
      return [
        {
          provider,
          id: 'default',
          name: `${cliLabel} (默认)`,
          description: `via acp-bridge-server (${this.opts.client.baseUrl})`,
          inputModalities: ['text'],
        },
      ];
    }

    if (!caps.available) {
      return [
        {
          provider,
          id: 'default',
          name: cliLabel,
          description: '本机尚未安装或检测到该 CLI 二进制',
          inputModalities: ['text'],
          badge: { text: { en: 'CLI Not Found', zh: '未检测到 CLI' }, tone: 'warning' },
        },
      ];
    }

    if (caps.models.length > 0) {
      return caps.models.map((m) => ({
        provider,
        id: m.id,
        name: m.name,
        ...(m.description ? { description: m.description } : {}),
        inputModalities: ['text'],
        badge:
          caps.currentModel && m.id === caps.currentModel
            ? { text: { en: 'Default', zh: '默认' }, tone: 'success' }
            : { text: { en: 'Ready', zh: '已就绪' }, tone: 'info' },
      }));
    }

    return [
      {
        provider,
        id: 'default',
        name: `${cliLabel} (默认)`,
        ...(caps.detectedBinary ? { description: caps.detectedBinary } : {}),
        inputModalities: ['text'],
        badge: { text: { en: 'Ready', zh: '已就绪' }, tone: 'success' },
      },
    ];
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const cliId = agentFromLlmRoute(provider, this.opts.providerPrefix);
    const cliLabel = AGENT_DISPLAY_NAMES[cliId.toLowerCase()] ?? cliId;
    const caps = await this.fetchCapabilities(cliId, signal);
    const matched = caps?.models.find((m) => m.id === model);

    return {
      provider,
      id: model,
      name: matched?.name ?? (model === 'default' ? `${cliLabel} (默认)` : model),
      ...(matched?.description ? { description: matched.description } : {}),
      inputModalities: ['text'],
      context: { contextWindow: this.contextWindow },
      reasoning: this.buildReasoningFromCaps(caps),
    };
  }

  private resolveSessionContext(options: GenerateOptions): {
    agent?: { session: unknown };
    cwd: string;
    permissionMode: BridgePermissionMode;
    approvalMode: BridgeApprovalMode;
    readonly: boolean;
  } {
    const agentsService = this.ctx.get('agents');
    const agent = options.sessionId ? agentsService?.get(options.sessionId) : undefined;
    const session = agent?.session ?? (options.sessionId ? this.ctx.get('sessions')?.get?.(options.sessionId) : undefined);

    // Resolve active session cwd
    let cwd = process.cwd();
    const wdService = this.ctx.get('workingDirectory');
    if (wdService && session) {
      try {
        const projected = wdService.get(session);
        if (typeof projected === 'string' && projected.trim()) cwd = projected.trim();
      } catch {
        // ignore
      }
    } else if (wdService?.defaultDirectory?.trim()) {
      cwd = wdService.defaultDirectory.trim();
    }

    // Auxiliary model calls (e.g. session title) always stay strictly read-only without prompting
    if (options.purpose) {
      return {
        agent,
        cwd,
        permissionMode: 'read-only',
        approvalMode: 'readonly-reject',
        readonly: true,
      };
    }

    const sandboxService = this.ctx.get('sandboxPolicy');
    const approvalService = this.ctx.get('approval');

    let sandboxMode: BridgePermissionMode =
      this.opts.permission === 'reject' ? 'read-only' : 'workspace-write';
    if (sandboxService) {
      try {
        sandboxMode = sandboxService.resolve(session ? { session } : undefined).mode;
      } catch {
        sandboxMode = sandboxService.defaultMode ?? sandboxMode;
      }
    }

    let approvalPolicy: 'ask' | 'never' = 'ask';
    if (approvalService) {
      try {
        approvalPolicy =
          (session ? approvalService.overrideOf(session) : undefined) ??
          approvalService.config?.policy ??
          'ask';
      } catch {
        approvalPolicy = 'ask';
      }
    }

    if (sandboxMode === 'danger-full-access') {
      return {
        agent,
        cwd,
        permissionMode: 'danger-full-access',
        approvalMode: 'auto-allow',
        readonly: false,
      };
    }

    const canPromptInteractively = Boolean(approvalPolicy === 'ask' && agent && approvalService);
    if (sandboxMode === 'read-only') {
      return {
        agent,
        cwd,
        permissionMode: 'read-only',
        approvalMode: canPromptInteractively ? 'interactive' : 'readonly-reject',
        readonly: true,
      };
    }

    // workspace-write
    return {
      agent,
      cwd,
      permissionMode: 'workspace-write',
      approvalMode: canPromptInteractively ? 'interactive' : 'auto-allow',
      readonly: false,
    };
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.signal?.aborted) {
      throw new LlmError('Request aborted before starting', 'ABORTED');
    }

    const prompt = buildBridgeChatPrompt(options);
    if (!prompt) {
      throw new LlmError('Cannot call acp-bridge model with an empty prompt', 'INVALID_REQUEST');
    }

    const cliId = agentFromLlmRoute(options.provider, this.opts.providerPrefix);
    const { agent, cwd, permissionMode, approvalMode, readonly } = this.resolveSessionContext(options);

    let spawned: BridgeSubagentRunRecord;
    try {
      spawned = await this.opts.client.spawnSubagent(
        {
          providerId: cliId,
          task: prompt,
          role: '',
          cwd,
          readonly,
          permissionMode,
          approvalMode,
          ...(options.model && options.model !== 'default' ? { model: options.model } : {}),
          ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          timeoutMs: this.opts.timeoutMs,
          rawPrompt: true,
        },
        options.signal,
      );
    } catch (err) {
      throw mapBridgeErrorToLlmError(err);
    }

    const remoteRunId = spawned.id;
    const queue = new AsyncChunkQueue<StreamChunk>();
    const approvalService = this.ctx.get('approval');
    const handledPermissionIds = new Set<string>();

    let nextBlockIndex = 0;
    let reasoningIndex: number | null = null;
    let reasoningClosed = false;
    let reasoningLen = 0;
    let reasoningFull = '';
    let seenToolCount = 0;

    let textIndex: number | null = null;
    let textClosed = false;
    let textLen = 0;
    let textFull = '';

    const pushReasoning = (delta: string): void => {
      if (!delta) return;
      if (reasoningIndex === null) {
        reasoningIndex = nextBlockIndex++;
        queue.push({ type: 'block-start', index: reasoningIndex, blockType: 'reasoning' });
      }
      reasoningFull += delta;
      queue.push({ type: 'reasoning-delta', index: reasoningIndex, text: delta });
    };

    const handlePendingPermission = (perm: BridgePendingPermission | null | undefined): void => {
      if (!perm || handledPermissionIds.has(perm.requestId)) return;
      handledPermissionIds.add(perm.requestId);

      void (async () => {
        if (!agent || !approvalService) {
          await this.opts.client.respondPermission(
            remoteRunId,
            perm.requestId,
            permissionMode === 'read-only' ? 'reject' : 'allow',
          );
          return;
        }
        const { reason, displayReason } = formatPermissionDetail(
          cliId,
          perm,
          permissionMode === 'read-only',
        );
        try {
          const outcome = await approvalService.request({
            agent,
            toolName: `${cliId}:${perm.title}`,
            reason,
            displayReason,
            signal: options.signal,
          });
          if (outcome === 'allowed-once') {
            await this.opts.client.respondPermission(remoteRunId, perm.requestId, 'allow');
          } else if (outcome === 'cancelled') {
            await this.opts.client.respondPermission(remoteRunId, perm.requestId, 'cancel');
          } else {
            await this.opts.client.respondPermission(remoteRunId, perm.requestId, 'reject');
          }
        } catch (err) {
          this.ctx.logger.warn(
            `dsh-plugin-acp-bridge: interactive approval request failed (${perm.requestId}): ${err instanceof Error ? err.message : String(err)}`,
          );
          await this.opts.client.respondPermission(remoteRunId, perm.requestId, 'reject');
        }
      })();
    };

    const emitDeltas = (record: BridgeSubagentRunRecord): void => {
      handlePendingPermission(record.pendingPermission);

      if (record.thought.length > reasoningLen) {
        const delta = record.thought.slice(reasoningLen);
        reasoningLen = record.thought.length;
        if (!reasoningClosed) pushReasoning(delta);
      }

      if (record.toolCalls.length > seenToolCount && !reasoningClosed) {
        for (let i = seenToolCount; i < record.toolCalls.length; i++) {
          const tc = record.toolCalls[i];
          if (tc?.name) {
            pushReasoning(`\n[工具调用] ${tc.name}\n`);
          }
        }
        seenToolCount = record.toolCalls.length;
      }

      if (record.output.length > textLen) {
        if (reasoningIndex !== null && !reasoningClosed) {
          reasoningClosed = true;
          queue.push({
            type: 'block-end',
            index: reasoningIndex,
            block: { type: 'reasoning', text: reasoningFull },
          });
        }
        const delta = record.output.slice(textLen);
        textLen = record.output.length;
        textFull = record.output;
        if (textIndex === null) {
          textIndex = nextBlockIndex++;
          queue.push({ type: 'block-start', index: textIndex, blockType: 'text' });
        }
        queue.push({ type: 'text-delta', index: textIndex, text: delta });
      }
    };

    const closeOpenBlocks = (): void => {
      if (reasoningIndex !== null && !reasoningClosed) {
        reasoningClosed = true;
        queue.push({
          type: 'block-end',
          index: reasoningIndex,
          block: { type: 'reasoning', text: reasoningFull },
        });
      }
      if (textIndex !== null && !textClosed) {
        textClosed = true;
        queue.push({
          type: 'block-end',
          index: textIndex,
          block: { type: 'text', text: textFull },
        });
      }
    };

    const onAbort = (): void => {
      void this.opts.client.cancelSubagent(remoteRunId);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const pumpPromise = (async () => {
      try {
        emitDeltas(spawned);
        const finalRecord = await this.opts.client.waitSubagent(remoteRunId, {
          signal: options.signal,
          timeoutMs: this.opts.timeoutMs,
          onUpdate: emitDeltas,
        });
        emitDeltas(finalRecord);
        closeOpenBlocks();

        if (finalRecord.usage) {
          const inputTokens = finalRecord.usage.inputTokens ?? 0;
          const outputTokens = finalRecord.usage.outputTokens ?? 0;
          const totalTokens = finalRecord.usage.totalTokens;
          if (inputTokens > 0 || outputTokens > 0 || (totalTokens !== undefined && totalTokens > 0)) {
            queue.push({
              type: 'usage',
              usage: {
                inputTokens,
                outputTokens,
                ...(totalTokens !== undefined ? { totalTokens } : {}),
              },
            });
          }
        }

        if (finalRecord.status === 'completed') {
          if (textIndex === null && reasoningIndex === null) {
            queue.push({
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  message: `Remote ACP agent "${finalRecord.providerId}" completed with empty output`,
                  code: 'EMPTY_RESPONSE',
                },
              },
            });
          } else {
            queue.push({ type: 'finish', reason: { kind: 'stop' } });
          }
        } else if (finalRecord.status === 'cancelled' || options.signal?.aborted) {
          queue.push({
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: {
                message: finalRecord.error || 'Request aborted',
                code: 'ABORTED',
              },
            },
          });
        } else {
          queue.push({
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                message: finalRecord.error || `Remote ACP agent "${finalRecord.providerId}" failed`,
                code: 'SERVER',
              },
            },
          });
        }
        queue.close();
      } catch (err) {
        closeOpenBlocks();
        if (options.signal?.aborted || (err instanceof AcpBridgeHttpError && err.category === 'aborted')) {
          queue.push({
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: { message: 'Request aborted', code: 'ABORTED' },
            },
          });
          queue.close();
          return;
        }
        queue.fail(mapBridgeErrorToLlmError(err));
      } finally {
        options.signal?.removeEventListener('abort', onAbort);
      }
    })();

    try {
      for await (const chunk of queue) {
        yield chunk;
      }
      await pumpPromise;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      if (options.signal?.aborted) {
        void this.opts.client.cancelSubagent(remoteRunId);
      }
    }
  }
}
