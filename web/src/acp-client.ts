import {
  AnyMessage,
  Client,
  ClientSideConnection,
  InitializeResponse,
  PROTOCOL_VERSION,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  Stream,
} from '@agentclientprotocol/sdk';
import {
  extractPermissionPathCandidates,
  extractToolCallLocations,
  extractToolCallName,
  isPermissionRequestMutating,
  selectPermissionOption,
} from '../../server/src/permission-classify';
import { delayWithAbort, iterSseEvents } from '../../server/src/sse';
import { DiagEvent, PermissionPolicy } from './types';

export interface HttpAcpClientCallbacks {
  onSessionUpdate: (notification: SessionNotification) => void;
  onRequestPermission: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
  onDiag: (ev: DiagEvent) => void;
  onConnectionState: (state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected', detail?: string) => void;
  onBackendRestarted?: () => void;
}

/**
 * Pure HTTP (POST /rpc + fetch SSE /events with Last-Event-ID) adapter
 * implementing the official `@agentclientprotocol/sdk` Web Stream contract.
 */
export class HttpAcpClient {
  public conn: ClientSideConnection | null = null;
  public initResult: InitializeResponse | null = null;
  private sseAbort: AbortController | null = null;
  private lifecycleAbort: AbortController = new AbortController();
  private closed = false;
  private lastEventId: string | null = null;
  private hubInstanceId: string | null = null;
  private readonly inFlightRequests = new Map<string, string | number>();

  constructor(
    public readonly providerId: string,
    private readonly token: string,
    private readonly callbacks: HttpAcpClientCallbacks,
  ) {}

  private handleHubReady(
    rawData: string,
    controller: ReadableStreamDefaultController<AnyMessage>,
  ): void {
    let parsed: { instanceId?: unknown; lastSeq?: unknown } | null = null;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    const nextInstanceId =
      parsed && typeof parsed.instanceId === 'string' && parsed.instanceId.trim()
        ? parsed.instanceId.trim()
        : null;
    if (!nextInstanceId) return;

    if (this.hubInstanceId === null) {
      this.hubInstanceId = nextInstanceId;
      return;
    }

    if (nextInstanceId !== this.hubInstanceId) {
      this.hubInstanceId = nextInstanceId;
      this.lastEventId = null;
      const pendingIds = Array.from(this.inFlightRequests.values());
      this.inFlightRequests.clear();
      for (const id of pendingIds) {
        try {
          controller.enqueue({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32603,
              message: '服务端已重启或重置连接，请重试当前请求',
            },
          } as AnyMessage);
        } catch {
          // ignore closed stream
        }
      }
      this.callbacks.onBackendRestarted?.();
    }
  }

