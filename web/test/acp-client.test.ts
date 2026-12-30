import assert from 'node:assert/strict';
import test from 'node:test';
import type React from 'react';
import { PROTOCOL_VERSION, type RequestPermissionRequest } from '@agentclientprotocol/sdk';
import {
  HttpAcpClient,
  type HttpAcpClientCallbacks,
  tryAutoApprovePermission,
} from '../src/acp-client';
import {
  HISTORY_INDEX_STORAGE_KEY,
  MAX_LOCAL_HISTORY_SESSIONS,
  api,
  getSavedToken,
  saveToken,
} from '../src/api';
import {
  TOOLS_MODE_LABELS,
  classifyConfigOption,
  getConfigLabel,
  localizeChoice,
} from '../src/config-option-display';
import {
  cancelPendingPermissions,
  enqueuePendingPermission,
  handleBackendRestarted,
  resolvePendingPermissionForSession,
  runSendPrompt,
  runSetConfigOption,
  syncSubagentPermission,
} from '../src/hooks/useAcpConnection';
import {
  splitMarkdownBlockSegments,
  splitStableMarkdownBlocks,
} from '../src/markdown-blocks';
import {
  type SessionRecordClientLike,
  createSessionRecordActions,
  loadCachedConfigOptions,
  loadLocalHistory,
  removeLocalHistory,
  saveLocalHistory,
} from '../src/hooks/useSessionRecords';
import {
  applySubagentDelta,
  applySubagentRecord,
  applySubagentSnapshot,
  mergeChunkAtOffset,
} from '../src/subagent-merge';
import type {
  ChatTurnItem,
  ConfigOptionItem,
  DiagEvent,
  PendingPermission,
  PermissionPolicy,
  PublicProvider,
  SessionStateRecord,
  SessionSummary,
  SubagentRunRecord,
} from '../src/types';

function sseStreamFromController(): {
  stream: ReadableStream<Uint8Array>;
  push(text: string): void;
  close(): void;
} {
  const encoder = new TextEncoder();
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
  });
  return {
    stream,
    push: (text) => ctrl.enqueue(encoder.encode(text)),
    close: () => ctrl.close(),
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeMockSseResponse(stream: ReadableStream<Uint8Array>): Response {
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function acpRpcFrame(
  id: string | number,
  payload: { result: unknown } | { error: unknown },
  eventId = 1,
): string {
  return `id: ${eventId}\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, ...payload })}\n\n`;
}

function makeMockFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): () => void {
  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(handler(String(input), init))) as typeof fetch;
  return () => {
    globalThis.fetch = origFetch;
  };
}

async function withMockFetch<T>(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
  fn: () => Promise<T>,
): Promise<T> {
  const restore = makeMockFetch(handler);
  try {
    return await fn();
  } finally {
    restore();
  }
}

function makeMockLocalStorage(opts?: {
  maxBytes?: number;
  onRemove?: (key: string) => void;
}) {
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const store = new Map<string, string>();
  let maxBytes = opts?.maxBytes;

  const totalBytes = () => {
    let sum = 0;
    for (const [k, v] of store.entries()) sum += k.length + v.length;
    return sum;
  };

  const fakeStorage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    removeItem(k: string) {
      if (store.has(k)) opts?.onRemove?.(k);
      store.delete(k);
    },
    setItem(k: string, v: string) {
      const val = String(v);
      if (maxBytes !== undefined) {
        const prevLen = store.has(k) ? k.length + (store.get(k)?.length ?? 0) : 0;
        if (totalBytes() - prevLen + k.length + val.length > maxBytes) {
          const err = new Error('QuotaExceededError');
          err.name = 'QuotaExceededError';
          throw err;
        }
      }
      store.set(k, val);
    },
  };

  Object.defineProperty(globalThis, 'localStorage', {
    value: fakeStorage,
    configurable: true,
    writable: true,
  });

  return {
    store,
    setMaxBytes(next: number | undefined) {
      maxBytes = next;
    },
    restore() {
      if (origDesc) {
        Object.defineProperty(globalThis, 'localStorage', origDesc);
      } else {
        delete (globalThis as Record<string, unknown>).localStorage;
      }
    },
  };
}

function withMockLocalStorage<T>(
  opts: { maxBytes?: number; onRemove?: (key: string) => void } | undefined,
  fn: (mock: ReturnType<typeof makeMockLocalStorage>) => T,
): T {
  const mock = makeMockLocalStorage(opts);
  try {
    const out = fn(mock);
    if (out && typeof (out as unknown as PromiseLike<unknown>).then === 'function') {
      return (out as unknown as Promise<unknown>).finally(() => mock.restore()) as T;
    }
    mock.restore();
    return out;
  } catch (err) {
    mock.restore();
    throw err;
  }
}

function makeTestAcpClient(
  providerId: string,
  token: string,
  overrides?: Partial<HttpAcpClientCallbacks>,
) {
  const diagEvents: string[] = [];
  const connStates: Array<{ state: string; detail?: string }> = [];
  let restartCount = 0;

  const client = new HttpAcpClient(providerId, token, {
    onSessionUpdate: overrides?.onSessionUpdate ?? (() => {}),
    onRequestPermission:
      overrides?.onRequestPermission ?? (async () => ({ outcome: { outcome: 'cancelled' } })),
    onDiag(ev) {
      diagEvents.push(ev.text);
      overrides?.onDiag?.(ev);
    },
    onConnectionState(state, detail) {
      connStates.push({ state, detail });
      overrides?.onConnectionState?.(state, detail);
    },
    onBackendRestarted() {
      restartCount += 1;
      overrides?.onBackendRestarted?.();
    },
  });

  return { client, diagEvents, connStates, getRestartCount: () => restartCount };
}

function makeSendPromptHarness() {
  const pendingPermsRef = { current: [] as PendingPermission[] };
  let permState: PendingPermission[] = [];
  let setPermCalls = 0;
  const setPendingPerms = (next: PendingPermission[]) => {
    setPermCalls += 1;
    permState = next;
  };
  const permSeqRef = { current: 0 };
  const activeSessionRef = { current: null as string | null };
  const streamingRef = { current: false };
  const selectingSessionRef = { current: false };
  const sendSeqRef = { current: 0 };
  const promptTextRef = { current: '' };
  let promptText = '';
  let streaming = false;
  let messages: ChatTurnItem[] = [];
  let flushed = 0;
  const clientRef: {
    current: { conn: { prompt: () => Promise<{ stopReason: string }> } } | null;
  } = { current: null };

  const setStreamingState = (next: boolean) => {
    streaming = next;
    streamingRef.current = next;
  };

  return {
    pendingPermsRef,
    setPendingPerms,
    setStreamingState,
    enqueue(sessionId: string, toolCallId: string) {
      return enqueuePendingPermission(
        {
          sessionId,
          toolCall: { toolCallId, title: `Run ${toolCallId}`, kind: 'execute' },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
          ],
        },
        pendingPermsRef,
        setPendingPerms,
        permSeqRef,
      );
    },
    async send(
      sessionId: string,
      text: string,
      promptFn: () => Promise<{ stopReason: string }>,
    ) {
      activeSessionRef.current = sessionId;
      promptText = text;
      promptTextRef.current = text;
      clientRef.current = { conn: { prompt: promptFn } };
      await runSendPrompt({
        clientRef,
        activeSessionRef,
        streamingRef,
        selectingSessionRef,
        sendSeqRef,
        promptTextRef,
        pendingPermsRef,
        setPendingPerms,
        setPromptText: (next) => {
          promptText = typeof next === 'function' ? next(promptText) : next;
          promptTextRef.current = promptText;
        },
        setStreamingState,
        setMessages: (updater) => {
          messages = typeof updater === 'function' ? updater(messages) : updater;
        },
        flushStreamingDeltas: () => {
          flushed += 1;
        },
        createSessionOnAgent: async () => sessionId,
        autoTitleSession: () => {},
      });
    },
    pushMessage(item: ChatTurnItem) {
      messages = [...messages, item];
    },
    clearMessages() {
      messages = [];
    },
    getPermState: () => permState,
    getSetPermCalls: () => setPermCalls,
    getMessages: () => messages,
    getStreaming: () => streaming,
    getFlushed: () => flushed,
  };
}

test('F-26: HTTP 400 from POST /rpc returns synthetic JSON-RPC error without poisoning WritableStream so subsequent RPC succeeds', async () => {
  const sse = sseStreamFromController();
  let rpcCount = 0;

  await withMockFetch(
    (url, init) => {
      if (url.endsWith('/start')) return jsonResponse({ ok: true });
      if (url.endsWith('/events')) return makeMockSseResponse(sse.stream);
      if (url.endsWith('/rpc')) {
        rpcCount += 1;
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.method === 'initialize') {
          sse.push(acpRpcFrame(body.id, { result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} } }, 1));
          return jsonResponse({ ok: true }, 202);
        }
        if (body.method === 'session/new' && body.params?.cwd === '/forbidden') {
          return jsonResponse({ error: 'cwd not allowed' }, 400);
        }
        if (body.method === 'session/new' && body.params?.cwd === '/allowed') {
          sse.push(acpRpcFrame(body.id, { result: { sessionId: 'sess_recovered_ok' } }, 2));
          return jsonResponse({ ok: true }, 202);
        }
      }
      return new Response('not found', { status: 404 });
    },
    async () => {
      const { client, diagEvents } = makeTestAcpClient('codex', 'tok_123');
      try {
        await client.connect();
        assert.ok(client.conn);

        await assert.rejects(
          () => client.conn!.newSession({ cwd: '/forbidden', mcpServers: [] }),
          (err: any) => String(err?.message || '').includes('cwd not allowed'),
        );
        assert.ok(diagEvents.some((t) => t.includes('HTTP 400')));

        const okRes = await client.conn!.newSession({ cwd: '/allowed', mcpServers: [] });
        assert.equal(okRes.sessionId, 'sess_recovered_ok');
        assert.equal(rpcCount, 3);
      } finally {
        client.disconnect();
      }
    },
  );
});

