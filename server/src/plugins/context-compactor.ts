import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import { resolveDirectApiKey } from '../config.js';
import {
  buildCompactedMessages,
  buildExtractiveSummary,
  DirectSessionContextHandle,
  estimateMessagesTokens,
  prepareCompactionPlan,
} from '../cordis/context-service.js';
import type {
  BridgePluginMeta,
  CompactSessionResult,
  LlmMessage,
  PluginConfigField,
} from '../cordis/types.js';

export const id = 'builtin:context-compactor';
export const name = 'builtin:context-compactor';
export const displayName = '自动/手动上下文压缩 (Compaction)';
export const description =
  '监控直连会话 Token 占比，达到阈值时自动把早期多轮历史压缩为结构化摘要（支持大模型摘要 + 离线提取降级），并支持 /compact 命令与页面一键手动压缩';
export const version = '1.0.0';
export const category: BridgePluginMeta['category'] = 'context';
export const defaultEnabled = true;
export const inject = ['context', 'llm'] as const;

export const Config = z.object({
  autoCompactEnabled: z.boolean().default(true),
  autoCompactThreshold: z.number().min(0.35).max(0.95).default(0.78),
  minMessagesToCompact: z.number().int().min(4).max(100).default(8),
  keepRecentMessages: z.number().int().min(2).max(30).default(6),
  useLlmSummary: z.boolean().default(true),
});

export type ContextCompactorConfig = z.infer<typeof Config>;

export const configFields: PluginConfigField[] = [
  {
    key: 'autoCompactEnabled',
    label: '达到窗口阈值时自动触发上下文压缩',
    type: 'boolean',
    defaultValue: true,
  },
  {
    key: 'autoCompactThreshold',
    label: '自动压缩触发比例（0.35 ~ 0.95，默认 0.78 即 78%）',
    type: 'number',
    defaultValue: 0.78,
  },
  {
    key: 'minMessagesToCompact',
    label: '自动压缩最少消息条数',
    type: 'number',
    defaultValue: 8,
  },
  {
    key: 'keepRecentMessages',
    label: '压缩后原样保留的最近消息条数',
    type: 'number',
    defaultValue: 6,
  },
  {
    key: 'useLlmSummary',
    label: '优先调用当前模型生成高质量摘要（失败时自动降级为结构化提取摘要）',
    type: 'boolean',
    defaultValue: true,
  },
];

