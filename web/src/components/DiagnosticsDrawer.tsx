import React from 'react';
import { Trash2, X } from 'lucide-react';
import { DiagEvent } from '../types';

interface Props {
  open: boolean;
  events: DiagEvent[];
  onClear: () => void;
  onClose: () => void;
}

export const DiagnosticsDrawer: React.FC<Props> = ({ open, events, onClear, onClose }) => {
  if (!open) return null;
  return (
    <div className="diag-drawer">
      <div className="diag-head">
        <span>诊断日志（错误输出与进程状态，与对话协议流严格隔离）</span>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="btn btn-sm" onClick={onClear}>
            <Trash2 size={11} /> 清空
          </button>
          <button className="btn btn-sm" onClick={onClose}>
            <X size={11} /> 收起
          </button>
        </div>
      </div>
      <div className="diag-body">
        {events.length === 0 ? (
          <div style={{ color: 'var(--text-tertiary)' }}>暂无诊断日志。</div>
        ) : (
          events.map((ev, idx) => (
            <div key={idx} style={{ color: ev.stream === 'lifecycle' ? 'var(--accent-text)' : 'var(--err-text)' }}>
              [{new Date(ev.ts).toLocaleTimeString()}] [{ev.stream === 'lifecycle' ? '生命周期' : '错误输出'}] {ev.text}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
