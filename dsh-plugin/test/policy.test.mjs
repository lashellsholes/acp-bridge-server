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

// === Shared compact test fixtures ===

function makeRecord(overrides = {}) {
  const now = new Date().toISOString();
  return {
    id: 'sub_policy_1', role: 'mock', task: 'hello', providerId: 'codex', providerKind: 'stdio',
    cwd: '/tmp', readonly: true, status: 'completed', output: 'done', thought: '', toolCalls: [],
    error: null, createdAt: now, startedAt: now, finishedAt: now, durationMs: 10,
    ...overrides,
  };
}

function makePerm(requestId, overrides = {}) {
  return {
    requestId,
    toolCallId: `tc_${requestId}`,
    title: 'edit_file',
    kind: 'edit',
    mutating: true,
    options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    requestedAt: new Date().toISOString(),
    ...overrides,
  };
}

function createLatch() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function makeApprovalServiceStub({ policy = 'ask', overridePolicy = undefined, onRequest } = {}) {
  const calls = [];
  const seenOverrideSessions = [];
  return {
    calls,
    seenOverrideSessions,
    service: {
      config: { policy },
      overrideOf(session) {
        seenOverrideSessions.push(session);
        return typeof overridePolicy === 'function' ? overridePolicy(session) : overridePolicy;
      },
      async request(req) {
        calls.push(req);
        return onRequest ? await onRequest(req) : 'allowed-once';
      },
    },
  };
}

function makeBridgeClientStub({ idPrefix = 'sub', onSpawn, onWait, onCancel, onRespond } = {}) {
  const spawnReqs = [];
  const cancelledIds = [];
  const permReplies = [];
  let seq = 1;
  const client = {
    baseUrl: 'http://127.0.0.1:12345',
    async spawnSubagent(req) {
      spawnReqs.push(req);
      const id = `${idPrefix}_${seq++}`;
      return onSpawn
        ? await onSpawn(req, id)
        : makeRecord({ id, status: 'running', output: '', readonly: req.readonly, cwd: req.cwd });
    },
    async waitSubagent(runId, opts) {
      return onWait ? await onWait(runId, opts) : makeRecord({ id: runId, status: 'completed', output: 'ok' });
    },
    async cancelSubagent(runId) {
      cancelledIds.push(runId);
      return onCancel ? await onCancel(runId) : null;
    },
    async respondPermission(runId, requestId, decision, optionId) {
      permReplies.push({ runId, requestId, decision, optionId });
      return onRespond ? await onRespond(runId, requestId, decision, optionId) : null;
    },
  };
  return { client, spawnReqs, cancelledIds, permReplies };
}

function makeDshContextStub({ sandboxMode, approval, cwd = '/tmp', sessionId = 's1', includeAgents = true } = {}) {
  const registeredTools = new Map();
  const session = { id: sessionId, header: { cwd } };
  const agent = { id: sessionId, session };
  const services = {
    workingDirectory: { get: () => cwd, defaultDirectory: cwd },
    ...(sandboxMode ? { sandboxPolicy: { defaultMode: sandboxMode, resolve: () => ({ mode: sandboxMode }) } } : {}),
    ...(approval ? { approval } : {}),
    ...(includeAgents
      ? {
          agents: { get: (id) => (id === sessionId ? agent : undefined) },
          sessions: { get: (id) => (id === sessionId ? session : undefined) },
        }
      : {}),
  };
  const ctx = {
    registeredTools,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    tools: {
      register(tool) {
        registeredTools.set(tool.name, tool);
        return () => registeredTools.delete(tool.name);
      },
    },
    get: (key) => services[key],
  };
  const makeAdapter = (client, opts = {}) =>
    new AcpBridgeLlmAdapter(ctx, {
      providerPrefix: 'acp-bridge', providerDisplayPrefix: 'Bridge',
      client, configuredAgents: ['codex'], permission: 'allow', timeoutMs: 30_000, ...opts,
    });
  const registerDelegate = (client, opts = {}) => {
    registerBridgeTools(ctx, {
      client, configuredAgents: ['codex'], providerPrefix: 'acp-bridge-',
      defaultReadonly: false, defaultTimeoutMs: 30_000, ...opts,
    });
    const tool = registeredTools.get('acp_bridge_delegate');
    assert.ok(tool);
    return tool;
  };
  const makeSubagent = (client, opts = {}) =>
    new AcpBridgeSubagentProvider(ctx, {
      providerName: 'acp-bridge-codex', targetAgent: 'codex',
      permission: 'allow', timeoutMs: 30_000, client, ...opts,
    });
  return { ctx, agent, session, makeAdapter, registerDelegate, makeSubagent };
}

const chatReq = (text, extra = {}) => ({
  provider: 'acp-bridge-codex',
  model: 'default',
  messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  ...extra,
});

async function consumeStream(adapter, req) {
  const chunks = [];
  for await (const chunk of adapter.stream(req)) chunks.push(chunk);
  return chunks;
}

function assertReadOnlySpawn(req, msg) {
  assert.equal(req.readonly, true, msg);
  assert.equal(req.permissionMode, 'read-only', msg);
  assert.equal(req.approvalMode, 'readonly-reject', msg);
}

// === Tests ===

