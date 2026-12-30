import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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
import {
  type Deferred,
  createDeferred,
  drainStream,
  makeDirectProvider,
  withEnv,
  withHttpServer,
  withTempDir,
  withTestKernel,
} from './_helpers.js';

function streamReq(
  provider: DirectApiProvider,
  model: string,
  messages: LlmMessage[],
  extra: Partial<LlmStreamRequest> = {},
): LlmStreamRequest {
  return {
    provider,
    apiKey: provider.apiKey,
    model,
    systemPrompt: 'sys',
    messages,
    tools: [],
    signal: new AbortController().signal,
    ...extra,
  };
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : null;
}

const READ_FILE_DEF = {
  name: 'read_file',
  description: 'read',
  kind: 'read' as const,
  mutating: false,
  parameters: { type: 'object', properties: {} },
};

const SEARCH_FILES_DEF = {
  name: 'search_files',
  description: 'search',
  kind: 'search' as const,
  mutating: false,
  parameters: { type: 'object', properties: {} },
};

const LIST_DIR_DEF = {
  name: 'list_dir',
  description: 'list',
  kind: 'read' as const,
  mutating: false,
  parameters: { type: 'object', properties: {} },
};

function makeToolHistory(callId: string, content: string, sig = 'SIG_UNUSED'): LlmMessage[] {
  return [
    { role: 'user', content: 'inspect file a.ts' },
    {
      role: 'assistant',
      content: 'Checking file.',
      tool_calls: [
        {
          id: callId,
          type: 'function',
          thoughtSignature: sig,
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.ts' }) },
        },
      ],
    },
    { role: 'tool', tool_call_id: callId, content },
    { role: 'user', content: 'Now explain it in chat-only mode' },
  ];
}

function assertValidCompactedHistory(
  label: string,
  compacted: LlmMessage[],
  opts?: { original?: LlmMessage[]; expectedTaskSubstring?: string },
): void {
  if (opts?.original) {
    assert.ok(
      compacted.length < opts.original.length,
      `${label}: expected compacted length (${compacted.length}) < original (${opts.original.length})`,
    );
    assert.ok(
      estimateMessagesTokens(compacted) < estimateMessagesTokens(opts.original),
      `${label}: expected compacted tokens < original tokens`,
    );
  }
  assert.equal(compacted[0].role, 'user', `${label}: must start with user summary`);
  if (opts?.expectedTaskSubstring) {
    assert.ok(
      compacted[0].content.includes(opts.expectedTaskSubstring),
      `${label}: must preserve task "${opts.expectedTaskSubstring}"`,
    );
  }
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
        `${label}: orphan role='tool' "${m.tool_call_id}" at index ${i}`,
      );
    }
  }
}

// =============================================================================
// 1. Standalone Direct Context & Builtin Plugins
// =============================================================================

