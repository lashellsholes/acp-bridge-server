import crypto from 'node:crypto';
import { Context, Service } from '@deepseek-ai/cordis';
import type { DiagEvent } from '../types.js';
import type {
  AcpPermissionDecision,
  AcpPermissionRequestContext,
  AcpRpcContext,
  AuditLogEntry,
} from './types.js';

export {
  SAFE_READONLY_INPUT_KEYS,
  SAFE_READONLY_TOOL_NAMES,
  buildAcpPermissionOutcome,
  classifyPermissionOption,
  extractPermissionPathCandidates,
  extractToolCallLocations,
  extractToolCallName,
  hasCommandOrWritePayload,
  isPermissionRequestMutating,
  normalizeToolNameToSnake,
  selectPermissionOption,
  type PermissionOptionClass,
  type PermissionOptionLike,
} from '../permission-classify.js';

const MAX_TRACKED_SESSION_CWDS = 200;

export class AcpService extends Service {
  private auditBuffer: AuditLogEntry[] = [];
  private auditActive = false;
  private readonly sessionCwds = new Map<string, string>();
  private readonly pendingSessionCwds = new Map<string, string>();

  constructor(ctx: Context) {
    super(ctx, 'acp');
    this.ctx.effect(
      () => () => {
        this.sessionCwds.clear();
        this.pendingSessionCwds.clear();
      },
      'acp.sessionCwds',
    );
  }

  private setBoundedLru(map: Map<string, string>, key: string, value: string): void {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > MAX_TRACKED_SESSION_CWDS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  recordPendingSessionCwd(providerId: string, reqId: string | number, cwd: string): void {
    if (!providerId || reqId === undefined || reqId === null || !cwd) return;
    this.setBoundedLru(this.pendingSessionCwds, `${providerId}::${String(reqId)}`, cwd);
  }

  deletePendingSessionCwd(providerId: string, reqId: string | number): void {
    if (!providerId || reqId === undefined || reqId === null) return;
    this.pendingSessionCwds.delete(`${providerId}::${String(reqId)}`);
  }

  bindPendingSessionCwd(
    providerId: string,
    reqId: string | number,
    sessionId: string,
  ): string | undefined {
    if (!providerId || reqId === undefined || reqId === null) return undefined;
    const pendingKey = `${providerId}::${String(reqId)}`;
    const pendingCwd = this.pendingSessionCwds.get(pendingKey);
    if (pendingCwd === undefined) return undefined;
    this.pendingSessionCwds.delete(pendingKey);
    if (sessionId) {
      this.bindSessionCwd(providerId, sessionId, pendingCwd);
      return pendingCwd;
    }
    return undefined;
  }

  bindSessionCwd(providerId: string, sessionId: string, cwd: string): void {
    if (!providerId || !sessionId || !cwd) return;
    this.setBoundedLru(this.sessionCwds, `${providerId}::${sessionId}`, cwd);
  }

  getSessionCwd(providerId: string, sessionId: string): string | undefined {
    if (!providerId || !sessionId) return undefined;
    const key = `${providerId}::${sessionId}`;
    const value = this.sessionCwds.get(key);
    if (value !== undefined) {
      this.sessionCwds.delete(key);
      this.sessionCwds.set(key, value);
    }
    return value;
  }

  deleteSessionCwd(providerId: string, sessionId: string): void {
    if (!providerId || !sessionId) return;
    this.sessionCwds.delete(`${providerId}::${sessionId}`);
  }

  clearPendingSessionCwds(providerId: string): void {
    if (!providerId) return;
    const prefix = `${providerId}::`;
    for (const k of this.pendingSessionCwds.keys()) {
      if (k.startsWith(prefix)) this.pendingSessionCwds.delete(k);
    }
  }

  clearProviderSessions(providerId: string): void {
    if (!providerId) return;
    const prefix = `${providerId}::`;
    for (const k of this.sessionCwds.keys()) {
      if (k.startsWith(prefix)) this.sessionCwds.delete(k);
    }
    this.clearPendingSessionCwds(providerId);
  }

  setAuditActive(active: boolean): void {
    this.auditActive = active;
  }

  recordAudit(entry: Omit<AuditLogEntry, 'id' | 'ts'>, maxEntries = 200): AuditLogEntry {
    const rec: AuditLogEntry = {
      id: crypto.randomBytes(6).toString('hex'),
      ts: Date.now(),
      ...entry,
    };
    this.auditBuffer.push(rec);
    const cap = Math.max(20, Math.min(2000, maxEntries));
    if (this.auditBuffer.length > cap) {
      this.auditBuffer.splice(0, this.auditBuffer.length - cap);
    }
    return rec;
  }

  getAuditSnapshot(limit = 80): { active: boolean; entries: AuditLogEntry[] } {
    const safeLimit = Math.max(1, Math.min(500, limit));
    return {
      active: this.auditActive,
      entries: this.auditBuffer.slice(-safeLimit).reverse(),
    };
  }

  clearAudit(): void {
    this.auditBuffer = [];
  }

  async processInbound(rpcCtx: AcpRpcContext, forward: () => Promise<void>): Promise<void> {
    await this.ctx.waterfall('acp/rpc-inbound', rpcCtx, async () => {
      if (rpcCtx.cancelled) return;
      await forward();
    });
  }

  processOutbound(rpcCtx: AcpRpcContext, publish: () => void): void {
    this.ctx.waterfall('acp/rpc-outbound', rpcCtx, () => {
      if (rpcCtx.cancelled) return;
      publish();
    });
  }

  async evaluatePermission(
    req: AcpPermissionRequestContext,
    fallback: () => Promise<AcpPermissionDecision>,
  ): Promise<AcpPermissionDecision> {
    try {
      return await this.ctx.waterfall('acp/permission-request', req, fallback);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitDiag(req.providerId, {
        stream: 'stderr',
        text: `[permission-error] ${msg}`,
        ts: Date.now(),
      });
      return {
        outcome: 'reject',
        reason: `Permission policy error: ${msg}`,
        decidedBy: 'acp-service:error-fallback',
      };
    }
  }

  emitDiag(providerId: string, ev: DiagEvent): void {
    this.ctx.emit('acp/diag', providerId, ev);
  }
}
