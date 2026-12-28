import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowRightLeft,
  Bot,
  Eye,
  EyeOff,
  FolderOpen,
  Maximize2,
  Minimize2,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Settings,
  Sparkles,
  SquarePen,
  Sun,
  Terminal,
  Trash2,
} from 'lucide-react';
import { HttpAcpClient, tryAutoApprovePermission } from './acp-client';
import { api, getSavedToken, saveToken } from './api';
import { ChatView } from './components/ChatView';
import { DiagnosticsDrawer } from './components/DiagnosticsDrawer';
import { HandoffModal } from './components/HandoffModal';
import { SettingsModal, SettingsTabKey } from './components/SettingsModal';
import { SubagentsDrawer } from './components/SubagentsDrawer';
import {
  AppSettings,
  ChatTurnItem,
  ConfigOptionItem,
  DiagEvent,
  PendingPermission,
  PermissionPolicy,
  PresetTemplate,
  PublicProvider,
  SessionStateRecord,
  SessionSummary,
  ToolCallItem,
} from './types';

function extractConfigOptions(res: any): ConfigOptionItem[] {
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

function historyStorageKey(providerId: string, sessionId: string) {
  return `acp_history:${providerId}:${sessionId}`;
}

function loadLocalHistory(providerId: string, sessionId: string): ChatTurnItem[] {
  try {
    const raw = localStorage.getItem(historyStorageKey(providerId, sessionId));
    return raw ? (JSON.parse(raw) as ChatTurnItem[]) : [];
  } catch {
    return [];
  }
}

function saveLocalHistory(providerId: string, sessionId: string, msgs: ChatTurnItem[]) {
  try {
    localStorage.setItem(historyStorageKey(providerId, sessionId), JSON.stringify(msgs.slice(-80)));
  } catch {
    // quota exceeded
  }
}

function configCacheKey(providerId: string) {
  return `acp_config_cache:${providerId}`;
}

function loadCachedConfigOptions(providerId: string, prov?: PublicProvider): ConfigOptionItem[] {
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
        category: 'tools_mode',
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

function saveCachedConfigOptions(providerId: string, opts: ConfigOptionItem[]) {
  if (!providerId || !opts.length) return;
  try {
    localStorage.setItem(configCacheKey(providerId), JSON.stringify(opts));
  } catch {
    // ignore
  }
}

function loadSavedTheme(): 'light' | 'dark' {
  try {
    const v = localStorage.getItem('acp_theme');
    if (v === 'dark' || v === 'light') return v;
  } catch {
    // ignore
  }
  return 'light';
}

function loadSavedSidebarWidth(): number {
  try {
    const n = Number(localStorage.getItem('acp_sidebar_width'));
    if (Number.isFinite(n) && n >= 200 && n <= 480) return n;
  } catch {
    // ignore
  }
  return 264;
}

function loadSavedChatWidth(): number | 'full' | null {
  try {
    const raw = localStorage.getItem('acp_chat_width');
    if (!raw) return null;
    if (raw === 'full') return 'full';
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 540 && n <= 2400) return n;
  } catch {
    // ignore
  }
  return null;
}

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(loadSavedTheme);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(loadSavedSidebarWidth);
  const [draggingSidebar, setDraggingSidebar] = useState<boolean>(false);
  const [chatWidth, setChatWidth] = useState<number | 'full' | null>(loadSavedChatWidth);

  const [serverPort, setServerPort] = useState<number>(8787);
  const [serverRuntime, setServerRuntime] = useState<{ cliPath: string; nodePath: string }>({
    cliPath: '/path/to/acp-bridge-server/server/dist/cli.js',
    nodePath: '/usr/bin/node',
  });
  const [authed, setAuthed] = useState<boolean>(false);
  const [tokenDraft, setTokenDraft] = useState<string>(() => getSavedToken());
  const [authError, setAuthError] = useState<string>('');

  const [providers, setProviders] = useState<PublicProvider[]>([]);
  const [presets, setPresets] = useState<PresetTemplate[]>([]);
  const [settings, setSettings] = useState<AppSettings>({
    allowedCwds: [],
    favoriteCwds: [],
    defaultProviderId: '',
    permissionPolicy: 'ask',
    mcpPresets: [],
  });
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;

  const [activeProviderId, setActiveProviderId] = useState<string>('');
  const [connState, setConnState] = useState<'disconnected' | 'connecting' | 'connected' | 'reconnecting'>('disconnected');
  const [connDetail, setConnDetail] = useState<string>('');
  const [agentTitle, setAgentTitle] = useState<string>('');

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionStates, setSessionStates] = useState<Record<string, SessionStateRecord>>({});
  const [showArchived, setShowArchived] = useState<boolean>(false);
  const [sessionView, setSessionView] = useState<'list' | 'trash'>('list');
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [cwdInput, setCwdInput] = useState<string>('');
  const [configOptions, setConfigOptions] = useState<ConfigOptionItem[]>([]);
  const [configBusyId, setConfigBusyId] = useState<string>('');
  const [usage, setUsage] = useState<{ used: number; size: number } | null>(null);

  const [messages, setMessages] = useState<ChatTurnItem[]>([]);
  const [streaming, setStreaming] = useState<boolean>(false);
  const [promptText, setPromptText] = useState<string>('');
  const [pendingPerm, setPendingPerm] = useState<PendingPermission | null>(null);

  const [diagOpen, setDiagOpen] = useState<boolean>(false);
  const [diagEvents, setDiagEvents] = useState<DiagEvent[]>([]);
  const [handoffOpen, setHandoffOpen] = useState<boolean>(false);
  const [subagentsOpen, setSubagentsOpen] = useState<boolean>(false);
  const [runningSubagents, setRunningSubagents] = useState<number>(0);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey>('providers');
  const openSettings = (tab: SettingsTabKey = 'providers') => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  const clientRef = useRef<HttpAcpClient | null>(null);
  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSessionId;
  const activeProviderRef = useRef<string>('');
  activeProviderRef.current = activeProviderId;

  // Apply light/dark theme to body
  useEffect(() => {
    document.body.dataset.theme = theme;
    try {
      localStorage.setItem('acp_theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const toggleTheme = () => setTheme((t) => (t === 'light' ? 'dark' : 'light'));

  const updateChatWidth = useCallback((next: number | 'full' | null) => {
    setChatWidth(next);
    try {
      if (next === null) localStorage.removeItem('acp_chat_width');
      else localStorage.setItem('acp_chat_width', String(next));
    } catch {
      // ignore
    }
  }, []);

  const handleStartSidebarResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (sidebarCollapsed) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    setDraggingSidebar(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const onMove = (ev: PointerEvent) => {
      const next = Math.max(200, Math.min(480, Math.round(startW + (ev.clientX - startX))));
      setSidebarWidth(next);
    };
    const onUp = (ev: PointerEvent) => {
      const finalW = Math.max(200, Math.min(480, Math.round(startW + (ev.clientX - startX))));
      setSidebarWidth(finalW);
      setDraggingSidebar(false);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      try {
        localStorage.setItem('acp_sidebar_width', String(finalW));
      } catch {
        // ignore
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Persist messages locally whenever updated
  useEffect(() => {
    if (activeProviderId && activeSessionId && messages.length > 0) {
      saveLocalHistory(activeProviderId, activeSessionId, messages);
    }
  }, [activeProviderId, activeSessionId, messages]);

  const loadMetadata = useCallback(async () => {
    const [provRes, preRes, setRes] = await Promise.all([
      api.getProviders(),
      api.getPresets(),
      api.getSettings(),
    ]);
    setProviders(provRes.providers);
    setPresets(preRes.presets);
    setSettings(setRes.settings);
    if (setRes.runtime) setServerRuntime(setRes.runtime);
    if (!cwdInput && setRes.settings.favoriteCwds?.length) {
      setCwdInput(setRes.settings.favoriteCwds[0]);
    }
    return { providers: provRes.providers, defaultId: provRes.defaultProviderId, settings: setRes.settings };
  }, [cwdInput]);

  // Initial health & token check
  useEffect(() => {
    (async () => {
      try {
        const h = await api.health();
        setServerPort(h.port || 8787);
      } catch {
        // ignore
      }
      const saved = getSavedToken();
      if (!saved) return;
      try {
        await api.verifyToken(saved);
        setAuthed(true);
        const meta = await loadMetadata();
        const enabled = meta.providers.filter((p) => p.enabled);
        const preferred =
          enabled.find((p) => p.id === meta.defaultId && p.status.available) ||
          enabled.find((p) => p.status.available) ||
          enabled[0];
        if (preferred) {
          setActiveProviderId(preferred.id);
          if (preferred.defaultCwd) setCwdInput(preferred.defaultCwd);
        }
      } catch {
        setAuthed(false);
      }
    })();
  }, []);

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    try {
      await api.verifyToken(tokenDraft.trim());
      saveToken(tokenDraft.trim());
      setAuthed(true);
      const meta = await loadMetadata();
      const enabled = meta.providers.filter((p) => p.enabled);
      const preferred =
        enabled.find((p) => p.id === meta.defaultId && p.status.available) ||
        enabled.find((p) => p.status.available) ||
        enabled[0];
      if (preferred) {
        setActiveProviderId(preferred.id);
        if (preferred.defaultCwd) setCwdInput(preferred.defaultCwd);
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : '访问令牌校验失败');
    }
  };

  const handleSessionUpdate = useCallback((notification: any) => {
    const upd = notification?.update;
    if (!upd) return;
    const kind = upd.sessionUpdate;

    if (kind === 'config_option_update' && Array.isArray(upd.configOptions)) {
      const mapped = upd.configOptions.map((o: any) => ({ ...o, source: 'configOption' as const }));
      setConfigOptions(mapped);
      if (activeProviderRef.current) saveCachedConfigOptions(activeProviderRef.current, mapped);
      return;
    }
    if (kind === 'current_mode_update' && typeof upd.currentModeId === 'string') {
      setConfigOptions((prev) =>
        prev.map((opt) =>
          opt.category === 'mode' || opt.id === 'mode'
            ? { ...opt, currentValue: upd.currentModeId }
            : opt,
        ),
      );
      return;
    }
    if (kind === 'usage_update') {
      setUsage({ used: Number(upd.used || 0), size: Number(upd.size || 0) });
      return;
    }
    if (kind === 'session_info_update' && upd.title) {
      setSessions((prev) =>
        prev.map((s) =>
          s.sessionId === notification.sessionId
            ? { ...s, title: upd.title, updatedAt: upd.updatedAt || s.updatedAt }
            : s,
        ),
      );
      return;
    }

    if (kind === 'user_message_chunk') {
      const txt = upd.content?.type === 'text' ? upd.content.text : '';
      if (!txt) return;
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last && last.role === 'user') {
          next[next.length - 1] = { ...last, text: last.text + txt };
        } else {
          next.push({ id: `u_${Date.now()}_${Math.random()}`, role: 'user', text: txt, ts: Date.now() });
        }
        return next;
      });
      return;
    }

    if (
      kind !== 'agent_message_chunk' &&
      kind !== 'agent_thought_chunk' &&
      kind !== 'tool_call' &&
      kind !== 'tool_call_update'
    ) {
      return;
    }

    setMessages((prev) => {
      const next = [...prev];
      let last = next[next.length - 1];
      if (!last || last.role !== 'assistant') {
        last = {
          id: `a_${Date.now()}_${Math.random()}`,
          role: 'assistant',
          text: '',
          thought: '',
          toolCalls: [],
          ts: Date.now(),
        };
        next.push(last);
      } else {
        last = { ...last, toolCalls: [...(last.toolCalls || [])] };
        next[next.length - 1] = last;
      }

      if (kind === 'agent_message_chunk' && upd.content?.type === 'text') {
        last.text += upd.content.text;
      } else if (kind === 'agent_thought_chunk' && upd.content?.type === 'text') {
        last.thought = (last.thought || '') + upd.content.text;
      } else if (kind === 'tool_call') {
        const tc: ToolCallItem = {
          toolCallId: upd.toolCallId,
          title: upd.title || upd.name || upd.toolCallId,
          kind: upd.kind,
          status: upd.status || 'in_progress',
          rawInput: upd.rawInput,
        };
        const idx = last.toolCalls!.findIndex((x) => x.toolCallId === tc.toolCallId);
        if (idx >= 0) last.toolCalls![idx] = { ...last.toolCalls![idx], ...tc };
        else last.toolCalls!.push(tc);
      } else if (kind === 'tool_call_update') {
        const idx = last.toolCalls!.findIndex((x) => x.toolCallId === upd.toolCallId);
        let outTxt = '';
        if (Array.isArray(upd.content)) {
          outTxt = upd.content
            .map((c: any) => (c?.type === 'content' && c.content?.type === 'text' ? c.content.text : ''))
            .filter(Boolean)
            .join('\n');
        } else if (upd.rawOutput) {
          outTxt = typeof upd.rawOutput === 'string' ? upd.rawOutput : JSON.stringify(upd.rawOutput, null, 2);
        }
        if (idx >= 0) {
          last.toolCalls![idx] = {
            ...last.toolCalls![idx],
            title: upd.title ?? last.toolCalls![idx].title,
            status: upd.status ?? last.toolCalls![idx].status,
            outputText: outTxt || last.toolCalls![idx].outputText,
          };
        } else {
          last.toolCalls!.push({
            toolCallId: upd.toolCallId,
            title: upd.title || upd.toolCallId,
            status: upd.status || 'in_progress',
            outputText: outTxt,
          });
        }
      }
      return next;
    });
  }, []);

  const connectProvider = useCallback(
    async (providerId: string) => {
      clientRef.current?.disconnect();
      clientRef.current = null;
      setActiveProviderId(providerId);
      setActiveSessionId(null);
      setSessions([]);
      setSessionStates({});
      setShowArchived(false);
      setSessionView('list');
      setMessages([]);
      setConfigOptions([]);
      setUsage(null);
      setPendingPerm(null);
      setAgentTitle('');
      setDiagEvents([]);
      setConnDetail('');

      const prov = providers.find((p) => p.id === providerId);
      const targetCwd =
        prov?.defaultCwd ||
        settingsRef.current.favoriteCwds?.[0] ||
        settingsRef.current.allowedCwds?.[0] ||
        '/';
      setCwdInput(targetCwd);
      setConfigOptions(loadCachedConfigOptions(providerId, prov));

      const client = new HttpAcpClient(providerId, getSavedToken(), {
        onSessionUpdate: handleSessionUpdate,
        onRequestPermission: async (params) => {
          const auto = tryAutoApprovePermission(params, settingsRef.current.permissionPolicy);
          if (auto) return auto;
          return await new Promise((resolve) => {
            setPendingPerm({
              id: `perm_${Date.now()}`,
              sessionId: params.sessionId,
              toolCall: {
                toolCallId: params.toolCall.toolCallId,
                title: params.toolCall.title,
                kind: params.toolCall.kind,
                rawInput: params.toolCall.rawInput,
              },
              options: params.options.map((o) => ({
                optionId: o.optionId,
                name: o.name,
                kind: o.kind,
              })),
              resolve: (chosenOptionId) => {
                setPendingPerm(null);
                if (!chosenOptionId) {
                  resolve({ outcome: { outcome: 'cancelled' } });
                } else {
                  resolve({ outcome: { outcome: 'selected', optionId: chosenOptionId } });
                }
              },
            });
          });
        },
        onDiag: (ev) => {
          setDiagEvents((prev) => [...prev.slice(-199), ev]);
        },
        onConnectionState: (st, detail) => {
          setConnState(st);
          setConnDetail(detail || '');
        },
      });
      clientRef.current = client;

      try {
        const initRes = await client.connect();
        if (clientRef.current !== client) return;
        setAgentTitle(
          `${initRes.agentInfo?.title || initRes.agentInfo?.name || providerId}${
            initRes.agentInfo?.version ? ` v${initRes.agentInfo.version}` : ''
          }`,
        );
        await loadMetadata();
        if (clientRef.current !== client) return;

        try {
          const stRes = await api.getSessionStates(providerId);
          if (clientRef.current === client) {
            setSessionStates(stRes.states || {});
          }
        } catch {
          // ignore
        }

        if ((initRes.agentCapabilities as any)?.sessionCapabilities?.list) {
          try {
            const listRes = await client.conn!.listSessions({});
            if (clientRef.current === client) {
              setSessions(
                (listRes.sessions || []).map((s) => ({
                  sessionId: s.sessionId,
                  cwd: s.cwd,
                  title: s.title || s.sessionId.slice(0, 12),
                  updatedAt: s.updatedAt || undefined,
                })),
              );
            }
          } catch {
            // optional
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setConnState('disconnected');
        setConnDetail(msg);
        setDiagEvents((prev) => [...prev, { stream: 'lifecycle', text: `连接失败：${msg}`, ts: Date.now() }]);
      }
    },
    [providers, handleSessionUpdate, loadMetadata],
  );

  // Auto-connect when activeProviderId changes for the first time after auth
  useEffect(() => {
    if (authed && activeProviderId && !clientRef.current) {
      void connectProvider(activeProviderId);
    }
  }, [authed, activeProviderId, connectProvider]);

  // Return to a clean draft screen without eagerly creating an empty session on the agent
  const handleStartDraft = () => {
    if (streaming) return;
    setSessionView('list');
    setActiveSessionId(null);
    setMessages([]);
    setUsage(null);
    const prov = providers.find((p) => p.id === activeProviderId);
    if (activeProviderId) {
      setConfigOptions((prev) => (prev.length ? prev : loadCachedConfigOptions(activeProviderId, prov)));
    }
  };

  // Actually create an ACP session (on first message send or explicit load-options request)
  const createSessionOnAgent = async (initialTitle?: string): Promise<string | null> => {
    const client = clientRef.current;
    if (!client?.conn) return null;
    const targetCwd =
      cwdInput.trim() ||
      providers.find((p) => p.id === activeProviderId)?.defaultCwd ||
      settings.favoriteCwds?.[0] ||
      settings.allowedCwds?.[0] ||
      '/';
    const draftSelections = configOptions.map((o) => ({
      id: o.id,
      value: String(o.currentValue ?? ''),
      source: o.source,
    }));
    try {
      const res = await client.conn.newSession({ cwd: targetCwd, mcpServers: [] });
      setSessionView('list');
      setActiveSessionId(res.sessionId);
      setUsage(null);

      let latestOpts = extractConfigOptions(res);
      // Apply any Model / Effort / Mode choices the user picked before the session existed
      for (const sel of draftSelections) {
        const cur = latestOpts.find((o) => o.id === sel.id);
        if (!cur || !sel.value || String(cur.currentValue) === sel.value) continue;
        try {
          if (cur.source === 'legacyMode') {
            await client.conn.setSessionMode({ sessionId: res.sessionId, modeId: sel.value });
            latestOpts = latestOpts.map((o) => (o.id === sel.id ? { ...o, currentValue: sel.value } : o));
          } else if (cur.source === 'legacyModel' && typeof (client.conn as any).unstable_setSessionModel === 'function') {
            await (client.conn as any).unstable_setSessionModel({ sessionId: res.sessionId, modelId: sel.value });
            latestOpts = latestOpts.map((o) => (o.id === sel.id ? { ...o, currentValue: sel.value } : o));
          } else {
            const setRes = await client.conn.setSessionConfigOption({
              sessionId: res.sessionId,
              configId: sel.id,
              value: sel.value,
            });
            const updated = extractConfigOptions(setRes);
            if (updated.length > 0) latestOpts = updated;
          }
        } catch {
          // ignore stale cached value if agent no longer supports it
        }
      }

      setConfigOptions(latestOpts);
      if (activeProviderId) saveCachedConfigOptions(activeProviderId, latestOpts);
      setSessions((prev) => [
        {
          sessionId: res.sessionId,
          cwd: targetCwd,
          title: initialTitle || '新对话',
          updatedAt: new Date().toISOString(),
        },
        ...prev.filter((s) => s.sessionId !== res.sessionId),
      ]);
      return res.sessionId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessages((prev) => [
        ...prev,
        { id: `err_${Date.now()}`, role: 'system', text: `创建会话失败：${msg}`, ts: Date.now() },
      ]);
      return null;
    }
  };

  const handleSelectSession = async (s: SessionSummary) => {
    const client = clientRef.current;
    if (!client?.conn || streaming) return;
    const caps = (client.initResult?.agentCapabilities || {}) as any;
    setActiveSessionId(s.sessionId);
    setCwdInput(s.cwd);
    setUsage(null);

    try {
      if (caps.loadSession) {
        setMessages([]);
        const res = await client.conn.loadSession({ sessionId: s.sessionId, cwd: s.cwd, mcpServers: [] });
        const extracted = extractConfigOptions(res);
        if (extracted.length > 0) {
          setConfigOptions(extracted);
          if (activeProviderId) saveCachedConfigOptions(activeProviderId, extracted);
        }
      } else if (caps.sessionCapabilities?.resume) {
        const res = await client.conn.resumeSession({ sessionId: s.sessionId, cwd: s.cwd, mcpServers: [] });
        const extracted = extractConfigOptions(res);
        if (extracted.length > 0) {
          setConfigOptions(extracted);
          if (activeProviderId) saveCachedConfigOptions(activeProviderId, extracted);
        }
        setMessages(loadLocalHistory(activeProviderId, s.sessionId));
      } else {
        setMessages(loadLocalHistory(activeProviderId, s.sessionId));
      }
    } catch (err) {
      setMessages([
        ...loadLocalHistory(activeProviderId, s.sessionId),
        {
          id: `sys_${Date.now()}`,
          role: 'system',
          text: `恢复会话提示：${err instanceof Error ? err.message : String(err)}`,
          ts: Date.now(),
        },
      ]);
    }
  };

  const handleArchiveSession = async (e: React.MouseEvent, s: SessionSummary) => {
    e.stopPropagation();
    if (!activeProviderId) return;
    try {
      const res = await api.archiveSession(activeProviderId, s.sessionId, {
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
      });
      setSessionStates(res.states);
      if (activeSessionId === s.sessionId && !showArchived) {
        setActiveSessionId(null);
        setMessages([]);
      }
    } catch (err) {
      setDiagEvents((prev) => [
        ...prev,
        { stream: 'lifecycle', text: `存档会话失败：${err instanceof Error ? err.message : String(err)}`, ts: Date.now() },
      ]);
    }
  };

  const handleUnarchiveSession = async (e: React.MouseEvent, s: SessionSummary) => {
    e.stopPropagation();
    if (!activeProviderId) return;
    try {
      const res = await api.unarchiveSession(activeProviderId, s.sessionId);
      setSessionStates(res.states);
    } catch (err) {
      setDiagEvents((prev) => [
        ...prev,
        { stream: 'lifecycle', text: `取消存档失败：${err instanceof Error ? err.message : String(err)}`, ts: Date.now() },
      ]);
    }
  };

  const handleTrashSession = async (e: React.MouseEvent, s: SessionSummary) => {
    e.stopPropagation();
    if (!activeProviderId) return;
    try {
      const res = await api.trashSession(activeProviderId, s.sessionId, {
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
      });
      setSessionStates(res.states);
      if (activeSessionId === s.sessionId) {
        setActiveSessionId(null);
        setMessages([]);
      }
    } catch (err) {
      setDiagEvents((prev) => [
        ...prev,
        { stream: 'lifecycle', text: `移入回收站失败：${err instanceof Error ? err.message : String(err)}`, ts: Date.now() },
      ]);
    }
  };

  const handleRestoreSession = async (e: React.MouseEvent, s: SessionSummary) => {
    e.stopPropagation();
    if (!activeProviderId) return;
    try {
      const res = await api.restoreSession(activeProviderId, s.sessionId);
      setSessionStates(res.states);
      setSessions((prev) => {
        if (prev.some((x) => x.sessionId === s.sessionId)) return prev;
        return [
          {
            sessionId: s.sessionId,
            cwd: s.cwd || cwdInput || '/',
            title: s.title || s.sessionId.slice(0, 12),
            updatedAt: s.updatedAt,
          },
          ...prev,
        ];
      });
    } catch (err) {
      setDiagEvents((prev) => [
        ...prev,
        { stream: 'lifecycle', text: `恢复会话失败：${err instanceof Error ? err.message : String(err)}`, ts: Date.now() },
      ]);
    }
  };

  const handlePurgeSession = async (e: React.MouseEvent, s: SessionSummary) => {
    e.stopPropagation();
    if (!activeProviderId) return;
    if (!window.confirm(`确定彻底删除会话“${s.title || s.sessionId.slice(0, 12)}”吗？彻底删除后将无法恢复。`)) {
      return;
    }
    try {
      const res = await api.purgeSession(activeProviderId, s.sessionId);
      setSessionStates(res.states);
      setSessions((prev) => prev.filter((x) => x.sessionId !== s.sessionId));
      try {
        localStorage.removeItem(historyStorageKey(activeProviderId, s.sessionId));
      } catch {
        // ignore
      }
      const client = clientRef.current;
      if ((client?.initResult?.agentCapabilities as any)?.sessionCapabilities?.close) {
        await client?.conn?.closeSession({ sessionId: s.sessionId }).catch(() => {});
      }
      if (activeSessionId === s.sessionId) {
        setActiveSessionId(null);
        setMessages([]);
      }
    } catch (err) {
      setDiagEvents((prev) => [
        ...prev,
        { stream: 'lifecycle', text: `彻底删除失败：${err instanceof Error ? err.message : String(err)}`, ts: Date.now() },
      ]);
    }
  };

  const handleEmptyTrash = async () => {
    if (!activeProviderId) return;
    if (!window.confirm('确定清空回收站中的所有会话吗？此操作无法撤销。')) return;
    try {
      const res = await api.emptyTrash(activeProviderId);
      setSessionStates(res.states);
    } catch (err) {
      setDiagEvents((prev) => [
        ...prev,
        { stream: 'lifecycle', text: `清空回收站失败：${err instanceof Error ? err.message : String(err)}`, ts: Date.now() },
      ]);
    }
  };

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

  const handleSend = async () => {
    const client = clientRef.current;
    const text = promptText.trim();
    if (!client?.conn || !text || streaming) return;

    let sid = activeSessionId;
    if (!sid) {
      sid = await createSessionOnAgent(text.replace(/\s+/g, ' ').slice(0, 28));
      if (!sid) return;
    }

    setPromptText('');
    setStreaming(true);
    setMessages((prev) => [
      ...prev,
      { id: `u_${Date.now()}`, role: 'user', text, ts: Date.now() },
    ]);

    // Auto-title fresh "新对话" sessions from the first user prompt
    setSessions((prev) =>
      prev.map((s) =>
        s.sessionId === sid && (!s.title || s.title === '新对话')
          ? { ...s, title: text.replace(/\s+/g, ' ').slice(0, 28) }
          : s,
      ),
    );

    try {
      const res = await client.conn.prompt({
        sessionId: sid,
        prompt: [{ type: 'text', text }],
      });
      setMessages((prev) => {
        if (!prev.length) return prev;
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (last.role === 'assistant') {
          copy[copy.length - 1] = { ...last, stopReason: res.stopReason };
        }
        return copy;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessages((prev) => [
        ...prev,
        { id: `err_${Date.now()}`, role: 'system', text: `执行出错：${msg}`, ts: Date.now() },
      ]);
    } finally {
      setStreaming(false);
    }
  };

  const handleCancel = async () => {
    const client = clientRef.current;
    if (client?.conn && activeSessionId) {
      try {
        await client.conn.cancel({ sessionId: activeSessionId });
      } catch {
        // ignore
      }
    }
    if (pendingPerm) pendingPerm.resolve(null);
  };

  const handleSetConfigOption = async (
    configId: string,
    value: string,
    source?: ConfigOptionItem['source'],
  ) => {
    // Draft mode (no active session yet): save selection locally & apply when first message is sent
    if (!activeSessionId) {
      setConfigOptions((prev) => {
        const next = prev.map((opt) => (opt.id === configId ? { ...opt, currentValue: value } : opt));
        if (activeProviderId) saveCachedConfigOptions(activeProviderId, next);
        return next;
      });
      return;
    }
    const client = clientRef.current;
    if (!client?.conn) return;
    setConfigBusyId(configId);
    try {
      if (source === 'legacyMode') {
        await client.conn.setSessionMode({ sessionId: activeSessionId, modeId: value });
        setConfigOptions((prev) => {
          const next = prev.map((opt) => (opt.id === configId ? { ...opt, currentValue: value } : opt));
          if (activeProviderId) saveCachedConfigOptions(activeProviderId, next);
          return next;
        });
      } else if (source === 'legacyModel' && typeof (client.conn as any).unstable_setSessionModel === 'function') {
        await (client.conn as any).unstable_setSessionModel({ sessionId: activeSessionId, modelId: value });
        setConfigOptions((prev) => {
          const next = prev.map((opt) => (opt.id === configId ? { ...opt, currentValue: value } : opt));
          if (activeProviderId) saveCachedConfigOptions(activeProviderId, next);
          return next;
        });
      } else {
        const res = await client.conn.setSessionConfigOption({
          sessionId: activeSessionId,
          configId,
          value,
        });
        const nextOpts = extractConfigOptions(res);
        if (nextOpts.length > 0) {
          setConfigOptions(nextOpts);
          if (activeProviderId) saveCachedConfigOptions(activeProviderId, nextOpts);
        } else {
          setConfigOptions((prev) => {
            const next = prev.map((opt) => (opt.id === configId ? { ...opt, currentValue: value } : opt));
            if (activeProviderId) saveCachedConfigOptions(activeProviderId, next);
            return next;
          });
        }
      }
    } catch (err) {
      setDiagEvents((prev) => [
        ...prev,
        {
          stream: 'lifecycle',
          text: `切换配置 (${configId}=${value}) 失败: ${err instanceof Error ? err.message : String(err)}`,
          ts: Date.now(),
        },
      ]);
    } finally {
      setConfigBusyId('');
    }
  };

  const handleChangePermissionPolicy = async (policy: PermissionPolicy) => {
    setSettings((prev) => ({ ...prev, permissionPolicy: policy }));
    try {
      const res = await api.updateSettings({ permissionPolicy: policy });
      setSettings(res.settings);
    } catch (err) {
      setDiagEvents((prev) => [
        ...prev,
        {
          stream: 'lifecycle',
          text: `更新审批策略失败: ${err instanceof Error ? err.message : String(err)}`,
          ts: Date.now(),
        },
      ]);
    }
  };

  if (!authed) {
    return (
      <div className="token-gate">
        <form className="token-box" onSubmit={handleUnlock}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <span className="brand-mark">
                <Sparkles size={15} />
              </span>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>ACP 桥接控制台</h2>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={toggleTheme}
              title={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'}
            >
              {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
            </button>
          </div>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13, lineHeight: 1.65, marginTop: 0 }}>
            请输入服务端生成的访问令牌以解锁连接（位于服务器的{' '}
            <code className="inline-code">~/.config/acp-bridge-server/token</code> 或启动日志中）。
          </p>
          {authError && (
            <div style={{ color: 'var(--err-text)', fontSize: 12.5, marginBottom: 10 }}>{authError}</div>
          )}
          <div className="field" style={{ marginBottom: 16 }}>
            <label>访问令牌</label>
            <input
              className="input mono"
              type="password"
              autoFocus
              placeholder="acp_..."
              value={tokenDraft}
              onChange={(e) => setTokenDraft(e.target.value)}
            />
          </div>
          <button className="btn btn-primary" style={{ width: '100%', height: 38, borderRadius: 10 }} type="submit">
            连接本地服务（127.0.0.1:{serverPort}）
          </button>
        </form>
      </div>
    );
  }

  const enabledProviders = providers.filter((p) => p.enabled);
  const readyProviders = enabledProviders.filter((p) => p.status.running || p.status.available);
  const unavailableProviders = enabledProviders.filter((p) => !p.status.running && !p.status.available);
  const activeProvider = providers.find((p) => p.id === activeProviderId);
  const activeSessionObj = sessions.find((s) => s.sessionId === activeSessionId);
  const isHero = messages.length === 0;

  const renderProviderButton = (p: PublicProvider) => (
    <button
      key={p.id}
      className={`nav-row ${p.id === activeProviderId ? 'active' : ''}`}
      onClick={() => void connectProvider(p.id)}
    >
      <div className="nav-row-main">
        <div className="nav-row-title">{p.name}</div>
        <div className="nav-row-sub">
          {p.kind === 'direct-api' ? `直连接口 · ${p.defaultModel}` : p.command}
        </div>
      </div>
      <span
        className={`status-dot ${p.status.running ? 'ok' : p.status.available ? 'warn' : 'err'}`}
        title={
          p.status.running
            ? '运行中'
            : p.status.available
              ? '已就绪'
              : '未检测到程序或未配置密钥'
        }
      />
    </button>
  );

  return (
    <div className="app-frame">
      {/* Left Sidebar (dsh collapsible AppFrame rail) */}
      <aside
        className={`sidebar ${sidebarCollapsed ? 'collapsed' : ''} ${draggingSidebar ? 'dragging' : ''}`}
        style={sidebarCollapsed ? undefined : { width: sidebarWidth }}
      >
        {sidebarCollapsed ? (
          <>
            <div className="sidebar-top">
              <button
                className="icon-btn"
                onClick={() => setSidebarCollapsed(false)}
                title="展开侧边栏"
              >
                <PanelLeftOpen size={18} />
              </button>
            </div>
            <div className="rail-stack">
              <button
                className="icon-btn"
                disabled={connState !== 'connected' || streaming}
                onClick={handleStartDraft}
                title="新建会话"
              >
                <SquarePen size={17} />
              </button>
              <button
                className="icon-btn"
                onClick={() => {
                  setSidebarCollapsed(false);
                  setSessionView('trash');
                }}
                title={`回收站 (${trashedSessions.length})`}
              >
                <Trash2 size={17} />
              </button>
            </div>
            <div className="rail-foot">
              <button
                className="icon-btn"
                onClick={toggleTheme}
                title={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'}
              >
                {theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}
              </button>
              <button
                className="icon-btn"
                onClick={() => openSettings('plugins')}
                title="插件管理（Cordis）"
              >
                <Puzzle size={17} />
              </button>
              <button
                className="icon-btn"
                onClick={() => openSettings('providers')}
                title="设置与服务管理"
              >
                <Settings size={17} />
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="sidebar-top">
              <button
                className="brand-btn"
                onClick={handleStartDraft}
                title="新建会话"
              >
                <span className="brand-mark">
                  <Sparkles size={14} />
                </span>
                <span className="brand-title">ACP 控制台</span>
              </button>
              <button
                className="icon-btn"
                onClick={() => setSidebarCollapsed(true)}
                title="收起侧边栏"
              >
                <PanelLeftClose size={17} />
              </button>
            </div>

            <button
              className="new-session-btn"
              disabled={connState !== 'connected' || streaming}
              onClick={handleStartDraft}
            >
              <SquarePen size={15} />
              <span>新建会话</span>
            </button>

            <div className="sidebar-scroll">
              <div className="sidebar-group">
                <div className="sidebar-group-head">
                  <span>服务列表</span>
                  <button className="link-btn" onClick={() => setSettingsOpen(true)}>
                    管理
                  </button>
                </div>
                <div className="provider-list">
                  {readyProviders.map(renderProviderButton)}
                  {unavailableProviders.length > 0 && (
                    <details open={readyProviders.length === 0} style={{ marginTop: readyProviders.length ? 4 : 0 }}>
                      <summary
                        style={{
                          fontSize: 11.5,
                          color: 'var(--text-tertiary)',
                          cursor: 'pointer',
                          padding: '4px 10px',
                          userSelect: 'none',
                        }}
                      >
                        未检测到 / 待配置 ({unavailableProviders.length})
                      </summary>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 2, opacity: 0.72 }}>
                        {unavailableProviders.map(renderProviderButton)}
                      </div>
                    </details>
                  )}
                </div>
              </div>

              <div className="session-panel">
                <div className="sidebar-group-head" style={{ paddingLeft: 6, paddingRight: 4 }}>
                  <span>
                    {sessionView === 'trash'
                      ? `回收站 (${trashedSessions.length})`
                      : `会话 (${activeSessions.length})`}
                  </span>
                  {sessionView === 'trash' && trashedSessions.length > 0 && (
                    <button className="link-btn danger" onClick={() => void handleEmptyTrash()}>
                      清空
                    </button>
                  )}
                </div>

                <div className="session-filter-bar">
                  {sessionView === 'list' ? (
                    <>
                      <button
                        className={`session-pill ${showArchived ? 'active' : ''}`}
                        onClick={() => setShowArchived((v) => !v)}
                        title={showArchived ? '点击隐藏已存档会话' : '点击显示已存档会话'}
                      >
                        {showArchived ? <EyeOff size={11} /> : <Eye size={11} />}
                        <span>
                          {showArchived ? '隐藏存档' : '已存档'} ({archivedSessions.length})
                        </span>
                      </button>
                      <button
                        className="session-pill"
                        onClick={() => setSessionView('trash')}
                        title="打开回收站，可恢复已删除会话"
                      >
                        <Trash2 size={11} />
                        <span>回收站 ({trashedSessions.length})</span>
                      </button>
                    </>
                  ) : (
                    <button
                      className="session-pill active"
                      style={{ width: '100%' }}
                      onClick={() => setSessionView('list')}
                    >
                      <ArrowLeft size={11} />
                      <span>返回会话列表</span>
                    </button>
                  )}
                </div>

                <div className="session-list">
                  {sessionView === 'trash' ? (
                    trashedSessions.length === 0 ? (
                      <div className="session-empty">
                        回收站为空。只有先「存档」的会话才可以删除到回收站。
                      </div>
                    ) : (
                      trashedSessions.map((s) => (
                        <div key={s.sessionId} className="nav-row session-trashed">
                          <div className="nav-row-main">
                            <div className="nav-row-title">{s.title || s.sessionId.slice(0, 12)}</div>
                            <div className="nav-row-sub mono">{s.cwd}</div>
                          </div>
                          <div className="session-actions" style={{ opacity: 1 }}>
                            <button
                              className="icon-act ok"
                              title="恢复会话到列表"
                              onClick={(e) => void handleRestoreSession(e, s)}
                            >
                              <RotateCcw size={13} />
                            </button>
                            <button
                              className="icon-act danger"
                              title="彻底删除（不可恢复）"
                              onClick={(e) => void handlePurgeSession(e, s)}
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                      ))
                    )
                  ) : (
                    <>
                      {activeSessions.length === 0 ? (
                        <div className="session-empty">暂无活跃会话，直接输入即可开始。</div>
                      ) : (
                        activeSessions.map((s) => (
                          <div
                            key={s.sessionId}
                            className={`nav-row ${s.sessionId === activeSessionId ? 'active' : ''}`}
                            style={{ cursor: 'pointer' }}
                            onClick={() => void handleSelectSession(s)}
                          >
                            <div className="nav-row-main">
                              <div className="nav-row-title">{s.title || s.sessionId.slice(0, 12)}</div>
                              <div className="nav-row-sub mono">{s.cwd}</div>
                            </div>
                            <div className="session-actions">
                              <button
                                className="icon-act"
                                title="存档会话（存档后才可删除）"
                                onClick={(e) => void handleArchiveSession(e, s)}
                              >
                                <Archive size={13} />
                              </button>
                            </div>
                          </div>
                        ))
                      )}

                      {showArchived && (
                        <div className="archived-group">
                          <div className="archived-divider">已存档 ({archivedSessions.length})</div>
                          {archivedSessions.length === 0 ? (
                            <div className="session-empty" style={{ padding: '4px 8px' }}>
                              暂无已存档会话。
                            </div>
                          ) : (
                            archivedSessions.map((s) => (
                              <div
                                key={s.sessionId}
                                className={`nav-row session-archived ${s.sessionId === activeSessionId ? 'active' : ''}`}
                                style={{ cursor: 'pointer' }}
                                onClick={() => void handleSelectSession(s)}
                              >
                                <div className="nav-row-main">
                                  <div className="nav-row-title">
                                    <span className="mini-tag">存档</span>
                                    {s.title || s.sessionId.slice(0, 12)}
                                  </div>
                                  <div className="nav-row-sub mono">{s.cwd}</div>
                                </div>
                                <div className="session-actions">
                                  <button
                                    className="icon-act"
                                    title="取消存档（还原到活跃列表）"
                                    onClick={(e) => void handleUnarchiveSession(e, s)}
                                  >
                                    <ArchiveRestore size={13} />
                                  </button>
                                  <button
                                    className="icon-act danger"
                                    title="删除到回收站"
                                    onClick={(e) => void handleTrashSession(e, s)}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="sidebar-foot">
              <button className="sidebar-foot-btn" onClick={() => openSettings('providers')}>
                <Settings size={15} />
                <span>设置与服务管理</span>
              </button>
              <button
                className="icon-btn"
                onClick={() => openSettings('plugins')}
                title="插件管理（Cordis）"
              >
                <Puzzle size={16} />
              </button>
              <button
                className="icon-btn"
                onClick={toggleTheme}
                title={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'}
              >
                {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
              </button>
            </div>
          </>
        )}
      </aside>

      {!sidebarCollapsed && (
        <div className="sidebar-resizer">
          <div
            className="sidebar-resizer-hit"
            data-dragging={draggingSidebar ? 'true' : undefined}
            title="拖动调整侧边栏宽度（双击恢复默认）"
            onPointerDown={handleStartSidebarResize}
            onDoubleClick={() => {
              setSidebarWidth(264);
              try {
                localStorage.removeItem('acp_sidebar_width');
              } catch {
                // ignore
              }
            }}
          />
        </div>
      )}

      {/* Center Conversation Column (dsh ConversationRoot) */}
      <main className="center-col">
        <header className={`conv-header ${isHero ? 'hero-header' : ''}`}>
          <div className="conv-crumbs">
            <span className="crumb-provider">
              <span
                className={`status-dot ${
                  connState === 'connected' ? 'ok' : connState === 'disconnected' ? 'err' : 'warn'
                }`}
              />
              {activeProvider?.name || activeProviderId || '未选择服务'}
            </span>
            {!isHero && activeSessionObj && (
              <>
                <span className="crumb-sep">/</span>
                <span className="crumb-title">{activeSessionObj.title || activeSessionId?.slice(0, 12)}</span>
              </>
            )}
            {connState !== 'connected' && (
              <span
                className={`conn-pill ${connState === 'disconnected' ? 'err' : 'warn'}`}
                title={connDetail}
              >
                {connState === 'connecting'
                  ? '连接中...'
                  : connState === 'reconnecting'
                    ? `重连中 ${connDetail}`
                    : connDetail || '未连接'}
              </span>
            )}
          </div>

          <div className="conv-header-right">
            {!isHero && (
              <label className="cwd-chip" title="当前工作目录（修改后点击新建会话生效）">
                <FolderOpen size={13} />
                <input
                  className="cwd-chip-input"
                  list="fav-cwds"
                  value={cwdInput}
                  onChange={(e) => setCwdInput(e.target.value)}
                  placeholder="/home/yser/Projects"
                />
              </label>
            )}
            {activeProviderId && (
              <button
                className="header-util-btn"
                onClick={() => void connectProvider(activeProviderId)}
                title="重新连接当前服务"
              >
                <RefreshCw size={13} />
                <span>重连</span>
              </button>
            )}
            <button
              className="header-util-btn"
              onClick={() => setHandoffOpen(true)}
              title="查看上下文占用、压缩直连上下文或跨服务会话交接"
            >
              <ArrowRightLeft size={13} />
              <span>上下文 / 交接</span>
            </button>
            <button
              className="header-util-btn"
              onClick={() => setSubagentsOpen(true)}
              title="打开统一子代理调度中心（支持多代理并行派发）"
            >
              <Bot size={13} />
              <span>子代理{runningSubagents > 0 ? ` (${runningSubagents})` : ''}</span>
            </button>
            <button
              className="header-util-btn"
              onClick={() => updateChatWidth(chatWidth === 'full' ? null : 'full')}
              title={chatWidth === 'full' ? '切换为标准居中宽度（也可拖动左右边缘自由调节）' : '展开为全宽模式（也可拖动左右边缘自由调节）'}
            >
              {chatWidth === 'full' ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              <span>{chatWidth === 'full' ? '标准宽度' : '全宽'}</span>
            </button>
            <button
              className="header-util-btn"
              onClick={() => setDiagOpen((o) => !o)}
              title="查看诊断日志"
            >
              <Terminal size={13} />
              <span>日志{diagEvents.length > 0 ? ` (${diagEvents.length})` : ''}</span>
            </button>
          </div>
        </header>

        <datalist id="fav-cwds">
          {(settings.favoriteCwds || []).map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>

        <ChatView
          messages={messages}
          streaming={streaming}
          connected={connState === 'connected'}
          providerName={activeProvider?.name || agentTitle || activeProviderId}
          sessionId={activeSessionId}
          cwd={cwdInput}
          onCwdChange={setCwdInput}
          chatWidth={chatWidth}
          onChatWidthChange={updateChatWidth}
          configOptions={configOptions}
          configBusyId={configBusyId}
          permissionPolicy={settings.permissionPolicy}
          usage={usage}
          pendingPermission={pendingPerm}
          promptText={promptText}
          onPromptTextChange={setPromptText}
          onSend={() => void handleSend()}
          onCancel={() => void handleCancel()}
          onNewSession={() => void createSessionOnAgent()}
          onSetConfigOption={(id, v, src) => void handleSetConfigOption(id, v, src)}
          onChangePermissionPolicy={(pol) => void handleChangePermissionPolicy(pol)}
          onResolvePermission={(optId) => pendingPerm?.resolve(optId)}
        />

        <DiagnosticsDrawer
          open={diagOpen}
          events={diagEvents}
          onClear={() => setDiagEvents([])}
          onClose={() => setDiagOpen(false)}
        />
      </main>

      <HandoffModal
        open={handoffOpen}
        onClose={() => setHandoffOpen(false)}
        sourceProviderId={activeProviderId}
        sourceSessionId={activeSessionId || ''}
        cwd={cwdInput}
        messages={messages}
        providers={providers}
        onApplyHandoff={(targetId, text) => {
          if (targetId && targetId !== activeProviderId) {
            void connectProvider(targetId);
          } else {
            handleStartDraft();
          }
          setPromptText(text);
        }}
        onCompactedNotice={(res) => {
          setMessages((prev) => [
            ...prev,
            {
              id: `sys_compact_${Date.now()}`,
              role: 'system',
              text: `上下文已压缩：消息 ${res.beforeMessages} → ${res.afterMessages} 条（~${res.beforeTokens} → ~${res.afterTokens} tokens）`,
              ts: Date.now(),
            },
          ]);
        }}
      />

      <SubagentsDrawer
        open={subagentsOpen}
        onClose={() => setSubagentsOpen(false)}
        defaultCwd={cwdInput}
        activeProviderId={activeProviderId}
        activeSessionId={activeSessionId || ''}
        onRunningCountChange={setRunningSubagents}
        onInsertOutput={(text) => {
          setPromptText((prev) => (prev.trim() ? `${prev}\n\n${text}` : text));
        }}
      />

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        onClose={() => setSettingsOpen(false)}
        providers={providers}
        presets={presets}
        settings={settings}
        port={serverPort}
        serverRuntime={serverRuntime}
        onRefresh={async () => {
          await loadMetadata();
        }}
        onTokenChanged={(newTok) => {
          setTokenDraft(newTok);
          if (activeProviderId) void connectProvider(activeProviderId);
        }}
      />
    </div>
  );
}
