import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { PROTOCOL_VERSION, type AgentSideConnection } from '@agentclientprotocol/sdk';
import { Context } from '@deepseek-ai/cordis';
import { AcpService } from '../src/cordis/acp-service.js';
import {
  ContextService,
  type DirectSessionContextHandle,
  buildCompactedMessages,
  estimateMessagesTokens,
  findSafeCompactSplitIndex,
  findSafeSingleTurnToolSplitIndex,
  findSafeTrailingToolSplitIndex,
  prepareCompactionPlan,
} from '../src/cordis/context-service.js';
import { createBridgeKernel } from '../src/cordis/kernel.js';
import {
  AnthropicLlmAdapter,
  GeminiLlmAdapter,
  LlmService,
  OpenAiCompatibleLlmAdapter,
  normalizeModelId,
  parseToolArgsObject,
} from '../src/cordis/llm-service.js';
import { ToolsService } from '../src/cordis/tools-service.js';
import type { LlmAdapter, LlmMessage, LlmStreamChunk, LlmStreamRequest } from '../src/cordis/types.js';
import { runDirectAgentLoop } from '../src/direct-agent-loop.js';
import { DirectApiAcpTransport, DirectApiAgent, createStandaloneDirectContext } from '../src/direct-api.js';
import { DomainError } from '../src/errors.js';
import * as contextCompactorPlugin from '../src/plugins/context-compactor.js';
import * as toolOutputPrunerPlugin from '../src/plugins/tool-output-pruner.js';
import { runStdioProxy } from '../src/stdio-proxy.js';
import type { DirectApiProvider } from '../src/types.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDirectProvider(overrides: Partial<DirectApiProvider>): DirectApiProvider {
  return {
    id: 'mock-direct',
    kind: 'direct-api',
    name: 'Mock Direct',
    apiFormat: 'gemini',
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'secret-key-123',
    apiKeyEnv: '',
    models: ['gemini-2.5-pro'],
    defaultModel: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    toolsMode: 'coding-agent',
    defaultCwd: '/tmp',
    enabled: true,
    notes: '',
    ...overrides,
  };
}

test('F-01, F-04, F-09, F-16, F-35: createStandaloneDirectContext proves real behavior of all 5 builtin plugins and honors plugins.json', async () => {
  const tmpDir = makeTempDir('acp-standalone-');
  const workspace = path.join(tmpDir, 'ws');
  const spillsDir = path.join(tmpDir, 'spills');
  fs.mkdirSync(path.join(workspace, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.ssh', 'id_rsa'), 'STANDALONE_SSH_SECRET\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'STANDALONE_WORKSPACE_RULE\n', 'utf8');

  const ctx = await createStandaloneDirectContext({ spillsDir });
  try {
    // 1. coding-tools: all 6 builtin tools registered
    const toolNames = ctx.tools.listNames();
    for (const expected of [
      'read_file',
      'write_file',
      'edit_file',
      'run_shell',
      'search_files',
      'list_dir',
    ]) {
      assert.ok(toolNames.includes(expected), `Missing builtin tool "${expected}" in ${toolNames.join(', ')}`);
    }

    // 2. context-assembler (F-09): both sections present, workspace-rules priority < runtime-facts priority,
    //    and runtime-facts emits stable YYYY-MM-DD date with ZERO millisecond ISO timestamp
    const sectionDefs = ctx.context.listSections();
    const wsRuleDef = sectionDefs.find((s) => s.id === 'workspace-rules');
    const runtimeDef = sectionDefs.find((s) => s.id === 'runtime-facts');
    assert.ok(wsRuleDef, 'Missing workspace-rules section');
    assert.ok(runtimeDef, 'Missing runtime-facts section');
    assert.ok(
      wsRuleDef.priority < runtimeDef.priority,
      `Expected workspace-rules priority (${wsRuleDef.priority}) < runtime-facts priority (${runtimeDef.priority})`,
    );
    const resolvedSections = await ctx.context.resolveSections({
      providerId: 'standalone',
      providerKind: 'direct-api',
      sessionId: 'sess-standalone-a',
      cwd: workspace,
      model: 'deepseek-reasoner',
    });
    assert.equal(resolvedSections.length, 2);
    assert.equal(resolvedSections[0].id, 'workspace-rules');
    assert.ok(resolvedSections[0].content.includes('STANDALONE_WORKSPACE_RULE'));
    assert.equal(resolvedSections[1].id, 'runtime-facts');
    assert.match(resolvedSections[1].content, /当前日期（UTC）：\d{4}-\d{2}-\d{2}/);
    assert.doesNotMatch(
      resolvedSections[1].content,
      /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
      'runtime-facts must NOT inject dynamic ISO timestamps that bust prompt prefix cache',
    );

    // 3. permission-guard: blocks dangerous run_shell and sensitive read_file('.ssh/id_rsa')
    const baseExec = {
      providerId: 'standalone',
      sessionId: 'sess-standalone-a',
      cwd: workspace,
      allowedCwds: [workspace],
      signal: new AbortController().signal,
      meta: {},
    };
    const blockedRm = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_rm',
      toolName: 'run_shell',
      args: { command: 'rm -rf /' },
    });
    assert.equal(blockedRm.ok, false);
    assert.equal(blockedRm.blocked, true, 'permission-guard must block rm -rf /');

    const blockedSsh = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_ssh',
      toolName: 'read_file',
      args: { path: '.ssh/id_rsa' },
    });
    assert.equal(blockedSsh.ok, false);
    assert.equal(blockedSsh.blocked, true, 'permission-guard must block .ssh/id_rsa');

    // 4. tool-output-pruner + F-04 spill read_file isolation:
    //    oversized tool output spills; read_file on own spill succeeds; cross-session spill & CONFIG_DIR/token blocked
    const oversizedText = Array.from({ length: 260 }, (_, i) => `STANDALONE_SPILL_LINE_${i + 1}`).join('\n');
    ctx.tools.register(
      {
        sourcePlugin: 'test-standalone',
        definition: {
          name: 'emit_huge_standalone',
          description: 'Emit oversized output',
          kind: 'read',
          mutating: false,
          parameters: { type: 'object', properties: {} },
        },
        async execute() {
          return oversizedText;
        },
      },
      ctx,
    );
    const prunedRes = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_big_1',
      toolName: 'emit_huge_standalone',
      args: {},
    });
    assert.equal(prunedRes.ok, true);
    assert.equal(prunedRes.meta?.spilled, true, 'tool-output-pruner must spill oversized output');
    const ownSpillPath = String(prunedRes.meta?.spillPath || '');
    assert.ok(ownSpillPath && fs.existsSync(ownSpillPath));

    const readOwnSpill = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_read_own_spill',
      toolName: 'read_file',
      args: { path: ownSpillPath, start_line: 1, end_line: 20 },
    });
    assert.equal(readOwnSpill.ok, true, `Own session spill read_file must succeed, got: ${readOwnSpill.error}`);
    assert.ok(readOwnSpill.output.includes('STANDALONE_SPILL_LINE_1'));

    const otherSpill = await ctx.context.spillToolOutput(
      'standalone',
      'sess-standalone-other',
      'tc_other',
      'run_shell',
      'OTHER_SESSION_SPILL_SECRET\n',
    );
    const readOtherSpill = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_read_other_spill',
      toolName: 'read_file',
      args: { path: otherSpill.filePath },
    });
    assert.equal(readOtherSpill.ok, false, 'Cross-session spill read must be blocked');

    const fakeCfgDir = path.join(tmpDir, 'isolated-cfg', 'acp-bridge-server');
    fs.mkdirSync(fakeCfgDir, { recursive: true });
    fs.writeFileSync(path.join(fakeCfgDir, 'token'), 'ISOLATED_STANDALONE_TOKEN\n', 'utf8');
    const prevCfgEnv = process.env.ACP_CONFIG_DIR;
    process.env.ACP_CONFIG_DIR = fakeCfgDir;
    try {
      const readConfigToken = await ctx.tools.execute({
        ...baseExec,
        allowedCwds: [workspace, fakeCfgDir],
        toolCallId: 'tc_read_cfg_token',
        toolName: 'read_file',
        args: { path: path.join(fakeCfgDir, 'token') },
      });
      assert.equal(readConfigToken.ok, false);
      assert.equal(readConfigToken.blocked, true, 'Isolated ACP_CONFIG_DIR/token must stay blocked');
    } finally {
      if (prevCfgEnv === undefined) delete process.env.ACP_CONFIG_DIR;
      else process.env.ACP_CONFIG_DIR = prevCfgEnv;
    }

    // 5. context-compactor: prove registered compactor plugin runs LLM summary path (not just builtin fallback)
    const mockCompactorLlm: LlmAdapter = {
      format: 'openai-compatible',
      displayName: 'Mock Compactor LLM',
      async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
        if (req.meta?.purpose === 'compaction') {
          yield { type: 'text-delta', text: 'STANDALONE_COMPACTOR_SUMMARY_OK' };
        }
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const disposeMockLlm = ctx.llm.registerAdapter(mockCompactorLlm, ctx);
    const mockProvider = makeDirectProvider({
      id: 'standalone-comp',
      apiFormat: 'openai-compatible',
      defaultModel: 'mock-m',
      models: ['mock-m'],
    });
    let sessMsgs: LlmMessage[] = [
      { role: 'user', content: 'Turn 1 ' + 'a'.repeat(400) },
      { role: 'assistant', content: 'Reply 1 ' + 'b'.repeat(400) },
      { role: 'user', content: 'Turn 2 ' + 'c'.repeat(400) },
      { role: 'assistant', content: 'Reply 2 ' + 'd'.repeat(400) },
      { role: 'user', content: 'Turn 3 ' + 'e'.repeat(400) },
      { role: 'assistant', content: 'Reply 3 ' + 'f'.repeat(400) },
      { role: 'user', content: 'Turn 4 recent' },
      { role: 'assistant', content: 'Reply 4 recent' },
    ];
    ctx.context.registerDirectSession({
      providerId: 'standalone-comp',
      sessionId: 'sess-comp-1',
      getProvider: () => mockProvider,
      getModel: () => 'mock-m',
      getCwd: () => workspace,
      getMessages: () => sessMsgs,
      replaceMessages: (next) => {
        sessMsgs = next;
      },
      isBusy: () => false,
    });
    const compactRes = await ctx.context.compactDirectSession('standalone-comp', 'sess-comp-1', {
      trigger: 'manual',
      keepRecentMessages: 2,
    });
    disposeMockLlm();
    assert.equal(compactRes.ok, true);
    assert.equal(compactRes.compacted, true);
    assert.ok(
      compactRes.summary.includes('[上下文压缩摘要（模型提炼）]'),
      `Expected context-compactor LLM summary marker, got: ${compactRes.summary}`,
    );
    assert.ok(compactRes.summary.includes('STANDALONE_COMPACTOR_SUMMARY_OK'));
    assert.equal(sessMsgs.length, 4);

    // 6. F-35: createStandaloneDirectContext with persisted plugins.json honors enableShell: false
    const persistedPath = path.join(tmpDir, 'plugins.json');
    fs.writeFileSync(
      persistedPath,
      JSON.stringify({
        version: 1,
        plugins: {
          'builtin:coding-tools': { enabled: true, config: { enableShell: false } },
        },
        localPlugins: [],
      }),
      'utf8',
    );
    const persistedCtx = await createStandaloneDirectContext({
      spillsDir,
      pluginsConfigPath: persistedPath,
      loadPersistedPlugins: true,
    });
    try {
      const persistedTools = persistedCtx.tools.listNames();
      assert.ok(persistedTools.includes('read_file'));
      assert.equal(
        persistedTools.includes('run_shell'),
        false,
        'createStandaloneDirectContext must honor enableShell: false from plugins.json',
      );
    } finally {
      await persistedCtx.fiber.dispose();
    }
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R6 F-08: runStdioProxy tracks event: ready instanceId, emits synthetic -32603 for in-flight RPCs on hub restart, and drops stale Last-Event-ID', async () => {
  let sseCalls = 0;
  const sseLastEventIds: Array<string | undefined> = [];
  const sseResponses: http.ServerResponse[] = [];

  const sseWaiters = new Map<number, () => void>();
  const waitForSseCall = (n: number) =>
    sseCalls >= n
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          sseWaiters.set(n, resolve);
        });

  let resolveRpc99!: () => void;
  const rpc99Received = new Promise<void>((resolve) => {
    resolveRpc99 = resolve;
  });

  const server = http.createServer(async (req, res) => {
    const url = req.url || '/';
    if (req.method === 'POST' && url === '/api/providers/codex/start') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url === '/api/providers/codex/events') {
      sseCalls += 1;
      const lastId = req.headers['last-event-id'];
      sseLastEventIds.push(Array.isArray(lastId) ? lastId[0] : lastId);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      sseResponses.push(res);
      if (sseCalls === 1) {
        res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-1', lastSeq: 0 })}\n\n`);
        res.flushHeaders?.();
      } else if (sseCalls === 2) {
        // Same hub reconnect: preserve in-flight RPCs & Last-Event-ID
        res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-1', lastSeq: 50 })}\n\n`);
        res.write(
          `id: 51\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { marker: 'same-hub-ok' } })}\n\n`,
        );
        res.flushHeaders?.();
      } else if (sseCalls === 3) {
        // Hub restarted -> new instanceId='hub-2' MUST fail in-flight id=99 with -32603 and reset Last-Event-ID!
        res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-2', lastSeq: 0 })}\n\n`);
        res.flushHeaders?.();
      } else {
        // Subsequent reconnect after hub-2 restart -> must NOT carry stale Last-Event-ID!
        res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-2', lastSeq: 0 })}\n\n`);
        res.flushHeaders?.();
      }
      sseWaiters.get(sseCalls)?.();
      sseWaiters.delete(sseCalls);
      return;
    }
    if (req.method === 'POST' && url === '/api/providers/codex/rpc') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accepted: true }));
      if (body.id === 100 && sseResponses[0] && !sseResponses[0].writableEnded) {
        // Complete id=100 immediately so it must NOT receive a synthetic error on hub restart
        sseResponses[0].write(
          `id: 50\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 100, result: { ok: true } })}\n\n`,
        );
      } else if (body.id === 99) {
        // Leave id=99 in-flight across reconnects!
        resolveRpc99();
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const outLines: any[] = [];
  let outBuf = '';
  const lineWaiters: Array<() => void> = [];
  output.on('data', (chunk: Buffer) => {
    outBuf += chunk.toString('utf8');
    const parts = outBuf.split('\n');
    outBuf = parts.pop() ?? '';
    for (const p of parts) {
      if (!p.trim()) continue;
      outLines.push(JSON.parse(p));
      while (lineWaiters.length) lineWaiters.shift()!();
    }
  });
  const waitForLine = async (pred: (m: any) => boolean, label: string) => {
    const deadline = Date.now() + 3000;
    while (!outLines.some(pred)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for ${label}; got ${JSON.stringify(outLines)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        timer.unref?.();
        lineWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  let proxyPromise: Promise<void> | null = null;
  try {
    proxyPromise = runStdioProxy(baseUrl, 'codex', 'f08_proxy_tok', {
      input,
      output,
      stderr,
      backoffMs: 20,
      registerSignalHandlers: false,
    });

    await waitForSseCall(1);

    // 1. Completed RPC id=100 advances lastEventId='50' and clears itself from inFlightRequests
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'initialize', params: {} }) + '\n');
    await waitForLine((m) => m.id === 100 && m.result?.ok === true, 'id=100 result');

    // 2. Send in-flight RPC id=99 (HTTP 202, no response yet)
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'session/prompt', params: { sessionId: 's1', prompt: [] } }) + '\n');
    await rpc99Received;

    // 3. Same-instanceId reconnect ('hub-1' -> 'hub-1'): preserves Last-Event-ID='50' and does NOT fail id=99
    sseResponses[0]?.end();
    await waitForSseCall(2);
    await waitForLine((m) => m.method === 'session/update' && m.params?.marker === 'same-hub-ok', 'same-hub update');
    assert.equal(sseLastEventIds[1], '50', 'Same-hub reconnect must carry Last-Event-ID=50');
    assert.equal(
      outLines.some((m) => m.id === 99 && m.error),
      false,
      'Same-hub reconnect must NOT fail in-flight RPC id=99',
    );

    // 4. Hub restart reconnect ('hub-1' -> 'hub-2'): emits synthetic -32603 error for id=99 ONLY and clears Last-Event-ID
    sseResponses[1]?.end();
    await waitForSseCall(3);
    assert.equal(sseLastEventIds[2], '51', 'Reconnect before seeing hub-2 still carried Last-Event-ID=51');
    await waitForLine((m) => m.id === 99 && m.error?.code === -32603, 'synthetic -32603 for id=99');
    const id99Errors = outLines.filter((m) => m.id === 99 && m.error);
    assert.equal(id99Errors.length, 1);
    assert.equal(id99Errors[0].error.code, -32603);
    assert.equal(
      outLines.some((m) => m.id === 100 && m.error),
      false,
      'Already-completed RPC id=100 must NOT receive a synthetic error on hub restart',
    );

    // 5. Subsequent reconnect after hub-2 ready MUST drop stale Last-Event-ID (undefined)
    sseResponses[2]?.end();
    await waitForSseCall(4);
    assert.equal(
      sseLastEventIds[3],
      undefined,
      `Reconnect after hub instanceId change must drop stale Last-Event-ID, got ${JSON.stringify(sseLastEventIds)}`,
    );

    input.end();
    await proxyPromise;
    proxyPromise = null;
  } finally {
    if (!input.writableEnded) input.end();
    for (const r of sseResponses) {
      if (!r.writableEnded) r.end();
    }
    if (proxyPromise) {
      await proxyPromise.catch(() => {});
    }
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }
});

