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

interface RuntimeSlot {
  transport: AcpTransport;
  hub: EventHub;
  unsubMsg: () => void;
  unsubDiag: () => void;
}

export class ProviderManager {
  private config: AppConfig;
  private readonly runtimes = new Map<string, RuntimeSlot>();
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
    return this.config.providers.find((p) => p.id === id);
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
