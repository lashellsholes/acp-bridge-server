import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import {
  CONFIG_DIR,
  isPathWithinRoot,
  resolveRealPathWithMissingSuffix,
} from '../config.js';
import { badRequest } from '../errors.js';
import {
  PROTECTED_CORE_CONTROL_FILES,
  getProtectedConfigDirs,
  getProtectedControlFilePaths,
} from '../security-policy.js';
import type { AuditLogEntry, BridgePluginMeta, PluginConfigField } from '../cordis/types.js';

export const id = 'builtin:audit-logger';
export const name = 'builtin:audit-logger';
export const displayName = '审计日志与流量观测';
export const description =
  '跨所有桥接代理与直连服务端记录 RPC 指令、工具调用耗时与审批决策，支持内存实时查看及可选 JSONL 落盘';
export const version = '1.0.0';
export const category: BridgePluginMeta['category'] = 'observability';
export const defaultEnabled = true;
export const inject = ['acp', 'tools'] as const;

const MAX_AUDIT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_PENDING_AUDIT_LINES = 2000;
const AUDIT_FLUSH_BATCH_SIZE = 64;
const AUDIT_FLUSH_INTERVAL_MS = 100;

export function resolveSafeAuditJsonlPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const { realConfigDir, realPluginsDir } = getProtectedConfigDirs();
  const resolved = resolveRealPathWithMissingSuffix(trimmed);
  if (!isPathWithinRoot(resolved, realConfigDir) || resolved === realConfigDir) {
    throw badRequest(`审计日志路径必须严格位于受控配置目录 (${realConfigDir}) 内`);
  }
  if (isPathWithinRoot(resolved, realPluginsDir)) {
    throw badRequest(`审计日志路径禁止指向受控插件目录 (${realPluginsDir})`);
  }
  const base = path.basename(resolved).toLowerCase();
  if (
    PROTECTED_CORE_CONTROL_FILES.has(base) ||
    getProtectedControlFilePaths().has(resolved) ||
    base.includes('.tmp.')
  ) {
    throw badRequest(`审计日志路径禁止指向核心控制文件: "${base}"`);
  }
  if (!base.endsWith('.jsonl') && !base.endsWith('.log')) {
    throw badRequest('审计日志路径仅支持 .jsonl 或 .log 扩展名');
  }
  return resolved;
}

export const Config = z.object({
  maxEntries: z.number().int().min(20).max(2000).default(200),
  logOutboundUpdates: z.boolean().default(false),
  persistJsonl: z.boolean().default(false),
  jsonlPath: z
    .string()
    .default('')
    .refine(
      (val) => {
        if (!val.trim()) return true;
        try {
          resolveSafeAuditJsonlPath(val);
          return true;
        } catch {
          return false;
        }
      },
      {
        message: `审计日志路径必须位于受控配置目录 (${CONFIG_DIR}) 内、非插件目录与核心控制文件，且以 .jsonl 或 .log 结尾`,
      },
    ),
});

export type AuditLoggerConfig = z.infer<typeof Config>;

export const configFields: PluginConfigField[] = [
  {
    key: 'maxEntries',
    label: '内存保留最大日志条数',
    type: 'number',
    defaultValue: 200,
  },
  {
    key: 'logOutboundUpdates',
    label: '记录高频流式下行事件 (session/update)',
    description: '默认关闭，仅记录关键 RPC、工具调用与权限审批，避免流式分片刷屏',
    type: 'boolean',
    defaultValue: false,
  },
  {
    key: 'persistJsonl',
    label: '同时追加写入 JSONL 审计文件',
    type: 'boolean',
    defaultValue: false,
  },
  {
    key: 'jsonlPath',
    label: 'JSONL 审计文件路径',
    type: 'string',
    placeholder: path.join(CONFIG_DIR, 'audit.jsonl'),
    defaultValue: '',
  },
];