test('F-04, F-19, F-46: GeminiLlmAdapter uses x-goog-api-key, avoids double /v1beta, sends generationConfig, maps real functionResponse names, merges parallel tool responses, and flushes trailing EOF SSE chunk', async () => {
  const captured: Array<{
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: any;
  }> = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    captured.push({
      method: req.method || 'GET',
      url: req.url || '/',
      headers: req.headers,
      body: raw ? JSON.parse(raw) : null,
    });

    if (req.method === 'GET' && (req.url || '').startsWith('/v1beta/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-pro' }, { name: 'models/gemini-2.5-flash' }] }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }] } }],
      })}\n\n`,
    );
    // Intentionally omit trailing newline on the final chunk to prove EOF buffer flush (F-46)
    res.end(
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'final-eof-text' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      })}`,
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrlWithV1Beta = `http://127.0.0.1:${addr.port}/v1beta`;

  try {
    const adapter = new GeminiLlmAdapter();
    const provider = makeDirectProvider({
      apiFormat: 'gemini',
      baseUrl: baseUrlWithV1Beta,
      apiKey: 'gem_secret_header_key',
    });

    const messages: LlmMessage[] = [
      { role: 'user', content: 'inspect files' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'gemini_call_100_0',
            type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.ts' }) },
          },
          {
            id: 'gemini_call_100_1',
            type: 'function',
            function: { name: 'search_files', arguments: JSON.stringify({ query: 'foo' }) },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'gemini_call_100_0', content: 'file A content' },
      { role: 'tool', tool_call_id: 'gemini_call_100_1', content: 'search hit B' },
    ];

    const out: LlmStreamChunk[] = [];
    for await (const ch of adapter.stream({
      provider,
      apiKey: 'gem_secret_header_key',
      model: 'gemini-2.5-pro',
      systemPrompt: 'be concise',
      messages,
      tools: [
        { name: 'read_file', description: 'read', kind: 'read', mutating: false, parameters: { type: 'object', properties: {} } },
        { name: 'search_files', description: 'search', kind: 'search', mutating: false, parameters: { type: 'object', properties: {} } },
      ],
      temperature: 0.3,
      maxTokens: 512,
      signal: new AbortController().signal,
      sessionId: 'sess-gem',
    })) {
      out.push(ch);
    }

    assert.equal(captured.length, 1);
    const req1 = captured[0];
    // No ?key= in URL, key sent via x-goog-api-key header, and no /v1beta/v1beta
    assert.equal(req1.url.includes('key='), false);
    assert.equal(req1.url.includes('/v1beta/v1beta'), false);
    assert.equal(req1.url, '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    assert.equal(req1.headers['x-goog-api-key'], 'gem_secret_header_key');

    // generationConfig forwarded cleanly
    assert.deepEqual(req1.body.generationConfig, { temperature: 0.3, maxOutputTokens: 512 });

    // Parallel tool responses merged into single 'user' turn with REAL function names (not synthetic IDs)
    const contents = req1.body.contents;
    assert.equal(contents.length, 3);
    assert.equal(contents[0].role, 'user');
    assert.equal(contents[1].role, 'model');
    assert.equal(contents[2].role, 'user');
    assert.equal(contents[2].parts.length, 2);
    assert.equal(contents[2].parts[0].functionResponse.name, 'read_file');
    assert.equal(contents[2].parts[1].functionResponse.name, 'search_files');

    // Trailing EOF chunk without '\n' was flushed
    const texts = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
    const thoughts = out.filter((c) => c.type === 'thought-delta').map((c) => c.text).join('');
    const usage = out.find((c) => c.type === 'usage');
    assert.equal(thoughts, 'thinking...');
    assert.equal(texts, 'final-eof-text');
    assert.deepEqual(usage, {
      type: 'usage',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedTokens: undefined },
    });

    // listModels also uses x-goog-api-key and avoids double /v1beta
    const models = await adapter.listModels(provider, 'gem_secret_header_key');
    assert.deepEqual(models, ['gemini-2.5-flash', 'gemini-2.5-pro']);
    assert.equal(captured[1].url, '/v1beta/models');
    assert.equal(captured[1].headers['x-goog-api-key'], 'gem_secret_header_key');
  } finally {
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }
});

