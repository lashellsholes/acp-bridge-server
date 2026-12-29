import React from 'react';
import { Moon, Sparkles, Sun } from 'lucide-react';

interface TokenGateProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  serverPort: number;
  tokenDraft: string;
  onTokenDraftChange: (value: string) => void;
  authError: string;
  onSubmit: (e: React.FormEvent) => void;
}

export const TokenGate: React.FC<TokenGateProps> = React.memo(
  ({ theme, onToggleTheme, serverPort, tokenDraft, onTokenDraftChange, authError, onSubmit }) => {
    return (
      <div className="token-gate">
        <form className="token-box" onSubmit={onSubmit}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <span className="brand-mark">
                <Sparkles size={15} />
              </span>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>ACP 桥接控制台</h2>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={onToggleTheme}
              title={theme === 'light' ? '切换到深色外观' : '切换到浅色外观'}
            >
              {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
            </button>
          </div>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13, lineHeight: 1.65, marginTop: 0 }}>
            请输入服务端生成的完整访问令牌以解锁连接（在服务器上执行{' '}
            <code className="inline-code">cat ~/.config/acp-bridge-server/token</code> 获取，启动日志仅打印脱敏前缀{' '}
            <code className="inline-code">acp_xxxx***</code>）。
          </p>
          {authError && (
            <div style={{ color: 'var(--err-text)', fontSize: 12.5, marginBottom: 10 }}>{authError}</div>
          )}
          <div className="field" style={{ marginBottom: 16 }}>
            <label>访问令牌</label>
            <input
              className="input mono"
              type="password"
              autoFocus
              placeholder="acp_..."
              value={tokenDraft}
              onChange={(e) => onTokenDraftChange(e.target.value)}
            />
          </div>
          <button className="btn btn-primary" style={{ width: '100%', height: 38, borderRadius: 10 }} type="submit">
            连接本地服务（127.0.0.1:{serverPort}）
          </button>
        </form>
      </div>
    );
  },
);