test('createStandaloneDirectContext proves all 5 builtin plugins and honors persisted plugins.json', async () => {
  await withTempDir('acp-standalone-', async (tmpDir) => {
    const workspace = path.join(tmpDir, 'ws');
    const spillsDir = path.join(tmpDir, 'spills');
    fs.mkdirSync(path.join(workspace, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.ssh', 'id_rsa'), 'STANDALONE_SSH_SECRET\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'STANDALONE_WORKSPACE_RULE\n', 'utf8');

    const ctx = await createStandaloneDirectContext({ spillsDir });
    try {
      // 1. coding-tools: all 6 builtin tools registered
      const toolNames = ctx.tools.listNames();
      for (const expected of ['read_file', 'write_file', 'edit_file', 'run_shell', 'search_files', 'list_dir']) {
        assert.ok(toolNames.includes(expected), `Missing builtin tool "${expected}"`);
      }

      // 2. context-assembler: priority ordering + stable UTC YYYY-MM-DD without ISO timestamp
      const sectionDefs = ctx.context.listSections();
      const wsRuleDef = sectionDefs.find((s) => s.id === 'workspace-rules');
      const runtimeDef = sectionDefs.find((s) => s.id === 'runtime-facts');
      assert.ok(wsRuleDef && runtimeDef);
      assert.ok(wsRuleDef.priority < runtimeDef.priority);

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
      assert.doesNotMatch(resolvedSections[1].content, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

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
      assert.equal(blockedRm.blocked, true);

      const blockedSsh = await ctx.tools.execute({
        ...baseExec,
        toolCallId: 'tc_ssh',
        toolName: 'read_file',
        args: { path: '.ssh/id_rsa' },
      });
      assert.equal(blockedSsh.ok, false);
      assert.equal(blockedSsh.blocked, true);

      // 4. tool-output-pruner + spill isolation (own spill ok; cross-session & isolated ACP_CONFIG_DIR/token blocked)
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
      assert.equal(prunedRes.meta?.spilled, true);
      const ownSpillPath = String(prunedRes.meta?.spillPath || '');
      assert.ok(ownSpillPath && fs.existsSync(ownSpillPath));

      const readOwnSpill = await ctx.tools.execute({
        ...baseExec,
        toolCallId: 'tc_read_own_spill',
        toolName: 'read_file',
        args: { path: ownSpillPath, start_line: 1, end_line: 20 },
      });
      assert.equal(readOwnSpill.ok, true, `Own spill read must succeed: ${readOwnSpill.error}`);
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
      assert.equal(readOtherSpill.ok, false);

      const fakeCfgDir = path.join(tmpDir, 'isolated-cfg', 'acp-bridge-server');
      fs.mkdirSync(fakeCfgDir, { recursive: true });
      fs.writeFileSync(path.join(fakeCfgDir, 'token'), 'ISOLATED_STANDALONE_TOKEN\n', 'utf8');
      await withEnv({ ACP_CONFIG_DIR: fakeCfgDir }, async () => {
        const readConfigToken = await ctx.tools.execute({
          ...baseExec,
          allowedCwds: [workspace, fakeCfgDir],
          toolCallId: 'tc_read_cfg_token',
          toolName: 'read_file',
          args: { path: path.join(fakeCfgDir, 'token') },
        });
        assert.equal(readConfigToken.ok, false);
        assert.equal(readConfigToken.blocked, true);
      });

      // 5. context-compactor: LLM summary path
      const disposeMockLlm = ctx.llm.registerAdapter(
        {
          format: 'openai-compatible',
          displayName: 'Mock Compactor LLM',
          async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
            if (req.meta?.purpose === 'compaction') {
              yield { type: 'text-delta', text: 'STANDALONE_COMPACTOR_SUMMARY_OK' };
            }
            yield { type: 'finish', reason: 'stop' };
          },
        },
        ctx,
      );
      const mockProvider = makeDirectProvider({ id: 'standalone-comp', defaultModel: 'mock-m', models: ['mock-m'] });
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
      assert.ok(compactRes.summary.includes('[上下文压缩摘要（模型提炼）]'));
      assert.ok(compactRes.summary.includes('STANDALONE_COMPACTOR_SUMMARY_OK'));
      assert.equal(sessMsgs.length, 4);

      // 6. Persisted plugins.json honors enableShell: false
      const persistedPath = path.join(tmpDir, 'plugins.json');
      fs.writeFileSync(
        persistedPath,
        JSON.stringify({
          version: 1,
          plugins: { 'builtin:coding-tools': { enabled: true, config: { enableShell: false } } },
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
        assert.equal(persistedTools.includes('run_shell'), false);
      } finally {
        await persistedCtx.fiber.dispose();
      }
    } finally {
      await ctx.fiber.dispose();
    }
  });
});

// =============================================================================
// 2. Stdio Proxy (SSE reconnect, instanceId restart, fatal vs transient HTTP)
// =============================================================================

interface ProxyHarness {
  input: PassThrough;
  outLines: any[];
  errText: () => string;
  proxyPromise: Promise<void>;
  waitForLine: (pred: (m: any) => boolean, label: string) => Promise<any>;
  close: () => Promise<void>;
}

async function runWithMockBridge(
  handlers: {
    onStart?: (res: http.ServerResponse) => void;
    onEvents: (req: http.IncomingMessage, res: http.ServerResponse, callIndex: number) => void;
    onRpc?: (body: any, res: http.ServerResponse) => void;
  },
  fn: (h: ProxyHarness, info: { sseResponses: http.ServerResponse[]; sseLastEventIds: Array<string | undefined>; getStartCalls: () => number; getEventsCalls: () => number }) => Promise<void>,
  backoffMs = 20,
): Promise<void> {
  let startCalls = 0;
  let eventsCalls = 0;
  const sseResponses: http.ServerResponse[] = [];
  const sseLastEventIds: Array<string | undefined> = [];

  const server = http.createServer(async (req, res) => {
    const url = req.url || '/';
    if (req.method === 'POST' && url === '/api/providers/codex/start') {
      startCalls += 1;
      if (handlers.onStart) handlers.onStart(res);
      else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
      return;
    }
    if (req.method === 'GET' && url === '/api/providers/codex/events') {
      eventsCalls += 1;
      const lastId = req.headers['last-event-id'];
      sseLastEventIds.push(Array.isArray(lastId) ? lastId[0] : lastId);
      sseResponses.push(res);
      handlers.onEvents(req, res, eventsCalls);
      return;
    }
    if (req.method === 'POST' && url === '/api/providers/codex/rpc') {
      const body = await readJsonBody(req);
      if (handlers.onRpc) handlers.onRpc(body, res);
      else {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await withHttpServer(server, async ({ baseUrl }) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();
    const outLines: any[] = [];
    let outBuf = '';
    let errText = '';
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
    stderr.on('data', (chunk: Buffer) => {
      errText += chunk.toString('utf8');
    });

    const waitForLine = async (pred: (m: any) => boolean, label: string): Promise<any> => {
      const deadline = Date.now() + 3000;
      while (true) {
        const hit = outLines.find(pred);
        if (hit) return hit;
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

    const proxyPromise = runStdioProxy(baseUrl, 'codex', 'proxy_test_tok', {
      input,
      output,
      stderr,
      backoffMs,
      registerSignalHandlers: false,
    });

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      if (!input.writableEnded) input.end();
      for (const r of sseResponses) {
        if (!r.writableEnded) r.end();
      }
      await proxyPromise.catch(() => {});
      input.destroy();
      output.destroy();
      stderr.destroy();
    };

    try {
      await fn(
        { input, outLines, errText: () => errText, proxyPromise, waitForLine, close },
        {
          sseResponses,
          sseLastEventIds,
          getStartCalls: () => startCalls,
          getEventsCalls: () => eventsCalls,
        },
      );
    } finally {
      await close();
    }
  });
}

test('runStdioProxy handles HTTP 400 errors, Last-Event-ID reconnect, hub instanceId restart, and fatal 401/403/404/410 vs transient 503', async () => {
  // Part A: HTTP 400 synthetic error, notification skip, clean-EOF backoff + Last-Event-ID, stdin EOF exit
  {
    const secondSse = createDeferred();
    const notifSeen = createDeferred();
    await runWithMockBridge(
      {
        onEvents(_req, res, callIdx) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          if (callIdx === 1) {
            res.write(`id: 42\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ready: true } })}\n\n`);
            res.flushHeaders?.();
          } else {
            res.write(`id: 43\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { reconnected: true } })}\n\n`);
            res.flushHeaders?.();
            secondSse.resolve();
          }
        },
        onRpc(body, res) {
          if (body.method === 'session/cancel') notifSeen.resolve();
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'forbidden cwd' }));
        },
      },
      async (h, info) => {
        await h.waitForLine((m) => m.id === 1, 'initial sse frame');
        assert.equal(info.getStartCalls(), 1);
        assert.deepEqual(h.outLines[0], { jsonrpc: '2.0', id: 1, result: { ready: true } });

        // Request -> HTTP 400 -> synthetic JSON-RPC -32603 error
        h.input.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/new', params: { cwd: '/bad' } }) + '\n');
        const err7 = await h.waitForLine((m) => m.id === 7 && m.error, 'synthetic 400 error');
        assert.equal(err7.error.code, -32603);
        assert.match(String(err7.error.message), /HTTP 400.*forbidden cwd/);

        // Notification -> HTTP 400 -> ZERO emitted lines
        const countBeforeNotif = h.outLines.length;
        h.input.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's1' } }) + '\n');
        await notifSeen.promise;

        // Clean SSE EOF -> backoff >=15ms + reconnect carrying Last-Event-ID: 42
        const eofAt = Date.now();
        info.sseResponses[0]?.end();
        await secondSse.promise;
        assert.ok(Date.now() - eofAt >= 15, 'Clean-EOF backoff must be >= 15ms');
        assert.deepEqual(info.sseLastEventIds, [undefined, '42']);

        await h.waitForLine((m) => m.id === 2, 'reconnected frame');
        assert.deepEqual(h.outLines[countBeforeNotif], { jsonrpc: '2.0', id: 2, result: { reconnected: true } });

        h.input.end();
        await h.proxyPromise;
      },
      25,
    );
  }

  // Part B: event: ready instanceId tracking, hub restart fails ONLY in-flight RPCs & drops stale Last-Event-ID
  {
    const sseWaiters = new Map<number, Deferred<void>>();
    for (const n of [1, 2, 3, 4]) sseWaiters.set(n, createDeferred());
    const rpc99 = createDeferred();
    let firstSseRes: http.ServerResponse | undefined;

    await runWithMockBridge(
      {
        onEvents(_req, res, callIdx) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          if (callIdx === 1) {
            firstSseRes = res;
            res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-1', lastSeq: 0 })}\n\n`);
          } else if (callIdx === 2) {
            res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-1', lastSeq: 50 })}\n\n`);
            res.write(`id: 51\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { marker: 'same-hub-ok' } })}\n\n`);
          } else {
            res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'hub-2', lastSeq: 0 })}\n\n`);
          }
          res.flushHeaders?.();
          sseWaiters.get(callIdx)?.resolve();
        },
        onRpc(body, res) {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ accepted: true }));
          if (body.id === 100 && firstSseRes && !firstSseRes.writableEnded) {
            firstSseRes.write(`id: 50\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 100, result: { ok: true } })}\n\n`);
          } else if (body.id === 99) {
            rpc99.resolve();
          }
        },
      },
      async (h, info) => {
        await sseWaiters.get(1)!.promise;

        // Completed id=100 advances lastEventId='50' and removes itself from inFlightRequests
        h.input.write(JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'initialize', params: {} }) + '\n');
        await h.waitForLine((m) => m.id === 100 && m.result?.ok === true, 'id=100 result');

        // Leave id=99 in-flight across reconnects
        h.input.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'session/prompt', params: { sessionId: 's1', prompt: [] } }) + '\n');
        await rpc99.promise;

        // Same-hub reconnect preserves Last-Event-ID='50' and keeps id=99 alive
        info.sseResponses[0]?.end();
        await sseWaiters.get(2)!.promise;
        await h.waitForLine((m) => m.params?.marker === 'same-hub-ok', 'same-hub update');
        assert.equal(info.sseLastEventIds[1], '50');
        assert.equal(h.outLines.some((m) => m.id === 99 && m.error), false);

        // Hub restart ('hub-1' -> 'hub-2') fails id=99 ONLY (not id=100) and resets Last-Event-ID
        info.sseResponses[1]?.end();
        await sseWaiters.get(3)!.promise;
        assert.equal(info.sseLastEventIds[2], '51');
        await h.waitForLine((m) => m.id === 99 && m.error?.code === -32603, 'synthetic -32603 for id=99');
        assert.equal(h.outLines.filter((m) => m.id === 99 && m.error).length, 1);
        assert.equal(h.outLines.some((m) => m.id === 100 && m.error), false);

        // Subsequent reconnect after hub-2 drops stale Last-Event-ID
        info.sseResponses[2]?.end();
        await sseWaiters.get(4)!.promise;
        assert.equal(info.sseLastEventIds[3], undefined);

        h.input.end();
        await h.proxyPromise;
      },
      20,
    );
  }

  // Part C: Permanent SSE HTTP 401/403/404/410 exit cleanly & fail in-flight RPCs; transient 503 retries
  for (const fatalStatus of [401, 403, 404, 410] as const) {
    const firstSseOpen = createDeferred();
    const bothRpcs = createDeferred();
    let rpcCount = 0;
    await runWithMockBridge(
      {
        onEvents(_req, res, callIdx) {
          if (callIdx === 1) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'inst-fatal', lastSeq: 0 })}\n\n`);
            res.flushHeaders?.();
            firstSseOpen.resolve();
          } else {
            res.writeHead(fatalStatus, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `fatal ${fatalStatus}` }));
          }
        },
        onRpc(_body, res) {
          rpcCount += 1;
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          if (rpcCount === 2) bothRpcs.resolve();
        },
      },
      async (h, info) => {
        await firstSseOpen.promise;
        h.input.write(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'session/prompt', params: {} }) + '\n');
        h.input.write(JSON.stringify({ jsonrpc: '2.0', id: 'req-b', method: 'session/prompt', params: {} }) + '\n');
        await bothRpcs.promise;

        info.sseResponses[0]!.end();
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          h.input.end();
        }, 600);
        timer.unref?.();
        try {
          await h.proxyPromise;
        } finally {
          clearTimeout(timer);
        }

        assert.equal(timedOut, false, `Must exit cleanly on SSE HTTP ${fatalStatus}`);
        assert.equal(info.getEventsCalls(), 2, `Must stop immediately after SSE HTTP ${fatalStatus}`);
        assert.equal(h.outLines.length, 2);
        const byId = new Map(h.outLines.map((l) => [l.id, l]));
        for (const reqId of [42, 'req-b'] as const) {
          const line = byId.get(reqId);
          assert.ok(line);
          assert.equal(line.error?.code, -32603);
          assert.match(String(line.error?.message), new RegExp(`HTTP ${fatalStatus}`));
        }
        assert.match(h.errText(), new RegExp(`HTTP ${fatalStatus}`));
      },
      10,
    );
  }

  // Positive control: transient HTTP 503 retries and delivers in-flight response
  {
    const sse1Open = createDeferred();
    const rpc99 = createDeferred();
    await runWithMockBridge(
      {
        onEvents(_req, res, callIdx) {
          if (callIdx === 1) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'inst-503', lastSeq: 0 })}\n\n`);
            res.flushHeaders?.();
            sse1Open.resolve();
          } else if (callIdx === 2) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'temporary overload' }));
          } else {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write(`event: ready\ndata: ${JSON.stringify({ instanceId: 'inst-503', lastSeq: 1 })}\n\n`);
            res.write(`id: 1\nevent: acp\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 99, result: { ok: true } })}\n\n`);
            res.flushHeaders?.();
          }
        },
        onRpc(_body, res) {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          rpc99.resolve();
        },
      },
      async (h, info) => {
        await sse1Open.promise;
        h.input.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping', params: {} }) + '\n');
        await rpc99.promise;
        info.sseResponses[0]!.end();
        const reply = await h.waitForLine((m) => m.id === 99, '503 recovery reply');
        assert.deepEqual(reply, { jsonrpc: '2.0', id: 99, result: { ok: true } });
        assert.equal(info.getEventsCalls(), 3);
        h.input.end();
        await h.proxyPromise;
      },
      10,
    );
  }
});

// =============================================================================
// 3. LLM Adapters (OpenAI-Compatible, Anthropic, Gemini)
// =============================================================================

test('OpenAiCompatibleLlmAdapter: reasoning params, model ID normalization, deepseek-reasoner, parallel tool_calls, SSE error, listModels, thoughtSignature strip, and tools=[] downgrade', async () => {
  const captured: Array<{ method: string; url: string; body: any }> = [];
  let mode: 'plain' | 'sse-error' | 'omitted-index' | 'reused-zero' | 'tool-loop' = 'plain';
  let loopStep = 0;

  const server = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    const url = req.url || '/';
    captured.push({ method: req.method || 'GET', url, body });

    if (req.method === 'GET' && url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (mode === 'sse-error') {
      res.end(`data: ${JSON.stringify({ error: { message: 'OpenAI upstream rate limit', code: 429 } })}\n\n`);
      return;
    }
    if (mode === 'omitted-index') {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'call_omit_1', function: { name: 'read_file', arguments: '{"path":' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: '"a.ts"}' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'call_omit_2', function: { name: 'list_dir', arguments: '{"path":"."}' } }] } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    if (mode === 'reused-zero') {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_zero_1', function: { name: 'read_file', arguments: '{"path":"x.ts"}' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_zero_2', function: { name: 'search_files', arguments: '{"query":' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"hi"}' } }] } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    if (mode === 'tool-loop') {
      loopStep += 1;
      if (loopStep === 1) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: 'DEEPSEEK_STEP1_REASONING',
                  tool_calls: [{ index: 0, id: 'call_ds_1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }],
                },
              },
            ],
          })}\n\n`,
        );
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'done after tool' } }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  await withHttpServer(server, async ({ baseUrl: origin }) => {
    const ctx = new Context();
    await ctx.plugin(LlmService);
    try {
      // 1. Multi-segment model ID normalization & context window lookup
      assert.equal(normalizeModelId('openrouter/openai/gpt-5.4-mini'), 'gpt-5.4-mini');
      assert.equal(normalizeModelId('azure/openai/o3-mini'), 'o3-mini');
      assert.equal(ctx.llm.getContextWindow('openrouter/openai/gpt-5.4'), 400_000);
      assert.equal(ctx.llm.getContextWindow('azure/openai/o3-mini'), 200_000);
      assert.equal(ctx.llm.getContextWindow('openrouter/anthropic/claude-sonnet-4'), 200_000);

      const oai = new OpenAiCompatibleLlmAdapter();
      const provider = makeDirectProvider({ apiFormat: 'openai-compatible', baseUrl: `${origin}/v1`, apiKey: 'k' });

      // 2. listModels strips /chat/completions suffix
      assert.deepEqual(
        await oai.listModels(makeDirectProvider({ baseUrl: `${origin}/v1/chat/completions` }), 'k'),
        ['model-a', 'model-b'],
      );

      // 3. Reasoning vs standard model parameters (max_completion_tokens vs max_tokens + temperature)
      captured.length = 0;
      const reasoningModels = ['o4-mini', 'openai/gpt-5', 'gpt-5.1', 'gpt-5.2', 'gpt-5.4', 'gpt-5.4-mini', 'openrouter/openai/gpt-5', 'azure/openai/o3-mini'];
      const standardModels = ['deepseek-chat', 'gpt-4.1', 'openrouter/deepseek/deepseek-chat'];
      for (const model of [...reasoningModels, ...standardModels]) {
        await drainStream(oai.stream(streamReq(provider, model, [{ role: 'user', content: 'hi' }], { temperature: 0.2, maxTokens: 1024 })));
      }
      for (let i = 0; i < reasoningModels.length; i++) {
        const b = captured[i].body;
        assert.equal(b.max_completion_tokens, 1024, `${reasoningModels[i]} must use max_completion_tokens`);
        assert.equal(b.max_tokens, undefined);
        assert.equal(b.temperature, undefined);
      }
      for (let i = 0; i < standardModels.length; i++) {
        const b = captured[reasoningModels.length + i].body;
        assert.equal(b.max_tokens, 1024, `${standardModels[i]} must keep max_tokens`);
        assert.equal(b.max_completion_tokens, undefined);
        assert.equal(b.temperature, 0.2);
      }

      // 4. Parallel delta.tool_calls with omitted index AND reused index=0
      for (const [m, expected] of [
        [
          'omitted-index',
          [
            { id: 'call_omit_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
            { id: 'call_omit_2', name: 'list_dir', arguments: '{"path":"."}' },
          ],
        ],
        [
          'reused-zero',
          [
            { id: 'call_zero_1', name: 'read_file', arguments: '{"path":"x.ts"}' },
            { id: 'call_zero_2', name: 'search_files', arguments: '{"query":"hi"}' },
          ],
        ],
      ] as const) {
        mode = m;
        const chunks = await drainStream(oai.stream(streamReq(provider, 'deepseek-chat', [{ role: 'user', content: m }], { systemPrompt: '' })));
        const calls = chunks.filter((c): c is Extract<LlmStreamChunk, { type: 'tool-call' }> => c.type === 'tool-call').map((c) => c.toolCall);
        assert.deepEqual(calls, expected);
      }

      // 5. SSE error frame throws
      mode = 'sse-error';
      await assert.rejects(
        () => drainStream(oai.stream(streamReq(provider, 'deepseek-reasoner', [{ role: 'user', content: 'hi' }], { systemPrompt: '' }))),
        /OpenAI upstream rate limit/,
      );

      // 6. deepseek-reasoner preserves active-turn reasoning_content & strips prior-turn reasoning_content
      mode = 'plain';
      captured.length = 0;
      await drainStream(
        oai.stream(
          streamReq(provider, 'deepseek-reasoner', [
            { role: 'user', content: 'Prior turn' },
            { role: 'assistant', content: '', reasoning_content: 'PRIOR_TURN_REASONING_SHOULD_STRIP', tool_calls: [{ id: 'old_1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'old_1', content: 'old out' },
            { role: 'assistant', content: 'Prior answer', reasoning_content: 'PRIOR_FINAL_STRIP' },
            { role: 'user', content: 'Active turn' },
            { role: 'assistant', content: '', reasoning_content: 'ACTIVE_TURN_REASONING_MUST_KEEP', tool_calls: [{ id: 'cur_1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'cur_1', content: 'cur out' },
          ]),
        ),
      );
      const dsSent = captured[0].body.messages;
      assert.equal(dsSent[2].reasoning_content, undefined);
      assert.equal(dsSent[4].reasoning_content, undefined);
      assert.equal(dsSent[6].reasoning_content, 'ACTIVE_TURN_REASONING_MUST_KEEP');

      // 7. End-to-end DirectApiAcpTransport 2-step deepseek-reasoner loop preserves step-1 reasoning_content
      await withTempDir('acp-ds-loop-', async (tmpDir) => {
        mode = 'tool-loop';
        loopStep = 0;
        captured.length = 0;
        const standaloneCtx = await createStandaloneDirectContext({ spillsDir: path.join(tmpDir, 'spills') });
        const dsProvider = makeDirectProvider({
          id: 'ds-reasoner-loop',
          baseUrl: `${origin}/v1`,
          defaultModel: 'deepseek-reasoner',
          models: ['deepseek-reasoner'],
          defaultCwd: tmpDir,
        });
        const transport = new DirectApiAcpTransport(() => dsProvider, () => [tmpDir], standaloneCtx);
        try {
          await transport.start();
          const sendRpc = (id: number, method: string, params: unknown) => {
            const p = new Promise<any>((resolve, reject) => {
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
            return transport.send({ jsonrpc: '2.0', id, method, params }).then(() => p);
          };
          await sendRpc(1, 'initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 't', version: '1' } });
          const { sessionId } = await sendRpc(2, 'session/new', { cwd: tmpDir, mcpServers: [] });
          const promptRes = await sendRpc(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'list files' }] });
          assert.equal(promptRes.stopReason, 'end_turn');
          assert.equal(captured.length, 2);
          const step2Assistant = captured[1].body.messages.find((m: any) => m.role === 'assistant' && Array.isArray(m.tool_calls));
          assert.equal(step2Assistant?.reasoning_content, 'DEEPSEEK_STEP1_REASONING');
        } finally {
          await transport.stop();
          await standaloneCtx.fiber.dispose();
        }
      });

      // 8. tools=[] downgrades tool history to plain text & strips thoughtSignature; tools non-empty preserves native tool_calls/role:tool while still stripping thoughtSignature
      mode = 'plain';
      captured.length = 0;
      const toolHistory = makeToolHistory('call_oai_1', 'export const answer = 42;', 'SIG_MUST_STRIP');
      await drainStream(oai.stream(streamReq(provider, 'openrouter/anthropic/claude-sonnet-4', toolHistory)));
      const noToolsBody = captured[0].body;
      assert.equal(noToolsBody.tools, undefined);
      assert.deepEqual(noToolsBody.messages.map((m: any) => m.role), ['system', 'user', 'assistant', 'user']);
      for (const m of noToolsBody.messages) {
        assert.notEqual(m.role, 'tool');
        assert.equal(m.tool_calls, undefined);
        assert.equal(m.tool_call_id, undefined);
      }
      const noToolsJson = JSON.stringify(noToolsBody.messages);
      assert.equal(noToolsJson.includes('SIG_MUST_STRIP'), false);
      assert.ok(noToolsJson.includes('[Tool call: read_file('));
      assert.ok(noToolsJson.includes('[Tool result: export const answer = 42;]'));
      assert.ok(noToolsJson.includes('Now explain it in chat-only mode'));

      await drainStream(oai.stream(streamReq(provider, 'deepseek-chat', toolHistory, { tools: [READ_FILE_DEF] })));
      const withToolsBody = captured[1].body;
      assert.equal(Array.isArray(withToolsBody.tools), true);
      assert.equal(withToolsBody.messages.some((m: any) => m.role === 'tool'), true);
      const sentAsst = withToolsBody.messages.find((m: any) => m.role === 'assistant');
      assert.ok(sentAsst && Array.isArray(sentAsst.tool_calls));
      assert.equal('thoughtSignature' in sentAsst.tool_calls[0], false);
      assert.equal(sentAsst.tool_calls[0].id, 'call_oai_1');
    } finally {
      await ctx.fiber.dispose();
    }
  });
});

test('AnthropicLlmAdapter: parallel tool_result merge, SSE error event, listModels suffix strip, and tools=[] text downgrade', async () => {
  const captured: Array<{ method: string; url: string; body: any }> = [];
  let emitErrorEvent = false;

  const server = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    const url = req.url || '/';
    captured.push({ method: req.method || 'GET', url, body });

    if (req.method === 'GET' && url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (emitErrorEvent) {
      res.end(`data: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Anthropic overloaded' } })}\n\n`);
      return;
    }
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 4 } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'merged ok' } })}\n\n`);
    res.end(`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 7 } })}`);
  });

  await withHttpServer(server, async ({ baseUrl }) => {
    const adapter = new AnthropicLlmAdapter();
    const provider = makeDirectProvider({
      apiFormat: 'anthropic',
      baseUrl,
      apiKey: 'anth_key_123',
      defaultModel: 'claude-sonnet-4-20250514',
      models: ['claude-sonnet-4-20250514'],
    });

    // 1. Parallel tool_result merged into single user turn
    const out = await drainStream(
      adapter.stream(
        streamReq(provider, 'claude-sonnet-4-20250514', [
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
        ], { tools: [READ_FILE_DEF, LIST_DIR_DEF] }),
      ),
    );
    const sentMsgs = captured[0].body.messages;
    assert.deepEqual(sentMsgs.map((m: any) => m.role), ['user', 'assistant', 'user']);
    assert.equal(sentMsgs[2].content.length, 2);
    assert.equal(sentMsgs[2].content[0].type, 'tool_result');
    assert.equal(sentMsgs[2].content[0].tool_use_id, 'toolu_1');
    assert.equal(sentMsgs[2].content[1].type, 'tool_result');
    assert.equal(sentMsgs[2].content[1].tool_use_id, 'toolu_2');
    assert.equal(out.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'merged ok');

    // 2. tools=[] serializes tool history as text without tool_use/tool_result blocks
    await drainStream(adapter.stream(streamReq(provider, 'claude-sonnet-4-20250514', makeToolHistory('call_hist_1', 'export const x = 1;'))));
    const chatOnlyBody = captured[1].body;
    assert.equal(chatOnlyBody.tools, undefined);
    assert.deepEqual(chatOnlyBody.messages.map((m: any) => m.role), ['user', 'assistant', 'user']);
    const chatOnlyJson = JSON.stringify(chatOnlyBody.messages);
    assert.equal(chatOnlyJson.includes('"tool_use"'), false);
    assert.equal(chatOnlyJson.includes('"tool_result"'), false);
    assert.ok(chatOnlyJson.includes('[Tool call: read_file('));
    assert.ok(chatOnlyJson.includes('[Tool result: export const x = 1;]'));

    // 3. listModels strips /messages suffix
    assert.deepEqual(
      await adapter.listModels(makeDirectProvider({ apiFormat: 'anthropic', baseUrl: `${baseUrl}/v1/messages` }), 'k'),
      ['model-a', 'model-b'],
    );

    // 4. SSE error event throws
    emitErrorEvent = true;
    await assert.rejects(
      () => drainStream(adapter.stream(streamReq(provider, 'claude-sonnet-4-20250514', [{ role: 'user', content: 'trigger error' }]))),
      /overloaded_error.*Anthropic overloaded/,
    );
  });
});

test('GeminiLlmAdapter: x-goog-api-key, URL/model normalization, generationConfig, parallel functionResponse, EOF flush, thoughtSignature+ID replay, SSE error, and tools=[] downgrade', async () => {
  const captured: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: any }> = [];
  let mode: 'eof-parallel' | 'sig-turn1' | 'sig-turn2' | 'sse-error' | 'chat-only' = 'eof-parallel';

  const server = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    const url = req.url || '/';
    captured.push({ method: req.method || 'GET', url, headers: req.headers, body });

    if (req.method === 'GET' && url.startsWith('/v1beta/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-pro' }, { name: 'models/gemini-2.5-flash' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (mode === 'sse-error') {
      res.end(`data: ${JSON.stringify({ error: { code: 429, message: 'Gemini quota exceeded' } })}\n\n`);
      return;
    }
    if (mode === 'sig-turn1') {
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
    if (mode === 'sig-turn2' || mode === 'chat-only') {
      res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'gem-ok' }] } }] })}\n\n`);
      return;
    }
    // eof-parallel: omit trailing newline to prove EOF buffer flush
    res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }] } }] })}\n\n`);
    res.end(
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'final-eof-text' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      })}`,
    );
  });

  await withHttpServer(server, async ({ baseUrl: origin }) => {
    const adapter = new GeminiLlmAdapter();
    const providerV1Beta = makeDirectProvider({
      apiFormat: 'gemini',
      baseUrl: `${origin}/v1beta`,
      apiKey: 'gem_secret_header_key',
    });

    // 1. x-goog-api-key, no double /v1beta, generationConfig, parallel functionResponse names, EOF flush
    const out = await drainStream(
      adapter.stream(
        streamReq(
          providerV1Beta,
          'gemini-2.5-pro',
          [
            { role: 'user', content: 'inspect files' },
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'gemini_call_100_0', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.ts' }) } },
                { id: 'gemini_call_100_1', type: 'function', function: { name: 'search_files', arguments: JSON.stringify({ query: 'foo' }) } },
              ],
            },
            { role: 'tool', tool_call_id: 'gemini_call_100_0', content: 'file A content' },
            { role: 'tool', tool_call_id: 'gemini_call_100_1', content: 'search hit B' },
          ],
          { systemPrompt: 'be concise', tools: [READ_FILE_DEF, SEARCH_FILES_DEF], temperature: 0.3, maxTokens: 512 },
        ),
      ),
    );
    const req1 = captured[0];
    assert.equal(req1.url.includes('key='), false);
    assert.equal(req1.url.includes('/v1beta/v1beta'), false);
    assert.equal(req1.url, '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    assert.equal(req1.headers['x-goog-api-key'], 'gem_secret_header_key');
    assert.deepEqual(req1.body.generationConfig, { temperature: 0.3, maxOutputTokens: 512 });
    assert.deepEqual(req1.body.contents.map((c: any) => c.role), ['user', 'model', 'user']);
    assert.equal(req1.body.contents[2].parts.length, 2);
    assert.equal(req1.body.contents[2].parts[0].functionResponse.name, 'read_file');
    assert.equal(req1.body.contents[2].parts[1].functionResponse.name, 'search_files');
    assert.equal(out.filter((c) => c.type === 'thought-delta').map((c) => c.text).join(''), 'thinking...');
    assert.equal(out.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'final-eof-text');
    assert.deepEqual(out.find((c) => c.type === 'usage'), {
      type: 'usage',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedTokens: undefined },
    });

    // 2. listModels uses x-goog-api-key & avoids double /v1beta
    assert.deepEqual(await adapter.listModels(providerV1Beta, 'gem_secret_header_key'), ['gemini-2.5-flash', 'gemini-2.5-pro']);
    assert.equal(captured[1].url, '/v1beta/models');
    assert.equal(captured[1].headers['x-goog-api-key'], 'gem_secret_header_key');

    // 3. Strips models/ prefix and preserves/replays thoughtSignature + functionCall.id/functionResponse.id
    const providerRoot = makeDirectProvider({ apiFormat: 'gemini', baseUrl: origin, apiKey: 'gem_k' });
    mode = 'sig-turn1';
    const sigChunks = await drainStream(adapter.stream(streamReq(providerRoot, 'models/gemini-2.5-pro', [{ role: 'user', content: 'read a.ts' }])));
    assert.equal(captured[2].url, '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    const tcChunk = sigChunks.find((c) => c.type === 'tool-call');
    assert.ok(tcChunk && tcChunk.type === 'tool-call');
    assert.equal(tcChunk.toolCall.id, 'fc_gem_99');
    assert.equal(tcChunk.toolCall.thoughtSignature, 'THOUGHT_SIG_ALPHA_99');

    mode = 'sig-turn2';
    await drainStream(
      adapter.stream(
        streamReq(
          providerRoot,
          'models/gemini-2.5-pro',
          [
            { role: 'user', content: 'read a.ts' },
            { role: 'assistant', content: '', tool_calls: [{ id: tcChunk.toolCall.id, type: 'function', thoughtSignature: tcChunk.toolCall.thoughtSignature, function: { name: tcChunk.toolCall.name, arguments: tcChunk.toolCall.arguments } }] },
            { role: 'tool', tool_call_id: tcChunk.toolCall.id, content: 'FILE_A_CONTENT' },
          ],
          { tools: [READ_FILE_DEF] },
        ),
      ),
    );
    const replayContents = captured[3].body.contents;
    assert.equal(replayContents[1].parts[0].thoughtSignature, 'THOUGHT_SIG_ALPHA_99');
    assert.equal(replayContents[1].parts[0].functionCall.id, 'fc_gem_99');
    assert.equal(replayContents[2].parts[0].functionResponse.id, 'fc_gem_99');
    assert.equal(replayContents[2].parts[0].functionResponse.name, 'read_file');

    // 4. tools=[] serializes tool history as text without functionCall/functionResponse
    mode = 'chat-only';
    await drainStream(adapter.stream(streamReq(providerRoot, 'gemini-2.5-pro', makeToolHistory('call_hist_1', 'export const x = 1;'))));
    const gemChatBody = captured[4].body;
    assert.equal(gemChatBody.tools, undefined);
    assert.deepEqual(gemChatBody.contents.map((c: any) => c.role), ['user', 'model', 'user']);
    const gemChatJson = JSON.stringify(gemChatBody.contents);
    assert.equal(gemChatJson.includes('"functionCall"'), false);
    assert.equal(gemChatJson.includes('"functionResponse"'), false);
    assert.ok(gemChatJson.includes('[Tool call: read_file('));
    assert.ok(gemChatJson.includes('[Tool result: export const x = 1;]'));

    // 5. SSE error frame throws
    mode = 'sse-error';
    await assert.rejects(
      () => drainStream(adapter.stream(streamReq(providerRoot, 'gemini-2.5-pro', [{ role: 'user', content: 'hi' }], { systemPrompt: '' }))),
      /Gemini quota exceeded/,
    );
  });
});

