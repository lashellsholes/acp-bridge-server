import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Eye,
  EyeOff,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Puzzle,
  RotateCcw,
  Settings,
  Sparkles,
  SquarePen,
  Sun,
  Trash2,
} from 'lucide-react';
import { PublicProvider, SessionSummary } from '../types';
import { SettingsTabKey } from './SettingsModal';

function loadSavedSidebarWidth(): number {
  try {
    const n = Number(localStorage.getItem('acp_sidebar_width'));
    if (Number.isFinite(n) && n >= 200 && n <= 480) return n;
  } catch {
    // ignore
  }
  return 264;
}

export interface SidebarProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  providers: PublicProvider[];
  activeProviderId: string;
  connState: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  streaming: boolean;
  activeSessionId: string | null;
  activeSessions: SessionSummary[];
  archivedSessions: SessionSummary[];
  trashedSessions: SessionSummary[];
  showArchived: boolean;
  onToggleShowArchived: () => void;
  sessionView: 'list' | 'trash';
  onSessionViewChange: (view: 'list' | 'trash') => void;
  onSelectProvider: (providerId: string) => void;
  onStartDraft: () => void;
  onSelectSession: (session: SessionSummary) => void;
  onArchiveSession: (e: React.MouseEvent, session: SessionSummary) => void;
  onUnarchiveSession: (e: React.MouseEvent, session: SessionSummary) => void;
  onTrashSession: (e: React.MouseEvent, session: SessionSummary) => void;
  onRestoreSession: (e: React.MouseEvent, session: SessionSummary) => void;
  onPurgeSession: (e: React.MouseEvent, session: SessionSummary) => void;
  onEmptyTrash: () => void;
  onOpenSettings: (tab: SettingsTabKey) => void;
}

