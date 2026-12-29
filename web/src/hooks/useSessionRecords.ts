import React, { useCallback, useMemo, useState } from 'react';
import type { InitializeResponse } from '@agentclientprotocol/sdk';
import { HttpAcpClient } from '../acp-client';
import {
  HISTORY_STORAGE_PREFIX,
  MAX_LOCAL_HISTORY_SESSIONS,
  api,
  collectLocalHistoryKeys,
  writeLocalHistoryIndex,
} from '../api';
import {
  ChatTurnItem,
  ConfigOptionItem,
  DiagEvent,
  PublicProvider,
  SessionStateRecord,
  SessionSummary,
} from '../types';

export function extractConfigOptions(res: any): ConfigOptionItem[] {
  if (!res || typeof res !== 'object') return [];
  if (Array.isArray(res.configOptions) && res.configOptions.length > 0) {
    return res.configOptions.map((o: any) => ({ ...o, source: 'configOption' as const }));
  }
  const out: ConfigOptionItem[] = [];
  if (res.models && Array.isArray(res.models.availableModels) && res.models.availableModels.length > 0) {
    out.push({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: String(res.models.currentModelId || res.models.availableModels[0].modelId || ''),
      options: res.models.availableModels.map((m: any) => ({
        value: String(m.modelId),
        name: String(m.name || m.modelId),
        description: m.description ?? null,
      })),
      source: 'legacyModel',
    });
  }
  if (res.modes && Array.isArray(res.modes.availableModes) && res.modes.availableModes.length > 0) {
    out.push({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: String(res.modes.currentModeId || res.modes.availableModes[0].id || ''),
      options: res.modes.availableModes.map((m: any) => ({
        value: String(m.id),
        name: String(m.name || m.id),
        description: m.description ?? null,
      })),
      source: 'legacyMode',
    });
  }
  return out;
}

export function historyStorageKey(providerId: string, sessionId: string): string {
  return `${HISTORY_STORAGE_PREFIX}${providerId}:${sessionId}`;
}

export function loadLocalHistory(providerId: string, sessionId: string): ChatTurnItem[] {
  try {
    const raw = localStorage.getItem(historyStorageKey(providerId, sessionId));
    return raw ? (JSON.parse(raw) as ChatTurnItem[]) : [];
  } catch {
    return [];
  }
}

export function removeLocalHistory(providerId: string, sessionId: string): void {
  const key = historyStorageKey(providerId, sessionId);
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
  const nextIndex = collectLocalHistoryKeys().filter((k) => k !== key);
  writeLocalHistoryIndex(nextIndex);
}

export function saveLocalHistory(providerId: string, sessionId: string, msgs: ChatTurnItem[]): void {
  const key = historyStorageKey(providerId, sessionId);
  let payload: string;
  try {
    payload = JSON.stringify(msgs.slice(-80));
  } catch {
    return;
  }

  // Enforce bounded LRU cache of at most MAX_LOCAL_HISTORY_SESSIONS sessions (F-21)
  const index = collectLocalHistoryKeys().filter((k) => k !== key);
  while (index.length >= MAX_LOCAL_HISTORY_SESSIONS) {
    const victim = index.shift()!;
    try {
      localStorage.removeItem(victim);
    } catch {
      // ignore
    }
  }

  const tryWrite = (): boolean => {
    try {
      localStorage.setItem(key, payload);
      return true;
    } catch {
      return false;
    }
  };

  if (tryWrite()) {
    writeLocalHistoryIndex([...index, key]);
    return;
  }

  // QuotaExceededError: evict oldest cached histories and retry
  while (index.length > 0) {
    const victim = index.shift()!;
    try {
      localStorage.removeItem(victim);
    } catch {
      // ignore
    }
    if (tryWrite()) {
      writeLocalHistoryIndex([...index, key]);
      return;
    }
  }
  writeLocalHistoryIndex(index);
}

function configCacheKey(providerId: string): string {
  return `acp_config_cache:${providerId}`;
}

