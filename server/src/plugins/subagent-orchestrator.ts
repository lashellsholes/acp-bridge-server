import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import type { BridgePluginMeta, PluginConfigField } from '../cordis/types.js';

export const id = 'builtin:subagent-orchestrator';
export const name = 'builtin:subagent-orchestrator';
export const displayName = '统一子代理编排与跨代理调度';
export const description =
  '提供 spawn_subagent / wait_subagent / list_subagents / cancel_subagent 工具，并统一管控内置直连子代理与外部 ACP CLI（agy / codex / dsh）的并发派发与生命周期';
export const version = '1.0.0';
export const category: BridgePluginMeta['category'] = 'core';
export const defaultEnabled = true;
export const inject = ['subagents', 'tools'] as const;

export const Config = z.object({
  maxConcurrent: z.number().int().min(1).max(16).default(4),
  defaultTimeoutMs: z.number().int().min(10_000).max(1_800_000).default(180_000),
  allowExternalCliSubagents: z.boolean().default(true),
  defaultReadonly: z.boolean().default(true),
  maxDirectSteps: z.number().int().min(1).max(24).default(8),
});

export type SubagentOrchestratorConfig = z.infer<typeof Config>;

export const configFields: PluginConfigField[] = [
  {
    key: 'maxConcurrent',
    label: '最大并行子代理数',
    description: '超出该数量的派发任务将自动排队依次执行',
    type: 'number',
    defaultValue: 4,
  },
  {
    key: 'defaultTimeoutMs',
    label: '单个子代理默认超时时间（毫秒）',
    type: 'number',
    defaultValue: 180_000,
  },
  {
    key: 'allowExternalCliSubagents',
    label: '允许调度外部已登录 ACP CLI（agy / codex / dsh）作为子代理',
    description: '开启后可实现异构多代理并行编排（例如同时派发给 agy 与 codex）',
    type: 'boolean',
    defaultValue: true,
  },
  {
    key: 'defaultReadonly',
    label: '子代理默认启用只读安全模式',
    description: '默认禁止子代理执行文件写入和终端修改，派发时可按需显式关闭',
    type: 'boolean',
    defaultValue: true,
  },
  {
    key: 'maxDirectSteps',
    label: '内置直连子代理最大推理步数',
    type: 'number',
    defaultValue: 8,
  },
];

