import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AppConfig,
  AppConfigSchema,
  DirectApiProvider,
  MaskedDirectApiProvider,
  PresetTemplate,
  ProviderConfig,
} from './types.js';

export const CONFIG_DIR =
  process.env.ACP_CONFIG_DIR || path.join(os.homedir(), '.config', 'acp-bridge-server');
export const CONFIG_PATH =
  process.env.ACP_CONFIG_PATH || path.join(CONFIG_DIR, 'config.json');
export const TOKEN_PATH =
  process.env.ACP_TOKEN_PATH || path.join(CONFIG_DIR, 'token');
export const PLUGINS_DIR =
  process.env.ACP_PLUGINS_DIR || path.join(CONFIG_DIR, 'plugins');
export const PLUGINS_CONFIG_PATH =
  process.env.ACP_PLUGINS_CONFIG_PATH || path.join(CONFIG_DIR, 'plugins.json');
export const SPILLS_DIR =
  process.env.ACP_SPILLS_DIR || path.join(CONFIG_DIR, 'spills');

export const BUILTIN_PRESETS: PresetTemplate[] = [
  {
    id: 'agy',
    kind: 'stdio',
    name: 'Antigravity CLI (agy)',
    description: 'Google Antigravity CLI 官方 ACP 服务（复用 ~/.gemini/antigravity-cli 登录态）',
    config: {
      id: 'agy',
      kind: 'stdio',
      name: 'Antigravity CLI (agy)',
      command: 'agy',
      args: ['acp'],
      env: {},
      enabled: true,
    },
  },
  {
    id: 'gemini',
    kind: 'stdio',
    name: 'Gemini CLI',
    description: 'Google Gemini CLI（复用 ~/.gemini 登录态；旧版可把 --acp 改为 --experimental-acp）',
    config: {
      id: 'gemini',
      kind: 'stdio',
      name: 'Gemini CLI',
      command: 'gemini',
      args: ['--acp'],
      env: {},
      enabled: true,
    },
  },
  {
    id: 'devin',
    kind: 'stdio',
    name: 'Devin',
    description: 'Devin CLI ACP 服务（复用 devin auth login 登录态）',
    config: {
      id: 'devin',
      kind: 'stdio',
      name: 'Devin',
      command: 'devin',
      args: ['acp'],
      env: {},
      enabled: true,
    },
  },
  {
    id: 'codex',
    kind: 'stdio',
    name: 'Codex (codex-acp)',
    description: 'Codex 官方 ACP 适配器（npm i -g @agentclientprotocol/codex-acp，复用 ~/.codex 登录态）',
    config: {
      id: 'codex',
      kind: 'stdio',
      name: 'Codex',
      command: 'codex-acp',
      args: [],
      env: {},
      enabled: true,
    },
  },
  {
    id: 'cursor',
    kind: 'stdio',
    name: 'Cursor Agent',
    description: 'Cursor CLI ACP 模式（通常位于 ~/.local/bin/agent，复用 Cursor 登录态）',
    config: {
      id: 'cursor',
      kind: 'stdio',
      name: 'Cursor Agent',
      command: 'agent',
      args: ['acp'],
      env: {},
      enabled: true,
    },
  },
  {
    id: 'dsh',
    kind: 'stdio',
    name: 'DeepSeek Harness (dsh)',
    description: 'DeepSeek Harness 官方 ACP v1 Profile（支持会话恢复、模型与推理强度切换）',
    config: {
      id: 'dsh',
      kind: 'stdio',
      name: 'DeepSeek Harness (dsh)',
      command: 'dsh',
      args: ['--profile', 'acp'],
      env: {},
      enabled: true,
    },
  },
  {
    id: 'opencode',
    kind: 'stdio',
    name: 'OpenCode',
    description: 'OpenCode 原生 stdio ACP Server',
    config: {
      id: 'opencode',
      kind: 'stdio',
      name: 'OpenCode',
      command: 'opencode',
      args: ['acp'],
      env: {},
      enabled: true,
    },
  },
  {
    id: 'claude-code',
    kind: 'stdio',
    name: 'Claude Code',
    description: 'Claude Code ACP 适配器（claude-agent-acp）',
    config: {
      id: 'claude-code',
      kind: 'stdio',
      name: 'Claude Code',
      command: 'claude-agent-acp',
      args: [],
      env: {},
      enabled: true,
    },
  },
  {
    id: 'direct-openai',
    kind: 'direct-api',
    name: 'OpenAI 兼容直连接口（内置服务端）',
    description: '直接调用 DeepSeek / OpenAI / OpenRouter / NewAPI / Ollama / vLLM 等 OpenAI 兼容接口',
    config: {
      id: 'deepseek-api',
      kind: 'direct-api',
      name: 'DeepSeek 直连接口',
      apiFormat: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      models: ['deepseek-chat', 'deepseek-reasoner'],
      defaultModel: 'deepseek-reasoner',
      systemPrompt: '你是一个严谨、高效的软件工程助手，请使用中文回复。',
      toolsMode: 'coding-agent',
      enabled: true,
    },
  },
  {
    id: 'direct-anthropic',
    kind: 'direct-api',
    name: 'Anthropic 直连接口（内置服务端）',
    description: '直连 Anthropic 消息接口（支持思考过程流式展示）',
    config: {
      id: 'anthropic-api',
      kind: 'direct-api',
      name: 'Anthropic 直连接口',
      apiFormat: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: '',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      models: ['claude-sonnet-4-20250514', 'claude-opus-4-20250514'],
      defaultModel: 'claude-sonnet-4-20250514',
      systemPrompt: '你是一个严谨、高效的软件工程助手，请使用中文回复。',
      toolsMode: 'coding-agent',
      enabled: true,
    },
  },
  {
    id: 'direct-gemini',
    kind: 'direct-api',
    name: 'Gemini 直连接口（内置服务端）',
    description: '直连 Google Gemini 原生接口（复用 GEMINI_API_KEY）',
    config: {
      id: 'gemini-api',
      kind: 'direct-api',
      name: 'Gemini 直连接口',
      apiFormat: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: '',
      apiKeyEnv: 'GEMINI_API_KEY',
      models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
      defaultModel: 'gemini-2.5-pro',
      systemPrompt: '你是一个严谨、高效的软件工程助手，请使用中文回复。',
      toolsMode: 'coding-agent',
      enabled: true,
    },
  },
];

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function getAugmentedPath(basePath = process.env.PATH || ''): string {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'antigravity-cli', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.local', 'share', 'pnpm'),
    '/usr/local/bin',
  ];
  const parts: string[] = [];
  const seen = new Set<string>();
  const addDir = (rawDir: string) => {
    const dir = rawDir.startsWith('~') ? path.join(home, rawDir.slice(1)) : rawDir;
    if (dir && !seen.has(dir)) {
      parts.push(dir);
      seen.add(dir);
    }
  };
  for (const raw of basePath.split(path.delimiter).filter(Boolean)) {
    addDir(raw);
  }
  for (const dir of candidates) {
    if (!seen.has(dir)) {
      try {
        if (fs.statSync(dir).isDirectory()) {
          addDir(dir);
        }
      } catch {
        // ignore missing dir
      }
    }
  }
  return parts.join(path.delimiter);
}

