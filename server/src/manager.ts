import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { Context } from '@deepseek-ai/cordis';
import type { AcpRpcContext } from './cordis/types.js';
import {
  BUILTIN_PRESETS,
  loadConfig,
  maskProvider,
  resolveBinary,
  resolveDirectApiKey,
  saveConfig,
  validateAllowedCwd,
} from './config.js';
import { DirectApiAcpTransport } from './direct-api.js';
import { AcpTransport, EventHub, StdioAcpTransport } from './transport.js';
import {
  AppConfig,
  AppConfigSchema,
  DirectApiProvider,
  ProviderConfig,
  ProviderSchema,
  PublicProvider,
} from './types.js';

export interface ProviderOptionItem {
  id: string;
  name: string;
  description?: string;
}

export interface ProviderCapabilitiesSnapshot {
  providerId: string;
  kind: 'stdio' | 'direct-api';
  available: boolean;
  detectedBinary: string | null;
  models: ProviderOptionItem[];
  currentModel?: string;
  efforts: ProviderOptionItem[];
  defaultEffort?: string;
  modes: ProviderOptionItem[];
  currentMode?: string;
  probedAt: string;
  error?: string;
}

interface RuntimeSlot {
  transport: AcpTransport;
  hub: EventHub;
  unsubMsg: () => void;
  unsubDiag: () => void;
}

const CAPABILITIES_TTL_MS = 10 * 60 * 1000;

const MANAGER_PROVIDER_ALIASES: Record<string, string[]> = {
  codex: ['codex', 'codex-acp'],
  'codex-acp': ['codex-acp', 'codex'],
  gemini: ['gemini', 'gemini-cli'],
  'gemini-cli': ['gemini-cli', 'gemini'],
  claude: ['claude', 'claude-code'],
  'claude-code': ['claude-code', 'claude'],
  agy: ['agy', 'antigravity'],
  antigravity: ['antigravity', 'agy'],
  cursor: ['cursor', 'cursor-agent'],
  'cursor-agent': ['cursor-agent', 'cursor'],
};

function flattenConfigOptions(rawOpts: unknown): ProviderOptionItem[] {
  if (!Array.isArray(rawOpts)) return [];
  const out: ProviderOptionItem[] = [];
  const seen = new Set<string>();
  const pushOpt = (item: any) => {
    const id = typeof item?.value === 'string' ? item.value.trim() : '';
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      name: typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : id,
      ...(typeof item?.description === 'string' && item.description.trim()
        ? { description: item.description.trim() }
        : {}),
    });
  };
  for (const item of rawOpts) {
    if (item && typeof item === 'object') {
      if (Array.isArray((item as any).options)) {
        for (const sub of (item as any).options) pushOpt(sub);
      } else {
        pushOpt(item);
      }
    }
  }
  return out;
}

export class ProviderManager {
  private config: AppConfig;
  private readonly runtimes = new Map<string, RuntimeSlot>();
  private readonly capabilitiesCache = new Map<string, { at: number; snapshot: ProviderCapabilitiesSnapshot }>();
  private readonly capabilitiesInFlight = new Map<string, Promise<ProviderCapabilitiesSnapshot>>();
  private cordisCtx?: Context;

  constructor(cordisCtx?: Context) {
    this.config = loadConfig();
    this.cordisCtx = cordisCtx;
  }

  attachContext(ctx: Context): void {
    this.cordisCtx = ctx;
  }

  getConfig(): AppConfig {
    return this.config;
  }

  getPresets() {
    return BUILTIN_PRESETS;
  }

  getProviderRaw(id: string): ProviderConfig | undefined {
    const direct = this.config.providers.find((p) => p.id === id);
    if (direct) return direct;
    const aliases = MANAGER_PROVIDER_ALIASES[id.toLowerCase()];
    if (!aliases) return undefined;
    for (const candidate of aliases) {
      const found = this.config.providers.find((p) => p.id === candidate);
      if (found) return found;
    }
    return undefined;
  }

