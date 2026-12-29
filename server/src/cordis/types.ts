import type { Context, EffectMeta, Plugin } from '@deepseek-ai/cordis';
import type { DiagEvent, DirectApiProvider } from '../types.js';
import type { SessionStateRecord } from '../session-store.js';
import type { AcpService } from './acp-service.js';
import type { ContextService } from './context-service.js';
import type { LlmService } from './llm-service.js';
import type { PluginHostService } from './plugin-host.js';
import type { ProvidersService } from './providers-service.js';
import type { SessionsService } from './sessions-service.js';
import type { SubagentsService } from './subagents-service.js';
import type { ToolsService } from './tools-service.js';

export type Awaitable<T> = T | PromiseLike<T>;

export interface AcpRpcContext {
  providerId: string;
  providerKind: 'stdio' | 'direct-api';
  direction: 'inbound' | 'outbound';
  message: Record<string, any>;
  cancelled?: boolean;
  cancelReason?: string;
  meta: Record<string, unknown>;
}

export interface AcpPermissionRequestContext {
  providerId: string;
  sessionId: string;
  cwd?: string;
  allowedCwds?: string[];
  toolCallId: string;
  toolName?: string;
  title?: string;
  kind?: string;
  mutating?: boolean;
  rawInput?: unknown;
  locations?: Array<{ path: string; line?: number }>;
  options: Array<{ optionId: string; name: string; kind?: string }>;
}

export interface AcpPermissionDecision {
  outcome: 'allow' | 'reject' | 'ask';
  optionId?: string;
  reason?: string;
  decidedBy?: string;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
  thoughtSignature?: string;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
    thoughtSignature?: string;
  }>;
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  kind: 'read' | 'edit' | 'execute' | 'search' | 'other';
  mutating: boolean;
  parameters: Record<string, unknown>;
}

export interface LlmUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
}

export type LlmStreamChunk =
  | { type: 'text-delta'; text: string }
  | { type: 'thought-delta'; text: string }
  | { type: 'tool-call'; toolCall: LlmToolCall }
  | { type: 'usage'; usage: LlmUsage }
  | { type: 'finish'; reason: 'stop' | 'tool_calls' | 'cancelled' | 'error'; error?: string };

export interface LlmStreamRequest {
  provider: DirectApiProvider;
  apiKey: string;
  model: string;
  systemPrompt: string;
  messages: LlmMessage[];
  tools: LlmToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  signal: AbortSignal;
  sessionId?: string;
  meta?: Record<string, unknown>;
}

export interface LlmAdapter {
  readonly format: string;
  readonly displayName: string;
  stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk>;
  listModels?(provider: DirectApiProvider, apiKey: string): Promise<string[]>;
}

export interface ContextAssembleRequest {
  provider: DirectApiProvider;
  sessionId: string;
  cwd: string;
  model: string;
  toolsMode: 'chat-only' | 'coding-agent';
  systemPrompt: string;
  messages: LlmMessage[];
  tools: LlmToolDefinition[];
  contextWindow: number;
  step: number;
  signal?: AbortSignal;
}

export interface ContextAssembleResult {
  systemPrompt: string;
  messages: LlmMessage[];
  tools: LlmToolDefinition[];
  compacted?: boolean;
  compactionSummary?: string;
}

export interface PromptSectionDefinition {
  id: string;
  title: string;
  priority: number;
  scope?: 'direct-api' | 'all';
  resolve(req: {
    providerId: string;
    providerKind: 'stdio' | 'direct-api';
    sessionId: string;
    cwd: string;
    model?: string;
  }): Awaitable<string | null | undefined>;
}

export interface SessionContextStats {
  providerId: string;
  sessionId: string;
  mode: 'direct-api' | 'stdio';
  model?: string;
  contextWindow: number;
  estimatedTokens: number;
  reportedUsedTokens?: number;
  usageRatio: number;
  messageCount: number;
  toolResultCount: number;
  spilledCount: number;
  compactionCount: number;
  activeSections: string[];
  lastCompactedAt?: string;
  canCompact: boolean;
}

export interface CompactSessionResult {
  ok: boolean;
  compacted: boolean;
  reason?: string;
  beforeMessages: number;
  afterMessages: number;
  beforeTokens: number;
  afterTokens: number;
  summary: string;
}

