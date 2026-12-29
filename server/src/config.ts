import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { badRequest } from './errors.js';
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

export const PROVIDER_ALIASES: Record<string, readonly string[]> = {
  codex: ['codex', 'codex-acp'],
  'codex-acp': ['codex-acp', 'codex'],
  gemini: ['gemini', 'gemini-cli'],
  'gemini-cli': ['gemini-cli', 'gemini'],
  claude: ['claude', 'claude-code'],
  'claude-code': ['claude-code', 'claude'],
  agy: ['agy', 'antigravity'],
  antigravity: ['antigravity', 'agy'],
  cursor: ['cursor', 'cursor-agent'],
  'cursor-agent': ['cursor-agent', 'cursor'],
};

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

const BINARY_CACHE_TTL_MS = 30_000;
let augmentedPathCache: { basePath: string; disableAugmented: boolean; value: string; at: number } | null = null;
const binaryResolveCache = new Map<string, { value: string | null; at: number }>();

export function invalidateBinaryCache(): void {
  augmentedPathCache = null;
  binaryResolveCache.clear();
}

export function getAugmentedPath(basePath = process.env.PATH || ''): string {
  const disableAugmented = process.env.ACP_DISABLE_AUGMENTED_PATH === '1';
  const now = Date.now();
  if (
    augmentedPathCache &&
    augmentedPathCache.basePath === basePath &&
    augmentedPathCache.disableAugmented === disableAugmented &&
    now - augmentedPathCache.at < BINARY_CACHE_TTL_MS
  ) {
    return augmentedPathCache.value;
  }
  if (disableAugmented) {
    augmentedPathCache = { basePath, disableAugmented, value: basePath, at: now };
    return basePath;
  }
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
  const value = parts.join(path.delimiter);
  augmentedPathCache = { basePath, disableAugmented, value, at: now };
  return value;
}

export function resolveBinary(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const disableAugmented = process.env.ACP_DISABLE_AUGMENTED_PATH === '1';
  const now = Date.now();
  const cacheKey = `${disableAugmented ? '1' : '0'}\0${process.env.PATH || ''}\0${trimmed}`;
  const cached = binaryResolveCache.get(cacheKey);
  if (cached && now - cached.at < BINARY_CACHE_TTL_MS) {
    return cached.value;
  }

  let resolved: string | null = null;
  if (trimmed.includes('/') || trimmed.startsWith('~')) {
    const expanded = trimmed.startsWith('~') ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
    try {
      const st = fs.statSync(expanded);
      if (st.isFile()) {
        fs.accessSync(expanded, fs.constants.X_OK);
        resolved = expanded;
      }
    } catch {
      resolved = null;
    }
  } else {
    for (const dir of getAugmentedPath().split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, trimmed);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        fs.accessSync(candidate, fs.constants.X_OK);
        resolved = candidate;
        break;
      } catch {
        // continue searching PATH
      }
    }
  }

  if (binaryResolveCache.size >= 256) {
    binaryResolveCache.clear();
  }
  binaryResolveCache.set(cacheKey, { value: resolved, at: now });
  return resolved;
}

export function maskSecret(secret: string): string {
  const s = (secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

export const SENSITIVE_ENV_KEY_RE = /(?:KEY|TOKEN|SECRET|PASS|AUTH)/i;

const ALLOWED_API_KEY_ENV_RE = /^[A-Z][A-Z0-9_]*_(API_KEY|KEY|TOKEN)$/;
const BLOCKED_API_KEY_ENV_PREFIX_RE = /^ACP_(?:BRIDGE|CONFIG|TOKEN|PLUGINS|SPILLS|SESSION|ALLOWED|DEV|ALLOW)_/;
const STRIPPED_ACP_ENV_RE =
  /^(?:ACP_(?:BRIDGE|CONFIG|TOKEN|PLUGINS|SPILLS|SESSION|ALLOWED|DEV|ALLOW)_.*|ACP_BRIDGE_TOKEN)$/i;
const STRIPPED_API_KEY_ENV_RE =
  /(?:^|_)(?:API_KEY|APIKEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|PRIVATE_KEY|ACCESS_KEY|ACCESS_KEY_ID|SECRET_KEY|SESSION_TOKEN|AUTH_TOKEN|BEARER|COOKIE)$/i;

export function isAllowedApiKeyEnvName(envName: string): boolean {
  const trimmed = (envName || '').trim();
  if (!trimmed) return false;
  if (trimmed === 'ACP_BRIDGE_TOKEN' || BLOCKED_API_KEY_ENV_PREFIX_RE.test(trimmed)) return false;
  return ALLOWED_API_KEY_ENV_RE.test(trimmed);
}

export function sanitizeChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
  opts?: { stripApiKeys?: boolean },
): NodeJS.ProcessEnv {
  const stripApiKeys = opts?.stripApiKeys ?? true;
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (STRIPPED_ACP_ENV_RE.test(k)) continue;
    if (stripApiKeys && STRIPPED_API_KEY_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  clean.PATH = getAugmentedPath(clean.PATH || baseEnv.PATH || '');
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      clean[k] = v;
    }
  }
  return clean;
}

