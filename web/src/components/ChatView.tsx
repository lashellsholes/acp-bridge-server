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
  if (cat === 'thought_level' || cat === 'reasoning_effort' || cat.includes('effort')) return '思考深度';
  if (cat === 'mode') return '权限模式';
  if (cat === 'collaboration_mode') return '协作模式';
  if (cat === 'tools_mode') return '工具模式';
  return opt.name || opt.id;
}

const EFFORT_LABELS: Record<string, { name: string; desc: string }> = {
  off: { name: '关闭', desc: '不启用深度思考，响应最快' },
  none: { name: '关闭', desc: '不启用深度思考，响应最快' },
  low: { name: '低', desc: '轻量推理，响应更快' },
  medium: { name: '中', desc: '平衡速度与推理深度' },
  high: { name: '高', desc: '深入推理，适合复杂问题' },
  xhigh: { name: '极高', desc: '超高深度推理，适合高难度任务' },
  extra: { name: '极高', desc: '超高深度推理，适合高难度任务' },
  max: { name: '最高', desc: '极限深度推理，适合最难问题' },
  ultra: { name: '超级', desc: '最高深度推理并自动拆分任务' },
};

const MODE_LABELS: Record<string, { name: string; desc: string }> = {
  default: { name: '默认询问', desc: '编辑文件与执行命令前先向你请示' },
  'accept-edits': { name: '自动允许编辑', desc: '工作区内改文件不询问，执行命令仍询问' },
  auto: { name: '自动放行常规', desc: '编辑与安全命令自动执行，高危操作才询问' },
  plan: { name: '仅规划不修改', desc: '先制定执行方案，不直接改动代码' },
  'read-only': { name: '只读模式', desc: '修改文件或联网操作前必须审批' },
  'workspace-write': { name: '允许修改工作区', desc: '工作区内可直接修改，越界或联网前需审批' },
  agent: { name: '智能审查', desc: '仅在检测到潜在高危操作时询问' },
};

const COLLAB_LABELS: Record<string, { name: string; desc: string }> = {
  default: { name: '直接执行', desc: '按常规对话直接完成任务' },
  plan: { name: '先做规划', desc: '动手修改前先输出完整计划' },
};

const TOOLS_MODE_LABELS: Record<string, { name: string; desc: string }> = {
  'coding-agent': { name: '编程代理（含工具）', desc: '启用文件读写、搜索与终端工具，写操作前弹审批' },
  'chat-only': { name: '纯对话（无工具）', desc: '仅输出对话与思考流，不执行任何本地工具' },
};

const GROUP_LABELS: Record<string, string> = {
  'DeepSeek API': 'DeepSeek 官方接口',
  'DeepSeek Account': 'DeepSeek 账号额度',
};

function localizeChoice(opt: ConfigOptionItem, choice: ConfigSelectChoice): { name: string; desc?: string } {
  const cat = (opt.category || opt.id || '').toLowerCase();
  const valKey = choice.value.toLowerCase();
  const nameKey = choice.name.toLowerCase();

  if (cat === 'thought_level' || cat === 'reasoning_effort' || cat.includes('effort')) {
    const hit = EFFORT_LABELS[valKey] || EFFORT_LABELS[nameKey];
    if (hit) return hit;
  } else if (cat === 'mode') {
    const hit = MODE_LABELS[valKey] || MODE_LABELS[nameKey];
    if (hit) return hit;
  } else if (cat === 'collaboration_mode') {
    const hit = COLLAB_LABELS[valKey] || COLLAB_LABELS[nameKey];
    if (hit) return hit;
  } else if (cat === 'tools_mode') {
    const hit = TOOLS_MODE_LABELS[valKey];
    if (hit) return hit;
  } else if (cat === 'model' && (valKey === 'auto' || nameKey === 'auto')) {
    return { name: '自动选择', desc: '根据任务自动匹配最合适的模型' };
  }
  return { name: choice.name, desc: choice.description || undefined };
}

