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
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionConfigOption,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  ndJsonStream,
} from '@agentclientprotocol/sdk';
import { Context } from '@deepseek-ai/cordis';
import { resolveDirectApiKey, validateAllowedCwd } from './config.js';
import { AcpService } from './cordis/acp-service.js';
import { ContextService } from './cordis/context-service.js';
import { LlmService } from './cordis/llm-service.js';
import { ToolsService } from './cordis/tools-service.js';
import type { LlmMessage, LlmToolCall, LlmUsage } from './cordis/types.js';
import * as codingToolsPlugin from './plugins/coding-tools.js';
import * as contextAssemblerPlugin from './plugins/context-assembler.js';
import * as contextCompactorPlugin from './plugins/context-compactor.js';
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

function createStandaloneDirectContext(): Context {
  const ctx = new Context();
  ctx.plugin(AcpService);
  ctx.plugin(LlmService);
  ctx.plugin(ToolsService);
  ctx.plugin({
    name: 'context-service',
    inject: ['acp', 'llm'],
    apply(subCtx) {
      new ContextService(subCtx);
    },
  });
  ctx.plugin(codingToolsPlugin);
  ctx.plugin(contextAssemblerPlugin);
  ctx.plugin(toolOutputPrunerPlugin);
  ctx.plugin(contextCompactorPlugin);
  return ctx;
}

export class DirectApiAgent implements Agent {
  private readonly sessions = new Map<string, DirectSession>();
  private readonly ctx: Context;

  constructor(
    private readonly conn: AgentSideConnection,
    private readonly getProvider: () => DirectApiProvider,
    private readonly getAllowedCwds: () => string[],
    private readonly emitDiag?: (stream: 'stderr' | 'lifecycle', text: string) => void,
    cordisCtx?: Context,
  ) {
    this.ctx = cordisCtx ?? createStandaloneDirectContext();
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
    const p = this.getProvider();
    const cwd = validateAllowedCwd(params.cwd || p.defaultCwd || process.cwd(), this.getAllowedCwds());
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
    };
    this.sessions.set(id, sess);
    this.ctx.context?.registerDirectSession({
      providerId: p.id,
      sessionId: id,
      getProvider: () => this.getProvider(),
      getModel: () => sess.model,
      getCwd: () => sess.cwd,
      getMessages: () => sess.messages,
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
    const items = Array.from(this.sessions.values())
      .filter((s) => !params.cwd || s.cwd === params.cwd)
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
    if (!sess) throw new Error(`Session not found: ${params.sessionId}`);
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
    if (!sess) throw new Error(`Session not found: ${params.sessionId}`);
    return { configOptions: buildConfigOptions(this.getProvider(), sess) };
  }

  async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (sess) {
      sess.activeAbort?.abort();
      this.ctx.context?.unregisterDirectSession(this.getProvider().id, sess.id);
      this.sessions.delete(params.sessionId);
    }
    return {};
  }

  async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (!sess) throw new Error(`Session not found: ${params.sessionId}`);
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
    if (!sess) throw new Error(`Session not found: ${params.sessionId}`);
    if (sess.activeAbort) throw new Error('该会话已有正在进行的请求，请等待完成或先取消');

    const userText = extractPromptText(params.prompt).trim();
    if (!userText) return { stopReason: 'end_turn' };

