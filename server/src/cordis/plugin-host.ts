import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context, Fiber, Inject, Plugin, Service } from '@deepseek-ai/cordis';
import { z } from 'zod';
import { PLUGINS_CONFIG_PATH, PLUGINS_DIR } from '../config.js';
import type {
  BridgePluginExport,
  BridgePluginMeta,
  PluginConfigField,
  PluginPublicRecord,
  PluginRuntimeStatus,
} from './types.js';

const PersistedLocalPluginSchema = z.object({
  id: z.string().min(1),
  filePath: z.string().min(1),
});

const PersistedPluginEntrySchema = z.object({
  enabled: z.boolean(),
  config: z.record(z.string(), z.unknown()).default({}),
});

const PersistedPluginsFileSchema = z.object({
  version: z.literal(1).default(1),
  plugins: z.record(z.string(), PersistedPluginEntrySchema).default({}),
  localPlugins: z.array(PersistedLocalPluginSchema).default([]),
});

type PersistedPluginsFile = z.infer<typeof PersistedPluginsFileSchema>;

interface ManagedPluginEntry {
  id: string;
  source: 'builtin' | 'local';
  filePath?: string;
  meta: Required<Pick<BridgePluginMeta, 'id' | 'name' | 'displayName' | 'description' | 'version' | 'category'>> & {
    defaultEnabled: boolean;
    configFields: PluginConfigField[];
  };
  plugin: Plugin | null;
  inject: string[];
  enabled: boolean;
  config: Record<string, unknown>;
  fiber: Fiber | null;
  lastError: string | null;
  updatedAt: string;
}

function mapFiberState(fiber: Fiber | null, enabled: boolean, lastError: string | null): PluginRuntimeStatus {
  if (!enabled) return 'disabled';
  if (lastError && !fiber) return 'failed';
  if (!fiber) return 'disabled';
  switch (fiber.state) {
    case 0:
      return 'pending';
    case 1:
      return 'loading';
    case 2:
      return 'active';
    case 3:
      return 'failed';
    case 5:
      return 'unloading';
    case 4:
    default:
      return lastError ? 'failed' : 'disabled';
  }
}

function extractInjectNames(injectDecl: unknown): string[] {
  if (!injectDecl) return [];
  if (Array.isArray(injectDecl)) return injectDecl.map(String);
  if (typeof injectDecl === 'object') return Object.keys(injectDecl as Record<string, unknown>);
  return [];
}

function defaultConfigFromFields(fields: PluginConfigField[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.defaultValue !== undefined) {
      out[f.key] = Array.isArray(f.defaultValue) ? [...f.defaultValue] : f.defaultValue;
    }
  }
  return out;
}

function normalizePluginExport(
  rawModule: Record<string, any>,
  fallbackId: string,
): { plugin: Plugin; meta: ManagedPluginEntry['meta']; inject: string[] } {
  const def = rawModule.default;
  const isDefaultPlugin =
    typeof def === 'function' || (def && typeof def === 'object' && typeof def.apply === 'function');
  const target: any = isDefaultPlugin ? def : rawModule;

  const hasApply = typeof target === 'function' || typeof target.apply === 'function';
  if (!hasApply) {
    throw new Error('插件模块必须导出 apply(ctx, config) 函数，或默认导出函数/Service 插件');
  }

  const targetMeta: Record<string, any> = target;
  const resolvedId = String(rawModule.id || targetMeta.id || fallbackId);
  const resolvedName = String(rawModule.name || targetMeta.name || resolvedId);
  const resolvedDisplay = String(rawModule.displayName || targetMeta.displayName || resolvedName);
  const resolvedDesc = String(rawModule.description || targetMeta.description || '本地 Cordis 插件');
  const resolvedVersion = String(rawModule.version || targetMeta.version || '0.1.0');
  const resolvedCategory = (rawModule.category || targetMeta.category || 'custom') as ManagedPluginEntry['meta']['category'];
  const defaultEnabled = Boolean(rawModule.defaultEnabled ?? targetMeta.defaultEnabled ?? true);
  const configFields: PluginConfigField[] = Array.isArray(rawModule.configFields ?? targetMeta.configFields)
    ? (rawModule.configFields ?? targetMeta.configFields)
    : [];
  const injectDecl = rawModule.inject ?? targetMeta.inject;
  const ConfigSchema = rawModule.Config ?? targetMeta.Config;

  let cordisPlugin: Plugin;
  if (typeof target === 'function') {
    cordisPlugin = target as Plugin;
  } else {
    const applyFn = target.apply.bind(target);
    cordisPlugin = {
      name: resolvedName,
      inject: injectDecl as Inject | undefined,
      Config: ConfigSchema,
      apply: applyFn,
    };
  }

  return {
    plugin: cordisPlugin,
    inject: extractInjectNames(injectDecl),
    meta: {
      id: resolvedId,
      name: resolvedName,
      displayName: resolvedDisplay,
      description: resolvedDesc,
      version: resolvedVersion,
      category: resolvedCategory,
      defaultEnabled,
      configFields,
    },
  };
}

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  if (trimmed === '~') return os.homedir();
  return path.resolve(trimmed);
}

