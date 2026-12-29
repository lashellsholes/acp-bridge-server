import type { AcpTransport } from './transport.js';
import type { DiagEvent } from './types.js';

export interface AcpRpcClientOptions {
  signal?: AbortSignal;
  abortMessage?: string;
  exitMessagePrefix?: string;
  maxStderrTail?: number;
  onDiag?: (ev: DiagEvent) => void;
  onExit?: (
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: readonly string[],
  ) => void;
}

export type AcpRequestHandler = (
  params: Record<string, any>,
  rawMsg: Record<string, any>,
) => Promise<unknown> | unknown;

export type AcpNotificationHandler = (
  params: Record<string, any>,
  rawMsg: Record<string, any>,
) => void;

/**
 * Unified JSON-RPC 2.0 client over any `AcpTransport` (`StdioAcpTransport` or `DirectApiAcpTransport`).
 * Centralizes request ID multiplexing, per-request timeouts, `onExit`/`AbortSignal` fail-fast rejection,
 * bounded `stderrTail` ring buffer, request/notification dispatch, and automatic `-32601` fallback for
 * unhandled agent->client requests.
 */
export class AcpRpcClient {
  private seq = 1;
  private disposed = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (err: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly requestHandlers = new Map<string, AcpRequestHandler>();
  private readonly notificationHandlers = new Map<string, AcpNotificationHandler>();
  private readonly stderrTail: string[] = [];
  private readonly maxStderrTail: number;
  private readonly signal?: AbortSignal;
  private readonly abortMessage: string;
  private readonly exitMessagePrefix: string;
  private readonly unsubMsg: () => void;
  private readonly unsubDiag: () => void;
  private readonly unsubExit?: () => void;
  private readonly onAbortListener?: () => void;

  constructor(
    private readonly transport: AcpTransport,
    opts?: AcpRpcClientOptions,
  ) {
    this.maxStderrTail = Math.max(1, opts?.maxStderrTail ?? 10);
    this.signal = opts?.signal;
    this.abortMessage = opts?.abortMessage ?? 'ACP RPC aborted';
    this.exitMessagePrefix = opts?.exitMessagePrefix ?? 'ACP CLI exited unexpectedly';

    this.unsubDiag = transport.onDiag((ev) => {
      if (ev.stream === 'stderr') {
        this.pushStderr(ev.text);
      }
      opts?.onDiag?.(ev);
    });

    this.unsubExit = transport.onExit?.((code, sig) => {
      opts?.onExit?.(code, sig, this.stderrTail);
      if (this.pending.size === 0) return;
      const tailNote = this.stderrTail.length ? `\nstderr:\n${this.stderrTail.join('\n')}` : '';
      const err = new Error(
        `${this.exitMessagePrefix} (code=${code ?? 'null'}, signal=${sig ?? 'null'})${tailNote}`,
      );
      this.rejectAllPending(err);
    });

    if (this.signal) {
      this.onAbortListener = () => {
        this.rejectAllPending(new Error(this.abortMessage));
      };
      if (this.signal.aborted) {
        this.onAbortListener();
      } else {
        this.signal.addEventListener('abort', this.onAbortListener, { once: true });
      }
    }

    this.unsubMsg = transport.onMessage((rawMsg) => {
      if (this.disposed || !rawMsg || typeof rawMsg !== 'object') return;
      const msg = rawMsg as Record<string, any>;

      // JSON-RPC response to our outgoing request
      if (typeof msg.id === 'number' && !msg.method && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (entry.timer) clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      if (typeof msg.method !== 'string') return;
      const params =
        msg.params && typeof msg.params === 'object' ? (msg.params as Record<string, any>) : {};

      // Agent -> client JSON-RPC request (must ALWAYS receive a response with matching id)
      if (msg.id !== undefined) {
        const handler = this.requestHandlers.get(msg.method);
        if (!handler) {
          void this.transport
            .send({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: `Method not found: ${msg.method}` },
            })
            .catch(() => {});
          return;
        }
        void (async () => {
          try {
            const result = await handler(params, msg);
            if (!this.disposed) {
              await this.transport.send({ jsonrpc: '2.0', id: msg.id, result }).catch(() => {});
            }
          } catch (err) {
            if (!this.disposed) {
              await this.transport
                .send({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: {
                    code: -32603,
                    message: err instanceof Error ? err.message : String(err),
                  },
                })
                .catch(() => {});
            }
          }
        })();
        return;
      }

      // Agent -> client JSON-RPC notification
      const notifHandler = this.notificationHandlers.get(msg.method);
      if (notifHandler) {
        try {
          notifHandler(params, msg);
        } catch {
          // isolate notification handler errors
        }
      }
    });
  }

  pushStderr(line: string): void {
    this.stderrTail.push(line);
    if (this.stderrTail.length > this.maxStderrTail) {
      this.stderrTail.shift();
    }
  }

  getStderrTail(): string[] {
    return [...this.stderrTail];
  }

  onRequest(method: string, handler: AcpRequestHandler): this {
    this.requestHandlers.set(method, handler);
    return this;
  }

  onNotification(method: string, handler: AcpNotificationHandler): this {
    this.notificationHandlers.set(method, handler);
    return this;
  }

  request<T = any>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error('ACP RPC client disposed'));
    }
    if (this.signal?.aborted) {
      return Promise.reject(new Error(this.abortMessage));
    }
    const id = this.seq++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new Error(`ACP ${method} timed out (${timeoutMs}ms)`));
          }
        }, timeoutMs);
      }
      this.pending.set(id, { resolve, reject, timer });
      this.transport.send({ jsonrpc: '2.0', id, method, params }).catch((err) => {
        if (this.pending.delete(id)) {
          if (timer) clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  async notify(method: string, params: Record<string, unknown>): Promise<void> {
    if (this.disposed) return;
    await this.transport.send({ jsonrpc: '2.0', method, params });
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubMsg();
    this.unsubDiag();
    this.unsubExit?.();
    if (this.signal && this.onAbortListener) {
      this.signal.removeEventListener('abort', this.onAbortListener);
    }
    this.rejectAllPending(new Error('ACP RPC client disposed'));
    this.requestHandlers.clear();
    this.notificationHandlers.clear();
  }
}