export const Sidebar: React.FC<SidebarProps> = React.memo(
  ({
    theme,
    onToggleTheme,
    providers,
    activeProviderId,
    connState,
    streaming,
    activeSessionId,
    activeSessions,
    archivedSessions,
    trashedSessions,
    showArchived,
    onToggleShowArchived,
    sessionView,
    onSessionViewChange,
    onSelectProvider,
    onStartDraft,
    onSelectSession,
    onArchiveSession,
    onUnarchiveSession,
    onTrashSession,
    onRestoreSession,
    onPurgeSession,
    onEmptyTrash,
    onOpenSettings,
  }) => {
    const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(false);
    const [sidebarWidth, setSidebarWidth] = useState<number>(loadSavedSidebarWidth);
    const [draggingSidebar, setDraggingSidebar] = useState<boolean>(false);
    const dragCleanupRef = useRef<(() => void) | null>(null);

    useEffect(() => {
      return () => {
        dragCleanupRef.current?.();
        dragCleanupRef.current = null;
      };
    }, []);

    const { readyProviders, unavailableProviders } = useMemo(() => {
      const enabled = providers.filter((p) => p.enabled);
      return {
        readyProviders: enabled.filter((p) => p.status.running || p.status.available),
        unavailableProviders: enabled.filter((p) => !p.status.running && !p.status.available),
      };
    }, [providers]);

    const handleStartSidebarResize = (e: React.PointerEvent<HTMLDivElement>) => {
      if (sidebarCollapsed) return;
      e.preventDefault();
      dragCleanupRef.current?.();
      const startX = e.clientX;
      const startW = sidebarWidth;
      let latestW = startW;
      setDraggingSidebar(true);
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';

      const cleanupDrag = () => {
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        if (dragCleanupRef.current === cleanupDrag) {
          dragCleanupRef.current = null;
        }
      };

      const persistSidebarWidth = (finalW: number) => {
        setSidebarWidth(finalW);
        setDraggingSidebar(false);
        try {
          localStorage.setItem('acp_sidebar_width', String(finalW));
        } catch {
          // ignore
        }
      };

      const onMove = (ev: PointerEvent) => {
        latestW = Math.max(200, Math.min(480, Math.round(startW + (ev.clientX - startX))));
        setSidebarWidth(latestW);
      };
      const onUp = (ev: PointerEvent) => {
        const finalW = Math.max(200, Math.min(480, Math.round(startW + (ev.clientX - startX))));
        cleanupDrag();
        persistSidebarWidth(finalW);
      };
      const onCancel = () => {
        cleanupDrag();
        persistSidebarWidth(latestW);
      };

      dragCleanupRef.current = cleanupDrag;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    };

    const renderProviderButton = (p: PublicProvider) => (
      <button
        key={p.id}
        className={`nav-row ${p.id === activeProviderId ? 'active' : ''}`}
        onClick={() => onSelectProvider(p.id)}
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
      <>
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
                  onClick={onStartDraft}
                  title="新建会话"
                >
                  <SquarePen size={17} />
                </button>
                <button
                  className="icon-btn"
                  onClick={() => {
                    setSidebarCollapsed(false);
                    onSessionViewChange('trash');
                  }}
                  title={`回收站 (${trashedSessions.length})`}
                >
                  <Trash2 size={17} />
                </button>
              </div>
              <div className="rail-foot">
                <button
                  className="icon-btn"
                  onClick={onToggleTheme}
                  title={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'}
                >
                  {theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}
                </button>
                <button
                  className="icon-btn"
                  onClick={() => onOpenSettings('plugins')}
                  title="插件管理（Cordis）"
                >
                  <Puzzle size={17} />
                </button>
                <button
                  className="icon-btn"
                  onClick={() => onOpenSettings('providers')}
                  title="设置与服务管理"
                >
                  <Settings size={17} />
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="sidebar-top">
                <button className="brand-btn" onClick={onStartDraft} title="新建会话">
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
                onClick={onStartDraft}
              >
                <SquarePen size={15} />
                <span>新建会话</span>
              </button>

              <div className="sidebar-scroll">
                <div className="sidebar-group">
                  <div className="sidebar-group-head">
                    <span>服务列表</span>
                    <button className="link-btn" onClick={() => onOpenSettings('providers')}>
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
                      <button className="link-btn danger" onClick={onEmptyTrash}>
                        清空
                      </button>
                    )}
                  </div>

                  <div className="session-filter-bar">
                    {sessionView === 'list' ? (
                      <>
                        <button
                          className={`session-pill ${showArchived ? 'active' : ''}`}
                          onClick={onToggleShowArchived}
                          title={showArchived ? '点击隐藏已存档会话' : '点击显示已存档会话'}
                        >
                          {showArchived ? <EyeOff size={11} /> : <Eye size={11} />}
                          <span>
                            {showArchived ? '隐藏存档' : '已存档'} ({archivedSessions.length})
                          </span>
                        </button>
                        <button
                          className="session-pill"
                          onClick={() => onSessionViewChange('trash')}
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
                        onClick={() => onSessionViewChange('list')}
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
                                onClick={(e) => onRestoreSession(e, s)}
                              >
                                <RotateCcw size={13} />
                              </button>
                              <button
                                className="icon-act danger"
                                title="彻底删除（不可恢复）"
                                onClick={(e) => onPurgeSession(e, s)}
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
                              onClick={() => onSelectSession(s)}
                            >
                              <div className="nav-row-main">
                                <div className="nav-row-title">{s.title || s.sessionId.slice(0, 12)}</div>
                                <div className="nav-row-sub mono">{s.cwd}</div>
                              </div>
                              <div className="session-actions">
                                <button
                                  className="icon-act"
                                  title="存档会话（存档后才可删除）"
                                  onClick={(e) => onArchiveSession(e, s)}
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
                                  onClick={() => onSelectSession(s)}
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
                                      onClick={(e) => onUnarchiveSession(e, s)}
                                    >
                                      <ArchiveRestore size={13} />
                                    </button>
                                    <button
                                      className="icon-act danger"
                                      title="删除到回收站"
                                      onClick={(e) => onTrashSession(e, s)}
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
                <button className="sidebar-foot-btn" onClick={() => onOpenSettings('providers')}>
                  <Settings size={15} />
                  <span>设置与服务管理</span>
                </button>
                <button
                  className="icon-btn"
                  onClick={() => onOpenSettings('plugins')}
                  title="插件管理（Cordis）"
                >
                  <Puzzle size={16} />
                </button>
                <button
                  className="icon-btn"
                  onClick={onToggleTheme}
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
      </>
    );
  },
);