function parseIpv4Bytes(ip: string): [number, number, number, number] | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isBlockedIpv4Bytes(a: number, b: number, c: number, d: number): boolean {
  // 169.254.0.0/16 (AWS/GCP/Azure/OpenStack metadata + RFC 3927 link-local)
  if (a === 169 && b === 254) return true;
  // 100.100.100.200/32 (Alibaba Cloud ECS metadata)
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

function parseIpv6Bytes(rawIp: string): Uint8Array | null {
  const ip = rawIp.split('%')[0].toLowerCase();
  if (isIP(ip) !== 6) return null;

  let normalized = ip;
  // Convert trailing embedded IPv4 dotted-quad (e.g. ::ffff:169.254.169.254 or 0:0:0:0:0:0:169.254.169.254)
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Bytes(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = normalized.split(':');
  }
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const val = Number.parseInt(groups[i], 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    bytes[i * 2] = (val >> 8) & 0xff;
    bytes[i * 2 + 1] = val & 0xff;
  }
  return bytes;
}

function isBlockedIpv6Bytes(bytes: Uint8Array): boolean {
  // fe80::/10 link-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true;

  // fd00:ec2::254/128 (AWS EC2 IPv6 IMDS)
  if (
    bytes[0] === 0xfd &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x0e &&
    bytes[3] === 0xc2 &&
    bytes[4] === 0 &&
    bytes[5] === 0 &&
    bytes[6] === 0 &&
    bytes[7] === 0 &&
    bytes[8] === 0 &&
    bytes[9] === 0 &&
    bytes[10] === 0 &&
    bytes[11] === 0 &&
    bytes[12] === 0 &&
    bytes[13] === 0 &&
    bytes[14] === 0x02 &&
    bytes[15] === 0x54
  ) {
    return true;
  }

  // 6to4 prefix 2002::/16 carries IPv4 in bytes[2..5]
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    if (isBlockedIpv4Bytes(bytes[2], bytes[3], bytes[4], bytes[5])) return true;
  }

  // IPv4-embedded prefixes carrying IPv4 in trailing bytes[12..15]:
  // 1) IPv4-compatible ::/96 (e.g. ::a9fe:a9fe, 0:0:0:0:0:0:169.254.169.254, ::6464:64c8)
  const isAllZeroFirst8 =
    bytes[0] === 0 &&
    bytes[1] === 0 &&
    bytes[2] === 0 &&
    bytes[3] === 0 &&
    bytes[4] === 0 &&
    bytes[5] === 0 &&
    bytes[6] === 0 &&
    bytes[7] === 0;
  const isIpv4Compatible =
    isAllZeroFirst8 && bytes[8] === 0 && bytes[9] === 0 && bytes[10] === 0 && bytes[11] === 0;
  // 2) IPv4-mapped ::ffff:0:0/96 (e.g. ::ffff:169.254.169.254, ::ffff:a9fe:a9fe)
  const isIpv4Mapped =
    isAllZeroFirst8 && bytes[8] === 0 && bytes[9] === 0 && bytes[10] === 0xff && bytes[11] === 0xff;
  // 3) SIIT IPv4-translated ::ffff:0:0:0/96 (e.g. ::ffff:0:a9fe:a9fe)
  const isIpv4Translated =
    isAllZeroFirst8 && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0;
  // 4) NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48
  const isNat64 =
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    ((bytes[4] === 0 &&
      bytes[5] === 0 &&
      bytes[6] === 0 &&
      bytes[7] === 0 &&
      bytes[8] === 0 &&
      bytes[9] === 0 &&
      bytes[10] === 0 &&
      bytes[11] === 0) ||
      (bytes[4] === 0 && bytes[5] === 0x01));

  if (isIpv4Compatible || isIpv4Mapped || isIpv4Translated || isNat64) {
    if (isBlockedIpv4Bytes(bytes[12], bytes[13], bytes[14], bytes[15])) {
      return true;
    }
  }

  return false;
}

