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
        <span>诊断日志（stderr / 进程生命周期，与 ACP 协议流严格隔离）</span>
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
          <div style={{ color: '#475569' }}>暂无 stderr 或生命周期日志。</div>
        ) : (
          events.map((ev, idx) => (
            <div key={idx} style={{ color: ev.stream === 'lifecycle' ? '#93c5fd' : '#fca5a5' }}>
              [{new Date(ev.ts).toLocaleTimeString()}] [{ev.stream}] {ev.text}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
