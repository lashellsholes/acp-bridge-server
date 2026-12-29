import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import {
  isTerminalStatus,
  type AcpBridgeClient,
  type BridgeApprovalMode,
  type BridgePendingPermission,
  type BridgePermissionMode,
  type BridgeSubagentRunRecord,
} from './client.js';

export type BridgePermissionPolicy = 'allow' | 'reject';

export interface HostAgentLike {
  readonly session?: unknown;
}

export interface ResolveHostPolicyOptions {
  readonly sessionId?: string;
  readonly agent?: HostAgentLike;
  readonly session?: unknown;
  readonly pluginPermission: BridgePermissionPolicy;
  readonly purpose?: string;
  readonly requestedReadonly?: boolean;
  readonly supportsInteractive?: boolean;
}

export interface ResolvedHostExecutionPolicy {
  readonly agent?: HostAgentLike;
  readonly session?: unknown;
  readonly sandboxMode: BridgePermissionMode;
  readonly approvalPolicy: 'ask' | 'never';
  readonly permissionMode: BridgePermissionMode;
  readonly approvalMode: BridgeApprovalMode;
  readonly readonly: boolean;
}

function expandTildeStrict(rawPath: string): string {
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new Error(`Invalid path containing control characters: "${rawPath}"`);
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Path must not be empty');
  }
  const home = os.homedir();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const rest = trimmed.slice(2);
    return home.endsWith(path.sep) ? `${home}${rest}` : `${home}${path.sep}${rest}`;
  }
  if (trimmed.startsWith('~')) {
    throw new Error(`Unsupported tilde path "${rawPath}": only ~ or ~/... is allowed`);
  }
  return trimmed;
}

function splitPathSegments(rel: string): string[] {
  const sepRe = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  return rel.split(sepRe).filter((s) => s.length > 0);
}

function joinRawPathWithoutCollapse(base: string, rel: string): string {
  return base.endsWith(path.sep) ? `${base}${rel}` : `${base}${path.sep}${rel}`;
}

function resolveRealPathWithMissingSuffix(rawPath: string): string {
  const expanded = expandTildeStrict(rawPath);
  const rawCandidate = path.isAbsolute(expanded)
    ? expanded
    : joinRawPathWithoutCollapse(process.cwd(), expanded);

  try {
    return fs.realpathSync.native(rawCandidate);
  } catch (err: any) {
    if (err?.code === 'ELOOP') {
      throw new Error(`Symlink loop detected in path: ${rawPath}`);
    }
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      throw err;
    }
  }

  const MAX_SYMLINK_DEPTH = 40;
  const parsed = path.parse(rawCandidate);
  let rootPrefix = parsed.root || path.sep;
  const queue = splitPathSegments(rawCandidate.slice(parsed.root.length));
  let resolvedParts: string[] = [];
  let missingDepth = 0;
  let symlinkExpansions = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolvedParts.length > 0) {
        resolvedParts.pop();
        if (missingDepth > 0) missingDepth -= 1;
      }
      continue;
    }

    if (missingDepth > 0) {
      resolvedParts.push(seg);
      missingDepth += 1;
      continue;
    }

    const nextPath = path.join(rootPrefix, ...resolvedParts, seg);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(nextPath);
    } catch (err: any) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        resolvedParts.push(seg);
        missingDepth = 1;
        continue;
      }
      if (err?.code === 'ELOOP') {
        throw new Error(`Symlink loop detected in path: ${rawPath}`);
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      symlinkExpansions += 1;
      if (symlinkExpansions > MAX_SYMLINK_DEPTH) {
        throw new Error(`Symlink resolution depth exceeded for path: ${rawPath}`);
      }
      const target = fs.readlinkSync(nextPath);
      if (path.isAbsolute(target)) {
        const parsedTarget = path.parse(target);
        rootPrefix = parsedTarget.root || path.sep;
        resolvedParts = [];
        missingDepth = 0;
        const targetSegs = splitPathSegments(target.slice(parsedTarget.root.length));
        if (targetSegs.length > 0) {
          queue.unshift(...targetSegs);
        }
      } else {
        const targetSegs = splitPathSegments(target);
        if (targetSegs.length > 0) {
          queue.unshift(...targetSegs);
        }
      }
    } else {
      resolvedParts.push(seg);
    }
  }

  return resolvedParts.length > 0 ? path.join(rootPrefix, ...resolvedParts) : rootPrefix;
}