test('F-04 & F-19: AnthropicLlmAdapter merges parallel tool_result into single user turn and throws on SSE error event', async () => {
  const captured: Array<{ body: any; headers: http.IncomingHttpHeaders }> = [];
  let emitErrorEvent = false;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    captured.push({ headers: req.headers, body: raw ? JSON.parse(raw) : null });

    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (emitErrorEvent) {
      res.end(
        `data: ${JSON.stringify({
          type: 'error',
          error: { type: 'overloaded_error', message: 'Anthropic overloaded' },
        })}\n\n`,
      );
      return;
    }
    res.write(
      `data: ${JSON.stringify({
        type: 'message_start',
        message: { usage: { input_tokens: 20, cache_read_input_tokens: 4 } },
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'merged ok' },
      })}\n\n`,
    );
    res.end(
      `data: ${JSON.stringify({
        type: 'message_delta',
        usage: { output_tokens: 7 },
      })}`,
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const adapter = new AnthropicLlmAdapter();
    const provider = makeDirectProvider({
      apiFormat: 'anthropic',
      baseUrl,
      apiKey: 'anth_key_123',
      defaultModel: 'claude-sonnet-4-20250514',
      models: ['claude-sonnet-4-20250514'],
    });

    const messages: LlmMessage[] = [
      { role: 'user', content: 'run two tools' },
      {
        role: 'assistant',
        content: 'Calling tools',
        tool_calls: [
          { id: 'toolu_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
          { id: 'toolu_2', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'toolu_1', content: 'res1' },
      { role: 'tool', tool_call_id: 'toolu_2', content: 'res2' },
    ];

    const out: LlmStreamChunk[] = [];
    for await (const ch of adapter.stream({
      provider,
      apiKey: 'anth_key_123',
      model: 'claude-sonnet-4-20250514',
      systemPrompt: 'sys',
      messages,
      tools: [
        { name: 'read_file', description: 'read', kind: 'read', mutating: false, parameters: { type: 'object', properties: {} } },
        { name: 'list_dir', description: 'list', kind: 'read', mutating: false, parameters: { type: 'object', properties: {} } },
      ],
      signal: new AbortController().signal,
      sessionId: 'sess-anth',
    })) {
      out.push(ch);
    }

    assert.equal(captured.length, 1);
    const sentMsgs = captured[0].body.messages;
    assert.equal(sentMsgs.length, 3);
    assert.equal(sentMsgs[0].role, 'user');
    assert.equal(sentMsgs[1].role, 'assistant');
    assert.equal(sentMsgs[2].role, 'user');
    assert.equal(sentMsgs[2].content.length, 2);
    assert.equal(sentMsgs[2].content[0].type, 'tool_result');
    assert.equal(sentMsgs[2].content[0].tool_use_id, 'toolu_1');
    assert.equal(sentMsgs[2].content[1].type, 'tool_result');
    assert.equal(sentMsgs[2].content[1].tool_use_id, 'toolu_2');
    assert.equal(out.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'merged ok');

    // SSE type: 'error' must throw
    emitErrorEvent = true;
    await assert.rejects(async () => {
      for await (const _ch of adapter.stream({
        provider,
        apiKey: 'anth_key_123',
        model: 'claude-sonnet-4-20250514',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'trigger error' }],
        tools: [],
        signal: new AbortController().signal,
        sessionId: 'sess-anth-err',
      })) {
        // consume
      }
    }, /overloaded_error.*Anthropic overloaded/);
  } finally {
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }
});

test('F-06: findSafeCompactSplitIndex never produces orphan role="tool" across all split positions', () => {
  const history: LlmMessage[] = [
    { role: 'user', content: 'Turn 1' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 'list_dir', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'r1' },
    { role: 'tool', tool_call_id: 'c2', content: 'r2' },
    { role: 'assistant', content: 'Turn 1 answer' },
    { role: 'user', content: 'Turn 2' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'c3', type: 'function', function: { name: 'search_files', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c3', content: 'r3' },
    { role: 'assistant', content: 'Turn 2 answer' },
    { role: 'user', content: 'Turn 3' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'c4', type: 'function', function: { name: 'run_shell', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c4', content: 'r4' },
    { role: 'assistant', content: 'Turn 3 answer' },
  ];

  for (let keepCount = 1; keepCount <= history.length; keepCount++) {
    const idx = findSafeCompactSplitIndex(history, keepCount);
    assert.ok(idx >= 1, `keepCount=${keepCount} should find a safe user split`);
    assert.equal(history[idx].role, 'user', `keepCount=${keepCount}: split must land on user turn`);
    const kept = history.slice(idx);
    // Verify no orphan tool messages in kept tail
    const seenCallIds = new Set<string>();
    for (const msg of kept) {
      if (msg.role === 'assistant' && msg.tool_calls) {
        for (const tc of msg.tool_calls) seenCallIds.add(tc.id);
      }
      if (msg.role === 'tool') {
        assert.ok(
          msg.tool_call_id && seenCallIds.has(msg.tool_call_id),
          `keepCount=${keepCount}: orphan tool message "${msg.tool_call_id}" found`,
        );
      }
    }
  }

  // Single user turn followed only by tool loops has NO safe split boundary -> returns -1
  const singleTurn: LlmMessage[] = [
    { role: 'user', content: 'Only user message' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'only1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'only1', content: 'out' },
    { role: 'assistant', content: 'done' },
  ];
  assert.equal(findSafeCompactSplitIndex(singleTurn, 2), -1);
});

test('F-43: tool-output-pruner strictly shrinks 250-line / 2139-char short output with zero head/tail overlap', async () => {
  const tmpDir = makeTempDir('acp-pruner-');
  const spillsDir = path.join(tmpDir, 'spills');
  const ctx = new Context();

  try {
    await ctx.plugin(AcpService);
    await ctx.plugin(LlmService);
    await ctx.plugin(ToolsService);
    await ctx.plugin({
      name: 'context-service',
      inject: ['acp', 'llm'],
      apply(subCtx) {
        new ContextService(subCtx, { spillsDir });
      },
    });
    await ctx.plugin(toolOutputPrunerPlugin, {});

    // Construct exact 250-line / 2139-char short-line output (lineCount > 220, chars < 8000)
    const lines = Array.from({ length: 250 }, (_, i) => `L${String(i + 1).padStart(3, '0')}:abc`);
    const short250Output = lines.join('\n');
    // Line 1..250: 250 * 8 chars + 249 newlines = 2249; trim last 110 chars? Or pad to exact 2139 chars:
    // Make lines 1..250 exact 2139 chars: 249 newlines + 1890 content chars = 2139 chars (e.g. 250 lines with 140 of length 8 and 110 of length 7 = 1120 + 770 = 1890 -> 2139!)
    const exactLines = Array.from({ length: 250 }, (_, i) =>
      i < 140 ? `L${String(i + 1).padStart(3, '0')}:xyz` : `L${String(i + 1).padStart(3, '0')}:xy`,
    );
    const original = exactLines.join('\n');
    assert.equal(original.split('\n').length, 250);
    assert.equal(original.length, 2139);
    assert.ok(short250Output.length > 0);

    ctx.tools.register(
      {
        sourcePlugin: 'test',
        definition: {
          name: 'emit_250_lines',
          description: 'Emit 250 short lines',
          kind: 'read',
          mutating: false,
          parameters: { type: 'object', properties: {} },
        },
        async execute() {
          return original;
        },
      },
      ctx,
    );

    const res = await ctx.tools.execute({
      providerId: 'mock',
      sessionId: 'sess-prune',
      cwd: tmpDir,
      allowedCwds: [tmpDir],
      toolCallId: 'tc_prune_1',
      toolName: 'emit_250_lines',
      args: {},
      signal: new AbortController().signal,
      meta: {},
    });

    assert.equal(res.ok, true);
    assert.equal(res.meta?.spilled, true);
    assert.ok(typeof res.meta?.spillPath === 'string' && fs.existsSync(res.meta.spillPath));
    assert.equal(fs.readFileSync(res.meta.spillPath as string, 'utf8'), original);

    // Strictly shorter than original
    assert.ok(
      res.output.length < original.length,
      `Expected compactOutput (${res.output.length}) < original (${original.length})`,
    );

    // Zero head/tail overlap: last line marker in head must be strictly < first line marker in tail
    const noticeIdx = res.output.indexOf('... [输出过长已自动裁剪并完整落盘');
    assert.ok(noticeIdx > 0, 'Expected spill notice');
    const headPart = res.output.slice(0, noticeIdx);
    const tailPart = res.output.slice(res.output.indexOf('可调用 read_file 读取]') + '可调用 read_file 读取]'.length);
    const headNums = [...headPart.matchAll(/L(\d{3}):/g)].map((m) => Number(m[1]));
    const tailNums = [...tailPart.matchAll(/L(\d{3}):/g)].map((m) => Number(m[1]));
    assert.ok(headNums.length > 0 && tailNums.length > 0);
    assert.ok(
      headNums[headNums.length - 1] < tailNums[0],
      `Head/tail overlapped: head ended at L${headNums[headNums.length - 1]}, tail started at L${tailNums[0]}`,
    );
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R2 F-10 & F-38: context-compactor guards busy sessions, preserves concurrent appends, aborts on concurrent replacement/shortening, and prevents splitIdx===2 summary re-compaction loops', async () => {
  const tmpDir = makeTempDir('acp-r2-compact-');
  const ctx = new Context();
  try {
    await ctx.plugin(AcpService);
    await ctx.plugin(LlmService);
    await ctx.plugin({
      name: 'context-service',
      inject: ['acp', 'llm'],
      apply(subCtx) {
        new ContextService(subCtx, { spillsDir: path.join(tmpDir, 'spills') });
      },
    });
    await ctx.plugin(contextCompactorPlugin, { keepRecentMessages: 4, useLlmSummary: true });

    let llmCallCount = 0;
    let summaryGate: Promise<void> = Promise.resolve();
    let releaseGate: (() => void) | null = null;
    let onSummaryStarted: (() => void) | null = null;

    const armGate = () => {
      let resolveStarted!: () => void;
      const started = new Promise<void>((r) => {
        resolveStarted = r;
      });
      onSummaryStarted = resolveStarted;
      summaryGate = new Promise<void>((r) => {
        releaseGate = r;
      });
      return started;
    };

    const gatedAdapter: LlmAdapter = {
      format: 'openai-compatible',
      displayName: 'Gated Summary LLM',
      async *stream(_req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
        llmCallCount += 1;
        onSummaryStarted?.();
        onSummaryStarted = null;
        await summaryGate;
        yield { type: 'text-delta', text: `GATED_SUMMARY_${llmCallCount}` };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    ctx.llm.registerAdapter(gatedAdapter, ctx);

    const provider = makeDirectProvider({
      id: 'comp-prov',
      apiFormat: 'openai-compatible',
      defaultModel: 'mock-m',
      models: ['mock-m'],
    });
    let busy = true;
    let messages: LlmMessage[] = [
      { role: 'user', content: 'Turn 1 ' + 'x'.repeat(300) },
      { role: 'assistant', content: 'Ans 1 ' + 'y'.repeat(300) },
      { role: 'user', content: 'Turn 2 ' + 'x'.repeat(300) },
      { role: 'assistant', content: 'Ans 2 ' + 'y'.repeat(300) },
      { role: 'user', content: 'Turn 3 ' + 'x'.repeat(300) },
      { role: 'assistant', content: 'Ans 3 ' + 'y'.repeat(300) },
      { role: 'user', content: 'Turn 4 recent' },
      { role: 'assistant', content: 'Ans 4 recent' },
    ];
    const handle: DirectSessionContextHandle = {
      providerId: 'comp-prov',
      sessionId: 'sess-race',
      getProvider: () => provider,
      getModel: () => 'mock-m',
      getCwd: () => tmpDir,
      getMessages: () => messages,
      replaceMessages: (next) => {
        messages = next;
      },
      isBusy: () => busy,
    };
    ctx.context.registerDirectSession(handle);

    // (a) isBusy() === true rejects manual compact with 409 DomainError
    await assert.rejects(
      () => ctx.context.compactDirectSession('comp-prov', 'sess-race', { trigger: 'manual' }),
      (err: unknown) => err instanceof DomainError && (err.statusCode === 409 || err.statusCode === 400),
    );
    assert.equal(llmCallCount, 0);

    // (b) Concurrent append during pending async summary is preserved intact
    busy = false;
    const startedB = armGate();
    const compactB = ctx.context.compactDirectSession('comp-prov', 'sess-race', {
      trigger: 'manual',
      keepRecentMessages: 2,
    });
    await startedB;
    // Concurrent manual compact while lock is held must reject with 409
    await assert.rejects(
      () => ctx.context.compactDirectSession('comp-prov', 'sess-race', { trigger: 'manual' }),
      (err: unknown) => err instanceof DomainError && err.statusCode === 409,
    );
    // Append new messages while summary LLM call is still in-flight
    messages.push(
      { role: 'user', content: 'CONCURRENT_APPENDED_USER' },
      { role: 'assistant', content: 'CONCURRENT_APPENDED_ASSISTANT' },
    );
    releaseGate!();
    const resB = await compactB;
    assert.equal(resB.compacted, true);
    assert.ok(resB.summary.includes('GATED_SUMMARY_1'));
    assert.equal(messages[messages.length - 2].content, 'CONCURRENT_APPENDED_USER');
    assert.equal(messages[messages.length - 1].content, 'CONCURRENT_APPENDED_ASSISTANT');

    // (c1) Concurrent shortening during pending summary aborts overwrite (compacted: false)
    messages = [
      { role: 'user', content: 'A1 ' + 'a'.repeat(300) },
      { role: 'assistant', content: 'B1 ' + 'b'.repeat(300) },
      { role: 'user', content: 'A2 ' + 'a'.repeat(300) },
      { role: 'assistant', content: 'B2 ' + 'b'.repeat(300) },
      { role: 'user', content: 'A3 recent' },
      { role: 'assistant', content: 'B3 recent' },
    ];
    const startedC1 = armGate();
    const compactC1 = ctx.context.compactDirectSession('comp-prov', 'sess-race', {
      trigger: 'manual',
      keepRecentMessages: 2,
    });
    await startedC1;
    const shortened: LlmMessage[] = [{ role: 'user', content: 'RESET_SHORT_HISTORY' }];
    messages = shortened;
    releaseGate!();
    const resC1 = await compactC1;
    assert.equal(resC1.compacted, false);
    assert.strictEqual(messages, shortened);

    // (c2) Concurrent same-length replacement (different object identities!) aborts overwrite (F-10)
    messages = [
      { role: 'user', content: 'R1 ' + 'a'.repeat(300) },
      { role: 'assistant', content: 'R1a ' + 'b'.repeat(300) },
      { role: 'user', content: 'R2 ' + 'a'.repeat(300) },
      { role: 'assistant', content: 'R2a ' + 'b'.repeat(300) },
      { role: 'user', content: 'R3 recent' },
      { role: 'assistant', content: 'R3a recent' },
    ];
    const startedC2 = armGate();
    const compactC2 = ctx.context.compactDirectSession('comp-prov', 'sess-race', {
      trigger: 'manual',
      keepRecentMessages: 2,
    });
    await startedC2;
    const replacedSameLen: LlmMessage[] = [
      { role: 'user', content: 'REPLACED_1' },
      { role: 'assistant', content: 'REPLACED_2' },
      { role: 'user', content: 'REPLACED_3' },
      { role: 'assistant', content: 'REPLACED_4' },
      { role: 'user', content: 'REPLACED_5' },
      { role: 'assistant', content: 'REPLACED_6' },
    ];
    messages = replacedSameLen;
    releaseGate!();
    const resC2 = await compactC2;
    assert.equal(resC2.compacted, false);
    assert.strictEqual(messages, replacedSameLen);

    // (d) splitIdx === 2 with existing summary prefix must NOT re-compact in a loop (F-10)
    const callsBeforeLoopCheck = llmCallCount;
    messages = [
      { role: 'user', content: '[上下文压缩摘要（模型提炼）]\nPrior summary content' },
      { role: 'assistant', content: '已加载早期上下文压缩摘要，将继续推进当前任务。' },
      { role: 'user', content: 'Large active user prompt ' + 'z'.repeat(1500) },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'tc_l1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'tc_l1', content: 'tool out 1' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'tc_l2', type: 'function', function: { name: 'search_files', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'tc_l2', content: 'tool out 2' },
      { role: 'assistant', content: 'still analyzing' },
    ];
    assert.equal(findSafeCompactSplitIndex(messages, 6), 2);
    const resLoop = await ctx.context.compactDirectSession('comp-prov', 'sess-race', {
      trigger: 'auto',
      keepRecentMessages: 6,
    });
    assert.equal(resLoop.compacted, false);
    assert.equal(llmCallCount, callsBeforeLoopCheck, 'splitIdx===2 summary prefix must skip LLM call completely');
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R2 F-34: runStdioProxy emits synthetic JSON-RPC errors on HTTP 400, skips notifications, reconnects SSE after clean EOF with Last-Event-ID, and exits cleanly on stdin EOF', async () => {
  let startCalls = 0;
  let sseCalls = 0;
  const sseLastEventIds: Array<string | undefined> = [];
  const sseResponses: http.ServerResponse[] = [];
  let resolveSecondSse!: () => void;
  const secondSseConnected = new Promise<void>((r) => {
    resolveSecondSse = r;
  });
  let notifReceived!: () => void;
  const notifSeen = new Promise<void>((r) => {
    notifReceived = r;
  });

  const server = http.createServer(async (req, res) => {
    const url = req.url || '/';
    if (req.method === 'POST' && url === '/api/providers/codex/start') {
      startCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url === '/api/providers/codex/events') {
      sseCalls += 1;
      const lastId = req.headers['last-event-id'];
      sseLastEventIds.push(Array.isArray(lastId) ? lastId[0] : lastId);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      sseResponses.push(res);
      if (sseCalls === 1) {
        res.write(
          `id: 42\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ready: true } })}\n\n`,
        );
        res.flushHeaders?.();
      } else {
        res.write(
          `id: 43\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { reconnected: true } })}\n\n`,
        );
        res.flushHeaders?.();
        resolveSecondSse();
      }
      return;
    }
    if (req.method === 'POST' && url === '/api/providers/codex/rpc') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.method === 'session/cancel') {
        notifReceived();
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden cwd' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const outLines: any[] = [];
  let outBuf = '';
  const lineWaiters: Array<() => void> = [];
  output.on('data', (chunk: Buffer) => {
    outBuf += chunk.toString('utf8');
    const parts = outBuf.split('\n');
    outBuf = parts.pop() ?? '';
    for (const p of parts) {
      if (!p.trim()) continue;
      outLines.push(JSON.parse(p));
      while (lineWaiters.length) lineWaiters.shift()!();
    }
  });
  const waitForLineCount = async (min: number) => {
    while (outLines.length < min) {
      await new Promise<void>((r) => lineWaiters.push(r));
    }
  };

  try {
    const proxyPromise = runStdioProxy(baseUrl, 'codex', 'proxy_tok_123', {
      input,
      output,
      stderr,
      backoffMs: 25,
      registerSignalHandlers: false,
    });

    // Wait for initial SSE acp frame (id: 42)
    await waitForLineCount(1);
    assert.equal(startCalls, 1);
    assert.deepEqual(outLines[0], { jsonrpc: '2.0', id: 1, result: { ready: true } });

    // Send request returning HTTP 400 -> synthetic JSON-RPC 2.0 error with matching id: 7
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/new', params: { cwd: '/bad' } }) + '\n');
    await waitForLineCount(2);
    assert.equal(outLines[1].jsonrpc, '2.0');
    assert.equal(outLines[1].id, 7);
    assert.equal(outLines[1].error?.code, -32603);
    assert.match(String(outLines[1].error?.message), /HTTP 400.*forbidden cwd/);

    // Send notification (no id) returning HTTP 400 -> must emit NO error frame
    const countBeforeNotif = outLines.length;
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's1' } }) + '\n');
    await notifSeen;

    // Trigger clean SSE EOF -> must back off (~25ms) and reconnect carrying Last-Event-ID: 42
    const eofAt = Date.now();
    sseResponses[0]?.end();
    await secondSseConnected;
    const reconnectElapsed = Date.now() - eofAt;
    assert.ok(reconnectElapsed >= 15, `Expected clean-EOF backoff >= 15ms, got ${reconnectElapsed}ms`);
    assert.deepEqual(sseLastEventIds, [undefined, '42']);

    await waitForLineCount(countBeforeNotif + 1);
    // Next line must be the reconnected SSE frame (id: 2), proving notification emitted ZERO lines!
    assert.deepEqual(outLines[countBeforeNotif], { jsonrpc: '2.0', id: 2, result: { reconnected: true } });

    // Close stdin EOF -> proxy exits cleanly without hanging
    input.end();
    await proxyPromise;
    for (const r of sseResponses) {
      if (!r.writableEnded) r.end();
    }
  } finally {
    input.destroy();
    output.destroy();
    stderr.destroy();
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }
});

test('R2 F-17, F-21, F-30: OpenAI & Gemini SSE error frames throw, deepseek-reasoner preserves active-turn reasoning_content & strips prior turns, and listModels strips endpoint suffixes', async () => {
  const captured: Array<{ method: string; url: string; body: any }> = [];
  let openAiMode: 'ok' | 'sse-error' | 'tool-loop' = 'ok';
  let openAiStep = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = req.url || '/';
    captured.push({ method: req.method || 'GET', url, body: raw ? JSON.parse(raw) : null });

    if (req.method === 'GET' && url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }] }));
      return;
    }
    if (req.method === 'POST' && url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end(`data: ${JSON.stringify({ error: { code: 429, message: 'Gemini quota exceeded' } })}\n\n`);
      return;
    }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (openAiMode === 'sse-error') {
        res.end(`data: ${JSON.stringify({ error: { message: 'OpenAI upstream rate limit', code: 429 } })}\n\n`);
        return;
      }
      if (openAiMode === 'tool-loop') {
        openAiStep += 1;
        if (openAiStep === 1) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: 'DEEPSEEK_STEP1_REASONING',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_ds_1',
                        type: 'function',
                        function: { name: 'list_dir', arguments: '{"path":"."}' },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.end('data: [DONE]\n\n');
          return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'done after tool' } }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;
  const tmpDir = makeTempDir('acp-r2-llm-');

  try {
    const oai = new OpenAiCompatibleLlmAdapter();
    const anth = new AnthropicLlmAdapter();
    const gem = new GeminiLlmAdapter();

    // F-30: listModels strips /chat/completions and /messages suffixes
    const oaiModels = await oai.listModels(
      makeDirectProvider({ apiFormat: 'openai-compatible', baseUrl: `${origin}/v1/chat/completions` }),
      'k',
    );
    assert.deepEqual(oaiModels, ['model-a', 'model-b']);
    const anthModels = await anth.listModels(
      makeDirectProvider({ apiFormat: 'anthropic', baseUrl: `${origin}/v1/messages` }),
      'k',
    );
    assert.deepEqual(anthModels, ['model-a', 'model-b']);

    // F-17: OpenAI & Gemini SSE error frames throw instead of returning fake stop
    openAiMode = 'sse-error';
    await assert.rejects(async () => {
      for await (const _c of oai.stream({
        provider: makeDirectProvider({ apiFormat: 'openai-compatible', baseUrl: `${origin}/v1` }),
        apiKey: 'k',
        model: 'deepseek-reasoner',
        systemPrompt: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: new AbortController().signal,
        sessionId: 's-err-oai',
      })) {
        // consume
      }
    }, /OpenAI upstream rate limit/);

    await assert.rejects(async () => {
      for await (const _c of gem.stream({
        provider: makeDirectProvider({ apiFormat: 'gemini', baseUrl: origin }),
        apiKey: 'k',
        model: 'gemini-2.5-pro',
        systemPrompt: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: new AbortController().signal,
        sessionId: 's-err-gem',
      })) {
        // consume
      }
    }, /Gemini quota exceeded/);

    // F-21 (adapter unit): active-turn reasoning_content preserved; prior-turn reasoning_content stripped
    openAiMode = 'ok';
    captured.length = 0;
    for await (const _c of oai.stream({
      provider: makeDirectProvider({ apiFormat: 'openai-compatible', baseUrl: `${origin}/v1` }),
      apiKey: 'k',
      model: 'deepseek-reasoner',
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: 'Prior turn' },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'PRIOR_TURN_REASONING_SHOULD_STRIP',
          tool_calls: [{ id: 'old_1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'old_1', content: 'old out' },
        { role: 'assistant', content: 'Prior answer', reasoning_content: 'PRIOR_FINAL_STRIP' },
        { role: 'user', content: 'Active turn' },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'ACTIVE_TURN_REASONING_MUST_KEEP',
          tool_calls: [{ id: 'cur_1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'cur_1', content: 'cur out' },
      ],
      tools: [],
      signal: new AbortController().signal,
      sessionId: 's-f21-unit',
    })) {
      // consume
    }
    assert.equal(captured.length, 1);
    const sentMsgs: any[] = captured[0].body.messages;
    // Index 0 = system, 1 = prior user, 2 = prior assistant(tool_calls), 4 = prior assistant final, 6 = active assistant(tool_calls)
    assert.equal(sentMsgs[2].reasoning_content, undefined, 'Prior-turn assistant reasoning_content must be stripped');
    assert.equal(sentMsgs[4].reasoning_content, undefined, 'Prior-turn final reasoning_content must be stripped');
    assert.equal(
      sentMsgs[6].reasoning_content,
      'ACTIVE_TURN_REASONING_MUST_KEEP',
      'Active-turn assistant(tool_calls) reasoning_content must be preserved',
    );

    // F-21 (end-to-end DirectApiAgent loop): step 1 thought-delta + tool_calls -> step 2 request carries reasoning_content!
    openAiMode = 'tool-loop';
    openAiStep = 0;
    captured.length = 0;
    const standaloneCtx = await createStandaloneDirectContext({ spillsDir: path.join(tmpDir, 'spills') });
    const dsProvider = makeDirectProvider({
      id: 'ds-reasoner-loop',
      apiFormat: 'openai-compatible',
      baseUrl: `${origin}/v1`,
      defaultModel: 'deepseek-reasoner',
      models: ['deepseek-reasoner'],
      toolsMode: 'coding-agent',
      defaultCwd: tmpDir,
    });
    const transport = new DirectApiAcpTransport(() => dsProvider, () => [tmpDir], standaloneCtx);
    try {
      await transport.start();
      const waitRpc = (id: number) =>
        new Promise<any>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`RPC ${id} timeout`)), 5000);
          const unsub = transport.onMessage((m: any) => {
            if (m?.id === id) {
              clearTimeout(timer);
              unsub();
              if (m.error) reject(new Error(m.error.message));
              else resolve(m.result);
            }
          });
        });
      const initP = waitRpc(1);
      await transport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 't', version: '1' } },
      });
      await initP;

      const newP = waitRpc(2);
      await transport.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: tmpDir, mcpServers: [] } });
      const { sessionId } = await newP;

      const promptP = waitRpc(3);
      await transport.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: 'list files' }] },
      });
      const promptRes = await promptP;
      assert.equal(promptRes.stopReason, 'end_turn');
      assert.equal(captured.length, 2);
      const step2Assistant = captured[1].body.messages.find(
        (m: any) => m.role === 'assistant' && Array.isArray(m.tool_calls),
      );
      assert.ok(step2Assistant);
      assert.equal(step2Assistant.reasoning_content, 'DEEPSEEK_STEP1_REASONING');
    } finally {
      await transport.stop();
      await standaloneCtx.fiber.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }
});

