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