export interface HandoffTurnInput {
  role: 'user' | 'assistant' | 'system';
  text: string;
}

export interface HandoffBuildRequest {
  sourceProviderId: string;
  sourceSessionId?: string;
  targetProviderId?: string;
  cwd?: string;
  goal?: string;
  turns?: HandoffTurnInput[];
  maxChars?: number;
}

export interface HandoffBuildResult {
  sourceProviderId: string;
  sourceSessionId?: string;
  targetProviderId?: string;
  turnCount: number;
  estimatedTokens: number;
  promptText: string;
  summaryPreview: string;
}

export type SubagentRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type SubagentPermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type SubagentApprovalMode = 'auto-allow' | 'readonly-reject' | 'interactive';

export interface PendingPermissionInfo {
  requestId: string;
  toolCallId: string;
  toolName?: string;
  title: string;
  kind: string;
  mutating: boolean;
  rawInput?: unknown;
  options: Array<{ optionId: string; name: string; kind?: string }>;
  requestedAt: string;
}

export interface SubagentRunRecord {
  id: string;
  role: string;
  task: string;
  providerId: string;
  providerKind: 'stdio' | 'direct-api';
  model?: string;
  cwd: string;
  parentProviderId?: string;
  parentSessionId?: string;
  readonly: boolean;
  permissionMode?: SubagentPermissionMode;
  approvalMode?: SubagentApprovalMode;
  pendingPermission?: PendingPermissionInfo | null;
  status: SubagentRunStatus;
  broadcastSeq?: number;
  output: string;
  thought: string;
  toolCalls: Array<{ name: string; status: string }>;
  outputLength?: number;
  thoughtLength?: number;
  toolCallCount?: number;
  summaryOnly?: boolean;
  usage?: LlmUsage;
  error?: string | null;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
}

export interface SubagentSpawnRequest {
  role?: string;
  task: string;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: SubagentPermissionMode;
  approvalMode?: SubagentApprovalMode;
  cwd?: string;
  parentProviderId?: string;
  parentSessionId?: string;
  readonly?: boolean;
  maxSteps?: number;
  timeoutMs?: number;
  rawPrompt?: boolean;
}

export interface SubagentOrchestratorOptions {
  maxConcurrent: number;
  defaultTimeoutMs: number;
  allowExternalCliSubagents: boolean;
  defaultReadonly: boolean;
  maxDirectSteps: number;
}

export interface ToolExecutionContext {
  providerId: string;
  sessionId: string;
  cwd: string;
  allowedCwds: string[];
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  signal: AbortSignal;
  meta: Record<string, unknown>;
  requestPermission?: (req: {
    toolCallId: string;
    toolName?: string;
    mutating?: boolean;
    title: string;
    kind: string;
    rawInput?: unknown;
    options?: Array<{ optionId: string; name: string; kind?: string }>;
    signal?: AbortSignal;
  }) => Promise<{ outcome: 'allow' | 'reject' | 'cancel'; optionId?: string }>;
}

export interface ToolExecutionResult {
  ok: boolean;
  output: string;
  error?: string;
  blocked?: boolean;
  blockedBy?: string;
  durationMs?: number;
  meta?: Record<string, unknown>;
}

export interface RegisteredTool {
  definition: LlmToolDefinition;
  sourcePlugin?: string;
  execute(execCtx: ToolExecutionContext): Promise<string>;
}

export interface PluginConfigField {
  key: string;
  label: string;
  description?: string;
  type: 'boolean' | 'string' | 'number' | 'textarea' | 'select' | 'string-list';
  placeholder?: string;
  options?: Array<{ value: string; label: string }>;
  defaultValue?: unknown;
}

export interface BridgePluginMeta {
  id: string;
  name?: string;
  displayName?: string;
  description?: string;
  version?: string;
  author?: string;
  category?: 'core' | 'policy' | 'observability' | 'context' | 'tools' | 'custom';
  defaultEnabled?: boolean;
  configFields?: PluginConfigField[];
}

export type BridgePluginExport = Plugin & Partial<BridgePluginMeta>;

export type PluginRuntimeStatus = 'active' | 'pending' | 'loading' | 'failed' | 'unloading' | 'disabled';

