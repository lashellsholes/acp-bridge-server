export interface ProviderStatusInfo {
  running: boolean;
  pid?: number | null;
  startedAt?: string | null;
  lastError?: string | null;
  detectedBinary?: string | null;
  available: boolean;
  sseSubscribers: number;
  lastSeq: number;
}

export interface StdioProvider {
  id: string;
  kind: 'stdio';
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  defaultCwd: string;
  enabled: boolean;
  notes?: string;
  status: ProviderStatusInfo;
}

export interface DirectApiProvider {
  id: string;
  kind: 'direct-api';
  name: string;
  apiFormat: 'openai-compatible' | 'anthropic' | 'gemini';
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  hasApiKeyEnv: boolean;
  apiKeyEnv: string;
  models: string[];
  defaultModel: string;
  systemPrompt: string;
  toolsMode: 'chat-only' | 'coding-agent';
  temperature?: number;
  maxTokens?: number;
  contextWindow?: number;
  defaultCwd: string;
  enabled: boolean;
  notes?: string;
  status: ProviderStatusInfo;
}

export type PublicProvider = StdioProvider | DirectApiProvider;

export interface PresetTemplate {
  id: string;
  kind: 'stdio' | 'direct-api';
  name: string;
  description: string;
  config: Record<string, any>;
}

export type PermissionPolicy = 'ask' | 'allow-readonly' | 'allow-all';

export interface AppSettings {
  allowedCwds: string[];
  favoriteCwds: string[];
  defaultProviderId: string;
  permissionPolicy: PermissionPolicy;
  mcpPresets: Array<Record<string, any>>;
}

export interface ProbeResult {
  ok: boolean;
  elapsedMs: number;
  kind: 'stdio' | 'direct-api';
  detectedBinary?: string | null;
  initializeResult?: any;
  error?: string;
  stderr: string[];
}

export interface DiagEvent {
  stream: 'stderr' | 'lifecycle';
  text: string;
  ts: number;
}

export interface ToolCallItem {
  toolCallId: string;
  title: string;
  kind?: string;
  status: string;
  rawInput?: unknown;
  outputText?: string;
}

export interface ChatTurnItem {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  thought?: string;
  toolCalls?: ToolCallItem[];
  stopReason?: string;
  ts: number;
}

export interface PendingPermission {
  id: string;
  sessionId: string;
  toolCall: {
    toolCallId: string;
    title?: string | null;
    kind?: string | null;
    rawInput?: unknown;
  };
  options: Array<{
    optionId: string;
    name: string;
    kind?: string;
  }>;
  resolve: (optionId: string | null) => void;
}

export type SessionLifecycleStatus = 'active' | 'archived' | 'trashed' | 'purged';

export interface SessionStateRecord {
  sessionId: string;
  providerId: string;
  status: SessionLifecycleStatus;
  title?: string;
  cwd?: string;
  updatedAt?: string;
  archivedAt?: string;
  trashedAt?: string;
}

export interface SessionSummary {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt?: string;
  status?: SessionLifecycleStatus;
  archivedAt?: string;
  trashedAt?: string;
}

export interface ConfigSelectChoice {
  value: string;
  name: string;
  description?: string | null;
}

export interface ConfigSelectGroup {
  group: string;
  name: string;
  options: ConfigSelectChoice[];
}

export type ConfigSelectOptionEntry = ConfigSelectChoice | ConfigSelectGroup;

export interface ConfigOptionItem {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type: 'select' | 'boolean';
  currentValue: string | boolean;
  options?: ConfigSelectOptionEntry[];
  source?: 'configOption' | 'legacyModel' | 'legacyMode';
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

export interface EffectMetaItem {
  label: string;
  children: EffectMetaItem[];
}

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
  effects: EffectMetaItem[];
  config: Record<string, unknown>;
  configFields: PluginConfigField[];
  error: string | null;
  updatedAt: string;
}

export interface CoreServiceInfo {
  name: string;
  description: string;
}

export interface RegisteredToolInfo {
  name: string;
  kind: string;
  mutating: boolean;
  description: string;
}

export interface PluginsListResponse {
  pluginsDir: string;
  plugins: PluginPublicRecord[];
  services: CoreServiceInfo[];
  tools: RegisteredToolInfo[];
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

export interface SubagentPendingPermission {
  requestId: string;
  toolCallId: string;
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
  pendingPermission?: SubagentPendingPermission | null;
  status: SubagentRunStatus;
  broadcastSeq?: number;
  output: string;
  thought: string;
  toolCalls: Array<{ name: string; status: string }>;
  outputLength?: number;
  thoughtLength?: number;
  toolCallCount?: number;
  summaryOnly?: boolean;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  error?: string | null;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
}

export interface SubagentTargetProvider {
  id: string;
  name: string;
  kind: 'stdio' | 'direct-api';
  defaultModel?: string;
  models: string[];
}

export interface SubagentOrchestratorOptions {
  maxConcurrent: number;
  defaultTimeoutMs: number;
  allowExternalCliSubagents: boolean;
  defaultReadonly: boolean;
  maxDirectSteps: number;
}

export interface SubagentSpawnInput {
  role?: string;
  task: string;
  providerId?: string;
  model?: string;
  cwd?: string;
  parentProviderId?: string;
  parentSessionId?: string;
  readonly?: boolean;
  timeoutMs?: number;
}
