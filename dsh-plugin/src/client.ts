import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AcpBridgeConnectionOptions {
  baseUrl: string;
  token?: string;
  tokenEnv?: string;
  tokenFile?: string;
}

export interface BridgeHealthResponse {
  ok: boolean;
  name: string;
  version: string;
  uptimeSec: number;
  port: number;
  host: string;
  activePlugins: number;
  runningSubagents: number;
}

export interface BridgeProviderStatus {
  running: boolean;
  pid: number | null;
  startedAt: string | null;
  lastError: string | null;
  detectedBinary: string | null;
  available: boolean;
  sseSubscribers: number;
  lastSeq: number;
}

export interface BridgeProviderInfo {
  id: string;
  kind: 'stdio' | 'direct-api';
  name: string;
  enabled: boolean;
  defaultCwd?: string;
  notes?: string;
  command?: string;
  args?: string[];
  models?: string[];
  defaultModel?: string;
  status: BridgeProviderStatus;
}

export interface BridgeProbeResult {
  ok: boolean;
  elapsedMs: number;
  kind: 'stdio' | 'direct-api';
  detectedBinary?: string | null;
  initializeResult?: unknown;
  error?: string;
  stderr: string[];
}

export interface BridgeOptionItem {
  id: string;
  name: string;
  description?: string;
}

export interface BridgeProviderCapabilities {
  providerId: string;
  kind: 'stdio' | 'direct-api';
  available: boolean;
  detectedBinary: string | null;
  models: BridgeOptionItem[];
  currentModel?: string;
  efforts: BridgeOptionItem[];
  defaultEffort?: string;
  modes: BridgeOptionItem[];
  currentMode?: string;
  probedAt: string;
  error?: string;
}

export type BridgePermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type BridgeApprovalMode = 'auto-allow' | 'readonly-reject' | 'interactive';

export interface BridgePendingPermission {
  requestId: string;
  toolCallId: string;
  title: string;
  kind: string;
  mutating: boolean;
  rawInput?: unknown;
  options: Array<{ optionId: string; name: string; kind?: string }>;
  requestedAt: string;
}

export interface BridgeSubagentToolCall {
  name: string;
  status: string;
}

export interface BridgeSubagentUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface BridgeSubagentRunRecord {
  id: string;
  role: string;
  task: string;
  providerId: string;
  providerKind: 'stdio' | 'direct-api';
  model?: string;
  cwd: string;
  readonly: boolean;
  permissionMode?: BridgePermissionMode;
  approvalMode?: BridgeApprovalMode;
  pendingPermission?: BridgePendingPermission | null;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  broadcastSeq?: number;
  output: string;
  thought: string;
  toolCalls: BridgeSubagentToolCall[];
  usage?: BridgeSubagentUsage;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface BridgeSpawnRequest {
  providerId: string;
  task: string;
  role?: string;
  cwd?: string;
  readonly?: boolean;
  permissionMode?: BridgePermissionMode;
  approvalMode?: BridgeApprovalMode;
  model?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
  rawPrompt?: boolean;
}

export interface WaitRunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  onUpdate?: (record: BridgeSubagentRunRecord) => void;
}

export const DEFAULT_LOCAL_AGENTS = ['codex-acp', 'agy', 'gemini', 'claude', 'devin', 'cursor'] as const;

export const AGENT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  codex: ['codex', 'codex-acp'],
  'codex-acp': ['codex-acp', 'codex'],
  agy: ['agy', 'antigravity'],
  antigravity: ['antigravity', 'agy'],
  gemini: ['gemini', 'gemini-cli'],
  'gemini-cli': ['gemini-cli', 'gemini'],
  claude: ['claude', 'claude-code'],
  'claude-code': ['claude-code', 'claude'],
  devin: ['devin'],
  cursor: ['cursor', 'cursor-agent'],
  'cursor-agent': ['cursor-agent', 'cursor'],
};

export const AGENT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  codex: 'Codex (codex-acp)',
  'codex-acp': 'Codex (codex-acp)',
  agy: 'Antigravity CLI (agy)',
  gemini: 'Gemini CLI',
  'gemini-cli': 'Gemini CLI',
  claude: 'Claude Code',
  'claude-code': 'Claude Code',
  devin: 'Devin',
  cursor: 'Cursor Agent',
};