export class PluginHostService extends Service {
  private readonly entries = new Map<string, ManagedPluginEntry>();
  private persisted: PersistedPluginsFile;
  readonly pluginsDir: string;
  readonly configPath: string;

  constructor(
    ctx: Context,
    opts?: { pluginsDir?: string; configPath?: string },
  ) {
    super(ctx, 'plugins');
    this.pluginsDir = opts?.pluginsDir || PLUGINS_DIR;
    this.configPath = opts?.configPath || PLUGINS_CONFIG_PATH;
    this.persisted = this.loadPersisted();
    this.ctx.effect(() => () => this.disposeAll(), 'plugins.disposeAll');
  }

  private loadPersisted(): PersistedPluginsFile {
    try {
      if (fs.existsSync(this.configPath)) {
        const raw = fs.readFileSync(this.configPath, 'utf8');
        return PersistedPluginsFileSchema.parse(JSON.parse(raw));
      }
    } catch {
      // fallback to clean state on corrupted file
    }
    return PersistedPluginsFileSchema.parse({});
  }

  private savePersisted(): void {
    const nextPlugins: PersistedPluginsFile['plugins'] = {};
    const nextLocal: PersistedPluginsFile['localPlugins'] = [];

    for (const entry of this.entries.values()) {
      nextPlugins[entry.id] = {
        enabled: entry.enabled,
        config: entry.config,
      };
      if (entry.source === 'local' && entry.filePath) {
        // Persist local plugins explicitly so custom paths outside pluginsDir survive restart
        nextLocal.push({ id: entry.id, filePath: entry.filePath });
      }
    }

    this.persisted = PersistedPluginsFileSchema.parse({
      version: 1,
      plugins: nextPlugins,
      localPlugins: nextLocal,
    });

    fs.mkdirSync(path.dirname(this.configPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.configPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.persisted, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.configPath);
  }

  registerBuiltin(mod: BridgePluginExport & Record<string, any>): void {
    const fallbackId = String(mod.id || mod.name || `builtin:${this.entries.size + 1}`);
    const normalized = normalizePluginExport(mod, fallbackId);
    const saved = this.persisted.plugins[normalized.meta.id];
    const defaultCfg = defaultConfigFromFields(normalized.meta.configFields);
    const mergedCfg = { ...defaultCfg, ...(saved?.config || {}) };
    const enabled = saved ? saved.enabled : normalized.meta.defaultEnabled;

    this.entries.set(normalized.meta.id, {
      id: normalized.meta.id,
      source: 'builtin',
      meta: normalized.meta,
      plugin: normalized.plugin,
      inject: normalized.inject,
      enabled,
      config: mergedCfg,
      fiber: null,
      lastError: null,
      updatedAt: new Date().toISOString(),
    });
  }

  async bootAll(): Promise<void> {
    fs.mkdirSync(this.pluginsDir, { recursive: true, mode: 0o700 });
    // Restore previously registered custom local paths
    for (const item of this.persisted.localPlugins) {
      if (fs.existsSync(item.filePath)) {
        await this.loadLocalPluginFile(item.filePath, item.id, false);
      }
    }
    // Discover files in PLUGINS_DIR
    await this.scanLocalPluginsDir(false);

    // Mount all enabled entries
    for (const entry of this.entries.values()) {
      if (entry.enabled) {
        await this.mountEntry(entry);
      }
    }
    this.savePersisted();
  }

  async scanLocalPluginsDir(mountNew = true): Promise<PluginPublicRecord[]> {
    fs.mkdirSync(this.pluginsDir, { recursive: true, mode: 0o700 });
    let dirEnts: fs.Dirent[] = [];
    try {
      dirEnts = fs.readdirSync(this.pluginsDir, { withFileTypes: true });
    } catch {
      dirEnts = [];
    }

    for (const ent of dirEnts) {
      if (!ent.isFile()) continue;
      if (!ent.name.endsWith('.mjs') && !ent.name.endsWith('.js')) continue;
      if (ent.name.startsWith('.')) continue;
      const fullPath = path.join(this.pluginsDir, ent.name);
      const alreadyByPath = Array.from(this.entries.values()).find((e) => e.filePath === fullPath);
      if (alreadyByPath) continue;
      const stem = ent.name.replace(/\.(mjs|js)$/, '');
      const fallbackId = `local:${stem}`;
      await this.loadLocalPluginFile(fullPath, fallbackId, mountNew);
    }

    this.savePersisted();
    return this.listPublicPlugins();
  }

  private async loadLocalPluginFile(
    rawPath: string,
    fallbackId: string,
    autoMount: boolean,
  ): Promise<ManagedPluginEntry> {
    const filePath = expandHome(rawPath);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`插件文件不存在：${filePath}`);
    }
    if (!filePath.endsWith('.mjs') && !filePath.endsWith('.js')) {
      throw new Error('本地插件仅支持 .mjs 或 .js ESM 模块文件');
    }