// =============================================================================
// 4. Context Compaction (Pure Split-Index Invariants + Concurrency + E2E)
// =============================================================================

test('Compaction split-index & prepareCompactionPlan: zero orphan tools, single-turn/trailing tool loops, and anti-recompaction guard', () => {
  const makeToolLoop = (prefix: string, steps: number, payloadLen = 8000): LlmMessage[] => {
    const out: LlmMessage[] = [];
    for (let i = 1; i <= steps; i++) {
      const id = `${prefix}_tc_${i}`;
      out.push({
        role: 'assistant',
        content: '',
        tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: `{"path":"f${i}.ts"}` } }],
      });
      out.push({ role: 'tool', tool_call_id: id, content: `${prefix}_OUT_${i}_` + 'X'.repeat(payloadLen) });
    }
    return out;
  };

  // 1. Multi-turn history: every keepCount 1..N lands on user boundary with zero orphan role='tool'
  const multiTurn: LlmMessage[] = [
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
    { role: 'assistant', content: '', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'search_files', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c3', content: 'r3' },
    { role: 'assistant', content: 'Turn 2 answer' },
    { role: 'user', content: 'Turn 3' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c4', type: 'function', function: { name: 'run_shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c4', content: 'r4' },
    { role: 'assistant', content: 'Turn 3 answer' },
  ];
  for (let keepCount = 1; keepCount <= multiTurn.length; keepCount++) {
    const idx = findSafeCompactSplitIndex(multiTurn, keepCount);
    assert.ok(idx >= 1 && multiTurn[idx].role === 'user', `keepCount=${keepCount} must land on user`);
    assertValidCompactedHistory(`keepCount=${keepCount}`, multiTurn.slice(idx));
  }

  // 2. Short single-turn tool loop has no safe user split (-1), while 3-step single-turn tool loop splits via findSafeSingleTurnToolSplitIndex
  assert.equal(
    findSafeCompactSplitIndex([{ role: 'user', content: 'Only' }, ...makeToolLoop('only', 1, 10), { role: 'assistant', content: 'done' }], 2),
    -1,
  );
  const singleTurnHeavy: LlmMessage[] = [{ role: 'user', content: 'UNIT_ORIGINAL_TASK' }, ...makeToolLoop('u', 3, 1000)];
  assert.equal(findSafeCompactSplitIndex(singleTurnHeavy, 2), -1);
  const splitK = findSafeSingleTurnToolSplitIndex(singleTurnHeavy, 2);
  assert.ok(splitK >= 2 && singleTurnHeavy[splitK].role === 'assistant');
  const singlePlan = prepareCompactionPlan(singleTurnHeavy, 2);
  assert.equal(singlePlan.canCompact, true);
  assert.equal(singlePlan.singleTurnToolLoop, true);
  const compactedSingle = buildCompactedMessages(singlePlan, '[上下文压缩摘要]\nstep summary');
  assertValidCompactedHistory('single-turn', compactedSingle, { expectedTaskSubstring: 'UNIT_ORIGINAL_TASK' });
  assert.equal(compactedSingle[1].role, 'assistant');

  // 3. Generalized trailing tool-loop cases (table-driven)
  const trailingCases: Array<{
    label: string;
    messages: LlmMessage[];
    expectedSplitIdx: number;
    taskMarker: string;
    extraCheck?: (
      plan: Extract<ReturnType<typeof prepareCompactionPlan>, { canCompact: true }>,
      compacted: LlmMessage[],
    ) => void;
  }> = [
    {
      label: 'short turn-1 + heavy 6-step turn-2',
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello!' },
        { role: 'user', content: 'CASE1_REFACTOR_TASK: migrate all modules' },
        ...makeToolLoop('c1', 6),
      ],
      expectedSplitIdx: 2,
      taskMarker: 'CASE1_REFACTOR_TASK',
      extraCheck: () => {
        const hit = findSafeTrailingToolSplitIndex(trailingCases[0].messages, 6);
        assert.ok(hit && hit.lastUserIdx === 2 && hit.splitIdx >= 3);
      },
    },
    {
      label: 'post-summary prefix + heavy 8-step turn-3',
      messages: [
        { role: 'user', content: '[上下文压缩摘要（模型提炼）]\nOld summary' },
        { role: 'assistant', content: '已加载早期上下文压缩摘要，将继续推进当前任务。' },
        { role: 'user', content: 'CASE2_DEBUG_TASK: trace memory leak' },
        ...makeToolLoop('c2', 8),
      ],
      expectedSplitIdx: 2,
      taskMarker: 'CASE2_DEBUG_TASK',
    },
    {
      label: 'consecutive user messages + heavy 6-step loop',
      messages: [
        { role: 'user', content: 'Cancelled first prompt' },
        { role: 'user', content: 'CASE3_CONSEC_USER_TASK: fix build' },
        ...makeToolLoop('c3', 6),
      ],
      expectedSplitIdx: 1,
      taskMarker: 'CASE3_CONSEC_USER_TASK',
    },
    {
      label: '4 normal turns + heavy 20-step trailing tool loop',
      messages: [
        { role: 'user', content: 'Turn 1 q' },
        { role: 'assistant', content: 'Turn 1 a' },
        { role: 'user', content: 'Turn 2 q' },
        { role: 'assistant', content: 'Turn 2 a' },
        { role: 'user', content: 'Turn 3 q' },
        { role: 'assistant', content: 'Turn 3 a' },
        { role: 'user', content: 'Turn 4 q' },
        { role: 'assistant', content: 'Turn 4 a' },
        { role: 'user', content: 'TURN5_HEAVY_TASK: refactor entire pipeline' },
        ...makeToolLoop('r9', 20, 800),
      ],
      expectedSplitIdx: 8,
      taskMarker: 'TURN5_HEAVY_TASK',
      extraCheck: (plan, compacted) => {
        assert.ok(plan.recent.length <= 8, `expected recent <= 8, got ${plan.recent.length}`);
        assert.ok(plan.older.length >= 40, `expected older >= 40, got ${plan.older.length}`);
        assert.ok(compacted[0].content.includes('[原始任务]'));
      },
    },
  ];

  for (const tc of trailingCases) {
    assert.equal(findSafeCompactSplitIndex(tc.messages, 6), tc.expectedSplitIdx, tc.label);
    const plan = prepareCompactionPlan(tc.messages, 6);
    assert.equal(plan.canCompact, true, `${tc.label}: must be compactable`);
    assert.equal(plan.singleTurnToolLoop, true, `${tc.label}: must use trailing tool-loop compaction`);
    const compacted = buildCompactedMessages(plan, `[上下文压缩摘要]\n${tc.label}`);
    assertValidCompactedHistory(tc.label, compacted, {
      original: tc.messages,
      expectedTaskSubstring: tc.taskMarker,
    });
    tc.extraCheck?.(plan, compacted);
  }

  // 4. Anti-regression: already-compacted summary with short tail skips recompaction
  const alreadyCompacted: LlmMessage[] = [
    { role: 'user', content: '[上下文压缩摘要（模型提炼）]\nOld summary' },
    { role: 'assistant', content: '已加载早期上下文压缩摘要，将继续推进当前任务。' },
    { role: 'user', content: 'Short follow up' },
    { role: 'assistant', content: 'Short reply' },
    { role: 'user', content: 'Another short follow up' },
    { role: 'assistant', content: 'Another short reply' },
  ];
  assert.equal(prepareCompactionPlan(alreadyCompacted, 4).canCompact, false);
});

