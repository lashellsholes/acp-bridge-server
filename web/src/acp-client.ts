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
import { DiagEvent, PermissionPolicy } from './types';

export interface HttpAcpClientCallbacks {
  onSessionUpdate: (notification: SessionNotification) => void;
  onRequestPermission: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
  onDiag: (ev: DiagEvent) => void;
  onConnectionState: (state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected', detail?: string) => void;
}

/**
 * Pure HTTP (POST /rpc + fetch SSE /events with Last-Event-ID) adapter
 * implementing the official `@agentclientprotocol/sdk` Web Stream contract.
 */
export class HttpAcpClient {
  public conn: ClientSideConnection | null = null;
  public initResult: InitializeResponse | null = null;
  private sseAbort: AbortController | null = null;
  private closed = false;
  private lastEventId = '';

  constructor(
    public readonly providerId: string,
    private readonly token: string,
    private readonly callbacks: HttpAcpClientCallbacks,
  ) {}

  async connect(): Promise<InitializeResponse> {
    this.closed = false;
    this.callbacks.onConnectionState('connecting');

    // Ensure provider is started on the bridge server
    const startRes = await fetch(`/api/providers/${encodeURIComponent(this.providerId)}/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!startRes.ok) {
      const txt = await startRes.text().catch(() => '');
      throw new Error(`启动 Provider 失败 (HTTP ${startRes.status}): ${txt}`);
    }

    const sseReady = new Promise<void>((resolveReady, rejectReady) => {
      let resolved = false;
      const markReady = () => {
        if (!resolved) {
          resolved = true;
          resolveReady();
        }
      };

      const readable = new ReadableStream<AnyMessage>({
        start: (controller) => {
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
                  throw new Error(`SSE 连接失败 (HTTP ${res.status})`);
                }
                attempt = 0;
                this.callbacks.onConnectionState('connected');
                markReady();

                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buf = '';
                let curEvent = 'message';
                let curId = '';
                let curData: string[] = [];

                const flushEvent = () => {
                  if (!curData.length) return;
                  const payload = curData.join('\n');
                  if (curId) this.lastEventId = curId;
                  if (curEvent === 'acp') {
                    try {
                      controller.enqueue(JSON.parse(payload) as AnyMessage);
                    } catch {
                      this.callbacks.onDiag({
                        stream: 'stderr',
                        text: `[parse-error] ${payload.slice(0, 200)}`,
                        ts: Date.now(),
                      });
                    }
                  } else if (curEvent === 'diag') {
                    try {
                      this.callbacks.onDiag(JSON.parse(payload) as DiagEvent);
                    } catch {
                      this.callbacks.onDiag({ stream: 'stderr', text: payload, ts: Date.now() });
                    }
                  }
                  curEvent = 'message';
                  curId = '';
                  curData = [];
                };

                while (!this.closed) {
                  const { value, done } = await reader.read();
                  if (done) break;
                  buf += decoder.decode(value, { stream: true });
                  const lines = buf.split('\n');
                  buf = lines.pop() ?? '';
                  for (const rawLine of lines) {
                    const line = rawLine.replace(/\r$/, '');
                    if (line === '') {
                      flushEvent();
                    } else if (line.startsWith(':')) {
                      continue;
                    } else if (line.startsWith('event:')) {
                      curEvent = line.slice(6).trim();
                    } else if (line.startsWith('id:')) {
                      curId = line.slice(3).trim();
                    } else if (line.startsWith('data:')) {
                      curData.push(line.slice(5).trimStart());
                    }
                  }
                }
              } catch (err) {
                if (this.closed) break;
                const msg = err instanceof Error ? err.message : String(err);
                if (!resolved) {
                  resolved = true;
                  rejectReady(err);
                  break;
                }
                attempt += 1;
                const delay = Math.min(8000, 1000 * Math.pow(1.5, Math.min(attempt, 6)));
                this.callbacks.onConnectionState('reconnecting', `${msg} (${Math.round(delay / 1000)}s 后重试)`);
                await new Promise((r) => setTimeout(r, delay));
              }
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
          this.sseAbort?.abort();
        },
      });

      const writable = new WritableStream<AnyMessage>({
        write: async (message) => {
          if (this.closed) return;
          const res = await fetch(`/api/providers/${encodeURIComponent(this.providerId)}/rpc`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(message),
          });
          if (!res.ok) {
            const txt = await res.text().catch(() => '');
            throw new Error(`RPC 投递失败 (HTTP ${res.status}): ${txt}`);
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

    await sseReady;

    this.initResult = await this.conn!.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'acp-bridge-server-web', version: '0.1.0' },
    });

    // If agent advertises no-op auth or requires explicit authenticate, skip unless needed
    return this.initResult;
  }

  disconnect(): void {
    this.closed = true;
    this.sseAbort?.abort();
    this.sseAbort = null;
    this.conn = null;
    this.callbacks.onConnectionState('disconnected');
  }
}

export function tryAutoApprovePermission(
  params: RequestPermissionRequest,
  policy: PermissionPolicy,
): RequestPermissionResponse | null {
  if (policy === 'ask') return null;
  const allowOpt =
    params.options.find((o) => o.kind === 'allow_once') ||
    params.options.find((o) => o.kind === 'allow_always') ||
    params.options.find((o) => o.optionId.toLowerCase().includes('allow'));
  if (!allowOpt) return null;

  if (policy === 'allow-all') {
    return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
  }
  if (policy === 'allow-readonly') {
    const kind = params.toolCall?.kind;
    if (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think') {
      return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
    }
  }
  return null;
}