    const url = `${pathToFileURL(filePath).href}?v=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const existingByPath = Array.from(this.entries.values()).find((e) => e.filePath === filePath);

    try {
      const mod = (await import(url)) as Record<string, any>;
      const normalized = normalizePluginExport(mod, existingByPath?.id || fallbackId);
      const pluginId = normalized.meta.id;
      const prev = this.entries.get(pluginId);
      if (prev && prev.source === 'builtin') {
        throw new Error(`插件 ID "${pluginId}" 与内置插件冲突，请更换插件 ID`);
      }

      const saved = this.persisted.plugins[pluginId];
      const defaultCfg = defaultConfigFromFields(normalized.meta.configFields);
      const mergedCfg = {
        ...defaultCfg,
        ...(prev?.config || saved?.config || {}),
      };
      const enabled = prev ? prev.enabled : saved ? saved.enabled : normalized.meta.defaultEnabled;

      if (prev?.fiber) {
        await this.unmountEntry(prev);
      }

      const entry: ManagedPluginEntry = {
        id: pluginId,
        source: 'local',
        filePath,
        meta: normalized.meta,
        plugin: normalized.plugin,
        inject: normalized.inject,
        enabled,
        config: mergedCfg,
        fiber: null,
        lastError: null,
        updatedAt: new Date().toISOString(),
      };
      this.entries.set(pluginId, entry);
      if (autoMount && entry.enabled) {
        await this.mountEntry(entry);
      }
      return entry;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errId = existingByPath?.id || fallbackId;
      const entry: ManagedPluginEntry = {
        id: errId,
        source: 'local',
        filePath,
        meta: existingByPath?.meta || {
          id: errId,
          name: errId,
          displayName: path.basename(filePath),
          description: '本地插件（加载失败，修复后可点击热重载）',
          version: '0.0.0',
          category: 'custom',
          defaultEnabled: false,
          configFields: [],
        },
        plugin: null,
        inject: [],
        enabled: true,
        config: existingByPath?.config || {},
        fiber: null,
        lastError: msg,
        updatedAt: new Date().toISOString(),
      };
      this.entries.set(errId, entry);
      return entry;
    }
  }

  private async mountEntry(entry: ManagedPluginEntry): Promise<void> {
    if (!entry.plugin) {
      entry.lastError = entry.lastError || '插件尚未成功加载模块';
      return;
    }
    if (entry.fiber) {
      await this.unmountEntry(entry);
    }
    entry.lastError = null;
    try {
      // Validate config explicitly if Zod/StandardSchema Config is provided
      const cfgSchema = (entry.plugin as any).Config;
      let effectiveConfig = entry.config;
      if (cfgSchema && typeof cfgSchema['~standard']?.validate === 'function') {
        const res = await cfgSchema['~standard'].validate(entry.config);
        if (res.issues && res.issues.length > 0) {
          throw new Error(res.issues.map((i: any) => i.message).join('; '));
        }
        effectiveConfig = (res.value ?? entry.config) as Record<string, unknown>;
        entry.config = effectiveConfig;
      }

      const rootCtx = this.ctx[Context.root];
      const fiber = await rootCtx.plugin(entry.plugin as any, effectiveConfig);
      entry.fiber = fiber;
      entry.updatedAt = new Date().toISOString();
      this.ctx.emit('plugins/updated', entry.id);
    } catch (err) {
      entry.fiber = null;
      entry.lastError = err instanceof Error ? err.message : String(err);
      entry.updatedAt = new Date().toISOString();
      this.ctx.emit('plugins/updated', entry.id);
    }
  }

  private async unmountEntry(entry: ManagedPluginEntry): Promise<void> {
    const fiber = entry.fiber;
    entry.fiber = null;
    if (fiber) {
      try {
        await fiber.dispose();
      } catch {
        // ignore dispose error
      }
    }
    entry.updatedAt = new Date().toISOString();
    this.ctx.emit('plugins/updated', entry.id);
  }

  async enablePlugin(id: string): Promise<PluginPublicRecord> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`插件 "${id}" 不存在`);
    entry.enabled = true;
    if (entry.source === 'local' && entry.filePath && !entry.plugin) {
      await this.loadLocalPluginFile(entry.filePath, entry.id, false);
    }
    const latest = this.entries.get(id)!;
    latest.enabled = true;
    await this.mountEntry(latest);
    this.savePersisted();
    return this.toPublicRecord(latest);
  }

  async disablePlugin(id: string): Promise<PluginPublicRecord> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`插件 "${id}" 不存在`);
    entry.enabled = false;
    entry.lastError = null;
    await this.unmountEntry(entry);
    this.savePersisted();
    return this.toPublicRecord(entry);
  }

  async updatePluginConfig(id: string, nextConfig: Record<string, unknown>): Promise<PluginPublicRecord> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`插件 "${id}" 不存在`);

    const cfgSchema = (entry.plugin as any)?.Config;
    let validatedConfig = nextConfig;
    if (cfgSchema && typeof cfgSchema['~standard']?.validate === 'function') {
      const res = await cfgSchema['~standard'].validate(nextConfig);
      if (res.issues && res.issues.length > 0) {
        throw new Error(`配置校验失败：${res.issues.map((i: any) => i.message).join('; ')}`);
      }
      validatedConfig = (res.value ?? nextConfig) as Record<string, unknown>;
    }

    entry.config = validatedConfig;
    entry.updatedAt = new Date().toISOString();
    if (entry.enabled) {
      await this.mountEntry(entry);
    }
    this.savePersisted();
    return this.toPublicRecord(entry);
  }

  async reloadLocalPlugin(id: string): Promise<PluginPublicRecord> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`插件 "${id}" 不存在`);
    if (entry.source !== 'local' || !entry.filePath) {
      // For built-in plugins, cleanly re-mount fiber
      if (entry.enabled) {
        await this.mountEntry(entry);
      }
      return this.toPublicRecord(entry);
    }
    const reloaded = await this.loadLocalPluginFile(entry.filePath, entry.id, entry.enabled);
    this.savePersisted();
    return this.toPublicRecord(reloaded);
  }

  async installLocalPlugin(filePath: string): Promise<PluginPublicRecord> {
    const resolved = expandHome(filePath);
    const stem = path.basename(resolved).replace(/\.(mjs|js)$/, '');
    const entry = await this.loadLocalPluginFile(resolved, `local:${stem}`, true);
    this.savePersisted();
    return this.toPublicRecord(entry);
  }

  async createStarterPlugin(rawId: string, rawDisplayName?: string): Promise<PluginPublicRecord> {
    const cleanId = rawId.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{1,48}$/.test(cleanId)) {
      throw new Error('插件 ID 仅支持小写字母、数字、连字符和下划线（2~49 个字符）');
    }
    const pluginId = `local:${cleanId}`;
    if (this.entries.has(pluginId)) {
      throw new Error(`插件 "${pluginId}" 已存在`);
    }

    fs.mkdirSync(this.pluginsDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(this.pluginsDir, `${cleanId}.mjs`);
    if (fs.existsSync(filePath)) {
      throw new Error(`文件已存在：${filePath}`);
    }

    const label = (rawDisplayName || '').trim() || `自定义插件 (${cleanId})`;
    const template = `// acp-bridge-server Cordis 插件示例（支持热重载）
// 文档提示：修改本文件后，可在 Web「设置 -> 插件管理」中点击「热重载」立即生效。

export const id = ${JSON.stringify(pluginId)};
export const name = ${JSON.stringify(pluginId)};
export const displayName = ${JSON.stringify(label)};
export const description = '本地 Cordis 示例插件：演示通过 waterfall 拦截提问并注册一个自定义直连工具';
export const version = '0.1.0';
export const category = 'custom';
export const inject = ['acp', 'tools'];

export const configFields = [
  {
    key: 'tag',
    label: '演示标记（用于 echo_demo 工具返回）',
    type: 'string',
    defaultValue: 'hello-cordis',
  },
];

export function apply(ctx, config = {}) {
  const tag = String(config.tag || 'hello-cordis');

  // 示例 1：向内置 Direct-API 注册一个可逆工具（停用或重载插件时自动撤销）
  ctx.tools.register(
    {
      sourcePlugin: id,
      definition: {
        name: 'echo_demo',
        description: 'Return a greeting from the local Cordis sample plugin.',
        kind: 'other',
        mutating: false,
        parameters: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Text to echo back' },
          },
          required: ['message'],
        },
      },
      async execute(execCtx) {
        return \`[\${tag}] \${String(execCtx.args.message || '')}\`;
      },
    },
    ctx,
  );

  // 示例 2：观察跨代理入站 RPC（必须调用 next() 放行）
  ctx.on('acp/rpc-inbound', async (rpc, next) => {
    return await next();
  });
}
`;

    fs.writeFileSync(filePath, template, { mode: 0o644 });
    const entry = await this.loadLocalPluginFile(filePath, pluginId, true);
    this.savePersisted();
    return this.toPublicRecord(entry);
  }

  async removeLocalPlugin(id: string, deleteFile = false): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`插件 "${id}" 不存在`);
    if (entry.source === 'builtin') {
      throw new Error('内置插件不可删除，请使用「停用」按钮');
    }
    await this.unmountEntry(entry);
    if (deleteFile && entry.filePath) {
      // Only allow deleting files inside PLUGINS_DIR for safety
      const realPluginsDir = fs.existsSync(this.pluginsDir)
        ? fs.realpathSync(this.pluginsDir)
        : path.resolve(this.pluginsDir);
      const resolvedFile = path.resolve(entry.filePath);
      if (resolvedFile.startsWith(realPluginsDir + path.sep) && fs.existsSync(resolvedFile)) {
        fs.unlinkSync(resolvedFile);
      }
    }
    this.entries.delete(id);
    this.savePersisted();
    this.ctx.emit('plugins/updated', id);
  }

  private toPublicRecord(entry: ManagedPluginEntry): PluginPublicRecord {
    return {
      id: entry.id,
      name: entry.meta.name,
      displayName: entry.meta.displayName,
      description: entry.meta.description,
      version: entry.meta.version,
      category: entry.meta.category,
      source: entry.source,
      filePath: entry.filePath,
      enabled: entry.enabled,
      state: mapFiberState(entry.fiber, entry.enabled, entry.lastError),
      inject: entry.inject,
      effects: entry.fiber ? entry.fiber.getEffects() : [],
      config: entry.config,
      configFields: entry.meta.configFields,
      error: entry.lastError,
      updatedAt: entry.updatedAt,
    };
  }

  listPublicPlugins(): PluginPublicRecord[] {
    return Array.from(this.entries.values())
      .map((e) => this.toPublicRecord(e))
      .sort((a, b) => {
        if (a.source !== b.source) return a.source === 'builtin' ? -1 : 1;
        return a.id.localeCompare(b.id);
      });
  }

  listCoreServices(): Array<{ name: string; description: string }> {
    return [
      { name: 'acp', description: 'ACP 协议跨代理入站/出站/审批瀑布拦截链' },
      { name: 'providers', description: 'Provider 运行时与配置管理服务' },
      { name: 'sessions', description: '会话存档与回收站生命周期服务' },
      { name: 'llm', description: `直连 LLM 协议适配接缝（已注册：${this.ctx.llm.listAdapters().map((a) => a.format).join(', ')}）` },
      { name: 'tools', description: `直连工具注册表与三段式执行流水线（当前工具数：${this.ctx.tools.listNames().length}）` },
      { name: 'context', description: `上下文控制服务（Token 计量、分段装配、超长落盘 Spill、Compaction 压缩与跨服务 Handoff；当前片段数：${this.ctx.context.listSections().length}）` },
      { name: 'subagents', description: `统一子代理编排服务（同时支持内置直连子代理与外部 ACP CLI 并行调度；最大并发：${this.ctx.subagents.getOptions().maxConcurrent}）` },
      { name: 'plugins', description: 'Cordis 插件宿主与本地模块热重载服务' },
    ];
  }

  async disposeAll(): Promise<void> {
    for (const entry of this.entries.values()) {
      if (entry.fiber) {
        await this.unmountEntry(entry);
      }
    }
  }
}
