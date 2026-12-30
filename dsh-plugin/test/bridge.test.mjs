import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AcpBridgeClient,
  AcpBridgeHttpError,
  DEFAULT_LOCAL_AGENTS,
  candidateProviderIds,
  expandHomePath,
  isTerminalStatus,
  mergeChunkAtOffset,
  normalizeBaseUrl,
} from '../lib/client.js';

function startMockBridgeServer({ token = 'test_token_1234567890' } = {}) {
  const makeProvider = (id, name, command, args, { enabled = true, available = true, notes = '' } = {}) => ({
    id,
    kind: 'stdio',
    name,
    command,
    args,
    enabled,
    notes,
    status: {
      running: false,
      pid: null,
      startedAt: null,
      lastError: null,
      detectedBinary: available ? `/mock/bin/${command}` : null,
      available,
      sseSubscribers: 0,
      lastSeq: 0,
    },
  });

  const providers = [
    makeProvider('agy', 'Antigravity CLI (agy)', 'agy', ['acp'], { notes: 'Antigravity' }),
    makeProvider('codex', 'Codex', 'codex-acp', []),
    makeProvider('claude-code', 'Claude Code', 'claude-agent-acp', []),
    makeProvider('devin', 'Devin', 'devin', ['acp'], { available: false }),
    makeProvider('cursor', 'Cursor Agent', 'agent', ['acp'], { enabled: false }),
  ];

  const runs = new Map();
  const snapshotOverrides = new Map();
  const sseClients = new Set();
  const sseClientRunIds = new WeakMap();
  const cancelledIds = [];
  const cancelWaiters = [];
  const sseWaiters = [];
  const activeSseWaiters = [];
  const permissionResponses = [];
  const capabilityRequests = [];
  const sseRequests = [];
  let sseConnectCount = 0;
  let seq = 1;

  const sendJson = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const flushWaiters = (list, predicate, value) => {
    for (let i = list.length - 1; i >= 0; i--) {
      if (predicate(list[i])) list.splice(i, 1)[0].resolve(value);
    }
  };

  const enqueueWaiter = (list, target, label, timeoutMs = 4000) =>
    new Promise((resWait, rejWait) => {
      const timer = setTimeout(() => {
        const idx = list.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) list.splice(idx, 1);
        rejWait(new Error(`Timed out waiting for ${label}`));
      }, timeoutMs);
      const wrappedResolve = (value) => {
        clearTimeout(timer);
        resWait(value);
      };
      list.push({ target, resolve: wrappedResolve });
    });

  const broadcastEvent = (event, payload) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      if (!res.writableEnded && !res.destroyed) res.write(frame);
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const method = req.method || 'GET';

    if (method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true, name: 'acp-bridge-server', version: '0.3.0',
        uptimeSec: 12, port: 0, host: '127.0.0.1', activePlugins: 8, runningSubagents: 0,
      });
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, { error: 'invalid token' });
    }

    const readBody = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      return raw ? JSON.parse(raw) : {};
    };

    if (method === 'GET' && url.pathname === '/api/providers') {
      return sendJson(res, 200, { providers, defaultProviderId: 'agy' });
    }

    const probeMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/probe$/);
    if (method === 'POST' && probeMatch) {
      const id = decodeURIComponent(probeMatch[1]);
      return sendJson(res, 200, {
        ok: true, elapsedMs: 42, kind: 'stdio', detectedBinary: `/mock/bin/${id}`,
        initializeResult: { protocolVersion: 1 }, stderr: [],
      });
    }

    const capMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/capabilities$/);
    if (method === 'GET' && capMatch) {
      const id = decodeURIComponent(capMatch[1]);
      const refresh = url.searchParams.get('refresh') === '1';
      capabilityRequests.push({ id, refresh });
      return sendJson(res, 200, {
        ok: true,
        capabilities: {
          providerId: id, kind: 'stdio', available: true, detectedBinary: `/mock/bin/${id}`,
          models: [{ id: 'model-fast', name: 'Fast Model' }, { id: 'model-deep', name: 'Deep Model', description: 'Reasoning' }],
          currentModel: 'model-fast',
          efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }],
          defaultEffort: 'high',
          modes: [{ id: 'read-only', name: 'Read Only' }],
          currentMode: 'read-only',
          probedAt: new Date().toISOString(),
        },
      });
    }

    if (method === 'POST' && url.pathname === '/api/subagents/spawn') {
      const body = await readBody();
      const id = `sub_mock_${seq++}`;
      const record = {
        id, role: body.role || 'mock', task: body.task, providerId: body.providerId,
        providerKind: 'stdio', model: body.model, cwd: body.cwd || '/tmp',
        readonly: Boolean(body.readonly), permissionMode: body.permissionMode, approvalMode: body.approvalMode,
        pendingPermission: null, status: 'queued', output: '', thought: '', toolCalls: [],
        error: null, createdAt: new Date().toISOString(), startedAt: null, finishedAt: null, durationMs: null,
      };
      runs.set(id, record);
      return sendJson(res, 201, { ok: true, run: record, runs: [record] });
    }

    if (method === 'GET' && url.pathname === '/api/subagents/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const runIdFilter = url.searchParams.get('runId');
      sseClients.add(res);
      sseClientRunIds.set(res, runIdFilter);
      sseConnectCount += 1;
      sseRequests.push({ rawUrl: req.url || '', runId: runIdFilter, format: url.searchParams.get('format') });
      const snapshotRuns =
        runIdFilter && snapshotOverrides.has(runIdFilter)
          ? snapshotOverrides.get(runIdFilter)
          : runIdFilter
            ? runs.has(runIdFilter) ? [runs.get(runIdFilter)] : []
            : Array.from(runs.values());
      res.write(`event: snapshot\ndata: ${JSON.stringify({ runs: snapshotRuns })}\n\n`);
      res.flushHeaders?.();
      flushWaiters(sseWaiters, (w) => sseConnectCount >= w.target, sseConnectCount);
      flushWaiters(activeSseWaiters, (w) => sseClients.size === w.target, sseClients.size);
      const onSseClosed = () => {
        if (sseClients.delete(res)) flushWaiters(activeSseWaiters, (w) => sseClients.size === w.target, sseClients.size);
      };
      req.on('close', onSseClosed);
      res.on('close', onSseClosed);
      return;
    }

    const subMatch = url.pathname.match(/^\/api\/subagents\/([^/]+)(?:\/([^/]+))?$/);
    if (subMatch) {
      const id = decodeURIComponent(subMatch[1]);
      const action = subMatch[2] || '';
      const rec = runs.get(id);
      if (!rec) return sendJson(res, 404, { error: 'not found' });
      if (!action && method === 'GET') return sendJson(res, 200, { ok: true, run: rec });
      if (action === 'cancel' && method === 'POST') {
        cancelledIds.push(id);
        rec.status = 'cancelled';
        rec.error = 'cancelled by caller';
        rec.finishedAt = new Date().toISOString();
        broadcastEvent('subagent', rec);
        flushWaiters(cancelWaiters, (w) => w.target === id, id);
        return sendJson(res, 200, { ok: true, run: rec });
      }
      if (action === 'permission' && method === 'POST') {
        const body = await readBody();
        permissionResponses.push({ runId: id, requestId: body.requestId, decision: body.decision, optionId: body.optionId });
        rec.pendingPermission = null;
        broadcastEvent('subagent', rec);
        return sendJson(res, 200, { ok: true, run: rec });
      }
    }

    return sendJson(res, 404, { error: 'unknown route' });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        token,
        cancelledIds,
        permissionResponses,
        capabilityRequests,
        sseRequests,
        get sseConnectCount() { return sseConnectCount; },
        get activeSseSubscribers() { return sseClients.size; },
        waitForSseSubscriber: (minCount = 1, timeoutMs = 4000) =>
          sseConnectCount >= minCount ? Promise.resolve(sseConnectCount) : enqueueWaiter(sseWaiters, minCount, `SSE #${minCount}`, timeoutMs),
        waitForActiveSseSubscribers: (expectedCount, timeoutMs = 4000) =>
          sseClients.size === expectedCount
            ? Promise.resolve(sseClients.size)
            : enqueueWaiter(activeSseWaiters, expectedCount, `activeSseSubscribers === ${expectedCount}`, timeoutMs),
        emitRunState(id, patch) {
          const rec = runs.get(id);
          if (!rec) throw new Error(`Unknown mock run id: ${id}`);
          Object.assign(rec, patch);
          broadcastEvent('subagent', rec);
          return rec;
        },
        emitRunDelta: (delta) => broadcastEvent('subagent_delta', delta),
        async writeRawSseChunks(chunks, { endAfter = false, delayMs = 8, runId } = {}) {
          for (const res of Array.from(sseClients)) {
            if (res.writableEnded || res.destroyed) continue;
            if (runId !== undefined && sseClientRunIds.get(res) !== runId) continue;
            res.socket?.setNoDelay(true);
            for (const chunk of chunks) {
              if (res.writableEnded || res.destroyed) break;
              const ok = res.write(chunk);
              if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
              else if (!ok) await new Promise((r) => res.once('drain', r));
              else await new Promise((r) => setImmediate(r));
            }
            if (endAfter && !res.writableEnded && !res.destroyed) res.end();
          }
        },
        closeSseStreams() {
          for (const res of Array.from(sseClients)) {
            sseClients.delete(res);
            if (!res.writableEnded && !res.destroyed) res.end();
          }
          flushWaiters(activeSseWaiters, (w) => sseClients.size === w.target, sseClients.size);
        },
        deleteRun: (id) => runs.delete(id),
        setSnapshotOverride: (id, customRuns) => snapshotOverrides.set(id, customRuns),
        awaitCancel: (id, timeoutMs = 4000) =>
          cancelledIds.includes(id) ? Promise.resolve(id) : enqueueWaiter(cancelWaiters, id, `cancel of ${id}`, timeoutMs),
        close: () =>
          new Promise((done) => {
            for (const c of sseClients) c.end();
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

test('AcpBridgeClient helpers, auth errors, alias resolution, capabilities, SSE lifecycle, and permission responses', async () => {
  assert.equal(normalizeBaseUrl('http://127.0.0.1:12345///'), 'http://127.0.0.1:12345');
  assert.throws(() => normalizeBaseUrl('ftp://127.0.0.1:12345'));
  assert.throws(() => normalizeBaseUrl('   '));
  assert.equal(expandHomePath('~'), os.homedir());
  assert.equal(expandHomePath('~/foo/token'), path.join(os.homedir(), 'foo/token'));
  assert.equal(expandHomePath('/abs/path'), '/abs/path');
  assert.equal(isTerminalStatus('completed'), true);
  assert.equal(isTerminalStatus('failed'), true);
  assert.equal(isTerminalStatus('cancelled'), true);
  assert.equal(isTerminalStatus('running'), false);
  assert.equal(isTerminalStatus('queued'), false);
  assert.deepEqual(DEFAULT_LOCAL_AGENTS, ['codex-acp', 'agy', 'gemini', 'claude', 'devin', 'cursor']);
  assert.deepEqual(candidateProviderIds('codex-acp'), ['codex-acp', 'codex']);
  assert.deepEqual(candidateProviderIds('gemini'), ['gemini', 'gemini-cli']);
  assert.deepEqual(candidateProviderIds('claude'), ['claude', 'claude-code']);
  assert.deepEqual(candidateProviderIds('agy'), ['agy', 'antigravity']);
  assert.deepEqual(candidateProviderIds('cursor'), ['cursor', 'cursor-agent']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-bridge-sse-'));
  const tokenFile = path.join(tmpDir, 'token');
  const mock = await startMockBridgeServer({ token: 'file_secret_token_999' });
  fs.writeFileSync(tokenFile, 'file_secret_token_999\n', 'utf8');

  try {
    // Invalid token surfaces 401 auth error
    const badClient = new AcpBridgeClient({ baseUrl: mock.url, token: 'wrong_token' });
    await assert.rejects(
      () => badClient.listProviders(),
      (err) => err instanceof AcpBridgeHttpError && err.category === 'auth' && err.status === 401,
    );

    const client = new AcpBridgeClient({ baseUrl: mock.url, tokenEnv: 'NON_EXISTENT_TEST_TOKEN_ENV', tokenFile });
    assert.equal((await client.health()).ok, true);
    assert.equal((await client.listProviders()).providers.length, 5);

    // Alias 'claude' resolves to 'claude-code'
    const probe = await client.probeProvider('claude');
    assert.equal(probe.ok, true);
    assert.equal(probe.detectedBinary, '/mock/bin/claude-code');

    // Capabilities lookup with and without refresh=1
    const caps1 = await client.getProviderCapabilities('codex');
    assert.equal(caps1.providerId, 'codex');
    assert.equal(caps1.models.length, 2);
    assert.equal(caps1.defaultEffort, 'high');
    assert.equal((await client.getProviderCapabilities('codex', { refresh: true })).currentModel, 'model-fast');
    assert.deepEqual(mock.capabilityRequests, [{ id: 'codex', refresh: false }, { id: 'codex', refresh: true }]);

    // Deterministic SSE lifecycle
    const spawned = await client.spawnSubagent({ providerId: 'claude', task: 'summarize repo', cwd: '/tmp', readonly: false });
    assert.equal(spawned.providerId, 'claude-code');
    assert.equal(spawned.status, 'queued');

    const updates = [];
    const waitPromise = client.waitSubagent(spawned.id, { timeoutMs: 5000, onUpdate: (rec) => updates.push(rec.status) });
    await mock.waitForSseSubscriber(1);
    assert.equal(mock.sseConnectCount, 1);

    mock.emitRunState(spawned.id, { status: 'running', output: 'Hello from claude-code: ' });
    mock.emitRunState(spawned.id, {
      status: 'completed',
      output: 'Hello from claude-code: summarize repo',
      finishedAt: new Date().toISOString(),
      durationMs: 55,
    });

    const done = await waitPromise;
    assert.equal(done.status, 'completed');
    assert.equal(done.output, 'Hello from claude-code: summarize repo');
    assert.ok(updates.includes('running'));
    assert.equal(updates[updates.length - 1], 'completed');

    // respondPermission round-trip
    assert.ok(await client.respondPermission(spawned.id, 'perm_req_1', 'allow', 'allow_once'));
    assert.deepEqual(mock.permissionResponses, [
      { runId: spawned.id, requestId: 'perm_req_1', decision: 'allow', optionId: 'allow_once' },
    ]);

    // Unavailable / disabled / missing provider errors
    await assert.rejects(
      () => client.spawnSubagent({ providerId: 'devin', task: 'hello', cwd: '/tmp' }),
      (err) => err instanceof AcpBridgeHttpError && err.message.includes('currently unavailable'),
    );
    await assert.rejects(
      () => client.spawnSubagent({ providerId: 'cursor', task: 'hello', cwd: '/tmp' }),
      (err) => err instanceof AcpBridgeHttpError && err.message.includes('disabled'),
    );
    await assert.rejects(
      () => client.spawnSubagent({ providerId: 'nonexistent', task: 'hello', cwd: '/tmp' }),
      (err) => err instanceof AcpBridgeHttpError && err.status === 404,
    );
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AcpBridgeClient resolveToken enforces priority (explicit > env > file) and mtimeMs cache', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-bridge-tok-'));
  const tokenFile = path.join(tmpDir, 'token');
  const envKey = 'ACP_BRIDGE_TEST_PRIORITY_TOKEN';
  const prevEnv = process.env[envKey];

  try {
    fs.writeFileSync(tokenFile, 'from_file_v1\n', 'utf8');
    process.env[envKey] = 'from_env_secret';

    const explicitClient = new AcpBridgeClient({
      baseUrl: 'http://127.0.0.1:12345', token: 'from_explicit_secret', tokenEnv: envKey, tokenFile,
    });
    assert.equal(explicitClient.resolveToken(), 'from_explicit_secret');

    const envClient = new AcpBridgeClient({ baseUrl: 'http://127.0.0.1:12345', tokenEnv: envKey, tokenFile });
    assert.equal(envClient.resolveToken(), 'from_env_secret');

    // Fallback to file token cached by mtimeMs
    delete process.env[envKey];
    const fixedTime = new Date(1_700_000_000_000);
    fs.utimesSync(tokenFile, fixedTime, fixedTime);
    assert.equal(envClient.resolveToken(), 'from_file_v1');

    // Same mtimeMs -> cache hit
    fs.writeFileSync(tokenFile, 'from_file_v2_same_mtime\n', 'utf8');
    fs.utimesSync(tokenFile, fixedTime, fixedTime);
    assert.equal(envClient.resolveToken(), 'from_file_v1');

    // Newer mtimeMs -> cache invalidates
    const newer = new Date(fixedTime.getTime() + 5000);
    fs.writeFileSync(tokenFile, 'from_file_v3_new_mtime\n', 'utf8');
    fs.utimesSync(tokenFile, newer, newer);
    assert.equal(envClient.resolveToken(), 'from_file_v3_new_mtime');

    // Unlink -> cache clears
    fs.unlinkSync(tokenFile);
    assert.equal(envClient.resolveToken(), '');
  } finally {
    if (prevEnv === undefined) delete process.env[envKey];
    else process.env[envKey] = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AcpBridgeClient parses truly async multi-chunk, split UTF-8, CRLF, multi-line, and trailing-EOF SSE frames (F-33, F-43)', async () => {
  const mock = await startMockBridgeServer({ token: 'chunk_token_123456' });
  try {
    const client = new AcpBridgeClient({ baseUrl: mock.url, token: 'chunk_token_123456' });
    const run = await client.spawnSubagent({ providerId: 'codex', task: 'multi-chunk test', cwd: '/tmp' });

    const outputs = [];
    const waitPromise = client.waitSubagent(run.id, {
      timeoutMs: 5000,
      onUpdate: (rec) => { if (rec.output) outputs.push(rec.output); },
    });
    await mock.waitForSseSubscriber(1);

    const utf8RunningText = 'chunk-one-中文🚀';
    const utf8FailedText = 'partial-结束🔥';
    const runningLines = JSON.stringify({ ...run, status: 'running', output: utf8RunningText }, null, 2).split('\n');
    const failedPayload = JSON.stringify({
      ...run, status: 'failed', output: utf8FailedText, error: 'simulated remote error',
      finishedAt: new Date().toISOString(), durationMs: 25,
    });

    // Split line boundaries AND multi-byte UTF-8 chars (3-byte CJK & 4-byte Emoji) across TCP writes
    const multiDataBuf = Buffer.from(runningLines.map((l) => `data: ${l}`).join('\r\n'), 'utf8');
    const cjkOffset = multiDataBuf.indexOf(Buffer.from('中文🚀', 'utf8'));
    assert.ok(cjkOffset > 0);
    const failedBuf = Buffer.from(failedPayload, 'utf8');
    const fireOffset = failedBuf.indexOf(Buffer.from('🔥', 'utf8'));
    assert.ok(fireOffset > 0);

    // Omit trailing '\n\n' on final frame and end stream immediately to prove F-43 EOF flush
    await mock.writeRawSseChunks(
      [
        Buffer.from(': keepalive ping\r\n\r\n', 'utf8'),
        Buffer.from('event: sub', 'utf8'),
        Buffer.from('agent\r\n', 'utf8'),
        multiDataBuf.subarray(0, cjkOffset + 1),
        multiDataBuf.subarray(cjkOffset + 1, cjkOffset + 8),
        multiDataBuf.subarray(cjkOffset + 8),
        Buffer.from('\r\n\r\n', 'utf8'),
        Buffer.from('event: subagent\ndata: ', 'utf8'),
        failedBuf.subarray(0, fireOffset + 2),
        failedBuf.subarray(fireOffset + 2),
      ],
      { endAfter: true, delayMs: 8 },
    );

    const settled = await waitPromise;
    assert.equal(settled.status, 'failed');
    assert.equal(settled.output, utf8FailedText);
    assert.equal(settled.output.includes('\uFFFD'), false, 'Split UTF-8 emoji must decode without U+FFFD');
    assert.equal(settled.error, 'simulated remote error');
    assert.ok(outputs.includes(utf8RunningText));
  } finally {
    await mock.close();
  }
});

test('waitSubagent handles clean SSE EOF backoff, HTTP/snapshot 404 fail-fast, timeoutMs auto-cancel, and AbortSignal cancel (F-17, R4 F-12)', async () => {
  const mock = await startMockBridgeServer({ token: 'lifecycle_token_123' });
  try {
    const client = new AcpBridgeClient({ baseUrl: mock.url, token: 'lifecycle_token_123' });

    // 1. Clean SSE EOF backs off (~500ms, no busy-spin) and recovers cleanly
    const run1 = await client.spawnSubagent({ providerId: 'agy', task: 'clean eof', cwd: '/tmp' });
    const wait1 = client.waitSubagent(run1.id, { timeoutMs: 6000 });
    await mock.waitForSseSubscriber(1);
    const eofAt = Date.now();
    mock.closeSseStreams();

    await mock.waitForSseSubscriber(2);
    const reconnectDelayMs = Date.now() - eofAt;
    assert.ok(reconnectDelayMs >= 350, `Expected clean-EOF backoff >= 350ms, got ${reconnectDelayMs}ms`);
    assert.equal(mock.sseConnectCount, 2);

    mock.emitRunState(run1.id, { status: 'completed', output: 'recovered after EOF', finishedAt: new Date().toISOString(), durationMs: 100 });
    const done1 = await wait1;
    assert.equal(done1.status, 'completed');
    assert.equal(done1.output, 'recovered after EOF');

    // 2. HTTP 404 after SSE drop fails fast instead of waiting out timeoutMs (F-17)
    const run2 = await client.spawnSubagent({ providerId: 'agy', task: 'disappear 404', cwd: '/tmp' });
    const t404 = Date.now();
    const wait2 = client.waitSubagent(run2.id, { timeoutMs: 10_000 });
    await mock.waitForSseSubscriber(mock.sseConnectCount + 1);
    mock.deleteRun(run2.id);
    mock.closeSseStreams();
    await assert.rejects(() => wait2, (err) => err instanceof AcpBridgeHttpError && err.status === 404);
    assert.ok(Date.now() - t404 < 2000, 'Expected HTTP 404 fail-fast < 2000ms');

    // 3. event: snapshot omitting target runId (empty [] or different runId) throws 404 immediately (R4 F-12)
    const runEmpty = await client.spawnSubagent({ providerId: 'codex', task: 'empty snapshot', cwd: '/tmp' });
    mock.setSnapshotOverride(runEmpty.id, []);
    const tSnap1 = Date.now();
    await assert.rejects(
      () => client.waitSubagent(runEmpty.id, { timeoutMs: 10_000 }),
      (err) => err instanceof AcpBridgeHttpError && err.status === 404 && err.category === 'http',
    );
    assert.ok(Date.now() - tSnap1 < 1000, 'Expected immediate 404 on empty snapshot');

    const runOther = await client.spawnSubagent({ providerId: 'codex', task: 'other run', cwd: '/tmp' });
    const runMissing = await client.spawnSubagent({ providerId: 'codex', task: 'missing run', cwd: '/tmp' });
    mock.setSnapshotOverride(runMissing.id, [runOther]);
    const tSnap2 = Date.now();
    await assert.rejects(
      () => client.waitSubagent(runMissing.id, { timeoutMs: 10_000 }),
      (err) => err instanceof AcpBridgeHttpError && err.status === 404 && err.category === 'http',
    );
    assert.ok(Date.now() - tSnap2 < 1000, 'Expected immediate 404 when snapshot lacks target runId');

    // 4. timeoutMs auto-cancels remote subagent deterministically (mount rejects BEFORE awaiting SSE)
    const timeoutRun = await client.spawnSubagent({ providerId: 'agy', task: 'timeout me', cwd: '/tmp' });
    const beforeTimeoutSse = mock.sseConnectCount;
    const waitTimeout = client.waitSubagent(timeoutRun.id, { timeoutMs: 300 });
    const timeoutCheck = assert.rejects(() => waitTimeout, (err) => err instanceof AcpBridgeHttpError && err.category === 'timeout');
    await mock.waitForSseSubscriber(beforeTimeoutSse + 1);
    await timeoutCheck;
    await mock.awaitCancel(timeoutRun.id);
    assert.ok(mock.cancelledIds.includes(timeoutRun.id));

    // 5. AbortSignal aborts wait deterministically and cancelSubagent settles via latch
    const abortRun = await client.spawnSubagent({ providerId: 'agy', task: 'abort me', cwd: '/tmp' });
    const ac = new AbortController();
    const beforeAbortSse = mock.sseConnectCount;
    const waitAbort = client.waitSubagent(abortRun.id, { signal: ac.signal, timeoutMs: 5000 });
    const abortCheck = assert.rejects(() => waitAbort, (err) => err instanceof AcpBridgeHttpError && err.category === 'aborted');
    await mock.waitForSseSubscriber(beforeAbortSse + 1);
    ac.abort();
    assert.equal((await client.cancelSubagent(abortRun.id))?.status, 'cancelled');
    await abortCheck;
    await mock.awaitCancel(abortRun.id);
    assert.ok(mock.cancelledIds.includes(abortRun.id));
  } finally {
    await mock.close();
  }
});

test('R3 F-06: waitSubagent requests &format=delta and merges subagent_delta frames with offsets, toolCalls, and pendingPermission', async () => {
  const mock = await startMockBridgeServer({ token: 'delta_merge_token_123' });
  try {
    const client = new AcpBridgeClient({ baseUrl: mock.url, token: 'delta_merge_token_123' });
    const run = await client.spawnSubagent({ providerId: 'codex', task: 'stream incremental deltas', cwd: '/tmp', readonly: false });

    const snapshots = [];
    const waitPromise = client.waitSubagent(run.id, {
      timeoutMs: 5000,
      onUpdate: (rec) => snapshots.push(structuredClone(rec)),
    });

    await mock.waitForSseSubscriber(1);
    assert.equal(mock.sseRequests.length, 1);
    assert.equal(mock.sseRequests[0].runId, run.id);
    assert.equal(mock.sseRequests[0].format, 'delta');
    assert.ok(mock.sseRequests[0].rawUrl.includes('&format=delta'));

    const permInfo = {
      requestId: 'perm_delta_1', toolCallId: 'tc_delta_edit', title: 'edit_file', kind: 'edit', mutating: true,
      rawInput: { path: 'src/index.ts' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      requestedAt: new Date().toISOString(),
    };
    const finishedAt = new Date().toISOString();

    mock.emitRunDelta({ id: run.id, status: 'running', thoughtOffset: 0, thoughtDelta: 'Step 1. ', outputOffset: 0, outputDelta: 'Hello ' });
    mock.emitRunDelta({
      id: run.id, status: 'running', thoughtOffset: 8, thoughtDelta: 'Step 2.', outputOffset: 6, outputDelta: 'World',
      toolCalls: [{ name: 'edit_file', status: 'running' }], pendingPermission: permInfo,
    });
    // Overlapping outputOffset resync + update toolCalls + clear pendingPermission
    mock.emitRunDelta({
      id: run.id, status: 'running', outputOffset: 6, outputDelta: 'World!',
      toolCalls: [{ name: 'edit_file', status: 'completed' }], pendingPermission: null,
    });
    mock.emitRunDelta({ id: run.id, status: 'completed', outputOffset: 12, outputDelta: ' Done.', finishedAt, durationMs: 77 });

    const done = await waitPromise;
    assert.equal(done.status, 'completed');
    assert.equal(done.thought, 'Step 1. Step 2.');
    assert.equal(done.output, 'Hello World! Done.');
    assert.deepEqual(done.toolCalls, [{ name: 'edit_file', status: 'completed' }]);
    assert.equal(done.pendingPermission, null);
    assert.equal(done.finishedAt, finishedAt);
    assert.equal(done.durationMs, 77);

    assert.ok(snapshots.some((s) => s.output === 'Hello ' && s.thought === 'Step 1. '));
    assert.ok(
      snapshots.some(
        (s) =>
          s.output === 'Hello World' && s.thought === 'Step 1. Step 2.' &&
          s.toolCalls.length === 1 && s.toolCalls[0].status === 'running' &&
          s.pendingPermission?.requestId === 'perm_delta_1',
      ),
    );
    assert.ok(
      snapshots.some((s) => s.output === 'Hello World!' && s.toolCalls[0]?.status === 'completed' && s.pendingPermission === null),
    );
  } finally {
    await mock.close();
  }
});

test('R5 F-14 & F-21: mergeChunkAtOffset never truncates, waitSubagent rejects stale seq frames, and consumeSubagentSse scales linearly O(N)', async () => {
  assert.equal(mergeChunkAtOffset('0123456789abcdefghij', 5, '56789'), '0123456789abcdefghij');
  assert.equal(mergeChunkAtOffset('0123456789abcdefghij', 20, 'XYZ'), '0123456789abcdefghijXYZ');
  assert.equal(mergeChunkAtOffset('Hello World', 6, 'World!'), 'Hello World!');

  const mock = await startMockBridgeServer({ token: 'r5_f14_f21_token' });
  try {
    const client = new AcpBridgeClient({ baseUrl: mock.url, token: 'r5_f14_f21_token' });

    const measureIsolatedFrame = async (bytes, fillChar) => {
      const r = await client.spawnSubagent({ providerId: 'codex', task: `sse ${bytes}B`, cwd: '/tmp', readonly: false });
      const wp = client.waitSubagent(r.id, { timeoutMs: 15_000, onUpdate: () => {} });
      await mock.waitForActiveSseSubscribers(1);
      const frame = `event: subagent_delta\ndata: ${JSON.stringify({
        id: r.id, seq: 2, status: 'completed', outputOffset: 0, outputDelta: fillChar.repeat(bytes),
        finishedAt: new Date().toISOString(), durationMs: 10,
      })}\n\n`;
      const parts = [];
      for (let i = 0; i < frame.length; i += 16384) parts.push(frame.slice(i, i + 16384));
      const ts = performance.now();
      await mock.writeRawSseChunks(parts, { delayMs: 0, runId: r.id });
      const settled = await wp;
      const ms = performance.now() - ts;
      assert.equal(settled.output.length, bytes);
      await mock.waitForActiveSseSubscribers(0);
      return ms;
    };

    // 512KB JIT warmup + isolated 1MB single-subscriber baseline before 5MB scaling ratio (R8 F-15)
    await measureIsolatedFrame(512 * 1024, 'W');
    const elapsed1MBMs = await measureIsolatedFrame(1024 * 1024, 'Y');

    const run = await client.spawnSubagent({ providerId: 'codex', task: 'r5 delta seq & big SSE frame test', cwd: '/tmp', readonly: false });

    const observed = [];
    const waitPromise = client.waitSubagent(run.id, {
      timeoutMs: 15_000,
      onUpdate: (rec) =>
        observed.push({
          broadcastSeq: rec.broadcastSeq, status: rec.status, pendingPermission: rec.pendingPermission,
          outputPrefix: rec.output.slice(0, 128), toolCalls: rec.toolCalls.map((t) => ({ ...t })),
        }),
    });
    await mock.waitForActiveSseSubscribers(1);
    assert.equal(mock.activeSseSubscribers, 1);

    const makeStalePerm = (requestId) => ({
      requestId, toolCallId: `tc_${requestId}`, title: 'stale_op', kind: 'edit', mutating: true,
      options: [], requestedAt: new Date().toISOString(),
    });

    // Advance to seq=5, then inject stale delta (seq=2), subagent (broadcastSeq=3), and snapshot (broadcastSeq=1)
    mock.emitRunDelta({
      id: run.id, seq: 5, status: 'running', outputOffset: 0, outputDelta: '0123456789abcdefghij',
      toolCalls: [{ name: 'write_file', status: 'completed' }], pendingPermission: null,
    });
    mock.emitRunDelta({
      id: run.id, seq: 2, status: 'queued', outputOffset: 5, outputDelta: '56789',
      toolCalls: [{ name: 'write_file', status: 'running' }], pendingPermission: makeStalePerm('stale_perm_delta'),
    });
    const staleSubagentFrame = `event: subagent\ndata: ${JSON.stringify({
      ...run, broadcastSeq: 3, status: 'queued', output: 'ROLLED_BACK_SUBAGENT',
      toolCalls: [{ name: 'write_file', status: 'running' }], pendingPermission: makeStalePerm('stale_perm_subagent'),
    })}\n\n`;
    const staleSnapshotFrame = `event: snapshot\ndata: ${JSON.stringify({
      runs: [{
        ...run, broadcastSeq: 1, status: 'queued', output: 'ROLLED_BACK_SNAPSHOT',
        toolCalls: [{ name: 'write_file', status: 'running' }], pendingPermission: makeStalePerm('stale_perm_snapshot'),
      }],
    })}\n\n`;
    await mock.writeRawSseChunks([staleSubagentFrame, staleSnapshotFrame], { delayMs: 0, runId: run.id });

    // Large 5MB (320 x 16KB) terminal frame omitting pendingPermission & toolCalls so any stale poison sticks
    const bigText = 'Z'.repeat(5 * 1024 * 1024);
    const rawFrame = `event: subagent_delta\ndata: ${JSON.stringify({
      id: run.id, seq: 6, status: 'completed', outputOffset: 20, outputDelta: bigText,
      finishedAt: new Date().toISOString(), durationMs: 123,
    })}\n\n`;
    const chunks = [];
    for (let i = 0; i < rawFrame.length; i += 16384) chunks.push(rawFrame.slice(i, i + 16384));
    assert.ok(chunks.length >= 320, `Expected >= 320 16KB chunks for 5MB frame, got ${chunks.length}`);
    assert.equal(mock.activeSseSubscribers, 1);

    const t0 = performance.now();
    await mock.writeRawSseChunks(chunks, { delayMs: 0, runId: run.id });
    const done = await waitPromise;
    const elapsed5MBMs = performance.now() - t0;

    // Strictly monotonic broadcastSeq [5, 6] with ZERO stale/rolled-back states in onUpdate
    const observedSeqs = observed.map((r) => r.broadcastSeq).filter((s) => typeof s === 'number');
    assert.deepEqual(observedSeqs, [5, 6]);
    assert.ok(observed.every((r) => r.pendingPermission === null), 'onUpdate must never see stale pendingPermission');
    const afterSeq5 = observed.slice(observed.findIndex((r) => r.broadcastSeq === 5));
    assert.ok(afterSeq5.length >= 2);
    assert.ok(
      afterSeq5.every(
        (r) => r.status !== 'queued' && !r.outputPrefix.includes('ROLLED_BACK') && r.toolCalls?.[0]?.status === 'completed',
      ),
      'onUpdate must never observe rolled-back status, output, or toolCalls after seq=5',
    );

    assert.equal(done.status, 'completed');
    assert.equal(done.broadcastSeq, 6);
    assert.equal(done.pendingPermission, null);
    assert.deepEqual(done.toolCalls, [{ name: 'write_file', status: 'completed' }]);
    assert.equal(done.output.length, 20 + bigText.length);
    assert.ok(done.output.startsWith('0123456789abcdefghijZZZ'));
    assert.ok(elapsed5MBMs < 1000, `Expected O(N) 5MB 320-chunk SSE parse < 1000ms, took ${elapsed5MBMs.toFixed(2)}ms`);
    const scaleRatio = elapsed5MBMs / Math.max(elapsed1MBMs, 1);
    assert.ok(
      scaleRatio < 10,
      `Expected linear O(N) scaling t_5MB/t_1MB < 10 (5MB=${elapsed5MBMs.toFixed(2)}ms, 1MB=${elapsed1MBMs.toFixed(2)}ms, ratio=${scaleRatio.toFixed(2)}x)`,
    );
  } finally {
    await mock.close();
  }
});
