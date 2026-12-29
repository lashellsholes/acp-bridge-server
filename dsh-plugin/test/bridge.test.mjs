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
  const providers = [
    {
      id: 'agy',
      kind: 'stdio',
      name: 'Antigravity CLI (agy)',
      command: 'agy',
      args: ['acp'],
      enabled: true,
      notes: 'Antigravity',
      status: {
        running: false,
        pid: null,
        startedAt: null,
        lastError: null,
        detectedBinary: '/mock/bin/agy',
        available: true,
        sseSubscribers: 0,
        lastSeq: 0,
      },
    },
    {
      id: 'codex',
      kind: 'stdio',
      name: 'Codex',
      command: 'codex-acp',
      args: [],
      enabled: true,
      status: {
        running: false,
        pid: null,
        startedAt: null,
        lastError: null,
        detectedBinary: '/mock/bin/codex-acp',
        available: true,
        sseSubscribers: 0,
        lastSeq: 0,
      },
    },
    {
      id: 'claude-code',
      kind: 'stdio',
      name: 'Claude Code',
      command: 'claude-agent-acp',
      args: [],
      enabled: true,
      status: {
        running: false,
        pid: null,
        startedAt: null,
        lastError: null,
        detectedBinary: '/mock/bin/claude-agent-acp',
        available: true,
        sseSubscribers: 0,
        lastSeq: 0,
      },
    },
    {
      id: 'devin',
      kind: 'stdio',
      name: 'Devin',
      command: 'devin',
      args: ['acp'],
      enabled: true,
      status: {
        running: false,
        pid: null,
        startedAt: null,
        lastError: null,
        detectedBinary: null,
        available: false,
        sseSubscribers: 0,
        lastSeq: 0,
      },
    },
    {
      id: 'cursor',
      kind: 'stdio',
      name: 'Cursor Agent',
      command: 'agent',
      args: ['acp'],
      enabled: false,
      status: {
        running: false,
        pid: null,
        startedAt: null,
        lastError: null,
        detectedBinary: '/mock/bin/agent',
        available: true,
        sseSubscribers: 0,
        lastSeq: 0,
      },
    },
  ];

  const runs = new Map();
  const snapshotOverrides = new Map();
  const sseClients = new Set();
  const sseClientRunIds = new WeakMap();
  const cancelledIds = [];
  const cancelWaiters = new Map();
  const sseWaiters = [];
  const activeSseWaiters = [];
  const permissionResponses = [];
  const capabilityRequests = [];
  const sseRequests = [];
  let sseConnectCount = 0;
  let seq = 1;

  const notifySseWaiters = () => {
    for (let i = sseWaiters.length - 1; i >= 0; i--) {
      if (sseConnectCount >= sseWaiters[i].minCount) {
        const w = sseWaiters.splice(i, 1)[0];
        w.resolve(sseConnectCount);
      }
    }
  };

  const notifyActiveSseWaiters = () => {
    for (let i = activeSseWaiters.length - 1; i >= 0; i--) {
      if (sseClients.size === activeSseWaiters[i].expectedCount) {
        const w = activeSseWaiters.splice(i, 1)[0];
        w.resolve(sseClients.size);
      }
    }
  };

  const broadcast = (run) => {
    const frame = `event: subagent\ndata: ${JSON.stringify(run)}\n\n`;
    for (const res of sseClients) {
      if (!res.writableEnded && !res.destroyed) res.write(frame);
    }
  };

  const broadcastDelta = (delta) => {
    const frame = `event: subagent_delta\ndata: ${JSON.stringify(delta)}\n\n`;
    for (const res of sseClients) {
      if (!res.writableEnded && !res.destroyed) res.write(frame);
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const method = req.method || 'GET';

    if (method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          name: 'acp-bridge-server',
          version: '0.3.0',
          uptimeSec: 12,
          port: 0,
          host: '127.0.0.1',
          activePlugins: 8,
          runningSubagents: 0,
        }),
      );
      return;
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid token' }));
      return;
    }

    const readBody = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      return raw ? JSON.parse(raw) : {};
    };

    if (method === 'GET' && url.pathname === '/api/providers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ providers, defaultProviderId: 'agy' }));
      return;
    }

    const probeMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/probe$/);
    if (method === 'POST' && probeMatch) {
      const id = decodeURIComponent(probeMatch[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          elapsedMs: 42,
          kind: 'stdio',
          detectedBinary: `/mock/bin/${id}`,
          initializeResult: { protocolVersion: 1 },
          stderr: [],
        }),
      );
      return;
    }

    const capMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/capabilities$/);
    if (method === 'GET' && capMatch) {
      const id = decodeURIComponent(capMatch[1]);
      const refresh = url.searchParams.get('refresh') === '1';
      capabilityRequests.push({ id, refresh });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          capabilities: {
            providerId: id,
            kind: 'stdio',
            available: true,
            detectedBinary: `/mock/bin/${id}`,
            models: [
              { id: 'model-fast', name: 'Fast Model' },
              { id: 'model-deep', name: 'Deep Model', description: 'Reasoning' },
            ],
            currentModel: 'model-fast',
            efforts: [
              { id: 'low', name: 'low' },
              { id: 'high', name: 'high' },
            ],
            defaultEffort: 'high',
            modes: [{ id: 'read-only', name: 'Read Only' }],
            currentMode: 'read-only',
            probedAt: new Date().toISOString(),
          },
        }),
      );
      return;
    }

    if (method === 'POST' && url.pathname === '/api/subagents/spawn') {
      const body = await readBody();
      const id = `sub_mock_${seq++}`;
      const record = {
        id,
        role: body.role || 'mock',
        task: body.task,
        providerId: body.providerId,
        providerKind: 'stdio',
        model: body.model,
        cwd: body.cwd || '/tmp',
        readonly: Boolean(body.readonly),
        permissionMode: body.permissionMode,
        approvalMode: body.approvalMode,
        pendingPermission: null,
        status: 'queued',
        output: '',
        thought: '',
        toolCalls: [],
        error: null,
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
        durationMs: null,
      };
      runs.set(id, record);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, run: record, runs: [record] }));
      return;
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
      sseRequests.push({
        rawUrl: req.url || '',
        runId: runIdFilter,
        format: url.searchParams.get('format'),
      });
      const snapshotRuns =
        runIdFilter && snapshotOverrides.has(runIdFilter)
          ? snapshotOverrides.get(runIdFilter)
          : runIdFilter
            ? runs.has(runIdFilter)
              ? [runs.get(runIdFilter)]
              : []
            : Array.from(runs.values());
      res.write(`event: snapshot\ndata: ${JSON.stringify({ runs: snapshotRuns })}\n\n`);
      res.flushHeaders?.();
      notifySseWaiters();
      notifyActiveSseWaiters();
      const onSseClosed = () => {
        if (sseClients.delete(res)) {
          notifyActiveSseWaiters();
        }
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
      if (!rec) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      if (!action && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, run: rec }));
        return;
      }
      if (action === 'cancel' && method === 'POST') {
        cancelledIds.push(id);
        rec.status = 'cancelled';
        rec.error = 'cancelled by caller';
        rec.finishedAt = new Date().toISOString();
        broadcast(rec);
        const waiters = cancelWaiters.get(id);
        if (waiters) {
          cancelWaiters.delete(id);
          for (const resolve of waiters) resolve(id);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, run: rec }));
        return;
      }
      if (action === 'permission' && method === 'POST') {
        const body = await readBody();
        permissionResponses.push({
          runId: id,
          requestId: body.requestId,
          decision: body.decision,
          optionId: body.optionId,
        });
        rec.pendingPermission = null;
        broadcast(rec);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, run: rec }));
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unknown route' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        token,
        cancelledIds,
        permissionResponses,
        capabilityRequests,
        sseRequests,
        get sseConnectCount() {
          return sseConnectCount;
        },
        get activeSseSubscribers() {
          return sseClients.size;
        },
        waitForSseSubscriber(minCount = 1, timeoutMs = 4000) {
          if (sseConnectCount >= minCount) return Promise.resolve(sseConnectCount);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              const idx = sseWaiters.findIndex((w) => w.resolve === wrappedResolve);
              if (idx >= 0) sseWaiters.splice(idx, 1);
              rejWait(new Error(`Timed out waiting for SSE subscriber #${minCount}`));
            }, timeoutMs);
            const wrappedResolve = (count) => {
              clearTimeout(timer);
              resWait(count);
            };
            sseWaiters.push({ minCount, resolve: wrappedResolve });
          });
        },
        waitForActiveSseSubscribers(expectedCount, timeoutMs = 4000) {
          if (sseClients.size === expectedCount) return Promise.resolve(sseClients.size);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              const idx = activeSseWaiters.findIndex((w) => w.resolve === wrappedResolve);
              if (idx >= 0) activeSseWaiters.splice(idx, 1);
              rejWait(
                new Error(
                  `Timed out waiting for activeSseSubscribers === ${expectedCount} (currently ${sseClients.size})`,
                ),
              );
            }, timeoutMs);
            const wrappedResolve = (count) => {
              clearTimeout(timer);
              resWait(count);
            };
            activeSseWaiters.push({ expectedCount, resolve: wrappedResolve });
          });
        },
        emitRunState(id, patch) {
          const rec = runs.get(id);
          if (!rec) throw new Error(`Unknown mock run id: ${id}`);
          Object.assign(rec, patch);
          broadcast(rec);
          return rec;
        },
        emitRunDelta(delta) {
          broadcastDelta(delta);
        },
        async writeRawSseChunks(chunks, { endAfter = false, delayMs = 8, runId } = {}) {
          for (const res of Array.from(sseClients)) {
            if (res.writableEnded || res.destroyed) continue;
            if (runId !== undefined && sseClientRunIds.get(res) !== runId) continue;
            res.socket?.setNoDelay(true);
            for (const chunk of chunks) {
              if (res.writableEnded || res.destroyed) break;
              const ok = res.write(chunk);
              if (delayMs > 0) {
                await new Promise((r) => setTimeout(r, delayMs));
              } else if (!ok) {
                await new Promise((r) => res.once('drain', r));
              } else {
                await new Promise((r) => setImmediate(r));
              }
            }
            if (endAfter && !res.writableEnded && !res.destroyed) {
              res.end();
            }
          }
        },
        closeSseStreams() {
          for (const res of Array.from(sseClients)) {
            sseClients.delete(res);
            if (!res.writableEnded && !res.destroyed) res.end();
          }
          notifyActiveSseWaiters();
        },
        deleteRun(id) {
          runs.delete(id);
        },
        setSnapshotOverride(id, customRuns) {
          snapshotOverrides.set(id, customRuns);
        },
        awaitCancel(id, timeoutMs = 4000) {
          if (cancelledIds.includes(id)) return Promise.resolve(id);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              rejWait(new Error(`Timed out waiting for cancel of ${id}`));
            }, timeoutMs);
            const list = cancelWaiters.get(id) || [];
            list.push((cancelledId) => {
              clearTimeout(timer);
              resWait(cancelledId);
            });
            cancelWaiters.set(id, list);
          });
        },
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