function isPathWithinRoot(resolvedTarget: string, resolvedRoot: string): boolean {
  if (resolvedTarget === resolvedRoot) return true;
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  return resolvedTarget.startsWith(prefix);
}

/**
 * Resolves `rawPath` relative to `workspaceCwd` WITHOUT prematurely lexically folding `..`
 * via `path.resolve(...)`, expands POSIX symlinks segment-by-segment, and returns the
 * canonical target path iff it stays within `workspaceCwd` (or `null` if it escapes or is invalid).
 */
export function resolveWorkspaceScopedPath(workspaceCwd: string, rawPath: string): string | null {
  try {
    const resolvedWorkspace = resolveRealPathWithMissingSuffix(workspaceCwd);
    const expanded = expandTildeStrict(rawPath);
    const candidate = path.isAbsolute(expanded)
      ? expanded
      : joinRawPathWithoutCollapse(resolvedWorkspace, expanded);
    const resolvedTarget = resolveRealPathWithMissingSuffix(candidate);
    return isPathWithinRoot(resolvedTarget, resolvedWorkspace) ? resolvedTarget : null;
  } catch {
    return null;
  }
}

/**
 * Returns true iff `targetPath` (resolving relative paths against `rootDir` and following
 * symlinks / parent realpaths) resolves to `rootDir` or strictly inside `rootDir`.
 */
export function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  return resolveWorkspaceScopedPath(rootDir, targetPath) !== null;
}

export function resolveSessionCwd(
  ctx: Context,
  opts?: {
    readonly sessionId?: string;
    readonly agent?: HostAgentLike;
    readonly session?: unknown;
  },
): string {
  const agent = opts?.agent ?? (opts?.sessionId ? ctx.get('agents')?.get(opts.sessionId) : undefined);
  const session =
    opts?.session ??
    agent?.session ??
    (opts?.sessionId ? ctx.get('sessions')?.get?.(opts.sessionId) : undefined);

  const wdService = ctx.get('workingDirectory');
  if (wdService && session) {
    try {
      const projected = wdService.get(session);
      if (typeof projected === 'string' && projected.trim()) {
        return projected.trim();
      }
    } catch {
      // fall through
    }
  }

  if (session && typeof session === 'object' && 'header' in session) {
    const header = (session as { header?: { cwd?: unknown } }).header;
    if (typeof header?.cwd === 'string' && header.cwd.trim()) {
      return header.cwd.trim();
    }
  }

  if (wdService?.defaultDirectory?.trim()) {
    return wdService.defaultDirectory.trim();
  }

  return process.cwd();
}

/**
 * Single authoritative DSH host execution policy resolver shared by `llm.ts`, `subagent.ts`,
 * and `tools.ts`.
 *
 * Strictly adheres to the `@deepseek-ai/dsh-user-approval` contract:
 * - `approvalPolicy === 'never'` disables interactive prompts and rejects actions requiring
 *   approval (fail-closed) — it NEVER maps to `auto-allow`.
 * - Under `workspace-write`, mutating execution is ONLY permitted when
 *   `approvalPolicy === 'ask' && supportsInteractive && agent && approvalService`.
 * - `danger-full-access` is the only sandbox mode that permits `auto-allow` (still bounded
 *   monotonically by `pluginPermission === 'reject'`, auxiliary `purpose`, and `requestedReadonly`).
 */
