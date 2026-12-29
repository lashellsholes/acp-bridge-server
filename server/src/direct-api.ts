import crypto from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import {
  Agent,
  AgentSideConnection,
  AnyMessage,
  AuthenticateRequest,
  AuthenticateResponse,
  CancelNotification,
  CloseSessionRequest,
  CloseSessionResponse,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PROTOCOL_VERSION,
  PromptRequest,
  PromptResponse,
  RequestError,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionConfigOption,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  ndJsonStream,
} from '@agentclientprotocol/sdk';
import { Context } from '@deepseek-ai/cordis';
import {
  resolveDirectApiKey,
  resolveRealPathWithMissingSuffix,
  validateAllowedCwd,
} from './config.js';
import {
  AcpService,
  classifyPermissionOption,
  isPermissionRequestMutating,
} from './cordis/acp-service.js';
import { ContextService } from './cordis/context-service.js';
import { LlmService } from './cordis/llm-service.js';
import { loadPersistedBuiltinPluginSettings } from './cordis/plugin-host.js';
import { ToolsService } from './cordis/tools-service.js';
import type { LlmMessage, LlmToolCall } from './cordis/types.js';
import { runDirectAgentLoop } from './direct-agent-loop.js';
import { DomainError, conflict, notFound } from './errors.js';
import * as codingToolsPlugin from './plugins/coding-tools.js';
import * as contextAssemblerPlugin from './plugins/context-assembler.js';
import * as contextCompactorPlugin from './plugins/context-compactor.js';
import * as permissionGuardPlugin from './plugins/permission-guard.js';
import * as toolOutputPrunerPlugin from './plugins/tool-output-pruner.js';
import { AcpTransport } from './transport.js';
import { DiagEvent, DirectApiProvider } from './types.js';

interface DirectSession {
  id: string;
  cwd: string;
  model: string;
  toolsMode: 'chat-only' | 'coding-agent';
  title: string;
  updatedAt: string;
  messages: LlmMessage[];
  activeAbort: AbortController | null;
  sessionAbort: AbortController;
}

function extractPromptText(prompt: PromptRequest['prompt']): string {
  const out: string[] = [];
  for (const block of prompt || []) {
    if (block.type === 'text') {
      out.push(block.text);
    } else if (block.type === 'resource' && 'text' in block.resource && block.resource.text) {
      out.push(`\n[Resource ${block.resource.uri}]\n${block.resource.text}\n`);
    } else if (block.type === 'resource_link') {
      out.push(`[Resource Link: ${block.name} (${block.uri})]`);
    }
  }
  return out.join('\n');
}

function buildConfigOptions(provider: DirectApiProvider, sess: DirectSession): SessionConfigOption[] {
  const modelList = Array.from(new Set([provider.defaultModel, ...provider.models, sess.model].filter(Boolean)));
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: sess.model,
      options: modelList.map((m) => ({ value: m, name: m })),
    },
    {
      id: 'tools_mode',
      name: 'Tools Mode',
      category: 'mode',
      type: 'select',
      currentValue: sess.toolsMode,
      options: [
        { value: 'coding-agent', name: 'Coding Agent (读写/搜索/Shell)' },
        { value: 'chat-only', name: 'Chat Only (纯对话无工具)' },
      ],
    },
  ];
}

export async function createStandaloneDirectContext(opts?: {
  spillsDir?: string;
  pluginsConfigPath?: string;
  loadPersistedPlugins?: boolean;
}): Promise<Context> {
  const ctx = new Context();
  await ctx.plugin(AcpService);
  await ctx.plugin(LlmService);
  await ctx.plugin(ToolsService);
  await ctx.plugin({
    name: 'context-service',
    inject: ['acp', 'llm'],
    apply(subCtx) {
      new ContextService(subCtx, { spillsDir: opts?.spillsDir });
    },
  });
  const shouldLoadPersisted = opts?.loadPersistedPlugins ?? Boolean(opts?.pluginsConfigPath);
  const persisted = shouldLoadPersisted
    ? loadPersistedBuiltinPluginSettings(opts?.pluginsConfigPath)
    : {};
  const builtins = [
    codingToolsPlugin,
    permissionGuardPlugin,
    contextAssemblerPlugin,
    toolOutputPrunerPlugin,
    contextCompactorPlugin,
  ] as const;
  for (const mod of builtins) {
    const saved = persisted[mod.id];
    const enabled = saved ? saved.enabled : mod.defaultEnabled;
    if (!enabled) continue;
    try {
      const parsedCfg = mod.Config ? mod.Config.parse(saved?.config ?? {}) : (saved?.config ?? {});
      await ctx.plugin(mod as any, parsedCfg);
    } catch {
      await ctx.plugin(mod as any, {});
    }
  }
  return ctx;
}