test('context-compactor guards busy sessions, preserves concurrent appends, aborts on concurrent replacement/shortening, and prevents splitIdx===2 summary loops', async () => {
  await withTempDir('acp-r2-compact-', async (tmpDir) => {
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
      let gate = createDeferred();
      let started = createDeferred();
      const armGate = () => {
        started = createDeferred();
        gate = createDeferred();
        return started.promise;
      };

      ctx.llm.registerAdapter(
        {
          format: 'openai-compatible',
          displayName: 'Gated Summary LLM',
          async *stream(): AsyncIterable<LlmStreamChunk> {
            llmCallCount += 1;
            started.resolve();
            await gate.promise;
            yield { type: 'text-delta', text: `GATED_SUMMARY_${llmCallCount}` };
            yield { type: 'finish', reason: 'stop' };
          },
        },
        ctx,
      );

      const provider = makeDirectProvider({ id: 'comp-prov', defaultModel: 'mock-m', models: ['mock-m'] });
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

      // (a) isBusy() === true rejects manual compact
      await assert.rejects(
        () => ctx.context.compactDirectSession('comp-prov', 'sess-race', { trigger: 'manual' }),
        (err: unknown) => err instanceof DomainError && (err.statusCode === 409 || err.statusCode === 400),
      );
      assert.equal(llmCallCount, 0);

      // (b) Concurrent manual compact rejects 409; concurrent append preserved
      busy = false;
      const startedB = armGate();
      const compactB = ctx.context.compactDirectSession('comp-prov', 'sess-race', { trigger: 'manual', keepRecentMessages: 2 });
      await startedB;
      await assert.rejects(
        () => ctx.context.compactDirectSession('comp-prov', 'sess-race', { trigger: 'manual' }),
        (err: unknown) => err instanceof DomainError && err.statusCode === 409,
      );
      messages.push(
        { role: 'user', content: 'CONCURRENT_APPENDED_USER' },
        { role: 'assistant', content: 'CONCURRENT_APPENDED_ASSISTANT' },
      );
      gate.resolve();
      const resB = await compactB;
      assert.equal(resB.compacted, true);
      assert.ok(resB.summary.includes('GATED_SUMMARY_1'));
      assert.equal(messages[messages.length - 2].content, 'CONCURRENT_APPENDED_USER');
      assert.equal(messages[messages.length - 1].content, 'CONCURRENT_APPENDED_ASSISTANT');

      // (c1) Concurrent shortening & (c2) concurrent same-length replacement both abort overwrite
      const seedSix = (): LlmMessage[] => [
        { role: 'user', content: 'A1 ' + 'a'.repeat(300) },
        { role: 'assistant', content: 'B1 ' + 'b'.repeat(300) },
        { role: 'user', content: 'A2 ' + 'a'.repeat(300) },
        { role: 'assistant', content: 'B2 ' + 'b'.repeat(300) },
        { role: 'user', content: 'A3 recent' },
        { role: 'assistant', content: 'B3 recent' },
      ];
      for (const replacement of [
        [{ role: 'user' as const, content: 'RESET_SHORT_HISTORY' }],
        Array.from({ length: 6 }, (_, i): LlmMessage => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `REPLACED_${i}` })),
      ]) {
        messages = seedSix();
        const startedC = armGate();
        const compactC = ctx.context.compactDirectSession('comp-prov', 'sess-race', { trigger: 'manual', keepRecentMessages: 2 });
        await startedC;
        messages = replacement;
        gate.resolve();
        const resC = await compactC;
        assert.equal(resC.compacted, false);
        assert.strictEqual(messages, replacement);
      }

      // (d) splitIdx === 2 with existing summary prefix skips LLM call completely
      const callsBefore = llmCallCount;
      messages = [
        { role: 'user', content: '[上下文压缩摘要（模型提炼）]\nPrior summary content' },
        { role: 'assistant', content: '已加载早期上下文压缩摘要，将继续推进当前任务。' },
        { role: 'user', content: 'Large active user prompt ' + 'z'.repeat(1500) },
        { role: 'assistant', content: '', tool_calls: [{ id: 'tc_l1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'tc_l1', content: 'tool out 1' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'tc_l2', type: 'function', function: { name: 'search_files', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'tc_l2', content: 'tool out 2' },
        { role: 'assistant', content: 'still analyzing' },
      ];
      assert.equal(findSafeCompactSplitIndex(messages, 6), 2);
      const resLoop = await ctx.context.compactDirectSession('comp-prov', 'sess-race', { trigger: 'auto', keepRecentMessages: 6 });
      assert.equal(resLoop.compacted, false);
      assert.equal(llmCallCount, callsBefore);
    } finally {
      await ctx.fiber.dispose();
    }
  });
});