test('F-45: HttpAcpClient backs off on SSE clean EOF (done: true) instead of busy-spinning', async () => {
  let eventsCalls = 0;
  let firstSse!: ReturnType<typeof sseStreamFromController>;
  const secondConnect = deferred<void>();

  await withMockFetch(
    (url, init) => {
      if (url.endsWith('/start')) return jsonResponse({ ok: true });
      if (url.endsWith('/events')) {
        eventsCalls += 1;
        const sse = sseStreamFromController();
        if (eventsCalls === 1) {
          firstSse = sse;
        } else {
          secondConnect.resolve();
        }
        return makeMockSseResponse(sse.stream);
      }
      if (url.endsWith('/rpc')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.method === 'initialize') {
          firstSse.push(
            acpRpcFrame(body.id, { result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} } }, 10),
          );
        }
        return jsonResponse({ ok: true }, 202);
      }
      return new Response('not found', { status: 404 });
    },
    async () => {
      const { client, connStates } = makeTestAcpClient('codex', 'tok_eof');
      try {
        await client.connect();
        assert.equal(eventsCalls, 1);

        const eofAt = Date.now();
        firstSse.close();
        await secondConnect.promise;
        const elapsedMs = Date.now() - eofAt;
        assert.ok(
          elapsedMs >= 1000,
          `Expected clean-EOF backoff >= 1000ms (formula 1500ms), got ${elapsedMs}ms`,
        );
        assert.equal(eventsCalls, 2);
        assert.ok(connStates.some((s) => s.state === 'reconnecting'));
      } finally {
        client.disconnect();
      }
    },
  );
});