export function isBlockedOutboundIp(rawIp: string): boolean {
  const clean = (rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const v4 = parseIpv4Bytes(clean);
  if (v4) return isBlockedIpv4Bytes(v4[0], v4[1], v4[2], v4[3]);
  const v6 = parseIpv6Bytes(clean);
  if (v6) return isBlockedIpv6Bytes(v6);
  return false;
}

export function validateOutboundBaseUrl(rawUrl: string): URL {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    throw badRequest('请先填写有效的 API Base URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest(`无效的 API Base URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest(`不支持的 URL 协议 "${parsed.protocol}"，仅允许 http: 或 https:`);
  }
  if (parsed.username || parsed.password) {
    throw badRequest('API Base URL 不允许包含内嵌用户名或密码');
  }
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) {
    throw badRequest('API Base URL 缺少主机名');
  }
  const blockedHosts = new Set([
    'metadata.google.internal',
    'metadata.goog',
    'metadata',
    'instance-data',
    'fd00:ec2::254',
  ]);
  if (
    blockedHosts.has(host) ||
    host.endsWith('.metadata.google.internal') ||
    host.endsWith('.metadata.goog') ||
    host.endsWith('.localhost') ||
    isBlockedOutboundIp(host)
  ) {
    throw badRequest(`出于安全原因，禁止访问云元数据、链路本地或 *.localhost 地址: ${host}`);
  }
  return parsed;
}

export interface SafeOutboundFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/**
 * Single-lookup IP-pinned outbound HTTP(S) client (R9 F-22).
 * Resolves DNS and checks every returned IP strictly ONCE inside the custom `lookup`
 * callback so TCP/TLS connects exclusively to the validated IP (eliminating DNS
 * rebinding TOCTOU). Never auto-follows redirects (manual 3xx handling).
 */
export async function safeOutboundFetch(
  urlInput: string | URL,
  init: SafeOutboundFetchInit = {},
): Promise<Response> {
  const parsed = validateOutboundBaseUrl(String(urlInput));
  if (init.signal?.aborted) {
    throw init.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }

  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const method = (init.method || 'GET').toUpperCase();
  const isHttps = parsed.protocol === 'https:';
  const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
  const reqPath = `${parsed.pathname || '/'}${parsed.search || ''}`;

  const reqHeaders: Record<string, string> = {};
  if (init.headers) {
    for (const [k, v] of Object.entries(init.headers)) {
      if (v !== undefined) reqHeaders[k] = v;
    }
  }

  const pinnedLookup: http.RequestOptions['lookup'] = (hostname, optionsOrCb, maybeCb) => {
    const opts = typeof optionsOrCb === 'function' ? {} : (optionsOrCb ?? {});
    const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (
      err: NodeJS.ErrnoException | null,
      address?: string | dns.LookupAddress[],
      family?: number,
    ) => void;
    const cleanHost = hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '')
      .split('%')[0];

    const deliver = (records: dns.LookupAddress[]) => {
      if (opts.all) {
        cb(null, records);
      } else {
        cb(null, records[0].address, records[0].family);
      }
    };

    const literalFamily = isIP(cleanHost);
    if (literalFamily !== 0) {
      if (isBlockedOutboundIp(cleanHost)) {
        cb(
          badRequest(
            `出于安全原因，禁止访问云元数据、链路本地或 *.localhost 地址: ${cleanHost}`,
          ) as NodeJS.ErrnoException,
        );
        return;
      }
      deliver([{ address: cleanHost, family: literalFamily }]);
      return;
    }

    dns.promises
      .lookup(cleanHost, { all: true, verbatim: true })
      .then((records) => {
        if (init.signal?.aborted) return;
        if (!Array.isArray(records) || records.length === 0) {
          cb(badRequest(`域名 "${cleanHost}" 未解析到任何可用 IP 地址`) as NodeJS.ErrnoException);
          return;
        }
        const validated: dns.LookupAddress[] = [];
        for (const rec of records) {
          if (isBlockedOutboundIp(rec.address)) {
            cb(
              badRequest(
                `出于安全原因，域名 "${cleanHost}" 解析到禁止访问的云元数据或链路本地地址 (${rec.address})`,
              ) as NodeJS.ErrnoException,
            );
            return;
          }
          validated.push({
            address: rec.address,
            family: rec.family || isIP(rec.address) || 4,
          });
        }
        deliver(validated);
      })
      .catch((err) => {
        if (init.signal?.aborted) return;
        cb(err as NodeJS.ErrnoException);
      });
  };

  const bodyBuf = init.body !== undefined ? Buffer.from(init.body, 'utf8') : undefined;

  return await new Promise<Response>((resolve, reject) => {
    const reqOptions: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: rawHost,
      port,
      path: reqPath,
      method,
      headers: reqHeaders,
      agent: false,
      lookup: pinnedLookup,
      signal: init.signal,
      ...(isHttps && isIP(rawHost) === 0 ? { servername: rawHost } : {}),
    };

    const req = (isHttps ? https.request : http.request)(reqOptions, (res) => {
      try {
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else if (v !== undefined) {
            headers.set(k, v);
          }
        }
        const status = res.statusCode ?? 500;
        const isNullBody =
          status === 101 || status === 204 || status === 205 || status === 304 || method === 'HEAD';
        if (isNullBody) {
          res.resume();
          resolve(new Response(null, { status, statusText: res.statusMessage || '', headers }));
          return;
        }
        const webBody = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
        resolve(new Response(webBody, { status, statusText: res.statusMessage || '', headers }));
      } catch (err) {
        res.destroy();
        reject(err);
      }
    });

    req.on('error', reject);
    if (bodyBuf !== undefined) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