const MAX_DIRECT_SESSIONS = 64;

function toAcpRequestError(err: unknown): never {
  if (err instanceof RequestError) {
    throw err;
  }
  if (err instanceof DomainError) {
    if (err.statusCode === 400) {
      throw RequestError.invalidParams({ details: err.message }, err.message);
    }
    if (err.statusCode === 404) {
      throw RequestError.resourceNotFound(err.message);
    }
    if (err.statusCode === 403) {
      throw new RequestError(-32003, err.message, { code: err.code, details: err.message });
    }
    if (err.statusCode === 409) {
      throw new RequestError(-32009, err.message, { code: err.code, details: err.message });
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  throw RequestError.internalError({ details: msg }, msg);
}

export class DirectApiAgent implements Agent {
  private readonly sessions = new Map<string, DirectSession>();
  private ctx?: Context;
  private readonly ctxReady: Promise<Context>;
  private readonly ownsContext: boolean;

  constructor(
    private readonly conn: AgentSideConnection,
    private readonly getProvider: () => DirectApiProvider,
    private readonly getAllowedCwds: () => string[],
    private readonly emitDiag?: (stream: 'stderr' | 'lifecycle', text: string) => void,
    cordisCtx?: Context,
  ) {
    if (cordisCtx) {
      this.ctx = cordisCtx;
      this.ownsContext = false;
      this.ctxReady = Promise.resolve(cordisCtx);
    } else {
      this.ownsContext = true;
      this.ctxReady = createStandaloneDirectContext().then((c) => {
        this.ctx = c;
        return c;
      });
    }
  }

  private async ensureContext(): Promise<Context> {
    return this.ctx ?? (await this.ctxReady);
  }

  private evictOldestIdleSessionIfNeeded(ctx: Context, providerId: string): void {
    while (this.sessions.size >= MAX_DIRECT_SESSIONS) {
      let oldest: DirectSession | null = null;
      for (const s of this.sessions.values()) {
        if (s.activeAbort) continue;
        if (!oldest || s.updatedAt < oldest.updatedAt) {
          oldest = s;
        }
      }
      if (!oldest) break;
      oldest.sessionAbort.abort();
      ctx.context?.unregisterDirectSession(providerId, oldest.id);
      this.sessions.delete(oldest.id);
    }
  }

  async dispose(): Promise<void> {
    const providerId = this.getProvider().id;
    let ctx = this.ctx;
    if (!ctx && this.ownsContext) {
      try {
        ctx = await this.ctxReady;
      } catch {
        ctx = undefined;
      }
    }
    for (const sess of this.sessions.values()) {
      sess.activeAbort?.abort();
      sess.activeAbort = null;
      sess.sessionAbort.abort();
      ctx?.context?.unregisterDirectSession(providerId, sess.id);
    }
    this.sessions.clear();
    if (this.ownsContext && ctx) {
      try {
        await ctx.fiber.dispose();
      } catch {
        // ignore standalone context dispose errors
      }
    }
  }

  async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
    const p = this.getProvider();
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: `acp-bridge-direct:${p.id}`,
        title: p.name,
        version: '0.2.0',
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: false,
          audio: false,
          embeddedContext: true,
        },
        sessionCapabilities: {
          list: {},
          resume: {},
          close: {},
        },
      },
      authMethods: [],
    };
  }

  async authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse> {
    return {};
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const ctx = await this.ensureContext();
    const p = this.getProvider();
    let cwd: string;
    try {
      cwd = validateAllowedCwd(params.cwd || p.defaultCwd || process.cwd(), this.getAllowedCwds());
    } catch (err) {
      throw toAcpRequestError(err);
    }
    this.evictOldestIdleSessionIfNeeded(ctx, p.id);
    const id = 'sess_' + crypto.randomBytes(6).toString('hex');
    const sess: DirectSession = {
      id,
      cwd,
      model: p.defaultModel,
      toolsMode: p.toolsMode || 'coding-agent',
      title: '新对话',
      updatedAt: new Date().toISOString(),
      messages: [],
      activeAbort: null,
      sessionAbort: new AbortController(),
    };
    this.sessions.set(id, sess);
    ctx.context?.registerDirectSession({
      providerId: p.id,
      sessionId: id,
      getProvider: () => this.getProvider(),
      getModel: () => sess.model,
      getCwd: () => sess.cwd,
      getMessages: () => sess.messages,
      isBusy: () => Boolean(sess.activeAbort),
      replaceMessages: (next) => {
        sess.messages = next;
        sess.updatedAt = new Date().toISOString();
      },
      notifyCompaction: async (summary, stats) => {
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: {
              type: 'text',
              text: `\n[上下文已压缩：约 ${stats.beforeTokens} → ${stats.afterTokens} tokens]\n`,
            },
          },
        });
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: {
            sessionUpdate: 'usage_update',
            used: stats.afterTokens,
            size: stats.size,
          },
        });
      },
    });
    return {
      sessionId: id,
      configOptions: buildConfigOptions(p, sess),
    };
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    let filterCwd: string | null = null;
    if (typeof params.cwd === 'string' && params.cwd.trim()) {
      try {
        filterCwd = resolveRealPathWithMissingSuffix(params.cwd);
      } catch (err) {
        if (err instanceof DomainError) throw toAcpRequestError(err);
        return { sessions: [] };
      }
    }
    const items = Array.from(this.sessions.values())
      .filter((s) => {
        if (!filterCwd) return true;
        try {
          return resolveRealPathWithMissingSuffix(s.cwd) === filterCwd;
        } catch {
          return s.cwd === filterCwd;
        }
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((s) => ({
        sessionId: s.id,
        cwd: s.cwd,
        title: s.title,
        updatedAt: s.updatedAt,
      }));
    return { sessions: items };
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (!sess) throw toAcpRequestError(notFound(`Session not found: ${params.sessionId}`));
    try {
      if (typeof params.cwd === 'string' && params.cwd.trim()) {
        validateAllowedCwd(params.cwd, this.getAllowedCwds());
      }
      validateAllowedCwd(sess.cwd, this.getAllowedCwds());
    } catch (err) {
      throw toAcpRequestError(err);
    }
    for (const msg of sess.messages) {
      if (msg.role === 'user') {
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: msg.content } },
        });
      } else if (msg.role === 'assistant' && msg.content) {
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: msg.content } },
        });
      }
    }
    return { configOptions: buildConfigOptions(this.getProvider(), sess) };
  }

  async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (!sess) throw toAcpRequestError(notFound(`Session not found: ${params.sessionId}`));
    try {
      if (typeof params.cwd === 'string' && params.cwd.trim()) {
        validateAllowedCwd(params.cwd, this.getAllowedCwds());
      }
      validateAllowedCwd(sess.cwd, this.getAllowedCwds());
    } catch (err) {
      throw toAcpRequestError(err);
    }
    return { configOptions: buildConfigOptions(this.getProvider(), sess) };
  }

  async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (sess) {
      sess.activeAbort?.abort();
      sess.sessionAbort.abort();
      const ctx = this.ctx ?? (await this.ctxReady);
      ctx.context?.unregisterDirectSession(this.getProvider().id, sess.id);
      this.sessions.delete(params.sessionId);
    }
    return {};
  }

  async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (!sess) throw toAcpRequestError(notFound(`Session not found: ${params.sessionId}`));
    const p = this.getProvider();
    if (params.configId === 'model' && typeof params.value === 'string') {
      sess.model = params.value;
    } else if (params.configId === 'tools_mode' && (params.value === 'chat-only' || params.value === 'coding-agent')) {
      sess.toolsMode = params.value;
    }
    const configOptions = buildConfigOptions(p, sess);
    await this.conn.sessionUpdate({
      sessionId: sess.id,
      update: { sessionUpdate: 'config_option_update', configOptions },
    });
    return { configOptions };
  }

  async cancel(params: CancelNotification): Promise<void> {
    const sess = this.sessions.get(params.sessionId);
    if (sess?.activeAbort) {
      sess.activeAbort.abort();
    }
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (!sess) throw toAcpRequestError(notFound(`Session not found: ${params.sessionId}`));
    if (sess.activeAbort) {
      throw toAcpRequestError(conflict('该会话已有正在进行的请求，请等待完成或先取消'));
    }

    const userText = extractPromptText(params.prompt).trim();
    if (!userText) return { stopReason: 'end_turn' };

    // Synchronously claim activeAbort BEFORE any await (F-20)
    const abort = new AbortController();
    sess.activeAbort = abort;

    // Built-in /compact slash command for Direct-API sessions
    if (/^\/compact(?:\s+([\s\S]*))?$/i.test(userText)) {
      const p = this.getProvider();
      const focus = userText.replace(/^\/compact\s*/i, '').trim() || undefined;
      try {
        const ctx = await this.ensureContext();
        const res = await ctx.context.compactDirectSession(p.id, sess.id, {
          focus,
          trigger: 'manual',
          skipBusyCheck: true,
          signal: abort.signal,
        });
        if (abort.signal.aborted) {
          return { stopReason: 'cancelled' };
        }
        const reply = res.compacted
          ? `✅ 已完成上下文压缩：消息从 ${res.beforeMessages} 条精简为 ${res.afterMessages} 条，估算 Token 从 ~${res.beforeTokens} 降至 ~${res.afterTokens}。\n\n${res.summary}`
          : `ℹ️ ${res.reason || '当前会话消息较少，暂无需压缩。'}`;
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
        });
      } catch (err) {
        if (abort.signal.aborted) {
          return { stopReason: 'cancelled' };
        }
        const msg = err instanceof Error ? err.message : String(err);
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `压缩失败：${msg}` } },
        });
      } finally {
        if (sess.activeAbort === abort) {
          sess.activeAbort = null;
        }
        sess.updatedAt = new Date().toISOString();
      }
      return { stopReason: 'end_turn' };
    }

    try {
      const ctx = await this.ensureContext();
      if (sess.messages.length === 0) {
        sess.title = userText.slice(0, 42);
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'session_info_update', title: sess.title, updatedAt: new Date().toISOString() },
        });
      }
      if (abort.signal.aborted) return { stopReason: 'cancelled' };

      sess.messages.push({ role: 'user', content: userText });
      sess.updatedAt = new Date().toISOString();

      const p = this.getProvider();
      const apiKey = resolveDirectApiKey(p);
      const maxSteps = sess.toolsMode === 'coding-agent' ? 12 : 1;

      const loopRes = await runDirectAgentLoop(
        ctx,
        {
          provider: p,
          apiKey,
          sessionId: sess.id,
          cwd: sess.cwd,
          model: sess.model,
          toolsMode: sess.toolsMode,
          systemPrompt: p.systemPrompt || '',
          getMessages: () => sess.messages,
          maxSteps,
          signal: abort.signal,
        },
        {
          onThoughtDelta: async (text) => {
            await this.conn.sessionUpdate({
              sessionId: sess.id,
              update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } },
            });
          },
          onTextDelta: async (text) => {
            await this.conn.sessionUpdate({
              sessionId: sess.id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
            });
          },
          onStepUsage: async (stepUsage, _cumulativeUsage, contextWindow) => {
            if (stepUsage.totalTokens || stepUsage.inputTokens) {
              const used =
                stepUsage.totalTokens ?? ((stepUsage.inputTokens || 0) + (stepUsage.outputTokens || 0));
              await this.conn.sessionUpdate({
                sessionId: sess.id,
                update: { sessionUpdate: 'usage_update', used, size: contextWindow },
              });
            }
          },
          onDisallowedTool: async (tc, parsedArgs, reason) => {
            const title = `${tc.name}(${Object.values(parsedArgs).map((v) => String(v).slice(0, 60)).join(', ')})`;
            await this.conn.sessionUpdate({
              sessionId: sess.id,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: tc.id,
                name: tc.name,
                title,
                kind: ctx.tools.get(tc.name)?.definition.kind ?? 'other',
                status: 'failed',
                rawInput: parsedArgs,
              },
            });
            await this.conn.sessionUpdate({
              sessionId: sess.id,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: tc.id,
                status: 'failed',
                rawOutput: { error: reason },
              },
            });
            return `Error: ${reason}`;
          },
          executeTool: (tc, parsedArgs) =>
            this.executeToolWithPermission(ctx, p.id, sess, tc, parsedArgs, abort.signal),
        },
      );

      return { stopReason: loopRes.stopReason };
    } catch (err) {
      if (abort.signal.aborted) return { stopReason: 'cancelled' };
      const msg = err instanceof Error ? err.message : String(err);
      this.emitDiag?.('stderr', `[direct-api error] ${msg}`);
      throw toAcpRequestError(err);
    } finally {
      if (sess.activeAbort === abort) {
        sess.activeAbort = null;
      }
      sess.updatedAt = new Date().toISOString();
    }
  }

  private async executeToolWithPermission(
    ctx: Context,
    providerId: string,
    sess: DirectSession,
    tc: LlmToolCall,
    parsedArgs: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<string> {
    const registered = ctx.tools.get(tc.name);
    const def = registered?.definition;

    const title = `${tc.name}(${Object.values(parsedArgs).map((v) => String(v).slice(0, 60)).join(', ')})`;
    await this.conn.sessionUpdate({
      sessionId: sess.id,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: tc.id,
        name: tc.name,
        title,
        kind: def?.kind ?? 'other',
        status: def?.mutating ? 'pending' : 'in_progress',
        rawInput: parsedArgs,
      },
    });

    if (def?.mutating) {
      const options = [
        { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' as const },
        { optionId: 'reject_once', name: '拒绝本次', kind: 'reject_once' as const },
      ];
      const decision = await ctx.acp.evaluatePermission(
        {
          providerId,
          sessionId: sess.id,
          cwd: sess.cwd,
          allowedCwds: this.getAllowedCwds(),
          toolCallId: tc.id,
          toolName: tc.name,
          title,
          kind: def.kind,
          mutating: def.mutating,
          rawInput: parsedArgs,
          options,
        },
        async () => {
          if (signal.aborted) {
            return { outcome: 'reject' as const, reason: 'Cancelled by user' };
          }
          let onAbort: (() => void) | undefined;
          const abortPromise = new Promise<{ outcome: 'reject'; reason: string }>((resolve) => {
            onAbort = () => resolve({ outcome: 'reject', reason: 'Cancelled by user' });
            signal.addEventListener('abort', onAbort, { once: true });
          });
          const permPromise = this.conn
            .requestPermission({
              sessionId: sess.id,
              toolCall: {
                toolCallId: tc.id,
                name: tc.name,
                title,
                kind: def.kind,
                status: 'pending',
                rawInput: parsedArgs,
              },
              options,
            })
            .then((perm) => {
              if (perm.outcome.outcome !== 'selected') {
                return { outcome: 'reject' as const, reason: 'User rejected permission' };
              }
              const selectedId = perm.outcome.optionId;
              const matched = options.find((o) => o.optionId === selectedId);
              const cls = classifyPermissionOption(matched ?? { optionId: selectedId });
              const approved = cls === 'allow_once' || cls === 'allow_always';
              return approved
                ? {
                    outcome: 'allow' as const,
                    optionId: selectedId,
                  }
                : { outcome: 'reject' as const, reason: 'User rejected permission' };
            });
          permPromise.catch(() => {});
          try {
            return await Promise.race([permPromise, abortPromise]);
          } finally {
            if (onAbort) signal.removeEventListener('abort', onAbort);
          }
        },
      );

      if (decision.outcome !== 'allow') {
        const rejectReason = decision.reason || 'User rejected permission';
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: tc.id,
            status: 'failed',
            rawOutput: { error: rejectReason },
          },
        });
        return `Error: ${rejectReason}`;
      }

      await this.conn.sessionUpdate({
        sessionId: sess.id,
        update: { sessionUpdate: 'tool_call_update', toolCallId: tc.id, status: 'in_progress' },
      });
    }

    const execResult = await ctx.tools.execute({
      providerId,
      sessionId: sess.id,
      cwd: sess.cwd,
      allowedCwds: this.getAllowedCwds(),
      toolCallId: tc.id,
      toolName: tc.name,
      args: parsedArgs,
      signal,
      meta: {},
      requestPermission: async (permReq) => {
        const abortSignals: AbortSignal[] = [signal, sess.sessionAbort.signal];
        if (permReq.signal) abortSignals.push(permReq.signal);
        if (abortSignals.some((s) => s.aborted) || !this.sessions.has(sess.id)) {
          return { outcome: 'cancel' as const };
        }
        const normalizeOptionKind = (
          opt: { optionId: string; kind?: string },
        ): 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' => {
          const cls = classifyPermissionOption(opt);
          if (
            cls === 'allow_once' ||
            cls === 'allow_always' ||
            cls === 'reject_once' ||
            cls === 'reject_always'
          ) {
            return cls;
          }
          return 'reject_once';
        };
        const allowedToolKinds = new Set([
          'read',
          'edit',
          'delete',
          'move',
          'search',
          'execute',
          'think',
          'fetch',
          'switch_mode',
          'other',
        ]);
        const effectiveMutating =
          permReq.mutating === true ||
          isPermissionRequestMutating(permReq.kind, permReq.rawInput, permReq.toolName);
        const rawLowerToolKind = (permReq.kind || 'other').trim().toLowerCase();
        const lowerToolKind =
          effectiveMutating &&
          (!rawLowerToolKind ||
            rawLowerToolKind === 'read' ||
            rawLowerToolKind === 'search' ||
            rawLowerToolKind === 'think')
            ? 'execute'
            : rawLowerToolKind;
        const safeToolKind = (allowedToolKinds.has(lowerToolKind) ? lowerToolKind : 'other') as
          | 'read'
          | 'edit'
          | 'delete'
          | 'move'
          | 'search'
          | 'execute'
          | 'think'
          | 'fetch'
          | 'switch_mode'
          | 'other';
        const opts =
          permReq.options && permReq.options.length > 0
            ? permReq.options.map((o) => ({
                optionId: o.optionId,
                name: o.name,
                kind: normalizeOptionKind(o),
              }))
            : [
                { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' as const },
                { optionId: 'reject_once', name: '拒绝本次', kind: 'reject_once' as const },
              ];
        let onAbort: (() => void) | undefined;
        const abortPromise = new Promise<{ outcome: 'cancel' }>((resolve) => {
          onAbort = () => resolve({ outcome: 'cancel' });
          for (const s of abortSignals) s.addEventListener('abort', onAbort, { once: true });
        });
        const permPromise = this.conn
          .requestPermission({
            sessionId: sess.id,
            toolCall: {
              toolCallId: permReq.toolCallId,
              ...(permReq.toolName ? { name: permReq.toolName } : {}),
              title: permReq.title,
              kind: safeToolKind,
              status: 'pending',
              rawInput: permReq.rawInput,
            },
            options: opts,
          })
          .then((perm) => {
            if (perm.outcome.outcome === 'cancelled') {
              return { outcome: 'cancel' as const };
            }
            const optId = perm.outcome.optionId;
            const matched = opts.find((o) => o.optionId === optId);
            const cls = classifyPermissionOption(matched ?? { optionId: optId });
            if (cls === 'cancel') {
              return { outcome: 'cancel' as const };
            }
            const approved = cls === 'allow_once' || cls === 'allow_always';
            return approved
              ? { outcome: 'allow' as const, optionId: optId }
              : { outcome: 'reject' as const, optionId: optId };
          })
          .catch(() => ({ outcome: 'cancel' as const }));
        try {
          return await Promise.race([permPromise, abortPromise]);
        } finally {
          if (onAbort) {
            for (const s of abortSignals) s.removeEventListener('abort', onAbort);
          }
        }
      },
    });

    if (execResult.ok) {
      await this.conn.sessionUpdate({
        sessionId: sess.id,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: tc.id,
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: execResult.output.slice(0, 4000) } }],
          rawOutput: { text: execResult.output.slice(0, 4000) },
        },
      });
      return execResult.output;
    }

    await this.conn.sessionUpdate({
      sessionId: sess.id,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: tc.id,
        status: 'failed',
        rawOutput: { error: execResult.error || execResult.output },
      },
    });
    return execResult.output;
  }
}

