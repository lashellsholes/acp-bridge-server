import crypto from 'node:crypto';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { Context, Service } from '@deepseek-ai/cordis';
import {
  findEffortConfigOption,
  findModeConfigOption,
  findModelConfigOption,
  flattenConfigOptions,
} from '../acp-config-options.js';
import { AcpRpcClient } from '../acp-rpc-client.js';
import {
  resolveDirectApiKey,
  validateAllowedCwd,
} from '../config.js';
import { runDirectAgentLoop } from '../direct-agent-loop.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { StdioAcpTransport } from '../transport.js';
import type { DirectApiProvider, ProviderConfig, StdioProvider } from '../types.js';
import {
  buildAcpPermissionOutcome,
  extractToolCallLocations,
  extractToolCallName,
  isPermissionRequestMutating,
} from './acp-service.js';
import {
  classifySubagentRequestPaths,
  evaluateSubagentPermissionFallback,
  isStdioModeSafeForRun,
  resolveStdioSubagentMode,
  verifySubagentAllowDecision,
} from './subagent-policy.js';
import type {
  LlmMessage,
  PendingPermissionInfo,
  SubagentApprovalMode,
  SubagentOrchestratorOptions,
  SubagentPermissionMode,
  SubagentRunRecord,
  SubagentRunStatus,
  SubagentSpawnRequest,
} from './types.js';

const SUBAGENT_META_TOOLS = new Set([
  'spawn_subagent',
  'wait_subagent',
  'list_subagents',
  'cancel_subagent',
]);

const DEFAULT_OPTIONS: SubagentOrchestratorOptions = {
  maxConcurrent: 4,
  defaultTimeoutMs: 180_000,
  allowExternalCliSubagents: true,
  defaultReadonly: true,
  maxDirectSteps: 8,
};

const MAX_SUBAGENT_OUTPUT_CHARS = 512 * 1024;
const MAX_SUBAGENT_THOUGHT_CHARS = 512 * 1024;
const MAX_SUBAGENT_TOOL_CALLS = 500;
const KEEP_FULL_THOUGHT_COMPLETED_RUNS = 20;
const SUBAGENT_SUMMARY_TEXT_THRESHOLD = 4096;
const SUBAGENT_SUMMARY_TOOL_CALL_THRESHOLD = 20;

interface PendingPermissionResolver {
  info: PendingPermissionInfo;
  resolve: (decision: { outcome: 'allow' | 'reject' | 'cancel'; optionId?: string }) => void;
}

interface InternalSubagentRun {
  record: SubagentRunRecord;
  provider: ProviderConfig;
  maxSteps: number;
  timeoutMs: number;
  rawPrompt: boolean;
  reasoningEffort?: string;
  permissionMode: SubagentPermissionMode;
  approvalMode: SubagentApprovalMode;
  pendingPermissions: Map<string, PendingPermissionResolver>;
  abort: AbortController;
  donePromise: Promise<SubagentRunRecord>;
  resolveDone: (rec: SubagentRunRecord) => void;
  lastBroadcastAt: number;
  broadcastTimer: ReturnType<typeof setTimeout> | null;
  broadcastSeq: number;
  lastBroadcastOutputLen: number;
  lastBroadcastThoughtLen: number;
  lastBroadcastToolCallsSig: string;
  lastSummaryDigest: string;
  outputTruncated: boolean;
  thoughtTruncated: boolean;
  deleted: boolean;
}

export type SubagentStreamFormat = 'full' | 'delta' | 'summary';

type SubagentSubscriber = (
  run: SubagentRunRecord,
  serializedSseFrame?: string,
  deltaSseFrame?: string,
) => void;

interface SubscriberEntry {
  cb: SubagentSubscriber;
  format: SubagentStreamFormat;
  onClose?: () => void;
  skipSseFrame?: boolean;
}

function appendBoundedBuffer(
  current: string,
  chunk: string,
  maxChars: number,
  alreadyTruncated: boolean,
  label: string,
): { next: string; truncated: boolean } {
  if (alreadyTruncated || !chunk) {
    return { next: current, truncated: alreadyTruncated };
  }
  if (current.length + chunk.length <= maxChars) {
    return { next: current + chunk, truncated: false };
  }
  const remain = Math.max(0, maxChars - current.length);
  const head = current + (remain > 0 ? chunk.slice(0, remain) : '');
  const notice = `\n\n... [${label}已达 ${Math.round(maxChars / 1024)}KB 上限，后续内容已截断]`;
  return { next: head + notice, truncated: true };
}

function cloneRecord(rec: SubagentRunRecord): SubagentRunRecord {
  return {
    ...rec,
    toolCalls: rec.toolCalls.map((t) => ({ ...t })),
    usage: rec.usage ? { ...rec.usage } : undefined,
    pendingPermission: rec.pendingPermission
      ? {
          ...rec.pendingPermission,
          options: rec.pendingPermission.options.map((o) => ({ ...o })),
        }
      : null,
  };
}

export function toSubagentMetadataRecord(rec: SubagentRunRecord): SubagentRunRecord {
  return {
    ...rec,
    output: '',
    thought: '',
    toolCalls: [],
    outputLength: rec.outputLength ?? rec.output.length,
    thoughtLength: rec.thoughtLength ?? rec.thought.length,
    toolCallCount: rec.toolCallCount ?? rec.toolCalls.length,
    summaryOnly: true,
    usage: rec.usage ? { ...rec.usage } : undefined,
    pendingPermission: rec.pendingPermission
      ? {
          ...rec.pendingPermission,
          options: rec.pendingPermission.options.map((o) => ({ ...o })),
        }
      : null,
  };
}

/**
 * Returns a lightweight summary ONLY for large immutable terminal runs (F-05).
 * Active (`queued`/`running`) and small terminal runs always return the full record
 * so live `subagent_delta` frames can never race against a `summaryOnly` card.
 */
export function toSubagentSummaryRecord(rec: SubagentRunRecord): SubagentRunRecord {
  const isTerminal =
    rec.status === 'completed' || rec.status === 'failed' || rec.status === 'cancelled';
  const isLarge =
    rec.output.length > SUBAGENT_SUMMARY_TEXT_THRESHOLD ||
    rec.thought.length > SUBAGENT_SUMMARY_TEXT_THRESHOLD ||
    rec.toolCalls.length > SUBAGENT_SUMMARY_TOOL_CALL_THRESHOLD;
  if (!isTerminal || !isLarge) {
    return cloneRecord(rec);
  }
  return toSubagentMetadataRecord(rec);
}

function computeToolCallsSignature(toolCalls: Array<{ name: string; status: string }>): string {
  if (toolCalls.length === 0) return '';
  let sig = String(toolCalls.length);
  for (let i = 0; i < toolCalls.length; i++) {
    sig += `\0${toolCalls[i].name}\x01${toolCalls[i].status}`;
  }
  return sig;
}

function computeSummaryDigest(rec: SubagentRunRecord): string {
  const lastTool = rec.toolCalls.length > 0 ? rec.toolCalls[rec.toolCalls.length - 1] : null;
  return [
    rec.status,
    rec.pendingPermission?.requestId ?? '',
    String(rec.toolCalls.length),
    lastTool ? `${lastTool.name}:${lastTool.status}` : '',
    rec.error ?? '',
    rec.startedAt ?? '',
    rec.finishedAt ?? '',
  ].join('\0');
}