  async connect(): Promise<InitializeResponse> {
    this.closed = false;
    this.initResult = null;
    this.lastEventId = null;
    this.hubInstanceId = null;
    this.inFlightRequests.clear();
    this.lifecycleAbort = new AbortController();
    this.callbacks.onConnectionState('connecting');

    // Ensure provider is started on the bridge server
    const startRes = await fetch(`/api/providers/${encodeURIComponent(this.providerId)}/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}` },
      signal: this.lifecycleAbort.signal,
    });
    if (this.closed) {
      throw new Error('连接已取消');
    }
    if (!startRes.ok) {
      const txt = await startRes.text().catch(() => '');
      throw new Error(`启动服务失败 (HTTP ${startRes.status}): ${txt}`);
    }
    if (this.closed) {
      throw new Error('连接已取消');
    }

    let initialized = false;
    const sseReady = new Promise<void>((resolveReady, rejectReady) => {
      let resolved = false;
      let readableController: ReadableStreamDefaultController<AnyMessage> | null = null;
      const markReady = () => {
        if (!resolved) {
          resolved = true;
          resolveReady();
        }
      };

      const readable = new ReadableStream<AnyMessage>({
        start: (controller) => {
          readableController = controller;
          const pumpLoop = async () => {
            let attempt = 0;
            while (!this.closed) {
              const abort = new AbortController();
              this.sseAbort = abort;
              try {
                const headers: Record<string, string> = {
                  Authorization: `Bearer ${this.token}`,
                  Accept: 'text/event-stream',
                };
                if (this.lastEventId) headers['Last-Event-ID'] = this.lastEventId;

                const res = await fetch(
                  `/api/providers/${encodeURIComponent(this.providerId)}/events`,
                  { headers, signal: abort.signal },
                );
                if (!res.ok || !res.body) {
                  if (
                    res.status === 401 ||
                    res.status === 403 ||
                    res.status === 404 ||
                    res.status === 410
                  ) {
                    const errMsg = `SSE 连接失败 (HTTP ${res.status})`;
                    this.teardown();
                    this.callbacks.onConnectionState('disconnected', errMsg);
                    if (!resolved) {
                      resolved = true;
                      rejectReady(new Error(errMsg));
                    }
                    break;
                  }
                  throw new Error(`SSE 连接失败 (HTTP ${res.status})`);
                }
                attempt = 0;
                if (initialized) {
                  this.callbacks.onConnectionState('connected');
                }
                markReady();

                for await (const frame of iterSseEvents(res.body, abort.signal)) {
                  if (this.closed) break;
                  if (frame.event === 'ready') {
                    this.handleHubReady(frame.data, controller);
                    if (this.closed) break;
                    continue;
                  }
                  if (frame.id) this.lastEventId = frame.id;
                  if (frame.event === 'acp') {
                    try {
                      const parsed = JSON.parse(frame.data) as AnyMessage;
                      if (
                        parsed &&
                        typeof parsed === 'object' &&
                        typeof (parsed as any).method !== 'string' &&
                        (typeof (parsed as any).id === 'string' || typeof (parsed as any).id === 'number')
                      ) {
                        this.inFlightRequests.delete(String((parsed as any).id));
                      }
                      controller.enqueue(parsed);
                    } catch {
                      this.callbacks.onDiag({
                        stream: 'stderr',
                        text: `[parse-error] ${frame.data.slice(0, 200)}`,
                        ts: Date.now(),
                      });
                    }
                  } else if (frame.event === 'diag') {
                    try {
                      this.callbacks.onDiag(JSON.parse(frame.data) as DiagEvent);
                    } catch {
                      this.callbacks.onDiag({ stream: 'stderr', text: frame.data, ts: Date.now() });
                    }
                  }
                }

                if (!this.closed) {
                  throw new Error('SSE 连接已断开');
                }
              } catch (err) {
                if (this.closed) {
                  if (!resolved) {
                    resolved = true;
                    rejectReady(new Error('连接已断开'));
                  }
                  break;
                }
                const msg = err instanceof Error ? err.message : String(err);
                if (!resolved) {
                  resolved = true;
                  rejectReady(err);
                  break;
                }
                attempt += 1;
                const delay = Math.min(8000, 1000 * Math.pow(1.5, Math.min(attempt, 6)));
                this.callbacks.onConnectionState('reconnecting', `${msg} (${Math.round(delay / 1000)}s 后重试)`);
                await delayWithAbort(delay, this.lifecycleAbort.signal);
              }
            }
            if (!resolved) {
              resolved = true;
              rejectReady(new Error('连接已断开'));
            }
            try {
              controller.close();
            } catch {
              // ignore
            }
          };
          void pumpLoop();
        },
        cancel: () => {
          this.closed = true;
          this.lifecycleAbort.abort();
          this.sseAbort?.abort();
        },
      });

      const writable = new WritableStream<AnyMessage>({
        write: async (message) => {
          if (this.closed) return;
          const reqId =
            message &&
            typeof message === 'object' &&
            typeof (message as any).method === 'string' &&
            (typeof (message as any).id === 'string' || typeof (message as any).id === 'number')
              ? ((message as any).id as string | number)
              : null;
          const reqKey = reqId !== null ? String(reqId) : null;
          if (reqKey !== null && reqId !== null) {
            this.inFlightRequests.set(reqKey, reqId);
          }

          const tryEnqueueSyntheticError = (errMsg: string): boolean => {
            if (readableController && reqKey !== null && reqId !== null) {
              this.inFlightRequests.delete(reqKey);
              try {
                readableController.enqueue({
                  jsonrpc: '2.0',
                  id: reqId,
                  error: { code: -32603, message: errMsg },
                } as AnyMessage);
                return true;
              } catch {
                return false;
              }
            }
            return false;
          };

          let res: Response;
          try {
            res = await fetch(`/api/providers/${encodeURIComponent(this.providerId)}/rpc`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${this.token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(message),
            });
          } catch (err) {
            const netMsg = `RPC 网络错误: ${err instanceof Error ? err.message : String(err)}`;
            this.callbacks.onDiag({ stream: 'stderr', text: netMsg, ts: Date.now() });
            tryEnqueueSyntheticError(netMsg);
            return;
          }

          if (!res.ok) {
            const txt = await res.text().catch(() => '');
            let detail = txt;
            try {
              const parsed = JSON.parse(txt);
              if (typeof parsed?.error === 'string' && parsed.error) detail = parsed.error;
            } catch {
              // keep raw text
            }
            const errMsg = `RPC 投递失败 (HTTP ${res.status}): ${detail || res.statusText}`;
            if (res.status === 401 || res.status === 403) {
              this.teardown();
              this.callbacks.onConnectionState('disconnected', errMsg);
              throw new Error(errMsg);
            }
            this.callbacks.onDiag({ stream: 'stderr', text: errMsg, ts: Date.now() });
            tryEnqueueSyntheticError(errMsg);
            return;
          }
        },
      });

      const stream: Stream = { readable, writable };
      this.conn = new ClientSideConnection(
        (): Client => ({
          sessionUpdate: async (params) => {
            this.callbacks.onSessionUpdate(params);
          },
          requestPermission: async (params) => {
            return await this.callbacks.onRequestPermission(params);
          },
        }),
        stream,
      );
    });

    try {
      await sseReady;
      if (this.closed || !this.conn) {
        throw new Error('连接已断开');
      }

      this.initResult = await this.conn.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'acp-bridge-server-web', version: '0.1.0' },
      });
      if (this.closed) {
        throw new Error('连接已断开');
      }
      initialized = true;
      this.callbacks.onConnectionState('connected');

      // If agent advertises no-op auth or requires explicit authenticate, skip unless needed
      return this.initResult;
    } catch (err) {
      if (this.closed) {
        this.teardown();
      } else {
        this.disconnect();
      }
      throw err;
    }
  }

  private teardown(): void {
    this.closed = true;
    this.hubInstanceId = null;
    this.inFlightRequests.clear();
    this.lifecycleAbort.abort();
    this.sseAbort?.abort();
    this.sseAbort = null;
    this.conn = null;
    this.initResult = null;
  }

  disconnect(): void {
    this.teardown();
    this.callbacks.onConnectionState('disconnected');
  }
}

export function tryAutoApprovePermission(
  params: RequestPermissionRequest,
  policy: PermissionPolicy,
): RequestPermissionResponse | null {
  if (policy === 'ask') return null;

  if (policy === 'allow-all') {
    const optionId = selectPermissionOption(params.options, 'allow', {
      allowAlwaysFallback: true,
    });
    return optionId ? { outcome: { outcome: 'selected', optionId } } : null;
  }
  if (policy === 'allow-readonly') {
    const allowOnceId = selectPermissionOption(params.options, 'allow', {
      allowAlwaysFallback: false,
    });
    if (!allowOnceId) return null;
    const kind = String(params.toolCall?.kind || '').trim().toLowerCase();
    const toolName = extractToolCallName(params.toolCall);
    const locations = extractToolCallLocations(params.toolCall);
    if (
      !isPermissionRequestMutating(kind, params.toolCall?.rawInput, toolName) &&
      (kind === 'think' ||
        extractPermissionPathCandidates(params.toolCall?.rawInput, locations).length > 0)
    ) {
      return { outcome: { outcome: 'selected', optionId: allowOnceId } };
    }
  }
  return null;
}