function localizeToolStatus(status: string): string {
  const map: Record<string, string> = {
    pending: '等待中',
    in_progress: '执行中',
    completed: '已完成',
    failed: '失败',
  };
  return map[status] || status;
}

function localizeStopReason(reason: string): string {
  const map: Record<string, string> = {
    end_turn: '已完成',
    cancelled: '已取消',
    max_tokens: '达到长度上限',
    max_turn_requests: '达到轮次上限',
    refusal: '已拒绝',
  };
  return map[reason] || reason;
}

function localizePermOptionName(opt: { optionId: string; name: string; kind?: string }): string {
  const k = (opt.kind || opt.optionId || '').toLowerCase();
  const n = opt.name.toLowerCase();
  if (k === 'allow_once' || n === 'allow once' || n === 'allow') return '本次允许';
  if (k === 'allow_always' || n === 'allow always') return '始终允许';
  if (k === 'reject_once' || n === 'reject once' || n === 'deny' || n === 'reject') return '本次拒绝';
  if (k === 'reject_always' || n === 'reject always') return '始终拒绝';
  return opt.name;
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
    let tip = '';
    for (const entry of opt.options) {
      if (isOptionGroup(entry)) {
        const hit = entry.options.find((o) => o.value === curVal);
        if (hit) {
          tip = localizeChoice(opt, hit).desc || '';
          break;
        }
      } else if (entry.value === curVal) {
        tip = localizeChoice(opt, entry).desc || '';
        break;
      }
    }
    if (!tip) tip = findChoiceDescription(opt.options, curVal) || getConfigLabel(opt);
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
              <optgroup key={entry.group || idx} label={GROUP_LABELS[entry.name] || entry.name}>
                {entry.options.map((o: ConfigSelectChoice) => {
                  const loc = localizeChoice(opt, o);
                  return (
                    <option key={o.value} value={o.value} title={loc.desc}>
                      {loc.name}
                    </option>
                  );
                })}
              </optgroup>
            ) : (() => {
              const loc = localizeChoice(opt, entry);
              return (
                <option key={entry.value} value={entry.value} title={loc.desc}>
                  {loc.name}
                </option>
              );
            })(),
          )}
        </select>
      </label>
    );
  };

  return (
    <>
      <div className="chat-subbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="badge mono">{sessionId ? `会话：${sessionId.slice(0, 14)}` : '未创建会话'}</span>
          {cwd && (
            <span className="badge mono" title={cwd}>
              📁 {cwd}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {usage && usage.size > 0 && (
            <span className="badge mono">
              上下文：{usage.used.toLocaleString()} / {usage.size.toLocaleString()}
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
              对话服务已就绪
            </div>
            <div>
              在左侧选择本机已登录的编程助手或内置直连模型接口，直接在下方切换模型、思考深度、权限模式与弹窗审批策略即可开始对话。
            </div>
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id} className={`msg-card ${m.role}`}>
            <div className="msg-header">
              <span>{m.role === 'user' ? '👤 我' : m.role === 'assistant' ? '🤖 助手' : 'ℹ️ 系统'}</span>
              <span className="mono" style={{ fontWeight: 500 }}>
                {m.stopReason ? `[${localizeStopReason(m.stopReason)}] ` : ''}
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
                        {localizeToolStatus(tc.status)}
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
              助手请求执行权限：{pendingPermission.toolCall.title || pendingPermission.toolCall.toolCallId}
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
                  {localizePermOptionName(opt)}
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
              初始化会话以加载模型与思考深度选项
            </button>
          )}
          <label
            className="ctrl-pill"
            title="当助手发起工具权限审批弹窗时，前端默认的响应策略"
          >
            <span className="ctrl-pill-label">弹窗审批</span>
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
                ? '输入任务或问题（回车发送，Shift+回车换行）...'
                : '请先在左侧选择并连接一个服务...'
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