export function apply(ctx: Context, rawConfig?: Partial<SubagentOrchestratorConfig>) {
  const cfg = Config.parse(rawConfig ?? {});

  ctx.effect(() => {
    ctx.subagents.configure(cfg);
    return () => {
      ctx.subagents.resetOptions();
    };
  }, 'subagent-orchestrator.configure');

  ctx.tools.register(
    {
      sourcePlugin: id,
      definition: {
        name: 'spawn_subagent',
        description:
          'Spawn an isolated subagent to handle a focused subtask in parallel. Can target either a direct-api provider or an available external ACP CLI (agy, codex, dsh).',
        kind: 'other',
        mutating: false,
        parameters: {
          type: 'object',
          properties: {
            role: { type: 'string', description: 'Short role label, e.g. Codebase Researcher, Reviewer' },
            task: { type: 'string', description: 'Clear task prompt and expected output format' },
            providerId: {
              type: 'string',
              description: 'Optional target provider ID (e.g. agy, codex, dsh, or a direct-api ID)',
            },
            model: { type: 'string', description: 'Optional model ID override' },
            readonly: { type: 'boolean', description: 'Restrict subagent to read-only operations (default true)' },
            wait: {
              type: 'boolean',
              description: 'If true, wait for completion and return output immediately (default false)',
            },
            timeoutMs: { type: 'integer', description: 'Optional timeout in milliseconds' },
          },
          required: ['task'],
        },
      },
      async execute(execCtx) {
        const run = ctx.subagents.spawn({
          role: execCtx.args.role ? String(execCtx.args.role) : undefined,
          task: String(execCtx.args.task || ''),
          providerId: execCtx.args.providerId ? String(execCtx.args.providerId) : undefined,
          model: execCtx.args.model ? String(execCtx.args.model) : undefined,
          cwd: execCtx.cwd,
          parentProviderId: execCtx.providerId,
          parentSessionId: execCtx.sessionId,
          readonly: typeof execCtx.args.readonly === 'boolean' ? execCtx.args.readonly : undefined,
          timeoutMs: typeof execCtx.args.timeoutMs === 'number' ? execCtx.args.timeoutMs : undefined,
        });

        if (execCtx.args.wait === true) {
          const [done] = await ctx.subagents.wait([run.id], run.durationMs ? undefined : cfg.defaultTimeoutMs);
          return JSON.stringify(
            {
              runId: done.id,
              role: done.role,
              providerId: done.providerId,
              status: done.status,
              durationMs: done.durationMs,
              error: done.error,
              output: done.output,
            },
            null,
            2,
          );
        }

        return JSON.stringify(
          {
            runId: run.id,
            role: run.role,
            providerId: run.providerId,
            status: run.status,
            note: 'Subagent launched in background. Call wait_subagent with runIds to collect results.',
          },
          null,
          2,
        );
      },
    },
    ctx,
  );

  ctx.tools.register(
    {
      sourcePlugin: id,
      definition: {
        name: 'wait_subagent',
        description: 'Wait for one or more spawned subagent runIds to settle and return their outputs.',
        kind: 'other',
        mutating: false,
        parameters: {
          type: 'object',
          properties: {
            runIds: {
              type: 'array',
              items: { type: 'string' },
              description: 'List of subagent run IDs returned by spawn_subagent',
            },
            timeoutMs: { type: 'integer', description: 'Optional max wait time in milliseconds' },
          },
          required: ['runIds'],
        },
      },
      async execute(execCtx) {
        const ids = Array.isArray(execCtx.args.runIds)
          ? execCtx.args.runIds.map(String).filter(Boolean)
          : [];
        if (!ids.length) throw new Error('runIds 不能为空');
        const timeoutMs = typeof execCtx.args.timeoutMs === 'number' ? execCtx.args.timeoutMs : undefined;
        const results = await ctx.subagents.wait(ids, timeoutMs);
        return JSON.stringify(
          results.map((r) => ({
            runId: r.id,
            role: r.role,
            providerId: r.providerId,
            status: r.status,
            durationMs: r.durationMs,
            error: r.error,
            output: r.output,
          })),
          null,
          2,
        );
      },
    },
    ctx,
  );

  ctx.tools.register(
    {
      sourcePlugin: id,
      definition: {
        name: 'list_subagents',
        description: 'List active and recent subagent runs along with their status and available target providers.',
        kind: 'read',
        mutating: false,
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'integer', description: 'Max number of runs to return (default 20)' },
          },
        },
      },
      async execute(execCtx) {
        const limit = typeof execCtx.args.limit === 'number' ? execCtx.args.limit : 20;
        const runs = ctx.subagents.list(limit).map((r) => ({
          runId: r.id,
          role: r.role,
          providerId: r.providerId,
          status: r.status,
          durationMs: r.durationMs,
          outputPreview: r.output.slice(0, 240),
          error: r.error,
        }));
        return JSON.stringify(
          {
            runs,
            availableTargets: ctx.subagents.listTargetProviders(),
          },
          null,
          2,
        );
      },
    },
    ctx,
  );

  ctx.tools.register(
    {
      sourcePlugin: id,
      definition: {
        name: 'cancel_subagent',
        description: 'Cancel a queued or running subagent task by runId.',
        kind: 'other',
        mutating: false,
        parameters: {
          type: 'object',
          properties: {
            runId: { type: 'string', description: 'Subagent run ID to cancel' },
          },
          required: ['runId'],
        },
      },
      async execute(execCtx) {
        const cancelled = ctx.subagents.cancel(String(execCtx.args.runId || ''));
        return JSON.stringify({ runId: cancelled.id, status: cancelled.status });
      },
    },
    ctx,
  );
}