test('resolveHostExecutionPolicy full matrix and entrypoint fail-closed enforcement (F-31, R2 F-01, R7 F-14)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-policy-matrix-'));
  const wsDir = path.join(tmpRoot, 'ws');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  try {
    // 1. Unit resolveHostExecutionPolicy matrix: purpose='utility', overrideOf(session), danger-full-access, read-only
    {
      const appAsk = makeApprovalServiceStub({ policy: 'ask' });
      const { ctx, agent, session } = makeDshContextStub({
        sandboxMode: 'danger-full-access', approval: appAsk.service, cwd: wsDir, sessionId: 'sess_mat',
      });

      assertReadOnlySpawn(
        resolveHostExecutionPolicy(ctx, { agent, session, pluginPermission: 'allow', purpose: 'utility' }),
        'purpose=utility hard ceiling',
      );
      const fullAllowed = resolveHostExecutionPolicy(ctx, { agent, session, pluginPermission: 'allow' });
      assert.equal(fullAllowed.permissionMode, 'danger-full-access');
      assert.equal(fullAllowed.approvalMode, 'auto-allow');
      assert.equal(fullAllowed.readonly, false);
      assertReadOnlySpawn(
        resolveHostExecutionPolicy(ctx, { agent, session, pluginPermission: 'reject' }),
        'danger-full-access + pluginPermission=reject',
      );
      assertReadOnlySpawn(
        resolveHostExecutionPolicy(ctx, { agent, session, pluginPermission: 'allow', requestedReadonly: true }),
        'danger-full-access + requestedReadonly=true',
      );

      const roHost = makeDshContextStub({ sandboxMode: 'read-only', approval: appAsk.service, cwd: wsDir });
      assertReadOnlySpawn(
        resolveHostExecutionPolicy(roHost.ctx, { agent: roHost.agent, session: roHost.session, pluginPermission: 'allow' }),
        'host sandbox=read-only',
      );

      // Session overrideOf(session): global 'ask' -> session 'never' fails closed
      const appOverNever = makeApprovalServiceStub({ policy: 'ask', overridePolicy: 'never' });
      const hostNever = makeDshContextStub({
        sandboxMode: 'workspace-write', approval: appOverNever.service, cwd: wsDir, sessionId: 'sess_ov_never',
      });
      const polNever = resolveHostExecutionPolicy(hostNever.ctx, {
        agent: hostNever.agent, session: hostNever.session, pluginPermission: 'allow',
      });
      assert.deepEqual(appOverNever.seenOverrideSessions, [hostNever.session]);
      assert.equal(polNever.approvalPolicy, 'never');
      assertReadOnlySpawn(polNever, 'overrideOf=never');

      // Session overrideOf(session): global 'never' -> session 'ask' + supportsInteractive unlocks interactive
      const appOverAsk = makeApprovalServiceStub({ policy: 'never', overridePolicy: 'ask' });
      const hostAsk = makeDshContextStub({
        sandboxMode: 'workspace-write', approval: appOverAsk.service, cwd: wsDir, sessionId: 'sess_ov_ask',
      });
      const polAsk = resolveHostExecutionPolicy(hostAsk.ctx, {
        agent: hostAsk.agent, session: hostAsk.session, pluginPermission: 'allow', supportsInteractive: true,
      });
      assert.deepEqual(appOverAsk.seenOverrideSessions, [hostAsk.session]);
      assert.equal(polAsk.approvalPolicy, 'ask');
      assert.equal(polAsk.permissionMode, 'workspace-write');
      assert.equal(polAsk.approvalMode, 'interactive');
      assert.equal(polAsk.readonly, false);
    }

    // 2. AcpBridgeLlmAdapter: permission='reject' over workspace-write & danger-full-access, plus purpose='utility'
    for (const hostMode of ['workspace-write', 'danger-full-access']) {
      const bridge = makeBridgeClientStub({ idPrefix: 'sub_ceil' });
      const host = makeDshContextStub({
        sandboxMode: hostMode, approval: makeApprovalServiceStub({ policy: 'ask' }).service, cwd: wsDir, sessionId: 's_ceil',
      });
      const chunks = await consumeStream(
        host.makeAdapter(bridge.client, { permission: 'reject' }),
        chatReq('inspect code', { sessionId: 's_ceil' }),
      );
      assert.equal(bridge.spawnReqs.length, 1);
      assertReadOnlySpawn(bridge.spawnReqs[0], `LLM permission=reject under ${hostMode}`);
      assert.ok(chunks.some((c) => c.type === 'finish' && c.reason.kind === 'stop'));
    }

    {
      const bridge = makeBridgeClientStub({ idPrefix: 'sub_util' });
      const host = makeDshContextStub({
        sandboxMode: 'danger-full-access', approval: makeApprovalServiceStub({ policy: 'ask' }).service, cwd: wsDir, sessionId: 's_util',
      });
      await consumeStream(
        host.makeAdapter(bridge.client, { permission: 'allow' }),
        chatReq('summarize title', { model: 'gpt-5', sessionId: 's_util', purpose: 'utility' }),
      );
      assert.equal(bridge.spawnReqs.length, 1);
      assertReadOnlySpawn(bridge.spawnReqs[0], 'LLM purpose=utility under danger-full-access');
    }

    // 3. AcpBridgeLlmAdapter missing approvalService fails closed AND rejects unexpected pendingPermission (F-31)
    {
      const latch = createLatch();
      const bridge = makeBridgeClientStub({
        idPrefix: 'sub_noapp_llm',
        onWait: async (runId, opts) => {
          opts?.onUpdate?.(makeRecord({ id: runId, status: 'running', output: '', pendingPermission: makePerm('perm_no_svc', { title: 'write_file' }) }));
          await latch.promise;
          return makeRecord({ id: runId, status: 'completed', output: 'rejected cleanly' });
        },
        onRespond: () => { latch.resolve(); return null; },
      });
      const host = makeDshContextStub({ sandboxMode: 'workspace-write', includeAgents: false });
      await consumeStream(host.makeAdapter(bridge.client, { permission: 'allow' }), chatReq('modify file'));
      assert.equal(bridge.spawnReqs.length, 1);
      assertReadOnlySpawn(bridge.spawnReqs[0], 'LLM missing approvalService');
      assert.deepEqual(bridge.permReplies, [
        { runId: 'sub_noapp_llm_1', requestId: 'perm_no_svc', decision: 'reject', optionId: undefined },
      ]);
    }

    // 4. R2 F-01: approvalPolicy='never' under workspace-write fails closed across LLM, Subagent, and Delegate
    {
      const bridge = makeBridgeClientStub({ idPrefix: 'sub_never' });
      const appNever = makeApprovalServiceStub({
        policy: 'never',
        onRequest: () => { throw new Error('must never prompt under approvalPolicy="never"'); },
      });
      const host = makeDshContextStub({
        sandboxMode: 'workspace-write', approval: appNever.service, cwd: wsDir, sessionId: 's_never',
      });

      await consumeStream(host.makeAdapter(bridge.client), chatReq('write file', { sessionId: 's_never' }));
      const subRun = await host.makeSubagent(bridge.client).start({
        cwd: wsDir, prompt: [{ type: 'text', text: 'write file' }], parent: { session: { id: 's_never' } }, signal: new AbortController().signal,
      });
      await subRun.result;
      await host.registerDelegate(bridge.client).execute(
        { provider: 'codex', task: 'write file', readonly: false },
        { signal: new AbortController().signal, agent: host.agent },
      );

      assert.equal(bridge.spawnReqs.length, 3);
      for (const [idx, req] of bridge.spawnReqs.entries()) assertReadOnlySpawn(req, `approvalPolicy="never" entrypoint #${idx}`);
      assert.equal(appNever.calls.length, 0);
    }

    // 5. End-to-end acp_bridge_delegate under danger-full-access permits unconfined args.cwd + auto-allow
    {
      const bridge = makeBridgeClientStub({ idPrefix: 'sub_danger' });
      const host = makeDshContextStub({
        sandboxMode: 'danger-full-access', approval: makeApprovalServiceStub({ policy: 'ask' }).service, cwd: wsDir, sessionId: 's_danger',
      });
      const res = await host.registerDelegate(bridge.client).execute(
        { provider: 'codex', task: 'inspect outside dir', cwd: outsideDir, readonly: false },
        { agent: host.agent, signal: new AbortController().signal, callId: 'call_danger_1' },
      );
      assert.equal(res.status, 'completed');
      assert.equal(bridge.spawnReqs.length, 1);
      assert.equal(bridge.spawnReqs[0].cwd, outsideDir, 'danger-full-access must allow unconfined args.cwd');
      assert.equal(bridge.spawnReqs[0].permissionMode, 'danger-full-access');
      assert.equal(bridge.spawnReqs[0].approvalMode, 'auto-allow');
      assert.equal(bridge.spawnReqs[0].readonly, false);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AcpBridgeSubagentProvider (read-only ceiling, UTF-8 truncation, no approval.request) and acp_bridge_delegate (defaultReadonly, interactive callId/allow_once, missing approval, POSIX symlink confinement)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sub-del-'));
  const ws = path.join(tmpRoot, 'ws');
  const nestedDir = path.join(ws, 'nested');
  const outsideParent = path.join(tmpRoot, 'outside-parent');
  const outsideChild = path.join(outsideParent, 'child');
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.mkdirSync(outsideChild, { recursive: true });
  fs.writeFileSync(path.join(outsideParent, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
  fs.writeFileSync(path.join(ws, 'ok.txt'), 'INSIDE_OK', 'utf8');
  fs.symlinkSync(outsideChild, path.join(ws, 'sub'));
  fs.symlinkSync(nestedDir, path.join(ws, 'in-link'));

  try {
    // 1. AcpBridgeSubagentProvider: host read-only ceiling + 4-offset UTF-8 safe 4096B truncation (F-47)
    {
      let remoteErrorToEmit = '';
      const bridge = makeBridgeClientStub({
        idPrefix: 'sub_utf8',
        onWait: async (runId) => makeRecord({ id: runId, status: 'failed', output: '', error: remoteErrorToEmit }),
      });
      const provider = makeDshContextStub({ sandboxMode: 'read-only', cwd: ws }).makeSubagent(bridge.client);

      for (let pad = 0; pad < 4; pad++) {
        bridge.spawnReqs.length = 0;
        remoteErrorToEmit = `${'x'.repeat(pad)}${'中文测试🚀🔥'.repeat(500)}`;
        const run = await provider.start({
          cwd: ws, prompt: [{ type: 'text', text: 'do work' }], parent: { session: { id: 'parent_sess' } }, signal: new AbortController().signal,
        });
        const res = await run.result;
        assert.equal(bridge.spawnReqs.length, 1);
        assertReadOnlySpawn(bridge.spawnReqs[0], `Subagent host read-only pad=${pad}`);
        assert.equal(res.stopReason, 'error');
        assert.ok(typeof res.diagnostic === 'string' && res.diagnostic.length > 0);
        assert.ok(Buffer.byteLength(res.diagnostic, 'utf8') <= 4096, `pad=${pad}: diagnostic exceeded 4096 UTF-8 bytes`);
        assert.equal(res.diagnostic.includes('\uFFFD'), false, `pad=${pad}: truncateUtf8 produced U+FFFD`);
      }
    }

    // 2. AcpBridgeSubagentProvider: supportsInteractive=false never calls approval.request even on unexpected pendingPermission (R2 F-12 / R4 F-04)
    {
      const approval = makeApprovalServiceStub({ policy: 'ask' });
      const bridge = makeBridgeClientStub({
        idPrefix: 'sub_async',
        onWait: async (runId, opts) => {
          opts?.onUpdate?.(makeRecord({ id: runId, status: 'running', output: '', pendingPermission: makePerm(`perm_${runId}`) }));
          return makeRecord({ id: runId, status: 'completed', output: 'done' });
        },
      });
      const run = await makeDshContextStub({ sandboxMode: 'workspace-write', approval: approval.service, cwd: ws })
        .makeSubagent(bridge.client)
        .start({ cwd: ws, prompt: [{ type: 'text', text: 'do async work' }], parent: { session: { id: 's_async' } }, signal: new AbortController().signal });
      await run.result;
      assertReadOnlySpawn(bridge.spawnReqs[0], 'Async Subagent under workspace-write+ask');
      assert.deepEqual(approval.calls, [], 'Async Subagent must NEVER call approval.request() outside an open turn');

      // Also fail closed when approvalService is absent
      const runNoApp = await makeDshContextStub({ sandboxMode: 'workspace-write', cwd: ws })
        .makeSubagent(bridge.client)
        .start({ cwd: ws, prompt: [{ type: 'text', text: 'inspect' }], parent: { session: { id: 's_noapp' } }, signal: new AbortController().signal });
      await runNoApp.result;
      assertReadOnlySpawn(bridge.spawnReqs[1], 'Async Subagent without approvalService');
    }

    // 3. acp_bridge_delegate: positive control, defaultReadonly=true, host read-only, and missing approvalService (F-33)
    {
      const approval = makeApprovalServiceStub({ policy: 'ask' });
      const bridge = makeBridgeClientStub({ idPrefix: 'sub_del' });

      const hostPos = makeDshContextStub({ sandboxMode: 'workspace-write', approval: approval.service, cwd: ws });
      await hostPos.registerDelegate(bridge.client).execute(
        { provider: 'codex', task: 'positive control', readonly: false, cwd: nestedDir },
        { signal: new AbortController().signal, agent: hostPos.agent },
      );
      assert.equal(bridge.spawnReqs[0].readonly, false);
      assert.equal(bridge.spawnReqs[0].permissionMode, 'workspace-write');
      assert.equal(bridge.spawnReqs[0].approvalMode, 'interactive');

      for (const hostMode of ['workspace-write', 'danger-full-access']) {
        bridge.spawnReqs.length = 0;
        const hostRo = makeDshContextStub({ sandboxMode: hostMode, approval: approval.service, cwd: ws });
        await hostRo.registerDelegate(bridge.client, { defaultReadonly: true }).execute(
          { provider: 'codex', task: `try write (${hostMode})`, readonly: false },
          { signal: new AbortController().signal, agent: hostRo.agent },
        );
        assert.equal(bridge.spawnReqs.length, 1);
        assertReadOnlySpawn(bridge.spawnReqs[0], `defaultReadonly=true under ${hostMode}`);
      }

      bridge.spawnReqs.length = 0;
      const hostStrictRo = makeDshContextStub({ sandboxMode: 'read-only', approval: approval.service, cwd: ws });
      await hostStrictRo.registerDelegate(bridge.client).execute(
        { provider: 'codex', task: 'try write under host ro', readonly: false },
        { signal: new AbortController().signal, agent: hostStrictRo.agent },
      );
      assert.equal(bridge.spawnReqs.length, 1);
      assertReadOnlySpawn(bridge.spawnReqs[0], 'Delegate under host read-only');

      const latch = createLatch();
      const noAppBridge = makeBridgeClientStub({
        idPrefix: 'sub_del_noapp',
        onWait: async (runId, opts) => {
          opts?.onUpdate?.(makeRecord({ id: runId, status: 'running', output: '', pendingPermission: makePerm(`perm_${runId}`) }));
          await latch.promise;
          return makeRecord({ id: runId, status: 'completed', output: 'done' });
        },
        onRespond: () => { latch.resolve(); return null; },
      });
      const hostNoApp = makeDshContextStub({ sandboxMode: 'workspace-write', cwd: ws });
      await hostNoApp.registerDelegate(noAppBridge.client).execute(
        { provider: 'codex', task: 'inspect without approval', readonly: false, cwd: nestedDir },
        { signal: new AbortController().signal, agent: hostNoApp.agent },
      );
      assertReadOnlySpawn(noAppBridge.spawnReqs[0], 'Delegate without approvalService');
      assert.deepEqual(noAppBridge.permReplies, [
        { runId: 'sub_del_noapp_1', requestId: 'perm_sub_del_noapp_1', decision: 'reject', optionId: undefined },
      ]);
    }

    // 4. acp_bridge_delegate: forwards exec.callId and never escalates allowed-once to allow_always or disallow_once (R4 F-07, F-23)
    {
      const approval = makeApprovalServiceStub({ policy: 'ask' });
      let offeredOptions = [];
      let replyLatch = createLatch();
      const bridge = makeBridgeClientStub({
        idPrefix: 'sub_opt',
        onWait: async (runId, opts) => {
          opts?.onUpdate?.(makeRecord({ id: runId, status: 'running', output: '', pendingPermission: makePerm(`perm_${runId}`, { options: offeredOptions }) }));
          await replyLatch.promise;
          return makeRecord({ id: runId, status: 'completed', output: 'done' });
        },
        onRespond: () => { replyLatch.resolve(); return null; },
      });
      const host = makeDshContextStub({ sandboxMode: 'workspace-write', approval: approval.service, cwd: ws });
      const delegate = host.registerDelegate(bridge.client);

      const optionCases = [
        {
          callId: 'call_f23_1',
          options: [{ optionId: 'allow_always', name: 'Always', kind: 'allow_always' }, { optionId: 'allow_once', name: 'Once', kind: 'allow_once' }],
          expectedOptionId: 'allow_once',
        },
        { callId: 'call_f23_2', options: [{ optionId: 'allow_always', name: 'Always', kind: 'allow_always' }], expectedOptionId: undefined },
        { callId: 'call_f23_3', options: [{ optionId: 'disallow_once', name: 'Disallow' }], expectedOptionId: undefined },
      ];

      for (const tc of optionCases) {
        offeredOptions = tc.options;
        replyLatch = createLatch();
        await delegate.execute(
          { provider: 'codex', task: tc.callId, readonly: false, cwd: nestedDir },
          { signal: new AbortController().signal, callId: tc.callId, agent: host.agent },
        );
      }

      assert.deepEqual(
        approval.calls.map((r) => ({ toolName: r.toolName, callId: r.callId })),
        optionCases.map((tc) => ({ toolName: 'codex:edit_file', callId: tc.callId })),
      );
      assert.deepEqual(
        bridge.permReplies.map((r) => ({ decision: r.decision, optionId: r.optionId })),
        optionCases.map((tc) => ({ decision: 'allow', optionId: tc.expectedOptionId })),
      );
    }

    // 5. POSIX symlink/.. workspace confinement (R2 F-12, R3 F-03)
    {
      assert.equal(isPathInsideDir('sub/../secret.txt', ws), false);
      assert.equal(isPathInsideDir('sub/../not-yet-created.txt', ws), false);
      assert.equal(isPathInsideDir(`${ws}${path.sep}sub${path.sep}..${path.sep}secret.txt`, ws), false);
      assert.equal(isPathInsideDir(`${ws}${path.sep}sub${path.sep}..`, ws), false);
      assert.equal(isPathInsideDir('in-link/../ok.txt', ws), true);
      assert.equal(isPathInsideDir('nested', ws), true);

      const guardBridge = makeBridgeClientStub({ onSpawn: () => { throw new Error('must not spawn on escaping cwd'); } });
      const host = makeDshContextStub({ sandboxMode: 'workspace-write', cwd: ws });
      const delegate = host.registerDelegate(guardBridge.client);
      for (const badCwd of [outsideParent, path.join(ws, '..', 'outside-parent'), path.join(ws, 'sub'), `${ws}${path.sep}sub${path.sep}..`]) {
        await assert.rejects(
          () => delegate.execute({ provider: 'codex', task: 'escape', cwd: badCwd }, { signal: new AbortController().signal, agent: host.agent }),
          /escapes the current host session workspace/,
        );
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R8 F-02: createBridgePermissionHandler aborts on cleared/superseded/terminal updates, drains dispose(), and delegate/LLM commit approval/decided while turnOpen === true', async () => {
  const createUnitHarness = (remoteRunId, onRequest, { withSignal = true } = {}) => {
    const approval = makeApprovalServiceStub({ onRequest });
    const bridge = makeBridgeClientStub();
    const { ctx } = makeDshContextStub({ approval: approval.service });
    const handler = createBridgePermissionHandler({
      ctx, client: bridge.client, cliId: 'codex', remoteRunId,
      agent: { session: { id: `s_${remoteRunId}` } }, permissionMode: 'workspace-write',
      ...(withSignal ? { signal: new AbortController().signal } : {}),
    });
    return { approval, bridge, handler };
  };

  // 1a. Cleared pendingPermission synchronously aborts signal and ignores racy 'allowed-once' settlement
  {
    let releaseRacyAllow;
    const { approval, bridge, handler } = createUnitHarness(
      'sub_r8_clear',
      () => new Promise((resolve) => { releaseRacyAllow = () => resolve('allowed-once'); }),
    );
    assert.equal(typeof handler.dispose, 'function');

    handler(makeRecord({ id: 'sub_r8_clear', status: 'running', pendingPermission: makePerm('perm_1', { title: 'write_file' }) }));
    assert.equal(approval.calls.length, 1);
    assert.equal(approval.calls[0].signal.aborted, false);

    handler(makeRecord({ id: 'sub_r8_clear', status: 'running', pendingPermission: null }));
    assert.equal(approval.calls[0].signal.aborted, true, 'Clearing pendingPermission must synchronously abort approval');

    releaseRacyAllow();
    await handler.dispose();
    assert.deepEqual(bridge.permReplies, [], 'Cleared approval must NEVER send accidental allow/respondPermission');
  }

  // 1b. Superseded requestId and terminal status abort immediately; terminal records never open new prompts
  {
    const { approval, bridge, handler } = createUnitHarness('sub_r8_term', (req) =>
      new Promise((resolve) => {
        if (req.signal?.aborted) return resolve('cancelled');
        req.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true });
      }),
    );

    handler(makeRecord({ id: 'sub_r8_term', status: 'running', pendingPermission: makePerm('perm_old') }));
    assert.equal(approval.calls[0].signal.aborted, false);

    handler(makeRecord({ id: 'sub_r8_term', status: 'running', pendingPermission: makePerm('perm_new') }));
    assert.equal(approval.calls.length, 2);
    assert.equal(approval.calls[0].signal.aborted, true, 'Superseded approval must abort immediately');
    assert.equal(approval.calls[1].signal.aborted, false);

    handler(makeRecord({ id: 'sub_r8_term', status: 'completed', pendingPermission: makePerm('perm_new') }));
    assert.equal(approval.calls[1].signal.aborted, true, 'Terminal status must abort active approval');

    handler(makeRecord({ id: 'sub_r8_term', status: 'failed', pendingPermission: makePerm('perm_on_terminal') }));
    assert.equal(approval.calls.length, 2, 'Terminal record must never start a new approval request');

    await handler.dispose();
    assert.deepEqual(bridge.permReplies, []);
  }

  // 1c. dispose() (without params.signal -> pure localAbort path) awaits in-flight settlement & is idempotent
  {
    let signalAbortedObserved = false;
    let finishSettlement;
    const { approval, bridge, handler } = createUnitHarness(
      'sub_r8_dispose',
      (req) =>
        new Promise((resolve) => {
          req.signal?.addEventListener('abort', () => { signalAbortedObserved = true; }, { once: true });
          finishSettlement = () => resolve('cancelled');
        }),
      { withSignal: false },
    );

    handler(makePerm('perm_dispose_1'));
    assert.equal(signalAbortedObserved, false);

    let disposeResolved = false;
    const disposePromise = handler.dispose().then(() => { disposeResolved = true; });
    assert.equal(signalAbortedObserved, true);
    assert.equal(approval.calls[0].signal.aborted, true);

    await Promise.resolve();
    await Promise.resolve();
    assert.equal(disposeResolved, false, 'dispose() must await in-flight approval settlement');

    handler(makePerm('perm_after_dispose'));
    assert.equal(approval.calls.length, 1);

    finishSettlement();
    await disposePromise;
    assert.equal(disposeResolved, true);
    await handler.dispose();
    assert.deepEqual(bridge.permReplies, []);
  }

  // Part 2: End-to-end delegate & LLM await dispose() so approval/decided commits while turnOpen === true
  const createTurnTrackedApprovalHarness = () => {
    let turnOpen = true;
    let activePrompts = 0;
    const auditLog = [];
    const asked = createLatch();
    const approval = {
      config: { policy: 'ask' },
      overrideOf: () => undefined,
      async request(req) {
        assert.equal(turnOpen, true, 'approval.request() called with turnOpen === false');
        activePrompts += 1;
        auditLog.push({ type: 'approval/asked', toolName: req.toolName, turnOpen });
        asked.resolve();
        // Take one event-loop turn before committing approval/decided so any missing await dispose() fails deterministically
        const outcome = await new Promise((resolve) => {
          if (req.signal?.aborted) return setImmediate(() => resolve('cancelled'));
          req.signal?.addEventListener('abort', () => setImmediate(() => resolve('cancelled')), { once: true });
        });
        activePrompts -= 1;
        auditLog.push({ type: 'approval/decided', outcome, turnOpen });
        return outcome;
      },
    };
    const assertCleanTurnCommit = (bridge) => {
      turnOpen = false;
      assert.equal(activePrompts, 0, 'Zero orphan approval prompts may remain after turn ends');
      assert.deepEqual(auditLog, [
        { type: 'approval/asked', toolName: 'codex:edit_file', turnOpen: true },
        { type: 'approval/decided', outcome: 'cancelled', turnOpen: true },
      ]);
      assert.deepEqual(bridge.permReplies, []);
    };
    return { approval, auditLog, askedPromise: asked.promise, assertCleanTurnCommit };
  };

  // Case A: acp_bridge_delegate — remote completes externally
  {
    const h = createTurnTrackedApprovalHarness();
    const bridge = makeBridgeClientStub({
      idPrefix: 'sub_tool_turn',
      onWait: async (runId, opts) => {
        opts?.onUpdate?.(makeRecord({ id: runId, status: 'running', output: '', pendingPermission: makePerm('perm_tool_turn') }));
        await h.askedPromise;
        const doneRec = makeRecord({ id: runId, status: 'completed', output: 'externally approved', pendingPermission: null });
        opts?.onUpdate?.(doneRec);
        return doneRec;
      },
    });
    const host = makeDshContextStub({ sandboxMode: 'workspace-write', approval: h.approval, sessionId: 's_tool_turn' });
    const out = await host.registerDelegate(bridge.client).execute(
      { provider: 'codex', task: 'write file', readonly: false },
      { signal: new AbortController().signal, callId: 'call_turn_1', agent: host.agent },
    );
    assert.equal(out.status, 'completed');
    h.assertCleanTurnCommit(bridge);
  }

  // Case B: AcpBridgeLlmAdapter.stream — remote completes externally (decided BEFORE finish chunk)
  {
    const h = createTurnTrackedApprovalHarness();
    const bridge = makeBridgeClientStub({
      idPrefix: 'sub_llm_turn',
      onWait: async (runId, opts) => {
        opts?.onUpdate?.(makeRecord({ id: runId, status: 'running', output: '', pendingPermission: makePerm('perm_llm_turn') }));
        await h.askedPromise;
        return makeRecord({ id: runId, status: 'completed', output: 'llm done', pendingPermission: null });
      },
    });
    const host = makeDshContextStub({ sandboxMode: 'workspace-write', approval: h.approval, sessionId: 's_llm_turn' });
    let decidedBeforeFinish = false;
    for await (const chunk of host.makeAdapter(bridge.client).stream(chatReq('edit code', { sessionId: 's_llm_turn' }))) {
      if (chunk.type === 'finish') decidedBeforeFinish = h.auditLog.some((e) => e.type === 'approval/decided');
    }
    assert.equal(decidedBeforeFinish, true, 'approval/decided must commit BEFORE finish chunk is emitted');
    h.assertCleanTurnCommit(bridge);
  }

  // Case C: AcpBridgeLlmAdapter.stream — consumer breaks early while approval is pending
  {
    const h = createTurnTrackedApprovalHarness();
    const bridge = makeBridgeClientStub({
      idPrefix: 'sub_llm_break',
      onSpawn: (_req, id) => makeRecord({ id, status: 'running', output: 'partial', readonly: false }),
      onWait: async (runId, opts) => {
        opts?.onUpdate?.(makeRecord({ id: runId, status: 'running', output: 'partial', pendingPermission: makePerm('perm_llm_break') }));
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted on break')), { once: true });
        });
      },
    });
    const host = makeDshContextStub({ sandboxMode: 'workspace-write', approval: h.approval, sessionId: 's_llm_break' });
    for await (const chunk of host.makeAdapter(bridge.client).stream(chatReq('edit and stream', { sessionId: 's_llm_break' }))) {
      if (chunk.type === 'text-delta') {
        await h.askedPromise;
        break;
      }
    }
    assert.deepEqual(bridge.cancelledIds, ['sub_llm_break_1']);
    h.assertCleanTurnCommit(bridge);
  }

  // Case D: acp_bridge_delegate — caller exec.signal aborts while approval is pending
  {
    const h = createTurnTrackedApprovalHarness();
    const execAbort = new AbortController();
    const bridge = makeBridgeClientStub({
      idPrefix: 'sub_tool_abort',
      onWait: async (runId, opts) => {
        opts?.onUpdate?.(makeRecord({ id: runId, status: 'running', output: '', pendingPermission: makePerm('perm_tool_abort') }));
        await h.askedPromise;
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('exec aborted')), { once: true });
          execAbort.abort();
        });
      },
    });
    const host = makeDshContextStub({ sandboxMode: 'workspace-write', approval: h.approval, sessionId: 's_tool_abort' });
    await assert.rejects(
      () =>
        host.registerDelegate(bridge.client).execute(
          { provider: 'codex', task: 'write file aborted', readonly: false },
          { signal: execAbort.signal, callId: 'call_turn_abort', agent: host.agent },
        ),
      /exec aborted/,
    );
    assert.deepEqual(bridge.cancelledIds, ['sub_tool_abort_1']);
    h.assertCleanTurnCommit(bridge);
  }
});

