import React, { useCallback, useEffect, useState } from 'react';
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerDownLeft,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api, getSavedToken } from '../api';
import {
  SubagentOrchestratorOptions,
  SubagentRunRecord,
  SubagentTargetProvider,
} from '../types';

interface Props {
  open: boolean;
  onClose: () => void;
  defaultCwd: string;
  activeProviderId: string;
  activeSessionId: string;
  onInsertOutput: (text: string) => void;
  onRunningCountChange?: (count: number) => void;
}

interface DraftTaskRow {
  key: string;
  role: string;
  providerId: string;
  readonly: boolean;
  task: string;
}

const STATUS_META: Record<SubagentRunRecord['status'], { label: string; cls: string }> = {
  queued: { label: '排队中', cls: '' },
  running: { label: '运行中', cls: 'accent' },
  completed: { label: '已完成', cls: 'ok' },
  failed: { label: '执行失败', cls: 'warn' },
  cancelled: { label: '已取消', cls: '' },
};

function makeDraftRow(defaultProvider: string, index: number): DraftTaskRow {
  return {
    key: `row_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    role: index === 0 ? '代码调研员' : index === 1 ? '方案评审员' : `子代理 #${index + 1}`,
    providerId: defaultProvider,
    readonly: true,
    task: '',
  };
}