    // Built-in /compact slash command for Direct-API sessions
    if (/^\/compact(?:\s+([\s\S]*))?$/i.test(userText)) {
      const p = this.getProvider();
      const focus = userText.replace(/^\/compact\s*/i, '').trim() || undefined;
      try {
        const res = await this.ctx.context.compactDirectSession(p.id, sess.id, {
          focus,
          trigger: 'manual',
        });
        const reply = res.compacted
          ? `✅ 已完成上下文压缩：消息从 ${res.beforeMessages} 条精简为 ${res.afterMessages} 条，估算 Token 从 ~${res.beforeTokens} 降至 ~${res.afterTokens}。\n\n${res.summary}`
          : `ℹ️ ${res.reason || '当前会话消息较少，暂无需压缩。'}`;
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `压缩失败：${msg}` } },
        });
      }
      return { stopReason: 'end_turn' };
    }

    if (sess.messages.length === 0) {
      sess.title = userText.slice(0, 42);
      await this.conn.sessionUpdate({
        sessionId: sess.id,
        update: { sessionUpdate: 'session_info_update', title: sess.title, updatedAt: new Date().toISOString() },
      });
    }

    sess.messages.push({ role: 'user', content: userText });
    sess.updatedAt = new Date().toISOString();

    const abort = new AbortController();
    sess.activeAbort = abort;

    try {
      const p = this.getProvider();
      const apiKey = resolveDirectApiKey(p);
      const maxSteps = sess.toolsMode === 'coding-agent' ? 12 : 1;

      for (let step = 0; step < maxSteps; step++) {
        if (abort.signal.aborted) return { stopReason: 'cancelled' };

        const contextWindow = this.ctx.llm.getContextWindow(sess.model, p.contextWindow);
        const availableTools =
          sess.toolsMode === 'coding-agent' ? this.ctx.tools.listDefinitions() : [];

        // Allow Phase 2 context plugins to assemble system prompt, prune/compact history, or adjust tools
        const assembled = await this.ctx.waterfall(
          'context/assemble',
          {
            provider: p,
            sessionId: sess.id,
            cwd: sess.cwd,
            model: sess.model,
            toolsMode: sess.toolsMode,
            systemPrompt: p.systemPrompt || '',
            messages: sess.messages,
            tools: availableTools,
            contextWindow,
            step,
          },
          async () => ({
            systemPrompt: p.systemPrompt || '',
            messages: sess.messages,
            tools: availableTools,
          }),
        );

        let assistantText = '';
        const toolCalls: LlmToolCall[] = [];
        let usage: LlmUsage | undefined;

        const stream = this.ctx.llm.stream({
          provider: p,
          apiKey,
          model: sess.model,
          systemPrompt: assembled.systemPrompt,
          messages: assembled.messages,
          tools: assembled.tools,
          temperature: p.temperature,
          maxTokens: p.maxTokens,
          signal: abort.signal,
          sessionId: sess.id,
        });

        for await (const chunk of stream) {
          if (abort.signal.aborted) return { stopReason: 'cancelled' };
          if (chunk.type === 'thought-delta') {
            await this.conn.sessionUpdate({
              sessionId: sess.id,
              update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: chunk.text } },
            });
          } else if (chunk.type === 'text-delta') {
            assistantText += chunk.text;
            await this.conn.sessionUpdate({
              sessionId: sess.id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk.text } },
            });
          } else if (chunk.type === 'tool-call') {
            toolCalls.push(chunk.toolCall);
          } else if (chunk.type === 'usage') {
            usage = chunk.usage;
          }
        }

        if (abort.signal.aborted) return { stopReason: 'cancelled' };

        if (usage && (usage.totalTokens || usage.inputTokens)) {
          const used = usage.totalTokens ?? ((usage.inputTokens || 0) + (usage.outputTokens || 0));
          await this.conn.sessionUpdate({
            sessionId: sess.id,
            update: { sessionUpdate: 'usage_update', used, size: contextWindow },
          });
        }

        if (toolCalls.length === 0 || sess.toolsMode !== 'coding-agent') {
          sess.messages.push({ role: 'assistant', content: assistantText });
          sess.updatedAt = new Date().toISOString();
          return { stopReason: 'end_turn' };
        }

        sess.messages.push({
          role: 'assistant',
          content: assistantText || '',
          tool_calls: toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          })),
        });

        for (const tc of toolCalls) {
          if (abort.signal.aborted) return { stopReason: 'cancelled' };
          const output = await this.executeToolWithPermission(p.id, sess, tc, abort.signal);
          sess.messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: output,
          });
        }
      }

      return { stopReason: 'max_turn_requests' };
    } catch (err) {
      if (abort.signal.aborted) return { stopReason: 'cancelled' };
      const msg = err instanceof Error ? err.message : String(err);
      this.emitDiag?.('stderr', `[direct-api error] ${msg}`);
      throw err;
    } finally {
      sess.activeAbort = null;
      sess.updatedAt = new Date().toISOString();
    }
  }

  private async executeToolWithPermission(
    providerId: string,
    sess: DirectSession,
    tc: LlmToolCall,
    signal: AbortSignal,
  ): Promise<string> {
    const registered = this.ctx.tools.get(tc.name);
    const def = registered?.definition;
    let parsedArgs: Record<string, unknown> = {};
    try {
      parsedArgs = JSON.parse(tc.arguments || '{}');
    } catch {
      parsedArgs = { raw: tc.arguments };
    }

    const title = `${tc.name}(${Object.values(parsedArgs).map((v) => String(v).slice(0, 60)).join(', ')})`;
    await this.conn.sessionUpdate({
      sessionId: sess.id,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: tc.id,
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
      const decision = await this.ctx.acp.evaluatePermission(
        {
          providerId,
          sessionId: sess.id,
          toolCallId: tc.id,
          toolName: tc.name,
          title,
          kind: def.kind,
          mutating: def.mutating,
          rawInput: parsedArgs,
          options,
        },
        async () => {
          const perm = await this.conn.requestPermission({
            sessionId: sess.id,
            toolCall: {
              toolCallId: tc.id,
              title,
              kind: def.kind,
              status: 'pending',
              rawInput: parsedArgs,
            },
            options,
          });
          const approved =
            perm.outcome.outcome === 'selected' && perm.outcome.optionId.startsWith('allow');
          return approved
            ? { outcome: 'allow', optionId: perm.outcome.outcome === 'selected' ? perm.outcome.optionId : 'allow_once' }
            : { outcome: 'reject', reason: 'User rejected permission' };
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

    const execResult = await this.ctx.tools.execute({
      providerId,
      sessionId: sess.id,
      cwd: sess.cwd,
      allowedCwds: this.getAllowedCwds(),
      toolCallId: tc.id,
      toolName: tc.name,
      args: parsedArgs,
      signal,
      meta: {},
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
  private outboundAbort: AbortController | null = null;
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
    this.outboundAbort = new AbortController();

    new AgentSideConnection(
      (conn) =>
        new DirectApiAgent(
          conn,
          this.getProvider,
          this.getAllowedCwds,
          (s, t) => this.emitDiag(s, t),
          this.cordisCtx,
        ),
      { readable: inbound.readable, writable: outbound.writable },
    );

    this._running = true;
    this._startedAt = new Date().toISOString();
    const p = this.getProvider();
    this.emitDiag('lifecycle', `Started built-in Direct-API ACP Server (${p.apiFormat} @ ${p.baseUrl})`);

    const reader = outbound.readable.getReader();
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
      }
    };
    void pump();
  }

  async stop(): Promise<void> {
    if (!this._running) return;
    this._running = false;
    this.outboundAbort?.abort();
    try {
      await this.inboundWriter?.close();
    } catch {
      // ignore
    }
    this.inboundWriter = null;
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
  const ctx = createStandaloneDirectContext();
  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );
  const conn = new AgentSideConnection(
    (c) =>
      new DirectApiAgent(
        c,
        () => provider,
        () => allowedCwds,
        (_s, text) => process.stderr.write(`${text}\n`),
        ctx,
      ),
    stream,
  );
  try {
    await conn.closed;
  } finally {
    await ctx.fiber.dispose();
  }
}