export function loadCachedConfigOptions(providerId: string, prov?: PublicProvider): ConfigOptionItem[] {
  try {
    const raw = localStorage.getItem(configCacheKey(providerId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed as ConfigOptionItem[];
    }
  } catch {
    // ignore
  }
  if (prov?.kind === 'direct-api') {
    const models = prov.models?.length ? prov.models : [prov.defaultModel].filter(Boolean);
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: prov.defaultModel || models[0] || '',
        options: models.map((m) => ({ value: m, name: m })),
        source: 'configOption',
      },
      {
        id: 'tools_mode',
        name: 'Tools Mode',
        category: 'mode',
        type: 'select',
        currentValue: prov.toolsMode || 'coding-agent',
        options: [
          { value: 'coding-agent', name: 'coding-agent' },
          { value: 'chat-only', name: 'chat-only' },
        ],
        source: 'configOption',
      },
    ];
  }
  return [];
}

export function saveCachedConfigOptions(providerId: string, opts: ConfigOptionItem[]): void {
  if (!providerId || !opts.length) return;
  try {
    localStorage.setItem(configCacheKey(providerId), JSON.stringify(opts));
  } catch {
    // ignore
  }
}

export function selectPreferredProvider(meta: {
  providers: PublicProvider[];
  defaultId: string;
}): PublicProvider | undefined {
  const enabled = meta.providers.filter((p) => p.enabled);
  return (
    enabled.find((p) => p.id === meta.defaultId && p.status.available) ||
    enabled.find((p) => p.status.available) ||
    enabled[0]
  );
}

export interface SessionRecordClientLike {
  conn?: {
    listSessions: (params: Record<string, never>) => Promise<{
      sessions?: Array<{
        sessionId: string;
        cwd: string;
        title?: string | null;
        updatedAt?: string | null;
      }>;
    }>;
    closeSession: (params: { sessionId: string }) => Promise<unknown>;
  } | null;
  initResult?: InitializeResponse | null;
}

export interface SessionRecordActionsDeps {
  activeProviderRef: { readonly current: string };
  activeSessionRef: { readonly current: string | null };
  cwdInputRef: { readonly current: string };
  streamingRef: { readonly current: boolean };
  clientRef: { readonly current: SessionRecordClientLike | null };
  showArchivedRef: { readonly current: boolean };
  sessionStatesRef: { readonly current: Record<string, SessionStateRecord> };
  setSessions: React.Dispatch<React.SetStateAction<SessionSummary[]>>;
  setSessionStates: React.Dispatch<React.SetStateAction<Record<string, SessionStateRecord>>>;
  resetActiveSession: () => void;
  appendDiag: (ev: DiagEvent) => void;
  onSessionClosed: (sessionId: string) => void;
}

