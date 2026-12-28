import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import type { BridgePluginMeta, PluginConfigField } from '../cordis/types.js';

export const id = 'builtin:prompt-prefix';
export const name = 'builtin:prompt-prefix';
export const displayName = '跨代理全局指令前缀';
export const description =
  '在向任意服务（agy / codex / dsh / 直连接口）发送提问前自动附加自定义偏好或约束，验证跨代理统一拦截能力';
export const version = '1.0.0';
export const category: BridgePluginMeta['category'] = 'context';
export const defaultEnabled = false;
export const inject = ['acp'] as const;

export const Config = z.object({
  prefixText: z
    .string()
    .default('请使用简洁、结构化的中文回答；涉及代码改动时先给出关键修改点。'),
  targetProviders: z.array(z.string()).default([]),
  onlyFirstTurn: z.boolean().default(true),
});

export type PromptPrefixConfig = z.infer<typeof Config>;

export const configFields: PluginConfigField[] = [
  {
    key: 'prefixText',
    label: '附加指令前缀文本',
    description: '将在每次（或首轮）提问前以独立段落附加给模型',
    type: 'textarea',
    defaultValue: '请使用简洁、结构化的中文回答；涉及代码改动时先给出关键修改点。',
  },
  {
    key: 'onlyFirstTurn',
    label: '仅在每个会话的首轮提问时注入',
    description: '避免多轮对话中重复附加相同指令浪费上下文',
    type: 'boolean',
    defaultValue: true,
  },
  {
    key: 'targetProviders',
    label: '仅作用于指定服务 ID（每行一个，留空则对全部服务生效）',
    type: 'string-list',
    defaultValue: [],
  },
];

export function apply(ctx: Context, rawConfig?: Partial<PromptPrefixConfig>) {
  const cfg = Config.parse(rawConfig ?? {});
  const injectedSessions = new Set<string>();

  ctx.effect(() => () => {
    injectedSessions.clear();
  }, 'prompt-prefix.clear-sessions');

  ctx.on('acp/rpc-inbound', async (rpc, next) => {
    const prefix = cfg.prefixText.trim();
    if (
      prefix &&
      rpc.message?.method === 'session/prompt' &&
      Array.isArray(rpc.message?.params?.prompt)
    ) {
      const allowedByTarget =
        cfg.targetProviders.length === 0 || cfg.targetProviders.includes(rpc.providerId);
      const sessionId = String(rpc.message.params.sessionId || '');
      const sessionKey = `${rpc.providerId}:${sessionId}`;
      const alreadyInjected = cfg.onlyFirstTurn && sessionId && injectedSessions.has(sessionKey);

      if (allowedByTarget && !alreadyInjected) {
        const promptBlocks = rpc.message.params.prompt as Array<Record<string, any>>;
        const firstTextIdx = promptBlocks.findIndex(
          (b) => b && b.type === 'text' && typeof b.text === 'string',
        );
        if (firstTextIdx >= 0) {
          promptBlocks[firstTextIdx] = {
            ...promptBlocks[firstTextIdx],
            text: `[全局偏好指令]\n${prefix}\n\n[用户请求]\n${promptBlocks[firstTextIdx].text}`,
          };
          if (sessionId) injectedSessions.add(sessionKey);
        }
      }
    }
    return await next();
  });
}
