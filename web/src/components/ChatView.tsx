import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Brain,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  FolderOpen,
  Loader2,
  ShieldAlert,
  Sparkles,
  Square,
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
import { TurnIndexItem, TurnNavigator } from './TurnNavigator';

function isOptionGroup(entry: ConfigSelectOptionEntry): entry is ConfigSelectGroup {
  return 'options' in entry && Array.isArray((entry as ConfigSelectGroup).options);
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

const EFFORT_DESCS: Record<string, string> = {
  off: '不启用深度思考，响应最快',
  none: '不启用深度思考，响应最快',
  low: '轻量推理，响应更快',
  medium: '平衡速度与推理深度',
  high: '深入推理，适合复杂问题',
  xhigh: '超高深度推理，适合高难度任务',
  extra: '超高深度推理，适合高难度任务',
  max: '极限深度推理，适合最难问题',
  ultra: '最高深度推理并自动拆分任务',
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

  // 模型名与思考深度级别保持原样，仅补充中文说明提示
  if (cat === 'model') {
    return { name: choice.name, desc: choice.description || undefined };
  }
  if (cat === 'thought_level' || cat === 'reasoning_effort' || cat.includes('effort')) {
    return { name: choice.name, desc: EFFORT_DESCS[valKey] || EFFORT_DESCS[nameKey] || choice.description || undefined };
  }
  if (cat === 'mode') {
    const hit = MODE_LABELS[valKey] || MODE_LABELS[nameKey];
    if (hit) return hit;
  } else if (cat === 'collaboration_mode') {
    const hit = COLLAB_LABELS[valKey] || COLLAB_LABELS[nameKey];
    if (hit) return hit;
  } else if (cat === 'tools_mode') {
    const hit = TOOLS_MODE_LABELS[valKey];
    if (hit) return hit;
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
  providerName: string;
  sessionId: string | null;
  cwd: string;
  onCwdChange: (v: string) => void;
  chatWidth: number | 'full' | null;
  onChatWidthChange: (w: number | 'full' | null) => void;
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
}

const CodeBlockCard: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore
    }
  };
  return (
    <div className="code-card">
      <div className="code-card-head">
        <span className="mono">{lang || '代码'}</span>
        <button type="button" className="link-btn" onClick={() => void handleCopy()}>
          {copied ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Check size={12} /> 已复制
            </span>
          ) : (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Copy size={12} /> 复制
            </span>
          )}
        </button>
      </div>
      <pre className="code-block">
        <code>{code}</code>
      </pre>
    </div>
  );
};

function renderInlineText(text: string): React.ReactNode {
  const tokens = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g);
  return tokens.map((seg, i) => {
    if (seg.startsWith('`') && seg.endsWith('`') && seg.length > 2) {
      return (
        <code key={i} className="inline-code">
          {seg.slice(1, -1)}
        </code>
      );
    }
    if (seg.startsWith('**') && seg.endsWith('**') && seg.length > 4) {
      return <strong key={i}>{seg.slice(2, -2)}</strong>;
    }
    return <React.Fragment key={i}>{seg}</React.Fragment>;
  });
}