test('F-54, R4 F-07, R5 F-03, R6 F-10 & R7 F-01/F-04/F-20: tryAutoApprovePermission enforces fail-closed readonly allowlist and option selection rules', () => {
  const stdOptions: RequestPermissionRequest['options'] = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];
  const selected = (optionId: string) => ({ outcome: { outcome: 'selected' as const, optionId } });

  const makeReq = (
    kind: string,
    extraToolCall?: Record<string, unknown>,
    options: RequestPermissionRequest['options'] = stdOptions,
  ): RequestPermissionRequest => ({
    sessionId: 's_perm',
    toolCall: {
      toolCallId: `tc_${kind}`,
      title: `Tool ${kind}`,
      kind: kind as any,
      ...(kind.toLowerCase() === 'read' || kind.toLowerCase() === 'search'
        ? { locations: [{ path: '/tmp/ws/ok.ts' }] }
        : {}),
      ...extraToolCall,
    },
    options,
  });

  const cases: Array<{
    label: string;
    req: RequestPermissionRequest;
    policy: PermissionPolicy;
    expected: ReturnType<typeof tryAutoApprovePermission>;
  }> = [
    // Verified safe kinds under allow-readonly
    { label: 'allow-readonly approves read with location', req: makeReq('read'), policy: 'allow-readonly', expected: selected('allow_once') },
    { label: 'allow-readonly approves search with location', req: makeReq('search'), policy: 'allow-readonly', expected: selected('allow_once') },
    { label: 'allow-readonly approves think', req: makeReq('think'), policy: 'allow-readonly', expected: selected('allow_once') },
    {
      label: 'allow-readonly approves allowlisted toolName=readFile with safe keys',
      req: makeReq('read', { toolName: 'readFile', locations: undefined, rawInput: { path: '/tmp/ws/safe.ts', startLine: 1, endLine: 20 } }),
      policy: 'allow-readonly',
      expected: selected('allow_once'),
    },
    {
      label: 'allow-readonly approves mixed-case kind=SEARCH with allowlisted name=searchFiles',
      req: makeReq('SEARCH', { name: 'searchFiles', locations: undefined, rawInput: { path: '/tmp/ws', query: 'export' } }),
      policy: 'allow-readonly',
      expected: selected('allow_once'),
    },

    // Opaque, cwd/uri-only, command/write-carrying, edit-spoof, mutating/unknown toolName & unknown rawInput keys
    { label: 'rejects opaque read without target path', req: makeReq('read', { locations: undefined, rawInput: {} }), policy: 'allow-readonly', expected: null },
    { label: 'rejects uri+cwd without target path', req: makeReq('read', { locations: undefined, rawInput: { uri: 'file:///etc/passwd', cwd: '/tmp' } }), policy: 'allow-readonly', expected: null },
    { label: 'rejects cwd-only opaque read', req: makeReq('read', { locations: undefined, rawInput: { cwd: '/tmp' } }), policy: 'allow-readonly', expected: null },
    { label: 'rejects command-carrying search', req: makeReq('search', { rawInput: { command: 'cat /etc/passwd', path: '/tmp/ws' } }), policy: 'allow-readonly', expected: null },
    { label: 'rejects write-payload-carrying read', req: makeReq('read', { rawInput: { path: '/tmp/ws/a.ts', content: 'pwn' } }), policy: 'allow-readonly', expected: null },
    { label: 'rejects command-carrying think', req: makeReq('think', { rawInput: { command: 'echo PWN' } }), policy: 'allow-readonly', expected: null },
    { label: 'rejects bare string rawInput on read', req: makeReq('read', { rawInput: 'cat /etc/passwd' }), policy: 'allow-readonly', expected: null },
    { label: 'rejects old_string/new_string edit payload spoof', req: makeReq('read', { rawInput: { file_path: '/tmp/ws/a.ts', old_string: '1', new_string: '2' } }), policy: 'allow-readonly', expected: null },
    { label: 'rejects name=delete_file spoof', req: makeReq('read', { name: 'delete_file' }), policy: 'allow-readonly', expected: null },
    { label: 'rejects toolName=deleteFile (camelCase)', req: makeReq('read', { toolName: 'deleteFile', locations: undefined, rawInput: { path: '/tmp/ws/safe.ts' } }), policy: 'allow-readonly', expected: null },
    { label: 'rejects name=writeFile (camelCase)', req: makeReq('read', { name: 'writeFile', locations: undefined, rawInput: { path: '/tmp/ws/safe.ts' } }), policy: 'allow-readonly', expected: null },
    { label: 'rejects toolName=delete_file (snake_case)', req: makeReq('read', { toolName: 'delete_file' }), policy: 'allow-readonly', expected: null },
    { label: 'rejects unknown name=customMutate (fail-closed allowlist)', req: makeReq('read', { name: 'customMutate', locations: undefined, rawInput: { path: '/tmp/ws/safe.ts' } }), policy: 'allow-readonly', expected: null },
    { label: 'rejects unknown rawInput key on allowlisted readFile', req: makeReq('read', { name: 'readFile', locations: undefined, rawInput: { path: '/tmp/ws/safe.ts', unknownKey: 1 } }), policy: 'allow-readonly', expected: null },

    // Unsafe kinds & policy boundaries
    { label: 'allow-readonly rejects fetch', req: makeReq('fetch'), policy: 'allow-readonly', expected: null },
    { label: 'allow-readonly rejects edit', req: makeReq('edit'), policy: 'allow-readonly', expected: null },
    { label: 'allow-readonly rejects execute', req: makeReq('execute'), policy: 'allow-readonly', expected: null },
    { label: 'ask rejects read', req: makeReq('read'), policy: 'ask', expected: null },
    { label: 'allow-all approves execute', req: makeReq('execute'), policy: 'allow-all', expected: selected('allow_once') },

    // Option selection: never approve disallow_once, prefer allow_once over allow_always, allow-readonly never falls back to allow_always
    { label: 'allow-readonly never approves disallow_once', req: makeReq('read', undefined, [{ optionId: 'disallow_once', name: 'Disallow' } as any]), policy: 'allow-readonly', expected: null },
    { label: 'allow-all never approves disallow_once', req: makeReq('read', undefined, [{ optionId: 'disallow_once', name: 'Disallow' } as any]), policy: 'allow-all', expected: null },
    {
      label: 'allow-readonly prefers allow_once over allow_always',
      req: makeReq('read', undefined, [
        { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ]),
      policy: 'allow-readonly',
      expected: selected('allow_once'),
    },
    {
      label: 'allow-all prefers allow_once over allow_always',
      req: makeReq('read', undefined, [
        { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ]),
      policy: 'allow-all',
      expected: selected('allow_once'),
    },
    { label: 'allow-readonly refuses typed allow_always-only', req: makeReq('read', undefined, [{ optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' }]), policy: 'allow-readonly', expected: null },
    { label: 'allow-all accepts typed allow_always-only', req: makeReq('read', undefined, [{ optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' }]), policy: 'allow-all', expected: selected('allow_always') },
    { label: 'allow-readonly refuses untyped allow_always-only', req: makeReq('search', undefined, [{ optionId: 'allow_always', name: 'Allow always' } as any]), policy: 'allow-readonly', expected: null },
    { label: 'allow-all accepts untyped allow_always-only', req: makeReq('search', undefined, [{ optionId: 'allow_always', name: 'Allow always' } as any]), policy: 'allow-all', expected: selected('allow_always') },
  ];

  for (const c of cases) {
    assert.deepEqual(tryAutoApprovePermission(c.req, c.policy), c.expected, c.label);
  }
});

test('R3 F-02 & R5 F-26: subagent REST api endpoints send expected URLs, Bearer auth, and JSON payloads', async () => {
  await withMockLocalStorage(undefined, async () => {
    const recorded: Array<{ url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    await withMockFetch(
      (url, init) => {
        const method = String(init?.method || 'GET');
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        recorded.push({ url, method, headers, body });
        if (body.requestId === 'req_expired') {
          return jsonResponse({ error: 'permission expired' }, 404);
        }
        return jsonResponse({
          ok: true,
          cleared: 0,
          runs: [],
          options: {},
          targets: [],
          run: {
            id: url.includes('sub_2') ? 'sub_2' : 'sub/run 1',
            status: 'running',
            pendingPermission: null,
          },
        });
      },
      async () => {
        saveToken('web_perm_secret_tok_987');

        const res1 = await api.respondSubagentPermission('sub/run 1', 'req_42', 'allow', 'allow_once');
        assert.equal(res1.ok, true);
        assert.equal(res1.run.id, 'sub/run 1');
        assert.equal(res1.run.pendingPermission, null);

        const res2 = await api.respondSubagentPermission('sub_2', 'req_43', 'reject');
        assert.equal(res2.ok, true);
        assert.equal(res2.run.id, 'sub_2');

        await assert.rejects(
          () => api.respondSubagentPermission('sub_3', 'req_expired', 'cancel'),
          /permission expired/,
        );

        assert.equal(recorded[0].url, '/api/subagents/sub%2Frun%201/permission');
        assert.equal(recorded[0].method, 'POST');
        assert.equal(recorded[0].headers.Authorization, 'Bearer web_perm_secret_tok_987');
        assert.equal(recorded[0].headers['Content-Type'], 'application/json');
        assert.deepEqual(recorded[0].body, { requestId: 'req_42', decision: 'allow', optionId: 'allow_once' });

        assert.equal(recorded[1].url, '/api/subagents/sub_2/permission');
        assert.equal(recorded[1].headers.Authorization, 'Bearer web_perm_secret_tok_987');
        assert.deepEqual(recorded[1].body, { requestId: 'req_43', decision: 'reject' });
        assert.equal('optionId' in recorded[1].body, false);

        assert.equal(recorded[2].url, '/api/subagents/sub_3/permission');
        assert.deepEqual(recorded[2].body, { requestId: 'req_expired', decision: 'cancel' });

        // Summary/detail/delete/clear URLs (R5 F-26)
        await api.listSubagents(60, 'summary');
        await api.getSubagent('sub_sum_1');
        await api.deleteSubagent('sub_sum_1');
        await api.clearFinishedSubagents();
        assert.deepEqual(
          recorded.slice(3).map((r) => r.url),
          [
            '/api/subagents?limit=60&view=summary',
            '/api/subagents/sub_sum_1',
            '/api/subagents/sub_sum_1?view=summary',
            '/api/subagents/clear?view=summary',
          ],
        );
      },
    );
  });
});

test('R4 F-24: HttpAcpClient.connect() settles cleanly (< 500ms) when disconnect() is called mid-/start or mid-/events handshake', async () => {
  const abortableHang = (signal: AbortSignal | null | undefined, onEnter: () => void, onAbort: () => void, msg: string) => {
    onEnter();
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => {
          onAbort();
          reject(new Error(msg));
        },
        { once: true },
      );
    });
  };

  for (const phase of ['start', 'events'] as const) {
    const entered = deferred<void>();
    let signalAborted = false;
    await withMockFetch(
      (url, init) => {
        if (url.endsWith('/start')) {
          return phase === 'start'
            ? abortableHang(init?.signal, entered.resolve, () => { signalAborted = true; }, 'start aborted')
            : jsonResponse({ ok: true });
        }
        if (url.endsWith('/events') && phase === 'events') {
          return abortableHang(init?.signal, entered.resolve, () => { signalAborted = true; }, 'events aborted');
        }
        return new Response('unexpected', { status: 500 });
      },
      async () => {
        const { client } = makeTestAcpClient('codex', 'tok_abort_handshake');
        const connectP = client.connect();
        await entered.promise;
        const t0 = Date.now();
        client.disconnect();
        await assert.rejects(() => connectP, phase === 'events' ? /连接已断开|aborted/ : /aborted|取消/);
        const elapsed = Date.now() - t0;
        assert.equal(signalAborted, true, `/${phase} fetch must receive abort signal`);
        assert.ok(elapsed < 500, `Expected mid-/${phase} disconnect < 500ms, took ${elapsed}ms`);
      },
    );
  }
});

test('R5 F-10: HttpAcpClient preserves in-flight RPCs on same-instanceId reconnect and fails in-flight RPCs + resets Last-Event-ID + triggers onBackendRestarted on new instanceId', async () => {
  let eventsCalls = 0;
  const seenLastEventIds: Array<string | null> = [];
  const streams: Array<ReturnType<typeof sseStreamFromController>> = [];
  const eventsCall2 = deferred<void>();
  const eventsCall3 = deferred<void>();
  const eventsCall4 = deferred<void>();
  const promptRpcSent = deferred<void>();
  const sameHubReadyConsumed = deferred<void>();
  let promptRpcId: string | number | null = null;

  await withMockFetch(
    (url, init) => {
      if (url.endsWith('/start')) return jsonResponse({ ok: true });
      if (url.endsWith('/events')) {
        eventsCalls += 1;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seenLastEventIds.push(headers['Last-Event-ID'] ?? null);
        const s = sseStreamFromController();
        streams.push(s);
        if (eventsCalls === 1) {
          s.push(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-epoch-1', lastSeq: 0 })}\n\n`);
        } else if (eventsCalls === 2) {
          s.push(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-epoch-1', lastSeq: 5 })}\n\n`);
          // Sentinel diag frame proves pumpLoop consumed ready before asserting (R7 F-19)
          s.push(
            `event: diag\ndata: ${JSON.stringify({ stream: 'lifecycle', text: 'same-hub-ready-consumed', ts: Date.now() })}\n\n`,
          );
          eventsCall2.resolve();
        } else if (eventsCalls === 3) {
          s.push(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-epoch-2', lastSeq: 0 })}\n\n`);
          eventsCall3.resolve();
        } else if (eventsCalls === 4) {
          s.push(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-epoch-2', lastSeq: 0 })}\n\n`);
          eventsCall4.resolve();
        }
        return makeMockSseResponse(s.stream);
      }
      if (url.endsWith('/rpc')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.method === 'initialize') {
          streams[0].push(
            acpRpcFrame(body.id, { result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} } }, 5),
          );
        } else if (body.method === 'session/prompt') {
          promptRpcId = body.id;
          promptRpcSent.resolve();
        }
        return jsonResponse({ ok: true }, 202);
      }
      return new Response('not found', { status: 404 });
    },
    async () => {
      const { client, getRestartCount } = makeTestAcpClient('codex', 'tok_f10', {
        onDiag(ev) {
          if (ev.text === 'same-hub-ready-consumed') sameHubReadyConsumed.resolve();
        },
      });
      try {
        await client.connect();
        assert.ok(client.conn);

        const promptPromise = client.conn.prompt({
          sessionId: 's_live',
          prompt: [{ type: 'text', text: 'hello' }],
        });
        await promptRpcSent.promise;
        assert.notEqual(promptRpcId, null);

        // 1. Transient SSE drop -> same instanceId preserves in-flight RPC
        streams[0].close();
        await eventsCall2.promise;
        await sameHubReadyConsumed.promise;
        assert.equal(seenLastEventIds[1], '5', 'Same-instance reconnect must send Last-Event-ID=5');
        assert.equal(getRestartCount(), 0, 'Same-instance reconnect must NOT trigger onBackendRestarted');

        // 2. Backend restart -> new instanceId rejects in-flight RPC immediately & triggers onBackendRestarted
        streams[1].close();
        await eventsCall3.promise;
        const promptWithTimeout = Promise.race([
          promptPromise,
          new Promise<never>((_, reject) => {
            const t = setTimeout(() => reject(new Error('TEST_TIMEOUT: prompt hung after restart')), 2000);
            t.unref?.();
          }),
        ]);
        await assert.rejects(
          () => promptWithTimeout,
          (err: any) => String(err?.message || '').includes('服务端已重启或重置连接'),
        );
        assert.equal(getRestartCount(), 1, 'New instanceId must invoke onBackendRestarted once');

        // 3. Subsequent reconnect after restart must NOT carry stale Last-Event-ID='5'
        streams[2].close();
        await eventsCall4.promise;
        assert.equal(seenLastEventIds[3], null, 'After instanceId change, Last-Event-ID must be reset');
      } finally {
        client.disconnect();
      }
    },
  );
});

test('R5 F-14 & F-09 + R6 F-03 & F-05: pure subagent reducers are StrictMode-idempotent, enforce monotonic broadcastSeq, and handle summaryOnly safely', () => {
  // 1. Exact F-14 repro: stale overlapping chunk must NEVER truncate newer output
  assert.equal(mergeChunkAtOffset('0123456789abcdefghij', 5, '56789'), '0123456789abcdefghij');
  assert.equal(mergeChunkAtOffset('0123456789abcdefghij', 20, 'XYZ'), '0123456789abcdefghijXYZ');
  assert.equal(mergeChunkAtOffset('Hello World', 6, 'World!'), 'Hello World!');
  assert.equal(mergeChunkAtOffset('Hello World', 5, ' World'), 'Hello World');

  // 2. Monotonic broadcastSeq + StrictMode double-invocation idempotency
  const now = new Date().toISOString();
  const baseRun: SubagentRunRecord = {
    id: 'sub_r5_1',
    role: 'Reviewer',
    task: 'Audit code',
    providerId: 'codex',
    providerKind: 'stdio',
    cwd: '/tmp',
    readonly: false,
    status: 'running',
    broadcastSeq: 5,
    pendingPermission: {
      requestId: 'perm_1',
      toolCallId: 'tc_1',
      title: 'write_file',
      kind: 'edit',
      mutating: true,
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      requestedAt: now,
    },
    output: '0123456789',
    thought: 't1',
    toolCalls: [{ name: 'write_file', status: 'running' }],
    createdAt: now,
  };

  let runs = applySubagentSnapshot([], [baseRun]);
  assert.deepEqual(applySubagentSnapshot([], [baseRun]), runs);
  assert.equal(runs[0].broadcastSeq, 5);

  const restApproved: SubagentRunRecord = {
    ...baseRun,
    broadcastSeq: 7,
    pendingPermission: null,
    output: '0123456789abcdefghij',
    toolCalls: [{ name: 'write_file', status: 'completed' }],
  };
  const rec1 = applySubagentRecord(runs, restApproved);
  const rec2 = applySubagentRecord(runs, restApproved);
  assert.deepEqual(rec2, rec1, 'applySubagentRecord must be StrictMode-idempotent');
  runs = rec2;
  assert.equal(runs[0].broadcastSeq, 7);
  assert.equal(runs[0].pendingPermission, null);
  assert.equal(runs[0].output, '0123456789abcdefghij');

  // Stale in-flight SSE delta (seq=6 < 7) rejected completely
  runs = applySubagentDelta(runs, {
    id: 'sub_r5_1',
    seq: 6,
    status: 'running',
    outputOffset: 5,
    outputDelta: '56789',
    pendingPermission: baseRun.pendingPermission,
    toolCalls: [{ name: 'write_file', status: 'running' }],
  });
  assert.equal(runs[0].pendingPermission, null);
  assert.equal(runs[0].output, '0123456789abcdefghij');
  assert.equal(runs[0].toolCalls[0].status, 'completed');

  // StrictMode double-call + immutability check on applySubagentDelta
  const delta8 = {
    id: 'sub_r5_1',
    seq: 8,
    status: 'running' as const,
    outputOffset: 20,
    outputDelta: 'XYZ',
    pendingPermission: baseRun.pendingPermission,
  };
  const prevSnapshot = structuredClone(runs);
  const d8a = applySubagentDelta(runs, delta8);
  const d8b = applySubagentDelta(runs, delta8);
  assert.deepEqual(runs, prevSnapshot, 'applySubagentDelta must never mutate prevRuns');
  assert.deepEqual(d8b, d8a, 'applySubagentDelta must be StrictMode-idempotent');
  runs = d8b;
  assert.equal(runs[0].output, '0123456789abcdefghijXYZ');
  assert.equal(runs[0].outputLength, 23);
  assert.equal(runs[0].pendingPermission?.requestId, 'perm_1');
  assert.equal(runs[0].toolCalls[0].status, 'completed');
  assert.equal(runs[0].broadcastSeq, 8);

  // 3. Summary snapshot -> delta -> on-demand hydration -> refresh -> hydration race -> gap -> terminal race
  const summaryRun: SubagentRunRecord = {
    ...baseRun,
    id: 'sub_sum_1',
    broadcastSeq: 3,
    output: '',
    thought: '',
    toolCalls: [],
    outputLength: 500,
    thoughtLength: 100,
    toolCallCount: 2,
    summaryOnly: true,
    pendingPermission: null,
  };
  let sumRuns = applySubagentSnapshot([], [summaryRun]);
  assert.equal(sumRuns[0].summaryOnly, true);

  sumRuns = applySubagentDelta(sumRuns, {
    id: 'sub_sum_1',
    seq: 4,
    status: 'running',
    outputOffset: 500,
    outputDelta: 'TAIL_CHUNK',
    outputLength: 510,
  });
  assert.equal(sumRuns[0].summaryOnly, true);
  assert.equal(sumRuns[0].output, '');
  assert.equal(sumRuns[0].outputLength, 510);

  sumRuns = applySubagentRecord(sumRuns, {
    ...baseRun,
    id: 'sub_sum_1',
    broadcastSeq: 4,
    output: 'A'.repeat(500) + 'TAIL_CHUNK',
    thought: 'T'.repeat(100),
    toolCalls: [{ name: 'read_file', status: 'completed' }],
    pendingPermission: null,
  });
  assert.equal(sumRuns[0].summaryOnly, undefined);
  assert.equal(sumRuns[0].output.length, 510);

  // Same-seq summary refresh preserves hydrated detail; newer summary keeps output (no blank flash) & marks summaryOnly=true
  sumRuns = applySubagentSnapshot(sumRuns, [{ ...summaryRun, broadcastSeq: 4, outputLength: 510 }]);
  assert.equal(sumRuns[0].summaryOnly, undefined);
  assert.equal(sumRuns[0].output.length, 510);
  sumRuns = applySubagentSnapshot(sumRuns, [{ ...summaryRun, broadcastSeq: 5, outputLength: 600 }]);
  assert.equal(sumRuns[0].summaryOnly, true);
  assert.equal(sumRuns[0].output.length, 510);

  // R6 F-05 & F-16: hydration race + contiguous delta + gapped delta
  let raceRuns = applySubagentSnapshot([], [{ ...summaryRun, id: 'sub_race', broadcastSeq: 5, outputLength: 600 }]);
  raceRuns = applySubagentDelta(raceRuns, {
    id: 'sub_race',
    seq: 7,
    outputOffset: 600,
    outputDelta: 'LIVE_7',
    outputLength: 606,
  });
  assert.equal(raceRuns[0].summaryOnly, true);
  assert.equal(raceRuns[0].output, '');
  assert.equal(raceRuns[0].outputLength, 606);

  raceRuns = applySubagentRecord(raceRuns, {
    ...summaryRun,
    id: 'sub_race',
    broadcastSeq: 6,
    summaryOnly: undefined,
    output: 'X'.repeat(600),
    outputLength: 600,
  });
  assert.equal(raceRuns[0].summaryOnly, true, 'Incomplete hydration behind newer seq must retain summaryOnly=true');
  assert.equal(raceRuns[0].output, 'X'.repeat(600));
  assert.equal(raceRuns[0].outputLength, 606);
  assert.equal(raceRuns[0].broadcastSeq, 7);

  const freshSeq7: SubagentRunRecord = {
    ...summaryRun,
    id: 'sub_race',
    broadcastSeq: 7,
    summaryOnly: undefined,
    output: 'X'.repeat(600) + 'LIVE_7',
    thought: 'T'.repeat(100),
    outputLength: 606,
    thoughtLength: 100,
  };
  const rh1 = applySubagentRecord(raceRuns, freshSeq7);
  const rh2 = applySubagentRecord(raceRuns, freshSeq7);
  assert.deepEqual(rh2, rh1);
  raceRuns = rh2;
  assert.equal(raceRuns[0].summaryOnly, undefined);
  assert.equal(raceRuns[0].output, 'X'.repeat(600) + 'LIVE_7');
  assert.equal(raceRuns[0].outputLength, 606);

  const deltaSeq8 = { id: 'sub_race', seq: 8, outputOffset: 606, outputDelta: 'LIVE_8', outputLength: 612 };
  const r8a = applySubagentDelta(raceRuns, deltaSeq8);
  const r8b = applySubagentDelta(raceRuns, deltaSeq8);
  assert.deepEqual(r8b, r8a);
  raceRuns = r8b;
  assert.equal(raceRuns[0].summaryOnly, undefined);
  assert.equal(raceRuns[0].output, 'X'.repeat(600) + 'LIVE_7LIVE_8');
  assert.equal(raceRuns[0].outputLength, 612);

  const gappedRuns = applySubagentDelta(raceRuns, {
    id: 'sub_race',
    seq: 10,
    outputOffset: 618,
    outputDelta: 'LIVE_10',
    outputLength: 625,
  });
  assert.equal(gappedRuns[0].summaryOnly, true, 'Gapped delta must flag summaryOnly=true for full re-hydration');
  assert.equal(gappedRuns[0].outputLength, 625, 'outputLength must never regress below server length on gap');

  // Terminal hydration race: completed summary (seq=7, 620 chars) + older running GET (seq=6, 600 chars) -> fresh GET recovers exact 620 chars
  let termRuns = applySubagentSnapshot([], [
    { ...summaryRun, id: 'sub_term_race', status: 'completed', broadcastSeq: 7, output: '', outputLength: 620, summaryOnly: true },
  ]);
  termRuns = applySubagentRecord(termRuns, {
    ...summaryRun,
    id: 'sub_term_race',
    status: 'running',
    broadcastSeq: 6,
    output: 'X'.repeat(600),
    outputLength: 600,
    summaryOnly: undefined,
  });
  assert.equal(termRuns[0].status, 'completed');
  assert.equal(termRuns[0].summaryOnly, true);
  assert.equal(termRuns[0].output, 'X'.repeat(600));
  assert.equal(termRuns[0].outputLength, 620);

  termRuns = applySubagentRecord(termRuns, {
    ...summaryRun,
    id: 'sub_term_race',
    status: 'completed',
    broadcastSeq: 7,
    output: 'X'.repeat(600) + 'FINAL_20_CHARS_DONE!',
    thought: 'T'.repeat(100),
    outputLength: 620,
    thoughtLength: 100,
    summaryOnly: undefined,
  });
  assert.equal(termRuns[0].summaryOnly, undefined);
  assert.equal(termRuns[0].output, 'X'.repeat(600) + 'FINAL_20_CHARS_DONE!');
  assert.equal(termRuns[0].outputLength, 620);
});

test('R7 F-21: saveToken evicts oldest acp_history:* entries when localStorage.setItem throws QuotaExceededError and succeeds', () => {
  const evictedOrder: string[] = [];
  const maxBytes =
    'acp_history:p1:s_newest'.length +
    40 +
    HISTORY_INDEX_STORAGE_KEY.length +
    JSON.stringify(['acp_history:p1:s_newest']).length +
    'acp_ui_theme'.length +
    'dark'.length +
    'acp_bridge_token'.length +
    'tok_r7_fresh_secret'.length +
    64;

  withMockLocalStorage(
    {
      maxBytes,
      onRemove: (k) => {
        if (k.startsWith('acp_history:')) evictedOrder.push(k);
      },
    },
    ({ store, setMaxBytes }) => {
      store.set('acp_history:p1:s_legacy', 'L'.repeat(120));
      store.set('acp_history:p1:s_old_1', 'A'.repeat(120));
      store.set('acp_history:p1:s_old_2', 'B'.repeat(120));
      store.set('acp_history:p1:s_newest', 'C'.repeat(40));
      store.set(
        HISTORY_INDEX_STORAGE_KEY,
        JSON.stringify(['acp_history:p1:s_old_1', 'acp_history:p1:s_old_2', 'acp_history:p1:s_newest']),
      );
      store.set('acp_ui_theme', 'dark');

      saveToken('tok_r7_fresh_secret');
      assert.equal(getSavedToken(), 'tok_r7_fresh_secret');
      assert.deepEqual(evictedOrder, [
        'acp_history:p1:s_legacy',
        'acp_history:p1:s_old_1',
        'acp_history:p1:s_old_2',
      ]);
      assert.equal(store.has('acp_history:p1:s_newest'), true);
      assert.equal(store.get('acp_ui_theme'), 'dark');
      assert.deepEqual(JSON.parse(store.get(HISTORY_INDEX_STORAGE_KEY) || '[]'), ['acp_history:p1:s_newest']);

      // Verify saveLocalHistory LRU cap & removeLocalHistory index cleanup
      store.clear();
      setMaxBytes(undefined);
      for (let i = 0; i < MAX_LOCAL_HISTORY_SESSIONS + 3; i++) {
        saveLocalHistory('p1', `sess_${i}`, [{ id: `m_${i}`, role: 'user', text: `msg_${i}`, ts: i }]);
      }
      assert.equal(loadLocalHistory('p1', 'sess_0').length, 0);
      assert.equal(loadLocalHistory('p1', 'sess_2').length, 0);
      const newestId = `sess_${MAX_LOCAL_HISTORY_SESSIONS + 2}`;
      assert.equal(loadLocalHistory('p1', newestId)[0]?.text, `msg_${MAX_LOCAL_HISTORY_SESSIONS + 2}`);
      removeLocalHistory('p1', newestId);
      assert.equal(loadLocalHistory('p1', newestId).length, 0);
      assert.equal(
        (JSON.parse(store.get(HISTORY_INDEX_STORAGE_KEY) || '[]') as string[]).includes(`acp_history:p1:${newestId}`),
        false,
      );
    },
  );
});

test('R8 F-11: tools_mode with category="mode" resolves to 工具模式 & TOOLS_MODE_LABELS while genuine mode stays 权限模式', () => {
  const serverToolsModeOpt: ConfigOptionItem = {
    id: 'tools_mode',
    name: 'Tools Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'coding-agent',
    options: [
      { value: 'coding-agent', name: 'Coding Agent (读写/搜索/Shell)' },
      { value: 'chat-only', name: 'Chat Only (纯对话无工具)' },
    ],
    source: 'configOption',
  };

  assert.equal(classifyConfigOption(serverToolsModeOpt), 'tools_mode');
  assert.equal(getConfigLabel(serverToolsModeOpt), '工具模式');
  assert.deepEqual(
    localizeChoice(serverToolsModeOpt, { value: 'coding-agent', name: 'Coding Agent (读写/搜索/Shell)' }),
    TOOLS_MODE_LABELS['coding-agent'],
  );
  assert.deepEqual(
    localizeChoice(serverToolsModeOpt, { value: 'chat-only', name: 'Chat Only (纯对话无工具)' }),
    TOOLS_MODE_LABELS['chat-only'],
  );

  // Legacy cached localStorage payload with category="tools_mode" remains compatible
  const legacyCachedToolsMode: ConfigOptionItem = { ...serverToolsModeOpt, category: 'tools_mode' };
  assert.equal(classifyConfigOption(legacyCachedToolsMode), 'tools_mode');
  assert.equal(getConfigLabel(legacyCachedToolsMode), '工具模式');
  assert.deepEqual(
    localizeChoice(legacyCachedToolsMode, { value: 'coding-agent', name: 'coding-agent' }),
    TOOLS_MODE_LABELS['coding-agent'],
  );

  // Genuine permission mode stays 权限模式
  const permissionModeOpt: ConfigOptionItem = {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'plan', name: 'Plan' },
    ],
    source: 'configOption',
  };
  assert.equal(classifyConfigOption(permissionModeOpt), 'mode');
  assert.equal(getConfigLabel(permissionModeOpt), '权限模式');
  assert.equal(localizeChoice(permissionModeOpt, { value: 'default', name: 'Default' }).name, '默认询问');
  assert.equal(localizeChoice(permissionModeOpt, { value: 'plan', name: 'Plan' }).name, '仅规划不修改');

  // Draft synthesized direct-api configOption aligns category="mode" with direct-api.ts
  withMockLocalStorage(undefined, () => {
    const directProv: PublicProvider = {
      id: 'deepseek-direct',
      name: 'DeepSeek Direct',
      kind: 'direct-api',
      apiFormat: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKeyMasked: 'sk-***',
      hasApiKey: true,
      hasApiKeyEnv: false,
      apiKeyEnv: '',
      systemPrompt: '',
      defaultCwd: '/tmp',
      enabled: true,
      models: ['deepseek-chat'],
      defaultModel: 'deepseek-chat',
      toolsMode: 'coding-agent',
      status: { available: true, running: false, sseSubscribers: 0, lastSeq: 0 },
    };
    const draftTools = loadCachedConfigOptions('deepseek-direct', directProv).find((o) => o.id === 'tools_mode');
    assert.ok(draftTools);
    assert.equal(draftTools.category, 'mode');
    assert.equal(classifyConfigOption(draftTools), 'tools_mode');
    assert.equal(getConfigLabel(draftTools), '工具模式');
  });
});

test('R8 F-08: runSetConfigOption bails fail-closed across await when provider, client, session, or request seq changes without mutating state or poisoning localStorage', async () => {
  const provAOpts: ConfigOptionItem[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'model-a1',
      options: [
        { value: 'model-a1', name: 'model-a1' },
        { value: 'model-a2', name: 'model-a2' },
      ],
      source: 'configOption',
    },
  ];
  const provBOpts: ConfigOptionItem[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'model-b1',
      options: [{ value: 'model-b1', name: 'model-b1' }],
      source: 'configOption',
    },
  ];
  const clientB = { conn: { setSessionConfigOption: async () => ({ configOptions: provBOpts }) } };

  await withMockLocalStorage(undefined, async ({ store }) => {
    const clientRef: { current: { conn: any } | null } = { current: null };
    const activeProviderRef = { current: 'provA' };
    const activeSessionRef: { current: string | null } = { current: 'sessA' };
    const configOptionsRef = { current: provAOpts };
    const configReqSeqRef = { current: 0 };
    let renderedOpts = provAOpts;
    let busyId = '';
    const diags: string[] = [];

    const setup = (client: { conn: any }, provider = 'provA', session: string | null = 'sessA') => {
      clientRef.current = client;
      activeProviderRef.current = provider;
      activeSessionRef.current = session;
      configOptionsRef.current = provAOpts;
      renderedOpts = provAOpts;
      busyId = '';
    };
    const switchToB = (nextBusyId: string) => {
      clientRef.current = clientB;
      activeProviderRef.current = 'provB';
      activeSessionRef.current = 'sessB';
      configOptionsRef.current = provBOpts;
      renderedOpts = provBOpts;
      busyId = nextBusyId;
    };
    const call = (configId: string, value: string, source: ConfigOptionItem['source'] = 'configOption') =>
      runSetConfigOption({
        configId,
        value,
        source,
        clientRef,
        activeProviderRef,
        activeSessionRef,
        configOptionsRef,
        configReqSeqRef,
        setConfigOptions: (next) => {
          renderedOpts = next;
        },
        setConfigBusyId: (id) => {
          busyId = id;
        },
        appendDiag: (ev) => diags.push(ev.text),
      });

    // 1. Provider switch A -> B mid-setSessionConfigOption
    const d1 = deferred<any>();
    setup({ conn: { setSessionConfigOption: () => d1.promise } });
    const p1 = call('model', 'model-a2', 'configOption');
    assert.equal(busyId, 'model');
    switchToB('tools_mode');
    d1.resolve({ configOptions: [{ ...provAOpts[0], currentValue: 'model-a2' }] });
    await p1;
    assert.deepEqual(renderedOpts, provBOpts);
    assert.equal(store.has('acp_config_cache:provA'), false);
    assert.equal(store.has('acp_config_cache:provB'), false);
    assert.equal(busyId, 'tools_mode');
    assert.equal(diags.length, 0);

    // 2. Provider switch A -> B mid-legacyMode must NOT poison acp_config_cache:provA with Provider B options
    const dLegacyMode = deferred<void>();
    setup({ conn: { setSessionMode: () => dLegacyMode.promise } });
    const pLegacy = call('mode', 'plan', 'legacyMode');
    switchToB('model');
    dLegacyMode.resolve();
    await pLegacy;
    assert.deepEqual(renderedOpts, provBOpts);
    assert.equal(store.has('acp_config_cache:provA'), false);
    assert.equal(busyId, 'model');

    // 3. Session switch S1 -> S2 on same provider+client mid-RPC rejection
    const dErr = deferred<any>();
    setup({ conn: { setSessionConfigOption: () => dErr.promise } }, 'provA', 'sess_1');
    const pErr = call('model', 'model-a2', 'configOption');
    activeSessionRef.current = 'sess_2';
    busyId = 'other_opt';
    dErr.reject(new Error('old session broken'));
    await pErr;
    assert.equal(diags.length, 0);
    assert.equal(busyId, 'other_opt');

    // 4. Out-of-order concurrent RPCs on same provider+session: slow req 1 must NOT roll back fast req 2
    const dSlow = deferred<any>();
    const dFast = deferred<any>();
    let callIdx = 0;
    setup(
      { conn: { setSessionConfigOption: () => (++callIdx === 1 ? dSlow.promise : dFast.promise) } },
      'provA',
      'sess_same',
    );
    const pSlow = call('model', 'model-a1', 'configOption');
    const pFast = call('model', 'model-a2', 'configOption');
    dFast.resolve({ configOptions: [{ ...provAOpts[0], currentValue: 'model-a2' }] });
    await pFast;
    assert.equal(renderedOpts[0].currentValue, 'model-a2');
    assert.equal(busyId, '');
    dSlow.resolve({ configOptions: [{ ...provAOpts[0], currentValue: 'model-a1' }] });
    await pSlow;
    assert.equal(renderedOpts[0].currentValue, 'model-a2');
    assert.equal(JSON.parse(store.get('acp_config_cache:provA') || '[]')[0]?.currentValue, 'model-a2');

    // 5. Draft mode (no active session) updates locally & writes cache synchronously
    store.clear();
    setup(clientB, 'provDraft', null);
    await call('model', 'model-a2', 'configOption');
    assert.equal(renderedOpts[0].currentValue, 'model-a2');
    assert.equal(JSON.parse(store.get('acp_config_cache:provDraft') || '[]')[0]?.currentValue, 'model-a2');

    // 6. Client reconnect on same providerId + sessionId mid-legacyModel RPC bails fail-closed
    store.clear();
    const dLegacyModel = deferred<void>();
    setup({ conn: { unstable_setSessionModel: () => dLegacyModel.promise } }, 'provA', 'sess_same');
    const pLegacyModel = call('model', 'model-a2', 'legacyModel');
    clientRef.current = { conn: { unstable_setSessionModel: async () => {} } };
    busyId = 'mode';
    dLegacyModel.resolve();
    await pLegacyModel;
    assert.equal(renderedOpts[0].currentValue, 'model-a1');
    assert.equal(store.has('acp_config_cache:provA'), false);
    assert.equal(busyId, 'mode');

    // 7. Positive control: error on current client/provider/session DOES appendDiag & clear busyId
    setup(
      {
        conn: {
          setSessionConfigOption: async () => {
            throw new Error('unsupported model');
          },
        },
      },
      'provA',
      'sess_same',
    );
    await call('model', 'bad-model', 'configOption');
    assert.equal(diags.length, 1);
    assert.ok(diags[0].includes('unsupported model'));
    assert.equal(busyId, '');
  });
});

test('R8 F-14: all session record async handlers & loadProviderSessions guard stale provider/client across await and never send closeSession to the wrong provider', async () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = { confirm: () => true };

  let nextFetchDeferred: ReturnType<typeof deferred<Response>> | null = null;
  const makeClient = (label: string) => {
    const closed: string[] = [];
    let listCalls = 0;
    let listDeferred: ReturnType<typeof deferred<any>> | null = null;
    let onListEntered: (() => void) | null = null;
    const client: SessionRecordClientLike = {
      initResult: {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: { close: {}, list: {} } as any },
      } as any,
      conn: {
        async listSessions() {
          listCalls += 1;
          onListEntered?.();
          if (listDeferred) {
            const d = listDeferred;
            listDeferred = null;
            return await d.promise;
          }
          return { sessions: [] };
        },
        async closeSession({ sessionId }) {
          closed.push(`${label}:${sessionId}`);
          return {};
        },
      },
    };
    return {
      client,
      closed,
      getListCalls: () => listCalls,
      queueListDeferred(d: ReturnType<typeof deferred<any>>, enteredCb?: () => void) {
        listDeferred = d;
        onListEntered = enteredCb ?? null;
      },
    };
  };

  const makeHarness = () => {
    const cA = makeClient('A');
    const cB = makeClient('B');
    const activeProviderRef = { current: 'provA' };
    const activeSessionRef: { current: string | null } = { current: 'sessA' };
    const clientRef: { current: SessionRecordClientLike | null } = { current: cA.client };
    let sessions: SessionSummary[] = [{ sessionId: 'sessA', cwd: '/tmp/ws', title: 'Session A' }];
    let sessionStates: Record<string, SessionStateRecord> = {};
    const sessionStatesRef = { current: sessionStates };
    let resetCount = 0;
    const diags: string[] = [];
    const closedCallbacks: string[] = [];

    const setSessions: React.Dispatch<React.SetStateAction<SessionSummary[]>> = (u) => {
      sessions = typeof u === 'function' ? u(sessions) : u;
    };
    const setSessionStates: React.Dispatch<React.SetStateAction<Record<string, SessionStateRecord>>> = (u) => {
      sessionStates = typeof u === 'function' ? u(sessionStates) : u;
      sessionStatesRef.current = sessionStates;
    };
    const actions = createSessionRecordActions({
      activeProviderRef,
      activeSessionRef,
      cwdInputRef: { current: '/tmp/ws' },
      streamingRef: { current: false },
      clientRef,
      showArchivedRef: { current: false },
      sessionStatesRef,
      setSessions,
      setSessionStates,
      resetActiveSession: () => {
        resetCount += 1;
      },
      appendDiag: (ev) => diags.push(ev.text),
      onSessionClosed: (sid) => closedCallbacks.push(sid),
    });

    const provBSessions: SessionSummary[] = [{ sessionId: 'sessB', cwd: '/tmp/b', title: 'Session B' }];
    const provBStates: Record<string, SessionStateRecord> = {
      sessB: { sessionId: 'sessB', providerId: 'provB', status: 'active' },
    };
    const switchToProvB = () => {
      activeProviderRef.current = 'provB';
      activeSessionRef.current = 'sessB';
      clientRef.current = cB.client;
      setSessions(provBSessions);
      setSessionStates(provBStates);
    };
    return {
      cA,
      cB,
      actions,
      clientRef,
      setSessionStates,
      switchToProvB,
      provBSessions,
      provBStates,
      getSessions: () => sessions,
      getStates: () => sessionStates,
      getResetCount: () => resetCount,
      diags,
      closedCallbacks,
    };
  };

  const sessA: SessionSummary = { sessionId: 'sessA', cwd: '/tmp/ws', title: 'Session A' };

  try {
    await withMockLocalStorage(undefined, async () => {
      await withMockFetch(
        async () => {
          assert.ok(nextFetchDeferred, 'Expected test to queue a deferred fetch response');
          const d = nextFetchDeferred;
          nextFetchDeferred = null;
          return await d.promise;
        },
        async () => {
          saveToken('tok_f14');

          // 1-4. archive / unarchive (ok + 500 error) / trash / restore: stale provider switch leaves Prov B untouched
          const simpleCases: Array<{
            label: string;
            run: (h: ReturnType<typeof makeHarness>) => Promise<void>;
            response: Response;
          }> = [
            { label: 'archiveSession', run: (h) => h.actions.archiveSession(sessA), response: jsonResponse({ states: { sessA: { sessionId: 'sessA', status: 'archived' } } }) },
            { label: 'unarchiveSession', run: (h) => h.actions.unarchiveSession(sessA), response: jsonResponse({ states: { sessA: { sessionId: 'sessA', status: 'active' } } }) },
            { label: 'unarchiveSession error', run: (h) => h.actions.unarchiveSession(sessA), response: jsonResponse({ error: 'boom' }, 500) },
            { label: 'trashSession', run: (h) => h.actions.trashSession(sessA), response: jsonResponse({ states: { sessA: { sessionId: 'sessA', status: 'trashed' } } }) },
            { label: 'restoreSession', run: (h) => h.actions.restoreSession(sessA), response: jsonResponse({ states: { sessA: { sessionId: 'sessA', status: 'active' } } }) },
          ];
          for (const c of simpleCases) {
            const h = makeHarness();
            const d = deferred<Response>();
            nextFetchDeferred = d;
            const p = c.run(h);
            h.switchToProvB();
            d.resolve(c.response);
            await p;
            assert.deepEqual(h.getStates(), h.provBStates, `Stale ${c.label} must NOT overwrite Prov B states`);
            assert.deepEqual(h.getSessions(), h.provBSessions, `Stale ${c.label} must NOT mutate Prov B sessions`);
            assert.equal(h.getResetCount(), 0, `Stale ${c.label} must NOT reset active session`);
            assert.equal(h.diags.length, 0, `Stale ${c.label} must NOT pollute Prov B diag`);
          }

          // 5a. purgeSession + provider switch: cleans provA history only, never touches Prov B or calls closeSession
          {
            const h = makeHarness();
            saveLocalHistory('provA', 'sessA', [{ id: 'm1', role: 'user', text: 'secret A', ts: 1 }]);
            saveLocalHistory('provB', 'sessB', [{ id: 'm2', role: 'user', text: 'keep B', ts: 2 }]);
            const d = deferred<Response>();
            nextFetchDeferred = d;
            const p = h.actions.purgeSession(sessA);
            h.switchToProvB();
            d.resolve(jsonResponse({ states: { sessA: { sessionId: 'sessA', status: 'purged' } } }));
            await p;
            assert.equal(loadLocalHistory('provA', 'sessA').length, 0);
            assert.equal(loadLocalHistory('provB', 'sessB').length, 1);
            assert.deepEqual(h.getStates(), h.provBStates);
            assert.deepEqual(h.getSessions(), h.provBSessions);
            assert.deepEqual(h.cB.closed, []);
            assert.deepEqual(h.cA.closed, []);
            assert.deepEqual(h.closedCallbacks, []);
            assert.equal(h.getResetCount(), 0);
          }

          // 5b. purgeSession + same providerId with replaced client instance cA2: must NOT call closeSession on cA2
          {
            const h = makeHarness();
            const cA2 = makeClient('A2');
            saveLocalHistory('provA', 'sessA', [{ id: 'm1', role: 'user', text: 'old A', ts: 1 }]);
            const d = deferred<Response>();
            nextFetchDeferred = d;
            const p = h.actions.purgeSession(sessA);
            h.clientRef.current = cA2.client;
            d.resolve(jsonResponse({ states: { sessA: { sessionId: 'sessA', status: 'purged' } } }));
            await p;
            assert.equal(loadLocalHistory('provA', 'sessA').length, 0);
            assert.deepEqual(cA2.closed, []);
            assert.deepEqual(h.closedCallbacks, []);
            assert.equal(h.getResetCount(), 0);
          }

          // 5c. purgeSession positive control (same provider + same client)
          {
            const h = makeHarness();
            saveLocalHistory('provA', 'sessA', [{ id: 'm1', role: 'user', text: 'bye A', ts: 1 }]);
            const d = deferred<Response>();
            nextFetchDeferred = d;
            const p = h.actions.purgeSession(sessA);
            d.resolve(jsonResponse({ states: { sessA: { sessionId: 'sessA', status: 'purged' } } }));
            await p;
            assert.equal(loadLocalHistory('provA', 'sessA').length, 0);
            assert.equal(h.getStates().sessA?.status, 'purged');
            assert.deepEqual(h.getSessions(), []);
            assert.deepEqual(h.cA.closed, ['A:sessA']);
            assert.deepEqual(h.closedCallbacks, ['sessA']);
            assert.equal(h.getResetCount(), 1);
          }

          // 6. emptyTrash: stale switch (ok + 500 error) + positive control
          {
            const h = makeHarness();
            h.setSessionStates({ sessA: { sessionId: 'sessA', providerId: 'provA', status: 'trashed' } });
            saveLocalHistory('provA', 'sessA', [{ id: 'm1', role: 'user', text: 'trashed A', ts: 1 }]);
            const d = deferred<Response>();
            nextFetchDeferred = d;
            const p = h.actions.emptyTrash();
            h.switchToProvB();
            d.resolve(jsonResponse({ states: { sessA: { sessionId: 'sessA', providerId: 'provA', status: 'purged' } } }));
            await p;
            assert.equal(loadLocalHistory('provA', 'sessA').length, 0);
            assert.deepEqual(h.getStates(), h.provBStates);
            assert.deepEqual(h.getSessions(), h.provBSessions);
            assert.deepEqual(h.cB.closed, []);
            assert.deepEqual(h.closedCallbacks, []);
            assert.equal(h.getResetCount(), 0);

            const hErr = makeHarness();
            hErr.setSessionStates({ sessA: { sessionId: 'sessA', providerId: 'provA', status: 'trashed' } });
            const dErr = deferred<Response>();
            nextFetchDeferred = dErr;
            const pErr = hErr.actions.emptyTrash();
            hErr.switchToProvB();
            dErr.resolve(jsonResponse({ error: 'trash failed' }, 500));
            await pErr;
            assert.equal(hErr.diags.length, 0);

            const hOk = makeHarness();
            hOk.setSessionStates({ sessA: { sessionId: 'sessA', providerId: 'provA', status: 'trashed' } });
            saveLocalHistory('provA', 'sessA', [{ id: 'm1', role: 'user', text: 'trashed A', ts: 1 }]);
            const dOk = deferred<Response>();
            nextFetchDeferred = dOk;
            const pOk = hOk.actions.emptyTrash();
            dOk.resolve(jsonResponse({ states: { sessA: { sessionId: 'sessA', providerId: 'provA', status: 'purged' } } }));
            await pOk;
            assert.equal(loadLocalHistory('provA', 'sessA').length, 0);
            assert.equal(hOk.getStates().sessA?.status, 'purged');
            assert.deepEqual(hOk.getSessions(), []);
            assert.deepEqual(hOk.cA.closed, ['A:sessA']);
            assert.deepEqual(hOk.closedCallbacks, ['sessA']);
            assert.equal(hOk.getResetCount(), 1);
          }

          // 7a. loadProviderSessions: switch during getSessionStates bails BEFORE calling listSessions
          {
            const h = makeHarness();
            const dStates = deferred<Response>();
            nextFetchDeferred = dStates;
            const p = h.actions.loadProviderSessions('provA', h.cA.client, h.cA.client.initResult!, () => h.clientRef.current === h.cA.client);
            h.switchToProvB();
            dStates.resolve(jsonResponse({ states: { sessA: { sessionId: 'sessA', status: 'archived' } } }));
            await p;
            assert.deepEqual(h.getStates(), h.provBStates);
            assert.equal(h.cA.getListCalls(), 0);
          }

          // 7b. loadProviderSessions: switch mid-listSessions (deterministic latch) leaves Prov B sessions untouched
          {
            const h = makeHarness();
            const dStates = deferred<Response>();
            const dList = deferred<any>();
            const listEntered = deferred<void>();
            h.cA.queueListDeferred(dList, () => listEntered.resolve());
            nextFetchDeferred = dStates;
            const p = h.actions.loadProviderSessions('provA', h.cA.client, h.cA.client.initResult!, () => h.clientRef.current === h.cA.client);
            dStates.resolve(jsonResponse({ states: { sessA: { sessionId: 'sessA', status: 'active' } } }));
            await listEntered.promise;
            assert.equal(h.cA.getListCalls(), 1);
            h.switchToProvB();
            dList.resolve({ sessions: [{ sessionId: 'staleA', cwd: '/tmp/a', title: 'Stale A' }] });
            await p;
            assert.deepEqual(h.getSessions(), h.provBSessions);
          }
        },
      );
    });
  } finally {
    (globalThis as Record<string, unknown>).window = origWindow;
  }
});

test('R9 F-10: HttpAcpClient stops reconnecting immediately on permanent HTTP 404/403/401/410 and disconnect() aborts SSE cleanly', async () => {
  // Case 1: Active SSE stream closes -> reconnect gets HTTP 404 -> disconnects immediately without 404 retry loop
  {
    let eventsCalls = 0;
    let firstSse!: ReturnType<typeof sseStreamFromController>;
    const terminalOrRetry = deferred<void>();

    await withMockFetch(
      (url, init) => {
        if (url.endsWith('/start')) return jsonResponse({ ok: true });
        if (url.endsWith('/events')) {
          eventsCalls += 1;
          if (eventsCalls === 1) {
            firstSse = sseStreamFromController();
            return makeMockSseResponse(firstSse.stream);
          }
          return jsonResponse({ error: 'Provider deleted' }, 404);
        }
        if (url.endsWith('/rpc')) {
          const body = JSON.parse(String(init?.body || '{}'));
          if (body.method === 'initialize') {
            firstSse.push(
              acpRpcFrame(body.id, { result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} } }, 1),
            );
          }
          return jsonResponse({ ok: true }, 202);
        }
        return new Response('not found', { status: 404 });
      },
      async () => {
        const { client, connStates, getRestartCount } = makeTestAcpClient('deleted-prov', 'tok_404', {
          onConnectionState(state, detail) {
            if (eventsCalls >= 2 && (state === 'disconnected' || (state === 'reconnecting' && detail?.includes('404')))) {
              terminalOrRetry.resolve();
            }
          },
        });
        try {
          await client.connect();
          assert.equal(eventsCalls, 1);
          firstSse.close();
          await terminalOrRetry.promise;

          assert.equal(eventsCalls, 2);
          assert.equal(getRestartCount(), 0);
          const last = connStates[connStates.length - 1];
          assert.equal(last.state, 'disconnected');
          assert.match(last.detail || '', /HTTP 404/);
          assert.equal(
            connStates.some((s) => s.state === 'reconnecting' && (s.detail || '').includes('404')),
            false,
          );
        } finally {
          client.disconnect();
        }
      },
    );
  }

  // Case 2: Initial /events returning 401/403/404/410 fails immediately on 1st attempt and reports disconnected
  for (const status of [401, 403, 404, 410] as const) {
    let eventsCalls = 0;
    await withMockFetch(
      (url) => {
        if (url.endsWith('/start')) return jsonResponse({ ok: true });
        if (url.endsWith('/events')) {
          eventsCalls += 1;
          return new Response('err', { status });
        }
        return new Response('not found', { status: 404 });
      },
      async () => {
        const { client, connStates } = makeTestAcpClient(`perm-err-${status}`, 'tok_err');
        try {
          await assert.rejects(() => client.connect(), new RegExp(`HTTP ${status}`));
          assert.equal(eventsCalls, 1);
          assert.equal(connStates[connStates.length - 1]?.state, 'disconnected');
        } finally {
          client.disconnect();
        }
      },
    );
  }

  // Case 3 (falsifiable): disconnect() synchronously aborts /events AbortSignal, clears conn, emits disconnected, and prevents reconnecting on stream EOF
  {
    let eventsCalls = 0;
    let eventsSignal: AbortSignal | undefined;
    let firstSse!: ReturnType<typeof sseStreamFromController>;

    await withMockFetch(
      (url, init) => {
        if (url.endsWith('/start')) return jsonResponse({ ok: true });
        if (url.endsWith('/events')) {
          eventsCalls += 1;
          eventsSignal = init?.signal ?? undefined;
          firstSse = sseStreamFromController();
          return makeMockSseResponse(firstSse.stream);
        }
        if (url.endsWith('/rpc')) {
          const body = JSON.parse(String(init?.body || '{}'));
          if (body.method === 'initialize') {
            firstSse.push(
              `id: 1\nevent: ready\ndata: ${JSON.stringify({ instanceId: 'hub_1', lastSeq: 0 })}\n\n` +
                acpRpcFrame(body.id, { result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} } }, 2),
            );
          }
          return jsonResponse({ ok: true }, 202);
        }
        return new Response('not found', { status: 404 });
      },
      async () => {
        const { client, connStates, getRestartCount } = makeTestAcpClient('stopped-prov', 'tok_stop');
        await client.connect();
        assert.equal(eventsCalls, 1);
        assert.equal(eventsSignal?.aborted, false);

        client.disconnect();
        assert.equal(eventsSignal?.aborted, true, 'disconnect() must immediately abort active /events AbortSignal');
        assert.equal(client.conn, null);
        assert.equal(client.initResult, null);
        assert.equal(connStates[connStates.length - 1]?.state, 'disconnected');

        // Closing the SSE stream after disconnect() must NOT transition to reconnecting or reconnect /events
        firstSse.close();
        await new Promise<void>((r) => setImmediate(r));
        assert.equal(connStates.some((s) => s.state === 'reconnecting'), false);
        assert.equal(eventsCalls, 1);
        assert.equal(getRestartCount(), 0);
      },
    );
  }
});

