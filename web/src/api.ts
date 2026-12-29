import {
  AppSettings,
  AuditLogEntry,
  CompactSessionResult,
  HandoffBuildResult,
  PluginPublicRecord,
  PluginsListResponse,
  PresetTemplate,
  ProbeResult,
  PublicProvider,
  SessionContextStats,
  SessionStateRecord,
  SubagentOrchestratorOptions,
  SubagentRunRecord,
  SubagentSpawnInput,
  SubagentTargetProvider,
} from './types';

const TOKEN_STORAGE_KEY = 'acp_bridge_token';
export const HISTORY_STORAGE_PREFIX = 'acp_history:';
export const HISTORY_INDEX_STORAGE_KEY = 'acp_history_index';
export const MAX_LOCAL_HISTORY_SESSIONS = 30;

export function collectLocalHistoryKeys(): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const addUnique = (k: string) => {
    if (!k.startsWith(HISTORY_STORAGE_PREFIX) || seen.has(k)) return;
    seen.add(k);
    ordered.push(k);
  };

  // Scan unindexed legacy keys first so oldest/untracked entries are evicted first
  const legacy: string[] = [];
  try {
    const len = localStorage.length;
    for (let i = 0; i < len; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(HISTORY_STORAGE_PREFIX)) {
        legacy.push(k);
      }
    }
  } catch {
    // ignore storage enumeration errors
  }

  let indexed: string[] = [];
  try {
    const raw = localStorage.getItem(HISTORY_INDEX_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        indexed = parsed.filter(
          (k): k is string => typeof k === 'string' && k.startsWith(HISTORY_STORAGE_PREFIX),
        );
      }
    }
  } catch {
    indexed = [];
  }

  const indexedSet = new Set(indexed);
  for (const k of legacy) {
    if (!indexedSet.has(k)) addUnique(k);
  }
  const legacySet = new Set(legacy);
  for (const k of indexed) {
    if (legacySet.size === 0 || legacySet.has(k)) {
      addUnique(k);
    }
  }
  return ordered;
}

export function writeLocalHistoryIndex(keys: string[]): void {
  try {
    if (keys.length === 0) {
      localStorage.removeItem(HISTORY_INDEX_STORAGE_KEY);
    } else {
      localStorage.setItem(HISTORY_INDEX_STORAGE_KEY, JSON.stringify(keys));
    }
  } catch {
    // ignore quota error when writing auxiliary index
  }
}

export function getSavedToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function saveToken(token: string): void {
  const clean = token.trim();
  if (!clean) {
    try {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // ignore
    }
    return;
  }
  try {
    localStorage.setItem(TOKEN_STORAGE_KEY, clean);
    return;
  } catch {
    // QuotaExceededError: evict cached chat histories (oldest first) so auth token write never fails (F-21)
  }

  const remaining = collectLocalHistoryKeys();
  while (remaining.length > 0) {
    const victim = remaining.shift()!;
    try {
      localStorage.removeItem(victim);
    } catch {
      // ignore
    }
    try {
      localStorage.setItem(TOKEN_STORAGE_KEY, clean);
      writeLocalHistoryIndex(remaining);
      return;
    } catch {
      // continue evicting older history entries
    }
  }

  try {
    localStorage.removeItem(HISTORY_INDEX_STORAGE_KEY);
    localStorage.setItem(TOKEN_STORAGE_KEY, clean);
  } catch {
    // Storage completely unavailable; avoid throwing uncaught QuotaExceededError
  }
}

