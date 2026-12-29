/**
 * Architectural security boundary for `builtin:permission-guard`:
 *
 * 1. Authoritative, 100% deterministic guard for structured file tools and ACP
 *    permission requests (`read_file`, `write_file`, `edit_file`, `list_dir`,
 *    `search_files`, ACP `locations`/`files`/`edits`/patches/globs, `allowedCwds`
 *    boundaries, own-session spill exemptions, non-overridable core rules union,
 *    and positive-allowlist `autoApproveReadonly`).
 *
 * 2. Fast, async, best-effort accidental-footgun guard for `run_shell` and
 *    external CLI execute requests — intentionally NOT a Turing-complete Bash
 *    interpreter or OS sandbox. Primary shell security relies on:
 *      - `run_shell` ALWAYS having `mutating = true` (manual approval required;
 *        disabled under `readonly` / `allow-readonly` policies),
 *      - `sanitizeChildEnv` stripping host secrets before spawning child shells,
 *      - OS / container permissions.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import {
  isPathWithinRoot,
  resolveRealPathWithMissingSuffix,
  resolveToolTargetPath,
  validateAllowedCwd,
} from '../config.js';
import {
  extractPermissionPathCandidates,
  isPermissionRequestMutating,
  selectPermissionOption,
} from '../cordis/acp-service.js';
import type { BridgePluginMeta, PluginConfigField } from '../cordis/types.js';
import {
  DEFAULT_PROTECTED_PATH_PATTERNS,
  SENSITIVE_FILENAMES,
  getProtectedConfigDirs,
  getProtectedControlFilePaths,
} from '../security-policy.js';

export const id = 'builtin:permission-guard';
export const name = 'builtin:permission-guard';
export const displayName = '安全护栏与危险指令拦截';
export const description =
  '在工具执行和审批前自动拦截高危 Shell 命令与敏感路径写入，同时支持配置只读工具自动放行';
export const version = '1.0.0';
export const category: BridgePluginMeta['category'] = 'policy';
export const defaultEnabled = true;
export const inject = ['acp', 'tools'] as const;

const DEFAULT_ROOT_RM_PATTERN =
  '\\brm\\s+(?:-[a-zA-Z0-9-]+\\s+)*(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\\s+-[a-zA-Z0-9-]+)*\\s+(?:--\\s+)?/+(?:\\.{1,2}/+)*(?:\\.{1,2})?(?:\\*|\\s|$)';
const DEFAULT_BLOCKED_COMMANDS = [
  DEFAULT_ROOT_RM_PATTERN,
  '\\bmkfs\\b',
  '\\bdd\\s+if=',
  ':\\(\\)\\{\\s*:\\|:\\&\\s*\\};:',
  '\\b(shutdown|reboot|poweroff)\\b',
];

const SEGMENT_BREAK_CHARS = new Set([';', '|', '&', '(', ')', '`', '\n', '\r']);
const TOKEN_BREAK_CHARS = new Set([' ', '\t', '\f', '\v', '<', '>']);
const NON_PATH_TITLE_TOOLS = new Set([
  'spawn_subagent', 'wait_subagent', 'list_subagents', 'cancel_subagent', 'list_dir', 'search_files',
]);
const NON_SHELL_BUILTIN_TOOLS = new Set([
  ...NON_PATH_TITLE_TOOLS, 'write_file', 'edit_file', 'read_file',
]);

export const Config = z.object({
  blockedCommandPatterns: z.array(z.string()).default(DEFAULT_BLOCKED_COMMANDS),
  protectedPathPatterns: z.array(z.string()).default([...DEFAULT_PROTECTED_PATH_PATTERNS]),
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
    defaultValue: [...DEFAULT_PROTECTED_PATH_PATTERNS],
  },
];

function compileRegexes(patterns: string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try { out.push(new RegExp(trimmed, 'i')); } catch { /* skip invalid user regex */ }
  }
  return out;
}

/**
 * Lightweight tokenizer for the `run_shell` accidental-footgun guard: splits on
 * unquoted whitespace and basic operators (`; | & < > ( ) \n \r`), and unwraps
 * single/double quotes plus backslash escapes outside single quotes.
 */