test('R10 F-04: HttpAcpClient.connect() aborts SSE stream, clears conn, and emits disconnected with zero reconnects when initialize fails', async () => {
  const cases: Array<{
    name: string;
    emitReady?: boolean;
    onRpc: (sse: ReturnType<typeof sseStreamFromController>, body: any) => Response;
    expectErr: RegExp;
    expectDetail?: RegExp;
  }> = [
    {
      name: 'broken-init-500',
      emitReady: true,
      onRpc: () => jsonResponse({ error: 'init boom' }, 500),
      expectErr: /HTTP 500|init boom/,
    },
    {
      name: 'broken-init-rpc-err',
      onRpc: (sse, body) => {
        if (body.method === 'initialize') {
          sse.push(acpRpcFrame(body.id, { error: { code: -32603, message: 'protocol handshake failed' } }, 1));
        }
        return jsonResponse({ ok: true }, 202);
      },
      expectErr: /protocol handshake failed/,
    },
    {
      name: 'broken-init-403',
      onRpc: () => jsonResponse({ error: 'provider disabled' }, 403),
      expectErr: /HTTP 403/,
      expectDetail: /HTTP 403/,
    },
  ];

  for (const c of cases) {
    let eventsCalls = 0;
    let eventsSignal: AbortSignal | undefined;
    let firstSse!: ReturnType<typeof sseStreamFromController>;

    await withMockFetch(
      (url, init) => {
        if (url.endsWith('/start')) return jsonResponse({ ok: true });
        if (url.endsWith('/events')) {
          eventsCalls += 1;
          eventsSignal = init?.signal ?? undefined;
          firstSse = sseStreamFromController();
          if (c.emitReady) {
            firstSse.push(`id: 1\nevent: ready\ndata: ${JSON.stringify({ instanceId: 'hub_f04_1', lastSeq: 0 })}\n\n`);
          }
          return makeMockSseResponse(firstSse.stream);
        }
        if (url.endsWith('/rpc')) {
          return c.onRpc(firstSse, JSON.parse(String(init?.body || '{}')));
        }
        return new Response('not found', { status: 404 });
      },
      async () => {
        const { client, connStates, getRestartCount } = makeTestAcpClient(c.name, `tok_${c.name}`);
        await assert.rejects(() => client.connect(), c.expectErr);
        assert.equal(eventsCalls, 1);
        assert.equal(eventsSignal?.aborted, true, `${c.name}: /events AbortSignal must be aborted immediately`);
        assert.equal(client.conn, null);
        assert.equal(client.initResult, null);
        const lastState = connStates[connStates.length - 1];
        assert.equal(lastState?.state, 'disconnected');
        if (c.expectDetail) assert.match(lastState?.detail || '', c.expectDetail);

        firstSse.close();
        await new Promise<void>((r) => setImmediate(r));
        assert.equal(eventsCalls, 1);
        assert.equal(getRestartCount(), 0);
        assert.equal(connStates.some((s) => s.state === 'reconnecting' || s.state === 'connected'), false);
      },
    );
  }
});

