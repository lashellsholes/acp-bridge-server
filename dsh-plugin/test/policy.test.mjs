import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Register Node 20.6+ compatible in-memory ESM loader stubs for dsh peerDependencies (F-29)
// so tests execute the real compiled dsh-plugin/lib/{llm,tools,subagent}.js offline with zero extra deps.
const stubLoaderSource = `
const STUBS = {
  'mock://stub/@deepseek-ai/dsh-llm': \`
    export class LlmAdapter {
      providerInfo(p) { return { id: p, name: p }; }
      async listModels() { return []; }
      async resolveModel(p, m) { return { provider: p, id: m, name: m }; }
    }
    export class LlmError extends Error {
      constructor(message, code, options) {
        super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = 'LlmError';
        this.code = code;
        if (options?.status !== undefined) this.status = options.status;
      }
    }
  \`,
  'mock://stub/@deepseek-ai/dsh-tools': \`
    export function defineTool(spec) { return spec; }
    export class ToolContextUnavailableError extends Error {}
  \`,
  'mock://stub/@deepseek-ai/dsh-subagent': \`
    export const NO_START_CAPABILITIES = Object.freeze({
      agentOptions: false,
      agentPreset: false,
      outputSchema: false,
      depthLimit: false,
    });
    export function assertUsableCwd(_prefix, _label, cwd) {
      if (!cwd || typeof cwd !== 'string') throw new Error('invalid cwd');
      return cwd;
    }
    export class AssistantOutputFold {
      #chunks = [];
      pushText(chunk) { if (chunk) this.#chunks.push(chunk); }
      collect() {
        const joined = this.#chunks.join('');
        return joined ? [{ type: 'text', text: joined }] : [];
      }
    }
    export async function settleRunResult(parts) {
      try {
        return await parts.attempt();
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        const stopReason = parts.cancelled() || parts.signal?.aborted ? 'aborted' : 'error';
        parts.onError?.(error, stopReason);
        return {
          output: parts.collectOutput(),
          ...(parts.collectDiagnostic?.() ? { diagnostic: parts.collectDiagnostic() } : {}),
          stopReason,
        };
      } finally {
        parts.signal?.removeEventListener('abort', parts.onAbort);
      }
    }
    export function subprocessRunHandle(parts) {
      return {
        id: parts.id,
        result: parts.result,
        async dispose() {
          parts.requestCancel();
          await parts.teardown();
        },
      };
    }
  \`,
};

export async function resolve(specifier, context, nextResolve) {
  if (
    specifier === '@deepseek-ai/dsh-llm' ||
    specifier === '@deepseek-ai/dsh-tools' ||
    specifier === '@deepseek-ai/dsh-subagent'
  ) {
    return { url: 'mock://stub/' + specifier, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (Object.prototype.hasOwnProperty.call(STUBS, url)) {
    return { format: 'module', shortCircuit: true, source: STUBS[url] };
  }
  return nextLoad(url, context);
}
`;

register(`data:text/javascript;charset=utf-8,${encodeURIComponent(stubLoaderSource)}`, import.meta.url);

const { AcpBridgeLlmAdapter, buildBridgeChatPrompt } = await import('../lib/llm.js');
const { registerBridgeTools } = await import('../lib/tools.js');
const { AcpBridgeSubagentProvider } = await import('../lib/subagent.js');
const {
  createBridgePermissionHandler,
  isPathInsideDir,
  resolveHostExecutionPolicy,
  resolveWorkspaceScopedPath,
} = await import('../lib/policy.js');

function makeRecord(overrides = {}) {
  return {
    id: 'sub_policy_1',
    role: 'mock',
    task: 'hello',
    providerId: 'codex',
    providerKind: 'stdio',
    cwd: '/tmp',
    readonly: true,
    status: 'completed',
    output: 'done',
    thought: '',
    toolCalls: [],
    error: null,
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 10,
    ...overrides,
  };
}

function makeStubCtx(services = {}) {
  const registeredTools = new Map();
  return {
    registeredTools,
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
    tools: {
      register(tool) {
        registeredTools.set(tool.name, tool);
        return () => registeredTools.delete(tool.name);
      },
    },
    get(key) {
      return services[key];
    },
  };
}

test('AcpBridgeLlmAdapter enforces permission="reject" hard ceiling over host sandboxPolicy (F-31)', async () => {
  const spawnReqs = [];
  const fakeClient = {
    baseUrl: 'http://127.0.0.1:12345',
    async spawnSubagent(req) {
      spawnReqs.push(req);
      return makeRecord({ id: 'sub_ceil_1', status: 'queued', output: '' });
    },
    async waitSubagent() {
      return makeRecord({ id: 'sub_ceil_1', status: 'completed', output: 'readonly ok' });
    },
    async cancelSubagent() {
      return null;
    },
    async respondPermission() {
      return null;
    },
  };

  for (const hostMode of ['workspace-write', 'danger-full-access']) {
    spawnReqs.length = 0;
    const ctx = makeStubCtx({
      sandboxPolicy: { resolve: () => ({ mode: hostMode }) },
      approval: {
        config: { policy: 'ask' },
        overrideOf: () => undefined,
        async request() {
          return 'allowed-once';
        },
      },
      agents: { get: () => ({ session: { id: 's1' } }) },
      workingDirectory: { get: () => '/tmp' },
    });

    const adapter = new AcpBridgeLlmAdapter(ctx, {
      providerPrefix: 'acp-bridge',
      providerDisplayPrefix: 'Bridge',
      client: fakeClient,
      configuredAgents: ['codex'],
      permission: 'reject',
      timeoutMs: 30_000,
    });

    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'acp-bridge-codex',
      model: 'default',
      sessionId: 's1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'inspect code' }] }],
    })) {
      chunks.push(chunk);
    }

    assert.equal(spawnReqs.length, 1);
    assert.equal(spawnReqs[0].readonly, true, `hostMode=${hostMode} must NOT loosen permission=reject`);
    assert.equal(spawnReqs[0].permissionMode, 'read-only');
    assert.equal(spawnReqs[0].approvalMode, 'readonly-reject');
    assert.ok(chunks.some((c) => c.type === 'finish' && c.reason.kind === 'stop'));
  }
});

test('AcpBridgeLlmAdapter fails closed when approvalService is missing (F-31)', async () => {
  const spawnReqs = [];
  const permReplies = [];
  let resolvePermReply;
  const permReplied = new Promise((r) => {
    resolvePermReply = r;
  });

  const fakeClient = {
    baseUrl: 'http://127.0.0.1:12345',
    async spawnSubagent(req) {
      spawnReqs.push(req);
      return makeRecord({ id: 'sub_failclosed_1', status: 'running', output: '' });
    },
    async waitSubagent(_id, opts) {
      opts?.onUpdate?.(
        makeRecord({
          id: 'sub_failclosed_1',
          status: 'running',
          output: '',
          pendingPermission: {
            requestId: 'perm_no_svc',
            toolCallId: 'tc_1',
            title: 'write_file',
            kind: 'edit',
            mutating: true,
            options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
            requestedAt: new Date().toISOString(),
          },
        }),
      );
      await permReplied;
      return makeRecord({ id: 'sub_failclosed_1', status: 'completed', output: 'rejected cleanly' });
    },
    async cancelSubagent() {
      return null;
    },
    async respondPermission(runId, requestId, decision) {
      permReplies.push({ runId, requestId, decision });
      resolvePermReply();
      return null;
    },
  };

  // Host sandbox is workspace-write, permission='allow', but approvalService is absent!
  const ctx = makeStubCtx({
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    workingDirectory: { defaultDirectory: '/tmp' },
  });

  const adapter = new AcpBridgeLlmAdapter(ctx, {
    providerPrefix: 'acp-bridge',
    providerDisplayPrefix: 'Bridge',
    client: fakeClient,
    configuredAgents: ['codex'],
    permission: 'allow',
    timeoutMs: 30_000,
  });

  for await (const _chunk of adapter.stream({
    provider: 'acp-bridge-codex',
    model: 'default',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'modify file' }] }],
  })) {
    // consume
  }

  assert.equal(spawnReqs.length, 1);
  assert.equal(spawnReqs[0].readonly, true);
  assert.equal(spawnReqs[0].permissionMode, 'read-only');
  assert.equal(spawnReqs[0].approvalMode, 'readonly-reject');
  assert.deepEqual(permReplies, [
    { runId: 'sub_failclosed_1', requestId: 'perm_no_svc', decision: 'reject' },
  ]);
});

test('AcpBridgeLlmAdapter cancels remote subagent on early iterator break without AbortSignal (F-32)', async () => {
  const cancelledIds = [];
  let resolveCancel;
  const cancelPromise = new Promise((r) => {
    resolveCancel = r;
  });

  const fakeClient = {
    baseUrl: 'http://127.0.0.1:12345',
    async spawnSubagent() {
      return makeRecord({ id: 'sub_early_break', status: 'running', output: 'first chunk' });
    },
    async waitSubagent(_id, opts) {
      return await new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener(
          'abort',
          () => reject(new Error('aborted by early break')),
          { once: true },
        );
      });
    },
    async cancelSubagent(runId) {
      cancelledIds.push(runId);
      resolveCancel(runId);
      return null;
    },
    async respondPermission() {
      return null;
    },
  };

  const ctx = makeStubCtx({ workingDirectory: { defaultDirectory: '/tmp' } });
  const adapter = new AcpBridgeLlmAdapter(ctx, {
    providerPrefix: 'acp-bridge',
    providerDisplayPrefix: 'Bridge',
    client: fakeClient,
    configuredAgents: ['codex'],
    permission: 'reject',
    timeoutMs: 30_000,
  });

  let sawTextDelta = false;
  for await (const chunk of adapter.stream({
    provider: 'acp-bridge-codex',
    model: 'default',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'stream long answer' }] }],
  })) {
    if (chunk.type === 'text-delta') {
      sawTextDelta = true;
      break; // Consumer breaks early WITHOUT aborting options.signal
    }
  }

  assert.equal(sawTextDelta, true);
  await cancelPromise;
  assert.deepEqual(cancelledIds, ['sub_early_break']);
});

