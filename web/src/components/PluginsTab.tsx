import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  FilePlus2,
  FolderSearch,
  Layers,
  Power,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api';
import {
  AuditLogEntry,
  CoreServiceInfo,
  EffectMetaItem,
  PluginConfigField,
  PluginPublicRecord,
  RegisteredToolInfo,
} from '../types';

interface Props {
  active: boolean;
}

const STATE_LABEL: Record<PluginPublicRecord['state'], { text: string; cls: string }> = {
  active: { text: '运行中', cls: 'ok' },
  pending: { text: '等待依赖', cls: 'warn' },
  loading: { text: '加载中', cls: 'accent' },
  failed: { text: '加载失败', cls: 'warn' },
  unloading: { text: '卸载中', cls: '' },
  disabled: { text: '已停用', cls: '' },
};

const CATEGORY_LABEL: Record<string, string> = {
  core: '核心',
  tools: '工具',
  policy: '安全策略',
  observability: '观测审计',
  context: '上下文',
  custom: '本地扩展',
};

function flattenEffects(effects: EffectMetaItem[], depth = 0): Array<{ label: string; depth: number }> {
  const out: Array<{ label: string; depth: number }> = [];
  for (const eff of effects) {
    out.push({ label: eff.label, depth });
    if (eff.children?.length) {
      out.push(...flattenEffects(eff.children, depth + 1));
    }
  }
  return out;
}

function buildListTextDrafts(
  fields: PluginConfigField[],
  cfg: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of fields) {
    if (field.type !== 'string-list') continue;
    const val = cfg[field.key] ?? field.defaultValue;
    out[field.key] = Array.isArray(val) ? val.join('\n') : String(val ?? '');
  }
  return out;
}

