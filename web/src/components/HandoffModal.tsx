import React, { useCallback, useEffect, useState } from 'react';
import { ArrowRightLeft, Minimize, RefreshCw, Sparkles, X } from 'lucide-react';
import { api } from '../api';
import {
  ChatTurnItem,
  CompactSessionResult,
  PublicProvider,
  SessionContextStats,
} from '../types';

interface Props {
  open: boolean;
  onClose: () => void;
  sourceProviderId: string;
  sourceSessionId: string;
  cwd: string;
  messages: ChatTurnItem[];
  providers: PublicProvider[];
  onApplyHandoff: (targetProviderId: string, promptText: string) => void;
  onCompactedNotice?: (result: CompactSessionResult) => void;
}

function fmtTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export const HandoffModal: React.FC<Props> = ({
  open,
  onClose,
  sourceProviderId,
  sourceSessionId,
  cwd,
  messages,
  providers,
  onApplyHandoff,
  onCompactedNotice,
}) => {
  const [stats, setStats] = useState<SessionContextStats | null>(null);
  const [compactFocus, setCompactFocus] = useState('');
  const [compactMsg, setCompactMsg] = useState('');
  const [targetProviderId, setTargetProviderId] = useState('');
  const [handoffGoal, setHandoffGoal] = useState('');
  const [handoffText, setHandoffText] = useState('');
  const [handoffTokens, setHandoffTokens] = useState(0);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');

  const availableProviders = providers.filter((p) => p.enabled && p.status.available);

  const loadStats = useCallback(async () => {
    if (!sourceProviderId || !sourceSessionId) {
      setStats(null);
      return;
    }
    try {
      const res = await api.getContextStats(sourceProviderId, sourceSessionId);
      setStats(res.stats);
    } catch {
      setStats(null);
    }
  }, [sourceProviderId, sourceSessionId]);

  const generateHandoff = useCallback(
    async (targetId: string, goalText: string) => {
      if (!sourceProviderId) return;
      setBusy('正在生成交接上下文摘要...');
      setErr('');
      try {
        const turns = messages
          .filter((m) => m.role === 'user' || m.role === 'assistant')
          .map((m) => ({ role: m.role, text: m.text }));
        const res = await api.buildHandoff({
          sourceProviderId,
          sourceSessionId: sourceSessionId || undefined,
          targetProviderId: targetId || undefined,
          cwd: cwd || undefined,
          goal: goalText.trim() || undefined,
          turns: turns.length > 0 ? turns : undefined,
        });
        setHandoffText(res.handoff.promptText);
        setHandoffTokens(res.handoff.estimatedTokens);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy('');
      }
    },
    [sourceProviderId, sourceSessionId, cwd, messages],
  );

  useEffect(() => {
    if (!open) return;
    setCompactMsg('');
    setErr('');
    const fallbackTarget =
      availableProviders.find((p) => p.id !== sourceProviderId)?.id ||
      availableProviders[0]?.id ||
      '';
    const nextTarget = availableProviders.some(
      (p) => p.id === targetProviderId && p.id !== sourceProviderId,
    )
      ? targetProviderId
      : fallbackTarget;
    setTargetProviderId(nextTarget);
    void loadStats();
    void generateHandoff(nextTarget, '');
  }, [open]);

  if (!open) return null;

  const handleCompact = async () => {
    if (!sourceProviderId || !sourceSessionId) return;
    setBusy('正在压缩当前直连会话上下文...');
    setErr('');
    setCompactMsg('');
    try {
      const res = await api.compactContext({
        providerId: sourceProviderId,
        sessionId: sourceSessionId,
        focus: compactFocus.trim() || undefined,
      });
      setStats(res.stats);
      if (res.result.compacted) {
        setCompactMsg(
          `✅ 压缩完成：消息 ${res.result.beforeMessages} → ${res.result.afterMessages} 条，估算 Token ~${fmtTokens(res.result.beforeTokens)} → ~${fmtTokens(res.result.afterTokens)}`,
        );
        onCompactedNotice?.(res.result);
      } else {
        setCompactMsg(`ℹ️ ${res.result.reason || '当前消息较少，暂无需压缩'}`);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };

  const ratioPct = stats ? Math.min(100, Math.round(stats.usageRatio * 100)) : 0;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 780 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 800, fontSize: 15 }}>
            <ArrowRightLeft size={16} />
            <span>上下文控制与跨服务交接（Handoff）</span>
          </div>
          <button className="btn btn-sm" onClick={onClose}>
            <X size={14} /> 关闭
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {err && (
            <div
              style={{
                padding: '8px 12px',
                borderRadius: 10,
                background: 'var(--err-soft)',
                color: 'var(--err-text)',
                fontSize: 12.5,
              }}
            >
              {err}
            </div>
          )}
          {busy && (
            <div
              style={{
                padding: '7px 12px',
                borderRadius: 10,
                background: 'var(--accent-soft)',
                color: 'var(--accent-text)',
                fontSize: 12.5,
              }}
            >
              {busy}
            </div>
          )}

          {/* Context stats card */}
          <div
            style={{
              padding: 14,
              borderRadius: 12,
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-sidebar)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <strong style={{ fontSize: 13 }}>当前会话上下文态势</strong>
                <span className="badge mono">{sourceProviderId || '-'}</span>
                {stats && (
                  <span className={`badge ${stats.mode === 'direct-api' ? 'accent' : ''}`}>
                    {stats.mode === 'direct-api' ? '内置直连（支持内部压缩）' : '外部桥接 CLI（支持外层交接）'}
                  </span>
                )}
              </div>
              <button className="btn btn-sm" onClick={() => void loadStats()}>
                <RefreshCw size={12} /> 刷新指标
              </button>
            </div>

            {stats ? (
              <>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 12 }}>
                  <span>
                    估算占用：<strong>{fmtTokens(stats.reportedUsedTokens ?? stats.estimatedTokens)}</strong> /{' '}
                    {fmtTokens(stats.contextWindow)} tokens（{ratioPct}%）
                  </span>
                  <span>消息数：{stats.messageCount}</span>
                  <span>工具落盘 (Spill)：{stats.spilledCount} 次</span>
                  <span>已压缩：{stats.compactionCount} 次</span>
                </div>
                <div
                  style={{
                    height: 6,
                    borderRadius: 999,
                    background: 'var(--border-subtle)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${ratioPct}%`,
                      height: '100%',
                      background:
                        ratioPct > 80 ? 'var(--err-text)' : ratioPct > 55 ? 'var(--warn-text)' : 'var(--accent)',
                      transition: 'width 200ms ease',
                    }}
                  />
                </div>
                {stats.activeSections.length > 0 && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5 }}>
                    <span style={{ color: 'var(--text-tertiary)' }}>已挂载装配片段：</span>
                    {stats.activeSections.map((s) => (
                      <span key={s} className="badge">
                        {s}
                      </span>
                    ))}
                  </div>
                )}

                {stats.mode === 'direct-api' && (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 }}>
                    <input
                      className="input"
                      style={{ flex: 1, minWidth: 200 }}
                      placeholder="压缩关注重点（可选，如：保留已修改的文件列表与测试结果）"
                      value={compactFocus}
                      onChange={(e) => setCompactFocus(e.target.value)}
                    />
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={!stats.canCompact}
                      onClick={() => void handleCompact()}
                    >
                      <Minimize size={12} /> 立即压缩上下文
                    </button>
                  </div>
                )}
                {compactMsg && (
                  <div style={{ fontSize: 12, color: 'var(--ok-text)' }}>{compactMsg}</div>
                )}
              </>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                当前尚未建立活跃会话，或直接从页面对话记录生成下方交接包。
              </div>
            )}
          </div>

          {/* Cross-provider handoff builder */}
          <div
            style={{
              padding: 14,
              borderRadius: 12,
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-surface)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Sparkles size={14} color="var(--accent)" />
                <strong style={{ fontSize: 13 }}>跨服务会话交接（把当前进展移交给其他代理继续完成）</strong>
              </div>
              <span className="badge mono">约 {fmtTokens(handoffTokens)} tokens</span>
            </div>

            <div className="grid-2">
              <div className="field">
                <label>目标接力服务</label>
                <select
                  className="select"
                  value={targetProviderId}
                  onChange={(e) => setTargetProviderId(e.target.value)}
                >
                  {availableProviders.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}（{p.id}）
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>接力目标说明（可选）</label>
                <input
                  className="input"
                  placeholder="例如：基于以上调研结果，开始编写实现代码并跑单测"
                  value={handoffGoal}
                  onChange={(e) => setHandoffGoal(e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label>交接提示词（可直接微调后带入目标服务）</label>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void generateHandoff(targetProviderId, handoffGoal)}
                >
                  <RefreshCw size={12} /> 重新生成摘要
                </button>
              </div>
              <textarea
                className="textarea mono"
                rows={9}
                value={handoffText}
                onChange={(e) => setHandoffText(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button className="btn" onClick={onClose}>
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={!targetProviderId || !handoffText.trim()}
                onClick={() => {
                  onApplyHandoff(targetProviderId, handoffText);
                  onClose();
                }}
              >
                <ArrowRightLeft size={14} /> 切换至目标服务并填入交接内容
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