export class SubagentsService extends Service {
  private options: SubagentOrchestratorOptions = { ...DEFAULT_OPTIONS };
  private readonly runs = new Map<string, InternalSubagentRun>();
  private readonly queue: string[] = [];
  private activeCount = 0;
  private readonly globalSubscribers = new Set<SubscriberEntry>();
  private readonly runSubscribers = new Map<string, Set<SubscriberEntry>>();
  private updateListenerCount = 0;
  private bypassListenerTrack = false;

  constructor(ctx: Context) {
    super(ctx, 'subagents');
    this.ctx.effect(() => () => this.cancelAll(), 'subagents.cancelAll');
    const self = this;
    // Track `subagent/updated` / `internal/dispatch` listeners via Cordis public `internal/listener` hook
    // instead of probing private `ctx.events._hooks` internals (F-30).
    this.ctx.on(
      'internal/listener',
      function (this: Context, eventName: string | symbol, listener: any, options: any) {
        if (self.bypassListenerTrack) return;
        if (eventName !== 'subagent/updated' && eventName !== 'internal/dispatch') return;
        self.bypassListenerTrack = true;
        let innerDispose!: () => boolean;
        try {
          innerDispose = this.on(eventName as any, listener, options);
        } finally {
          self.bypassListenerTrack = false;
        }
        let active = true;
        self.updateListenerCount += 1;
        const untrack = () => {
          if (!active) return;
          active = false;
          self.updateListenerCount = Math.max(0, self.updateListenerCount - 1);
        };
        const disposeTrack = this.effect(() => () => untrack(), 'subagents.trackListener');
        return () => {
          untrack();
          disposeTrack();
          return innerDispose();
        };
      } as any,
      { global: true },
    );
  }

  getOptions(): SubagentOrchestratorOptions {
    return { ...this.options };
  }

  configure(patch: Partial<SubagentOrchestratorOptions>): SubagentOrchestratorOptions {
    this.options = {
      ...this.options,
      ...patch,
      maxConcurrent: Math.max(1, Math.min(16, patch.maxConcurrent ?? this.options.maxConcurrent)),
      defaultTimeoutMs: Math.max(
        5000,
        Math.min(1_800_000, patch.defaultTimeoutMs ?? this.options.defaultTimeoutMs),
      ),
      maxDirectSteps: Math.max(1, Math.min(24, patch.maxDirectSteps ?? this.options.maxDirectSteps)),
    };
    this.drainQueue();
    return this.getOptions();
  }

  resetOptions(): void {
    this.options = { ...DEFAULT_OPTIONS };
  }

  subscribe(
    cb: SubagentSubscriber,
    runId?: string,
    opts?: { format?: SubagentStreamFormat; onClose?: () => void; skipSseFrame?: boolean },
  ): () => void {
    const format: SubagentStreamFormat =
      opts?.format === 'delta' ? 'delta' : opts?.format === 'summary' ? 'summary' : 'full';
    const entry: SubscriberEntry = {
      cb,
      format,
      onClose: opts?.onClose,
      skipSseFrame: opts?.skipSseFrame,
    };
    const filterId = runId?.trim();
    if (filterId) {
      let set = this.runSubscribers.get(filterId);
      if (!set) {
        set = new Set();
        this.runSubscribers.set(filterId, set);
      }
      set.add(entry);
      return () => {
        const cur = this.runSubscribers.get(filterId);
        if (!cur) return;
        cur.delete(entry);
        if (cur.size === 0) this.runSubscribers.delete(filterId);
      };
    }
    this.globalSubscribers.add(entry);
    return () => {
      this.globalSubscribers.delete(entry);
    };
  }

  private closeRunSubscribers(runId: string): void {
    const subs = this.runSubscribers.get(runId);
    if (!subs || subs.size === 0) {
      this.runSubscribers.delete(runId);
      return;
    }
    this.runSubscribers.delete(runId);
    for (const entry of subs) {
      try {
        entry.onClose?.();
      } catch {
        // ignore subscriber cleanup errors
      }
    }
  }

  getActiveCount(): number {
    return this.activeCount + this.queue.length;
  }

  private appendOutput(run: InternalSubagentRun, text: string): void {
    const res = appendBoundedBuffer(
      run.record.output,
      text,
      MAX_SUBAGENT_OUTPUT_CHARS,
      run.outputTruncated,
      '子代理输出',
    );
    run.record.output = res.next;
    run.outputTruncated = res.truncated;
  }

  private appendThought(run: InternalSubagentRun, text: string): void {
    const res = appendBoundedBuffer(
      run.record.thought,
      text,
      MAX_SUBAGENT_THOUGHT_CHARS,
      run.thoughtTruncated,
      '子代理思考',
    );
    run.record.thought = res.next;
    run.thoughtTruncated = res.truncated;
  }