test('helper functions normalize URLs, expand home paths, and resolve agent aliases', () => {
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
});

test('AcpBridgeClient resolveToken enforces priority (explicit > env > file) and mtimeMs cache', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-bridge-tok-'));
  const tokenFile = path.join(tmpDir, 'token');
  const envKey = 'ACP_BRIDGE_TEST_PRIORITY_TOKEN';
  const prevEnv = process.env[envKey];

  try {
    fs.writeFileSync(tokenFile, 'from_file_v1\n', 'utf8');
    process.env[envKey] = 'from_env_secret';

    // 1. Explicit token takes top priority
    const explicitClient = new AcpBridgeClient({
      baseUrl: 'http://127.0.0.1:12345',
      token: 'from_explicit_secret',
      tokenEnv: envKey,
      tokenFile,
    });
    assert.equal(explicitClient.resolveToken(), 'from_explicit_secret');

    // 2. Env token beats file token
    const envClient = new AcpBridgeClient({
      baseUrl: 'http://127.0.0.1:12345',
      tokenEnv: envKey,
      tokenFile,
    });
    assert.equal(envClient.resolveToken(), 'from_env_secret');

    // 3. Fallback to file token and cache by mtimeMs
    delete process.env[envKey];
    const fixedTime = new Date(1_700_000_000_000);
    fs.utimesSync(tokenFile, fixedTime, fixedTime);
    assert.equal(envClient.resolveToken(), 'from_file_v1');

    // Modify file and restore exact same mtimeMs -> cached value still returned (proves mtimeMs cache hit)
    fs.writeFileSync(tokenFile, 'from_file_v2_same_mtime\n', 'utf8');
    fs.utimesSync(tokenFile, fixedTime, fixedTime);
    assert.equal(envClient.resolveToken(), 'from_file_v1');

    // Advance mtimeMs -> cache invalidates and reads fresh token
    const newer = new Date(fixedTime.getTime() + 5000);
    fs.writeFileSync(tokenFile, 'from_file_v3_new_mtime\n', 'utf8');
    fs.utimesSync(tokenFile, newer, newer);
    assert.equal(envClient.resolveToken(), 'from_file_v3_new_mtime');

    // Delete file -> cache clears and returns empty string
    fs.unlinkSync(tokenFile);
    assert.equal(envClient.resolveToken(), '');
  } finally {
    if (prevEnv === undefined) delete process.env[envKey];
    else process.env[envKey] = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AcpBridgeClient executes deterministic SSE lifecycle, alias resolution, capabilities, and permission responses', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-bridge-sse-'));
  const tokenFile = path.join(tmpDir, 'token');
  const mock = await startMockBridgeServer({ token: 'file_secret_token_999' });
  fs.writeFileSync(tokenFile, 'file_secret_token_999\n', 'utf8');

  try {
    const client = new AcpBridgeClient({
      baseUrl: mock.url,
      tokenEnv: 'NON_EXISTENT_TEST_TOKEN_ENV',
      tokenFile,
    });

    const health = await client.health();
    assert.equal(health.ok, true);

    const { providers } = await client.listProviders();
    assert.equal(providers.length, 5);

    // Alias 'claude' resolves to 'claude-code' on server
    const probe = await client.probeProvider('claude');
    assert.equal(probe.ok, true);
    assert.equal(probe.detectedBinary, '/mock/bin/claude-code');

    // Capabilities lookup with and without refresh=1
    const caps1 = await client.getProviderCapabilities('codex');
    assert.equal(caps1.providerId, 'codex');
    assert.equal(caps1.models.length, 2);
    assert.equal(caps1.defaultEffort, 'high');
    const caps2 = await client.getProviderCapabilities('codex', { refresh: true });
    assert.equal(caps2.currentModel, 'model-fast');
    assert.deepEqual(mock.capabilityRequests, [
      { id: 'codex', refresh: false },
      { id: 'codex', refresh: true },
    ]);

    // Spawn & deterministically drive SSE transitions (NO wall-clock sleep!)
    const spawned = await client.spawnSubagent({
      providerId: 'claude',
      task: 'summarize repo',
      cwd: '/tmp',
      readonly: false,
    });
    assert.equal(spawned.providerId, 'claude-code');
    assert.equal(spawned.status, 'queued');

    const updates = [];
    const waitPromise = client.waitSubagent(spawned.id, {
      timeoutMs: 5000,
      onUpdate: (rec) => updates.push(rec.status),
    });

    // Prove SSE subscription is actually hit (not bypassed by checkOnce polling)
    await mock.waitForSseSubscriber(1);
    assert.equal(mock.sseConnectCount, 1);

    mock.emitRunState(spawned.id, {
      status: 'running',
      output: 'Hello from claude-code: ',
    });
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
    const permResp = await client.respondPermission(spawned.id, 'perm_req_1', 'allow', 'allow_once');
    assert.ok(permResp);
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

test('AcpBridgeClient parses truly async multi-chunk, split UTF-8, CRLF, multi-line, and trailing-EOF SSE frames (F-33, F-43)', async () => {
  const mock = await startMockBridgeServer({ token: 'chunk_token_123456' });
  try {
    const client = new AcpBridgeClient({ baseUrl: mock.url, token: 'chunk_token_123456' });
    const run = await client.spawnSubagent({
      providerId: 'codex',
      task: 'multi-chunk test',
      cwd: '/tmp',
    });

    const outputs = [];
    const waitPromise = client.waitSubagent(run.id, {
      timeoutMs: 5000,
      onUpdate: (rec) => {
        if (rec.output) outputs.push(rec.output);
      },
    });
    await mock.waitForSseSubscriber(1);

    const utf8RunningText = 'chunk-one-中文🚀';
    const utf8FailedText = 'partial-结束🔥';
    const runningLines = JSON.stringify(
      {
        ...run,
        status: 'running',
        output: utf8RunningText,
      },
      null,
      2,
    ).split('\n');
    const failedPayload = JSON.stringify({
      ...run,
      status: 'failed',
      output: utf8FailedText,
      error: 'simulated remote error',
      finishedAt: new Date().toISOString(),
      durationMs: 25,
    });
    // Split BOTH line boundaries AND multi-byte UTF-8 characters (3-byte CJK & 4-byte Emoji) across separate TCP writes
    const multiDataFrame = runningLines.map((l) => `data: ${l}`).join('\r\n');
    const multiDataBuf = Buffer.from(multiDataFrame, 'utf8');
    const cjkOffset = multiDataBuf.indexOf(Buffer.from('中文🚀', 'utf8'));
    assert.ok(cjkOffset > 0);
    const splitMidCjk = cjkOffset + 1; // Inside 3-byte '中'
    const splitMidEmoji = cjkOffset + 6 + 2; // Inside 4-byte '🚀'

    const failedBuf = Buffer.from(failedPayload, 'utf8');
    const fireOffset = failedBuf.indexOf(Buffer.from('🔥', 'utf8'));
    assert.ok(fireOffset > 0);
    const splitMidFire = fireOffset + 2; // Inside 4-byte '🔥'

    // Intentionally omit trailing '\n\n' on the final frame and end the SSE stream immediately to prove F-43 EOF flush!
    await mock.writeRawSseChunks(
      [
        Buffer.from(': keepalive ping\r\n\r\n', 'utf8'),
        Buffer.from('event: sub', 'utf8'),
        Buffer.from('agent\r\n', 'utf8'),
        multiDataBuf.subarray(0, splitMidCjk),
        multiDataBuf.subarray(splitMidCjk, splitMidEmoji),
        multiDataBuf.subarray(splitMidEmoji),
        Buffer.from('\r\n\r\n', 'utf8'),
        Buffer.from('event: subagent\ndata: ', 'utf8'),
        failedBuf.subarray(0, splitMidFire),
        failedBuf.subarray(splitMidFire),
      ],
      { endAfter: true, delayMs: 8 },
    );

    const settled = await waitPromise;
    assert.equal(settled.status, 'failed');
    assert.equal(settled.output, utf8FailedText);
    assert.equal(settled.output.includes('\uFFFD'), false, 'Split UTF-8 emoji must decode without U+FFFD');
    assert.equal(settled.error, 'simulated remote error');
    assert.ok(outputs.includes(utf8RunningText), `Expected split UTF-8 output "${utf8RunningText}" in ${JSON.stringify(outputs)}`);
  } finally {
    await mock.close();
  }
});

test('waitSubagent backs off on clean SSE EOF (no busy-spin) and fails fast on HTTP 404 (F-17)', async () => {
  const mock = await startMockBridgeServer({ token: 'eof_token_123456' });
  try {
    const client = new AcpBridgeClient({ baseUrl: mock.url, token: 'eof_token_123456' });

    // 1. Clean SSE EOF must back off (~500ms) instead of tight busy-spinning
    const run1 = await client.spawnSubagent({ providerId: 'agy', task: 'clean eof', cwd: '/tmp' });
    const wait1 = client.waitSubagent(run1.id, { timeoutMs: 6000 });
    await mock.waitForSseSubscriber(1);
    const eofAt = Date.now();
    mock.closeSseStreams();

    await mock.waitForSseSubscriber(2);
    const reconnectDelayMs = Date.now() - eofAt;
    assert.ok(
      reconnectDelayMs >= 350,
      `Expected clean-EOF backoff >= 350ms (configured 500ms), got ${reconnectDelayMs}ms`,
    );
    assert.equal(mock.sseConnectCount, 2);

    mock.emitRunState(run1.id, {
      status: 'completed',
      output: 'recovered after EOF',
      finishedAt: new Date().toISOString(),
      durationMs: 100,
    });
    const done1 = await wait1;
    assert.equal(done1.status, 'completed');
    assert.equal(done1.output, 'recovered after EOF');

    // 2. HTTP 404 after SSE drop must fail fast immediately instead of waiting out timeoutMs (F-17)
    const run2 = await client.spawnSubagent({ providerId: 'agy', task: 'disappear 404', cwd: '/tmp' });
    const t0 = Date.now();
    const wait2 = client.waitSubagent(run2.id, { timeoutMs: 10_000 });
    await mock.waitForSseSubscriber(3);
    mock.deleteRun(run2.id);
    mock.closeSseStreams();

    await assert.rejects(
      () => wait2,
      (err) => err instanceof AcpBridgeHttpError && err.status === 404,
    );
    const elapsed404 = Date.now() - t0;
    assert.ok(elapsed404 < 2000, `Expected 404 fail-fast < 2000ms, got ${elapsed404}ms`);
  } finally {
    await mock.close();
  }
});

test('waitSubagent auto-cancels on timeoutMs and aborts deterministically on AbortSignal', async () => {
  const mock = await startMockBridgeServer({ token: 'cancel_token_123456' });
  try {
    const client = new AcpBridgeClient({ baseUrl: mock.url, token: 'cancel_token_123456' });

    // 1. timeoutMs auto-cancels remote subagent deterministically (R3 F-19: mount rejects handler BEFORE awaiting SSE!)
    const timeoutRun = await client.spawnSubagent({
      providerId: 'agy',
      task: 'timeout me',
      cwd: '/tmp',
    });
    const waitTimeout = client.waitSubagent(timeoutRun.id, { timeoutMs: 300 });
    const timeoutCheck = assert.rejects(
      () => waitTimeout,
      (err) => err instanceof AcpBridgeHttpError && err.category === 'timeout',
    );
    await mock.waitForSseSubscriber(1);
    await timeoutCheck;
    await mock.awaitCancel(timeoutRun.id);
    assert.ok(mock.cancelledIds.includes(timeoutRun.id));

    // 2. AbortSignal aborts wait deterministically and cancelSubagent settles via latch
    const abortRun = await client.spawnSubagent({
      providerId: 'agy',
      task: 'abort me',
      cwd: '/tmp',
    });
    const ac = new AbortController();
    const waitAbort = client.waitSubagent(abortRun.id, { signal: ac.signal, timeoutMs: 5000 });
    const abortCheck = assert.rejects(
      () => waitAbort,
      (err) => err instanceof AcpBridgeHttpError && err.category === 'aborted',
    );
    await mock.waitForSseSubscriber(2);

    ac.abort();
    const cancelRes = await client.cancelSubagent(abortRun.id);
    assert.equal(cancelRes?.status, 'cancelled');
    await abortCheck;
    await mock.awaitCancel(abortRun.id);
    assert.ok(mock.cancelledIds.includes(abortRun.id));
  } finally {
    await mock.close();
  }
});

test('AcpBridgeClient surfaces auth error on invalid token', async () => {
  const mock = await startMockBridgeServer({ token: 'expected_token_abc' });
  try {
    const client = new AcpBridgeClient({
      baseUrl: mock.url,
      token: 'wrong_token',
    });
    await assert.rejects(
      () => client.listProviders(),
      (err) => err instanceof AcpBridgeHttpError && err.category === 'auth' && err.status === 401,
    );
  } finally {
    await mock.close();
  }
});

test('R3 F-06: waitSubagent requests &format=delta and merges subagent_delta frames with offsets, toolCalls, and pendingPermission', async () => {
  const mock = await startMockBridgeServer({ token: 'delta_merge_token_123' });
  try {
    const client = new AcpBridgeClient({ baseUrl: mock.url, token: 'delta_merge_token_123' });
    const run = await client.spawnSubagent({
      providerId: 'codex',
      task: 'stream incremental deltas',
      cwd: '/tmp',
      readonly: false,
    });

    const snapshots = [];
    const waitPromise = client.waitSubagent(run.id, {
      timeoutMs: 5000,
      onUpdate: (rec) => snapshots.push(structuredClone(rec)),
    });

    await mock.waitForSseSubscriber(1);
    assert.equal(mock.sseRequests.length, 1);
    assert.equal(mock.sseRequests[0].runId, run.id);
    assert.equal(mock.sseRequests[0].format, 'delta');
    assert.ok(
      mock.sseRequests[0].rawUrl.includes('&format=delta'),
      `Expected SSE URL to include "&format=delta", got: ${mock.sseRequests[0].rawUrl}`,
    );

    const permInfo = {
      requestId: 'perm_delta_1',
      toolCallId: 'tc_delta_edit',
      title: 'edit_file',
      kind: 'edit',
      mutating: true,
      rawInput: { path: 'src/index.ts' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      requestedAt: new Date().toISOString(),
    };
    const finishedAt = new Date().toISOString();

    // Frame 1: initial thought + output delta from offset 0
    mock.emitRunDelta({
      id: run.id,
      status: 'running',
      thoughtOffset: 0,
      thoughtDelta: 'Step 1. ',
      outputOffset: 0,
      outputDelta: 'Hello ',
    });
    // Frame 2: append thought + output, attach toolCalls & pendingPermission
    mock.emitRunDelta({
      id: run.id,
      status: 'running',
      thoughtOffset: 8,
      thoughtDelta: 'Step 2.',
      outputOffset: 6,
      outputDelta: 'World',
      toolCalls: [{ name: 'edit_file', status: 'running' }],
      pendingPermission: permInfo,
    });
    // Frame 3: overlapping outputOffset resync + update toolCalls + clear pendingPermission to null
    mock.emitRunDelta({
      id: run.id,
      status: 'running',
      outputOffset: 6,
      outputDelta: 'World!',
      toolCalls: [{ name: 'edit_file', status: 'completed' }],
      pendingPermission: null,
    });
    // Frame 4: final output chunk + terminal completed status
    mock.emitRunDelta({
      id: run.id,
      status: 'completed',
      outputOffset: 12,
      outputDelta: ' Done.',
      finishedAt,
      durationMs: 77,
    });

    const done = await waitPromise;
    assert.equal(done.status, 'completed');
    assert.equal(done.thought, 'Step 1. Step 2.');
    assert.equal(done.output, 'Hello World! Done.');
    assert.deepEqual(done.toolCalls, [{ name: 'edit_file', status: 'completed' }]);
    assert.equal(done.pendingPermission, null);
    assert.equal(done.finishedAt, finishedAt);
    assert.equal(done.durationMs, 77);

    // Verify intermediate onUpdate records faithfully merged each frame
    assert.ok(
      snapshots.some((s) => s.output === 'Hello ' && s.thought === 'Step 1. '),
      'Expected frame 1 merged output & thought in onUpdate snapshots',
    );
    assert.ok(
      snapshots.some(
        (s) =>
          s.output === 'Hello World' &&
          s.thought === 'Step 1. Step 2.' &&
          s.toolCalls.length === 1 &&
          s.toolCalls[0].status === 'running' &&
          s.pendingPermission?.requestId === 'perm_delta_1',
      ),
      'Expected frame 2 merged thought/output/toolCalls/pendingPermission in onUpdate snapshots',
    );
    assert.ok(
      snapshots.some(
        (s) =>
          s.output === 'Hello World!' &&
          s.toolCalls[0]?.status === 'completed' &&
          s.pendingPermission === null,
      ),
      'Expected frame 3 resynced offset, completed toolCalls, and cleared pendingPermission in onUpdate snapshots',
    );
  } finally {
    await mock.close();
  }
});

test('R4 F-12: waitSubagent throws 404 AcpBridgeHttpError immediately when event: snapshot omits target runId', async () => {
  const mock = await startMockBridgeServer({ token: 'snap_404_token_123' });
  try {
    const client = new AcpBridgeClient({ baseUrl: mock.url, token: 'snap_404_token_123' });

    // Case 1: event: snapshot returns empty runs: [] on an open HTTP 200 SSE stream
    const runEmpty = await client.spawnSubagent({
      providerId: 'codex',
      task: 'empty snapshot run',
      cwd: '/tmp',
    });
    mock.setSnapshotOverride(runEmpty.id, []);

    const t0 = Date.now();
    await assert.rejects(
      () => client.waitSubagent(runEmpty.id, { timeoutMs: 10_000 }),
      (err) => err instanceof AcpBridgeHttpError && err.status === 404 && err.category === 'http',
    );
    const elapsed1 = Date.now() - t0;
    assert.ok(elapsed1 < 1000, `Expected immediate 404 on empty snapshot (< 1000ms), took ${elapsed1}ms`);

    // Case 2: event: snapshot contains a DIFFERENT runId (does not contain target runId)
    const runOther = await client.spawnSubagent({
      providerId: 'codex',
      task: 'other run',
      cwd: '/tmp',
    });
    const runMissing = await client.spawnSubagent({
      providerId: 'codex',
      task: 'missing from snapshot run',
      cwd: '/tmp',
    });
    mock.setSnapshotOverride(runMissing.id, [runOther]);

    const t1 = Date.now();
    await assert.rejects(
      () => client.waitSubagent(runMissing.id, { timeoutMs: 10_000 }),
      (err) => err instanceof AcpBridgeHttpError && err.status === 404 && err.category === 'http',
    );
    const elapsed2 = Date.now() - t1;
    assert.ok(elapsed2 < 1000, `Expected immediate 404 when snapshot lacks target runId (< 1000ms), took ${elapsed2}ms`);
  } finally {
    await mock.close();
  }
});

test('R5 F-14 & F-21: mergeChunkAtOffset never truncates, waitSubagent rejects stale seq deltas, and consumeSubagentSse parses multi-MB chunked frames in O(N)', async () => {
  // 1. Direct non-truncating mergeChunkAtOffset checks
  assert.equal(mergeChunkAtOffset('0123456789abcdefghij', 5, '56789'), '0123456789abcdefghij');
  assert.equal(mergeChunkAtOffset('0123456789abcdefghij', 20, 'XYZ'), '0123456789abcdefghijXYZ');
  assert.equal(mergeChunkAtOffset('Hello World', 6, 'World!'), 'Hello World!');

  // 2. End-to-end waitSubagent rejects stale seq deltas and parses 2.5MB multi-chunk SSE frame quickly
  const mock = await startMockBridgeServer({ token: 'r5_f14_f21_token' });
  try {
    const client = new AcpBridgeClient({ baseUrl: mock.url, token: 'r5_f14_f21_token' });
    const sliceChunks = (rawFrame, chunkSize = 16384) => {
      const list = [];
      for (let i = 0; i < rawFrame.length; i += chunkSize) {
        list.push(rawFrame.slice(i, i + chunkSize));
      }
      return list;
    };
    const recordUpdate = (target) => (rec) => {
      target.push({
        broadcastSeq: rec.broadcastSeq,
        status: rec.status,
        pendingPermission: rec.pendingPermission,
        outputPrefix: rec.output.slice(0, 128),
        toolCalls: rec.toolCalls.map((t) => ({ ...t })),
      });
    };

    // Isolated single-subscriber warmup (512KB) so cold V8 JIT / heap growth does not skew 1MB vs 5MB ratio (R8 F-15)
    const runWarmup = await client.spawnSubagent({
      providerId: 'codex',
      task: 'r8 warmup baseline',
      cwd: '/tmp',
      readonly: false,
    });
    const waitWarmup = client.waitSubagent(runWarmup.id, {
      timeoutMs: 15_000,
      onUpdate: recordUpdate([]),
    });
    await mock.waitForActiveSseSubscribers(1);
    assert.equal(mock.activeSseSubscribers, 1);
    const warmupChunks = sliceChunks(
      `event: subagent_delta\ndata: ${JSON.stringify({
        id: runWarmup.id,
        seq: 2,
        status: 'completed',
        outputOffset: 0,
        outputDelta: 'W'.repeat(524_288),
        finishedAt: new Date().toISOString(),
        durationMs: 5,
      })}\n\n`,
    );
    await mock.writeRawSseChunks(warmupChunks, { delayMs: 0, runId: runWarmup.id });
    const doneWarmup = await waitWarmup;
    assert.equal(doneWarmup.output.length, 524_288);
    await mock.waitForActiveSseSubscribers(0);

    // Isolated 1MB (64 x 16KB) baseline with strictly 1 active SSE subscriber BEFORE opening 5MB run's SSE stream (R8 F-15)
    const run1MB = await client.spawnSubagent({
      providerId: 'codex',
      task: 'r8 1MB single-subscriber scaling baseline',
      cwd: '/tmp',
      readonly: false,
    });
    const wait1MB = client.waitSubagent(run1MB.id, {
      timeoutMs: 15_000,
      onUpdate: recordUpdate([]),
    });
    await mock.waitForActiveSseSubscribers(1);
    assert.equal(
      mock.activeSseSubscribers,
      1,
      'R8 F-15: 1MB baseline must run with strictly 1 active SSE subscriber',
    );
    const chunks1MB = sliceChunks(
      `event: subagent_delta\ndata: ${JSON.stringify({
        id: run1MB.id,
        seq: 2,
        status: 'completed',
        outputOffset: 0,
        outputDelta: 'Y'.repeat(1_048_576),
        finishedAt: new Date().toISOString(),
        durationMs: 10,
      })}\n\n`,
    );
    const t1Start = performance.now();
    await mock.writeRawSseChunks(chunks1MB, { delayMs: 0, runId: run1MB.id });
    const done1MB = await wait1MB;
    const elapsed1MBMs = performance.now() - t1Start;
    assert.equal(done1MB.output.length, 1_048_576);
    await mock.waitForActiveSseSubscribers(0);

    // Isolated stale-seq rejection + 5MB (320 x 16KB) measurement with strictly 1 active SSE subscriber (R8 F-15)
    const run = await client.spawnSubagent({
      providerId: 'codex',
      task: 'r5 delta seq & big SSE frame test',
      cwd: '/tmp',
      readonly: false,
    });

    const observed = [];
    const waitPromise = client.waitSubagent(run.id, {
      timeoutMs: 15_000,
      onUpdate: recordUpdate(observed),
    });
    await mock.waitForActiveSseSubscribers(1);
    assert.equal(
      mock.activeSseSubscribers,
      1,
      'R8 F-15: 5MB run must run with strictly 1 active SSE subscriber',
    );

    // Advance to seq=5 with 20-char output, completed toolCall, and cleared pendingPermission
    mock.emitRunDelta({
      id: run.id,
      seq: 5,
      status: 'running',
      outputOffset: 0,
      outputDelta: '0123456789abcdefghij',
      toolCalls: [{ name: 'write_file', status: 'completed' }],
      pendingPermission: null,
    });
    // Out-of-order stale delta (seq=2 < 5) attempting to roll back status, output, toolCalls & re-inject pendingPermission
    mock.emitRunDelta({
      id: run.id,
      seq: 2,
      status: 'queued',
      outputOffset: 5,
      outputDelta: '56789',
      toolCalls: [{ name: 'write_file', status: 'running' }],
      pendingPermission: {
        requestId: 'stale_perm_delta',
        toolCallId: 'tc_stale',
        title: 'stale_op',
        kind: 'edit',
        mutating: true,
        options: [],
        requestedAt: new Date().toISOString(),
      },
    });
    // Out-of-order stale full `event: subagent` (broadcastSeq=3 < 5) and `event: snapshot` (broadcastSeq=1 < 5)
    const staleSubagentFrame = `event: subagent\ndata: ${JSON.stringify({
      ...run,
      broadcastSeq: 3,
      status: 'queued',
      output: 'ROLLED_BACK_SUBAGENT',
      toolCalls: [{ name: 'write_file', status: 'running' }],
      pendingPermission: {
        requestId: 'stale_perm_subagent',
        toolCallId: 'tc_stale_sub',
        title: 'stale_sub_op',
        kind: 'edit',
        mutating: true,
        options: [],
        requestedAt: new Date().toISOString(),
      },
    })}\n\n`;
    const staleSnapshotFrame = `event: snapshot\ndata: ${JSON.stringify({
      runs: [
        {
          ...run,
          broadcastSeq: 1,
          status: 'queued',
          output: 'ROLLED_BACK_SNAPSHOT',
          toolCalls: [{ name: 'write_file', status: 'running' }],
          pendingPermission: {
            requestId: 'stale_perm_snapshot',
            toolCallId: 'tc_stale_snap',
            title: 'stale_snap_op',
            kind: 'edit',
            mutating: true,
            options: [],
            requestedAt: new Date().toISOString(),
          },
        },
      ],
    })}\n\n`;
    await mock.writeRawSseChunks([staleSubagentFrame, staleSnapshotFrame], { delayMs: 0, runId: run.id });

    // Large multi-chunk terminal frame (320 x 16KB = 5MB) delivered across many raw TCP chunks (R7 F-11).
    // Deliberately OMIT pendingPermission and toolCalls so any unrejected stale frame stays poisoned!
    const bigText = 'Z'.repeat(5_242_880);
    const terminalPayload = JSON.stringify({
      id: run.id,
      seq: 6,
      status: 'completed',
      outputOffset: 20,
      outputDelta: bigText,
      finishedAt: new Date().toISOString(),
      durationMs: 123,
    });
    const chunks = sliceChunks(`event: subagent_delta\ndata: ${terminalPayload}\n\n`);
    assert.ok(chunks.length >= 320, `Expected >= 320 16KB chunks for 5MB frame, got ${chunks.length}`);
    assert.equal(mock.activeSseSubscribers, 1);
    const t0 = performance.now();
    await mock.writeRawSseChunks(chunks, { delayMs: 0, runId: run.id });
    const done = await waitPromise;
    const elapsed5MBMs = performance.now() - t0;

    // F-02: strictly monotonic onUpdate sequence with ZERO stale seq (1, 2, 3) or rolled-back states observed
    const observedSeqs = observed
      .map((r) => r.broadcastSeq)
      .filter((s) => typeof s === 'number');
    assert.deepEqual(
      observedSeqs,
      [5, 6],
      `Expected strictly monotonic broadcastSeq [5, 6] with all stale frames rejected, got ${JSON.stringify(observedSeqs)}`,
    );
    assert.ok(
      observed.every((r) => r.pendingPermission === null),
      `onUpdate must NEVER observe re-injected stale pendingPermission: ${JSON.stringify(observed.map((r) => r.pendingPermission))}`,
    );
    const afterSeq5 = observed.slice(observed.findIndex((r) => r.broadcastSeq === 5));
    assert.ok(afterSeq5.length >= 2);
    assert.ok(
      afterSeq5.every(
        (r) =>
          r.status !== 'queued' &&
          !r.outputPrefix.includes('ROLLED_BACK') &&
          r.toolCalls?.[0]?.status === 'completed',
      ),
      'onUpdate must NEVER observe rolled-back status, output, or toolCalls after seq=5',
    );

    assert.equal(done.status, 'completed');
    assert.equal(done.broadcastSeq, 6);
    assert.equal(done.pendingPermission, null);
    assert.deepEqual(done.toolCalls, [{ name: 'write_file', status: 'completed' }]);
    assert.equal(done.output.length, 20 + bigText.length);
    assert.ok(done.output.startsWith('0123456789abcdefghijZZZ'));
    assert.ok(
      elapsed5MBMs < 1000,
      `R8 F-15: Expected O(N) 5MB 320-chunk SSE parse < 1000ms, took ${elapsed5MBMs.toFixed(2)}ms`,
    );
    const scaleRatio = elapsed5MBMs / Math.max(elapsed1MBMs, 1);
    assert.ok(
      scaleRatio < 10,
      `R8 F-15: Expected linear O(N) scaling t_5MB/t_1MB < 10 (5MB=${elapsed5MBMs.toFixed(2)}ms, 1MB=${elapsed1MBMs.toFixed(2)}ms, ratio=${scaleRatio.toFixed(2)}x)`,
    );
  } finally {
    await mock.close();
  }
});
