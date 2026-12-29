import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import {
  AGENT_DISPLAY_NAMES,
  AcpBridgeClient,
  type BridgeProviderInfo,
  candidateProviderIds,
  expandHomePath,
} from './client.js';
import {
  createBridgePermissionHandler,
  resolveHostExecutionPolicy,
  resolveSessionCwd,
  resolveWorkspaceScopedPath,
} from './policy.js';

export interface BridgeToolsOptions {
  readonly client: AcpBridgeClient;
  readonly configuredAgents: readonly string[];
  readonly providerPrefix: string;
  readonly defaultReadonly: boolean;
  readonly defaultTimeoutMs: number;
}

function resolveDelegateCwd(
  ctx: Context,
  exec: ToolRunContext,
  sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access',
  explicitCwd?: string,
): string {
  const hostWorkspaceCwd = resolveSessionCwd(ctx, {
    agent: exec.agent,
    session: exec.agent?.session,
  });
  const trimmed = explicitCwd?.trim();
  if (!trimmed) return hostWorkspaceCwd;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`acp_bridge_delegate: cwd contains invalid control characters`);
  }
  if (trimmed.startsWith('~') && trimmed !== '~' && !trimmed.startsWith('~/') && !trimmed.startsWith('~\\')) {
    throw new Error(`acp_bridge_delegate: unsupported tilde path "${trimmed}"`);
  }
  if (sandboxMode !== 'danger-full-access') {
    const scoped = resolveWorkspaceScopedPath(hostWorkspaceCwd, trimmed);
    if (!scoped) {
      throw new Error(
        `acp_bridge_delegate: cwd "${trimmed}" escapes the current host session workspace "${hostWorkspaceCwd}" under sandbox mode "${sandboxMode}"`,
      );
    }
    return scoped;
  }
  const expanded = expandHomePath(trimmed);
  return path.isAbsolute(expanded) ? expanded : path.resolve(hostWorkspaceCwd, expanded);
}

function matchConfiguredAgent(providerId: string, configuredAgents: readonly string[]): string | undefined {
  const lower = providerId.toLowerCase();
  for (const agent of configuredAgents) {
    const aliases = candidateProviderIds(agent).map((a) => a.toLowerCase());
    if (aliases.includes(lower)) return agent;
  }
  return undefined;
}

function toolNameForAgent(agent: string): string {
  const normalized = agent.toLowerCase();
  if (normalized === 'codex-acp') return 'acp_codex';
  if (normalized === 'gemini-cli') return 'acp_gemini';
  if (normalized === 'claude-code') return 'acp_claude';
  return `acp_${normalized.replace(/[^a-z0-9_]/g, '_')}`;
}