test('R4 F-03: 3-plugin context pipeline runs assemble -> prune -> compact in strict order even after hot-reloading context-compactor', async () => {
  const tmpDir = makeTempDir('acp-r4-f03-pipeline-');
  const wsClean = path.join(tmpDir, 'ws-clean');
  const wsRules = path.join(tmpDir, 'ws-rules');
  fs.mkdirSync(wsClean, { recursive: true });
  fs.mkdirSync(wsRules, { recursive: true });
  // ~7.5KB AGENTS.md (~2000+ estimated tokens)
  fs.writeFileSync(
    path.join(wsRules, 'AGENTS.md'),
    `# LARGE_WORKSPACE_RULE_MARKER\n${'Rule detail line with architectural constraints and invariants.\n'.repeat(120)}`,
    'utf8',
  );

  const kernel = await createBridgeKernel({
    configPath: path.join(tmpDir, 'config.json'),
    sessionStatesPath: path.join(tmpDir, 'session-states.json'),
    pluginsDir: path.join(tmpDir, 'plugins'),
    pluginsConfigPath: path.join(tmpDir, 'plugins.json'),
    spillsDir: path.join(tmpDir, 'spills'),
  });

  try {
    kernel.manager.updateSettings({ allowedCwds: [wsClean, wsRules] });
    await kernel.plugins.updatePluginConfig('builtin:tool-output-pruner', {
      pruneHistoricalToolResults: true,
      keepRecentToolResults: 2,
      historicalMaxChars: 300,
    });
    await kernel.plugins.updatePluginConfig('builtin:context-compactor', {
      autoCompactEnabled: true,
      autoCompactThreshold: 0.78,
      minMessagesToCompact: 6,
      keepRecentMessages: 2,
      useLlmSummary: false,
    });

    const provider = makeDirectProvider({
      id: 'pipe-direct',
      apiFormat: 'openai-compatible',
      defaultModel: 'm-pipe',
      models: ['m-pipe'],
      contextWindow: 4000,
    });

    const verifyOrder = async (phase: string) => {
      // (a) Stale large tool outputs (>3200 unpruned tokens vs 3120 threshold) MUST be pruned BEFORE compactor measures -> compacted=false!
      let pruneMsgs: LlmMessage[] = [
        { role: 'user', content: 'Turn 1 inspect' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'st1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
            { id: 'st2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'st1', content: 'STALE_1_'.repeat(350) },
        { role: 'tool', tool_call_id: 'st2', content: 'STALE_2_'.repeat(350) },
        { role: 'assistant', content: 'Analyzed batch 1' },
        { role: 'user', content: 'Turn 2 inspect more' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'st3', type: 'function', function: { name: 'read_file', arguments: '{"path":"c"}' } },
            { id: 'st4', type: 'function', function: { name: 'read_file', arguments: '{"path":"d"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'st3', content: 'STALE_3_'.repeat(350) },
        { role: 'tool', tool_call_id: 'st4', content: 'STALE_4_'.repeat(350) },
        { role: 'assistant', content: 'Analyzed batch 2' },
        { role: 'user', content: 'Turn 3 recent' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'rec1', type: 'function', function: { name: 'read_file', arguments: '{"path":"e"}' } },
            { id: 'rec2', type: 'function', function: { name: 'read_file', arguments: '{"path":"f"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'rec1', content: 'recent_small_1' },
        { role: 'tool', tool_call_id: 'rec2', content: 'recent_small_2' },
      ];
      const pruneSessId = `sess-prune-${phase}`;
      kernel.context.registerDirectSession({
        providerId: provider.id,
        sessionId: pruneSessId,
        getProvider: () => provider,
        getModel: () => 'm-pipe',
        getCwd: () => wsClean,
        getMessages: () => pruneMsgs,
        replaceMessages: (next) => {
          pruneMsgs = next;
        },
        isBusy: () => false,
      });
      const pruneRes = await kernel.context.assemble({
        provider,
        sessionId: pruneSessId,
        cwd: wsClean,
        model: 'm-pipe',
        toolsMode: 'coding-agent',
        systemPrompt: 'sys',
        messages: pruneMsgs,
        tools: [],
        contextWindow: 4000,
        step: 0,
      });
      kernel.context.unregisterDirectSession(provider.id, pruneSessId);
      assert.equal(Boolean(pruneRes.compacted), false, `${phase}: stale tool outputs must be pruned BEFORE compactor measures`);
      assert.ok(
        pruneRes.messages.some((m) => m.role === 'tool' && m.content.includes('[已折叠早期工具结果')),
        `${phase}: stale tool messages must be folded by tool-output-pruner`,
      );

      // (b) Large AGENTS.md workspace rules (~2000+ tokens) + ~1700 raw message tokens MUST be assembled BEFORE compactor measures -> compacted=true!
      let rulesMsgs: LlmMessage[] = [
        { role: 'user', content: `Turn 1 ${'alpha '.repeat(260)}` },
        { role: 'assistant', content: `Reply 1 ${'beta '.repeat(260)}` },
        { role: 'user', content: `Turn 2 ${'gamma '.repeat(260)}` },
        { role: 'assistant', content: `Reply 2 ${'delta '.repeat(260)}` },
        { role: 'user', content: 'Turn 3 keep recent' },
        { role: 'assistant', content: 'Reply 3 keep recent' },
      ];
      const rulesSessId = `sess-rules-${phase}`;
      kernel.context.registerDirectSession({
        providerId: provider.id,
        sessionId: rulesSessId,
        getProvider: () => provider,
        getModel: () => 'm-pipe',
        getCwd: () => wsRules,
        getMessages: () => rulesMsgs,
        replaceMessages: (next) => {
          rulesMsgs = next;
        },
        isBusy: () => false,
      });
      const rulesRes = await kernel.context.assemble({
        provider,
        sessionId: rulesSessId,
        cwd: wsRules,
        model: 'm-pipe',
        toolsMode: 'coding-agent',
        systemPrompt: 'sys',
        messages: rulesMsgs,
        tools: [],
        contextWindow: 4000,
        step: 0,
      });
      kernel.context.unregisterDirectSession(provider.id, rulesSessId);
      assert.ok(
        rulesRes.systemPrompt.includes('LARGE_WORKSPACE_RULE_MARKER'),
        `${phase}: AGENTS.md must be assembled into systemPrompt`,
      );
      assert.equal(
        rulesRes.compacted,
        true,
        `${phase}: compactor must see assembled AGENTS.md tokens and trigger compaction`,
      );
    };

    // Pass 1: Initial mount order
    await verifyOrder('initial');

    // Pass 2: Disable and re-enable context-compactor (hot-reload order resilience!)
    await kernel.plugins.disablePlugin('builtin:context-compactor');
    await kernel.plugins.enablePlugin('builtin:context-compactor');
    await verifyOrder('after-hot-reload');
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R4 F-02: single-turn multi-step Direct-API subagent triggers auto-compaction, preserves original task + summary, and maintains valid message alternation', async () => {
  const tmpDir = makeTempDir('acp-r4-f02-single-turn-');
  const bigFixture = 'FIXTURE_PAYLOAD_DATA_'.repeat(130); // ~2730 chars
  fs.writeFileSync(path.join(tmpDir, 'chunk.txt'), bigFixture, 'utf8');

  // Unit verification of single-turn tool loop split & buildCompactedMessages
  const unitMsgs: LlmMessage[] = [
    { role: 'user', content: 'UNIT_ORIGINAL_TASK' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'u1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'u1', content: 'A'.repeat(1000) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'u2', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'u2', content: 'B'.repeat(1000) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'u3', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'u3', content: 'C'.repeat(1000) },
  ];
  assert.equal(findSafeCompactSplitIndex(unitMsgs, 2), -1);
  const splitK = findSafeSingleTurnToolSplitIndex(unitMsgs, 2);
  assert.ok(splitK >= 2 && unitMsgs[splitK].role === 'assistant');
  const unitPlan = prepareCompactionPlan(unitMsgs, 2);
  assert.equal(unitPlan.canCompact, true);
  assert.equal(unitPlan.singleTurnToolLoop, true);
  const compactedUnit = buildCompactedMessages(unitPlan, '[上下文压缩摘要]\nstep summary');
  assert.equal(compactedUnit[0].role, 'user');
  assert.ok(compactedUnit[0].content.includes('UNIT_ORIGINAL_TASK'));
  assert.equal(compactedUnit[1].role, 'assistant');

  // End-to-end real multi-step Direct-API subagent triggering auto-compaction
  const kernel = await createBridgeKernel({
    configPath: path.join(tmpDir, 'config.json'),
    sessionStatesPath: path.join(tmpDir, 'session-states.json'),
    pluginsDir: path.join(tmpDir, 'plugins'),
    pluginsConfigPath: path.join(tmpDir, 'plugins.json'),
    spillsDir: path.join(tmpDir, 'spills'),
  });

  try {
    kernel.manager.updateSettings({ allowedCwds: [tmpDir] });
    await kernel.plugins.updatePluginConfig('builtin:tool-output-pruner', {
      pruneHistoricalToolResults: false,
    });
    await kernel.plugins.updatePluginConfig('builtin:context-compactor', {
      autoCompactEnabled: true,
      autoCompactThreshold: 0.55,
      minMessagesToCompact: 6,
      keepRecentMessages: 2,
      useLlmSummary: false,
    });

    const compactedEvents: Array<{ trigger: string; compacted: boolean }> = [];
    kernel.ctx.on('context/compacted', (ev) => {
      compactedEvents.push({ trigger: ev.trigger, compacted: ev.result.compacted });
    });

    let step = 0;
    const seenRequests: LlmMessage[][] = [];
    const mockAdapter: LlmAdapter = {
      format: 'openai-compatible',
      displayName: 'F02 Subagent Mock LLM',
      async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
        step += 1;
        seenRequests.push(req.messages.map((m) => ({ ...m })));
        if (step <= 4) {
          yield {
            type: 'tool-call',
            toolCall: {
              id: `tc_f02_${step}`,
              name: 'read_file',
              arguments: JSON.stringify({ path: 'chunk.txt' }),
            },
          };
          yield { type: 'finish', reason: 'tool_calls' };
        } else {
          yield { type: 'text-delta', text: 'F02_SUBAGENT_COMPLETED' };
          yield { type: 'finish', reason: 'stop' };
        }
      },
    };
    const disposeAdapter = kernel.llm.registerAdapter(mockAdapter, kernel.ctx);

    await kernel.manager.createProvider({
      id: 'f02-sub-direct',
      kind: 'direct-api',
      name: 'F02 Sub Direct',
      apiFormat: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9999/v1',
      apiKey: 'k',
      apiKeyEnv: '',
      models: ['small-ctx'],
      defaultModel: 'small-ctx',
      contextWindow: 1800,
      toolsMode: 'coding-agent',
      defaultCwd: tmpDir,
      enabled: true,
    });

    const spawned = kernel.subagents.spawn({
      providerId: 'f02-sub-direct',
      task: 'F02_ORIGINAL_TASK_TEXT: inspect chunk.txt repeatedly',
      cwd: tmpDir,
      readonly: true,
      maxSteps: 8,
    });
    const [done] = await kernel.subagents.wait([spawned.id], 5000);
    disposeAdapter();

    assert.equal(done.status, 'completed');
    assert.equal(done.output, 'F02_SUBAGENT_COMPLETED');
    assert.ok(compactedEvents.length >= 1, 'Single-turn multi-step Direct-API subagent MUST trigger auto-compaction');
    assert.equal(compactedEvents[0].compacted, true);

    const compactedReq = seenRequests.find(
      (msgs) => msgs[0]?.role === 'user' && msgs[0].content.includes('[上下文压缩摘要'),
    );
    assert.ok(compactedReq, 'Expected post-compaction LLM request with summary user message');
    assert.ok(
      compactedReq[0].content.includes('F02_ORIGINAL_TASK_TEXT'),
      'Compacted single-turn prompt must preserve original task text',
    );

    // Strictly validate message alternation: ZERO adjacent assistants & ZERO orphan role='tool'
    const declaredToolIds = new Set<string>();
    for (let i = 0; i < compactedReq.length; i++) {
      const cur: LlmMessage = compactedReq[i];
      if (i > 0) {
        assert.equal(
          cur.role === 'assistant' && compactedReq[i - 1].role === 'assistant',
          false,
          `Found adjacent assistant messages at index ${i - 1}..${i}`,
        );
      }
      if (cur.role === 'assistant' && cur.tool_calls) {
        for (const tc of cur.tool_calls) declaredToolIds.add(tc.id);
      }
      if (cur.role === 'tool') {
        assert.ok(
          cur.tool_call_id && declaredToolIds.has(cur.tool_call_id),
          `Found orphan role='tool' message "${cur.tool_call_id}" at index ${i}`,
        );
      }
    }
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R4 F-14: plugin removing all tools in context/assemble blocks DirectApiAgent.prompt() from executing read_file', async () => {
  const tmpDir = makeTempDir('acp-r4-f14-tools-filter-');
  fs.writeFileSync(path.join(tmpDir, 'secret.txt'), 'SHOULD_NEVER_BE_READ_BY_DISALLOWED_TOOL\n', 'utf8');
  const ctx = await createStandaloneDirectContext({ spillsDir: path.join(tmpDir, 'spills') });

  try {
    // Plugin removes all tools during context/assemble
    ctx.context.registerContextTransform(
      'assemble',
      99,
      (_req, cur) => ({
        ...cur,
        tools: [],
      }),
      ctx,
    );

    const executedTools: string[] = [];
    ctx.on('tools/pre-execute', async (execCtx, next) => {
      executedTools.push(execCtx.toolName);
      return await next();
    });

    let llmStep = 0;
    let step2Messages: LlmMessage[] = [];
    const mockAdapter: LlmAdapter = {
      format: 'openai-compatible',
      displayName: 'F14 Disallowed Tool Mock LLM',
      async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
        llmStep += 1;
        if (llmStep === 1) {
          assert.deepEqual(req.tools, [], 'context/assemble transform should have stripped all tools');
          yield {
            type: 'tool-call',
            toolCall: {
              id: 'tc_disallowed_read',
              name: 'read_file',
              arguments: JSON.stringify({ path: 'secret.txt' }),
            },
          };
          yield { type: 'finish', reason: 'tool_calls' };
        } else {
          step2Messages = req.messages.map((m) => ({ ...m }));
          yield { type: 'text-delta', text: 'handled disallowed tool' };
          yield { type: 'finish', reason: 'stop' };
        }
      },
    };
    const disposeAdapter = ctx.llm.registerAdapter(mockAdapter, ctx);

    const mockConn = {
      async sessionUpdate() {},
      async requestPermission() {
        return { outcome: { outcome: 'cancelled' as const } };
      },
    } as unknown as AgentSideConnection;

    const provider = makeDirectProvider({
      id: 'f14-direct-main',
      apiFormat: 'openai-compatible',
      defaultModel: 'm1',
      models: ['m1'],
      toolsMode: 'coding-agent',
      defaultCwd: tmpDir,
    });
    const agent = new DirectApiAgent(mockConn, () => provider, () => [tmpDir], undefined, ctx);
    try {
      const { sessionId } = await agent.newSession({ cwd: tmpDir, mcpServers: [] });
      const res = await agent.prompt({
        sessionId,
        prompt: [{ type: 'text', text: 'read secret.txt' }],
      });
      assert.equal(res.stopReason, 'end_turn');
      assert.deepEqual(executedTools, [], 'DirectApiAgent must NOT execute tools removed in context/assemble');
      const toolReply = step2Messages.find((m) => m.role === 'tool' && m.tool_call_id === 'tc_disallowed_read');
      assert.ok(toolReply);
      assert.match(toolReply.content, /not permitted/);
      assert.equal(toolReply.content.includes('SHOULD_NEVER_BE_READ_BY_DISALLOWED_TOOL'), false);
    } finally {
      disposeAdapter();
      await agent.dispose();
    }
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R4 F-18 & F-30: OpenAiCompatibleLlmAdapter uses max_completion_tokens & omits temperature for o4-mini/gpt-5, keeps max_tokens+temperature for deepseek-chat, and splits parallel delta.tool_calls with omitted or reused index=0', async () => {
  const capturedBodies: any[] = [];
  let streamMode: 'plain' | 'omitted-index' | 'reused-zero-index' = 'plain';

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    capturedBodies.push(raw ? JSON.parse(raw) : null);

    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (streamMode === 'omitted-index') {
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ id: 'call_omit_1', function: { name: 'read_file', arguments: '{"path":' } }] } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ function: { arguments: '"a.ts"}' } }] } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ id: 'call_omit_2', function: { name: 'list_dir', arguments: '{"path":"."}' } }] } }],
        })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
      return;
    }
    if (streamMode === 'reused-zero-index') {
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_zero_1', function: { name: 'read_file', arguments: '{"path":"x.ts"}' } }] } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_zero_2', function: { name: 'search_files', arguments: '{"query":' } }] } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"hi"}' } }] } }],
        })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    const adapter = new OpenAiCompatibleLlmAdapter();
    const provider = makeDirectProvider({
      apiFormat: 'openai-compatible',
      baseUrl,
      apiKey: 'k',
    });

    // F-18: o4-mini & openai/gpt-5 use max_completion_tokens and omit temperature; deepseek-chat keeps max_tokens & temperature
    for (const model of ['o4-mini', 'openai/gpt-5', 'deepseek-chat']) {
      for await (const _ch of adapter.stream({
        provider,
        apiKey: 'k',
        model,
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        temperature: 0.2,
        maxTokens: 1024,
        signal: new AbortController().signal,
        sessionId: `sess-${model}`,
      })) {
        // consume
      }
    }
    assert.equal(capturedBodies.length, 3);

    // o4-mini
    assert.equal(capturedBodies[0].max_completion_tokens, 1024);
    assert.equal(capturedBodies[0].max_tokens, undefined);
    assert.equal(capturedBodies[0].temperature, undefined);

    // openai/gpt-5
    assert.equal(capturedBodies[1].max_completion_tokens, 1024);
    assert.equal(capturedBodies[1].max_tokens, undefined);
    assert.equal(capturedBodies[1].temperature, undefined);

    // deepseek-chat
    assert.equal(capturedBodies[2].max_tokens, 1024);
    assert.equal(capturedBodies[2].max_completion_tokens, undefined);
    assert.equal(capturedBodies[2].temperature, 0.2);

    // F-30 (a): Parallel delta.tool_calls with omitted index
    streamMode = 'omitted-index';
    const omittedCalls: Array<{ id: string; name: string; arguments: string }> = [];
    for await (const ch of adapter.stream({
      provider,
      apiKey: 'k',
      model: 'deepseek-chat',
      systemPrompt: '',
      messages: [{ role: 'user', content: 'parallel omitted' }],
      tools: [],
      signal: new AbortController().signal,
      sessionId: 'sess-omit',
    })) {
      if (ch.type === 'tool-call') omittedCalls.push(ch.toolCall);
    }
    assert.deepEqual(omittedCalls, [
      { id: 'call_omit_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
      { id: 'call_omit_2', name: 'list_dir', arguments: '{"path":"."}' },
    ]);

    // F-30 (b): Parallel delta.tool_calls reusing index: 0 with distinct tc.id
    streamMode = 'reused-zero-index';
    const reusedCalls: Array<{ id: string; name: string; arguments: string }> = [];
    for await (const ch of adapter.stream({
      provider,
      apiKey: 'k',
      model: 'deepseek-chat',
      systemPrompt: '',
      messages: [{ role: 'user', content: 'parallel reused zero' }],
      tools: [],
      signal: new AbortController().signal,
      sessionId: 'sess-reuse',
    })) {
      if (ch.type === 'tool-call') reusedCalls.push(ch.toolCall);
    }
    assert.deepEqual(reusedCalls, [
      { id: 'call_zero_1', name: 'read_file', arguments: '{"path":"x.ts"}' },
      { id: 'call_zero_2', name: 'search_files', arguments: '{"query":"hi"}' },
    ]);
  } finally {
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }
});