  async inspectProviderCapabilities(
    id: string,
    forceRefresh = false,
  ): Promise<ProviderCapabilitiesSnapshot> {
    const p = this.getProviderRaw(id);
    if (!p) throw new Error(`Provider "${id}" 不存在`);

    if (!forceRefresh) {
      const cached = this.capabilitiesCache.get(p.id);
      if (cached && Date.now() - cached.at < CAPABILITIES_TTL_MS) {
        return cached.snapshot;
      }
    }

    const inFlight = this.capabilitiesInFlight.get(p.id);
    if (inFlight && !forceRefresh) return inFlight;

    const task = this.probeProviderCapabilitiesInternal(p).finally(() => {
      if (this.capabilitiesInFlight.get(p.id) === task) {
        this.capabilitiesInFlight.delete(p.id);
      }
    });
    this.capabilitiesInFlight.set(p.id, task);
    return task;
  }

  async listAllCapabilities(forceRefresh = false): Promise<ProviderCapabilitiesSnapshot[]> {
    const targets = this.config.providers.filter((p) => p.enabled);
    return Promise.all(targets.map((p) => this.inspectProviderCapabilities(p.id, forceRefresh)));
  }

  async warmupCapabilities(): Promise<void> {
    const targets = this.config.providers.filter((p) => {
      if (!p.enabled || p.id === 'dsh') return false;
      if (p.kind === 'stdio') return Boolean(resolveBinary(p.command));
      return true;
    });
    await Promise.allSettled(targets.map((p) => this.inspectProviderCapabilities(p.id, false)));
  }

  private async probeProviderCapabilitiesInternal(
    p: ProviderConfig,
  ): Promise<ProviderCapabilitiesSnapshot> {
    const detectedBinary = p.kind === 'stdio' ? resolveBinary(p.command) : null;
    if (p.kind === 'direct-api') {
      const snap: ProviderCapabilitiesSnapshot = {
        providerId: p.id,
        kind: 'direct-api',
        available: Boolean(
          p.baseUrl &&
            (resolveDirectApiKey(p) || p.baseUrl.includes('127.0.0.1') || p.baseUrl.includes('localhost')),
        ),
        detectedBinary: null,
        models: p.models.map((m) => ({ id: m, name: m })),
        currentModel: p.defaultModel || p.models[0],
        efforts: [],
        modes: [],
        probedAt: new Date().toISOString(),
      };
      this.capabilitiesCache.set(p.id, { at: Date.now(), snapshot: snap });
      return snap;
    }

    if (!detectedBinary) {
      const snap: ProviderCapabilitiesSnapshot = {
        providerId: p.id,
        kind: 'stdio',
        available: false,
        detectedBinary: null,
        models: [],
        efforts: [],
        modes: [],
        probedAt: new Date().toISOString(),
      };
      this.capabilitiesCache.set(p.id, { at: Date.now(), snapshot: snap });
      return snap;
    }

    const transport = new StdioAcpTransport(p);
    let seq = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

    const rpc = (method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<any> => {
      const reqId = seq++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(reqId);
          reject(new Error(`ACP ${method} timed out (${timeoutMs}ms)`));
        }, timeoutMs);
        pending.set(reqId, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        transport.send({ jsonrpc: '2.0', id: reqId, method, params }).catch((err) => {
          clearTimeout(timer);
          pending.delete(reqId);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      });
    };

    const unsubMsg = transport.onMessage((rawMsg) => {
      if (!rawMsg || typeof rawMsg !== 'object') return;
      const msg = rawMsg as Record<string, any>;
      if (typeof msg.id === 'number' && !msg.method && pending.has(msg.id)) {
        const h = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) h.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else h.resolve(msg.result);
      }
    });

    try {
      await transport.start();
      await rpc('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'acp-bridge-capabilities', version: '0.3.0' },
      });
      const cwd =
        p.defaultCwd?.trim() ||
        this.config.favoriteCwds?.[0] ||
        this.config.allowedCwds?.[0] ||
        process.cwd();
      const sess = await rpc('session/new', { cwd, mcpServers: [] });

      const configOptions: Array<Record<string, any>> = Array.isArray(sess?.configOptions)
        ? sess.configOptions
        : [];

      const modelOpt = configOptions.find(
        (o) => String(o?.category || o?.id || '').toLowerCase() === 'model',
      );
      const effortOpt = configOptions.find((o) => {
        const cat = String(o?.category || o?.id || '').toLowerCase();
        return (
          cat === 'thought_level' ||
          cat === 'reasoning_effort' ||
          cat === 'thinking_level' ||
          cat.includes('effort') ||
          cat.includes('thought') ||
          cat.includes('thinking')
        );
      });
      const modeOpt = configOptions.find(
        (o) => String(o?.category || o?.id || '').toLowerCase() === 'mode',
      );

