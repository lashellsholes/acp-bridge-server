import { z } from 'zod';

export const EnvMapSchema = z.record(z.string(), z.string()).default({});

export const StdioProviderSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/, 'ID 仅支持字母、数字、点、下划线、连字符'),
  kind: z.literal('stdio'),
  name: z.string().min(1).max(120),
  command: z.string().min(1).max(512),
  args: z.array(z.string()).default([]),
  env: EnvMapSchema,
  defaultCwd: z.string().default(''),
  enabled: z.boolean().default(true),
  notes: z.string().optional().default(''),
});

export const DirectApiProviderSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/, 'ID 仅支持字母、数字、点、下划线、连字符'),
  kind: z.literal('direct-api'),
  name: z.string().min(1).max(120),
  apiFormat: z.enum(['openai-compatible', 'anthropic', 'gemini']).default('openai-compatible'),
  baseUrl: z.string().url('请输入有效的 API Base URL'),
  apiKey: z.string().default(''),
  apiKeyEnv: z.string().default(''),
  models: z.array(z.string().min(1)).default([]),
  defaultModel: z.string().min(1),
  systemPrompt: z.string().default('You are a concise, pragmatic software engineering assistant.'),
  toolsMode: z.enum(['chat-only', 'coding-agent']).default('coding-agent'),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(128).max(200000).optional(),
  contextWindow: z.number().int().min(1024).max(10_000_000).optional(),
  defaultCwd: z.string().default(''),
  enabled: z.boolean().default(true),
  notes: z.string().optional().default(''),
});

export const ProviderSchema = z.discriminatedUnion('kind', [
  StdioProviderSchema,
  DirectApiProviderSchema,
]);

export const McpPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(['stdio', 'http']).default('stdio'),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: EnvMapSchema.optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const PermissionPolicySchema = z.enum(['ask', 'allow-readonly', 'allow-all']);

export const AppConfigSchema = z.object({
  version: z.literal(1).default(1),
  allowedCwds: z.array(z.string()).default([]),
  favoriteCwds: z.array(z.string()).default([]),
  defaultProviderId: z.string().default(''),
  permissionPolicy: PermissionPolicySchema.default('ask'),
  mcpPresets: z.array(McpPresetSchema).default([]),
  providers: z.array(ProviderSchema).default([]),
});

export type StdioProvider = z.infer<typeof StdioProviderSchema>;
export type DirectApiProvider = z.infer<typeof DirectApiProviderSchema>;
export type ProviderConfig = z.infer<typeof ProviderSchema>;
export type McpPreset = z.infer<typeof McpPresetSchema>;
export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>;
export type AppConfig = z.infer<typeof AppConfigSchema>;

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

export interface MaskedDirectApiProvider extends Omit<DirectApiProvider, 'apiKey'> {
  apiKeyMasked: string;
  hasApiKey: boolean;
  hasApiKeyEnv: boolean;
}

export type PublicProvider = (StdioProvider | MaskedDirectApiProvider) & {
  status: ProviderStatusInfo;
};

export interface DiagEvent {
  stream: 'stderr' | 'lifecycle';
  text: string;
  ts: number;
}

export interface AcpEventEnvelope {
  seq: number;
  event: 'acp' | 'diag';
  data: unknown;
}

export interface PresetTemplate {
  id: string;
  kind: 'stdio' | 'direct-api';
  name: string;
  description: string;
  config: Partial<StdioProvider> | Partial<DirectApiProvider>;
}