  private pruneOldCompletedThoughts(): void {
    const finished = Array.from(this.runs.values())
      .filter(
        (r) =>
          r.record.status === 'completed' ||
          r.record.status === 'failed' ||
          r.record.status === 'cancelled',
      )
      .sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt));
    for (let i = KEEP_FULL_THOUGHT_COMPLETED_RUNS; i < finished.length; i++) {
      if (finished[i].record.thought.length > 0) {
        finished[i].record.thought = '';
      }
    }
  }

  private clearBroadcastTimer(run: InternalSubagentRun): void {
    if (run.broadcastTimer) {
      clearTimeout(run.broadcastTimer);
      run.broadcastTimer = null;
    }
  }

  hasUpdateSubscribers(): boolean {
    return (
      this.globalSubscribers.size > 0 ||
      this.runSubscribers.size > 0 ||
      this.updateListenerCount > 0
    );
  }

  private hasSubagentUpdatedListeners(): boolean {
    return this.updateListenerCount > 0;
  }

  private broadcast(run: InternalSubagentRun, force = false): void {
    if (run.deleted) {
      this.clearBroadcastTimer(run);
      return;
    }
    const now = Date.now();
    const elapsed = now - run.lastBroadcastAt;
    if (!force && elapsed < 120) {
      if (!run.broadcastTimer) {
        run.broadcastTimer = setTimeout(() => {
          run.broadcastTimer = null;
          this.broadcast(run, true);
        }, Math.max(10, 120 - elapsed));
        run.broadcastTimer.unref?.();
      }
      return;
    }
    this.clearBroadcastTimer(run);
    run.lastBroadcastAt = now;
    run.broadcastSeq += 1;
    run.record.broadcastSeq = run.broadcastSeq;

    const targeted = this.runSubscribers.get(run.record.id);
    const hasSubscribers =
      this.globalSubscribers.size > 0 || Boolean(targeted && targeted.size > 0);
    const hasUpdatedListeners = this.hasSubagentUpdatedListeners();

    const outputOffset = run.lastBroadcastOutputLen;
    const thoughtOffset = run.lastBroadcastThoughtLen;
    const isTerminal =
      run.record.status === 'completed' ||
      run.record.status === 'failed' ||
      run.record.status === 'cancelled';
    const isFirstFrame = run.broadcastSeq === 1;
    const summaryDigest = computeSummaryDigest(run.record);
    const summaryChanged = isFirstFrame || isTerminal || summaryDigest !== run.lastSummaryDigest;
    run.lastSummaryDigest = summaryDigest;

    if (!hasSubscribers && !hasUpdatedListeners) {
      run.lastBroadcastOutputLen = run.record.output.length;
      run.lastBroadcastThoughtLen = run.record.thought.length;
      run.lastBroadcastToolCallsSig = computeToolCallsSignature(run.record.toolCalls);
      return;
    }

    let needFull = false;
    let needDelta = false;
    let needSummary = false;
    let needSummaryFrame = false;
    if (hasSubscribers) {
      const inspectSet = (set: Set<SubscriberEntry>) => {
        for (const entry of set) {
          if (entry.format === 'summary') {
            if (summaryChanged) {
              needSummary = true;
              if (!entry.skipSseFrame) needSummaryFrame = true;
            }
          } else if (entry.format === 'delta' && !isTerminal && !isFirstFrame) {
            needDelta = true;
          } else {
            needFull = true;
          }
        }
      };
      inspectSet(this.globalSubscribers);
      if (targeted) inspectSet(targeted);
    }

    const toolCallsSig = computeToolCallsSignature(run.record.toolCalls);
    const toolCallsChanged = toolCallsSig !== run.lastBroadcastToolCallsSig;
    run.lastBroadcastToolCallsSig = toolCallsSig;

    const outputDelta = needDelta ? run.record.output.slice(outputOffset) : '';
    const thoughtDelta = needDelta ? run.record.thought.slice(thoughtOffset) : '';
    run.lastBroadcastOutputLen = run.record.output.length;
    run.lastBroadcastThoughtLen = run.record.thought.length;

    const snap = hasUpdatedListeners || needFull ? cloneRecord(run.record) : undefined;
    if (hasUpdatedListeners && snap) {
      try {
        this.ctx.emit('subagent/updated', snap);
      } catch (err) {
        const detail =
          err instanceof AggregateError && err.errors.length > 0
            ? err.errors.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')
            : err instanceof Error
              ? err.message
              : String(err);
        try {
          this.ctx.acp?.emitDiag(run.record.providerId, {
            stream: 'stderr',
            text: `[subagent/updated listener error] ${detail}`,
            ts: Date.now(),
          });
        } catch {
          // ignore faulty diag listeners
        }
      }
    }
    if (!hasSubscribers || (!needFull && !needDelta && !needSummary)) {
      return;
    }

    const fullFrame =
      needFull && snap ? `event: subagent\ndata: ${JSON.stringify(snap)}\n\n` : undefined;
    const summarySnap = needSummary ? toSubagentMetadataRecord(run.record) : undefined;
    const summaryFrame =
      summarySnap && needSummaryFrame
        ? `event: subagent\ndata: ${JSON.stringify(summarySnap)}\n\n`
        : undefined;
    const rec = run.record;
    const deltaFrame = needDelta
      ? `event: subagent_delta\ndata: ${JSON.stringify({
          id: rec.id,
          seq: run.broadcastSeq,
          status: rec.status,
          outputOffset,
          outputDelta,
          thoughtOffset,
          thoughtDelta,
          ...(toolCallsChanged ? { toolCalls: rec.toolCalls } : {}),
          outputLength: rec.output.length,
          thoughtLength: rec.thought.length,
          toolCallCount: rec.toolCalls.length,
          usage: rec.usage,
          pendingPermission: rec.pendingPermission ?? null,
          error: rec.error ?? null,
          startedAt: rec.startedAt ?? null,
          finishedAt: rec.finishedAt ?? null,
          durationMs: rec.durationMs ?? null,
        })}\n\n`
      : undefined;

    const dispatch = (set: Set<SubscriberEntry>) => {
      for (const entry of set) {
        try {
          if (entry.format === 'summary') {
            if (summarySnap) {
              entry.cb(summarySnap, entry.skipSseFrame ? undefined : summaryFrame, undefined);
            }
          } else if (entry.format === 'delta' && deltaFrame) {
            entry.cb(snap ?? rec, undefined, deltaFrame);
          } else if (snap) {
            entry.cb(snap, fullFrame, undefined);
          }
        } catch {
          // ignore broken SSE subscriber
        }
      }
    };
    dispatch(this.globalSubscribers);
    if (targeted) {
      dispatch(targeted);
    }
  }

  listTargetProviders() {
    return this.ctx.providers
      .listPublicProviders()
      .filter((p) => p.enabled && p.status.available)
      .filter((p) => p.kind === 'direct-api' || this.options.allowExternalCliSubagents)
      .map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        defaultModel: p.kind === 'direct-api' ? p.defaultModel : undefined,
        models: p.kind === 'direct-api' ? p.models : [],
      }));
  }

  private resolveTargetProvider(requestedId?: string): ProviderConfig {
    const cfg = this.ctx.providers.getConfig();
    if (requestedId && requestedId.trim()) {
      const normalized = requestedId.trim();
      const found = this.ctx.providers.getProviderRaw(normalized);
      if (!found) throw notFound(`子代理目标服务 "${requestedId}" 不存在`);
      if (!found.enabled) {
        throw forbidden(`Provider "${found.id}" 已被禁用，无法作为子代理启动`);
      }
      if (found.kind === 'stdio' && !this.options.allowExternalCliSubagents) {
        throw badRequest('当前插件配置已禁止使用外部 CLI 作为子代理，请选用直连 API 服务或在插件配置中开启');
      }
      return found;
    }

    // Prefer an available direct-api provider first (fast & isolated), else default or first available stdio provider
    const publics = this.ctx.providers.listPublicProviders().filter((p) => p.enabled && p.status.available);
    const direct = publics.find((p) => p.kind === 'direct-api');
    if (direct) {
      const raw = this.ctx.providers.getProviderRaw(direct.id);
      if (raw) return raw;
    }
    if (this.options.allowExternalCliSubagents) {
      const defRaw = cfg.defaultProviderId ? this.ctx.providers.getProviderRaw(cfg.defaultProviderId) : undefined;
      if (defRaw && publics.some((p) => p.id === defRaw.id)) return defRaw;
      const first = publics[0];
      if (first) {
        const raw = this.ctx.providers.getProviderRaw(first.id);
        if (raw) return raw;
      }
    }
    throw badRequest('未找到可用的子代理目标服务，请先在设置中配置至少一个可用的直连 API 或已登录 CLI 服务');
  }

  spawn(req: SubagentSpawnRequest): SubagentRunRecord {
    const task = String(req.task || '').trim();
    if (!task) throw badRequest('子代理任务内容不能为空');

    const provider = this.resolveTargetProvider(req.providerId);
    const cfg = this.ctx.providers.getConfig();
    const rawCwd = req.cwd?.trim() || provider.defaultCwd?.trim() || cfg.favoriteCwds?.[0] || cfg.allowedCwds?.[0] || process.cwd();
    const cwd = validateAllowedCwd(rawCwd, cfg.allowedCwds);

    const id = 'sub_' + crypto.randomBytes(5).toString('hex');
    const role = (req.role || '').trim() || `子代理 (${provider.name})`;
    const requestedPermissionMode = req.permissionMode;
    if (
      requestedPermissionMode !== undefined &&
      requestedPermissionMode !== 'read-only' &&
      requestedPermissionMode !== 'workspace-write' &&
      requestedPermissionMode !== 'danger-full-access'
    ) {
      throw badRequest(`不支持的 permissionMode "${String(requestedPermissionMode)}"`);
    }
    if (
      req.approvalMode !== undefined &&
      req.approvalMode !== 'auto-allow' &&
      req.approvalMode !== 'readonly-reject' &&
      req.approvalMode !== 'interactive'
    ) {
      throw badRequest(`不支持的 approvalMode "${String(req.approvalMode)}"`);
    }
    const readonly =
      requestedPermissionMode === 'read-only' ||
      req.approvalMode === 'readonly-reject' ||
      (req.readonly !== undefined
        ? Boolean(req.readonly)
        : requestedPermissionMode === 'workspace-write' || requestedPermissionMode === 'danger-full-access'
          ? false
          : this.options.defaultReadonly);
    // F-06, F-12 & R8 F-04: monotonic readonly lock — readonly=true, permissionMode='read-only', or
    // approvalMode='readonly-reject' ALWAYS locks all three so caller flags can never weaken read-only safety.
    // Writable subagents ALWAYS default to 'workspace-write'
    // so external stdio CLIs never skip mode enforcement with permissionMode === undefined.
    const effectivePermissionMode: SubagentPermissionMode = readonly
      ? 'read-only'
      : (requestedPermissionMode ?? 'workspace-write');
    const approvalMode: SubagentApprovalMode = readonly
      ? 'readonly-reject'
      : req.approvalMode ??
        (effectivePermissionMode === 'danger-full-access' || cfg.permissionPolicy === 'allow-all'
          ? 'auto-allow'
          : 'interactive');
    const model =
      req.model?.trim() || (provider.kind === 'direct-api' ? provider.defaultModel : undefined);

    let resolveDone!: (rec: SubagentRunRecord) => void;
    const donePromise = new Promise<SubagentRunRecord>((resolve) => {
      resolveDone = resolve;
    });

    const record: SubagentRunRecord = {
      id,
      role,
      task,
      providerId: provider.id,
      providerKind: provider.kind,
      model,
      cwd,
      parentProviderId: req.parentProviderId,
      parentSessionId: req.parentSessionId,
      readonly,
      permissionMode: effectivePermissionMode,
      approvalMode,
      pendingPermission: null,
      status: 'queued',
      broadcastSeq: 0,
      output: '',
      thought: '',
      toolCalls: [],
      error: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      durationMs: null,
    };

    const internal: InternalSubagentRun = {
      record,
      provider,
      maxSteps: Math.max(1, Math.min(24, req.maxSteps ?? this.options.maxDirectSteps)),
      timeoutMs: Math.max(5000, Math.min(1_800_000, req.timeoutMs ?? this.options.defaultTimeoutMs)),
      rawPrompt: Boolean(req.rawPrompt),
      reasoningEffort: req.reasoningEffort?.trim() || undefined,
      permissionMode: effectivePermissionMode,
      approvalMode,
      pendingPermissions: new Map(),
      abort: new AbortController(),
      donePromise,
      resolveDone,
      lastBroadcastAt: 0,
      broadcastTimer: null,
      broadcastSeq: 0,
      lastBroadcastOutputLen: 0,
      lastBroadcastThoughtLen: 0,
      lastBroadcastToolCallsSig: '',
      lastSummaryDigest: '',
      outputTruncated: false,
      thoughtTruncated: false,
      deleted: false,
    };

    this.runs.set(id, internal);
    // Keep at most 100 historical runs in memory
    while (this.runs.size > 100) {
      const oldestFinished = Array.from(this.runs.values()).find(
        (r) =>
          r.record.status === 'completed' ||
          r.record.status === 'failed' ||
          r.record.status === 'cancelled',
      );
      if (!oldestFinished) break;
      oldestFinished.deleted = true;
      this.clearBroadcastTimer(oldestFinished);
      this.runs.delete(oldestFinished.record.id);
      this.closeRunSubscribers(oldestFinished.record.id);
    }

    this.queue.push(id);
    this.broadcast(internal, true);
    this.drainQueue();
    return cloneRecord(record);
  }

  spawnBatch(requests: SubagentSpawnRequest[]): SubagentRunRecord[] {
    if (!Array.isArray(requests) || requests.length === 0) {
      throw badRequest('请至少提供一条子代理任务');
    }
    return requests.map((r) => this.spawn(r));
  }

  get(runId: string): SubagentRunRecord | null {
    const run = this.runs.get(runId);
    return run ? cloneRecord(run.record) : null;
  }

  list(limit = 50): SubagentRunRecord[] {
    const cap = Math.max(1, Math.min(200, limit));
    return Array.from(this.runs.values())
      .sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt))
      .slice(0, cap)
      .map((r) => cloneRecord(r.record));
  }

  listSummaries(limit = 50): SubagentRunRecord[] {
    const cap = Math.max(1, Math.min(200, limit));
    return Array.from(this.runs.values())
      .sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt))
      .slice(0, cap)
      .map((r) => toSubagentSummaryRecord(r.record));
  }

  listMetadata(limit = 50): SubagentRunRecord[] {
    const cap = Math.max(1, Math.min(200, limit));
    return Array.from(this.runs.values())
      .sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt))
      .slice(0, cap)
      .map((r) => toSubagentMetadataRecord(r.record));
  }

  listOwnedPreviews(
    parentProviderId: string,
    parentSessionId: string,
    limit = 20,
    previewChars = 240,
  ): Array<{
    runId: string;
    role: string;
    providerId: string;
    status: SubagentRunStatus;
    durationMs: number | null | undefined;
    outputPreview: string;
    error: string | null | undefined;
  }> {
    if (!parentProviderId || !parentSessionId) return [];
    const cap = Math.max(1, Math.min(200, Math.floor(limit) || 20));
    const matches: InternalSubagentRun[] = [];
    for (const r of this.runs.values()) {
      if (
        r.record.parentProviderId === parentProviderId &&
        r.record.parentSessionId === parentSessionId
      ) {
        matches.push(r);
      }
    }
    matches.sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt));
    return matches.slice(0, cap).map((r) => ({
      runId: r.record.id,
      role: r.record.role,
      providerId: r.record.providerId,
      status: r.record.status,
      durationMs: r.record.durationMs,
      outputPreview: r.record.output.slice(0, previewChars),
      error: r.record.error,
    }));
  }

  async wait(
    runIds: string[],
    timeoutMs?: number,
    opts?: { signal?: AbortSignal; cancelOnAbort?: boolean },
  ): Promise<SubagentRunRecord[]> {
    const targets = runIds.map((id) => {
      const run = this.runs.get(id);
      if (!run) throw notFound(`子代理任务 "${id}" 不存在`);
      return run;
    });

    const signal = opts?.signal;
    const cancelTargetsIfRequested = () => {
      if (!opts?.cancelOnAbort) return;
      for (const t of targets) {
        if (t.record.status === 'queued' || t.record.status === 'running') {
          try {
            this.cancel(t.record.id);
          } catch {
            // ignore
          }
        }
      }
    };

    if (signal?.aborted) {
      cancelTargetsIfRequested();
      return targets.map((t) => cloneRecord(t.record));
    }

    const allDone = Promise.all(targets.map((t) => t.donePromise));
    const hasTimeout = Boolean(timeoutMs && timeoutMs > 0);
    if (!hasTimeout && !signal) {
      return await allDone;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const racers: Array<Promise<SubagentRunRecord[]>> = [allDone];

    if (hasTimeout) {
      racers.push(
        new Promise<SubagentRunRecord[]>((resolve) => {
          timer = setTimeout(() => {
            resolve(targets.map((t) => cloneRecord(t.record)));
          }, timeoutMs);
        }),
      );
    }

    if (signal) {
      racers.push(
        new Promise<SubagentRunRecord[]>((resolve) => {
          onAbort = () => {
            cancelTargetsIfRequested();
            resolve(targets.map((t) => cloneRecord(t.record)));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      );
    }

    try {
      return await Promise.race(racers);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  respondPermission(
    runId: string,
    requestId: string,
    decision: 'allow' | 'reject' | 'cancel',
    optionId?: string,
  ): SubagentRunRecord {
    const run = this.runs.get(runId);
    if (!run) throw notFound(`子代理任务 "${runId}" 不存在`);
    const pending = run.pendingPermissions.get(requestId);
    if (!pending) throw notFound(`权限请求 "${requestId}" 不存在或已处理`);
    run.pendingPermissions.delete(requestId);
    const headChanged = this.syncPendingPermissionHead(run);
    pending.resolve({ outcome: decision, optionId });
    if (headChanged) {
      this.broadcast(run, true);
    }
    return cloneRecord(run.record);
  }

  private syncPendingPermissionHead(run: InternalSubagentRun): boolean {
    const nextHead = run.pendingPermissions.values().next().value?.info ?? null;
    if (run.record.pendingPermission?.requestId === nextHead?.requestId) {
      return false;
    }
    run.record.pendingPermission = nextHead;
    return true;
  }

  cancel(runId: string): SubagentRunRecord {
    const run = this.runs.get(runId);
    if (!run) throw notFound(`子代理任务 "${runId}" 不存在`);
    this.clearBroadcastTimer(run);

    for (const [, p] of run.pendingPermissions) {
      p.resolve({ outcome: 'cancel' });
    }
    run.pendingPermissions.clear();
    run.record.pendingPermission = null;

    if (run.record.status === 'queued') {
      const qIdx = this.queue.indexOf(runId);
      if (qIdx >= 0) this.queue.splice(qIdx, 1);
      run.record.status = 'cancelled';
      run.record.error = '已被取消';
      run.record.finishedAt = new Date().toISOString();
      run.record.durationMs = 0;
      try {
        this.broadcast(run, true);
      } finally {
        run.resolveDone(cloneRecord(run.record));
      }
      return cloneRecord(run.record);
    }

    if (run.record.status === 'running') {
      if (!run.record.error) run.record.error = '用户已主动取消';
      run.abort.abort();
    }
    return cloneRecord(run.record);
  }

  async cancelAll(): Promise<void> {
    const pendingDone: Array<Promise<SubagentRunRecord>> = [];
    for (const run of this.runs.values()) {
      this.clearBroadcastTimer(run);
      if (run.record.status === 'queued' || run.record.status === 'running') {
        pendingDone.push(run.donePromise);
        try {
          this.cancel(run.record.id);
        } catch {
          // ignore
        }
      }
    }
    if (pendingDone.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.allSettled(pendingDone),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 4000);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  remove(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) throw notFound(`子代理任务 "${runId}" 不存在`);
    run.deleted = true;
    this.clearBroadcastTimer(run);
    if (run.record.status === 'running' || run.record.status === 'queued') {
      this.cancel(runId);
    }
    this.runs.delete(runId);
    this.closeRunSubscribers(runId);
  }

  clearFinished(): number {
    let removed = 0;
    for (const [id, run] of this.runs.entries()) {
      if (
        run.record.status === 'completed' ||
        run.record.status === 'failed' ||
        run.record.status === 'cancelled'
      ) {
        run.deleted = true;
        this.clearBroadcastTimer(run);
        this.runs.delete(id);
        this.closeRunSubscribers(id);
        removed++;
      }
    }
    return removed;
  }

  private drainQueue(): void {
    while (this.activeCount < this.options.maxConcurrent && this.queue.length > 0) {
      const nextId = this.queue.shift()!;
      const run = this.runs.get(nextId);
      if (!run || run.record.status !== 'queued') continue;
      this.activeCount++;
      void this.executeRun(run).finally(() => {
        this.activeCount--;
        this.drainQueue();
      });
    }
  }

  private async executeRun(run: InternalSubagentRun): Promise<void> {
    const t0 = Date.now();
    run.record.status = 'running';
    run.record.startedAt = new Date().toISOString();
    this.broadcast(run, true);

    const timer = setTimeout(() => {
      if (!run.abort.signal.aborted) {
        run.record.error = `执行超时（>${Math.round(run.timeoutMs / 1000)}s）`;
        run.abort.abort();
      }
    }, run.timeoutMs);

    try {
      if (run.provider.kind === 'direct-api') {
        await this.runDirectApiSubagent(run, run.provider);
      } else {
        await this.runStdioCliSubagent(run, run.provider);
      }

      if (run.abort.signal.aborted) {
        run.record.status = 'cancelled';
        if (!run.record.error) run.record.error = '任务已取消';
      } else {
        run.record.status = 'completed';
      }
    } catch (err) {
      if (run.abort.signal.aborted) {
        run.record.status = 'cancelled';
        if (!run.record.error) run.record.error = '任务已取消';
      } else {
        run.record.status = 'failed';
        run.record.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearTimeout(timer);
      this.clearBroadcastTimer(run);
      run.record.finishedAt = new Date().toISOString();
      run.record.durationMs = Date.now() - t0;
      this.pruneOldCompletedThoughts();
      try {
        if (!run.deleted) {
          this.broadcast(run, true);
        }
      } finally {
        run.resolveDone(cloneRecord(run.record));
      }
    }
  }

  private async evaluateAndAwaitPermission(
    run: InternalSubagentRun,
    req: {
      sessionId: string;
      toolCallId: string;
      toolName?: string;
      title: string;
      kind: string;
      mutating: boolean;
      rawInput?: unknown;
      locations?: Array<{ path: string; line?: number }>;
      options: Array<{ optionId: string; name: string; kind?: string }>;
    },
  ): Promise<{ outcome: 'allow' | 'reject' | 'cancel'; optionId?: string; reason?: string }> {
    const cfg = this.ctx.providers.getConfig();
    const pathCheck = classifySubagentRequestPaths(run, cfg.allowedCwds, req.rawInput, req.locations);
    const effectiveAllowedCwds =
      run.permissionMode === 'danger-full-access' && !run.record.readonly
        ? cfg.allowedCwds
        : [run.record.cwd];

    const rawDecision = await this.ctx.acp.evaluatePermission(
      {
        providerId: run.provider.id,
        sessionId: req.sessionId,
        cwd: run.record.cwd,
        allowedCwds: effectiveAllowedCwds,
        toolCallId: req.toolCallId,
        toolName: req.toolName,
        title: req.title,
        kind: req.kind,
        mutating: req.mutating,
        rawInput: req.rawInput,
        locations: req.locations,
        options: req.options,
      },
      async () =>
        evaluateSubagentPermissionFallback(
          run,
          req,
          pathCheck,
          this.ctx.providers.getConfig().permissionPolicy,
        ),
    );

    const decision = verifySubagentAllowDecision(run, req, pathCheck, rawDecision);

    if (decision.outcome === 'reject') {
      return {
        outcome: 'reject',
        optionId: decision.optionId,
        reason: decision.reason || 'Permission rejected by policy',
      };
    }

    if (decision.outcome === 'allow') {
      return { outcome: 'allow', optionId: decision.optionId };
    }

    // Interactive user approval queue
    if (run.abort.signal.aborted) {
      return { outcome: 'cancel', reason: 'Subagent aborted' };
    }

    const requestId = 'perm_' + crypto.randomBytes(5).toString('hex');
    const effectiveMutating =
      req.mutating || isPermissionRequestMutating(req.kind, req.rawInput, req.toolName);
    const info: PendingPermissionInfo = {
      requestId,
      toolCallId: req.toolCallId,
      ...(req.toolName ? { toolName: req.toolName } : {}),
      title: req.title || req.toolName || req.kind || 'Tool action',
      kind: req.kind || 'other',
      mutating: effectiveMutating,
      rawInput: req.rawInput,
      options: req.options,
      requestedAt: new Date().toISOString(),
    };

    const interactiveDecision = await new Promise<{
      outcome: 'allow' | 'reject' | 'cancel';
      optionId?: string;
    }>((resolve) => {
      const onAbort = () => {
        if (run.pendingPermissions.delete(requestId)) {
          if (run.record.pendingPermission !== null) {
            run.record.pendingPermission = null;
            this.broadcast(run, true);
          }
        }
        resolve({ outcome: 'cancel' });
      };
      run.abort.signal.addEventListener('abort', onAbort, { once: true });
      run.pendingPermissions.set(requestId, {
        info,
        resolve: (d) => {
          run.abort.signal.removeEventListener('abort', onAbort);
          resolve(d);
        },
      });
      if (this.syncPendingPermissionHead(run)) {
        this.broadcast(run, true);
      }
    });

    return {
      outcome: interactiveDecision.outcome,
      optionId: interactiveDecision.optionId,
      reason:
        interactiveDecision.outcome === 'allow'
          ? undefined
          : interactiveDecision.outcome === 'cancel'
            ? 'Permission request cancelled'
            : 'User rejected permission',
    };
  }

  private async runDirectApiSubagent(
    run: InternalSubagentRun,
    provider: DirectApiProvider,
  ): Promise<void> {
    const apiKey = resolveDirectApiKey(provider);
    const model = run.record.model || provider.defaultModel;
    const allowedCwds = this.ctx.providers.getConfig().allowedCwds;
    const effectiveAllowedCwds =
      run.permissionMode === 'danger-full-access' && !run.record.readonly
        ? allowedCwds
        : [run.record.cwd];

    const baseSystem = run.rawPrompt
      ? provider.systemPrompt || ''
      : [
          provider.systemPrompt || '你是一个专注、高效的子代理。',
          `你的角色：${run.record.role}`,
          '你正在作为独立隔离的子代理执行委派任务，请直接完成目标并输出结构化结论（不要向用户反问）。',
          run.record.readonly ? '注意：当前以只读安全模式运行，只能读取和搜索文件，不能修改文件或执行写入命令。' : '',
        ]
          .filter(Boolean)
          .join('\n');

    let messages: LlmMessage[] = [{ role: 'user', content: run.record.task }];

    // Register temporary DirectSessionContextHandle so long multi-step subagents support auto-compaction (F-24)
    this.ctx.context.registerDirectSession({
      providerId: provider.id,
      sessionId: run.record.id,
      getProvider: () => provider,
      getModel: () => model,
      getCwd: () => run.record.cwd,
      getMessages: () => messages,
      isBusy: () => !run.abort.signal.aborted && run.record.status === 'running',
      replaceMessages: (next) => {
        messages = next;
      },
    });

    try {
      const loopRes = await runDirectAgentLoop(
        this.ctx,
        {
          provider,
          apiKey,
          sessionId: run.record.id,
          cwd: run.record.cwd,
          model,
          toolsMode: provider.toolsMode,
          systemPrompt: baseSystem,
          getMessages: () => messages,
          maxSteps: run.maxSteps,
          signal: run.abort.signal,
          readonly: run.record.readonly,
          forbiddenTools: SUBAGENT_META_TOOLS,
          llmMeta: { subagent: true, role: run.record.role },
        },
        {
          onTextDelta: (text) => {
            this.appendOutput(run, text);
            this.broadcast(run, false);
          },
          onThoughtDelta: (text) => {
            this.appendThought(run, text);
            this.broadcast(run, false);
          },
          onStepUsage: (_stepUsage, cumulativeUsage) => {
            run.record.usage = { ...cumulativeUsage };
          },
          onDisallowedTool: (tc) => {
            if (run.record.toolCalls.length < MAX_SUBAGENT_TOOL_CALLS) {
              run.record.toolCalls.push({ name: tc.name, status: 'blocked' });
            }
            this.broadcast(run, true);
            return `Error: Tool "${tc.name}" is not permitted in this subagent execution context`;
          },
          executeTool: async (tc, parsedArgs) => {
            const entry = { name: tc.name, status: 'running' };
            if (run.record.toolCalls.length < MAX_SUBAGENT_TOOL_CALLS) {
              run.record.toolCalls.push(entry);
            }
            this.broadcast(run, true);

            const def = this.ctx.tools.get(tc.name)?.definition;
            if (def?.mutating) {
              const title = `${tc.name}(${Object.values(parsedArgs).map((v) => String(v).slice(0, 60)).join(', ')})`;
              const permResult = await this.evaluateAndAwaitPermission(run, {
                sessionId: run.record.id,
                toolCallId: tc.id,
                toolName: tc.name,
                title,
                kind: def.kind,
                mutating: true,
                rawInput: parsedArgs,
                options: [
                  { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
                  { optionId: 'reject_once', name: '拒绝本次', kind: 'reject_once' },
                ],
              });
              if (permResult.outcome !== 'allow') {
                entry.status = 'blocked';
                this.broadcast(run, true);
                return `Error: ${permResult.reason || 'Permission denied'}`;
              }
            }

            const execResult = await this.ctx.tools.execute({
              providerId: provider.id,
              sessionId: run.record.id,
              cwd: run.record.cwd,
              allowedCwds: effectiveAllowedCwds,
              toolCallId: tc.id,
              toolName: tc.name,
              args: parsedArgs,
              signal: run.abort.signal,
              meta: { subagent: true, subagentId: run.record.id },
            });
            entry.status = execResult.blocked ? 'blocked' : execResult.ok ? 'completed' : 'failed';
            this.broadcast(run, true);
            return execResult.output;
          },
        },
      );

      if (loopRes.usage) {
        run.record.usage = { ...loopRes.usage };
      }
      if (loopRes.stopReason === 'max_turn_requests') {
        this.appendOutput(
          run,
          `\n\n[子代理已达到最大工具调用步数上限 (${run.maxSteps} 步)，已提前结束执行]`,
        );
        this.broadcast(run, true);
      }
    } finally {
      this.ctx.context.unregisterDirectSession(provider.id, run.record.id);
    }
  }

  private async runStdioCliSubagent(
    run: InternalSubagentRun,
    provider: StdioProvider,
  ): Promise<void> {
    const transport = new StdioAcpTransport(
      {
        ...provider,
        defaultCwd: run.record.cwd,
      },
      () => this.ctx.providers.getConfig().allowedCwds,
    );

    let activeSessionId = '';
    const toolIndexById = new Map<string, number>();
    let configOptions: Array<Record<string, any>> = [];

    const cancelPendingPerms = (shouldBroadcast: boolean) => {
      const hadPerms = run.pendingPermissions.size > 0;
      for (const [, p] of run.pendingPermissions) {
        p.resolve({ outcome: 'cancel' });
      }
      run.pendingPermissions.clear();
      run.record.pendingPermission = null;
      if (shouldBroadcast && hadPerms) this.broadcast(run, true);
    };

    const onAbort = () => {
      cancelPendingPerms(false);
      if (activeSessionId) {
        void transport
          .send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: activeSessionId } })
          .catch(() => {});
      }
    };
    run.abort.signal.addEventListener('abort', onAbort, { once: true });

    const rpc = new AcpRpcClient(transport, {
      signal: run.abort.signal,
      abortMessage: 'Subagent aborted',
      exitMessagePrefix: '外部 ACP CLI 进程意外退出',
      onExit: () => cancelPendingPerms(true),
    });

    rpc.onRequest('session/request_permission', async (params) => {
      const tc = params.toolCall || {};
      const options: Array<{ optionId: string; name: string; kind?: string }> = Array.isArray(params.options)
        ? params.options
        : [];
      const kind = String(tc.kind || '').toLowerCase();
      const toolName = extractToolCallName(tc);
      const mutating = isPermissionRequestMutating(kind, tc.rawInput, toolName);
      const locations = extractToolCallLocations(tc);
      try {
        const permResult = await this.evaluateAndAwaitPermission(run, {
          sessionId: activeSessionId || run.record.id,
          toolCallId: String(tc.toolCallId || ''),
          toolName,
          title: String(tc.title || toolName || tc.kind || 'Tool action'),
          kind: kind || 'other',
          mutating,
          rawInput: tc.rawInput,
          locations: locations.length > 0 ? locations : undefined,
          options,
        });
        const outcome = buildAcpPermissionOutcome(options, permResult.outcome, {
          preferredOptionId: permResult.optionId,
          allowAlwaysFallback: run.approvalMode === 'auto-allow',
        });
        return { outcome };
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        rpc.pushStderr(`[permission-error] ${errText}`);
        this.ctx.acp.emitDiag(provider.id, {
          stream: 'stderr',
          text: `[subagent permission error] ${errText}`,
          ts: Date.now(),
        });
        return { outcome: { outcome: 'cancelled' } };
      }
    });

    rpc.onNotification('session/update', (params) => {
      const upd = params.update;
      if (!upd || typeof upd !== 'object') return;
      if (upd.sessionUpdate === 'agent_message_chunk' && upd.content?.type === 'text' && upd.content.text) {
        this.appendOutput(run, String(upd.content.text));
        this.broadcast(run, false);
      } else if (upd.sessionUpdate === 'agent_thought_chunk' && upd.content?.type === 'text' && upd.content.text) {
        this.appendThought(run, String(upd.content.text));
        this.broadcast(run, false);
      } else if (upd.sessionUpdate === 'tool_call') {
        const tcId = typeof upd.toolCallId === 'string' && upd.toolCallId ? upd.toolCallId : '';
        if (run.record.toolCalls.length < MAX_SUBAGENT_TOOL_CALLS) {
          const idx = run.record.toolCalls.length;
          run.record.toolCalls.push({
            name: String(upd.title || upd.toolCallId || 'tool'),
            status: String(upd.status || 'running'),
          });
          if (tcId) toolIndexById.set(tcId, idx);
        }
        this.broadcast(run, true);
      } else if (upd.sessionUpdate === 'tool_call_update') {
        const tcId = typeof upd.toolCallId === 'string' && upd.toolCallId ? upd.toolCallId : '';
        const mappedIdx = tcId ? toolIndexById.get(tcId) : undefined;
        const targetEntry =
          mappedIdx !== undefined
            ? run.record.toolCalls[mappedIdx]
            : !tcId && run.record.toolCalls.length > 0
              ? run.record.toolCalls[run.record.toolCalls.length - 1]
              : undefined;
        if (targetEntry) {
          if (upd.status) targetEntry.status = String(upd.status);
          if (typeof upd.title === 'string' && upd.title.trim()) targetEntry.name = upd.title;
          this.broadcast(run, false);
        }
      } else if (upd.sessionUpdate === 'usage_update' && typeof upd.used === 'number') {
        run.record.usage = { totalTokens: upd.used };
      } else if (
        upd.sessionUpdate === 'config_option_update' &&
        Array.isArray(upd.configOptions) &&
        upd.configOptions.length > 0
      ) {
        configOptions = upd.configOptions;
      }
    });

    try {
      await transport.start();
      if (run.abort.signal.aborted) return;

      await rpc.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'acp-bridge-subagent', version: '0.3.0' },
      });

      const sessRes = await rpc.request('session/new', {
        cwd: run.record.cwd,
        mcpServers: [],
      });
      activeSessionId = String(sessRes?.sessionId || '');
      if (!activeSessionId) throw new Error('外部 ACP 服务未能创建子代理会话');

      if (Array.isArray(sessRes?.configOptions) && sessRes.configOptions.length > 0) {
        configOptions = sessRes.configOptions;
      }

      const flattenValues = (opt: Record<string, any> | undefined): string[] =>
        flattenConfigOptions(opt?.options).map((o) => o.id);

      if (run.record.model && run.record.model !== 'default') {
        const modelOpt = findModelConfigOption(configOptions);
        const modelConfigId = typeof modelOpt?.id === 'string' ? modelOpt.id : 'model';
        const modelRes = await rpc
          .request('session/set_config_option', {
            sessionId: activeSessionId,
            configId: modelConfigId,
            value: run.record.model,
          })
          .catch(async () => {
            await rpc
              .request('session/set_model', {
                sessionId: activeSessionId,
                modelId: run.record.model,
              })
              .catch(() => {});
            return null;
          });
        if (Array.isArray(modelRes?.configOptions) && modelRes.configOptions.length > 0) {
          configOptions = modelRes.configOptions;
        }
      }

      if (run.permissionMode) {
        const modeOpt = findModeConfigOption(configOptions);
        const initialCurrentMode = String(
          (typeof sessRes?.modes?.currentModeId === 'string' && sessRes.modes.currentModeId.trim()) ||
            (typeof modeOpt?.currentValue === 'string' && modeOpt.currentValue.trim()) ||
            '',
        ).trim();
        const availableModeIds = [
          ...flattenValues(modeOpt),
          ...(Array.isArray(sessRes?.modes?.availableModes)
            ? sessRes.modes.availableModes
                .map((m: any) => (typeof m?.id === 'string' ? m.id : ''))
                .filter(Boolean)
            : []),
        ];
        const targetMode = resolveStdioSubagentMode(
          run.permissionMode,
          run.approvalMode,
          availableModeIds,
        );
        const mustEnforceSafeMode = run.permissionMode !== 'danger-full-access';
        const isCurrentSafe =
          Boolean(initialCurrentMode) &&
          isStdioModeSafeForRun(initialCurrentMode, run.permissionMode, run.approvalMode);
        const isCurrentUnsafe = Boolean(initialCurrentMode) && !isCurrentSafe;

        if (targetMode) {
          const modeConfigId = typeof modeOpt?.id === 'string' ? modeOpt.id : 'mode';
          let modeDowngraded = false;
          let modeRes: any = null;
          let lastModeErr: unknown;
          try {
            modeRes = await rpc.request('session/set_config_option', {
              sessionId: activeSessionId,
              configId: modeConfigId,
              value: targetMode,
            });
            modeDowngraded = true;
          } catch (err) {
            lastModeErr = err;
            try {
              await rpc.request('session/set_mode', {
                sessionId: activeSessionId,
                modeId: targetMode,
              });
              modeDowngraded = true;
            } catch (fallbackErr) {
              lastModeErr = fallbackErr;
            }
          }
          if (!modeDowngraded && mustEnforceSafeMode) {
            const alreadyAtTarget =
              Boolean(initialCurrentMode) &&
              initialCurrentMode.toLowerCase().replace(/_/g, '-') ===
                targetMode.toLowerCase().replace(/_/g, '-');
            if (!alreadyAtTarget && (!initialCurrentMode || !isCurrentSafe)) {
              const detail =
                lastModeErr instanceof Error ? lastModeErr.message : String(lastModeErr ?? '');
              throw new Error(
                `外部 CLI 权限模式降级失败，已拒绝以不安全模式继续执行 (target=${targetMode}${initialCurrentMode ? `, current=${initialCurrentMode}` : ''}${detail ? `: ${detail}` : ''})`,
              );
            }
          }
          if (Array.isArray(modeRes?.configOptions) && modeRes.configOptions.length > 0) {
            configOptions = modeRes.configOptions;
          }
        } else if (mustEnforceSafeMode && isCurrentUnsafe) {
          throw new Error(
            `外部 CLI 权限模式降级失败，已拒绝以不安全模式继续执行 (current=${initialCurrentMode}, required=${run.permissionMode})`,
          );
        }
      }

      if (run.reasoningEffort) {
        const effortOpt = findEffortConfigOption(configOptions);

        const resolveOptionValue = (opt: Record<string, any> | undefined, requested: string): string => {
          const reqLower = requested.toLowerCase();
          const flatValues = flattenValues(opt);
          if (!flatValues.length) return requested;

          const exact = flatValues.find((v) => v.toLowerCase() === reqLower);
          if (exact) return exact;

          const fallbacks: Record<string, string[]> = {
            off: ['off', 'none', 'disabled', 'minimal', 'low'],
            low: ['low', 'minimal', 'medium'],
            medium: ['medium', 'default', 'normal', 'balanced', 'high'],
            high: ['high', 'xhigh', 'max', 'medium'],
            xhigh: ['xhigh', 'max', 'very_high', 'extra_high', 'high'],
            max: ['max', 'ultra', 'xhigh', 'high'],
            ultra: ['ultra', 'max', 'xhigh', 'high'],
          };
          for (const cand of fallbacks[reqLower] ?? [reqLower]) {
            const matched = flatValues.find((v) => v.toLowerCase() === cand || v.toLowerCase().includes(cand));
            if (matched) return matched;
          }
          return requested;
        };

        if (effortOpt && typeof effortOpt.id === 'string') {
          const value = resolveOptionValue(effortOpt, run.reasoningEffort);
          await rpc
            .request('session/set_config_option', {
              sessionId: activeSessionId,
              configId: effortOpt.id,
              value,
            })
            .catch(() => {});
        } else {
          await rpc
            .request('session/set_config_option', {
              sessionId: activeSessionId,
              configId: 'reasoning_effort',
              value: run.reasoningEffort,
            })
            .catch(async () => {
              await rpc
                .request('session/set_config_option', {
                  sessionId: activeSessionId,
                  configId: 'thought_level',
                  value: run.reasoningEffort,
                })
                .catch(() => {});
            });
        }
      }

      const framedPrompt = run.rawPrompt
        ? run.record.task
        : [
            `[委派子代理角色：${run.record.role}]`,
            run.record.readonly ? '[运行模式：只读调研模式，请勿修改文件]' : '',
            run.record.task,
          ]
            .filter(Boolean)
            .join('\n');

      const promptRes = await rpc.request('session/prompt', {
        sessionId: activeSessionId,
        prompt: [{ type: 'text', text: framedPrompt }],
      });

      if (promptRes && typeof promptRes === 'object') {
        const resUsage = (promptRes as Record<string, any>).usage;
        if (resUsage && typeof resUsage === 'object') {
          const inputTokens =
            typeof resUsage.inputTokens === 'number'
              ? resUsage.inputTokens
              : run.record.usage?.inputTokens;
          const outputTokens =
            typeof resUsage.outputTokens === 'number'
              ? resUsage.outputTokens
              : run.record.usage?.outputTokens;
          const totalTokens =
            typeof resUsage.totalTokens === 'number'
              ? resUsage.totalTokens
              : inputTokens !== undefined || outputTokens !== undefined
                ? (inputTokens ?? 0) + (outputTokens ?? 0)
                : run.record.usage?.totalTokens;
          if (
            inputTokens !== undefined ||
            outputTokens !== undefined ||
            totalTokens !== undefined
          ) {
            run.record.usage = {
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(totalTokens !== undefined ? { totalTokens } : {}),
            };
          }
        }

        const stopReason =
          typeof (promptRes as Record<string, any>).stopReason === 'string'
            ? (promptRes as Record<string, any>).stopReason.trim()
            : '';
        if (stopReason === 'cancelled') {
          if (!run.record.error) {
            run.record.error = '外部 ACP CLI 返回 stopReason=cancelled';
          }
          if (!run.abort.signal.aborted) {
            run.abort.signal.removeEventListener('abort', onAbort);
            run.abort.abort();
          }
        } else if (stopReason === 'refusal') {
          throw new Error('外部 ACP CLI 拒绝执行该任务 (stopReason=refusal)');
        } else if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
          this.appendOutput(
            run,
            `\n\n[外部 ACP CLI 提前结束执行 (stopReason=${stopReason})]`,
          );
          this.broadcast(run, true);
        }
      }
    } finally {
      run.abort.signal.removeEventListener('abort', onAbort);
      rpc.dispose();
      await transport.stop().catch(() => {});
    }
  }
}