async function apiFetch<T>(path: string, init?: RequestInit, tokenOverride?: string): Promise<T> {
  const token = tokenOverride !== undefined ? tokenOverride : getSavedToken();
  const headers: Record<string, string> = {
    ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...((init?.headers as Record<string, string>) || {}),
  };
  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  health: () => apiFetch<{ ok: boolean; name: string; version: string; uptimeSec: number; port: number; host: string }>('/api/health', undefined, ''),
  verifyToken: (token: string) => apiFetch<{ ok: boolean }>('/api/auth/verify', undefined, token),
  getPresets: () => apiFetch<{ presets: PresetTemplate[] }>('/api/presets'),
  getProviders: () => apiFetch<{ providers: PublicProvider[]; defaultProviderId: string }>('/api/providers'),
  createProvider: (body: Record<string, any>) =>
    apiFetch<{ ok: boolean; provider: PublicProvider }>('/api/providers', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateProvider: (id: string, body: Record<string, any>) =>
    apiFetch<{ ok: boolean; provider: PublicProvider }>(`/api/providers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteProvider: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  startProvider: (id: string) =>
    apiFetch<{ ok: boolean; provider: PublicProvider }>(`/api/providers/${encodeURIComponent(id)}/start`, {
      method: 'POST',
    }),
  stopProvider: (id: string) =>
    apiFetch<{ ok: boolean; provider: PublicProvider }>(`/api/providers/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    }),
  probeProvider: (id: string) =>
    apiFetch<ProbeResult>(`/api/providers/${encodeURIComponent(id)}/probe`, { method: 'POST' }),
  fetchModels: (body: Record<string, any>) =>
    apiFetch<{ ok: boolean; models: string[] }>('/api/fetch-models', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getSettings: () =>
    apiFetch<{ settings: AppSettings; runtime?: { cliPath: string; nodePath: string } }>('/api/settings'),
  updateSettings: (body: Partial<AppSettings>) =>
    apiFetch<{ ok: boolean; settings: AppSettings }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getSessionStates: (providerId: string) =>
    apiFetch<{ states: Record<string, SessionStateRecord> }>(
      `/api/providers/${encodeURIComponent(providerId)}/sessions/states`,
    ),
  archiveSession: (
    providerId: string,
    sessionId: string,
    meta?: { title?: string; cwd?: string; updatedAt?: string },
  ) =>
    apiFetch<{ ok: boolean; state: SessionStateRecord; states: Record<string, SessionStateRecord> }>(
      `/api/providers/${encodeURIComponent(providerId)}/sessions/${encodeURIComponent(sessionId)}/archive`,
      { method: 'POST', body: JSON.stringify(meta || {}) },
    ),
  unarchiveSession: (providerId: string, sessionId: string) =>
    apiFetch<{ ok: boolean; state: SessionStateRecord; states: Record<string, SessionStateRecord> }>(
      `/api/providers/${encodeURIComponent(providerId)}/sessions/${encodeURIComponent(sessionId)}/unarchive`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  trashSession: (
    providerId: string,
    sessionId: string,
    meta?: { title?: string; cwd?: string; updatedAt?: string },
  ) =>
    apiFetch<{ ok: boolean; state: SessionStateRecord; states: Record<string, SessionStateRecord> }>(
      `/api/providers/${encodeURIComponent(providerId)}/sessions/${encodeURIComponent(sessionId)}/trash`,
      { method: 'POST', body: JSON.stringify(meta || {}) },
    ),
  restoreSession: (providerId: string, sessionId: string) =>
    apiFetch<{ ok: boolean; state: SessionStateRecord; states: Record<string, SessionStateRecord> }>(
      `/api/providers/${encodeURIComponent(providerId)}/sessions/${encodeURIComponent(sessionId)}/restore`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  purgeSession: (providerId: string, sessionId: string) =>
    apiFetch<{ ok: boolean; state: SessionStateRecord; states: Record<string, SessionStateRecord> }>(
      `/api/providers/${encodeURIComponent(providerId)}/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
    ),
  emptyTrash: (providerId: string) =>
    apiFetch<{ ok: boolean; purgedCount: number; states: Record<string, SessionStateRecord> }>(
      `/api/providers/${encodeURIComponent(providerId)}/sessions/empty-trash`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  getPlugins: () => apiFetch<PluginsListResponse>('/api/plugins'),
  scanPlugins: () =>
    apiFetch<{ ok: boolean; plugins: PluginPublicRecord[] }>('/api/plugins/scan', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  createStarterPlugin: (id: string, displayName?: string) =>
    apiFetch<{ ok: boolean; plugin: PluginPublicRecord; plugins: PluginPublicRecord[] }>(
      '/api/plugins/create-starter',
      { method: 'POST', body: JSON.stringify({ id, displayName }) },
    ),
  installLocalPlugin: (filePath: string) =>
    apiFetch<{ ok: boolean; plugin: PluginPublicRecord; plugins: PluginPublicRecord[] }>(
      '/api/plugins/install-local',
      { method: 'POST', body: JSON.stringify({ filePath }) },
    ),
  enablePlugin: (id: string) =>
    apiFetch<{ ok: boolean; plugin: PluginPublicRecord; plugins: PluginPublicRecord[] }>(
      `/api/plugins/${encodeURIComponent(id)}/enable`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  disablePlugin: (id: string) =>
    apiFetch<{ ok: boolean; plugin: PluginPublicRecord; plugins: PluginPublicRecord[] }>(
      `/api/plugins/${encodeURIComponent(id)}/disable`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  updatePluginConfig: (id: string, config: Record<string, unknown>) =>
    apiFetch<{ ok: boolean; plugin: PluginPublicRecord; plugins: PluginPublicRecord[] }>(
      `/api/plugins/${encodeURIComponent(id)}/config`,
      { method: 'PUT', body: JSON.stringify({ config }) },
    ),
  reloadPlugin: (id: string) =>
    apiFetch<{ ok: boolean; plugin: PluginPublicRecord; plugins: PluginPublicRecord[] }>(
      `/api/plugins/${encodeURIComponent(id)}/reload`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  deletePlugin: (id: string, deleteFile = false) =>
    apiFetch<{ ok: boolean; plugins: PluginPublicRecord[] }>(
      `/api/plugins/${encodeURIComponent(id)}?deleteFile=${deleteFile ? 'true' : 'false'}`,
      { method: 'DELETE' },
    ),
  getAuditLogs: (limit = 60) =>
    apiFetch<{ active: boolean; entries: AuditLogEntry[] }>(`/api/plugins/audit-logs?limit=${limit}`),
  clearAuditLogs: () =>
    apiFetch<{ ok: boolean; active: boolean; entries: AuditLogEntry[] }>('/api/plugins/audit-logs/clear', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getContextStats: (providerId: string, sessionId: string) =>
    apiFetch<{ ok: boolean; stats: SessionContextStats }>(
      `/api/context/stats?providerId=${encodeURIComponent(providerId)}&sessionId=${encodeURIComponent(sessionId)}`,
    ),
  compactContext: (body: { providerId: string; sessionId: string; focus?: string }) =>
    apiFetch<{ ok: boolean; result: CompactSessionResult; stats: SessionContextStats }>(
      '/api/context/compact',
      { method: 'POST', body: JSON.stringify(body) },
    ),
  buildHandoff: (body: {
    sourceProviderId: string;
    sourceSessionId?: string;
    targetProviderId?: string;
    cwd?: string;
    goal?: string;
    turns?: Array<{ role: 'user' | 'assistant' | 'system'; text: string }>;
  }) =>
    apiFetch<{ ok: boolean; handoff: HandoffBuildResult }>('/api/context/handoff', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listSubagents: (limit = 50, view?: 'full' | 'summary') =>
    apiFetch<{
      ok: boolean;
      runs: SubagentRunRecord[];
      options: SubagentOrchestratorOptions;
      targets: SubagentTargetProvider[];
    }>(`/api/subagents?limit=${limit}${view ? `&view=${encodeURIComponent(view)}` : ''}`),
  getSubagents: (limit = 50) =>
    apiFetch<{
      ok: boolean;
      runs: SubagentRunRecord[];
      options: SubagentOrchestratorOptions;
      targets: SubagentTargetProvider[];
    }>(`/api/subagents?limit=${limit}`),
  getSubagent: (runId: string) =>
    apiFetch<{ ok: boolean; run: SubagentRunRecord }>(
      `/api/subagents/${encodeURIComponent(runId)}`,
    ),
  spawnSubagents: (tasks: SubagentSpawnInput[]) =>
    apiFetch<{ ok: boolean; runs: SubagentRunRecord[] }>('/api/subagents/spawn', {
      method: 'POST',
      body: JSON.stringify({ tasks }),
    }),
  cancelSubagent: (runId: string) =>
    apiFetch<{ ok: boolean; run: SubagentRunRecord }>(
      `/api/subagents/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  respondSubagentPermission: (
    runId: string,
    requestId: string,
    decision: 'allow' | 'reject' | 'cancel',
    optionId?: string,
  ) =>
    apiFetch<{ ok: boolean; run: SubagentRunRecord }>(
      `/api/subagents/${encodeURIComponent(runId)}/permission`,
      {
        method: 'POST',
        body: JSON.stringify({
          requestId,
          decision,
          ...(optionId ? { optionId } : {}),
        }),
      },
    ),
  deleteSubagent: (runId: string) =>
    apiFetch<{ ok: boolean; runs: SubagentRunRecord[] }>(
      `/api/subagents/${encodeURIComponent(runId)}?view=summary`,
      { method: 'DELETE' },
    ),
  clearFinishedSubagents: () =>
    apiFetch<{ ok: boolean; cleared: number; runs: SubagentRunRecord[] }>(
      '/api/subagents/clear?view=summary',
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    ),
};
