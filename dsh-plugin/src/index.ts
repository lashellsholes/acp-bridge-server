/**
 * DeepSeek Harness (dsh) plugin that bridges to local logged-in ACP CLI agents
 * (codex-acp, agy, gemini, claude, devin, cursor, etc.) through acp-bridge-server over HTTP + SSE.
 *
 * Exposes both:
 * 1. Direct chat models in dsh's model selector (`ctx.llm` provider `acp-bridge` / 本地桥协议)
 * 2. Native dsh subagent providers (`ctx.subagents`) + bridge discovery/delegation tools (`ctx.tools`)
 *
 * Uses named exports only so Cordis loader metadata (`name`, `inject`, `Config`)
 * is preserved cleanly.
 *
 * @module dsh-plugin-acp-bridge
 */

import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { AcpBridgeClient, DEFAULT_LOCAL_AGENTS } from './client.js';
import { AcpBridgeLlmAdapter, llmRouteForAgent } from './llm.js';
import { AcpBridgeSubagentProvider, type BridgePermissionPolicy } from './subagent.js';
import { registerBridgeTools } from './tools.js';

export const name = 'acp-bridge';
export const inject = ['subagents', 'tools', 'llm'] as const;

export interface Config {
  /** Base HTTP(S) URL of acp-bridge-server (default http://127.0.0.1:12345). */
  baseUrl: string;
  /** Optional explicit Bearer token. Takes priority over tokenEnv and tokenFile. */
  token: string;
  /** Environment variable name to read the Bearer token from (default ACP_BRIDGE_TOKEN). */
  tokenEnv: string;
  /** Local token file path fallback (default ~/.config/acp-bridge-server/token). */
  tokenFile: string;
  /**
   * Default permission mode forwarded to acp-bridge-server runs:
   * - `allow`: full coding mode (`readonly: false`)
   * - `reject`: read-only mode (`readonly: true`, mutating tool requests rejected)
   */
  permission: BridgePermissionPolicy;
  /** Maximum execution timeout in milliseconds per delegated task / chat turn. */
  timeoutMs: number;
  /** Prefix used when registering `ctx.subagents` providers (default `acp-bridge-`). */
  providerPrefix: string;
  /** Local ACP agent IDs to expose as models and native `dsh` subagent providers. */
  agents: string[];
  /** Whether to register `acp-bridge` as a selectable model provider in dsh's chat model picker. */
  registerLlmProvider: boolean;
  /** Provider ID registered on `ctx.llm` (default `acp-bridge`). */
  llmProviderId: string;
  /** Display name shown in dsh's model selector (default `本地桥协议`). */
  llmProviderName: string;
  /** Default reasoning effort advertised in dsh's model selector (`off`/`low`/`medium`/`high`/`xhigh`). */
  defaultReasoningEffort: string;
  /** Whether to register the companion `acp_bridge_list_agents` and `acp_bridge_delegate` tools. */
  registerTools: boolean;
}

export const Config: z<Config> = z.object({
  baseUrl: z.string().default('http://127.0.0.1:12345'),
  token: z.string().default(''),
  tokenEnv: z.string().default('ACP_BRIDGE_TOKEN'),
  tokenFile: z.string().default('~/.config/acp-bridge-server/token'),
  permission: z.union(['allow', 'reject'] as const).default('allow'),
  timeoutMs: z.number().default(300_000),
  providerPrefix: z.string().default('acp-bridge-'),
  agents: z.array(z.string()).default([...DEFAULT_LOCAL_AGENTS]),
  registerLlmProvider: z.boolean().default(true),
  llmProviderId: z.string().default('acp-bridge'),
  llmProviderName: z.string().default('本地桥协议'),
  defaultReasoningEffort: z.union(['off', 'low', 'medium', 'high', 'xhigh'] as const).default('medium'),
  registerTools: z.boolean().default(true),
});

type ResolvedConfig = Required<Config>;