export function resolveHostExecutionPolicy(
  ctx: Context,
  opts: ResolveHostPolicyOptions,
): ResolvedHostExecutionPolicy {
  const agent = opts.agent ?? (opts.sessionId ? ctx.get('agents')?.get(opts.sessionId) : undefined);
  const session =
    opts.session ??
    agent?.session ??
    (opts.sessionId ? ctx.get('sessions')?.get?.(opts.sessionId) : undefined);

  const sandboxService = ctx.get('sandboxPolicy');
  const approvalService = ctx.get('approval');

  let sandboxMode: BridgePermissionMode = 'workspace-write';
  if (sandboxService) {
    try {
      sandboxMode = sandboxService.resolve(session ? { session } : undefined).mode;
    } catch {
      sandboxMode = sandboxService.defaultMode ?? sandboxMode;
    }
  }

  let approvalPolicy: 'ask' | 'never' = 'ask';
  if (approvalService) {
    try {
      approvalPolicy =
        (session ? approvalService.overrideOf(session) : undefined) ??
        approvalService.config?.policy ??
        'ask';
    } catch {
      approvalPolicy = 'ask';
    }
  }

  // Monotonic hard ceilings: plugin reject, auxiliary purpose (e.g. 'utility'/title),
  // explicit readonly request, or host read-only sandbox ALWAYS stay strictly read-only.
  if (
    opts.pluginPermission === 'reject' ||
    Boolean(opts.purpose) ||
    opts.requestedReadonly === true ||
    sandboxMode === 'read-only'
  ) {
    return {
      agent,
      session,
      sandboxMode,
      approvalPolicy,
      permissionMode: 'read-only',
      approvalMode: 'readonly-reject',
      readonly: true,
    };
  }

  if (sandboxMode === 'danger-full-access') {
    return {
      agent,
      session,
      sandboxMode,
      approvalPolicy,
      permissionMode: 'danger-full-access',
      approvalMode: 'auto-allow',
      readonly: false,
    };
  }

  // workspace-write:
  // ONLY allow interactive writes when approvalPolicy === 'ask' and the host interactive
  // approval channel (agent + approvalService) is available.
  // When approvalPolicy === 'never' or interactive approval is unavailable -> FAIL-CLOSED!
  const supportsInteractive = opts.supportsInteractive ?? true;
  if (approvalPolicy === 'ask' && supportsInteractive && agent && approvalService) {
    return {
      agent,
      session,
      sandboxMode,
      approvalPolicy,
      permissionMode: 'workspace-write',
      approvalMode: 'interactive',
      readonly: false,
    };
  }

  return {
    agent,
    session,
    sandboxMode,
    approvalPolicy,
    permissionMode: 'read-only',
    approvalMode: 'readonly-reject',
    readonly: true,
  };
}

export function formatPermissionDetail(
  cliId: string,
  perm: BridgePendingPermission,
  isReadonlyMode: boolean,
): {
  reason: string;
  displayReason: { en: string; zh: string };
} {
  let rawPreview = '';
  if (perm.rawInput !== undefined && perm.rawInput !== null) {
    try {
      const serialized =
        typeof perm.rawInput === 'string' ? perm.rawInput : JSON.stringify(perm.rawInput);
      rawPreview = serialized.length > 400 ? `${serialized.slice(0, 400)}...` : serialized;
    } catch {
      rawPreview = '';
    }
  }
  const detail = rawPreview ? `${perm.title} — ${rawPreview}` : perm.title;
  const en = isReadonlyMode
    ? `[Read-only session] Local ACP agent "${cliId}" requested "${perm.kind}": ${detail}`
    : `Local ACP agent "${cliId}" requested "${perm.kind}": ${detail}`;
  const zh = isReadonlyMode
    ? `【当前会话为只读模式】本地代理「${cliId}」请求执行「${perm.kind}」操作：${detail}`
    : `本地代理「${cliId}」请求执行「${perm.kind}」操作：${detail}`;
  return { reason: en, displayReason: { en, zh } };
}

function selectAllowOnceOptionId(
  options: readonly { optionId: string; name: string; kind?: string }[] | undefined,
): string | undefined {
  if (!Array.isArray(options) || options.length === 0) return undefined;
  const exact = options.find((o) => o.kind === 'allow_once');
  if (exact) return exact.optionId;
  const fallback = options.find((o) => !o.kind && /^(?:allow|allow_once)$/i.test(o.optionId));
  return fallback?.optionId;
}

export type BridgePermissionUpdateInput =
  | Pick<BridgeSubagentRunRecord, 'status' | 'pendingPermission'>
  | BridgePendingPermission
  | null
  | undefined;

export interface BridgePermissionHandler {
  (input: BridgePermissionUpdateInput): void;
  dispose(): Promise<void>;
}

function isRunRecordInput(
  input: BridgePermissionUpdateInput,
): input is Pick<BridgeSubagentRunRecord, 'status' | 'pendingPermission'> {
  return Boolean(input && typeof input === 'object' && 'status' in input && !('requestId' in input));
}

/**
 * Shared interactive approval forwarder for synchronous in-turn entrypoints (`llm.ts` and `tools.ts`).
 * Deduplicates permission request IDs and always fails closed ('reject') if the host
 * approval service or agent is unavailable or throws.
 *
 * Honors DSH 0.3.0-rc.5 turn-enclosed audit invariants:
 * - Tracks the active approval request with a dedicated child AbortController so any server-side
 *   clear (`pendingPermission: null`), replacement `requestId`, or terminal run status immediately
 *   aborts the orphaned host prompt without sending a duplicate or accidental `'allow'` reply.
 * - Exposes idempotent `dispose(): Promise<void>` so callers MUST abort and drain every in-flight
 *   `approvalService.request()` inside `finally` before returning or ending the parent turn.
 */