function splitSimpleShellSegments(cmd: string): string[][] {
  const segments: string[][] = [];
  let curSeg: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  const flushToken = () => { if (cur.length > 0) { curSeg.push(cur); cur = ''; } };
  const flushSegment = () => { flushToken(); if (curSeg.length > 0) { segments.push(curSeg); curSeg = []; } };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote && (ch === '\n' || ch === '\r' || ch === '\t')) { flushToken(); continue; }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < cmd.length && /[\\"$`\n]/.test(cmd[i + 1])) {
        if (cmd[++i] !== '\n') cur += cmd[i];
      } else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '\\' && i + 1 < cmd.length) {
      const nextCh = cmd[++i];
      if (nextCh === '\t' || nextCh === '\r') flushToken();
      else if (nextCh !== '\n') cur += nextCh;
      continue;
    }
    if (SEGMENT_BREAK_CHARS.has(ch)) { flushSegment(); continue; }
    if (TOKEN_BREAK_CHARS.has(ch)) { flushToken(); continue; }
    cur += ch;
  }
  flushSegment();
  return segments;
}

export function splitSimpleShellTokens(cmd: string): string[] {
  return splitSimpleShellSegments(cmd).flat();
}

function hasRecursiveRootRm(seg: string[]): boolean {
  const verb = seg[0];
  if (!verb || (verb !== 'rm' && !verb.endsWith('/rm'))) return false;
  let hasRecursive = false;
  let endOfOptions = false;
  const targets: string[] = [];
  for (let i = 1; i < seg.length; i++) {
    const arg = seg[i];
    if (!endOfOptions && arg === '--') { endOfOptions = true; continue; }
    if (!endOfOptions && arg.startsWith('-') && arg.length > 1) {
      if (arg === '--recursive' || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(arg)) hasRecursive = true;
      continue;
    }
    targets.push(arg);
  }
  if (!hasRecursive) return false;
  return targets.some((target) => {
    const stripped = target.replace(/\/+\*$/, '/');
    return stripped.startsWith('/') && path.posix.normalize(stripped) === '/';
  });
}

function expandHomeToken(tok: string, home: string): string {
  let out = tok === '~' ? home : tok.startsWith('~/') || tok.startsWith('~\\') ? path.join(home, tok.slice(2)) : tok;
  if (out.includes('$HOME') || out.includes('${HOME}')) {
    out = out.replace(/\$\{HOME\}|\$HOME(?=$|[/\\])/g, home);
  }
  return out;
}

function collectTokenCandidates(rawTok: string, out: Set<string>): void {
  const tok = rawTok.trim();
  if (!tok) return;
  const eqIdx = tok.indexOf('=');
  const sources = eqIdx > 0 && eqIdx < tok.length - 1 ? [tok, tok.slice(eqIdx + 1)] : [tok];
  for (const src of sources) {
    if (!src) continue;
    out.add(src);
    if (src.includes(':') && !/^[a-zA-Z]:[\\/]/.test(src) && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(src)) {
      for (const part of src.split(':')) if (part) out.add(part);
    }
  }
}

async function resolveRealCwdAsync(cwd?: string): Promise<string> {
  const raw = cwd && cwd.trim() ? cwd : process.cwd();
  try { return await fs.promises.realpath(raw); } catch { /* fall through */ }
  try { return resolveRealPathWithMissingSuffix(raw); } catch { return process.cwd(); }
}

type DirNamesCache = Map<string, Promise<Set<string> | null>>;

function readDirNamesAsync(dir: string, cache?: DirNamesCache): Promise<Set<string> | null> {
  const existing = cache?.get(dir);
  if (existing) return existing;
  const pending = fs.promises.readdir(dir).then((entries) => new Set(entries)).catch(() => null);
  cache?.set(dir, pending);
  return pending;
}