export function apply(ctx: Context, config: Config): void {
  const resolved = config as ResolvedConfig;
  if (!Number.isFinite(resolved.timeoutMs) || resolved.timeoutMs < 5_000 || resolved.timeoutMs > 1_800_000) {
    throw new Error('dsh-plugin-acp-bridge: timeoutMs must be between 5000 and 1800000 ms');
  }

  const client = new AcpBridgeClient({
    baseUrl: resolved.baseUrl,
    token: resolved.token,
    tokenEnv: resolved.tokenEnv,
    tokenFile: resolved.tokenFile,
  });

  const uniqueAgents: string[] = [];
  const seen = new Set<string>();
  for (const raw of resolved.agents) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    uniqueAgents.push(clean);
  }

  for (const agentId of uniqueAgents) {
    const providerName = `${resolved.providerPrefix}${agentId}`;
    const provider = new AcpBridgeSubagentProvider(ctx, {
      providerName,
      targetAgent: agentId,
      permission: resolved.permission,
      timeoutMs: resolved.timeoutMs,
      client,
    });
    ctx.subagents.registerProvider(provider);
  }

  if (resolved.registerLlmProvider && uniqueAgents.length > 0) {
    const llmProviderId = resolved.llmProviderId.trim() || 'acp-bridge';
    const llmProviderName = resolved.llmProviderName.trim() || '本地桥协议';
    const routes = uniqueAgents.map((agentId) => llmRouteForAgent(llmProviderId, agentId));
    const adapter = new AcpBridgeLlmAdapter(ctx, {
      providerPrefix: llmProviderId,
      providerDisplayPrefix: llmProviderName,
      client,
      configuredAgents: uniqueAgents,
      permission: resolved.permission,
      timeoutMs: resolved.timeoutMs,
      defaultReasoningEffort: resolved.defaultReasoningEffort,
    });
    ctx.llm.registerAdapter(routes, adapter);
  }

  if (resolved.registerTools) {
    registerBridgeTools(ctx, {
      client,
      configuredAgents: uniqueAgents,
      providerPrefix: resolved.providerPrefix,
      defaultReadonly: resolved.permission === 'reject',
      defaultTimeoutMs: resolved.timeoutMs,
    });
  }

  ctx.logger.info(
    `dsh-plugin-acp-bridge ready: baseUrl=${client.baseUrl}, llm=${resolved.registerLlmProvider ? resolved.llmProviderId : 'disabled'}, providers=[${uniqueAgents.map((a) => `${resolved.providerPrefix}${a}`).join(', ')}]`,
  );
}

export {
  AcpBridgeClient,
  AcpBridgeHttpError,
  AGENT_ALIASES,
  AGENT_DISPLAY_NAMES,
  DEFAULT_LOCAL_AGENTS,
  candidateProviderIds,
  expandHomePath,
  normalizeBaseUrl,
  type AcpBridgeConnectionOptions,
  type BridgeApprovalMode,
  type BridgeHealthResponse,
  type BridgeOptionItem,
  type BridgePendingPermission,
  type BridgePermissionMode,
  type BridgeProbeResult,
  type BridgeProviderCapabilities,
  type BridgeProviderInfo,
  type BridgeProviderStatus,
  type BridgeSpawnRequest,
  type BridgeSubagentRunRecord,
  type BridgeSubagentUsage,
  type WaitRunOptions,
} from './client.js';
export {
  AcpBridgeLlmAdapter,
  DEFAULT_REASONING_EFFORTS,
  agentFromLlmRoute,
  buildBridgeChatPrompt,
  llmRouteForAgent,
  type AcpBridgeLlmOptions,
} from './llm.js';
export {
  createBridgePermissionHandler,
  formatPermissionDetail,
  isPathInsideDir,
  resolveHostExecutionPolicy,
  resolveSessionCwd,
  resolveWorkspaceScopedPath,
  type HostAgentLike,
  type ResolveHostPolicyOptions,
  type ResolvedHostExecutionPolicy,
} from './policy.js';
export {
  AcpBridgeSubagentProvider,
  extractPromptText,
  type AcpBridgeProviderSpec,
  type BridgePermissionPolicy,
} from './subagent.js';
export { registerBridgeTools, type BridgeToolsOptions } from './tools.js';
