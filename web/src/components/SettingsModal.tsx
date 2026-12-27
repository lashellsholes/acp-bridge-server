import React, { useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Edit3,
  Play,
  PlugZap,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api, getSavedToken, saveToken } from '../api';
import {
  AppSettings,
  DirectApiProvider,
  PermissionPolicy,
  PresetTemplate,
  ProbeResult,
  PublicProvider,
  StdioProvider,
} from '../types';

interface Props {
  open: boolean;
  onClose: () => void;
  providers: PublicProvider[];
  presets: PresetTemplate[];
  settings: AppSettings;
  port: number;
  serverRuntime: { cliPath: string; nodePath: string };
  onRefresh: () => Promise<void>;
  onTokenChanged: (token: string) => void;
}

interface EditorState {
  isNew: boolean;
  id: string;
  kind: 'stdio' | 'direct-api';
  name: string;
  enabled: boolean;
  defaultCwd: string;
  notes: string;
  // stdio fields
  command: string;
  argsText: string;
  envText: string;
  // direct-api fields
  apiFormat: 'openai-compatible' | 'anthropic' | 'gemini';
  baseUrl: string;
  apiKey: string;
  apiKeyMasked: string;
  apiKeyEnv: string;
  modelsText: string;
  defaultModel: string;
  systemPrompt: string;
  toolsMode: 'chat-only' | 'coding-agent';
}

function emptyEditor(kind: 'stdio' | 'direct-api', defaultCwd: string): EditorState {
  return {
    isNew: true,
    id: '',
    kind,
    name: '',
    enabled: true,
    defaultCwd,
    notes: '',
    command: '',
    argsText: '',
    envText: '',
    apiFormat: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    apiKeyMasked: '',
    apiKeyEnv: '',
    modelsText: 'deepseek-chat\ndeepseek-reasoner',
    defaultModel: 'deepseek-reasoner',
    systemPrompt: 'You are a concise, accurate software engineering assistant.',
    toolsMode: 'coding-agent',
  };
}

function providerToEditor(p: PublicProvider): EditorState {
  if (p.kind === 'stdio') {
    const envLines = Object.entries(p.env || {})
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    return {
      ...emptyEditor('stdio', p.defaultCwd),
      isNew: false,
      id: p.id,
      name: p.name,
      enabled: p.enabled,
      defaultCwd: p.defaultCwd || '',
      notes: p.notes || '',
      command: p.command,
      argsText: (p.args || []).join(' '),
      envText: envLines,
    };
  }
  return {
    ...emptyEditor('direct-api', p.defaultCwd),
    isNew: false,
    id: p.id,
    name: p.name,
    enabled: p.enabled,
    defaultCwd: p.defaultCwd || '',
    notes: p.notes || '',
    apiFormat: p.apiFormat,
    baseUrl: p.baseUrl,
    apiKey: '',
    apiKeyMasked: p.apiKeyMasked || '',
    apiKeyEnv: p.apiKeyEnv || '',
    modelsText: (p.models || []).join('\n'),
    defaultModel: p.defaultModel,
    systemPrompt: p.systemPrompt || '',
    toolsMode: p.toolsMode || 'coding-agent',
  };
}

function parseEnvLines(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return env;
}

function parseArgsText(text: string): string[] {
  const t = text.trim();
  if (!t) return [];
  if (t.startsWith('[')) {
    try {
      const arr = JSON.parse(t);
      if (Array.isArray(arr)) return arr.map(String);
    } catch {
      // fall through
    }
  }
  const args: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(t)) !== null) {
    args.push(m[1] ?? m[2] ?? m[3]);
  }
  return args;
}