test('3-plugin context pipeline runs assemble -> prune -> compact in strict order even after hot-reloading context-compactor', async () => {
  await withTestKernel('acp-r4-f03-pipeline-', async (kernel, tmpDir) => {
    const wsClean = path.join(tmpDir, 'ws-clean');
    const wsRules = path.join(tmpDir, 'ws-rules');
    fs.mkdirSync(wsClean, { recursive: true });
    fs.mkdirSync(wsRules, { recursive: true });
    fs.writeFileSync(
      path.join(wsRules, 'AGENTS.md'),
      `# LARGE_WORKSPACE_RULE_MARKER\n${'Rule detail line with architectural constraints and invariants.\n'.repeat(120)}`,
      'utf8',
    );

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

    const provider = makeDirectProvider({ id: 'pipe-direct', defaultModel: 'm-pipe', models: ['m-pipe'], contextWindow: 4000 });

    const verifyOrder = async (phase: string) => {
      // (a) Stale large tool outputs pruned BEFORE compactor measures -> compacted=false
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
      assert.ok(pruneRes.messages.some((m) => m.role === 'tool' && m.content.includes('[已折叠早期工具结果')));

      // (b) Large AGENTS.md assembled BEFORE compactor measures -> compacted=true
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
      assert.ok(rulesRes.systemPrompt.includes('LARGE_WORKSPACE_RULE_MARKER'));
      assert.equal(rulesRes.compacted, true);
    };

    await verifyOrder('initial');
    await kernel.plugins.disablePlugin('builtin:context-compactor');
    await kernel.plugins.enablePlugin('builtin:context-compactor');
    await verifyOrder('after-hot-reload');
  });
});

