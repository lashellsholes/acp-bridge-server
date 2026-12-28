import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import { SPILLS_DIR } from '../config.js';
import type { DirectApiProvider } from '../types.js';
import type {
  CompactSessionResult,
  HandoffBuildRequest,
  HandoffBuildResult,
  HandoffTurnInput,
  LlmMessage,
  LlmToolDefinition,
  PromptSectionDefinition,
  SessionContextStats,
} from './types.js';

export interface DirectSessionContextHandle {
  providerId: string;
  sessionId: string;
  getProvider(): DirectApiProvider;
  getModel(): string;
  getCwd(): string;
  getMessages(): LlmMessage[];
  replaceMessages(nextMessages: LlmMessage[]): void;
  notifyCompaction?(summary: string, stats: { beforeTokens: number; afterTokens: number; size: number }): Promise<void>;
}

export type SessionCompactorFn = (params: {
  handle: DirectSessionContextHandle;
  focus?: string;
  trigger: 'auto' | 'manual';
  keepRecentMessages?: number;
}) => Promise<CompactSessionResult>;

interface PassiveSessionTracker {
  providerId: string;
  sessionId: string;
  turns: HandoffTurnInput[];
  streamingAssistantBuf: string;
  reportedUsedTokens?: number;
  reportedContextWindow?: number;
  spilledCount: number;
  compactionCount: number;
  lastCompactedAt?: string;
  updatedAt: number;
}