test('AcpBridgeLlmAdapter preserves multi-turn thought and tool logs after first text chunk (F-47)', async () => {
  const fakeClient = {
    baseUrl: 'http://127.0.0.1:12345',
    async spawnSubagent() {
      return makeRecord({ id: 'sub_multiturn', status: 'queued', output: '', thought: '', toolCalls: [] });
    },
    async waitSubagent(_id, opts) {
      opts?.onUpdate?.(
        makeRecord({
          id: 'sub_multiturn',
          status: 'running',
          thought: 'Step 1 thinking',
          output: '',
          toolCalls: [],
        }),
      );
      opts?.onUpdate?.(
        makeRecord({
          id: 'sub_multiturn',
          status: 'running',
          thought: 'Step 1 thinking',
          output: 'Initial answer.',
          toolCalls: [],
        }),
      );
      // Turn 2: new reasoning AND tool call AFTER first text chunk!
      opts?.onUpdate?.(
        makeRecord({
          id: 'sub_multiturn',
          status: 'running',
          thought: 'Step 1 thinking\nStep 2 verifying',
          output: 'Initial answer.',
          toolCalls: [{ name: 'read_file', status: 'running' }],
        }),
      );
      return makeRecord({
        id: 'sub_multiturn',
        status: 'completed',
        thought: 'Step 1 thinking\nStep 2 verifying',
        output: 'Initial answer.\nFinal verified answer.',
        toolCalls: [{ name: 'read_file', status: 'completed' }],
      });
    },
    async cancelSubagent() {
      return null;
    },
    async respondPermission() {
      return null;
    },
  };

  const ctx = makeStubCtx({ workingDirectory: { defaultDirectory: '/tmp' } });
  const adapter = new AcpBridgeLlmAdapter(ctx, {
    providerPrefix: 'acp-bridge',
    providerDisplayPrefix: 'Bridge',
    client: fakeClient,
    configuredAgents: ['codex'],
    permission: 'reject',
    timeoutMs: 30_000,
  });

  const chunks = [];
  for await (const chunk of adapter.stream({
    provider: 'acp-bridge-codex',
    model: 'default',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check repo' }] }],
  })) {
    chunks.push(chunk);
  }

  const reasoningDeltas = chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('');
  const textDeltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
  const blockStarts = chunks.filter((c) => c.type === 'block-start').map((c) => c.blockType);

  assert.ok(reasoningDeltas.includes('Step 1 thinking'));
  assert.ok(reasoningDeltas.includes('Step 2 verifying'), 'Post-text thought must NOT be dropped');
  assert.ok(reasoningDeltas.includes('[工具调用] read_file'), 'Post-text tool call must NOT be dropped');
  assert.equal(textDeltas, 'Initial answer.\nFinal verified answer.');
  assert.deepEqual(blockStarts, ['reasoning', 'text', 'reasoning', 'text']);
});

test('acp_bridge_delegate enforces defaultReadonly=true and host read-only sandbox (F-33)', async () => {
  const spawnReqs = [];
  const fakeClient = {
    baseUrl: 'http://127.0.0.1:12345',
    async spawnSubagent(req) {
      spawnReqs.push(req);
      return makeRecord({ id: 'sub_del_1', readonly: req.readonly, status: 'running' });
    },
    async waitSubagent() {
      return makeRecord({ id: 'sub_del_1', readonly: true, status: 'completed', output: 'ok' });
    },
    async cancelSubagent() {
      return null;
    },
  };

  const workingApproval = {
    config: { policy: 'ask' },
    overrideOf: () => undefined,
    async request() {
      return 'allowed-once';
    },
  };
  const execCtx = () => ({
    signal: new AbortController().signal,
    agent: { session: { header: { cwd: '/tmp' } } },
  });

  // Positive control (F-04): WITH a working approval(policy='ask') service, defaultReadonly=false under
  // workspace-write DOES allow readonly=false (proving Case A & Case B are NOT masked by missing approval!)
  const ctxControl = makeStubCtx({
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    approval: workingApproval,
    workingDirectory: { get: () => '/tmp' },
  });
  registerBridgeTools(ctxControl, {
    client: fakeClient,
    configuredAgents: ['codex'],
    providerPrefix: 'acp-bridge-',
    defaultReadonly: false,
    defaultTimeoutMs: 30_000,
  });
  const delegateControl = ctxControl.registeredTools.get('acp_bridge_delegate');
  assert.ok(delegateControl);
  await delegateControl.execute(
    { provider: 'codex', task: 'positive control write', readonly: false },
    execCtx(),
  );
  assert.equal(spawnReqs.length, 1);
  assert.equal(spawnReqs[0].readonly, false);
  assert.equal(spawnReqs[0].permissionMode, 'workspace-write');
  assert.equal(spawnReqs[0].approvalMode, 'interactive');

  // Case A: defaultReadonly=true CANNOT be bypassed by args.readonly=false (under BOTH workspace-write & danger-full-access)
  for (const hostMode of ['workspace-write', 'danger-full-access']) {
    spawnReqs.length = 0;
    const ctxA = makeStubCtx({
      sandboxPolicy: { resolve: () => ({ mode: hostMode }) },
      approval: workingApproval,
      workingDirectory: { get: () => '/tmp' },
    });
    registerBridgeTools(ctxA, {
      client: fakeClient,
      configuredAgents: ['codex'],
      providerPrefix: 'acp-bridge-',
      defaultReadonly: true,
      defaultTimeoutMs: 30_000,
    });
    const delegateA = ctxA.registeredTools.get('acp_bridge_delegate');
    assert.ok(delegateA);

    await delegateA.execute(
      { provider: 'codex', task: `try write (${hostMode})`, readonly: false },
      execCtx(),
    );
    assert.equal(spawnReqs.length, 1);
    assert.equal(spawnReqs[0].readonly, true, `defaultReadonly=true must hold under ${hostMode}`);
    assert.equal(spawnReqs[0].permissionMode, 'read-only');
    assert.equal(spawnReqs[0].approvalMode, 'readonly-reject');
  }

  // Case B: host sandboxPolicy='read-only' forces readonly=true even when defaultReadonly=false, args.readonly=false, and approval(policy='ask') is present
  spawnReqs.length = 0;
  const ctxB = makeStubCtx({
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
    approval: workingApproval,
    workingDirectory: { get: () => '/tmp' },
  });
  registerBridgeTools(ctxB, {
    client: fakeClient,
    configuredAgents: ['codex'],
    providerPrefix: 'acp-bridge-',
    defaultReadonly: false,
    defaultTimeoutMs: 30_000,
  });
  const delegateB = ctxB.registeredTools.get('acp_bridge_delegate');
  assert.ok(delegateB);
  await delegateB.execute(
    { provider: 'codex', task: 'try write under host ro', readonly: false },
    execCtx(),
  );
  assert.equal(spawnReqs.length, 1);
  assert.equal(spawnReqs[0].readonly, true);
  assert.equal(spawnReqs[0].permissionMode, 'read-only');
  assert.equal(spawnReqs[0].approvalMode, 'readonly-reject');
});

test('AcpBridgeSubagentProvider enforces host read-only sandbox and UTF-8 safe diagnostic truncation (F-47)', async () => {
  const spawnReqs = [];
  let remoteErrorToEmit = '';

  const fakeClient = {
    baseUrl: 'http://127.0.0.1:12345',
    async spawnSubagent(req) {
      spawnReqs.push(req);
      return makeRecord({ id: 'sub_prov_1', status: 'running', output: '', readonly: req.readonly });
    },
    async waitSubagent() {
      return makeRecord({
        id: 'sub_prov_1',
        status: 'failed',
        output: '',
        error: remoteErrorToEmit,
      });
    },
    async cancelSubagent() {
      return null;
    },
  };

  const ctx = makeStubCtx({
    sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) },
  });

  const provider = new AcpBridgeSubagentProvider(ctx, {
    providerName: 'acp-bridge-codex',
    targetAgent: 'codex',
    permission: 'allow',
    timeoutMs: 30_000,
    client: fakeClient,
  });

  // Test 4 byte-alignment offsets (0..3) so the 4096-byte boundary lands inside 3-byte Chinese and 4-byte Emoji chars
  for (let pad = 0; pad < 4; pad++) {
    spawnReqs.length = 0;
    remoteErrorToEmit = `${'x'.repeat(pad)}${'中文测试🚀🔥'.repeat(500)}`;
    const run = await provider.start({
      cwd: '/tmp',
      prompt: [{ type: 'text', text: 'do work' }],
      parent: { session: { id: 'parent_sess' } },
      signal: new AbortController().signal,
    });
    const res = await run.result;

    // Host read-only sandbox must force readonly=true even when spec.permission='allow'
    assert.equal(spawnReqs.length, 1);
    assert.equal(spawnReqs[0].readonly, true);
    assert.equal(spawnReqs[0].permissionMode, 'read-only');
    assert.equal(spawnReqs[0].approvalMode, 'readonly-reject');

    // Diagnostic must be <= 4096 UTF-8 bytes and contain ZERO U+FFFD replacement chars
    assert.equal(res.stopReason, 'error');
    assert.ok(typeof res.diagnostic === 'string' && res.diagnostic.length > 0);
    assert.ok(
      Buffer.byteLength(res.diagnostic, 'utf8') <= 4096,
      `pad=${pad}: expected diagnostic <= 4096 bytes, got ${Buffer.byteLength(res.diagnostic, 'utf8')}`,
    );
    assert.equal(
      res.diagnostic.includes('\uFFFD'),
      false,
      `pad=${pad}: truncateUtf8 split a multi-byte UTF-8 character into U+FFFD`,
    );
  }
});