      let models = flattenConfigOptions(modelOpt?.options);
      let currentModel =
        typeof modelOpt?.currentValue === 'string' ? modelOpt.currentValue : undefined;

      if (models.length === 0 && Array.isArray(sess?.models?.availableModels)) {
        const seen = new Set<string>();
        for (const m of sess.models.availableModels) {
          const mid = typeof m?.modelId === 'string' ? m.modelId.trim() : '';
          if (!mid || seen.has(mid)) continue;
          seen.add(mid);
          models.push({
            id: mid,
            name: typeof m?.name === 'string' && m.name.trim() ? m.name.trim() : mid,
            ...(typeof m?.description === 'string' && m.description.trim()
              ? { description: m.description.trim() }
              : {}),
          });
        }
        if (!currentModel && typeof sess?.models?.currentModelId === 'string') {
          currentModel = sess.models.currentModelId;
        }
      }

      const efforts = flattenConfigOptions(effortOpt?.options);
      const defaultEffort =
        typeof effortOpt?.currentValue === 'string' ? effortOpt.currentValue : undefined;

      let modes = flattenConfigOptions(modeOpt?.options);
      let currentMode =
        typeof modeOpt?.currentValue === 'string' ? modeOpt.currentValue : undefined;
      if (modes.length === 0 && Array.isArray(sess?.modes?.availableModes)) {
        for (const m of sess.modes.availableModes) {
          const mid = typeof m?.id === 'string' ? m.id.trim() : '';
          if (!mid) continue;
          modes.push({
            id: mid,
            name: typeof m?.name === 'string' && m.name.trim() ? m.name.trim() : mid,
            ...(typeof m?.description === 'string' && m.description.trim()
              ? { description: m.description.trim() }
              : {}),
          });
        }
        if (!currentMode && typeof sess?.modes?.currentModeId === 'string') {
          currentMode = sess.modes.currentModeId;
        }
      }

