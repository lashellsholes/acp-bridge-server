import { AppSettings, PresetTemplate, ProbeResult, PublicProvider, SessionStateRecord } from './types';

const TOKEN_STORAGE_KEY = 'acp_bridge_token';

export function getSavedToken(): string {
  return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
}

export function saveToken(token: string): void {
  const clean = token.trim();
  if (clean) localStorage.setItem(TOKEN_STORAGE_KEY, clean);
  else localStorage.removeItem(TOKEN_STORAGE_KEY);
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
};