test('R2 F-01: approvalPolicy="never" under workspace-write fails closed across LLM, Subagent, and Delegate tools (never auto-allow)', async () => {
  const spawnReqs = [];
  const fakeClient = {
    baseUrl: 'http://127.0.0.1:12345',
    async spawnSubagent(req) {
      spawnReqs.push(req);
      return makeRecord({ id: 'sub_never_1', status: 'running', output: '', readonly: req.readonly });
    },
    async waitSubagent() {
      return makeRecord({ id: 'sub_never_1', status: 'completed', output: 'ok' });
    },
    async cancelSubagent() {
      return null;
    },
    async respondPermission() {
      return null;
    },
  };

  const ctx = makeStubCtx({
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    approval: {
      config: { policy: 'never' },
      overrideOf: () => undefined,
      async request() {
        throw new Error('must never prompt under approvalPolicy="never"');
      },
    },
    agents: { get: () => ({ session: { id: 's_never', header: { cwd: '/tmp' } } }) },
    workingDirectory: { get: () => '/tmp' },
  });

  // 1. AcpBridgeLlmAdapter
  const adapter = new AcpBridgeLlmAdapter(ctx, {
    providerPrefix: 'acp-bridge',
    providerDisplayPrefix: 'Bridge',
    client: fakeClient,
    configuredAgents: ['codex'],
    permission: 'allow',
    timeoutMs: 30_000,
  });
  for await (const _c of adapter.stream({
    provider: 'acp-bridge-codex',
    model: 'default',
    sessionId: 's_never',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'write file' }] }],
  })) {
    // consume
  }

  // 2. AcpBridgeSubagentProvider
  const provider = new AcpBridgeSubagentProvider(ctx, {
    providerName: 'acp-bridge-codex',
    targetAgent: 'codex',
    permission: 'allow',
    timeoutMs: 30_000,
    client: fakeClient,
  });
  const subRun = await provider.start({
    cwd: '/tmp',
    prompt: [{ type: 'text', text: 'write file' }],
    parent: { session: { id: 's_never' } },
    signal: new AbortController().signal,
  });
  await subRun.result;

  // 3. acp_bridge_delegate tool
  registerBridgeTools(ctx, {
    client: fakeClient,
    configuredAgents: ['codex'],
    providerPrefix: 'acp-bridge-',
    defaultReadonly: false,
    defaultTimeoutMs: 30_000,
  });
  const delegate = ctx.registeredTools.get('acp_bridge_delegate');
  await delegate.execute(
    { provider: 'codex', task: 'write file', readonly: false },
    { signal: new AbortController().signal, agent: { session: { id: 's_never', header: { cwd: '/tmp' } } } },
  );

  assert.equal(spawnReqs.length, 3);
  for (const [idx, req] of spawnReqs.entries()) {
    assert.equal(req.readonly, true, `entrypoint #${idx} must fail-closed to readonly=true under approvalPolicy="never"`);
    assert.equal(req.permissionMode, 'read-only', `entrypoint #${idx} permissionMode`);
    assert.equal(req.approvalMode, 'readonly-reject', `entrypoint #${idx} approvalMode`);
  }
});