export function registerBridgeTools(ctx: Context, opts: BridgeToolsOptions): () => void {
  const disposers: Array<() => void> = [];

  const listTool = defineTool({
    name: 'acp_bridge_list_agents',
    host: 'independent',
    description:
      'Inspect local logged-in ACP agents (codex-acp, agy, gemini, claude, devin, cursor, and any other configured providers) ' +
      'exposed through acp-bridge-server. Reports bridge health, availability, detected CLI binaries, and optional live ACP initialize probe.',
    parameters: {
      probe_provider: {
        type: 'string',
        description:
          'Optional provider ID (e.g. codex-acp, agy, gemini, claude, devin, cursor) to run a live ACP initialize handshake probe.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          bridgeUrl: { type: 'string', required: true },
          healthy: { type: 'boolean', required: true },
          bridgeVersion: { type: 'string' },
          defaultProviderId: { type: 'string' },
          agents: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                name: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                enabled: { type: 'boolean', required: true },
                available: { type: 'boolean', required: true },
                running: { type: 'boolean', required: true },
                detectedBinary: { type: 'string' },
                subagentTool: { type: 'string' },
                subagentProvider: { type: 'string' },
                notes: { type: 'string' },
              },
            },
          },
          probe: {
            type: 'object',
            additionalProperties: false,
            properties: {
              providerId: { type: 'string', required: true },
              ok: { type: 'boolean', required: true },
              elapsedMs: { type: 'number', required: true },
              detectedBinary: { type: 'string' },
              error: { type: 'string' },
            },
          },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: () => true,
    async execute(args: { probe_provider?: string }, exec) {
      try {
        const health = await opts.client.health(exec.signal);
        const { providers, defaultProviderId } = await opts.client.listProviders(exec.signal);

        const agents = providers.map((p: BridgeProviderInfo) => {
          const matchedAgent = matchConfiguredAgent(p.id, opts.configuredAgents);
          return {
            id: p.id,
            name: p.name,
            kind: p.kind,
            enabled: p.enabled,
            available: Boolean(p.status?.available),
            running: Boolean(p.status?.running),
            ...(p.status?.detectedBinary ? { detectedBinary: p.status.detectedBinary } : {}),
            ...(matchedAgent
              ? {
                  subagentTool: toolNameForAgent(matchedAgent),
                  subagentProvider: `${opts.providerPrefix}${matchedAgent}`,
                }
              : {}),
            ...(p.notes ? { notes: p.notes } : {}),
          };
        });

        let probe:
          | {
              providerId: string;
              ok: boolean;
              elapsedMs: number;
              detectedBinary?: string;
              error?: string;
            }
          | undefined;

        if (args.probe_provider && args.probe_provider.trim()) {
          const target = args.probe_provider.trim();
          const res = await opts.client.probeProvider(target, exec.signal);
          probe = {
            providerId: target,
            ok: res.ok,
            elapsedMs: res.elapsedMs,
            ...(res.detectedBinary ? { detectedBinary: res.detectedBinary } : {}),
            ...(res.error ? { error: res.error } : {}),
          };
        }

        return {
          bridgeUrl: opts.client.baseUrl,
          healthy: Boolean(health.ok),
          bridgeVersion: health.version,
          ...(defaultProviderId ? { defaultProviderId } : {}),
          agents,
          ...(probe ? { probe } : {}),
        };
      } catch (err) {
        return {
          bridgeUrl: opts.client.baseUrl,
          healthy: false,
          agents: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    presentCall: (args) => ({ card: 'generic', title: 'acp_bridge_list_agents', rawInput: args }),
  });

  interface DelegateArgs {
    provider: string;
    task: string;
    role?: string;
    readonly?: boolean;
    model?: string;
    reasoning_effort?: string;
    cwd?: string;
    timeout_ms?: number;
  }

  interface DelegateOutput {
    runId: string;
    providerId: string;
    status: string;
    cwd: string;
    readonly: boolean;
    durationMs?: number;
    output: string;
    thought?: string;
    toolCallCount: number;
    error?: string;
  }

  const delegateTool = defineTool<DelegateArgs, DelegateOutput>({
    name: 'acp_bridge_delegate',
    host: 'independent',
    description:
      'Run a task synchronously on any local logged-in ACP agent hosted by acp-bridge-server (codex, agy, claude, devin, cursor, ' +
      'gemini, opencode, or configured direct-api providers) and return its complete result. ' +
      'Use this for interactive workspace-write delegation (runs inside the open parent turn so DSH approval prompts work across web/cli/acp profiles), ' +
      'or when you want explicit control over provider, readonly mode, model override, or working directory; ' +
      'for non-blocking parallel read-only (or danger-full-access) subagent orchestration, prefer acp_codex / acp_agy / acp_claude / acp_devin / acp_cursor.',
    parameters: {
      provider: {
        type: 'string',
        required: true,
        description: 'Target provider ID on acp-bridge-server (e.g. codex, agy, claude, devin, cursor, gemini, opencode).',
      },
      task: {
        type: 'string',
        required: true,
        description: 'Clear, self-contained task prompt for the target agent.',
      },
      role: {
        type: 'string',
        description: 'Optional short role label (e.g. Code Reviewer, Bug Investigator).',
      },
      readonly: {
        type: 'boolean',
        description: 'If true, restrict the remote agent to read-only operations. Defaults to the plugin permission setting.',
      },
      model: {
        type: 'string',
        description: 'Optional model ID override supported by the target provider.',
      },
      reasoning_effort: {
        type: 'string',
        description: 'Optional reasoning effort level (off, low, medium, high, xhigh) forwarded to the target ACP agent.',
      },
      cwd: {
        type: 'string',
        description: 'Optional absolute working directory (must be within acp-bridge-server allowedCwds). Defaults to current session directory.',
      },
      timeout_ms: {
        type: 'integer',
        description: 'Optional timeout in milliseconds for this task.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          providerId: { type: 'string', required: true },
          status: { type: 'string', required: true },
          cwd: { type: 'string', required: true },
          readonly: { type: 'boolean', required: true },
          durationMs: { type: 'number' },
          output: { type: 'string', required: true },
          thought: { type: 'string' },
          toolCallCount: { type: 'integer', required: true },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const lines: string[] = [
          `[acp-bridge:${value.providerId}] status=${value.status}${value.durationMs !== undefined ? ` (${value.durationMs}ms)` : ''}`,
        ];
        if (value.output) lines.push(value.output);
        if (value.error) lines.push(`Error: ${value.error}`);
        return [{ type: 'text', text: lines.join('\n\n') }];
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: DelegateArgs, exec) {
      const target = args.provider.trim();
      const policy = resolveHostExecutionPolicy(ctx, {
        agent: exec.agent,
        session: exec.agent?.session,
        pluginPermission: opts.defaultReadonly ? 'reject' : 'allow',
        requestedReadonly: args.readonly === true,
        supportsInteractive: true,
      });
      const cwd = resolveDelegateCwd(ctx, exec, policy.sandboxMode, args.cwd);
      const timeoutMs =
        typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) && args.timeout_ms >= 5_000
          ? args.timeout_ms
          : opts.defaultTimeoutMs;
      const displayName = AGENT_DISPLAY_NAMES[target.toLowerCase()] ?? target;

      const spawned = await opts.client.spawnSubagent(
        {
          providerId: target,
          task: args.task,
          role: args.role?.trim() || `${displayName} (via acp-bridge-server)`,
          cwd,
          readonly: policy.readonly,
          permissionMode: policy.permissionMode,
          approvalMode: policy.approvalMode,
          ...(args.model?.trim() ? { model: args.model.trim() } : {}),
          ...(args.reasoning_effort?.trim() ? { reasoningEffort: args.reasoning_effort.trim() } : {}),
          timeoutMs,
        },
        exec.signal,
      );

      let cancelSent = false;
      const onAbort = () => {
        if (cancelSent) return;
        cancelSent = true;
        void opts.client.cancelSubagent(spawned.id);
      };
      exec.signal.addEventListener('abort', onAbort, { once: true });
      if (exec.signal.aborted) onAbort();

      const handlePendingPermission = createBridgePermissionHandler({
        ctx,
        client: opts.client,
        cliId: target,
        remoteRunId: spawned.id,
        agent: policy.agent,
        callId: exec.callId,
        permissionMode: policy.permissionMode,
        signal: exec.signal,
      });

      try {
        handlePendingPermission(spawned);
        const settled = await opts.client.waitSubagent(spawned.id, {
          signal: exec.signal,
          timeoutMs,
          onUpdate: (rec) => {
            handlePendingPermission(rec);
          },
        });
        handlePendingPermission(settled);

        return {
          runId: settled.id,
          providerId: settled.providerId,
          status: settled.status,
          cwd: settled.cwd,
          readonly: settled.readonly,
          ...(typeof settled.durationMs === 'number' ? { durationMs: settled.durationMs } : {}),
          output: settled.output,
          ...(settled.thought ? { thought: settled.thought } : {}),
          toolCallCount: settled.toolCalls.length,
          ...(settled.error ? { error: settled.error } : {}),
        };
      } finally {
        exec.signal.removeEventListener('abort', onAbort);
        await handlePendingPermission.dispose();
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `acp_bridge_delegate (${args.provider})`,
      rawInput: args,
    }),
  });

  disposers.push(ctx.tools.register(listTool));
  disposers.push(ctx.tools.register(delegateTool));

  return () => {
    for (const dispose of disposers) dispose();
  };
}
