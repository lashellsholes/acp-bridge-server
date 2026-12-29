import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import {
  classifyPermissionOption,
  isPermissionRequestMutating,
} from '../cordis/acp-service.js';
import type {
  BridgePluginMeta,
  PluginConfigField,
  SubagentRunRecord,
  ToolExecutionContext,
} from '../cordis/types.js';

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

  const assertNotInSubagent = (execCtx: { toolName: string; meta: Record<string, unknown> }) => {
    if (execCtx.meta?.subagent === true) {
      throw new Error(`Subagents are not permitted to invoke "${execCtx.toolName}"`);
    }
  };

  const isOwnedBySession = (run: SubagentRunRecord, execCtx: ToolExecutionContext): boolean =>
    Boolean(
      execCtx.providerId &&
        execCtx.sessionId &&
        run.parentProviderId === execCtx.providerId &&
        run.parentSessionId === execCtx.sessionId,
    );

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
        mutating: true,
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
        assertNotInSubagent(execCtx);
        const requestedReadonly =
          typeof execCtx.args.readonly === 'boolean' ? execCtx.args.readonly : undefined;
        const effectiveReadonly = requestedReadonly ?? cfg.defaultReadonly;
        const waitForCompletion = execCtx.args.wait === true;
        const permissionPolicy = ctx.get('providers')?.getConfig().permissionPolicy ?? 'ask';
        if (!effectiveReadonly && !execCtx.requestPermission && permissionPolicy !== 'allow-all') {
          throw new Error(
            '当前执行环境未提供交互式权限审批通道，无法以可写模式 (readonly: false) 派发需要人工审批的子代理；请保持 readonly: true，或在具备审批交互的会话中执行。',
          );
        }

        const run = ctx.subagents.spawn({
          role: execCtx.args.role ? String(execCtx.args.role) : undefined,
          task: String(execCtx.args.task || ''),
          providerId: execCtx.args.providerId ? String(execCtx.args.providerId) : undefined,
          model: execCtx.args.model ? String(execCtx.args.model) : undefined,
          cwd: execCtx.cwd,
          parentProviderId: execCtx.providerId,
          parentSessionId: execCtx.sessionId,
          readonly: requestedReadonly,
          timeoutMs: typeof execCtx.args.timeoutMs === 'number' ? execCtx.args.timeoutMs : undefined,
        });

        // Only bridge child approvals to the parent chat turn while synchronously waiting (wait=true).
        // Background runs (wait=false) use the SubagentsDrawer / /api/subagents/:id/permission flow
        // so completed or closed parent turns never receive orphan approval prompts (R10 F-08).
        let cleanupBridge: (() => void) | null = null;
        if (waitForCompletion && run.approvalMode === 'interactive') {
          if (!execCtx.requestPermission) {
            try {
              ctx.subagents.cancel(run.id);
            } catch {
              // ignore
            }
            throw new Error(
              '当前执行环境未提供交互式权限审批通道，无法以 interactive 模式运行可写子代理。',
            );
          }

          const forwardPermission = execCtx.requestPermission;
          const handledRequestIds = new Set<string>();
          const activePermAborts = new Map<string, AbortController>();
          let cleanedUp = false;
          let unsub: (() => void) | null = null;

          cleanupBridge = () => {
            if (cleanedUp) return;
            cleanedUp = true;
            unsub?.();
            unsub = null;
            execCtx.signal.removeEventListener('abort', onParentAbort);
            for (const ac of activePermAborts.values()) ac.abort();
            activePermAborts.clear();
          };

          const onParentAbort = () => {
            cleanupBridge?.();
          };

          const handleRunRecord = (rec: SubagentRunRecord) => {
            if (
              rec.status === 'completed' ||
              rec.status === 'failed' ||
              rec.status === 'cancelled'
            ) {
              cleanupBridge?.();
              return;
            }
            const perm = rec.pendingPermission;
            for (const [reqId, ac] of activePermAborts) {
              if (perm?.requestId !== reqId) {
                ac.abort();
                activePermAborts.delete(reqId);
              }
            }
            if (!perm || handledRequestIds.has(perm.requestId)) return;
            handledRequestIds.add(perm.requestId);
            const permAbort = new AbortController();
            activePermAborts.set(perm.requestId, permAbort);
            void (async () => {
              try {
                const effectiveMutating =
                  perm.mutating ||
                  isPermissionRequestMutating(perm.kind, perm.rawInput, perm.toolName);
                const rawLowerKind = String(perm.kind || '').trim().toLowerCase();
                const forwardedKind =
                  effectiveMutating &&
                  (!rawLowerKind ||
                    rawLowerKind === 'read' ||
                    rawLowerKind === 'search' ||
                    rawLowerKind === 'think')
                    ? 'execute'
                    : perm.kind || 'other';
                const res = await forwardPermission({
                  toolCallId: `${run.id}:${perm.requestId}`,
                  toolName: perm.toolName,
                  mutating: effectiveMutating,
                  title: `[子代理 ${rec.role}] ${perm.title}`,
                  kind: forwardedKind,
                  rawInput: perm.rawInput,
                  signal: permAbort.signal,
                  options: perm.options.map((o) => ({
                    optionId: o.optionId,
                    name: o.name,
                    kind: (() => {
                      const cls = classifyPermissionOption(o);
                      return cls === 'allow_once' ||
                        cls === 'allow_always' ||
                        cls === 'reject_once' ||
                        cls === 'reject_always'
                        ? cls
                        : 'reject_once';
                    })(),
                  })),
                });
                if (permAbort.signal.aborted) return;
                try {
                  ctx.subagents.respondPermission(run.id, perm.requestId, res.outcome, res.optionId);
                } catch {
                  // Permission may already be resolved/cancelled (e.g. via Web UI or abort)
                }
              } catch {
                if (permAbort.signal.aborted) return;
                try {
                  ctx.subagents.respondPermission(run.id, perm.requestId, 'cancel');
                } catch {
                  // ignore
                }
              } finally {
                activePermAborts.delete(perm.requestId);
              }
            })();
          };

          execCtx.signal.addEventListener('abort', onParentAbort, { once: true });
          unsub = ctx.subagents.subscribe(
            (rec) => {
              handleRunRecord(rec);
            },
            run.id,
            { format: 'summary', skipSseFrame: true, onClose: () => cleanupBridge?.() },
          );

          const current = ctx.subagents.get(run.id);
          if (current) {
            handleRunRecord(current);
          }
        }

        if (waitForCompletion) {
          const waitTimeoutMs =
            typeof execCtx.args.timeoutMs === 'number' && execCtx.args.timeoutMs > 0
              ? execCtx.args.timeoutMs
              : cfg.defaultTimeoutMs;
          let done: SubagentRunRecord;
          try {
            [done] = await ctx.subagents.wait([run.id], waitTimeoutMs, {
              signal: execCtx.signal,
              cancelOnAbort: true,
            });
          } finally {
            cleanupBridge?.();
          }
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
        assertNotInSubagent(execCtx);
        const ids = Array.isArray(execCtx.args.runIds)
          ? execCtx.args.runIds.map(String).filter(Boolean)
          : [];
        if (!ids.length) throw new Error('runIds 不能为空');
        for (const runId of ids) {
          const rec = ctx.subagents.get(runId);
          if (!rec || !isOwnedBySession(rec, execCtx)) {
            throw new Error(`无权访问或不存在的子代理任务: ${runId}`);
          }
        }
        const timeoutMs =
          typeof execCtx.args.timeoutMs === 'number' && execCtx.args.timeoutMs > 0
            ? execCtx.args.timeoutMs
            : undefined;
        const results = await ctx.subagents.wait(ids, timeoutMs, {
          signal: execCtx.signal,
        });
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
        assertNotInSubagent(execCtx);
        const rawLimit = typeof execCtx.args.limit === 'number' ? execCtx.args.limit : 20;
        const safeLimit = Math.max(1, Math.min(200, Math.floor(rawLimit) || 20));
        const runs = ctx.subagents.listOwnedPreviews(
          execCtx.providerId,
          execCtx.sessionId,
          safeLimit,
        );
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
        mutating: true,
        parameters: {
          type: 'object',
          properties: {
            runId: { type: 'string', description: 'Subagent run ID to cancel' },
          },
          required: ['runId'],
        },
      },
      async execute(execCtx) {
        assertNotInSubagent(execCtx);
        const runId = String(execCtx.args.runId || '').trim();
        const rec = runId ? ctx.subagents.get(runId) : null;
        if (!rec || !isOwnedBySession(rec, execCtx)) {
          throw new Error(`无权访问或不存在的子代理任务: ${runId}`);
        }
        const cancelled = ctx.subagents.cancel(runId);
        return JSON.stringify({ runId: cancelled.id, status: cancelled.status });
      },
    },
    ctx,
  );
}
