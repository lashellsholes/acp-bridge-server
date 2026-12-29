import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { Context } from '@deepseek-ai/cordis';
import {
  AcpConfigOptionItem,
  findEffortConfigOption,
  findModeConfigOption,
  findModelConfigOption,
  flattenConfigOptions,
} from './acp-config-options.js';
import { AcpRpcClient } from './acp-rpc-client.js';
import {
  buildAcpPermissionOutcome,
  extractToolCallLocations,
  extractToolCallName,
  isPermissionRequestMutating,
} from './cordis/acp-service.js';
import type { AcpRpcContext } from './cordis/types.js';
import {
  BUILTIN_PRESETS,
  PROVIDER_ALIASES,
  SENSITIVE_ENV_KEY_RE,
  invalidateBinaryCache,
  isAllowedApiKeyEnvName,
  loadConfig,
  maskProvider,
  maskSecret,
  resolveBinary,
  resolveDirectApiKey,
  saveConfig,
  validateAllowedCwd,
  validateOutboundBaseUrl,
} from './config.js';
import { DirectApiAcpTransport } from './direct-api.js';
import { DomainError, badRequest, conflict, forbidden, notFound } from './errors.js';
import { AcpTransport, EventHub, StdioAcpTransport } from './transport.js';
import {
  AppConfig,
  AppConfigSchema,
  DirectApiProvider,
  ProviderConfig,
  ProviderSchema,
  PublicProvider,
} from './types.js';

export type ProviderOptionItem = AcpConfigOptionItem;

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
  pendingRequests: Map<string, string | number>;
  unsubMsg: () => void;
  unsubDiag: () => void;
  unsubExit?: () => void;
}

const CAPABILITIES_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_SLOT_REQUESTS = 256;
const MAX_CONCURRENT_PROBES = 2;

function sameUrlOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export class ProviderManager {
  private config: AppConfig;
  private readonly runtimes = new Map<string, RuntimeSlot>();
  private readonly lifecycleLocks = new Map<string, Promise<void>>();
  private readonly activeProbes = new Set<StdioAcpTransport>();
  private activeProbeCount = 0;
  private readonly probeWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private stopGeneration = 0;
  private stoppingCount = 0;
  private readonly capabilitiesCache = new Map<string, { at: number; snapshot: ProviderCapabilitiesSnapshot }>();
  private readonly capabilitiesInFlight = new Map<string, Promise<ProviderCapabilitiesSnapshot>>();
  private readonly providerConfigGen = new Map<string, number>();
  private cordisCtx?: Context;
  private readonly configPath?: string;

  constructor(cordisCtx?: Context, opts?: { configPath?: string }) {
    this.configPath = opts?.configPath;
    this.config = loadConfig(this.configPath);
    this.cordisCtx = cordisCtx;
  }

  private recordSlotPendingRequest(
    pendingRequests: Map<string, string | number>,
    reqId: string | number,
  ): string {
    const key = String(reqId);
    if (pendingRequests.has(key)) pendingRequests.delete(key);
    pendingRequests.set(key, reqId);
    while (pendingRequests.size > MAX_PENDING_SLOT_REQUESTS) {
      const oldest = pendingRequests.keys().next().value;
      if (oldest === undefined) break;
      pendingRequests.delete(oldest);
    }
    return key;
  }

  private failSlotPendingRequests(
    providerId: string,
    hub: EventHub,
    pendingRequests: Map<string, string | number>,
    reason: string,
  ): void {
    const pending = Array.from(pendingRequests.values());
    pendingRequests.clear();
    this.cordisCtx?.acp.clearPendingSessionCwds(providerId);
    for (const id of pending) {
      hub.publish('acp', {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: reason },
      });
    }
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
    const aliases = PROVIDER_ALIASES[id.toLowerCase()];
    if (!aliases) return undefined;
    for (const candidate of aliases) {
      const found = this.config.providers.find((p) => p.id === candidate);
      if (found) return found;
    }
    return undefined;
  }

  private async withProbeSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.stoppingCount > 0) {
      throw new Error('ProviderManager is stopping; capability probe cancelled');
    }
    const genAtEnter = this.stopGeneration;
    if (this.activeProbeCount >= MAX_CONCURRENT_PROBES) {
      await new Promise<void>((resolve, reject) => {
        this.probeWaiters.push({ resolve, reject });
      });
    } else {
      this.activeProbeCount += 1;
    }
    if (this.stoppingCount > 0 || this.stopGeneration !== genAtEnter) {
      this.releaseProbeSlot();
      throw new Error('ProviderManager is stopping; capability probe cancelled');
    }
    try {
      return await fn();
    } finally {
      this.releaseProbeSlot();
    }
  }

  private releaseProbeSlot(): void {
    const next = this.probeWaiters.shift();
    if (next) {
      next.resolve();
    } else {
      this.activeProbeCount -= 1;
    }
  }

  async inspectProviderCapabilities(
    id: string,
    forceRefresh = false,
  ): Promise<ProviderCapabilitiesSnapshot> {
    if (forceRefresh) invalidateBinaryCache();
    return await this.inspectProviderCapabilitiesCore(id, forceRefresh);
  }

  private invalidateProviderCapabilities(canonicalId: string): void {
    this.providerConfigGen.set(canonicalId, (this.providerConfigGen.get(canonicalId) ?? 0) + 1);
    this.capabilitiesCache.delete(canonicalId);
    this.capabilitiesInFlight.delete(canonicalId);
  }

  private writeCapabilitiesCacheIfCurrent(
    canonicalId: string,
    genAtStart: number,
    entry: { at: number; snapshot: ProviderCapabilitiesSnapshot },
  ): void {
    if (
      (this.providerConfigGen.get(canonicalId) ?? 0) === genAtStart &&
      Boolean(this.getProviderRaw(canonicalId))
    ) {
      this.capabilitiesCache.set(canonicalId, entry);
    }
  }

  private async inspectProviderCapabilitiesCore(
    id: string,
    forceRefresh: boolean,
  ): Promise<ProviderCapabilitiesSnapshot> {
    let p = this.getProviderRaw(id);
    if (!p) throw notFound(`Provider "${id}" 不存在`);
    if (!p.enabled) throw forbidden(`Provider "${p.id}" 已被禁用`);

    if (!forceRefresh) {
      const cached = this.capabilitiesCache.get(p.id);
      if (cached && Date.now() - cached.at < CAPABILITIES_TTL_MS) {
        return cached.snapshot;
      }
    }

    const existing = this.capabilitiesInFlight.get(p.id);
    if (existing) {
      if (!forceRefresh) return existing;
      // Serialize forceRefresh behind any in-flight probe so we never spawn duplicate
      // concurrent CLIs or allow a slow old probe to overwrite the newer cache entry (F-19).
      await existing.catch(() => undefined);
      const latest = this.getProviderRaw(p.id);
      if (!latest) throw notFound(`Provider "${id}" 不存在`);
      if (!latest.enabled) throw forbidden(`Provider "${latest.id}" 已被禁用`);
      p = latest;
      const joined = this.capabilitiesInFlight.get(p.id);
      if (joined) return joined;
    }

    const providerSnapshot = p;
    const genAtStart = this.providerConfigGen.get(providerSnapshot.id) ?? 0;
    const task = this.probeProviderCapabilitiesInternal(providerSnapshot, genAtStart).finally(() => {
      if (this.capabilitiesInFlight.get(providerSnapshot.id) === task) {
        this.capabilitiesInFlight.delete(providerSnapshot.id);
      }
    });
    this.capabilitiesInFlight.set(providerSnapshot.id, task);
    return task;
  }

  async listAllCapabilities(forceRefresh = false): Promise<ProviderCapabilitiesSnapshot[]> {
    if (forceRefresh) invalidateBinaryCache();
    const targets = this.config.providers.filter((p) => p.enabled);
    return Promise.all(targets.map((p) => this.inspectProviderCapabilitiesCore(p.id, forceRefresh)));
  }

  async warmupCapabilities(): Promise<void> {
    const targets = this.config.providers.filter((p) => {
      if (!p.enabled || p.id === 'dsh') return false;
      if (p.kind === 'stdio') return Boolean(resolveBinary(p.command));
      return true;
    });
    await Promise.allSettled(targets.map((p) => this.inspectProviderCapabilitiesCore(p.id, false)));
  }

  private async probeProviderCapabilitiesInternal(
    p: ProviderConfig,
    genAtStart: number,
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
      this.writeCapabilitiesCacheIfCurrent(p.id, genAtStart, { at: Date.now(), snapshot: snap });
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
      this.writeCapabilitiesCacheIfCurrent(p.id, genAtStart, { at: Date.now(), snapshot: snap });
      return snap;
    }

    return await this.withProbeSlot(async () => {
      const transport = new StdioAcpTransport(p, () => this.config.allowedCwds);
      this.activeProbes.add(transport);
      const rpc = new AcpRpcClient(transport, {
        exitMessagePrefix: 'ACP CLI exited unexpectedly',
      });
      let probeSessionId = '';

      try {
        await transport.start();
        await rpc.request(
          'initialize',
          {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: { name: 'acp-bridge-capabilities', version: '0.3.0' },
          },
          15_000,
        );
        const rawCwd =
          p.defaultCwd?.trim() ||
          this.config.favoriteCwds?.[0] ||
          this.config.allowedCwds?.[0] ||
          process.cwd();
        const cwd = validateAllowedCwd(rawCwd, this.config.allowedCwds);
        const sess = await rpc.request('session/new', { cwd, mcpServers: [] }, 15_000);
        if (typeof sess?.sessionId === 'string' && sess.sessionId.trim()) {
          probeSessionId = sess.sessionId.trim();
        }

        const configOptions: Array<Record<string, any>> = Array.isArray(sess?.configOptions)
          ? sess.configOptions
          : [];

        const modelOpt = findModelConfigOption(configOptions);
        const effortOpt = findEffortConfigOption(configOptions);
        const modeOpt = findModeConfigOption(configOptions);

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
        this.writeCapabilitiesCacheIfCurrent(p.id, genAtStart, { at: Date.now(), snapshot: snap });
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
        this.writeCapabilitiesCacheIfCurrent(p.id, genAtStart, {
          at: Date.now() - CAPABILITIES_TTL_MS + 30_000,
          snapshot: snap,
        });
        return snap;
      } finally {
        // Best-effort session/close before stopping probe process so persistent CLIs don't accumulate empty sessions (F-19)
        if (probeSessionId && transport.running) {
          await rpc.request('session/close', { sessionId: probeSessionId }, 500).catch(() => {});
        }
        rpc.dispose();
        try {
          await transport.stop().catch(() => {});
        } finally {
          this.activeProbes.delete(transport);
        }
      }
    });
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
    if (parsed.kind === 'direct-api') {
      validateOutboundBaseUrl(parsed.baseUrl);
      if (parsed.apiKeyEnv.trim() && !isAllowedApiKeyEnvName(parsed.apiKeyEnv)) {
        throw badRequest(
          `不支持的 apiKeyEnv "${parsed.apiKeyEnv}"：仅允许匹配 *_API_KEY / *_KEY / *_TOKEN 且非 ACP_* 内部变量`,
        );
      }
    }
    if (this.config.providers.some((p) => p.id === parsed.id)) {
      throw conflict(`Provider ID "${parsed.id}" 已存在`);
    }
    this.config = saveConfig(
      {
        ...this.config,
        providers: [...this.config.providers, parsed],
      },
      this.configPath,
    );
    this.invalidateProviderCapabilities(parsed.id);
    invalidateBinaryCache();
    return this.getPublicProvider(parsed.id)!;
  }

  async updateProvider(id: string, raw: unknown): Promise<PublicProvider> {
    const resolvedId = this.getProviderRaw(id)?.id ?? id;
    const idx = this.config.providers.findIndex((p) => p.id === resolvedId);
    if (idx < 0) throw notFound(`Provider "${id}" 不存在`);
    const existing = this.config.providers[idx];
    const canonicalId = existing.id;
    const mergedObj: Record<string, unknown> = { ...(raw as Record<string, unknown>), id: canonicalId };

    // Preserve masked sensitive env values for stdio providers when unchanged during edit
    if (
      existing.kind === 'stdio' &&
      mergedObj.kind === 'stdio' &&
      mergedObj.env &&
      typeof mergedObj.env === 'object' &&
      !Array.isArray(mergedObj.env)
    ) {
      const nextEnv: Record<string, string> = { ...(mergedObj.env as Record<string, string>) };
      for (const [k, v] of Object.entries(nextEnv)) {
        if (
          SENSITIVE_ENV_KEY_RE.test(k) &&
          Object.prototype.hasOwnProperty.call(existing.env, k) &&
          v === maskSecret(existing.env[k])
        ) {
          nextEnv[k] = existing.env[k];
        }
      }
      mergedObj.env = nextEnv;
    }

    // Preserve optional advanced tuning fields for direct-api when omitted during edit (F-28)
    if (existing.kind === 'direct-api' && mergedObj.kind === 'direct-api') {
      for (const field of ['temperature', 'maxTokens', 'contextWindow'] as const) {
        if (mergedObj[field] === undefined) {
          if (existing[field] !== undefined) {
            mergedObj[field] = existing[field];
          }
        } else if (mergedObj[field] === null || mergedObj[field] === '') {
          delete mergedObj[field];
        }
      }
    }

    // Preserve stored apiKey ONLY when baseUrl origin is unchanged and user leaves apiKey empty
    if (
      existing.kind === 'direct-api' &&
      mergedObj.kind === 'direct-api' &&
      (mergedObj.apiKey === undefined || mergedObj.apiKey === '') &&
      mergedObj.clearApiKey !== true
    ) {
      const nextBaseUrl =
        typeof mergedObj.baseUrl === 'string' && mergedObj.baseUrl.trim()
          ? mergedObj.baseUrl.trim()
          : existing.baseUrl;
      if (sameUrlOrigin(nextBaseUrl, existing.baseUrl)) {
        mergedObj.apiKey = existing.apiKey;
      } else {
        mergedObj.apiKey = '';
      }
    }
    delete mergedObj.clearApiKey;

    const parsed = ProviderSchema.parse(mergedObj);
    if (parsed.kind === 'direct-api') {
      validateOutboundBaseUrl(parsed.baseUrl);
      if (parsed.apiKeyEnv.trim() && !isAllowedApiKeyEnvName(parsed.apiKeyEnv)) {
        throw badRequest(
          `不支持的 apiKeyEnv "${parsed.apiKeyEnv}"：仅允许匹配 *_API_KEY / *_KEY / *_TOKEN 且非 ACP_* 内部变量`,
        );
      }
    }
    const nextProviders = [...this.config.providers];
    nextProviders[idx] = parsed;
    this.config = saveConfig({ ...this.config, providers: nextProviders }, this.configPath);
    this.invalidateProviderCapabilities(canonicalId);
    invalidateBinaryCache();

    // If running and critical settings changed, restart cleanly on next use
    if (this.runtimes.has(canonicalId)) {
      await this.stopProvider(canonicalId);
    }
    return this.getPublicProvider(canonicalId)!;
  }

  async deleteProvider(id: string): Promise<void> {
    const resolvedId = this.getProviderRaw(id)?.id ?? id;
    const idx = this.config.providers.findIndex((p) => p.id === resolvedId);
    if (idx < 0) throw notFound(`Provider "${id}" 不存在`);
    const canonicalId = this.config.providers[idx].id;
    await this.withLifecycleLock(canonicalId, async () => {
      const curIdx = this.config.providers.findIndex((p) => p.id === canonicalId);
      if (curIdx < 0) throw notFound(`Provider "${id}" 不存在`);

      // Remove from config & persist FIRST so concurrent ensureHub/startProvider/sendRpc immediately see 404 (F-09)
      const nextProviders = this.config.providers.filter((p) => p.id !== canonicalId);
      const nextDefault =
        this.config.defaultProviderId === canonicalId ? (nextProviders[0]?.id ?? '') : this.config.defaultProviderId;
      this.config = saveConfig(
        {
          ...this.config,
          defaultProviderId: nextDefault,
          providers: nextProviders,
        },
        this.configPath,
      );
      this.invalidateProviderCapabilities(canonicalId);
      invalidateBinaryCache();
      this.cordisCtx?.acp.clearProviderSessions(canonicalId);

      const slot = this.runtimes.get(canonicalId);
      if (slot) {
        if (this.runtimes.get(canonicalId) === slot) {
          this.runtimes.delete(canonicalId);
        }
        slot.unsubExit?.();
        this.failSlotPendingRequests(canonicalId, slot.hub, slot.pendingRequests, 'Provider 已删除');
        slot.unsubMsg();
        slot.unsubDiag();
        slot.hub.close();
        await slot.transport.stop();
      }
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
    const normalizedAllowed = next.allowedCwds.map((d) => d.trim()).filter(Boolean);
    if (normalizedAllowed.length === 0) {
      throw badRequest('allowedCwds 不能为空，请至少配置一个允许访问的工作区目录');
    }
    this.config = saveConfig({ ...next, allowedCwds: normalizedAllowed }, this.configPath);
    return this.getSettings();
  }

  ensureHub(id: string): EventHub {
    const p = this.getProviderRaw(id);
    if (!p) throw notFound(`Provider "${id}" 不存在`);
    if (!p.enabled) throw forbidden(`Provider "${p.id}" 已被禁用`);
    const canonicalId = p.id;
    const existing = this.runtimes.get(canonicalId);
    if (existing) return existing.hub;
    const slot = this.createSlot(p);
    this.runtimes.set(canonicalId, slot);
    return slot.hub;
  }

  private createSlot(p: ProviderConfig): RuntimeSlot {
    const hub = new EventHub(800);
    const pendingRequests = new Map<string, string | number>();
    const transport: AcpTransport =
      p.kind === 'stdio'
        ? new StdioAcpTransport(p, () => this.config.allowedCwds)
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
      if (msg && typeof msg === 'object') {
        const m = msg as Record<string, any>;

        if (m.id !== undefined && typeof m.method !== 'string') {
          pendingRequests.delete(String(m.id));
        }

        // Track validated session cwd from session/new and session/fork JSON-RPC responses
        if (!m.method && (typeof m.id === 'string' || typeof m.id === 'number')) {
          const resSessionId =
            m.result && typeof m.result === 'object' && typeof m.result.sessionId === 'string'
              ? m.result.sessionId
              : '';
          this.cordisCtx?.acp.bindPendingSessionCwd(p.id, m.id, resSessionId);
        }
      }

      if (this.cordisCtx && msg && typeof msg === 'object') {
        const m = msg as Record<string, any>;

        // Enforce Cordis permission-guard on Mode A (stdio) outbound session/request_permission (F-05 & F-10)
        if (p.kind === 'stdio' && m.method === 'session/request_permission' && m.id !== undefined) {
          const params = m.params && typeof m.params === 'object' ? m.params : {};
          const tc = params.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
          const options: Array<{ optionId: string; name: string; kind?: string }> = Array.isArray(params.options)
            ? params.options
            : [];
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
          const latestP = this.getProviderRaw(p.id) ?? p;
          const cwd =
            (sessionId ? this.cordisCtx.acp.getSessionCwd(p.id, sessionId) : undefined) ||
            latestP.defaultCwd?.trim() ||
            this.config.allowedCwds[0] ||
            '';
          const kind = String(tc.kind || '').toLowerCase();
          const toolName = extractToolCallName(tc);
          const mutating = isPermissionRequestMutating(kind, tc.rawInput, toolName);
          const locations = extractToolCallLocations(tc);
          const cordis = this.cordisCtx;

          void (async () => {
            try {
              const decision = await cordis.acp.evaluatePermission(
                {
                  providerId: p.id,
                  sessionId,
                  cwd,
                  allowedCwds: this.config.allowedCwds,
                  toolCallId: String(tc.toolCallId || ''),
                  toolName,
                  title: String(tc.title || toolName || tc.kind || 'Tool action'),
                  kind: kind || 'other',
                  mutating,
                  rawInput: tc.rawInput,
                  locations: locations.length > 0 ? locations : undefined,
                  options,
                },
                async () => ({ outcome: 'ask' as const }),
              );

              if (decision.outcome === 'reject') {
                const diagEv = {
                  stream: 'lifecycle' as const,
                  text: `[permission-guard] blocked "${String(tc.title || toolName || tc.kind || 'Tool action')}" (${decision.reason || 'rejected by policy'})`,
                  ts: Date.now(),
                };
                cordis.acp.emitDiag(p.id, diagEv);
                hub.publish('diag', diagEv);
                const outcome = buildAcpPermissionOutcome(options, 'reject', {
                  preferredOptionId: decision.optionId,
                });
                await transport
                  .send({
                    jsonrpc: '2.0',
                    id: m.id,
                    result: { outcome },
                  })
                  .catch(() => {});
                return;
              }

              if (decision.outcome === 'allow') {
                const outcome = buildAcpPermissionOutcome(options, 'allow', {
                  preferredOptionId: decision.optionId,
                });
                await transport.send({ jsonrpc: '2.0', id: m.id, result: { outcome } }).catch(() => {});
                return;
              }

              const rpcCtx: AcpRpcContext = {
                providerId: p.id,
                providerKind: p.kind,
                direction: 'outbound',
                message: m,
                meta: {},
              };
              cordis.acp.processOutbound(rpcCtx, () => {
                hub.publish('acp', rpcCtx.message);
              });
            } catch (err) {
              const errText = err instanceof Error ? err.message : String(err);
              const diagEv = {
                stream: 'stderr' as const,
                text: `[permission-guard] evaluation error (fail-closed): ${errText}`,
                ts: Date.now(),
              };
              cordis.acp.emitDiag(p.id, diagEv);
              hub.publish('diag', diagEv);
              await transport
                .send({
                  jsonrpc: '2.0',
                  id: m.id,
                  result: { outcome: { outcome: 'cancelled' } },
                })
                .catch(() => {});
            }
          })();
          return;
        }

        const rpcCtx: AcpRpcContext = {
          providerId: p.id,
          providerKind: p.kind,
          direction: 'outbound',
          message: m,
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
    const unsubExit = transport.onExit?.((code, signal) => {
      this.failSlotPendingRequests(
        p.id,
        hub,
        pendingRequests,
        `ACP 子进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
      );
    });
    return { transport, hub, pendingRequests, unsubMsg, unsubDiag, unsubExit };
  }

  private async withLifecycleLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => next);
    this.lifecycleLocks.set(key, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.lifecycleLocks.get(key) === chain) {
        this.lifecycleLocks.delete(key);
      }
    }
  }

  async startProvider(id: string): Promise<PublicProvider> {
    const p = this.getProviderRaw(id);
    if (!p) throw notFound(`Provider "${id}" 不存在`);
    const canonicalId = p.id;
    await this.withLifecycleLock(canonicalId, async () => {
      const latest = this.getProviderRaw(canonicalId);
      if (!latest) throw notFound(`Provider "${canonicalId}" 不存在`);
      if (!latest.enabled) throw forbidden(`Provider "${canonicalId}" 已被禁用，无法启动`);
      let slot = this.runtimes.get(canonicalId);
      if (!slot) {
        slot = this.createSlot(latest);
        this.runtimes.set(canonicalId, slot);
      }
      if (!slot.transport.running) {
        await slot.transport.start();
      }
    });
    const pub = this.getPublicProvider(canonicalId);
    if (!pub) throw notFound(`Provider "${canonicalId}" 不存在`);
    return pub;
  }

  async stopProvider(id: string): Promise<void> {
    const canonicalId = this.getProviderRaw(id)?.id ?? id;
    const slotKey =
      this.runtimes.has(canonicalId) || this.lifecycleLocks.has(canonicalId) ? canonicalId : id;
    await this.withLifecycleLock(slotKey, async () => {
      this.cordisCtx?.acp.clearProviderSessions(canonicalId);
      if (slotKey !== canonicalId) {
        this.cordisCtx?.acp.clearProviderSessions(slotKey);
      }
      const slot = this.runtimes.get(slotKey);
      if (!slot) return;
      // Atomically detach slot, fail pending RPCs & close EventHub BEFORE awaiting async transport teardown (F-05, F-08)
      if (this.runtimes.get(slotKey) === slot) {
        this.runtimes.delete(slotKey);
      }
      slot.unsubExit?.();
      this.failSlotPendingRequests(canonicalId, slot.hub, slot.pendingRequests, 'Provider 已停止');
      slot.unsubMsg();
      slot.unsubDiag();
      slot.hub.close();
      await slot.transport.stop();
    });
  }

  async stopAll(): Promise<void> {
    this.stopGeneration += 1;
    this.stoppingCount += 1;
    const cancelQueuedProbes = () => {
      if (this.probeWaiters.length === 0) return;
      const err = new Error('ProviderManager is stopping; capability probe cancelled');
      const waiters = this.probeWaiters.splice(0, this.probeWaiters.length);
      for (const w of waiters) {
        w.reject(err);
      }
    };
    try {
      cancelQueuedProbes();
      const ids = Array.from(new Set([...this.runtimes.keys(), ...this.lifecycleLocks.keys()]));
      const probes = Array.from(this.activeProbes);
      await Promise.allSettled([
        ...ids.map((id) => this.stopProvider(id)),
        ...probes.map((t) => t.stop()),
      ]);
      cancelQueuedProbes();
      if (this.activeProbes.size > 0) {
        await Promise.allSettled(Array.from(this.activeProbes).map((t) => t.stop()));
      }
    } finally {
      this.stoppingCount -= 1;
    }
  }

  async sendRpc(id: string, msg: unknown): Promise<void> {
    const p = this.getProviderRaw(id);
    if (!p) throw notFound(`Provider "${id}" 不存在`);
    if (!p.enabled) throw forbidden(`Provider "${p.id}" 已被禁用`);
    const canonicalId = p.id;
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      throw badRequest('JSON-RPC 消息必须为单个对象，不支持批量数组或原始值');
    }

    const forward = async (payload: unknown) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw badRequest('JSON-RPC 消息必须为单个对象，不支持批量数组或原始值');
      }
      // Enforce workspace cwd + additionalDirectories allowlist on session/{new,resume,load,fork}
      const m = payload as Record<string, any>;
      let pendingCwdReqId: string | number | null = null;
      let boundSessionId: string | null = null;
      let validatedSessionCwd: string | null = null;
      if (
        m.method === 'session/new' ||
        m.method === 'session/resume' ||
        m.method === 'session/load' ||
        m.method === 'session/fork'
      ) {
        if (m.params !== undefined && (typeof m.params !== 'object' || m.params === null || Array.isArray(m.params))) {
          throw badRequest('session params 必须为对象');
        }
        if (!m.params) m.params = {};

        // Validate additionalDirectories FIRST to preserve exact error ordering for malformed additionalDirectories
        if ('additionalDirectories' in m.params && m.params.additionalDirectories !== undefined) {
          if (!Array.isArray(m.params.additionalDirectories)) {
            throw badRequest('additionalDirectories 必须为非空字符串数组');
          }
          m.params.additionalDirectories = m.params.additionalDirectories.map((dir: unknown) => {
            if (typeof dir !== 'string' || !dir.trim()) {
              throw badRequest('additionalDirectories 中的每一项必须为非空字符串路径');
            }
            return validateAllowedCwd(dir, this.config.allowedCwds);
          });
        }

        // Strictly require non-empty string cwd validated against allowedCwds on all 4 session methods (F-12)
        if ('cwd' in m.params && m.params.cwd !== undefined && typeof m.params.cwd !== 'string') {
          throw badRequest('cwd 必须为字符串');
        }
        const rawCwd =
          typeof m.params.cwd === 'string' && m.params.cwd.trim()
            ? m.params.cwd
            : m.method === 'session/new'
              ? p.defaultCwd?.trim() || ''
              : '';
        m.params.cwd = validateAllowedCwd(rawCwd, this.config.allowedCwds);
        validatedSessionCwd = m.params.cwd;

        if (m.method === 'session/new' || m.method === 'session/fork') {
          if (typeof m.id === 'string' || typeof m.id === 'number') {
            pendingCwdReqId = m.id;
          }
        } else if (typeof m.params.sessionId === 'string' && m.params.sessionId) {
          boundSessionId = m.params.sessionId;
        }
      }

      let slot = this.runtimes.get(canonicalId);
      if (m.method === 'session/cancel' && (!slot || !slot.transport.running)) {
        return;
      }
      // Register session CWD bindings strictly INSIDE withLifecycleLock AFTER transport.start() succeeds
      // so concurrent stopProvider() or old-process onExit can never wipe the new binding (F-13).
      if (validatedSessionCwd !== null || !slot || !slot.transport.running) {
        slot = await this.withLifecycleLock(canonicalId, async () => {
          const latest = this.getProviderRaw(canonicalId);
          if (!latest) throw notFound(`Provider "${canonicalId}" 不存在`);
          if (!latest.enabled) throw forbidden(`Provider "${canonicalId}" 已被禁用`);
          let cur = this.runtimes.get(canonicalId);
          if (!cur) {
            cur = this.createSlot(latest);
            this.runtimes.set(canonicalId, cur);
          }
          if (!cur.transport.running) {
            await cur.transport.start();
          }
          if (validatedSessionCwd !== null) {
            if (pendingCwdReqId !== null) {
              this.cordisCtx?.acp.recordPendingSessionCwd(canonicalId, pendingCwdReqId, validatedSessionCwd);
            } else if (boundSessionId !== null) {
              this.cordisCtx?.acp.bindSessionCwd(canonicalId, boundSessionId, validatedSessionCwd);
            }
          }
          return cur;
        });
      }
      const pendingKey =
        typeof m.method === 'string' && (typeof m.id === 'string' || typeof m.id === 'number')
          ? this.recordSlotPendingRequest(slot.pendingRequests, m.id)
          : null;
      try {
        await slot.transport.send(payload);
      } catch (err) {
        if (pendingKey !== null) {
          slot.pendingRequests.delete(pendingKey);
        }
        if (pendingCwdReqId !== null) {
          this.cordisCtx?.acp.deletePendingSessionCwd(canonicalId, pendingCwdReqId);
        }
        throw err;
      }
      if (
        m.method === 'session/close' &&
        m.params &&
        typeof m.params === 'object' &&
        !Array.isArray(m.params) &&
        typeof m.params.sessionId === 'string' &&
        m.params.sessionId
      ) {
        this.cordisCtx?.acp.deleteSessionCwd(canonicalId, m.params.sessionId);
      }
    };

    if (this.cordisCtx && msg && typeof msg === 'object') {
      const rpcCtx: AcpRpcContext = {
        providerId: canonicalId,
        providerKind: p.kind,
        direction: 'inbound',
        message: msg as Record<string, any>,
        meta: {},
      };
      await this.cordisCtx.acp.processInbound(rpcCtx, () => forward(rpcCtx.message));
      if (rpcCtx.cancelled) {
        throw badRequest(rpcCtx.cancelReason || '请求已被插件拦截');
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
    invalidateBinaryCache();
    const p = this.getProviderRaw(id);
    if (!p) throw notFound(`Provider "${id}" 不存在`);
    const t0 = Date.now();

    const runProbe = async () => {
      const stderrLines: string[] = [];
      const transport: AcpTransport =
        p.kind === 'stdio'
          ? new StdioAcpTransport(p, () => this.config.allowedCwds)
          : new DirectApiAcpTransport(
              () => p,
              () => this.config.allowedCwds,
              this.cordisCtx,
            );
      if (transport instanceof StdioAcpTransport) {
        this.activeProbes.add(transport);
      }

      const rpc = new AcpRpcClient(transport, {
        exitMessagePrefix: 'ACP CLI 握手期间意外退出',
        onDiag: (ev) => {
          stderrLines.push(`[${ev.stream}] ${ev.text}`);
        },
      });

      try {
        await transport.start();
        const result = await rpc.request(
          'initialize',
          {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: { name: 'acp-bridge-server-probe', version: '0.1.0' },
          },
          10_000,
        );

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
        rpc.dispose();
        try {
          await transport.stop().catch(() => {});
        } finally {
          if (transport instanceof StdioAcpTransport) {
            this.activeProbes.delete(transport);
          }
        }
      }
    };

    return p.kind === 'stdio' ? await this.withProbeSlot(runProbe) : await runProbe();
  }

  async fetchDirectApiModels(
    id: string,
    override?: Partial<Pick<DirectApiProvider, 'apiFormat' | 'baseUrl' | 'apiKey' | 'apiKeyEnv'>>,
  ): Promise<string[]> {
    const existing = id ? this.getProviderRaw(id) : undefined;
    const effectiveBaseUrl =
      override?.baseUrl?.trim() || (existing?.kind === 'direct-api' ? existing.baseUrl : '');
    if (override?.apiKeyEnv !== undefined && override.apiKeyEnv.trim() !== '') {
      if (!isAllowedApiKeyEnvName(override.apiKeyEnv)) {
        throw badRequest(
          `不支持的 apiKeyEnv "${override.apiKeyEnv}"：仅允许匹配 *_API_KEY / *_KEY / *_TOKEN 且非 ACP_* 内部变量`,
        );
      }
    }
    const canInheritExistingKey =
      existing?.kind === 'direct-api' &&
      Boolean(existing.baseUrl) &&
      Boolean(effectiveBaseUrl) &&
      sameUrlOrigin(effectiveBaseUrl, existing.baseUrl);
    const baseCfg: DirectApiProvider = {
      id: id || 'tmp',
      kind: 'direct-api',
      name: 'tmp',
      apiFormat: override?.apiFormat || (existing?.kind === 'direct-api' ? existing.apiFormat : 'openai-compatible'),
      baseUrl: effectiveBaseUrl,
      apiKey:
        override?.apiKey !== undefined && override.apiKey !== ''
          ? override.apiKey
          : canInheritExistingKey
            ? existing.apiKey
            : '',
      apiKeyEnv:
        override?.apiKeyEnv !== undefined
          ? override.apiKeyEnv
          : canInheritExistingKey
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
    if (!p.baseUrl) throw badRequest('请先填写 API Base URL');
    validateOutboundBaseUrl(p.baseUrl);
    if (!this.cordisCtx) {
      throw new DomainError(503, 'Cordis LLM 服务未初始化', 'SERVICE_UNAVAILABLE');
    }
    const apiKey = resolveDirectApiKey(p);
    return await this.cordisCtx.llm.listModels(p, apiKey);
  }
}