export class AcpBridgeHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly category: 'network' | 'auth' | 'http' | 'timeout' | 'aborted',
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'AcpBridgeHttpError';
  }
}

export function expandHomePath(filePath: string): string {
  if (!filePath) return filePath;
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('dsh-plugin-acp-bridge: baseUrl must not be empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error(`dsh-plugin-acp-bridge: invalid baseUrl "${rawUrl}"`, { cause: err });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`dsh-plugin-acp-bridge: baseUrl must use http or https (got "${parsed.protocol}")`);
  }
  return trimmed;
}

export function isTerminalStatus(status: BridgeSubagentRunRecord['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export function candidateProviderIds(requested: string): string[] {
  const normalized = requested.trim();
  const mapped = AGENT_ALIASES[normalized.toLowerCase()];
  if (!mapped) return [normalized];
  const list = [...mapped];
  if (!list.includes(normalized)) list.unshift(normalized);
  return list;
}

export class AcpBridgeClient {
  readonly baseUrl: string;
  private readonly explicitToken: string;
  private readonly tokenEnv: string;
  private readonly tokenFile: string;
  private cachedTokenFile?: { path: string; mtimeMs: number; token: string };

  constructor(opts: AcpBridgeConnectionOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.explicitToken = (opts.token ?? '').trim();
    this.tokenEnv = (opts.tokenEnv ?? 'ACP_BRIDGE_TOKEN').trim();
    this.tokenFile = (opts.tokenFile ?? '~/.config/acp-bridge-server/token').trim();
  }

  resolveToken(): string {
    if (this.explicitToken) return this.explicitToken;
    if (this.tokenEnv) {
      const fromEnv = (process.env[this.tokenEnv] ?? '').trim();
      if (fromEnv) return fromEnv;
    }
    if (this.tokenFile) {
      const resolved = expandHomePath(this.tokenFile);
      try {
        const st = fs.statSync(resolved);
        if (
          this.cachedTokenFile &&
          this.cachedTokenFile.path === resolved &&
          this.cachedTokenFile.mtimeMs === st.mtimeMs
        ) {
          if (this.cachedTokenFile.token) return this.cachedTokenFile.token;
        } else {
          const fromFile = fs.readFileSync(resolved, 'utf8').trim();
          this.cachedTokenFile = { path: resolved, mtimeMs: st.mtimeMs, token: fromFile };
          if (fromFile) return fromFile;
        }
      } catch {
        this.cachedTokenFile = undefined;
        // Token file may not exist yet or bridge may be remote with explicit token
      }
    }
    return '';
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const token = this.resolveToken();
    return {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    };
  }

  private async requestJson<T>(
    method: string,
    endpointPath: string,
    opts?: { body?: unknown; signal?: AbortSignal; requireAuth?: boolean; timeoutMs?: number },
  ): Promise<T> {
    const url = `${this.baseUrl}${endpointPath}`;
    const headers = opts?.requireAuth === false
      ? (opts.body !== undefined ? { 'Content-Type': 'application/json' } : {})
      : this.authHeaders(opts?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined);

    const signals: AbortSignal[] = [];
    if (opts?.signal) signals.push(opts.signal);
    if (opts?.timeoutMs && opts.timeoutMs > 0) {
      signals.push(AbortSignal.timeout(opts.timeoutMs));
    }
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal,
      });
    } catch (err) {
      if (opts?.signal?.aborted) {
        throw new AcpBridgeHttpError('Request aborted', 0, 'aborted', err);
      }
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new AcpBridgeHttpError(
          `Request to acp-bridge-server (${this.baseUrl}${endpointPath}) timed out`,
          0,
          'timeout',
          err,
        );
      }
      throw new AcpBridgeHttpError(
        `Unable to reach acp-bridge-server at ${this.baseUrl}. Ensure acp-bridge-server is running (e.g. ./service.sh start) or SSH tunnel is active.`,
        0,
        'network',
        err,
      );
    }

    const rawText = await response.text();
    let parsed: any = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const serverMsg = parsed && typeof parsed.error === 'string' ? parsed.error : rawText.slice(0, 300);
      if (response.status === 401 || response.status === 403) {
        throw new AcpBridgeHttpError(
          `Unauthorized calling acp-bridge-server (${response.status}): ${serverMsg || 'invalid Bearer token'}. Check token, ${this.tokenEnv || 'ACP_BRIDGE_TOKEN'}, or ${this.tokenFile}.`,
          response.status,
          'auth',
        );
      }
      throw new AcpBridgeHttpError(
        `acp-bridge-server returned HTTP ${response.status} for ${method} ${endpointPath}: ${serverMsg || response.statusText}`,
        response.status,
        'http',
      );
    }

    return parsed as T;
  }

  async health(signal?: AbortSignal): Promise<BridgeHealthResponse> {
    return this.requestJson<BridgeHealthResponse>('GET', '/api/health', {
      signal,
      requireAuth: false,
      timeoutMs: 8000,
    });
  }

  async listProviders(signal?: AbortSignal): Promise<{
    providers: BridgeProviderInfo[];
    defaultProviderId: string;
  }> {
    return this.requestJson<{ providers: BridgeProviderInfo[]; defaultProviderId: string }>(
      'GET',
      '/api/providers',
      { signal, timeoutMs: 10_000 },
    );
  }

  async resolveProvider(
    requestedId: string,
    signal?: AbortSignal,
  ): Promise<{ resolvedId: string; provider?: BridgeProviderInfo; allProviders: BridgeProviderInfo[] }> {
    const { providers } = await this.listProviders(signal);
    const candidates = candidateProviderIds(requestedId);
    for (const candidate of candidates) {
      const found = providers.find((p) => p.id === candidate);
      if (found) {
        return { resolvedId: found.id, provider: found, allProviders: providers };
      }
    }
    return { resolvedId: requestedId.trim(), allProviders: providers };
  }

  async probeProvider(providerId: string, signal?: AbortSignal): Promise<BridgeProbeResult> {
    const { resolvedId } = await this.resolveProvider(providerId, signal);
    return this.requestJson<BridgeProbeResult>(
      'POST',
      `/api/providers/${encodeURIComponent(resolvedId)}/probe`,
      { signal, timeoutMs: 20_000 },
    );
  }

  async getProviderCapabilities(
    providerId: string,
    opts?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<BridgeProviderCapabilities> {
    const query = opts?.refresh ? '?refresh=1' : '';
    const res = await this.requestJson<{ ok: boolean; capabilities: BridgeProviderCapabilities }>(
      'GET',
      `/api/providers/${encodeURIComponent(providerId)}/capabilities${query}`,
      { signal: opts?.signal, timeoutMs: 20_000 },
    );
    return res.capabilities;
  }

  async respondPermission(
    runId: string,
    requestId: string,
    decision: 'allow' | 'reject' | 'cancel',
    optionId?: string,
  ): Promise<BridgeSubagentRunRecord | null> {
    try {
      const res = await this.requestJson<{ ok: boolean; run: BridgeSubagentRunRecord }>(
        'POST',
        `/api/subagents/${encodeURIComponent(runId)}/permission`,
        {
          body: {
            requestId,
            decision,
            ...(optionId ? { optionId } : {}),
          },
          timeoutMs: 10_000,
        },
      );
      return res.run ?? null;
    } catch {
      return null;
    }
  }

  async spawnSubagent(req: BridgeSpawnRequest, signal?: AbortSignal): Promise<BridgeSubagentRunRecord> {
    const { resolvedId, provider } = await this.resolveProvider(req.providerId, signal);
    if (!provider) {
      throw new AcpBridgeHttpError(
        `Provider "${req.providerId}" is not configured in acp-bridge-server (${this.baseUrl}). Add or enable it in acp-bridge-server Settings.`,
        404,
        'http',
      );
    }
    if (!provider.enabled) {
      throw new AcpBridgeHttpError(
        `Provider "${provider.id}" (${provider.name}) is disabled in acp-bridge-server.`,
        400,
        'http',
      );
    }
    if (!provider.status.available) {
      const hint = provider.kind === 'stdio' && provider.command
        ? `binary "${provider.command}" was not found on the host PATH`
        : 'provider credentials or endpoint are not configured';
      throw new AcpBridgeHttpError(
        `Provider "${provider.id}" (${provider.name}) is currently unavailable on acp-bridge-server: ${hint}.`,
        400,
        'http',
      );
    }

    const res = await this.requestJson<{ ok: boolean; run: BridgeSubagentRunRecord }>(
      'POST',
      '/api/subagents/spawn',
      {
        body: {
          ...req,
          providerId: resolvedId,
        },
        signal,
        timeoutMs: 15_000,
      },
    );
    if (!res?.run?.id) {
      throw new AcpBridgeHttpError(
        'acp-bridge-server returned an unexpected response from /api/subagents/spawn (missing run.id)',
        500,
        'http',
      );
    }
    return res.run;
  }

  async getSubagent(runId: string, signal?: AbortSignal): Promise<BridgeSubagentRunRecord> {
    const res = await this.requestJson<{ ok: boolean; run: BridgeSubagentRunRecord }>(
      'GET',
      `/api/subagents/${encodeURIComponent(runId)}`,
      { signal, timeoutMs: 10_000 },
    );
    return res.run;
  }

  async cancelSubagent(runId: string): Promise<BridgeSubagentRunRecord | null> {
    try {
      const res = await this.requestJson<{ ok: boolean; run: BridgeSubagentRunRecord }>(
        'POST',
        `/api/subagents/${encodeURIComponent(runId)}/cancel`,
        { timeoutMs: 8_000 },
      );
      return res.run ?? null;
    } catch {
      return null;
    }
  }

  async waitSubagent(runId: string, opts: WaitRunOptions = {}): Promise<BridgeSubagentRunRecord> {
    const deadlineAt = opts.timeoutMs && opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : 0;
    let lastKnownRecord: BridgeSubagentRunRecord | null = null;

    const checkOnce = async (): Promise<BridgeSubagentRunRecord | null> => {
      const rec = await this.getSubagent(runId, opts.signal);
      if (
        !lastKnownRecord ||
        typeof rec.broadcastSeq !== 'number' ||
        typeof lastKnownRecord.broadcastSeq !== 'number' ||
        rec.broadcastSeq >= lastKnownRecord.broadcastSeq
      ) {
        lastKnownRecord = rec;
        opts.onUpdate?.(rec);
      }
      return isTerminalStatus(rec.status) ? rec : null;
    };

    const isFatalPollError = (err: unknown): boolean =>
      err instanceof AcpBridgeHttpError &&
      (err.category === 'auth' || err.status === 404 || err.status === 410);

    const immediate = await checkOnce();
    if (immediate) return immediate;

    let backoffMs = 500;
    const sseState = { lastEventId: '' };
    const onSseUpdate = (rec: BridgeSubagentRunRecord) => {
      backoffMs = 500;
      lastKnownRecord = rec;
      opts.onUpdate?.(rec);
    };

    while (true) {
      if (opts.signal?.aborted) {
        throw new AcpBridgeHttpError('Subagent wait aborted', 0, 'aborted');
      }
      if (deadlineAt > 0 && Date.now() >= deadlineAt) {
        void this.cancelSubagent(runId);
        throw new AcpBridgeHttpError(
          `Timed out waiting for acp-bridge-server subagent "${runId}" after ${opts.timeoutMs}ms`,
          0,
          'timeout',
        );
      }

      const streamAbort = new AbortController();
      const onCallerAbort = () => streamAbort.abort();
      opts.signal?.addEventListener('abort', onCallerAbort, { once: true });

      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      if (deadlineAt > 0) {
        const remaining = Math.max(1, deadlineAt - Date.now());
        deadlineTimer = setTimeout(() => streamAbort.abort(), remaining);
      }

      let shouldBackoff = false;
      try {
        const terminal = await this.consumeSubagentSse(
          runId,
          streamAbort.signal,
          onSseUpdate,
          lastKnownRecord,
          sseState,
        );
        if (terminal) return terminal;
        // Clean EOF from server or proxy: poll once and back off to avoid busy-spin
        if (opts.signal?.aborted) {
          throw new AcpBridgeHttpError('Subagent wait aborted', 0, 'aborted');
        }
        if (deadlineAt > 0 && Date.now() >= deadlineAt) {
          void this.cancelSubagent(runId);
          throw new AcpBridgeHttpError(
            `Timed out waiting for acp-bridge-server subagent "${runId}" after ${opts.timeoutMs}ms`,
            0,
            'timeout',
          );
        }
        try {
          const polled = await checkOnce();
          if (polled) return polled;
        } catch (pollErr) {
          if (isFatalPollError(pollErr)) {
            throw pollErr;
          }
        }
        shouldBackoff = true;
      } catch (err) {
        if (opts.signal?.aborted) {
          throw new AcpBridgeHttpError('Subagent wait aborted', 0, 'aborted', err);
        }
        if (isFatalPollError(err)) {
          throw err;
        }
        if (deadlineAt > 0 && Date.now() >= deadlineAt) {
          void this.cancelSubagent(runId);
          throw new AcpBridgeHttpError(
            `Timed out waiting for acp-bridge-server subagent "${runId}" after ${opts.timeoutMs}ms`,
            0,
            'timeout',
            err,
          );
        }
        // Fallback poll & exponential backoff before reconnecting SSE
        try {
          const polled = await checkOnce();
          if (polled) return polled;
        } catch (pollErr) {
          if (isFatalPollError(pollErr)) {
            throw pollErr;
          }
        }
        shouldBackoff = true;
      } finally {
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        opts.signal?.removeEventListener('abort', onCallerAbort);
      }

      if (shouldBackoff) {
        const waitMs =
          deadlineAt > 0 ? Math.min(backoffMs, Math.max(1, deadlineAt - Date.now())) : backoffMs;
        await delayWithAbort(waitMs, opts.signal);
        backoffMs = Math.min(8000, backoffMs * 2);
      }
    }
  }

  private async consumeSubagentSse(
    runId: string,
    signal: AbortSignal,
    onUpdate?: (record: BridgeSubagentRunRecord) => void,
    initialRecord?: BridgeSubagentRunRecord | null,
    sseState?: { lastEventId: string },
  ): Promise<BridgeSubagentRunRecord | null> {
    const res = await fetch(
      `${this.baseUrl}/api/subagents/events?runId=${encodeURIComponent(runId)}&format=delta`,
      {
        method: 'GET',
        headers: this.authHeaders({
          Accept: 'text/event-stream',
          ...(sseState?.lastEventId ? { 'Last-Event-ID': sseState.lastEventId } : {}),
        }),
        signal,
      },
    );
    if (!res.ok || !res.body) {
      if (res.status === 401 || res.status === 403) {
        throw new AcpBridgeHttpError(
          `Unauthorized subscribing to acp-bridge-server SSE (${res.status})`,
          res.status,
          'auth',
        );
      }
      throw new AcpBridgeHttpError(`SSE failed with HTTP ${res.status}`, res.status, 'http');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pendingChunks: string[] = [];
    let currentEvent = 'message';
    let currentId = '';
    let currentData: string[] = [];
    let latestRecord: BridgeSubagentRunRecord | null = initialRecord ?? null;
    let lastSeq =
      typeof latestRecord?.broadcastSeq === 'number' ? latestRecord.broadcastSeq : -1;

    const handleFrame = (): BridgeSubagentRunRecord | null => {
      if (!currentData.length) {
        currentEvent = 'message';
        currentId = '';
        return null;
      }
      const payload = currentData.join('\n');
      const eventName = currentEvent;
      const frameId = currentId;
      currentEvent = 'message';
      currentId = '';
      currentData = [];
      if (frameId && sseState) {
        sseState.lastEventId = frameId;
      }

      let parsed: any;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return null;
      }

      if (eventName === 'snapshot' && Array.isArray(parsed?.runs)) {
        const match = parsed.runs.find((r: BridgeSubagentRunRecord) => r?.id === runId) as
          | BridgeSubagentRunRecord
          | undefined;
        if (!match) {
          throw new AcpBridgeHttpError(`Subagent run "${runId}" 不存在`, 404, 'http');
        }
        const incomingSeq = typeof match.broadcastSeq === 'number' ? match.broadcastSeq : undefined;
        if (incomingSeq !== undefined && lastSeq >= 0 && incomingSeq < lastSeq) {
          return null;
        }
        if (incomingSeq !== undefined) lastSeq = incomingSeq;
        latestRecord = match;
        onUpdate?.(match);
        if (isTerminalStatus(match.status)) return match;
      } else if (eventName === 'subagent' && parsed?.id === runId) {
        const rec = parsed as BridgeSubagentRunRecord;
        const incomingSeq = typeof rec.broadcastSeq === 'number' ? rec.broadcastSeq : undefined;
        if (incomingSeq !== undefined && lastSeq >= 0 && incomingSeq < lastSeq) {
          return null;
        }
        if (incomingSeq !== undefined) lastSeq = incomingSeq;
        latestRecord = rec;
        onUpdate?.(rec);
        if (isTerminalStatus(rec.status)) return rec;
      } else if (eventName === 'subagent_delta' && parsed?.id === runId && latestRecord) {
        const incomingSeq = typeof parsed.seq === 'number' ? parsed.seq : undefined;
        if (incomingSeq !== undefined && lastSeq >= 0 && incomingSeq <= lastSeq) {
          return null;
        }
        if (incomingSeq !== undefined) lastSeq = incomingSeq;
        latestRecord = {
          ...latestRecord,
          broadcastSeq: incomingSeq ?? latestRecord.broadcastSeq,
          status: parsed.status ?? latestRecord.status,
          output: mergeChunkAtOffset(latestRecord.output, parsed.outputOffset, parsed.outputDelta),
          thought: mergeChunkAtOffset(latestRecord.thought, parsed.thoughtOffset, parsed.thoughtDelta),
          toolCalls: Array.isArray(parsed.toolCalls) ? parsed.toolCalls : latestRecord.toolCalls,
          usage: parsed.usage !== undefined ? parsed.usage : latestRecord.usage,
          pendingPermission:
            parsed.pendingPermission !== undefined
              ? parsed.pendingPermission
              : latestRecord.pendingPermission,
          error: parsed.error !== undefined ? parsed.error : latestRecord.error,
          startedAt: parsed.startedAt !== undefined ? parsed.startedAt : latestRecord.startedAt,
          finishedAt: parsed.finishedAt !== undefined ? parsed.finishedAt : latestRecord.finishedAt,
          durationMs: parsed.durationMs !== undefined ? parsed.durationMs : latestRecord.durationMs,
        };
        onUpdate?.(latestRecord);
        if (isTerminalStatus(latestRecord.status)) return latestRecord;
      }
      return null;
    };

    try {
      const processLine = (rawLine: string): BridgeSubagentRunRecord | null => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line === '') {
          return handleFrame();
        }
        if (line.startsWith(':')) {
          return null;
        }
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('id:')) {
          currentId = line.slice(3).trim();
        } else if (line.startsWith('data:')) {
          currentData.push(line.slice(5).trimStart());
        }
        return null;
      };

      const consumeChunk = (chunk: string): BridgeSubagentRunRecord | null => {
        if (!chunk) return null;
        let start = 0;
        let nl = chunk.indexOf('\n', start);
        if (nl === -1) {
          pendingChunks.push(chunk);
          return null;
        }
        while (nl !== -1) {
          const seg = chunk.slice(start, nl);
          let rawLine: string;
          if (pendingChunks.length > 0) {
            if (seg) pendingChunks.push(seg);
            rawLine = pendingChunks.join('');
            pendingChunks = [];
          } else {
            rawLine = seg;
          }
          const terminal = processLine(rawLine);
          if (terminal) return terminal;
          start = nl + 1;
          nl = chunk.indexOf('\n', start);
        }
        if (start < chunk.length) {
          pendingChunks.push(chunk.slice(start));
        }
        return null;
      };

      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        const terminal = consumeChunk(decoder.decode(value, { stream: true }));
        if (terminal) return terminal;
      }

      if (!signal.aborted) {
        const tailTerminal = consumeChunk(decoder.decode());
        if (tailTerminal) return tailTerminal;
        if (pendingChunks.length > 0) {
          const rawLine = pendingChunks.join('');
          pendingChunks = [];
          const terminal = processLine(rawLine);
          if (terminal) return terminal;
        }
        const trailing = handleFrame();
        if (trailing) return trailing;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    return null;
  }
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function mergeChunkAtOffset(current: string, offset: unknown, delta: unknown): string {
  const chunk = typeof delta === 'string' ? delta : '';
  if (!chunk) return current;
  if (typeof offset === 'number' && offset >= 0 && offset <= current.length) {
    if (offset + chunk.length <= current.length) return current;
    return current.slice(0, offset) + chunk;
  }
  return current + chunk;
}