function summarizeInbound(method: string | undefined, params: any): string {
  if (!method) return 'JSON-RPC 响应回传';
  if (method === 'session/prompt') {
    const firstText = Array.isArray(params?.prompt)
      ? params.prompt.find((p: any) => p?.type === 'text')?.text || ''
      : '';
    const snippet = String(firstText).replace(/\s+/g, ' ').trim().slice(0, 60);
    return snippet ? `发送提问：${snippet}` : '发送提问 (session/prompt)';
  }
  if (method === 'session/set_config_option') {
    return `切换配置：${params?.configId ?? '?'}=${params?.value ?? '?'}`;
  }
  if (method === 'session/new') {
    return `新建会话 (cwd=${params?.cwd || '-'})`;
  }
  return `调用 ${method}`;
}

export function apply(ctx: Context, rawConfig?: Partial<AuditLoggerConfig>) {
  const cfg = Config.parse(rawConfig ?? {});
  const effectivePath =
    cfg.jsonlPath.trim() ||
    (cfg.persistJsonl ? path.join(getProtectedConfigDirs().realConfigDir, 'audit.jsonl') : '');
  const safeJsonlPath = effectivePath ? resolveSafeAuditJsonlPath(effectivePath) : '';
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_APPEND |
    fs.constants.O_CREAT |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);

  if (cfg.persistJsonl && safeJsonlPath) {
    try {
      fs.mkdirSync(path.dirname(safeJsonlPath), { recursive: true, mode: 0o700 });
    } catch {
      // ignore init dir error; async writer will handle/ignore
    }
  }

  let pendingLines: string[] = [];
  let pendingHead = 0;
  let droppedCount = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let flushing: Promise<void> | null = null;
  let disposed = false;

  const pendingCount = (): number => pendingLines.length - pendingHead;

  const writeBatchPayload = async (payload: string): Promise<void> => {
    if (!safeJsonlPath || !payload) return;
    try {
      try {
        const lst = await fs.promises.lstat(safeJsonlPath);
        if (!lst.isSymbolicLink() && lst.isFile() && lst.size >= MAX_AUDIT_FILE_BYTES) {
          await fs.promises.rename(safeJsonlPath, `${safeJsonlPath}.1`);
        }
      } catch {
        // file does not exist yet or cannot be rotated; proceed to open/create
      }
      const fh = await fs.promises.open(safeJsonlPath, openFlags, 0o600);
      try {
        await fh.writeFile(payload, 'utf8');
      } finally {
        await fh.close();
      }
    } catch {
      // ignore disk write failure to avoid disrupting RPC flow
    }
  };

  const scheduleTimerFlush = () => {
    if (disposed || flushTimer || flushing) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushPending();
    }, AUDIT_FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
  };

  const flushPending = (): Promise<void> => {
    if (flushing) return flushing;
    if (pendingCount() === 0 && droppedCount === 0) return Promise.resolve();
    flushing = (async () => {
      try {
        while (pendingCount() > 0 || droppedCount > 0) {
          const batch = pendingHead === 0 ? pendingLines : pendingLines.slice(pendingHead);
          pendingLines = [];
          pendingHead = 0;
          const dropped = droppedCount;
          droppedCount = 0;

          let prefix = '';
          if (dropped > 0) {
            const warnEntry: AuditLogEntry = {
              id: `audit_drop_${Date.now()}`,
              ts: Date.now(),
              providerId: 'system',
              category: 'plugin',
              status: 'error',
              summary: `audit-logger queue overflow: dropped ${dropped} oldest audit line(s)`,
              detail: { droppedCount: dropped, maxPendingLines: MAX_PENDING_AUDIT_LINES },
            };
            prefix = JSON.stringify(warnEntry) + '\n';
          }
          const payload = prefix + batch.join('');
          if (payload) {
            await writeBatchPayload(payload);
          }
        }
      } finally {
        flushing = null;
        if (!disposed && (pendingCount() > 0 || droppedCount > 0)) {
          if (pendingCount() >= AUDIT_FLUSH_BATCH_SIZE) {
            void flushPending();
          } else {
            scheduleTimerFlush();
          }
        }
      }
    })();
    return flushing;
  };

  const append = (entry: Omit<AuditLogEntry, 'id' | 'ts'>) => {
    const rec = ctx.acp.recordAudit(entry, cfg.maxEntries);
    if (cfg.persistJsonl && safeJsonlPath && !disposed) {
      const line = JSON.stringify(rec) + '\n';
      if (pendingCount() >= MAX_PENDING_AUDIT_LINES) {
        pendingHead += 1;
        droppedCount += 1;
        if (pendingHead >= MAX_PENDING_AUDIT_LINES) {
          pendingLines = pendingLines.slice(pendingHead);
          pendingHead = 0;
        }
      }
      pendingLines.push(line);
      if (pendingCount() >= AUDIT_FLUSH_BATCH_SIZE) {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        void flushPending();
      } else {
        scheduleTimerFlush();
      }
    }
  };

  ctx.effect(() => {
    ctx.acp.setAuditActive(true);
    return async () => {
      disposed = true;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      ctx.acp.setAuditActive(false);
      if (flushing) {
        await flushing;
      }
      if (pendingCount() > 0 || droppedCount > 0) {
        await flushPending();
      }
    };
  }, 'audit-logger.active');

  ctx.on('acp/rpc-inbound', async (rpc, next) => {
    const method = typeof rpc.message?.method === 'string' ? rpc.message.method : undefined;
    const sessionId =
      typeof rpc.message?.params?.sessionId === 'string' ? rpc.message.params.sessionId : undefined;
    const t0 = Date.now();
    try {
      await next();
      append({
        providerId: rpc.providerId,
        category: 'rpc-in',
        method,
        sessionId,
        status: rpc.cancelled ? 'blocked' : 'ok',
        durationMs: Date.now() - t0,
        summary: rpc.cancelled
          ? `已拦截 ${method || 'RPC'}：${rpc.cancelReason || '策略拦截'}`
          : summarizeInbound(method, rpc.message?.params),
      });
    } catch (err) {
      append({
        providerId: rpc.providerId,
        category: 'rpc-in',
        method,
        sessionId,
        status: 'error',
        durationMs: Date.now() - t0,
        summary: `${method || 'RPC'} 失败：${err instanceof Error ? err.message : String(err)}`,
      });
      throw err;
    }
  });

  ctx.on('acp/rpc-outbound', (rpc, next) => {
    const method = typeof rpc.message?.method === 'string' ? rpc.message.method : undefined;
    const sessionId =
      typeof rpc.message?.params?.sessionId === 'string' ? rpc.message.params.sessionId : undefined;
    const shouldLog =
      method === 'session/request_permission' ||
      Boolean(rpc.message?.error) ||
      (cfg.logOutboundUpdates && method === 'session/update');
    if (shouldLog) {
      append({
        providerId: rpc.providerId,
        category: method === 'session/request_permission' ? 'permission' : 'rpc-out',
        method,
        sessionId,
        status: rpc.message?.error ? 'error' : 'ok',
        summary:
          method === 'session/request_permission'
            ? `代理请求审批：${rpc.message?.params?.toolCall?.title || '未命名操作'}`
            : rpc.message?.error
              ? `代理返回错误：${rpc.message.error.message || JSON.stringify(rpc.message.error)}`
              : `下行事件 ${method || 'response'}`,
      });
    }
    return next();
  });

  ctx.on('tools/post-execute', async (execCtx, result, next) => {
    append({
      providerId: execCtx.providerId,
      category: 'tool',
      sessionId: execCtx.sessionId,
      toolName: execCtx.toolName,
      status: result.blocked ? 'blocked' : result.ok ? 'ok' : 'error',
      durationMs: result.durationMs,
      summary: result.blocked
        ? `工具 ${execCtx.toolName} 被策略拦截：${result.blockedBy || result.error || ''}`
        : result.ok
          ? `执行工具 ${execCtx.toolName} 成功（${result.output.length} 字符）`
          : `执行工具 ${execCtx.toolName} 失败：${result.error || '未知错误'}`,
    });
    return await next();
  });
}