      const snap: ProviderCapabilitiesSnapshot = {
        providerId: p.id,
        kind: 'stdio',
        available: true,
        detectedBinary,
        models,
        ...(currentModel ? { currentModel } : {}),
        efforts,
        ...(defaultEffort ? { defaultEffort } : {}),
        modes,
        ...(currentMode ? { currentMode } : {}),
        probedAt: new Date().toISOString(),
      };
      this.capabilitiesCache.set(p.id, { at: Date.now(), snapshot: snap });
      return snap;
    } catch (err) {
      const snap: ProviderCapabilitiesSnapshot = {
        providerId: p.id,
        kind: 'stdio',
        available: true,
        detectedBinary,
        models: [],
        efforts: [],
        modes: [],
        probedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      };
      // Cache error briefly (30s) so repeated UI opens don't hammer a broken CLI
      this.capabilitiesCache.set(p.id, {
        at: Date.now() - CAPABILITIES_TTL_MS + 30_000,
        snapshot: snap,
      });
      return snap;
    } finally {
      unsubMsg();
      await transport.stop().catch(() => {});
    }
  }

  private getSlotStatus(p: ProviderConfig) {
    const slot = this.runtimes.get(p.id);
    const detectedBinary = p.kind === 'stdio' ? resolveBinary(p.command) : null;
    const available =
      p.kind === 'stdio'
        ? Boolean(detectedBinary)
        : Boolean(p.baseUrl && (resolveDirectApiKey(p) || p.baseUrl.includes('127.0.0.1') || p.baseUrl.includes('localhost')));
    return {
      running: Boolean(slot?.transport.running),
      pid: slot?.transport.pid ?? null,
      startedAt: slot?.transport.startedAt ?? null,
      lastError: slot?.transport.lastError ?? null,
      detectedBinary,
      available,
      sseSubscribers: slot?.hub.subscriberCount ?? 0,
      lastSeq: slot?.hub.lastSeq ?? 0,
    };
  }

  listPublicProviders(): PublicProvider[] {
    return this.config.providers.map((p) => ({
      ...maskProvider(p),
      status: this.getSlotStatus(p),
    })) as PublicProvider[];
  }

  getPublicProvider(id: string): PublicProvider | null {
    const p = this.getProviderRaw(id);
    if (!p) return null;
    return {
      ...maskProvider(p),
      status: this.getSlotStatus(p),
    } as PublicProvider;
  }

  async createProvider(raw: unknown): Promise<PublicProvider> {
    const parsed = ProviderSchema.parse(raw);
    if (this.config.providers.some((p) => p.id === parsed.id)) {
      throw new Error(`Provider ID "${parsed.id}" 已存在`);
    }
    this.config = saveConfig({
      ...this.config,
      providers: [...this.config.providers, parsed],
    });
    return this.getPublicProvider(parsed.id)!;
  }

  async updateProvider(id: string, raw: unknown): Promise<PublicProvider> {
    const idx = this.config.providers.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error(`Provider "${id}" 不存在`);
    const existing = this.config.providers[idx];
    const mergedObj: Record<string, unknown> = { ...(raw as Record<string, unknown>), id };

    // Preserve stored apiKey when user leaves apiKey empty during edit unless explicitly cleared
    if (
      existing.kind === 'direct-api' &&
      mergedObj.kind === 'direct-api' &&
      (mergedObj.apiKey === undefined || mergedObj.apiKey === '') &&
      mergedObj.clearApiKey !== true
    ) {
      mergedObj.apiKey = existing.apiKey;
    }
    delete mergedObj.clearApiKey;

    const parsed = ProviderSchema.parse(mergedObj);
    const nextProviders = [...this.config.providers];
    nextProviders[idx] = parsed;
    this.config = saveConfig({ ...this.config, providers: nextProviders });

    // If running and critical settings changed, restart cleanly on next use
    if (this.runtimes.has(id)) {
      await this.stopProvider(id);
    }
    return this.getPublicProvider(id)!;
  }

  async deleteProvider(id: string): Promise<void> {
    const idx = this.config.providers.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error(`Provider "${id}" 不存在`);
    await this.stopProvider(id);
    const nextProviders = this.config.providers.filter((p) => p.id !== id);
    const nextDefault =
      this.config.defaultProviderId === id ? (nextProviders[0]?.id ?? '') : this.config.defaultProviderId;
    this.config = saveConfig({
      ...this.config,
      defaultProviderId: nextDefault,
      providers: nextProviders,
    });
  }

  getSettings() {
    return {
      allowedCwds: this.config.allowedCwds,
      favoriteCwds: this.config.favoriteCwds,
      defaultProviderId: this.config.defaultProviderId,
      permissionPolicy: this.config.permissionPolicy,
      mcpPresets: this.config.mcpPresets,
    };
  }

  updateSettings(patch: Record<string, unknown>) {
    const next = AppConfigSchema.parse({
      ...this.config,
      allowedCwds: patch.allowedCwds ?? this.config.allowedCwds,
      favoriteCwds: patch.favoriteCwds ?? this.config.favoriteCwds,
      defaultProviderId: patch.defaultProviderId ?? this.config.defaultProviderId,
      permissionPolicy: patch.permissionPolicy ?? this.config.permissionPolicy,
      mcpPresets: patch.mcpPresets ?? this.config.mcpPresets,
    });
    this.config = saveConfig(next);
    return this.getSettings();
  }

  ensureHub(id: string): EventHub {
    const existing = this.runtimes.get(id);
    if (existing) return existing.hub;
    const p = this.getProviderRaw(id);
    if (!p) throw new Error(`Provider "${id}" 不存在`);
    const slot = this.createSlot(p);
    this.runtimes.set(id, slot);
    return slot.hub;
  }

  private createSlot(p: ProviderConfig): RuntimeSlot {
    const hub = new EventHub(800);
    const transport: AcpTransport =
      p.kind === 'stdio'
        ? new StdioAcpTransport(p)
        : new DirectApiAcpTransport(
            () => {
              const latest = this.getProviderRaw(p.id);
              if (!latest || latest.kind !== 'direct-api') return p;
              return latest;
            },
            () => this.config.allowedCwds,
            this.cordisCtx,
          );
    const unsubMsg = transport.onMessage((msg) => {
      if (this.cordisCtx && msg && typeof msg === 'object') {
        const rpcCtx: AcpRpcContext = {
          providerId: p.id,
          providerKind: p.kind,
          direction: 'outbound',
          message: msg as Record<string, any>,
          meta: {},
        };
        this.cordisCtx.acp.processOutbound(rpcCtx, () => {
          hub.publish('acp', rpcCtx.message);
        });
      } else {
        hub.publish('acp', msg);
      }
    });
    const unsubDiag = transport.onDiag((ev) => {
      this.cordisCtx?.acp.emitDiag(p.id, ev);
      hub.publish('diag', ev);
    });
    return { transport, hub, unsubMsg, unsubDiag };
  }

  async startProvider(id: string): Promise<PublicProvider> {
    const p = this.getProviderRaw(id);
    if (!p) throw new Error(`Provider "${id}" 不存在`);
    let slot = this.runtimes.get(id);
    if (!slot) {
      slot = this.createSlot(p);
      this.runtimes.set(id, slot);
    }
    if (!slot.transport.running) {
      await slot.transport.start();
    }
    return this.getPublicProvider(id)!;
  }

  async stopProvider(id: string): Promise<void> {
    const slot = this.runtimes.get(id);
    if (!slot) return;
    await slot.transport.stop();
    slot.unsubMsg();
    slot.unsubDiag();
    this.runtimes.delete(id);
  }

  async stopAll(): Promise<void> {
    const ids = Array.from(this.runtimes.keys());
    await Promise.allSettled(ids.map((id) => this.stopProvider(id)));
  }

  async sendRpc(id: string, msg: unknown): Promise<void> {
    const p = this.getProviderRaw(id);
    if (!p) throw new Error(`Provider "${id}" 不存在`);

    const forward = async (payload: unknown) => {
      // Enforce workspace cwd allowlist on session/new, session/resume, session/load
      if (payload && typeof payload === 'object') {
        const m = payload as Record<string, any>;
        if (
          (m.method === 'session/new' || m.method === 'session/resume' || m.method === 'session/load') &&
          m.params &&
          typeof m.params === 'object' &&
          typeof m.params.cwd === 'string'
        ) {
          m.params.cwd = validateAllowedCwd(m.params.cwd, this.config.allowedCwds);
        }
      }

      let slot = this.runtimes.get(id);
      if (!slot) {
        slot = this.createSlot(p);
        this.runtimes.set(id, slot);
      }
      if (!slot.transport.running) {
        await slot.transport.start();
      }
      await slot.transport.send(payload);
    };

    if (this.cordisCtx && msg && typeof msg === 'object') {
      const rpcCtx: AcpRpcContext = {
        providerId: id,
        providerKind: p.kind,
        direction: 'inbound',
        message: msg as Record<string, any>,
        meta: {},
      };
      await this.cordisCtx.acp.processInbound(rpcCtx, () => forward(rpcCtx.message));
      if (rpcCtx.cancelled) {
        throw new Error(rpcCtx.cancelReason || '请求已被插件拦截');
      }
      return;
    }

    await forward(msg);
  }

  async probeProvider(id: string): Promise<{
    ok: boolean;
    elapsedMs: number;
    kind: 'stdio' | 'direct-api';
    detectedBinary?: string | null;
    initializeResult?: unknown;
    error?: string;
    stderr: string[];
  }> {
    const p = this.getProviderRaw(id);
    if (!p) throw new Error(`Provider "${id}" 不存在`);
    const t0 = Date.now();
    const stderrLines: string[] = [];

    const transport: AcpTransport =
      p.kind === 'stdio'
        ? new StdioAcpTransport(p)
        : new DirectApiAcpTransport(
            () => p,
            () => this.config.allowedCwds,
            this.cordisCtx,
          );

    const probeId = `probe_${Date.now()}`;
    const unsubDiag = transport.onDiag((ev) => {
      stderrLines.push(`[${ev.stream}] ${ev.text}`);
    });

    try {
      await transport.start();
      const result = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          unsubMsg();
          reject(new Error('ACP initialize 握手超时 (10s)'));
        }, 10000);
        const unsubMsg = transport.onMessage((msg) => {
          if (msg && typeof msg === 'object' && (msg as any).id === probeId) {
            clearTimeout(timer);
            unsubMsg();
            const r = msg as any;
            if (r.error) reject(new Error(r.error.message || JSON.stringify(r.error)));
            else resolve(r.result);
          }
        });
        transport
          .send({
            jsonrpc: '2.0',
            id: probeId,
            method: 'initialize',
            params: {
              protocolVersion: PROTOCOL_VERSION,
              clientCapabilities: {},
              clientInfo: { name: 'acp-bridge-server-probe', version: '0.1.0' },
            },
          })
          .catch((err) => {
            clearTimeout(timer);
            unsubMsg();
            reject(err);
          });
      });

      // For direct-api, also verify upstream API endpoint reachability if possible
      let apiNote: string | undefined;
      if (p.kind === 'direct-api') {
        try {
          const models = await this.fetchDirectApiModelsFromConfig(p);
          apiNote = `API 连通正常，探测到 ${models.length} 个模型`;
        } catch (err) {
          apiNote = `ACP 内核握手成功，但探测 /models 返回：${err instanceof Error ? err.message : String(err)}`;
        }
        stderrLines.push(`[api-check] ${apiNote}`);
      }

      return {
        ok: true,
        elapsedMs: Date.now() - t0,
        kind: p.kind,
        detectedBinary: p.kind === 'stdio' ? resolveBinary(p.command) : null,
        initializeResult: result,
        stderr: stderrLines.slice(-30),
      };
    } catch (err) {
      return {
        ok: false,
        elapsedMs: Date.now() - t0,
        kind: p.kind,
        detectedBinary: p.kind === 'stdio' ? resolveBinary(p.command) : null,
        error: err instanceof Error ? err.message : String(err),
        stderr: stderrLines.slice(-30),
      };
    } finally {
      unsubDiag();
      await transport.stop().catch(() => {});
    }
  }

  async fetchDirectApiModels(
    id: string,
    override?: Partial<Pick<DirectApiProvider, 'apiFormat' | 'baseUrl' | 'apiKey' | 'apiKeyEnv'>>,
  ): Promise<string[]> {
    const existing = id ? this.getProviderRaw(id) : undefined;
    const baseCfg: DirectApiProvider = {
      id: id || 'tmp',
      kind: 'direct-api',
      name: 'tmp',
      apiFormat: override?.apiFormat || (existing?.kind === 'direct-api' ? existing.apiFormat : 'openai-compatible'),
      baseUrl: override?.baseUrl || (existing?.kind === 'direct-api' ? existing.baseUrl : ''),
      apiKey:
        override?.apiKey !== undefined && override.apiKey !== ''
          ? override.apiKey
          : existing?.kind === 'direct-api'
            ? existing.apiKey
            : '',
      apiKeyEnv:
        override?.apiKeyEnv !== undefined
          ? override.apiKeyEnv
          : existing?.kind === 'direct-api'
            ? existing.apiKeyEnv
            : '',
      models: [],
      defaultModel: 'default',
      systemPrompt: '',
      toolsMode: 'chat-only',
      defaultCwd: '',
      enabled: true,
      notes: '',
    };
    return await this.fetchDirectApiModelsFromConfig(baseCfg);
  }

  private async fetchDirectApiModelsFromConfig(p: DirectApiProvider): Promise<string[]> {
    if (!p.baseUrl) throw new Error('请先填写 API Base URL');
    const apiKey = resolveDirectApiKey(p);
    if (this.cordisCtx) {
      return await this.cordisCtx.llm.listModels(p, apiKey);
    }
    const base = p.baseUrl.replace(/\/+$/, '');

    if (p.apiFormat === 'gemini') {
      const url = `${base}/v1beta/models${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ''}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = (await r.json()) as { models?: Array<{ name?: string }> };
      return (j.models || [])
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter(Boolean)
        .sort();
    }

    if (p.apiFormat === 'anthropic') {
      const url = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
      const r = await fetch(url, {
        headers: {
          'anthropic-version': '2023-06-01',
          ...(apiKey ? { 'x-api-key': apiKey } : {}),
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = (await r.json()) as { data?: Array<{ id?: string }> };
      return (j.data || []).map((m) => String(m.id || '')).filter(Boolean).sort();
    }

    // openai-compatible
    const url = base.endsWith('/models') ? base : `${base}/models`;
    const r = await fetch(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = (await r.json()) as { data?: Array<{ id?: string }> };
    return (j.data || []).map((m) => String(m.id || '')).filter(Boolean).sort();
  }
}