export function resolveBinary(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/') || trimmed.startsWith('~')) {
    const expanded = trimmed.startsWith('~') ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
    try {
      const st = fs.statSync(expanded);
      if (!st.isFile()) return null;
      fs.accessSync(expanded, fs.constants.X_OK);
      return expanded;
    } catch {
      return null;
    }
  }
  for (const dir of getAugmentedPath().split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, trimmed);
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue searching PATH
    }
  }
  return null;
}

export function maskSecret(secret: string): string {
  const s = (secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

export function maskProvider(p: ProviderConfig): ProviderConfig | MaskedDirectApiProvider {
  if (p.kind === 'stdio') return p;
  const { apiKey, ...rest } = p;
  const envVal = p.apiKeyEnv ? (process.env[p.apiKeyEnv] || '') : '';
  return {
    ...rest,
    apiKeyMasked: maskSecret(apiKey),
    hasApiKey: Boolean(apiKey && apiKey.trim()),
    hasApiKeyEnv: Boolean(p.apiKeyEnv && envVal.trim()),
  };
}

export function resolveDirectApiKey(p: DirectApiProvider): string {
  if (p.apiKey && p.apiKey.trim()) return p.apiKey.trim();
  if (p.apiKeyEnv && process.env[p.apiKeyEnv]) return String(process.env[p.apiKeyEnv]).trim();
  return '';
}

function defaultHomeProjects(): string {
  const proj = path.join(os.homedir(), 'Projects');
  try {
    if (fs.statSync(proj).isDirectory()) return proj;
  } catch {
    // ignore
  }
  return os.homedir();
}

export function buildDefaultConfig(): AppConfig {
  const baseCwd = defaultHomeProjects();
  const initialProviders: ProviderConfig[] = [
    {
      id: 'agy',
      kind: 'stdio',
      name: 'Antigravity CLI (agy)',
      command: 'agy',
      args: ['acp'],
      env: {},
      defaultCwd: baseCwd,
      enabled: true,
      notes: 'Google Antigravity CLI 官方 ACP 服务（复用 ~/.gemini/antigravity-cli 登录态）',
    },
    {
      id: 'gemini',
      kind: 'stdio',
      name: 'Gemini CLI',
      command: 'gemini',
      args: ['--acp'],
      env: {},
      defaultCwd: baseCwd,
      enabled: true,
      notes: '复用 VPS ~/.gemini 登录态',
    },
    {
      id: 'devin',
      kind: 'stdio',
      name: 'Devin',
      command: 'devin',
      args: ['acp'],
      env: {},
      defaultCwd: baseCwd,
      enabled: true,
      notes: '复用 devin auth login 登录态',
    },
    {
      id: 'codex',
      kind: 'stdio',
      name: 'Codex',
      command: 'codex-acp',
      args: [],
      env: {},
      defaultCwd: baseCwd,
      enabled: true,
      notes: '复用 ~/.codex 登录态',
    },
    {
      id: 'claude',
      kind: 'stdio',
      name: 'Claude Code',
      command: 'claude-agent-acp',
      args: [],
      env: {},
      defaultCwd: baseCwd,
      enabled: true,
      notes: '复用 Claude Code 登录态 (claude-agent-acp)',
    },
    {
      id: 'cursor',
      kind: 'stdio',
      name: 'Cursor Agent',
      command: 'agent',
      args: ['acp'],
      env: {},
      defaultCwd: baseCwd,
      enabled: true,
      notes: '复用 Cursor CLI 登录态',
    },
    {
      id: 'dsh',
      kind: 'stdio',
      name: 'DeepSeek Harness (dsh)',
      command: 'dsh',
      args: ['--profile', 'acp'],
      env: {},
      defaultCwd: baseCwd,
      enabled: true,
      notes: 'DeepSeek Harness 官方 ACP v1',
    },
    {
      id: 'opencode',
      kind: 'stdio',
      name: 'OpenCode',
      command: 'opencode',
      args: ['acp'],
      env: {},
      defaultCwd: baseCwd,
      enabled: true,
      notes: 'OpenCode stdio ACP',
    },
  ];

  // Auto-pick the first installed CLI as default provider if present
  let defaultId = 'dsh';
  for (const p of initialProviders) {
    if (p.kind === 'stdio' && resolveBinary(p.command)) {
      defaultId = p.id;
      break;
    }
  }

  return AppConfigSchema.parse({
    version: 1,
    allowedCwds: [os.homedir()],
    favoriteCwds: [baseCwd],
    defaultProviderId: defaultId,
    permissionPolicy: 'ask',
    mcpPresets: [],
    providers: initialProviders,
  });
}

export function loadConfig(): AppConfig {
  ensureDir(CONFIG_DIR);
  if (!fs.existsSync(CONFIG_PATH)) {
    const cfg = buildDefaultConfig();
    saveConfig(cfg);
    return cfg;
  }
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  return AppConfigSchema.parse(JSON.parse(raw));
}

export function saveConfig(cfg: AppConfig): AppConfig {
  const parsed = AppConfigSchema.parse(cfg);
  ensureDir(path.dirname(CONFIG_PATH));
  const tmpPath = `${CONFIG_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, CONFIG_PATH);
  return parsed;
}

export function loadOrCreateToken(): string {
  if (process.env.ACP_BRIDGE_TOKEN && process.env.ACP_BRIDGE_TOKEN.trim()) {
    return process.env.ACP_BRIDGE_TOKEN.trim();
  }
  ensureDir(CONFIG_DIR);
  if (fs.existsSync(TOKEN_PATH)) {
    const existing = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
    if (existing.length >= 16) return existing;
  }
  const token = 'acp_' + crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_PATH, token + '\n', { mode: 0o600 });
  return token;
}

export function validateAllowedCwd(targetCwd: string, allowedCwds: string[]): string {
  if (!targetCwd || !targetCwd.trim()) {
    throw new Error('cwd 不能为空');
  }
  const expanded = targetCwd.startsWith('~')
    ? path.join(os.homedir(), targetCwd.slice(1))
    : targetCwd;
  const resolved = fs.existsSync(expanded) ? fs.realpathSync(expanded) : path.resolve(expanded);

  if (!allowedCwds.length) return resolved;

  const isAllowed = allowedCwds.some((root) => {
    const expRoot = root.startsWith('~') ? path.join(os.homedir(), root.slice(1)) : root;
    const realRoot = fs.existsSync(expRoot) ? fs.realpathSync(expRoot) : path.resolve(expRoot);
    return resolved === realRoot || resolved.startsWith(realRoot + path.sep);
  });

  if (!isAllowed) {
    throw new Error(`工作区目录 ${resolved} 不在允许白名单 (allowedCwds) 中，请在设置中添加后重试`);
  }
  return resolved;
}