export function createSessionRecordActions({
  activeProviderRef,
  activeSessionRef,
  cwdInputRef,
  streamingRef,
  clientRef,
  showArchivedRef,
  sessionStatesRef,
  setSessions,
  setSessionStates,
  resetActiveSession,
  appendDiag,
  onSessionClosed,
}: SessionRecordActionsDeps) {
  const isStillCurrent = (capturedPid: string, capturedClient: SessionRecordClientLike | null) =>
    activeProviderRef.current === capturedPid && clientRef.current === capturedClient;

  const loadProviderSessions = async (
    providerId: string,
    client: SessionRecordClientLike,
    initRes: InitializeResponse,
    isCurrentClient: () => boolean,
  ) => {
    const isStillValid = () => isCurrentClient() && activeProviderRef.current === providerId;
    try {
      const stRes = await api.getSessionStates(providerId);
      if (!isStillValid()) return;
      setSessionStates(stRes.states || {});
    } catch {
      if (!isStillValid()) return;
    }

    if ((initRes.agentCapabilities as any)?.sessionCapabilities?.list && client.conn) {
      try {
        const listRes = await client.conn.listSessions({});
        if (!isStillValid()) return;
        setSessions(
          (listRes.sessions || []).map((s) => ({
            sessionId: s.sessionId,
            cwd: s.cwd,
            title: s.title || s.sessionId.slice(0, 12),
            updatedAt: s.updatedAt || undefined,
          })),
        );
      } catch {
        // optional
      }
    }
  };

  const archiveSession = async (s: SessionSummary) => {
    const capturedPid = activeProviderRef.current;
    const capturedClient = clientRef.current;
    if (!capturedPid) return;
    if (activeSessionRef.current === s.sessionId && streamingRef.current) return;
    try {
      const res = await api.archiveSession(capturedPid, s.sessionId, {
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
      });
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      setSessionStates(res.states);
      if (activeSessionRef.current === s.sessionId && !showArchivedRef.current) {
        resetActiveSession();
      }
    } catch (err) {
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      appendDiag({
        stream: 'lifecycle',
        text: `存档会话失败：${err instanceof Error ? err.message : String(err)}`,
        ts: Date.now(),
      });
    }
  };

  const unarchiveSession = async (s: SessionSummary) => {
    const capturedPid = activeProviderRef.current;
    const capturedClient = clientRef.current;
    if (!capturedPid) return;
    try {
      const res = await api.unarchiveSession(capturedPid, s.sessionId);
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      setSessionStates(res.states);
    } catch (err) {
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      appendDiag({
        stream: 'lifecycle',
        text: `取消存档失败：${err instanceof Error ? err.message : String(err)}`,
        ts: Date.now(),
      });
    }
  };

  const trashSession = async (s: SessionSummary) => {
    const capturedPid = activeProviderRef.current;
    const capturedClient = clientRef.current;
    if (!capturedPid) return;
    if (activeSessionRef.current === s.sessionId && streamingRef.current) return;
    try {
      const res = await api.trashSession(capturedPid, s.sessionId, {
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
      });
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      setSessionStates(res.states);
      if (activeSessionRef.current === s.sessionId) {
        resetActiveSession();
      }
    } catch (err) {
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      appendDiag({
        stream: 'lifecycle',
        text: `移入回收站失败：${err instanceof Error ? err.message : String(err)}`,
        ts: Date.now(),
      });
    }
  };

  const restoreSession = async (s: SessionSummary) => {
    const capturedPid = activeProviderRef.current;
    const capturedClient = clientRef.current;
    if (!capturedPid) return;
    try {
      const res = await api.restoreSession(capturedPid, s.sessionId);
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      setSessionStates(res.states);
      setSessions((prev) => {
        if (prev.some((x) => x.sessionId === s.sessionId)) return prev;
        return [
          {
            sessionId: s.sessionId,
            cwd: s.cwd || cwdInputRef.current || '/',
            title: s.title || s.sessionId.slice(0, 12),
            updatedAt: s.updatedAt,
          },
          ...prev,
        ];
      });
    } catch (err) {
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      appendDiag({
        stream: 'lifecycle',
        text: `恢复会话失败：${err instanceof Error ? err.message : String(err)}`,
        ts: Date.now(),
      });
    }
  };

  const purgeSession = async (s: SessionSummary) => {
    const capturedPid = activeProviderRef.current;
    const capturedClient = clientRef.current;
    if (!capturedPid) return;
    if (activeSessionRef.current === s.sessionId && streamingRef.current) return;
    if (!window.confirm(`确定彻底删除会话“${s.title || s.sessionId.slice(0, 12)}”吗？彻底删除后将无法恢复。`)) {
      return;
    }
    try {
      const res = await api.purgeSession(capturedPid, s.sessionId);
      removeLocalHistory(capturedPid, s.sessionId);
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      setSessionStates(res.states);
      setSessions((prev) => prev.filter((x) => x.sessionId !== s.sessionId));
      onSessionClosed(s.sessionId);
      if (activeSessionRef.current === s.sessionId) {
        resetActiveSession();
      }
      if (
        isStillCurrent(capturedPid, capturedClient) &&
        capturedClient?.conn &&
        (capturedClient.initResult?.agentCapabilities as any)?.sessionCapabilities?.close
      ) {
        await capturedClient.conn.closeSession({ sessionId: s.sessionId }).catch(() => {});
      }
    } catch (err) {
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      appendDiag({
        stream: 'lifecycle',
        text: `彻底删除失败：${err instanceof Error ? err.message : String(err)}`,
        ts: Date.now(),
      });
    }
  };

  const emptyTrash = async () => {
    const capturedPid = activeProviderRef.current;
    const capturedClient = clientRef.current;
    if (!capturedPid) return;
    if (!window.confirm('确定清空回收站中的所有会话吗？此操作无法撤销。')) return;
    const prevStates = sessionStatesRef.current;
    const trashedIds = Object.values(prevStates)
      .filter((st) => st.status === 'trashed')
      .map((st) => st.sessionId);
    try {
      const res = await api.emptyTrash(capturedPid);
      const purgedSet = new Set<string>(trashedIds);
      for (const [sid, st] of Object.entries(res.states || {})) {
        if (st.status === 'purged' && prevStates[sid]?.status !== 'purged') {
          purgedSet.add(sid);
        }
      }
      const purgedIds = Array.from(purgedSet);

      for (const sid of purgedIds) {
        removeLocalHistory(capturedPid, sid);
      }

      if (!isStillCurrent(capturedPid, capturedClient)) return;

      setSessionStates(res.states);
      if (purgedIds.length > 0) {
        setSessions((prev) => prev.filter((x) => !purgedSet.has(x.sessionId)));
      }
      for (const sid of purgedIds) {
        onSessionClosed(sid);
      }
      if (activeSessionRef.current && purgedSet.has(activeSessionRef.current)) {
        resetActiveSession();
      }
      if (
        purgedIds.length > 0 &&
        isStillCurrent(capturedPid, capturedClient) &&
        capturedClient?.conn &&
        (capturedClient.initResult?.agentCapabilities as any)?.sessionCapabilities?.close
      ) {
        await Promise.allSettled(
          purgedIds.map((sid) => capturedClient.conn!.closeSession({ sessionId: sid })),
        );
      }
    } catch (err) {
      if (!isStillCurrent(capturedPid, capturedClient)) return;
      appendDiag({
        stream: 'lifecycle',
        text: `清空回收站失败：${err instanceof Error ? err.message : String(err)}`,
        ts: Date.now(),
      });
    }
  };

  return {
    loadProviderSessions,
    archiveSession,
    unarchiveSession,
    trashSession,
    restoreSession,
    purgeSession,
    emptyTrash,
  };
}

