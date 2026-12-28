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
        detectedBinary: '/home/yser/.local/bin/agy',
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
        detectedBinary: '/home/yser/.npm-global/bin/codex-acp',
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
        detectedBinary: '/usr/local/bin/claude-agent-acp',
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
      enabled: true,
      status: {
        running: false,
        pid: null,
        startedAt: null,
        lastError: null,
        detectedBinary: '/home/yser/.local/bin/agent',
        available: true,
        sseSubscribers: 0,
        lastSeq: 0,
      },
    },
  ];

  const runs = new Map();
  const sseClients = new Set();
  const cancelledIds = [];
  let seq = 1;

  const broadcast = (run) => {
    const frame = `event: subagent\ndata: ${JSON.stringify(run)}\n\n`;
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

      if (body.task.includes('FAIL_ME')) {
        setTimeout(() => {
          record.status = 'failed';
          record.output = 'partial output';
          record.error = 'simulated remote error';
          record.finishedAt = new Date().toISOString();
          record.durationMs = 25;
          broadcast(record);
        }, 30);
      } else if (body.task.includes('HANG_ME')) {
        setTimeout(() => {
          record.status = 'running';
          record.output = 'still working...';
          broadcast(record);
        }, 20);
      } else {
        setTimeout(() => {
          record.status = 'running';
          record.output = `Hello from ${body.providerId}: `;
          broadcast(record);
        }, 20);
        setTimeout(() => {
          record.status = 'completed';
          record.output = `Hello from ${body.providerId}: ${body.task}`;
          record.finishedAt = new Date().toISOString();
          record.durationMs = 55;
          broadcast(record);
        }, 50);
      }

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
      sseClients.add(res);
      res.write(`event: snapshot\ndata: ${JSON.stringify({ runs: Array.from(runs.values()) })}\n\n`);
      req.on('close', () => sseClients.delete(res));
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

test('helper functions normalize URLs and resolve agent aliases', () => {
  assert.equal(normalizeBaseUrl('http://127.0.0.1:8787///'), 'http://127.0.0.1:8787');
  assert.throws(() => normalizeBaseUrl('ftp://127.0.0.1:8787'));
  assert.deepEqual(DEFAULT_LOCAL_AGENTS, ['codex-acp', 'agy', 'gemini', 'claude', 'devin', 'cursor']);
  assert.deepEqual(candidateProviderIds('codex-acp'), ['codex-acp', 'codex']);
  assert.deepEqual(candidateProviderIds('gemini'), ['gemini', 'gemini-cli']);
  assert.deepEqual(candidateProviderIds('claude'), ['claude', 'claude-code']);
  assert.deepEqual(candidateProviderIds('agy'), ['agy', 'antigravity']);
  assert.deepEqual(candidateProviderIds('cursor'), ['cursor', 'cursor-agent']);
});

test('AcpBridgeClient resolves token from file and executes SSE subagent lifecycle with claude alias', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-bridge-test-'));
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

    const spawned = await client.spawnSubagent({
      providerId: 'claude',
      task: 'summarize repo',
      cwd: '/tmp',
      readonly: false,
    });
    assert.equal(spawned.providerId, 'claude-code');

    const updates = [];
    const done = await client.waitSubagent(spawned.id, {
      timeoutMs: 5000,
      onUpdate: (rec) => updates.push(rec.status),
    });
    assert.equal(done.status, 'completed');
    assert.equal(done.output, 'Hello from claude-code: summarize repo');
    assert.ok(updates.includes('completed'));

    // Unavailable provider (devin) reports a clear actionable error
    await assert.rejects(
      () => client.spawnSubagent({ providerId: 'devin', task: 'hello', cwd: '/tmp' }),
      (err) => err instanceof AcpBridgeHttpError && err.message.includes('currently unavailable'),
    );

    // Remote failure settles with failed status and partial output
    const failedRun = await client.spawnSubagent({
      providerId: 'codex',
      task: 'FAIL_ME please',
      cwd: '/tmp',
    });
    const failedDone = await client.waitSubagent(failedRun.id, { timeoutMs: 5000 });
    assert.equal(failedDone.status, 'failed');
    assert.equal(failedDone.output, 'partial output');
    assert.equal(failedDone.error, 'simulated remote error');

    // Cancellation via AbortSignal + cancelSubagent
    const hangRun = await client.spawnSubagent({
      providerId: 'agy',
      task: 'HANG_ME forever',
      cwd: '/tmp',
    });
    const ac = new AbortController();
    setTimeout(() => {
      ac.abort();
      void client.cancelSubagent(hangRun.id);
    }, 50);

    await assert.rejects(
      () => client.waitSubagent(hangRun.id, { signal: ac.signal, timeoutMs: 5000 }),
      (err) => err instanceof AcpBridgeHttpError && err.category === 'aborted',
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(mock.cancelledIds.includes(hangRun.id));
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
