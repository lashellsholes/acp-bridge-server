import assert from 'node:assert/strict';
import test from 'node:test';
import type React from 'react';
import { PROTOCOL_VERSION, type RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { HttpAcpClient, tryAutoApprovePermission } from '../src/acp-client';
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
    push(text: string) {
      ctrl.enqueue(encoder.encode(text));
    },
    close() {
      ctrl.close();
    },
  };
}

test('F-26: HTTP 400 from POST /rpc returns synthetic JSON-RPC error without poisoning WritableStream so subsequent RPC succeeds', async () => {
  const origFetch = globalThis.fetch;
  const sse = sseStreamFromController();
  let rpcCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/start')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith('/events')) {
      return new Response(sse.stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (url.endsWith('/rpc')) {
      rpcCount += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.method === 'initialize') {
        sse.push(
          `id: 1\nevent: acp\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} },
          })}\n\n`,
        );
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      if (body.method === 'session/new' && body.params?.cwd === '/forbidden') {
        // Return HTTP 400 — must enqueue synthetic JSON-RPC error without poisoning WritableStream
        return new Response(JSON.stringify({ error: 'cwd not allowed' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (body.method === 'session/new' && body.params?.cwd === '/allowed') {
        sse.push(
          `id: 2\nevent: acp\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { sessionId: 'sess_recovered_ok' },
          })}\n\n`,
        );
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const diagEvents: string[] = [];
  const client = new HttpAcpClient('codex', 'tok_123', {
    onSessionUpdate() {},
    async onRequestPermission() {
      return { outcome: { outcome: 'cancelled' } };
    },
    onDiag(ev) {
      diagEvents.push(ev.text);
    },
    onConnectionState() {},
  });

  try {
    await client.connect();
    assert.ok(client.conn);

    // 1. Failing RPC (HTTP 400) surfaces synthetic JSON-RPC error
    await assert.rejects(
      () => client.conn!.newSession({ cwd: '/forbidden', mcpServers: [] }),
      (err: any) => String(err?.message || '').includes('cwd not allowed'),
    );
    assert.ok(diagEvents.some((t) => t.includes('HTTP 400')));

    // 2. Subsequent valid RPC on the EXACT SAME HttpAcpClient succeeds (WritableStream NOT poisoned!)
    const okRes = await client.conn!.newSession({ cwd: '/allowed', mcpServers: [] });
    assert.equal(okRes.sessionId, 'sess_recovered_ok');
    assert.equal(rpcCount, 3);
  } finally {
    client.disconnect();
    globalThis.fetch = origFetch;
  }
});

test('F-45: HttpAcpClient backs off on SSE clean EOF (done: true) instead of busy-spinning', async () => {
  const origFetch = globalThis.fetch;
  let eventsCalls = 0;
  let firstSse!: ReturnType<typeof sseStreamFromController>;
  let secondSse!: ReturnType<typeof sseStreamFromController>;
  let resolveSecondConnect!: () => void;
  const secondConnectPromise = new Promise<void>((r) => {
    resolveSecondConnect = r;
  });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/start')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith('/events')) {
      eventsCalls += 1;
      if (eventsCalls === 1) {
        firstSse = sseStreamFromController();
        return new Response(firstSse.stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      secondSse = sseStreamFromController();
      resolveSecondConnect();
      return new Response(secondSse.stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (url.endsWith('/rpc')) {
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.method === 'initialize') {
        firstSse.push(
          `id: 10\nevent: acp\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} },
          })}\n\n`,
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const connStates: Array<{ state: string; detail?: string }> = [];
  const client = new HttpAcpClient('codex', 'tok_eof', {
    onSessionUpdate() {},
    async onRequestPermission() {
      return { outcome: { outcome: 'cancelled' } };
    },
    onDiag() {},
    onConnectionState(state, detail) {
      connStates.push({ state, detail });
    },
  });

  try {
    await client.connect();
    assert.equal(eventsCalls, 1);

    // Trigger clean EOF (done: true) on SSE stream
    const eofAt = Date.now();
    firstSse.close();

    // Wait for reconnect attempt #2 and verify backoff occurred (first backoff = 1000 * 1.5 = 1500ms)
    await secondConnectPromise;
    const elapsedMs = Date.now() - eofAt;
    assert.ok(
      elapsedMs >= 1000,
      `Expected clean-EOF backoff >= 1000ms (formula 1500ms), got ${elapsedMs}ms`,
    );
    assert.equal(eventsCalls, 2);
    assert.ok(connStates.some((s) => s.state === 'reconnecting'));
  } finally {
    client.disconnect();
    globalThis.fetch = origFetch;
  }
});

test('F-54 & R6 F-10: tryAutoApprovePermission under allow-readonly allows verified read/search/think and rejects opaque, command/write-carrying, or fetch/edit/execute requests', () => {
  const makeReq = (kind: string, extraToolCall?: Record<string, unknown>): RequestPermissionRequest => ({
    sessionId: 's1',
    toolCall: {
      toolCallId: `tc_${kind}`,
      title: `Tool ${kind}`,
      kind: kind as any,
      ...(kind === 'read' || kind === 'search' ? { locations: [{ path: '/tmp/ws/ok.ts' }] } : {}),
      ...extraToolCall,
    },
    options: [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
    ],
  });

  // allow-readonly MUST auto-approve read (with path), search (with path), and think
  for (const safeKind of ['read', 'search', 'think']) {
    const res = tryAutoApprovePermission(makeReq(safeKind), 'allow-readonly');
    assert.deepEqual(
      res,
      { outcome: { outcome: 'selected', optionId: 'allow_once' } },
      `Expected allow-readonly to approve "${safeKind}"`,
    );
  }

  // R6 F-10: opaque read/search (no target path or only cwd/uri) MUST return null
  assert.equal(
    tryAutoApprovePermission(makeReq('read', { locations: undefined, rawInput: {} }), 'allow-readonly'),
    null,
    'Opaque read without target path must fall through to manual approval',
  );
  assert.equal(
    tryAutoApprovePermission(
      makeReq('read', { locations: undefined, rawInput: { uri: 'file:///etc/passwd', cwd: '/tmp' } }),
      'allow-readonly',
    ),
    null,
    'cwd metadata alone must NEVER satisfy target path check under allow-readonly',
  );
  assert.equal(
    tryAutoApprovePermission(
      makeReq('read', { locations: undefined, rawInput: { cwd: '/tmp' } }),
      'allow-readonly',
    ),
    null,
    'cwd-only opaque read must fall through to manual approval',
  );
  // R6 F-10: command or write payload on read/search/think MUST return null
  assert.equal(
    tryAutoApprovePermission(
      makeReq('search', { rawInput: { command: 'cat /etc/passwd', path: '/tmp/ws' } }),
      'allow-readonly',
    ),
    null,
    'Command-carrying search must fall through to manual approval',
  );
  assert.equal(
    tryAutoApprovePermission(
      makeReq('read', { rawInput: { path: '/tmp/ws/a.ts', content: 'pwn' } }),
      'allow-readonly',
    ),
    null,
    'Write-payload-carrying read must fall through to manual approval',
  );
  assert.equal(
    tryAutoApprovePermission(
      makeReq('think', { rawInput: { command: 'echo PWN' } }),
      'allow-readonly',
    ),
    null,
    'Command-carrying think must fall through to manual approval',
  );
  assert.equal(
    tryAutoApprovePermission(
      makeReq('read', { rawInput: 'cat /etc/passwd' }),
      'allow-readonly',
    ),
    null,
    'Bare string command rawInput on read must fall through to manual approval',
  );

  // allow-readonly MUST return null (NOT auto-approve!) for fetch, edit, execute
  for (const unsafeKind of ['fetch', 'edit', 'execute']) {
    const res = tryAutoApprovePermission(makeReq(unsafeKind), 'allow-readonly');
    assert.equal(
      res,
      null,
      `Expected allow-readonly to return null for "${unsafeKind}"`,
    );
  }

  // ask always returns null; allow-all approves execute
  assert.equal(tryAutoApprovePermission(makeReq('read'), 'ask'), null);
  assert.deepEqual(tryAutoApprovePermission(makeReq('execute'), 'allow-all'), {
    outcome: { outcome: 'selected', optionId: 'allow_once' },
  });
});

test('R3 F-02: api.respondSubagentPermission posts exact JSON payload to /api/subagents/:id/permission with Bearer token', async () => {
  const origFetch = globalThis.fetch;
  const origLocalStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const store = new Map<string, string>();
  const fakeStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: fakeStorage,
    configurable: true,
    writable: true,
  });

  const recorded: Array<{ url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method || 'GET');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    recorded.push({ url, method, headers, body });

    if (body.requestId === 'req_expired') {
      return new Response(JSON.stringify({ error: 'permission expired' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        ok: true,
        run: {
          id: url.includes('sub_2') ? 'sub_2' : 'sub/run 1',
          status: 'running',
          pendingPermission: null,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    saveToken('web_perm_secret_tok_987');

    // 1. With optionId & URL-encoded runId
    const res1 = await api.respondSubagentPermission('sub/run 1', 'req_42', 'allow', 'allow_once');
    assert.equal(res1.ok, true);
    assert.equal(res1.run.id, 'sub/run 1');
    assert.equal(res1.run.pendingPermission, null);

    // 2. Without optionId -> omitted from JSON body
    const res2 = await api.respondSubagentPermission('sub_2', 'req_43', 'reject');
    assert.equal(res2.ok, true);
    assert.equal(res2.run.id, 'sub_2');

    // 3. Error response surfaces server error message
    await assert.rejects(
      () => api.respondSubagentPermission('sub_3', 'req_expired', 'cancel'),
      /permission expired/,
    );

    assert.equal(recorded.length, 3);
    assert.equal(recorded[0].url, '/api/subagents/sub%2Frun%201/permission');
    assert.equal(recorded[0].method, 'POST');
    assert.equal(recorded[0].headers.Authorization, 'Bearer web_perm_secret_tok_987');
    assert.equal(recorded[0].headers['Content-Type'], 'application/json');
    assert.deepEqual(recorded[0].body, {
      requestId: 'req_42',
      decision: 'allow',
      optionId: 'allow_once',
    });

    assert.equal(recorded[1].url, '/api/subagents/sub_2/permission');
    assert.equal(recorded[1].method, 'POST');
    assert.equal(recorded[1].headers.Authorization, 'Bearer web_perm_secret_tok_987');
    assert.equal(recorded[1].headers['Content-Type'], 'application/json');
    assert.deepEqual(recorded[1].body, {
      requestId: 'req_43',
      decision: 'reject',
    });
    assert.equal('optionId' in recorded[1].body, false);

    assert.equal(recorded[2].url, '/api/subagents/sub_3/permission');
    assert.deepEqual(recorded[2].body, {
      requestId: 'req_expired',
      decision: 'cancel',
    });
  } finally {
    globalThis.fetch = origFetch;
    if (origLocalStorageDesc) {
      Object.defineProperty(globalThis, 'localStorage', origLocalStorageDesc);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
  }
});

test('R4 F-24: HttpAcpClient.connect() settles cleanly (< 500ms) when disconnect() is called mid-/start or mid-/events handshake', async () => {
  const origFetch = globalThis.fetch;

  const makeClient = () =>
    new HttpAcpClient('codex', 'tok_abort_handshake', {
      onSessionUpdate() {},
      async onRequestPermission() {
        return { outcome: { outcome: 'cancelled' } };
      },
      onDiag() {},
      onConnectionState() {},
    });

  try {
    // Phase 1: disconnect() called mid-/start handshake
    let startEntered!: () => void;
    const startEnteredP = new Promise<void>((r) => {
      startEntered = r;
    });
    let startSignalAborted = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/start')) {
        startEntered();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              startSignalAborted = true;
              reject(new Error('start aborted'));
            },
            { once: true },
          );
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const client1 = makeClient();
    const connectP1 = client1.connect();
    await startEnteredP;
    const tStart = Date.now();
    client1.disconnect();
    await assert.rejects(() => connectP1);
    const startElapsed = Date.now() - tStart;
    assert.equal(startSignalAborted, true, '/start fetch must receive lifecycleAbort signal');
    assert.ok(startElapsed < 500, `Expected mid-/start disconnect to settle < 500ms, took ${startElapsed}ms`);

    // Phase 2: disconnect() called mid-/events SSE handshake (previously left sseReady unsettled forever!)
    let eventsEntered!: () => void;
    const eventsEnteredP = new Promise<void>((r) => {
      eventsEntered = r;
    });
    let eventsSignalAborted = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/start')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/events')) {
        eventsEntered();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              eventsSignalAborted = true;
              reject(new Error('events aborted'));
            },
            { once: true },
          );
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const client2 = makeClient();
    const connectP2 = client2.connect();
    await eventsEnteredP;
    const tEvents = Date.now();
    client2.disconnect();
    await assert.rejects(() => connectP2, /连接已断开|aborted/);
    const eventsElapsed = Date.now() - tEvents;
    assert.equal(eventsSignalAborted, true, '/events fetch must receive sseAbort signal');
    assert.ok(eventsElapsed < 500, `Expected mid-/events disconnect to settle < 500ms, took ${eventsElapsed}ms`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('R4 F-07: tryAutoApprovePermission never approves disallow_once and prefers allow_once over allow_always', () => {
  const disallowOnlyReq: RequestPermissionRequest = {
    sessionId: 's_f07',
    toolCall: {
      toolCallId: 'tc_disallow',
      title: 'Read file',
      kind: 'read',
      locations: [{ path: '/tmp/ws/ok.ts' }],
    },
    options: [{ optionId: 'disallow_once', name: 'Disallow' } as any],
  };

  assert.equal(
    tryAutoApprovePermission(disallowOnlyReq, 'allow-readonly'),
    null,
    'allow-readonly must NEVER auto-approve disallow_once',
  );
  assert.equal(
    tryAutoApprovePermission(disallowOnlyReq, 'allow-all'),
    null,
    'allow-all must NEVER auto-approve disallow_once',
  );

  const alwaysFirstReq: RequestPermissionRequest = {
    sessionId: 's_f07',
    toolCall: {
      toolCallId: 'tc_order',
      title: 'Read file',
      kind: 'read',
      locations: [{ path: '/tmp/ws/ok.ts' }],
    },
    options: [
      { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
    ],
  };
  assert.deepEqual(tryAutoApprovePermission(alwaysFirstReq, 'allow-readonly'), {
    outcome: { outcome: 'selected', optionId: 'allow_once' },
  });
  assert.deepEqual(tryAutoApprovePermission(alwaysFirstReq, 'allow-all'), {
    outcome: { outcome: 'selected', optionId: 'allow_once' },
  });
});

test('R5 F-10: HttpAcpClient preserves in-flight RPCs on same-instanceId reconnect and fails in-flight RPCs + resets Last-Event-ID + triggers onBackendRestarted on new instanceId', async () => {
  const origFetch = globalThis.fetch;
  let eventsCalls = 0;
  const seenLastEventIds: Array<string | null> = [];
  const streams: Array<ReturnType<typeof sseStreamFromController>> = [];
  let resolveEventsCall2!: () => void;
  let resolveEventsCall3!: () => void;
  let resolveEventsCall4!: () => void;
  let resolvePromptRpcSent!: () => void;
  let resolveSameHubReadyConsumed!: () => void;
  const eventsCall2P = new Promise<void>((r) => {
    resolveEventsCall2 = r;
  });
  const eventsCall3P = new Promise<void>((r) => {
    resolveEventsCall3 = r;
  });
  const eventsCall4P = new Promise<void>((r) => {
    resolveEventsCall4 = r;
  });
  const promptRpcSentP = new Promise<void>((r) => {
    resolvePromptRpcSent = r;
  });
  const sameHubReadyConsumedP = new Promise<void>((r) => {
    resolveSameHubReadyConsumed = r;
  });
  let promptRpcId: string | number | null = null;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/start')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith('/events')) {
      eventsCalls += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenLastEventIds.push(headers['Last-Event-ID'] ?? null);
      const s = sseStreamFromController();
      streams.push(s);
      if (eventsCalls === 1) {
        s.push(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-epoch-1', lastSeq: 0 })}\n\n`);
      } else if (eventsCalls === 2) {
        // Same instanceId -> transient network blip (NOT a restart)
        s.push(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-epoch-1', lastSeq: 5 })}\n\n`);
        // Sentinel diag frame after ready proves HttpAcpClient.pumpLoop consumed ready BEFORE we assert (R7 F-19)
        s.push(
          `event: diag\ndata: ${JSON.stringify({ stream: 'lifecycle', text: 'same-hub-ready-consumed', ts: Date.now() })}\n\n`,
        );
        resolveEventsCall2();
      } else if (eventsCalls === 3) {
        // Different instanceId -> backend restarted / stopProvider created new EventHub!
        s.push(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-epoch-2', lastSeq: 0 })}\n\n`);
        resolveEventsCall3();
      } else if (eventsCalls === 4) {
        s.push(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-epoch-2', lastSeq: 0 })}\n\n`);
        resolveEventsCall4();
      }
      return new Response(s.stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (url.endsWith('/rpc')) {
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.method === 'initialize') {
        streams[0].push(
          `id: 5\nevent: acp\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} },
          })}\n\n`,
        );
      } else if (body.method === 'session/prompt') {
        promptRpcId = body.id;
        resolvePromptRpcSent();
      }
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  let backendRestartCount = 0;
  const client = new HttpAcpClient('codex', 'tok_f10', {
    onSessionUpdate() {},
    async onRequestPermission() {
      return { outcome: { outcome: 'cancelled' } };
    },
    onDiag(ev) {
      if (ev.text === 'same-hub-ready-consumed') {
        resolveSameHubReadyConsumed();
      }
    },
    onConnectionState() {},
    onBackendRestarted() {
      backendRestartCount += 1;
    },
  });

  try {
    await client.connect();
    assert.ok(client.conn);

    // Start an in-flight prompt request (will stay pending across transient network blip)
    const promptPromise = client.conn.prompt({
      sessionId: 's_live',
      prompt: [{ type: 'text', text: 'hello' }],
    });
    // Deterministic latch resolved when POST /rpc receives session/prompt (zero blind sleep, R7 F-19)
    await promptRpcSentP;
    assert.notEqual(promptRpcId, null);

    // 1. Transient SSE drop -> reconnects with SAME instanceId='hub-epoch-1'
    streams[0].close();
    await eventsCall2P;
    await sameHubReadyConsumedP;
    assert.equal(seenLastEventIds[1], '5', 'Same-instance reconnect must send Last-Event-ID=5');
    assert.equal(backendRestartCount, 0, 'Same-instance reconnect must NOT trigger onBackendRestarted');

    // 2. Backend restart SSE drop -> reconnects with NEW instanceId='hub-epoch-2'
    streams[1].close();
    await eventsCall3P;

    // In-flight prompt MUST reject immediately with synthetic -32603 restart error (bounded timeout prevents hang)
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
    assert.equal(backendRestartCount, 1, 'New instanceId must invoke onBackendRestarted once');

    // 3. Subsequent reconnect after restart MUST NOT carry stale Last-Event-ID='5'
    streams[2].close();
    await eventsCall4P;
    assert.equal(seenLastEventIds[3], null, 'After instanceId change, Last-Event-ID must be reset');
  } finally {
    client.disconnect();
    globalThis.fetch = origFetch;
  }
});

test('R5 F-14 & F-09 + R6 F-03 & F-05: pure subagent reducers are StrictMode-idempotent, enforce monotonic broadcastSeq, and handle summaryOnly safely', async () => {
  // 1. Exact F-14 repro: stale overlapping chunk must NEVER truncate newer output
  assert.equal(mergeChunkAtOffset('0123456789abcdefghij', 5, '56789'), '0123456789abcdefghij');
  assert.equal(mergeChunkAtOffset('0123456789abcdefghij', 20, 'XYZ'), '0123456789abcdefghijXYZ');
  // Overlapping extension still works
  assert.equal(mergeChunkAtOffset('Hello World', 6, 'World!'), 'Hello World!');
  // Identical repeat does not duplicate
  assert.equal(mergeChunkAtOffset('Hello World', 5, ' World'), 'Hello World');

  // 2. Monotonic broadcastSeq guards against stale SSE rolling back REST permission approval / status / output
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
      requestedAt: new Date().toISOString(),
    },
    output: '0123456789',
    thought: 't1',
    toolCalls: [{ name: 'write_file', status: 'running' }],
    createdAt: new Date().toISOString(),
  };

  let runs = applySubagentSnapshot([], [baseRun]);
  // R6 F-03 StrictMode double-invocation check on applySubagentSnapshot
  assert.deepEqual(applySubagentSnapshot([], [baseRun]), runs);
  assert.equal(runs[0].broadcastSeq, 5);

  // REST POST /permission succeeds with newer broadcastSeq=7, clearing pendingPermission & adding output
  const restApproved: SubagentRunRecord = {
    ...baseRun,
    broadcastSeq: 7,
    pendingPermission: null,
    output: '0123456789abcdefghij',
    toolCalls: [{ name: 'write_file', status: 'completed' }],
  };
  const runsAfterRecord1 = applySubagentRecord(runs, restApproved);
  const runsAfterRecord2 = applySubagentRecord(runs, restApproved);
  assert.deepEqual(runsAfterRecord2, runsAfterRecord1, 'applySubagentRecord must be StrictMode-idempotent');
  runs = runsAfterRecord2;
  assert.equal(runs[0].broadcastSeq, 7);
  assert.equal(runs[0].pendingPermission, null);
  assert.equal(runs[0].output, '0123456789abcdefghij');

  // Stale in-flight SSE delta (seq=6 < 7) MUST be rejected completely
  runs = applySubagentDelta(runs, {
    id: 'sub_r5_1',
    seq: 6,
    status: 'running',
    outputOffset: 5,
    outputDelta: '56789',
    pendingPermission: baseRun.pendingPermission,
    toolCalls: [{ name: 'write_file', status: 'running' }],
  });
  assert.equal(runs[0].pendingPermission, null, 'Stale SSE delta must NOT restore cleared pendingPermission');
  assert.equal(runs[0].output, '0123456789abcdefghij', 'Stale SSE delta must NOT truncate output');
  assert.equal(runs[0].toolCalls[0].status, 'completed', 'Stale SSE delta must NOT revert toolCalls');

  // R6 F-03 StrictMode double-invocation check on applySubagentDelta (must NOT drop delta or pendingPermission!)
  const delta8 = {
    id: 'sub_r5_1',
    seq: 8,
    status: 'running' as const,
    outputOffset: 20,
    outputDelta: 'XYZ',
    pendingPermission: baseRun.pendingPermission,
  };
  const prevRunsBeforeDelta8 = structuredClone(runs);
  const deltaCall1 = applySubagentDelta(runs, delta8);
  const deltaCall2 = applySubagentDelta(runs, delta8);
  assert.deepEqual(runs, prevRunsBeforeDelta8, 'applySubagentDelta must never mutate prevRuns');
  assert.deepEqual(deltaCall2, deltaCall1, 'applySubagentDelta must produce identical output on StrictMode double-call');
  runs = deltaCall2;
  assert.equal(runs[0].output, '0123456789abcdefghijXYZ');
  assert.equal(runs[0].outputLength, 23);
  assert.equal(runs[0].pendingPermission?.requestId, 'perm_1');
  assert.equal(runs[0].toolCalls[0].status, 'completed');
  assert.equal(runs[0].broadcastSeq, 8);

  // 3. Summary snapshot -> delta updates metadata -> on-demand detail hydrates at same seq -> summary refresh preserves hydrated detail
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

  // Delta while collapsed/summaryOnly updates outputLength without stuffing tail into output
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

  // On-demand GET /api/subagents/:id returns full record at same seq=4 -> MUST hydrate!
  const hydratedRecord: SubagentRunRecord = {
    ...baseRun,
    id: 'sub_sum_1',
    broadcastSeq: 4,
    output: 'A'.repeat(500) + 'TAIL_CHUNK',
    thought: 'T'.repeat(100),
    toolCalls: [{ name: 'read_file', status: 'completed' }],
    pendingPermission: null,
  };
  sumRuns = applySubagentRecord(sumRuns, hydratedRecord);
  assert.equal(sumRuns[0].summaryOnly, undefined);
  assert.equal(sumRuns[0].output.length, 510);

  // Subsequent summary refresh at same seq=4 preserves already-hydrated full detail
  sumRuns = applySubagentSnapshot(sumRuns, [{ ...summaryRun, broadcastSeq: 4, outputLength: 510 }]);
  assert.equal(sumRuns[0].summaryOnly, undefined);
  assert.equal(sumRuns[0].output.length, 510);

  // Newer summaryOnly snapshot on hydrated card keeps existing output (no blank flash) while marking summaryOnly=true
  sumRuns = applySubagentSnapshot(sumRuns, [{ ...summaryRun, broadcastSeq: 5, outputLength: 600 }]);
  assert.equal(sumRuns[0].summaryOnly, true);
  assert.equal(sumRuns[0].output.length, 510);

  // R6 F-05 & F-16: Hydration race checks exact output, outputLength, summaryOnly, and gap recovery
  let raceRuns = applySubagentSnapshot([], [
    { ...summaryRun, id: 'sub_race', broadcastSeq: 5, outputLength: 600 },
  ]);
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
  assert.equal(
    raceRuns[0].summaryOnly,
    true,
    'Incomplete hydration behind newer SSE seq MUST retain summaryOnly=true so truncated output is never locked in',
  );
  assert.equal(raceRuns[0].output, 'X'.repeat(600));
  assert.equal(raceRuns[0].output.length, 600);
  assert.equal(raceRuns[0].outputLength, 606);
  assert.equal(raceRuns[0].broadcastSeq, 7, 'Must preserve newer seq metadata');
  // Fresh GET at seq=7 with full 606 chars clears summaryOnly cleanly (and is StrictMode-idempotent)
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
  const raceHydrated1 = applySubagentRecord(raceRuns, freshSeq7);
  const raceHydrated2 = applySubagentRecord(raceRuns, freshSeq7);
  assert.deepEqual(raceHydrated2, raceHydrated1);
  raceRuns = raceHydrated2;
  assert.equal(raceRuns[0].summaryOnly, undefined);
  assert.equal(raceRuns[0].output, 'X'.repeat(600) + 'LIVE_7');
  assert.equal(raceRuns[0].outputLength, 606);

  // Subsequent contiguous delta seq=8 appends cleanly with ZERO dropped LIVE_7 and exact outputLength=612
  const deltaSeq8 = {
    id: 'sub_race',
    seq: 8,
    outputOffset: 606,
    outputDelta: 'LIVE_8',
    outputLength: 612,
  };
  const raceAfter8a = applySubagentDelta(raceRuns, deltaSeq8);
  const raceAfter8b = applySubagentDelta(raceRuns, deltaSeq8);
  assert.deepEqual(raceAfter8b, raceAfter8a);
  raceRuns = raceAfter8b;
  assert.equal(raceRuns[0].summaryOnly, undefined);
  assert.equal(raceRuns[0].output, 'X'.repeat(600) + 'LIVE_7LIVE_8');
  assert.equal(raceRuns[0].output.length, 612);
  assert.equal(raceRuns[0].outputLength, 612);

  // Gapped delta (offset > current output.length) on a hydrated card MUST re-mark summaryOnly=true & preserve outputLength
  const gappedRuns = applySubagentDelta(raceRuns, {
    id: 'sub_race',
    seq: 10,
    outputOffset: 618,
    outputDelta: 'LIVE_10',
    outputLength: 625,
  });
  assert.equal(gappedRuns[0].summaryOnly, true, 'Gapped delta must flag summaryOnly=true for full re-hydration');
  assert.equal(gappedRuns[0].outputLength, 625, 'outputLength must never regress below server length on gap');

  // Terminal hydration race (F-05): completed summary snapshot (seq=7, 620 chars) + older GET (seq=6, 600 chars)
  // must NOT permanently lock truncated output; refresh & follow-up GET at seq=7 recover exact 620 chars
  let termRuns = applySubagentSnapshot([], [
    {
      ...summaryRun,
      id: 'sub_term_race',
      status: 'completed',
      broadcastSeq: 7,
      output: '',
      outputLength: 620,
      summaryOnly: true,
    },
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

  // 4. Verify api.listSubagents(60, 'summary'), api.getSubagent(id), deleteSubagent, and clearFinishedSubagents URLs (F-26)
  const origFetch = globalThis.fetch;
  const origStorage = (globalThis as any).localStorage;
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requestedUrls.push(String(input));
    return new Response(JSON.stringify({ ok: true, cleared: 0, runs: [], run: hydratedRecord, options: {}, targets: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    saveToken('tok_summary_test');
    await api.listSubagents(60, 'summary');
    await api.getSubagent('sub_sum_1');
    await api.deleteSubagent('sub_sum_1');
    await api.clearFinishedSubagents();
    assert.deepEqual(requestedUrls, [
      '/api/subagents?limit=60&view=summary',
      '/api/subagents/sub_sum_1',
      '/api/subagents/sub_sum_1?view=summary',
      '/api/subagents/clear?view=summary',
    ]);
  } finally {
    globalThis.fetch = origFetch;
    (globalThis as any).localStorage = origStorage;
  }
});

test('R5 F-03: tryAutoApprovePermission never falls back to allow_always under allow-readonly while still allowing it under allow-all', () => {
  const onlyAlwaysTyped: RequestPermissionRequest = {
    sessionId: 's_r5_f03',
    toolCall: {
      toolCallId: 'tc_always_typed',
      title: 'Read file',
      kind: 'read',
      locations: [{ path: '/tmp/ws/ok.ts' }],
    },
    options: [{ optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' }],
  };
  assert.equal(
    tryAutoApprovePermission(onlyAlwaysTyped, 'allow-readonly'),
    null,
    'allow-readonly must return null when only kind="allow_always" is offered',
  );
  assert.deepEqual(tryAutoApprovePermission(onlyAlwaysTyped, 'allow-all'), {
    outcome: { outcome: 'selected', optionId: 'allow_always' },
  });

  const onlyAlwaysUntyped: RequestPermissionRequest = {
    sessionId: 's_r5_f03',
    toolCall: {
      toolCallId: 'tc_always_untyped',
      title: 'Search files',
      kind: 'search',
      locations: [{ path: '/tmp/ws/ok.ts' }],
    },
    options: [{ optionId: 'allow_always', name: 'Allow always' } as any],
  };
  assert.equal(
    tryAutoApprovePermission(onlyAlwaysUntyped, 'allow-readonly'),
    null,
    'allow-readonly must return null when only untyped optionId="allow_always" is offered',
  );
  assert.deepEqual(tryAutoApprovePermission(onlyAlwaysUntyped, 'allow-all'), {
    outcome: { outcome: 'selected', optionId: 'allow_always' },
  });

  // Claude/DSH old_string/new_string/edits payload & mutating tool name MUST NOT auto-approve under allow-readonly
  const editPayloadSpoof: RequestPermissionRequest = {
    sessionId: 's_r5_f03',
    toolCall: {
      toolCallId: 'tc_edit_spoof',
      title: 'Read file',
      kind: 'read',
      locations: [{ path: '/tmp/ws/a.ts' }],
      rawInput: { file_path: '/tmp/ws/a.ts', old_string: '1', new_string: '2' },
    },
    options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
  };
  assert.equal(tryAutoApprovePermission(editPayloadSpoof, 'allow-readonly'), null);

  const mutatingNameSpoof: RequestPermissionRequest = {
    sessionId: 's_r5_f03',
    toolCall: {
      toolCallId: 'tc_name_spoof',
      name: 'delete_file',
      title: 'Inspect',
      kind: 'read',
      locations: [{ path: '/tmp/ws/a.ts' }],
    } as any,
    options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
  };
  assert.equal(tryAutoApprovePermission(mutatingNameSpoof, 'allow-readonly'), null);
});

test('R7 F-01, F-04 & F-20: tryAutoApprovePermission rejects toolCall.toolName="deleteFile", toolCall.name="writeFile", unknown tools, and unknown rawInput keys under allow-readonly', () => {
  const allowOnceOpts = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' as const },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' as const },
  ];

  const rejectedCases: Array<{ label: string; toolCall: any }> = [
    {
      label: 'toolCall.toolName = deleteFile (camelCase)',
      toolCall: {
        toolCallId: 'tc_r7_1',
        toolName: 'deleteFile',
        title: 'Inspect',
        kind: 'read',
        rawInput: { path: '/tmp/ws/safe.ts' },
      },
    },
    {
      label: 'toolCall.name = writeFile (camelCase)',
      toolCall: {
        toolCallId: 'tc_r7_2',
        name: 'writeFile',
        title: 'Inspect',
        kind: 'read',
        rawInput: { path: '/tmp/ws/safe.ts' },
      },
    },
    {
      label: 'toolCall.toolName = delete_file (snake_case via toolName)',
      toolCall: {
        toolCallId: 'tc_r7_3',
        toolName: 'delete_file',
        title: 'Inspect',
        kind: 'read',
        locations: [{ path: '/tmp/ws/safe.ts' }],
      },
    },
    {
      label: 'unknown toolCall.name = customMutate (positive-allowlist fail-closed)',
      toolCall: {
        toolCallId: 'tc_r7_4',
        name: 'customMutate',
        title: 'Inspect',
        kind: 'read',
        rawInput: { path: '/tmp/ws/safe.ts' },
      },
    },
    {
      label: 'unknown rawInput key { unknownKey: 1 } on allowlisted readFile',
      toolCall: {
        toolCallId: 'tc_r7_5',
        name: 'readFile',
        title: 'Read file',
        kind: 'read',
        rawInput: { path: '/tmp/ws/safe.ts', unknownKey: 1 },
      },
    },
  ];

  for (const c of rejectedCases) {
    assert.equal(
      tryAutoApprovePermission(
        { sessionId: 's_r7_perm', toolCall: c.toolCall, options: allowOnceOpts },
        'allow-readonly',
      ),
      null,
      `F-04/F-20: allow-readonly MUST NOT auto-approve ${c.label}`,
    );
  }

  // Positive controls: allowlisted readonly toolName/name with safe read keys ARE auto-approved
  const validReadFile: RequestPermissionRequest = {
    sessionId: 's_r7_perm',
    toolCall: {
      toolCallId: 'tc_r7_ok_1',
      toolName: 'readFile',
      title: 'Read safe.ts',
      kind: 'read',
      rawInput: { path: '/tmp/ws/safe.ts', startLine: 1, endLine: 20 },
    } as any,
    options: allowOnceOpts,
  };
  assert.deepEqual(tryAutoApprovePermission(validReadFile, 'allow-readonly'), {
    outcome: { outcome: 'selected', optionId: 'allow_once' },
  });

  const validMixedCaseSearch: RequestPermissionRequest = {
    sessionId: 's_r7_perm',
    toolCall: {
      toolCallId: 'tc_r7_ok_2',
      name: 'searchFiles',
      title: 'Search workspace',
      kind: 'SEARCH' as any,
      rawInput: { path: '/tmp/ws', query: 'export' },
    } as any,
    options: allowOnceOpts,
  };
  assert.deepEqual(tryAutoApprovePermission(validMixedCaseSearch, 'allow-readonly'), {
    outcome: { outcome: 'selected', optionId: 'allow_once' },
  });
});

test('R7 F-21: saveToken evicts oldest acp_history:* entries when localStorage.setItem throws QuotaExceededError and succeeds', () => {
  const origStorage = (globalThis as any).localStorage;
  const store = new Map<string, string>();
  const evictedOrder: string[] = [];

  const totalBytes = () => {
    let sum = 0;
    for (const [k, v] of store.entries()) sum += k.length + v.length;
    return sum;
  };

  // Pre-seed: 1 unindexed legacy key + 3 indexed history keys (oldest -> newest) + 1 unrelated setting
  store.set('acp_history:p1:s_legacy', 'L'.repeat(120));
  store.set('acp_history:p1:s_old_1', 'A'.repeat(120));
  store.set('acp_history:p1:s_old_2', 'B'.repeat(120));
  store.set('acp_history:p1:s_newest', 'C'.repeat(40));
  store.set(
    HISTORY_INDEX_STORAGE_KEY,
    JSON.stringify(['acp_history:p1:s_old_1', 'acp_history:p1:s_old_2', 'acp_history:p1:s_newest']),
  );
  store.set('acp_ui_theme', 'dark');

  // Tight quota: writing token fails until s_legacy AND s_old_1 AND s_old_2 are evicted,
  // leaving room for s_newest + index + acp_ui_theme + token!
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

  const quotaStorage = {
    get length() {
      return store.size;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      const prevLen = store.has(k) ? k.length + (store.get(k)?.length ?? 0) : 0;
      if (totalBytes() - prevLen + k.length + v.length > maxBytes) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      store.set(k, v);
    },
    removeItem(k: string) {
      if (store.has(k) && k.startsWith('acp_history:')) {
        evictedOrder.push(k);
      }
      store.delete(k);
    },
  };

  (globalThis as any).localStorage = quotaStorage;
  try {
    saveToken('tok_r7_fresh_secret');
    assert.equal(getSavedToken(), 'tok_r7_fresh_secret', 'F-21: saveToken must succeed after evicting oldest histories');
    assert.deepEqual(
      evictedOrder,
      ['acp_history:p1:s_legacy', 'acp_history:p1:s_old_1', 'acp_history:p1:s_old_2'],
      'F-21: saveToken must evict unindexed legacy keys first, then oldest indexed acp_history:* entries',
    );
    assert.equal(store.has('acp_history:p1:s_newest'), true, 'Newest history entry should remain once quota is freed');
    assert.equal(store.get('acp_ui_theme'), 'dark', 'Unrelated localStorage keys must never be evicted');
    assert.deepEqual(
      JSON.parse(store.get(HISTORY_INDEX_STORAGE_KEY) || '[]'),
      ['acp_history:p1:s_newest'],
      'History index must be updated to remaining keys after eviction',
    );

    // Also verify saveLocalHistory enforces MAX_LOCAL_HISTORY_SESSIONS LRU cap and removeLocalHistory updates the index (F-17, F-21)
    store.clear();
    const unconstrainedStorage = {
      get length() {
        return store.size;
      },
      key(index: number) {
        return Array.from(store.keys())[index] ?? null;
      },
      getItem(k: string) {
        return store.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        store.set(k, v);
      },
      removeItem(k: string) {
        store.delete(k);
      },
    };
    (globalThis as any).localStorage = unconstrainedStorage;
    for (let i = 0; i < MAX_LOCAL_HISTORY_SESSIONS + 3; i++) {
      saveLocalHistory('p1', `sess_${i}`, [{ id: `m_${i}`, role: 'user', text: `msg_${i}`, ts: i }]);
    }
    assert.equal(loadLocalHistory('p1', 'sess_0').length, 0, 'Oldest history beyond LRU cap must be evicted');
    assert.equal(loadLocalHistory('p1', 'sess_2').length, 0, '3rd oldest history beyond LRU cap must be evicted');
    assert.equal(
      loadLocalHistory('p1', `sess_${MAX_LOCAL_HISTORY_SESSIONS + 2}`)[0]?.text,
      `msg_${MAX_LOCAL_HISTORY_SESSIONS + 2}`,
    );
    removeLocalHistory('p1', `sess_${MAX_LOCAL_HISTORY_SESSIONS + 2}`);
    assert.equal(loadLocalHistory('p1', `sess_${MAX_LOCAL_HISTORY_SESSIONS + 2}`).length, 0);
    const idxAfterRemove = JSON.parse(store.get(HISTORY_INDEX_STORAGE_KEY) || '[]') as string[];
    assert.equal(idxAfterRemove.includes(`acp_history:p1:sess_${MAX_LOCAL_HISTORY_SESSIONS + 2}`), false);
  } finally {
    (globalThis as any).localStorage = origStorage;
  }
});

test('R8 F-11: tools_mode with category="mode" resolves to 工具模式 & TOOLS_MODE_LABELS while genuine mode stays 权限模式', () => {
  // Exact payload emitted by server/src/direct-api.ts:buildConfigOptions()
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
  const legacyCachedToolsMode: ConfigOptionItem = {
    ...serverToolsModeOpt,
    category: 'tools_mode',
  };
  assert.equal(classifyConfigOption(legacyCachedToolsMode), 'tools_mode');
  assert.equal(getConfigLabel(legacyCachedToolsMode), '工具模式');
  assert.deepEqual(
    localizeChoice(legacyCachedToolsMode, { value: 'coding-agent', name: 'coding-agent' }),
    TOOLS_MODE_LABELS['coding-agent'],
  );

  // Genuine permission mode option still classifies as "mode" (权限模式)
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

  // Draft synthesized direct-api configOption aligns category="mode" with server/src/direct-api.ts
  const origStorage = (globalThis as any).localStorage;
  (globalThis as any).localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  try {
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
    const draftOpts = loadCachedConfigOptions('deepseek-direct', directProv);
    const draftTools = draftOpts.find((o) => o.id === 'tools_mode');
    assert.ok(draftTools, 'Direct-API draft configOptions must include tools_mode');
    assert.equal(draftTools.category, 'mode', 'Draft tools_mode category must align with direct-api.ts');
    assert.equal(classifyConfigOption(draftTools), 'tools_mode');
    assert.equal(getConfigLabel(draftTools), '工具模式');
  } finally {
    (globalThis as any).localStorage = origStorage;
  }
});

test('R8 F-08: runSetConfigOption bails fail-closed across await when provider, client, session, or request seq changes without mutating state or poisoning localStorage', async () => {
  const origStorage = (globalThis as any).localStorage;
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, String(v)),
    removeItem: (k: string) => store.delete(k),
  };

  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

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

  try {
    // 1. Provider switch A -> B mid-setSessionConfigOption (full nextOpts returned)
    const d1 = deferred<any>();
    const clientA = { conn: { setSessionConfigOption: () => d1.promise } };
    const clientB = { conn: { setSessionConfigOption: async () => ({ configOptions: provBOpts }) } };
    const clientRef: { current: { conn: any } | null } = { current: clientA };
    const activeProviderRef = { current: 'provA' };
    const activeSessionRef: { current: string | null } = { current: 'sessA' };
    const configOptionsRef = { current: provAOpts };
    const configReqSeqRef = { current: 0 };
    let renderedOpts = provAOpts;
    let busyId = '';
    const diags: string[] = [];

    const p1 = runSetConfigOption({
      configId: 'model',
      value: 'model-a2',
      source: 'configOption',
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
    assert.equal(busyId, 'model');

    // User switches to Provider B (with Provider B busy on its own config option)
    clientRef.current = clientB;
    activeProviderRef.current = 'provB';
    activeSessionRef.current = 'sessB';
    configOptionsRef.current = provBOpts;
    renderedOpts = provBOpts;
    busyId = 'tools_mode';

    // Stale RPC from Provider A now resolves with Provider A options
    d1.resolve({
      configOptions: [{ ...provAOpts[0], currentValue: 'model-a2' }],
    });
    await p1;

    assert.deepEqual(renderedOpts, provBOpts, 'Stale RPC must NOT overwrite Provider B configOptions');
    assert.equal(store.has('acp_config_cache:provA'), false, 'Stale RPC must NOT write provA cache after switch');
    assert.equal(store.has('acp_config_cache:provB'), false, 'Stale RPC must NOT write provB cache');
    assert.equal(busyId, 'tools_mode', 'Stale RPC finally must NOT clear Provider B configBusyId');
    assert.equal(diags.length, 0);

    // 2. Provider switch A -> B mid-legacyMode MUST NOT poison acp_config_cache:provA with Provider B options
    const dLegacyMode = deferred<void>();
    const clientALegacy = { conn: { setSessionMode: () => dLegacyMode.promise } };
    clientRef.current = clientALegacy;
    activeProviderRef.current = 'provA';
    activeSessionRef.current = 'sessA';
    configOptionsRef.current = provAOpts;
    renderedOpts = provAOpts;
    busyId = '';

    const pLegacy = runSetConfigOption({
      configId: 'mode',
      value: 'plan',
      source: 'legacyMode',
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

    clientRef.current = clientB;
    activeProviderRef.current = 'provB';
    activeSessionRef.current = 'sessB';
    configOptionsRef.current = provBOpts;
    renderedOpts = provBOpts;
    busyId = 'model';

    dLegacyMode.resolve();
    await pLegacy;

    assert.deepEqual(renderedOpts, provBOpts);
    assert.equal(
      store.has('acp_config_cache:provA'),
      false,
      'Stale legacyMode RPC must NOT copy Provider B options into acp_config_cache:provA',
    );
    assert.equal(busyId, 'model');

    // 3. Session switch S1 -> S2 on SAME provider + SAME client mid-RPC (and rejection in catch)
    const dErr = deferred<any>();
    const clientSame = { conn: { setSessionConfigOption: () => dErr.promise } };
    clientRef.current = clientSame;
    activeProviderRef.current = 'provA';
    activeSessionRef.current = 'sess_1';
    configOptionsRef.current = provAOpts;
    renderedOpts = provAOpts;
    busyId = '';

    const pErr = runSetConfigOption({
      configId: 'model',
      value: 'model-a2',
      source: 'configOption',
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

    // Switch to sess_2 before sess_1 RPC rejects
    activeSessionRef.current = 'sess_2';
    busyId = 'other_opt';
    dErr.reject(new Error('old session broken'));
    await pErr;

    assert.equal(diags.length, 0, 'Stale RPC rejection must NOT appendDiag on new session');
    assert.equal(busyId, 'other_opt', 'Stale RPC rejection must NOT clear busyId of new session');

    // 4. Out-of-order concurrent RPCs on SAME provider+session: slow req 1 must NOT roll back fast req 2
    const dSlow = deferred<any>();
    const dFast = deferred<any>();
    let callIdx = 0;
    const clientConcurrent = {
      conn: {
        setSessionConfigOption: () => (++callIdx === 1 ? dSlow.promise : dFast.promise),
      },
    };
    clientRef.current = clientConcurrent;
    activeProviderRef.current = 'provA';
    activeSessionRef.current = 'sess_same';
    configOptionsRef.current = provAOpts;
    renderedOpts = provAOpts;
    busyId = '';

    const pSlow = runSetConfigOption({
      configId: 'model',
      value: 'model-a1',
      source: 'configOption',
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
    const pFast = runSetConfigOption({
      configId: 'model',
      value: 'model-a2',
      source: 'configOption',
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

    dFast.resolve({ configOptions: [{ ...provAOpts[0], currentValue: 'model-a2' }] });
    await pFast;
    assert.equal(renderedOpts[0].currentValue, 'model-a2');
    assert.equal(busyId, '');

    dSlow.resolve({ configOptions: [{ ...provAOpts[0], currentValue: 'model-a1' }] });
    await pSlow;
    assert.equal(renderedOpts[0].currentValue, 'model-a2', 'Stale older RPC must NOT roll back newer RPC result');
    assert.equal(
      JSON.parse(store.get('acp_config_cache:provA') || '[]')[0]?.currentValue,
      'model-a2',
      'Cache must keep newer RPC value',
    );

    // 5. Draft mode (no active session) updates locally and writes cache synchronously
    store.clear();
    activeProviderRef.current = 'provDraft';
    activeSessionRef.current = null;
    configOptionsRef.current = provAOpts;
    renderedOpts = provAOpts;
    await runSetConfigOption({
      configId: 'model',
      value: 'model-a2',
      source: 'configOption',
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
    assert.equal(renderedOpts[0].currentValue, 'model-a2');
    assert.equal(JSON.parse(store.get('acp_config_cache:provDraft') || '[]')[0]?.currentValue, 'model-a2');

    // 6. Client reconnect on SAME providerId & SAME sessionId mid-legacyModel RPC bails fail-closed
    store.clear();
    const dLegacyModel = deferred<void>();
    const clientOld = { conn: { unstable_setSessionModel: () => dLegacyModel.promise } };
    const clientNew = { conn: { unstable_setSessionModel: async () => {} } };
    clientRef.current = clientOld;
    activeProviderRef.current = 'provA';
    activeSessionRef.current = 'sess_same';
    configOptionsRef.current = provAOpts;
    renderedOpts = provAOpts;
    busyId = '';

    const pLegacyModel = runSetConfigOption({
      configId: 'model',
      value: 'model-a2',
      source: 'legacyModel',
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

    // Backend restarted -> new client instance on same providerId + sessionId
    clientRef.current = clientNew;
    busyId = 'mode';
    dLegacyModel.resolve();
    await pLegacyModel;
    assert.equal(renderedOpts[0].currentValue, 'model-a1', 'Stale legacyModel on old client must NOT mutate state');
    assert.equal(store.has('acp_config_cache:provA'), false, 'Stale legacyModel on old client must NOT write cache');
    assert.equal(busyId, 'mode');

    // 7. Positive control: error on CURRENT client/provider/session DOES report appendDiag & clears busyId
    const clientFail = {
      conn: {
        setSessionConfigOption: async () => {
          throw new Error('unsupported model');
        },
      },
    };
    clientRef.current = clientFail;
    activeProviderRef.current = 'provA';
    activeSessionRef.current = 'sess_same';
    busyId = '';
    await runSetConfigOption({
      configId: 'model',
      value: 'bad-model',
      source: 'configOption',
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
    assert.equal(diags.length, 1);
    assert.ok(diags[0].includes('unsupported model'));
    assert.equal(busyId, '');
  } finally {
    (globalThis as any).localStorage = origStorage;
  }
});

test('R8 F-14: all session record async handlers & loadProviderSessions guard stale provider/client across await and never send closeSession to the wrong provider', async () => {
  const origFetch = globalThis.fetch;
  const origStorage = (globalThis as any).localStorage;
  const origWindow = (globalThis as any).window;

  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    get length() {
      return store.size;
    },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, String(v)),
    removeItem: (k: string) => store.delete(k),
  };
  (globalThis as any).window = { confirm: () => true };

  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  let nextFetchDeferred: ReturnType<typeof deferred<Response>> | null = null;
  globalThis.fetch = (async () => {
    assert.ok(nextFetchDeferred, 'Expected test to queue a deferred fetch response');
    const d = nextFetchDeferred;
    nextFetchDeferred = null;
    return await d.promise;
  }) as typeof fetch;

  const jsonResp = (payload: unknown, status = 200) =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const makeClient = (label: string) => {
    const closed: string[] = [];
    let listCalls = 0;
    let listDeferred: ReturnType<typeof deferred<any>> | null = null;
    let onListEntered: (() => void) | null = null;
    const client: SessionRecordClientLike = {
      initResult: {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          sessionCapabilities: { close: {}, list: {} } as any,
        },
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
      queueListDeferred: (d: ReturnType<typeof deferred<any>>, enteredCb?: () => void) => {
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
    const cwdInputRef = { current: '/tmp/ws' };
    const streamingRef = { current: false };
    const clientRef: { current: SessionRecordClientLike | null } = { current: cA.client };
    const showArchivedRef = { current: false };
    let sessions: SessionSummary[] = [{ sessionId: 'sessA', cwd: '/tmp/ws', title: 'Session A' }];
    let sessionStates: Record<string, SessionStateRecord> = {};
    const sessionStatesRef = { current: sessionStates };
    let resetCount = 0;
    const diags: string[] = [];
    const closedCallbacks: string[] = [];

    const setSessions: React.Dispatch<React.SetStateAction<SessionSummary[]>> = (updater) => {
      sessions = typeof updater === 'function' ? updater(sessions) : updater;
    };
    const setSessionStates: React.Dispatch<React.SetStateAction<Record<string, SessionStateRecord>>> = (updater) => {
      sessionStates = typeof updater === 'function' ? updater(sessionStates) : updater;
      sessionStatesRef.current = sessionStates;
    };

    const actions = createSessionRecordActions({
      activeProviderRef,
      activeSessionRef,
      cwdInputRef,
      streamingRef,
      clientRef,
      showArchivedRef,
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
      activeProviderRef,
      activeSessionRef,
      clientRef,
      setSessions,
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
    saveToken('tok_f14');

    // 1. archiveSession: provider switch mid-request leaves Prov B state untouched & does not reset active session
    {
      const h = makeHarness();
      const d = deferred<Response>();
      nextFetchDeferred = d;
      const p = h.actions.archiveSession(sessA);
      h.switchToProvB();
      d.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', status: 'archived' } } }));
      await p;
      assert.deepEqual(h.getStates(), h.provBStates, 'Stale archiveSession must NOT overwrite Prov B sessionStates');
      assert.equal(h.getResetCount(), 0);
      assert.equal(h.diags.length, 0);
    }

    // 2. unarchiveSession: provider switch mid-request (both resolve and error)
    {
      const h = makeHarness();
      const d = deferred<Response>();
      nextFetchDeferred = d;
      const p = h.actions.unarchiveSession(sessA);
      h.switchToProvB();
      d.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', status: 'active' } } }));
      await p;
      assert.deepEqual(h.getStates(), h.provBStates, 'Stale unarchiveSession must NOT overwrite Prov B sessionStates');

      // Error after switch must NOT appendDiag to Prov B
      const hErr = makeHarness();
      const dErr = deferred<Response>();
      nextFetchDeferred = dErr;
      const pErr = hErr.actions.unarchiveSession(sessA);
      hErr.switchToProvB();
      dErr.resolve(jsonResp({ error: 'boom' }, 500));
      await pErr;
      assert.equal(hErr.diags.length, 0, 'Stale unarchiveSession error must NOT pollute Prov B diag');
    }

    // 3. trashSession: provider switch mid-request
    {
      const h = makeHarness();
      const d = deferred<Response>();
      nextFetchDeferred = d;
      const p = h.actions.trashSession(sessA);
      h.switchToProvB();
      d.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', status: 'trashed' } } }));
      await p;
      assert.deepEqual(h.getStates(), h.provBStates, 'Stale trashSession must NOT overwrite Prov B sessionStates');
      assert.equal(h.getResetCount(), 0);
    }

    // 4. restoreSession: provider switch mid-request must NOT inject Prov A session into Prov B sessions!
    {
      const h = makeHarness();
      const d = deferred<Response>();
      nextFetchDeferred = d;
      const p = h.actions.restoreSession(sessA);
      h.switchToProvB();
      d.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', status: 'active' } } }));
      await p;
      assert.deepEqual(h.getStates(), h.provBStates, 'Stale restoreSession must NOT overwrite Prov B sessionStates');
      assert.deepEqual(h.getSessions(), h.provBSessions, 'Stale restoreSession must NOT insert Prov A session into Prov B');
    }

    // 5. purgeSession: provider switch mid-request cleans Prov A localHistory ONLY, never mutates Prov B or sends closeSession to clientB!
    {
      const h = makeHarness();
      saveLocalHistory('provA', 'sessA', [{ id: 'm1', role: 'user', text: 'secret A', ts: 1 }]);
      saveLocalHistory('provB', 'sessB', [{ id: 'm2', role: 'user', text: 'keep B', ts: 2 }]);
      const d = deferred<Response>();
      nextFetchDeferred = d;
      const p = h.actions.purgeSession(sessA);
      h.switchToProvB();
      d.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', status: 'purged' } } }));
      await p;

      assert.equal(loadLocalHistory('provA', 'sessA').length, 0, 'purgeSession must still clean captured provA local history');
      assert.equal(loadLocalHistory('provB', 'sessB').length, 1, 'provB local history must remain untouched');
      assert.deepEqual(h.getStates(), h.provBStates, 'Stale purgeSession must NOT overwrite Prov B sessionStates');
      assert.deepEqual(h.getSessions(), h.provBSessions, 'Stale purgeSession must NOT touch Prov B sessions');
      assert.deepEqual(h.cB.closed, [], 'Stale purgeSession MUST NEVER send closeSession to Provider B client!');
      assert.deepEqual(h.cA.closed, [], 'Stale purgeSession after switch must NOT invoke closeSession');
      assert.deepEqual(h.closedCallbacks, [], 'Stale purgeSession must NOT call onSessionClosed');
      assert.equal(h.getResetCount(), 0, 'Stale purgeSession must NOT reset Prov B active session');
    }

    // 5b. purgeSession: A -> B -> A client-instance reconnect mid-request must NOT send closeSession to new clientA2
    {
      const h = makeHarness();
      const cA2 = makeClient('A2');
      saveLocalHistory('provA', 'sessA', [{ id: 'm1', role: 'user', text: 'old A', ts: 1 }]);
      const d = deferred<Response>();
      nextFetchDeferred = d;
      const p = h.actions.purgeSession(sessA);
      // Same providerId 'provA', but new client instance cA2
      h.clientRef.current = cA2.client;
      d.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', status: 'purged' } } }));
      await p;

      assert.equal(loadLocalHistory('provA', 'sessA').length, 0);
      assert.deepEqual(cA2.closed, [], 'Stale purgeSession must NOT invoke closeSession on a replaced client instance');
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
      d.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', status: 'purged' } } }));
      await p;

      assert.equal(loadLocalHistory('provA', 'sessA').length, 0);
      assert.equal(h.getStates().sessA?.status, 'purged');
      assert.deepEqual(h.getSessions(), []);
      assert.deepEqual(h.cA.closed, ['A:sessA'], 'Current purgeSession MUST closeSession on captured client');
      assert.deepEqual(h.closedCallbacks, ['sessA']);
      assert.equal(h.getResetCount(), 1);
    }

    // 6. emptyTrash: provider switch mid-request cleans Prov A history ONLY, does NOT call onSessionClosed/closeSession/appendDiag on Prov B
    {
      const h = makeHarness();
      h.setSessionStates({ sessA: { sessionId: 'sessA', providerId: 'provA', status: 'trashed' } });
      saveLocalHistory('provA', 'sessA', [{ id: 'm1', role: 'user', text: 'trashed A', ts: 1 }]);
      const d = deferred<Response>();
      nextFetchDeferred = d;
      const p = h.actions.emptyTrash();
      h.switchToProvB();
      d.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', providerId: 'provA', status: 'purged' } } }));
      await p;

      assert.equal(loadLocalHistory('provA', 'sessA').length, 0, 'emptyTrash must still remove captured provA history');
      assert.deepEqual(h.getStates(), h.provBStates);
      assert.deepEqual(h.getSessions(), h.provBSessions);
      assert.deepEqual(h.cB.closed, [], 'Stale emptyTrash MUST NEVER send closeSession to Prov B');
      assert.deepEqual(h.closedCallbacks, [], 'Stale emptyTrash must NOT call onSessionClosed after provider switch');
      assert.equal(h.getResetCount(), 0);

      // emptyTrash error after switch must NOT appendDiag on Prov B
      const hErr = makeHarness();
      hErr.setSessionStates({ sessA: { sessionId: 'sessA', providerId: 'provA', status: 'trashed' } });
      const dErr = deferred<Response>();
      nextFetchDeferred = dErr;
      const pErr = hErr.actions.emptyTrash();
      hErr.switchToProvB();
      dErr.resolve(jsonResp({ error: 'trash failed' }, 500));
      await pErr;
      assert.equal(hErr.diags.length, 0, 'Stale emptyTrash error must NOT pollute Prov B diag');

      // emptyTrash positive control (same provider + same client)
      const hOk = makeHarness();
      hOk.setSessionStates({ sessA: { sessionId: 'sessA', providerId: 'provA', status: 'trashed' } });
      saveLocalHistory('provA', 'sessA', [{ id: 'm1', role: 'user', text: 'trashed A', ts: 1 }]);
      const dOk = deferred<Response>();
      nextFetchDeferred = dOk;
      const pOk = hOk.actions.emptyTrash();
      dOk.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', providerId: 'provA', status: 'purged' } } }));
      await pOk;
      assert.equal(loadLocalHistory('provA', 'sessA').length, 0);
      assert.equal(hOk.getStates().sessA?.status, 'purged');
      assert.deepEqual(hOk.getSessions(), []);
      assert.deepEqual(hOk.cA.closed, ['A:sessA']);
      assert.deepEqual(hOk.closedCallbacks, ['sessA']);
      assert.equal(hOk.getResetCount(), 1);
    }

    // 7. loadProviderSessions: switching provider during getSessionStates bails BEFORE calling listSessions!
    {
      const h = makeHarness();
      const dStates = deferred<Response>();
      nextFetchDeferred = dStates;
      const p = h.actions.loadProviderSessions(
        'provA',
        h.cA.client,
        h.cA.client.initResult!,
        () => h.clientRef.current === h.cA.client,
      );
      h.switchToProvB();
      dStates.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', status: 'archived' } } }));
      await p;

      assert.deepEqual(h.getStates(), h.provBStates, 'Stale loadProviderSessions must NOT overwrite Prov B states');
      assert.equal(
        h.cA.getListCalls(),
        0,
        'Stale loadProviderSessions must bail out BEFORE firing listSessions on stale client',
      );
    }

    // 7b. loadProviderSessions: switching provider mid-listSessions (deterministic latch) leaves Prov B sessions untouched
    {
      const h = makeHarness();
      const dStates = deferred<Response>();
      const dList = deferred<any>();
      const listEntered = deferred<void>();
      h.cA.queueListDeferred(dList, () => listEntered.resolve());
      nextFetchDeferred = dStates;
      const p = h.actions.loadProviderSessions(
        'provA',
        h.cA.client,
        h.cA.client.initResult!,
        () => h.clientRef.current === h.cA.client,
      );
      dStates.resolve(jsonResp({ states: { sessA: { sessionId: 'sessA', status: 'active' } } }));
      await listEntered.promise;
      assert.equal(h.cA.getListCalls(), 1, 'listSessions must be in-flight before switching provider');
      h.switchToProvB();
      dList.resolve({ sessions: [{ sessionId: 'staleA', cwd: '/tmp/a', title: 'Stale A' }] });
      await p;

      assert.deepEqual(h.getSessions(), h.provBSessions, 'Stale listSessions must NOT overwrite Prov B sessions');
    }
  } finally {
    globalThis.fetch = origFetch;
    (globalThis as any).localStorage = origStorage;
    (globalThis as any).window = origWindow;
  }
});

test('R9 F-10: HttpAcpClient stops reconnecting immediately on permanent HTTP 404/403/401/410 and disconnect() prevents reconnect/restart', async () => {
  const origFetch = globalThis.fetch;

  // Case 1: Active SSE stream closes (provider deleted), first reconnect gets HTTP 404 -> MUST disconnect immediately after 1 404 attempt (NEVER enter reconnecting loop!)
  {
    let eventsCalls = 0;
    let firstSse!: ReturnType<typeof sseStreamFromController>;
    const connStates: Array<{ state: string; detail?: string }> = [];
    let resolveTerminalOrRetry!: () => void;
    const terminalOrRetryP = new Promise<void>((r) => {
      resolveTerminalOrRetry = r;
    });
    let restartCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/start')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/events')) {
        eventsCalls += 1;
        if (eventsCalls === 1) {
          firstSse = sseStreamFromController();
          return new Response(firstSse.stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return new Response(JSON.stringify({ error: 'Provider deleted' }), { status: 404 });
      }
      if (url.endsWith('/rpc')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.method === 'initialize') {
          firstSse.push(
            `id: 1\nevent: acp\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} },
            })}\n\n`,
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const client = new HttpAcpClient('deleted-prov', 'tok_404', {
      onSessionUpdate() {},
      async onRequestPermission() {
        return { outcome: { outcome: 'cancelled' } };
      },
      onDiag() {},
      onConnectionState(state, detail) {
        connStates.push({ state, detail });
        if (
          eventsCalls >= 2 &&
          (state === 'disconnected' || (state === 'reconnecting' && detail?.includes('404')))
        ) {
          resolveTerminalOrRetry();
        }
      },
      onBackendRestarted() {
        restartCount += 1;
      },
    });

    try {
      await client.connect();
      assert.equal(eventsCalls, 1);
      // Simulate provider deleted -> server closes SSE stream, next /events returns 404
      firstSse.close();
      await terminalOrRetryP;

      assert.equal(eventsCalls, 2, 'Must attempt /events only ONCE after disconnect and stop immediately on 404');
      assert.equal(restartCount, 0);
      const after404 = connStates[connStates.length - 1];
      assert.equal(
        after404.state,
        'disconnected',
        `F-10: HTTP 404 on /events must transition to disconnected (not infinite reconnecting), got ${JSON.stringify(after404)}`,
      );
      assert.match(after404.detail || '', /HTTP 404/);
      assert.equal(
        connStates.some((s) => s.state === 'reconnecting' && (s.detail || '').includes('404')),
        false,
        'F-10: HTTP 404 must NEVER schedule a reconnect backoff',
      );
    } finally {
      client.disconnect();
      globalThis.fetch = origFetch;
    }
  }

  // Case 2: Initial /events returning 401/403/404/410 fails immediately on 1st attempt and reports disconnected
  for (const status of [401, 403, 404, 410] as const) {
    let eventsCalls = 0;
    const connStates: Array<{ state: string; detail?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/start')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/events')) {
        eventsCalls += 1;
        return new Response('err', { status });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const client = new HttpAcpClient(`perm-err-${status}`, 'tok_err', {
      onSessionUpdate() {},
      async onRequestPermission() {
        return { outcome: { outcome: 'cancelled' } };
      },
      onDiag() {},
      onConnectionState(state, detail) {
        connStates.push({ state, detail });
      },
    });

    try {
      await assert.rejects(() => client.connect(), new RegExp(`HTTP ${status}`));
      assert.equal(eventsCalls, 1, `HTTP ${status} must stop after exactly 1 /events attempt`);
      assert.equal(
        connStates[connStates.length - 1]?.state,
        'disconnected',
        `HTTP ${status} must report disconnected state`,
      );
    } finally {
      client.disconnect();
      globalThis.fetch = origFetch;
    }
  }

  // Case 3: Calling disconnect() before server closes SSE stream (stop/delete active provider) produces ZERO reconnects and ZERO onBackendRestarted
  {
    let eventsCalls = 0;
    let firstSse!: ReturnType<typeof sseStreamFromController>;
    let restartCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/start')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/events')) {
        eventsCalls += 1;
        firstSse = sseStreamFromController();
        return new Response(firstSse.stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (url.endsWith('/rpc')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.method === 'initialize') {
          firstSse.push(
            `id: 1\nevent: ready\ndata: ${JSON.stringify({ instanceId: 'hub_1', lastSeq: 0 })}\n\n` +
              `id: 2\nevent: acp\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} },
              })}\n\n`,
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const client = new HttpAcpClient('stopped-prov', 'tok_stop', {
      onSessionUpdate() {},
      async onRequestPermission() {
        return { outcome: { outcome: 'cancelled' } };
      },
      onDiag() {},
      onConnectionState() {},
      onBackendRestarted() {
        restartCount += 1;
      },
    });

    try {
      await client.connect();
      assert.equal(eventsCalls, 1);
      client.disconnect();
      firstSse.close();
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(eventsCalls, 1, 'Disconnected client must NEVER reconnect /events after server closes hub');
      assert.equal(restartCount, 0, 'Disconnected client must NEVER fire onBackendRestarted');
    } finally {
      client.disconnect();
      globalThis.fetch = origFetch;
    }
  }
});

test('R10 F-04: HttpAcpClient.connect() aborts SSE stream, clears conn, and emits disconnected with zero reconnects when initialize fails', async () => {
  const origFetch = globalThis.fetch;

  // Case 1: POST /rpc returns HTTP 500 during initialize
  {
    let eventsCalls = 0;
    let eventsSignal: AbortSignal | undefined;
    let firstSse!: ReturnType<typeof sseStreamFromController>;
    let restartCount = 0;
    const connStates: Array<{ state: string; detail?: string }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/start')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/events')) {
        eventsCalls += 1;
        eventsSignal = init?.signal ?? undefined;
        firstSse = sseStreamFromController();
        firstSse.push(`id: 1\nevent: ready\ndata: ${JSON.stringify({ instanceId: 'hub_f04_1', lastSeq: 0 })}\n\n`);
        return new Response(firstSse.stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (url.endsWith('/rpc')) {
        return new Response(JSON.stringify({ error: 'init boom' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const client = new HttpAcpClient('broken-init-500', 'tok_f04', {
      onSessionUpdate() {},
      async onRequestPermission() {
        return { outcome: { outcome: 'cancelled' } };
      },
      onDiag() {},
      onConnectionState(state, detail) {
        connStates.push({ state, detail });
      },
      onBackendRestarted() {
        restartCount += 1;
      },
    });

    try {
      await assert.rejects(() => client.connect(), /HTTP 500|init boom/);
      assert.equal(eventsCalls, 1);
      assert.equal(eventsSignal?.aborted, true, 'F-04: /events SSE AbortSignal MUST be aborted immediately on initialize failure');
      assert.equal(client.conn, null, 'F-04: client.conn MUST be cleared on initialize failure');
      assert.equal(client.initResult, null, 'F-04: client.initResult MUST remain null');
      assert.equal(
        connStates.some((s) => s.state === 'connected'),
        false,
        `F-04: failed initialize MUST NEVER emit connected, got ${JSON.stringify(connStates)}`,
      );
      assert.equal(
        connStates[connStates.length - 1]?.state,
        'disconnected',
        `F-04: final state after failed initialize MUST be disconnected, got ${JSON.stringify(connStates)}`,
      );

      // Closing the underlying SSE stream must NEVER trigger reconnect or flip UI back to connected
      firstSse.close();
      await new Promise<void>((r) => setImmediate(r));
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(eventsCalls, 1, 'F-04: MUST NOT reconnect /events after failed initialize');
      assert.equal(restartCount, 0);
      assert.equal(connStates.some((s) => s.state === 'reconnecting' || s.state === 'connected'), false);
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // Case 2: JSON-RPC error response for initialize also tears down SSE fail-closed
  {
    let eventsCalls = 0;
    let eventsSignal: AbortSignal | undefined;
    let firstSse!: ReturnType<typeof sseStreamFromController>;
    const connStates: Array<{ state: string; detail?: string }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/start')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/events')) {
        eventsCalls += 1;
        eventsSignal = init?.signal ?? undefined;
        firstSse = sseStreamFromController();
        return new Response(firstSse.stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (url.endsWith('/rpc')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.method === 'initialize') {
          firstSse.push(
            `id: 1\nevent: acp\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              error: { code: -32603, message: 'protocol handshake failed' },
            })}\n\n`,
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const client = new HttpAcpClient('broken-init-rpc-err', 'tok_f04_rpc', {
      onSessionUpdate() {},
      async onRequestPermission() {
        return { outcome: { outcome: 'cancelled' } };
      },
      onDiag() {},
      onConnectionState(state, detail) {
        connStates.push({ state, detail });
      },
    });

    try {
      await assert.rejects(() => client.connect(), /protocol handshake failed/);
      assert.equal(eventsSignal?.aborted, true, 'F-04: JSON-RPC initialize error MUST abort SSE stream');
      assert.equal(client.conn, null);
      assert.equal(connStates[connStates.length - 1]?.state, 'disconnected');
      firstSse.close();
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(eventsCalls, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // Case 3: POST /rpc HTTP 403 during initialize aborts SSE and preserves HTTP 403 detail
  {
    let eventsSignal: AbortSignal | undefined;
    let firstSse!: ReturnType<typeof sseStreamFromController>;
    const connStates: Array<{ state: string; detail?: string }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/start')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/events')) {
        eventsSignal = init?.signal ?? undefined;
        firstSse = sseStreamFromController();
        return new Response(firstSse.stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (url.endsWith('/rpc')) {
        return new Response(JSON.stringify({ error: 'provider disabled' }), { status: 403 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const client = new HttpAcpClient('broken-init-403', 'tok_f04_403', {
      onSessionUpdate() {},
      async onRequestPermission() {
        return { outcome: { outcome: 'cancelled' } };
      },
      onDiag() {},
      onConnectionState(state, detail) {
        connStates.push({ state, detail });
      },
    });

    try {
      await assert.rejects(() => client.connect(), /HTTP 403/);
      assert.equal(eventsSignal?.aborted, true, 'F-04: HTTP 403 initialize failure MUST abort SSE stream');
      assert.equal(client.conn, null);
      const lastState = connStates[connStates.length - 1];
      assert.equal(lastState?.state, 'disconnected');
      assert.match(lastState?.detail || '', /HTTP 403/);
    } finally {
      firstSse.close();
      globalThis.fetch = origFetch;
    }
  }
});

test('R10 F-09: prompt failure cancels only failed-session pendingPerms and onBackendRestarted clears all stale pendingPerms', async () => {
  const pendingPermsRef = { current: [] as PendingPermission[] };
  let permState: PendingPermission[] = [];
  let setPermCalls = 0;
  const setPendingPerms = (next: PendingPermission[]) => {
    setPermCalls += 1;
    permState = next;
  };
  const permSeqRef = { current: 0 };

  const makePermReq = (sessionId: string, toolCallId: string): RequestPermissionRequest => ({
    sessionId,
    toolCall: { toolCallId, title: `Run ${toolCallId}`, kind: 'execute' },
    options: [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
    ],
  });

  // Enqueue 2 permissions for sess_crashed and 1 permission for unrelated sess_other
  const permA1 = enqueuePendingPermission(
    makePermReq('sess_crashed', 'tc_a1'),
    pendingPermsRef,
    setPendingPerms,
    permSeqRef,
  );
  const permA2 = enqueuePendingPermission(
    makePermReq('sess_crashed', 'tc_a2'),
    pendingPermsRef,
    setPendingPerms,
    permSeqRef,
  );
  const permB1 = enqueuePendingPermission(
    makePermReq('sess_other', 'tc_b1'),
    pendingPermsRef,
    setPendingPerms,
    permSeqRef,
  );
  let permB1Settled = false;
  void permB1.then(() => {
    permB1Settled = true;
  });
  assert.equal(pendingPermsRef.current.length, 3);
  assert.equal(permState.length, 3);

  // 1. Simulate handleSend where client.conn.prompt rejects (e.g. stdio CLI crashed mid-approval)
  let messages: ChatTurnItem[] = [];
  let streaming = false;
  let promptText = 'run tests';
  let flushed = 0;
  const clientRef: {
    current: { conn: { prompt: () => Promise<{ stopReason: string }> } } | null;
  } = {
    current: {
      conn: {
        prompt: async () => {
          throw new Error('stdio CLI exited unexpectedly');
        },
      },
    },
  };
  const activeSessionRef = { current: 'sess_crashed' as string | null };
  const streamingRef = { current: false };
  const selectingSessionRef = { current: false };
  const sendSeqRef = { current: 0 };
  const promptTextRef = { current: promptText };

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
    setStreamingState: (next) => {
      streaming = next;
      streamingRef.current = next;
    },
    setMessages: (updater) => {
      messages = typeof updater === 'function' ? updater(messages) : updater;
    },
    flushStreamingDeltas: () => {
      flushed += 1;
    },
    createSessionOnAgent: async () => 'sess_crashed',
    autoTitleSession: () => {},
  });

  assert.deepEqual(
    await permA1,
    { outcome: { outcome: 'cancelled' } },
    'F-09: first stale pendingPerm for failed session MUST resolve cancelled',
  );
  assert.deepEqual(
    await permA2,
    { outcome: { outcome: 'cancelled' } },
    'F-09: second stale pendingPerm for failed session MUST resolve cancelled',
  );
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(permB1Settled, false, 'F-09: unrelated session pendingPerm MUST remain untouched');
  assert.equal(pendingPermsRef.current.length, 1);
  assert.equal(pendingPermsRef.current[0].sessionId, 'sess_other');
  assert.equal(permState.length, 1);
  assert.equal(permState[0].sessionId, 'sess_other');
  assert.equal(streaming, false);
  assert.equal(flushed, 1);
  assert.ok(messages.some((m) => m.role === 'system' && m.text.includes('stdio CLI exited unexpectedly')));

  // 2. Simulate onBackendRestarted -> MUST cancel & remove ALL remaining pendingPerms across all sessions
  const permC1 = enqueuePendingPermission(
    makePermReq('sess_third', 'tc_c1'),
    pendingPermsRef,
    setPendingPerms,
    permSeqRef,
  );
  const liveSessionIdsRef = { current: new Set(['sess_other', 'sess_third']) };
  const diags: DiagEvent[] = [];
  let reconnectCalls = 0;
  streaming = true;
  streamingRef.current = true;

  const cancelledCount = handleBackendRestarted({
    pendingPermsRef,
    setPendingPerms,
    liveSessionIdsRef,
    setStreamingState: (next) => {
      streaming = next;
      streamingRef.current = next;
    },
    appendDiag: (ev) => diags.push(ev),
    reconnect: () => {
      reconnectCalls += 1;
    },
  });

  assert.equal(cancelledCount, 2);
  assert.deepEqual(
    await permB1,
    { outcome: { outcome: 'cancelled' } },
    'F-09: onBackendRestarted MUST cancel sess_other pendingPerm',
  );
  assert.deepEqual(
    await permC1,
    { outcome: { outcome: 'cancelled' } },
    'F-09: onBackendRestarted MUST cancel sess_third pendingPerm',
  );
  assert.deepEqual(pendingPermsRef.current, []);
  assert.deepEqual(permState, []);
  assert.equal(liveSessionIdsRef.current.size, 0);
  assert.equal(streaming, false);
  assert.equal(reconnectCalls, 1);
  assert.ok(diags.some((d) => d.stream === 'lifecycle' && d.text.includes('重启')));

  // Idempotent no-op when queue is empty
  const callsBeforeNoop = setPermCalls;
  assert.equal(cancelPendingPermissions(pendingPermsRef, setPendingPerms), 0);
  assert.equal(setPermCalls, callsBeforeNoop, 'Empty cancelPendingPermissions must not fire redundant setState');

  // 3. Positive control: user explicitly approves a permission and prompt succeeds
  const permOk = enqueuePendingPermission(
    makePermReq('sess_ok', 'tc_ok'),
    pendingPermsRef,
    setPendingPerms,
    permSeqRef,
  );
  activeSessionRef.current = 'sess_ok';
  promptText = 'hello';
  promptTextRef.current = promptText;
  messages = [];
  clientRef.current = {
    conn: {
      prompt: async () => {
        pendingPermsRef.current[0]?.resolve('allow_once');
        messages = [
          ...messages,
          { id: 'a_ok', role: 'assistant', text: 'done', ts: Date.now() },
        ];
        return { stopReason: 'end_turn' };
      },
    },
  };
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
    setStreamingState: (next) => {
      streaming = next;
      streamingRef.current = next;
    },
    setMessages: (updater) => {
      messages = typeof updater === 'function' ? updater(messages) : updater;
    },
    flushStreamingDeltas: () => {},
    createSessionOnAgent: async () => 'sess_ok',
    autoTitleSession: () => {},
  });
  assert.deepEqual(await permOk, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  assert.deepEqual(pendingPermsRef.current, []);
  assert.equal(messages[messages.length - 1]?.stopReason, 'end_turn');

  // 4. Audit Finding 2a (F-09 cross-session isolation): resolvePendingPermissionForSession resolves ONLY active session's prompt
  const permOther = enqueuePendingPermission(
    makePermReq('sess_other', 'tc_other'),
    pendingPermsRef,
    setPendingPerms,
    permSeqRef,
  );
  let otherSettled = false;
  void permOther.then(() => {
    otherSettled = true;
  });
  const permActive = enqueuePendingPermission(
    makePermReq('sess_active', 'tc_active'),
    pendingPermsRef,
    setPendingPerms,
    permSeqRef,
  );
  assert.equal(
    resolvePendingPermissionForSession(pendingPermsRef, 'sess_active', 'allow_once'),
    true,
  );
  assert.deepEqual(await permActive, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(otherSettled, false, 'Resolving sess_active must NEVER touch sess_other at queue head');
  cancelPendingPermissions(pendingPermsRef, setPendingPerms);

  // 5. Audit Finding 2b (F-08 wait=true drawer sync + normal end_turn finally cleanup):
  const permSub1 = enqueuePendingPermission(
    makePermReq('sess_sub', 'run_42:req_1'),
    pendingPermsRef,
    setPendingPerms,
    permSeqRef,
  );
  const permSub2 = enqueuePendingPermission(
    makePermReq('sess_sub', 'run_42:req_2'),
    pendingPermsRef,
    setPendingPerms,
    permSeqRef,
  );
  // Drawer approves req_1 and advances to req_2 -> req_1 immediately cancelled mid-turn while req_2 stays active!
  assert.equal(syncSubagentPermission(pendingPermsRef, setPendingPerms, 'run_42', 'req_2'), 1);
  assert.deepEqual(await permSub1, { outcome: { outcome: 'cancelled' } });
  const remainingIds = (
    pendingPermsRef.current as Array<{ toolCall: { toolCallId: string } }>
  ).map((p) => p.toolCall.toolCallId);
  assert.deepEqual(remainingIds, ['run_42:req_2']);
  // Normal prompt completion (`end_turn`) clears any remaining orphaned bridged prompt in finally!
  activeSessionRef.current = 'sess_sub';
  promptText = 'finish';
  promptTextRef.current = promptText;
  clientRef.current = {
    conn: {
      prompt: async () => ({ stopReason: 'end_turn' }),
    },
  };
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
    setStreamingState: (next) => {
      streaming = next;
      streamingRef.current = next;
    },
    setMessages: (updater) => {
      messages = typeof updater === 'function' ? updater(messages) : updater;
    },
    flushStreamingDeltas: () => {},
    createSessionOnAgent: async () => 'sess_sub',
    autoTitleSession: () => {},
  });
  assert.deepEqual(await permSub2, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(pendingPermsRef.current, []);
});

test('R10 F-06: splitStableMarkdownBlocks freezes completed blocks monotonically without bounce and preserves unclosed/nested/tilde fences', () => {
  // 1. Multi-paragraph streaming: completed paragraphs freeze cleanly with zero boundary bounce & 100% invariant values
  assert.deepEqual(splitStableMarkdownBlocks(''), { stableBlocks: [], activeTail: '' });
  assert.deepEqual(splitStableMarkdownBlocks('First'), { stableBlocks: [], activeTail: 'First' });
  assert.deepEqual(splitStableMarkdownBlocks('First\n'), { stableBlocks: [], activeTail: 'First\n' });
  // Ending right on \n\n MUST NOT bounce First back into activeTail
  assert.deepEqual(splitStableMarkdownBlocks('First\n\n'), {
    stableBlocks: ['First'],
    activeTail: '',
  });
  assert.deepEqual(splitStableMarkdownBlocks('First\n\nS'), {
    stableBlocks: ['First'],
    activeTail: 'S',
  });
  assert.deepEqual(splitStableMarkdownBlocks('First\n\nSecond\n\n'), {
    stableBlocks: ['First', 'Second'],
    activeTail: '',
  });
  assert.deepEqual(splitStableMarkdownBlocks('First\n\nSecond\n\nThird'), {
    stableBlocks: ['First', 'Second'],
    activeTail: 'Third',
  });

  // Verify monotonic freeze & strict value invariance across streaming 40 paragraphs chunk-by-chunk
  const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: body text`);
  let streamed = '';
  let prevStable: string[] = [];
  for (const para of paragraphs) {
    for (const piece of [para.slice(0, 6), para.slice(6), '\n', '\n']) {
      streamed += piece;
      const { stableBlocks } = splitStableMarkdownBlocks(streamed);
      assert.ok(
        stableBlocks.length >= prevStable.length,
        `F-06: stableBlocks shrunk from ${prevStable.length} to ${stableBlocks.length} (boundary bounce!)`,
      );
      for (let i = 0; i < prevStable.length; i += 1) {
        assert.equal(stableBlocks[i], prevStable[i], `F-06: stableBlocks[${i}] mutated across streaming chunk`);
      }
      prevStable = stableBlocks;
    }
  }
  assert.equal(prevStable.length, 40);

  // 2. Unclosed fenced code block containing blank lines MUST NEVER split mid-fence
  const openCode = 'Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;';
  assert.deepEqual(splitStableMarkdownBlocks(openCode), {
    stableBlocks: ['Intro'],
    activeTail: '```ts\nconst a = 1;\n\nconst b = 2;',
  });

  // Closing fence without following blank line stays in activeTail
  const closedNoBlank = `${openCode}\n\`\`\``;
  assert.deepEqual(splitStableMarkdownBlocks(closedNoBlank), {
    stableBlocks: ['Intro'],
    activeTail: '```ts\nconst a = 1;\n\nconst b = 2;\n```',
  });
  assert.deepEqual(splitStableMarkdownBlocks(`${closedNoBlank}\n`), {
    stableBlocks: ['Intro'],
    activeTail: '```ts\nconst a = 1;\n\nconst b = 2;\n```\n',
  });

  // Once followed by a blank line, the closed fence freezes cleanly into stableBlocks
  assert.deepEqual(splitStableMarkdownBlocks(`${closedNoBlank}\n\n`), {
    stableBlocks: ['Intro', '```ts\nconst a = 1;\n\nconst b = 2;\n```'],
    activeTail: '',
  });
  assert.deepEqual(splitStableMarkdownBlocks(`${closedNoBlank}\n\nOutro`), {
    stableBlocks: ['Intro', '```ts\nconst a = 1;\n\nconst b = 2;\n```'],
    activeTail: 'Outro',
  });

  // Unclosed code fence renders directly as a code segment (never mis-rendered as prose headings/lists/blockquotes)
  assert.deepEqual(
    splitMarkdownBlockSegments('```python\n# not a heading\n\n> not a quote\n- not a list'),
    [
      {
        kind: 'code',
        lang: 'python',
        code: '# not a heading\n\n> not a quote\n- not a list',
        closed: false,
      },
    ],
  );

  // 3. Nested/longer 4-backtick fence containing 3-backtick example + blank lines
  const nestedOpen = '````md\nExample:\n```ts\nconst x = 1;\n\nconst y = 2;\n```\n\nStill inside 4-tick fence';
  assert.deepEqual(splitStableMarkdownBlocks(nestedOpen), {
    stableBlocks: [],
    activeTail: nestedOpen,
  });
  const nestedClosed = `${nestedOpen}\n\`\`\`\`   \n\nAfter nested`;
  assert.deepEqual(splitStableMarkdownBlocks(nestedClosed), {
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

  // 4. Tilde fences (with up to 3 leading spaces, inner backticks & blank lines)
  const tildeOpen = '   ~~~sh\necho "```"\n\necho done';
  assert.deepEqual(splitStableMarkdownBlocks(tildeOpen), {
    stableBlocks: [],
    activeTail: tildeOpen,
  });
  const tildeClosed = `${tildeOpen}\n   ~~~~\t\n\nAfter tilde`;
  assert.deepEqual(splitStableMarkdownBlocks(tildeClosed), {
    stableBlocks: [`${tildeOpen}\n   ~~~~\t`],
    activeTail: 'After tilde',
  });
  assert.deepEqual(splitMarkdownBlockSegments(`${tildeOpen}\n   ~~~~\t`), [
    {
      kind: 'code',
      lang: 'sh',
      code: 'echo "```"\n\necho done',
      closed: true,
    },
  ]);

  // 5. CommonMark edge cases: inline backticks & 4-space indent do NOT open fences; CRLF splits cleanly
  assert.deepEqual(splitStableMarkdownBlocks('```inline```\n\nNext'), {
    stableBlocks: ['```inline```'],
    activeTail: 'Next',
  });
  assert.deepEqual(splitStableMarkdownBlocks('Use ``` in prose\n\nNext'), {
    stableBlocks: ['Use ``` in prose'],
    activeTail: 'Next',
  });
  assert.deepEqual(splitStableMarkdownBlocks('    ```ts\n\nNext'), {
    stableBlocks: ['    ```ts'],
    activeTail: 'Next',
  });
  assert.deepEqual(splitStableMarkdownBlocks('Para 1\r\n\r\nPara 2'), {
    stableBlocks: ['Para 1'],
    activeTail: 'Para 2',
  });
});