test('R2 F-12 / R4 F-04: Async Subagent fails closed to read-only under workspace-write+ask (DSH turnOpen contract), while synchronous Delegate forwards interactive approvals (with callId & allow_once optionId) and confines args.cwd inside workspace', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pol-cwd-'));
  const workspaceDir = path.join(tmpRoot, 'workspace');
  const nestedDir = path.join(workspaceDir, 'sub');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const escapeLink = path.join(workspaceDir, 'link-out');
  fs.symlinkSync(outsideDir, escapeLink);

  try {
    const spawnReqs = [];
    const permReplies = [];
    const approvalCalls = [];
    const replyLatches = new Map();
    const getReplyLatch = (runId) => {
      let latch = replyLatches.get(runId);
      if (!latch) {
        let resolve;
        const promise = new Promise((r) => {
          resolve = r;
        });
        latch = { promise, resolve };
        replyLatches.set(runId, latch);
      }
      return latch;
    };

    const emitPermForRuns = new Set();
    const fakeClient = {
      baseUrl: 'http://127.0.0.1:12345',
      async spawnSubagent(req) {
        spawnReqs.push(req);
        const id = `sub_f12_${spawnReqs.length}`;
        if (req.approvalMode === 'interactive') {
          emitPermForRuns.add(id);
        }
        return makeRecord({ id, status: 'running', output: '', readonly: req.readonly });
      },
      async waitSubagent(runId, opts) {
        if (opts?.onUpdate && emitPermForRuns.has(runId)) {
          const latch = getReplyLatch(runId);
          opts.onUpdate(
            makeRecord({
              id: runId,
              status: 'running',
              output: '',
              pendingPermission: {
                requestId: `perm_${runId}`,
                toolCallId: 'tc_edit',
                title: 'edit_file',
                kind: 'edit',
                mutating: true,
                options: [
                  { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
                  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                ],
                requestedAt: new Date().toISOString(),
              },
            }),
          );
          await latch.promise;
        }
        return makeRecord({ id: runId, status: 'completed', output: 'done' });
      },
      async cancelSubagent() {
        return null;
      },
      async respondPermission(runId, requestId, decision, optionId) {
        permReplies.push({ runId, requestId, decision, optionId });
        getReplyLatch(runId).resolve();
        return null;
      },
    };

    const ctxInteractive = makeStubCtx({
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      approval: {
        config: { policy: 'ask' },
        overrideOf: () => undefined,
        async request(req) {
          approvalCalls.push({ toolName: req.toolName, callId: req.callId });
          return 'allowed-once';
        },
      },
      workingDirectory: { get: () => workspaceDir },
    });

    // 1. Async Subagent provider obeys DSH turnOpen / approvalPolicy='never' contract:
    //    under workspace-write+ask it fails closed to read-only + readonly-reject and NEVER calls approval.request()
    const provider = new AcpBridgeSubagentProvider(ctxInteractive, {
      providerName: 'acp-bridge-codex',
      targetAgent: 'codex',
      permission: 'allow',
      timeoutMs: 30_000,
      client: fakeClient,
    });
    const run = await provider.start({
      cwd: workspaceDir,
      prompt: [{ type: 'text', text: 'edit code' }],
      parent: { session: { id: 's_ask' } },
      signal: new AbortController().signal,
    });
    await run.result;
    assert.equal(spawnReqs[0].readonly, true);
    assert.equal(spawnReqs[0].permissionMode, 'read-only');
    assert.equal(spawnReqs[0].approvalMode, 'readonly-reject');
    assert.deepEqual(approvalCalls, []);
    assert.deepEqual(permReplies, []);

    // 2. Synchronous in-turn Delegate tool forwards interactive approvals (with callId & allow_once optionId)
    //    and confines args.cwd inside workspaceDir under workspace-write
    registerBridgeTools(ctxInteractive, {
      client: fakeClient,
      configuredAgents: ['codex'],
      providerPrefix: 'acp-bridge-',
      defaultReadonly: false,
      defaultTimeoutMs: 30_000,
    });
    const delegate = ctxInteractive.registeredTools.get('acp_bridge_delegate');
    const execCtx = {
      signal: new AbortController().signal,
      callId: 'call_delegate_acp_1',
      agent: { session: { id: 's_ask', header: { cwd: workspaceDir } } },
    };

    // Inside workspace subdir -> allowed with explicit interactive mode & forwards interactive approval!
    await delegate.execute({ provider: 'codex', task: 'ok', cwd: nestedDir }, execCtx);
    assert.equal(spawnReqs[1].readonly, false);
    assert.equal(spawnReqs[1].permissionMode, 'workspace-write');
    assert.equal(spawnReqs[1].approvalMode, 'interactive');
    assert.deepEqual(approvalCalls, [{ toolName: 'codex:edit_file', callId: 'call_delegate_acp_1' }]);
    assert.deepEqual(permReplies, [
      { runId: 'sub_f12_2', requestId: 'perm_sub_f12_2', decision: 'allow', optionId: 'allow_once' },
    ]);

    // Escaping absolute path, .., and symlink -> REJECTED!
    for (const badCwd of [outsideDir, path.join(workspaceDir, '..', 'outside'), escapeLink]) {
      await assert.rejects(
        () => delegate.execute({ provider: 'codex', task: 'escape', cwd: badCwd }, execCtx),
        /escapes the current host session workspace/,
      );
    }

    // Without approvalService -> BOTH Subagent AND Delegate fail closed to read-only + readonly-reject!
    const ctxNoApproval = makeStubCtx({
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      workingDirectory: { get: () => workspaceDir },
    });
    const providerNoApp = new AcpBridgeSubagentProvider(ctxNoApproval, {
      providerName: 'acp-bridge-codex',
      targetAgent: 'codex',
      permission: 'allow',
      timeoutMs: 30_000,
      client: fakeClient,
    });
    const runNoApp = await providerNoApp.start({
      cwd: workspaceDir,
      prompt: [{ type: 'text', text: 'inspect' }],
      parent: { session: { id: 's_noapp' } },
      signal: new AbortController().signal,
    });
    await runNoApp.result;
    const subNoAppReq = spawnReqs[2];
    assert.equal(subNoAppReq.readonly, true);
    assert.equal(subNoAppReq.permissionMode, 'read-only');
    assert.equal(subNoAppReq.approvalMode, 'readonly-reject');

    registerBridgeTools(ctxNoApproval, {
      client: fakeClient,
      configuredAgents: ['codex'],
      providerPrefix: 'acp-bridge-',
      defaultReadonly: false,
      defaultTimeoutMs: 30_000,
    });
    const delegateNoApp = ctxNoApproval.registeredTools.get('acp_bridge_delegate');
    assert.ok(delegateNoApp);
    // Force unexpected pendingPermission on delegateNoApp run to confirm fail-closed reject
    emitPermForRuns.add('sub_f12_4');
    await delegateNoApp.execute(
      { provider: 'codex', task: 'inspect via delegate', readonly: false, cwd: nestedDir },
      { signal: new AbortController().signal, agent: { session: { id: 's_noapp', header: { cwd: workspaceDir } } } },
    );
    const delNoAppReq = spawnReqs[3];
    assert.equal(delNoAppReq.readonly, true);
    assert.equal(delNoAppReq.permissionMode, 'read-only');
    assert.equal(delNoAppReq.approvalMode, 'readonly-reject');
    assert.deepEqual(permReplies, [
      { runId: 'sub_f12_2', requestId: 'perm_sub_f12_2', decision: 'allow', optionId: 'allow_once' },
      { runId: 'sub_f12_4', requestId: 'perm_sub_f12_4', decision: 'reject', optionId: undefined },
    ]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R9 F-08: buildBridgeChatPrompt preserves schedule/goal/im/agent-message/subagent-settled/retry/compact-checkpoint/undefined user messages while filtering internal context reminders', () => {
  const legitimateSources = [
    { label: 'schedule', source: { kind: 'schedule' } },
    { label: 'goal', source: { kind: 'goal', round: 2 } },
    { label: 'im', source: { kind: 'im' } },
    { label: 'agent-message', source: { kind: 'agent-message', form: 'relay' } },
    { label: 'subagent-settled', source: { kind: 'subagent-settled', form: 'notice' } },
    { label: 'user-question-reply', source: { kind: 'user-question-reply', outcome: 'answered' } },
    { label: 'retry', source: { kind: 'retry' } },
    { label: 'compact-checkpoint', source: { kind: 'compact-checkpoint' } },
    { label: 'user', source: { kind: 'user' } },
    { label: 'undefined-source', source: undefined },
  ];

  for (const tc of legitimateSources) {
    const payload = `TASK_PAYLOAD_${tc.label}`;
    const prompt = buildBridgeChatPrompt({
      provider: 'acp-bridge-codex',
      model: 'gpt-5',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Initial question' }], source: { kind: 'user' } },
        { role: 'assistant', content: [{ type: 'text', text: 'Initial reply' }], source: { kind: 'model' } },
        {
          role: 'user',
          content: [{ type: 'text', text: 'INTERNAL_RUNTIME_REMINDER' }],
          source: { kind: 'runtime-context', form: 'snapshot' },
        },
        {
          role: 'user',
          content: [{ type: 'text', text: 'INTERNAL_WORKDIR_REMINDER' }],
          source: { kind: 'working-directory' },
        },
        {
          role: 'user',
          content: [{ type: 'text', text: 'INTERNAL_CATALOG_NOISE' }],
          source: { kind: 'custom-plugin-ctx', form: 'catalog' },
        },
        {
          role: 'user',
          content: [{ type: 'text', text: payload }],
          ...(tc.source ? { source: tc.source } : {}),
        },
      ],
    });

    assert.ok(
      prompt.includes(`Current user request:\n${payload}`),
      `F-08: buildBridgeChatPrompt must preserve user-role message with source=${tc.label}; got:\n${prompt}`,
    );
    assert.equal(
      prompt.includes('INTERNAL_RUNTIME_REMINDER'),
      false,
      `Internal runtime-context reminder should remain filtered out (source=${tc.label})`,
    );
    assert.equal(
      prompt.includes('INTERNAL_WORKDIR_REMINDER'),
      false,
      `Internal working-directory reminder should remain filtered out (source=${tc.label})`,
    );
    assert.equal(
      prompt.includes('INTERNAL_CATALOG_NOISE'),
      false,
      `Internal catalog-form context should remain filtered out (source=${tc.label})`,
    );
  }
});

test('R8 F-02: createBridgePermissionHandler aborts active approval on cleared/terminal/superseded updates without duplicate or accidental allow, and dispose() drains settlement', async () => {
  const makePerm = (requestId, title = 'write_file') => ({
    requestId,
    toolCallId: `tc_${requestId}`,
    title,
    kind: 'edit',
    mutating: true,
    options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    requestedAt: new Date().toISOString(),
  });

  // === 1. Server clears pendingPermission -> immediately aborts approval signal & NEVER sends allow/duplicate ===
  {
    const respondCalls = [];
    const approvalReqs = [];
    let releaseRacyAllow;
    const ctx = makeStubCtx({
      approval: {
        config: { policy: 'ask' },
        overrideOf: () => undefined,
        request(req) {
          approvalReqs.push(req);
          // Simulate worst-case race: answerer resolves 'allowed-once' right AFTER signal aborts!
          return new Promise((resolve) => {
            releaseRacyAllow = () => resolve('allowed-once');
          });
        },
      },
    });
    const fakeClient = {
      async respondPermission(runId, requestId, decision, optionId) {
        respondCalls.push({ runId, requestId, decision, optionId });
        return null;
      },
    };

    const callerAbort = new AbortController();
    const handler = createBridgePermissionHandler({
      ctx,
      client: fakeClient,
      cliId: 'codex',
      remoteRunId: 'sub_r8_clear',
      agent: { session: { id: 's_clear' } },
      permissionMode: 'workspace-write',
      signal: callerAbort.signal,
    });
    assert.equal(typeof handler.dispose, 'function');

    handler(makeRecord({ id: 'sub_r8_clear', status: 'running', pendingPermission: makePerm('perm_1') }));
    assert.equal(approvalReqs.length, 1);
    assert.equal(approvalReqs[0].signal.aborted, false);

    // Server clears pendingPermission (e.g. approved/rejected in Web SubagentsDrawer)
    handler(makeRecord({ id: 'sub_r8_clear', status: 'running', pendingPermission: null }));
    assert.equal(
      approvalReqs[0].signal.aborted,
      true,
      'Clearing pendingPermission must synchronously abort active approvalService.request signal',
    );

    // Even if answerer races to resolve 'allowed-once', handler MUST NOT send 'allow' or any respondPermission!
    releaseRacyAllow();
    await handler.dispose();
    assert.deepEqual(
      respondCalls,
      [],
      'Aborted/cleared approval must NEVER send respondPermission (especially never accidental allow)',
    );
  }

  // === 2. Superseded requestId and terminal status (even with stale pendingPermission) ===
  {
    const respondCalls = [];
    const approvalReqs = [];
    const ctx = makeStubCtx({
      approval: {
        config: { policy: 'ask' },
        overrideOf: () => undefined,
        request(req) {
          approvalReqs.push(req);
          return new Promise((resolve) => {
            if (req.signal?.aborted) {
              resolve('cancelled');
              return;
            }
            req.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true });
          });
        },
      },
    });
    const fakeClient = {
      async respondPermission(runId, requestId, decision) {
        respondCalls.push({ runId, requestId, decision });
        return null;
      },
    };

    const handler = createBridgePermissionHandler({
      ctx,
      client: fakeClient,
      cliId: 'codex',
      remoteRunId: 'sub_r8_term',
      agent: { session: { id: 's_term' } },
      permissionMode: 'workspace-write',
      signal: new AbortController().signal,
    });

    handler(makeRecord({ id: 'sub_r8_term', status: 'running', pendingPermission: makePerm('perm_old') }));
    assert.equal(approvalReqs.length, 1);
    assert.equal(approvalReqs[0].signal.aborted, false);

    // New requestId arrives without intermediate null -> old request must abort immediately
    handler(makeRecord({ id: 'sub_r8_term', status: 'running', pendingPermission: makePerm('perm_new') }));
    assert.equal(approvalReqs.length, 2);
    assert.equal(approvalReqs[0].signal.aborted, true, 'Superseded approval must abort immediately');
    assert.equal(approvalReqs[1].signal.aborted, false, 'New approval must remain active');

    // Terminal record arrives (even still carrying stale perm_new!) -> must abort perm_new immediately
    handler(makeRecord({ id: 'sub_r8_term', status: 'completed', pendingPermission: makePerm('perm_new') }));
    assert.equal(approvalReqs[1].signal.aborted, true, 'Terminal status must abort active approval immediately');

    // Brand-new permission on a terminal record must NEVER open a new approval prompt
    handler(makeRecord({ id: 'sub_r8_term', status: 'failed', pendingPermission: makePerm('perm_on_terminal') }));
    assert.equal(approvalReqs.length, 2, 'Terminal record must never start a new approval request');

    await handler.dispose();
    assert.deepEqual(respondCalls, []);
  }

  // === 3. dispose() aborts pending approval AND waits until approvalService.request settles ===
  {
    const respondCalls = [];
    const approvalReqs = [];
    let signalAbortedObserved = false;
    let finishApprovalSettlement;
    const ctx = makeStubCtx({
      approval: {
        config: { policy: 'ask' },
        overrideOf: () => undefined,
        request(req) {
          approvalReqs.push(req);
          return new Promise((resolve) => {
            req.signal?.addEventListener(
              'abort',
              () => {
                signalAbortedObserved = true;
              },
              { once: true },
            );
            finishApprovalSettlement = () => resolve('cancelled');
          });
        },
      },
    });
    const fakeClient = {
      async respondPermission(runId, requestId, decision) {
        respondCalls.push({ runId, requestId, decision });
        return null;
      },
    };

    const handler = createBridgePermissionHandler({
      ctx,
      client: fakeClient,
      cliId: 'codex',
      remoteRunId: 'sub_r8_dispose',
      agent: { session: { id: 's_dispose' } },
      permissionMode: 'workspace-write',
      // Omit params.signal to verify pure localAbort.signal path works identically
    });

    handler(makePerm('perm_dispose_1'));
    assert.equal(approvalReqs.length, 1);
    assert.equal(signalAbortedObserved, false);

    let disposeResolved = false;
    const disposePromise = handler.dispose().then(() => {
      disposeResolved = true;
    });

    assert.equal(signalAbortedObserved, true, 'dispose() must synchronously abort active approval');
    assert.equal(approvalReqs[0].signal.aborted, true);

    // Yield microtasks: dispose() MUST remain pending while approvalService.request has not settled yet
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
      disposeResolved,
      false,
      'dispose() must await in-flight approvalService.request settlement before returning',
    );

    // Calls after dispose() must never start new approval prompts
    handler(makePerm('perm_after_dispose'));
    assert.equal(approvalReqs.length, 1);

    finishApprovalSettlement();
    await disposePromise;
    assert.equal(disposeResolved, true);
    // Idempotent second dispose() resolves immediately
    await handler.dispose();
    assert.deepEqual(respondCalls, []);
  }
});