function renderMarkdownBlocks(text: string): React.ReactNode {
  if (!text) return null;
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('```') && part.endsWith('```')) {
      const inner = part.slice(3, -3);
      const nl = inner.indexOf('\n');
      const lang = nl >= 0 ? inner.slice(0, nl).trim() : '';
      const code = nl >= 0 ? inner.slice(nl + 1).replace(/\n$/, '') : inner;
      return <CodeBlockCard key={idx} lang={lang} code={code} />;
    }

    const lines = part.split('\n');
    const nodes: React.ReactNode[] = [];
    let listItems: { ordered: boolean; items: string[] } | null = null;
    let paraLines: string[] = [];

    const flushPara = () => {
      if (!paraLines.length) return;
      const joined = paraLines.join('\n');
      if (joined.trim()) {
        nodes.push(
          <p key={`p_${nodes.length}`} style={{ whiteSpace: 'pre-wrap' }}>
            {renderInlineText(joined)}
          </p>,
        );
      }
      paraLines = [];
    };

    const flushList = () => {
      if (!listItems) return;
      const Tag = listItems.ordered ? 'ol' : 'ul';
      nodes.push(
        <Tag key={`l_${nodes.length}`}>
          {listItems.items.map((item, k) => (
            <li key={k}>{renderInlineText(item)}</li>
          ))}
        </Tag>,
      );
      listItems = null;
    };

    for (const line of lines) {
      const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        flushPara();
        flushList();
        const level = hMatch[1].length;
        const content = renderInlineText(hMatch[2]);
        if (level === 1) nodes.push(<h1 key={`h_${nodes.length}`}>{content}</h1>);
        else if (level === 2) nodes.push(<h2 key={`h_${nodes.length}`}>{content}</h2>);
        else if (level === 3) nodes.push(<h3 key={`h_${nodes.length}`}>{content}</h3>);
        else nodes.push(<h4 key={`h_${nodes.length}`}>{content}</h4>);
        continue;
      }

      const bqMatch = line.match(/^>\s?(.*)$/);
      if (bqMatch) {
        flushPara();
        flushList();
        nodes.push(<blockquote key={`q_${nodes.length}`}>{renderInlineText(bqMatch[1])}</blockquote>);
        continue;
      }

      const ulMatch = line.match(/^\s*[-*]\s+(.+)$/);
      if (ulMatch) {
        flushPara();
        if (!listItems || listItems.ordered) {
          flushList();
          listItems = { ordered: false, items: [] };
        }
        listItems.items.push(ulMatch[1]);
        continue;
      }

      const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
      if (olMatch) {
        flushPara();
        if (!listItems || !listItems.ordered) {
          flushList();
          listItems = { ordered: true, items: [] };
        }
        listItems.items.push(olMatch[1]);
        continue;
      }

      if (!line.trim()) {
        flushPara();
        flushList();
        continue;
      }

      flushList();
      paraLines.push(line);
    }

    flushPara();
    flushList();
    return <React.Fragment key={idx}>{nodes}</React.Fragment>;
  });
}