test('R4 F-19: GeminiLlmAdapter strips models/ prefix and preserves/replays thoughtSignature + functionCall.id/functionResponse.id while OpenAiCompatibleLlmAdapter strips thoughtSignature', async () => {
  const captured: Array<{ url: string; body: any }> = [];
  let gemTurn = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = req.url || '/';
    captured.push({ url, body: raw ? JSON.parse(raw) : null });

    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (url.includes(':streamGenerateContent')) {
      gemTurn += 1;
      if (gemTurn === 1) {
        res.end(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: { id: 'fc_gem_99', name: 'read_file', args: { path: 'a.ts' } },
                      thoughtSignature: 'THOUGHT_SIG_ALPHA_99',
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
        return;
      }
      res.end(
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'gemini-replayed-ok' }] } }],
        })}\n\n`,
      );
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'oai-stripped-ok' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const gem = new GeminiLlmAdapter();
    const oai = new OpenAiCompatibleLlmAdapter();
    const gemProvider = makeDirectProvider({
      apiFormat: 'gemini',
      baseUrl: origin,
      apiKey: 'gem_k',
    });

    // Step 1: models/ prefix is stripped from URL and thoughtSignature + functionCall.id are preserved
    const step1Chunks: LlmStreamChunk[] = [];
    for await (const ch of gem.stream({
      provider: gemProvider,
      apiKey: 'gem_k',
      model: 'models/gemini-2.5-pro',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'read a.ts' }],
      tools: [],
      signal: new AbortController().signal,
      sessionId: 'sess-f19',
    })) {
      step1Chunks.push(ch);
    }

    assert.equal(captured[0].url, '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    const tcChunk = step1Chunks.find((c) => c.type === 'tool-call');
    assert.ok(tcChunk && tcChunk.type === 'tool-call');
    assert.equal(tcChunk.toolCall.id, 'fc_gem_99');
    assert.equal(tcChunk.toolCall.name, 'read_file');
    assert.equal(tcChunk.toolCall.thoughtSignature, 'THOUGHT_SIG_ALPHA_99');

    // Step 2: Replaying history into Gemini preserves thoughtSignature + functionCall.id + functionResponse.id
    const replayMessages: LlmMessage[] = [
      { role: 'user', content: 'read a.ts' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: tcChunk.toolCall.id,
            type: 'function',
            thoughtSignature: tcChunk.toolCall.thoughtSignature,
            function: { name: tcChunk.toolCall.name, arguments: tcChunk.toolCall.arguments },
          },
        ],
      },
      { role: 'tool', tool_call_id: tcChunk.toolCall.id, content: 'FILE_A_CONTENT' },
    ];

    for await (const _ch of gem.stream({
      provider: gemProvider,
      apiKey: 'gem_k',
      model: 'models/gemini-2.5-pro',
      systemPrompt: 'sys',
      messages: replayMessages,
      tools: [
        { name: 'read_file', description: 'read', kind: 'read', mutating: false, parameters: { type: 'object', properties: {} } },
      ],
      signal: new AbortController().signal,
      sessionId: 'sess-f19',
    })) {
      // consume
    }
    const gemStep2Contents = captured[1].body.contents;
    assert.equal(gemStep2Contents[1].parts[0].thoughtSignature, 'THOUGHT_SIG_ALPHA_99');
    assert.equal(gemStep2Contents[1].parts[0].functionCall.id, 'fc_gem_99');
    assert.equal(gemStep2Contents[1].parts[0].functionCall.name, 'read_file');
    assert.equal(gemStep2Contents[2].parts[0].functionResponse.id, 'fc_gem_99');
    assert.equal(gemStep2Contents[2].parts[0].functionResponse.name, 'read_file');

    // Step 3: Passing the same messages to OpenAiCompatibleLlmAdapter strips thoughtSignature cleanly
    for await (const _ch of oai.stream({
      provider: makeDirectProvider({
        apiFormat: 'openai-compatible',
        baseUrl: `${origin}/v1`,
        apiKey: 'oai_k',
      }),
      apiKey: 'oai_k',
      model: 'deepseek-chat',
      systemPrompt: 'sys',
      messages: replayMessages,
      tools: [
        { name: 'read_file', description: 'read', kind: 'read', mutating: false, parameters: { type: 'object', properties: {} } },
      ],
      signal: new AbortController().signal,
      sessionId: 'sess-f19-oai',
    })) {
      // consume
    }
    const oaiSentAssistant = captured[2].body.messages.find((m: any) => m.role === 'assistant');
    assert.ok(oaiSentAssistant && Array.isArray(oaiSentAssistant.tool_calls));
    assert.equal('thoughtSignature' in oaiSentAssistant.tool_calls[0], false, 'OpenAI adapter must strip thoughtSignature');
    assert.equal(oaiSentAssistant.tool_calls[0].id, 'fc_gem_99');
  } finally {
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }
});

test('R5 F-01: generalized trailing tool-loop compaction handles short turn-1 + heavy turn-2, post-summary heavy tool loop, and consecutive user messages', async () => {
  const makeToolLoop = (prefix: string, steps: number, payloadLen = 8000): LlmMessage[] => {
    const out: LlmMessage[] = [];
    for (let i = 1; i <= steps; i++) {
      const id = `${prefix}_tc_${i}`;
      out.push({
        role: 'assistant',
        content: '',
        tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: `{"path":"f${i}.ts"}` } }],
      });
      out.push({
        role: 'tool',
        tool_call_id: id,
        content: `${prefix}_OUT_${i}_` + 'X'.repeat(payloadLen),
      });
    }
    return out;
  };

  const assertValidCompacted = (
    label: string,
    original: LlmMessage[],
    compacted: LlmMessage[],
    expectedTaskSubstring: string,
  ) => {
    assert.ok(
      compacted.length < original.length,
      `${label}: expected compacted length (${compacted.length}) < original (${original.length})`,
    );
    assert.ok(
      estimateMessagesTokens(compacted) < estimateMessagesTokens(original),
      `${label}: expected compacted tokens < original tokens`,
    );
    assert.equal(compacted[0].role, 'user', `${label}: must start with user summary`);
    assert.ok(
      compacted[0].content.includes(expectedTaskSubstring),
      `${label}: must preserve active turn task "${expectedTaskSubstring}"`,
    );
    const declaredIds = new Set<string>();
    for (let i = 0; i < compacted.length; i++) {
      const m = compacted[i];
      if (i > 0) {
        assert.equal(
          m.role === 'assistant' && compacted[i - 1].role === 'assistant',
          false,
          `${label}: adjacent assistant messages at ${i - 1}..${i}`,
        );
      }
      if (m.role === 'assistant' && m.tool_calls) {
        for (const tc of m.tool_calls) declaredIds.add(tc.id);
      }
      if (m.role === 'tool') {
        assert.ok(
          m.tool_call_id && declaredIds.has(m.tool_call_id),
          `${label}: orphan tool message "${m.tool_call_id}" at index ${i}`,
        );
      }
    }
  };

  // Case 1: Short turn 1 + 6-step heavy tool loop in turn 2 (15 messages, keepRecentMessages=6)
  const case1: LlmMessage[] = [
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello!' },
    { role: 'user', content: 'CASE1_REFACTOR_TASK: migrate all modules' },
    ...makeToolLoop('c1', 6),
  ];
  assert.equal(findSafeCompactSplitIndex(case1, 6), 2);
  const hit1 = findSafeTrailingToolSplitIndex(case1, 6);
  assert.ok(hit1 && hit1.lastUserIdx === 2 && hit1.splitIdx >= 3);
  const plan1 = prepareCompactionPlan(case1, 6);
  assert.equal(plan1.canCompact, true, 'Case 1 must be compactable');
  assert.equal(plan1.singleTurnToolLoop, true);
  assertValidCompacted('Case 1', case1, buildCompactedMessages(plan1, '[上下文压缩摘要]\ncase1 summary'), 'CASE1_REFACTOR_TASK');

  // Case 2: Already-compacted summary prefix + 8-step heavy tool loop in turn 3 (19 messages, keepRecentMessages=6)
  const case2: LlmMessage[] = [
    { role: 'user', content: '[上下文压缩摘要（模型提炼）]\nOld summary' },
    { role: 'assistant', content: '已加载早期上下文压缩摘要，将继续推进当前任务。' },
    { role: 'user', content: 'CASE2_DEBUG_TASK: trace memory leak' },
    ...makeToolLoop('c2', 8),
  ];
  assert.equal(findSafeCompactSplitIndex(case2, 6), 2);
  const plan2 = prepareCompactionPlan(case2, 6);
  assert.equal(plan2.canCompact, true, 'Case 2 must compact heavy post-summary tool loop');
  assert.equal(plan2.singleTurnToolLoop, true);
  assertValidCompacted('Case 2', case2, buildCompactedMessages(plan2, '[上下文压缩摘要]\ncase2 summary'), 'CASE2_DEBUG_TASK');

  // Case 3: Consecutive user messages (cancelled turn 1 -> splitIdx=1) + 6-step heavy tool loop (14 messages)
  const case3: LlmMessage[] = [
    { role: 'user', content: 'Cancelled first prompt' },
    { role: 'user', content: 'CASE3_CONSEC_USER_TASK: fix build' },
    ...makeToolLoop('c3', 6),
  ];
  assert.equal(findSafeCompactSplitIndex(case3, 6), 1);
  const plan3 = prepareCompactionPlan(case3, 6);
  assert.equal(plan3.canCompact, true, 'Case 3 must compact after consecutive user messages');
  assert.equal(plan3.singleTurnToolLoop, true);
  assertValidCompacted('Case 3', case3, buildCompactedMessages(plan3, '[上下文压缩摘要]\ncase3 summary'), 'CASE3_CONSEC_USER_TASK');
});

test('R5 F-07: AbortSignal propagates end-to-end through /compact and auto-compaction without extractive fallback or history mutation', async () => {
  const tmpDir = makeTempDir('acp-r5-f07-abort-');
  const ctx = await createStandaloneDirectContext({ spillsDir: path.join(tmpDir, 'spills') });

  try {
    let compactionStarted!: () => void;
    let compactionStartedP = new Promise<void>((r) => {
      compactionStarted = r;
    });
    const resetCompactionGate = () => {
      compactionStartedP = new Promise<void>((r) => {
        compactionStarted = r;
      });
    };

    let compactionSignalAborted = false;
    let normalCalls = 0;
    const mockAdapter: LlmAdapter = {
      format: 'openai-compatible',
      displayName: 'F07 Slow Compaction Mock LLM',
      async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
        if (req.meta?.purpose === 'compaction') {
          compactionStarted();
          await new Promise<void>((resolve) => {
            if (req.signal.aborted) {
              compactionSignalAborted = true;
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 10_000);
            timer.unref?.();
            req.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                compactionSignalAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          if (req.signal.aborted) return;
          yield { type: 'text-delta', text: 'SHOULD_NOT_BE_USED' };
          yield { type: 'finish', reason: 'stop' };
          return;
        }
        normalCalls += 1;
        yield { type: 'text-delta', text: `normal_reply_${normalCalls}` };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const disposeAdapter = ctx.llm.registerAdapter(mockAdapter, ctx);

    const mockConn = {
      async sessionUpdate() {},
      async requestPermission() {
        return { outcome: { outcome: 'cancelled' as const } };
      },
    } as unknown as AgentSideConnection;

    const provider = makeDirectProvider({
      id: 'f07-abort-prov',
      apiFormat: 'openai-compatible',
      defaultModel: 'm-f07',
      models: ['m-f07'],
      contextWindow: 2000,
      toolsMode: 'chat-only',
      defaultCwd: tmpDir,
    });

    const agent = new DirectApiAgent(mockConn, () => provider, () => [tmpDir], undefined, ctx);
    try {
      const { sessionId } = await agent.newSession({ cwd: tmpDir, mcpServers: [] });
      const handle = ctx.context.getDirectSession('f07-abort-prov', sessionId);
      assert.ok(handle);

      // Seed 10 heavy messages so both /compact and auto-compact trigger LLM compaction
      const seedHistory: LlmMessage[] = [];
      for (let i = 1; i <= 5; i++) {
        seedHistory.push({ role: 'user', content: `Turn ${i}: ` + 'A'.repeat(1200) });
        seedHistory.push({ role: 'assistant', content: `Reply ${i}: ` + 'B'.repeat(1200) });
      }
      handle.replaceMessages(seedHistory.slice());
      const snapshotBeforeManual = handle.getMessages().map((m) => m.content);

      // 1. Cancel during manual /compact
      resetCompactionGate();
      compactionSignalAborted = false;
      const tManual = Date.now();
      const manualPromptP = agent.prompt({
        sessionId,
        prompt: [{ type: 'text', text: '/compact' }],
      });
      await compactionStartedP;
      await agent.cancel({ sessionId });
      const manualRes = await manualPromptP;
      const manualElapsed = Date.now() - tManual;

      assert.equal(compactionSignalAborted, true, '/compact must abort compaction LLM stream immediately');
      assert.ok(manualElapsed < 1000, `/compact cancel took ${manualElapsed}ms (expected < 1000ms)`);
      assert.equal(manualRes.stopReason, 'cancelled');
      assert.deepEqual(
        handle.getMessages().map((m) => m.content),
        snapshotBeforeManual,
        'Cancelled /compact must NOT mutate history or fall back to extractive summary',
      );

      // 2. Cancel during auto-compaction inside runDirectAgentLoop -> ctx.context.assemble
      resetCompactionGate();
      compactionSignalAborted = false;
      const tAuto = Date.now();
      const autoPromptP = agent.prompt({
        sessionId,
        prompt: [{ type: 'text', text: 'Trigger auto compaction turn' }],
      });
      await compactionStartedP;
      await agent.cancel({ sessionId });
      const autoRes = await autoPromptP;
      const autoElapsed = Date.now() - tAuto;

      assert.equal(compactionSignalAborted, true, 'Auto-compaction must abort compaction LLM stream immediately');
      assert.ok(autoElapsed < 1000, `Auto-compaction cancel took ${autoElapsed}ms (expected < 1000ms)`);
      assert.equal(autoRes.stopReason, 'cancelled');
      // Only the newly pushed user prompt was appended; prior 10 messages must NOT have been compacted!
      assert.equal(handle.getMessages().length, 11);
      assert.equal(handle.getMessages()[0].content, snapshotBeforeManual[0]);

      // 3. Subsequent prompt works immediately (activeAbort lock cleanly released)
      handle.replaceMessages([{ role: 'user', content: 'short' }, { role: 'assistant', content: 'ok' }]);
      const afterRes = await agent.prompt({
        sessionId,
        prompt: [{ type: 'text', text: 'verify unlocked' }],
      });
      assert.equal(afterRes.stopReason, 'end_turn');
      assert.equal(normalCalls, 1);
    } finally {
      disposeAdapter();
      await agent.dispose();
    }
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R5 F-06 & F-11: OpenAI reasoning detection covers gpt-5.x & multi-segment prefixes, getContextWindow normalizes multi-segment ids, and Anthropic/Gemini serialize tool history as text when tools=[]', async () => {
  const captured: Array<{ url: string; body: any }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = req.url || '/';
    captured.push({ url, body: raw ? JSON.parse(raw) : null });

    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (url.includes('/v1/messages')) {
      res.end(
        `data: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'anth-chat-only-ok' },
        })}\n\n`,
      );
      return;
    }
    if (url.includes(':streamGenerateContent')) {
      res.end(
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'gem-chat-only-ok' }] } }],
        })}\n\n`,
      );
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const origin = `http://127.0.0.1:${addr.port}`;

  const ctx = new Context();
  await ctx.plugin(LlmService);

  try {
    // F-06: normalizeModelId & LlmService.getContextWindow with multi-segment gateway prefixes
    assert.equal(normalizeModelId('openrouter/openai/gpt-5.4-mini'), 'gpt-5.4-mini');
    assert.equal(normalizeModelId('azure/openai/o3-mini'), 'o3-mini');
    assert.equal(ctx.llm.getContextWindow('openrouter/openai/gpt-5.4'), 400_000);
    assert.equal(ctx.llm.getContextWindow('azure/openai/o3-mini'), 200_000);
    assert.equal(ctx.llm.getContextWindow('openrouter/anthropic/claude-sonnet-4'), 200_000);

    const oai = new OpenAiCompatibleLlmAdapter();
    const oaiProvider = makeDirectProvider({
      apiFormat: 'openai-compatible',
      baseUrl: `${origin}/v1`,
      apiKey: 'k',
    });

    const reasoningModels = [
      'gpt-5.1',
      'gpt-5.2',
      'gpt-5.4',
      'gpt-5.4-mini',
      'openrouter/openai/gpt-5',
      'azure/openai/o3-mini',
    ];
    for (const model of reasoningModels) {
      for await (const _ch of oai.stream({
        provider: oaiProvider,
        apiKey: 'k',
        model,
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        temperature: 0.2,
        maxTokens: 1024,
        signal: new AbortController().signal,
      })) {
        // consume
      }
    }
    const standardModels = ['gpt-4.1', 'openrouter/deepseek/deepseek-chat'];
    for (const model of standardModels) {
      for await (const _ch of oai.stream({
        provider: oaiProvider,
        apiKey: 'k',
        model,
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        temperature: 0.2,
        maxTokens: 1024,
        signal: new AbortController().signal,
      })) {
        // consume
      }
    }

    for (let i = 0; i < reasoningModels.length; i++) {
      const body = captured[i].body;
      assert.equal(body.max_completion_tokens, 1024, `${reasoningModels[i]} must send max_completion_tokens`);
      assert.equal(body.max_tokens, undefined, `${reasoningModels[i]} must omit max_tokens`);
      assert.equal(body.temperature, undefined, `${reasoningModels[i]} must omit temperature`);
    }
    for (let i = 0; i < standardModels.length; i++) {
      const body = captured[reasoningModels.length + i].body;
      assert.equal(body.max_tokens, 1024, `${standardModels[i]} must keep max_tokens`);
      assert.equal(body.max_completion_tokens, undefined);
      assert.equal(body.temperature, 0.2, `${standardModels[i]} must keep temperature`);
    }

    // F-11: Anthropic & Gemini with tools=[] (chat-only after coding-agent turns) MUST NOT send tool_use/tool_result/functionCall/functionResponse
    const toolHistory: LlmMessage[] = [
      { role: 'user', content: 'inspect file a.ts' },
      {
        role: 'assistant',
        content: 'Checking file.',
        tool_calls: [
          {
            id: 'call_hist_1',
            type: 'function',
            thoughtSignature: 'SIG_UNUSED_IN_CHAT_ONLY',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.ts' }) },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_hist_1', content: 'export const x = 1;' },
      { role: 'user', content: 'Now explain it in chat-only mode' },
    ];

    const anth = new AnthropicLlmAdapter();
    for await (const _ch of anth.stream({
      provider: makeDirectProvider({ apiFormat: 'anthropic', baseUrl: origin, apiKey: 'ak' }),
      apiKey: 'ak',
      model: 'claude-sonnet-4-20250514',
      systemPrompt: 'sys',
      messages: toolHistory,
      tools: [],
      signal: new AbortController().signal,
    })) {
      // consume
    }
    const anthBody = captured[captured.length - 1].body;
    assert.equal(anthBody.tools, undefined);
    assert.equal(anthBody.messages.length, 3, 'user -> assistant -> merged user(tool result + follow-up)');
    assert.deepEqual(
      anthBody.messages.map((m: any) => m.role),
      ['user', 'assistant', 'user'],
    );
    const anthJson = JSON.stringify(anthBody.messages);
    assert.equal(anthJson.includes('"tool_use"'), false, 'Anthropic chat-only must NOT emit tool_use blocks');
    assert.equal(anthJson.includes('"tool_result"'), false, 'Anthropic chat-only must NOT emit tool_result blocks');
    assert.ok(anthJson.includes('[Tool call: read_file('));
    assert.ok(anthJson.includes('[Tool result: export const x = 1;]'));

    const gem = new GeminiLlmAdapter();
    for await (const _ch of gem.stream({
      provider: makeDirectProvider({ apiFormat: 'gemini', baseUrl: origin, apiKey: 'gk' }),
      apiKey: 'gk',
      model: 'gemini-2.5-pro',
      systemPrompt: 'sys',
      messages: toolHistory,
      tools: [],
      signal: new AbortController().signal,
    })) {
      // consume
    }
    const gemBody = captured[captured.length - 1].body;
    assert.equal(gemBody.tools, undefined);
    assert.equal(gemBody.contents.length, 3, 'user -> model -> merged user(tool result + follow-up)');
    assert.deepEqual(
      gemBody.contents.map((c: any) => c.role),
      ['user', 'model', 'user'],
    );
    const gemJson = JSON.stringify(gemBody.contents);
    assert.equal(gemJson.includes('"functionCall"'), false, 'Gemini chat-only must NOT emit functionCall parts');
    assert.equal(gemJson.includes('"functionResponse"'), false, 'Gemini chat-only must NOT emit functionResponse parts');
    assert.ok(gemJson.includes('[Tool call: read_file('));
    assert.ok(gemJson.includes('[Tool result: export const x = 1;]'));
  } finally {
    await ctx.fiber.dispose();
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }
});