function mergeListDraftsIntoConfig(
  fields: PluginConfigField[],
  cfg: Record<string, unknown>,
  drafts: Record<string, string>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...cfg };
  for (const field of fields) {
    if (field.type !== 'string-list') continue;
    if (Object.prototype.hasOwnProperty.call(drafts, field.key)) {
      merged[field.key] = drafts[field.key]
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return merged;
}

export const PluginsTab: React.FC<Props> = ({ active }) => {
  const [pluginsDir, setPluginsDir] = useState('');
  const [plugins, setPlugins] = useState<PluginPublicRecord[]>([]);
  const [services, setServices] = useState<CoreServiceInfo[]>([]);
  const [tools, setTools] = useState<RegisteredToolInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyMsg, setBusyMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Expand config or effects per plugin
  const [editingId, setEditingId] = useState<string | null>(null);
  const [configDraft, setConfigDraft] = useState<Record<string, unknown>>({});
  const [listTextDrafts, setListTextDrafts] = useState<Record<string, string>>({});
  const [rawJsonMode, setRawJsonMode] = useState(false);
  const [rawJsonText, setRawJsonText] = useState('{}');
  const [effectsOpenMap, setEffectsOpenMap] = useState<Record<string, boolean>>({});

  // Starter / Local install inline drawers
  const [showStarterForm, setShowStarterForm] = useState(false);
  const [starterId, setStarterId] = useState('');
  const [starterName, setStarterName] = useState('');
  const [showInstallForm, setShowInstallForm] = useState(false);
  const [localPathInput, setLocalPathInput] = useState('');

  // Audit logs viewer
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditActive, setAuditActive] = useState(false);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await api.getPlugins();
      setPluginsDir(res.pluginsDir);
      setPlugins(res.plugins);
      setServices(res.services);
      setTools(res.tools);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadAudit = useCallback(async () => {
    try {
      const res = await api.getAuditLogs(60);
      setAuditActive(res.active);
      setAuditLogs(res.entries);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (active) {
      void loadAll();
      if (auditOpen) void loadAudit();
    }
  }, [active, auditOpen, loadAll, loadAudit]);

  const handleToggle = async (p: PluginPublicRecord) => {
    setErrorMsg('');
    setBusyMsg(`${p.enabled ? '正在停用' : '正在启用'}插件「${p.displayName}」...`);
    try {
      if (p.enabled) {
        await api.disablePlugin(p.id);
      } else {
        await api.enablePlugin(p.id);
      }
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMsg('');
    }
  };

  const handleReload = async (p: PluginPublicRecord) => {
    setErrorMsg('');
    setBusyMsg(`正在热重载插件「${p.displayName}」...`);
    try {
      await api.reloadPlugin(p.id);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMsg('');
    }
  };

  const handleDelete = async (p: PluginPublicRecord) => {
    const deleteDiskFile = window.confirm(
      `确定移除本地插件「${p.displayName}」？\n\n点击「确定」将卸载并移除记录（不会删盘，如需连同磁盘文件删除请手动清理插件目录）。`,
    );
    if (!deleteDiskFile) return;
    setErrorMsg('');
    setBusyMsg(`正在移除插件「${p.displayName}」...`);
    try {
      await api.deletePlugin(p.id, false);
      if (editingId === p.id) setEditingId(null);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMsg('');
    }
  };

  const openConfigEditor = (p: PluginPublicRecord) => {
    if (editingId === p.id) {
      setEditingId(null);
      return;
    }
    const initialCfg = { ...(p.config || {}) };
    setEditingId(p.id);
    setConfigDraft(initialCfg);
    setListTextDrafts(buildListTextDrafts(p.configFields, initialCfg));
    setRawJsonText(JSON.stringify(initialCfg, null, 2));
    setRawJsonMode(p.configFields.length === 0);
    setErrorMsg('');
  };

  const handleSaveConfig = async (p: PluginPublicRecord) => {
    setErrorMsg('');
    setBusyMsg(`正在校验并热更新「${p.displayName}」配置...`);
    try {
      let payload: Record<string, unknown>;
      if (rawJsonMode) {
        payload = JSON.parse(rawJsonText || '{}');
      } else {
        payload = mergeListDraftsIntoConfig(p.configFields, configDraft, listTextDrafts);
      }
      await api.updatePluginConfig(p.id, payload);
      await loadAll();
      setEditingId(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMsg('');
    }
  };

  const handleScan = async () => {
    setErrorMsg('');
    setBusyMsg('正在扫描本地插件目录...');
    try {
      await api.scanPlugins();
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMsg('');
    }
  };

  const handleCreateStarter = async () => {
    if (!starterId.trim()) {
      setErrorMsg('请填写示例插件 ID（仅限小写字母、数字和连字符）');
      return;
    }
    setErrorMsg('');
    setBusyMsg('正在生成并挂载本地示例插件...');
    try {
      await api.createStarterPlugin(starterId.trim(), starterName.trim() || undefined);
      setStarterId('');
      setStarterName('');
      setShowStarterForm(false);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMsg('');
    }
  };

  const handleInstallLocal = async () => {
    if (!localPathInput.trim()) {
      setErrorMsg('请输入本地 .mjs / .js 插件文件的绝对路径');
      return;
    }
    setErrorMsg('');
    setBusyMsg('正在挂载本地插件文件...');
    try {
      await api.installLocalPlugin(localPathInput.trim());
      setLocalPathInput('');
      setShowInstallForm(false);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMsg('');
    }
  };

  const renderConfigField = (field: PluginConfigField) => {
    const val = configDraft[field.key] ?? field.defaultValue;
    if (field.type === 'boolean') {
      return (
        <label
          key={field.key}
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            fontSize: 12.5,
            cursor: 'pointer',
            padding: '4px 0',
          }}
        >
          <input
            type="checkbox"
            checked={Boolean(val)}
            style={{ marginTop: 2 }}
            onChange={(e) => setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.checked }))}
          />
          <div>
            <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{field.label}</div>
            {field.description && (
              <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 2 }}>{field.description}</div>
            )}
          </div>
        </label>
      );
    }

    if (field.type === 'number') {
      return (
        <div key={field.key} className="field">
          <label>{field.label}</label>
          <input
            className="input mono"
            type="number"
            value={val === undefined || val === null ? '' : String(val)}
            onChange={(e) => {
              const num = Number(e.target.value);
              setConfigDraft((prev) => ({ ...prev, [field.key]: Number.isFinite(num) ? num : 0 }));
            }}
          />
          {field.description && (
            <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{field.description}</div>
          )}
        </div>
      );
    }

    if (field.type === 'select') {
      return (
        <div key={field.key} className="field">
          <label>{field.label}</label>
          <select
            className="select"
            value={String(val ?? '')}
            onChange={(e) => setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value }))}
          >
            {(field.options || []).map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      );
    }

    if (field.type === 'textarea') {
      return (
        <div key={field.key} className="field">
          <label>{field.label}</label>
          <textarea
            className="textarea"
            rows={3}
            value={String(val ?? '')}
            placeholder={field.placeholder}
            onChange={(e) => setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value }))}
          />
          {field.description && (
            <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{field.description}</div>
          )}
        </div>
      );
    }

    if (field.type === 'string-list') {
      const listText = Object.prototype.hasOwnProperty.call(listTextDrafts, field.key)
        ? listTextDrafts[field.key]
        : Array.isArray(val)
          ? val.join('\n')
          : String(val ?? '');
      return (
        <div key={field.key} className="field">
          <label>{field.label}</label>
          <textarea
            className="textarea mono"
            rows={4}
            value={listText}
            onChange={(e) => {
              const raw = e.target.value;
              setListTextDrafts((prev) => ({ ...prev, [field.key]: raw }));
            }}
          />
          {field.description && (
            <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{field.description}</div>
          )}
        </div>
      );
    }

    return (
      <div key={field.key} className="field">
        <label>{field.label}</label>
        <input
          className="input mono"
          value={String(val ?? '')}
          placeholder={field.placeholder}
          onChange={(e) => setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value }))}
        />
        {field.description && (
          <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{field.description}</div>
        )}
      </div>
    );
  };

  const activeCount = plugins.filter((p) => p.state === 'active').length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {errorMsg && (
        <div
          style={{
            padding: '8px 12px',
            borderRadius: 10,
            background: 'var(--err-soft)',
            color: 'var(--err-text)',
            fontSize: 12.5,
          }}
        >
          {errorMsg}
        </div>
      )}
      {busyMsg && (
        <div
          style={{
            padding: '7px 12px',
            borderRadius: 10,
            background: 'var(--accent-soft)',
            color: 'var(--accent-text)',
            fontSize: 12.5,
          }}
        >
          {busyMsg}
        </div>
      )}

      {/* Runtime summary strip */}
      <div
        style={{
          padding: '12px 14px',
          borderRadius: 12,
          border: '1px solid var(--border-subtle)',
          background: 'var(--bg-sidebar)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Layers size={15} style={{ color: 'var(--accent)' }} />
            <strong style={{ fontSize: 13 }}>Cordis 插件运行时</strong>
            <span className="badge ok">
              {activeCount} / {plugins.length} 运行中
            </span>
            <span className="badge">已注册直连工具：{tools.length}</span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button className="btn btn-sm" onClick={() => void handleScan()} disabled={loading}>
              <FolderSearch size={12} /> 扫描本地目录
            </button>
            <button
              className="btn btn-sm"
              onClick={() => {
                setShowStarterForm((v) => !v);
                setShowInstallForm(false);
              }}
            >
              <FilePlus2 size={12} /> 新建示例插件
            </button>
            <button
              className="btn btn-sm"
              onClick={() => {
                setShowInstallForm((v) => !v);
                setShowStarterForm(false);
              }}
            >
              <Upload size={12} /> 挂载本地文件
            </button>
            <button className="btn btn-sm" onClick={() => void loadAll()} disabled={loading} title="刷新插件状态">
              <RefreshCw size={12} />
            </button>
          </div>
        </div>

        <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
          本地插件目录：<span className="mono">{pluginsDir || '~/.config/acp-bridge-server/plugins'}</span>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>核心接缝服务：</span>
          {services.map((s) => (
            <span key={s.name} className="badge mono" title={s.description}>
              ctx.{s.name}
            </span>
          ))}
        </div>

        {tools.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
            <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>活跃直连工具：</span>
            {tools.map((t) => (
              <span
                key={t.name}
                className={`badge mono ${t.mutating ? 'warn' : ''}`}
                title={`${t.description}${t.mutating ? '（写入/执行类，受审批与护栏保护）' : '（只读）'}`}
              >
                {t.name}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Create starter plugin drawer */}
      {showStarterForm && (
        <div
          style={{
            padding: 12,
            borderRadius: 12,
            border: '1px solid var(--accent)',
            background: 'var(--bg-surface)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <strong style={{ fontSize: 13 }}>生成本地 Cordis 示例插件（写入插件目录并立即热加载）</strong>
          <div className="grid-2">
            <div className="field">
              <label>插件 ID（小写字母、数字、连字符）</label>
              <input
                className="input mono"
                placeholder="例如 my-hook"
                value={starterId}
                onChange={(e) => setStarterId(e.target.value)}
              />
            </div>
            <div className="field">
              <label>显示名称（可选）</label>
              <input
                className="input"
                placeholder="例如 我的自定义拦截插件"
                value={starterName}
                onChange={(e) => setStarterName(e.target.value)}
              />
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-sm btn-primary" onClick={() => void handleCreateStarter()}>
              生成并启用
            </button>
            <button className="btn btn-sm" onClick={() => setShowStarterForm(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      {/* Install local plugin path drawer */}
      {showInstallForm && (
        <div
          style={{
            padding: 12,
            borderRadius: 12,
            border: '1px solid var(--accent)',
            background: 'var(--bg-surface)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <strong style={{ fontSize: 13 }}>挂载服务器上的本地 ESM 插件文件（.mjs / .js）</strong>
          <div className="field">
            <label>文件绝对路径（支持 ~ 开头）</label>
            <input
              className="input mono"
              placeholder="/home/yser/.config/acp-bridge-server/plugins/my-plugin.mjs"
              value={localPathInput}
              onChange={(e) => setLocalPathInput(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-sm btn-primary" onClick={() => void handleInstallLocal()}>
              挂载并启用
            </button>
            <button className="btn btn-sm" onClick={() => setShowInstallForm(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      {/* Plugin cards */}
      <div>
        {plugins.map((p) => {
          const st = STATE_LABEL[p.state] || { text: p.state, cls: '' };
          const isEditing = editingId === p.id;
          const effectsOpen = Boolean(effectsOpenMap[p.id]);
          const flatEffects = flattenEffects(p.effects || []);

          return (
            <div
              key={p.id}
              className="card-row"
              style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong>{p.displayName}</strong>
                    <span className="badge mono">{p.id}</span>
                    <span className={`badge ${p.source === 'builtin' ? 'accent' : ''}`}>
                      {p.source === 'builtin' ? '内置' : '本地'}
                    </span>
                    <span className="badge">{CATEGORY_LABEL[p.category] || p.category}</span>
                    <span className="badge mono">v{p.version}</span>
                    <span className={`badge ${st.cls}`}>
                      {p.state === 'active' && <span className="dot ok" />} {st.text}
                    </span>
                  </div>

                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 5 }}>
                    {p.description}
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                      marginTop: 5,
                      fontSize: 11.5,
                      color: 'var(--text-tertiary)',
                    }}
                  >
                    {p.inject.length > 0 && (
                      <span>
                        依赖接缝：
                        <span className="mono">{p.inject.map((i) => `ctx.${i}`).join(', ')}</span>
                      </span>
                    )}
                    {p.filePath && <span className="mono">路径：{p.filePath}</span>}
                    {p.state === 'active' && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ padding: '1px 7px', fontSize: 11, height: 'auto' }}
                        onClick={() =>
                          setEffectsOpenMap((prev) => ({ ...prev, [p.id]: !prev[p.id] }))
                        }
                      >
                        {effectsOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                        副作用 ({flatEffects.length})
                      </button>
                    )}
                  </div>

                  {p.error && (
                    <div
                      style={{
                        marginTop: 6,
                        padding: '6px 9px',
                        borderRadius: 8,
                        background: 'var(--err-soft)',
                        color: 'var(--err-text)',
                        fontSize: 11.5,
                      }}
                    >
                      错误：{p.error}
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', flexShrink: 0 }}>
                  <button
                    className={`btn btn-sm ${p.enabled ? '' : 'btn-primary'}`}
                    onClick={() => void handleToggle(p)}
                  >
                    <Power size={12} /> {p.enabled ? '停用' : '启用'}
                  </button>
                  <button className="btn btn-sm" onClick={() => openConfigEditor(p)}>
                    <SlidersHorizontal size={12} /> 配置
                  </button>
                  {p.source === 'local' && (
                    <>
                      <button className="btn btn-sm" onClick={() => void handleReload(p)} title="从磁盘重新加载并热挂载">
                        <RefreshCw size={12} /> 热重载
                      </button>
                      <button className="btn btn-sm btn-danger" onClick={() => void handleDelete(p)} title="移除该本地插件">
                        <Trash2 size={12} />
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Cordis live Effects tree */}
              {effectsOpen && p.state === 'active' && (
                <div
                  className="mono"
                  style={{
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-sidebar)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: 11.5,
                    color: 'var(--text-secondary)',
                  }}
                >
                  {flatEffects.length === 0 ? (
                    <span>（当前无已声明副作用）</span>
                  ) : (
                    flatEffects.map((item, idx) => (
                      <div key={idx} style={{ paddingLeft: item.depth * 14, lineHeight: 1.6 }}>
                        • {item.label}
                      </div>
                    ))
                  )}
                </div>
              )}

              {/* Plugin config editor */}
              {isEditing && (
                <div
                  style={{
                    padding: 12,
                    borderRadius: 10,
                    background: 'var(--bg-sidebar)',
                    border: '1px solid var(--border-default)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: 12.5 }}>插件配置：{p.displayName}</strong>
                    {p.configFields.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          if (!rawJsonMode) {
                            const merged = mergeListDraftsIntoConfig(p.configFields, configDraft, listTextDrafts);
                            setConfigDraft(merged);
                            setRawJsonText(JSON.stringify(merged, null, 2));
                          } else {
                            try {
                              const parsed = JSON.parse(rawJsonText || '{}');
                              setConfigDraft(parsed);
                              setListTextDrafts(buildListTextDrafts(p.configFields, parsed));
                            } catch {
                              // keep previous draft if invalid JSON
                            }
                          }
                          setRawJsonMode((v) => !v);
                        }}
                      >
                        {rawJsonMode ? '切换表单模式' : '切换 JSON 模式'}
                      </button>
                    )}
                  </div>

                  {rawJsonMode ? (
                    <textarea
                      className="textarea mono"
                      rows={6}
                      value={rawJsonText}
                      onChange={(e) => setRawJsonText(e.target.value)}
                    />
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {p.configFields.map(renderConfigField)}
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: 8 }}>
                    <button className="btn btn-sm btn-primary" onClick={() => void handleSaveConfig(p)}>
                      <Save size={12} /> 保存并热更新
                    </button>
                    <button className="btn btn-sm" onClick={() => setEditingId(null)}>
                      取消
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Collapsible live audit log viewer */}
      <div
        style={{
          border: '1px solid var(--border-subtle)',
          borderRadius: 12,
          overflow: 'hidden',
          background: 'var(--bg-surface)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '10px 14px',
            background: 'var(--bg-sidebar)',
            cursor: 'pointer',
          }}
          onClick={() => setAuditOpen((v) => !v)}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 700 }}>
            {auditOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <Activity size={14} />
            <span>实时拦截与审计日志（由 builtin:audit-logger 提供）</span>
            {auditOpen && (
              <span className={`badge ${auditActive ? 'ok' : ''}`}>
                {auditActive ? `活跃 · ${auditLogs.length} 条` : '审计插件已停用'}
              </span>
            )}
          </div>
          {auditOpen && (
            <div style={{ display: 'flex', gap: 6 }} onClick={(e) => e.stopPropagation()}>
              <button className="btn btn-sm" onClick={() => void loadAudit()}>
                <RefreshCw size={12} /> 刷新
              </button>
              <button
                className="btn btn-sm"
                onClick={async () => {
                  const res = await api.clearAuditLogs();
                  setAuditLogs(res.entries);
                }}
              >
                清空
              </button>
            </div>
          )}
        </div>

        {auditOpen && (
          <div style={{ maxHeight: 240, overflowY: 'auto', padding: '8px 12px', fontSize: 12 }}>
            {auditLogs.length === 0 ? (
              <div style={{ color: 'var(--text-tertiary)', padding: '8px 0' }}>
                暂无记录。向任意服务发送消息或执行直连工具后，此处会实时记录 Cordis 瀑布链拦截轨迹。
              </div>
            ) : (
              auditLogs.map((entry) => (
                <div
                  key={entry.id}
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 8,
                    padding: '5px 0',
                    borderBottom: '1px solid var(--border-subtle)',
                  }}
                >
                  <span className="mono" style={{ fontSize: 11, color: 'var(--text-tertiary)', flexShrink: 0 }}>
                    {new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false })}
                  </span>
                  <span className="badge mono" style={{ flexShrink: 0 }}>
                    {entry.providerId}
                  </span>
                  <span
                    className={`badge ${
                      entry.status === 'blocked' || entry.status === 'error' ? 'warn' : 'ok'
                    }`}
                    style={{ flexShrink: 0 }}
                  >
                    {entry.category}
                  </span>
                  <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{entry.summary}</span>
                  {entry.durationMs !== undefined && (
                    <span className="mono" style={{ fontSize: 11, color: 'var(--text-tertiary)', flexShrink: 0 }}>
                      {entry.durationMs}ms
                    </span>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
};
