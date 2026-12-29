import {
  isPathWithinRoot,
  resolveRealPathWithMissingSuffix,
  resolveToolTargetPath,
  validateAllowedCwd,
} from '../config.js';
import type { AppConfig } from '../types.js';
import {
  extractPermissionPathCandidates,
  isPermissionRequestMutating,
  selectPermissionOption,
  type PermissionOptionLike,
} from './acp-service.js';
import type {
  AcpPermissionDecision,
  SubagentApprovalMode,
  SubagentPermissionMode,
} from './types.js';

export interface SubagentPolicyRunLike {
  record: {
    cwd: string;
    readonly: boolean;
  };
  permissionMode?: SubagentPermissionMode;
  approvalMode: SubagentApprovalMode;
}

export interface SubagentPermissionCheckRequest {
  toolName?: string;
  kind: string;
  mutating: boolean;
  rawInput?: unknown;
  locations?: Array<{ path: string; line?: number }>;
  options: readonly PermissionOptionLike[];
}

export interface SubagentPathClassification {
  state: 'none' | 'inside' | 'outside';
  reason?: string;
}

export const UNSAFE_AUTO_MODE_RE =
  /(?:^auto$|^auto[_-]|bypass|yolo|full[_-]?access|auto[_-]?edit|accept[_-]?edit|dont[_-]?ask|danger)/i;

const SAFE_READONLY_STDIO_MODES = new Set(['read-only', 'readonly', 'plan', 'default']);

function normalizeModeId(s: string): string {
  return s
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/_/g, '-');
}

export function isUnsafeStdioAutoMode(modeId: string | undefined): boolean {
  if (!modeId || !modeId.trim()) return false;
  return UNSAFE_AUTO_MODE_RE.test(normalizeModeId(modeId));
}

/**
 * Positive-allowlist mode safety check for external stdio ACP CLIs (Lesson 5, F-09).
 * - `danger-full-access`: always allowed.
 * - `read-only`: ONLY explicitly allowlisted read-only/default/plan modes are safe (rejects `workspace-write`, `agent`, `edit`, etc.).
 * - `workspace-write`: rejects unsafe auto/bypass/danger modes (and rejects `accept-edits` under `interactive`).
 */
export function isStdioModeSafeForRun(
  currentMode: string | undefined,
  permissionMode: SubagentPermissionMode | undefined,
  approvalMode: SubagentApprovalMode,
): boolean {
  if (permissionMode === 'danger-full-access') return true;
  const norm = normalizeModeId(currentMode || '');
  if (!norm) return false;
  if (permissionMode === 'read-only' || approvalMode === 'readonly-reject') {
    return SAFE_READONLY_STDIO_MODES.has(norm);
  }
  if (norm === 'accept-edits' || norm === 'accept-edit') {
    return approvalMode === 'auto-allow';
  }
  if (UNSAFE_AUTO_MODE_RE.test(norm)) return false;
  return true;
}

function buildRejectDecision(
  options: readonly PermissionOptionLike[],
  reason: string,
): AcpPermissionDecision {
  return {
    outcome: 'reject',
    optionId: selectPermissionOption(options, 'reject'),
    reason,
  };
}

function buildAllowDecision(
  options: readonly PermissionOptionLike[],
  opts: { allowAlwaysFallback?: boolean; missingReason: string },
): AcpPermissionDecision {
  const allowId = selectPermissionOption(options, 'allow', {
    allowAlwaysFallback: opts.allowAlwaysFallback,
  });
  if (allowId) {
    return { outcome: 'allow', optionId: allowId };
  }
  return buildRejectDecision(options, opts.missingReason);
}

/**
 * Classify all path candidates referenced by a subagent permission request once per evaluation.
 * Enforces both global `allowedCwds` and (unless `danger-full-access`) the subagent's own `run.record.cwd`.
 */
