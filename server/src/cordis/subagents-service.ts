import crypto from 'node:crypto';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { Context, Service } from '@deepseek-ai/cordis';
import { resolveDirectApiKey, validateAllowedCwd } from '../config.js';
import { StdioAcpTransport } from '../transport.js';
import type { DirectApiProvider, ProviderConfig, StdioProvider } from '../types.js';
import type {
  LlmMessage,
  LlmToolCall,
  LlmUsage,
  SubagentOrchestratorOptions,
  SubagentRunRecord,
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

interface InternalSubagentRun {
  record: SubagentRunRecord;
  provider: ProviderConfig;
  maxSteps: number;
  timeoutMs: number;
  abort: AbortController;
  donePromise: Promise<SubagentRunRecord>;
  resolveDone: (rec: SubagentRunRecord) => void;
  lastBroadcastAt: number;
}

function cloneRecord(rec: SubagentRunRecord): SubagentRunRecord {
  return {
    ...rec,
    toolCalls: rec.toolCalls.map((t) => ({ ...t })),
    usage: rec.usage ? { ...rec.usage } : undefined,
  };
}

export class SubagentsService extends Service {
  private options: SubagentOrchestratorOptions = { ...DEFAULT_OPTIONS };
  private readonly runs = new Map<string, InternalSubagentRun>();
  private readonly queue: string[] = [];
  private activeCount = 0;
  private readonly subscribers = new Set<(run: SubagentRunRecord) => void>();

  constructor(ctx: Context) {
    super(ctx, 'subagents');
    this.ctx.effect(() => () => this.cancelAll(), 'subagents.cancelAll');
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

  subscribe(cb: (run: SubagentRunRecord) => void): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  private broadcast(run: InternalSubagentRun, force = false): void {
    const now = Date.now();
    if (!force && now - run.lastBroadcastAt < 120) return;
    run.lastBroadcastAt = now;
    const snap = cloneRecord(run.record);
    this.ctx.emit('subagent/updated', snap);
    for (const sub of this.subscribers) {
      try {
        sub(snap);
      } catch {
        // ignore broken SSE subscriber
      }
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
      const found = this.ctx.providers.getProviderRaw(requestedId.trim());
      if (!found) throw new Error(`子代理目标服务 "${requestedId}" 不存在`);
      if (found.kind === 'stdio' && !this.options.allowExternalCliSubagents) {
        throw new Error('当前插件配置已禁止使用外部 CLI 作为子代理，请选用直连 API 服务或在插件配置中开启');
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
    throw new Error('未找到可用的子代理目标服务，请先在设置中配置至少一个可用的直连 API 或已登录 CLI 服务');
  }

  spawn(req: SubagentSpawnRequest): SubagentRunRecord {
    const task = String(req.task || '').trim();
    if (!task) throw new Error('子代理任务内容不能为空');

    const provider = this.resolveTargetProvider(req.providerId);
    const cfg = this.ctx.providers.getConfig();
    const rawCwd = req.cwd?.trim() || provider.defaultCwd?.trim() || cfg.favoriteCwds?.[0] || cfg.allowedCwds?.[0] || process.cwd();
    const cwd = validateAllowedCwd(rawCwd, cfg.allowedCwds);

    const id = 'sub_' + crypto.randomBytes(5).toString('hex');
    const role = (req.role || '').trim() || `子代理 (${provider.name})`;
    const readonly = req.readonly !== undefined ? Boolean(req.readonly) : this.options.defaultReadonly;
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
      status: 'queued',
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
      abort: new AbortController(),
      donePromise,
      resolveDone,
      lastBroadcastAt: 0,
    };

    this.runs.set(id, internal);
    // Keep at most 100 historical runs in memory
    if (this.runs.size > 100) {
      const oldestFinished = Array.from(this.runs.values()).find(
        (r) => r.record.status === 'completed' || r.record.status === 'failed' || r.record.status === 'cancelled',
      );
      if (oldestFinished) this.runs.delete(oldestFinished.record.id);
    }

    this.queue.push(id);
    this.broadcast(internal, true);
    this.drainQueue();
    return cloneRecord(record);
  }

  spawnBatch(requests: SubagentSpawnRequest[]): SubagentRunRecord[] {
    if (!Array.isArray(requests) || requests.length === 0) {
      throw new Error('请至少提供一条子代理任务');
    }
    return requests.map((r) => this.spawn(r));
  }

  get(runId: string): SubagentRunRecord | null {
    const run = this.runs.get(runId);
    return run ? cloneRecord(run.record) : null;
  }

  list(limit = 50): SubagentRunRecord[] {
    return Array.from(this.runs.values())
      .map((r) => cloneRecord(r.record))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.min(200, limit)));
  }

  async wait(runIds: string[], timeoutMs?: number): Promise<SubagentRunRecord[]> {
    const targets = runIds.map((id) => {
      const run = this.runs.get(id);
      if (!run) throw new Error(`子代理任务 "${id}" 不存在`);
      return run;
    });

    const allDone = Promise.all(targets.map((t) => t.donePromise));
    if (!timeoutMs || timeoutMs <= 0) {
      return await allDone;
    }

    return await Promise.race([
      allDone,
      new Promise<SubagentRunRecord[]>((resolve) => {
        setTimeout(() => {
          resolve(targets.map((t) => cloneRecord(t.record)));
        }, timeoutMs);
      }),
    ]);
  }

  cancel(runId: string): SubagentRunRecord {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`子代理任务 "${runId}" 不存在`);

    if (run.record.status === 'queued') {
      const qIdx = this.queue.indexOf(runId);
      if (qIdx >= 0) this.queue.splice(qIdx, 1);
      run.record.status = 'cancelled';
      run.record.error = '已被取消';
      run.record.finishedAt = new Date().toISOString();
      run.record.durationMs = 0;
      this.broadcast(run, true);
      run.resolveDone(cloneRecord(run.record));
      return cloneRecord(run.record);
    }

    if (run.record.status === 'running') {
      run.abort.abort();
      run.record.status = 'cancelled';
      run.record.error = '用户已主动取消';
      this.broadcast(run, true);
    }
    return cloneRecord(run.record);
  }

  cancelAll(): void {
    for (const run of this.runs.values()) {
      if (run.record.status === 'queued' || run.record.status === 'running') {
        try {
          this.cancel(run.record.id);
        } catch {
          // ignore
        }
      }
    }
  }

  remove(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`子代理任务 "${runId}" 不存在`);
    if (run.record.status === 'running' || run.record.status === 'queued') {
      this.cancel(runId);
    }
    this.runs.delete(runId);
  }

  clearFinished(): number {
    let removed = 0;
    for (const [id, run] of this.runs.entries()) {
      if (
        run.record.status === 'completed' ||
        run.record.status === 'failed' ||
        run.record.status === 'cancelled'
      ) {
        this.runs.delete(id);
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
      run.record.finishedAt = new Date().toISOString();
      run.record.durationMs = Date.now() - t0;
      this.broadcast(run, true);
      run.resolveDone(cloneRecord(run.record));
    }
  }

  private async runDirectApiSubagent(
    run: InternalSubagentRun,
    provider: DirectApiProvider,
  ): Promise<void> {
    const apiKey = resolveDirectApiKey(provider);
    const model = run.record.model || provider.defaultModel;
    const allowedCwds = this.ctx.providers.getConfig().allowedCwds;

    const baseSystem = [
      provider.systemPrompt || '你是一个专注、高效的子代理。',
      `你的角色：${run.record.role}`,
      '你正在作为独立隔离的子代理执行委派任务，请直接完成目标并输出结构化结论（不要向用户反问）。',
      run.record.readonly ? '注意：当前以只读安全模式运行，只能读取和搜索文件，不能修改文件或执行写入命令。' : '',
    ]
      .filter(Boolean)
      .join('\n');

    const messages: LlmMessage[] = [{ role: 'user', content: run.record.task }];

    for (let step = 0; step < run.maxSteps; step++) {
      if (run.abort.signal.aborted) return;

      const contextWindow = this.ctx.llm.getContextWindow(model, provider.contextWindow);
      const rawTools =
        provider.toolsMode === 'coding-agent'
          ? this.ctx.tools
              .listDefinitions()
              .filter((t) => !SUBAGENT_META_TOOLS.has(t.name))
              .filter((t) => !run.record.readonly || !t.mutating)
          : [];

      const assembled = await this.ctx.waterfall(
        'context/assemble',
        {
          provider,
          sessionId: run.record.id,
          cwd: run.record.cwd,
          model,
          toolsMode: provider.toolsMode,
          systemPrompt: baseSystem,
          messages,
          tools: rawTools,
          contextWindow,
          step,
        },
        async () => ({
          systemPrompt: baseSystem,
          messages,
          tools: rawTools,
        }),
      );

      let stepText = '';
      const toolCalls: LlmToolCall[] = [];
      let usage: LlmUsage | undefined;

      const stream = this.ctx.llm.stream({
        provider,
        apiKey,
        model,
        systemPrompt: assembled.systemPrompt,
        messages: assembled.messages,
        tools: assembled.tools,
        temperature: provider.temperature,
        maxTokens: provider.maxTokens,
        signal: run.abort.signal,
        sessionId: run.record.id,
        meta: { subagent: true, role: run.record.role },
      });

      for await (const chunk of stream) {
        if (run.abort.signal.aborted) return;
        if (chunk.type === 'text-delta') {
          stepText += chunk.text;
          run.record.output += chunk.text;
          this.broadcast(run, false);
        } else if (chunk.type === 'thought-delta') {
          run.record.thought += chunk.text;
          this.broadcast(run, false);
        } else if (chunk.type === 'tool-call') {
          toolCalls.push(chunk.toolCall);
        } else if (chunk.type === 'usage') {
          usage = chunk.usage;
        }
      }

      if (usage) {
        run.record.usage = usage;
      }

      if (toolCalls.length === 0) {
        messages.push({ role: 'assistant', content: stepText });
        return;
      }

      messages.push({
        role: 'assistant',
        content: stepText || '',
        tool_calls: toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
        })),
      });

      for (const tc of toolCalls) {
        if (run.abort.signal.aborted) return;
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.arguments || '{}');
        } catch {
          parsedArgs = { raw: tc.arguments };
        }
        const entry = { name: tc.name, status: 'running' };
        run.record.toolCalls.push(entry);
        this.broadcast(run, true);

        const def = this.ctx.tools.get(tc.name)?.definition;
        if (run.record.readonly && def?.mutating) {
          entry.status = 'blocked';
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: 'Error: Subagent is running in readonly mode; mutating tools are disabled.',
          });
          this.broadcast(run, true);
          continue;
        }

        const execResult = await this.ctx.tools.execute({
          providerId: provider.id,
          sessionId: run.record.id,
          cwd: run.record.cwd,
          allowedCwds,
          toolCallId: tc.id,
          toolName: tc.name,
          args: parsedArgs,
          signal: run.abort.signal,
          meta: { subagent: true, subagentId: run.record.id },
        });
        entry.status = execResult.blocked ? 'blocked' : execResult.ok ? 'completed' : 'failed';
        this.broadcast(run, true);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: execResult.output,
        });
      }
    }
  }

  private async runStdioCliSubagent(
    run: InternalSubagentRun,
    provider: StdioProvider,
  ): Promise<void> {
    const transport = new StdioAcpTransport({
      ...provider,
      defaultCwd: run.record.cwd,
    });

    let rpcSeq = 1;
    let activeSessionId = '';
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

    const sendRequest = (method: string, params: Record<string, unknown>): Promise<any> => {
      const id = rpcSeq++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        transport.send({ jsonrpc: '2.0', id, method, params }).catch((err) => {
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      });
    };

    const onAbort = () => {
      if (activeSessionId) {
        void transport
          .send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: activeSessionId } })
          .catch(() => {});
      }
      for (const [, p] of pending) {
        p.reject(new Error('Subagent aborted'));
      }
      pending.clear();
      void transport.stop().catch(() => {});
    };
    run.abort.signal.addEventListener('abort', onAbort, { once: true });

    const unsubMsg = transport.onMessage((rawMsg) => {
      if (!rawMsg || typeof rawMsg !== 'object') return;
      const msg = rawMsg as Record<string, any>;

      // JSON-RPC response to our request
      if (typeof msg.id === 'number' && !msg.method && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
        return;
      }

      // Agent-initiated permission request -> auto-resolve via Cordis policy
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        const params = msg.params || {};
        const tc = params.toolCall || {};
        const options: Array<{ optionId: string; name: string; kind?: string }> = Array.isArray(params.options)
          ? params.options
          : [];
        const kind = String(tc.kind || '').toLowerCase();
        const isReadonlyKind = kind === 'read' || kind === 'search';

        void (async () => {
          const decision = await this.ctx.acp.evaluatePermission(
            {
              providerId: provider.id,
              sessionId: activeSessionId || run.record.id,
              toolCallId: String(tc.toolCallId || ''),
              title: String(tc.title || ''),
              kind,
              mutating: !isReadonlyKind,
              rawInput: tc.rawInput,
              options,
            },
            async () => {
              if (run.record.readonly && !isReadonlyKind) {
                const rejOpt = options.find((o) => o.kind?.startsWith('reject') || o.optionId.includes('reject'));
                return { outcome: 'reject', optionId: rejOpt?.optionId, reason: 'Subagent readonly mode' };
              }
              const allowOpt = options.find((o) => o.kind?.startsWith('allow') || o.optionId.includes('allow'));
              return { outcome: 'allow', optionId: allowOpt?.optionId ?? options[0]?.optionId };
            },
          );

          const rejectOpt = options.find((o) => o.kind?.startsWith('reject') || o.optionId.includes('reject'));
          const chosenId =
            decision.outcome === 'allow'
              ? decision.optionId ?? options[0]?.optionId
              : decision.optionId ?? rejectOpt?.optionId;

          const result = chosenId
            ? { outcome: { outcome: 'selected', optionId: chosenId } }
            : { outcome: { outcome: 'cancelled' } };
          await transport.send({ jsonrpc: '2.0', id: msg.id, result }).catch(() => {});
        })();
        return;
      }

      // Session update notifications
      if (msg.method === 'session/update' && msg.params?.update) {
        const upd = msg.params.update;
        if (upd.sessionUpdate === 'agent_message_chunk' && upd.content?.type === 'text' && upd.content.text) {
          run.record.output += String(upd.content.text);
          this.broadcast(run, false);
        } else if (upd.sessionUpdate === 'agent_thought_chunk' && upd.content?.type === 'text' && upd.content.text) {
          run.record.thought += String(upd.content.text);
          this.broadcast(run, false);
        } else if (upd.sessionUpdate === 'tool_call') {
          run.record.toolCalls.push({
            name: String(upd.title || upd.toolCallId || 'tool'),
            status: String(upd.status || 'running'),
          });
          this.broadcast(run, true);
        } else if (upd.sessionUpdate === 'tool_call_update' && run.record.toolCalls.length > 0) {
          const last = run.record.toolCalls[run.record.toolCalls.length - 1];
          if (upd.status) last.status = String(upd.status);
          this.broadcast(run, false);
        } else if (upd.sessionUpdate === 'usage_update' && typeof upd.used === 'number') {
          run.record.usage = { totalTokens: upd.used };
        }
      }
    });

    try {
      await transport.start();
      if (run.abort.signal.aborted) return;

      await sendRequest('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'acp-bridge-subagent', version: '0.3.0' },
      });

      const sessRes = await sendRequest('session/new', {
        cwd: run.record.cwd,
        mcpServers: [],
      });
      activeSessionId = String(sessRes?.sessionId || '');
      if (!activeSessionId) throw new Error('外部 ACP 服务未能创建子代理会话');

      if (run.record.model) {
        await sendRequest('session/set_config_option', {
          sessionId: activeSessionId,
          configId: 'model',
          value: run.record.model,
        }).catch(() => {});
      }

      const framedPrompt = [
        `[委派子代理角色：${run.record.role}]`,
        run.record.readonly ? '[运行模式：只读调研模式，请勿修改文件]' : '',
        run.record.task,
      ]
        .filter(Boolean)
        .join('\n');

      await sendRequest('session/prompt', {
        sessionId: activeSessionId,
        prompt: [{ type: 'text', text: framedPrompt }],
      });
    } finally {
      run.abort.signal.removeEventListener('abort', onAbort);
      unsubMsg();
      await transport.stop().catch(() => {});
    }
  }
}
