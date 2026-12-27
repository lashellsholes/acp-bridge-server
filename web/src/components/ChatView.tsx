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
import { ChatTurnItem, ConfigOptionItem, PendingPermission } from '../types';

interface Props {
  messages: ChatTurnItem[];
  streaming: boolean;
  connected: boolean;
  sessionId: string | null;
  cwd: string;
  configOptions: ConfigOptionItem[];
  usage: { used: number; size: number } | null;
  pendingPermission: PendingPermission | null;
  promptText: string;
  onPromptTextChange: (v: string) => void;
  onSend: () => void;
  onCancel: () => void;
  onSetConfigOption: (configId: string, value: string) => void;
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
  usage,
  pendingPermission,
  promptText,
  onPromptTextChange,
  onSend,
  onCancel,
  onSetConfigOption,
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
          {configOptions.map((opt) =>
            opt.type === 'select' && opt.options?.length ? (
              <label key={opt.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                <span style={{ color: 'var(--muted)' }}>{opt.name}:</span>
                <select
                  className="select"
                  style={{ padding: '3px 7px', fontSize: 12 }}
                  value={String(opt.currentValue)}
                  disabled={streaming}
                  onChange={(e) => onSetConfigOption(opt.id, e.target.value)}
                >
                  {opt.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null,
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
              在左侧选择任意已登录的外部 ACP CLI（Gemini / Devin / Codex / Cursor / DSH / OpenCode）
              或内置直连 API Provider，输入提示词即可开始对话。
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