export function apply(ctx: Context, rawConfig?: Partial<PermissionGuardConfig>) {
  const cfg = Config.parse(rawConfig ?? {});
  // R9 F-06: Always union built-in core security rules so legacy plugins.json can NEVER silently drop them.
  const cmdRegexes = compileRegexes(Array.from(new Set([...DEFAULT_BLOCKED_COMMANDS, ...cfg.blockedCommandPatterns])));
  const pathRegexes = compileRegexes(Array.from(new Set([...DEFAULT_PROTECTED_PATH_PATTERNS, ...cfg.protectedPathPatterns])));

  const checkCommandRegexes = (text: string): string | null => {
    if (!text) return null;
    for (const re of cmdRegexes) {
      if (re.test(text)) return `命中高危命令拦截规则 /${re.source}/`;
    }
    return null;
  };

  const checkProtectedPathRules = (
    resolved: string,
    isWrite: boolean,
    roots = getProtectedConfigDirs(),
    controlFiles = getProtectedControlFilePaths(),
  ): string | null => {
    const action = isWrite ? '写入' : '读取';
    if (isPathWithinRoot(resolved, roots.realConfigDir) || isPathWithinRoot(resolved, roots.realPluginsDir)) {
      return `禁止${action}受控配置/插件目录: "${resolved}"`;
    }
    if (controlFiles.has(resolved)) {
      return `禁止${action}受控核心控制文件: "${resolved}"`;
    }
    const normResolved = resolved.replace(/\\/g, '/');
    for (const re of pathRegexes) {
      if (re.test(normResolved)) return `路径 "${normResolved}" 命中受保护路径规则 /${re.source}/`;
    }
    return null;
  };

  const checkPathDanger = (
    rawPath: string,
    isWrite: boolean,
    cwd?: string,
    sessionId?: string,
    allowedCwds?: string[],
  ): string | null => {
    if (!rawPath) return null;
    if (/[\x00-\x1f\x7f]/.test(rawPath)) return '路径包含非法控制字符或 NUL 字节';
    const trimmed = rawPath.trim();
    if (!trimmed) return null;
    let resolved: string;
    try {
      resolved = resolveToolTargetPath(cwd || '', rawPath);
    } catch (err) {
      return `路径 "${trimmed}" 无法安全解析: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!isWrite && sessionId && ctx.get('context')?.isSessionSpillFile(sessionId, resolved)) {
      return null;
    }
    const ruleHit = checkProtectedPathRules(resolved, isWrite);
    if (ruleHit) return ruleHit;
    if (allowedCwds !== undefined) {
      try {
        validateAllowedCwd(resolved, allowedCwds);
      } catch (err) {
        return err instanceof Error ? err.message : `路径 "${resolved}" 超出允许的工作区白名单 (allowedCwds)`;
      }
    }
    return null;
  };

  // Async, best-effort accidental-footgun guard for run_shell / external execute requests.
  const checkShellFootguns = async (
    cmd: string,
    cwd?: string,
    sessionId?: string,
    preTokens?: string[],
    dirCache?: DirNamesCache,
  ): Promise<string | null> => {
    if (!cmd && (!preTokens || preTokens.length === 0)) return null;

    const segments = preTokens ? [preTokens] : splitSimpleShellSegments(cmd);
    const tokens = preTokens
      ? preTokens.flatMap((part) => {
          if (!/[\r\n\t]/.test(part)) return [part];
          const inner = splitSimpleShellSegments(part);
          segments.push(...inner);
          return inner.flat();
        })
      : segments.flat();

    const rawHit = checkCommandRegexes(cmd);
    if (rawHit) return rawHit;
    if (tokens.length > 0) {
      const normalized = tokens.join(' ');
      if (normalized !== cmd) {
        const normHit = checkCommandRegexes(normalized);
        if (normHit) return normHit;
      }
    }
    if (segments.some(hasRecursiveRootRm)) {
      return '命中高危命令拦截规则: 禁止递归删除根目录';
    }

    const home = os.homedir();
    const roots = getProtectedConfigDirs();
    const controlFiles = getProtectedControlFilePaths();
    const realCwd = await resolveRealCwdAsync(cwd);
    const cwdHit = checkProtectedPathRules(realCwd, true, roots, controlFiles);
    if (cwdHit) return cwdHit;

    // Pass 1: pure lexical protected-path check across deduplicated tokens (zero fs calls).
    const candidates = new Set<string>();
    for (const rawTok of tokens) collectTokenCandidates(rawTok, candidates);
    const fsCheckTokens: string[] = [];
    for (const rawCandidate of candidates) {
      if (/[\x00-\x1f\x7f]/.test(rawCandidate)) return '路径包含非法控制字符或 NUL 字节';
      const tok = expandHomeToken(rawCandidate, home);
      const lower = tok.toLowerCase();
      if (SENSITIVE_FILENAMES.has(lower) || lower.startsWith('.env.')) {
        return `路径 "${rawCandidate}" 命中受保护敏感文件名规则`;
      }
      const resolvedLex = path.isAbsolute(tok) ? path.normalize(tok) : path.resolve(realCwd, tok);
      const lexHit = checkProtectedPathRules(resolvedLex, true, roots, controlFiles);
      if (lexHit) return lexHit;
      fsCheckTokens.push(tok);
    }

    // Pass 2: async workspace symlink check (one async readdir of realCwd; zero lstat on missing tokens).
    if (fsCheckTokens.length === 0) return null;
    const dirEntries = await readDirNamesAsync(realCwd, dirCache);
    for (const tok of fsCheckTokens) {
      if (path.isAbsolute(tok)) {
        const fsHit = checkPathDanger(tok, true, realCwd, sessionId, undefined);
        if (fsHit) return fsHit;
        continue;
      }
      const normRel = tok.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
      if (!normRel || normRel === '.') continue;
      const slashIdx = normRel.indexOf('/');
      const firstSeg = slashIdx === -1 ? normRel : normRel.slice(0, slashIdx);
      if (firstSeg !== '..') {
        if (dirEntries && !dirEntries.has(firstSeg)) continue;
        if (slashIdx === -1) {
          let lst: fs.Stats;
          try { lst = await fs.promises.lstat(path.join(realCwd, firstSeg)); } catch { continue; }
          if (!lst.isSymbolicLink()) continue;
        }
      }
      const fsHit = checkPathDanger(tok, true, realCwd, sessionId, undefined);
      if (fsHit) return fsHit;
    }
    return null;
  };

  const checkDanger = async (
    toolName: string,
    args: Record<string, unknown>,
    cwd?: string,
    sessionId?: string,
    allowedCwds?: string[],
  ): Promise<string | null> => {
    if (toolName === 'run_shell') {
      const cmd = String(args.command || '');
      return cmd ? await checkShellFootguns(cmd, cwd, sessionId) : null;
    }
    if (toolName === 'write_file' || toolName === 'edit_file') {
      return checkPathDanger(String(args.path || ''), true, cwd, sessionId, allowedCwds);
    }
    if (toolName === 'read_file') {
      return checkPathDanger(String(args.path || ''), false, cwd, sessionId, allowedCwds);
    }
    if (toolName === 'search_files' || toolName === 'list_dir') {
      return checkPathDanger(String(args.path || '.'), false, cwd, sessionId, allowedCwds);
    }
    return null;
  };

  const resolveEffectiveCwd = (
    rawArgs: Record<string, unknown>,
    isWrite: boolean,
    cwd?: string,
    sessionId?: string,
    allowedCwds?: string[],
  ): { effectiveCwd?: string; error: string | null } => {
    if (typeof rawArgs.cwd !== 'string' || !rawArgs.cwd.trim()) return { effectiveCwd: cwd, error: null };
    const cwdHit = checkPathDanger(rawArgs.cwd, isWrite, cwd, sessionId, allowedCwds);
    if (cwdHit) return { effectiveCwd: cwd, error: cwdHit };
    try { return { effectiveCwd: resolveToolTargetPath(cwd || '', rawArgs.cwd), error: null }; }
    catch (err) { return { effectiveCwd: cwd, error: `路径 "${rawArgs.cwd.trim()}" 无法安全解析: ${err instanceof Error ? err.message : String(err)}` }; }
  };

  const checkGenericPermissionRequest = async (
    kind: string,
    title: string,
    rawInput: unknown,
    mutating: boolean | undefined,
    checkBases: string[],
    sessionId?: string,
    locations?: Array<{ path: string; line?: number }>,
    allowedCwds?: string[],
    alreadyCheckedRunShellCommand = false,
    toolName?: string,
  ): Promise<string | null> => {
    const rawArgs =
      rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : {};
    const lowerKind = kind.toLowerCase();
    const isWriteKind = mutating === true || isPermissionRequestMutating(kind, rawInput, toolName);
    const isNonShellBuiltin = Boolean(toolName && NON_SHELL_BUILTIN_TOOLS.has(toolName));

    const cmdCandidates: Array<{ raw: string; preTokens?: string[] }> = [];
    const pushCmdCandidate = (val: unknown) => {
      if (typeof val === 'string' && val.trim()) {
        cmdCandidates.push({ raw: val });
      } else if (Array.isArray(val)) {
        const parts = val.filter((v): v is string => typeof v === 'string' && v.length > 0);
        if (parts.length > 0) cmdCandidates.push({ raw: parts.join(' '), preTokens: parts });
      }
    };
    for (const key of ['command', 'cmd', 'script', 'argv', 'args']) {
      if (alreadyCheckedRunShellCommand && key === 'command') continue;
      pushCmdCandidate(rawArgs[key]);
    }
    pushCmdCandidate(rawInput);
    if (
      !isNonShellBuiltin &&
      (lowerKind === 'execute' || !lowerKind || lowerKind === 'other') &&
      title &&
      !(alreadyCheckedRunShellCommand && title.startsWith('run_shell('))
    ) {
      cmdCandidates.push({ raw: title });
    }

    const dirCache: DirNamesCache | undefined =
      cmdCandidates.length > 1 || checkBases.length > 1 ? new Map() : undefined;
    for (const { raw, preTokens } of cmdCandidates) {
      for (const base of checkBases) {
        const hit = await checkShellFootguns(raw, base, sessionId, preTokens, dirCache);
        if (hit) return hit;
      }
    }

    const pathCandidates = extractPermissionPathCandidates(rawInput, locations);
    for (const p of pathCandidates) {
      for (const base of checkBases) {
        const reason = checkPathDanger(p, isWriteKind, base, sessionId, allowedCwds);
        if (reason) return reason;
      }
    }

    if (title && pathCandidates.length === 0 && !NON_PATH_TITLE_TOOLS.has(toolName || '')) {
      const normTitle = title.replace(/\\/g, '/');
      for (const re of pathRegexes) {
        if (re.test(normTitle)) return `操作标题 "${title}" 命中受保护路径规则 /${re.source}/`;
      }
    }
    return null;
  };

  ctx.on('tools/pre-execute', async (execCtx, next) => {
    const allowedCwds = execCtx.allowedCwds ?? ctx.get('providers')?.getConfig().allowedCwds;
    const reason = await checkDanger(execCtx.toolName, execCtx.args, execCtx.cwd, execCtx.sessionId, allowedCwds);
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
      req.rawInput && typeof req.rawInput === 'object' && !Array.isArray(req.rawInput)
        ? (req.rawInput as Record<string, unknown>)
        : {};
    const allowedCwds = req.allowedCwds ?? ctx.get('providers')?.getConfig().allowedCwds;
    const isWriteKind = req.mutating === true || isPermissionRequestMutating(req.kind, req.rawInput, req.toolName);
    const { effectiveCwd, error: cwdErr } = resolveEffectiveCwd(rawArgs, isWriteKind, req.cwd, req.sessionId, allowedCwds);
    if (cwdErr) return { outcome: 'reject', reason: cwdErr, decidedBy: id };

    // Dual-base check [req.cwd, effectiveCwd]: closes BOTH directions of check-vs-use
    // (tools honoring rawInput.cwd AND tools/ACP locations resolving relative to req.cwd, R10 F-01)
    const baseCwd = req.cwd || '';
    const checkBases =
      effectiveCwd && effectiveCwd !== baseCwd ? [baseCwd, effectiveCwd] : [baseCwd || effectiveCwd || ''];

    const isRunShell =
      req.toolName === 'run_shell' && typeof rawArgs.command === 'string' && rawArgs.command.length > 0;
    let reason: string | null = null;
    if (req.toolName) {
      for (const base of checkBases) {
        reason = await checkDanger(req.toolName, rawArgs, base, req.sessionId, allowedCwds);
        if (reason) break;
      }
    }
    if (!reason) {
      reason = await checkGenericPermissionRequest(
        String(req.kind || ''),
        String(req.title || ''),
        req.rawInput,
        req.mutating,
        checkBases,
        req.sessionId,
        req.locations,
        allowedCwds,
        isRunShell,
        req.toolName,
      );
    }
    if (reason) return { outcome: 'reject', reason, decidedBy: id };

    if (
      cfg.autoApproveReadonly &&
      req.mutating === false &&
      !isPermissionRequestMutating(req.kind, req.rawInput, req.toolName)
    ) {
      const lowerKind = String(req.kind || '').toLowerCase();
      const verifiedPaths = extractPermissionPathCandidates(req.rawInput, req.locations);
      if (verifiedPaths.length > 0 || lowerKind === 'think') {
        const allowId = selectPermissionOption(req.options, 'allow');
        if (allowId) return { outcome: 'allow', optionId: allowId, decidedBy: id };
      }
    }
    return await next();
  });
}