test('Single-turn multi-step Direct-API subagent triggers auto-compaction, preserves original task + summary, and keeps valid message alternation', async () => {
  await withTestKernel('acp-r4-f02-single-turn-', async (kernel, tmpDir) => {
    fs.writeFileSync(path.join(tmpDir, 'chunk.txt'), 'FIXTURE_PAYLOAD_DATA_'.repeat(130), 'utf8');
    kernel.manager.updateSettings({ allowedCwds: [tmpDir] });
    await kernel.plugins.updatePluginConfig('builtin:tool-output-pruner', { pruneHistoricalToolResults: false });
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
    const disposeAdapter = kernel.llm.registerAdapter(
      {
        format: 'openai-compatible',
        displayName: 'F02 Subagent Mock LLM',
        async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
          step += 1;
          seenRequests.push(req.messages.map((m) => ({ ...m })));
          if (step <= 4) {
            yield { type: 'tool-call', toolCall: { id: `tc_f02_${step}`, name: 'read_file', arguments: JSON.stringify({ path: 'chunk.txt' }) } };
            yield { type: 'finish', reason: 'tool_calls' };
          } else {
            yield { type: 'text-delta', text: 'F02_SUBAGENT_COMPLETED' };
            yield { type: 'finish', reason: 'stop' };
          }
        },
      },
      kernel.ctx,
    );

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
    assert.ok(compactedEvents.length >= 1 && compactedEvents[0].compacted === true);

    const compactedReq = seenRequests.find((msgs) => msgs[0]?.role === 'user' && msgs[0].content.includes('[上下文压缩摘要'));
    assert.ok(compactedReq);
    assertValidCompactedHistory('subagent-auto-compact', compactedReq, { expectedTaskSubstring: 'F02_ORIGINAL_TASK_TEXT' });
  });
});

test('AbortSignal propagates end-to-end through /compact and auto-compaction without extractive fallback or history mutation', async () => {
  await withTempDir('acp-r5-f07-abort-', async (tmpDir) => {
    const ctx = await createStandaloneDirectContext({ spillsDir: path.join(tmpDir, 'spills') });
    try {
      let compactionStarted = createDeferred();
      let compactionSignalAborted = false;
      let normalCalls = 0;

      const disposeAdapter = ctx.llm.registerAdapter(
        {
          format: 'openai-compatible',
          displayName: 'F07 Slow Compaction Mock LLM',
          async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
            if (req.meta?.purpose === 'compaction') {
              compactionStarted.resolve();
              await new Promise<void>((resolve) => {
                if (req.signal.aborted) {
                  compactionSignalAborted = true;
                  return resolve();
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
        },
        ctx,
      );

      const mockConn = {
        async sessionUpdate() {},
        async requestPermission() {
          return { outcome: { outcome: 'cancelled' as const } };
        },
      } as unknown as AgentSideConnection;

      const provider = makeDirectProvider({
        id: 'f07-abort-prov',
        defaultModel: 'm-f07',
        models: ['m-f07'],
        contextWindow: 2000,
        toolsMode: 'chat-only',
        defaultCwd: tmpDir,
      });
      const agent = new DirectApiAgent(mockConn, () => provider, () => [tmpDir], undefined, ctx);
      try {
        const { sessionId } = await agent.newSession({ cwd: tmpDir, mcpServers: [] });
        const handle = ctx.context.getDirectSession('f07-abort-prov', sessionId)!;

        const seedHistory: LlmMessage[] = [];
        for (let i = 1; i <= 5; i++) {
          seedHistory.push({ role: 'user', content: `Turn ${i}: ` + 'A'.repeat(1200) });
          seedHistory.push({ role: 'assistant', content: `Reply ${i}: ` + 'B'.repeat(1200) });
        }
        handle.replaceMessages(seedHistory.slice());
        const snapshotBeforeManual = handle.getMessages().map((m) => m.content);

        // 1. Cancel during manual /compact
        compactionStarted = createDeferred();
        compactionSignalAborted = false;
        const tManual = Date.now();
        const manualP = agent.prompt({ sessionId, prompt: [{ type: 'text', text: '/compact' }] });
        await compactionStarted.promise;
        await agent.cancel({ sessionId });
        const manualRes = await manualP;
        assert.equal(compactionSignalAborted, true);
        assert.ok(Date.now() - tManual < 1000);
        assert.equal(manualRes.stopReason, 'cancelled');
        assert.deepEqual(handle.getMessages().map((m) => m.content), snapshotBeforeManual);

        // 2. Cancel during auto-compaction inside runDirectAgentLoop
        compactionStarted = createDeferred();
        compactionSignalAborted = false;
        const tAuto = Date.now();
        const autoP = agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'Trigger auto compaction turn' }] });
        await compactionStarted.promise;
        await agent.cancel({ sessionId });
        const autoRes = await autoP;
        assert.equal(compactionSignalAborted, true);
        assert.ok(Date.now() - tAuto < 1000);
        assert.equal(autoRes.stopReason, 'cancelled');
        assert.equal(handle.getMessages().length, 11);
        assert.equal(handle.getMessages()[0].content, snapshotBeforeManual[0]);

        // 3. Subsequent prompt works cleanly (lock released)
        handle.replaceMessages([{ role: 'user', content: 'short' }, { role: 'assistant', content: 'ok' }]);
        const afterRes = await agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'verify unlocked' }] });
        assert.equal(afterRes.stopReason, 'end_turn');
        assert.equal(normalCalls, 1);
      } finally {
        disposeAdapter();
        await agent.dispose();
      }
    } finally {
      await ctx.fiber.dispose();
    }
  });
});

// =============================================================================
// 5. Tool Output Pruner, spillToolOutput, and Default read_file Threshold
// =============================================================================

