import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import type { BridgePluginMeta, PluginConfigField } from '../cordis/types.js';

export const id = 'builtin:permission-guard';
export const name = 'builtin:permission-guard';
export const displayName = '安全护栏与危险指令拦截';
export const description =
  '在工具执行和审批前自动拦截高危 Shell 命令与敏感路径写入，同时支持配置只读工具自动放行';
export const version = '1.0.0';
export const category: BridgePluginMeta['category'] = 'policy';
export const defaultEnabled = true;
export const inject = ['acp', 'tools'] as const;

const DEFAULT_BLOCKED_COMMANDS = [
  'rm\\s+-rf\\s+/(?:\\s|$)',
  '\\bmkfs\\b',
  '\\bdd\\s+if=',
  ':\\(\\)\\{\\s*:\\|:\\&\\s*\\};:',
  '\\b(shutdown|reboot|poweroff)\\b',
];

const DEFAULT_PROTECTED_PATHS = [
  '\\.ssh/',
  'id_rsa',
  'id_ed25519',
  'acp-bridge-server/token$',
  '\\.env$',
];

export const Config = z.object({
  blockedCommandPatterns: z.array(z.string()).default(DEFAULT_BLOCKED_COMMANDS),
  protectedPathPatterns: z.array(z.string()).default(DEFAULT_PROTECTED_PATHS),
  autoApproveReadonly: z.boolean().default(false),
});

export type PermissionGuardConfig = z.infer<typeof Config>;

export const configFields: PluginConfigField[] = [
  {
    key: 'autoApproveReadonly',
    label: '服务端自动放行非写入/只读审批请求',
    description: '开启后，内置直连服务端的只读工具将不再弹窗询问',
    type: 'boolean',
    defaultValue: false,
  },
  {
    key: 'blockedCommandPatterns',
    label: '高危命令拦截正则（每行一条）',
    description: '命中任意正则的 run_shell 命令将被直接拒绝执行',
    type: 'string-list',
    defaultValue: DEFAULT_BLOCKED_COMMANDS,
  },
  {
    key: 'protectedPathPatterns',
    label: '受保护路径正则（每行一条，禁止写入/编辑）',
    description: '禁止 write_file / edit_file 修改匹配的路径',
    type: 'string-list',
    defaultValue: DEFAULT_PROTECTED_PATHS,
  },
];

function compileRegexes(patterns: string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      out.push(new RegExp(trimmed, 'i'));
    } catch {
      // skip invalid user regex safely
    }
  }
  return out;
}

export function apply(ctx: Context, rawConfig?: Partial<PermissionGuardConfig>) {
  const cfg = Config.parse(rawConfig ?? {});
  const cmdRegexes = compileRegexes(cfg.blockedCommandPatterns);
  const pathRegexes = compileRegexes(cfg.protectedPathPatterns);

  const checkDanger = (toolName: string, args: Record<string, unknown>): string | null => {
    if (toolName === 'run_shell') {
      const cmd = String(args.command || '');
      for (const re of cmdRegexes) {
        if (re.test(cmd)) {
          return `命中高危命令拦截规则 /${re.source}/`;
        }
      }
    }
    if (toolName === 'write_file' || toolName === 'edit_file') {
      const p = String(args.path || '');
      for (const re of pathRegexes) {
        if (re.test(p)) {
          return `路径 "${p}" 命中受保护路径规则 /${re.source}/`;
        }
      }
    }
    return null;
  };

  ctx.on('tools/pre-execute', async (execCtx, next) => {
    const reason = checkDanger(execCtx.toolName, execCtx.args);
    if (reason) {
      return {
        ok: false,
        blocked: true,
        blockedBy: id,
        error: reason,
        output: `Blocked by security guard (${id}): ${reason}`,
      };
    }
    return await next();
  });

  ctx.on('acp/permission-request', async (req, next) => {
    const rawArgs =
      req.rawInput && typeof req.rawInput === 'object'
        ? (req.rawInput as Record<string, unknown>)
        : {};
    if (req.toolName) {
      const reason = checkDanger(req.toolName, rawArgs);
      if (reason) {
        return {
          outcome: 'reject',
          reason,
          decidedBy: id,
        };
      }
    }
    if (cfg.autoApproveReadonly && req.mutating === false) {
      const allowOpt = req.options.find((o) => o.kind?.startsWith('allow') || o.optionId.startsWith('allow'));
      return {
        outcome: 'allow',
        optionId: allowOpt?.optionId ?? 'allow_once',
        decidedBy: id,
      };
    }
    return await next();
  });
}
