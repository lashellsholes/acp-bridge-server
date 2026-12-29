import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import { SPILLS_DIR, isPathWithinRoot, resolveRealPathWithMissingSuffix } from '../config.js';
import { conflict, notFound } from '../errors.js';
import type { DirectApiProvider } from '../types.js';
import type {
  ContextAssembleRequest,
  ContextAssembleResult,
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
  isBusy?(): boolean;
  notifyCompaction?(summary: string, stats: { beforeTokens: number; afterTokens: number; size: number }): Promise<void>;
}

export type SessionCompactorFn = (params: {
  handle: DirectSessionContextHandle;
  focus?: string;
  trigger: 'auto' | 'manual';
  keepRecentMessages?: number;
  signal?: AbortSignal;
}) => Promise<CompactSessionResult>;

export type ContextPipelineStage = 'assemble' | 'prune' | 'compact';

export type ContextTransformFn = (
  req: ContextAssembleRequest,
  cur: ContextAssembleResult,
) => Promise<ContextAssembleResult> | ContextAssembleResult;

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
  const clean = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 64);
  return clean || 'default';
}

/**
 * Find a safe split index for compaction such that `messages[splitIdx].role === 'user'`.
 * Never splits between `assistant(tool_calls)` and its `role: 'tool'` results, and never
 * creates adjacent `assistant` messages after `[user(summary), assistant(ack)]`.
 * Returns -1 if no safe user turn boundary exists.
 */
export function findSafeCompactSplitIndex(
  messages: readonly LlmMessage[],
  keepCount: number,
): number {
  const len = messages.length;
  if (len < 2) return -1;
  const safeKeep = Math.max(1, Math.min(keepCount, len - 1));
  const desired = len - safeKeep;

  // Search backward first so we retain at least `safeKeep` recent messages intact
  for (let i = desired; i >= 1; i--) {
    if (messages[i].role === 'user') return i;
  }
  // Fallback: search forward for the earliest user turn boundary
  for (let i = desired + 1; i < len; i++) {
    if (messages[i].role === 'user') return i;
  }
  return -1;
}

/**
 * Find a safe `assistant` boundary inside the active trailing turn (after the last `role === 'user'` message).
 * Searches `[Math.max(lastUserIdx + 1, 2), messages.length - 2]` starting from the target retention window
 * (backward then forward), strictly after a completed `tool` result or plain `assistant` message so
 * `assistant(tool_calls)` and its `role: 'tool'` results are NEVER split apart.
 */
export function findSafeTrailingToolSplitIndex(
  messages: readonly LlmMessage[],
  keepCount: number,
): { splitIdx: number; lastUserIdx: number } | null {
  const len = messages.length;
  if (len < 4) return null;

  let lastUserIdx = -1;
  for (let i = len - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) return null;

  const minIdx = Math.max(lastUserIdx + 1, 2);
  const maxIdx = len - 2;
  if (minIdx > maxIdx) return null;

  const safeKeep = Math.max(1, Math.min(keepCount, len - 2));
  const desired = Math.min(maxIdx, Math.max(minIdx, len - safeKeep));

  const isSafeSplit = (k: number): boolean => {
    if (k < minIdx || k > maxIdx) return false;
    if (messages[k]?.role !== 'assistant') return false;
    const prev = messages[k - 1];
    if (!prev) return false;
    if (prev.role === 'assistant' && Boolean(prev.tool_calls?.length)) return false;
    return prev.role === 'tool' || prev.role === 'assistant';
  };

  for (let k = desired; k >= minIdx; k--) {
    if (isSafeSplit(k)) return { splitIdx: k, lastUserIdx };
  }
  for (let k = desired + 1; k <= maxIdx; k++) {
    if (isSafeSplit(k)) return { splitIdx: k, lastUserIdx };
  }
  return null;
}

/**
 * Find a safe split index for single-turn multi-step tool loops (where `messages[0].role === 'user'`
 * and no second `role === 'user'` turn boundary exists).
 */
