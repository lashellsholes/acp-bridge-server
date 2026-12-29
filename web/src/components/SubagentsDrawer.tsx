import React, { useCallback, useEffect, useRef, useState } from 'react';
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
  ShieldAlert,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api, getSavedToken } from '../api';
import { classifyPermissionOption } from '../../../server/src/permission-classify';
import { delayWithAbort, iterSseEvents } from '../../../server/src/sse';
import {
  applySubagentDelta,
  applySubagentRecord,
  applySubagentSnapshot,
} from '../subagent-merge';
import {
  SubagentOrchestratorOptions,
  SubagentRunRecord,
  SubagentTargetProvider,
} from '../types';

interface Props {
  open: boolean;
  authenticated?: boolean;
  onClose: () => void;
  defaultCwd: string;
  activeProviderId: string;
  activeSessionId: string;
  onInsertOutput: (text: string) => void;
  onRunningCountChange?: (count: number) => void;
  onPendingApprovalCountChange?: (count: number) => void;
  onSubagentPermSync?: (runId: string, activeRequestId: string | null) => void;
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

function inferPermissionDecision(opt: { optionId: string; kind?: string }): 'allow' | 'reject' | 'cancel' {
  const cls = classifyPermissionOption(opt);
  if (cls === 'allow_once' || cls === 'allow_always') return 'allow';
  if (cls === 'cancel') return 'cancel';
  return 'reject';
}

function formatRawInputSnippet(rawInput: unknown, maxChars: number): string {
  if (rawInput === undefined || rawInput === null) return '';
  let text = '';
  if (typeof rawInput === 'string') {
    text = rawInput.trim();
  } else {
    try {
      text = JSON.stringify(rawInput, null, 2);
    } catch {
      text = String(rawInput);
    }
  }
  if (!text || text === '{}' || text === '[]') return '';
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

export const SubagentsDrawer: React.FC<Props> = ({
  open,
  authenticated,
  onClose,
  defaultCwd,
  activeProviderId,
  activeSessionId,
  onInsertOutput,
  onRunningCountChange,
  onPendingApprovalCountChange,
  onSubagentPermSync,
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
  const [submittingPermIds, setSubmittingPermIds] = useState<Record<string, boolean>>({});
  const [permErrors, setPermErrors] = useState<Record<string, string>>({});
  const [loadingDetailIds, setLoadingDetailIds] = useState<Record<string, boolean>>({});
  const activeProviderIdRef = useRef(activeProviderId);
  activeProviderIdRef.current = activeProviderId;
  const onSubagentPermSyncRef = useRef(onSubagentPermSync);
  onSubagentPermSyncRef.current = onSubagentPermSync;
  const detailFetchPromisesRef = useRef<Map<string, Promise<SubagentRunRecord | null>>>(new Map());
  const failedDetailSeqRef = useRef<Map<string, number>>(new Map());

  const runningCnt = runs.filter((r) => r.status === 'running' || r.status === 'queued').length;
  const pendingApprovalCnt = runs.filter((r) => Boolean(r.pendingPermission)).length;

  useEffect(() => {
    if (defaultCwd) setCwdInput(defaultCwd);
  }, [defaultCwd]);

  useEffect(() => {
    onRunningCountChange?.(runningCnt);
  }, [runningCnt, onRunningCountChange]);

  useEffect(() => {
    onPendingApprovalCountChange?.(pendingApprovalCnt);
  }, [pendingApprovalCnt, onPendingApprovalCountChange]);

  const ensureRunDetail = useCallback(async (runId: string): Promise<SubagentRunRecord | null> => {
    const existingPromise = detailFetchPromisesRef.current.get(runId);
    if (existingPromise) return existingPromise;

    setLoadingDetailIds((prev) => ({ ...prev, [runId]: true }));
    const reqPromise = (async (): Promise<SubagentRunRecord | null> => {
      try {
        const res = await api.getSubagent(runId);
        if (res?.run) {
          failedDetailSeqRef.current.delete(runId);
          setRuns((prev) => applySubagentRecord(prev, res.run));
          return res.run;
        }
        return null;
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
        return null;
      } finally {
        detailFetchPromisesRef.current.delete(runId);
        setLoadingDetailIds((prev) => {
          if (!prev[runId]) return prev;
          const next = { ...prev };
          delete next[runId];
          return next;
        });
      }
    })();

    detailFetchPromisesRef.current.set(runId, reqPromise);
    return reqPromise;
  }, []);

  const loadSnapshot = useCallback(async () => {
    try {
      failedDetailSeqRef.current.clear();
      const res = await api.listSubagents(60, 'summary');
      setRuns((prev) => applySubagentSnapshot(prev, res.runs));
      setTargets(res.targets);
      setOptions(res.options);
      setDrafts((prev) =>
        prev.length > 0
          ? prev
          : [makeDraftRow(res.targets[0]?.id || activeProviderIdRef.current || '', 0)],
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const shouldSubscribe = open || Boolean(authenticated) || runningCnt > 0 || pendingApprovalCnt > 0;
  const sseFormat: 'delta' | 'summary' = open ? 'delta' : 'summary';

  useEffect(() => {
    if (open) {
      setErr('');
    }
  }, [open]);

  // Lazily hydrate any expanded large terminal summaryOnly cards cleanly in an effect (never inside setRuns)
  useEffect(() => {
    if (!open || sseFormat !== 'delta') return;
    for (const r of runs) {
      if (!r.summaryOnly || !expandedIds[r.id]) continue;
      const curSeq = typeof r.broadcastSeq === 'number' ? r.broadcastSeq : -1;
      if (failedDetailSeqRef.current.get(r.id) === curSeq) continue;
      void ensureRunDetail(r.id).then((fetched) => {
        if (!fetched) {
          failedDetailSeqRef.current.set(r.id, curSeq);
        }
      });
    }
  }, [open, sseFormat, runs, expandedIds, ensureRunDetail]);

  // Subscribe to lightweight metadata SSE (?format=summary) while closed and summary-snapshot delta stream while open
  useEffect(() => {
    if (!shouldSubscribe) return;

    const controller = new AbortController();
    const sseUrl =
      sseFormat === 'delta'
        ? '/api/subagents/events?format=delta&summarySnapshot=1'
        : '/api/subagents/events?format=summary';

    const pump = async () => {
      let attempt = 0;
      while (!controller.signal.aborted) {
        try {
          const token = getSavedToken();
          const res = await fetch(sseUrl, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: controller.signal,
          });
          if (!res.ok || !res.body) {
            throw new Error(`SSE HTTP ${res.status}`);
          }
          attempt = 0;

          for await (const frame of iterSseEvents(res.body, controller.signal)) {
            if (controller.signal.aborted) break;
            try {
              const parsed = JSON.parse(frame.data);
              if (frame.event === 'snapshot' && Array.isArray(parsed.runs)) {
                setRuns((prev) => applySubagentSnapshot(prev, parsed.runs));
                const sync = onSubagentPermSyncRef.current;
                if (sync) {
                  for (const r of parsed.runs as SubagentRunRecord[]) {
                    if (!r?.id) continue;
                    const terminal =
                      r.status === 'completed' || r.status === 'failed' || r.status === 'cancelled';
                    sync(r.id, terminal ? null : (r.pendingPermission?.requestId ?? null));
                  }
                }
                if (Array.isArray(parsed.targets)) {
                  setTargets(parsed.targets);
                  setDrafts((prev) =>
                    prev.length > 0
                      ? prev
                      : [makeDraftRow(parsed.targets[0]?.id || activeProviderIdRef.current || '', 0)],
                  );
                }
                if (parsed.options) setOptions(parsed.options);
              } else if (frame.event === 'subagent' && parsed?.id) {
                setRuns((prev) => applySubagentRecord(prev, parsed));
                const terminal =
                  parsed.status === 'completed' ||
                  parsed.status === 'failed' ||
                  parsed.status === 'cancelled';
                onSubagentPermSyncRef.current?.(
                  parsed.id,
                  terminal ? null : (parsed.pendingPermission?.requestId ?? null),
                );
              } else if (frame.event === 'subagent_delta' && parsed?.id) {
                setRuns((prev) => applySubagentDelta(prev, parsed));
                const terminal =
                  parsed.status === 'completed' ||
                  parsed.status === 'failed' ||
                  parsed.status === 'cancelled';
                if (terminal || 'pendingPermission' in parsed) {
                  onSubagentPermSyncRef.current?.(
                    parsed.id,
                    terminal ? null : (parsed.pendingPermission?.requestId ?? null),
                  );
                }
              }
            } catch {
              // ignore malformed frame
            }
          }
        } catch {
          // reconnect with backoff unless unmounted/aborted
        }

        if (controller.signal.aborted) break;
        attempt += 1;
        const delayMs = Math.min(8000, Math.round(1000 * Math.pow(1.6, Math.min(attempt - 1, 5))));
        await delayWithAbort(delayMs, controller.signal);
      }
    };
    void pump();

    return () => {
      controller.abort();
    };
  }, [shouldSubscribe, sseFormat]);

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
      setRuns((prev) => {
        let next = prev;
        for (const r of res.runs) {
          next = applySubagentRecord(next, r);
        }
        return next;
      });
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

  const handleCopyRunOutput = async (run: SubagentRunRecord) => {
    let text = run.output;
    if (run.summaryOnly) {
      failedDetailSeqRef.current.delete(run.id);
      const full = await ensureRunDetail(run.id);
      if (!full) return;
      text = full.output;
    }
    if (text) {
      await handleCopy(run.id, text);
    }
  };

  const handleQuoteRunOutput = async (run: SubagentRunRecord) => {
    let fullRun = run;
    if (run.summaryOnly) {
      failedDetailSeqRef.current.delete(run.id);
      const fetched = await ensureRunDetail(run.id);
      if (!fetched) return;
      fullRun = fetched;
    }
    if (!fullRun.output) return;
    onInsertOutput(
      `[子代理「${fullRun.role} / ${fullRun.providerId}」汇报结果]\n${fullRun.output}\n`,
    );
    onClose();
  };

  const handleToggleExpand = (run: SubagentRunRecord) => {
    const nextOpen = !expandedIds[run.id];
    if (nextOpen) {
      failedDetailSeqRef.current.delete(run.id);
    }
    setExpandedIds((prev) => ({ ...prev, [run.id]: nextOpen }));
  };

  const handleRespondPermission = async (
    runId: string,
    requestId: string,
    decision: 'allow' | 'reject' | 'cancel',
    optionId?: string,
  ) => {
    if (submittingPermIds[requestId]) return;
    setSubmittingPermIds((prev) => ({ ...prev, [requestId]: true }));
    setPermErrors((prev) => {
      if (!prev[requestId]) return prev;
      const next = { ...prev };
      delete next[requestId];
      return next;
    });
    try {
      const res = await api.respondSubagentPermission(runId, requestId, decision, optionId);
      if (res?.run) {
        setRuns((prev) => applySubagentRecord(prev, res.run));
      }
    } catch (e) {
      setPermErrors((prev) => ({
        ...prev,
        [requestId]: e instanceof Error ? e.message : String(e),
      }));
    } finally {
      setSubmittingPermIds((prev) => {
        const next = { ...prev };
        delete next[requestId];
        return next;
      });
    }
  };

  const renderPendingPermissionBanner = (run: SubagentRunRecord, compact: boolean) => {
    const perm = run.pendingPermission;
    if (!perm) return null;
    const isSubmitting = Boolean(submittingPermIds[perm.requestId]);
    const permErr = permErrors[perm.requestId];
    const snippet = formatRawInputSnippet(perm.rawInput, compact ? 220 : 600);
    const hasOptions = Array.isArray(perm.options) && perm.options.length > 0;
    const hasCancelOpt = hasOptions && perm.options.some((o) => inferPermissionDecision(o) === 'cancel');

    return (
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          padding: compact ? '8px 10px' : '10px 12px',
          borderRadius: 10,
          border: '1px solid var(--warn)',
          background: 'var(--warn-soft)',
          display: 'flex',
          flexDirection: 'column',
          gap: 7,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', color: 'var(--warn-text)' }}>
          <ShieldAlert size={14} />
          <strong style={{ fontSize: 12.5 }}>需要审批此子代理操作</strong>
          <span className="badge mono">{perm.kind || 'other'}</span>
          <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-primary)', wordBreak: 'break-word' }}>
            {perm.title}
          </span>
        </div>

        {snippet &&
          (compact ? (
            <div
              className="mono"
              style={{
                fontSize: 11.5,
                color: 'var(--text-secondary)',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 7,
                padding: '5px 8px',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                maxHeight: 68,
                overflow: 'hidden',
              }}
            >
              {snippet}
            </div>
          ) : (
            <pre
              className="code-block-plain"
              style={{
                maxHeight: 140,
                margin: 0,
                fontSize: 11.5,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {snippet}
            </pre>
          ))}

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {hasOptions ? (
            <>
              {perm.options.map((opt) => {
                const decision = inferPermissionDecision(opt);
                const btnCls =
                  decision === 'allow'
                    ? 'btn btn-sm btn-primary'
                    : decision === 'reject'
                      ? 'btn btn-sm btn-danger'
                      : 'btn btn-sm';
                return (
                  <button
                    key={opt.optionId}
                    className={btnCls}
                    disabled={isSubmitting}
                    onClick={() =>
                      void handleRespondPermission(run.id, perm.requestId, decision, opt.optionId)
                    }
                  >
                    {opt.name || opt.optionId}
                  </button>
                );
              })}
              {!hasCancelOpt && (
                <button
                  className="btn btn-sm"
                  disabled={isSubmitting}
                  onClick={() => void handleRespondPermission(run.id, perm.requestId, 'cancel')}
                >
                  取消
                </button>
              )}
            </>
          ) : (
            <>
              <button
                className="btn btn-sm btn-primary"
                disabled={isSubmitting}
                onClick={() => void handleRespondPermission(run.id, perm.requestId, 'allow')}
              >
                允许
              </button>
              <button
                className="btn btn-sm btn-danger"
                disabled={isSubmitting}
                onClick={() => void handleRespondPermission(run.id, perm.requestId, 'reject')}
              >
                拒绝
              </button>
              <button
                className="btn btn-sm"
                disabled={isSubmitting}
                onClick={() => void handleRespondPermission(run.id, perm.requestId, 'cancel')}
              >
                取消
              </button>
            </>
          )}
          {isSubmitting && (
            <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>正在提交审批决策...</span>
          )}
        </div>

        {permErr && (
          <div style={{ fontSize: 11.5, color: 'var(--err-text)' }}>审批提交失败：{permErr}</div>
        )}
      </div>
    );
  };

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
            {pendingApprovalCnt > 0 && (
              <span className="badge warn">
                <span className="dot warn" /> {pendingApprovalCnt} 个待审批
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
                const isLoadingDetail = Boolean(loadingDetailIds[run.id]);
                const toolCallCount = run.summaryOnly
                  ? (run.toolCallCount ?? run.toolCalls.length)
                  : run.toolCalls.length;
                const hasOutput = Boolean(run.output) || (run.outputLength ?? 0) > 0;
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
                      onClick={() => handleToggleExpand(run)}
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          <strong>{run.role}</strong>
                          <span className="badge mono">{run.providerId}</span>
                          <span className={`badge ${st.cls}`}>
                            {run.status === 'running' && <span className="dot ok" />} {st.label}
                          </span>
                          {run.pendingPermission && (
                            <span className="badge warn">
                              <span className="dot warn" /> 待审批
                            </span>
                          )}
                          <span className="badge">{run.readonly ? '只读' : '可写'}</span>
                          {toolCallCount > 0 && (
                            <span className="badge">工具调用 {toolCallCount}</span>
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
                        {hasOutput && (
                          <>
                            <button
                              className="btn btn-sm"
                              disabled={isLoadingDetail}
                              onClick={() => void handleCopyRunOutput(run)}
                            >
                              {copiedId === run.id ? <Check size={12} /> : <Copy size={12} />} 复制
                            </button>
                            <button
                              className="btn btn-sm btn-primary"
                              disabled={isLoadingDetail}
                              title="将子代理结果插入主对话输入框"
                              onClick={() => void handleQuoteRunOutput(run)}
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

                    {!isOpen && run.pendingPermission && renderPendingPermissionBanner(run, true)}

                    {isOpen && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4 }}>
                        {run.pendingPermission && renderPendingPermissionBanner(run, false)}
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
                          {run.output ||
                            (isLoadingDetail
                              ? '正在加载子代理完整输出...'
                              : run.status === 'running'
                                ? '正在等待子代理输出...'
                                : '（无文本输出）')}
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