export function classifySubagentRequestPaths(
  run: SubagentPolicyRunLike,
  allowedCwds: string[],
  rawInput: unknown,
  locations?: Array<{ path: string; line?: number }>,
): SubagentPathClassification {
  const realRunCwd = resolveRealPathWithMissingSuffix(run.record.cwd);
  const enforceRunCwd = run.record.readonly || run.permissionMode !== 'danger-full-access';

  const checkOnePath = (rawPath: string, baseCwd: string): SubagentPathClassification | null => {
    let resolved: string;
    try {
      resolved = resolveToolTargetPath(baseCwd, rawPath);
    } catch (err) {
      return {
        state: 'outside',
        reason: `Requested path "${rawPath}" could not be resolved safely: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    try {
      validateAllowedCwd(resolved, allowedCwds);
    } catch (err) {
      return {
        state: 'outside',
        reason: err instanceof Error ? err.message : `Requested path "${resolved}" escapes allowedCwds.`,
      };
    }
    if (enforceRunCwd && !isPathWithinRoot(resolved, realRunCwd)) {
      return {
        state: 'outside',
        reason: `Requested path "${resolved}" escapes subagent workspace "${realRunCwd}".`,
      };
    }
    return null;
  };

  // Validate rawInput.cwd as a workspace boundary check WITHOUT counting it as a verified target path (F-06),
  // and promote it to the authoritative base directory for subsequent relative path candidates (R10 F-01).
  let effectiveCwd = run.record.cwd;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const rawCwd = (rawInput as Record<string, unknown>).cwd;
    if (typeof rawCwd === 'string' && rawCwd.trim()) {
      const cwdViolation = checkOnePath(rawCwd, run.record.cwd);
      if (cwdViolation) return cwdViolation;
      try {
        effectiveCwd = resolveToolTargetPath(run.record.cwd, rawCwd);
      } catch (err) {
        return {
          state: 'outside',
          reason: `Requested cwd "${rawCwd}" could not be resolved safely: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  const candidates = extractPermissionPathCandidates(rawInput, locations);
  if (candidates.length === 0) {
    return { state: 'none' };
  }

  // Dual-base check [run.record.cwd, effectiveCwd]: closes BOTH directions of check-vs-use
  // (tools honoring rawInput.cwd AND tools/ACP locations resolving relative to run.record.cwd, R10 F-01)
  const checkBases =
    effectiveCwd && effectiveCwd !== run.record.cwd ? [run.record.cwd, effectiveCwd] : [run.record.cwd];
  for (const rawPath of candidates) {
    for (const base of checkBases) {
      const violation = checkOnePath(rawPath, base);
      if (violation) return violation;
    }
  }
  return { state: 'inside' };
}

/**
 * Single-pass fallback policy for subagent permission requests.
 * Uniformly rejects out-of-workspace paths for BOTH mutating and non-mutating requests.
 */
export function evaluateSubagentPermissionFallback(
  run: SubagentPolicyRunLike,
  req: SubagentPermissionCheckRequest,
  pathCheck: SubagentPathClassification,
  permissionPolicy: AppConfig['permissionPolicy'],
): AcpPermissionDecision {
  // Uniform hard boundary: NEVER allow or prompt on paths escaping allowedCwds or subagent cwd
  if (pathCheck.state === 'outside') {
    return buildRejectDecision(
      req.options,
      pathCheck.reason || 'Requested path escapes allowedCwds / subagent workspace.',
    );
  }

  const isReadonlyLocked =
    run.record.readonly || run.permissionMode === 'read-only' || run.approvalMode === 'readonly-reject';
  const effectiveMutating = req.mutating || isPermissionRequestMutating(req.kind, req.rawInput, req.toolName);

  if (!effectiveMutating) {
    if (pathCheck.state === 'inside') {
      if (isReadonlyLocked) {
        return buildAllowDecision(req.options, {
          allowAlwaysFallback: false,
          missingReason: 'No allow_once option available for workspace-local readonly request.',
        });
      }
      if (run.approvalMode === 'interactive') {
        if (permissionPolicy === 'allow-readonly' || permissionPolicy === 'allow-all') {
          const allowId = selectPermissionOption(req.options, 'allow');
          if (allowId) return { outcome: 'allow', optionId: allowId };
        }
        return { outcome: 'ask' };
      }
      if (run.approvalMode === 'auto-allow') {
        return buildAllowDecision(req.options, {
          allowAlwaysFallback: true,
          missingReason: 'No valid allow option provided by agent.',
        });
      }
      return buildRejectDecision(
        req.options,
        `Unsupported approval mode "${String(run.approvalMode)}"; permission rejected.`,
      );
    }

    // Opaque non-mutating request with no explicit path candidates (pathCheck.state === 'none')
    if (isReadonlyLocked) {
      return buildRejectDecision(
        req.options,
        'Unverified read permission request without explicit workspace path rejected in readonly mode.',
      );
    }
    if (run.approvalMode === 'interactive') {
      return { outcome: 'ask' };
    }
    if (run.approvalMode === 'auto-allow') {
      return buildAllowDecision(req.options, {
        allowAlwaysFallback: true,
        missingReason: 'No valid allow option provided by agent.',
      });
    }
    return buildRejectDecision(
      req.options,
      `Unsupported approval mode "${String(run.approvalMode)}"; permission rejected.`,
    );
  }

  // Mutating request (pathCheck is 'inside' or 'none')
  if (isReadonlyLocked) {
    return buildRejectDecision(
      req.options,
      'Subagent is running in readonly mode; mutating tools are disabled.',
    );
  }
  if (run.approvalMode === 'interactive') {
    return { outcome: 'ask' };
  }
  if (run.approvalMode === 'auto-allow') {
    return buildAllowDecision(req.options, {
      allowAlwaysFallback: true,
      missingReason: 'No valid allow option provided by agent.',
    });
  }
  return buildRejectDecision(
    req.options,
    `Unsupported approval mode "${String(run.approvalMode)}"; permission rejected.`,
  );
}

/**
 * Post-plugin hard security ceiling re-verified on every decision returned by the Cordis waterfall.
 * Guarantees no plugin (including autoApproveReadonly) can bypass workspace confinement,
 * readonly mutating bans, or fail-closed opaque-read handling.
 */
export function verifySubagentAllowDecision(
  run: SubagentPolicyRunLike,
  req: SubagentPermissionCheckRequest,
  pathCheck: SubagentPathClassification,
  decision: AcpPermissionDecision,
): AcpPermissionDecision {
  if (decision.outcome === 'reject') {
    return decision;
  }

  if (pathCheck.state === 'outside') {
    return buildRejectDecision(
      req.options,
      pathCheck.reason || 'Requested path escapes allowedCwds / subagent workspace.',
    );
  }

  const isReadonlyLocked =
    run.record.readonly || run.permissionMode === 'read-only' || run.approvalMode === 'readonly-reject';
  const effectiveMutating = req.mutating || isPermissionRequestMutating(req.kind, req.rawInput, req.toolName);

  if (effectiveMutating && isReadonlyLocked) {
    return buildRejectDecision(
      req.options,
      'Subagent is running in readonly mode; mutating tools are disabled.',
    );
  }

  if (effectiveMutating && decision.outcome === 'allow' && run.approvalMode === 'interactive') {
    return { outcome: 'ask' };
  }

  if (!effectiveMutating && pathCheck.state === 'none') {
    if (isReadonlyLocked) {
      return buildRejectDecision(
        req.options,
        'Unverified read permission request without explicit workspace path rejected in readonly mode.',
      );
    }
    if (decision.outcome === 'allow' && run.approvalMode === 'interactive') {
      return { outcome: 'ask' };
    }
  }

  return decision;
}

/**
 * Select the safest matching external stdio ACP CLI mode ID for a subagent run.
 * Never maps interactive workspace-write runs to auto-edit modes (`accept-edits`),
 * and uses exact normalized equality while excluding unsafe auto/bypass mode IDs.
 */
export function resolveStdioSubagentMode(
  permissionMode: SubagentPermissionMode,
  approvalMode: SubagentApprovalMode,
  availableModeIds: readonly string[],
): string | undefined {
  const modePreferences: Record<SubagentPermissionMode, string[]> = {
    'read-only': ['read-only', 'readonly', 'plan', 'default'],
    'workspace-write':
      approvalMode === 'interactive'
        ? ['workspace-write', 'default']
        : ['workspace-write', 'default', 'accept-edits'],
    'danger-full-access': [
      'danger-full-access',
      'full-access',
      'bypass',
      'bypasspermissions',
      'bypass-permissions',
      'yolo',
      'auto',
      'agent',
      'accept-edits',
    ],
  };

  const preferred = modePreferences[permissionMode] ?? [];
  for (const cand of preferred) {
    const normCand = normalizeModeId(cand);
    const hit = availableModeIds.find((v) => {
      const normV = normalizeModeId(v);
      if (
        permissionMode !== 'danger-full-access' &&
        normCand !== 'accept-edits' &&
        UNSAFE_AUTO_MODE_RE.test(normV)
      ) {
        return false;
      }
      return normV === normCand;
    });
    if (hit) {
      return hit;
    }
  }
  return undefined;
}
