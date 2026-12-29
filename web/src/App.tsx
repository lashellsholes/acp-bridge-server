import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRightLeft,
  Bot,
  FolderOpen,
  Maximize2,
  Minimize2,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import { api, getSavedToken, saveToken } from './api';
import { ChatView } from './components/ChatView';
import { DiagnosticsDrawer } from './components/DiagnosticsDrawer';
import { HandoffModal } from './components/HandoffModal';
import { SettingsModal, SettingsTabKey } from './components/SettingsModal';
import { Sidebar } from './components/Sidebar';
import { SubagentsDrawer } from './components/SubagentsDrawer';
import { TokenGate } from './components/TokenGate';
import { SessionLifecycleBridge, useAcpConnection } from './hooks/useAcpConnection';
import { selectPreferredProvider, useSessionRecords } from './hooks/useSessionRecords';
import {
  AppSettings,
  ConfigOptionItem,
  PermissionPolicy,
  PresetTemplate,
  PublicProvider,
  SessionSummary,
} from './types';

function loadSavedTheme(): 'light' | 'dark' {
  try {
    const v = localStorage.getItem('acp_theme');
    if (v === 'dark' || v === 'light') return v;
  } catch {
    // ignore
  }
  return 'light';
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
  const [chatWidth, setChatWidth] = useState<number | 'full' | null>(loadSavedChatWidth);

  const [serverPort, setServerPort] = useState<number>(12345);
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
  const [activeProviderId, setActiveProviderId] = useState<string>('');
  const [cwdInput, setCwdInput] = useState<string>('');
  const [promptText, setPromptText] = useState<string>('');

  const [diagOpen, setDiagOpen] = useState<boolean>(false);
  const [handoffOpen, setHandoffOpen] = useState<boolean>(false);
  const [subagentsOpen, setSubagentsOpen] = useState<boolean>(false);
  const [runningSubagents, setRunningSubagents] = useState<number>(0);
  const [pendingSubagentApprovals, setPendingSubagentApprovals] = useState<number>(0);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey>('providers');

  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const activeProviderRef = useRef<string>(activeProviderId);
  activeProviderRef.current = activeProviderId;
  const cwdInputRef = useRef<string>(cwdInput);
  cwdInputRef.current = cwdInput;
  const providersRef = useRef<PublicProvider[]>(providers);
  providersRef.current = providers;
  const promptTextRef = useRef<string>(promptText);
  promptTextRef.current = promptText;
  const sessionBridgeRef = useRef<SessionLifecycleBridge | null>(null);
  const userStoppedProviderRef = useRef<string | null>(null);

  const openSettings = useCallback((tab: SettingsTabKey = 'providers') => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === 'light' ? 'dark' : 'light'));
  }, []);

  // Apply light/dark theme to body
  useEffect(() => {
    document.body.dataset.theme = theme;
    try {
      localStorage.setItem('acp_theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const persistChatWidth = useCallback((next: number | 'full' | null) => {
    try {
      if (next === null) localStorage.removeItem('acp_chat_width');
      else localStorage.setItem('acp_chat_width', String(next));
    } catch {
      // ignore
    }
  }, []);

  const updateChatWidth = useCallback(
    (next: number | 'full' | null) => {
      setChatWidth(next);
      persistChatWidth(next);
    },
    [persistChatWidth],
  );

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
    if (!cwdInputRef.current && setRes.settings.favoriteCwds?.length) {
      setCwdInput(setRes.settings.favoriteCwds[0]);
    }
    return { providers: provRes.providers, defaultId: provRes.defaultProviderId, settings: setRes.settings };
  }, []);

  const acp = useAcpConnection({
    activeProviderId,
    activeProviderRef,
    cwdInputRef,
    providersRef,
    settingsRef,
    promptTextRef,
    setActiveProviderId,
    setCwdInput,
    setPromptText,
    loadMetadata,
    sessionBridgeRef,
  });

  const sessionRecs = useSessionRecords({
    activeProviderRef,
    activeSessionRef: acp.activeSessionRef,
    cwdInput,
    cwdInputRef,
    streamingRef: acp.streamingRef,
    clientRef: acp.clientRef,
    resetActiveSession: acp.resetActiveSession,
    appendDiag: acp.appendDiag,
    onSessionClosed: acp.handleSessionClosed,
  });

  sessionBridgeRef.current = {
    resetForProvider: sessionRecs.resetForProvider,
    loadProviderSessions: sessionRecs.loadProviderSessions,
    upsertSession: sessionRecs.upsertSession,
    updateSessionTitle: sessionRecs.updateSessionTitle,
    autoTitleSession: sessionRecs.autoTitleSession,
    setSessionView: sessionRecs.setSessionView,
  };

  // Initial health & token check
  useEffect(() => {
    (async () => {
      try {
        const h = await api.health();
        setServerPort(h.port || 12345);
      } catch {
        // ignore
      }
      const saved = getSavedToken();
      if (!saved) return;
      try {
        await api.verifyToken(saved);
        setAuthed(true);
        const meta = await loadMetadata();
        const preferred = selectPreferredProvider(meta);
        if (preferred) {
          setActiveProviderId(preferred.id);
          if (preferred.defaultCwd) setCwdInput(preferred.defaultCwd);
        }
      } catch {
        setAuthed(false);
      }
    })();
  }, [loadMetadata]);

  // Auto-connect when activeProviderId changes for the first time after auth
  useEffect(() => {
    if (
      authed &&
      activeProviderId &&
      !acp.clientRef.current &&
      userStoppedProviderRef.current !== activeProviderId
    ) {
      void acp.connectProvider(activeProviderId);
    }
  }, [authed, activeProviderId, acp.clientRef, acp.connectProvider]);

  const handleUnlock = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setAuthError('');
      try {
        await api.verifyToken(tokenDraft.trim());
        saveToken(tokenDraft.trim());
        setAuthed(true);
        const meta = await loadMetadata();
        const preferred = selectPreferredProvider(meta);
        if (preferred) {
          setActiveProviderId(preferred.id);
          if (preferred.defaultCwd) setCwdInput(preferred.defaultCwd);
        }
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : '访问令牌校验失败');
      }
    },
    [tokenDraft, loadMetadata],
  );

  const handleChangePermissionPolicy = useCallback(
    async (policy: PermissionPolicy) => {
      setSettings((prev) => ({ ...prev, permissionPolicy: policy }));
      try {
        const res = await api.updateSettings({ permissionPolicy: policy });
        setSettings(res.settings);
      } catch (err) {
        acp.appendDiag({
          stream: 'lifecycle',
          text: `更新审批策略失败: ${err instanceof Error ? err.message : String(err)}`,
          ts: Date.now(),
        });
      }
    },
    [acp.appendDiag],
  );

  const handleSelectProvider = useCallback(
    (providerId: string) => {
      userStoppedProviderRef.current = null;
      void acp.connectProvider(providerId);
    },
    [acp.connectProvider],
  );

  const handleSelectSessionClick = useCallback(
    (s: SessionSummary) => {
      void acp.handleSelectSession(s);
    },
    [acp.handleSelectSession],
  );

  const handleSendClick = useCallback(() => {
    void acp.handleSend();
  }, [acp.handleSend]);

  const handleCancelClick = useCallback(() => {
    void acp.handleCancel();
  }, [acp.handleCancel]);

  const handleNewSessionClick = useCallback(() => {
    void acp.createSessionOnAgent();
  }, [acp.createSessionOnAgent]);

  const handleSetConfigOptionClick = useCallback(
    (id: string, v: string, src?: ConfigOptionItem['source']) => {
      void acp.handleSetConfigOption(id, v, src);
    },
    [acp.handleSetConfigOption],
  );

  const handleChangePermissionPolicyClick = useCallback(
    (pol: PermissionPolicy) => {
      void handleChangePermissionPolicy(pol);
    },
    [handleChangePermissionPolicy],
  );

  if (!authed) {
    return (
      <TokenGate
        theme={theme}
        onToggleTheme={toggleTheme}
        serverPort={serverPort}
        tokenDraft={tokenDraft}
        onTokenDraftChange={setTokenDraft}
        authError={authError}
        onSubmit={handleUnlock}
      />
    );
  }

  const activeProvider = providers.find((p) => p.id === activeProviderId);
  const activeSessionObj = sessionRecs.sessions.find((s) => s.sessionId === acp.activeSessionId);
  const isHero = acp.messages.length === 0;

  return (
    <div className="app-frame">
      <Sidebar
        theme={theme}
        onToggleTheme={toggleTheme}
        providers={providers}
        activeProviderId={activeProviderId}
        connState={acp.connState}
        streaming={acp.streaming}
        activeSessionId={acp.activeSessionId}
        activeSessions={sessionRecs.activeSessions}
        archivedSessions={sessionRecs.archivedSessions}
        trashedSessions={sessionRecs.trashedSessions}
        showArchived={sessionRecs.showArchived}
        onToggleShowArchived={sessionRecs.toggleShowArchived}
        sessionView={sessionRecs.sessionView}
        onSessionViewChange={sessionRecs.setSessionView}
        onSelectProvider={handleSelectProvider}
        onStartDraft={acp.handleStartDraft}
        onSelectSession={handleSelectSessionClick}
        onArchiveSession={sessionRecs.handleArchiveSession}
        onUnarchiveSession={sessionRecs.handleUnarchiveSession}
        onTrashSession={sessionRecs.handleTrashSession}
        onRestoreSession={sessionRecs.handleRestoreSession}
        onPurgeSession={sessionRecs.handlePurgeSession}
        onEmptyTrash={sessionRecs.handleEmptyTrash}
        onOpenSettings={openSettings}
      />

      {/* Center Conversation Column (dsh ConversationRoot) */}
      <main className="center-col">
        <header className={`conv-header ${isHero ? 'hero-header' : ''}`}>
          <div className="conv-crumbs">
            <span className="crumb-provider">
              <span
                className={`status-dot ${
                  acp.connState === 'connected' ? 'ok' : acp.connState === 'disconnected' ? 'err' : 'warn'
                }`}
              />
              {activeProvider?.name || activeProviderId || '未选择服务'}
            </span>
            {!isHero && activeSessionObj && (
              <>
                <span className="crumb-sep">/</span>
                <span className="crumb-title">
                  {activeSessionObj.title || acp.activeSessionId?.slice(0, 12)}
                </span>
              </>
            )}
            {acp.connState !== 'connected' && (
              <span
                className={`conn-pill ${acp.connState === 'disconnected' ? 'err' : 'warn'}`}
                title={acp.connDetail}
              >
                {acp.connState === 'connecting'
                  ? '连接中...'
                  : acp.connState === 'reconnecting'
                    ? `重连中 ${acp.connDetail}`
                    : acp.connDetail || '未连接'}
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
                onClick={() => {
                  userStoppedProviderRef.current = null;
                  void acp.connectProvider(activeProviderId);
                }}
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
              style={
                pendingSubagentApprovals > 0
                  ? {
                      borderColor: 'var(--warn)',
                      background: 'var(--warn-soft)',
                      color: 'var(--warn-text)',
                      fontWeight: 700,
                    }
                  : undefined
              }
              onClick={() => setSubagentsOpen(true)}
              title="打开统一子代理调度中心（支持多代理并行派发）"
            >
              <Bot size={13} />
              <span>
                子代理
                {pendingSubagentApprovals > 0
                  ? ` (待审批 ${pendingSubagentApprovals}${runningSubagents > 0 ? ` · ${runningSubagents}` : ''})`
                  : runningSubagents > 0
                    ? ` (${runningSubagents})`
                    : ''}
              </span>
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
              <span>日志{acp.diagEvents.length > 0 ? ` (${acp.diagEvents.length})` : ''}</span>
            </button>
          </div>
        </header>

        <datalist id="fav-cwds">
          {(settings.favoriteCwds || []).map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>

        <ChatView
          messages={acp.messages}
          streaming={acp.streaming}
          connected={acp.connState === 'connected'}
          providerName={activeProvider?.name || acp.agentTitle || activeProviderId}
          sessionId={acp.activeSessionId}
          cwd={cwdInput}
          onCwdChange={setCwdInput}
          chatWidth={chatWidth}
          onChatWidthChange={setChatWidth}
          onChatWidthCommit={persistChatWidth}
          configOptions={acp.configOptions}
          configBusyId={acp.configBusyId}
          permissionPolicy={settings.permissionPolicy}
          usage={acp.usage}
          pendingPermission={
            acp.pendingPerms.find((p) => p.sessionId === acp.activeSessionId) ?? null
          }
          promptText={promptText}
          onPromptTextChange={setPromptText}
          onSend={handleSendClick}
          onCancel={handleCancelClick}
          onNewSession={handleNewSessionClick}
          onSetConfigOption={handleSetConfigOptionClick}
          onChangePermissionPolicy={handleChangePermissionPolicyClick}
          onResolvePermission={acp.handleResolvePermission}
        />

        <DiagnosticsDrawer
          open={diagOpen}
          events={acp.diagEvents}
          onClear={acp.clearDiagEvents}
          onClose={() => setDiagOpen(false)}
        />
      </main>

      {handoffOpen && (
        <HandoffModal
          open={handoffOpen}
          onClose={() => setHandoffOpen(false)}
          sourceProviderId={activeProviderId}
          sourceSessionId={acp.activeSessionId || ''}
          cwd={cwdInput}
          messages={acp.messages}
          providers={providers}
          onApplyHandoff={(targetId, text) => {
            if (targetId && targetId !== activeProviderId) {
              void acp.connectProvider(targetId);
            } else {
              acp.handleStartDraft();
            }
            setPromptText(text);
          }}
          onCompactedNotice={(res) => {
            acp.setMessages((prev) => [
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
      )}

      <SubagentsDrawer
        open={subagentsOpen}
        authenticated={authed}
        onClose={() => setSubagentsOpen(false)}
        defaultCwd={cwdInput}
        activeProviderId={activeProviderId}
        activeSessionId={acp.activeSessionId || ''}
        onRunningCountChange={setRunningSubagents}
        onPendingApprovalCountChange={setPendingSubagentApprovals}
        onSubagentPermSync={acp.handleSubagentPermSync}
        onInsertOutput={(text) => {
          setPromptText((prev) => (prev.trim() ? `${prev}\n\n${text}` : text));
        }}
      />

      {settingsOpen && (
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
          onBeforeProviderDeactivate={(id, reason) => {
            if (id === activeProviderRef.current) {
              userStoppedProviderRef.current = id;
              const label =
                reason === 'deleted'
                  ? '服务已删除'
                  : reason === 'disabled'
                    ? '服务已禁用'
                    : '服务已停止';
              acp.disconnectProvider(label);
              if (reason === 'deleted') {
                setActiveProviderId('');
              }
            }
          }}
          onTokenChanged={(newTok) => {
            setTokenDraft(newTok);
            if (activeProviderId) void acp.connectProvider(activeProviderId);
          }}
        />
      )}
    </div>
  );
}
