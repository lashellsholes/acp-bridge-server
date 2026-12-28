import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import { resolveDirectApiKey } from '../config.js';
import {
  buildExtractiveSummary,
  DirectSessionContextHandle,
  estimateMessagesTokens,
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
): Promise<string | null> {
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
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
      signal: controller.signal,
      sessionId: handle.sessionId,
      meta: { purpose: 'compaction' },
    });
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') summaryText += chunk.text;
    }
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
  }): Promise<CompactSessionResult> => {
    const messages = params.handle.getMessages();
    const beforeMessages = messages.length;
    const beforeTokens = estimateMessagesTokens(messages);
    const keepCount = Math.max(
      2,
      Math.min(params.keepRecentMessages ?? cfg.keepRecentMessages, beforeMessages - 1),
    );

    if (beforeMessages <= keepCount + 1) {
      return {
        ok: true,
        compacted: false,
        reason: '当前会话消息条数较少，暂无需压缩',
        beforeMessages,
        afterMessages: beforeMessages,
        beforeTokens,
        afterTokens: beforeTokens,
        summary: '',
      };
    }

    const older = messages.slice(0, beforeMessages - keepCount);
    const recent = messages.slice(beforeMessages - keepCount);

    let summary: string | null = null;
    if (cfg.useLlmSummary) {
      summary = await generateLlmSummary(ctx, params.handle, older, params.focus);
    }
    if (!summary) {
      summary = buildExtractiveSummary(older, params.focus);
    }

    const nextMessages: LlmMessage[] = [
      { role: 'user', content: summary },
      { role: 'assistant', content: '已加载早期上下文压缩摘要，将继续推进当前任务。' },
      ...recent,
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
  ctx.on('context/assemble', async (req, next) => {
    const res = await next();
    if (!cfg.autoCompactEnabled) return res;
    if (res.messages.length < cfg.minMessagesToCompact) return res;

    const estimated = estimateMessagesTokens(res.messages, res.systemPrompt, res.tools);
    const ratio = req.contextWindow > 0 ? estimated / req.contextWindow : 0;
    if (ratio < cfg.autoCompactThreshold) return res;

    const handle = ctx.context.getDirectSession(req.provider.id, req.sessionId);
    if (!handle) return res;

    const compactRes = await ctx.context.compactDirectSession(req.provider.id, req.sessionId, {
      trigger: 'auto',
      keepRecentMessages: cfg.keepRecentMessages,
    });
    if (!compactRes.compacted) return res;

    return {
      ...res,
      messages: handle.getMessages(),
      compacted: true,
      compactionSummary: compactRes.summary,
    };
  });
}