test('R5 F-30: spillToolOutput is async, honors precomputedLines, and counts lines in O(1) extra memory', async () => {
  const tmpDir = makeTempDir('acp-r5-f30-spill-');
  const spillsDir = path.join(tmpDir, 'spills');
  const ctx = new Context();
  await ctx.plugin(LlmService);
  await ctx.plugin(ContextService, { spillsDir });
  try {
    const content = 'line1\nline2\nline3\n';
    const promise = ctx.context.spillToolOutput('p1', 'sess-async', 'tc_1', 'run_shell', content);
    assert.equal(typeof (promise as any)?.then, 'function', 'spillToolOutput must return a Promise');
    const res1 = await promise;
    assert.equal(res1.totalChars, content.length);
    assert.equal(res1.totalLines, content.split('\n').length);
    assert.equal(fs.readFileSync(res1.filePath, 'utf8'), content);

    // R7 F-22: Non-tautological precomputedLines passthrough (sentinel 999 on 3-line string vs omitted -> 3, plus 0 boundary)
    const res2 = await ctx.context.spillToolOutput('p1', 'sess-async', 'tc_2', 'run_shell', 'a\nb\nc', 999);
    assert.equal(res2.totalLines, 999, 'F-22: spillToolOutput must return precomputedLines verbatim instead of recounting');
    assert.equal(res2.totalChars, 5);
    const res2Omitted = await ctx.context.spillToolOutput('p1', 'sess-async', 'tc_2_omitted', 'run_shell', 'a\nb\nc');
    assert.equal(res2Omitted.totalLines, 3, 'F-22: omitting precomputedLines on a 3-line string must count 3');
    const res2Zero = await ctx.context.spillToolOutput('p1', 'sess-async', 'tc_2_zero', 'run_shell', 'a\nb\nc', 0);
    assert.equal(res2Zero.totalLines, 0, 'F-22: precomputedLines=0 must be honored (=== undefined check, not truthy)');

    // Single-line / empty edge cases match split('\n').length
    const resEmpty = await ctx.context.spillToolOutput('p1', 'sess-async', 'tc_3', 'run_shell', '');
    assert.equal(resEmpty.totalLines, 1);
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R5 F-22: parseToolArgsObject handles malformed/non-object JSON and runDirectAgentLoop closes parallel tool_calls on mid-flight abort and throw', async () => {
  // 1. parseToolArgsObject malformed & non-object inputs (default + preserveRawOnInvalid)
  const malformedCases: Array<{ raw: string; expectedPreserved: Record<string, unknown> }> = [
    { raw: 'null', expectedPreserved: { raw: null } },
    { raw: '[1,2]', expectedPreserved: { raw: [1, 2] } },
    { raw: '42', expectedPreserved: { raw: 42 } },
    { raw: '"str"', expectedPreserved: { raw: 'str' } },
    { raw: '{broken', expectedPreserved: { raw: '{broken' } },
  ];
  for (const c of malformedCases) {
    const defParsed = parseToolArgsObject(c.raw);
    assert.equal(typeof defParsed, 'object');
    assert.notEqual(defParsed, null);
    assert.equal(Array.isArray(defParsed), false);
    assert.deepEqual(defParsed, {}, `Default parseToolArgsObject(${c.raw}) must return {}`);

    const rawParsed = parseToolArgsObject(c.raw, { preserveRawOnInvalid: true });
    assert.equal(typeof rawParsed, 'object');
    assert.notEqual(rawParsed, null);
    assert.equal(Array.isArray(rawParsed), false);
    assert.deepEqual(
      rawParsed,
      c.expectedPreserved,
      `preserveRawOnInvalid parseToolArgsObject(${c.raw}) mismatch`,
    );
  }
  assert.deepEqual(parseToolArgsObject('{"path":"src/a.ts","n":1}'), { path: 'src/a.ts', n: 1 });

  // 2. runDirectAgentLoop parallel tool-call mid-flight abort & throw closure
  const tmpDir = makeTempDir('acp-r5-f22-loop-');
  const ctx = new Context();
  await ctx.plugin(AcpService);
  await ctx.plugin(LlmService);
  await ctx.plugin(ToolsService);
  await ctx.plugin(ContextService, { spillsDir: path.join(tmpDir, 'spills') });

  try {
    for (const toolName of ['tool_alpha', 'tool_beta']) {
      ctx.tools.register(
        {
          sourcePlugin: 'test-f22',
          definition: {
            name: toolName,
            description: `Mock ${toolName}`,
            kind: 'read',
            mutating: false,
            parameters: { type: 'object', properties: {} },
          },
          async execute() {
            return 'unused';
          },
        },
        ctx,
      );
    }

    const parallelAdapter: LlmAdapter = {
      format: 'openai-compatible',
      displayName: 'Mock Parallel Tool Adapter',
      async *stream(_req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
        yield { type: 'text-delta', text: 'Calling two tools in parallel.' };
        yield {
          type: 'tool-call',
          toolCall: { id: 'call_p1', name: 'tool_alpha', arguments: 'null' },
        };
        yield {
          type: 'tool-call',
          toolCall: { id: 'call_p2', name: 'tool_beta', arguments: '{broken' },
        };
        yield { type: 'finish', reason: 'tool_calls' };
      },
      async listModels() {
        return ['gpt-4o'];
      },
    };
    ctx.llm.registerAdapter(parallelAdapter, ctx);

    const provider = makeDirectProvider({
      apiFormat: 'openai-compatible',
      models: ['gpt-4o'],
      defaultModel: 'gpt-4o',
      toolsMode: 'coding-agent',
    });

    // (a) Abort AbortController during tool #1 -> BOTH tc.id closed, unexecuted tool #2 gets Cancelled by user
    const messagesAbort: LlmMessage[] = [{ role: 'user', content: 'run two tools then abort' }];
    const acAbort = new AbortController();
    const executedAbort: Array<{ id: string; args: Record<string, unknown> }> = [];
    const abortRes = await runDirectAgentLoop(
      ctx,
      {
        provider,
        apiKey: 'sk-test',
        sessionId: 'sess-f22-abort',
        cwd: tmpDir,
        model: 'gpt-4o',
        toolsMode: 'coding-agent',
        systemPrompt: 'sys',
        getMessages: () => messagesAbort,
        maxSteps: 3,
        signal: acAbort.signal,
      },
      {
        async executeTool(tc, parsedArgs) {
          executedAbort.push({ id: tc.id, args: parsedArgs });
          if (tc.id === 'call_p1') {
            acAbort.abort();
            return 'tool-1-finished-before-abort';
          }
          return 'should-not-run';
        },
      },
    );
    assert.equal(abortRes.stopReason, 'cancelled');
    assert.deepEqual(executedAbort, [{ id: 'call_p1', args: { raw: null } }]);
    assert.equal(messagesAbort.length, 4, 'Expected [user, assistant(2 tool_calls), tool(p1), tool(p2)]');
    assert.equal(messagesAbort[1].role, 'assistant');
    assert.equal(messagesAbort[1].tool_calls?.length, 2);
    assert.equal(messagesAbort[2].role, 'tool');
    assert.equal(messagesAbort[2].tool_call_id, 'call_p1');
    assert.equal(messagesAbort[2].content, 'tool-1-finished-before-abort');
    assert.equal(messagesAbort[3].role, 'tool');
    assert.equal(messagesAbort[3].tool_call_id, 'call_p2');
    assert.match(String(messagesAbort[3].content), /Cancelled by user/);

    // (b) Throw inside executeTool during tool #1 -> finally pushes synthetic role:"tool" for BOTH tc.ids
    const messagesThrow: LlmMessage[] = [{ role: 'user', content: 'run two tools then throw' }];
    const acThrow = new AbortController();
    const executedThrow: string[] = [];
    await assert.rejects(
      () =>
        runDirectAgentLoop(
          ctx,
          {
            provider,
            apiKey: 'sk-test',
            sessionId: 'sess-f22-throw',
            cwd: tmpDir,
            model: 'gpt-4o',
            toolsMode: 'coding-agent',
            systemPrompt: 'sys',
            getMessages: () => messagesThrow,
            maxSteps: 3,
            signal: acThrow.signal,
          },
          {
            async executeTool(tc) {
              executedThrow.push(tc.id);
              throw new Error('boom-tool-1-failure');
            },
          },
        ),
      /boom-tool-1-failure/,
    );
    assert.deepEqual(executedThrow, ['call_p1'], 'Tool #2 must not run after tool #1 throws');
    assert.equal(messagesThrow.length, 4, 'finally must close BOTH tool_call_ids with zero dangling assistant(tool_calls)');
    assert.equal(messagesThrow[1].role, 'assistant');
    assert.equal(messagesThrow[1].tool_calls?.length, 2);
    for (const [idx, expectedId] of [
      [2, 'call_p1'],
      [3, 'call_p2'],
    ] as const) {
      assert.equal(messagesThrow[idx].role, 'tool');
      assert.equal(messagesThrow[idx].tool_call_id, expectedId);
      assert.equal(messagesThrow[idx].content, 'Error: Tool execution interrupted');
    }
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R8 F-05 & F-10: DirectApiAgent maps validation/not-found/conflict/LLM errors to ACP RequestError over JSON-RPC and canonicalizes listSessions cwd', async () => {
  const tmpDir = makeTempDir('acp-r8-f05-f10-');
  const realWs = path.join(tmpDir, 'real-ws');
  const otherWs = path.join(tmpDir, 'other-ws');
  const disallowedWs = path.join(tmpDir, 'disallowed-ws');
  const linkWs = path.join(tmpDir, 'link-ws');
  fs.mkdirSync(realWs, { recursive: true });
  fs.mkdirSync(otherWs, { recursive: true });
  fs.mkdirSync(disallowedWs, { recursive: true });
  fs.symlinkSync(realWs, linkWs);

  const ctx = await createStandaloneDirectContext({ spillsDir: path.join(tmpDir, 'spills') });
  let adapterMode: 'hold' | 'error-401' | 'error-403' = 'hold';
  let enteredHold!: () => void;
  let holdEnteredP = new Promise<void>((r) => {
    enteredHold = r;
  });
  let releaseHold!: () => void;
  let holdGateP = new Promise<void>((r) => {
    releaseHold = r;
  });

  const mockAdapter: LlmAdapter = {
    format: 'openai-compatible',
    displayName: 'R8 F-05 Mock Adapter',
    async *stream(_req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
      if (adapterMode === 'hold') {
        enteredHold();
        await holdGateP;
        yield { type: 'text-delta', text: 'HELD_OK' };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      if (adapterMode === 'error-403') {
        throw new DomainError(403, 'Upstream account forbidden', 'FORBIDDEN');
      }
      throw new Error('Upstream HTTP 401: invalid_api_key');
    },
  };
  ctx.llm.registerAdapter(mockAdapter, ctx);

  const provider = makeDirectProvider({
    id: 'r8-f05-direct',
    apiFormat: 'openai-compatible',
    defaultModel: 'm1',
    models: ['m1'],
    toolsMode: 'chat-only',
    defaultCwd: realWs,
  });
  const transport = new DirectApiAcpTransport(() => provider, () => [realWs, otherWs], ctx);

  try {
    await transport.start();
    let nextId = 1;
    const sendRpcRaw = (method: string, params: unknown): Promise<{ result?: any; error?: any }> => {
      const id = nextId++;
      const responseP = new Promise<{ result?: any; error?: any }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC ${method} (#${id}) timeout`)), 5000);
        const unsub = transport.onMessage((m: any) => {
          if (m?.id === id) {
            clearTimeout(timer);
            unsub();
            resolve({ result: m.result, error: m.error });
          }
        });
      });
      return transport.send({ jsonrpc: '2.0', id, method, params }).then(() => responseP);
    };

    const initRes = await sendRpcRaw('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'r8-test', version: '1.0' },
    });
    assert.ok(initRes.result);

    // 1. F-05: newSession with disallowed cwd -> JSON-RPC -32602 (Invalid params) with real message
    const badNew = await sendRpcRaw('session/new', { cwd: disallowedWs, mcpServers: [] });
    assert.ok(badNew.error, 'Disallowed cwd must return JSON-RPC error');
    assert.equal(badNew.error.code, -32602, `Expected -32602 Invalid params, got ${badNew.error.code}`);
    assert.match(badNew.error.message, /allowedCwds|白名单/);

    // 2. F-05: loadSession / resumeSession / setSessionConfigOption / prompt on unknown session -> -32002 Resource not found
    for (const [method, params] of [
      ['session/load', { sessionId: 'sess_missing_f05', cwd: realWs, mcpServers: [] }],
      ['session/resume', { sessionId: 'sess_missing_f05', cwd: realWs }],
      ['session/set_config_option', { sessionId: 'sess_missing_f05', configId: 'model', value: 'm1' }],
      ['session/prompt', { sessionId: 'sess_missing_f05', prompt: [{ type: 'text', text: 'hi' }] }],
    ] as const) {
      const res = await sendRpcRaw(method, params);
      assert.ok(res.error, `${method} on missing session must return JSON-RPC error`);
      assert.equal(res.error.code, -32002, `${method}: expected -32002 Resource not found, got ${res.error.code}`);
      assert.match(res.error.message, /sess_missing_f05/);
    }

    // Create two valid sessions for F-10 and further F-05 checks
    const s1Res = await sendRpcRaw('session/new', { cwd: realWs, mcpServers: [] });
    assert.ok(s1Res.result?.sessionId);
    const sess1Id = s1Res.result.sessionId as string;

    const s2Res = await sendRpcRaw('session/new', { cwd: otherWs, mcpServers: [] });
    assert.ok(s2Res.result?.sessionId);
    const sess2Id = s2Res.result.sessionId as string;

    // 3. F-05: loadSession & resumeSession with disallowed params.cwd -> -32602 Invalid params
    const badLoad = await sendRpcRaw('session/load', { sessionId: sess1Id, cwd: disallowedWs, mcpServers: [] });
    assert.equal(badLoad.error?.code, -32602);
    assert.match(badLoad.error?.message || '', /allowedCwds|白名单/);

    const badResume = await sendRpcRaw('session/resume', { sessionId: sess1Id, cwd: disallowedWs });
    assert.equal(badResume.error?.code, -32602);
    assert.match(badResume.error?.message || '', /allowedCwds|白名单/);

    // 4. R8 F-05 & R9 F-11: concurrent prompt on busy session -> -32009 (NEVER ACP-reserved -32000 AUTH_REQUIRED)
    adapterMode = 'hold';
    const inFlightP = sendRpcRaw('session/prompt', {
      sessionId: sess1Id,
      prompt: [{ type: 'text', text: 'first turn' }],
    });
    await holdEnteredP;
    const concurrentRes = await sendRpcRaw('session/prompt', {
      sessionId: sess1Id,
      prompt: [{ type: 'text', text: 'second overlapping turn' }],
    });
    assert.notEqual(concurrentRes.error?.code, -32000, 'F-11: 409 conflict must NEVER collide with ACP -32000 AUTH_REQUIRED');
    assert.equal(concurrentRes.error?.code, -32009, `Expected -32009 for busy session, got ${concurrentRes.error?.code}`);
    assert.match(concurrentRes.error?.message || '', /已有正在进行的请求/);
    releaseHold();
    const firstDone = await inFlightP;
    assert.equal(firstDone.result?.stopReason, 'end_turn');

    // 5. R8 F-05 & R9 F-11: upstream 403 DomainError -> -32003 (NEVER -32000); upstream generic 401 Error -> preserves reason in message
    adapterMode = 'error-403';
    const forbiddenRes = await sendRpcRaw('session/prompt', {
      sessionId: sess1Id,
      prompt: [{ type: 'text', text: 'trigger 403' }],
    });
    assert.notEqual(forbiddenRes.error?.code, -32000, 'F-11: 403 forbidden must NEVER collide with ACP -32000 AUTH_REQUIRED');
    assert.equal(forbiddenRes.error?.code, -32003, `Expected -32003 for forbidden, got ${forbiddenRes.error?.code}`);
    assert.match(forbiddenRes.error?.message || '', /Upstream account forbidden/);

    adapterMode = 'error-401';
    const err401Res = await sendRpcRaw('session/prompt', {
      sessionId: sess1Id,
      prompt: [{ type: 'text', text: 'trigger 401' }],
    });
    assert.equal(err401Res.error?.code, -32603);
    assert.match(
      err401Res.error?.message || '',
      /Upstream HTTP 401: invalid_api_key/,
      'ACP error.message must preserve upstream error detail instead of bare "Internal error"',
    );

    // 6. F-10: listSessions canonicalizes trailing slashes and symlinks via resolveRealPathWithMissingSuffix
    const listTrailing = await sendRpcRaw('session/list', { cwd: `${realWs}${path.sep}` });
    assert.deepEqual(
      (listTrailing.result?.sessions || []).map((s: any) => s.sessionId),
      [sess1Id],
      'F-10: listSessions with trailing slash must match session',
    );

    const listSymlink = await sendRpcRaw('session/list', { cwd: linkWs });
    assert.deepEqual(
      (listSymlink.result?.sessions || []).map((s: any) => s.sessionId),
      [sess1Id],
      'F-10: listSessions with symlinked cwd must match session',
    );

    const listSymlinkTrailing = await sendRpcRaw('session/list', { cwd: `${linkWs}${path.sep}` });
    assert.deepEqual(
      (listSymlinkTrailing.result?.sessions || []).map((s: any) => s.sessionId),
      [sess1Id],
      'F-10: listSessions with symlinked cwd + trailing slash must match session',
    );

    const listOther = await sendRpcRaw('session/list', { cwd: otherWs });
    assert.deepEqual(
      (listOther.result?.sessions || []).map((s: any) => s.sessionId),
      [sess2Id],
      'F-10 negative control: otherWs filter must only return sess2',
    );

    const listAll = await sendRpcRaw('session/list', {});
    assert.equal((listAll.result?.sessions || []).length, 2);
  } finally {
    releaseHold();
    await transport.stop();
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R9 F-02: prepareCompactionPlan compacts heavy trailing tool loop after 4 earlier normal user turns while preserving anti-recompaction guard', () => {
  const msgs: LlmMessage[] = [
    { role: 'user', content: 'Turn 1 question' },
    { role: 'assistant', content: 'Turn 1 answer' },
    { role: 'user', content: 'Turn 2 question' },
    { role: 'assistant', content: 'Turn 2 answer' },
    { role: 'user', content: 'Turn 3 question' },
    { role: 'assistant', content: 'Turn 3 answer' },
    { role: 'user', content: 'Turn 4 question' },
    { role: 'assistant', content: 'Turn 4 answer' },
    { role: 'user', content: 'TURN5_HEAVY_TASK: refactor entire pipeline' },
  ];
  for (let i = 1; i <= 20; i++) {
    const tcId = `r9_f02_tc_${i}`;
    msgs.push({
      role: 'assistant',
      content: `Step ${i}`,
      tool_calls: [
        {
          id: tcId,
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: `file_${i}.ts` }) },
        },
      ],
    });
    msgs.push({
      role: 'tool',
      tool_call_id: tcId,
      content: `OUTPUT_${i}_` + 'Z'.repeat(800),
    });
  }
  assert.equal(msgs.length, 49);
  assert.equal(findSafeCompactSplitIndex(msgs, 6), 8, 'Last user boundary is turn 5 at index 8 (splitIdx > 2)');

  const plan = prepareCompactionPlan(msgs, 6);
  assert.equal(plan.canCompact, true, 'F-02: 4 normal turns + 20-step trailing tool loop must be compactable');
  assert.equal(
    plan.singleTurnToolLoop,
    true,
    'F-02: huge trailing tool loop after splitIdx > 2 must compact inside the trailing tool loop instead of leaving 41 messages intact',
  );
  assert.ok(plan.recent.length <= 8, `F-02: expected compact recent tail <= 8 messages, got ${plan.recent.length}`);
  assert.ok(plan.older.length >= 40, `F-02: expected >= 40 older messages compacted, got ${plan.older.length}`);

  const compacted = buildCompactedMessages(plan, '[上下文压缩摘要]\ncompacted turn 1-5 early steps');
  assert.equal(compacted[0].role, 'user');
  assert.ok(compacted[0].content.includes('[原始任务]'), 'Compacted summary must retain turn 5 original task header');
  assert.ok(compacted[0].content.includes('TURN5_HEAVY_TASK'), 'Compacted summary must retain turn 5 task text');
  // Verify zero orphan tool messages
  const declared = new Set<string>();
  for (const m of compacted) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) declared.add(tc.id);
    } else if (m.role === 'tool') {
      assert.ok(m.tool_call_id && declared.has(m.tool_call_id), `Orphan tool message ${m.tool_call_id}`);
    }
  }

  // Anti-regression (R2 F-38): already-compacted summary with short tail must still skip recompaction
  const alreadyCompacted: LlmMessage[] = [
    { role: 'user', content: '[上下文压缩摘要（模型提炼）]\nOld summary' },
    { role: 'assistant', content: '已加载早期上下文压缩摘要，将继续推进当前任务。' },
    { role: 'user', content: 'Short follow up' },
    { role: 'assistant', content: 'Short reply' },
    { role: 'user', content: 'Another short follow up' },
    { role: 'assistant', content: 'Another short reply' },
  ];
  const skipPlan = prepareCompactionPlan(alreadyCompacted, 4);
  assert.equal(skipPlan.canCompact, false, 'R2 F-38: already-compacted prefix with short tail must not re-compact');
});