export function maskProvider(p: ProviderConfig): ProviderConfig | MaskedDirectApiProvider {
  if (p.kind === 'stdio') {
    const maskedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.env || {})) {
      maskedEnv[k] = SENSITIVE_ENV_KEY_RE.test(k) ? maskSecret(v) : v;
    }
    return { ...p, env: maskedEnv };
  }
  const { apiKey, ...rest } = p;
  const envName = (p.apiKeyEnv || '').trim();
  const envVal = envName && isAllowedApiKeyEnvName(envName) ? (process.env[envName] || '') : '';
  return {
    ...rest,
    apiKeyMasked: maskSecret(apiKey),
    hasApiKey: Boolean(apiKey && apiKey.trim()),
    hasApiKeyEnv: Boolean(p.apiKeyEnv && envVal.trim()),
  };
}

export function resolveDirectApiKey(p: DirectApiProvider): string {
  if (p.apiKey && p.apiKey.trim()) return p.apiKey.trim();
  const envName = (p.apiKeyEnv || '').trim();
  if (envName && isAllowedApiKeyEnvName(envName) && process.env[envName]) {
    return String(process.env[envName]).trim();
  }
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
    allowedCwds: [baseCwd],
    favoriteCwds: [baseCwd],
    defaultProviderId: defaultId,
    permissionPolicy: 'ask',
    mcpPresets: [],
    providers: initialProviders,
  });
}

export function loadConfig(configPath = CONFIG_PATH): AppConfig {
  ensureDir(path.dirname(configPath));
  if (!fs.existsSync(configPath)) {
    const cfg = buildDefaultConfig();
    saveConfig(cfg, configPath);
    return cfg;
  }
  const raw = fs.readFileSync(configPath, 'utf8');
  return AppConfigSchema.parse(JSON.parse(raw));
}