test('R10 F-09: prompt failure cancels only failed-session pendingPerms and onBackendRestarted clears all stale pendingPerms', async () => {
  const h = makeSendPromptHarness();

  // 1. Prompt rejection cancels only failed-session pendingPerms, leaving unrelated sess_other untouched
  const permA1 = h.enqueue('sess_crashed', 'tc_a1');
  const permA2 = h.enqueue('sess_crashed', 'tc_a2');
  const permB1 = h.enqueue('sess_other', 'tc_b1');
  let permB1Settled = false;
  void permB1.then(() => {
    permB1Settled = true;
  });
  assert.equal(h.pendingPermsRef.current.length, 3);
  assert.equal(h.getPermState().length, 3);

  await h.send('sess_crashed', 'run tests', async () => {
    throw new Error('stdio CLI exited unexpectedly');
  });

  assert.deepEqual(await permA1, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(await permA2, { outcome: { outcome: 'cancelled' } });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(permB1Settled, false, 'Unrelated session pendingPerm must remain untouched');
  assert.equal(h.pendingPermsRef.current.length, 1);
  assert.equal(h.pendingPermsRef.current[0].sessionId, 'sess_other');
  assert.equal(h.getPermState().length, 1);
  assert.equal(h.getPermState()[0].sessionId, 'sess_other');
  assert.equal(h.getStreaming(), false);
  assert.equal(h.getFlushed(), 1);
  assert.ok(h.getMessages().some((m) => m.role === 'system' && m.text.includes('stdio CLI exited unexpectedly')));

  // 2. onBackendRestarted cancels ALL remaining pendingPerms across sessions
  const permC1 = h.enqueue('sess_third', 'tc_c1');
  const liveSessionIdsRef = { current: new Set(['sess_other', 'sess_third']) };
  const diags: DiagEvent[] = [];
  let reconnectCalls = 0;
  h.setStreamingState(true);

  const cancelledCount = handleBackendRestarted({
    pendingPermsRef: h.pendingPermsRef,
    setPendingPerms: h.setPendingPerms,
    liveSessionIdsRef,
    setStreamingState: h.setStreamingState,
    appendDiag: (ev) => diags.push(ev),
    reconnect: () => {
      reconnectCalls += 1;
    },
  });

  assert.equal(cancelledCount, 2);
  assert.deepEqual(await permB1, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(await permC1, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(h.pendingPermsRef.current, []);
  assert.deepEqual(h.getPermState(), []);
  assert.equal(liveSessionIdsRef.current.size, 0);
  assert.equal(h.getStreaming(), false);
  assert.equal(reconnectCalls, 1);
  assert.ok(diags.some((d) => d.stream === 'lifecycle' && d.text.includes('重启')));

  // Empty cancelPendingPermissions is an idempotent no-op (no redundant setState)
  const callsBeforeNoop = h.getSetPermCalls();
  assert.equal(cancelPendingPermissions(h.pendingPermsRef, h.setPendingPerms), 0);
  assert.equal(h.getSetPermCalls(), callsBeforeNoop);

  // 3. Positive control: user explicitly approves permission and prompt completes with end_turn
  const permOk = h.enqueue('sess_ok', 'tc_ok');
  h.clearMessages();
  await h.send('sess_ok', 'hello', async () => {
    h.pendingPermsRef.current[0]?.resolve('allow_once');
    h.pushMessage({ id: 'a_ok', role: 'assistant', text: 'done', ts: Date.now() });
    return { stopReason: 'end_turn' };
  });
  assert.deepEqual(await permOk, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  assert.deepEqual(h.pendingPermsRef.current, []);
  assert.equal(h.getMessages()[h.getMessages().length - 1]?.stopReason, 'end_turn');

  // 4. Cross-session isolation: resolvePendingPermissionForSession resolves ONLY active session's prompt
  const permOther = h.enqueue('sess_other', 'tc_other');
  let otherSettled = false;
  void permOther.then(() => {
    otherSettled = true;
  });
  const permActive = h.enqueue('sess_active', 'tc_active');
  assert.equal(resolvePendingPermissionForSession(h.pendingPermsRef, 'sess_active', 'allow_once'), true);
  assert.deepEqual(await permActive, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(otherSettled, false, 'Resolving sess_active must NEVER touch sess_other at queue head');
  cancelPendingPermissions(h.pendingPermsRef, h.setPendingPerms);

  // 5. syncSubagentPermission mid-turn drawer cancel + normal end_turn finally cleanup
  const permSub1 = h.enqueue('sess_sub', 'run_42:req_1');
  const permSub2 = h.enqueue('sess_sub', 'run_42:req_2');
  assert.equal(syncSubagentPermission(h.pendingPermsRef, h.setPendingPerms, 'run_42', 'req_2'), 1);
  assert.deepEqual(await permSub1, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(
    (h.pendingPermsRef.current as Array<{ toolCall: { toolCallId: string } }>).map(
      (p) => p.toolCall.toolCallId,
    ),
    ['run_42:req_2'],
  );
  await h.send('sess_sub', 'finish', async () => ({ stopReason: 'end_turn' }));
  assert.deepEqual(await permSub2, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(h.pendingPermsRef.current, []);
});

test('R10 F-06: splitStableMarkdownBlocks freezes completed blocks monotonically without bounce and preserves unclosed/nested/tilde fences', () => {
  // 1. Basic paragraph & CommonMark edge cases (zero bounce on trailing \n\n; inline/4-space non-fences; CRLF)
  const splitCases: Array<[string, string[], string]> = [
    ['', [], ''],
    ['First', [], 'First'],
    ['First\n', [], 'First\n'],
    ['First\n\n', ['First'], ''],
    ['First\n\nS', ['First'], 'S'],
    ['First\n\nSecond\n\n', ['First', 'Second'], ''],
    ['First\n\nSecond\n\nThird', ['First', 'Second'], 'Third'],
    ['```inline```\n\nNext', ['```inline```'], 'Next'],
    ['Use ``` in prose\n\nNext', ['Use ``` in prose'], 'Next'],
    ['    ```ts\n\nNext', ['    ```ts'], 'Next'],
    ['Para 1\r\n\r\nPara 2', ['Para 1'], 'Para 2'],
  ];
  for (const [input, stableBlocks, activeTail] of splitCases) {
    assert.deepEqual(splitStableMarkdownBlocks(input), { stableBlocks, activeTail });
  }

  // Monotonic freeze & value invariance across 40 streamed paragraphs
  let streamed = '';
  let prevStable: string[] = [];
  for (let p = 1; p <= 40; p += 1) {
    const para = `Paragraph ${p}: body text`;
    for (const piece of [para.slice(0, 6), para.slice(6), '\n', '\n']) {
      streamed += piece;
      const { stableBlocks } = splitStableMarkdownBlocks(streamed);
      assert.ok(stableBlocks.length >= prevStable.length, `Boundary bounce: ${prevStable.length} -> ${stableBlocks.length}`);
      for (let i = 0; i < prevStable.length; i += 1) {
        assert.equal(stableBlocks[i], prevStable[i], `stableBlocks[${i}] mutated across streaming chunk`);
      }
      prevStable = stableBlocks;
    }
  }
  assert.equal(prevStable.length, 40);

  // 2. Unclosed & closed fenced code blocks containing blank lines
  const openCode = 'Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;';
  const closedNoBlank = `${openCode}\n\`\`\``;
  assert.deepEqual(splitStableMarkdownBlocks(openCode), {
    stableBlocks: ['Intro'],
    activeTail: '```ts\nconst a = 1;\n\nconst b = 2;',
  });
  assert.deepEqual(splitStableMarkdownBlocks(closedNoBlank), {
    stableBlocks: ['Intro'],
    activeTail: '```ts\nconst a = 1;\n\nconst b = 2;\n```',
  });
  assert.deepEqual(splitStableMarkdownBlocks(`${closedNoBlank}\n`), {
    stableBlocks: ['Intro'],
    activeTail: '```ts\nconst a = 1;\n\nconst b = 2;\n```\n',
  });
  assert.deepEqual(splitStableMarkdownBlocks(`${closedNoBlank}\n\n`), {
    stableBlocks: ['Intro', '```ts\nconst a = 1;\n\nconst b = 2;\n```'],
    activeTail: '',
  });
  assert.deepEqual(splitStableMarkdownBlocks(`${closedNoBlank}\n\nOutro`), {
    stableBlocks: ['Intro', '```ts\nconst a = 1;\n\nconst b = 2;\n```'],
    activeTail: 'Outro',
  });
  assert.deepEqual(
    splitMarkdownBlockSegments('```python\n# not a heading\n\n> not a quote\n- not a list'),
    [{ kind: 'code', lang: 'python', code: '# not a heading\n\n> not a quote\n- not a list', closed: false }],
  );

  // 3. Nested 4-backtick fence containing 3-backtick example + blank lines
  const nestedOpen = '````md\nExample:\n```ts\nconst x = 1;\n\nconst y = 2;\n```\n\nStill inside 4-tick fence';
  assert.deepEqual(splitStableMarkdownBlocks(nestedOpen), { stableBlocks: [], activeTail: nestedOpen });
  assert.deepEqual(splitStableMarkdownBlocks(`${nestedOpen}\n\`\`\`\`   \n\nAfter nested`), {
    stableBlocks: [`${nestedOpen}\n\`\`\`\`   `],
    activeTail: 'After nested',
  });
  assert.deepEqual(splitMarkdownBlockSegments(`${nestedOpen}\n\`\`\`\`   `), [
    {
      kind: 'code',
      lang: 'md',
      code: 'Example:\n```ts\nconst x = 1;\n\nconst y = 2;\n```\n\nStill inside 4-tick fence',
      closed: true,
    },
  ]);

  // 4. Tilde fence (up to 3 leading spaces, inner backticks & blank lines)
  const tildeOpen = '   ~~~sh\necho "```"\n\necho done';
  assert.deepEqual(splitStableMarkdownBlocks(tildeOpen), { stableBlocks: [], activeTail: tildeOpen });
  assert.deepEqual(splitStableMarkdownBlocks(`${tildeOpen}\n   ~~~~\t\n\nAfter tilde`), {
    stableBlocks: [`${tildeOpen}\n   ~~~~\t`],
    activeTail: 'After tilde',
  });
  assert.deepEqual(splitMarkdownBlockSegments(`${tildeOpen}\n   ~~~~\t`), [
    { kind: 'code', lang: 'sh', code: 'echo "```"\n\necho done', closed: true },
  ]);
});