export const SettingsModal: React.FC<Props> = ({
  open,
  onClose,
  providers,
  presets,
  settings,
  port,
  serverRuntime,
  onRefresh,
  onTokenChanged,
}) => {
  const [tab, setTab] = useState<'providers' | 'general'>('providers');
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [busyMsg, setBusyMsg] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [probeMap, setProbeMap] = useState<Record<string, ProbeResult>>({});
  const [zedProvider, setZedProvider] = useState<PublicProvider | null>(null);
  const [copiedKey, setCopiedKey] = useState<string>('');

  // General settings local state
  const [allowedCwdsText, setAllowedCwdsText] = useState(() => (settings.allowedCwds || []).join('\n'));
  const [favoriteCwdsText, setFavoriteCwdsText] = useState(() => (settings.favoriteCwds || []).join('\n'));
  const [permPolicy, setPermPolicy] = useState<PermissionPolicy>(settings.permissionPolicy || 'ask');
  const [defaultProvId, setDefaultProvId] = useState(settings.defaultProviderId || '');
  const [tokenInput, setTokenInput] = useState(() => getSavedToken());

  React.useEffect(() => {
    if (open) {
      setAllowedCwdsText((settings.allowedCwds || []).join('\n'));
      setFavoriteCwdsText((settings.favoriteCwds || []).join('\n'));
      setPermPolicy(settings.permissionPolicy || 'ask');
      setDefaultProvId(settings.defaultProviderId || '');
      setTokenInput(getSavedToken());
      setErrorMsg('');
    }
  }, [open, settings]);

  const sshCmd = useMemo(
    () =>
      `ssh -N -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -L 127.0.0.1:${port}:127.0.0.1:${port} user@your-vps`,
    [port],
  );

  if (!open) return null;

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 1800);
    } catch {
      // ignore
    }
  };

  const applyPreset = (preset: PresetTemplate) => {
    const defCwd = settings.favoriteCwds?.[0] || settings.allowedCwds?.[0] || '';
    const cfg = preset.config || {};
    let candidateId = String(cfg.id || preset.id);
    if (providers.some((p) => p.id === candidateId)) {
      candidateId = `${candidateId}-${Date.now().toString().slice(-3)}`;
    }
    if (preset.kind === 'stdio') {
      setEditor({
        ...emptyEditor('stdio', defCwd),
        isNew: true,
        id: candidateId,
        name: String(cfg.name || preset.name),
        command: String(cfg.command || ''),
        argsText: Array.isArray(cfg.args) ? cfg.args.join(' ') : '',
        notes: preset.description,
      });
    } else {
      setEditor({
        ...emptyEditor('direct-api', defCwd),
        isNew: true,
        id: candidateId,
        name: String(cfg.name || preset.name),
        apiFormat: cfg.apiFormat || 'openai-compatible',
        baseUrl: String(cfg.baseUrl || ''),
        apiKeyEnv: String(cfg.apiKeyEnv || ''),
        modelsText: Array.isArray(cfg.models) ? cfg.models.join('\n') : '',
        defaultModel: String(cfg.defaultModel || ''),
        systemPrompt: String(cfg.systemPrompt || ''),
        toolsMode: cfg.toolsMode || 'coding-agent',
        notes: preset.description,
      });
    }
    setErrorMsg('');
  };

  const handleSaveEditor = async () => {
    if (!editor) return;
    setErrorMsg('');
    setBusyMsg('正在保存 Provider...');
    try {
      const base = {
        id: editor.id.trim(),
        kind: editor.kind,
        name: editor.name.trim(),
        defaultCwd: editor.defaultCwd.trim(),
        enabled: editor.enabled,
        notes: editor.notes.trim(),
      };
      const payload =
        editor.kind === 'stdio'
          ? {
              ...base,
              command: editor.command.trim(),
              args: parseArgsText(editor.argsText),
              env: parseEnvLines(editor.envText),
            }
          : {
              ...base,
              apiFormat: editor.apiFormat,
              baseUrl: editor.baseUrl.trim(),
              apiKey: editor.apiKey.trim(),
              apiKeyEnv: editor.apiKeyEnv.trim(),
              models: editor.modelsText
                .split(/[\n,]/)
                .map((s) => s.trim())
                .filter(Boolean),
              defaultModel: editor.defaultModel.trim(),
              systemPrompt: editor.systemPrompt,
              toolsMode: editor.toolsMode,
            };

      if (editor.isNew) {
        await api.createProvider(payload);
      } else {
        await api.updateProvider(editor.id, payload);
      }
      await onRefresh();
      setEditor(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMsg('');
    }
  };

  const handleFetchModels = async () => {
    if (!editor || editor.kind !== 'direct-api') return;
    setErrorMsg('');
    setBusyMsg('正在拉取远程 /models 列表...');
    try {
      const res = await api.fetchModels({
        providerId: editor.isNew ? '' : editor.id,
        apiFormat: editor.apiFormat,
        baseUrl: editor.baseUrl.trim(),
        apiKey: editor.apiKey.trim(),
        apiKeyEnv: editor.apiKeyEnv.trim(),
      });
      if (res.models.length) {
        setEditor({
          ...editor,
          modelsText: res.models.join('\n'),
          defaultModel: editor.defaultModel || res.models[0],
        });
      } else {
        setErrorMsg('接口返回了空的模型列表，请手动填写');
      }
    } catch (err) {
      setErrorMsg(`拉取模型失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyMsg('');
    }
  };

  const handleProbe = async (id: string) => {
    setErrorMsg('');
    setBusyMsg(`正在测试 ${id} 的 ACP initialize 握手...`);
    try {
      const res = await api.probeProvider(id);
      setProbeMap((prev) => ({ ...prev, [id]: res }));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMsg('');
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm(`确定删除 Provider "${id}" 吗？`)) return;
    setErrorMsg('');
    try {
      await api.deleteProvider(id);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveGeneral = async () => {
    setErrorMsg('');
    setBusyMsg('正在保存全局设置...');
    try {
      const allowedCwds = allowedCwdsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const favoriteCwds = favoriteCwdsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      await api.updateSettings({
        allowedCwds,
        favoriteCwds,
        permissionPolicy: permPolicy,
        defaultProviderId: defaultProvId,
      });
      if (tokenInput.trim() && tokenInput.trim() !== getSavedToken()) {
        saveToken(tokenInput.trim());
        onTokenChanged(tokenInput.trim());
      }
      await onRefresh();
      setBusyMsg('设置已保存');
      setTimeout(() => setBusyMsg(''), 1500);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setBusyMsg('');
    }
  };

  const buildZedSnippets = (p: PublicProvider) => {
    const token = getSavedToken() || 'YOUR_BRIDGE_TOKEN';
    const remoteSshCfg =
      p.kind === 'stdio'
        ? {
            agent_servers: {
              [p.name]: {
                type: 'custom',
                command: p.status.detectedBinary || p.command,
                args: p.args,
              },
            },
          }
        : {
            agent_servers: {
              [p.name]: {
                type: 'custom',
                command: serverRuntime.nodePath || 'node',
                args: [serverRuntime.cliPath, '--acp-server', '--provider', p.id],
              },
            },
          };

    const sshTunnelProxyCfg = {
      agent_servers: {
        [`${p.name} (via localhost:${port})`]: {
          type: 'custom',
          command: 'node',
          args: [
            '/path/to/local/acp-bridge-server/server/dist/cli.js',
            '--stdio-proxy',
            '--url',
            `http://127.0.0.1:${port}`,
            '--provider',
            p.id,
            '--token',
            token,
          ],
        },
      },
    };

    return {
      remoteSsh: JSON.stringify(remoteSshCfg, null, 2),
      proxy: JSON.stringify(sshTunnelProxyCfg, null, 2),
    };
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div style={{ fontWeight: 800, fontSize: 15 }}>⚙️ 设置与 ACP Provider 管理</div>
          <button className="btn btn-sm" onClick={onClose}>
            <X size={14} /> 关闭
          </button>
        </div>

        <div className="modal-tabs">
          <button
            className={`tab-btn ${tab === 'providers' ? 'active' : ''}`}
            onClick={() => setTab('providers')}
          >
            Providers（外部 CLI & 直连 API）
          </button>
          <button
            className={`tab-btn ${tab === 'general' ? 'active' : ''}`}
            onClick={() => setTab('general')}
          >
            工作区 / 权限 / 连接
          </button>
        </div>

        <div className="modal-body">
          {errorMsg && (
            <div
              style={{
                marginBottom: 12,
                padding: '8px 12px',
                borderRadius: 8,
                background: 'rgba(239,68,68,0.12)',
                border: '1px solid rgba(239,68,68,0.4)',
                color: '#fca5a5',
                fontSize: 12.5,
              }}
            >
              {errorMsg}
            </div>
          )}
          {busyMsg && (
            <div
              style={{
                marginBottom: 12,
                padding: '7px 12px',
                borderRadius: 8,
                background: 'rgba(59,130,246,0.12)',
                border: '1px solid rgba(59,130,246,0.35)',
                color: '#93c5fd',
                fontSize: 12.5,
              }}
            >
              {busyMsg}
            </div>
          )}

          {tab === 'providers' && !editor && (
            <>
              <div style={{ marginBottom: 8, fontSize: 12, color: 'var(--muted)', fontWeight: 600 }}>
                一键套用模板新建（支持外部已登录 CLI 与内置直连 API ACP Server）：
              </div>
              <div className="preset-strip">
                {presets.map((pr) => (
                  <button
                    key={pr.id}
                    className="btn btn-sm"
                    title={pr.description}
                    onClick={() => applyPreset(pr)}
                  >
                    <Plus size={12} /> {pr.name}
                  </button>
                ))}
                <button
                  className="btn btn-sm btn-primary"
                  onClick={() =>
                    setEditor(
                      emptyEditor('direct-api', settings.favoriteCwds?.[0] || settings.allowedCwds?.[0] || ''),
                    )
                  }
                >
                  <Plus size={12} /> 手动新增自定义 Provider
                </button>
              </div>

              {providers.map((p) => {
                const probe = probeMap[p.id];
                return (
                  <div key={p.id} className="card-row">
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <strong>{p.name}</strong>
                        <span className="badge mono">{p.id}</span>
                        <span className={`badge ${p.kind === 'direct-api' ? 'accent' : ''}`}>
                          {p.kind === 'direct-api' ? `Direct-API (${p.apiFormat})` : 'stdio CLI Bridge'}
                        </span>
                        {p.kind === 'stdio' ? (
                          <span className={`badge ${p.status.detectedBinary ? 'ok' : 'warn'}`}>
                            {p.status.detectedBinary
                              ? `✓ ${p.status.detectedBinary}`
                              : `未找到 ${p.command}`}
                          </span>
                        ) : (
                          <span className={`badge ${p.status.available ? 'ok' : 'warn'}`}>
                            {p.hasApiKey
                              ? `Key: ${p.apiKeyMasked}`
                              : p.hasApiKeyEnv
                                ? `Env: $${p.apiKeyEnv}`
                                : '未配置 Key'}
                          </span>
                        )}
                        {p.status.running && (
                          <span className="badge ok">
                            <span className="dot ok" /> 运行中{p.status.pid ? ` #${p.status.pid}` : ''}
                          </span>
                        )}
                        {!p.enabled && <span className="badge">已禁用</span>}
                      </div>

                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 5 }}>
                        {p.kind === 'stdio'
                          ? `${p.command} ${(p.args || []).join(' ')}`
                          : `${p.baseUrl} · 默认模型: ${p.defaultModel} · 工具: ${p.toolsMode}`}
                      </div>
                      {p.notes && (
                        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 3 }}>{p.notes}</div>
                      )}

                      {probe && (
                        <div
                          style={{
                            marginTop: 8,
                            padding: '7px 10px',
                            borderRadius: 7,
                            fontSize: 11.5,
                            background: probe.ok ? 'rgba(34,197,94,0.08)' : 'rgba(239,68,68,0.1)',
                            border: `1px solid ${probe.ok ? 'rgba(34,197,94,0.35)' : 'rgba(239,68,68,0.4)'}`,
                          }}
                        >
                          <div style={{ fontWeight: 700, color: probe.ok ? '#4ade80' : '#fca5a5' }}>
                            {probe.ok
                              ? `✓ ACP 握手成功 (${probe.elapsedMs}ms) · ${probe.initializeResult?.agentInfo?.name || ''} ${probe.initializeResult?.agentInfo?.version || ''}`
                              : `✗ 握手失败 (${probe.elapsedMs}ms): ${probe.error}`}
                          </div>
                          {probe.stderr.length > 0 && (
                            <pre
                              className="mono"
                              style={{
                                margin: '5px 0 0',
                                maxHeight: 100,
                                overflow: 'auto',
                                fontSize: 11,
                                color: '#94a3b8',
                                whiteSpace: 'pre-wrap',
                              }}
                            >
                              {probe.stderr.join('\n')}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', flexShrink: 0 }}>
                      <button className="btn btn-sm" onClick={() => handleProbe(p.id)} title="测试 ACP initialize 握手">
                        <PlugZap size={12} /> 测试握手
                      </button>
                      <button className="btn btn-sm" onClick={() => setZedProvider(p)} title="查看 Zed settings.json 配置">
                        <Copy size={12} /> Zed 配置
                      </button>
                      {p.status.running ? (
                        <button
                          className="btn btn-sm"
                          onClick={async () => {
                            await api.stopProvider(p.id);
                            await onRefresh();
                          }}
                        >
                          <Square size={12} /> 停止
                        </button>
                      ) : (
                        <button
                          className="btn btn-sm"
                          onClick={async () => {
                            try {
                              await api.startProvider(p.id);
                              await onRefresh();
                            } catch (e) {
                              setErrorMsg(e instanceof Error ? e.message : String(e));
                            }
                          }}
                        >
                          <Play size={12} /> 启动
                        </button>
                      )}
                      <button className="btn btn-sm" onClick={() => setEditor(providerToEditor(p))}>
                        <Edit3 size={12} /> 编辑
                      </button>
                      <button className="btn btn-sm btn-danger" onClick={() => handleDelete(p.id)}>
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })}

              {zedProvider && (
                <div
                  style={{
                    marginTop: 14,
                    padding: 14,
                    borderRadius: 10,
                    background: '#020617',
                    border: '1px solid #3b82f6',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <strong>Zed 接入配置（~/.config/zed/settings.json）— {zedProvider.name}</strong>
                    <button className="btn btn-sm" onClick={() => setZedProvider(null)}>
                      <X size={12} />
                    </button>
                  </div>
                  {(() => {
                    const sn = buildZedSnippets(zedProvider);
                    return (
                      <div className="grid-2">
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5, fontSize: 12 }}>
                            <span>方式 A：Zed Remote SSH 在 VPS 上直接运行</span>
                            <button className="btn btn-sm" onClick={() => copyText('zed-remote', sn.remoteSsh)}>
                              {copiedKey === 'zed-remote' ? <Check size={12} /> : <Copy size={12} />} 复制
                            </button>
                          </div>
                          <pre className="code-block" style={{ fontSize: 11.5 }}>{sn.remoteSsh}</pre>
                        </div>
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5, fontSize: 12 }}>
                            <span>方式 B：本机 Zed 经 127.0.0.1:{port} 代理转发</span>
                            <button className="btn btn-sm" onClick={() => copyText('zed-proxy', sn.proxy)}>
                              {copiedKey === 'zed-proxy' ? <Check size={12} /> : <Copy size={12} />} 复制
                            </button>
                          </div>
                          <pre className="code-block" style={{ fontSize: 11.5 }}>{sn.proxy}</pre>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              )}
            </>
          )}

          {tab === 'providers' && editor && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <strong>{editor.isNew ? '新增 Provider' : `编辑 Provider: ${editor.id}`}</strong>
                <button className="btn btn-sm" onClick={() => setEditor(null)}>
                  返回列表
                </button>
              </div>

              <div className="grid-2" style={{ marginBottom: 12 }}>
                <div className="field">
                  <label>模式 (kind)</label>
                  <select
                    className="select"
                    value={editor.kind}
                    disabled={!editor.isNew}
                    onChange={(e) =>
                      setEditor({ ...editor, kind: e.target.value as 'stdio' | 'direct-api' })
                    }
                  >
                    <option value="stdio">stdio CLI Bridge（调用 VPS 已登录的 Devin/Codex/Cursor/Gemini/DSH 等）</option>
                    <option value="direct-api">Direct-API ACP Server（内置 ACP 服务端，直连大模型 API 地址）</option>
                  </select>
                </div>
                <div className="field">
                  <label>Provider ID（英文/数字/连字符）</label>
                  <input
                    className="input mono"
                    value={editor.id}
                    disabled={!editor.isNew}
                    placeholder="如 deepseek-api 或 my-devin"
                    onChange={(e) => setEditor({ ...editor, id: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>显示名称</label>
                  <input
                    className="input"
                    value={editor.name}
                    placeholder="如 DeepSeek Direct API"
                    onChange={(e) => setEditor({ ...editor, name: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>默认工作区目录 (defaultCwd)</label>
                  <input
                    className="input mono"
                    value={editor.defaultCwd}
                    placeholder="/home/yser/Projects"
                    onChange={(e) => setEditor({ ...editor, defaultCwd: e.target.value })}
                  />
                </div>
              </div>

              {editor.kind === 'stdio' ? (
                <>
                  <div className="grid-2" style={{ marginBottom: 12 }}>
                    <div className="field">
                      <label>可执行命令 (command)</label>
                      <input
                        className="input mono"
                        value={editor.command}
                        placeholder="如 devin / codex-acp / agent / gemini / dsh"
                        onChange={(e) => setEditor({ ...editor, command: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>启动参数 (args，空格分隔或 JSON 数组)</label>
                      <input
                        className="input mono"
                        value={editor.argsText}
                        placeholder="如 acp 或 --profile acp 或 --acp"
                        onChange={(e) => setEditor({ ...editor, argsText: e.target.value })}
                      />
                    </div>
                  </div>
                  <div className="field" style={{ marginBottom: 12 }}>
                    <label>附加环境变量（每行一条 KEY=VALUE，默认已自动继承 VPS 当前用户登录态）</label>
                    <textarea
                      className="textarea mono"
                      rows={3}
                      value={editor.envText}
                      placeholder={'RUST_LOG=info\nHTTP_PROXY=http://127.0.0.1:7890'}
                      onChange={(e) => setEditor({ ...editor, envText: e.target.value })}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="grid-2" style={{ marginBottom: 12 }}>
                    <div className="field">
                      <label>API 协议格式</label>
                      <select
                        className="select"
                        value={editor.apiFormat}
                        onChange={(e) =>
                          setEditor({
                            ...editor,
                            apiFormat: e.target.value as 'openai-compatible' | 'anthropic' | 'gemini',
                          })
                        }
                      >
                        <option value="openai-compatible">OpenAI 兼容 (/chat/completions — DeepSeek/OpenAI/OpenRouter/vLLM/NewAPI)</option>
                        <option value="anthropic">Anthropic Messages (/v1/messages)</option>
                        <option value="gemini">Google Gemini (/v1beta/models/...)</option>
                      </select>
                    </div>
                    <div className="field">
                      <label>API Base URL</label>
                      <input
                        className="input mono"
                        value={editor.baseUrl}
                        placeholder="https://api.deepseek.com/v1"
                        onChange={(e) => setEditor({ ...editor, baseUrl: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>
                        API Key（直填，{editor.apiKeyMasked ? `当前已保存 ${editor.apiKeyMasked}，留空保留原值` : '或用右侧环境变量名'}）
                      </label>
                      <input
                        className="input mono"
                        type="password"
                        value={editor.apiKey}
                        placeholder={editor.apiKeyMasked || 'sk-...'}
                        onChange={(e) => setEditor({ ...editor, apiKey: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>或读取 VPS 环境变量名 (apiKeyEnv，推荐)</label>
                      <input
                        className="input mono"
                        value={editor.apiKeyEnv}
                        placeholder="如 DEEPSEEK_API_KEY / OPENAI_API_KEY"
                        onChange={(e) => setEditor({ ...editor, apiKeyEnv: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>默认模型 (defaultModel)</label>
                      <input
                        className="input mono"
                        value={editor.defaultModel}
                        placeholder="如 deepseek-reasoner / gpt-4.1"
                        onChange={(e) => setEditor({ ...editor, defaultModel: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>内置工具模式 (toolsMode)</label>
                      <select
                        className="select"
                        value={editor.toolsMode}
                        onChange={(e) =>
                          setEditor({
                            ...editor,
                            toolsMode: e.target.value as 'chat-only' | 'coding-agent',
                          })
                        }
                      >
                        <option value="coding-agent">Coding Agent（读写/搜索/Shell，写操作弹 ACP 审批）</option>
                        <option value="chat-only">Chat Only（纯对话 + 思考流，不执行任何本地工具）</option>
                      </select>
                    </div>
                  </div>

                  <div className="field" style={{ marginBottom: 12 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <label>可选模型列表（每行一个，将在对话页顶部以 ACP configOptions 下拉切换）</label>
                      <button type="button" className="btn btn-sm" onClick={handleFetchModels}>
                        <RefreshCw size={12} /> 从 API 拉取模型列表
                      </button>
                    </div>
                    <textarea
                      className="textarea mono"
                      rows={3}
                      value={editor.modelsText}
                      placeholder={'deepseek-reasoner\ndeepseek-chat'}
                      onChange={(e) => setEditor({ ...editor, modelsText: e.target.value })}
                    />
                  </div>

                  <div className="field" style={{ marginBottom: 12 }}>
                    <label>System Prompt</label>
                    <textarea
                      className="textarea"
                      rows={2}
                      value={editor.systemPrompt}
                      onChange={(e) => setEditor({ ...editor, systemPrompt: e.target.value })}
                    />
                  </div>
                </>
              )}

              <div className="grid-2" style={{ marginBottom: 14 }}>
                <div className="field">
                  <label>备注（可选）</label>
                  <input
                    className="input"
                    value={editor.notes}
                    onChange={(e) => setEditor({ ...editor, notes: e.target.value })}
                  />
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 22, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={editor.enabled}
                    onChange={(e) => setEditor({ ...editor, enabled: e.target.checked })}
                  />
                  启用该 Provider（显示在左侧切换栏）
                </label>
              </div>

              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn btn-primary" onClick={handleSaveEditor}>
                  保存 Provider
                </button>
                <button className="btn" onClick={() => setEditor(null)}>
                  取消
                </button>
              </div>
            </div>
          )}

          {tab === 'general' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="field">
                <label>本机 SSH 端口映射命令（在本地电脑终端执行）</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input className="input mono" style={{ flex: 1 }} readOnly value={sshCmd} />
                  <button className="btn" onClick={() => copyText('ssh', sshCmd)}>
                    {copiedKey === 'ssh' ? <Check size={14} /> : <Copy size={14} />} 复制
                  </button>
                </div>
              </div>

              <div className="grid-2">
                <div className="field">
                  <label>Bearer Token（存储在浏览器 localStorage）</label>
                  <input
                    className="input mono"
                    type="password"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>默认权限审批策略（处理 session/request_permission）</label>
                  <select
                    className="select"
                    value={permPolicy}
                    onChange={(e) => setPermPolicy(e.target.value as PermissionPolicy)}
                  >
                    <option value="ask">每次弹窗询问（最安全，推荐）</option>
                    <option value="allow-readonly">自动放行只读/搜索类，写入/执行弹窗询问</option>
                    <option value="allow-all">全部自动放行（仅受信环境）</option>
                  </select>
                </div>
              </div>

              <div className="field">
                <label>默认 Provider</label>
                <select
                  className="select"
                  value={defaultProvId}
                  onChange={(e) => setDefaultProvId(e.target.value)}
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.id})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid-2">
                <div className="field">
                  <label>允许的工作区目录白名单 (allowedCwds，每行一个绝对路径)</label>
                  <textarea
                    className="textarea mono"
                    rows={4}
                    value={allowedCwdsText}
                    onChange={(e) => setAllowedCwdsText(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>常用快捷工作区 (favoriteCwds，每行一个)</label>
                  <textarea
                    className="textarea mono"
                    rows={4}
                    value={favoriteCwdsText}
                    onChange={(e) => setFavoriteCwdsText(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <button className="btn btn-primary" onClick={handleSaveGeneral}>
                  保存全局设置
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
