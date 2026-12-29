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
import { classifyPermissionOption } from '../../../server/src/permission-classify';
import {
  GROUP_LABELS,
  classifyConfigOption,
  getConfigLabel,
  localizeChoice,
} from '../config-option-display';
import {
  splitMarkdownBlockSegments,
  splitStableMarkdownBlocks,
} from '../markdown-blocks';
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
  const cls = classifyPermissionOption(opt);
  const n = opt.name.toLowerCase();
  if (cls === 'allow_once' || n === 'allow once' || n === 'allow') return '本次允许';
  if (cls === 'allow_always' || n === 'allow always') return '始终允许';
  if (cls === 'reject_once' || n === 'reject once' || n === 'deny' || n === 'reject') return '本次拒绝';
  if (cls === 'reject_always' || n === 'reject always') return '始终拒绝';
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
  onChatWidthCommit?: (w: number | 'full' | null) => void;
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
  const segments = splitMarkdownBlockSegments(text);
  return segments.map((seg, idx) => {
    if (seg.kind === 'code') {
      return <CodeBlockCard key={idx} lang={seg.lang} code={seg.code} />;
    }

    const lines = seg.text.split('\n');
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

const MemoMarkdownBlock = React.memo<{ text: string }>(({ text }) => {
  return <>{renderMarkdownBlocks(text)}</>;
});

interface MessageRowProps {
  m: ChatTurnItem;
  isStreamingRow: boolean;
  isFlashing: boolean;
  isCopied: boolean;
  onRegisterRef: (id: string, node: HTMLDivElement | null) => void;
  onCopy: (id: string, text: string) => void;
}

const MessageRow = React.memo<MessageRowProps>(
  ({ m, isStreamingRow, isFlashing, isCopied, onRegisterRef, onCopy }) => {
    const { stableBlocks, activeTail } = useMemo(
      () => splitStableMarkdownBlocks(m.text),
      [m.text],
    );
    const hasRenderedMarkdown = stableBlocks.length > 0 || activeTail.length > 0;
    const thoughtPreview = useMemo(
      () => (m.thought || '').slice(0, 240).replace(/\s+/g, ' ').trim(),
      [m.thought],
    );
    const formattedInputs = useMemo(() => {
      if (!m.toolCalls || m.toolCalls.length === 0) return null;
      const map = new Map<string, string>();
      for (const tc of m.toolCalls) {
        if (tc.rawInput !== undefined) {
          map.set(
            tc.toolCallId,
            typeof tc.rawInput === 'string' ? tc.rawInput : JSON.stringify(tc.rawInput, null, 2),
          );
        }
      }
      return map;
    }, [m.toolCalls]);
    const timeLabel = useMemo(() => new Date(m.ts).toLocaleTimeString(), [m.ts]);

    const refCb = useCallback(
      (node: HTMLDivElement | null) => {
        onRegisterRef(m.id, node);
      },
      [m.id, onRegisterRef],
    );

    if (m.role === 'user') {
      return (
        <div
          ref={refCb}
          className={`msg-user-row ${isFlashing ? 'turn-flash' : ''}`}
          style={{ scrollMarginTop: 18 }}
        >
          <div className="msg-user-bubble">{m.text}</div>
        </div>
      );
    }

    if (m.role === 'system') {
      return (
        <div className="msg-system-row">
          <div className="msg-system-pill">{m.text}</div>
        </div>
      );
    }

    return (
      <div
        ref={refCb}
        className={`msg-assistant-row ${isFlashing ? 'turn-flash' : ''}`}
        style={{ scrollMarginTop: 18 }}
      >
        {m.thought && (
          <details className="disclosure-box" open={isStreamingRow && !m.text}>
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
            {m.toolCalls.map((tc) => {
              const formattedInput = formattedInputs?.get(tc.toolCallId);
              return (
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
                    {formattedInput !== undefined && (
                      <pre className="code-block-plain">{formattedInput}</pre>
                    )}
                    {tc.outputText && (
                      <pre className="code-block-plain" style={{ color: 'var(--ok-text)' }}>
                        {tc.outputText}
                      </pre>
                    )}
                  </div>
                </details>
              );
            })}
          </div>
        )}

        {hasRenderedMarkdown && (
          <div className="prose">
            {stableBlocks.map((block, idx) => (
              <MemoMarkdownBlock key={idx} text={block} />
            ))}
            {activeTail && <MemoMarkdownBlock key="tail" text={activeTail} />}
          </div>
        )}

        {!isStreamingRow && (
          <div className="msg-foot">
            {m.text && (
              <button
                type="button"
                className="link-btn"
                onClick={() => onCopy(m.id, m.text)}
              >
                {isCopied ? (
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
            <span>{timeLabel}</span>
          </div>
        )}
      </div>
    );
  },
);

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
  onChatWidthCommit,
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
  const leftHandleRef = useRef<HTMLDivElement | null>(null);
  const rightHandleRef = useRef<HTMLDivElement | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const turnNodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const turnCacheRef = useRef<
    Map<string, { turn: number; rawPrompt: string; rawResp: string; busy: boolean; item: TurnIndexItem }>
  >(new Map());
  const [showToBottom, setShowToBottom] = useState(false);
  const [copiedId, setCopiedId] = useState<string>('');
  const [draggingSide, setDraggingSide] = useState<'left' | 'right' | null>(null);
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
  }, [syncHandlePositions, isHero]);

  // Build paragraph/turn index items pairing each user prompt with its following assistant response
  const turnItems = useMemo<TurnIndexItem[]>(() => {
    const list: TurnIndexItem[] = [];
    const prevCache = turnCacheRef.current;
    const nextCache = new Map<
      string,
      { turn: number; rawPrompt: string; rawResp: string; busy: boolean; item: TurnIndexItem }
    >();

    const getOrBuildItem = (
      anchorMsgId: string,
      turn: number,
      rawPrompt: string,
      rawResp: string,
      busy: boolean,
    ): TurnIndexItem => {
      const cached = prevCache.get(anchorMsgId);
      if (
        cached &&
        cached.turn === turn &&
        cached.rawPrompt === rawPrompt &&
        cached.rawResp === rawResp &&
        cached.busy === busy
      ) {
        nextCache.set(anchorMsgId, cached);
        return cached.item;
      }
      const item: TurnIndexItem = {
        turn,
        anchorMsgId,
        prompt: rawPrompt.replace(/\s+/g, ' ').trim(),
        response: rawResp.replace(/\s+/g, ' ').trim(),
        busy,
      };
      nextCache.set(anchorMsgId, { turn, rawPrompt, rawResp, busy, item });
      return item;
    };

    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.role === 'user') {
        let respHead = '';
        let j = i + 1;
        while (j < messages.length && messages[j].role !== 'user') {
          if (messages[j].role === 'assistant' && messages[j].text && respHead.length < 240) {
            const piece = messages[j].text.slice(0, 240 - respHead.length);
            respHead = respHead ? `${respHead} ${piece}` : piece;
          }
          j++;
        }
        const isLatestBusy = streaming && j === messages.length;
        list.push(
          getOrBuildItem(m.id, list.length + 1, m.text.slice(0, 240), respHead.slice(0, 240), isLatestBusy),
        );
      } else if (m.role === 'assistant' && list.length === 0) {
        list.push(
          getOrBuildItem(
            m.id,
            1,
            '助手回复',
            m.text.slice(0, 240),
            streaming && i === messages.length - 1,
          ),
        );
      }
    }
    turnCacheRef.current = nextCache;
    return list;
  }, [messages, streaming]);

  const turnItemsRef = useRef<TurnIndexItem[]>(turnItems);
  turnItemsRef.current = turnItems;

  // Keep active turn synced to latest turn when new messages arrive
  useEffect(() => {
    if (turnItems.length === 0) {
      setActiveTurn(null);
    } else if (!showToBottom) {
      setActiveTurn(turnItems[turnItems.length - 1].turn);
    }
  }, [turnItems.length, showToBottom]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      if (autoScrollRafRef.current !== null) {
        window.cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const jumpToTurn = useCallback((item: TurnIndexItem) => {
    const el = turnNodeRefs.current.get(item.anchorMsgId);
    if (!el) return;
    setActiveTurn(item.turn);
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setFlashMsgId(item.anchorMsgId);
    setTimeout(() => setFlashMsgId((cur) => (cur === item.anchorMsgId ? '' : cur)), 950);
  }, []);

  const commitChatWidth = useCallback(
    (next: number | 'full' | null) => {
      onChatWidthChange(next);
      onChatWidthCommit?.(next);
    },
    [onChatWidthChange, onChatWidthCommit],
  );

  const updateHandlePointerY = useCallback((clientY: number) => {
    const bodyEl = bodyRef.current;
    if (!bodyEl) return;
    const rect = bodyEl.getBoundingClientRect();
    const railHeight = Math.max(60, rect.height - 120);
    const localY = Math.max(30, Math.min(railHeight - 30, Math.round(clientY - rect.top)));
    const cssVal = `${localY}px`;
    leftHandleRef.current?.style.setProperty('--handle-y', cssVal);
    rightHandleRef.current?.style.setProperty('--handle-y', cssVal);
  }, []);

  const startWidthDrag = (side: 'left' | 'right') => (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCleanupRef.current?.();
    const containerW = bodyRef.current?.clientWidth || window.innerWidth;
    const maxW = Math.max(560, containerW - 120);
    const currentW =
      chatWidth === 'full'
        ? maxW
        : typeof chatWidth === 'number'
          ? Math.min(chatWidth, maxW)
          : Math.min(960, Math.max(680, Math.round(containerW * 0.68)));

    const startX = e.clientX;
    let latestW = currentW;
    setDraggingSide(side);
    updateHandlePointerY(e.clientY);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const computeWidth = (clientX: number) => {
      const dx = side === 'right' ? clientX - startX : startX - clientX;
      return Math.max(540, Math.min(maxW, Math.round(currentW + dx * 2)));
    };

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

    const onMove = (ev: PointerEvent) => {
      updateHandlePointerY(ev.clientY);
      latestW = computeWidth(ev.clientX);
      onChatWidthChange(latestW);
    };
    const onUp = (ev: PointerEvent) => {
      const finalW = computeWidth(ev.clientX);
      cleanupDrag();
      commitChatWidth(finalW >= maxW - 12 ? 'full' : finalW);
      setDraggingSide(null);
    };
    const onCancel = () => {
      cleanupDrag();
      commitChatWidth(latestW >= maxW - 12 ? 'full' : latestW);
      setDraggingSide(null);
    };

    dragCleanupRef.current = cleanupDrag;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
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
    if (showToBottom) return;
    if (autoScrollRafRef.current !== null) return;
    autoScrollRafRef.current = window.requestAnimationFrame(() => {
      autoScrollRafRef.current = null;
      const el = scrollRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    });
  }, [messages, pendingPermission, showToBottom, streaming]);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      setShowToBottom(dist > 140);

      // Compute which turn is currently in the upper reading zone
      const items = turnItemsRef.current;
      if (items.length > 0) {
        const containerTop = el.getBoundingClientRect().top;
        const anchorY = containerTop + Math.min(180, el.clientHeight * 0.28);
        let best = items[0].turn;
        for (const item of items) {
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
    });
  }, []);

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

  const registerTurnNode = useCallback((id: string, node: HTMLDivElement | null) => {
    if (node) turnNodeRefs.current.set(id, node);
    else turnNodeRefs.current.delete(id);
  }, []);

  const copyMessage = useCallback(async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? '' : cur)), 1500);
    } catch {
      // ignore
    }
  }, []);

  // Partition config options matching dsh InputBar layout:
  // Left side: Mode / Collaboration / Tools + Approval Policy
  // Right side: Model + Effort + Circular Send Button
  const isTrailingOpt = (opt: ConfigOptionItem) => {
    const kind = classifyConfigOption(opt);
    return kind === 'model' || kind === 'effort';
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
            {pendingPermission.options.map((opt) => {
              const cls = classifyPermissionOption(opt);
              const isAllow = cls === 'allow_once' || cls === 'allow_always';
              return (
                <button
                  key={opt.optionId}
                  className={`btn btn-sm ${isAllow ? 'btn-primary' : 'btn-danger'}`}
                  onClick={() => onResolvePermission(opt.optionId)}
                >
                  {localizePermOptionName(opt)}
                </button>
              );
            })}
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
            ref={leftHandleRef}
            className="width-handle left"
            style={{ left: `${railLayout.leftHandle}px` }}
            data-visible={draggingSide !== null ? 'true' : undefined}
            title="拖动调整对话区域宽度（双击恢复自适应）"
            onPointerMove={(e) => updateHandlePointerY(e.clientY)}
            onPointerDown={startWidthDrag('left')}
            onDoubleClick={() => commitChatWidth(null)}
          />
          <div
            ref={rightHandleRef}
            className="width-handle right"
            style={{ left: `${railLayout.rightHandle}px` }}
            data-visible={draggingSide !== null ? 'true' : undefined}
            title="拖动调整对话区域宽度（双击恢复自适应）"
            onPointerMove={(e) => updateHandlePointerY(e.clientY)}
            onPointerDown={startWidthDrag('right')}
            onDoubleClick={() => commitChatWidth(null)}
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
              {messages.map((m, idx) => (
                <MessageRow
                  key={m.id}
                  m={m}
                  isStreamingRow={streaming && idx === messages.length - 1}
                  isFlashing={flashMsgId === m.id}
                  isCopied={copiedId === m.id}
                  onRegisterRef={registerTurnNode}
                  onCopy={copyMessage}
                />
              ))}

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