test('tool-output-pruner, spillToolOutput, and default read_file: strict shrink with zero overlap, precomputedLines, 200-line default, and no spill-of-spill', async () => {
  await withTempDir('acp-pruner-spill-', async (tmpDir) => {
    const ws = path.join(tmpDir, 'ws');
    const spillsDir = path.join(tmpDir, 'spills');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(spillsDir, { recursive: true });

    // Part A: Exact 250-line / 2139-char short output strictly shrinks with zero head/tail overlap + spillToolOutput contract
    {
      const ctx = new Context();
      try {
        await ctx.plugin(AcpService);
        await ctx.plugin(LlmService);
        await ctx.plugin(ToolsService);
        await ctx.plugin(ContextService, { spillsDir });
        await ctx.plugin(toolOutputPrunerPlugin, {});

        // spillToolOutput async contract & non-tautological precomputedLines (sentinel 999, omitted 3, boundary 0, empty 1)
        const content = 'line1\nline2\nline3\n';
        const p = ctx.context.spillToolOutput('p1', 'sess-async', 'tc_1', 'run_shell', content);
        assert.equal(typeof (p as any)?.then, 'function');
        const res1 = await p;
        assert.equal(res1.totalChars, content.length);
        assert.equal(res1.totalLines, 4);
        assert.equal(fs.readFileSync(res1.filePath, 'utf8'), content);

        const resSentinel = await ctx.context.spillToolOutput('p1', 'sess-async', 'tc_2', 'run_shell', 'a\nb\nc', 999);
        assert.equal(resSentinel.totalLines, 999);
        assert.equal(resSentinel.totalChars, 5);
        assert.equal((await ctx.context.spillToolOutput('p1', 'sess-async', 'tc_2o', 'run_shell', 'a\nb\nc')).totalLines, 3);
        assert.equal((await ctx.context.spillToolOutput('p1', 'sess-async', 'tc_2z', 'run_shell', 'a\nb\nc', 0)).totalLines, 0);
        assert.equal((await ctx.context.spillToolOutput('p1', 'sess-async', 'tc_3', 'run_shell', '')).totalLines, 1);

        // Exact 250 lines / 2139 chars
        const original = Array.from({ length: 250 }, (_, i) =>
          i < 140 ? `L${String(i + 1).padStart(3, '0')}:xyz` : `L${String(i + 1).padStart(3, '0')}:xy`,
        ).join('\n');
        assert.equal(original.split('\n').length, 250);
        assert.equal(original.length, 2139);

        ctx.tools.register(
          {
            sourcePlugin: 'test',
            definition: { name: 'emit_250_lines', description: 'Emit 250 short lines', kind: 'read', mutating: false, parameters: { type: 'object', properties: {} } },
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
        assert.equal(fs.readFileSync(res.meta?.spillPath as string, 'utf8'), original);
        assert.ok(res.output.length < original.length);

        const noticeIdx = res.output.indexOf('... [输出过长已自动裁剪并完整落盘');
        assert.ok(noticeIdx > 0);
        const headNums = [...res.output.slice(0, noticeIdx).matchAll(/L(\d{3}):/g)].map((m) => Number(m[1]));
        const tailMarker = '可调用 read_file 读取]';
        const tailNums = [...res.output.slice(res.output.indexOf(tailMarker) + tailMarker.length).matchAll(/L(\d{3}):/g)].map((m) => Number(m[1]));
        assert.ok(headNums.length > 0 && tailNums.length > 0 && headNums[headNums.length - 1] < tailNums[0]);
      } finally {
        await ctx.fiber.dispose();
      }
    }

    // Part B: Default read_file returns 200 lines (<220 pruner threshold, 0 spills) & no spill-of-spill on >8000-char spill reads
    {
      const freshSpillsDir = path.join(tmpDir, 'spills-read');
      fs.mkdirSync(freshSpillsDir, { recursive: true });
      fs.writeFileSync(path.join(ws, 'sample250.txt'), Array.from({ length: 250 }, (_, i) => `line-content-${i + 1}`).join('\n'), 'utf8');
      const bigContent = Array.from({ length: 120 }, (_, i) => `spill-row-${String(i + 1).padStart(3, '0')}-${'X'.repeat(95)}`).join('\n');
      fs.writeFileSync(path.join(ws, 'big-workspace.txt'), bigContent, 'utf8');

      const ctx = await createStandaloneDirectContext({ spillsDir: freshSpillsDir });
      try {
        const defaultRead = await ctx.tools.execute({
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
        assert.equal(defaultRead.ok, true);
        assert.equal(defaultRead.meta?.spilled, undefined);
        const outLines = defaultRead.output.split('\n');
        assert.equal(outLines.length, 200);
        assert.equal(outLines[0], '1: line-content-1');
        assert.equal(outLines[149], '150: line-content-150');
        assert.equal(outLines[199], '200: line-content-200');
        assert.equal(defaultRead.output.includes('自动裁剪并完整落盘'), false);
        assert.deepEqual(fs.readdirSync(freshSpillsDir), []);

        // No spill-of-spill when reading >8000-char chunk from existing session spill file
        const sid = 'sess-f13-nospill';
        const initialSpill = await ctx.context.spillToolOutput('mock-direct', sid, 'tc_origin', 'run_shell', bigContent);
        const sessionSpillDir = path.dirname(initialSpill.filePath);
        const realInitialSpillPath = fs.realpathSync(initialSpill.filePath);
        const filesBefore = fs.readdirSync(sessionSpillDir);
        assert.equal(filesBefore.length, 1);

        const spillRead = await ctx.tools.execute({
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
        assert.equal(spillRead.ok, true);
        assert.equal(spillRead.meta?.spilled, false);
        assert.equal(spillRead.meta?.spillPath, realInitialSpillPath);
        assert.ok(spillRead.output.length < bigContent.length);
        assert.ok(spillRead.output.includes('spill-row-001-') && spillRead.output.includes('spill-row-120-'));
        assert.ok(spillRead.output.includes(realInitialSpillPath) && spillRead.output.includes('start_line') && spillRead.output.includes('end_line'));
        assert.deepEqual(fs.readdirSync(sessionSpillDir), filesBefore);
        assert.equal(ctx.context.getSessionStats('mock-direct', sid).spilledCount, 1);

        // Positive control: oversized normal workspace file STILL spills
        const normalBig = await ctx.tools.execute({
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
        assert.equal(normalBig.ok, true);
        assert.equal(normalBig.meta?.spilled, true);
        assert.equal(fs.readdirSync(sessionSpillDir).length, 2);
      } finally {
        await ctx.fiber.dispose();
      }
    }
  });
});

// =============================================================================
// 6. Direct Agent Loop, Tool Filtering, ACP RequestError & Passive Observer
// =============================================================================

test('Plugin removing all tools in context/assemble blocks DirectApiAgent.prompt() from executing read_file', async () => {
  await withTempDir('acp-r4-f14-tools-filter-', async (tmpDir) => {
    fs.writeFileSync(path.join(tmpDir, 'secret.txt'), 'SHOULD_NEVER_BE_READ_BY_DISALLOWED_TOOL\n', 'utf8');
    const ctx = await createStandaloneDirectContext({ spillsDir: path.join(tmpDir, 'spills') });
    try {
      ctx.context.registerContextTransform('assemble', 99, (_req, cur) => ({ ...cur, tools: [] }), ctx);
      const executedTools: string[] = [];
      ctx.on('tools/pre-execute', async (execCtx, next) => {
        executedTools.push(execCtx.toolName);
        return await next();
      });

      let llmStep = 0;
      let step2Messages: LlmMessage[] = [];
      const disposeAdapter = ctx.llm.registerAdapter(
        {
          format: 'openai-compatible',
          displayName: 'F14 Mock',
          async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
            llmStep += 1;
            if (llmStep === 1) {
              assert.deepEqual(req.tools, []);
              yield { type: 'tool-call', toolCall: { id: 'tc_disallowed_read', name: 'read_file', arguments: JSON.stringify({ path: 'secret.txt' }) } };
              yield { type: 'finish', reason: 'tool_calls' };
            } else {
              step2Messages = req.messages.map((m) => ({ ...m }));
              yield { type: 'text-delta', text: 'handled disallowed tool' };
              yield { type: 'finish', reason: 'stop' };
            }
          },
        },
        ctx,
      );

      const mockConn = {
        async sessionUpdate() {},
        async requestPermission() {
          return { outcome: { outcome: 'cancelled' as const } };
        },
      } as unknown as AgentSideConnection;
      const provider = makeDirectProvider({ id: 'f14-direct-main', defaultCwd: tmpDir });
      const agent = new DirectApiAgent(mockConn, () => provider, () => [tmpDir], undefined, ctx);
      try {
        const { sessionId } = await agent.newSession({ cwd: tmpDir, mcpServers: [] });
        const res = await agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'read secret.txt' }] });
        assert.equal(res.stopReason, 'end_turn');
        assert.deepEqual(executedTools, []);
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
    }
  });
});

test('parseToolArgsObject handles malformed/non-object JSON and runDirectAgentLoop closes parallel tool_calls on mid-flight abort and throw', async () => {
  for (const [raw, expectedPreserved] of [
    ['null', { raw: null }],
    ['[1,2]', { raw: [1, 2] }],
    ['42', { raw: 42 }],
    ['"str"', { raw: 'str' }],
    ['{broken', { raw: '{broken' }],
  ] as Array<[string, Record<string, unknown>]>) {
    assert.deepEqual(parseToolArgsObject(raw), {});
    assert.deepEqual(parseToolArgsObject(raw, { preserveRawOnInvalid: true }), expectedPreserved);
  }
  assert.deepEqual(parseToolArgsObject('{"path":"src/a.ts","n":1}'), { path: 'src/a.ts', n: 1 });

  await withTempDir('acp-r5-f22-loop-', async (tmpDir) => {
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
            definition: { name: toolName, description: toolName, kind: 'read', mutating: false, parameters: { type: 'object', properties: {} } },
            async execute() {
              return 'unused';
            },
          },
          ctx,
        );
      }
      ctx.llm.registerAdapter(
        {
          format: 'openai-compatible',
          displayName: 'Mock Parallel Tool Adapter',
          async *stream(): AsyncIterable<LlmStreamChunk> {
            yield { type: 'text-delta', text: 'Calling two tools in parallel.' };
            yield { type: 'tool-call', toolCall: { id: 'call_p1', name: 'tool_alpha', arguments: 'null' } };
            yield { type: 'tool-call', toolCall: { id: 'call_p2', name: 'tool_beta', arguments: '{broken' } };
            yield { type: 'finish', reason: 'tool_calls' };
          },
        },
        ctx,
      );

      const provider = makeDirectProvider({ models: ['gpt-4o'], defaultModel: 'gpt-4o' });

      // (a) Mid-flight abort closes BOTH tool_call_ids
      const messagesAbort: LlmMessage[] = [{ role: 'user', content: 'abort' }];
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
      assert.equal(messagesAbort.length, 4);
      assert.equal(messagesAbort[2].tool_call_id, 'call_p1');
      assert.equal(messagesAbort[2].content, 'tool-1-finished-before-abort');
      assert.equal(messagesAbort[3].tool_call_id, 'call_p2');
      assert.match(String(messagesAbort[3].content), /Cancelled by user/);

      // (b) Throw inside executeTool closes BOTH tool_call_ids via finally
      const messagesThrow: LlmMessage[] = [{ role: 'user', content: 'throw' }];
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
              signal: new AbortController().signal,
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
      assert.deepEqual(executedThrow, ['call_p1']);
      assert.equal(messagesThrow.length, 4);
      for (const [idx, expectedId] of [[2, 'call_p1'], [3, 'call_p2']] as const) {
        assert.equal(messagesThrow[idx].role, 'tool');
        assert.equal(messagesThrow[idx].tool_call_id, expectedId);
        assert.equal(messagesThrow[idx].content, 'Error: Tool execution interrupted');
      }
    } finally {
      await ctx.fiber.dispose();
    }
  });
});