export interface PluginPublicRecord {
  id: string;
  name: string;
  displayName: string;
  description: string;
  version: string;
  category: string;
  source: 'builtin' | 'local';
  filePath?: string;
  enabled: boolean;
  state: PluginRuntimeStatus;
  inject: string[];
  effects: EffectMeta[];
  config: Record<string, unknown>;
  configFields: PluginConfigField[];
  error: string | null;
  updatedAt: string;
}

export interface AuditLogEntry {
  id: string;
  ts: number;
  providerId: string;
  category: 'rpc-in' | 'rpc-out' | 'tool' | 'permission' | 'plugin';
  summary: string;
  method?: string;
  sessionId?: string;
  toolName?: string;
  status?: 'ok' | 'blocked' | 'error';
  durationMs?: number;
  detail?: Record<string, unknown>;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    acp: AcpService;
    llm: LlmService;
    tools: ToolsService;
    context: ContextService;
    providers: ProvidersService;
    sessions: SessionsService;
    subagents: SubagentsService;
    plugins: PluginHostService;
  }

  interface Events {
    /**
     * Waterfall: intercept incoming JSON-RPC message before forwarding to transport.
     * @mode waterfall
     */
    'acp/rpc-inbound'(rpc: AcpRpcContext, next: () => Awaitable<void>): Awaitable<void>;

    /**
     * Waterfall: intercept outgoing JSON-RPC message before publishing to SSE EventHub.
     * @mode waterfall
     */
    'acp/rpc-outbound'(rpc: AcpRpcContext, next: () => void): void;

    /**
     * Waterfall: evaluate or auto-decide a permission request.
     * @mode waterfall
     */
    'acp/permission-request'(
      req: AcpPermissionRequestContext,
      next: () => Awaitable<AcpPermissionDecision>,
    ): Awaitable<AcpPermissionDecision>;

    /**
     * Emit: observe provider diagnostic / lifecycle events.
     * @mode emit
     */
    'acp/diag'(providerId: string, event: DiagEvent): void;

    /**
     * Waterfall: wrap or replace Direct-API LLM streaming calls.
     * @mode waterfall
     */
    'llm/stream'(
      req: LlmStreamRequest,
      next: () => AsyncIterable<LlmStreamChunk>,
    ): AsyncIterable<LlmStreamChunk>;

    /**
     * Waterfall: assemble/transform system prompt, messages, and tools before an LLM step.
     * @mode waterfall
     */
    'context/assemble'(
      req: ContextAssembleRequest,
      next: () => Awaitable<ContextAssembleResult>,
    ): Awaitable<ContextAssembleResult>;

    /**
     * Waterfall: inspect, modify args, or block a tool call before execution.
     * @mode waterfall
     */
    'tools/pre-execute'(
      execCtx: ToolExecutionContext,
      next: () => Awaitable<ToolExecutionResult>,
    ): Awaitable<ToolExecutionResult>;

    /**
     * Waterfall: wrap the actual tool execution.
     * @mode waterfall
     */
    'tools/execute'(
      execCtx: ToolExecutionContext,
      next: () => Awaitable<ToolExecutionResult>,
    ): Awaitable<ToolExecutionResult>;

    /**
     * Waterfall: inspect or transform tool output after execution (e.g. pruning / spill / audit).
     * @mode waterfall
     */
    'tools/post-execute'(
      execCtx: ToolExecutionContext,
      result: ToolExecutionResult,
      next: () => Awaitable<ToolExecutionResult>,
    ): Awaitable<ToolExecutionResult>;

    /**
     * Emit: observe session archive/trash/restore state transitions.
     * @mode emit
     */
    'session/state-changed'(action: string, record: SessionStateRecord | { providerId: string; purgedCount: number }): void;

    /**
     * Emit: notified whenever plugins are mounted, disposed, reloaded, or reconfigured.
     * @mode emit
     */
    'plugins/updated'(pluginId: string): void;

    /**
     * Emit: notified whenever a session's context is compacted (auto or manual).
     * @mode emit
     */
    'context/compacted'(info: {
      providerId: string;
      sessionId: string;
      trigger: 'auto' | 'manual';
      result: CompactSessionResult;
    }): void;

    /**
     * Emit: notified whenever a subagent run changes status or streams progress.
     * @mode emit
     */
    'subagent/updated'(run: SubagentRunRecord): void;
  }
}

export type { Context };