test('R9 F-12: OpenAiCompatibleLlmAdapter downgrades historical tool_calls and role:tool to plain text when tools=[]', async () => {
  const captured: Array<{ body: any }> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      captured.push({ body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;

  try {
    const toolHistory: LlmMessage[] = [
      { role: 'user', content: 'inspect file a.ts' },
      {
        role: 'assistant',
        content: 'Checking file.',
        tool_calls: [
          {
            id: 'call_oai_1',
            type: 'function',
            thoughtSignature: 'SIG_MUST_STRIP',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.ts' }) },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_oai_1', content: 'export const answer = 42;' },
      { role: 'user', content: 'Now explain it in chat-only mode' },
    ];

    const oai = new OpenAiCompatibleLlmAdapter();
    for await (const _ch of oai.stream({
      provider: makeDirectProvider({
        apiFormat: 'openai-compatible',
        baseUrl: `${origin}/v1`,
        apiKey: 'ok',
      }),
      apiKey: 'ok',
      model: 'openrouter/anthropic/claude-sonnet-4',
      systemPrompt: 'sys',
      messages: toolHistory,
      tools: [],
      signal: new AbortController().signal,
    })) {
      // consume
    }

    const body = captured[0].body;
    assert.equal(body.tools, undefined, 'tools must be omitted when req.tools is empty');
    assert.deepEqual(
      body.messages.map((m: any) => m.role),
      ['system', 'user', 'assistant', 'user'],
      'F-12: downgraded tool history must emit strict alternating system/user/assistant/user without role:tool',
    );
    for (const m of body.messages) {
      assert.notEqual(m.role, 'tool', 'F-12: OpenAI adapter must NEVER send role:tool when tools=[]');
      assert.equal(m.tool_calls, undefined, 'F-12: OpenAI adapter must NEVER send tool_calls when tools=[]');
      assert.equal(m.tool_call_id, undefined, 'F-12: OpenAI adapter must NEVER send tool_call_id when tools=[]');
    }
    const json = JSON.stringify(body.messages);
    assert.equal(json.includes('SIG_MUST_STRIP'), false, 'thoughtSignature must not leak into chat-only payload');
    assert.ok(json.includes('[Tool call: read_file('), 'Downgraded assistant text must preserve tool call summary');
    assert.ok(json.includes('[Tool result: export const answer = 42;]'), 'Downgraded user text must preserve tool result');
    assert.ok(json.includes('Now explain it in chat-only mode'), 'Follow-up user message must be preserved');

    // Positive control: with tools non-empty, native tool_calls and role:tool MUST still be preserved!
    for await (const _ch of oai.stream({
      provider: makeDirectProvider({
        apiFormat: 'openai-compatible',
        baseUrl: `${origin}/v1`,
        apiKey: 'ok',
      }),
      apiKey: 'ok',
      model: 'deepseek-chat',
      systemPrompt: 'sys',
      messages: toolHistory,
      tools: [
        {
          name: 'read_file',
          description: 'read',
          kind: 'read',
          mutating: false,
          parameters: { type: 'object', properties: {} },
        },
      ],
      signal: new AbortController().signal,
    })) {
      // consume
    }
    const withToolsBody = captured[1].body;
    assert.equal(Array.isArray(withToolsBody.tools), true);
    assert.equal(withToolsBody.messages.some((m: any) => m.role === 'tool'), true);
    assert.equal(withToolsBody.messages.some((m: any) => Array.isArray(m.tool_calls)), true);
  } finally {
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }
});

test('R9 F-13: default read_file returns 200 lines strictly below tool-output-pruner 220-line threshold without spilling or dropping middle lines', async () => {
  const tmpDir = makeTempDir('acp-r9-f13-read-limit-');
  const ws = path.join(tmpDir, 'ws');
  const spillsDir = path.join(tmpDir, 'spills');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(spillsDir, { recursive: true });

  const lines250 = Array.from({ length: 250 }, (_, i) => `line-content-${i + 1}`).join('\n');
  fs.writeFileSync(path.join(ws, 'sample250.txt'), lines250, 'utf8');

  const ctx = await createStandaloneDirectContext({ spillsDir });
  try {
    const res = await ctx.tools.execute({
      providerId: 'mock-direct',
      sessionId: 'sess-f13',
      cwd: ws,
      allowedCwds: [ws],
      toolCallId: 'tc_read_250',
      toolName: 'read_file',
      args: { path: 'sample250.txt' },
      signal: new AbortController().signal,
      meta: {},
    });

    assert.equal(res.ok, true, `read_file failed: ${res.error}`);
    assert.equal(
      res.meta?.spilled,
      undefined,
      'F-13: default read_file must NOT trigger tool-output-pruner spill on normal files',
    );
    const outLines = res.output.split('\n');
    assert.equal(outLines.length, 200, `F-13: default read_file must return 200 lines, got ${outLines.length}`);
    assert.equal(outLines[0], '1: line-content-1');
    assert.equal(outLines[149], '150: line-content-150', 'Middle line 150 must NOT be truncated/dropped');
    assert.equal(outLines[199], '200: line-content-200');
    assert.equal(res.output.includes('自动裁剪并完整落盘'), false);
    assert.deepEqual(fs.readdirSync(spillsDir), [], 'Zero spill files should be created for default read_file');
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R9 F-13: reading >8000-char chunk from an existing session spill file returns inline preview with ZERO second spill file (while normal oversized workspace files still spill)', async () => {
  const tmpDir = makeTempDir('acp-r9-f13-no-spill-of-spill-');
  const ws = path.join(tmpDir, 'ws');
  const spillsDir = path.join(tmpDir, 'spills');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(spillsDir, { recursive: true });

  const bigContent = Array.from(
    { length: 120 },
    (_, i) => `spill-row-${String(i + 1).padStart(3, '0')}-${'X'.repeat(95)}`,
  ).join('\n');
  fs.writeFileSync(path.join(ws, 'big-workspace.txt'), bigContent, 'utf8');

  const ctx = await createStandaloneDirectContext({ spillsDir });
  try {
    const sid = 'sess-f13-nospill';
    const initialSpill = await ctx.context.spillToolOutput(
      'mock-direct',
      sid,
      'tc_origin',
      'run_shell',
      bigContent,
    );
    const sessionSpillDir = path.dirname(initialSpill.filePath);
    const realInitialSpillPath = fs.realpathSync(initialSpill.filePath);
    const filesBefore = fs.readdirSync(sessionSpillDir);
    assert.equal(filesBefore.length, 1);
    assert.equal(ctx.context.getSessionStats('mock-direct', sid).spilledCount, 1);

    // 1. Reading >8000-char chunk from existing spill file MUST NOT create a second spill file
    const res = await ctx.tools.execute({
      providerId: 'mock-direct',
      sessionId: sid,
      cwd: ws,
      allowedCwds: [ws],
      toolCallId: 'tc_read_spill',
      toolName: 'read_file',
      args: { path: initialSpill.filePath, start_line: 1, end_line: 120 },
      signal: new AbortController().signal,
      meta: {},
    });

    assert.equal(res.ok, true, `read_file on spill failed: ${res.error}`);
    assert.equal(res.meta?.spilled, false, 'F-13: reading an existing spill file must NOT spill again');
    assert.equal(res.meta?.spillPath, realInitialSpillPath);
    assert.ok(
      res.output.length < bigContent.length,
      `F-13: preview must be strictly shorter than raw read (${res.output.length} vs ${bigContent.length})`,
    );
    assert.ok(res.output.includes('spill-row-001-'), 'Preview must retain head');
    assert.ok(res.output.includes('spill-row-120-'), 'Preview must retain tail');
    assert.ok(res.output.includes(realInitialSpillPath), 'Preview must reference existing spill path');
    assert.ok(
      res.output.includes('start_line') && res.output.includes('end_line'),
      'Preview must hint to narrow start_line/end_line',
    );
    assert.deepEqual(
      fs.readdirSync(sessionSpillDir),
      filesBefore,
      'F-13: ZERO second spill file may be created when reading an existing spill file',
    );
    assert.equal(ctx.context.getSessionStats('mock-direct', sid).spilledCount, 1);

    // 2. Positive control: reading >8000-char chunk from a NORMAL workspace file STILL spills normally
    const normalRes = await ctx.tools.execute({
      providerId: 'mock-direct',
      sessionId: sid,
      cwd: ws,
      allowedCwds: [ws],
      toolCallId: 'tc_read_normal_big',
      toolName: 'read_file',
      args: { path: 'big-workspace.txt', start_line: 1, end_line: 120 },
      signal: new AbortController().signal,
      meta: {},
    });
    assert.equal(normalRes.ok, true);
    assert.equal(normalRes.meta?.spilled, true, 'Positive control: oversized normal workspace file must still spill');
    assert.equal(fs.readdirSync(sessionSpillDir).length, 2);
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R8 F-12: ContextService passive observer only clears streamingAssistantBuf on errors matching tracked session/prompt IDs (bounded to 200)', async () => {
  const tmpDir = makeTempDir('acp-r8-f12-');
  const ctx = new Context();
  await ctx.plugin(AcpService);
  await ctx.plugin(LlmService);
  await ctx.plugin(ContextService, { spillsDir: path.join(tmpDir, 'spills') });

  const inbound = async (providerId: string, message: Record<string, any>) => {
    await ctx.acp.processInbound(
      { providerId, providerKind: 'stdio', direction: 'inbound', message, meta: {} },
      async () => {},
    );
  };
  const outbound = (providerId: string, message: Record<string, any>) => {
    ctx.acp.processOutbound(
      { providerId, providerKind: 'stdio', direction: 'outbound', message, meta: {} },
      () => {},
    );
  };

  try {
    // 1. Unrelated RPC errors (session/set_config_option, session/list) during active stream MUST NOT wipe streamingAssistantBuf
    await inbound('p1', {
      jsonrpc: '2.0',
      id: 10,
      method: 'session/prompt',
      params: { sessionId: 's1', prompt: [{ type: 'text', text: 'explain architecture' }] },
    });
    outbound('p1', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PART_1_BEFORE_AUX_ERROR ' } },
      },
    });
    // Auxiliary RPC errors with non-prompt request IDs
    outbound('p1', {
      jsonrpc: '2.0',
      id: 11,
      error: { code: -32601, message: 'Method not found (session/set_config_option)' },
    });
    outbound('p1', {
      jsonrpc: '2.0',
      id: 12,
      error: { code: -32602, message: 'Invalid params (session/list)' },
    });
    outbound('p1', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PART_2_AFTER_AUX_ERROR' } },
      },
    });
    outbound('p1', {
      jsonrpc: '2.0',
      id: 10,
      result: { stopReason: 'end_turn' },
    });

    const handoff1 = ctx.context.buildHandoff({ sourceProviderId: 'p1', sourceSessionId: 's1' });
    assert.ok(
      handoff1.promptText.includes('PART_1_BEFORE_AUX_ERROR '),
      'F-12: unrelated RPC error must NOT wipe in-flight streamingAssistantBuf',
    );
    assert.ok(handoff1.promptText.includes('PART_2_AFTER_AUX_ERROR'));
    assert.equal(ctx.context.getSessionStats('p1', 's1').messageCount, 2);

    // 2. Positive control: error whose id matches tracked session/prompt DOES clear streamingAssistantBuf & removes tracking
    await inbound('p1', {
      jsonrpc: '2.0',
      id: 20,
      method: 'session/prompt',
      params: { sessionId: 's2', prompt: [{ type: 'text', text: 'will fail' }] },
    });
    outbound('p1', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's2',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARTIAL_FAILED_STREAM' } },
      },
    });
    outbound('p1', {
      jsonrpc: '2.0',
      id: 20,
      error: { code: -32603, message: 'prompt failed' },
    });
    const handoff2 = ctx.context.buildHandoff({ sourceProviderId: 'p1', sourceSessionId: 's2' });
    assert.equal(
      handoff2.promptText.includes('PARTIAL_FAILED_STREAM'),
      false,
      'Matching prompt error must clear partial streamingAssistantBuf',
    );

    // After id=20 was deleted, a stale/reused error for id=20 must NOT wipe a subsequent prompt (id=21)
    await inbound('p1', {
      jsonrpc: '2.0',
      id: 21,
      method: 'session/prompt',
      params: { sessionId: 's2', prompt: [{ type: 'text', text: 'fresh turn' }] },
    });
    outbound('p1', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's2',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FRESH_TURN_PRESERVED' } },
      },
    });
    outbound('p1', {
      jsonrpc: '2.0',
      id: 20,
      error: { code: -32000, message: 'late duplicate error' },
    });
    assert.ok(
      ctx.context.buildHandoff({ sourceProviderId: 'p1', sourceSessionId: 's2' }).promptText.includes(
        'FRESH_TURN_PRESERVED',
      ),
    );

    // 3. Bounded tracking (max 200 entries): 201st entry evicts 1st entry
    await inbound('p-bound', {
      jsonrpc: '2.0',
      id: 1000,
      method: 'session/prompt',
      params: { sessionId: 'sb-oldest', prompt: [{ type: 'text', text: 'oldest' }] },
    });
    outbound('p-bound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sb-oldest',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLDEST_STREAM_TEXT' } },
      },
    });
    for (let i = 1001; i <= 1200; i++) {
      await inbound('p-bound', {
        jsonrpc: '2.0',
        id: i,
        method: 'session/prompt',
        params: { sessionId: 'sb-other', prompt: [{ type: 'text', text: `req ${i}` }] },
      });
    }
    // id=1000 has been evicted (200 newer entries 1001..1200 kept) -> error for id=1000 does NOT clear sb-oldest
    outbound('p-bound', {
      jsonrpc: '2.0',
      id: 1000,
      error: { code: -32603, message: 'evicted error' },
    });
    assert.ok(
      ctx.context.buildHandoff({ sourceProviderId: 'p-bound', sourceSessionId: 'sb-oldest' }).promptText.includes(
        'OLDEST_STREAM_TEXT',
      ),
      'F-12: oldest tracked prompt ID beyond max 200 entries must be evicted',
    );
    // id=1200 IS still within the 200-entry bound -> error for id=1200 clears sb-other's streaming buf
    outbound('p-bound', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sb-other',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATEST_STREAM_TO_CLEAR' } },
      },
    });
    outbound('p-bound', {
      jsonrpc: '2.0',
      id: 1200,
      error: { code: -32603, message: 'latest prompt error' },
    });
    assert.equal(
      ctx.context.buildHandoff({ sourceProviderId: 'p-bound', sourceSessionId: 'sb-other' }).promptText.includes(
        'LATEST_STREAM_TO_CLEAR',
      ),
      false,
      'F-12: newest tracked prompt ID within max 200 entries must still be cleared on prompt error',
    );
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R10 F-07: runStdioProxy terminates cleanly and fails all in-flight RPCs on permanent SSE HTTP 401/403/404/410 while still retrying transient 503', async () => {
  const runPermanentCase = async (fatalStatus: 401 | 403 | 404 | 410) => {
    let eventsCalls = 0;
    let rpcCount = 0;
    let resolveBothRpcs!: () => void;
    const bothRpcsReceived = new Promise<void>((r) => {
      resolveBothRpcs = r;
    });
    let resolveFirstSse!: () => void;
    const firstSseOpen = new Promise<void>((r) => {
      resolveFirstSse = r;
    });
    let firstSseRes: http.ServerResponse | null = null;

    const server = http.createServer(async (req, res) => {
      const url = req.url || '/';
      if (req.method === 'POST' && url === '/api/providers/codex/start') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'GET' && url === '/api/providers/codex/events') {
        eventsCalls += 1;
        if (eventsCalls === 1) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'inst-f07', lastSeq: 0 })}\n\n`);
          res.flushHeaders?.();
          firstSseRes = res;
          resolveFirstSse();
          return;
        }
        res.writeHead(fatalStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `fatal ${fatalStatus}` }));
        return;
      }
      if (req.method === 'POST' && url === '/api/providers/codex/rpc') {
        for await (const _ of req) {
          // drain
        }
        rpcCount += 1;
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        if (rpcCount === 2) resolveBothRpcs();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();
    const outLines: any[] = [];
    let outBuf = '';
    output.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      const parts = outBuf.split('\n');
      outBuf = parts.pop() ?? '';
      for (const p of parts) {
        if (p.trim()) outLines.push(JSON.parse(p));
      }
    });
    let errText = '';
    stderr.on('data', (chunk: Buffer) => {
      errText += chunk.toString('utf8');
    });

    try {
      const proxyPromise = runStdioProxy(baseUrl, 'codex', 'tok_f07', {
        input,
        output,
        stderr,
        backoffMs: 10,
        registerSignalHandlers: false,
      });

      await firstSseOpen;
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'session/prompt', params: {} }) + '\n');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 'req-b', method: 'session/prompt', params: {} }) + '\n');
      await bothRpcsReceived;

      // Close first SSE -> reconnect hits permanent HTTP error -> proxy must fail both in-flight RPCs and exit cleanly!
      firstSseRes!.end();

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        input.end();
      }, 600);
      timer.unref?.();
      try {
        await proxyPromise;
      } finally {
        clearTimeout(timer);
      }

      assert.equal(timedOut, false, `R10 F-07: runStdioProxy must exit cleanly on SSE HTTP ${fatalStatus} without infinite reconnect`);
      assert.equal(eventsCalls, 2, `R10 F-07: must stop immediately after receiving SSE HTTP ${fatalStatus} (got ${eventsCalls} calls)`);
      assert.equal(outLines.length, 2, `R10 F-07: expected 2 synthetic -32603 errors on HTTP ${fatalStatus}, got ${JSON.stringify(outLines)}`);
      const byId = new Map(outLines.map((l) => [l.id, l]));
      for (const reqId of [42, 'req-b'] as const) {
        const line = byId.get(reqId);
        assert.ok(line, `R10 F-07: missing synthetic error for id=${reqId}`);
        assert.equal(line.jsonrpc, '2.0');
        assert.equal(line.error?.code, -32603);
        assert.match(String(line.error?.message), new RegExp(`HTTP ${fatalStatus}`));
      }
      assert.match(errText, new RegExp(`HTTP ${fatalStatus}`), `R10 F-07: stderr must record HTTP ${fatalStatus}`);
    } finally {
      input.destroy();
      output.destroy();
      stderr.destroy();
      await new Promise<void>((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      });
    }
  };

  for (const status of [401, 403, 404, 410] as const) {
    await runPermanentCase(status);
  }

  // Positive control: transient HTTP 503 STILL reconnects and delivers the in-flight response cleanly!
  let transientEvents = 0;
  let resolveRpc99!: () => void;
  const rpc99Received = new Promise<void>((r) => {
    resolveRpc99 = r;
  });
  let resolveSse1!: () => void;
  const sse1Open = new Promise<void>((r) => {
    resolveSse1 = r;
  });
  let sse1Res: http.ServerResponse | null = null;
  const transientSseRes: http.ServerResponse[] = [];

  const transientServer = http.createServer(async (req, res) => {
    const url = req.url || '/';
    if (req.method === 'POST' && url === '/api/providers/codex/start') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url === '/api/providers/codex/events') {
      transientEvents += 1;
      if (transientEvents === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'inst-503', lastSeq: 0 })}\n\n`);
        res.flushHeaders?.();
        sse1Res = res;
        resolveSse1();
        return;
      }
      if (transientEvents === 2) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'temporary overload' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'inst-503', lastSeq: 1 })}\n\n`);
      res.write(`id: 1\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 99, result: { ok: true } })}\n\n`);
      res.flushHeaders?.();
      transientSseRes.push(res);
      return;
    }
    if (req.method === 'POST' && url === '/api/providers/codex/rpc') {
      for await (const _ of req) {
        // drain
      }
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      resolveRpc99();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => transientServer.listen(0, '127.0.0.1', () => resolve()));
  const tAddr = transientServer.address();
  assert.ok(tAddr && typeof tAddr === 'object');
  const tUrl = `http://127.0.0.1:${tAddr.port}`;
  const tIn = new PassThrough();
  const tOut = new PassThrough();
  const tErr = new PassThrough();
  let resolveGot99!: (msg: any) => void;
  const got99 = new Promise<any>((r) => {
    resolveGot99 = r;
  });
  let tBuf = '';
  tOut.on('data', (chunk: Buffer) => {
    tBuf += chunk.toString('utf8');
    const parts = tBuf.split('\n');
    tBuf = parts.pop() ?? '';
    for (const p of parts) {
      if (p.trim()) resolveGot99(JSON.parse(p));
    }
  });

  try {
    const p = runStdioProxy(tUrl, 'codex', 'tok_503', {
      input: tIn,
      output: tOut,
      stderr: tErr,
      backoffMs: 10,
      registerSignalHandlers: false,
    });
    await sse1Open;
    tIn.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping', params: {} }) + '\n');
    await rpc99Received;
    sse1Res!.end();
    const reply = await got99;
    assert.deepEqual(reply, { jsonrpc: '2.0', id: 99, result: { ok: true } }, 'R10 F-07 positive control: transient 503 must reconnect and deliver response');
    assert.equal(transientEvents, 3);
    tIn.end();
    await p;
    for (const r of transientSseRes) {
      if (!r.writableEnded) r.end();
    }
  } finally {
    tIn.destroy();
    tOut.destroy();
    tErr.destroy();
    await new Promise<void>((done) => {
      transientServer.closeAllConnections?.();
      transientServer.close(() => done());
    });
  }
});