export const SubagentsDrawer: React.FC<Props> = ({
  open,
  onClose,
  defaultCwd,
  activeProviderId,
  activeSessionId,
  onInsertOutput,
  onRunningCountChange,
}) => {
  const [runs, setRuns] = useState<SubagentRunRecord[]>([]);
  const [targets, setTargets] = useState<SubagentTargetProvider[]>([]);
  const [options, setOptions] = useState<SubagentOrchestratorOptions | null>(null);
  const [drafts, setDrafts] = useState<DraftTaskRow[]>([]);
  const [cwdInput, setCwdInput] = useState(defaultCwd);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');

  useEffect(() => {
    if (defaultCwd) setCwdInput(defaultCwd);
  }, [defaultCwd]);

  useEffect(() => {
    const activeCnt = runs.filter((r) => r.status === 'running' || r.status === 'queued').length;
    onRunningCountChange?.(activeCnt);
  }, [runs, onRunningCountChange]);

  const loadSnapshot = useCallback(async () => {
    try {
      const res = await api.getSubagents(60);
      setRuns(res.runs);
      setTargets(res.targets);
      setOptions(res.options);
      setDrafts((prev) =>
        prev.length > 0 ? prev : [makeDraftRow(res.targets[0]?.id || activeProviderId || '', 0)],
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [activeProviderId]);

  // Subscribe to pure HTTP SSE stream while drawer is open
  useEffect(() => {
    if (!open) return;
    setErr('');
    void loadSnapshot();

    const controller = new AbortController();
    const token = getSavedToken();

    const pump = async () => {
      try {
        const res = await fetch('/api/subagents/events', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: controller.signal,
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let curEvent = 'message';
        let curData: string[] = [];

        const flush = () => {
          if (!curData.length) return;
          const raw = curData.join('\n');
          try {
            const parsed = JSON.parse(raw);
            if (curEvent === 'snapshot' && Array.isArray(parsed.runs)) {
              setRuns(parsed.runs);
              if (Array.isArray(parsed.targets)) setTargets(parsed.targets);
              if (parsed.options) setOptions(parsed.options);
            } else if (curEvent === 'subagent' && parsed?.id) {
              setRuns((prev) => {
                const idx = prev.findIndex((r) => r.id === parsed.id);
                if (idx >= 0) {
                  const next = [...prev];
                  next[idx] = parsed;
                  return next;
                }
                return [parsed, ...prev];
              });
            }
          } catch {
            // ignore malformed frame
          }
          curEvent = 'message';
          curData = [];
        };

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const rawLine of lines) {
            const line = rawLine.replace(/\r$/, '');
            if (line === '') flush();
            else if (line.startsWith(':')) continue;
            else if (line.startsWith('event:')) curEvent = line.slice(6).trim();
            else if (line.startsWith('data:')) curData.push(line.slice(5).trimStart());
          }
        }
      } catch {
        // stream closed on unmount
      }
    };
    void pump();

    return () => {
      controller.abort();
    };
  }, [open, loadSnapshot]);

  if (!open) return null;

  const handleDispatch = async () => {
    const valid = drafts.filter((d) => d.task.trim());
    if (!valid.length) {
      setErr('请至少填写一条子代理任务描述');
      return;
    }
    setErr('');
    setBusy(`正在并行派发 ${valid.length} 个子代理...`);
    try {
      const res = await api.spawnSubagents(
        valid.map((d) => ({
          role: d.role.trim() || undefined,
          task: d.task.trim(),
          providerId: d.providerId || undefined,
          cwd: cwdInput.trim() || undefined,
          parentProviderId: activeProviderId || undefined,
          parentSessionId: activeSessionId || undefined,
          readonly: d.readonly,
        })),
      );
      setExpandedIds((prev) => {
        const next = { ...prev };
        for (const r of res.runs) next[r.id] = true;
        return next;
      });
      setDrafts([makeDraftRow(targets[0]?.id || activeProviderId || '', 0)]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(''), 1500);
    } catch {
      // ignore
    }
  };

  const runningCnt = runs.filter((r) => r.status === 'running' || r.status === 'queued').length;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 920 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 800, fontSize: 15 }}>
            <Bot size={16} />
            <span>统一子代理调度中心（异构多代理并行编排）</span>
            {runningCnt > 0 && (
              <span className="badge accent">
                <span className="dot ok" /> {runningCnt} 个执行中
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button className="btn btn-sm" onClick={() => void loadSnapshot()}>
              <RefreshCw size={12} /> 刷新
            </button>
            <button
              className="btn btn-sm"
              onClick={async () => {
                await api.clearFinishedSubagents();
                await loadSnapshot();
              }}
            >
              清理已完成
            </button>
            <button className="btn btn-sm" onClick={onClose}>
              <X size={14} /> 关闭
            </button>
          </div>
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

          {/* Parallel subagent dispatcher */}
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
                <strong style={{ fontSize: 13 }}>派发子代理任务（可同时分配给多个不同服务并行运行）</strong>
                {options && (
                  <span className="badge">最大并发：{options.maxConcurrent}</span>
                )}
              </div>
              <button
                className="btn btn-sm"
                onClick={() =>
                  setDrafts((prev) => [
                    ...prev,
                    makeDraftRow(targets[prev.length % Math.max(1, targets.length)]?.id || '', prev.length),
                  ])
                }
              >
                <Plus size={12} /> 添加并行子任务
              </button>
            </div>

            <div className="field">
              <label>工作区目录</label>
              <input
                className="input mono"
                value={cwdInput}
                onChange={(e) => setCwdInput(e.target.value)}
                placeholder="/home/yser/Projects"
              />
            </div>

            {drafts.map((row, idx) => (
              <div
                key={row.key}
                style={{
                  padding: 10,
                  borderRadius: 10,
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--bg-surface)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <input
                    className="input"
                    style={{ width: 150 }}
                    placeholder="角色名称"
                    value={row.role}
                    onChange={(e) =>
                      setDrafts((prev) =>
                        prev.map((d) => (d.key === row.key ? { ...d, role: e.target.value } : d)),
                      )
                    }
                  />
                  <select
                    className="select"
                    style={{ flex: 1, minWidth: 180 }}
                    value={row.providerId}
                    onChange={(e) =>
                      setDrafts((prev) =>
                        prev.map((d) => (d.key === row.key ? { ...d, providerId: e.target.value } : d)),
                      )
                    }
                  >
                    {targets.length === 0 ? (
                      <option value="">（无可用目标服务）</option>
                    ) : (
                      targets.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}（{t.id} · {t.kind === 'direct-api' ? '内置直连' : '外部 CLI'}）
                        </option>
                      ))
                    )}
                  </select>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={row.readonly}
                      onChange={(e) =>
                        setDrafts((prev) =>
                          prev.map((d) => (d.key === row.key ? { ...d, readonly: e.target.checked } : d)),
                        )
                      }
                    />
                    只读模式
                  </label>
                  {drafts.length > 1 && (
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() => setDrafts((prev) => prev.filter((d) => d.key !== row.key))}
                      title="移除此子任务"
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
                <textarea
                  className="textarea"
                  rows={2}
                  placeholder={`子任务 #${idx + 1}：清晰描述该子代理需要调研、实现或审查的目标...`}
                  value={row.task}
                  onChange={(e) =>
                    setDrafts((prev) =>
                      prev.map((d) => (d.key === row.key ? { ...d, task: e.target.value } : d)),
                    )
                  }
                />
              </div>
            ))}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                className="btn btn-primary"
                disabled={targets.length === 0 || !drafts.some((d) => d.task.trim())}
                onClick={() => void handleDispatch()}
              >
                <Play size={13} /> 并行派发执行（{drafts.filter((d) => d.task.trim()).length}）
              </button>
            </div>
          </div>

          {/* Live subagent run list */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text-secondary)' }}>
              子代理执行记录（实时 SSE 推送 · 共 {runs.length} 条）
            </div>

            {runs.length === 0 ? (
              <div
                style={{
                  padding: 20,
                  borderRadius: 12,
                  border: '1px dashed var(--border-default)',
                  textAlign: 'center',
                  fontSize: 12.5,
                  color: 'var(--text-tertiary)',
                }}
              >
                暂无子代理任务。你可以在上方直接派发（支持同时调度 agy / codex / dsh / 直连接口），也可以在内置直连对话中让模型自主调用 `spawn_subagent`。
              </div>
            ) : (
              runs.map((run) => {
                const st = STATUS_META[run.status] || { label: run.status, cls: '' };
                const isOpen = Boolean(expandedIds[run.id]);
                return (
                  <div
                    key={run.id}
                    className="card-row"
                    style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        justifyContent: 'space-between',
                        gap: 10,
                        cursor: 'pointer',
                      }}
                      onClick={() =>
                        setExpandedIds((prev) => ({ ...prev, [run.id]: !prev[run.id] }))
                      }
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          <strong>{run.role}</strong>
                          <span className="badge mono">{run.providerId}</span>
                          <span className={`badge ${st.cls}`}>
                            {run.status === 'running' && <span className="dot ok" />} {st.label}
                          </span>
                          <span className="badge">{run.readonly ? '只读' : '可写'}</span>
                          {run.toolCalls.length > 0 && (
                            <span className="badge">工具调用 {run.toolCalls.length}</span>
                          )}
                          {run.durationMs !== null && run.durationMs !== undefined && (
                            <span className="mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                              {(run.durationMs / 1000).toFixed(1)}s
                            </span>
                          )}
                        </div>
                        <div
                          style={{
                            fontSize: 12,
                            color: 'var(--text-secondary)',
                            marginTop: 4,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          任务：{run.task}
                        </div>
                        {run.error && (
                          <div style={{ fontSize: 11.5, color: 'var(--err-text)', marginTop: 3 }}>
                            错误：{run.error}
                          </div>
                        )}
                      </div>

                      <div
                        style={{ display: 'flex', gap: 5, flexShrink: 0 }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {(run.status === 'running' || run.status === 'queued') && (
                          <button
                            className="btn btn-sm btn-danger"
                            onClick={() => void api.cancelSubagent(run.id)}
                          >
                            <Square size={11} /> 取消
                          </button>
                        )}
                        {run.output && (
                          <>
                            <button
                              className="btn btn-sm"
                              onClick={() => void handleCopy(run.id, run.output)}
                            >
                              {copiedId === run.id ? <Check size={12} /> : <Copy size={12} />} 复制
                            </button>
                            <button
                              className="btn btn-sm btn-primary"
                              title="将子代理结果插入主对话输入框"
                              onClick={() => {
                                onInsertOutput(
                                  `[子代理「${run.role} / ${run.providerId}」汇报结果]\n${run.output}\n`,
                                );
                                onClose();
                              }}
                            >
                              <CornerDownLeft size={12} /> 引用到对话
                            </button>
                          </>
                        )}
                        {run.status !== 'running' && run.status !== 'queued' && (
                          <button
                            className="btn btn-sm"
                            onClick={async () => {
                              await api.deleteSubagent(run.id);
                              await loadSnapshot();
                            }}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    </div>

                    {isOpen && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4 }}>
                        {run.toolCalls.length > 0 && (
                          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                            {run.toolCalls.map((tc, i) => (
                              <span key={i} className="badge mono">
                                {tc.name} ({tc.status})
                              </span>
                            ))}
                          </div>
                        )}
                        {run.thought && (
                          <details>
                            <summary style={{ fontSize: 11.5, color: 'var(--text-tertiary)', cursor: 'pointer' }}>
                              查看思考过程（{run.thought.length} 字符）
                            </summary>
                            <pre
                              className="code-block-plain"
                              style={{ maxHeight: 160, marginTop: 4, fontSize: 11.5 }}
                            >
                              {run.thought}
                            </pre>
                          </details>
                        )}
                        <pre
                          className="code-block-plain"
                          style={{
                            maxHeight: 300,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            fontSize: 12,
                            margin: 0,
                          }}
                        >
                          {run.output || (run.status === 'running' ? '正在等待子代理输出...' : '（无文本输出）')}
                        </pre>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