export function saveConfig(cfg: AppConfig, configPath = CONFIG_PATH): AppConfig {
  const parsed = AppConfigSchema.parse(cfg);
  ensureDir(path.dirname(configPath));
  const tmpPath = `${configPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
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

function expandTildeStrict(rawPath: string): string {
  const trimmed = rawPath.trim();
  const home = os.homedir();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const rest = trimmed.slice(2);
    return home.endsWith(path.sep) ? `${home}${rest}` : `${home}${path.sep}${rest}`;
  }
  if (trimmed.startsWith('~')) {
    throw badRequest(`非法路径 "${rawPath}"：仅支持展开当前用户主目录 (~ 或 ~/...)`);
  }
  return trimmed;
}

function splitPathSegments(rel: string): string[] {
  const sepRe = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  return rel.split(sepRe).filter((s) => s.length > 0);
}

function joinRawPathWithoutCollapse(base: string, rel: string): string {
  return base.endsWith(path.sep) ? `${base}${rel}` : `${base}${path.sep}${rel}`;
}

export function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  if (targetPath === rootPath) return true;
  const prefix = rootPath.endsWith(path.sep) ? rootPath : rootPath + path.sep;
  return targetPath.startsWith(prefix);
}

/**
 * Resolve real canonical path using true POSIX left-to-right symlink expansion (never
 * lexically collapsing `..` before preceding symlinks are expanded), even when trailing
 * segments do not yet exist or pass through dangling symlinks.
 */
export function resolveRealPathWithMissingSuffix(rawPath: string): string {
  const expanded = expandTildeStrict(rawPath);
  const rawCandidate = path.isAbsolute(expanded)
    ? expanded
    : joinRawPathWithoutCollapse(process.cwd(), expanded);

  // Fast path: OS kernel exact POSIX semantics for existing paths
  try {
    return fs.realpathSync.native(rawCandidate);
  } catch (err: any) {
    if (err?.code === 'ELOOP') {
      throw badRequest(`路径存在符号链接循环: ${rawPath}`);
    }
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      throw err;
    }
  }

  const MAX_SYMLINK_DEPTH = 40;
  const parsed = path.parse(rawCandidate);
  let rootPrefix = parsed.root || path.sep;
  const queue = splitPathSegments(rawCandidate.slice(parsed.root.length));
  let resolvedParts: string[] = [];
  let missingDepth = 0;
  let symlinkExpansions = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolvedParts.length > 0) {
        resolvedParts.pop();
        if (missingDepth > 0) missingDepth -= 1;
      }
      continue;
    }

    if (missingDepth > 0) {
      resolvedParts.push(seg);
      missingDepth += 1;
      continue;
    }

    const nextPath = path.join(rootPrefix, ...resolvedParts, seg);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(nextPath);
    } catch (err: any) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        resolvedParts.push(seg);
        missingDepth = 1;
        continue;
      }
      if (err?.code === 'ELOOP') {
        throw badRequest(`路径存在符号链接循环: ${rawPath}`);
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      symlinkExpansions += 1;
      if (symlinkExpansions > MAX_SYMLINK_DEPTH) {
        throw badRequest(`符号链接解析层级超过限制: ${rawPath}`);
      }
      const target = fs.readlinkSync(nextPath);
      if (path.isAbsolute(target)) {
        const parsedTarget = path.parse(target);
        rootPrefix = parsedTarget.root || path.sep;
        resolvedParts = [];
        missingDepth = 0;
        const targetSegs = splitPathSegments(target.slice(parsedTarget.root.length));
        if (targetSegs.length > 0) {
          queue.unshift(...targetSegs);
        }
      } else {
        const targetSegs = splitPathSegments(target);
        if (targetSegs.length > 0) {
          queue.unshift(...targetSegs);
        }
      }
    } else {
      resolvedParts.push(seg);
    }
  }

  return resolvedParts.length > 0 ? path.join(rootPrefix, ...resolvedParts) : rootPrefix;
}

/**
 * Single authoritative tool target path resolver shared by permission-guard (Check)
 * and coding-tools (Use) to eliminate Check-vs-Use divergence on `~`, leading whitespace,
 * control characters, and symlinks.
 */
export function resolveToolTargetPath(sessionCwd: string, rawTarget: string): string {
  if (typeof rawTarget !== 'string') {
    throw badRequest('目标路径必须为字符串');
  }
  if (/[\x00-\x1f\x7f]/.test(rawTarget)) {
    throw badRequest('非法路径：目标路径包含控制字符或 NUL 字节');
  }
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    throw badRequest('目标路径不能为空');
  }
  const expanded = expandTildeStrict(trimmed);
  let candidate: string;
  if (path.isAbsolute(expanded)) {
    candidate = expanded;
  } else {
    const base =
      sessionCwd && sessionCwd.trim() ? expandTildeStrict(sessionCwd) : process.cwd();
    candidate = joinRawPathWithoutCollapse(base, expanded);
  }
  return resolveRealPathWithMissingSuffix(candidate);
}

export function validateAllowedCwd(targetCwd: string, allowedCwds: string[]): string {
  if (!targetCwd || !targetCwd.trim()) {
    throw badRequest('cwd 不能为空');
  }
  if (/[\x00-\x1f\x7f]/.test(targetCwd)) {
    throw badRequest('非法路径：cwd 包含控制字符或 NUL 字节');
  }
  const nonEmptyRoots = (allowedCwds || []).map((r) => (r || '').trim()).filter(Boolean);
  if (nonEmptyRoots.length === 0) {
    throw badRequest('工作区白名单 (allowedCwds) 为空，已默认拒绝访问。请在设置中添加至少一个允许的工作区目录');
  }
  const resolved = resolveRealPathWithMissingSuffix(targetCwd);

  const isAllowed = nonEmptyRoots.some((root) => {
    try {
      const realRoot = resolveRealPathWithMissingSuffix(root);
      return isPathWithinRoot(resolved, realRoot);
    } catch {
      return false;
    }
  });

  if (!isAllowed) {
    throw badRequest(`工作区目录 ${resolved} 不在允许白名单 (allowedCwds) 中，请在设置中添加后重试`);
  }
  return resolved;
}
