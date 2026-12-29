import React, { useEffect, useMemo, useRef, useState } from 'react';

export interface TurnIndexItem {
  turn: number;
  anchorMsgId: string;
  prompt: string;
  response: string;
  busy?: boolean;
}

interface Props {
  side: 'left' | 'right';
  centerX: number;
  items: TurnIndexItem[];
  activeTurn: number | null;
  onJump: (item: TurnIndexItem) => void;
}

const MARK_PITCH = 12;

export const TurnNavigator: React.FC<Props> = React.memo(({ side, centerX, items, activeTurn, onJump }) => {
  const [hoveredTurn, setHoveredTurn] = useState<number | null>(null);
  const [scrollState, setScrollState] = useState({ top: 0, fadeTop: false, fadeBottom: false });
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const pointerInsideRef = useRef(false);

  const indexMap = useMemo(() => {
    const m = new Map<number, number>();
    items.forEach((it, idx) => m.set(it.turn, idx));
    return m;
  }, [items]);

  const syncScrollFades = () => {
    const el = scrollerRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    setScrollState({
      top,
      fadeTop: top > 2,
      fadeBottom: top < maxScroll - 2,
    });
  };

  useEffect(() => {
    syncScrollFades();
  }, [items.length]);

  useEffect(() => {
    if (pointerInsideRef.current || activeTurn === null) return;
    const el = scrollerRef.current;
    const idx = indexMap.get(activeTurn);
    if (!el || idx === undefined) return;
    const center = idx * MARK_PITCH + MARK_PITCH / 2 + 6;
    const viewH = el.clientHeight;
    if (viewH <= 0) return;
    if (center < el.scrollTop + 24 || center > el.scrollTop + viewH - 24) {
      el.scrollTo({
        top: Math.max(0, center - viewH / 2),
        behavior: 'smooth',
      });
    }
  }, [activeTurn, indexMap]);

  if (items.length === 0) return null;

  const previewIdx = hoveredTurn !== null ? indexMap.get(hoveredTurn) : undefined;
  const previewItem = previewIdx !== undefined ? items[previewIdx] : undefined;
  const previewCenter =
    previewIdx !== undefined ? previewIdx * MARK_PITCH + MARK_PITCH / 2 + 6 - scrollState.top : 0;

  return (
    <nav
      className={`turn-rail-frame ${side}`}
      style={{ left: `${centerX}px` }}
      aria-label={side === 'left' ? '左侧对话段落游标索引' : '右侧对话段落游标索引'}
      onPointerEnter={() => {
        pointerInsideRef.current = true;
      }}
      onPointerLeave={() => {
        pointerInsideRef.current = false;
        setHoveredTurn(null);
      }}
    >
      <div
        ref={scrollerRef}
        className={`turn-rail-scroller ${scrollState.fadeTop ? 'fade-top' : ''} ${scrollState.fadeBottom ? 'fade-bottom' : ''}`}
        onScroll={syncScrollFades}
      >
        <div className="turn-rail-marks" style={{ height: items.length * MARK_PITCH + 12 }}>
          {items.map((item, idx) => {
            const isActive = item.turn === activeTurn;
            const isPreview = item.turn === hoveredTurn;
            return (
              <button
                key={item.anchorMsgId}
                type="button"
                className={`turn-mark ${isActive ? 'active' : isPreview ? 'preview' : ''} ${item.busy ? 'busy' : ''}`}
                style={{ top: idx * MARK_PITCH + 6 }}
                aria-label={`跳转到第 ${item.turn} 轮对话`}
                aria-current={isActive ? 'true' : undefined}
                onPointerEnter={() => setHoveredTurn(item.turn)}
                onFocus={() => setHoveredTurn(item.turn)}
                onBlur={() => setHoveredTurn(null)}
                onClick={() => onJump(item)}
              />
            );
          })}
        </div>
      </div>

      {previewItem && (
        <div
          role="tooltip"
          className={`turn-preview ${side}`}
          style={{ '--turn-preview-center': `${previewCenter}px` } as React.CSSProperties}
        >
          <div className="turn-preview-head">
            <span className="turn-preview-num">#{previewItem.turn}</span>
            <span className="turn-preview-prompt">
              {previewItem.prompt || `第 ${previewItem.turn} 轮对话`}
            </span>
          </div>
          {previewItem.response && (
            <div className="turn-preview-resp">{previewItem.response}</div>
          )}
        </div>
      )}
    </nav>
  );
});