async function generateLlmSummary(
  ctx: Context,
  handle: DirectSessionContextHandle,
  olderMessages: readonly LlmMessage[],
  focus?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return null;
  const provider = handle.getProvider();
  const apiKey = resolveDirectApiKey(provider);
  const transcript = olderMessages
    .map((m) => {
      const body = (m.content || '').slice(0, 1600);
      const calls = m.tool_calls?.length
        ? ` [tools: ${m.tool_calls.map((t) => t.function.name).join(', ')}]`
        : '';
      return `[${m.role}]${calls}: ${body}`;
    })
    .join('\n')
    .slice(0, 24_000);

  const userPrompt = [
    '请把下面这段早期对话历史压缩成一份简洁、高密度的中文接力摘要，用于后续继续完成工程任务。',
    focus?.trim() ? `特别保留以下关注点：${focus.trim()}` : '',
    '必须包含：1) 用户核心目标与约束；2) 已确认的关键事实/文件路径/决策；3) 已完成步骤与遗留待办。',
    '不要寒暄，直接输出结构化 Markdown 要点（控制在 600 字以内）：',
    '',
    transcript,
  ]
    .filter(Boolean)
    .join('\n');

  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(), 25_000);
  timer.unref?.();
  const effectiveSignal = signal
    ? AbortSignal.any([signal, timeoutCtrl.signal])
    : timeoutCtrl.signal;
  try {
    let summaryText = '';
    const stream = ctx.llm.stream({
      provider,
      apiKey,
      model: handle.getModel(),
      systemPrompt: '你是精确的对话上下文压缩器，只提炼高价值技术事实，不丢失关键文件路径与约束。',
      messages: [{ role: 'user', content: userPrompt }],
      tools: [],
      temperature: 0.2,
      maxTokens: 1024,
      signal: effectiveSignal,
      sessionId: handle.sessionId,
      meta: { purpose: 'compaction' },
    });
    for await (const chunk of stream) {
      if (effectiveSignal.aborted) return null;
      if (chunk.type === 'text-delta') summaryText += chunk.text;
    }
    if (effectiveSignal.aborted) return null;
    const clean = summaryText.trim();
    return clean ? `[上下文压缩摘要（模型提炼）]\n${clean}` : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function apply(ctx: Context, rawConfig?: Partial<ContextCompactorConfig>) {
  const cfg = Config.parse(rawConfig ?? {});

  const performCompact = async (params: {
    handle: DirectSessionContextHandle;
    focus?: string;
    trigger: 'auto' | 'manual';
    keepRecentMessages?: number;
    signal?: AbortSignal;
  }): Promise<CompactSessionResult> => {
    const plan = prepareCompactionPlan(
      params.handle.getMessages(),
      params.keepRecentMessages ?? cfg.keepRecentMessages,
    );
    if (!plan.canCompact) {
      return plan.result;
    }
    const { snapshot, snapshotLen, beforeMessages, beforeTokens, older } = plan;

    if (params.signal?.aborted) {
      return {
        ok: true,
        compacted: false,
        reason: '压缩已取消',
        beforeMessages,
        afterMessages: beforeMessages,
        beforeTokens,
        afterTokens: beforeTokens,
        summary: '',
      };
    }

    let summary: string | null = null;
    if (cfg.useLlmSummary) {
      summary = await generateLlmSummary(ctx, params.handle, older, params.focus, params.signal);
    }
    if (params.signal?.aborted) {
      const latest = params.handle.getMessages();
      const latestTokens = estimateMessagesTokens(latest);
      return {
        ok: true,
        compacted: false,
        reason: '压缩已取消',
        beforeMessages,
        afterMessages: latest.length,
        beforeTokens,
        afterTokens: latestTokens,
        summary: '',
      };
    }
    if (!summary) {
      summary = buildExtractiveSummary(older, params.focus);
    }

    // Re-read current history after async summary to preserve any concurrently appended messages
    const latest = params.handle.getMessages();
    let prefixMatches = latest.length >= snapshotLen;
    if (prefixMatches) {
      for (let i = 0; i < snapshotLen; i++) {
        if (latest[i] !== snapshot[i]) {
          prefixMatches = false;
          break;
        }
      }
    }
    if (!prefixMatches) {
      const latestTokens = estimateMessagesTokens(latest);
      return {
        ok: true,
        compacted: false,
        reason: '摘要生成期间会话历史已被其他操作更新，已跳过本次覆盖',
        beforeMessages,
        afterMessages: latest.length,
        beforeTokens,
        afterTokens: latestTokens,
        summary: '',
      };
    }
    const appendedDuringSummary = latest.slice(snapshotLen);

    const compactedBase = buildCompactedMessages(plan, summary);
    const baseAfterTokens = estimateMessagesTokens(compactedBase);
    if (compactedBase.length >= beforeMessages && baseAfterTokens >= beforeTokens) {
      const latestTokens = estimateMessagesTokens(latest);
      return {
        ok: true,
        compacted: false,
        reason: '无需重复压缩已有摘要',
        beforeMessages,
        afterMessages: latest.length,
        beforeTokens,
        afterTokens: latestTokens,
        summary: '',
      };
    }

    const nextMessages: LlmMessage[] = [
      ...compactedBase,
      ...appendedDuringSummary,
    ];

    params.handle.replaceMessages(nextMessages);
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
  };

  // Register as the active compactor on ctx.context (reversible on plugin disable)
  ctx.context.registerCompactor(performCompact, ctx);

  // Automatic compaction check during context/assemble
  ctx.context.registerContextTransform(
    'compact',
    10,
    async (req, cur) => {
      if (!cfg.autoCompactEnabled) return cur;
      if (req.signal?.aborted) return cur;
      if (cur.messages.length < cfg.minMessagesToCompact) return cur;

      const estimated = estimateMessagesTokens(cur.messages, cur.systemPrompt, cur.tools);
      const ratio = req.contextWindow > 0 ? estimated / req.contextWindow : 0;
      if (ratio < cfg.autoCompactThreshold) return cur;

      const handle = ctx.context.getDirectSession(req.provider.id, req.sessionId);
      if (!handle) return cur;

      const compactRes = await ctx.context.compactDirectSession(req.provider.id, req.sessionId, {
        trigger: 'auto',
        keepRecentMessages: cfg.keepRecentMessages,
        signal: req.signal,
      });
      if (!compactRes.compacted) return cur;

      return {
        ...cur,
        messages: handle.getMessages(),
        compacted: true,
        compactionSummary: compactRes.summary,
      };
    },
    ctx,
  );
}