export function createBridgePermissionHandler(params: {
  readonly ctx: Context;
  readonly client: AcpBridgeClient;
  readonly cliId: string;
  readonly remoteRunId: string;
  readonly agent?: HostAgentLike;
  readonly callId?: string;
  readonly permissionMode: BridgePermissionMode;
  readonly signal?: AbortSignal;
}): BridgePermissionHandler {
  const approvalService = params.ctx.get('approval');
  const handledPermissionIds = new Set<string>();
  const inFlight = new Set<Promise<void>>();
  let active: {
    requestId: string;
    controller: AbortController;
    promise: Promise<void>;
  } | null = null;
  let disposed = false;

  const abortActive = (): void => {
    if (!active) return;
    const current = active;
    active = null;
    if (!current.controller.signal.aborted) {
      current.controller.abort();
    }
  };

  const handle = (input: BridgePermissionUpdateInput): void => {
    const isTerminal = isRunRecordInput(input) ? isTerminalStatus(input.status) : false;
    const perm: BridgePendingPermission | null = isRunRecordInput(input)
      ? isTerminal
        ? null
        : (input.pendingPermission ?? null)
      : (input ?? null);

    if (disposed || isTerminal || !perm) {
      abortActive();
      return;
    }

    if (active && active.requestId !== perm.requestId) {
      abortActive();
    }

    if (handledPermissionIds.has(perm.requestId) || params.signal?.aborted) {
      return;
    }
    handledPermissionIds.add(perm.requestId);

    const localAbort = new AbortController();
    const combinedSignal = params.signal
      ? AbortSignal.any([localAbort.signal, params.signal])
      : localAbort.signal;

    const entry = {
      requestId: perm.requestId,
      controller: localAbort,
      promise: Promise.resolve(),
    };
    active = entry;

    const safeRespond = async (
      decision: 'allow' | 'reject' | 'cancel',
      optionId?: string,
    ): Promise<void> => {
      try {
        await params.client.respondPermission(params.remoteRunId, perm.requestId, decision, optionId);
      } catch (err) {
        params.ctx.logger?.warn(
          `dsh-plugin-acp-bridge: respondPermission(${perm.requestId}, ${decision}) failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    let settled = false;
    let taskPromise!: Promise<void>;
    taskPromise = (async () => {
      try {
        if (!params.agent || !approvalService) {
          if (localAbort.signal.aborted || disposed) return;
          await safeRespond('reject');
          return;
        }
        const { reason, displayReason } = formatPermissionDetail(
          params.cliId,
          perm,
          params.permissionMode === 'read-only',
        );
        try {
          const outcome = await approvalService.request({
            agent: params.agent,
            toolName: `${params.cliId}:${perm.title}`,
            ...(params.callId !== undefined ? { callId: params.callId } : {}),
            reason,
            displayReason,
            signal: combinedSignal,
          });
          // Server already cleared/superseded/finished this permission or handler is disposing:
          // never send a duplicate response or accidental 'allow'.
          if (localAbort.signal.aborted || disposed) {
            return;
          }
          if (params.signal?.aborted) {
            await safeRespond('cancel');
            return;
          }
          if (outcome === 'allowed-once') {
            const allowOnceOptId = selectAllowOnceOptionId(perm.options);
            await safeRespond('allow', allowOnceOptId);
          } else if (outcome === 'cancelled') {
            await safeRespond('cancel');
          } else {
            await safeRespond('reject');
          }
        } catch (err) {
          if (localAbort.signal.aborted || disposed) {
            return;
          }
          if (params.signal?.aborted) {
            await safeRespond('cancel');
            return;
          }
          params.ctx.logger?.warn(
            `dsh-plugin-acp-bridge: interactive approval request failed (${perm.requestId}): ${err instanceof Error ? err.message : String(err)}`,
          );
          await safeRespond('reject');
        }
      } finally {
        settled = true;
        if (active === entry) {
          active = null;
        }
        if (taskPromise) {
          inFlight.delete(taskPromise);
        }
      }
    })();

    entry.promise = taskPromise;
    if (!settled) {
      inFlight.add(taskPromise);
    }
  };

  const dispose = async (): Promise<void> => {
    disposed = true;
    abortActive();
    while (inFlight.size > 0) {
      await Promise.allSettled(Array.from(inFlight));
    }
  };

  return Object.assign(handle, { dispose });
}