test('AcpBridgeLlmAdapter cancels remote subagent on early iterator break without AbortSignal (F-32)', async () => {
  const cancelLatch = createLatch();
  const bridge = makeBridgeClientStub({
    idPrefix: 'sub_early_break',
    onSpawn: (_req, id) => makeRecord({ id, status: 'running', output: 'first chunk' }),
    onWait: (_id, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted by early break')), { once: true });
      }),
    onCancel: (runId) => { cancelLatch.resolve(runId); return null; },
  });
  const adapter = makeDshContextStub({ includeAgents: false }).makeAdapter(bridge.client, { permission: 'reject' });

  let sawTextDelta = false;
  for await (const chunk of adapter.stream(chatReq('stream long answer'))) {
    if (chunk.type === 'text-delta') {
      sawTextDelta = true;
      break; // Consumer breaks early WITHOUT aborting options.signal
    }
  }
  assert.equal(sawTextDelta, true);
  await cancelLatch.promise;
  assert.deepEqual(bridge.cancelledIds, ['sub_early_break_1']);
});

test('AcpBridgeLlmAdapter preserves multi-turn thought and tool logs after first text chunk (F-47)', async () => {
  const bridge = makeBridgeClientStub({
    idPrefix: 'sub_multiturn',
    onSpawn: (_req, id) => makeRecord({ id, status: 'queued', output: '', thought: '', toolCalls: [] }),
    onWait: async (id, opts) => {
      opts?.onUpdate?.(makeRecord({ id, status: 'running', thought: 'Step 1 thinking', output: '', toolCalls: [] }));
      opts?.onUpdate?.(makeRecord({ id, status: 'running', thought: 'Step 1 thinking', output: 'Initial answer.', toolCalls: [] }));
      // Turn 2: new reasoning AND tool call AFTER first text chunk
      opts?.onUpdate?.(makeRecord({
        id, status: 'running', thought: 'Step 1 thinking\nStep 2 verifying',
        output: 'Initial answer.', toolCalls: [{ name: 'read_file', status: 'running' }],
      }));
      return makeRecord({
        id, status: 'completed', thought: 'Step 1 thinking\nStep 2 verifying',
        output: 'Initial answer.\nFinal verified answer.', toolCalls: [{ name: 'read_file', status: 'completed' }],
      });
    },
  });
  const chunks = await consumeStream(
    makeDshContextStub({ includeAgents: false }).makeAdapter(bridge.client, { permission: 'reject' }),
    chatReq('check repo'),
  );

  const reasoningDeltas = chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('');
  const textDeltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
  const blockStarts = chunks.filter((c) => c.type === 'block-start').map((c) => c.blockType);

  assert.ok(reasoningDeltas.includes('Step 1 thinking'));
  assert.ok(reasoningDeltas.includes('Step 2 verifying'), 'Post-text thought must NOT be dropped');
  assert.ok(reasoningDeltas.includes('[工具调用] read_file'), 'Post-text tool call must NOT be dropped');
  assert.equal(textDeltas, 'Initial answer.\nFinal verified answer.');
  assert.deepEqual(blockStarts, ['reasoning', 'text', 'reasoning', 'text']);
});