export class DirectApiAcpTransport implements AcpTransport {
  readonly kind = 'direct-api' as const;
  readonly pid = null;
  private _running = false;
  private _startedAt: string | null = null;
  private _lastError: string | null = null;
  private inboundWriter: WritableStreamDefaultWriter<AnyMessage> | null = null;
  private outboundReader: ReadableStreamDefaultReader<AnyMessage> | null = null;
  private agent: DirectApiAgent | null = null;
  private msgListeners = new Set<(msg: unknown) => void>();
  private diagListeners = new Set<(ev: DiagEvent) => void>();

  constructor(
    private readonly getProvider: () => DirectApiProvider,
    private readonly getAllowedCwds: () => string[],
    private readonly cordisCtx?: Context,
  ) {}

  get running(): boolean {
    return this._running;
  }

  get startedAt(): string | null {
    return this._startedAt;
  }

  get lastError(): string | null {
    return this._lastError;
  }

  private emitDiag(stream: 'stderr' | 'lifecycle', text: string): void {
    const ev: DiagEvent = { stream, text, ts: Date.now() };
    for (const cb of this.diagListeners) cb(ev);
  }

  async start(): Promise<void> {
    if (this._running) return;
    this._lastError = null;
    const inbound = new TransformStream<AnyMessage, AnyMessage>();
    const outbound = new TransformStream<AnyMessage, AnyMessage>();
    this.inboundWriter = inbound.writable.getWriter();

    new AgentSideConnection(
      (conn) => {
        const agent = new DirectApiAgent(
          conn,
          this.getProvider,
          this.getAllowedCwds,
          (s, t) => this.emitDiag(s, t),
          this.cordisCtx,
        );
        this.agent = agent;
        return agent;
      },
      { readable: inbound.readable, writable: outbound.writable },
    );

    this._running = true;
    this._startedAt = new Date().toISOString();
    const p = this.getProvider();
    this.emitDiag('lifecycle', `Started built-in Direct-API ACP Server (${p.apiFormat} @ ${p.baseUrl})`);

    const reader = outbound.readable.getReader();
    this.outboundReader = reader;
    const pump = async () => {
      try {
        while (this._running) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const cb of this.msgListeners) cb(value);
        }
      } catch (err) {
        if (this._running) {
          this._lastError = err instanceof Error ? err.message : String(err);
          this.emitDiag('stderr', `Outbound stream error: ${this._lastError}`);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
        if (this.outboundReader === reader) {
          this.outboundReader = null;
        }
      }
    };
    void pump();
  }

  async stop(): Promise<void> {
    if (!this._running && !this.agent && !this.outboundReader && !this.inboundWriter) return;
    this._running = false;
    const agent = this.agent;
    const reader = this.outboundReader;
    const writer = this.inboundWriter;
    this.agent = null;
    this.outboundReader = null;
    this.inboundWriter = null;
    try {
      await agent?.dispose();
    } catch {
      // ignore
    }
    try {
      await reader?.cancel();
    } catch {
      // ignore
    }
    try {
      await writer?.close();
    } catch {
      // ignore
    }
    this.emitDiag('lifecycle', 'Stopped built-in Direct-API ACP Server');
  }

  async send(msg: unknown): Promise<void> {
    if (!this._running || !this.inboundWriter) {
      throw new Error('内置 Direct-API ACP Server 未运行');
    }
    await this.inboundWriter.write(msg as AnyMessage);
  }

  onMessage(cb: (msg: unknown) => void): () => void {
    this.msgListeners.add(cb);
    return () => this.msgListeners.delete(cb);
  }

  onDiag(cb: (ev: DiagEvent) => void): () => void {
    this.diagListeners.add(cb);
    return () => this.diagListeners.delete(cb);
  }
}

/**
 * Expose the exact same built-in Direct-API ACP Server directly over process stdin/stdout
 * so Zed / JetBrains / any ACP client can connect with `--acp-server --provider <id>`.
 */
export async function runDirectApiStdioServer(
  provider: DirectApiProvider,
  allowedCwds: string[],
): Promise<void> {
  const ctx = await createStandaloneDirectContext({ loadPersistedPlugins: true });
  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );
  const agentRef: { current: DirectApiAgent | null } = { current: null };
  const conn = new AgentSideConnection(
    (c) => {
      const created = new DirectApiAgent(
        c,
        () => provider,
        () => allowedCwds,
        (_s, text) => process.stderr.write(`${text}\n`),
        ctx,
      );
      agentRef.current = created;
      return created;
    },
    stream,
  );
  try {
    await conn.closed;
  } finally {
    await agentRef.current?.dispose().catch(() => {});
    await ctx.fiber.dispose();
  }
}
