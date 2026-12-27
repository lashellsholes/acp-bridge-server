import React, { useEffect, useRef } from 'react';
import {
  CheckCircle2,
  Loader2,
  Send,
  ShieldAlert,
  Square,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import {
  ChatTurnItem,
  ConfigOptionItem,
  ConfigSelectChoice,
  ConfigSelectGroup,
  ConfigSelectOptionEntry,
  PendingPermission,
  PermissionPolicy,
} from '../types';

function isOptionGroup(entry: ConfigSelectOptionEntry): entry is ConfigSelectGroup {
  return 'options' in entry && Array.isArray((entry as ConfigSelectGroup).options);
}

function findChoiceDescription(options: ConfigSelectOptionEntry[] | undefined, value: string): string {
  if (!options) return '';
  for (const entry of options) {
    if (isOptionGroup(entry)) {
      const hit = entry.options.find((o) => o.value === value);
      if (hit?.description) return hit.description;
    } else if (entry.value === value && entry.description) {
      return entry.description;
    }
  }
  return '';
}

function getConfigLabel(opt: ConfigOptionItem): string {
  const cat = (opt.category || opt.id || '').toLowerCase();
  if (cat === 'model') return '模型';
  if (cat === 'thought_level' || cat === 'reasoning_effort' || cat.includes('effort')) return 'Effort';
  if (cat === 'mode') return '权限模式';
  if (cat === 'collaboration_mode') return '协作';
  if (cat === 'tools_mode') return '工具模式';
  return opt.name || opt.id;
}

interface Props {
  messages: ChatTurnItem[];
  streaming: boolean;
  connected: boolean;
  sessionId: string | null;
  cwd: string;
  configOptions: ConfigOptionItem[];
  configBusyId: string;
  permissionPolicy: PermissionPolicy;
  usage: { used: number; size: number } | null;
  pendingPermission: PendingPermission | null;
  promptText: string;
  onPromptTextChange: (v: string) => void;
  onSend: () => void;
  onCancel: () => void;
  onNewSession: () => void;
  onSetConfigOption: (configId: string, value: string, source?: ConfigOptionItem['source']) => void;
  onChangePermissionPolicy: (policy: PermissionPolicy) => void;
  onResolvePermission: (optionId: string | null) => void;
  onToggleDiag: () => void;
  diagCount: number;
}

function renderFormattedText(text: string): React.ReactNode {
  if (!text) return null;
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('```') && part.endsWith('```')) {
      const inner = part.slice(3, -3);
      const nl = inner.indexOf('\n');
      const code = nl >= 0 ? inner.slice(nl + 1) : inner;
      return (
        <pre key={idx} className="code-block">
          <code>{code}</code>
        </pre>
      );
    }
    const inlineParts = part.split(/(`[^`\n]+`)/g);
    return (
      <span key={idx}>
        {inlineParts.map((seg, sIdx) =>
          seg.startsWith('`') && seg.endsWith('`') ? (
            <code key={sIdx} className="inline-code">
              {seg.slice(1, -1)}
            </code>
          ) : (
            <React.Fragment key={sIdx}>{seg}</React.Fragment>
          ),
        )}
      </span>
    );
  });
}

export const ChatView: React.FC<Props> = ({
  messages,
  streaming,
  connected,
  sessionId,
  cwd,
  configOptions,
  configBusyId,
  permissionPolicy,
  usage,
  pendingPermission,
  promptText,
  onPromptTextChange,
  onSend,
  onCancel,
  onNewSession,
  onSetConfigOption,
  onChangePermissionPolicy,
  onResolvePermission,
  onToggleDiag,
  diagCount,
}) => {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, pendingPermission]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!streaming && connected && promptText.trim()) onSend();
    }
  };

  const renderConfigDropdown = (opt: ConfigOptionItem) => {
    if (opt.type !== 'select' || !opt.options?.length) return null;
    const curVal = String(opt.currentValue ?? '');
    const tip = findChoiceDescription(opt.options, curVal) || opt.description || opt.name;
    return (
      <label key={opt.id} className="ctrl-pill" title={tip}>
        <span className="ctrl-pill-label">{getConfigLabel(opt)}</span>
        <select
          className="ctrl-pill-select"
          value={curVal}
          disabled={streaming || configBusyId === opt.id}
          onChange={(e) => onSetConfigOption(opt.id, e.target.value, opt.source)}
        >
          {opt.options.map((entry, idx) =>
            isOptionGroup(entry) ? (
              <optgroup key={entry.group || idx} label={entry.name}>
                {entry.options.map((o: ConfigSelectChoice) => (
                  <option key={o.value} value={o.value} title={o.description || undefined}>
                    {o.name}
                  </option>
                ))}
              </optgroup>
            ) : (
              <option key={entry.value} value={entry.value} title={entry.description || undefined}>
                {entry.name}
              </option>
            ),
          )}
        </select>
      </label>
    );
  };

  return (
    <>
      <div className="chat-subbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="badge mono">{sessionId ? `Session: ${sessionId.slice(0, 14)}` : '未创建会话'}</span>
          {cwd && (
            <span className="badge mono" title={cwd}>
              📁 {cwd}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {usage && usage.size > 0 && (
            <span className="badge mono">
              Tokens: {usage.used.toLocaleString()} / {usage.size.toLocaleString()}
            </span>
          )}
          <button className="btn btn-sm" onClick={onToggleDiag}>
            <Terminal size={12} /> 诊断日志 ({diagCount})
          </button>
        </div>
      </div>

      <div className="chat-messages">
        {messages.length === 0 && (
          <div
            style={{
              margin: 'auto',
              textAlign: 'center',
              color: 'var(--muted)',
              maxWidth: 520,
              lineHeight: 1.7,
            }}
          >
            <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--text)', marginBottom: 6 }}>
              ACP Bridge & Direct-API Server 已就绪
            </div>
            <div>
              在左侧选择已登录的外部 ACP CLI（Antigravity `agy` / Codex / DSH / Gemini / Devin / Cursor / OpenCode）
              或内置直连 API Provider，直接在下方切换模型、Effort 与权限模式后开始对话。
            </div>
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id} className={`msg-card ${m.role}`}>
            <div className="msg-header">
              <span>{m.role === 'user' ? '👤 你' : m.role === 'assistant' ? '🤖 Agent' : 'ℹ️ 系统'}</span>
              <span className="mono" style={{ fontWeight: 500 }}>
                {m.stopReason ? `[${m.stopReason}] ` : ''}
                {new Date(m.ts).toLocaleTimeString()}
              </span>
            </div>

            {m.thought && (
              <details className="thought-box" open={streaming && m === messages[messages.length - 1]}>
                <summary>💭 思考过程 ({m.thought.length} 字)</summary>
                <div style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{m.thought}</div>
              </details>
            )}

            {m.toolCalls && m.toolCalls.length > 0 && (
              <div style={{ marginBottom: 8 }}>
                {m.toolCalls.map((tc) => (
                  <details key={tc.toolCallId} className="tool-card">
                    <summary className="tool-card-head" style={{ cursor: 'pointer', listStyle: 'none' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Wrench size={12} />
                        <strong>{tc.title || tc.toolCallId}</strong>
                      </span>
                      <span
                        className={`badge ${
                          tc.status === 'completed'
                            ? 'ok'
                            : tc.status === 'failed'
                              ? 'err'
                              : 'warn'
                        }`}
                      >
                        {tc.status === 'completed' && <CheckCircle2 size={11} />}
                        {tc.status === 'failed' && <XCircle size={11} />}
                        {(tc.status === 'pending' || tc.status === 'in_progress') && (
                          <Loader2 size={11} />
                        )}
                        {tc.status}
                      </span>
                    </summary>
                    {tc.rawInput !== undefined && (
                      <pre className="code-block" style={{ fontSize: 11.5, marginTop: 6 }}>
                        {typeof tc.rawInput === 'string'
                          ? tc.rawInput
                          : JSON.stringify(tc.rawInput, null, 2)}
                      </pre>
                    )}
                    {tc.outputText && (
                      <pre className="code-block" style={{ fontSize: 11.5, color: '#a7f3d0' }}>
                        {tc.outputText}
                      </pre>
                    )}
                  </details>
                ))}
              </div>
            )}

            <div className="msg-body">{renderFormattedText(m.text)}</div>
          </div>
        ))}
        <div ref={bottomRef} />
      </div>

      {pendingPermission && (
        <div style={{ padding: '0 22px' }}>
          <div className="perm-banner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 700, color: '#fbbf24' }}>
              <ShieldAlert size={16} />
              Agent 请求执行权限：{pendingPermission.toolCall.title || pendingPermission.toolCall.toolCallId}
            </div>
            {pendingPermission.toolCall.rawInput !== undefined && (
              <pre className="code-block" style={{ maxHeight: 140, margin: '8px 0', fontSize: 11.5 }}>
                {JSON.stringify(pendingPermission.toolCall.rawInput, null, 2)}
              </pre>
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
              {pendingPermission.options.map((opt) => (
                <button
                  key={opt.optionId}
                  className={`btn btn-sm ${
                    opt.kind?.startsWith('allow') ? 'btn-primary' : 'btn-danger'
                  }`}
                  onClick={() => onResolvePermission(opt.optionId)}
                >
                  {opt.name}
                </button>
              ))}
              <button className="btn btn-sm" onClick={() => onResolvePermission(null)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="composer-wrap">
        <div className="composer-toolbar">
          {configOptions.map(renderConfigDropdown)}
          {connected && !sessionId && (
            <button className="btn btn-sm" onClick={onNewSession}>
              初始化会话以加载模型/Effort 选项
            </button>
          )}
          <label
            className="ctrl-pill"
            title="当 Agent 发起 session/request_permission 工具权限审批时，客户端的默认处理策略"
          >
            <span className="ctrl-pill-label">审批</span>
            <select
              className="ctrl-pill-select"
              value={permissionPolicy}
              onChange={(e) => onChangePermissionPolicy(e.target.value as PermissionPolicy)}
            >
              <option value="ask">每次询问</option>
              <option value="allow-readonly">只读自动放行</option>
              <option value="allow-all">全部自动放行</option>
            </select>
          </label>
        </div>
        <div className="composer-inner">
          <textarea
            className="textarea"
            placeholder={
              connected
                ? '输入任务或问题（Enter 发送，Shift+Enter 换行）...'
                : '请先连接左侧任意 Provider...'
            }
            disabled={!connected}
            value={promptText}
            onChange={(e) => onPromptTextChange(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          {streaming ? (
            <button className="btn btn-danger" style={{ height: 44 }} onClick={onCancel}>
              <Square size={14} /> 停止
            </button>
          ) : (
            <button
              className="btn btn-primary"
              style={{ height: 44 }}
              disabled={!connected || !promptText.trim()}
              onClick={onSend}
            >
              <Send size={14} /> 发送
            </button>
          )}
        </div>
      </div>
    </>
  );
};