interface UseSessionRecordsParams {
  activeProviderRef: React.RefObject<string>;
  activeSessionRef: React.RefObject<string | null>;
  cwdInput: string;
  cwdInputRef: React.RefObject<string>;
  streamingRef: React.RefObject<boolean>;
  clientRef: React.RefObject<HttpAcpClient | null>;
  resetActiveSession: () => void;
  appendDiag: (ev: DiagEvent) => void;
  onSessionClosed: (sessionId: string) => void;
}

export function useSessionRecords({
  activeProviderRef,
  activeSessionRef,
  cwdInput,
  cwdInputRef,
  streamingRef,
  clientRef,
  resetActiveSession,
  appendDiag,
  onSessionClosed,
}: UseSessionRecordsParams) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionStates, setSessionStates] = useState<Record<string, SessionStateRecord>>({});
  const [showArchived, setShowArchived] = useState<boolean>(false);
  const [sessionView, setSessionView] = useState<'list' | 'trash'>('list');

  const showArchivedRef = React.useRef(showArchived);
  showArchivedRef.current = showArchived;
  const sessionStatesRef = React.useRef(sessionStates);
  sessionStatesRef.current = sessionStates;

  const resetForProvider = useCallback(() => {
    setSessions([]);
    setSessionStates({});
    setShowArchived(false);
    setSessionView('list');
  }, []);

  const actions = useMemo(
    () =>
      createSessionRecordActions({
        activeProviderRef,
        activeSessionRef,
        cwdInputRef,
        streamingRef,
        clientRef,
        showArchivedRef,
        sessionStatesRef,
        setSessions,
        setSessionStates,
        resetActiveSession,
        appendDiag,
        onSessionClosed,
      }),
    [
      activeProviderRef,
      activeSessionRef,
      cwdInputRef,
      streamingRef,
      clientRef,
      resetActiveSession,
      appendDiag,
      onSessionClosed,
    ],
  );

  const loadProviderSessions = useCallback(
    async (
      providerId: string,
      client: HttpAcpClient,
      initRes: InitializeResponse,
      isCurrentClient: () => boolean,
    ) => {
      await actions.loadProviderSessions(providerId, client, initRes, isCurrentClient);
    },
    [actions],
  );

  const upsertSession = useCallback((summary: SessionSummary) => {
    setSessions((prev) => [summary, ...prev.filter((s) => s.sessionId !== summary.sessionId)]);
  }, []);

  const updateSessionTitle = useCallback((sessionId: string, title: string, updatedAt?: string) => {
    setSessions((prev) =>
      prev.map((s) =>
        s.sessionId === sessionId ? { ...s, title, updatedAt: updatedAt || s.updatedAt } : s,
      ),
    );
  }, []);

  const autoTitleSession = useCallback((sessionId: string, text: string) => {
    const snippet = text.replace(/\s+/g, ' ').slice(0, 28);
    setSessions((prev) =>
      prev.map((s) =>
        s.sessionId === sessionId && (!s.title || s.title === '新对话') ? { ...s, title: snippet } : s,
      ),
    );
  }, []);

  const toggleShowArchived = useCallback(() => {
    setShowArchived((v) => !v);
  }, []);

  const handleArchiveSession = useCallback(
    async (e: React.MouseEvent, s: SessionSummary) => {
      e.stopPropagation();
      await actions.archiveSession(s);
    },
    [actions],
  );

  const handleUnarchiveSession = useCallback(
    async (e: React.MouseEvent, s: SessionSummary) => {
      e.stopPropagation();
      await actions.unarchiveSession(s);
    },
    [actions],
  );

  const handleTrashSession = useCallback(
    async (e: React.MouseEvent, s: SessionSummary) => {
      e.stopPropagation();
      await actions.trashSession(s);
    },
    [actions],
  );

  const handleRestoreSession = useCallback(
    async (e: React.MouseEvent, s: SessionSummary) => {
      e.stopPropagation();
      await actions.restoreSession(s);
    },
    [actions],
  );

  const handlePurgeSession = useCallback(
    async (e: React.MouseEvent, s: SessionSummary) => {
      e.stopPropagation();
      await actions.purgeSession(s);
    },
    [actions],
  );

  const handleEmptyTrash = useCallback(async () => {
    await actions.emptyTrash();
  }, [actions]);

  const { activeSessions, archivedSessions, trashedSessions } = useMemo(() => {
    const merged = new Map<string, SessionSummary>();
    for (const s of sessions) {
      const st = sessionStates[s.sessionId];
      if (st?.status === 'purged') continue;
      merged.set(s.sessionId, {
        ...s,
        title: s.title || st?.title || s.sessionId.slice(0, 12),
        cwd: s.cwd || st?.cwd || '',
        status: st?.status || 'active',
        archivedAt: st?.archivedAt,
        trashedAt: st?.trashedAt,
      });
    }
    for (const st of Object.values(sessionStates)) {
      if (st.status === 'purged') continue;
      if (!merged.has(st.sessionId) && (st.status === 'archived' || st.status === 'trashed')) {
        merged.set(st.sessionId, {
          sessionId: st.sessionId,
          cwd: st.cwd || cwdInput || '',
          title: st.title || st.sessionId.slice(0, 12),
          updatedAt: st.updatedAt,
          status: st.status,
          archivedAt: st.archivedAt,
          trashedAt: st.trashedAt,
        });
      }
    }
    const active: SessionSummary[] = [];
    const archived: SessionSummary[] = [];
    const trashed: SessionSummary[] = [];
    for (const item of merged.values()) {
      if (item.status === 'archived') archived.push(item);
      else if (item.status === 'trashed') trashed.push(item);
      else active.push(item);
    }
    return { activeSessions: active, archivedSessions: archived, trashedSessions: trashed };
  }, [sessions, sessionStates, cwdInput]);

  return {
    sessions,
    activeSessions,
    archivedSessions,
    trashedSessions,
    showArchived,
    sessionView,
    setSessionView,
    toggleShowArchived,
    resetForProvider,
    loadProviderSessions,
    upsertSession,
    updateSessionTitle,
    autoTitleSession,
    handleArchiveSession,
    handleUnarchiveSession,
    handleTrashSession,
    handleRestoreSession,
    handlePurgeSession,
    handleEmptyTrash,
  };
}
