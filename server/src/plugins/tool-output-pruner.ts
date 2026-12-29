import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import { resolveToolTargetPath } from '../config.js';
import type { BridgePluginMeta, LlmMessage, PluginConfigField } from '../cordis/types.js';

export const id = 'builtin:tool-output-pruner';
export const name = 'builtin:tool-output-pruner';
export const displayName = '工具输出裁剪与超长落盘 (Spill)';
export const description =
  '当直连工具返回超长文本/日志时自动落盘到磁盘并仅保留首尾摘要，同时在多轮历史中自动裁剪陈旧工具结果，大幅节省上下文 Token';
export const version = '1.0.0';
export const category: BridgePluginMeta['category'] = 'context';
export const defaultEnabled = true;
export const inject = ['tools', 'context'] as const;

export const Config = z.object({
  maxInlineChars: z.number().int().min(1000).max(100_000).default(8000),
  maxInlineLines: z.number().int().min(30).max(2000).default(220),
  headChars: z.number().int().min(400).max(30_000).default(3600),
  tailChars: z.number().int().min(200).max(20_000).default(1800),
  pruneHistoricalToolResults: z.boolean().default(true),
  keepRecentToolResults: z.number().int().min(1).max(30).default(4),
  historicalMaxChars: z.number().int().min(120).max(4000).default(420),
});

export type ToolOutputPrunerConfig = z.infer<typeof Config>;

export const configFields: PluginConfigField[] = [
  {
    key: 'maxInlineChars',
    label: '单次工具输出内联上限（字符）',
    description: '超过该长度的工具输出将完整落盘至 spills 目录，仅将首尾预览与文件路径传给模型',
    type: 'number',
    defaultValue: 8000,
  },
  {
    key: 'maxInlineLines',
    label: '单次工具输出内联上限（行数）',
    type: 'number',
    defaultValue: 220,
  },
  {
    key: 'headChars',
    label: '落盘预览保留头部字符数',
    type: 'number',
    defaultValue: 3600,
  },
  {
    key: 'tailChars',
    label: '落盘预览保留尾部字符数',
    type: 'number',
    defaultValue: 1800,
  },
  {
    key: 'pruneHistoricalToolResults',
    label: '在多轮历史中自动折叠陈旧工具输出',
    description: '仅投影给模型的历史视图被折叠，保留最近若干条完整工作集',
    type: 'boolean',
    defaultValue: true,
  },
  {
    key: 'keepRecentToolResults',
    label: '保留最近完整工具输出条数',
    type: 'number',
    defaultValue: 4,
  },
  {
    key: 'historicalMaxChars',
    label: '陈旧工具输出折叠阈值（字符）',
    type: 'number',
    defaultValue: 420,
  },
];

