import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import {
  AssistantOutputFold,
  NO_START_CAPABILITIES,
  assertUsableCwd,
  settleRunResult,
  subprocessRunHandle,
  type ResolvedSubagentStartRequest,
  type SubagentCapabilities,
  type SubagentProvider,
  type SubagentResult,
  type SubagentRun,
  type SubagentStopReason,
} from '@deepseek-ai/dsh-subagent';
import {
  AGENT_DISPLAY_NAMES,
  AcpBridgeClient,
  type BridgeSubagentRunRecord,
} from './client.js';
import {
  resolveHostExecutionPolicy,
  type BridgePermissionPolicy,
  type HostAgentLike,
} from './policy.js';

export type { BridgePermissionPolicy };

export interface AcpBridgeProviderSpec {
  readonly providerName: string;
  readonly targetAgent: string;
  readonly permission: BridgePermissionPolicy;
  readonly timeoutMs: number;
  readonly client: AcpBridgeClient;
}

const MAX_DIAGNOSTIC_BYTES = 4096;

function truncateUtf8(text: string, maxBytes = MAX_DIAGNOSTIC_BYTES): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString('utf8');
}

export function extractPromptText(prompt: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of prompt) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join('\n\n').trim();
}

function mapStopReason(status: BridgeSubagentRunRecord['status']): SubagentStopReason {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'aborted';
    case 'failed':
    default:
      return 'error';
  }
}

function formatBridgeDiagnostic(
  targetAgent: string,
  stage: 'start' | 'wait' | 'run',
  detail?: string | null,
): string {
  const base = `Subagent failure (provider: acp-bridge/${targetAgent}; stage: ${stage})`;
  if (!detail) return base;
  return truncateUtf8(`${base}: ${detail}`);
}

export class AcpBridgeSubagentProvider implements SubagentProvider {
  readonly name: string;
  readonly capabilities: SubagentCapabilities = NO_START_CAPABILITIES;
  readonly inheritsParentContext = false;

  constructor(
    private readonly ctx: Context,
    private readonly spec: AcpBridgeProviderSpec,
  ) {
    this.name = spec.providerName;
  }

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    if (request.signal.aborted) {
      throw new Error(`acp-bridge "${this.name}": subagent request was aborted before start`);
    }

    const cwd = assertUsableCwd(`acp-bridge:${this.spec.targetAgent}`, 'child cwd', request.cwd);
    const task = extractPromptText(request.prompt);
    if (!task) {
      throw new Error(`acp-bridge "${this.name}": subagent prompt contains no text content`);
    }

    const displayName = AGENT_DISPLAY_NAMES[this.spec.targetAgent.toLowerCase()] ?? this.spec.targetAgent;
    const role = request.label?.trim() || `${displayName} (via acp-bridge-server)`;

    const parentAgent: HostAgentLike | undefined =
      request.parent && typeof request.parent === 'object'
        ? (request.parent as HostAgentLike)
        : undefined;
    // Align strictly with DSH 0.3.0-rc.5 async subagent invariants:
    // `@deepseek-ai/dsh-tool-subagent` returns immediately and the parent turn closes (`turnOpen === false`),
    // while `@deepseek-ai/dsh-subagent` pins delegated subagents to `approvalPolicy: 'never'`.
    // Calling `approvalService.request()` cross-turn would throw `'approval.request() outside an open turn'`.
    // Under `workspace-write`, async subagents therefore fail closed to read-only (only `danger-full-access`
    // allows non-interactive writes); interactive `workspace-write` delegation uses synchronous in-turn
    // `acp_bridge_delegate`.
    const policy = resolveHostExecutionPolicy(this.ctx, {
      agent: parentAgent,
      session: parentAgent?.session,
      pluginPermission: this.spec.permission,
      supportsInteractive: false,
    });

    const spawned = await this.spec.client.spawnSubagent(
      {
        providerId: this.spec.targetAgent,
        task,
        role,
        cwd,
        readonly: policy.readonly,
        permissionMode: policy.permissionMode,
        approvalMode: policy.approvalMode,
        timeoutMs: this.spec.timeoutMs,
      },
      request.signal,
    );

    const id = randomUUID() as SessionId;
    const remoteRunId = spawned.id;
    const fold = new AssistantOutputFold();
    let streamedLen = 0;

    const localCancel = new AbortController();

    const pushIncrementalOutput = (record: BridgeSubagentRunRecord): void => {
      if (record.output.length > streamedLen) {
        fold.pushText(record.output.slice(streamedLen));
        streamedLen = record.output.length;
      }
    };
    pushIncrementalOutput(spawned);

    const flags = { cancelled: false };
    let diagnostic: string | undefined;

    const requestCancel = (): void => {
      if (flags.cancelled) return;
      flags.cancelled = true;
      localCancel.abort();
      void this.spec.client.cancelSubagent(remoteRunId);
    };

    const onAbort = (): void => {
      requestCancel();
    };
    request.signal.addEventListener('abort', onAbort, { once: true });
    if (request.signal.aborted) {
      requestCancel();
    }

    const collectOutput = (): readonly ContentBlock[] => fold.collect() ?? [];

    const result: Promise<SubagentResult> = settleRunResult({
      attempt: async (): Promise<SubagentResult> => {
        const finalRecord = await this.spec.client.waitSubagent(remoteRunId, {
          signal: localCancel.signal,
          timeoutMs: this.spec.timeoutMs,
          onUpdate: pushIncrementalOutput,
        });
        pushIncrementalOutput(finalRecord);

        const stopReason = mapStopReason(finalRecord.status);
        if (stopReason === 'error') {
          diagnostic = formatBridgeDiagnostic(
            this.spec.targetAgent,
            'run',
            finalRecord.error || 'remote agent failed without an error message',
          );
        }
        return {
          output: collectOutput(),
          ...(diagnostic === undefined ? {} : { diagnostic }),
          stopReason,
        };
      },
      collectOutput,
      collectDiagnostic: () => diagnostic,
      cancelled: () => flags.cancelled,
      onError: (error, stopReason) => {
        diagnostic ??= formatBridgeDiagnostic(this.spec.targetAgent, 'wait', error.message);
        this.ctx.logger.warn(
          `acp-bridge "${this.name}" (remote ${remoteRunId}) failed (${stopReason}): ${error.message}`,
        );
      },
      signal: request.signal,
      onAbort,
    });

    return subprocessRunHandle({
      id,
      result,
      signal: request.signal,
      onAbort,
      requestCancel,
      teardown: async () => {
        localCancel.abort();
        await this.spec.client.cancelSubagent(remoteRunId);
      },
    });
  }
}