test('R8 F-02: acp_bridge_delegate and AcpBridgeLlmAdapter await permission dispose() in finally so approval/decided always commits while turnOpen === true', async () => {
  const makePerm = (requestId) => ({
    requestId,
    toolCallId: `tc_${requestId}`,
    title: 'edit_file',
    kind: 'edit',
    mutating: true,
    options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    requestedAt: new Date().toISOString(),
  });

  const createTurnTrackedApprovalHarness = () => {
    let turnOpen = true;
    let activePrompts = 0;
    const auditLog = [];
    let resolveAsked;
    const askedPromise = new Promise((r) => {
      resolveAsked = r;
    });

    const approval = {
      config: { policy: 'ask' },
      overrideOf: () => undefined,
      async request(req) {
        assert.equal(turnOpen, true, 'approval.request() called with turnOpen === false');
        activePrompts += 1;
        auditLog.push({ type: 'approval/asked', toolName: req.toolName, turnOpen });
        resolveAsked();
        const outcome = await new Promise((resolve) => {
          if (req.signal?.aborted) {
            setImmediate(() => resolve('cancelled'));
            return;
          }
          req.signal?.addEventListener(
            'abort',
            () => {
              // Take one event-loop turn before committing approval/decided so any missing await dispose() fails deterministically!
              setImmediate(() => resolve('cancelled'));
            },
            { once: true },
          );
        });
        activePrompts -= 1;
        auditLog.push({ type: 'approval/decided', outcome, turnOpen });
        return outcome;
      },
    };

    return {
      approval,
      auditLog,
      askedPromise,
      closeTurn() {
        turnOpen = false;
      },
      get activePrompts() {
        return activePrompts;
      },
    };
  };

  // === Case A: acp_bridge_delegate (tools.ts) — remote finishes after external approval ===
  {
    const harness = createTurnTrackedApprovalHarness();
    const respondCalls = [];
    const fakeClient = {
      baseUrl: 'http://127.0.0.1:12345',
      async spawnSubagent() {
        return makeRecord({ id: 'sub_tool_turn', status: 'running', output: '', readonly: false });
      },
      async waitSubagent(_id, opts) {
        opts?.onUpdate?.(
          makeRecord({
            id: 'sub_tool_turn',
            status: 'running',
            output: '',
            pendingPermission: makePerm('perm_tool_turn'),
          }),
        );
        await harness.askedPromise;
        // Server finishes externally (e.g. Web UI approved or timeout cancelled) without client reply
        const doneRec = makeRecord({
          id: 'sub_tool_turn',
          status: 'completed',
          output: 'externally approved',
          pendingPermission: null,
        });
        opts?.onUpdate?.(doneRec);
        return doneRec;
      },
      async cancelSubagent() {
        return null;
      },
      async respondPermission(runId, requestId, decision) {
        respondCalls.push({ runId, requestId, decision });
        return null;
      },
    };

    const ctx = makeStubCtx({
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      approval: harness.approval,
      workingDirectory: { get: () => '/tmp' },
    });
    registerBridgeTools(ctx, {
      client: fakeClient,
      configuredAgents: ['codex'],
      providerPrefix: 'acp-bridge-',
      defaultReadonly: false,
      defaultTimeoutMs: 30_000,
    });
    const delegate = ctx.registeredTools.get('acp_bridge_delegate');
    assert.ok(delegate);

    const out = await delegate.execute(
      { provider: 'codex', task: 'write file', readonly: false },
      {
        signal: new AbortController().signal,
        callId: 'call_turn_1',
        agent: { session: { id: 's_tool_turn', header: { cwd: '/tmp' } } },
      },
    );
    harness.closeTurn();

    assert.equal(out.status, 'completed');
    assert.equal(harness.activePrompts, 0, 'Zero orphan approval prompts may remain after execute() returns');
    assert.deepEqual(harness.auditLog, [
      { type: 'approval/asked', toolName: 'codex:edit_file', turnOpen: true },
      { type: 'approval/decided', outcome: 'cancelled', turnOpen: true },
    ]);
    assert.deepEqual(respondCalls, []);
  }

  // === Case B: AcpBridgeLlmAdapter.stream (llm.ts) — remote finishes externally ===
  {
    const harness = createTurnTrackedApprovalHarness();
    const respondCalls = [];
    const fakeClient = {
      baseUrl: 'http://127.0.0.1:12345',
      async spawnSubagent() {
        return makeRecord({ id: 'sub_llm_turn', status: 'running', output: '', readonly: false });
      },
      async waitSubagent(_id, opts) {
        opts?.onUpdate?.(
          makeRecord({
            id: 'sub_llm_turn',
            status: 'running',
            output: '',
            pendingPermission: makePerm('perm_llm_turn'),
          }),
        );
        await harness.askedPromise;
        return makeRecord({
          id: 'sub_llm_turn',
          status: 'completed',
          output: 'llm done',
          pendingPermission: null,
        });
      },
      async cancelSubagent() {
        return null;
      },
      async respondPermission(runId, requestId, decision) {
        respondCalls.push({ runId, requestId, decision });
        return null;
      },
    };

    const hostAgent = { session: { id: 's_llm_turn', header: { cwd: '/tmp' } } };
    const ctx = makeStubCtx({
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      approval: harness.approval,
      agents: { get: () => hostAgent },
      workingDirectory: { get: () => '/tmp' },
    });
    const adapter = new AcpBridgeLlmAdapter(ctx, {
      providerPrefix: 'acp-bridge',
      providerDisplayPrefix: 'Bridge',
      client: fakeClient,
      configuredAgents: ['codex'],
      permission: 'allow',
      timeoutMs: 30_000,
    });

    let decidedBeforeFinish = false;
    for await (const chunk of adapter.stream({
      provider: 'acp-bridge-codex',
      model: 'default',
      sessionId: 's_llm_turn',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'edit code' }] }],
    })) {
      if (chunk.type === 'finish') {
        decidedBeforeFinish = harness.auditLog.some((e) => e.type === 'approval/decided');
      }
    }
    harness.closeTurn();

    assert.equal(decidedBeforeFinish, true, 'approval/decided must commit BEFORE finish chunk is emitted');
    assert.equal(harness.activePrompts, 0, 'Zero orphan approval prompts may remain after stream() ends');
    assert.deepEqual(harness.auditLog, [
      { type: 'approval/asked', toolName: 'codex:edit_file', turnOpen: true },
      { type: 'approval/decided', outcome: 'cancelled', turnOpen: true },
    ]);
    assert.deepEqual(respondCalls, []);
  }

  // === Case C: AcpBridgeLlmAdapter.stream (llm.ts) — consumer breaks early while approval is pending ===
  {
    const harness = createTurnTrackedApprovalHarness();
    const respondCalls = [];
    const cancelledIds = [];
    const fakeClient = {
      baseUrl: 'http://127.0.0.1:12345',
      async spawnSubagent() {
        return makeRecord({ id: 'sub_llm_break', status: 'running', output: 'partial', readonly: false });
      },
      async waitSubagent(_id, opts) {
        opts?.onUpdate?.(
          makeRecord({
            id: 'sub_llm_break',
            status: 'running',
            output: 'partial',
            pendingPermission: makePerm('perm_llm_break'),
          }),
        );
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted on break')), { once: true });
        });
      },
      async cancelSubagent(runId) {
        cancelledIds.push(runId);
        return null;
      },
      async respondPermission(runId, requestId, decision) {
        respondCalls.push({ runId, requestId, decision });
        return null;
      },
    };

    const hostAgent = { session: { id: 's_llm_break', header: { cwd: '/tmp' } } };
    const ctx = makeStubCtx({
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      approval: harness.approval,
      agents: { get: () => hostAgent },
      workingDirectory: { get: () => '/tmp' },
    });
    const adapter = new AcpBridgeLlmAdapter(ctx, {
      providerPrefix: 'acp-bridge',
      providerDisplayPrefix: 'Bridge',
      client: fakeClient,
      configuredAgents: ['codex'],
      permission: 'allow',
      timeoutMs: 30_000,
    });

    for await (const chunk of adapter.stream({
      provider: 'acp-bridge-codex',
      model: 'default',
      sessionId: 's_llm_break',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'edit and stream' }] }],
    })) {
      if (chunk.type === 'text-delta') {
        await harness.askedPromise;
        break;
      }
    }
    harness.closeTurn();

    assert.deepEqual(cancelledIds, ['sub_llm_break']);
    assert.equal(harness.activePrompts, 0, 'Zero orphan approval prompts may remain after early break');
    assert.deepEqual(harness.auditLog, [
      { type: 'approval/asked', toolName: 'codex:edit_file', turnOpen: true },
      { type: 'approval/decided', outcome: 'cancelled', turnOpen: true },
    ]);
    assert.deepEqual(respondCalls, []);
  }

  // === Case D: acp_bridge_delegate (tools.ts) — caller exec.signal aborts while approval is pending ===
  {
    const harness = createTurnTrackedApprovalHarness();
    const respondCalls = [];
    const cancelledIds = [];
    const execAbort = new AbortController();
    const fakeClient = {
      baseUrl: 'http://127.0.0.1:12345',
      async spawnSubagent() {
        return makeRecord({ id: 'sub_tool_abort', status: 'running', output: '', readonly: false });
      },
      async waitSubagent(_id, opts) {
        opts?.onUpdate?.(
          makeRecord({
            id: 'sub_tool_abort',
            status: 'running',
            output: '',
            pendingPermission: makePerm('perm_tool_abort'),
          }),
        );
        await harness.askedPromise;
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('exec aborted')), { once: true });
          execAbort.abort();
        });
      },
      async cancelSubagent(runId) {
        cancelledIds.push(runId);
        return null;
      },
      async respondPermission(runId, requestId, decision) {
        respondCalls.push({ runId, requestId, decision });
        return null;
      },
    };

    const ctx = makeStubCtx({
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      approval: harness.approval,
      workingDirectory: { get: () => '/tmp' },
    });
    registerBridgeTools(ctx, {
      client: fakeClient,
      configuredAgents: ['codex'],
      providerPrefix: 'acp-bridge-',
      defaultReadonly: false,
      defaultTimeoutMs: 30_000,
    });
    const delegate = ctx.registeredTools.get('acp_bridge_delegate');
    assert.ok(delegate);

    await assert.rejects(
      () =>
        delegate.execute(
          { provider: 'codex', task: 'write file aborted', readonly: false },
          {
            signal: execAbort.signal,
            callId: 'call_turn_abort',
            agent: { session: { id: 's_tool_abort', header: { cwd: '/tmp' } } },
          },
        ),
      /exec aborted/,
    );
    harness.closeTurn();

    assert.deepEqual(cancelledIds, ['sub_tool_abort']);
    assert.equal(harness.activePrompts, 0, 'Zero orphan approval prompts may remain after aborted execute() rejects');
    assert.deepEqual(harness.auditLog, [
      { type: 'approval/asked', toolName: 'codex:edit_file', turnOpen: true },
      { type: 'approval/decided', outcome: 'cancelled', turnOpen: true },
    ]);
    assert.deepEqual(respondCalls, []);
  }
});