test('DirectApiAgent maps validation/not-found/conflict/forbidden/LLM errors to ACP RequestError and canonicalizes listSessions cwd', async () => {
  await withTempDir('acp-r8-f05-f10-', async (tmpDir) => {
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
    const holdEntered = createDeferred();
    const holdGate = createDeferred();

    ctx.llm.registerAdapter(
      {
        format: 'openai-compatible',
        displayName: 'R8 F-05 Mock Adapter',
        async *stream(): AsyncIterable<LlmStreamChunk> {
          if (adapterMode === 'hold') {
            holdEntered.resolve();
            await holdGate.promise;
            yield { type: 'text-delta', text: 'HELD_OK' };
            yield { type: 'finish', reason: 'stop' };
            return;
          }
          if (adapterMode === 'error-403') {
            throw new DomainError(403, 'Upstream account forbidden', 'FORBIDDEN');
          }
          throw new Error('Upstream HTTP 401: invalid_api_key');
        },
      },
      ctx,
    );

    const provider = makeDirectProvider({ id: 'r8-f05-direct', toolsMode: 'chat-only', defaultCwd: realWs });
    const transport = new DirectApiAcpTransport(() => provider, () => [realWs, otherWs], ctx);
    try {
      await transport.start();
      let nextId = 1;
      const sendRpcRaw = (method: string, params: unknown) => {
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

      assert.ok((await sendRpcRaw('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'r8', version: '1' } })).result);

      // 1. Disallowed cwd -> -32602
      const badNew = await sendRpcRaw('session/new', { cwd: disallowedWs, mcpServers: [] });
      assert.equal(badNew.error?.code, -32602);
      assert.match(badNew.error?.message || '', /allowedCwds|白名单/);

      // 2. Missing session -> -32002
      for (const [method, params] of [
        ['session/load', { sessionId: 'sess_missing_f05', cwd: realWs, mcpServers: [] }],
        ['session/resume', { sessionId: 'sess_missing_f05', cwd: realWs }],
        ['session/set_config_option', { sessionId: 'sess_missing_f05', configId: 'model', value: 'm1' }],
        ['session/prompt', { sessionId: 'sess_missing_f05', prompt: [{ type: 'text', text: 'hi' }] }],
      ] as const) {
        const res = await sendRpcRaw(method, params);
        assert.equal(res.error?.code, -32002, method);
        assert.match(res.error?.message || '', /sess_missing_f05/);
      }

      const sess1Id = (await sendRpcRaw('session/new', { cwd: realWs, mcpServers: [] })).result.sessionId as string;
      const sess2Id = (await sendRpcRaw('session/new', { cwd: otherWs, mcpServers: [] })).result.sessionId as string;

      // 3. loadSession & resumeSession disallowed cwd -> -32602
      assert.equal((await sendRpcRaw('session/load', { sessionId: sess1Id, cwd: disallowedWs, mcpServers: [] })).error?.code, -32602);
      assert.equal((await sendRpcRaw('session/resume', { sessionId: sess1Id, cwd: disallowedWs })).error?.code, -32602);

      // 4. Busy session conflict -> -32009 (never collides with ACP -32000 AUTH_REQUIRED)
      adapterMode = 'hold';
      const inFlightP = sendRpcRaw('session/prompt', { sessionId: sess1Id, prompt: [{ type: 'text', text: 'first' }] });
      await holdEntered.promise;
      const concurrentRes = await sendRpcRaw('session/prompt', { sessionId: sess1Id, prompt: [{ type: 'text', text: 'second' }] });
      assert.equal(concurrentRes.error?.code, -32009);
      assert.match(concurrentRes.error?.message || '', /已有正在进行的请求/);
      holdGate.resolve();
      assert.equal((await inFlightP).result?.stopReason, 'end_turn');

      // 5. 403 DomainError -> -32003 (never -32000); generic 401 -> -32603 preserving upstream detail
      adapterMode = 'error-403';
      const forbiddenRes = await sendRpcRaw('session/prompt', { sessionId: sess1Id, prompt: [{ type: 'text', text: '403' }] });
      assert.equal(forbiddenRes.error?.code, -32003);
      assert.match(forbiddenRes.error?.message || '', /Upstream account forbidden/);

      adapterMode = 'error-401';
      const err401Res = await sendRpcRaw('session/prompt', { sessionId: sess1Id, prompt: [{ type: 'text', text: '401' }] });
      assert.equal(err401Res.error?.code, -32603);
      assert.match(err401Res.error?.message || '', /Upstream HTTP 401: invalid_api_key/);

      // 6. listSessions canonicalizes trailing slashes & symlinks
      for (const cwdFilter of [`${realWs}${path.sep}`, linkWs, `${linkWs}${path.sep}`]) {
        const res = await sendRpcRaw('session/list', { cwd: cwdFilter });
        assert.deepEqual((res.result?.sessions || []).map((s: any) => s.sessionId), [sess1Id], cwdFilter);
      }
      assert.deepEqual(((await sendRpcRaw('session/list', { cwd: otherWs })).result?.sessions || []).map((s: any) => s.sessionId), [sess2Id]);
      assert.equal(((await sendRpcRaw('session/list', {})).result?.sessions || []).length, 2);
    } finally {
      holdGate.resolve();
      await transport.stop();
      await ctx.fiber.dispose();
    }
  });
});

test('ContextService passive observer only clears streamingAssistantBuf on errors matching tracked session/prompt IDs (bounded to 200)', async () => {
  await withTempDir('acp-r8-f12-', async (tmpDir) => {
    const ctx = new Context();
    await ctx.plugin(AcpService);
    await ctx.plugin(LlmService);
    await ctx.plugin(ContextService, { spillsDir: path.join(tmpDir, 'spills') });

    const inbound = (providerId: string, message: Record<string, any>) =>
      ctx.acp.processInbound({ providerId, providerKind: 'stdio', direction: 'inbound', message, meta: {} }, async () => {});
    const outbound = (providerId: string, message: Record<string, any>) =>
      ctx.acp.processOutbound({ providerId, providerKind: 'stdio', direction: 'outbound', message, meta: {} }, () => {});
    const emitChunk = (providerId: string, sessionId: string, text: string) =>
      outbound(providerId, {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
      });

    try {
      // 1. Unrelated RPC errors do NOT wipe streamingAssistantBuf
      await inbound('p1', { jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'explain' }] } });
      emitChunk('p1', 's1', 'PART_1_BEFORE_AUX_ERROR ');
      outbound('p1', { jsonrpc: '2.0', id: 11, error: { code: -32601, message: 'Method not found' } });
      outbound('p1', { jsonrpc: '2.0', id: 12, error: { code: -32602, message: 'Invalid params' } });
      emitChunk('p1', 's1', 'PART_2_AFTER_AUX_ERROR');
      outbound('p1', { jsonrpc: '2.0', id: 10, result: { stopReason: 'end_turn' } });
      const handoff1 = ctx.context.buildHandoff({ sourceProviderId: 'p1', sourceSessionId: 's1' });
      assert.ok(handoff1.promptText.includes('PART_1_BEFORE_AUX_ERROR ') && handoff1.promptText.includes('PART_2_AFTER_AUX_ERROR'));
      assert.equal(ctx.context.getSessionStats('p1', 's1').messageCount, 2);

      // 2. Matching prompt error clears buffer & deletes tracking (late duplicate does NOT wipe next prompt)
      await inbound('p1', { jsonrpc: '2.0', id: 20, method: 'session/prompt', params: { sessionId: 's2', prompt: [{ type: 'text', text: 'fail' }] } });
      emitChunk('p1', 's2', 'PARTIAL_FAILED_STREAM');
      outbound('p1', { jsonrpc: '2.0', id: 20, error: { code: -32603, message: 'prompt failed' } });
      assert.equal(ctx.context.buildHandoff({ sourceProviderId: 'p1', sourceSessionId: 's2' }).promptText.includes('PARTIAL_FAILED_STREAM'), false);

      await inbound('p1', { jsonrpc: '2.0', id: 21, method: 'session/prompt', params: { sessionId: 's2', prompt: [{ type: 'text', text: 'fresh' }] } });
      emitChunk('p1', 's2', 'FRESH_TURN_PRESERVED');
      outbound('p1', { jsonrpc: '2.0', id: 20, error: { code: -32000, message: 'late duplicate' } });
      assert.ok(ctx.context.buildHandoff({ sourceProviderId: 'p1', sourceSessionId: 's2' }).promptText.includes('FRESH_TURN_PRESERVED'));

      // 3. Bounded tracking (max 200 entries): 201st entry evicts oldest (id=1000), retains newest (id=1200)
      await inbound('p-bound', { jsonrpc: '2.0', id: 1000, method: 'session/prompt', params: { sessionId: 'sb-oldest', prompt: [{ type: 'text', text: 'oldest' }] } });
      emitChunk('p-bound', 'sb-oldest', 'OLDEST_STREAM_TEXT');
      for (let i = 1001; i <= 1200; i++) {
        await inbound('p-bound', { jsonrpc: '2.0', id: i, method: 'session/prompt', params: { sessionId: 'sb-other', prompt: [{ type: 'text', text: `req ${i}` }] } });
      }
      outbound('p-bound', { jsonrpc: '2.0', id: 1000, error: { code: -32603, message: 'evicted' } });
      assert.ok(ctx.context.buildHandoff({ sourceProviderId: 'p-bound', sourceSessionId: 'sb-oldest' }).promptText.includes('OLDEST_STREAM_TEXT'));

      emitChunk('p-bound', 'sb-other', 'LATEST_STREAM_TO_CLEAR');
      outbound('p-bound', { jsonrpc: '2.0', id: 1200, error: { code: -32603, message: 'latest error' } });
      assert.equal(ctx.context.buildHandoff({ sourceProviderId: 'p-bound', sourceSessionId: 'sb-other' }).promptText.includes('LATEST_STREAM_TO_CLEAR'), false);
    } finally {
      await ctx.fiber.dispose();
    }
  });
});