export function apply(ctx: Context, rawConfig?: Partial<ToolOutputPrunerConfig>) {
  const cfg = Config.parse(rawConfig ?? {});

  // 1. Live tool output spill when a single execution is oversized
  ctx.on('tools/post-execute', async (execCtx, result, next) => {
    const out = result.output || '';
    const lines = out.split('\n');
    const lineCount = lines.length;
    if (result.ok && (out.length > cfg.maxInlineChars || lineCount > cfg.maxInlineLines)) {
      let existingSpillPath: string | null = null;
      if (execCtx.toolName === 'read_file') {
        const rawPath = typeof execCtx.args?.path === 'string' ? execCtx.args.path : '';
        if (rawPath.trim()) {
          try {
            const resolvedTarget = resolveToolTargetPath(execCtx.cwd, rawPath);
            if (ctx.context.isSessionSpillFile(execCtx.sessionId, resolvedTarget)) {
              existingSpillPath = resolvedTarget;
            }
          } catch {
            // ignore unresolvable path; fall through to normal spill
          }
        }
      }

      const spilled = existingSpillPath
        ? { filePath: existingSpillPath, totalChars: out.length, totalLines: lineCount }
        : await ctx.context.spillToolOutput(
            execCtx.providerId,
            execCtx.sessionId,
            execCtx.toolCallId,
            execCtx.toolName,
            out,
            lineCount,
          );

      const effectiveHeadChars = Math.min(cfg.headChars, Math.max(80, Math.floor(out.length * 0.55)));
      const effectiveTailChars = Math.min(cfg.tailChars, Math.max(40, Math.floor(out.length * 0.25)));

      let head: string;
      let tail: string;
      if (lineCount > cfg.maxInlineLines) {
        const headLineBudget = Math.max(
          1,
          Math.min(Math.floor(cfg.maxInlineLines * 0.55), Math.floor(lineCount * 0.5)),
        );
        const tailLineBudget = Math.max(
          1,
          Math.min(Math.floor(cfg.maxInlineLines * 0.25), lineCount - headLineBudget - 1),
        );
        const headLinesText = lines.slice(0, headLineBudget).join('\n');
        const tailLinesText = tailLineBudget > 0 ? lines.slice(lineCount - tailLineBudget).join('\n') : '';
        head =
          headLinesText.length > effectiveHeadChars
            ? headLinesText.slice(0, effectiveHeadChars)
            : headLinesText;
        tail =
          tailLinesText.length > effectiveTailChars
            ? tailLinesText.slice(-effectiveTailChars)
            : tailLinesText;
      } else {
        head = out.slice(0, effectiveHeadChars);
        const remaining = Math.max(0, out.length - head.length - 1);
        const tailBudget = Math.min(effectiveTailChars, remaining);
        tail = tailBudget > 0 ? out.slice(out.length - tailBudget) : '';
      }

      const buildCompact = (h: string, t: string) => {
        const omittedChars = Math.max(0, out.length - h.length - t.length);
        const noticeLines = existingSpillPath
          ? [
              `... [目标文件本身已是会话落盘输出，不再重复落盘：本次读取共 ${spilled.totalLines} 行 / ${spilled.totalChars} 字符，省略中间 ${omittedChars} 字符]`,
              `[已有落盘文件路径：${spilled.filePath} — 请缩小 read_file 的 start_line / end_line 范围分段读取]`,
            ]
          : [
              `... [输出过长已自动裁剪并完整落盘：共 ${spilled.totalLines} 行 / ${spilled.totalChars} 字符，省略中间 ${omittedChars} 字符]`,
              `[完整输出文件路径：${spilled.filePath} — 如需查看指定行，可调用 read_file 读取]`,
            ];
        const text = [h, '', ...noticeLines, '', t].join('\n');
        return { text, omittedChars };
      };

      let { text: compactOutput, omittedChars } = buildCompact(head, tail);

      // Guarantee compactOutput is strictly shorter than out with omittedChars > 0
      if (compactOutput.length >= out.length || omittedChars <= 0) {
        const noticeOnly = buildCompact('', '').text;
        const avail = Math.max(0, out.length - noticeOnly.length - 16);
        const nextHeadLen = Math.floor(avail * 0.65);
        const nextTailLen = Math.min(Math.floor(avail * 0.35), Math.max(0, out.length - nextHeadLen - 1));
        head = nextHeadLen > 0 ? head.slice(0, nextHeadLen) : '';
        tail = nextTailLen > 0 ? tail.slice(-nextTailLen) : '';
        ({ text: compactOutput, omittedChars } = buildCompact(head, tail));
      }

      if (omittedChars > 0 && compactOutput.length < out.length) {
        result.output = compactOutput;
        result.meta = {
          ...(result.meta || {}),
          spilled: !existingSpillPath,
          spillPath: spilled.filePath,
          originalChars: spilled.totalChars,
          originalLines: spilled.totalLines,
        };
      }
    }
    return await next();
  });

  // 2. Historical tool result pruning during context/assemble (pure projection, preserves recent working set)
  ctx.context.registerContextTransform(
    'prune',
    10,
    (_req, cur) => {
      if (!cfg.pruneHistoricalToolResults) return cur;

      const toolIndices: number[] = [];
      for (let i = 0; i < cur.messages.length; i++) {
        if (cur.messages[i].role === 'tool') toolIndices.push(i);
      }
      if (toolIndices.length <= cfg.keepRecentToolResults) return cur;

      const cutoffSet = new Set(toolIndices.slice(0, toolIndices.length - cfg.keepRecentToolResults));
      const projected: LlmMessage[] = cur.messages.map((m, idx) => {
        if (!cutoffSet.has(idx) || m.content.length <= cfg.historicalMaxChars) return m;
        const headSnippet = m.content.slice(0, 180).replace(/\s+/g, ' ').trim();
        return {
          ...m,
          content: `[已折叠早期工具结果（原始 ${m.content.length} 字符，已保留最新 ${cfg.keepRecentToolResults} 条工具记录）] 预览：${headSnippet}...`,
        };
      });

      return {
        ...cur,
        messages: projected,
      };
    },
    ctx,
  );
}