test('R7 F-14: resolveHostExecutionPolicy enforces purpose="utility" hard ceiling, session overrideOf(session), and danger-full-access authorization matrix', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r7-f14-policy-'));
  const wsDir = path.join(tmpRoot, 'ws');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  try {
    const makePolicyCtx = ({
      sandboxMode = 'workspace-write',
      globalPolicy = 'ask',
      overridePolicy = undefined,
      hasApproval = true,
      sessionId = 'sess_f14',
    } = {}) => {
      const seenOverrideSessions = [];
      const session = { id: sessionId, header: { cwd: wsDir } };
      const agent = { id: sessionId, session };
      const approvalService = hasApproval
        ? {
            config: { policy: globalPolicy },
            overrideOf(s) {
              seenOverrideSessions.push(s);
              return overridePolicy;
            },
            async request() {
              return { decision: 'allowed-once' };
            },
          }
        : undefined;
      const ctx = {
        get(name) {
          if (name === 'sandboxPolicy') {
            return {
              defaultMode: sandboxMode,
              resolve() {
                return { mode: sandboxMode };
              },
            };
          }
          if (name === 'approval') return approvalService;
          if (name === 'agents') return { get: (id) => (id === sessionId ? agent : undefined) };
          if (name === 'sessions') return { get: (id) => (id === sessionId ? session : undefined) };
          if (name === 'tools') return { register: () => () => {} };
          return undefined;
        },
      };
      return { ctx, agent, session, seenOverrideSessions };
    };

    // === 1. purpose: 'utility' hard ceiling -> ALWAYS read-only / readonly-reject even under danger-full-access ===
    {
      const { ctx, agent, session } = makePolicyCtx({
        sandboxMode: 'danger-full-access',
        globalPolicy: 'ask',
      });
      const utilPolicy = resolveHostExecutionPolicy(ctx, {
        agent,
        session,
        pluginPermission: 'allow',
        purpose: 'utility',
      });
      assert.equal(utilPolicy.permissionMode, 'read-only');
      assert.equal(utilPolicy.approvalMode, 'readonly-reject');
      assert.equal(utilPolicy.readonly, true);

      // End-to-end through AcpBridgeLlmAdapter.stream({ purpose: 'utility' }) under danger-full-access
      const spawnedInputs = [];
      const fakeClient = {
        async spawnSubagent(input) {
          spawnedInputs.push(input);
          return makeRecord({ id: 'sub_util_1', status: 'completed', output: 'Title' });
        },
        async waitSubagent() {
          return makeRecord({ id: 'sub_util_1', status: 'completed', output: 'Title' });
        },
        async cancelSubagent() {},
      };
      const adapter = new AcpBridgeLlmAdapter(ctx, {
        providerPrefix: 'acp-bridge',
        providerDisplayPrefix: 'Bridge',
        client: fakeClient,
        configuredAgents: ['codex'],
        permission: 'allow',
        timeoutMs: 5000,
      });
      const parts = [];
      for await (const chunk of adapter.stream({
        provider: 'acp-bridge-codex',
        model: 'gpt-5',
        sessionId: 'sess_f14',
        purpose: 'utility',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize title' }] }],
      })) {
        parts.push(chunk);
      }
      assert.equal(spawnedInputs.length, 1);
      assert.equal(spawnedInputs[0].readonly, true);
      assert.equal(spawnedInputs[0].permissionMode, 'read-only');
      assert.equal(spawnedInputs[0].approvalMode, 'readonly-reject');
    }

    // === 2. Session-level overrideOf(session) overriding global approvalService.config.policy ===
    {
      // 2a. Global 'ask' overridden to session 'never' -> FAIL-CLOSED to read-only / readonly-reject
      const { ctx, agent, session, seenOverrideSessions } = makePolicyCtx({
        sandboxMode: 'workspace-write',
        globalPolicy: 'ask',
        overridePolicy: 'never',
      });
      const policyNever = resolveHostExecutionPolicy(ctx, {
        agent,
        session,
        pluginPermission: 'allow',
      });
      assert.equal(seenOverrideSessions.length, 1);
      assert.equal(seenOverrideSessions[0], session);
      assert.equal(policyNever.approvalPolicy, 'never');
      assert.equal(policyNever.permissionMode, 'read-only');
      assert.equal(policyNever.approvalMode, 'readonly-reject');
      assert.equal(policyNever.readonly, true);

      // 2b. Global 'never' overridden to session 'ask' (with approval service + agent) -> unlocks workspace-write / interactive
      const { ctx: ctxAsk, agent: agentAsk, session: sessAsk, seenOverrideSessions: seenAsk } = makePolicyCtx({
        sandboxMode: 'workspace-write',
        globalPolicy: 'never',
        overridePolicy: 'ask',
      });
      const policyAsk = resolveHostExecutionPolicy(ctxAsk, {
        agent: agentAsk,
        session: sessAsk,
        pluginPermission: 'allow',
        supportsInteractive: true,
      });
      assert.equal(seenAsk.length, 1);
      assert.equal(seenAsk[0], sessAsk);
      assert.equal(policyAsk.approvalPolicy, 'ask');
      assert.equal(policyAsk.permissionMode, 'workspace-write');
      assert.equal(policyAsk.approvalMode, 'interactive');
      assert.equal(policyAsk.readonly, false);
    }

    // === 3. danger-full-access authorization matrix ===
    {
      const { ctx, agent, session } = makePolicyCtx({
        sandboxMode: 'danger-full-access',
        globalPolicy: 'ask',
      });

      // 3a. danger-full-access + pluginPermission: 'allow' -> auto-allow, readonly=false
      const allowed = resolveHostExecutionPolicy(ctx, {
        agent,
        session,
        pluginPermission: 'allow',
      });
      assert.equal(allowed.permissionMode, 'danger-full-access');
      assert.equal(allowed.approvalMode, 'auto-allow');
      assert.equal(allowed.readonly, false);

      // 3b. danger-full-access + pluginPermission: 'reject' -> STILL hard-blocked to read-only / readonly-reject
      const hardBlocked = resolveHostExecutionPolicy(ctx, {
        agent,
        session,
        pluginPermission: 'reject',
      });
      assert.equal(hardBlocked.permissionMode, 'read-only');
      assert.equal(hardBlocked.approvalMode, 'readonly-reject');
      assert.equal(hardBlocked.readonly, true);

      // 3c. danger-full-access + requestedReadonly: true -> STILL hard-locked to read-only / readonly-reject
      const explicitRo = resolveHostExecutionPolicy(ctx, {
        agent,
        session,
        pluginPermission: 'allow',
        requestedReadonly: true,
      });
      assert.equal(explicitRo.permissionMode, 'read-only');
      assert.equal(explicitRo.approvalMode, 'readonly-reject');
      assert.equal(explicitRo.readonly, true);

      // 3d. End-to-end via acp_bridge_delegate: danger-full-access permits unconfined args.cwd + auto-allow!
      const registeredTools = new Map();
      const toolCtx = {
        tools: {
          register(tool) {
            registeredTools.set(tool.name, tool);
            return () => registeredTools.delete(tool.name);
          },
        },
        get(name) {
          return ctx.get(name);
        },
      };
      const delegateSpawns = [];
      const fakeClient = {
        async spawnSubagent(input) {
          delegateSpawns.push(input);
          return makeRecord({ id: 'sub_danger_1', cwd: input.cwd, readonly: input.readonly, status: 'completed', output: 'done' });
        },
        async waitSubagent() {
          return makeRecord({ id: 'sub_danger_1', cwd: outsideDir, readonly: false, status: 'completed', output: 'done' });
        },
        async cancelSubagent() {},
      };
      registerBridgeTools(toolCtx, {
        client: fakeClient,
        configuredAgents: ['codex'],
        providerPrefix: 'acp-',
        defaultReadonly: false,
        defaultTimeoutMs: 5000,
      });
      const delegateTool = registeredTools.get('acp_bridge_delegate');
      assert.ok(delegateTool);

      const res = await delegateTool.execute(
        { provider: 'codex', task: 'inspect outside dir', cwd: outsideDir, readonly: false },
        { agent, signal: new AbortController().signal, callId: 'call_danger_1' },
      );
      assert.equal(res.status, 'completed');
      assert.equal(delegateSpawns.length, 1);
      assert.equal(delegateSpawns[0].cwd, outsideDir, 'danger-full-access must allow unconfined args.cwd');
      assert.equal(delegateSpawns[0].permissionMode, 'danger-full-access');
      assert.equal(delegateSpawns[0].approvalMode, 'auto-allow');
      assert.equal(delegateSpawns[0].readonly, false);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R2 F-32: AcpBridgeLlmAdapter interactive approval matrix (allowed-once, cancelled, rejected, throwing service, and duplicate requestId deduplication)', async () => {
  const cases = [
    { label: 'allowed-once -> allow', outcome: 'allowed-once', shouldThrow: false, expectedDecision: 'allow' },
    { label: 'cancelled -> cancel', outcome: 'cancelled', shouldThrow: false, expectedDecision: 'cancel' },
    { label: 'rejected -> reject', outcome: 'rejected', shouldThrow: false, expectedDecision: 'reject' },
    { label: 'approvalService.request throws -> reject', outcome: null, shouldThrow: true, expectedDecision: 'reject' },
  ];

  for (const tc of cases) {
    const spawnReqs = [];
    const permReplies = [];
    const approvalReqs = [];
    let resolveReplied;
    const replied = new Promise((r) => {
      resolveReplied = r;
    });

    const pendingPerm = {
      requestId: `perm_dup_${tc.expectedDecision}`,
      toolCallId: 'tc_edit_99',
      title: 'edit_file',
      kind: 'edit',
      mutating: true,
      rawInput: { path: 'src/app.ts' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      requestedAt: new Date().toISOString(),
    };

    const fakeClient = {
      baseUrl: 'http://127.0.0.1:12345',
      async spawnSubagent(req) {
        spawnReqs.push(req);
        return makeRecord({ id: 'sub_matrix_1', status: 'running', output: '', readonly: req.readonly });
      },
      async waitSubagent(_id, opts) {
        // Emit the EXACT SAME pendingPermission requestId TWICE across back-to-back SSE frames to prove deduplication!
        opts?.onUpdate?.(makeRecord({ id: 'sub_matrix_1', status: 'running', output: '', pendingPermission: pendingPerm }));
        opts?.onUpdate?.(makeRecord({ id: 'sub_matrix_1', status: 'running', output: '', pendingPermission: pendingPerm }));
        await replied;
        return makeRecord({ id: 'sub_matrix_1', status: 'completed', output: `done:${tc.expectedDecision}` });
      },
      async cancelSubagent() {
        return null;
      },
      async respondPermission(runId, requestId, decision) {
        permReplies.push({ runId, requestId, decision });
        resolveReplied();
        return null;
      },
    };

    const hostAgent = { session: { id: 'sess_matrix', header: { cwd: '/tmp' } } };
    const ctx = makeStubCtx({
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      approval: {
        config: { policy: 'ask' },
        overrideOf: () => undefined,
        async request(req) {
          approvalReqs.push(req);
          if (tc.shouldThrow) {
            throw new Error('simulated approval dialog crash');
          }
          return tc.outcome;
        },
      },
      agents: { get: () => hostAgent },
      workingDirectory: { get: () => '/tmp' },
    });

    const adapter = new AcpBridgeLlmAdapter(ctx, {
      providerPrefix: 'acp-bridge',
      providerDisplayPrefix: 'Bridge',
      client: fakeClient,
      configuredAgents: ['codex'],
      permission: 'allow',
      timeoutMs: 30_000,
    });

    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'acp-bridge-codex',
      model: 'default',
      sessionId: 'sess_matrix',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'edit app.ts' }] }],
    })) {
      chunks.push(chunk);
    }

    assert.equal(spawnReqs.length, 1, tc.label);
    assert.equal(spawnReqs[0].readonly, false, tc.label);
    assert.equal(spawnReqs[0].permissionMode, 'workspace-write', tc.label);
    assert.equal(spawnReqs[0].approvalMode, 'interactive', tc.label);

    // Duplicate requestId MUST deduplicate to exactly ONE approvalService.request and ONE respondPermission call!
    assert.equal(approvalReqs.length, 1, `${tc.label}: approvalService.request must be called ONCE for duplicate requestId`);
    assert.equal(approvalReqs[0].agent, hostAgent, tc.label);
    assert.equal(approvalReqs[0].toolName, 'codex:edit_file', tc.label);
    assert.deepEqual(
      permReplies,
      [{ runId: 'sub_matrix_1', requestId: pendingPerm.requestId, decision: tc.expectedDecision }],
      tc.label,
    );
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === `done:${tc.expectedDecision}`), tc.label);
  }
});

