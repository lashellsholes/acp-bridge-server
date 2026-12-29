import readline from 'node:readline';
import { delayWithAbort, iterSseEvents } from './sse.js';

export interface StdioProxyOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  backoffMs?: number;
  registerSignalHandlers?: boolean;
}

const MAX_IN_FLIGHT_REQUESTS = 512;

function extractJsonRpcRequestId(rawLine: string): string | number | null {
  try {
    const parsed = JSON.parse(rawLine);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.method === 'string' &&
      (typeof parsed.id === 'string' || typeof parsed.id === 'number')
    ) {
      return parsed.id;
    }
  } catch {
    // ignore unparseable line
  }
  return null;
}

/**
 * Mode 3: Thin stdio <-> HTTP+SSE proxy so Zed / JetBrains on the local machine
 * can connect through an already-mapped `http://127.0.0.1:12345` bridge service.
 */
export async function runStdioProxy(
  baseUrl: string,
  providerId: string,
  token: string,
  opts: StdioProxyOptions = {},
): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const backoffMs = opts.backoffMs ?? 1500;
  const registerSignalHandlers = opts.registerSignalHandlers ?? true;

  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };

  // Start provider first
  const startRes = await fetch(`${cleanUrl}/api/providers/${encodeURIComponent(providerId)}/start`, {
    method: 'POST',
    headers,
  });
  if (!startRes.ok) {
    const txt = await startRes.text();
    throw new Error(`Failed to start provider "${providerId}": HTTP ${startRes.status} ${txt}`);
  }

  let lastEventId = '';
  let hubInstanceId: string | null = null;
  const inFlightRequests = new Map<string, string | number>();
  let stopped = false;
  const sseAbort = new AbortController();
  let rl: readline.Interface | null = null;

  const recordInFlight = (id: string | number) => {
    const key = String(id);
    if (inFlightRequests.has(key)) inFlightRequests.delete(key);
    inFlightRequests.set(key, id);
    while (inFlightRequests.size > MAX_IN_FLIGHT_REQUESTS) {
      const oldest = inFlightRequests.keys().next().value;
      if (oldest === undefined) break;
      inFlightRequests.delete(oldest);
    }
  };

  const clearInFlightFromResponse = (rawData: string) => {
    try {
      const parsed = JSON.parse(rawData);
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof parsed.method !== 'string' &&
        (typeof parsed.id === 'string' || typeof parsed.id === 'number')
      ) {
        inFlightRequests.delete(String(parsed.id));
      }
    } catch {
      // ignore unparseable frame
    }
  };

  const writeSyntheticRpcErrorById = (id: string | number, message: string) => {
    output.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message },
      }) + '\n',
    );
  };

  const failAllInFlight = (rpcMessage: string, logPrefix: string) => {
    const pendingIds = Array.from(inFlightRequests.values());
    inFlightRequests.clear();
    stderr.write(`${logPrefix}; failing ${pendingIds.length} in-flight request(s)\n`);
    for (const id of pendingIds) {
      writeSyntheticRpcErrorById(id, rpcMessage);
    }
  };

  // Consume SSE `event: ready` ({ instanceId, lastSeq }) with full parity to Web HttpAcpClient (F-08)
  const handleHubReady = (rawData: string) => {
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

    if (hubInstanceId === null) {
      hubInstanceId = nextInstanceId;
      return;
    }

    if (nextInstanceId !== hubInstanceId) {
      hubInstanceId = nextInstanceId;
      lastEventId = '';
      failAllInFlight(
        'ACP bridge restarted or reset; please retry',
        `[stdio-proxy] ACP bridge restarted (new instanceId=${nextInstanceId})`,
      );
    }
  };

  let resolveSseReady!: () => void;
  let rejectSseReady!: (err: unknown) => void;
  let sseReadySettled = false;
  const sseReady = new Promise<void>((res, rej) => {
    resolveSseReady = () => {
      if (!sseReadySettled) {
        sseReadySettled = true;
        res();
      }
    };
    rejectSseReady = (err) => {
      if (!sseReadySettled) {
        sseReadySettled = true;
        rej(err);
      }
    };
  });

  // Pump SSE -> output
  const pumpSse = async () => {
    while (!stopped && !sseAbort.signal.aborted) {
      try {
        const sseHeaders: Record<string, string> = { ...headers };
        if (lastEventId) sseHeaders['Last-Event-ID'] = lastEventId;
        const res = await fetch(`${cleanUrl}/api/providers/${encodeURIComponent(providerId)}/events`, {
          headers: sseHeaders,
          signal: sseAbort.signal,
        });
        if (!res.ok || !res.body) {
          const errMsg = `SSE HTTP ${res.status}`;
          if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
            stopped = true;
            sseAbort.abort();
            if (!sseReadySettled) {
              rejectSseReady(new Error(errMsg));
            } else {
              failAllInFlight(
                `ACP bridge SSE permanently closed (${errMsg})`,
                `[stdio-proxy] Permanent SSE error (${errMsg}), exiting`,
              );
              rl?.close();
            }
            return;
          }
          throw new Error(errMsg);
        }
        resolveSseReady();

        for await (const frame of iterSseEvents(res.body, sseAbort.signal)) {
          if (stopped || sseAbort.signal.aborted) break;
          if (frame.event === 'ready') {
            handleHubReady(frame.data);
            continue;
          }
          if (frame.id) lastEventId = frame.id;
          if (frame.event === 'acp') {
            clearInFlightFromResponse(frame.data);
            output.write(frame.data + '\n');
          } else if (frame.event === 'diag') {
            try {
              const d = JSON.parse(frame.data);
              stderr.write(`[${d.stream}] ${d.text}\n`);
            } catch {
              stderr.write(frame.data + '\n');
            }
          }
        }

        // Clean EOF from server/tunnel: back off before reconnecting to prevent hot-spin
        if (!stopped && !sseAbort.signal.aborted) {
          stderr.write(`[stdio-proxy] SSE stream ended, reconnecting in ${backoffMs}ms\n`);
          await delayWithAbort(backoffMs, sseAbort.signal);
        }
      } catch (err) {
        if (!sseReadySettled) {
          rejectSseReady(err);
          return;
        }
        if (!stopped && !sseAbort.signal.aborted) {
          stderr.write(`[stdio-proxy] SSE reconnect: ${err instanceof Error ? err.message : String(err)}\n`);
          await delayWithAbort(backoffMs, sseAbort.signal);
        }
      }
    }
  };
  const sseTask = pumpSse();

  // Wait until SSE subscription is live so early stdin messages (e.g. initialize) never miss replies
  await sseReady;

  // Pump input -> POST /rpc
  rl = readline.createInterface({ input, crlfDelay: Infinity });
  const onSignal = () => {
    stopped = true;
    sseAbort.abort();
    rl?.close();
  };
  if (registerSignalHandlers) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }

  try {
    for await (const line of rl) {
      if (stopped) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      const reqId = extractJsonRpcRequestId(trimmed);
      if (reqId !== null) {
        recordInFlight(reqId);
      }
      try {
        const res = await fetch(`${cleanUrl}/api/providers/${encodeURIComponent(providerId)}/rpc`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: trimmed,
        });
        if (!res.ok) {
          const hadInFlight = reqId !== null ? inFlightRequests.delete(String(reqId)) : false;
          const txt = await res.text();
          stderr.write(`[stdio-proxy] RPC error HTTP ${res.status}: ${txt}\n`);
          const errMsg = (() => {
            try {
              const parsed = JSON.parse(txt);
              return typeof parsed?.error === 'string' ? parsed.error : txt;
            } catch {
              return txt;
            }
          })();
          if (reqId !== null && hadInFlight) {
            writeSyntheticRpcErrorById(reqId, `HTTP ${res.status}: ${errMsg || res.statusText}`);
          }
        }
      } catch (err) {
        const hadInFlight = reqId !== null ? inFlightRequests.delete(String(reqId)) : false;
        const msg = err instanceof Error ? err.message : String(err);
        stderr.write(`[stdio-proxy] RPC fetch error: ${msg}\n`);
        if (reqId !== null && hadInFlight) {
          writeSyntheticRpcErrorById(reqId, `RPC network error: ${msg}`);
        }
      }
    }
  } finally {
    stopped = true;
    inFlightRequests.clear();
    sseAbort.abort();
    if (registerSignalHandlers) {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    rl.close();
    await sseTask.catch(() => {});
  }
}
