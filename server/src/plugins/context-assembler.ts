import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import type { BridgePluginMeta, PluginConfigField } from '../cordis/types.js';

export const id = 'builtin:context-assembler';
export const name = 'builtin:context-assembler';
export const displayName = '上下文分段装配与工作区规则注入';
export const description =
  '自动发现工作区规则/记忆文件（AGENTS.md / CLAUDE.md / MEMORY.md 等）与运行时环境片段，按预算分段装配到系统提示词中；可选对外部桥接代理首轮自动注入';
export const version = '1.0.0';
export const category: BridgePluginMeta['category'] = 'context';
export const defaultEnabled = true;
export const inject = ['context', 'acp'] as const;

const DEFAULT_RULE_FILES = ['AGENTS.md', 'CLAUDE.md', '.acp-rules.md', 'MEMORY.md'];

export const Config = z.object({
  injectRuntimeFacts: z.boolean().default(true),
  injectWorkspaceRules: z.boolean().default(true),
  ruleFiles: z.array(z.string()).default(DEFAULT_RULE_FILES),
  maxCharsPerRuleFile: z.number().int().min(500).max(50_000).default(6000),
  maxTotalRuleChars: z.number().int().min(1000).max(100_000).default(14_000),
  applyRulesToBridgedFirstTurn: z.boolean().default(false),
});

export type ContextAssemblerConfig = z.infer<typeof Config>;

export const configFields: PluginConfigField[] = [
  {
    key: 'injectRuntimeFacts',
    label: '注入运行时事实片段（工作目录、当前日期、模式）',
    type: 'boolean',
    defaultValue: true,
  },
  {
    key: 'injectWorkspaceRules',
    label: '自动发现并注入工作区规则/记忆文件',
    description: '在会话工作目录下按顺序读取规则文件，超出预算自动截断保护上下文',
    type: 'boolean',
    defaultValue: true,
  },
  {
    key: 'ruleFiles',
    label: '自动扫描的工作区规则文件名（每行一个）',
    type: 'string-list',
    defaultValue: DEFAULT_RULE_FILES,
  },
  {
    key: 'maxCharsPerRuleFile',
    label: '单个规则文件最大字符预算',
    type: 'number',
    defaultValue: 6000,
  },
  {
    key: 'maxTotalRuleChars',
    label: '所有规则文件总字符预算',
    type: 'number',
    defaultValue: 14_000,
  },
  {
    key: 'applyRulesToBridgedFirstTurn',
    label: '对外部桥接 CLI（agy / codex / dsh）首轮提问也附加工作区规则',
    description: '默认关闭（外部 CLI 通常自带规则发现，仅在需要统一规则时开启）',
    type: 'boolean',
    defaultValue: false,
  },
];

function loadWorkspaceRules(
  cwd: string,
  fileNames: string[],
  maxPerFile: number,
  maxTotal: number,
): string | null {
  if (!cwd) return null;
  const blocks: string[] = [];
  let used = 0;

  for (const rel of fileNames) {
    const clean = rel.trim();
    if (!clean || clean.includes('..')) continue;
    const full = path.join(cwd, clean);
    try {
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
      const raw = fs.readFileSync(full, 'utf8').trim();
      if (!raw) continue;
      const remain = maxTotal - used;
      if (remain <= 120) break;
      const budget = Math.min(maxPerFile, remain);
      const content =
        raw.length > budget
          ? `${raw.slice(0, budget)}\n...[规则文件已按预算截断，原始 ${raw.length} 字符]`
          : raw;
      blocks.push(`### 工作区规则文件：${clean}\n${content}`);
      used += content.length;
    } catch {
      // ignore unreadable files
    }
  }

  return blocks.length > 0 ? blocks.join('\n\n') : null;
}

export function apply(ctx: Context, rawConfig?: Partial<ContextAssemblerConfig>) {
  const cfg = Config.parse(rawConfig ?? {});
  const bridgedSessionCwds = new Map<string, string>();
  const bridgedInjected = new Set<string>();

  ctx.effect(() => () => {
    bridgedSessionCwds.clear();
    bridgedInjected.clear();
  }, 'context-assembler.cleanup');

  if (cfg.injectRuntimeFacts) {
    ctx.context.registerSection(
      {
        id: 'runtime-facts',
        title: '运行时环境事实',
        priority: 10,
        scope: 'direct-api',
        resolve(req) {
          const now = new Date().toISOString();
          return [
            '[运行时环境]',
            `- 工作区目录：${req.cwd}`,
            `- 当前时间（UTC）：${now}`,
            req.model ? `- 当前模型：${req.model}` : '',
          ]
            .filter(Boolean)
            .join('\n');
        },
      },
      ctx,
    );
  }

  if (cfg.injectWorkspaceRules) {
    ctx.context.registerSection(
      {
        id: 'workspace-rules',
        title: '工作区规则与记忆',
        priority: 20,
        scope: cfg.applyRulesToBridgedFirstTurn ? 'all' : 'direct-api',
        resolve(req) {
          return loadWorkspaceRules(
            req.cwd,
            cfg.ruleFiles,
            cfg.maxCharsPerRuleFile,
            cfg.maxTotalRuleChars,
          );
        },
      },
      ctx,
    );
  }

  // Assemble all registered sections cleanly into Direct-API systemPrompt
  ctx.on('context/assemble', async (req, next) => {
    const res = await next();
    const sections = await ctx.context.resolveSections({
      providerId: req.provider.id,
      providerKind: 'direct-api',
      sessionId: req.sessionId,
      cwd: req.cwd,
      model: req.model,
    });
    if (sections.length === 0) return res;

    const sectionBlock = sections.map((s) => s.content).join('\n\n');
    const combinedSystem = res.systemPrompt.trim()
      ? `${res.systemPrompt.trim()}\n\n${sectionBlock}`
      : sectionBlock;

    return {
      ...res,
      systemPrompt: combinedSystem,
    };
  });

  // Track session cwd for bridged stdio providers so optional Mode A first-turn injection works accurately
  ctx.on('acp/rpc-inbound', async (rpc, next) => {
    if (rpc.providerKind === 'stdio') {
      const method = rpc.message?.method;
      if (
        (method === 'session/new' || method === 'session/load' || method === 'session/resume') &&
        typeof rpc.message?.params?.cwd === 'string'
      ) {
        bridgedSessionCwds.set(rpc.providerId, rpc.message.params.cwd);
      }

      if (
        cfg.applyRulesToBridgedFirstTurn &&
        method === 'session/prompt' &&
        Array.isArray(rpc.message?.params?.prompt)
      ) {
        const sessionId = String(rpc.message.params.sessionId || '');
        const key = `${rpc.providerId}:${sessionId}`;
        if (sessionId && !bridgedInjected.has(key)) {
          const cwd = bridgedSessionCwds.get(rpc.providerId) || '';
          const sections = await ctx.context.resolveSections({
            providerId: rpc.providerId,
            providerKind: 'stdio',
            sessionId,
            cwd,
          });
          if (sections.length > 0) {
            const blocks = rpc.message.params.prompt as Array<Record<string, any>>;
            const idx = blocks.findIndex((b) => b && b.type === 'text' && typeof b.text === 'string');
            if (idx >= 0) {
              const joined = sections.map((s) => s.content).join('\n\n');
              blocks[idx] = {
                ...blocks[idx],
                text: `${joined}\n\n[用户请求]\n${blocks[idx].text}`,
              };
              bridgedInjected.add(key);
            }
          }
        }
      }
    }
    return await next();
  });
}