export const ChatView: React.FC<Props> = ({
  messages,
  streaming,
  connected,
  providerName,
  sessionId,
  cwd,
  onCwdChange,
  chatWidth,
  onChatWidthChange,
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
}) => {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const composerCardRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const turnNodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [showToBottom, setShowToBottom] = useState(false);
  const [copiedId, setCopiedId] = useState<string>('');
  const [draggingSide, setDraggingSide] = useState<'left' | 'right' | null>(null);
  const [handlePointerY, setHandlePointerY] = useState<number | null>(null);
  const [railLayout, setRailLayout] = useState<{
    leftHandle: number;
    rightHandle: number;
    leftRail: number;
    rightRail: number;
    showRails: boolean;
  } | null>(null);
  const [activeTurn, setActiveTurn] = useState<number | null>(null);
  const [flashMsgId, setFlashMsgId] = useState<string>('');

  const isHero = messages.length === 0;

  // Measure the actual rendered composer-card edges and visible scrollport width so:
  // 1) Left & right resize handles sit at the EXACT same pixel distance from .composer-card;
  // 2) Left & right TurnNavigator rails sit centered symmetrically in their respective outer gutters.
  const syncHandlePositions = useCallback(() => {
    const bodyEl = bodyRef.current;
    const cardEl = composerCardRef.current;
    if (!bodyEl || !cardEl) return;
    const bodyRect = bodyEl.getBoundingClientRect();
    const cardRect = cardEl.getBoundingClientRect();
    if (cardRect.width <= 0 || bodyRect.width <= 0) return;

    const scrollEl = scrollRef.current;
    const scrollbarW = scrollEl ? Math.max(0, bodyRect.width - scrollEl.clientWidth) : 0;
    const visibleRight = bodyRect.width - scrollbarW;

    const gap = 14;
    const leftEdge = cardRect.left - bodyRect.left;
    const rightEdge = cardRect.right - bodyRect.left;
    const maxGapLeft = Math.max(4, leftEdge - 20);
    const maxGapRight = Math.max(4, visibleRight - rightEdge - 20);
    const actualGap = Math.min(gap, maxGapLeft, maxGapRight);

    const leftHandle = Math.round((leftEdge - actualGap) * 2) / 2;
    const rightHandle = Math.round((rightEdge + actualGap) * 2) / 2;

    const leftGutter = leftHandle;
    const rightGutter = visibleRight - rightHandle;
    const leftRail = Math.round((leftHandle / 2) * 2) / 2;
    const rightRail = Math.round((rightHandle + rightGutter / 2) * 2) / 2;
    const showRails = leftGutter >= 18 && rightGutter >= 18;

    setRailLayout((prev) =>
      prev &&
      prev.leftHandle === leftHandle &&
      prev.rightHandle === rightHandle &&
      prev.leftRail === leftRail &&
      prev.rightRail === rightRail &&
      prev.showRails === showRails
        ? prev
        : { leftHandle, rightHandle, leftRail, rightRail, showRails },
    );
  }, []);

  useLayoutEffect(() => {
    syncHandlePositions();
    const bodyEl = bodyRef.current;
    const cardEl = composerCardRef.current;
    if (!bodyEl || !cardEl || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => syncHandlePositions());
    ro.observe(bodyEl);
    ro.observe(cardEl);
    window.addEventListener('resize', syncHandlePositions);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', syncHandlePositions);
    };
  }, [syncHandlePositions, chatWidth, isHero]);

  // Build paragraph/turn index items pairing each user prompt with its following assistant response
  const turnItems = useMemo<TurnIndexItem[]>(() => {
    const list: TurnIndexItem[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.role === 'user') {
        const respParts: string[] = [];
        let j = i + 1;
        while (j < messages.length && messages[j].role !== 'user') {
          if (messages[j].role === 'assistant' && messages[j].text) {
            respParts.push(messages[j].text);
          }
          j++;
        }
        const isLatestBusy = streaming && j === messages.length;
        list.push({
          turn: list.length + 1,
          anchorMsgId: m.id,
          prompt: m.text.replace(/\s+/g, ' ').trim(),
          response: respParts.join(' ').replace(/\s+/g, ' ').trim(),
          busy: isLatestBusy,
        });
      } else if (m.role === 'assistant' && list.length === 0) {
        list.push({
          turn: 1,
          anchorMsgId: m.id,
          prompt: '助手回复',
          response: m.text.replace(/\s+/g, ' ').trim(),
          busy: streaming && i === messages.length - 1,
        });
      }
    }
    return list;
  }, [messages, streaming]);

  // Keep active turn synced to latest turn when new messages arrive
  useEffect(() => {
    if (turnItems.length === 0) {
      setActiveTurn(null);
    } else if (!showToBottom) {
      setActiveTurn(turnItems[turnItems.length - 1].turn);
    }
  }, [turnItems.length, showToBottom]);

  const jumpToTurn = (item: TurnIndexItem) => {
    const el = turnNodeRefs.current.get(item.anchorMsgId);
    if (!el) return;
    setActiveTurn(item.turn);
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setFlashMsgId(item.anchorMsgId);
    setTimeout(() => setFlashMsgId((cur) => (cur === item.anchorMsgId ? '' : cur)), 950);
  };

  const updateHandlePointerY = useCallback((clientY: number) => {
    const bodyEl = bodyRef.current;
    if (!bodyEl) return;
    const rect = bodyEl.getBoundingClientRect();
    const railHeight = Math.max(60, rect.height - 120);
    const localY = Math.max(30, Math.min(railHeight - 30, Math.round(clientY - rect.top)));
    setHandlePointerY(localY);
  }, []);

  const startWidthDrag = (side: 'left' | 'right') => (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const containerW = bodyRef.current?.clientWidth || window.innerWidth;
    const maxW = Math.max(560, containerW - 120);
    const currentW =
      chatWidth === 'full'
        ? maxW
        : typeof chatWidth === 'number'
          ? Math.min(chatWidth, maxW)
          : Math.min(960, Math.max(680, Math.round(containerW * 0.68)));

    const startX = e.clientX;
    setDraggingSide(side);
    updateHandlePointerY(e.clientY);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const computeWidth = (clientX: number) => {
      const dx = side === 'right' ? clientX - startX : startX - clientX;
      return Math.max(540, Math.min(maxW, Math.round(currentW + dx * 2)));
    };

    const onMove = (ev: PointerEvent) => {
      updateHandlePointerY(ev.clientY);
      onChatWidthChange(computeWidth(ev.clientX));
    };
    const onUp = (ev: PointerEvent) => {
      const finalW = computeWidth(ev.clientX);
      onChatWidthChange(finalW >= maxW - 12 ? 'full' : finalW);
      setDraggingSide(null);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const widthStyle: React.CSSProperties | undefined =
    chatWidth === 'full'
      ? ({
          '--chat-content-width': 'calc(100% - 120px)',
          '--composer-max-width': 'calc(100% - 88px)',
        } as React.CSSProperties)
      : typeof chatWidth === 'number'
        ? ({
            '--chat-content-width': `min(calc(100% - 120px), ${chatWidth}px)`,
            '--composer-max-width': `min(calc(100% - 88px), ${chatWidth + 32}px)`,
          } as React.CSSProperties)
        : undefined;

  // Auto-grow textarea like dsh InputBar
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [promptText, isHero]);

  useEffect(() => {
    if (!showToBottom) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [messages, pendingPermission, showToBottom]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowToBottom(dist > 140);

    // Compute which turn is currently in the upper reading zone
    if (turnItems.length > 0) {
      const containerTop = el.getBoundingClientRect().top;
      const anchorY = containerTop + Math.min(180, el.clientHeight * 0.28);
      let best = turnItems[0].turn;
      for (const item of turnItems) {
        const node = turnNodeRefs.current.get(item.anchorMsgId);
        if (!node) continue;
        const rect = node.getBoundingClientRect();
        if (rect.top <= anchorY) {
          best = item.turn;
        } else {
          break;
        }
      }
      setActiveTurn(best);
    }
  };

  const scrollToBottom = () => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    setShowToBottom(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!streaming && connected && promptText.trim()) onSend();
    }
  };

  const copyMessage = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(''), 1500);
    } catch {
      // ignore
    }
  };

  // Partition config options matching dsh InputBar layout:
  // Left side: Mode / Collaboration / Tools + Approval Policy
  // Right side: Model + Effort + Circular Send Button
  const isTrailingOpt = (opt: ConfigOptionItem) => {
    const cat = (opt.category || opt.id || '').toLowerCase();
    return cat === 'model' || cat === 'thought_level' || cat === 'reasoning_effort' || cat.includes('effort');
  };
  const leftOptions = configOptions.filter((o) => !isTrailingOpt(o));
  const rightOptions = configOptions.filter((o) => isTrailingOpt(o));

  const renderSelectChip = (opt: ConfigOptionItem) => {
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
    if (!tip) tip = opt.description || getConfigLabel(opt);

    return (
      <label key={opt.id} className="chip-select-wrap" title={tip}>
        <span className="chip-select-label">{getConfigLabel(opt)}</span>
        <select
          className="chip-select"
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

  const renderComposerCard = (heroMode: boolean) => (
    <div ref={composerCardRef} className="composer-card">
      <textarea
        ref={textareaRef}
        className={`composer-textarea ${heroMode ? 'hero-textarea' : ''}`}
        rows={heroMode ? 2 : 1}
        placeholder={
          connected
            ? '输入你的任务或问题（回车发送，Shift+回车换行）...'
            : '请先在左侧选择并连接一个可用服务...'
        }
        disabled={!connected}
        value={promptText}
        onChange={(e) => onPromptTextChange(e.target.value)}
        onKeyDown={handleKeyDown}
      />

      <div className="composer-row">
        <div className="composer-group">
          {leftOptions.map(renderSelectChip)}
          {connected && !sessionId && configOptions.length === 0 && (
            <button type="button" className="btn btn-sm" onClick={onNewSession} title="首次使用时拉取该服务的模型与选项列表">
              加载模型与选项
            </button>
          )}
          <label
            className="chip-select-wrap"
            title="当助手发起工具权限审批弹窗时，前端默认的响应策略"
          >
            <span className="chip-select-label">弹窗审批</span>
            <select
              className="chip-select"
              value={permissionPolicy}
              onChange={(e) => onChangePermissionPolicy(e.target.value as PermissionPolicy)}
            >
              <option value="ask">每次询问</option>
              <option value="allow-readonly">只读自动放行</option>
              <option value="allow-all">全部自动放行</option>
            </select>
          </label>
        </div>

        <div className="composer-group-right">
          {rightOptions.map(renderSelectChip)}
          {streaming ? (
            <button
              type="button"
              className="send-circle-btn stop"
              onClick={onCancel}
              title="停止生成"
            >
              <Square size={13} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              className="send-circle-btn"
              disabled={!connected || !promptText.trim()}
              onClick={onSend}
              title="发送（回车）"
            >
              <ArrowUp size={16} strokeWidth={2.4} />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  const renderPermissionBanner = () =>
    pendingPermission ? (
      <div className="perm-wrap">
        <div className="perm-banner">
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, color: 'var(--warn-text)' }}>
            <ShieldAlert size={16} />
            助手请求执行权限：{pendingPermission.toolCall.title || pendingPermission.toolCall.toolCallId}
          </div>
          {pendingPermission.toolCall.rawInput !== undefined && (
            <pre className="code-block-plain" style={{ maxHeight: 140, margin: '8px 0' }}>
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
    ) : null;

  return (
    <div ref={bodyRef} className="chat-body" style={widthStyle}>
      {railLayout && (
        <>
          <div
            className="width-handle left"
            style={
              {
                left: `${railLayout.leftHandle}px`,
                ...(handlePointerY !== null ? { '--handle-y': `${handlePointerY}px` } : {}),
              } as React.CSSProperties
            }
            data-visible={draggingSide !== null ? 'true' : undefined}
            title="拖动调整对话区域宽度（双击恢复自适应）"
            onPointerMove={(e) => updateHandlePointerY(e.clientY)}
            onPointerDown={startWidthDrag('left')}
            onDoubleClick={() => onChatWidthChange(null)}
          />
          <div
            className="width-handle right"
            style={
              {
                left: `${railLayout.rightHandle}px`,
                ...(handlePointerY !== null ? { '--handle-y': `${handlePointerY}px` } : {}),
              } as React.CSSProperties
            }
            data-visible={draggingSide !== null ? 'true' : undefined}
            title="拖动调整对话区域宽度（双击恢复自适应）"
            onPointerMove={(e) => updateHandlePointerY(e.clientY)}
            onPointerDown={startWidthDrag('right')}
            onDoubleClick={() => onChatWidthChange(null)}
          />
        </>
      )}
      <div
        ref={scrollRef}
        className={`chat-scroll ${isHero ? 'hero-mode' : ''}`}
        onScroll={handleScroll}
      >
        {isHero ? (
          <div className="hero-stack">
            <div className="hero-headline">
              <Sparkles size={24} color="var(--accent)" />
              <span>今天想处理什么任务？</span>
              {providerName && <span className="hero-badge">{providerName}</span>}
            </div>

            <div className="hero-workspace-row">
              <label className="hero-cwd-box" title="新会话的工作目录">
                <FolderOpen size={14} />
                <input
                  className="hero-cwd-input"
                  list="fav-cwds"
                  value={cwd}
                  onChange={(e) => onCwdChange(e.target.value)}
                  placeholder="/home/yser/Projects"
                />
              </label>
              <span className="hero-subhint">
                {sessionId ? `会话已就绪` : connected ? '发送消息自动创建会话' : '等待服务连接'}
              </span>
            </div>

            {renderPermissionBanner()}
            {renderComposerCard(true)}
          </div>
        ) : (
          <>
            <div className="chat-column">
              {messages.map((m, idx) => {
                const isLast = idx === messages.length - 1;
                const registerRef = (node: HTMLDivElement | null) => {
                  if (node) turnNodeRefs.current.set(m.id, node);
                  else turnNodeRefs.current.delete(m.id);
                };
                if (m.role === 'user') {
                  return (
                    <div
                      key={m.id}
                      ref={registerRef}
                      className={`msg-user-row ${flashMsgId === m.id ? 'turn-flash' : ''}`}
                      style={{ scrollMarginTop: 18 }}
                    >
                      <div className="msg-user-bubble">{m.text}</div>
                    </div>
                  );
                }
                if (m.role === 'system') {
                  return (
                    <div key={m.id} className="msg-system-row">
                      <div className="msg-system-pill">{m.text}</div>
                    </div>
                  );
                }

                const thoughtPreview = (m.thought || '').replace(/\s+/g, ' ').trim();
                return (
                  <div
                    key={m.id}
                    ref={registerRef}
                    className={`msg-assistant-row ${flashMsgId === m.id ? 'turn-flash' : ''}`}
                    style={{ scrollMarginTop: 18 }}
                  >
                    {m.thought && (
                      <details className="disclosure-box" open={streaming && isLast && !m.text}>
                        <summary className="disclosure-summary">
                          <ChevronRight size={13} className="disclosure-chevron" />
                          <Brain size={13} />
                          <span>思考过程</span>
                          {thoughtPreview && (
                            <>
                              <span className="disclosure-dot-sep" />
                              <span className="disclosure-preview">{thoughtPreview}</span>
                            </>
                          )}
                        </summary>
                        <div className="disclosure-body">{m.thought}</div>
                      </details>
                    )}

                    {m.toolCalls && m.toolCalls.length > 0 && (
                      <div className="tool-list">
                        {m.toolCalls.map((tc) => (
                          <details key={tc.toolCallId} className="disclosure-box">
                            <summary className="disclosure-summary">
                              <ChevronRight size={13} className="disclosure-chevron" />
                              <Wrench size={13} />
                              <span className="mono" style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>
                                {tc.title || tc.toolCallId}
                              </span>
                              <span
                                className={`tool-status-badge ${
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
                                  <Loader2 size={11} className="spin" />
                                )}
                                {localizeToolStatus(tc.status)}
                              </span>
                            </summary>
                            <div className="disclosure-body">
                              {tc.rawInput !== undefined && (
                                <pre className="code-block-plain">
                                  {typeof tc.rawInput === 'string'
                                    ? tc.rawInput
                                    : JSON.stringify(tc.rawInput, null, 2)}
                                </pre>
                              )}
                              {tc.outputText && (
                                <pre className="code-block-plain" style={{ color: 'var(--ok-text)' }}>
                                  {tc.outputText}
                                </pre>
                              )}
                            </div>
                          </details>
                        ))}
                      </div>
                    )}

                    {m.text && <div className="prose">{renderMarkdownBlocks(m.text)}</div>}

                    {(!streaming || !isLast) && (
                      <div className="msg-foot">
                        {m.text && (
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => void copyMessage(m.id, m.text)}
                          >
                            {copiedId === m.id ? (
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                <Check size={12} /> 已复制
                              </span>
                            ) : (
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                <Copy size={12} /> 复制
                              </span>
                            )}
                          </button>
                        )}
                        {m.stopReason && <span>{localizeStopReason(m.stopReason)}</span>}
                        <span>{new Date(m.ts).toLocaleTimeString()}</span>
                      </div>
                    )}
                  </div>
                );
              })}

              {streaming && (
                <div className="running-indicator">
                  <Loader2 size={14} className="spin" />
                  <span>助手正在处理中...</span>
                </div>
              )}

              <div ref={bottomRef} />
            </div>

            <div className="composer-seat">
              {renderPermissionBanner()}
              {renderComposerCard(false)}
              <div className="composer-dock">
                {usage && usage.size > 0 && (
                  <span className="dock-item mono">
                    上下文 {usage.used.toLocaleString()} / {usage.size.toLocaleString()}
                  </span>
                )}
                {sessionId && (
                  <span className="dock-item mono">会话 {sessionId.slice(0, 12)}</span>
                )}
              </div>
            </div>
          </>
        )}
      </div>

      {!isHero && railLayout?.showRails && (
        <>
          <TurnNavigator
            side="left"
            centerX={railLayout.leftRail}
            items={turnItems}
            activeTurn={activeTurn}
            onJump={jumpToTurn}
          />
          <TurnNavigator
            side="right"
            centerX={railLayout.rightRail}
            items={turnItems}
            activeTurn={activeTurn}
            onJump={jumpToTurn}
          />
        </>
      )}

      {!isHero && showToBottom && (
        <button
          type="button"
          className="to-bottom-btn"
          onClick={scrollToBottom}
          title="回到底部"
        >
          <ArrowDown size={16} />
        </button>
      )}
    </div>
  );
};