/**
 * Lightweight CJK + ASCII token estimator (zero heavy tokenizer dependencies).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 0.72 + other * 0.28);
}

export function estimateMessagesTokens(
  messages: readonly LlmMessage[],
  systemPrompt = '',
  tools: readonly LlmToolDefinition[] = [],
): number {
  let total = estimateTokens(systemPrompt) + (systemPrompt ? 12 : 0);
  for (const m of messages) {
    total += 8 + estimateTokens(m.content || '');
    if (m.tool_calls?.length) {
      for (const tc of m.tool_calls) {
        total += 12 + estimateTokens(tc.function.name) + estimateTokens(tc.function.arguments || '');
      }
    }
  }
  for (const t of tools) {
    total += 24 + estimateTokens(t.name) + estimateTokens(t.description) + estimateTokens(JSON.stringify(t.parameters));
  }
  return total;
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'default';
}

export function buildExtractiveSummary(messages: readonly LlmMessage[], focus?: string): string {
  const userPoints: string[] = [];
  const assistantPoints: string[] = [];
  const toolsUsed = new Set<string>();

  for (const m of messages) {
    if (m.role === 'user' && m.content.trim()) {
      userPoints.push(m.content.replace(/\s+/g, ' ').trim().slice(0, 180));
    } else if (m.role === 'assistant') {
      if (m.tool_calls?.length) {
        for (const tc of m.tool_calls) toolsUsed.add(tc.function.name);
      }
      if (m.content.trim()) {
        assistantPoints.push(m.content.replace(/\s+/g, ' ').trim().slice(0, 220));
      }
    }
  }

  const lines: string[] = ['[上下文压缩摘要（保留早期对话关键事实）]'];
  if (focus?.trim()) {
    lines.push(`重点关注：${focus.trim()}`);
  }
  if (userPoints.length) {
    lines.push('用户历史诉求：');
    for (const pt of userPoints.slice(-6)) {
      lines.push(`- ${pt}`);
    }
  }
  if (toolsUsed.size) {
    lines.push(`已调用工具：${Array.from(toolsUsed).join(', ')}`);
  }
  if (assistantPoints.length) {
    lines.push('早期阶段结论与进展：');
    for (const pt of assistantPoints.slice(-5)) {
      lines.push(`- ${pt}`);
    }
  }
  return lines.join('\n');
}

export class ContextService extends Service {
  private readonly sections = new Map<string, PromptSectionDefinition>();
  private readonly directHandles = new Map<string, DirectSessionContextHandle>();
  private readonly trackers = new Map<string, PassiveSessionTracker>();
  private compactorFn: SessionCompactorFn | null = null;
  readonly spillsDir: string;

  constructor(ctx: Context, opts?: { spillsDir?: string }) {
    super(ctx, 'context');
    this.spillsDir = opts?.spillsDir || SPILLS_DIR;
    this.installPassiveObservers();
  }

  private sessionKey(providerId: string, sessionId: string): string {
    return `${providerId}::${sessionId}`;
  }

  private ensureTracker(providerId: string, sessionId: string): PassiveSessionTracker {
    const key = this.sessionKey(providerId, sessionId);
    let tr = this.trackers.get(key);
    if (!tr) {
      tr = {
        providerId,
        sessionId,
        turns: [],
        streamingAssistantBuf: '',
        spilledCount: 0,
        compactionCount: 0,
        updatedAt: Date.now(),
      };
      this.trackers.set(key, tr);
      // Bound in-memory trackers to avoid unbounded growth
      if (this.trackers.size > 120) {
        const oldestKey = Array.from(this.trackers.entries()).sort(
          (a, b) => a[1].updatedAt - b[1].updatedAt,
        )[0]?.[0];
        if (oldestKey) this.trackers.delete(oldestKey);
      }
    }
    tr.updatedAt = Date.now();
    return tr;
  }

  private flushAssistantBuf(tr: PassiveSessionTracker): void {
    const text = tr.streamingAssistantBuf.trim();
    if (text) {
      tr.turns.push({ role: 'assistant', text: text.slice(0, 12_000) });
      if (tr.turns.length > 80) tr.turns.splice(0, tr.turns.length - 80);
    }
    tr.streamingAssistantBuf = '';
  }

  private installPassiveObservers(): void {
    // Passively observe Mode A & Mode B RPC traffic to maintain cross-provider transcripts & usage snapshots
    this.ctx.on('acp/rpc-inbound', async (rpc, next) => {
      const method = rpc.message?.method;
      const sessionId = typeof rpc.message?.params?.sessionId === 'string' ? rpc.message.params.sessionId : '';
      if (method === 'session/prompt' && sessionId && Array.isArray(rpc.message?.params?.prompt)) {
        const tr = this.ensureTracker(rpc.providerId, sessionId);
        this.flushAssistantBuf(tr);
        const text = (rpc.message.params.prompt as any[])
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (text) {
          tr.turns.push({ role: 'user', text: text.slice(0, 12_000) });
          if (tr.turns.length > 80) tr.turns.splice(0, tr.turns.length - 80);
        }
      }
      return await next();
    });

    this.ctx.on('acp/rpc-outbound', (rpc, next) => {
      const msg = rpc.message;
      if (msg?.method === 'session/update' && msg.params?.sessionId && msg.params?.update) {
        const sessionId = String(msg.params.sessionId);
        const upd = msg.params.update;
        const tr = this.ensureTracker(rpc.providerId, sessionId);
        if (upd.sessionUpdate === 'agent_message_chunk' && upd.content?.type === 'text' && upd.content.text) {
          tr.streamingAssistantBuf += String(upd.content.text);
        } else if (upd.sessionUpdate === 'usage_update') {
          if (typeof upd.used === 'number') tr.reportedUsedTokens = upd.used;
          if (typeof upd.size === 'number') tr.reportedContextWindow = upd.size;
        }
      } else if (msg?.result?.stopReason && msg?.id !== undefined) {
        // Flush any streaming assistant text for this provider when a prompt turn settles
        for (const tr of this.trackers.values()) {
          if (tr.providerId === rpc.providerId && tr.streamingAssistantBuf) {
            this.flushAssistantBuf(tr);
          }
        }
      }
      return next();
    });
  }

  registerSection(section: PromptSectionDefinition, ownerCtx?: Context): () => void {
    const scope = ownerCtx ?? this.ctx;
    const prev = this.sections.get(section.id);
    const dispose = scope.effect(() => {
      this.sections.set(section.id, section);
      return () => {
        if (this.sections.get(section.id) === section) {
          if (prev) this.sections.set(section.id, prev);
          else this.sections.delete(section.id);
        }
      };
    }, `context.registerSection(${section.id})`);
    return () => {
      void dispose();
    };
  }

  listSections(): PromptSectionDefinition[] {
    return Array.from(this.sections.values()).sort((a, b) => a.priority - b.priority);
  }

  async resolveSections(req: {
    providerId: string;
    providerKind: 'stdio' | 'direct-api';
    sessionId: string;
    cwd: string;
    model?: string;
  }): Promise<Array<{ id: string; title: string; content: string }>> {
    const out: Array<{ id: string; title: string; content: string }> = [];
    for (const sec of this.listSections()) {
      const targetScope = sec.scope || 'direct-api';
      if (targetScope === 'direct-api' && req.providerKind !== 'direct-api') continue;
      try {
        const text = await sec.resolve(req);
        if (text && text.trim()) {
          out.push({ id: sec.id, title: sec.title, content: text.trim() });
        }
      } catch {
        // isolate faulty section resolvers
      }
    }
    return out;
  }

  registerCompactor(fn: SessionCompactorFn, ownerCtx?: Context): () => void {
    const scope = ownerCtx ?? this.ctx;
    const prev = this.compactorFn;
    const dispose = scope.effect(() => {
      this.compactorFn = fn;
      return () => {
        if (this.compactorFn === fn) {
          this.compactorFn = prev;
        }
      };
    }, 'context.registerCompactor');
    return () => {
      void dispose();
    };
  }

  registerDirectSession(handle: DirectSessionContextHandle): void {
    this.directHandles.set(this.sessionKey(handle.providerId, handle.sessionId), handle);
  }

  unregisterDirectSession(providerId: string, sessionId: string): void {
    this.directHandles.delete(this.sessionKey(providerId, sessionId));
  }

  getDirectSession(providerId: string, sessionId: string): DirectSessionContextHandle | undefined {
    return this.directHandles.get(this.sessionKey(providerId, sessionId));
  }

  recordSpill(providerId: string, sessionId: string): void {
    const tr = this.ensureTracker(providerId, sessionId);
    tr.spilledCount++;
  }

  recordCompaction(providerId: string, sessionId: string): void {
    const tr = this.ensureTracker(providerId, sessionId);
    tr.compactionCount++;
    tr.lastCompactedAt = new Date().toISOString();
  }

  spillToolOutput(
    providerId: string,
    sessionId: string,
    toolCallId: string,
    toolName: string,
    fullOutput: string,
  ): { filePath: string; totalChars: number; totalLines: number } {
    const dir = path.join(this.spillsDir, sanitizeSegment(sessionId));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fileName = `${Date.now()}_${sanitizeSegment(toolName)}_${sanitizeSegment(toolCallId)}.txt`;
    const filePath = path.join(dir, fileName);
    fs.writeFileSync(filePath, fullOutput, { mode: 0o600 });
    this.recordSpill(providerId, sessionId);
    return {
      filePath,
      totalChars: fullOutput.length,
      totalLines: fullOutput.split('\n').length,
    };
  }

  getSessionStats(providerId: string, sessionId: string): SessionContextStats {
    const key = this.sessionKey(providerId, sessionId);
    const handle = this.directHandles.get(key);
    const tr = this.trackers.get(key);
    const activeSections = this.listSections().map((s) => s.title || s.id);

    if (handle) {
      const p = handle.getProvider();
      const model = handle.getModel();
      const messages = handle.getMessages();
      const contextWindow = this.ctx.llm.getContextWindow(model, p.contextWindow);
      const estimatedTokens = estimateMessagesTokens(messages, p.systemPrompt || '');
      const toolResultCount = messages.filter((m) => m.role === 'tool').length;
      const effectiveUsed = Math.max(estimatedTokens, tr?.reportedUsedTokens ?? 0);
      return {
        providerId,
        sessionId,
        mode: 'direct-api',
        model,
        contextWindow,
        estimatedTokens,
        reportedUsedTokens: tr?.reportedUsedTokens,
        usageRatio: contextWindow > 0 ? Number((effectiveUsed / contextWindow).toFixed(4)) : 0,
        messageCount: messages.length,
        toolResultCount,
        spilledCount: tr?.spilledCount ?? 0,
        compactionCount: tr?.compactionCount ?? 0,
        activeSections,
        lastCompactedAt: tr?.lastCompactedAt,
        canCompact: messages.length >= 3,
      };
    }

    const turns = tr ? [...tr.turns] : [];
    if (tr?.streamingAssistantBuf.trim()) {
      turns.push({ role: 'assistant', text: tr.streamingAssistantBuf.trim() });
    }
    const estimatedTokens = turns.reduce((acc, t) => acc + 8 + estimateTokens(t.text), 0);
    const contextWindow = tr?.reportedContextWindow || 128_000;
    const effectiveUsed = tr?.reportedUsedTokens ?? estimatedTokens;

    return {
      providerId,
      sessionId,
      mode: 'stdio',
      contextWindow,
      estimatedTokens,
      reportedUsedTokens: tr?.reportedUsedTokens,
      usageRatio: contextWindow > 0 ? Number((effectiveUsed / contextWindow).toFixed(4)) : 0,
      messageCount: turns.length,
      toolResultCount: 0,
      spilledCount: tr?.spilledCount ?? 0,
      compactionCount: tr?.compactionCount ?? 0,
      activeSections: this.listSections()
        .filter((s) => s.scope === 'all')
        .map((s) => s.title || s.id),
      lastCompactedAt: tr?.lastCompactedAt,
      canCompact: false,
    };
  }

  async compactDirectSession(
    providerId: string,
    sessionId: string,
    opts?: { focus?: string; trigger?: 'auto' | 'manual'; keepRecentMessages?: number },
  ): Promise<CompactSessionResult> {
    const handle = this.getDirectSession(providerId, sessionId);
    if (!handle) {
      throw new Error(
        `未找到可压缩的内置直连会话 (${providerId}/${sessionId})。外部桥接 CLI 会话不支持侵入内部历史，请使用「跨服务交接 (Handoff)」。`,
      );
    }

    const trigger = opts?.trigger ?? 'manual';
    const result = this.compactorFn
      ? await this.compactorFn({
          handle,
          focus: opts?.focus,
          trigger,
          keepRecentMessages: opts?.keepRecentMessages,
        })
      : this.runBuiltinExtractiveCompact(handle, opts?.focus, opts?.keepRecentMessages ?? 4);

    if (result.compacted) {
      this.recordCompaction(providerId, sessionId);
      const p = handle.getProvider();
      const size = this.ctx.llm.getContextWindow(handle.getModel(), p.contextWindow);
      await handle.notifyCompaction?.(result.summary, {
        beforeTokens: result.beforeTokens,
        afterTokens: result.afterTokens,
        size,
      });
      this.ctx.emit('context/compacted', {
        providerId,
        sessionId,
        trigger,
        result,
      });
    }
    return result;
  }

  runBuiltinExtractiveCompact(
    handle: DirectSessionContextHandle,
    focus?: string,
    keepRecentMessages = 4,
  ): CompactSessionResult {
    const messages = handle.getMessages();
    const beforeMessages = messages.length;
    const beforeTokens = estimateMessagesTokens(messages);
    const keepCount = Math.max(2, Math.min(keepRecentMessages, beforeMessages - 1));
    if (beforeMessages <= keepCount + 1) {
      return {
        ok: true,
        compacted: false,
        reason: '当前会话消息较少，暂无需压缩',
        beforeMessages,
        afterMessages: beforeMessages,
        beforeTokens,
        afterTokens: beforeTokens,
        summary: '',
      };
    }

    const older = messages.slice(0, beforeMessages - keepCount);
    const recent = messages.slice(beforeMessages - keepCount);
    const summary = buildExtractiveSummary(older, focus);
    const nextMessages: LlmMessage[] = [
      { role: 'user', content: summary },
      { role: 'assistant', content: '已收到早期对话压缩摘要，我将基于上述上下文继续处理后续请求。' },
      ...recent,
    ];
    handle.replaceMessages(nextMessages);
    const afterTokens = estimateMessagesTokens(nextMessages);
    return {
      ok: true,
      compacted: true,
      beforeMessages,
      afterMessages: nextMessages.length,
      beforeTokens,
      afterTokens,
      summary,
    };
  }

  buildHandoff(req: HandoffBuildRequest): HandoffBuildResult {
    let turns: HandoffTurnInput[] = [];
    if (Array.isArray(req.turns) && req.turns.length > 0) {
      turns = req.turns.filter((t) => t && typeof t.text === 'string' && t.text.trim());
    } else if (req.sourceSessionId) {
      const handle = this.getDirectSession(req.sourceProviderId, req.sourceSessionId);
      if (handle) {
        turns = handle
          .getMessages()
          .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
          .map((m) => ({ role: m.role as 'user' | 'assistant', text: m.content }));
      } else {
        const tr = this.trackers.get(this.sessionKey(req.sourceProviderId, req.sourceSessionId));
        if (tr) {
          turns = [...tr.turns];
          if (tr.streamingAssistantBuf.trim()) {
            turns.push({ role: 'assistant', text: tr.streamingAssistantBuf.trim() });
          }
        }
      }
    }

    const maxChars = Math.max(1200, Math.min(24_000, req.maxChars ?? 8000));
    const headerLines = [
      `[跨服务会话交接上下文 / Handoff]`,
      `- 来源服务：${req.sourceProviderId}${req.sourceSessionId ? `（会话 ${req.sourceSessionId.slice(0, 12)}）` : ''}`,
    ];
    if (req.cwd) headerLines.push(`- 工作目录：${req.cwd}`);
    if (req.goal?.trim()) headerLines.push(`- 接力目标：${req.goal.trim()}`);

    const userReqs = turns
      .filter((t) => t.role === 'user')
      .map((t) => t.text.replace(/\s+/g, ' ').trim().slice(0, 260));
    const recentTurns = turns.slice(-8);

    const bodyParts: string[] = [headerLines.join('\n')];
    if (userReqs.length > 0) {
      bodyParts.push(
        `## 关键需求轨迹（共 ${userReqs.length} 轮）\n` +
          userReqs
            .slice(-6)
            .map((q, idx) => `${idx + 1}. ${q}`)
            .join('\n'),
      );
    }
    if (recentTurns.length > 0) {
      const perTurnBudget = Math.max(300, Math.floor((maxChars - 900) / recentTurns.length));
      const rendered = recentTurns
        .map((t) => {
          const roleName = t.role === 'user' ? '用户' : t.role === 'assistant' ? '上一代理' : '系统';
          const clean = t.text.trim();
          const clipped =
            clean.length > perTurnBudget
              ? `${clean.slice(0, Math.floor(perTurnBudget * 0.72))}\n...[已省略 ${clean.length - perTurnBudget} 字符]...\n${clean.slice(-Math.floor(perTurnBudget * 0.22))}`
              : clean;
          return `### ${roleName}\n${clipped}`;
        })
        .join('\n\n');
      bodyParts.push(`## 最近进展摘录\n${rendered}`);
    } else {
      bodyParts.push('## 最近进展摘录\n（当前无历史对话记录，请直接按上方接力目标开展工作。）');
    }

    bodyParts.push(
      req.goal?.trim()
        ? `请基于以上交接上下文，继续完成目标：${req.goal.trim()}`
        : '请先确认已理解上述交接上下文，然后继续推进尚未完成的任务。',
    );

    const promptText = bodyParts.join('\n\n').slice(0, maxChars);
    return {
      sourceProviderId: req.sourceProviderId,
      sourceSessionId: req.sourceSessionId,
      targetProviderId: req.targetProviderId,
      turnCount: turns.length,
      estimatedTokens: estimateTokens(promptText),
      promptText,
      summaryPreview: promptText.slice(0, 320),
    };
  }
}