export function findSafeSingleTurnToolSplitIndex(
  messages: readonly LlmMessage[],
  keepCount: number,
): number {
  if (messages[0]?.role !== 'user') return -1;
  const hit = findSafeTrailingToolSplitIndex(messages, keepCount);
  return hit && hit.lastUserIdx === 0 ? hit.splitIdx : -1;
}

const ORIGINAL_TASK_HEADER = '[原始任务]\n';
const COMPACT_SUMMARY_MARKER = '\n\n[上下文压缩摘要';

function extractOriginalTask(content: string): string {
  const trimmed = (content || '').trim();
  if (trimmed.startsWith(ORIGINAL_TASK_HEADER)) {
    const afterHeader = trimmed.slice(ORIGINAL_TASK_HEADER.length);
    const markerIdx = afterHeader.indexOf(COMPACT_SUMMARY_MARKER);
    return (markerIdx >= 0 ? afterHeader.slice(0, markerIdx) : afterHeader).trim();
  }
  return trimmed;
}

export function buildExtractiveSummary(messages: readonly LlmMessage[], focus?: string): string {
  const userPoints: string[] = [];
  const assistantPoints: string[] = [];
  const toolsUsed = new Set<string>();

  for (const m of messages) {
    if (m.role === 'user' && m.content.trim()) {
      const cleanUser = m.content.trim().startsWith(ORIGINAL_TASK_HEADER)
        ? extractOriginalTask(m.content)
        : m.content;
      if (cleanUser.trim()) {
        userPoints.push(cleanUser.replace(/\s+/g, ' ').trim().slice(0, 180));
      }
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

const SPILL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SPILL_MAX_FILES = 200;
const SPILL_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_STREAMING_ASSISTANT_BUF = 12_000;
const MAX_PENDING_PROMPT_REQS = 200;
const SPILL_CLEANUP_INTERVAL_MS = 60_000;
const SPILL_CLEANUP_EVERY_N = 20;

export class ContextService extends Service {
  private readonly sections = new Map<string, PromptSectionDefinition>();
  private readonly transforms = new Map<
    ContextPipelineStage,
    Array<{ id: number; priority: number; fn: ContextTransformFn }>
  >([
    ['assemble', []],
    ['prune', []],
    ['compact', []],
  ]);
  private transformSeq = 0;
  private readonly directHandles = new Map<string, DirectSessionContextHandle>();
  private readonly trackers = new Map<string, PassiveSessionTracker>();
  private readonly pendingPromptReqIds = new Map<string, string>();
  private readonly compactingSessions = new Set<string>();
  private compactorFn: SessionCompactorFn | null = null;
  private lastSpillCleanupAt = 0;
  private spillsSinceCleanup = 0;
  private cleanupRunning = false;
  readonly spillsDir: string;

  constructor(ctx: Context, opts?: { spillsDir?: string }) {
    super(ctx, 'context');
    this.spillsDir = opts?.spillsDir || SPILLS_DIR;
    this.lastSpillCleanupAt = Date.now();
    void this.cleanupSpillsAsync();
    this.installPassiveObservers();
    this.ctx.on('context/assemble', async (req, next) => {
      const base = await next();
      return await this.runRegisteredStages(req, base);
    });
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
        if (rpc.message?.id !== undefined && rpc.message?.id !== null) {
          const reqKey = `${rpc.providerId}::${String(rpc.message.id)}`;
          this.pendingPromptReqIds.delete(reqKey);
          this.pendingPromptReqIds.set(reqKey, sessionId);
          while (this.pendingPromptReqIds.size > MAX_PENDING_PROMPT_REQS) {
            const firstKey = this.pendingPromptReqIds.keys().next().value;
            if (firstKey === undefined) break;
            this.pendingPromptReqIds.delete(firstKey);
          }
        }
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
          if (tr.streamingAssistantBuf.length < MAX_STREAMING_ASSISTANT_BUF) {
            const remain = MAX_STREAMING_ASSISTANT_BUF - tr.streamingAssistantBuf.length;
            tr.streamingAssistantBuf += String(upd.content.text).slice(0, remain);
          }
        } else if (upd.sessionUpdate === 'usage_update') {
          if (typeof upd.used === 'number') tr.reportedUsedTokens = upd.used;
          if (typeof upd.size === 'number') tr.reportedContextWindow = upd.size;
        }
      } else if (
        msg?.id !== undefined &&
        msg?.id !== null &&
        (msg?.result !== undefined || msg?.error !== undefined)
      ) {
        const reqKey = `${rpc.providerId}::${String(msg.id)}`;
        const mappedSid = this.pendingPromptReqIds.get(reqKey);
        if (mappedSid !== undefined) {
          this.pendingPromptReqIds.delete(reqKey);
        }
        const explicitSid =
          typeof msg.result?.sessionId === 'string' && msg.result.sessionId ? msg.result.sessionId : '';
        const targetSid = explicitSid || mappedSid;
        if (msg?.result?.stopReason) {
          if (targetSid) {
            const tr = this.trackers.get(this.sessionKey(rpc.providerId, targetSid));
            if (tr?.streamingAssistantBuf) {
              this.flushAssistantBuf(tr);
            }
          } else {
            // Fallback only if unambiguous (single active streaming session for this provider)
            const streaming = Array.from(this.trackers.values()).filter(
              (tr) => tr.providerId === rpc.providerId && Boolean(tr.streamingAssistantBuf),
            );
            if (streaming.length === 1) {
              this.flushAssistantBuf(streaming[0]);
            }
          }
        } else if (msg?.error) {
          // Only clear streamingAssistantBuf when msg.id matches a tracked session/prompt request (R8 F-12)
          if (mappedSid) {
            const tr = this.trackers.get(this.sessionKey(rpc.providerId, mappedSid));
            if (tr) tr.streamingAssistantBuf = '';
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

  registerContextTransform(
    stage: ContextPipelineStage,
    priority: number,
    fn: ContextTransformFn,
    ownerCtx?: Context,
  ): () => void {
    const scope = ownerCtx ?? this.ctx;
    const item = { id: ++this.transformSeq, priority, fn };
    const dispose = scope.effect(() => {
      const list = this.transforms.get(stage)!;
      list.push(item);
      list.sort((a, b) => a.priority - b.priority || a.id - b.id);
      return () => {
        const cur = this.transforms.get(stage);
        if (!cur) return;
        const idx = cur.indexOf(item);
        if (idx >= 0) cur.splice(idx, 1);
      };
    }, `context.registerTransform(${stage}:${priority})`);
    return () => {
      void dispose();
    };
  }

  private async runStage(
    stage: ContextPipelineStage,
    req: ContextAssembleRequest,
    cur: ContextAssembleResult,
  ): Promise<ContextAssembleResult> {
    const list = this.transforms.get(stage);
    if (!list || list.length === 0) return cur;
    let nextCur = cur;
    for (const entry of [...list]) {
      nextCur = await entry.fn(req, nextCur);
    }
    return nextCur;
  }

  private async runRegisteredStages(
    req: ContextAssembleRequest,
    base: ContextAssembleResult,
  ): Promise<ContextAssembleResult> {
    let cur = base;
    cur = await this.runStage('assemble', req, cur);
    cur = await this.runStage('prune', req, cur);
    const beforeCompactMessages = cur.messages;
    const wasCompacted = Boolean(cur.compacted);
    cur = await this.runStage('compact', req, cur);
    if ((cur.compacted && !wasCompacted) || cur.messages !== beforeCompactMessages) {
      cur = await this.runStage('prune', req, cur);
    }
    return cur;
  }

  async assemble(req: ContextAssembleRequest): Promise<ContextAssembleResult> {
    return await this.ctx.waterfall('context/assemble', req, async () => ({
      systemPrompt: req.systemPrompt,
      messages: req.messages,
      tools: req.tools,
    }));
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

  cleanupSpills(): void {
    void this.cleanupSpillsAsync();
  }

  private scheduleSpillCleanup(): void {
    this.spillsSinceCleanup++;
    if (this.cleanupRunning) return;
    const now = Date.now();
    if (
      this.spillsSinceCleanup >= SPILL_CLEANUP_EVERY_N ||
      now - this.lastSpillCleanupAt >= SPILL_CLEANUP_INTERVAL_MS
    ) {
      this.spillsSinceCleanup = 0;
      this.lastSpillCleanupAt = now;
      void this.cleanupSpillsAsync();
    }
  }

  private async cleanupSpillsAsync(): Promise<void> {
    if (this.cleanupRunning) return;
    this.cleanupRunning = true;
    try {
      let topEntries: fs.Dirent[];
      try {
        topEntries = await fs.promises.readdir(this.spillsDir, { withFileTypes: true });
      } catch {
        return;
      }
      const now = Date.now();
      const files: Array<{ full: string; mtimeMs: number; size: number }> = [];
      const subdirs: string[] = [];

      for (const ent of topEntries) {
        const full = path.join(this.spillsDir, ent.name);
        if (ent.isDirectory()) {
          subdirs.push(full);
          let inner: fs.Dirent[] = [];
          try {
            inner = await fs.promises.readdir(full, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const sub of inner) {
            if (!sub.isFile()) continue;
            const subPath = path.join(full, sub.name);
            try {
              const st = await fs.promises.stat(subPath);
              if (now - st.mtimeMs > SPILL_TTL_MS) {
                await fs.promises.unlink(subPath);
              } else {
                files.push({ full: subPath, mtimeMs: st.mtimeMs, size: st.size });
              }
            } catch {
              // ignore disappeared/unreadable spill file
            }
          }
        } else if (ent.isFile()) {
          try {
            const st = await fs.promises.stat(full);
            if (now - st.mtimeMs > SPILL_TTL_MS) {
              await fs.promises.unlink(full);
            } else {
              files.push({ full, mtimeMs: st.mtimeMs, size: st.size });
            }
          } catch {
            // ignore
          }
        }
      }

      let totalBytes = files.reduce((acc, f) => acc + f.size, 0);
      if (files.length > SPILL_MAX_FILES || totalBytes > SPILL_MAX_TOTAL_BYTES) {
        files.sort((a, b) => a.mtimeMs - b.mtimeMs);
        let remaining = files.length;
        for (const f of files) {
          if (remaining <= SPILL_MAX_FILES && totalBytes <= SPILL_MAX_TOTAL_BYTES) break;
          try {
            await fs.promises.unlink(f.full);
            remaining--;
            totalBytes -= f.size;
          } catch {
            // ignore
          }
        }
      }

      for (const dir of subdirs) {
        try {
          const rest = await fs.promises.readdir(dir);
          if (rest.length === 0) await fs.promises.rmdir(dir);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore spill cleanup failures
    } finally {
      this.cleanupRunning = false;
    }
  }

  isSessionSpillFile(sessionId: string, resolvedPath: string): boolean {
    const sid = (sessionId || '').trim();
    if (!sid || sid === '.' || sid === '..' || !resolvedPath) return false;
    try {
      const realSpillsDir = resolveRealPathWithMissingSuffix(this.spillsDir);
      const safeSeg = sanitizeSegment(sid);
      if (!safeSeg || safeSeg === '.' || safeSeg === '..') return false;
      const sessionDir = path.join(realSpillsDir, safeSeg);
      if (!fs.existsSync(sessionDir)) return false;
      const dirLst = fs.lstatSync(sessionDir);
      if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return false;
      const targetLst = fs.lstatSync(resolvedPath);
      if (targetLst.isSymbolicLink() || !targetLst.isFile()) return false;
      const realSessionDir = fs.realpathSync(sessionDir);
      if (path.dirname(realSessionDir) !== realSpillsDir) return false;
      const realTarget = fs.realpathSync(resolvedPath);
      return realTarget !== realSessionDir && isPathWithinRoot(realTarget, realSessionDir);
    } catch {
      return false;
    }
  }

  async spillToolOutput(
    providerId: string,
    sessionId: string,
    toolCallId: string,
    toolName: string,
    fullOutput: string,
    precomputedLines?: number,
  ): Promise<{ filePath: string; totalChars: number; totalLines: number }> {
    const dir = path.join(this.spillsDir, sanitizeSegment(sessionId));
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const fileName = `${Date.now()}_${sanitizeSegment(toolName)}_${sanitizeSegment(toolCallId)}.txt`;
    const filePath = path.join(dir, fileName);
    await fs.promises.writeFile(filePath, fullOutput, { mode: 0o600 });
    this.recordSpill(providerId, sessionId);
    this.scheduleSpillCleanup();
    let totalLines = precomputedLines;
    if (totalLines === undefined) {
      totalLines = 1;
      for (let i = 0; i < fullOutput.length; i++) {
        if (fullOutput.charCodeAt(i) === 10) totalLines++;
      }
    }
    return {
      filePath,
      totalChars: fullOutput.length,
      totalLines,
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
    opts?: {
      focus?: string;
      trigger?: 'auto' | 'manual';
      keepRecentMessages?: number;
      skipBusyCheck?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<CompactSessionResult> {
    const handle = this.getDirectSession(providerId, sessionId);
    if (!handle) {
      throw notFound(
        `未找到可压缩的内置直连会话 (${providerId}/${sessionId})。外部桥接 CLI 会话不支持侵入内部历史，请使用「跨服务交接 (Handoff)」。`,
      );
    }

    if (opts?.signal?.aborted) {
      const cur = handle.getMessages();
      const curTokens = estimateMessagesTokens(cur);
      return {
        ok: true,
        compacted: false,
        reason: '压缩已取消',
        beforeMessages: cur.length,
        afterMessages: cur.length,
        beforeTokens: curTokens,
        afterTokens: curTokens,
        summary: '',
      };
    }

    const trigger = opts?.trigger ?? 'manual';
    if (trigger === 'manual' && !opts?.skipBusyCheck && handle.isBusy?.()) {
      throw conflict('该会话正在执行中，请等待本轮回复结束或先取消后再手动压缩');
    }
    const key = this.sessionKey(providerId, sessionId);
    if (this.compactingSessions.has(key)) {
      if (trigger === 'manual') {
        throw conflict('该会话正在执行上下文压缩，请稍候');
      }
      const cur = handle.getMessages();
      const curTokens = estimateMessagesTokens(cur);
      return {
        ok: true,
        compacted: false,
        reason: '该会话已有正在进行的压缩任务',
        beforeMessages: cur.length,
        afterMessages: cur.length,
        beforeTokens: curTokens,
        afterTokens: curTokens,
        summary: '',
      };
    }

    this.compactingSessions.add(key);
    try {
      const result = this.compactorFn
        ? await this.compactorFn({
            handle,
            focus: opts?.focus,
            trigger,
            keepRecentMessages: opts?.keepRecentMessages,
            signal: opts?.signal,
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
    } finally {
      this.compactingSessions.delete(key);
    }
  }

  runBuiltinExtractiveCompact(
    handle: DirectSessionContextHandle,
    focus?: string,
    keepRecentMessages = 4,
  ): CompactSessionResult {
    const plan = prepareCompactionPlan(handle.getMessages(), keepRecentMessages);
    if (!plan.canCompact) {
      return plan.result;
    }
    const { beforeMessages, beforeTokens, older } = plan;
    const summary = buildExtractiveSummary(older, focus);
    const nextMessages = buildCompactedMessages(
      plan,
      summary,
      '已收到早期对话压缩摘要，我将基于上述上下文继续处理后续请求。',
    );
    const afterTokens = estimateMessagesTokens(nextMessages);
    if (nextMessages.length >= beforeMessages && afterTokens >= beforeTokens) {
      return {
        ok: true,
        compacted: false,
        reason: '无需重复压缩已有摘要',
        beforeMessages,
        afterMessages: beforeMessages,
        beforeTokens,
        afterTokens: beforeTokens,
        summary: '',
      };
    }
    handle.replaceMessages(nextMessages);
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

export type CompactionPlan =
  | { canCompact: false; result: CompactSessionResult }
  | {
      canCompact: true;
      singleTurnToolLoop: boolean;
      snapshot: LlmMessage[];
      snapshotLen: number;
      beforeMessages: number;
      beforeTokens: number;
      splitIdx: number;
      older: LlmMessage[];
      recent: LlmMessage[];
      originalTask?: string;
    };

export function buildCompactedMessages(
  plan: Extract<CompactionPlan, { canCompact: true }>,
  summaryText: string,
  ackText = '已加载早期上下文压缩摘要，将继续推进当前任务。',
): LlmMessage[] {
  if (plan.singleTurnToolLoop) {
    const taskBlock = plan.originalTask?.trim() ? `[原始任务]\n${plan.originalTask.trim()}\n\n` : '';
    const content = `${taskBlock}${summaryText}\n\n请结合以上早期步骤摘要与后续工具结果继续完成任务。`;
    return [{ role: 'user', content }, ...plan.recent];
  }
  return [
    { role: 'user', content: summaryText },
    { role: 'assistant', content: ackText },
    ...plan.recent,
  ];
}

export function prepareCompactionPlan(
  messages: readonly LlmMessage[],
  keepRecentMessages = 4,
): CompactionPlan {
  const snapshot = messages.slice();
  const snapshotLen = snapshot.length;
  const beforeMessages = snapshotLen;
  const beforeTokens = estimateMessagesTokens(snapshot);
  const keepCount = Math.max(2, Math.min(keepRecentMessages, beforeMessages - 1));

  const skip = (reason: string): CompactionPlan => ({
    canCompact: false,
    result: {
      ok: true,
      compacted: false,
      reason,
      beforeMessages,
      afterMessages: beforeMessages,
      beforeTokens,
      afterTokens: beforeTokens,
      summary: '',
    },
  });

  if (beforeMessages <= keepCount + 1) {
    return skip('当前会话消息较少，暂无需压缩');
  }

  const splitIdx = findSafeCompactSplitIndex(snapshot, keepCount);
  const isAlreadyCompactedPrefix =
    splitIdx === 2 &&
    snapshot[0]?.role === 'user' &&
    String(snapshot[0]?.content || '').startsWith('[上下文压缩摘要');
  const userSplitRetainsHugeTail =
    splitIdx >= 2 && snapshotLen - splitIdx > keepCount + 2;

  if (splitIdx >= 2 && !isAlreadyCompactedPrefix && !userSplitRetainsHugeTail) {
    return {
      canCompact: true,
      singleTurnToolLoop: false,
      snapshot,
      snapshotLen,
      beforeMessages,
      beforeTokens,
      splitIdx,
      older: snapshot.slice(0, splitIdx),
      recent: snapshot.slice(splitIdx),
    };
  }

  if (isAlreadyCompactedPrefix && snapshotLen - splitIdx <= keepCount) {
    return skip('无需重复压缩已有摘要');
  }

  const trailingHit = findSafeTrailingToolSplitIndex(snapshot, keepCount);
  if (trailingHit && trailingHit.splitIdx >= 2) {
    return {
      canCompact: true,
      singleTurnToolLoop: true,
      snapshot,
      snapshotLen,
      beforeMessages,
      beforeTokens,
      splitIdx: trailingHit.splitIdx,
      older: snapshot.slice(0, trailingHit.splitIdx),
      recent: snapshot.slice(trailingHit.splitIdx),
      originalTask: extractOriginalTask(snapshot[trailingHit.lastUserIdx]?.content || ''),
    };
  }

  if (userSplitRetainsHugeTail && !isAlreadyCompactedPrefix && splitIdx >= 2) {
    return {
      canCompact: true,
      singleTurnToolLoop: false,
      snapshot,
      snapshotLen,
      beforeMessages,
      beforeTokens,
      splitIdx,
      older: snapshot.slice(0, splitIdx),
      recent: snapshot.slice(splitIdx),
    };
  }

  if (isAlreadyCompactedPrefix) {
    return skip('无需重复压缩已有摘要');
  }

  return skip('当前会话尚无安全的 user 回合边界可供压缩');
}
