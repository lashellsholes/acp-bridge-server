import { Context, Service } from '@deepseek-ai/cordis';
import type { DiagEvent } from '../types.js';
import type {
  AcpPermissionDecision,
  AcpPermissionRequestContext,
  AcpRpcContext,
} from './types.js';

export class AcpService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'acp');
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
    return await this.ctx.waterfall('acp/permission-request', req, fallback);
  }

  emitDiag(providerId: string, ev: DiagEvent): void {
    this.ctx.emit('acp/diag', providerId, ev);
  }
}