test('R3 F-03: isPathInsideDir and acp_bridge_delegate reject POSIX symlink/.. workspace escapes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pol-f03-'));
  const ws = path.join(tmpRoot, 'ws');
  const wsNested = path.join(ws, 'nested');
  const outsideParent = path.join(tmpRoot, 'outside-parent');
  const outsideChild = path.join(outsideParent, 'child');
  fs.mkdirSync(wsNested, { recursive: true });
  fs.mkdirSync(outsideChild, { recursive: true });
  fs.writeFileSync(path.join(outsideParent, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
  fs.writeFileSync(path.join(ws, 'ok.txt'), 'INSIDE_OK', 'utf8');

  fs.symlinkSync(outsideChild, path.join(ws, 'sub'));
  fs.symlinkSync(wsNested, path.join(ws, 'in-link'));

  try {
    // Escaping via symlink/.. (both existing target and missing suffix, relative and uncollapsed absolute)
    assert.equal(isPathInsideDir('sub/../secret.txt', ws), false);
    assert.equal(isPathInsideDir('sub/../not-yet-created.txt', ws), false);
    assert.equal(isPathInsideDir(`${ws}${path.sep}sub${path.sep}..${path.sep}secret.txt`, ws), false);
    assert.equal(isPathInsideDir(`${ws}${path.sep}sub${path.sep}..`, ws), false);

    // Positive control: symlink staying strictly inside workspace resolves inside ws
    assert.equal(isPathInsideDir('in-link/../ok.txt', ws), true);
    assert.equal(isPathInsideDir('nested', ws), true);

    // End-to-end delegate tool rejects raw symlink/.. cwd escape under workspace-write
    const ctx = makeStubCtx({
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      workingDirectory: { get: () => ws },
    });
    registerBridgeTools(ctx, {
      client: {
        baseUrl: 'http://127.0.0.1:12345',
        async spawnSubagent() {
          throw new Error('must not spawn on escaping cwd');
        },
      },
      configuredAgents: ['codex'],
      providerPrefix: 'acp-bridge-',
      defaultReadonly: false,
      defaultTimeoutMs: 30_000,
    });
    const delegate = ctx.registeredTools.get('acp_bridge_delegate');
    assert.ok(delegate);
    await assert.rejects(
      () =>
        delegate.execute(
          { provider: 'codex', task: 'escape via symlink/..', cwd: `${ws}${path.sep}sub${path.sep}..` },
          { signal: new AbortController().signal, agent: { session: { id: 's_f03', header: { cwd: ws } } } },
        ),
      /escapes the current host session workspace/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R4 F-04, F-07, F-23: async Subagent never calls approval.request even on unexpected pendingPermission, and acp_bridge_delegate forwards exec.callId without escalating allowed-once to allow_always or disallow_once', async () => {
  const approvalReqs = [];
  const permReplies = [];
  let permOptionsToOffer = [];
  let resolvePermReply;
  const resetPermLatch = () =>
    new Promise((r) => {
      resolvePermReply = r;
    });

  let activeLatch = resetPermLatch();
  let forceEmitPerm = false;
  const spawnReqs = [];

  const fakeClient = {
    baseUrl: 'http://127.0.0.1:12345',
    async spawnSubagent(req) {
      spawnReqs.push(req);
      return makeRecord({ id: `sub_r4_${spawnReqs.length}`, status: 'running', output: '', readonly: req.readonly });
    },
    async waitSubagent(runId, opts) {
      if (forceEmitPerm) {
        opts?.onUpdate?.(
          makeRecord({
            id: runId,
            status: 'running',
            output: '',
            pendingPermission: {
              requestId: `perm_${runId}`,
              toolCallId: 'tc_r4_edit',
              title: 'edit_file',
              kind: 'edit',
              mutating: true,
              options: permOptionsToOffer,
              requestedAt: new Date().toISOString(),
            },
          }),
        );
        if (resolvePermReply) {
          await activeLatch;
        }
      }
      return makeRecord({ id: runId, status: 'completed', output: 'done' });
    },
    async cancelSubagent() {
      return null;
    },
    async respondPermission(runId, requestId, decision, optionId) {
      permReplies.push({ runId, requestId, decision, optionId });
      resolvePermReply?.();
      return null;
    },
  };

  const ctx = makeStubCtx({
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    approval: {
      config: { policy: 'ask' },
      overrideOf: () => undefined,
      async request(req) {
        approvalReqs.push({ toolName: req.toolName, callId: req.callId });
        return 'allowed-once';
      },
    },
    workingDirectory: { get: () => '/tmp' },
  });

  // 1. Async Subagent under workspace-write+ask MUST fail closed and NEVER call approval.request even if server pushes pendingPermission
  forceEmitPerm = true;
  resolvePermReply = null;
  permOptionsToOffer = [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }];
  const provider = new AcpBridgeSubagentProvider(ctx, {
    providerName: 'acp-bridge-codex',
    targetAgent: 'codex',
    permission: 'allow',
    timeoutMs: 30_000,
    client: fakeClient,
  });
  const subRun = await provider.start({
    cwd: '/tmp',
    prompt: [{ type: 'text', text: 'do async work' }],
    parent: { session: { id: 's_async_turn_closed' } },
    signal: new AbortController().signal,
  });
  await subRun.result;
  assert.equal(spawnReqs[0].readonly, true);
  assert.equal(spawnReqs[0].permissionMode, 'read-only');
  assert.equal(spawnReqs[0].approvalMode, 'readonly-reject');
  assert.deepEqual(approvalReqs, [], 'Async Subagent must NEVER call approval.request() outside an open turn');

  // 2. Synchronous acp_bridge_delegate forwards exec.callId and NEVER selects allow_always or disallow_once on allowed-once
  registerBridgeTools(ctx, {
    client: fakeClient,
    configuredAgents: ['codex'],
    providerPrefix: 'acp-bridge-',
    defaultReadonly: false,
    defaultTimeoutMs: 30_000,
  });
  const delegate = ctx.registeredTools.get('acp_bridge_delegate');
  assert.ok(delegate);

  const optionCases = [
    {
      label: 'allow_always first + allow_once second -> chooses allow_once',
      callId: 'call_f23_1',
      options: [
        { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
        { optionId: 'allow_once', name: 'Once', kind: 'allow_once' },
      ],
      expectedOptionId: 'allow_once',
    },
    {
      label: 'only allow_always offered -> passes undefined (never escalates allowed-once to allow_always)',
      callId: 'call_f23_2',
      options: [{ optionId: 'allow_always', name: 'Always', kind: 'allow_always' }],
      expectedOptionId: undefined,
    },
    {
      label: 'only disallow_once offered -> passes undefined (never picks disallow_once)',
      callId: 'call_f23_3',
      options: [{ optionId: 'disallow_once', name: 'Disallow' }],
      expectedOptionId: undefined,
    },
  ];

  for (const tc of optionCases) {
    permOptionsToOffer = tc.options;
    activeLatch = resetPermLatch();
    await delegate.execute(
      { provider: 'codex', task: tc.label, readonly: false },
      {
        signal: new AbortController().signal,
        callId: tc.callId,
        agent: { session: { id: 's_sync_turn', header: { cwd: '/tmp' } } },
      },
    );
  }

  assert.deepEqual(
    approvalReqs.map((r) => r.callId),
    ['call_f23_1', 'call_f23_2', 'call_f23_3'],
    'acp_bridge_delegate must forward exec.callId to approvalService.request()',
  );
  assert.deepEqual(
    permReplies.map((r) => ({ decision: r.decision, optionId: r.optionId })),
    optionCases.map((tc) => ({ decision: 'allow', optionId: tc.expectedOptionId })),
  );
});

test('R4 F-29: cross-package parity guard between dsh-plugin resolveWorkspaceScopedPath and server/src/config.ts POSIX symlink/.. resolution', async () => {
  const { tsImport } = await import('../../server/node_modules/tsx/dist/esm/api/index.mjs');
  const serverConfig = await tsImport('../../server/src/config.ts', import.meta.url);
  const { resolveToolTargetPath, validateAllowedCwd } = serverConfig;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r4-f29-parity-'));
  const ws = path.join(tmpRoot, 'ws');
  const wsNested = path.join(ws, 'nested');
  const outsideParent = path.join(tmpRoot, 'outside-parent');
  const outsideChild = path.join(outsideParent, 'child');
  fs.mkdirSync(wsNested, { recursive: true });
  fs.mkdirSync(outsideChild, { recursive: true });
  fs.writeFileSync(path.join(outsideParent, 'secret.txt'), 'OUTSIDE\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'ok.txt'), 'INSIDE\n', 'utf8');

  fs.symlinkSync(outsideChild, path.join(ws, 'sub'));
  fs.symlinkSync(wsNested, path.join(ws, 'in-link'));
  fs.symlinkSync(path.join(outsideParent, 'future-outside.txt'), path.join(ws, 'dangling-out'));
  fs.symlinkSync(path.join(wsNested, 'future-inside.txt'), path.join(ws, 'dangling-in'));
  fs.symlinkSync(path.join(ws, 'loop-b'), path.join(ws, 'loop-a'));
  fs.symlinkSync(path.join(ws, 'loop-a'), path.join(ws, 'loop-b'));

  try {
    const realWs = fs.realpathSync(ws);
    const cases = [
      { label: 'relative symlink/.. escape existing', raw: 'sub/../secret.txt', expectAllowed: false },
      { label: 'relative symlink/.. escape missing', raw: 'sub/../missing.txt', expectAllowed: false },
      { label: 'absolute uncollapsed symlink/.. escape', raw: `${ws}${path.sep}sub${path.sep}..${path.sep}secret.txt`, expectAllowed: false },
      { label: 'dangling symlink outside workspace', raw: 'dangling-out', expectAllowed: false },
      { label: 'direct parent traversal escape', raw: '../outside-parent/secret.txt', expectAllowed: false },
      { label: 'symlink loop', raw: 'loop-a', expectAllowed: false },
      { label: '~otheruser tilde path', raw: '~root/secret', expectAllowed: false },
      { label: 'symlink staying inside workspace existing', raw: 'in-link/../ok.txt', expectAllowed: true },
      { label: 'symlink staying inside workspace missing', raw: 'in-link/../brand-new.txt', expectAllowed: true },
      { label: 'dangling symlink inside workspace', raw: 'dangling-in', expectAllowed: true },
      { label: 'normal nested relative path', raw: 'nested/deep/../file.txt', expectAllowed: true },
    ];

    for (const tc of cases) {
      const pluginRes = resolveWorkspaceScopedPath(ws, tc.raw);
      let serverRes = null;
      try {
        const resolved = resolveToolTargetPath(ws, tc.raw);
        serverRes = validateAllowedCwd(resolved, [ws]);
      } catch {
        serverRes = null;
      }

      assert.equal(
        pluginRes,
        serverRes,
        `Parity mismatch on "${tc.label}" (${tc.raw}): dsh-plugin=${JSON.stringify(pluginRes)} vs server=${JSON.stringify(serverRes)}`,
      );
      if (tc.expectAllowed) {
        assert.ok(
          typeof pluginRes === 'string' && pluginRes.startsWith(realWs),
          `Expected "${tc.label}" to resolve inside ${realWs}, got ${JSON.stringify(pluginRes)}`,
        );
      } else {
        assert.equal(pluginRes, null, `Expected "${tc.label}" to be rejected (null), got ${JSON.stringify(pluginRes)}`);
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