test('R2 F-32: AcpBridgeLlmAdapter interactive approval matrix (allowed-once, cancelled, rejected, throwing service, and duplicate requestId deduplication)', async () => {
  const cases = [
    { label: 'allowed-once -> allow', outcome: 'allowed-once', shouldThrow: false, expectedDecision: 'allow' },
    { label: 'cancelled -> cancel', outcome: 'cancelled', shouldThrow: false, expectedDecision: 'cancel' },
    { label: 'rejected -> reject', outcome: 'rejected', shouldThrow: false, expectedDecision: 'reject' },
    { label: 'approvalService.request throws -> reject', outcome: null, shouldThrow: true, expectedDecision: 'reject' },
  ];

  for (const tc of cases) {
    const replied = createLatch();
    const pendingPerm = makePerm(`perm_dup_${tc.expectedDecision}`, { toolCallId: 'tc_edit_99', rawInput: { path: 'src/app.ts' } });
    const bridge = makeBridgeClientStub({
      idPrefix: 'sub_matrix',
      onWait: async (id, opts) => {
        // Emit EXACT SAME requestId TWICE across back-to-back SSE frames to prove deduplication
        opts?.onUpdate?.(makeRecord({ id, status: 'running', output: '', pendingPermission: pendingPerm }));
        opts?.onUpdate?.(makeRecord({ id, status: 'running', output: '', pendingPermission: pendingPerm }));
        await replied.promise;
        return makeRecord({ id, status: 'completed', output: `done:${tc.expectedDecision}` });
      },
      onRespond: () => { replied.resolve(); return null; },
    });
    const approval = makeApprovalServiceStub({
      policy: 'ask',
      onRequest: () => {
        if (tc.shouldThrow) throw new Error('simulated approval dialog crash');
        return tc.outcome;
      },
    });
    const host = makeDshContextStub({ sandboxMode: 'workspace-write', approval: approval.service, sessionId: 'sess_matrix' });
    const chunks = await consumeStream(
      host.makeAdapter(bridge.client),
      chatReq('edit app.ts', { sessionId: 'sess_matrix' }),
    );

    assert.equal(bridge.spawnReqs.length, 1, tc.label);
    assert.equal(bridge.spawnReqs[0].readonly, false, tc.label);
    assert.equal(bridge.spawnReqs[0].permissionMode, 'workspace-write', tc.label);
    assert.equal(bridge.spawnReqs[0].approvalMode, 'interactive', tc.label);
    assert.equal(approval.calls.length, 1, `${tc.label}: duplicate requestId must deduplicate`);
    assert.equal(approval.calls[0].agent, host.agent, tc.label);
    assert.equal(approval.calls[0].toolName, 'codex:edit_file', tc.label);
    assert.deepEqual(
      bridge.permReplies.map(({ runId, requestId, decision }) => ({ runId, requestId, decision })),
      [{ runId: 'sub_matrix_1', requestId: pendingPerm.requestId, decision: tc.expectedDecision }],
      tc.label,
    );
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === `done:${tc.expectedDecision}`), tc.label);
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
        { role: 'user', content: [{ type: 'text', text: 'INTERNAL_RUNTIME_REMINDER' }], source: { kind: 'runtime-context', form: 'snapshot' } },
        { role: 'user', content: [{ type: 'text', text: 'INTERNAL_WORKDIR_REMINDER' }], source: { kind: 'working-directory' } },
        { role: 'user', content: [{ type: 'text', text: 'INTERNAL_CATALOG_NOISE' }], source: { kind: 'custom-plugin-ctx', form: 'catalog' } },
        { role: 'user', content: [{ type: 'text', text: payload }], ...(tc.source ? { source: tc.source } : {}) },
      ],
    });

    assert.ok(prompt.includes(`Current user request:\n${payload}`), `F-08: must preserve source=${tc.label}`);
    assert.equal(prompt.includes('INTERNAL_RUNTIME_REMINDER'), false, `runtime-context filtered (${tc.label})`);
    assert.equal(prompt.includes('INTERNAL_WORKDIR_REMINDER'), false, `working-directory filtered (${tc.label})`);
    assert.equal(prompt.includes('INTERNAL_CATALOG_NOISE'), false, `catalog noise filtered (${tc.label})`);
  }
});

test('R4 F-29: cross-package parity guard between dsh-plugin resolveWorkspaceScopedPath and server/src/config.ts POSIX symlink/.. resolution', async () => {
  const { tsImport } = await import('../../server/node_modules/tsx/dist/esm/api/index.mjs');
  const { resolveToolTargetPath, validateAllowedCwd } = await tsImport('../../server/src/config.ts', import.meta.url);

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
        serverRes = validateAllowedCwd(resolveToolTargetPath(ws, tc.raw), [ws]);
      } catch {
        serverRes = null;
      }

      assert.equal(
        pluginRes,
        serverRes,
        `Parity mismatch on "${tc.label}" (${tc.raw}): dsh-plugin=${JSON.stringify(pluginRes)} vs server=${JSON.stringify(serverRes)}`,
      );
      if (tc.expectAllowed) {
        assert.ok(typeof pluginRes === 'string' && pluginRes.startsWith(realWs), `Expected "${tc.label}" inside ${realWs}`);
      } else {
        assert.equal(pluginRes, null, `Expected "${tc.label}" rejected (null)`);
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
