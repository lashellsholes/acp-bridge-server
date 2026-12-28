import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import { CONFIG_DIR } from '../config.js';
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

export const Config = z.object({
  maxEntries: z.number().int().min(20).max(2000).default(200),
  logOutboundUpdates: z.boolean().default(false),
  persistJsonl: z.boolean().default(false),
  jsonlPath: z.string().default(path.join(CONFIG_DIR, 'audit.jsonl')),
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
    defaultValue: path.join(CONFIG_DIR, 'audit.jsonl'),
  },
];

let auditBuffer: AuditLogEntry[] = [];
let auditActive = false;

export function getAuditLogSnapshot(limit = 80): { active: boolean; entries: AuditLogEntry[] } {
  const safeLimit = Math.max(1, Math.min(500, limit));
  return {
    active: auditActive,
    entries: auditBuffer.slice(-safeLimit).reverse(),
  };
}

export function clearAuditLogBuffer(): void {
  auditBuffer = [];
}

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

  const append = (entry: Omit<AuditLogEntry, 'id' | 'ts'>) => {
    const rec: AuditLogEntry = {
      id: crypto.randomBytes(6).toString('hex'),
      ts: Date.now(),
      ...entry,
    };
    auditBuffer.push(rec);
    if (auditBuffer.length > cfg.maxEntries) {
      auditBuffer.splice(0, auditBuffer.length - cfg.maxEntries);
    }
    if (cfg.persistJsonl && cfg.jsonlPath.trim()) {
      try {
        fs.mkdirSync(path.dirname(cfg.jsonlPath), { recursive: true });
        fs.appendFileSync(cfg.jsonlPath, JSON.stringify(rec) + '\n', { mode: 0o600 });
      } catch {
        // ignore disk write failure to avoid disrupting RPC flow
      }
    }
  };

  ctx.effect(() => {
    auditActive = true;
    return () => {
      auditActive = false;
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
