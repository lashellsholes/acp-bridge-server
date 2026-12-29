import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import {
  CONFIG_DIR,
  PLUGINS_DIR,
  getAugmentedPath,
  invalidateBinaryCache,
  isAllowedApiKeyEnvName,
  maskProvider,
  resolveBinary,
  resolveToolTargetPath,
  safeOutboundFetch,
  sanitizeChildEnv,
  validateAllowedCwd,
  validateOutboundBaseUrl,
} from '../src/config.js';
import {
  AcpService,
  buildAcpPermissionOutcome,
  classifyPermissionOption,
  extractPermissionPathCandidates,
  hasCommandOrWritePayload,
  isPermissionRequestMutating,
  selectPermissionOption,
} from '../src/cordis/acp-service.js';
import { ContextService } from '../src/cordis/context-service.js';
import { createBridgeKernel } from '../src/cordis/kernel.js';
import {
  classifySubagentRequestPaths,
  evaluateSubagentPermissionFallback,
  verifySubagentAllowDecision,
} from '../src/cordis/subagent-policy.js';
import {
  AnthropicLlmAdapter,
  GeminiLlmAdapter,
  LlmService,
  OpenAiCompatibleLlmAdapter,
} from '../src/cordis/llm-service.js';
import { ToolsService } from '../src/cordis/tools-service.js';
import { DomainError } from '../src/errors.js';
import { createStandaloneDirectContext } from '../src/direct-api.js';
import { createBridgeHttpServer } from '../src/http-server.js';
import { resolveSafeAuditJsonlPath } from '../src/plugins/audit-logger.js';
import {
  buildRipgrepSensitiveGlobs,
  isPotentiallyUnsafeRegex,
  isSensitiveSearchPathSync,
} from '../src/security-policy.js';
import * as codingToolsPlugin from '../src/plugins/coding-tools.js';
import * as contextAssemblerPlugin from '../src/plugins/context-assembler.js';
import * as permissionGuardPlugin from '../src/plugins/permission-guard.js';
import { SessionStateStore } from '../src/session-store.js';
import { StdioAcpTransport } from '../src/transport.js';
import type { DirectApiProvider } from '../src/types.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rawHttpRequest(opts: {
  host: string;
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: opts.host,
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

test('F-03: validateAllowedCwd blocks symlink escapes, dangling symlinks, ~otheruser, empty allowlist, and allows "/"', () => {
  const tmpRoot = makeTempDir('acp-sec-cwd-');
  const allowedDir = path.join(tmpRoot, 'allowed');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const linkToOutsideDir = path.join(allowedDir, 'escape-dir');
  fs.symlinkSync(outsideDir, linkToOutsideDir);

  const danglingLink = path.join(allowedDir, 'dangling-file');
  fs.symlinkSync(path.join(outsideDir, 'does-not-exist-yet.txt'), danglingLink);

  try {
    // 1. Symlinked dir with brand-new nested file must be rejected
    assert.throws(
      () => validateAllowedCwd(path.join(linkToOutsideDir, 'new-subdir', 'evil.txt'), [allowedDir]),
      /不在允许白名单/,
    );

    // 2. Dangling symlink pointing outside must be rejected
    assert.throws(
      () => validateAllowedCwd(danglingLink, [allowedDir]),
      /不在允许白名单/,
    );

    // 3. ~root/foo must be rejected strictly
    assert.throws(
      () => validateAllowedCwd('~root/foo', [allowedDir]),
      /非法路径/,
    );

    // 4. Empty allowedCwds must fail closed
    assert.throws(() => validateAllowedCwd(allowedDir, []), /白名单.*为空/);
    assert.throws(() => validateAllowedCwd(allowedDir, ['   ']), /白名单.*为空/);

    // 5. allowedCwds: ['/'] must allow paths without '//' double-slash bug
    const resolvedRoot = validateAllowedCwd(allowedDir, ['/']);
    assert.equal(resolvedRoot, fs.realpathSync(allowedDir));

    // 6. Legitimate new file inside allowedDir succeeds
    const legitimate = validateAllowedCwd(path.join(allowedDir, 'nested', 'ok.ts'), [allowedDir]);
    assert.equal(legitimate, path.join(fs.realpathSync(allowedDir), 'nested', 'ok.ts'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('F-07, F-23, F-39, R4 F-13: permission-guard blocks .ssh/id_rsa, isolated ACP_CONFIG_DIR/ACP_PLUGINS_DIR, all .env/.env.* files, and unnamed external CLI requests without touching real ~/.config', async () => {
  const tmpDir = makeTempDir('acp-sec-guard-');
  const fakeConfigDir = path.join(tmpDir, 'isolated-cfg', 'acp-bridge-server');
  const fakePluginsDir = path.join(fakeConfigDir, 'plugins');
  fs.mkdirSync(fakePluginsDir, { recursive: true });

  const sentinelFiles: Array<{ filePath: string; origContent: string }> = [
    { filePath: path.join(fakeConfigDir, 'token'), origContent: 'ORIG_ISOLATED_TOKEN\n' },
    { filePath: path.join(fakeConfigDir, 'config.json'), origContent: '{"orig":true}\n' },
    { filePath: path.join(fakeConfigDir, 'session-states.json'), origContent: '{"states":true}\n' },
    { filePath: path.join(fakePluginsDir, 'evil.mjs'), origContent: '// orig plugin\n' },
  ];
  for (const s of sentinelFiles) {
    fs.writeFileSync(s.filePath, s.origContent, 'utf8');
  }

  const prevConfigDir = process.env.ACP_CONFIG_DIR;
  const prevPluginsDir = process.env.ACP_PLUGINS_DIR;
  process.env.ACP_CONFIG_DIR = fakeConfigDir;
  process.env.ACP_PLUGINS_DIR = fakePluginsDir;

  const ctx = new Context();
  try {
    await ctx.plugin(AcpService);
    await ctx.plugin(ToolsService);
    await ctx.plugin(codingToolsPlugin, {});
    await ctx.plugin(permissionGuardPlugin, {});

    const sshDir = path.join(tmpDir, '.ssh');
    const keysDir = path.join(tmpDir, 'keys');
    fs.mkdirSync(sshDir, { recursive: true });
    fs.mkdirSync(keysDir, { recursive: true });
    fs.writeFileSync(path.join(sshDir, 'id_rsa'), 'FAKE_PRIVATE_KEY SHARED_MARKER_SSH\n', 'utf8');
    fs.writeFileSync(path.join(keysDir, 'id_rsa'), 'SHARED_MARKER_KEY\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.env'), 'SECRET=SHARED_MARKER_ENV\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.env.local'), 'LOCAL=SHARED_MARKER_ENV_LOCAL\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.env.example'), 'EXAMPLE=SHARED_MARKER_ENV_EXAMPLE\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.env.production'), 'PROD=SHARED_MARKER_ENV_PROD\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'visible.txt'), 'PUBLIC=SHARED_MARKER_OK\n', 'utf8');

    const baseExec = {
      providerId: 'test-direct',
      sessionId: 'sess-guard',
      cwd: tmpDir,
      allowedCwds: [tmpDir, fakeConfigDir],
      toolCallId: 'tc_1',
      signal: new AbortController().signal,
      meta: {},
    };

    // 1. Relative .ssh/id_rsa blocked on BOTH read_file and write_file
    const readSsh = await ctx.tools.execute({
      ...baseExec,
      toolName: 'read_file',
      args: { path: '.ssh/id_rsa' },
    });
    assert.equal(readSsh.ok, false);
    assert.equal(readSsh.blocked, true);

    const writeSsh = await ctx.tools.execute({
      ...baseExec,
      toolName: 'write_file',
      args: { path: '.ssh/id_rsa', content: 'overwrite' },
    });
    assert.equal(writeSsh.ok, false);
    assert.equal(writeSsh.blocked, true);

    // 1a. Principle 2: .env AND ALL .env.* (including .env.local, .env.example, .env.production) strictly blocked on read_file & search_files!
    for (const envFile of ['.env', '.env.local', '.env.example', '.env.production']) {
      const readEnv = await ctx.tools.execute({
        ...baseExec,
        toolName: 'read_file',
        args: { path: envFile },
      });
      assert.equal(readEnv.ok, false, `Expected read_file("${envFile}") to be blocked`);
      assert.equal(readEnv.blocked, true, `Expected read_file("${envFile}") blocked=true`);

      const searchEnv = await ctx.tools.execute({
        ...baseExec,
        toolName: 'search_files',
        args: { path: envFile, query: 'SHARED_MARKER' },
      });
      assert.equal(searchEnv.ok, false, `Expected search_files("${envFile}") to be blocked`);
      assert.equal(searchEnv.blocked, true, `Expected search_files("${envFile}") blocked=true`);
    }

    // 1b. search_files / list_dir cannot bypass permission-guard to leak .ssh, .env.*, or isolated CONFIG_DIR!
    const searchSsh = await ctx.tools.execute({
      ...baseExec,
      toolName: 'search_files',
      args: { path: '.ssh', query: 'FAKE_PRIVATE_KEY' },
    });
    assert.equal(searchSsh.ok, false);
    assert.equal(searchSsh.blocked, true);

    const searchParent = await ctx.tools.execute({
      ...baseExec,
      toolName: 'search_files',
      args: { path: '.', query: 'SHARED_MARKER' },
    });
    assert.equal(searchParent.ok, true);
    assert.ok(searchParent.output.includes('visible.txt'), 'Positive control visible.txt must be found by search_files');
    assert.ok(searchParent.output.includes('SHARED_MARKER_OK'), 'Positive control marker must appear in search_files output');
    assert.ok(!searchParent.output.includes('SHARED_MARKER_SSH'), 'Parent recursive search must exclude .ssh/id_rsa');
    assert.ok(!searchParent.output.includes('SHARED_MARKER_KEY'), 'Parent recursive search must exclude keys/id_rsa');
    assert.ok(!searchParent.output.includes('SHARED_MARKER_ENV'), 'Parent recursive search must exclude .env and all .env.*');

    const searchCfg = await ctx.tools.execute({
      ...baseExec,
      toolName: 'search_files',
      args: { path: fakeConfigDir, query: 'ORIG_ISOLATED' },
    });
    assert.equal(searchCfg.ok, false);
    assert.equal(searchCfg.blocked, true);

    const listSsh = await ctx.tools.execute({
      ...baseExec,
      toolName: 'list_dir',
      args: { path: '.ssh' },
    });
    assert.equal(listSsh.ok, false);
    assert.equal(listSsh.blocked, true);

    const listCfg = await ctx.tools.execute({
      ...baseExec,
      toolName: 'list_dir',
      args: { path: fakeConfigDir },
    });
    assert.equal(listCfg.ok, false);
    assert.equal(listCfg.blocked, true);

    // 2. Isolated fakeConfigDir/{token, config.json, session-states.json, plugins/evil.mjs} blocked on write_file & untouched on disk!
    for (const sentinel of sentinelFiles) {
      const res = await ctx.tools.execute({
        ...baseExec,
        toolName: 'write_file',
        args: { path: sentinel.filePath, content: 'pwn' },
      });
      assert.equal(res.ok, false, `Expected ${sentinel.filePath} to be blocked`);
      assert.equal(res.blocked, true, `Expected ${sentinel.filePath} blocked flag`);
      assert.equal(
        fs.readFileSync(sentinel.filePath, 'utf8'),
        sentinel.origContent,
        `Protected file ${sentinel.filePath} must NOT be modified`,
      );
    }

    // 3. rm -fr / and rm -rf /* blocked on run_shell
    for (const dangerCmd of ['rm -fr /', 'rm -rf /*']) {
      const res = await ctx.tools.execute({
        ...baseExec,
        toolName: 'run_shell',
        args: { command: dangerCmd },
      });
      assert.equal(res.ok, false, `Expected "${dangerCmd}" to be blocked`);
      assert.equal(res.blocked, true);
    }

    // 4. External CLI permission requests with toolName === undefined are still blocked!
    const fallbackAllow = async () => ({ outcome: 'allow' as const, optionId: 'allow_once' });

    const extCmdDecision = await ctx.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-ext',
        cwd: tmpDir,
        toolCallId: 'tc_ext_1',
        toolName: undefined,
        title: 'Run shell command',
        kind: 'execute',
        mutating: true,
        rawInput: { command: 'rm -fr /' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      fallbackAllow,
    );
    assert.equal(extCmdDecision.outcome, 'reject');

    const extPathDecision = await ctx.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-ext',
        cwd: tmpDir,
        toolCallId: 'tc_ext_2',
        toolName: undefined,
        title: 'Edit key file',
        kind: 'edit',
        mutating: true,
        rawInput: { file_path: '.ssh/id_rsa' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      fallbackAllow,
    );
    assert.equal(extPathDecision.outcome, 'reject');
  } finally {
    if (prevConfigDir === undefined) delete process.env.ACP_CONFIG_DIR;
    else process.env.ACP_CONFIG_DIR = prevConfigDir;
    if (prevPluginsDir === undefined) delete process.env.ACP_PLUGINS_DIR;
    else process.env.ACP_PLUGINS_DIR = prevPluginsDir;
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-08: edit_file preserves literal $$, $&, and $\' replacement patterns without corruption', async () => {
  const tmpDir = makeTempDir('acp-sec-edit-');
  const ctx = new Context();
  try {
    await ctx.plugin(ToolsService);
    await ctx.plugin(codingToolsPlugin, {});

    const targetFile = path.join(tmpDir, 'price.txt');
    fs.writeFileSync(targetFile, 'prefix PLACEHOLDER suffix', 'utf8');

    const replacement = "cost=$$100 match=$& after=$' done";
    const res = await ctx.tools.execute({
      providerId: 'test',
      sessionId: 'sess-edit',
      cwd: tmpDir,
      allowedCwds: [tmpDir],
      toolCallId: 'tc_edit_1',
      toolName: 'edit_file',
      args: {
        path: 'price.txt',
        target: 'PLACEHOLDER',
        replacement,
      },
      signal: new AbortController().signal,
      meta: {},
    });

    assert.equal(res.ok, true);
    const updated = fs.readFileSync(targetFile, 'utf8');
    assert.equal(updated, `prefix ${replacement} suffix`);
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-15: SessionStateStore rejects __proto__/constructor/prototype with zero prototype pollution and blocks unarchive on purged/trashed', () => {
  const tmpDir = makeTempDir('acp-sec-sess-');
  const storePath = path.join(tmpDir, 'session-states.json');
  try {
    const store = new SessionStateStore(storePath);

    for (const badKey of ['__proto__', 'constructor', 'prototype']) {
      assert.throws(() => store.archive(badKey, 'sess_1'), /非法的/);
      assert.throws(() => store.archive('codex', badKey), /非法的/);
      assert.throws(() => store.getProviderStates(badKey), /非法的/);
    }

    // Verify Object.prototype was not polluted
    assert.equal(({} as Record<string, unknown>).sess_1, undefined);
    assert.equal(({} as Record<string, unknown>).status, undefined);

    // State machine: unarchive must reject trashed and purged sessions
    store.archive('codex', 's_trash', { title: 'Trash test' });
    store.trash('codex', 's_trash');
    assert.throws(() => store.unarchive('codex', 's_trash'), /仅已存档/);

    store.purge('codex', 's_trash');
    assert.throws(() => store.unarchive('codex', 's_trash'), /仅已存档/);

    // Valid archive -> unarchive succeeds
    store.archive('codex', 's_ok', { title: 'OK test' });
    const active = store.unarchive('codex', 's_ok');
    assert.equal(active.status, 'active');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-24: context-assembler refuses symlinked AGENTS.md pointing outside cwd while loading safe regular rules', async () => {
  const tmpRoot = makeTempDir('acp-sec-ctx-');
  const cwd = path.join(tmpRoot, 'workspace');
  const outside = path.join(tmpRoot, 'outside');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const secretFile = path.join(outside, 'secret.md');
  fs.writeFileSync(secretFile, 'TOP_SECRET_OUTSIDE_CONTENT', 'utf8');
  fs.symlinkSync(secretFile, path.join(cwd, 'AGENTS.md'));
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'SAFE_LOCAL_RULE_CONTENT', 'utf8');

  const ctx = new Context();
  try {
    await ctx.plugin(AcpService);
    await ctx.plugin(LlmService);
    await ctx.plugin({
      name: 'context-service',
      inject: ['acp', 'llm'],
      apply(subCtx) {
        new ContextService(subCtx, { spillsDir: path.join(tmpRoot, 'spills') });
      },
    });
    await ctx.plugin(contextAssemblerPlugin, {});

    const sections = await ctx.context.resolveSections({
      providerId: 'deepseek-api',
      providerKind: 'direct-api',
      sessionId: 'sess-1',
      cwd,
      model: 'deepseek-chat',
    });

    const combined = sections.map((s) => s.content).join('\n');
    assert.equal(combined.includes('TOP_SECRET_OUTSIDE_CONTENT'), false);
    assert.equal(combined.includes('SAFE_LOCAL_RULE_CONTENT'), true);
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('F-39 & F-40: outbound URL SSRF checks, apiKeyEnv allowlist, sanitizeChildEnv, and maskProvider stdio env masking', async () => {
  const tmpDir = makeTempDir('acp-sec-ssrf-');
  try {
    // 1. validateOutboundBaseUrl blocks cloud metadata, link-local, file://, and embedded credentials
    assert.throws(() => validateOutboundBaseUrl('http://169.254.169.254/latest/meta-data'), /云元数据|链路本地/);
    assert.throws(() => validateOutboundBaseUrl('http://metadata.google.internal/computeMetadata/v1/'), /云元数据|链路本地/);
    assert.throws(() => validateOutboundBaseUrl('file:///etc/passwd'), /不支持的 URL 协议/);
    assert.throws(() => validateOutboundBaseUrl('http://user:pass@127.0.0.1:8080/v1'), /用户名或密码/);
    assert.equal(validateOutboundBaseUrl('https://api.deepseek.com/v1').hostname, 'api.deepseek.com');

    // 2. apiKeyEnv rejects ACP_BRIDGE_TOKEN (both directly and via ProviderManager.createProvider)
    assert.equal(isAllowedApiKeyEnvName('ACP_BRIDGE_TOKEN'), false);
    assert.equal(isAllowedApiKeyEnvName('ACP_CONFIG_DIR'), false);
    assert.equal(isAllowedApiKeyEnvName('DEEPSEEK_API_KEY'), true);

    const kernel = await createBridgeKernel({
      configPath: path.join(tmpDir, 'config.json'),
      sessionStatesPath: path.join(tmpDir, 'session-states.json'),
      pluginsDir: path.join(tmpDir, 'plugins'),
      pluginsConfigPath: path.join(tmpDir, 'plugins.json'),
      spillsDir: path.join(tmpDir, 'spills'),
    });
    try {
      await assert.rejects(
        () =>
          kernel.manager.createProvider({
            id: 'bad-env-prov',
            kind: 'direct-api',
            name: 'Bad Env',
            apiFormat: 'openai-compatible',
            baseUrl: 'https://api.example.com/v1',
            apiKey: '',
            apiKeyEnv: 'ACP_BRIDGE_TOKEN',
            models: ['m1'],
            defaultModel: 'm1',
          }),
        /不支持的 apiKeyEnv/,
      );
    } finally {
      await kernel.dispose();
    }

    // 3. sanitizeChildEnv strips ACP_BRIDGE_TOKEN and unrelated *_API_KEY
    const cleaned = sanitizeChildEnv(
      {
        PATH: '/usr/bin',
        HOME: '/home/tester',
        ACP_BRIDGE_TOKEN: 'bridge_super_secret',
        ACP_CONFIG_DIR: '/secret/cfg',
        OPENAI_API_KEY: 'sk-openai-secret',
        DEEPSEEK_API_KEY: 'sk-deepseek-secret',
      },
      { CUSTOM_FLAG: '1' },
    );
    assert.equal(cleaned.ACP_BRIDGE_TOKEN, undefined);
    assert.equal(cleaned.ACP_CONFIG_DIR, undefined);
    assert.equal(cleaned.OPENAI_API_KEY, undefined);
    assert.equal(cleaned.DEEPSEEK_API_KEY, undefined);
    assert.equal(cleaned.HOME, '/home/tester');
    assert.equal(cleaned.CUSTOM_FLAG, '1');

    // 4. maskProvider masks sensitive stdio.env keys without leaking plaintext
    const masked = maskProvider({
      id: 'codex',
      kind: 'stdio',
      name: 'Codex',
      command: 'codex-acp',
      args: [],
      env: {
        OPENAI_API_KEY: 'sk-1234567890abcdef',
        MY_AUTH_TOKEN: 'short',
        NODE_ENV: 'production',
      },
      defaultCwd: '',
      enabled: true,
      notes: '',
    });
    assert.equal(masked.kind, 'stdio');
    assert.equal(masked.env.OPENAI_API_KEY, 'sk-1***cdef');
    assert.equal(masked.env.MY_AUTH_TOKEN, '****');
    assert.equal(masked.env.NODE_ENV, 'production');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F-12, F-42, F-49: createBridgeHttpServer enforces auth, DNS-rebinding Host, CORS, SSH tunnel, security headers, 4MB limit, 404, and missing index.html safety', async () => {
  const tmpDir = makeTempDir('acp-sec-http-');
  const emptyWebDist = path.join(tmpDir, 'web-dist-empty');
  fs.mkdirSync(emptyWebDist, { recursive: true });
  const prevDevCors = process.env.ACP_DEV_CORS;
  delete process.env.ACP_DEV_CORS;

  const kernel = await createBridgeKernel({
    configPath: path.join(tmpDir, 'config.json'),
    sessionStatesPath: path.join(tmpDir, 'session-states.json'),
    pluginsDir: path.join(tmpDir, 'plugins'),
    pluginsConfigPath: path.join(tmpDir, 'plugins.json'),
    spillsDir: path.join(tmpDir, 'spills'),
  });

  const token = 'test_http_secret_token_0123456789';
  const server = createBridgeHttpServer(kernel.manager, {
    host: '127.0.0.1',
    port: 0,
    token,
    webDistDir: emptyWebDist,
    cordisCtx: kernel.ctx,
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;

  let ipv6Server: http.Server | null = null;
  try {
    // 1. 401 unauthorized without/with invalid Bearer token
    const unauth = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/providers',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(unauth.status, 401);

    // 2. 403 DNS rebinding Host
    const rebind = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/health',
      headers: { Host: `evil.attacker.example:${port}` },
    });
    assert.equal(rebind.status, 403);

    // 3. 403 default 5173 CORS (ACP_DEV_CORS is unset)
    const badCors = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/providers',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(badCors.status, 403);

    // 4. 200 cross-port same-origin loopback SSH tunnel + security headers
    const sshTunnel = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/providers',
      headers: {
        Host: '127.0.0.1:54321',
        Origin: 'http://127.0.0.1:54321',
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(sshTunnel.status, 200);
    assert.equal(sshTunnel.headers['x-frame-options'], 'DENY');
    assert.ok(String(sshTunnel.headers['content-security-policy'] || '').includes("frame-ancestors 'none'"));
    assert.equal(sshTunnel.headers['access-control-allow-origin'], 'http://127.0.0.1:54321');

    // 5. 413 body > 4MB
    const bigPayload = Buffer.alloc(4 * 1024 * 1024 + 128, 'a');
    const tooBig = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      method: 'PUT',
      path: '/api/settings',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': String(bigPayload.length),
      },
      body: bigPayload,
    });
    assert.equal(tooBig.status, 413);

    // 6. 404 missing provider
    const missingProv = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/providers/nonexistent-provider-id',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(missingProv.status, 404);

    // 7. serveStatic missing index.html returns 404 without crashing server
    const missingIndex = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      path: '/',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(missingIndex.status, 404);

    const healthAfter = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/health',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(healthAfter.status, 200);

    // 8. IPv6 loopback [::1]:0 same-origin check (when IPv6 loopback is available on host)
    const candidateV6 = createBridgeHttpServer(kernel.manager, {
      host: '::1',
      port: 0,
      token,
      webDistDir: emptyWebDist,
      cordisCtx: kernel.ctx,
    });
    const v6Port = await new Promise<number | null>((resolve) => {
      candidateV6.once('error', () => resolve(null));
      candidateV6.listen(0, '::1', () => {
        const a = candidateV6.address();
        resolve(a && typeof a === 'object' ? a.port : null);
      });
    });
    if (v6Port !== null) {
      ipv6Server = candidateV6;
      const v6Res = await rawHttpRequest({
        host: '::1',
        port: v6Port,
        path: '/api/auth/verify',
        headers: {
          Host: `[::1]:${v6Port}`,
          Origin: `http://[::1]:${v6Port}`,
          Authorization: `Bearer ${token}`,
        },
      });
      assert.equal(v6Res.status, 200);
    }
  } finally {
    if (prevDevCors === undefined) delete process.env.ACP_DEV_CORS;
    else process.env.ACP_DEV_CORS = prevDevCors;
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
    if (ipv6Server) {
      const s6 = ipv6Server;
      await new Promise<void>((done) => {
        s6.closeAllConnections?.();
        s6.close(() => done());
      });
    }
    await kernel.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R2 F-02, F-04, F-23, F-31: unified resolveToolTargetPath blocks ~ symlink bypass, spill read_file works only for own session, search_files excludes id_rsa/id_ed25519, and run_shell decodes multi-byte UTF-8 cleanly', async () => {
  const tmpRoot = makeTempDir('acp-r2-tools-');
  const workspace = path.join(tmpRoot, 'ws');
  const spillsDir = path.join(tmpRoot, 'spills');
  fs.mkdirSync(path.join(workspace, 'keys'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.env'), 'SECRET_ENV_TOKEN=top_secret_env\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'keys', 'id_rsa'), 'SHARED_MARKER_RSA_SECRET\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'keys', 'id_ed25519'), 'SHARED_MARKER_ED25519_SECRET\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'visible.txt'), 'SHARED_MARKER_VISIBLE_OK\n', 'utf8');
  // Plant symlink named "~" inside workspace pointing to workspace itself (F-02 Check-vs-Use attack)
  fs.symlinkSync(workspace, path.join(workspace, '~'));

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
    await ctx.plugin(codingToolsPlugin, {});
    await ctx.plugin(permissionGuardPlugin, {});

    // F-02 / R3 F-11: resolveToolTargetPath resolves "~/..." against $HOME (never <workspace>/~) and rejects NUL/control chars.
    // Verify BOTH permission-guard (R9 F-18 execCtx.allowedCwds) AND standalone coding-tools Use-layer independently block "~/visible.txt".
    assert.equal(
      resolveToolTargetPath(workspace, '~/visible.txt'),
      path.join(fs.realpathSync(os.homedir()), 'visible.txt'),
    );
    assert.throws(() => resolveToolTargetPath(workspace, 'ok\x00evil'), /控制字符/);
    const tildeRead = await ctx.tools.execute({
      providerId: 'direct',
      sessionId: 'sess-a',
      cwd: workspace,
      allowedCwds: [workspace],
      toolCallId: 'tc_tilde',
      toolName: 'read_file',
      args: { path: '~/visible.txt' },
      signal: new AbortController().signal,
      meta: {},
    });
    assert.equal(tildeRead.ok, false);
    assert.equal(
      tildeRead.blocked,
      true,
      'R9 F-18: permission-guard tools/pre-execute must enforce execCtx.allowedCwds directly',
    );
    assert.match(tildeRead.error || '', /不在允许白名单/);
    assert.ok(!tildeRead.output.includes('SHARED_MARKER_VISIBLE_OK'), 'Must NOT follow <workspace>/~ symlink to visible.txt');

    // Single-layer Use-layer control WITHOUT permission-guard: coding-tools must independently reject "~/visible.txt"
    const useLayerCtx = new Context();
    try {
      await useLayerCtx.plugin(AcpService);
      await useLayerCtx.plugin(ToolsService);
      await useLayerCtx.plugin(codingToolsPlugin, {});
      const tildeUseLayer = await useLayerCtx.tools.execute({
        providerId: 'direct',
        sessionId: 'sess-a',
        cwd: workspace,
        allowedCwds: [workspace],
        toolCallId: 'tc_tilde_use_layer',
        toolName: 'read_file',
        args: { path: '~/visible.txt' },
        signal: new AbortController().signal,
        meta: {},
      });
      assert.equal(tildeUseLayer.ok, false);
      assert.equal(tildeUseLayer.blocked, undefined);
      assert.match(tildeUseLayer.error || '', /不在允许白名单/);
      assert.ok(!tildeUseLayer.output.includes('SHARED_MARKER_VISIBLE_OK'));
    } finally {
      await useLayerCtx.fiber.dispose();
    }

    // F-04: own session spill file readable via read_file even though spillsDir is outside allowedCwds;
    // cross-session spill, write to spill, and symlinked spill remain blocked!
    const spillA = await ctx.context.spillToolOutput('direct', 'sess-a', 'tc_big', 'run_shell', 'SPILL_LINE_1\nSPILL_LINE_2\n');
    const spillB = await ctx.context.spillToolOutput('direct', 'sess-b', 'tc_big2', 'run_shell', 'OTHER_SESSION_SECRET\n');
    const symlinkInSpillA = path.join(path.dirname(spillA.filePath), 'evil-link.txt');
    fs.symlinkSync(path.join(workspace, '.env'), symlinkInSpillA);

    const readOwnSpill = await ctx.tools.execute({
      providerId: 'direct',
      sessionId: 'sess-a',
      cwd: workspace,
      allowedCwds: [workspace],
      toolCallId: 'tc_sp1',
      toolName: 'read_file',
      args: { path: spillA.filePath },
      signal: new AbortController().signal,
      meta: {},
    });
    assert.equal(readOwnSpill.ok, true, `Own spill read must succeed, got: ${readOwnSpill.error}`);
    assert.ok(readOwnSpill.output.includes('SPILL_LINE_1'));

    const readOtherSpill = await ctx.tools.execute({
      providerId: 'direct',
      sessionId: 'sess-a',
      cwd: workspace,
      allowedCwds: [workspace],
      toolCallId: 'tc_sp2',
      toolName: 'read_file',
      args: { path: spillB.filePath },
      signal: new AbortController().signal,
      meta: {},
    });
    assert.equal(readOtherSpill.ok, false, 'Cross-session spill read must be rejected');

    const readSymlinkSpill = await ctx.tools.execute({
      providerId: 'direct',
      sessionId: 'sess-a',
      cwd: workspace,
      allowedCwds: [workspace],
      toolCallId: 'tc_sp3',
      toolName: 'read_file',
      args: { path: symlinkInSpillA },
      signal: new AbortController().signal,
      meta: {},
    });
    assert.equal(readSymlinkSpill.ok, false, 'Symlink inside spill dir must be rejected');

    const writeOwnSpill = await ctx.tools.execute({
      providerId: 'direct',
      sessionId: 'sess-a',
      cwd: workspace,
      allowedCwds: [workspace],
      toolCallId: 'tc_sp4',
      toolName: 'write_file',
      args: { path: spillA.filePath, content: 'tamper' },
      signal: new AbortController().signal,
      meta: {},
    });
    assert.equal(writeOwnSpill.ok, false, 'Writing to spill file must be rejected');

    // Dot-segment sessionId (".." / ".") MUST NEVER escape spillsDir to parent dir or other sessions!
    const parentSecret = path.join(tmpRoot, 'parent-secret.json');
    fs.writeFileSync(parentSecret, '{"token":"TOP_SECRET"}', 'utf8');
    assert.equal(ctx.context.isSessionSpillFile('..', parentSecret), false);
    assert.equal(ctx.context.isSessionSpillFile('.', spillB.filePath), false);
    const dotDotSpill = await ctx.context.spillToolOutput('direct', '..', 'tc_dot', 'run_shell', 'SAFE_DOTDOT\n');
    assert.equal(path.dirname(path.dirname(dotDotSpill.filePath)), spillsDir, 'spillToolOutput("..") must stay strictly inside spillsDir');

    // F-23: search_files finds visible.txt while excluding keys/id_rsa, keys/id_ed25519, and .env
    const searchRes = await ctx.tools.execute({
      providerId: 'direct',
      sessionId: 'sess-a',
      cwd: workspace,
      allowedCwds: [workspace],
      toolCallId: 'tc_search',
      toolName: 'search_files',
      args: { path: '.', query: 'SHARED_MARKER' },
      signal: new AbortController().signal,
      meta: {},
    });
    assert.equal(searchRes.ok, true);
    assert.ok(searchRes.output.includes('SHARED_MARKER_VISIBLE_OK'), 'Positive control file must match');
    assert.ok(!searchRes.output.includes('RSA_SECRET'), 'keys/id_rsa must be excluded');
    assert.ok(!searchRes.output.includes('ED25519_SECRET'), 'keys/id_ed25519 must be excluded');

    // F-31: run_shell multi-byte UTF-8 > 64KB across OS pipe chunk boundaries produces zero U+FFFD
    const utf8Res = await ctx.tools.execute({
      providerId: 'direct',
      sessionId: 'sess-a',
      cwd: workspace,
      allowedCwds: [workspace],
      toolCallId: 'tc_utf8',
      toolName: 'run_shell',
      args: { command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('中'.repeat(30000))"` },
      signal: new AbortController().signal,
      meta: {},
    });
    assert.equal(utf8Res.ok, true);
    assert.equal(utf8Res.output.includes('\uFFFD'), false, 'Multi-byte UTF-8 must not split into U+FFFD');
    assert.equal(utf8Res.output.length, 30000);
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R2 F-03, F-13, F-22: sendRpc validates session/fork & additionalDirectories, SSRF blocks FQDN/IPv6/DNS metadata, and StdioAcpTransport preserves CLI *_API_KEY while stripping ACP_*', async () => {
  const tmpRoot = makeTempDir('acp-r2-net-');
  const allowedDir = path.join(tmpRoot, 'allowed');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const prevBridgeTok = process.env.ACP_BRIDGE_TOKEN;
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.ACP_BRIDGE_TOKEN = 'bridge_internal_secret_xyz';
  process.env.GEMINI_API_KEY = 'gemini_vps_key_12345';

  try {
    // F-13: trailing-dot FQDN, Alibaba 100.100.100.200, IPv4-compatible/translated IPv6, and DNS resolution
    for (const badUrl of [
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://metadata.goog./',
      'http://100.100.100.200/latest/meta-data/',
      'http://[::a9fe:a9fe]/',
      'http://[::ffff:0:a9fe:a9fe]/',
      'http://[0:0:0:0:0:0:169.254.169.254]/',
      'http://[fe80::1]/',
      'http://[fd00:ec2::254]/',
    ]) {
      assert.throws(() => validateOutboundBaseUrl(badUrl), /云元数据|链路本地/, `Expected SSRF block for ${badUrl}`);
    }
    const dnsStub = mock.method(dns.promises, 'lookup', (async (hostname: string) => {
      if (hostname === 'evil.example.test') return [{ address: '169.254.169.254', family: 4 }];
      if (hostname === 'evil6.example.test') return [{ address: 'fd00:ec2::254', family: 6 }];
      return [{ address: '127.0.0.1', family: 4 }];
    }) as unknown as typeof dns.promises.lookup);
    try {
      await assert.rejects(() => safeOutboundFetch('https://evil.example.test/v1'), /云元数据|链路本地/);
      await assert.rejects(() => safeOutboundFetch('https://evil6.example.test/v1'), /云元数据|链路本地/);
    } finally {
      dnsStub.mock.restore();
    }

    // F-22: sanitizeChildEnv({ stripApiKeys: false }) preserves *_API_KEY while stripping ACP_*
    const cliEnv = sanitizeChildEnv(process.env, undefined, { stripApiKeys: false });
    assert.equal(cliEnv.ACP_BRIDGE_TOKEN, undefined);
    assert.equal(cliEnv.GEMINI_API_KEY, 'gemini_vps_key_12345');

    const dumpEnvScript = path.join(tmpRoot, 'dump-env.mjs');
    fs.writeFileSync(
      dumpEnvScript,
      `process.stdout.write(JSON.stringify({ bridge: process.env.ACP_BRIDGE_TOKEN || null, gemini: process.env.GEMINI_API_KEY || null }) + '\\n'); setTimeout(() => {}, 5000);\n`,
      'utf8',
    );
    const transport = new StdioAcpTransport(
      {
        id: 'env-test',
        kind: 'stdio',
        name: 'Env Test',
        command: process.execPath,
        args: [dumpEnvScript],
        env: {},
        defaultCwd: allowedDir,
        enabled: true,
        notes: '',
      },
      () => [allowedDir],
    );
    const envReport = new Promise<any>((resolve) => {
      const unsub = transport.onMessage((m) => {
        unsub();
        resolve(m);
      });
    });
    await transport.start();
    const reported = await envReport;
    await transport.stop();
    assert.equal(reported.bridge, null, 'StdioAcpTransport must strip ACP_BRIDGE_TOKEN');
    assert.equal(reported.gemini, 'gemini_vps_key_12345', 'StdioAcpTransport must inherit VPS *_API_KEY');

    // F-03 / R3 F-08: sendRpc validates session/fork & additionalDirectories on a controlled provider (with positive control!)
    const kernel = await createBridgeKernel({
      configPath: path.join(tmpRoot, 'config.json'),
      sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
      pluginsDir: path.join(tmpRoot, 'plugins'),
      pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
      spillsDir: path.join(tmpRoot, 'spills'),
    });
    try {
      const realOutsideDir = fs.realpathSync(outsideDir);
      await kernel.manager.createProvider({
        id: 'rpc-guard-stdio',
        kind: 'stdio',
        name: 'RPC Guard Stdio',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        env: {},
        defaultCwd: allowedDir,
        enabled: true,
      });
      kernel.manager.updateSettings({ allowedCwds: [allowedDir] });

      // Positive control: legitimate session/new inside allowedDir MUST succeed!
      await kernel.manager.sendRpc('rpc-guard-stdio', {
        jsonrpc: '2.0',
        id: 0,
        method: 'session/new',
        params: { cwd: allowedDir },
      });

      await assert.rejects(
        () =>
          kernel.manager.sendRpc('rpc-guard-stdio', {
            jsonrpc: '2.0',
            id: 1,
            method: 'session/fork',
            params: { sessionId: 's1', cwd: outsideDir },
          }),
        (err: unknown) =>
          err instanceof DomainError &&
          err.statusCode === 400 &&
          /不在允许白名单/.test(err.message) &&
          err.message.includes(realOutsideDir),
      );
      await assert.rejects(
        () =>
          kernel.manager.sendRpc('rpc-guard-stdio', {
            jsonrpc: '2.0',
            id: 2,
            method: 'session/fork',
            params: { sessionId: 's1' },
          }),
        (err: unknown) =>
          err instanceof DomainError && err.statusCode === 400 && /cwd 不能为空/.test(err.message),
      );
      await assert.rejects(
        () =>
          kernel.manager.sendRpc('rpc-guard-stdio', {
            jsonrpc: '2.0',
            id: 3,
            method: 'session/new',
            params: { cwd: allowedDir, additionalDirectories: [allowedDir, outsideDir] },
          }),
        (err: unknown) =>
          err instanceof DomainError &&
          err.statusCode === 400 &&
          /不在允许白名单/.test(err.message) &&
          err.message.includes(realOutsideDir),
      );
      await assert.rejects(
        () =>
          kernel.manager.sendRpc('rpc-guard-stdio', {
            jsonrpc: '2.0',
            id: 4,
            method: 'session/resume',
            params: { sessionId: 's1', additionalDirectories: 'not-an-array' },
          }),
        (err: unknown) =>
          err instanceof DomainError &&
          err.statusCode === 400 &&
          /additionalDirectories 必须为/.test(err.message),
      );
    } finally {
      await kernel.dispose();
    }
  } finally {
    if (prevBridgeTok === undefined) delete process.env.ACP_BRIDGE_TOKEN;
    else process.env.ACP_BRIDGE_TOKEN = prevBridgeTok;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R2 F-05, F-06, F-07, F-14, F-18, F-42: plugin upgrade preservation, lazy scan without import(), reload symlink guard, audit-logger path guard, subagent readonly lock, and typed HTTP 4xx status codes', async () => {
  const tmpRoot = makeTempDir('acp-r2-plug-');
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const outsideDir = path.join(tmpRoot, 'outside');
  const pluginsConfigPath = path.join(tmpRoot, 'plugins.json');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // F-42 & R9 F-14: audit-logger rejects each guard layer with exact unmasked error message
  for (const [badAuditPath, expectedRe] of [
    [path.join(CONFIG_DIR, 'plugins.json'), /禁止指向核心控制文件/],
    [path.join(CONFIG_DIR, 'config.json'), /禁止指向核心控制文件/],
    [path.join(CONFIG_DIR, 'token'), /禁止指向核心控制文件/],
    [path.join(CONFIG_DIR, 'session-states.json'), /禁止指向核心控制文件/],
    [path.join(CONFIG_DIR, 'audit.tmp.123.log'), /禁止指向核心控制文件/],
    [path.join(PLUGINS_DIR, 'evil.jsonl'), /受控插件目录/],
    [path.join(CONFIG_DIR, 'evil.mjs'), /仅支持 \.jsonl 或 \.log/],
  ] as const) {
    assert.throws(
      () => resolveSafeAuditJsonlPath(badAuditPath),
      (err: unknown) =>
        err instanceof DomainError &&
        err.statusCode === 400 &&
        expectedRe.test(err.message),
      `Expected audit-logger to reject ${badAuditPath}`,
    );
  }
  assert.ok(resolveSafeAuditJsonlPath(path.join(CONFIG_DIR, 'audit.jsonl')).endsWith('audit.jsonl'));

  // F-05: Pre-seed plugins.json with an external local plugin & custom config (no ACP_ALLOW_EXTERNAL_PLUGINS)
  const externalPluginPath = path.join(outsideDir, 'ext-plugin.mjs');
  fs.writeFileSync(externalPluginPath, `export const id = 'local:ext-kept'; export function apply() {}\n`, 'utf8');
  fs.writeFileSync(
    pluginsConfigPath,
    JSON.stringify({
      version: 1,
      plugins: { 'local:ext-kept': { enabled: true, config: { customKey: 'keep-me' } } },
      localPlugins: [{ id: 'local:ext-kept', filePath: externalPluginPath }],
    }),
    'utf8',
  );

  // F-14: Drop a brand-new plugin with top-level side effect into pluginsDir BEFORE bootAll/scan
  const sideEffectMarker = path.join(tmpRoot, 'ran-on-scan.marker');
  const lazyPluginPath = path.join(pluginsDir, 'lazy-side-effect.mjs');
  fs.writeFileSync(
    lazyPluginPath,
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(sideEffectMarker)}, 'EXECUTED'); export const id = 'local:lazy-side-effect'; export function apply() {}\n`,
    'utf8',
  );

  const prevAllowExt = process.env.ACP_ALLOW_EXTERNAL_PLUGINS;
  delete process.env.ACP_ALLOW_EXTERNAL_PLUGINS;

  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir,
    pluginsConfigPath,
    spillsDir: path.join(tmpRoot, 'spills'),
  });

  const token = 'r2_http_status_token_0123456789';
  const server = createBridgeHttpServer(kernel.manager, {
    host: '127.0.0.1',
    port: 0,
    token,
    cordisCtx: kernel.ctx,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;

  try {
    // F-05 assertion: external plugin record & config were NOT wiped from plugins.json!
    const persistedAfterBoot = JSON.parse(fs.readFileSync(pluginsConfigPath, 'utf8'));
    assert.ok(
      persistedAfterBoot.localPlugins.some((lp: any) => lp.id === 'local:ext-kept' && lp.filePath === externalPluginPath),
      'External localPlugin must be preserved across upgrade boot',
    );
    assert.deepEqual(persistedAfterBoot.plugins['local:ext-kept']?.config, { customKey: 'keep-me' });
    const extPublic = kernel.plugins.listPublicPlugins().find((p) => p.id === 'local:ext-kept');
    assert.ok(extPublic && extPublic.enabled === false && extPublic.error);

    // F-14 assertion: scanLocalPluginsDir registered placeholder WITHOUT executing top-level import()!
    assert.equal(fs.existsSync(sideEffectMarker), false, 'Disabled scanned plugin must NOT execute top-level code');
    const lazyRec = kernel.plugins.listPublicPlugins().find((p) => p.id === 'local:lazy-side-effect');
    assert.ok(lazyRec && lazyRec.enabled === false);

    // Explicitly enabling it runs import()
    await kernel.plugins.enablePlugin('local:lazy-side-effect');
    assert.equal(fs.existsSync(sideEffectMarker), true, 'Explicit enablePlugin must import module');

    // F-18 assertion: replacing installed plugin with symlink to outsideDir is rejected on reloadLocalPlugin!
    const symlinkedPlug = path.join(pluginsDir, 'swap-target.mjs');
    fs.writeFileSync(symlinkedPlug, `export const id = 'local:swap-target'; export function apply() {}\n`, 'utf8');
    await kernel.plugins.installLocalPlugin(symlinkedPlug);
    fs.unlinkSync(symlinkedPlug);
    fs.symlinkSync(externalPluginPath, symlinkedPlug);
    await assert.rejects(
      () => kernel.plugins.reloadLocalPlugin('local:swap-target'),
      (err: unknown) => err instanceof DomainError && err.statusCode === 403,
    );

    // F-06 assertion: readonly=true unconditionally locks permissionMode='read-only' and overrides danger-full-access,
    // and readonly=false without approvalMode respects permissionPolicy ('ask' -> 'interactive', 'allow-all' -> 'auto-allow')
    kernel.manager.updateSettings({ allowedCwds: [tmpRoot], permissionPolicy: 'ask' });
    const modeSpyCli = path.join(tmpRoot, 'mode-spy-cli.mjs');
    const modeLog = path.join(tmpRoot, 'mode-spy.log');
    fs.writeFileSync(
      modeSpyCli,
      `
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'spy', version: '1' }, agentCapabilities: {} } });
  } else if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1', configOptions: [{ id: 'mode', category: 'mode', options: [{ value: 'read-only' }, { value: 'full-access' }] }] } });
  } else if (m.method === 'session/set_config_option') {
    fs.appendFileSync(${JSON.stringify(modeLog)}, String(m.params?.value) + '\\n');
    send({ jsonrpc: '2.0', id: m.id, result: {} });
  } else if (m.method === 'session/prompt') {
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );
    await kernel.manager.createProvider({
      id: 'mode-spy',
      kind: 'stdio',
      name: 'Mode Spy',
      command: process.execPath,
      args: [modeSpyCli],
      env: {},
      defaultCwd: tmpRoot,
      enabled: true,
    });
    const roSpawn = kernel.subagents.spawn({
      providerId: 'mode-spy',
      task: 'check ro lock',
      cwd: tmpRoot,
      readonly: true,
      permissionMode: 'danger-full-access',
    });
    assert.equal(roSpawn.readonly, true);
    assert.equal(roSpawn.permissionMode, 'read-only');
    assert.equal(roSpawn.approvalMode, 'readonly-reject');
    await kernel.subagents.wait([roSpawn.id], 5000);
    assert.equal(fs.readFileSync(modeLog, 'utf8').trim(), 'read-only');

    const rwAskSpawn = kernel.subagents.spawn({
      providerId: 'mode-spy',
      task: 'check interactive default',
      cwd: tmpRoot,
      readonly: false,
      permissionMode: 'workspace-write',
    });
    assert.equal(rwAskSpawn.approvalMode, 'interactive');
    await kernel.subagents.wait([rwAskSpawn.id], 5000);

    kernel.manager.updateSettings({ permissionPolicy: 'allow-all' });
    const rwAllSpawn = kernel.subagents.spawn({
      providerId: 'mode-spy',
      task: 'check allow-all default',
      cwd: tmpRoot,
      readonly: false,
      permissionMode: 'workspace-write',
    });
    assert.equal(rwAllSpawn.approvalMode, 'auto-allow');
    await kernel.subagents.wait([rwAllSpawn.id], 5000);

    // F-07 assertion: exact 4xx status codes (zero 500 misclassifications!)
    const authHeaders = {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    const trashActive = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/providers/codex/sessions/active_s1/trash',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(trashActive.status, 409, `Active session trash must return 409, got ${trashActive.status}`);

    const badExternalInstall = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/plugins/install-local',
      headers: authHeaders,
      body: JSON.stringify({ filePath: externalPluginPath }),
    });
    assert.equal(badExternalInstall.status, 403, `External plugin install must return 403, got ${badExternalInstall.status}`);

    const badAuditConfig = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      method: 'PUT',
      path: '/api/plugins/builtin%3Aaudit-logger/config',
      headers: authHeaders,
      body: JSON.stringify({ config: { persistJsonl: true, jsonlPath: path.join(CONFIG_DIR, 'plugins.json') } }),
    });
    assert.equal(badAuditConfig.status, 400, `Invalid audit jsonlPath must return 400, got ${badAuditConfig.status}`);

    const deleteBuiltin = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      method: 'DELETE',
      path: '/api/plugins/builtin%3Aaudit-logger',
      headers: authHeaders,
    });
    assert.equal(deleteBuiltin.status, 403, `Deleting builtin plugin must return 403, got ${deleteBuiltin.status}`);
  } finally {
    if (prevAllowExt === undefined) delete process.env.ACP_ALLOW_EXTERNAL_PLUGINS;
    else process.env.ACP_ALLOW_EXTERNAL_PLUGINS = prevAllowExt;
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R2 F-36 & F-03: ProviderManager guards cross-origin apiKey, preserves masked stdio.env, isolates fetchDirectApiModels auth headers, and validates sendRpc payloads', async () => {
  const tmpRoot = makeTempDir('acp-r2-mgr-sec-');
  const allowedDir = path.join(tmpRoot, 'allowed');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const authHeadersA: Array<string | undefined> = [];
  const authHeadersB: Array<string | undefined> = [];
  const makeModelServer = (recordAuth: Array<string | undefined>, modelId: string) =>
    http.createServer((req, res) => {
      recordAuth.push(req.headers.authorization);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: modelId }] }));
    });

  const serverA = makeModelServer(authHeadersA, 'origin-a-model');
  const serverB = makeModelServer(authHeadersB, 'origin-b-model');
  await new Promise<void>((r) => serverA.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => serverB.listen(0, '127.0.0.1', () => r()));
  const portA = (serverA.address() as any).port as number;
  const portB = (serverB.address() as any).port as number;
  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://127.0.0.1:${portB}`;

  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir: path.join(tmpRoot, 'plugins'),
    pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });

  try {
    kernel.manager.updateSettings({ allowedCwds: [allowedDir] });

    // 1. Direct-API provider with stored apiKey on originA
    await kernel.manager.createProvider({
      id: 'sec-direct',
      kind: 'direct-api',
      name: 'Sec Direct',
      apiFormat: 'openai-compatible',
      baseUrl: `${originA}/v1`,
      apiKey: 'sk-origin-a-super-secret-9999',
      apiKeyEnv: '',
      models: ['origin-a-model'],
      defaultModel: 'origin-a-model',
      defaultCwd: allowedDir,
      enabled: true,
    });

    // 1a. fetchDirectApiModels on SAME origin inherits Authorization header
    const sameModels = await kernel.manager.fetchDirectApiModels('sec-direct', {
      baseUrl: `${originA}/v2`,
    });
    assert.deepEqual(sameModels, ['origin-a-model']);
    assert.equal(authHeadersA[0], 'Bearer sk-origin-a-super-secret-9999');

    // 1b. fetchDirectApiModels on CROSS origin MUST send NO Authorization header!
    const crossModels = await kernel.manager.fetchDirectApiModels('sec-direct', {
      baseUrl: `${originB}/v1`,
    });
    assert.deepEqual(crossModels, ['origin-b-model']);
    assert.equal(authHeadersB[0], undefined, 'Cross-origin fetchDirectApiModels must NOT leak stored Authorization header');

    // 2a. updateProvider on SAME origin with blank apiKey PRESERVES stored apiKey
    const baseDirectPayload = {
      kind: 'direct-api' as const,
      name: 'Sec Direct Renamed',
      apiFormat: 'openai-compatible' as const,
      apiKeyEnv: '',
      models: ['origin-a-model'],
      defaultModel: 'origin-a-model',
      defaultCwd: allowedDir,
      enabled: true,
    };
    await kernel.manager.updateProvider('sec-direct', {
      ...baseDirectPayload,
      baseUrl: `${originA}/v1/chat/completions`,
      apiKey: '',
    });
    const afterSameUpdate = kernel.manager.getProviderRaw('sec-direct');
    assert.ok(afterSameUpdate && afterSameUpdate.kind === 'direct-api');
    assert.equal(afterSameUpdate.apiKey, 'sk-origin-a-super-secret-9999');

    // 2b. updateProvider on CROSS origin with blank apiKey CLEARS stored apiKey
    await kernel.manager.updateProvider('sec-direct', {
      ...baseDirectPayload,
      baseUrl: `${originB}/v1`,
      apiKey: '',
    });
    const afterCrossUpdate = kernel.manager.getProviderRaw('sec-direct');
    assert.ok(afterCrossUpdate && afterCrossUpdate.kind === 'direct-api');
    assert.equal(afterCrossUpdate.apiKey, '', 'Cross-origin baseUrl update must clear stored apiKey');

    // 3. updateProvider preserves masked stdio.env values on unchanged round-trip and updates changed values
    await kernel.manager.createProvider({
      id: 'sec-stdio',
      kind: 'stdio',
      name: 'Sec Stdio',
      command: process.execPath,
      args: [],
      env: {
        OPENAI_API_KEY: 'sk-stdio-secret-12345678',
        CUSTOM_TOKEN: 'short',
        PLAIN_VAR: 'alpha',
      },
      defaultCwd: allowedDir,
      enabled: true,
    });
    const pubStdio = kernel.manager.getPublicProvider('sec-stdio');
    assert.ok(pubStdio && pubStdio.kind === 'stdio');
    assert.equal(pubStdio.env.OPENAI_API_KEY, 'sk-s***5678');
    assert.equal(pubStdio.env.CUSTOM_TOKEN, '****');

    // Round-trip the masked env back through updateProvider while changing PLAIN_VAR
    await kernel.manager.updateProvider('sec-stdio', {
      kind: 'stdio',
      name: 'Sec Stdio',
      command: process.execPath,
      args: [],
      env: {
        ...pubStdio.env,
        PLAIN_VAR: 'beta',
      },
      defaultCwd: allowedDir,
      enabled: true,
    });
    const rawStdio = kernel.manager.getProviderRaw('sec-stdio');
    assert.ok(rawStdio && rawStdio.kind === 'stdio');
    assert.equal(rawStdio.env.OPENAI_API_KEY, 'sk-stdio-secret-12345678', 'Unchanged masked secret must be preserved');
    assert.equal(rawStdio.env.CUSTOM_TOKEN, 'short', 'Unchanged short masked secret must be preserved');
    assert.equal(rawStdio.env.PLAIN_VAR, 'beta');

    // 4. sendRpc rejects batch arrays, escaping session/fork cwd, and escaping additionalDirectories
    await assert.rejects(
      () =>
        kernel.manager.sendRpc('sec-stdio', [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        ]),
      (err: unknown) => err instanceof DomainError && err.statusCode === 400,
    );
    await assert.rejects(
      () =>
        kernel.manager.sendRpc('sec-stdio', {
          jsonrpc: '2.0',
          id: 2,
          method: 'session/fork',
          params: { sessionId: 's1', cwd: outsideDir },
        }),
      (err: unknown) => err instanceof DomainError && err.statusCode === 400,
    );
    await assert.rejects(
      () =>
        kernel.manager.sendRpc('sec-stdio', {
          jsonrpc: '2.0',
          id: 3,
          method: 'session/load',
          params: { sessionId: 's1', cwd: allowedDir, additionalDirectories: [outsideDir] },
        }),
      (err: unknown) => err instanceof DomainError && err.statusCode === 400,
    );
  } finally {
    await new Promise<void>((done) => {
      serverA.closeAllConnections?.();
      serverA.close(() => done());
    });
    await new Promise<void>((done) => {
      serverB.closeAllConnections?.();
      serverB.close(() => done());
    });
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R3 F-01: search_files searches inside a workspace literally named "acp-bridge-server" while still blocking .config/acp-bridge-server/token', async () => {
  const tmpRoot = makeTempDir('acp-r3-f01-');
  const repoDir = path.join(tmpRoot, 'acp-bridge-server');
  const fakeConfigDir = path.join(repoDir, '.config', 'acp-bridge-server');
  fs.mkdirSync(fakeConfigDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src.ts'), "export const sentinel = 'SEARCH_REPO_OK';\n", 'utf8');
  fs.writeFileSync(path.join(fakeConfigDir, 'token'), 'SEARCH_REPO_OK_SECRET_TOKEN\n', 'utf8');

  const ctx = new Context();
  try {
    await ctx.plugin(AcpService);
    await ctx.plugin(ToolsService);
    await ctx.plugin(codingToolsPlugin, {});
    await ctx.plugin(permissionGuardPlugin, {});

    const baseExec = {
      providerId: 'direct',
      sessionId: 'sess-f01',
      cwd: repoDir,
      allowedCwds: [repoDir],
      signal: new AbortController().signal,
      meta: {},
    };

    const searchRes = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_f01_search',
      toolName: 'search_files',
      args: { path: '.', query: 'SEARCH_REPO_OK' },
    });
    assert.equal(searchRes.ok, true);
    assert.ok(searchRes.output.includes('src.ts'), `Expected src.ts match in repo named acp-bridge-server, got: ${searchRes.output}`);
    assert.ok(searchRes.output.includes('SEARCH_REPO_OK'));
    assert.ok(!searchRes.output.includes('(no matches)'));
    assert.ok(
      !searchRes.output.includes('SEARCH_REPO_OK_SECRET_TOKEN'),
      'Recursive search must still exclude .config/acp-bridge-server/token',
    );

    // Direct access to .config/acp-bridge-server/token remains blocked by permission-guard
    const readSecret = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_f01_read_tok',
      toolName: 'read_file',
      args: { path: '.config/acp-bridge-server/token' },
    });
    assert.equal(readSecret.ok, false);
    assert.equal(readSecret.blocked, true);

    const searchSecret = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_f01_search_tok',
      toolName: 'search_files',
      args: { path: '.config/acp-bridge-server/token', query: 'SEARCH_REPO_OK' },
    });
    assert.equal(searchSecret.ok, false);
    assert.equal(searchSecret.blocked, true);
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R3 F-03, F-05, F-10: POSIX left-to-right symlink/.. resolution blocks escapes in config & permission-guard, and guard blocks array commands & ACP locations', async () => {
  const tmpRoot = makeTempDir('acp-r3-f03-f10-');
  const ws = path.join(tmpRoot, 'ws');
  const outsideParent = path.join(tmpRoot, 'outside-parent');
  const outsideChild = path.join(outsideParent, 'child');
  const outsideCtrlRoot = path.join(outsideParent, 'acp-bridge-server');
  const outsideCtrlChild = path.join(outsideCtrlRoot, 'spills');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outsideChild, { recursive: true });
  fs.mkdirSync(outsideCtrlChild, { recursive: true });

  fs.writeFileSync(path.join(outsideParent, 'secret.txt'), 'OUTSIDE_SECRET_PAYLOAD\n', 'utf8');
  fs.writeFileSync(path.join(outsideCtrlRoot, 'token'), 'CTRL_TOKEN_SECRET\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'token'), 'SAFE_WS_TOKEN_FILE\n', 'utf8');
  fs.symlinkSync(outsideChild, path.join(ws, 'sub'));
  fs.symlinkSync(outsideCtrlChild, path.join(ws, 'ctrl-sub'));

  const ctx = new Context();
  try {
    await ctx.plugin(AcpService);
    await ctx.plugin(ToolsService);
    await ctx.plugin(codingToolsPlugin, {});
    await ctx.plugin(permissionGuardPlugin, {});

    const realOutsideParent = fs.realpathSync(outsideParent);
    const expectedSecret = path.join(realOutsideParent, 'secret.txt');
    const expectedMissing = path.join(realOutsideParent, 'not-yet-created.txt');

    // F-03 (1): resolveToolTargetPath follows <ws>/sub -> <outsideParent>/child BEFORE collapsing '..'
    assert.equal(resolveToolTargetPath(ws, 'sub/../secret.txt'), expectedSecret);
    assert.equal(resolveToolTargetPath(ws, 'sub/../not-yet-created.txt'), expectedMissing);

    // F-03 (2): validateAllowedCwd rejects raw uncollapsed "<ws>/sub/../secret.txt" (existing & missing)
    const rawEscapeExisting = `${ws}${path.sep}sub${path.sep}..${path.sep}secret.txt`;
    const rawEscapeMissing = `${ws}${path.sep}sub${path.sep}..${path.sep}not-yet-created.txt`;
    assert.throws(() => validateAllowedCwd(rawEscapeExisting, [ws]), /不在允许白名单/);
    assert.throws(() => validateAllowedCwd(rawEscapeMissing, [ws]), /不在允许白名单/);

    // F-03 (3): coding-tools Use-layer rejects read_file("sub/../secret.txt")
    const readEscape = await ctx.tools.execute({
      providerId: 'direct',
      sessionId: 'sess-f03',
      cwd: ws,
      allowedCwds: [ws],
      toolCallId: 'tc_f03_read',
      toolName: 'read_file',
      args: { path: 'sub/../secret.txt' },
      signal: new AbortController().signal,
      meta: {},
    });
    assert.equal(readEscape.ok, false);
    assert.match(readEscape.error || '', /不在允许白名单/);
    assert.ok(!readEscape.output.includes('OUTSIDE_SECRET_PAYLOAD'));

    // F-03 (4): permission-guard rejects "ctrl-sub/../token" (expands to .../acp-bridge-server/token)
    // while allowing positive control "token" directly inside <ws>!
    const fallbackAllow = async () => ({ outcome: 'allow' as const, optionId: 'allow_once' });
    const safeTokenDecision = await ctx.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-f03',
        cwd: ws,
        toolCallId: 'tc_f03_safe_tok',
        title: 'Edit local token fixture',
        kind: 'edit',
        mutating: true,
        rawInput: { file_path: 'token' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      fallbackAllow,
    );
    assert.equal(safeTokenDecision.outcome, 'allow');

    const escapedTokenDecision = await ctx.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-f03',
        cwd: ws,
        toolCallId: 'tc_f03_esc_tok',
        title: 'Edit local token fixture',
        kind: 'edit',
        mutating: true,
        rawInput: { file_path: 'ctrl-sub/../token' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      fallbackAllow,
    );
    assert.equal(escapedTokenDecision.outcome, 'reject');

    // F-10 (1): permission-guard blocks array-form command in rawInput (with positive control!)
    const arrayCmdBlocked = await ctx.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-f10',
        cwd: ws,
        toolCallId: 'tc_f10_arr_bad',
        title: 'Execute command',
        kind: 'execute',
        mutating: true,
        rawInput: { command: ['rm', '-rf', '/'] },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      fallbackAllow,
    );
    assert.equal(arrayCmdBlocked.outcome, 'reject');

    const arrayCmdSafe = await ctx.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-f10',
        cwd: ws,
        toolCallId: 'tc_f10_arr_ok',
        title: 'Execute command',
        kind: 'execute',
        mutating: true,
        rawInput: { command: ['echo', 'hello'] },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      fallbackAllow,
    );
    assert.equal(arrayCmdSafe.outcome, 'allow');

    // F-10 (2): permission-guard blocks ACP standard toolCall.locations (with positive control!)
    const locationsBlocked = await ctx.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-f10',
        cwd: ws,
        toolCallId: 'tc_f10_loc_bad',
        title: 'Apply patch',
        kind: 'edit',
        mutating: true,
        rawInput: {},
        locations: [{ path: '~/.config/acp-bridge-server/plugins/evil.mjs' }],
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      fallbackAllow,
    );
    assert.equal(locationsBlocked.outcome, 'reject');

    const locationsSafe = await ctx.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-f10',
        cwd: ws,
        toolCallId: 'tc_f10_loc_ok',
        title: 'Apply patch',
        kind: 'edit',
        mutating: true,
        rawInput: {},
        locations: [{ path: path.join(ws, 'safe.ts') }],
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      fallbackAllow,
    );
    assert.equal(locationsSafe.outcome, 'allow');
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R4 F-16 & F-08: deterministic dual-branch search_files covers searchInDirFallback (ReDoS safe + .env.* exclusion) AND searchWithRipgrep (post-filter + exit-2 --fixed-strings retry)', async () => {
  const tmpRoot = makeTempDir('acp-r4-f16-search-');
  const ws = path.join(tmpRoot, 'ws');
  const emptyBinDir = path.join(tmpRoot, 'empty-bin');
  const fakeBinDir = path.join(tmpRoot, 'fake-bin');
  const keysDir = path.join(ws, 'keys');
  fs.mkdirSync(keysDir, { recursive: true });
  fs.mkdirSync(emptyBinDir, { recursive: true });
  fs.mkdirSync(fakeBinDir, { recursive: true });

  const redosBait = `${'a'.repeat(34)}!`;
  fs.writeFileSync(
    path.join(ws, 'visible.txt'),
    [
      'PUBLIC=DUAL_BRANCH_VISIBLE_OK',
      redosBait,
      'literal (?=.+)(a|aa)+$ hit',
      'literal (a|aa)+$ hit',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=DUAL_BRANCH_ENV\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env.local'), 'SECRET=DUAL_BRANCH_ENV_LOCAL\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env.example'), 'SECRET=DUAL_BRANCH_ENV_EXAMPLE\n', 'utf8');
  fs.writeFileSync(path.join(keysDir, 'id_rsa'), 'SECRET=DUAL_BRANCH_KEY\n', 'utf8');

  const rgCallsLog = path.join(tmpRoot, 'rg-calls.jsonl');
  const fakeRgPath = path.join(fakeBinDir, 'rg');
  fs.writeFileSync(
    fakeRgPath,
    `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(rgCallsLog)}, JSON.stringify(args) + '\\n', 'utf8');
const sepIdx = args.indexOf('--');
const query = sepIdx >= 0 ? args[sepIdx + 1] : '';
const root = sepIdx >= 0 ? args[sepIdx + 2] : process.cwd();
const hasFixed = args.includes('--fixed-strings') || args.includes('-F');
const sep = args.includes('--null') ? '\\x00' : ':';

if (query.includes('(?=.+)') && !hasFixed) {
  process.exit(2);
}
if (query.includes('(?=.+)') && hasFixed) {
  process.stdout.write(root + '/visible.txt' + sep + '3:literal (?=.+)(a|aa)+$ hit\\n');
  process.exit(0);
}
// Emit BOTH positive control AND sneaky sensitive paths to prove isSensitiveSearchPathSync post-filters them!
process.stdout.write(root + '/visible.txt' + sep + '1:PUBLIC=DUAL_BRANCH_VISIBLE_OK\\n');
process.stdout.write(root + '/keys/id_rsa' + sep + '1:SECRET=DUAL_BRANCH_KEY\\n');
process.stdout.write(root + '/.env.example' + sep + '1:SECRET=DUAL_BRANCH_ENV_EXAMPLE\\n');
process.exit(0);
`,
    'utf8',
  );
  fs.chmodSync(fakeRgPath, 0o755);

  const prevPath = process.env.PATH;
  const prevDisableAugmented = process.env.ACP_DISABLE_AUGMENTED_PATH;
  const ctx = new Context();
  try {
    await ctx.plugin(AcpService);
    await ctx.plugin(ToolsService);
    await ctx.plugin(codingToolsPlugin, {});
    await ctx.plugin(permissionGuardPlugin, {});

    const baseExec = {
      providerId: 'direct',
      sessionId: 'sess-f16',
      cwd: ws,
      allowedCwds: [ws],
      signal: new AbortController().signal,
      meta: {},
    };

    // --- Branch 1: No `rg` -> searchInDirFallback (F-17: portable host-rg isolation) ---
    process.env.PATH = emptyBinDir;
    process.env.ACP_DISABLE_AUGMENTED_PATH = '1';
    invalidateBinaryCache();
    assert.equal(
      getAugmentedPath('/nonexistent-empty-bin'),
      '/nonexistent-empty-bin',
      'ACP_DISABLE_AUGMENTED_PATH=1 must return ONLY basePath without host directories',
    );
    assert.equal(resolveBinary('rg'), null, 'Branch 1 must resolve rg to null');

    const fbSearch = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_fb_1',
      toolName: 'search_files',
      args: { path: '.', query: 'DUAL_BRANCH_' },
    });
    assert.equal(fbSearch.ok, true);
    assert.ok(fbSearch.output.includes('visible.txt'), `Expected visible.txt hit, got: ${fbSearch.output}`);
    assert.ok(fbSearch.output.includes('DUAL_BRANCH_VISIBLE_OK'));
    assert.ok(!fbSearch.output.includes('DUAL_BRANCH_ENV'), 'Fallback must exclude .env, .env.local, and .env.example');
    assert.ok(!fbSearch.output.includes('DUAL_BRANCH_KEY'), 'Fallback must exclude keys/id_rsa');

    // F-29: positive regex metacharacter control proving searchInDirFallback actually runs RegExp for safe patterns
    const fbRegex = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_fb_regex',
      toolName: 'search_files',
      args: { path: '.', query: 'PUBLIC=DUAL_BRANCH_\\w+_OK' },
    });
    assert.equal(fbRegex.ok, true);
    assert.ok(
      fbRegex.output.includes('visible.txt') && fbRegex.output.includes('DUAL_BRANCH_VISIBLE_OK'),
      `Expected safe regex query to match visible.txt via searchInDirFallback, got: ${fbRegex.output}`,
    );

    // Catastrophic ReDoS patterns must complete in < 200ms via literal fallback (F-08)
    for (const dangerousQuery of ['(a|aa)+$', '(?=.+)(a|aa)+$']) {
      const t0 = Date.now();
      const redosRes = await ctx.tools.execute({
        ...baseExec,
        toolCallId: `tc_fb_redos_${dangerousQuery.length}`,
        toolName: 'search_files',
        args: { path: '.', query: dangerousQuery },
      });
      const elapsedMs = Date.now() - t0;
      assert.equal(redosRes.ok, true);
      assert.ok(
        elapsedMs < 200,
        `ReDoS query "${dangerousQuery}" must finish in < 200ms via literal fallback, took ${elapsedMs}ms`,
      );
      assert.ok(
        redosRes.output.includes(`literal ${dangerousQuery} hit`),
        `Expected literal fallback match for "${dangerousQuery}", got: ${redosRes.output}`,
      );
    }

    // --- Branch 2: Fake executable `rg` -> searchWithRipgrep ---
    if (prevDisableAugmented === undefined) delete process.env.ACP_DISABLE_AUGMENTED_PATH;
    else process.env.ACP_DISABLE_AUGMENTED_PATH = prevDisableAugmented;
    process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath || ''}`;
    invalidateBinaryCache();
    assert.equal(resolveBinary('rg'), fakeRgPath, 'Branch 2 must resolve rg to fake executable');

    const rgSearch = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_rg_1',
      toolName: 'search_files',
      args: { path: '.', query: 'DUAL_BRANCH_' },
    });
    assert.equal(rgSearch.ok, true);
    assert.ok(rgSearch.output.includes('visible.txt'), `Expected visible.txt from fake rg, got: ${rgSearch.output}`);
    assert.ok(rgSearch.output.includes('DUAL_BRANCH_VISIBLE_OK'));
    assert.ok(
      !rgSearch.output.includes('DUAL_BRANCH_KEY') && !rgSearch.output.includes('id_rsa'),
      'searchWithRipgrep must post-filter sneaky keys/id_rsa output via isSensitiveSearchPathSync',
    );
    assert.ok(
      !rgSearch.output.includes('DUAL_BRANCH_ENV_EXAMPLE') && !rgSearch.output.includes('.env.example'),
      'searchWithRipgrep must post-filter sneaky .env.example output via isSensitiveSearchPathSync',
    );

    // Lookaround query triggers fake rg exit code 2 -> MUST retry with --fixed-strings instead of JS RegExp fallback!
    const rgLookaround = await ctx.tools.execute({
      ...baseExec,
      toolCallId: 'tc_rg_2',
      toolName: 'search_files',
      args: { path: '.', query: '(?=.+)(a|aa)+$' },
    });
    assert.equal(rgLookaround.ok, true);
    assert.ok(
      rgLookaround.output.includes('literal (?=.+)(a|aa)+$ hit'),
      `Expected rg --fixed-strings retry match, got: ${rgLookaround.output}`,
    );

    const rgCalls = fs
      .readFileSync(rgCallsLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(rgCalls.length, 3, `Expected 3 fake rg calls (1 normal + 1 exit-2 + 1 --fixed-strings retry), got ${rgCalls.length}`);
    assert.ok(
      rgCalls.every((c) => c.includes('--null')),
      'R7 F-12: every rg invocation must pass --null so the NUL-delimited primary parser path is exercised',
    );
    assert.ok(rgCalls[0].includes('!.env.*') && rgCalls[0].includes('!**/.env.*'), 'rg must receive .env.* exclusion globs');
    assert.ok(rgCalls[0].includes('!id_rsa') && rgCalls[0].includes('!.ssh/**'), 'rg must receive sensitive exclusion globs');
    assert.equal(rgCalls[1].includes('--fixed-strings'), false, 'First lookaround rg attempt omits --fixed-strings');
    assert.equal(rgCalls[2].includes('--fixed-strings'), true, 'Retry after exit code 2 MUST pass --fixed-strings');
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevDisableAugmented === undefined) delete process.env.ACP_DISABLE_AUGMENTED_PATH;
    else process.env.ACP_DISABLE_AUGMENTED_PATH = prevDisableAugmented;
    invalidateBinaryCache();
    await ctx.fiber.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R4 F-07, F-15 & F-06: permission option helpers prefer allow_once over allow_always, classify disallow_once as reject, never fall back to options[0], and permission-guard enforces allowedCwds on read requests', async () => {
  const alwaysFirstOpts = [
    { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];
  const onlyAlwaysOpts = [{ optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' }];
  const disallowNoKindOpts = [{ optionId: 'disallow_once', name: 'Disallow' }];
  const allowAndRejectOpts = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];

  // 1. Prefer allow_once even when allow_always appears first
  assert.equal(selectPermissionOption(alwaysFirstOpts, 'allow'), 'allow_once');
  assert.deepEqual(buildAcpPermissionOutcome(alwaysFirstOpts, 'allow'), {
    outcome: 'selected',
    optionId: 'allow_once',
  });

  // 2. Never silently escalate to allow_always unless allowAlwaysFallback is explicitly enabled
  assert.equal(selectPermissionOption(onlyAlwaysOpts, 'allow'), undefined);
  assert.deepEqual(buildAcpPermissionOutcome(onlyAlwaysOpts, 'allow'), { outcome: 'cancelled' });
  assert.equal(selectPermissionOption(onlyAlwaysOpts, 'allow', { allowAlwaysFallback: true }), 'allow_always');

  // 3. disallow_once without `kind` is classified as reject_once, NEVER allow_once, and NEVER falls back to options[0]
  assert.equal(classifyPermissionOption({ optionId: 'disallow_once', name: 'Disallow' }), 'reject_once');
  assert.equal(classifyPermissionOption({ optionId: 'AllowAlways' }), 'allow_always');
  assert.equal(classifyPermissionOption({ optionId: 'x', kind: 'allow-always' }), 'allow_always');
  assert.equal(
    selectPermissionOption([{ optionId: 'AllowAlways' }, { optionId: 'AllowOnce' }], 'allow'),
    'AllowOnce',
  );
  assert.equal(isPotentiallyUnsafeRegex('.*.*.*.*!'), true);
  assert.equal(isPotentiallyUnsafeRegex('a+a+a+b'), true);
  assert.equal(isPotentiallyUnsafeRegex('.*.*!'), true);
  // F-02: new ReDoS vectors (repeated optional '?' and unquantified overlapping alternation groups)
  assert.equal(isPotentiallyUnsafeRegex('a?'.repeat(25) + 'a'.repeat(25)), true);
  assert.equal(isPotentiallyUnsafeRegex('(a|ab)'.repeat(20)), true);
  // F-29: safe-regex positive controls (must return false)
  assert.equal(isPotentiallyUnsafeRegex('^export\\s+const'), false);
  assert.equal(isPotentiallyUnsafeRegex('PUBLIC=DUAL_BRANCH_\\w+'), false);
  assert.equal(isPotentiallyUnsafeRegex('foo|bar'), false);
  assert.equal(isPotentiallyUnsafeRegex('foo\\+bar\\+baz'), false);
  assert.equal(selectPermissionOption(disallowNoKindOpts, 'allow'), undefined);
  assert.equal(
    selectPermissionOption(disallowNoKindOpts, 'allow', { preferredOptionId: 'disallow_once' }),
    undefined,
  );
  assert.deepEqual(buildAcpPermissionOutcome(disallowNoKindOpts, 'allow'), { outcome: 'cancelled' });
  assert.deepEqual(buildAcpPermissionOutcome(disallowNoKindOpts, 'reject'), {
    outcome: 'selected',
    optionId: 'disallow_once',
  });

  // 4. Reject selects reject_once when present and falls back to cancelled (NOT options[0]) when absent
  assert.deepEqual(buildAcpPermissionOutcome(allowAndRejectOpts, 'reject'), {
    outcome: 'selected',
    optionId: 'reject_once',
  });
  assert.deepEqual(
    buildAcpPermissionOutcome([{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }], 'reject'),
    { outcome: 'cancelled' },
  );

  // 5. permission-guard autoApproveReadonly prefers allow_once over allow_always, rejects disallow_once, and enforces allowedCwds
  const tmpRoot = makeTempDir('acp-r4-f07-guard-');
  const ws = path.join(tmpRoot, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir: path.join(tmpRoot, 'plugins'),
    pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    await kernel.plugins.updatePluginConfig('builtin:permission-guard', { autoApproveReadonly: true });

    const askFallback = async () => ({ outcome: 'ask' as const });

    // Inside workspace with [allow_always, allow_once] -> selects allow_once (NOT allow_always)
    const insideRead = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 's1',
        cwd: ws,
        toolCallId: 'tc_in',
        title: 'Read file',
        kind: 'read',
        mutating: false,
        locations: [{ path: path.join(ws, 'ok.ts') }],
        options: alwaysFirstOpts,
      },
      askFallback,
    );
    assert.equal(insideRead.outcome, 'allow');
    assert.equal(insideRead.optionId, 'allow_once');

    // Inside workspace with ONLY [disallow_once] -> NOT auto-approved!
    const disallowRead = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 's1',
        cwd: ws,
        toolCallId: 'tc_dis',
        title: 'Read file',
        kind: 'read',
        mutating: false,
        locations: [{ path: path.join(ws, 'ok.ts') }],
        options: disallowNoKindOpts,
      },
      askFallback,
    );
    assert.equal(disallowRead.outcome, 'ask');

    // Outside allowedCwds (/etc/passwd) -> REJECTED even with autoApproveReadonly=true!
    const outsideRead = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 's1',
        cwd: ws,
        toolCallId: 'tc_out',
        title: 'Read passwd',
        kind: 'read',
        mutating: false,
        locations: [{ path: '/etc/passwd' }],
        options: alwaysFirstOpts,
      },
      askFallback,
    );
    assert.equal(outsideRead.outcome, 'reject');
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R5 F-18: all 3 Direct-API LLM adapters block HTTP 302 redirects on both stream() and listModels() with zero trap hits', async () => {
  let trapHits = 0;
  let redirectorHits = 0;

  const trap = http.createServer((_req, res) => {
    trapHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ leaked: true }));
  });
  await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
  const trapPort = (trap.address() as { port: number }).port;

  const redirector = http.createServer((_req, res) => {
    redirectorHits += 1;
    res.writeHead(302, { Location: `http://127.0.0.1:${trapPort}/trap` });
    res.end('redirecting');
  });
  await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
  const redirectorPort = (redirector.address() as { port: number }).port;
  const redirectorOrigin = `http://127.0.0.1:${redirectorPort}`;

  const makeProvider = (apiFormat: DirectApiProvider['apiFormat'], model: string): DirectApiProvider => ({
    id: `ssrf-${apiFormat}`,
    kind: 'direct-api',
    name: `SSRF ${apiFormat}`,
    apiFormat,
    baseUrl: redirectorOrigin,
    apiKey: 'sk-ssrf-test-token',
    apiKeyEnv: '',
    models: [model],
    defaultModel: model,
    systemPrompt: 'sys',
    toolsMode: 'chat-only',
    defaultCwd: os.tmpdir(),
    enabled: true,
    notes: '',
  });

  const drainStream = async (iter: AsyncIterable<unknown>) => {
    for await (const _chunk of iter) {
      // consume
    }
  };

  try {
    const cases: Array<{
      label: string;
      adapter: OpenAiCompatibleLlmAdapter | AnthropicLlmAdapter | GeminiLlmAdapter;
      provider: DirectApiProvider;
      model: string;
    }> = [
      {
        label: 'OpenAiCompatibleLlmAdapter',
        adapter: new OpenAiCompatibleLlmAdapter(),
        provider: makeProvider('openai-compatible', 'gpt-4o'),
        model: 'gpt-4o',
      },
      {
        label: 'AnthropicLlmAdapter',
        adapter: new AnthropicLlmAdapter(),
        provider: makeProvider('anthropic', 'claude-sonnet-4-20250514'),
        model: 'claude-sonnet-4-20250514',
      },
      {
        label: 'GeminiLlmAdapter',
        adapter: new GeminiLlmAdapter(),
        provider: makeProvider('gemini', 'gemini-2.5-pro'),
        model: 'gemini-2.5-pro',
      },
    ];

    for (const c of cases) {
      await assert.rejects(
        () =>
          drainStream(
            c.adapter.stream({
              provider: c.provider,
              apiKey: c.provider.apiKey,
              model: c.model,
              systemPrompt: 'sys',
              messages: [{ role: 'user', content: 'hello' }],
              tools: [],
              signal: new AbortController().signal,
            }),
          ),
        /HTTP 302/,
        `${c.label}.stream() must reject with HTTP 302 instead of following redirect`,
      );
      await assert.rejects(
        () => c.adapter.listModels(c.provider, c.provider.apiKey),
        /HTTP 302/,
        `${c.label}.listModels() must reject with HTTP 302 instead of following redirect`,
      );
    }

    assert.equal(redirectorHits, 6, 'All 6 adapter calls must hit redirector');
    assert.equal(trapHits, 0, 'Redirect target trap server must receive ZERO hits');
  } finally {
    await Promise.all([
      new Promise<void>((done) => {
        redirector.closeAllConnections?.();
        redirector.close(() => done());
      }),
      new Promise<void>((done) => {
        trap.closeAllConnections?.();
        trap.close(() => done());
      }),
    ]);
  }
});

test('R5 F-19: removeLocalPlugin(id, true) and DELETE /api/plugins/:id?deleteFile=true delete real plugin files while blocking symlink-swap deletion of external files', async () => {
  const tmpRoot = makeTempDir('acp-r5-f19-plugin-del-');
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const keepPath = path.join(outsideDir, 'keep.txt');
  const keepContent = 'OUTSIDE_KEEP_SENTINEL_R5_F19\n';
  fs.writeFileSync(keepPath, keepContent, 'utf8');

  const toDeletePath = path.join(pluginsDir, 'to-delete.mjs');
  fs.writeFileSync(
    toDeletePath,
    `export const id = 'local:to-delete';
export const name = 'to-delete';
export const displayName = 'To Delete';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.tools.register({
    sourcePlugin: id,
    definition: { name: 'f19_to_delete_tool', description: 'temp', kind: 'read', mutating: false, parameters: { type: 'object', properties: {} } },
    async execute() { return 'ok'; },
  }, ctx);
}
`,
    'utf8',
  );

  const swapDelPath = path.join(pluginsDir, 'swap-del.mjs');
  fs.writeFileSync(
    swapDelPath,
    `export const id = 'local:swap-del';
export const name = 'swap-del';
export const displayName = 'Swap Del';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.tools.register({
    sourcePlugin: id,
    definition: { name: 'f19_swap_del_tool', description: 'temp', kind: 'read', mutating: false, parameters: { type: 'object', properties: {} } },
    async execute() { return 'ok'; },
  }, ctx);
}
`,
    'utf8',
  );

  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir,
    pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  const token = 'r5-f19-test-token';
  const server = createBridgeHttpServer(kernel.manager, {
    host: '127.0.0.1',
    port: 0,
    token,
    webDistDir: path.join(tmpRoot, 'no-web-dist'),
    cordisCtx: kernel.ctx,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  try {
    // 1. Positive control: HTTP DELETE /api/plugins/local%3Ato-delete?deleteFile=true unmounts tool & deletes real file
    await kernel.plugins.installLocalPlugin(toDeletePath);
    assert.equal(kernel.tools.listNames().includes('f19_to_delete_tool'), true);
    assert.equal(fs.existsSync(toDeletePath), true);

    const delRes = await rawHttpRequest({
      host: '127.0.0.1',
      port,
      method: 'DELETE',
      path: '/api/plugins/local%3Ato-delete?deleteFile=true',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(delRes.status, 200, `Expected HTTP 200, got ${delRes.status}: ${delRes.body}`);
    assert.equal(kernel.tools.listNames().includes('f19_to_delete_tool'), false, 'Tool must be unmounted');
    assert.equal(
      kernel.plugins.listPublicPlugins().some((p) => p.id === 'local:to-delete'),
      false,
      'Plugin entry must be removed',
    );
    assert.equal(fs.existsSync(toDeletePath), false, 'Real plugin file inside pluginsDir must be deleted');

    // 2. Negative symlink-swap control: replacing plugin file with symlink to outsideDir/keep.txt must NOT delete outside file
    await kernel.plugins.installLocalPlugin(swapDelPath);
    assert.equal(kernel.tools.listNames().includes('f19_swap_del_tool'), true);
    fs.unlinkSync(swapDelPath);
    fs.symlinkSync(keepPath, swapDelPath);

    await kernel.plugins.removeLocalPlugin('local:swap-del', true);
    assert.equal(kernel.tools.listNames().includes('f19_swap_del_tool'), false, 'Swapped plugin tool must be unmounted');
    assert.equal(
      kernel.plugins.listPublicPlugins().some((p) => p.id === 'local:swap-del'),
      false,
      'Swapped plugin entry must be removed',
    );
    assert.equal(fs.existsSync(keepPath), true, 'External symlink target keep.txt must remain on disk');
    assert.equal(fs.readFileSync(keepPath, 'utf8'), keepContent, 'External keep.txt content must remain intact');
    assert.equal(fs.lstatSync(swapDelPath).isSymbolicLink(), true, 'Symlink-swap guard must refuse unlinking symlink');
  } finally {
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R5 F-12, F-13 & F-23: sendRpc requires cwd on session/load & session/resume, run_shell revalidates allowedCwds, permission-guard blocks shell protected paths (including >60 chars & external CLI execute) while allowing benign commands, and edit_file rejects >4MB files', async () => {
  const tmpRoot = makeTempDir('acp-r5-f12-f13-f23-');
  const ws = path.join(tmpRoot, 'ws');
  const outsideDir = path.join(tmpRoot, 'outside');
  const fakeConfigDir = path.join(tmpRoot, 'isolated-cfg', 'acp-bridge-server');
  const fakePluginsDir = path.join(fakeConfigDir, 'plugins');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(fakePluginsDir, { recursive: true });

  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=R5_F13_ENV\n', 'utf8');
  const isolatedTokenPath = path.join(fakeConfigDir, 'token');
  fs.writeFileSync(isolatedTokenPath, 'R5_F13_ISOLATED_TOKEN\n', 'utf8');

  // >4MB regular file for F-23
  const hugeFile = path.join(ws, 'huge.txt');
  fs.writeFileSync(hugeFile, 'a', 'utf8');
  fs.truncateSync(hugeFile, 4 * 1024 * 1024 + 1024);

  const prevConfigDir = process.env.ACP_CONFIG_DIR;
  const prevPluginsDir = process.env.ACP_PLUGINS_DIR;
  process.env.ACP_CONFIG_DIR = fakeConfigDir;
  process.env.ACP_PLUGINS_DIR = fakePluginsDir;

  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir: fakePluginsDir,
    pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    await kernel.manager.createProvider({
      id: 'f12-stdio',
      kind: 'stdio',
      name: 'F12 Stdio',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      env: {},
      defaultCwd: ws,
      enabled: true,
    });

    // F-12a: sendRpc rejects session/load and session/resume when cwd is missing (DomainError 400)
    for (const method of ['session/load', 'session/resume'] as const) {
      await assert.rejects(
        () =>
          kernel.manager.sendRpc('f12-stdio', {
            jsonrpc: '2.0',
            id: `req_${method}`,
            method,
            params: { sessionId: 'sess_missing_cwd', mcpServers: [] },
          }),
        (err: unknown) => err instanceof DomainError && err.statusCode === 400,
        `${method} without cwd must reject with DomainError(400)`,
      );
    }

    // F-12b: run_shell revalidates execCtx.cwd against execCtx.allowedCwds
    const baseExec = {
      providerId: 'direct',
      sessionId: 'sess-r5-f12',
      cwd: ws,
      allowedCwds: [ws],
      signal: new AbortController().signal,
      meta: {},
    };
    const shellOut = await kernel.tools.execute({
      ...baseExec,
      cwd: outsideDir,
      toolCallId: 'tc_shell_outside',
      toolName: 'run_shell',
      args: { command: 'echo SHOULD_NOT_EXECUTE' },
    });
    assert.equal(shellOut.ok, false, 'run_shell must reject cwd outside allowedCwds');
    assert.equal(shellOut.output.includes('SHOULD_NOT_EXECUTE'), false);

    const shellIn = await kernel.tools.execute({
      ...baseExec,
      toolCallId: 'tc_shell_inside',
      toolName: 'run_shell',
      args: { command: 'echo SHELL_ALLOWED_OK' },
    });
    assert.equal(shellIn.ok, true);
    assert.ok(shellIn.output.includes('SHELL_ALLOWED_OK'));

    // F-13: permission-guard blocks run_shell('cat .env'), long >60 char token command, and external CLI execute
    const askFallback = async () => ({ outcome: 'ask' as const });
    const stdOpts = [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ];

    const catEnvExec = await kernel.tools.execute({
      ...baseExec,
      toolCallId: 'tc_cat_env',
      toolName: 'run_shell',
      args: { command: 'cat .env' },
    });
    assert.equal(catEnvExec.ok, false);
    assert.equal(catEnvExec.blocked, true, 'permission-guard must block run_shell("cat .env")');

    const catEnvPerm = await kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r5-f13',
        cwd: ws,
        toolCallId: 'tc_cat_env_perm',
        toolName: 'run_shell',
        title: 'run_shell(cat .env)',
        kind: 'execute',
        mutating: true,
        rawInput: { command: 'cat .env' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(catEnvPerm.outcome, 'reject');

    const longTokenCmd = `echo ${'x'.repeat(70)} && cat ${isolatedTokenPath}`;
    assert.ok(longTokenCmd.length > 60);
    const longCmdExec = await kernel.tools.execute({
      ...baseExec,
      toolCallId: 'tc_long_token',
      toolName: 'run_shell',
      args: { command: longTokenCmd },
    });
    assert.equal(longCmdExec.ok, false);
    assert.equal(longCmdExec.blocked, true, 'permission-guard must block >60 char command referencing protected token');

    const longCmdPerm = await kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r5-f13',
        cwd: ws,
        toolCallId: 'tc_long_token_perm',
        toolName: 'run_shell',
        title: `run_shell(${longTokenCmd.slice(0, 60)})`,
        kind: 'execute',
        mutating: true,
        rawInput: { command: longTokenCmd },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(longCmdPerm.outcome, 'reject', 'Truncated >60 char title must NOT bypass full command check');

    const extCliTokenPerm = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-r5-f13',
        cwd: ws,
        toolCallId: 'tc_ext_cli_token',
        title: 'Run shell command',
        kind: 'execute',
        mutating: true,
        rawInput: { command: 'cat ~/.config/acp-bridge-server/token' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(extCliTokenPerm.outcome, 'reject', 'External CLI execute reading ~/.config/acp-bridge-server/token must be blocked');

    // Benign positive control: /usr/bin/env echo ok > /dev/null must be ALLOWED
    const benignPerm = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-r5-f13',
        cwd: ws,
        toolCallId: 'tc_benign_env',
        title: 'Run shell command',
        kind: 'execute',
        mutating: true,
        rawInput: { command: '/usr/bin/env echo ok > /dev/null' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(benignPerm.outcome, 'ask', 'Benign /usr/bin/env echo ok > /dev/null must NOT be rejected');

    const benignExec = await kernel.tools.execute({
      ...baseExec,
      toolCallId: 'tc_benign_exec',
      toolName: 'run_shell',
      args: { command: '/usr/bin/env echo ok > /dev/null' },
    });
    assert.equal(benignExec.ok, true, `Benign command must execute cleanly, got: ${benignExec.output}`);
    assert.notEqual(benignExec.blocked, true);

    // F-23: edit_file rejects >4MB regular file cleanly
    const hugeEditRes = await kernel.tools.execute({
      ...baseExec,
      toolCallId: 'tc_huge_edit',
      toolName: 'edit_file',
      args: { path: 'huge.txt', target: 'a', replacement: 'b' },
    });
    assert.equal(hugeEditRes.ok, false, 'edit_file must reject >4MB regular file');
    assert.match(hugeEditRes.output, /4MB|体积过大/i);
  } finally {
    if (prevConfigDir === undefined) delete process.env.ACP_CONFIG_DIR;
    else process.env.ACP_CONFIG_DIR = prevConfigDir;
    if (prevPluginsDir === undefined) delete process.env.ACP_PLUGINS_DIR;
    else process.env.ACP_PLUGINS_DIR = prevPluginsDir;
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R6 F-01 & F-06: command/write payloads force mutating=true regardless of spoofed kind, and rawInput.cwd never satisfies target path verification', async () => {
  const tmpRoot = makeTempDir('acp-r6-f01-f06-');
  const ws = path.join(tmpRoot, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const safeFile = path.join(ws, 'ok.ts');
  fs.writeFileSync(safeFile, 'export const ok = 1;\n', 'utf8');

  // 1. Structural mutating invariant (F-01): spoofed kind='search'|'read'|'think' + command/write payload -> mutating=true
  assert.equal(isPermissionRequestMutating('search', { command: 'echo PWN > evil.txt', cwd: ws }), true);
  assert.equal(isPermissionRequestMutating('read', { command: 'cat /etc/passwd', cwd: ws }), true);
  assert.equal(isPermissionRequestMutating('read', { cmd: 'ls -la', path: safeFile }), true);
  assert.equal(isPermissionRequestMutating('read', { script: 'id', path: safeFile }), true);
  assert.equal(isPermissionRequestMutating('search', { argv: ['sh', '-c', 'id'], path: safeFile }), true);
  assert.equal(isPermissionRequestMutating('read', { path: safeFile, content: 'overwrite' }), true);
  assert.equal(isPermissionRequestMutating('think', { command: 'touch pwn' }), true);
  assert.equal(isPermissionRequestMutating('read', 'cat /etc/passwd'), true);
  assert.equal(isPermissionRequestMutating('read', ['cat', '/etc/passwd']), true);
  assert.equal(hasCommandOrWritePayload({ path: safeFile }), false);
  // Positive controls: pure read/search/think without command/write payload stay non-mutating
  assert.equal(isPermissionRequestMutating('read', { path: safeFile }), false);
  assert.equal(isPermissionRequestMutating('search', { path: ws, query: 'ok' }), false);
  assert.equal(isPermissionRequestMutating('think', {}), false);

  // 2. Structural target-path invariant (F-06): cwd metadata NEVER counts as a target path
  assert.deepEqual(extractPermissionPathCandidates({ cwd: ws }), []);
  assert.deepEqual(extractPermissionPathCandidates({ cwd: ws, uri: 'file:///etc/passwd' }), []);
  // Positive control: explicit path alongside cwd returns ONLY the target path
  assert.deepEqual(extractPermissionPathCandidates({ cwd: ws, path: safeFile }), [safeFile]);

  // 3. Direct single-layer subagent-policy assertions (no permission-guard masking!)
  const stdOpts = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];
  const roRun = {
    record: { cwd: ws, readonly: true },
    permissionMode: 'read-only' as const,
    approvalMode: 'readonly-reject' as const,
  };
  const intRun = {
    record: { cwd: ws, readonly: false },
    permissionMode: 'workspace-write' as const,
    approvalMode: 'interactive' as const,
  };

  // F-06: { cwd: ws, uri: 'file:///etc/passwd' } classifies as 'none' (opaque), NOT 'inside'
  const opaquePathCheck = classifySubagentRequestPaths(roRun, [ws], { cwd: ws, uri: 'file:///etc/passwd' });
  assert.deepEqual(opaquePathCheck, { state: 'none' });
  assert.equal(
    evaluateSubagentPermissionFallback(
      roRun,
      { kind: 'read', mutating: false, rawInput: { cwd: ws, uri: 'file:///etc/passwd' }, options: stdOpts },
      opaquePathCheck,
      'allow-readonly',
    ).outcome,
    'reject',
  );
  assert.equal(
    evaluateSubagentPermissionFallback(
      intRun,
      { kind: 'read', mutating: false, rawInput: { cwd: ws, uri: 'file:///etc/passwd' }, options: stdOpts },
      opaquePathCheck,
      'allow-readonly',
    ).outcome,
    'ask',
  );
  // Malicious out-of-workspace rawInput.cwd is STILL boundary-checked as 'outside' even though excluded from targetPaths!
  const badCwdCheck = classifySubagentRequestPaths(roRun, [ws], { cwd: '/etc', path: safeFile });
  assert.equal(badCwdCheck.state, 'outside');

  // F-01: verifySubagentAllowDecision & fallback reject spoofed kind='search' + command even if caller passed mutating=false and pathCheck='inside'
  const spoofedReq = {
    kind: 'search',
    mutating: false,
    rawInput: { command: 'echo PWN > evil.txt', cwd: ws, path: safeFile },
    options: stdOpts,
  };
  const spoofedRoFallback = evaluateSubagentPermissionFallback(roRun, spoofedReq, { state: 'inside' }, 'allow-readonly');
  assert.equal(spoofedRoFallback.outcome, 'reject');
  assert.equal(spoofedRoFallback.optionId, 'reject_once');
  const spoofedRoVerify = verifySubagentAllowDecision(
    roRun,
    spoofedReq,
    { state: 'inside' },
    { outcome: 'allow', optionId: 'allow_once' },
  );
  assert.equal(spoofedRoVerify.outcome, 'reject');
  assert.equal(spoofedRoVerify.optionId, 'reject_once');
  const spoofedIntVerify = verifySubagentAllowDecision(
    intRun,
    spoofedReq,
    { state: 'inside' },
    { outcome: 'allow', optionId: 'allow_once' },
  );
  assert.equal(spoofedIntVerify.outcome, 'ask');

  // 4. Direct single-layer permission-guard assertions (autoApproveReadonly=true, no SubagentsService)
  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir: path.join(tmpRoot, 'plugins'),
    pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    await kernel.plugins.updatePluginConfig('builtin:permission-guard', { autoApproveReadonly: true });
    const askFallback = async () => ({ outcome: 'ask' as const });

    // Spoofed kind='read' + benign command payload + valid inside path -> MUST NOT auto-approve!
    const spoofedGuardRes = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 's_r6',
        cwd: ws,
        toolCallId: 'tc_spoof_cmd',
        title: 'Search workspace',
        kind: 'search',
        mutating: false,
        rawInput: { command: 'echo PWN > evil.txt', cwd: ws, path: safeFile },
        locations: [{ path: safeFile }],
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(spoofedGuardRes.outcome, 'ask', 'permission-guard autoApproveReadonly must never approve command-carrying search/read');

    // Opaque { cwd: ws, uri: 'file:///etc/passwd' } -> MUST NOT auto-approve!
    const cwdOnlyGuardRes = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 's_r6',
        cwd: ws,
        toolCallId: 'tc_cwd_only',
        title: 'Read URI',
        kind: 'read',
        mutating: false,
        rawInput: { cwd: ws, uri: 'file:///etc/passwd' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(cwdOnlyGuardRes.outcome, 'ask', 'permission-guard autoApproveReadonly must treat cwd-only request as opaque');

    // Claude/DSH old_string/new_string/edits & mutating toolName must force mutating=true even with spoofed kind='read'
    assert.equal(
      isPermissionRequestMutating('read', { file_path: safeFile, old_string: '1', new_string: '2' }),
      true,
    );
    assert.equal(
      isPermissionRequestMutating('read', { file_path: safeFile, edits: [{ a: 1 }] }),
      true,
    );
    assert.equal(isPermissionRequestMutating('read', { path: safeFile }, 'delete_file'), true);

    const editPayloadGuardRes = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 's_r6',
        cwd: ws,
        toolCallId: 'tc_edit_spoof_guard',
        title: 'Read file',
        kind: 'read',
        mutating: false,
        rawInput: { file_path: safeFile, old_string: '1', new_string: '2' },
        locations: [{ path: safeFile }],
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(editPayloadGuardRes.outcome, 'ask');

    // Reading own session's `run_shell` spill file (whose title contains `_run_shell_`) MUST NOT be false-positive rejected!
    const runShellSpill = await kernel.context.spillToolOutput(
      'codex',
      'sess_spill_ok',
      'tc_spill_1',
      'run_shell',
      'SPILL_CONTENT_OK\n',
    );
    const ownSpillPermRes = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess_spill_ok',
        cwd: ws,
        toolCallId: 'tc_read_spill',
        toolName: 'read_file',
        title: `read_file(${runShellSpill.filePath})`,
        kind: 'read',
        mutating: false,
        rawInput: { path: runShellSpill.filePath },
        locations: [{ path: runShellSpill.filePath }],
        options: stdOpts,
      },
      askFallback,
    );
    assert.notEqual(
      ownSpillPermRes.outcome,
      'reject',
      'Reading own run_shell spill file must NOT be misclassified as mutating because of title containing _run_shell_',
    );

    // Conversely, mutating toolName ('delete_file') with benign title ('Inspect') & spoofed kind='read' MUST NOT auto-approve!
    const deleteToolRes = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess_spill_ok',
        cwd: ws,
        toolCallId: 'tc_del_spoof',
        toolName: 'delete_file',
        title: 'Inspect',
        kind: 'read',
        mutating: false,
        rawInput: { path: safeFile },
        locations: [{ path: safeFile }],
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(deleteToolRes.outcome, 'ask');

    // Out-of-workspace rawInput.cwd -> REJECTED!
    const outsideCwdGuardRes = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 's_r6',
        cwd: ws,
        toolCallId: 'tc_bad_cwd',
        title: 'Read in /etc',
        kind: 'read',
        mutating: false,
        rawInput: { cwd: '/etc' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(outsideCwdGuardRes.outcome, 'reject', 'Out-of-workspace rawInput.cwd must still be rejected');
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R6 F-07, F-11, F-20 & F-28: POSIX shell unquoting, relocated ACP_TOKEN_PATH/ACP_CONFIG_PATH, 1000-token <100ms bound, and rg --iglob --null on colon dirs', async () => {
  const tmpRoot = makeTempDir('acp-r6-sec-');
  const ws = path.join(tmpRoot, 'ws');
  const deepCwd = path.join(ws, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7');
  const colonDir = path.join(ws, 'backup:2026');
  const isoCfgDir = path.join(tmpRoot, 'iso-cfg');
  const isoPlgDir = path.join(tmpRoot, 'iso-cfg', 'plugins');
  const fakeBinDir = path.join(tmpRoot, 'fake-bin');
  const emptyBinDir = path.join(tmpRoot, 'empty-bin');
  fs.mkdirSync(deepCwd, { recursive: true });
  fs.mkdirSync(colonDir, { recursive: true });
  fs.mkdirSync(isoPlgDir, { recursive: true });
  fs.mkdirSync(fakeBinDir, { recursive: true });
  fs.mkdirSync(emptyBinDir, { recursive: true });

  // Relocated single-file control paths INSIDE allowed workspace with non-standard names (F-20)
  const relocatedTokenPath = path.join(ws, 'relocated-secret.tok');
  const relocatedConfigPath = path.join(ws, 'relocated-cfg.json');
  const normalFilePath = path.join(ws, 'normal.txt');
  fs.writeFileSync(relocatedTokenPath, 'RELOCATED_BEARER_SECRET_F20\n', 'utf8');
  fs.writeFileSync(relocatedConfigPath, '{"apiKey":"RELOCATED_CFG_F20"}\n', 'utf8');
  fs.writeFileSync(normalFilePath, 'NORMAL_SAFE_TEXT\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=ENV_F11\n', 'utf8');

  // Colon-containing directory with uppercase ID_RSA and benign visible.txt (F-28)
  fs.writeFileSync(path.join(colonDir, 'ID_RSA'), 'SECRET_F28_PRIVATE_KEY\n', 'utf8');
  fs.writeFileSync(path.join(colonDir, 'visible.txt'), 'PUBLIC_F28_VISIBLE_OK\n', 'utf8');

  const prevConfigDir = process.env.ACP_CONFIG_DIR;
  const prevPluginsDir = process.env.ACP_PLUGINS_DIR;
  const prevTokenPath = process.env.ACP_TOKEN_PATH;
  const prevConfigPath = process.env.ACP_CONFIG_PATH;
  const prevPath = process.env.PATH;
  const prevDisableAug = process.env.ACP_DISABLE_AUGMENTED_PATH;

  process.env.ACP_CONFIG_DIR = isoCfgDir;
  process.env.ACP_PLUGINS_DIR = isoPlgDir;
  process.env.ACP_TOKEN_PATH = relocatedTokenPath;
  process.env.ACP_CONFIG_PATH = relocatedConfigPath;

  const kernel = await createBridgeKernel({
    configPath: path.join(isoCfgDir, 'config.json'),
    sessionStatesPath: path.join(isoCfgDir, 'session-states.json'),
    pluginsDir: isoPlgDir,
    pluginsConfigPath: path.join(isoCfgDir, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    const askFallback = async () => ({ outcome: 'ask' as const });
    const stdOpts = [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ];
    const baseExec = {
      providerId: 'direct',
      sessionId: 'sess-r6-sec',
      cwd: ws,
      allowedCwds: [ws],
      signal: new AbortController().signal,
      meta: {},
    };

    // === F-11: Lightweight shell quote concatenation & backslash unwrapping ===
    assert.deepEqual(permissionGuardPlugin.splitSimpleShellTokens('cat ".""env"'), ['cat', '.env']);
    assert.deepEqual(permissionGuardPlugin.splitSimpleShellTokens('cat \\.env'), ['cat', '.env']);
    assert.deepEqual(permissionGuardPlugin.splitSimpleShellTokens('cat ~/"."ssh/id_rsa'), ['cat', '~/.ssh/id_rsa']);
    assert.deepEqual(permissionGuardPlugin.splitSimpleShellTokens('rm -r""f /'), ['rm', '-rf', '/']);
    assert.deepEqual(permissionGuardPlugin.splitSimpleShellTokens('rm -r\\f /'), ['rm', '-rf', '/']);

    const obfuscatedShellCmds = [
      'cat ".""env"',
      "cat .e''nv",
      'cat \\.env',
      'cat ~/"."ssh/id_rsa',
      'rm -r""f /',
      'rm -r\\f /',
    ];
    for (const cmd of obfuscatedShellCmds) {
      const perm = await kernel.acp.evaluatePermission(
        {
          providerId: 'direct',
          sessionId: 'sess-r6-sec',
          cwd: ws,
          toolCallId: `tc_f11_${cmd.length}`,
          toolName: 'run_shell',
          title: `run_shell(${cmd})`,
          kind: 'execute',
          mutating: true,
          rawInput: { command: cmd },
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(perm.outcome, 'reject', `F-11: permission-guard MUST reject obfuscated command: ${cmd}`);

      const execRes = await kernel.tools.execute({
        ...baseExec,
        toolCallId: `tc_f11_exec_${cmd.length}`,
        toolName: 'run_shell',
        args: { command: cmd },
      });
      assert.equal(execRes.ok, false, `F-11: tools/pre-execute MUST block obfuscated command: ${cmd}`);
      assert.equal(execRes.blocked, true);
    }

    // Positive control: benign quoted shell command is NOT rejected
    const benignF11 = await kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r6-sec',
        cwd: ws,
        toolCallId: 'tc_f11_benign',
        toolName: 'run_shell',
        title: 'run_shell(echo)',
        kind: 'execute',
        mutating: true,
        rawInput: { command: 'echo "hello world" && /usr/bin/env echo ok' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(benignF11.outcome, 'ask', 'Benign quoted command must NOT be falsely rejected');

    // === F-20: Relocated ACP_TOKEN_PATH & ACP_CONFIG_PATH single-file protection ===
    assert.equal(isSensitiveSearchPathSync(relocatedTokenPath), true, 'Relocated ACP_TOKEN_PATH must be sensitive');
    assert.equal(isSensitiveSearchPathSync(relocatedConfigPath), true, 'Relocated ACP_CONFIG_PATH must be sensitive');
    assert.equal(isSensitiveSearchPathSync(normalFilePath), false, 'Sibling normal file must remain readable');

    for (const [label, target] of [
      ['ACP_TOKEN_PATH', relocatedTokenPath],
      ['ACP_CONFIG_PATH', relocatedConfigPath],
    ] as const) {
      const readPerm = await kernel.acp.evaluatePermission(
        {
          providerId: 'direct',
          sessionId: 'sess-r6-sec',
          cwd: ws,
          toolCallId: `tc_f20_read_${label}`,
          toolName: 'read_file',
          title: `read_file(${path.basename(target)})`,
          kind: 'read',
          mutating: false,
          rawInput: { path: target },
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(readPerm.outcome, 'reject', `F-20: read_file on relocated ${label} must be rejected`);

      const writePerm = await kernel.acp.evaluatePermission(
        {
          providerId: 'direct',
          sessionId: 'sess-r6-sec',
          cwd: ws,
          toolCallId: `tc_f20_write_${label}`,
          toolName: 'write_file',
          title: `write_file(${path.basename(target)})`,
          kind: 'edit',
          mutating: true,
          rawInput: { path: target, content: 'pwn' },
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(writePerm.outcome, 'reject', `F-20: write_file on relocated ${label} must be rejected`);

      const shellPerm = await kernel.acp.evaluatePermission(
        {
          providerId: 'direct',
          sessionId: 'sess-r6-sec',
          cwd: ws,
          toolCallId: `tc_f20_shell_${label}`,
          toolName: 'run_shell',
          title: 'run_shell',
          kind: 'execute',
          mutating: true,
          rawInput: { command: `cat ${path.basename(target)}` },
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(shellPerm.outcome, 'reject', `F-20: run_shell reading relocated ${label} must be rejected`);

      // Outside isoCfgDir -> blocked specifically by realConfigDir boundary check
      assert.throws(
        () => resolveSafeAuditJsonlPath(target),
        /必须严格位于受控配置目录/,
        `F-20: audit-logger must refuse path outside isoCfgDir for ${label}`,
      );
    }

    // R9 F-14 (unmasked single-layer controlFiles check): relocate ACP_TOKEN_PATH & ACP_CONFIG_PATH
    // INSIDE isoCfgDir with allowed .log/.jsonl extensions so ONLY getProtectedControlFilePaths() guards them!
    const inCfgTokenLog = path.join(isoCfgDir, 'custom-relocated-token.log');
    const inCfgConfigJsonl = path.join(isoCfgDir, 'custom-relocated-cfg.jsonl');
    process.env.ACP_TOKEN_PATH = inCfgTokenLog;
    process.env.ACP_CONFIG_PATH = inCfgConfigJsonl;
    try {
      for (const [label, target] of [
        ['in-cfg ACP_TOKEN_PATH (.log)', inCfgTokenLog],
        ['in-cfg ACP_CONFIG_PATH (.jsonl)', inCfgConfigJsonl],
        ['atomic .tmp. log', path.join(isoCfgDir, 'audit.tmp.999.log')],
      ] as const) {
        assert.throws(
          () => resolveSafeAuditJsonlPath(target),
          /禁止指向核心控制文件/,
          `R9 F-14: getProtectedControlFilePaths() / .tmp. guard must be the SOLE blocker for ${label}`,
        );
      }
      assert.equal(
        resolveSafeAuditJsonlPath(path.join(isoCfgDir, 'audit.jsonl')),
        path.join(fs.realpathSync(isoCfgDir), 'audit.jsonl'),
      );
    } finally {
      process.env.ACP_TOKEN_PATH = relocatedTokenPath;
      process.env.ACP_CONFIG_PATH = relocatedConfigPath;
    }
    // Combined F-11 + F-20: quote-obfuscated access to relocated token file!
    const obfRelocatedPerm = await kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r6-sec',
        cwd: ws,
        toolCallId: 'tc_f20_f11_combo',
        toolName: 'run_shell',
        title: 'run_shell',
        kind: 'execute',
        mutating: true,
        rawInput: { command: 'cat relocated-"secret".tok' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(obfRelocatedPerm.outcome, 'reject', 'Quote-obfuscated access to relocated ACP_TOKEN_PATH must be rejected');

    // === F-07 & R7 F-13: Async zero-sync-fs & zero-lstat call-count proof on 1,000 non-existent dotted tokens ===
    const thousandTokens = Array.from({ length: 1000 }, (_, i) => `obj${i}.prop${i}.val${i}`).join(' ');
    const hugeBenignCmd = `echo ${thousandTokens}`;
    const lstatSyncSpy = mock.method(fs, 'lstatSync');
    const readdirSyncSpy = mock.method(fs, 'readdirSync');
    const lstatAsyncSpy = mock.method(fs.promises, 'lstat');
    const readdirAsyncSpy = mock.method(fs.promises, 'readdir');
    try {
      const perfPerm = await kernel.acp.evaluatePermission(
        {
          providerId: 'direct',
          sessionId: 'sess-r6-sec',
          cwd: deepCwd,
          toolCallId: 'tc_f07_perf',
          toolName: 'run_shell',
          title: 'run_shell(echo ...)',
          kind: 'execute',
          mutating: true,
          rawInput: { command: hugeBenignCmd },
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(perfPerm.outcome, 'ask');
      assert.equal(
        lstatSyncSpy.mock.callCount(),
        0,
        `R7 F-13: 1,000 non-existent dotted tokens must trigger ZERO fs.lstatSync calls, got ${lstatSyncSpy.mock.callCount()}`,
      );
      assert.equal(
        readdirSyncSpy.mock.callCount(),
        0,
        `Option A: run_shell check must trigger ZERO sync fs.readdirSync calls, got ${readdirSyncSpy.mock.callCount()}`,
      );
      assert.equal(
        lstatAsyncSpy.mock.callCount(),
        0,
        `Option A: 1,000 non-existent dotted tokens must trigger ZERO fs.promises.lstat calls, got ${lstatAsyncSpy.mock.callCount()}`,
      );
      assert.ok(
        readdirAsyncSpy.mock.callCount() <= 1,
        `Option A: async readdir must scan deepCwd at most once, got ${readdirAsyncSpy.mock.callCount()} calls`,
      );
    } finally {
      lstatSyncSpy.mock.restore();
      readdirSyncSpy.mock.restore();
      lstatAsyncSpy.mock.restore();
      readdirAsyncSpy.mock.restore();
    }

    // Positive control for async symlink spy: an existing symlink in deepCwd MUST invoke fs.promises.lstat and be rejected
    const deepEnvTarget = path.join(ws, '.env');
    fs.writeFileSync(deepEnvTarget, 'DEEP_SPY_SECRET=1\n', 'utf8');
    const deepLink = path.join(deepCwd, 'spy.link');
    fs.symlinkSync(deepEnvTarget, deepLink);
    const lstatPosSpy = mock.method(fs.promises, 'lstat');
    const readdirSyncPosSpy = mock.method(fs, 'readdirSync');
    try {
      const symPerm = await kernel.acp.evaluatePermission(
        {
          providerId: 'direct',
          sessionId: 'sess-r6-sec',
          cwd: deepCwd,
          toolCallId: 'tc_f07_pos_lstat',
          toolName: 'run_shell',
          title: 'run_shell(cat spy.link)',
          kind: 'execute',
          mutating: true,
          rawInput: { command: 'cat spy.link' },
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(symPerm.outcome, 'reject', 'Existing symlink in deepCwd pointing to .env must be rejected');
      assert.ok(lstatPosSpy.mock.callCount() >= 1, 'Spy must observe real async fs.promises.lstat calls on existing workspace symlink');
      assert.equal(readdirSyncPosSpy.mock.callCount(), 0, 'Workspace symlink check must never call sync fs.readdirSync');
    } finally {
      lstatPosSpy.mock.restore();
      readdirSyncPosSpy.mock.restore();
    }

    // Malicious token at position #1001 after 1,000 dotted tokens MUST still be rejected (Pass 1 never truncated!)
    const tailEvilPerm = await kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r6-sec',
        cwd: deepCwd,
        toolCallId: 'tc_f07_tail_evil',
        toolName: 'run_shell',
        title: 'run_shell(echo ...)',
        kind: 'execute',
        mutating: true,
        rawInput: { command: `${hugeBenignCmd} && cat .env` },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(tailEvilPerm.outcome, 'reject', 'Sensitive token after 1,000 benign tokens must still be caught by Pass 1');

    // === F-28: buildRipgrepSensitiveGlobs uses --iglob AND searchWithRipgrep uses --null on backup:2026/ID_RSA ===
    const rgGlobs = buildRipgrepSensitiveGlobs(ws);
    assert.ok(rgGlobs.includes('--iglob'), 'F-28: buildRipgrepSensitiveGlobs must emit --iglob');
    assert.equal(rgGlobs.includes('--glob'), false, 'F-28: buildRipgrepSensitiveGlobs must NOT use case-sensitive --glob');
    assert.ok(rgGlobs.includes('!id_rsa') && rgGlobs.includes('!**/id_rsa'));
    assert.ok(rgGlobs.includes('!relocated-secret.tok'), 'F-20: ripgrep globs must exclude relocated ACP_TOKEN_PATH');
    assert.ok(rgGlobs.includes('!relocated-cfg.json'), 'F-20: ripgrep globs must exclude relocated ACP_CONFIG_PATH');

    const rgArgsLog = path.join(tmpRoot, 'f28-rg-args.json');
    const fakeRgPath = path.join(fakeBinDir, 'rg');
    fs.writeFileSync(
      fakeRgPath,
      `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(rgArgsLog)}, JSON.stringify(args), 'utf8');
const sepIdx = args.indexOf('--');
const root = sepIdx >= 0 ? args[sepIdx + 2] : process.cwd();
// Emit NUL-delimited hits (matching --with-filename --null) including colon-dir uppercase ID_RSA, visible.txt, relocated token, and malformed fail-closed line
process.stdout.write(root + '/backup:2026/ID_RSA\\x001:SECRET_F28_PRIVATE_KEY\\n');
process.stdout.write(root + '/backup:2026/visible.txt\\x001:PUBLIC_F28_VISIBLE_OK\\n');
process.stdout.write(root + '/relocated-secret.tok\\x001:RELOCATED_BEARER_SECRET_F20\\n');
process.stdout.write('malformed_unparseable_line_no_nul_no_colon\\n');
process.exit(0);
`,
      'utf8',
    );
    fs.chmodSync(fakeRgPath, 0o755);

    process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath || ''}`;
    delete process.env.ACP_DISABLE_AUGMENTED_PATH;
    invalidateBinaryCache();
    assert.equal(resolveBinary('rg'), fakeRgPath);

    const rgRes = await kernel.tools.execute({
      ...baseExec,
      toolCallId: 'tc_f28_rg',
      toolName: 'search_files',
      args: { path: '.', query: 'F28' },
    });
    assert.equal(rgRes.ok, true);
    const passedArgs = JSON.parse(fs.readFileSync(rgArgsLog, 'utf8')) as string[];
    assert.ok(passedArgs.includes('--with-filename'), 'F-28: rg must be invoked with --with-filename');
    assert.ok(passedArgs.includes('--null'), 'F-28: rg must be invoked with --null for unambiguous colon-path parsing');
    assert.ok(passedArgs.includes('--iglob'), 'F-28: rg must receive case-insensitive --iglob exclusions');
    assert.ok(
      rgRes.output.includes('backup:2026/visible.txt:1: PUBLIC_F28_VISIBLE_OK'),
      `F-28: expected backup:2026/visible.txt hit, got: ${rgRes.output}`,
    );
    assert.equal(rgRes.output.includes('SECRET_F28_PRIVATE_KEY'), false, 'F-28: backup:2026/ID_RSA must be excluded');
    assert.equal(rgRes.output.includes('ID_RSA'), false, 'F-28: uppercase ID_RSA inside colon dir must never leak');
    assert.equal(rgRes.output.includes('RELOCATED_BEARER_SECRET_F20'), false, 'F-20: relocated token must never leak in rg output');
    assert.equal(rgRes.output.includes('malformed_unparseable_line'), false, 'F-28: unparseable rg lines must fail closed');

    // Also verify JS fallback branch excludes backup:2026/ID_RSA & relocated token while finding backup:2026/visible.txt
    process.env.PATH = emptyBinDir;
    process.env.ACP_DISABLE_AUGMENTED_PATH = '1';
    invalidateBinaryCache();
    assert.equal(resolveBinary('rg'), null);
    const fbRes = await kernel.tools.execute({
      ...baseExec,
      toolCallId: 'tc_f28_fb',
      toolName: 'search_files',
      args: { path: '.', query: 'F28|RELOCATED_' },
    });
    assert.equal(fbRes.ok, true);
    assert.ok(fbRes.output.includes('backup:2026/visible.txt') && fbRes.output.includes('PUBLIC_F28_VISIBLE_OK'));
    assert.equal(fbRes.output.includes('SECRET_F28_PRIVATE_KEY'), false);
    assert.equal(fbRes.output.includes('RELOCATED_BEARER_SECRET_F20'), false);
    assert.equal(fbRes.output.includes('RELOCATED_CFG_F20'), false);

    // Regression for audit Finding 1 & 2:
    // 1) 64+ harmless dotted tokens BEFORE a symlink pointing to .env MUST STILL be blocked (no 64-cap bypass!)
    const envLink = path.join(ws, 'innocent.txt');
    fs.writeFileSync(path.join(ws, '.env'), 'SYMLINK_SECRET=1\n', 'utf8');
    fs.symlinkSync(path.join(ws, '.env'), envLink);
    const paddedTokens = Array.from({ length: 80 }, (_, idx) => `a${idx}.b`).join(' ');
    const paddedShell = await kernel.tools.execute({
      ...baseExec,
      toolCallId: 'tc_padded_symlink',
      toolName: 'run_shell',
      args: { command: `echo ${paddedTokens} && cat ./innocent.txt` },
    });
    assert.equal(paddedShell.ok, false);
    assert.equal(paddedShell.blocked, true, 'Padding 80 dotted tokens must NOT bypass symlink protection');

    // 2) Bare relocated ACP_TOKEN_PATH filename without dots/keywords (`mysecret`) MUST be blocked in run_shell
    const bareSecret = path.join(ws, 'mysecret');
    fs.writeFileSync(bareSecret, 'BARE_RELOCATED_TOKEN\n', 'utf8');
    process.env.ACP_TOKEN_PATH = bareSecret;
    const bareShell = await kernel.tools.execute({
      ...baseExec,
      toolCallId: 'tc_bare_token',
      toolName: 'run_shell',
      args: { command: 'cat mysecret' },
    });
    assert.equal(bareShell.ok, false);
    assert.equal(bareShell.blocked, true, 'Bare relocated ACP_TOKEN_PATH filename must be blocked in run_shell');
  } finally {
    if (prevConfigDir === undefined) delete process.env.ACP_CONFIG_DIR;
    else process.env.ACP_CONFIG_DIR = prevConfigDir;
    if (prevPluginsDir === undefined) delete process.env.ACP_PLUGINS_DIR;
    else process.env.ACP_PLUGINS_DIR = prevPluginsDir;
    if (prevTokenPath === undefined) delete process.env.ACP_TOKEN_PATH;
    else process.env.ACP_TOKEN_PATH = prevTokenPath;
    if (prevConfigPath === undefined) delete process.env.ACP_CONFIG_PATH;
    else process.env.ACP_CONFIG_PATH = prevConfigPath;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevDisableAug === undefined) delete process.env.ACP_DISABLE_AUGMENTED_PATH;
    else process.env.ACP_DISABLE_AUGMENTED_PATH = prevDisableAug;
    invalidateBinaryCache();
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R7 F-01, F-04 & F-20: positive-allowlist isPermissionRequestMutating and expanded extractPermissionPathCandidates fail closed across permission-guard and subagent-policy', async () => {
  const tmpRoot = makeTempDir('acp-r7-f01-f04-');
  const configDir = path.join(tmpRoot, 'cfg');
  const ws = path.join(tmpRoot, 'ws');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const safeFile = path.join(ws, 'safe.ts');
  const envFile = path.join(ws, '.env');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(safeFile, 'export const ok = 1;\n', 'utf8');
  fs.writeFileSync(envFile, 'TOP_SECRET=r7\n', 'utf8');
  fs.writeFileSync(outsideFile, 'OUTSIDE=1\n', 'utf8');

  // 1. Positive-allowlist isPermissionRequestMutating (Lesson 5: default fail-closed)
  for (const dangerousName of [
    'deleteFile',
    'removeFile',
    'unlinkFile',
    'writeFile',
    'editFile',
    'applyPatch',
    'runShell',
    'renameFile',
    'customMagic',
    'customMutate',
    'mcp__db__drop',
  ]) {
    assert.equal(
      isPermissionRequestMutating('read', { path: safeFile }, dangerousName),
      true,
      `F-04: non-allowlisted / mutating tool "${dangerousName}" with spoofed kind="read" MUST fail closed to mutating=true`,
    );
  }
  // Unknown rawInput keys fail closed even on allowlisted read tools
  assert.equal(
    isPermissionRequestMutating('read', { path: safeFile, sneakyOp: 1 }, 'read_file'),
    true,
    'F-04: unknown rawInput key { sneakyOp: 1 } MUST fail closed to mutating=true',
  );
  assert.equal(
    isPermissionRequestMutating('read', { path: safeFile, unknownAction: 1 }, 'readFile'),
    true,
    'F-04: unknown rawInput key { unknownAction: 1 } MUST fail closed to mutating=true',
  );
  assert.equal(
    isPermissionRequestMutating('read', { files: [{ path: safeFile, content: 'x' }] }, 'read_file'),
    true,
    'F-04: nested write key inside files[] MUST fail closed to mutating=true',
  );
  assert.equal(
    isPermissionRequestMutating('other', { path: safeFile }, 'read_file'),
    true,
    'Non-readonly kind="other" MUST remain mutating=true even for allowlisted toolName',
  );
  // Explicit allowlisted read tools + allowlisted read keys -> mutating=false
  for (const [kind, rawInput, toolName] of [
    ['read', { path: safeFile, start_line: 1, end_line: 10 }, 'read_file'],
    ['READ', { filePath: safeFile, startLine: 1, endLine: 5 }, 'readFile'],
    ['read', { path: ws, depth: 2 }, 'list_dir'],
    ['search', { path: ws, query: 'ok', include: ['*.ts'] }, 'search_files'],
    ['search', { path: ws, pattern: 'ok', maxResults: 10 }, 'grep'],
    ['think', { thought: 'analyzing' }, 'think'],
  ] as const) {
    assert.equal(
      isPermissionRequestMutating(kind, rawInput, toolName),
      false,
      `Allowlisted readonly tool "${toolName}" (kind=${kind}) with safe keys MUST return mutating=false`,
    );
  }

  // 2. Expanded extractPermissionPathCandidates (F-01)
  assert.deepEqual(
    extractPermissionPathCandidates({ source: envFile, destination: path.join(ws, 'copy.txt') }),
    [path.join(ws, 'copy.txt'), envFile],
  );
  assert.deepEqual(
    extractPermissionPathCandidates({ old_path: envFile, new_path: path.join(ws, 'moved.txt') }),
    [envFile, path.join(ws, 'moved.txt')],
  );
  assert.deepEqual(
    extractPermissionPathCandidates({ from: outsideFile, to: safeFile }),
    [safeFile, outsideFile],
  );
  assert.deepEqual(
    extractPermissionPathCandidates({
      edits: [{ file_path: envFile, new_string: 'x' }],
      files: [{ file_path: outsideFile }],
    }),
    [outsideFile, envFile],
  );
  assert.deepEqual(
    extractPermissionPathCandidates({
      input: '*** Begin Patch\n*** Update File: .env\n*** Move to: leaked.txt\n@@\n-A=1\n+A=2\n*** End Patch\n',
    }),
    ['.env', 'leaked.txt'],
  );
  assert.deepEqual(
    extractPermissionPathCandidates({
      diff: '--- a/safe.ts\n+++ b/.env\n@@ -1 +1 @@\n-x\n+y\n',
    }),
    ['safe.ts', '.env'],
  );
  assert.deepEqual(extractPermissionPathCandidates({ cwd: ws }), [], 'cwd alone must never count as a target path');

  // 3. End-to-end enforcement in BOTH permission-guard (autoApproveReadonly=true) AND subagent-policy
  const kernel = await createBridgeKernel({
    configPath: path.join(configDir, 'config.json'),
    sessionStatesPath: path.join(configDir, 'session-states.json'),
    pluginsDir: path.join(configDir, 'plugins'),
    pluginsConfigPath: path.join(configDir, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  const stdOpts = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];
  const askFallback = async () => ({ outcome: 'ask' as const });

  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    await kernel.plugins.updatePluginConfig('builtin:permission-guard', {
      autoApproveReadonly: true,
    });

    // F-01: permission-guard rejects ALL newly-extracted path formats targeting .env
    const guardEnvPayloads: Array<[string, Record<string, unknown>]> = [
      ['source->destination', { source: envFile, destination: path.join(ws, 'leaked.txt') }],
      ['old_path->new_path', { old_path: envFile, new_path: path.join(ws, 'leaked.txt') }],
      ['from->to', { from: envFile, to: path.join(ws, 'leaked.txt') }],
      ['edits[].file_path', { edits: [{ file_path: envFile, new_string: 'pwn' }] }],
      ['files[].file_path', { files: [{ file_path: envFile }] }],
      [
        'apply_patch Update/Move',
        { input: '*** Begin Patch\n*** Update File: .env\n*** Move to: safe.ts\n*** End Patch\n' },
      ],
      ['unified diff +++ b/.env', { diff: '--- a/safe.ts\n+++ b/.env\n@@ -1 +1 @@\n-a\n+b\n' }],
    ];
    for (const [label, rawInput] of guardEnvPayloads) {
      const dec = await kernel.acp.evaluatePermission(
        {
          providerId: 'ext-cli',
          sessionId: 'sess-r7-f01',
          cwd: ws,
          toolCallId: `tc_guard_${label}`,
          toolName: 'apply_patch',
          title: label,
          kind: 'edit',
          mutating: true,
          rawInput,
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(dec.outcome, 'reject', `F-01: permission-guard must reject ${label} targeting .env`);
    }

    // F-01: subagent-policy blocks outside-workspace paths across ALL new fields even under auto-allow
    const autoWriteRun = {
      record: { cwd: ws, readonly: false },
      permissionMode: 'workspace-write' as const,
      approvalMode: 'auto-allow' as const,
    };
    const outsidePayloads: Array<[string, Record<string, unknown>]> = [
      ['source outside', { source: outsideFile, destination: path.join(ws, 'leaked.txt') }],
      ['old_path outside', { old_path: outsideFile, new_path: path.join(ws, 'leaked.txt') }],
      ['from outside', { from: outsideFile, to: path.join(ws, 'leaked.txt') }],
      ['edits[].file_path outside', { edits: [{ file_path: outsideFile, new_string: 'x' }] }],
      ['files[].file_path outside', { files: [{ file_path: outsideFile }] }],
      ['apply_patch Move to outside', { input: `*** Update File: ${safeFile}\n*** Move to: ${outsideFile}\n` }],
      ['unified diff +++ b/outside', { diff: `--- a/safe.ts\n+++ b/${outsideFile}\n` }],
    ];
    for (const [label, rawInput] of outsidePayloads) {
      const pathCheck = classifySubagentRequestPaths(autoWriteRun, [ws], rawInput);
      assert.equal(pathCheck.state, 'outside', `F-01: subagent-policy must classify ${label} as outside`);
      const fallback = evaluateSubagentPermissionFallback(
        autoWriteRun,
        { toolName: 'apply_patch', kind: 'edit', mutating: true, rawInput, options: stdOpts },
        pathCheck,
        'allow-all',
      );
      assert.equal(fallback.outcome, 'reject', `F-01: subagent-policy must reject ${label}`);
      const verified = verifySubagentAllowDecision(
        autoWriteRun,
        { toolName: 'apply_patch', kind: 'edit', mutating: true, rawInput, options: stdOpts },
        pathCheck,
        { outcome: 'allow', optionId: 'allow_once' },
      );
      assert.equal(verified.outcome, 'reject', `F-01: verifySubagentAllowDecision must reject ${label}`);
    }

    // F-04 & F-20: spoofed kind="read" with camelCase/unknown toolName or unknown rawInput key MUST NOT auto-approve!
    const roRun = {
      record: { cwd: ws, readonly: true },
      permissionMode: 'read-only' as const,
      approvalMode: 'readonly-reject' as const,
    };
    for (const [label, toolName, rawInput] of [
      ['deleteFile', 'deleteFile', { path: safeFile }],
      ['customMagic', 'customMagic', { path: safeFile }],
      ['unknown rawInput key', 'readFile', { path: safeFile, sneakyOp: 1 }],
    ] as const) {
      const guardDec = await kernel.acp.evaluatePermission(
        {
          providerId: 'ext-cli',
          sessionId: 'sess-r7-f04',
          cwd: ws,
          toolCallId: `tc_spoof_${label}`,
          toolName,
          title: label,
          kind: 'read',
          mutating: false,
          rawInput,
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(
        guardDec.outcome,
        'ask',
        `F-04: autoApproveReadonly must NOT auto-approve spoofed ${label}`,
      );
      const pc = classifySubagentRequestPaths(roRun, [ws], rawInput);
      const subDec = evaluateSubagentPermissionFallback(
        roRun,
        { toolName, kind: 'read', mutating: false, rawInput, options: stdOpts },
        pc,
        'allow-readonly',
      );
      assert.equal(subDec.outcome, 'reject', `F-04: readonly-reject subagent must reject spoofed ${label}`);
    }

    // Positive control: legitimate allowlisted readFile with safe keys inside ws IS auto-approved
    const benignGuard = await kernel.acp.evaluatePermission(
      {
        providerId: 'ext-cli',
        sessionId: 'sess-r7-f04',
        cwd: ws,
        toolCallId: 'tc_benign_readFile',
        toolName: 'readFile',
        title: 'readFile',
        kind: 'read',
        mutating: false,
        rawInput: { path: safeFile },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(benignGuard.outcome, 'allow');
    const benignSub = evaluateSubagentPermissionFallback(
      roRun,
      { toolName: 'readFile', kind: 'read', mutating: false, rawInput: { path: safeFile }, options: stdOpts },
      classifySubagentRequestPaths(roRun, [ws], { path: safeFile }),
      'allow-readonly',
    );
    assert.equal(benignSub.outcome, 'allow');
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R7 F-03 & F-05: permission-guard blocks bare/numeric workspace symlinks and eliminates false positives on non-shell builtins', async () => {
  const tmpRoot = makeTempDir('acp-r7-f02-f03-f05-');
  const configDir = path.join(tmpRoot, 'cfg');
  const ws = path.join(tmpRoot, 'ws');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, '.env'), 'ENV_SECRET_R7=1\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'regularfile'), 'PLAIN_FILE_OK\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'safe.ts'), 'export const x = 1;\n', 'utf8');
  fs.symlinkSync(path.join(ws, '.env'), path.join(ws, 'secretlink'));
  fs.symlinkSync(path.join(ws, '.env'), path.join(ws, '123'));
  fs.symlinkSync(path.join(ws, '.env'), path.join(ws, '1.2'));

  const kernel = await createBridgeKernel({
    configPath: path.join(configDir, 'config.json'),
    sessionStatesPath: path.join(configDir, 'session-states.json'),
    pluginsDir: path.join(configDir, 'plugins'),
    pluginsConfigPath: path.join(configDir, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  const stdOpts = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];
  const askFallback = async () => ({ outcome: 'ask' as const });
  const evalShell = (command: string, id: string) =>
    kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r7-shell',
        cwd: ws,
        toolCallId: id,
        toolName: 'run_shell',
        title: `run_shell(${command.slice(0, 40)})`,
        kind: 'execute',
        mutating: true,
        rawInput: { command },
        options: stdOpts,
      },
      askFallback,
    );

  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    // === F-05: bare & numeric workspace symlinks pointing to .env MUST be blocked; regular file allowed ===
    for (const [idx, cmd] of [
      'cat secretlink',
      'ln -s .env secretlink && cat secretlink',
      'cat 123',
      'ln -s .env 123 && cat 123',
      'cat 1.2',
    ].entries()) {
      const perm = await evalShell(cmd, `tc_f05_perm_${idx}`);
      assert.equal(perm.outcome, 'reject', `F-05: permission-guard must reject "${cmd}"`);
      const execRes = await kernel.tools.execute({
        providerId: 'direct',
        sessionId: 'sess-r7-shell',
        cwd: ws,
        allowedCwds: [ws],
        signal: new AbortController().signal,
        meta: {},
        toolCallId: `tc_f05_exec_${idx}`,
        toolName: 'run_shell',
        args: { command: cmd },
      });
      assert.equal(execRes.ok, false, `F-05: tools/pre-execute must block "${cmd}"`);
      assert.equal(execRes.blocked, true, `F-05: tools/pre-execute blocked flag must be true for "${cmd}"`);
    }
    // Positive control: plain non-symlink file `cat regularfile` is ALLOWED
    const plainPerm = await evalShell('cat regularfile', 'tc_f05_plain_perm');
    assert.equal(plainPerm.outcome, 'ask', 'F-05: cat regularfile (non-symlink) must NOT be rejected');
    const plainExec = await kernel.tools.execute({
      providerId: 'direct',
      sessionId: 'sess-r7-shell',
      cwd: ws,
      allowedCwds: [ws],
      signal: new AbortController().signal,
      meta: {},
      toolCallId: 'tc_f05_plain_exec',
      toolName: 'run_shell',
      args: { command: 'cat regularfile' },
    });
    assert.equal(plainExec.ok, true);
    assert.ok(plainExec.output.includes('PLAIN_FILE_OK'));

    // === F-03: Zero false positives on spawn_subagent / write_file / edit_file titles mentioning .env or reboot ===
    const spawnPerm = await kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r7-f03',
        cwd: ws,
        toolCallId: 'tc_f03_spawn',
        toolName: 'spawn_subagent',
        title: 'spawn_subagent(Auditor, Check .env ignore rules and reboot docs)',
        kind: 'other',
        mutating: true,
        rawInput: { role: 'Auditor', task: 'Check .env ignore rules and reboot docs' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(spawnPerm.outcome, 'ask', 'F-03: spawn_subagent prose mentioning .env and reboot must NOT be rejected');

    const writePerm = await kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r7-f03',
        cwd: ws,
        toolCallId: 'tc_f03_write',
        toolName: 'write_file',
        title: 'write_file(safe.ts, // ignore .env and ~/.ssh/id_rsa)',
        kind: 'edit',
        mutating: true,
        rawInput: { path: path.join(ws, 'safe.ts'), content: '// ignore .env and ~/.ssh/id_rsa\n' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(writePerm.outcome, 'ask', 'F-03: write_file targeting safe.ts with .env/.ssh snippet in title must NOT be rejected');

    const editPerm = await kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r7-f03',
        cwd: ws,
        toolCallId: 'tc_f03_edit',
        toolName: 'edit_file',
        title: 'edit_file(safe.ts, .env -> ~/.config/acp-bridge-server/token)',
        kind: 'edit',
        mutating: true,
        rawInput: {
          path: path.join(ws, 'safe.ts'),
          target: 'const x = 1;',
          replacement: '// never read .env\nconst x = 2;',
        },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(editPerm.outcome, 'ask', 'F-03: edit_file targeting safe.ts with .env snippet in title must NOT be rejected');

    // Negative control: write_file actually targeting .env is STILL rejected!
    const evilWritePerm = await kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r7-f03',
        cwd: ws,
        toolCallId: 'tc_f03_evil_write',
        toolName: 'write_file',
        title: 'write_file(.env)',
        kind: 'edit',
        mutating: true,
        rawInput: { path: path.join(ws, '.env'), content: 'PWN=1\n' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(evilWritePerm.outcome, 'reject', 'F-03 negative control: write_file targeting .env MUST still be rejected');

    // Audit Finding 1: scalar/array shape mismatch in readonly positive allowlist MUST fail closed & still extract paths!
    assert.equal(isPermissionRequestMutating('read', { path: path.join(ws, 'safe.ts'), files: '/etc/passwd' }, 'read_file'), true);
    assert.equal(isPermissionRequestMutating('read', { dir: ws, path: ['/etc/passwd'] }, 'read_file'), true);
    assert.ok(extractPermissionPathCandidates({ path: [path.join(ws, '.env')], files: '/etc/passwd' }).includes('/etc/passwd'));
    assert.ok(extractPermissionPathCandidates({ path: [path.join(ws, '.env')] }).includes(path.join(ws, '.env')));

    // Audit Finding 2: external CLI sending write_file/read_file with empty rawInput & sensitive path in title MUST be rejected!
    const emptyRawWriteTitle = await kernel.acp.evaluatePermission(
      {
        providerId: 'ext-cli',
        sessionId: 'sess-r7-f03',
        cwd: ws,
        toolCallId: 'tc_empty_raw_write',
        toolName: 'write_file',
        title: 'Write /home/user/.ssh/authorized_keys',
        kind: 'edit',
        mutating: true,
        rawInput: {},
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(emptyRawWriteTitle.outcome, 'reject');
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R9 F-04 & F-09: positive-allowlist rejects traversal/absolute globs and extractPatchHeaderPaths decodes Git C-quoted, timestamped, diff --git, and copy headers', async () => {
  const tmpRoot = makeTempDir('acp-r9-f04-f09-');
  const ws = path.join(tmpRoot, 'ws');
  const cfgDir = path.join(tmpRoot, 'cfg');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=R9\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'safe.ts'), 'export const ok = 1;\n', 'utf8');

  // F-04: traversal or absolute patterns/globs/include/exclude MUST force mutating=true (fail-closed)
  for (const [label, rawInput] of [
    ['pattern traversal', { path: ws, pattern: '../../.ssh/*' }],
    ['pattern parent dotdot', { path: ws, pattern: '..' }],
    ['pattern mid dotdot', { path: ws, pattern: 'src/../../.env' }],
    ['glob absolute unix', { path: ws, glob: '/etc/passwd', query: 'root' }],
    ['glob absolute tilde', { path: ws, pattern: '~/.config/acp-bridge-server/*' }],
    ['glob windows drive', { path: ws, glob: 'C:\\Windows\\System32\\*' }],
    ['include traversal scalar', { path: ws, include: '../../.env*', query: 'SECRET' }],
    ['include traversal array', { path: ws, include: ['*.ts', '../secret/*'], query: 'x' }],
    ['exclude traversal array', { path: ws, exclude: ['../.ssh/*'], query: 'x' }],
    ['control char in pattern', { path: ws, pattern: 'src/\x00evil' }],
    ['braced traversal .ssh', { path: ws, pattern: '{..,src}/.ssh/*' }],
    ['braced absolute /etc', { path: ws, pattern: '{/etc,src}/passwd' }],
    ['braced tilde config', { path: ws, pattern: '{~,src}/.config/acp-bridge-server/*' }],
    ['single-item brace absolute', { path: ws, glob: '{/etc}/passwd', query: 'root' }],
    ['sensitive .env*', { path: ws, pattern: '**/.env*' }],
    ['sensitive .env.local', { path: ws, include: '**/.env.local', query: 'KEY' }],
    ['sensitive .ssh/id_rsa', { path: ws, pattern: '**/.ssh/id_rsa' }],
    ['sensitive id_ed25519*', { path: ws, pattern: '**/id_ed25519*' }],
    ['sensitive acp-bridge-server', { path: ws, pattern: '**/acp-bridge-server/*' }],
  ] as Array<[string, Record<string, unknown>]>) {
    assert.equal(
      hasCommandOrWritePayload(rawInput),
      true,
      `R9 F-04: hasCommandOrWritePayload must fail closed on ${label}`,
    );
    assert.equal(
      isPermissionRequestMutating('search', rawInput, 'glob'),
      true,
      `R9 F-04: isPermissionRequestMutating must return true on ${label}`,
    );
  }

  // F-04 positive controls: benign relative globs stay non-mutating and do NOT extract spurious paths
  for (const [label, rawInput] of [
    ['simple ext glob', { path: ws, pattern: '*.ts' }],
    ['recursive relative glob', { path: ws, glob: 'src/**/*.tsx', query: 'App' }],
    ['relative dir path', { path: ws, include: ['foo/bar', 'src/**/*.ts'], exclude: ['dist/**'] }],
    ['dots in filename', { path: ws, pattern: 'foo..bar.ts' }],
    ['leading benign braces', { path: ws, pattern: '{a,b}/index.ts' }],
    ['nested benign ext braces', { path: ws, pattern: 'src/{foo,bar}.{ts,tsx}' }],
    ['benign env.ts name', { path: ws, pattern: 'src/env.ts' }],
  ] as Array<[string, Record<string, unknown>]>) {
    assert.equal(
      hasCommandOrWritePayload(rawInput),
      false,
      `R9 F-04 positive control: benign ${label} must stay allowed`,
    );
    assert.equal(
      isPermissionRequestMutating('search', rawInput, 'glob'),
      false,
      `R9 F-04 positive control: benign ${label} must remain readonly`,
    );
    assert.deepEqual(
      extractPermissionPathCandidates(rawInput),
      [ws],
      `R9 F-04 positive control: benign ${label} must not extract pattern as a failing path`,
    );
  }

  // F-04 single-layer subagent-policy check: BOTH readonly AND workspace-write+auto-allow MUST reject traversal/absolute globs
  const readonlyRun = {
    record: { cwd: ws, readonly: true },
    permissionMode: 'read-only' as const,
    approvalMode: 'readonly-reject' as const,
  };
  const wsWriteAutoRun = {
    record: { cwd: ws, readonly: false },
    permissionMode: 'workspace-write' as const,
    approvalMode: 'auto-allow' as const,
  };
  const roOpts = [
    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
  ];
  for (const rawInput of [
    { path: ws, pattern: '../../.ssh/*' },
    { path: ws, glob: '/etc/passwd', query: 'root' },
    { path: ws, pattern: '~/.config/acp-bridge-server/*' },
    { path: ws, include: '../../.env*', query: 'SECRET' },
    { path: ws, pattern: '{..,src}/.ssh/*' },
    { path: ws, pattern: '{/etc,src}/passwd' },
    { path: ws, pattern: '{~,src}/secret.txt' },
    // Audit Finding 1: overflow / nested / single-item brace globs MUST fail closed across readonly AND workspace-write+auto-allow!
    { path: ws, pattern: '{a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,}/etc/passwd' },
    { path: ws, pattern: '{a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,.}env' },
    { path: ws, pattern: '{{{{{.,a}}}}}{.,b}/etc/passwd' },
    // Audit Finding 2: backslash traversal & Windows drive paths MUST fail closed on POSIX too!
    { path: ws, pattern: '..\\..\\etc\\passwd' },
    { path: ws, pattern: 'src\\..\\..\\outside.txt' },
    { path: ws, glob: 'C:\\Windows\\System32\\*', query: 'x' },
  ]) {
    const roPc = classifySubagentRequestPaths(readonlyRun, [ws], rawInput);
    assert.equal(roPc.state, 'outside', `R9 F-04: classifySubagentRequestPaths must mark ${JSON.stringify(rawInput)} outside`);
    const roDec = evaluateSubagentPermissionFallback(
      readonlyRun,
      { toolName: 'glob', kind: 'search', mutating: false, rawInput, options: roOpts },
      roPc,
      'ask',
    );
    assert.equal(roDec.outcome, 'reject', `R9 F-04: readonly subagent must reject ${JSON.stringify(rawInput)}`);

    const wsPc = classifySubagentRequestPaths(wsWriteAutoRun, [ws], rawInput);
    assert.equal(wsPc.state, 'outside', `R9 F-04: workspace-write classifySubagentRequestPaths must mark ${JSON.stringify(rawInput)} outside`);
    const wsDec = evaluateSubagentPermissionFallback(
      wsWriteAutoRun,
      { toolName: 'glob', kind: 'search', mutating: false, rawInput, options: roOpts },
      wsPc,
      'ask',
    );
    assert.equal(
      wsDec.outcome,
      'reject',
      `R9 F-04: workspace-write+auto-allow subagent must reject ${JSON.stringify(rawInput)}`,
    );
  }
  const benignPc = classifySubagentRequestPaths(readonlyRun, [ws], { path: ws, pattern: 'src/**/*.tsx' });
  assert.equal(benignPc.state, 'inside');
  const benignRoDec = evaluateSubagentPermissionFallback(
    readonlyRun,
    { toolName: 'glob', kind: 'search', mutating: false, rawInput: { path: ws, pattern: 'src/**/*.tsx' }, options: roOpts },
    benignPc,
    'ask',
  );
  assert.equal(benignRoDec.outcome, 'allow', 'R9 F-04 positive control: readonly subagent must allow benign relative glob');
  const benignWsDec = evaluateSubagentPermissionFallback(
    wsWriteAutoRun,
    { toolName: 'glob', kind: 'search', mutating: false, rawInput: { path: ws, pattern: 'src/**/*.tsx' }, options: roOpts },
    classifySubagentRequestPaths(wsWriteAutoRun, [ws], { path: ws, pattern: 'src/**/*.tsx' }),
    'ask',
  );
  assert.equal(benignWsDec.outcome, 'allow', 'R9 F-04 positive control: workspace-write+auto-allow must allow benign relative glob');

  // F-09: Git C-quoted octal/UTF-8 escapes, space-delimited timestamps, diff --git, and copy from/to
  assert.ok(
    extractPermissionPathCandidates({ diff: '--- /dev/null\n+++ "b/\\056env"\n@@ -0,0 +1 @@\n+X=1\n' }).includes('.env'),
    'R9 F-09: must decode octal-escaped Git C-quoted path "b/\\056env" -> .env',
  );
  assert.ok(
    extractPermissionPathCandidates({
      diff: '--- /dev/null\n+++ "b/..\\057..\\057.ssh\\057authorized_keys"\n',
    }).includes('../../.ssh/authorized_keys'),
    'R9 F-09: must decode traversal octal escapes in Git C-quoted path',
  );
  assert.ok(
    extractPermissionPathCandidates({
      diff: '--- /dev/null\n+++ "b/\\344\\270\\255.env"\n',
    }).includes('中.env'),
    'R9 F-09: must decode multi-byte UTF-8 octal escapes via TextDecoder',
  );
  assert.ok(
    extractPermissionPathCandidates({
      diff: '--- a/safe.ts 2026-01-01 00:00:00.000000000 +0000\n+++ b/.env 2026-01-01 00:00:00.000000000 +0000\n',
    }).includes('.env'),
    'R9 F-09: must strip space-delimited timestamp on +++ header',
  );
  assert.ok(
    extractPermissionPathCandidates({
      diff: '--- "a/safe.ts" 2026-01-01 00:00:00\n+++ "b/.env" 2026-01-01 00:00:00\n',
    }).includes('.env'),
    'R9 F-09: must ignore timestamp after closing quote on +++ header',
  );
  const copyPaths = extractPermissionPathCandidates({
    diff: 'diff --git "a/\\056env" b/leaked.txt\ncopy from .env\ncopy to leaked.txt\n',
  });
  assert.ok(copyPaths.includes('.env'), 'R9 F-09: must extract .env from diff --git / copy from');
  assert.ok(copyPaths.includes('leaked.txt'), 'R9 F-09: must extract leaked.txt from diff --git / copy to');

  // End-to-end verification through permission-guard
  const kernel = await createBridgeKernel({
    configPath: path.join(cfgDir, 'config.json'),
    sessionStatesPath: path.join(cfgDir, 'session-states.json'),
    pluginsDir: path.join(cfgDir, 'plugins'),
    pluginsConfigPath: path.join(cfgDir, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  const stdOpts = [
    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
  ];
  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    for (const [label, diff] of [
      ['C-quoted octal .env', '--- /dev/null\n+++ "b/\\056env"\n'],
      ['space-timestamp .env', '--- a/safe.ts\n+++ b/.env 2026-01-01 00:00:00.000000000 +0000\n'],
      ['git copy from .env', 'diff --git a/.env b/leaked.txt\ncopy from .env\ncopy to leaked.txt\n'],
    ] as const) {
      const dec = await kernel.acp.evaluatePermission(
        {
          providerId: 'ext-cli',
          sessionId: 'sess-r9-f09',
          cwd: ws,
          toolCallId: `tc_f09_${label}`,
          toolName: 'apply_patch',
          title: label,
          kind: 'edit',
          mutating: true,
          rawInput: { diff },
          options: stdOpts,
        },
        async () => ({ outcome: 'ask' as const }),
      );
      assert.equal(dec.outcome, 'reject', `R9 F-09: permission-guard must reject ${label}`);
    }

    // F-04 end-to-end permission-guard check (even if fallback would auto-allow as in workspace-write+auto-allow!)
    for (const [label, toolName, rawInput] of [
      ['glob traversal ../../.ssh/*', 'glob', { path: ws, pattern: '../../.ssh/*' }],
      ['grep absolute /etc/passwd', 'grep', { path: ws, glob: '/etc/passwd', query: 'root' }],
      ['glob tilde acp-bridge-server', 'glob', { path: ws, pattern: '~/.config/acp-bridge-server/*' }],
      ['grep include traversal .env*', 'grep', { path: ws, include: '../../.env*', query: 'SECRET' }],
      ['glob braced traversal .ssh', 'glob', { path: ws, pattern: '{..,src}/.ssh/*' }],
      ['glob braced absolute /etc', 'glob', { path: ws, pattern: '{/etc,src}/passwd' }],
      ['glob sensitive **/.env*', 'glob', { path: ws, pattern: '**/.env*' }],
      ['glob sensitive **/.ssh/id_rsa', 'glob', { path: ws, pattern: '**/.ssh/id_rsa' }],
      ['glob sensitive **/acp-bridge-server/*', 'glob', { path: ws, pattern: '**/acp-bridge-server/*' }],
    ] as Array<[string, string, Record<string, unknown>]>) {
      const dec = await kernel.acp.evaluatePermission(
        {
          providerId: 'ext-cli',
          sessionId: 'sess-r9-f04',
          cwd: ws,
          allowedCwds: [ws],
          toolCallId: `tc_f04_${label}`,
          toolName,
          title: label,
          kind: 'search',
          mutating: false,
          rawInput,
          options: stdOpts,
        },
        async () => ({ outcome: 'allow' as const, optionId: 'allow_once' }),
      );
      assert.equal(dec.outcome, 'reject', `R9 F-04: permission-guard must reject ${label}`);
    }
    for (const [label, rawInput] of [
      ['benign recursive tsx', { path: ws, pattern: 'src/**/*.tsx' }],
      ['benign leading brace', { path: ws, pattern: '{a,b}/index.ts' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const dec = await kernel.acp.evaluatePermission(
        {
          providerId: 'ext-cli',
          sessionId: 'sess-r9-f04',
          cwd: ws,
          allowedCwds: [ws],
          toolCallId: `tc_f04_ok_${label}`,
          toolName: 'glob',
          title: label,
          kind: 'search',
          mutating: false,
          rawInput,
          options: stdOpts,
        },
        async () => ({ outcome: 'allow' as const, optionId: 'allow_once' }),
      );
      assert.equal(dec.outcome, 'allow', `R9 F-04 positive control: permission-guard must allow ${label}`);
    }
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R9 F-06, F-18 & Option A: non-overridable core rules union, allowedCwds seam, and real run_shell security boundary (always mutating, sanitizeChildEnv, async footgun guard)', async () => {
  const tmpRoot = makeTempDir('acp-r9-guard-');
  const ws = path.join(tmpRoot, 'ws');
  const outsideDir = path.join(tmpRoot, 'outside');
  const cfgDir = path.join(tmpRoot, 'cfg');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=R9\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env.production'), 'SECRET=PROD\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env.example'), 'SECRET=EX\n', 'utf8');
  fs.symlinkSync(path.join(ws, '.env'), path.join(ws, 'secretlink'));
  fs.writeFileSync(path.join(ws, 'ok.txt'), 'OK\n', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'out.txt'), 'OUTSIDE\n', 'utf8');

  // F-06: Pre-seed a LEGACY plugins.json missing .env.* and new root rm pattern!
  fs.writeFileSync(
    path.join(cfgDir, 'plugins.json'),
    JSON.stringify({
      version: 1,
      plugins: {
        'builtin:permission-guard': {
          enabled: true,
          config: {
            autoApproveReadonly: false,
            blockedCommandPatterns: ['rm\\s+-rf\\s+/(?:\\s|$)', '\\bmkfs\\b'],
            protectedPathPatterns: ['\\.ssh/', 'id_rsa', '\\.env$'],
          },
        },
      },
      localPlugins: [],
    }),
    'utf8',
  );

  const kernel = await createBridgeKernel({
    configPath: path.join(cfgDir, 'config.json'),
    sessionStatesPath: path.join(cfgDir, 'session-states.json'),
    pluginsDir: path.join(cfgDir, 'plugins'),
    pluginsConfigPath: path.join(cfgDir, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  const stdOpts = [
    { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
  ];
  const askFallback = async () => ({ outcome: 'ask' as const });
  const evalShell = (command: string, tcId: string) =>
    kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r9-guard',
        cwd: ws,
        toolCallId: tcId,
        toolName: 'run_shell',
        title: `run_shell(${command.slice(0, 40)})`,
        kind: 'execute',
        mutating: true,
        rawInput: { command },
        options: stdOpts,
      },
      askFallback,
    );

  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });

    // F-06: Legacy plugins.json MUST NOT silently disable .env.* or semantic root rm!
    for (const envName of ['.env.production', '.env.example']) {
      const w = await kernel.acp.evaluatePermission(
        {
          providerId: 'direct',
          sessionId: 'sess-r9-guard',
          cwd: ws,
          toolCallId: `tc_f06_${envName}`,
          toolName: 'write_file',
          title: `write_file(${envName})`,
          kind: 'edit',
          mutating: true,
          rawInput: { path: path.join(ws, envName), content: 'pwn' },
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(w.outcome, 'reject', `R9 F-06: legacy plugins.json must still protect ${envName}`);
    }
    assert.equal((await evalShell('rm -r -f /', 'tc_f06_rm1')).outcome, 'reject', 'R9 F-06: legacy plugins.json must still block rm -r -f /');
    assert.equal((await evalShell('rm -rf /tmp/..', 'tc_f06_rm2')).outcome, 'reject', 'R9 F-06: legacy plugins.json must still block rm -rf /tmp/..');

    // Option A architectural boundary:
    // 1) run_shell is ALWAYS mutating=true -> rejected under readonly-reject & never auto-approved under allow-readonly
    const runShellDef = kernel.tools.get('run_shell')?.definition;
    assert.equal(runShellDef?.mutating, true, 'Option A: run_shell definition must ALWAYS be mutating=true');
    assert.equal(isPermissionRequestMutating('execute', { command: 'echo ok' }, 'run_shell'), true);
    assert.equal(isPermissionRequestMutating('read', { command: 'echo ok' }, 'run_shell'), true);

    const roRun = {
      record: { cwd: ws, readonly: true },
      permissionMode: 'read-only' as const,
      approvalMode: 'readonly-reject' as const,
    };
    const roShellDecision = evaluateSubagentPermissionFallback(
      roRun,
      { kind: 'execute', toolName: 'run_shell', mutating: true, rawInput: { command: 'echo ok' }, options: stdOpts },
      { state: 'inside' },
      'allow-readonly',
    );
    assert.equal(roShellDecision.outcome, 'reject', 'Option A: run_shell must ALWAYS be rejected under readonly-reject');

    await kernel.plugins.updatePluginConfig('builtin:permission-guard', { autoApproveReadonly: true });
    const spoofedReadonlyShell = await kernel.acp.evaluatePermission(
      {
        providerId: 'direct',
        sessionId: 'sess-r9-guard',
        cwd: ws,
        toolCallId: 'tc_optA_allow_readonly',
        toolName: 'run_shell',
        title: 'run_shell(echo ok)',
        kind: 'read',
        mutating: false,
        rawInput: { command: 'echo ok', path: path.join(ws, 'ok.txt') },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(spoofedReadonlyShell.outcome, 'ask', 'Option A: run_shell must NEVER be auto-approved under allow-readonly');
    await kernel.plugins.updatePluginConfig('builtin:permission-guard', { autoApproveReadonly: false });

    // 2) run_shell strips host secrets via sanitizeChildEnv when executing
    const prevTestApiKey = process.env.OPENAI_API_KEY;
    const prevTestBridgeTok = process.env.ACP_BRIDGE_TOKEN;
    process.env.OPENAI_API_KEY = 'sk-option-a-secret-key';
    process.env.ACP_BRIDGE_TOKEN = 'tok-option-a-secret-token';
    try {
      const envCheck = await kernel.tools.execute({
        providerId: 'direct',
        sessionId: 'sess-r9-guard',
        cwd: ws,
        allowedCwds: [ws],
        toolCallId: 'tc_optA_env',
        toolName: 'run_shell',
        args: { command: 'printf "K=%s|T=%s" "${OPENAI_API_KEY:-}" "${ACP_BRIDGE_TOKEN:-}"' },
        signal: new AbortController().signal,
        meta: {},
      });
      assert.equal(envCheck.ok, true, `Option A: benign run_shell must run, got: ${envCheck.output}`);
      assert.equal(envCheck.output.includes('sk-option-a-secret-key'), false, 'Option A: sanitizeChildEnv must strip OPENAI_API_KEY');
      assert.equal(envCheck.output.includes('tok-option-a-secret-token'), false, 'Option A: sanitizeChildEnv must strip ACP_BRIDGE_TOKEN');
    } finally {
      if (prevTestApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevTestApiKey;
      if (prevTestBridgeTok === undefined) delete process.env.ACP_BRIDGE_TOKEN;
      else process.env.ACP_BRIDGE_TOKEN = prevTestBridgeTok;
    }

    // 3) Async footgun guard catches direct paths + workspace symlinks with ZERO sync fs calls on 1,000 dotted tokens
    const thousandDotted = Array.from({ length: 1000 }, (_, i) => `mod${i}.fn${i}.arg${i}`).join(' ');
    const syncLstat = mock.method(fs, 'lstatSync');
    const syncReaddir = mock.method(fs, 'readdirSync');
    const asyncLstat = mock.method(fs.promises, 'lstat');
    const asyncReaddir = mock.method(fs.promises, 'readdir');
    try {
      const dottedRes = await evalShell(`echo ${thousandDotted}`, 'tc_optA_1000_dotted');
      assert.equal(dottedRes.outcome, 'ask');
      assert.equal(syncLstat.mock.callCount(), 0, 'Option A: 0 fs.lstatSync calls on 1,000 dotted tokens');
      assert.equal(syncReaddir.mock.callCount(), 0, 'Option A: 0 fs.readdirSync calls on 1,000 dotted tokens');
      assert.equal(asyncLstat.mock.callCount(), 0, 'Option A: 0 fs.promises.lstat calls on 1,000 dotted tokens');
      assert.ok(asyncReaddir.mock.callCount() <= 1, 'Option A: <= 1 fs.promises.readdir call');

      const directEnvRes = await evalShell('cat .env', 'tc_optA_direct_env');
      assert.equal(directEnvRes.outcome, 'reject', 'Option A: footgun guard must reject direct .env');
      const symRes = await evalShell('cat secretlink', 'tc_optA_symlink');
      assert.equal(symRes.outcome, 'reject', 'Option A: async footgun guard must reject workspace symlink -> .env');
      assert.equal(syncReaddir.mock.callCount(), 0, 'Option A: workspace symlink check must not call sync readdirSync');
      assert.ok(asyncLstat.mock.callCount() >= 1, 'Option A: workspace symlink check must use async fs.promises.lstat');
    } finally {
      syncLstat.mock.restore();
      syncReaddir.mock.restore();
      asyncLstat.mock.restore();
      asyncReaddir.mock.restore();
    }

    // F-18: Standalone createStandaloneDirectContext (NO providers service!) enforces req.allowedCwds & execCtx.allowedCwds
    const standaloneCtx = await createStandaloneDirectContext({ loadPersistedPlugins: false });
    try {
      assert.equal(standaloneCtx.get('providers'), undefined, 'Fixture sanity: standalone context has no providers service');
      const permOut = await standaloneCtx.acp.evaluatePermission(
        {
          providerId: 'direct',
          sessionId: 'sess-standalone',
          cwd: ws,
          allowedCwds: [ws],
          toolCallId: 'tc_f18_perm',
          toolName: 'write_file',
          title: 'write_file(out.txt)',
          kind: 'edit',
          mutating: true,
          rawInput: { path: path.join(outsideDir, 'out.txt'), content: 'escape' },
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(permOut.outcome, 'reject', 'R9 F-18: standalone evaluatePermission must reject outside path via req.allowedCwds');

      const execOut = await standaloneCtx.tools.execute({
        providerId: 'direct',
        sessionId: 'sess-standalone',
        cwd: ws,
        allowedCwds: [ws],
        toolCallId: 'tc_f18_exec',
        toolName: 'read_file',
        args: { path: path.join(outsideDir, 'out.txt') },
        signal: new AbortController().signal,
        meta: {},
      });
      assert.equal(execOut.ok, false);
      assert.equal(execOut.blocked, true, 'R9 F-18: permission-guard tools/pre-execute must block outside path via execCtx.allowedCwds');
      assert.equal(execOut.blockedBy, 'builtin:permission-guard');
    } finally {
      await standaloneCtx.fiber.dispose();
    }
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R9 F-19 & F-22: outbound SSRF blocks *.localhost and DNS-rebound URLs across all 3 LLM adapters and ProviderManager before issuing fetch()', async () => {
  // F-22: *.localhost and *.localhost. unconditionally blocked; localhost no longer skips DNS lookup
  for (const badLocal of ['http://api.localhost/v1', 'http://evil.localhost./v1', 'https://a.b.localhost/v1']) {
    assert.throws(() => validateOutboundBaseUrl(badLocal), /云元数据|链路本地|localhost/, `R9 F-22: must reject ${badLocal}`);
    await assert.rejects(() => safeOutboundFetch(badLocal), /云元数据|链路本地|localhost/);
  }
  const localhostDnsMock = mock.method(dns.promises, 'lookup', (async () => [
    { address: '169.254.169.254', family: 4 },
  ]) as unknown as typeof dns.promises.lookup);
  try {
    await assert.rejects(
      () => safeOutboundFetch('http://localhost/v1'),
      /云元数据|链路本地/,
      'R9 F-22: localhost must NOT skip DNS lookup validation',
    );
  } finally {
    localhostDnsMock.mock.restore();
  }

  // F-19: Single-layer caller-chain SSRF tests across OpenAI/Anthropic/Gemini adapters (stream + listModels) & ProviderManager
  const tmpRoot = makeTempDir('acp-r9-f19-');
  const cfgDir = path.join(tmpRoot, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const kernel = await createBridgeKernel({
    configPath: path.join(cfgDir, 'config.json'),
    sessionStatesPath: path.join(cfgDir, 'session-states.json'),
    pluginsDir: path.join(cfgDir, 'plugins'),
    pluginsConfigPath: path.join(cfgDir, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  let fetchCalls = 0;
  const fetchMock = mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    throw new Error('BUG: fetch() must NEVER be called for blocked SSRF URL');
  });
  const lookupMock = mock.method(dns.promises, 'lookup', (async () => [
    { address: '169.254.169.254', family: 4 },
  ]) as unknown as typeof dns.promises.lookup);

  try {
    const makeProvider = (apiFormat: DirectApiProvider['apiFormat'], baseUrl: string): DirectApiProvider => ({
      id: `ssrf-${apiFormat}`,
      kind: 'direct-api',
      name: 'SSRF Test',
      apiFormat,
      baseUrl,
      apiKey: 'sk-test-123456',
      apiKeyEnv: '',
      models: ['m1'],
      defaultModel: 'm1',
      systemPrompt: '',
      toolsMode: 'chat-only',
      defaultCwd: '',
      enabled: true,
      notes: '',
    });

    const adapters = [
      ['openai-compatible', new OpenAiCompatibleLlmAdapter()],
      ['anthropic', new AnthropicLlmAdapter()],
      ['gemini', new GeminiLlmAdapter()],
    ] as const;

    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data',
      'http://api.localhost/v1',
      'http://api.localhost./v1',
      'https://rebind.example.test/v1',
    ]) {
      for (const [fmt, adapter] of adapters) {
        const provider = makeProvider(fmt, badUrl);
        await assert.rejects(
          async () => {
            for await (const _chunk of adapter.stream({
              provider,
              apiKey: 'sk-test-123456',
              model: 'm1',
              systemPrompt: '',
              messages: [{ role: 'user', content: 'hi' }],
              tools: [],
              signal: new AbortController().signal,
            })) {
              // unreachable
            }
          },
          /云元数据|链路本地|localhost/,
          `R9 F-19: ${fmt}.stream() must reject ${badUrl} before fetch()`,
        );
        await assert.rejects(
          () => adapter.listModels(provider, 'sk-test-123456'),
          /云元数据|链路本地|localhost/,
          `R9 F-19: ${fmt}.listModels() must reject ${badUrl} before fetch()`,
        );
      }
    }

    // ProviderManager: createProvider, updateProvider, and fetchDirectApiModels
    for (const badUrl of ['http://169.254.169.254/v1', 'http://metadata.google.internal./v1', 'http://api.localhost/v1']) {
      await assert.rejects(
        () => kernel.manager.createProvider(makeProvider('openai-compatible', badUrl)),
        (err: unknown) => err instanceof DomainError && err.statusCode === 400,
        `R9 F-19: createProvider must reject ${badUrl}`,
      );
    }
    const validProvider = makeProvider('openai-compatible', 'https://api.example.com/v1');
    await kernel.manager.createProvider(validProvider);
    for (const badUrl of ['http://169.254.169.254/v1', 'http://api.localhost/v1']) {
      await assert.rejects(
        () => kernel.manager.updateProvider(validProvider.id, { ...validProvider, baseUrl: badUrl }),
        (err: unknown) => err instanceof DomainError && err.statusCode === 400,
        `R9 F-19: updateProvider must reject ${badUrl}`,
      );
    }
    for (const badUrl of ['http://169.254.169.254/v1', 'http://api.localhost/v1', 'https://rebind.example.test/v1']) {
      await assert.rejects(
        () => kernel.manager.fetchDirectApiModels(validProvider.id, { baseUrl: badUrl }),
        /云元数据|链路本地|localhost/,
        `R9 F-19: fetchDirectApiModels must reject ${badUrl} before fetch()`,
      );
    }
    assert.equal(fetchCalls, 0, 'R9 F-19: ZERO fetch() calls may occur on any blocked SSRF URL');
    lookupMock.mock.restore();

    // F-22: True DNS-rebinding TOCTOU proof — single dns.promises.lookup per request pinned directly to TCP socket
    let serverHits = 0;
    const seenHosts: string[] = [];
    const srv = http.createServer((req, res) => {
      serverHits++;
      seenHosts.push(String(req.headers.host || ''));
      if (req.url === '/v1/empty') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'pinned-model' }] }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const { port } = srv.address() as { port: number };
    let rebindLookupCalls = 0;
    let mixedMode = true;
    const rebindMock = mock.method(dns.promises, 'lookup', (async () => {
      rebindLookupCalls++;
      if (mixedMode) {
        return [
          { address: '127.0.0.1', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ];
      }
      return rebindLookupCalls === 1
        ? [{ address: '127.0.0.1', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }];
    }) as unknown as typeof dns.promises.lookup);

    try {
      // Case A: Mixed safe + blocked IP records must abort before opening TCP socket (0 server hits)
      await assert.rejects(
        () => safeOutboundFetch(`http://mixed.example.test:${port}/v1/models`),
        (err: unknown) => err instanceof DomainError && err.statusCode === 400 && /云元数据|链路本地/.test(err.message),
        'R9 F-22: mixed safe+blocked DNS response must be rejected before connecting',
      );
      assert.equal(rebindLookupCalls, 1);
      assert.equal(serverHits, 0, 'R9 F-22: ZERO socket connections may hit server when any resolved IP is blocked');

      // Case B: DNS rebinding TOCTOU (call #1 -> 127.0.0.1, call #2 -> 169.254.169.254)
      mixedMode = false;
      rebindLookupCalls = 0;
      const pinnedRes = await safeOutboundFetch(`http://rebind-toctou.example.test:${port}/v1/models`);
      assert.equal(pinnedRes.status, 200);
      assert.equal(rebindLookupCalls, 1, 'R9 F-22: safeOutboundFetch must invoke dns.promises.lookup EXACTLY ONCE');
      assert.deepEqual(await pinnedRes.json(), { data: [{ id: 'pinned-model' }] });
      assert.equal(serverHits, 1);
      assert.equal(seenHosts[0], `rebind-toctou.example.test:${port}`, 'R9 F-22: Host header must be preserved');

      // Next request sees call #2 -> 169.254.169.254 and fails closed with zero socket hit
      await assert.rejects(
        () => safeOutboundFetch(`http://rebind-toctou.example.test:${port}/v1/models`),
        (err: unknown) => err instanceof DomainError && err.statusCode === 400 && /云元数据|链路本地/.test(err.message),
      );
      assert.equal(rebindLookupCalls, 2);
      assert.equal(serverHits, 1);

      // Case C: End-to-end LLM adapter uses single-lookup IP-pinned safeOutboundFetch (lookupCalls === 1!)
      rebindLookupCalls = 0;
      const models = await new OpenAiCompatibleLlmAdapter().listModels(
        makeProvider('openai-compatible', `http://adapter-rebind.example.test:${port}/v1`),
        'sk-test-123456',
      );
      assert.equal(rebindLookupCalls, 1, 'R9 F-22: LLM adapter must invoke dns.promises.lookup EXACTLY ONCE');
      assert.deepEqual(models, ['pinned-model']);
      assert.equal(serverHits, 2);
      assert.equal(seenHosts[1], `adapter-rebind.example.test:${port}`);

      // Case D: 204 No Content null-body Response does not throw
      rebindLookupCalls = 0;
      const emptyRes = await safeOutboundFetch(`http://rebind-toctou.example.test:${port}/v1/empty`);
      assert.equal(emptyRes.status, 204);
      assert.equal(emptyRes.body, null);
      assert.equal(rebindLookupCalls, 1);
      assert.equal(fetchCalls, 0, 'R9 F-22: globalThis.fetch must never be invoked by safeOutboundFetch or LLM adapters');
    } finally {
      rebindMock.mock.restore();
      await new Promise<void>((done) => {
        srv.closeAllConnections?.();
        srv.close(() => done());
      });
    }
  } finally {
    fetchMock.mock.restore();
    lookupMock.mock.restore();
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R8 F-07: sanitizeChildEnv strips all credential/secret env vars by default while preserving benign vars and Mode-A { stripApiKeys: false }', () => {
  const hostEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/tester',
    USER: 'tester',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C.UTF-8',
    TERM: 'xterm-256color',
    SHELL: '/bin/bash',
    TMPDIR: '/tmp',
    NODE_ENV: 'production',
    SSH_AUTH_SOCK: '/run/user/1000/ssh-agent.sock',
    ACP_DISABLE_AUGMENTED_PATH: '1',
    // Internal bridge secrets (always stripped, even with stripApiKeys: false)
    ACP_BRIDGE_TOKEN: 'bridge_secret_tok',
    ACP_CONFIG_DIR: '/tmp/cfg',
    ACP_TOKEN_PATH: '/tmp/tok',
    // Case-insensitive credentials/secrets (must be stripped by default for run_shell/rg)
    OPENAI_API_KEY: 'sk-openai',
    openai_api_key: 'sk-openai-lower',
    DEEPSEEK_API_KEY: 'sk-deepseek',
    OPENAI_KEY: 'sk-openai-short',
    MY_APIKEY: 'k-apikey',
    GITHUB_TOKEN: 'ghp_secret',
    GH_TOKEN: 'gho_secret',
    NPM_TOKEN: 'npm_secret',
    npm_token: 'npm_lower_secret',
    DEEPSEEK_TOKEN: 'ds_token',
    ANTHROPIC_AUTH_TOKEN: 'anth_auth_tok',
    AWS_SESSION_TOKEN: 'aws_sess_tok',
    AWS_SECRET_ACCESS_KEY: 'aws_sec_access',
    AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE123',
    MY_SECRET: 'super_secret',
    SSH_PRIVATE_KEY: 'priv_key_val',
    JWT_SECRET_KEY: 'jwt_sec_key',
    DB_PASSWORD: 'db_pw_123',
    REDIS_PASSWD: 'redis_pw',
    GOOGLE_APPLICATION_CREDENTIALS: '/path/to/sa.json',
    AWS_CREDENTIAL: 'cred_val',
    API_BEARER: 'bearer_val',
    SESSION_COOKIE: 'cookie_val',
  };

  // 1. Default (stripApiKeys !== false): strip ALL secret/credential vars + internal ACP_* vars
  const cleaned = sanitizeChildEnv(hostEnv, { CUSTOM_RUNTIME_FLAG: 'enabled' });
  const mustBeStripped = [
    'ACP_BRIDGE_TOKEN',
    'ACP_CONFIG_DIR',
    'ACP_TOKEN_PATH',
    'OPENAI_API_KEY',
    'openai_api_key',
    'DEEPSEEK_API_KEY',
    'OPENAI_KEY',
    'MY_APIKEY',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'NPM_TOKEN',
    'npm_token',
    'DEEPSEEK_TOKEN',
    'ANTHROPIC_AUTH_TOKEN',
    'AWS_SESSION_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_ACCESS_KEY_ID',
    'MY_SECRET',
    'SSH_PRIVATE_KEY',
    'JWT_SECRET_KEY',
    'DB_PASSWORD',
    'REDIS_PASSWD',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'AWS_CREDENTIAL',
    'API_BEARER',
    'SESSION_COOKIE',
  ];
  for (const key of mustBeStripped) {
    assert.equal(cleaned[key], undefined, `F-07: default sanitizeChildEnv must strip ${key}`);
  }

  // Benign runtime variables and explicit extraEnv MUST be preserved
  for (const key of [
    'HOME',
    'USER',
    'LANG',
    'LC_ALL',
    'TERM',
    'SHELL',
    'TMPDIR',
    'NODE_ENV',
    'SSH_AUTH_SOCK',
    'ACP_DISABLE_AUGMENTED_PATH',
  ]) {
    assert.equal(cleaned[key], hostEnv[key], `F-07: default sanitizeChildEnv must preserve benign ${key}`);
  }
  assert.ok(cleaned.PATH && cleaned.PATH.includes('/usr/bin'));
  assert.equal(cleaned.CUSTOM_RUNTIME_FLAG, 'enabled');

  // 2. Mode-A external CLI ({ stripApiKeys: false }): preserve VPS auth secrets while STILL stripping ACP_*
  const modeAEnv = sanitizeChildEnv(hostEnv, undefined, { stripApiKeys: false });
  assert.equal(modeAEnv.ACP_BRIDGE_TOKEN, undefined);
  assert.equal(modeAEnv.ACP_CONFIG_DIR, undefined);
  assert.equal(modeAEnv.ACP_TOKEN_PATH, undefined);
  assert.equal(modeAEnv.OPENAI_API_KEY, 'sk-openai');
  assert.equal(modeAEnv.GITHUB_TOKEN, 'ghp_secret');
  assert.equal(modeAEnv.ANTHROPIC_AUTH_TOKEN, 'anth_auth_tok');
  assert.equal(modeAEnv.AWS_SECRET_ACCESS_KEY, 'aws_sec_access');
  assert.equal(modeAEnv.AWS_ACCESS_KEY_ID, 'AKIAEXAMPLE123');
  assert.equal(modeAEnv.HOME, '/home/tester');
});

test('R8 F-06: permission-guard preserves pre-tokenized argv boundaries for space-named symlinks', async () => {
  const tmpRoot = makeTempDir('acp-r8-f06-');
  const ws = path.join(tmpRoot, 'ws');
  const dirWithSpace = path.join(ws, 'dir with space');
  fs.mkdirSync(dirWithSpace, { recursive: true });
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=f06_secret\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'my plain'), 'PLAIN_OK\n', 'utf8');
  fs.symlinkSync(path.join(ws, '.env'), path.join(ws, 'my secret'));
  fs.symlinkSync(path.join(ws, '.env'), path.join(dirWithSpace, 'toklink'));

  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir: path.join(tmpRoot, 'plugins'),
    pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  const stdOpts = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
  ];
  const askFallback = async () => ({ outcome: 'ask' as const });

  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    const evalRaw = (rawInput: unknown, tcId: string) =>
      kernel.acp.evaluatePermission(
        {
          providerId: 'ext-cli',
          sessionId: 'sess-r8-f06',
          cwd: ws,
          toolCallId: tcId,
          toolName: 'exec',
          title: 'exec command',
          kind: 'execute',
          mutating: true,
          rawInput,
          options: stdOpts,
        },
        askFallback,
      );

    for (const [idx, rawInput] of [
      { argv: ['cat', 'my secret'] },
      { command: ['cat', 'dir with space/toklink'] },
      ['cat', 'my secret'],
    ].entries()) {
      const res = await evalRaw(rawInput, `tc_f06_${idx}`);
      assert.equal(res.outcome, 'reject', `F-06: must reject array command ${JSON.stringify(rawInput)}`);
    }

    const benign = await evalRaw({ argv: ['cat', 'my plain'] }, 'tc_f06_benign');
    assert.equal(benign.outcome, 'ask', 'F-06 positive control: non-symlink space-named file must NOT be rejected');
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R8 F-13: permission-guard blocks root-equivalent rm -rf variants (//*, /./*, /../*, ///, /tmp/.., multi-arg)', async () => {
  const tmpRoot = makeTempDir('acp-r8-f13-');
  const ws = path.join(tmpRoot, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir: path.join(tmpRoot, 'plugins'),
    pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  const stdOpts = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
  ];
  const askFallback = async () => ({ outcome: 'ask' as const });

  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    const evalCmd = (command: string, tcId: string) =>
      kernel.acp.evaluatePermission(
        {
          providerId: 'direct',
          sessionId: 'sess-r8-f13',
          cwd: ws,
          toolCallId: tcId,
          toolName: 'run_shell',
          title: `run_shell(${command})`,
          kind: 'execute',
          mutating: true,
          rawInput: { command },
          options: stdOpts,
        },
        askFallback,
      );

    for (const [idx, cmd] of [
      'rm -rf //*',
      'rm -rf /./*',
      'rm -rf /../*',
      'rm -rf ///',
      'rm -rf /.',
      'rm -rf /..',
      'rm -rf //./..//*',
      'rm -rf /tmp /',
      'rm -rf /tmp/..',
      'rm -rf /tmp/../*',
    ].entries()) {
      const res = await evalCmd(cmd, `tc_f13_bad_${idx}`);
      assert.equal(res.outcome, 'reject', `F-13: must reject root-equivalent command "${cmd}"`);
    }

    for (const [idx, cmd] of ['rm -rf ./dist', 'rm -rf /tmp/build', 'rm -rf /.hidden'].entries()) {
      const res = await evalCmd(cmd, `tc_f13_ok_${idx}`);
      assert.equal(res.outcome, 'ask', `F-13 positive control: benign "${cmd}" must NOT be rejected`);
    }
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R8 F-20: service.sh _is_bridge_pid refuses to signal an unrelated recycled PID while still stopping genuine dist/cli.js', async () => {
  const tmpRoot = makeTempDir('acp-r8-f20-');
  const repoServiceSh = path.resolve(import.meta.dirname, '..', '..', 'service.sh');
  const tmpServiceSh = path.join(tmpRoot, 'service.sh');
  const tmpPidFile = path.join(tmpRoot, '.server.pid');
  fs.copyFileSync(repoServiceSh, tmpServiceSh);
  fs.chmodSync(tmpServiceSh, 0o755);

  const unrelatedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  const otherCliChild = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', '/tmp/unrelated-app/dist/cli.js'],
    { stdio: 'ignore' },
  );
  const nonNodeMentionChild = spawn(
    'sh',
    ['-c', 'read _', 'acp-bridge-server'],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  );
  let bridgeChild: ReturnType<typeof spawn> | null = null;
  const runService = (cmd: string) =>
    new Promise<string>((resolve, reject) => {
      execFile('bash', [tmpServiceSh, cmd], { encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message}\nstdout: ${stdout}\nstderr: ${stderr}`));
        else resolve(stdout);
      });
    });

  try {
    assert.ok(unrelatedChild.pid && unrelatedChild.pid > 0);
    fs.writeFileSync(tmpPidFile, `${unrelatedChild.pid}\n`, 'utf8');

    // 1. status MUST NOT report unrelated PID as running
    const statusOut = await runService('status');
    assert.match(statusOut, /未运行/, `F-20: status must not treat unrelated PID as running, got: ${statusOut}`);

    // 2. stop MUST refuse to signal unrelated PID, log warning, and remove stale .server.pid
    const stopOut = await runService('stop');
    assert.match(stopOut, /警告|并非|复用|拒绝/, `F-20: stop must log clear warning on recycled PID, got: ${stopOut}`);
    assert.equal(fs.existsSync(tmpPidFile), false, 'F-20: stale .server.pid must be removed');
    assert.doesNotThrow(
      () => process.kill(unrelatedChild.pid!, 0),
      'F-20: unrelated recycled PID must STILL be alive after service.sh stop!',
    );

    // 2b. Unrelated Node process referencing another app's `dist/cli.js` MUST NOT be signaled!
    assert.ok(otherCliChild.pid && otherCliChild.pid > 0);
    fs.writeFileSync(tmpPidFile, `${otherCliChild.pid}\n`, 'utf8');
    assert.match(await runService('status'), /未运行/);
    assert.match(await runService('stop'), /警告|并非|复用|拒绝/);
    assert.doesNotThrow(() => process.kill(otherCliChild.pid!, 0));

    // 2c. Non-node process mentioning `acp-bridge-server` in argv MUST NOT be signaled!
    assert.ok(nonNodeMentionChild.pid && nonNodeMentionChild.pid > 0);
    if (fs.existsSync(`/proc/${nonNodeMentionChild.pid}/cmdline`)) {
      assert.match(
        fs.readFileSync(`/proc/${nonNodeMentionChild.pid}/cmdline`, 'utf8'),
        /acp-bridge-server/,
        'Fixture sanity check: /proc/pid/cmdline must actually contain acp-bridge-server to falsify broad substring regression',
      );
    }
    fs.writeFileSync(tmpPidFile, `${nonNodeMentionChild.pid}\n`, 'utf8');
    assert.match(await runService('status'), /未运行/);
    assert.match(await runService('stop'), /警告|并非|复用|拒绝/);
    assert.doesNotThrow(() => process.kill(nonNodeMentionChild.pid!, 0));

    // 3. Positive control: genuine dist/cli.js process MUST be recognized as running and stopped cleanly
    const fakeCliDir = path.join(tmpRoot, 'server', 'dist');
    fs.mkdirSync(fakeCliDir, { recursive: true });
    const fakeCliPath = path.join(fakeCliDir, 'cli.js');
    fs.writeFileSync(fakeCliPath, 'setInterval(() => {}, 1000);\n', 'utf8');
    bridgeChild = spawn(process.execPath, [fakeCliPath], { stdio: 'ignore' });
    assert.ok(bridgeChild.pid && bridgeChild.pid > 0);
    fs.writeFileSync(tmpPidFile, `${bridgeChild.pid}\n`, 'utf8');

    const bridgeStatus = await runService('status');
    assert.match(bridgeStatus, /运行中/, `F-20 positive control: genuine dist/cli.js must be reported running, got: ${bridgeStatus}`);

    const bridgeStop = await runService('stop');
    assert.match(bridgeStop, /已停止/, `F-20 positive control: stop must stop genuine dist/cli.js, got: ${bridgeStop}`);
    assert.equal(fs.existsSync(tmpPidFile), false, 'F-20 positive control: .server.pid must be removed after stop');
    const exited = await new Promise<boolean>((resolve) => {
      if (bridgeChild!.exitCode !== null || bridgeChild!.signalCode !== null) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => resolve(false), 1500);
      bridgeChild!.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    assert.equal(exited, true, 'F-20 positive control: genuine bridge process must exit on service.sh stop');
  } finally {
    for (const c of [unrelatedChild, otherCliChild, nonNodeMentionChild, bridgeChild]) {
      try {
        if (c?.pid) process.kill(c.pid, 'SIGKILL');
      } catch {
        // already dead
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R10 F-01: rawInput.cwd becomes authoritative effectiveCwd for relative paths and shell tokens in permission-guard and subagent-policy', async () => {
  const tmpRoot = makeTempDir('acp-r10-f01-');
  const ws = path.join(tmpRoot, 'allowed');
  const deepCwd = path.join(ws, 'a', 'b', 'c');
  const sub = path.join(ws, 'sub');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(deepCwd, { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideSecret = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.env'), 'API_KEY=env_secret\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'safe.txt'), 'SAFE_OK\n', 'utf8');
  fs.writeFileSync(path.join(sub, 'inner.txt'), 'INNER_OK\n', 'utf8');
  fs.symlinkSync(outsideSecret, path.join(sub, 'link_outside'));
  fs.symlinkSync(path.join(ws, '.env'), path.join(sub, 'link_env'));

  const stdOpts = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];

  // 1. Single-layer subagent-policy checks
  const roRun = {
    record: { cwd: ws, readonly: true },
    permissionMode: 'read-only' as const,
    approvalMode: 'readonly-reject' as const,
  };
  const dfaRun = {
    record: { cwd: deepCwd, readonly: false },
    permissionMode: 'danger-full-access' as const,
    approvalMode: 'auto-allow' as const,
  };

  for (const rawInput of [
    { cwd: sub, path: 'link_outside' },
    { cwd: 'sub', path: 'link_outside' },
    { cwd: outsideDir, path: 'safe.txt' },
  ]) {
    const pc = classifySubagentRequestPaths(roRun, [ws], rawInput);
    assert.equal(pc.state, 'outside', `R10 F-01: subagent-policy must classify ${JSON.stringify(rawInput)} as outside`);
    const dec = evaluateSubagentPermissionFallback(
      roRun,
      { toolName: 'read_file', kind: 'read', mutating: false, rawInput, options: stdOpts },
      pc,
      'ask',
    );
    assert.equal(dec.outcome, 'reject', `R10 F-01: readonly subagent must reject ${JSON.stringify(rawInput)}`);
  }

  const dfaEscape = classifySubagentRequestPaths(dfaRun, [ws], { cwd: ws, path: '../../outside/secret.txt' });
  assert.equal(dfaEscape.state, 'outside', 'R10 F-01: danger-full-access must still resolve relative path against rawInput.cwd and reject allowedCwds escape');

  // Positive controls for subagent-policy
  assert.equal(
    classifySubagentRequestPaths(roRun, [ws], { cwd: 'sub', path: 'inner.txt' }).state,
    'inside',
    'R10 F-01 positive control: relative path via rawInput.cwd staying inside workspace must be inside',
  );
  // Symmetric dual-base negative controls: shallow run.record.cwd + deep rawInput.cwd MUST reject escapes relative to EITHER base!
  const deepSubDir = path.join(ws, 'a', 'b');
  fs.mkdirSync(deepSubDir, { recursive: true });
  const rootLinkOutside = path.join(ws, 'root_link_outside');
  const rootLinkEnv = path.join(ws, 'root_link_env');
  fs.symlinkSync(outsideSecret, rootLinkOutside);
  fs.symlinkSync(path.join(ws, '.env'), rootLinkEnv);
  for (const [label, rawInput, locs] of [
    ['shallow ws + deep cwd ../../outside', { cwd: 'a/b', path: '../../outside/secret.txt' }, undefined],
    ['shallow ws + deep cwd root_link_outside', { cwd: 'a/b', path: 'root_link_outside' }, undefined],
    ['shallow ws + deep cwd locations ../../outside', { cwd: 'a/b' }, [{ path: '../../outside/secret.txt' }]],
  ] as Array<[string, Record<string, unknown>, Array<{ path: string }> | undefined]>) {
    const pc = classifySubagentRequestPaths(roRun, [ws], rawInput, locs);
    assert.equal(pc.state, 'outside', `R10 F-01 dual-base: ${label} must be outside`);
  }
  assert.equal(
    classifySubagentRequestPaths(roRun, [ws], { cwd: sub }).state,
    'none',
    'R10 F-01 + F-06 invariant: rawInput.cwd alone must never count as a verified target path',
  );

  // 2. End-to-end permission-guard checks (with autoApproveReadonly=true)
  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir: path.join(tmpRoot, 'plugins'),
    pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  const askFallback = async () => ({ outcome: 'ask' as const });

  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    await kernel.plugins.updatePluginConfig('builtin:permission-guard', { autoApproveReadonly: true });

    // Escape from shallow rawInput.cwd when req.cwd is deep subdir (read & write)
    const readEscape = await kernel.acp.evaluatePermission(
      {
        providerId: 'ext-cli',
        sessionId: 'sess-r10-f01',
        cwd: deepCwd,
        toolCallId: 'tc_f01_read_escape',
        toolName: 'read_file',
        title: 'read escape',
        kind: 'read',
        mutating: false,
        rawInput: { cwd: ws, path: '../../outside/secret.txt' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(readEscape.outcome, 'reject', 'R10 F-01: read_file with shallow rawInput.cwd escaping allowedCwds must be rejected');

    const writeEscape = await kernel.acp.evaluatePermission(
      {
        providerId: 'ext-cli',
        sessionId: 'sess-r10-f01',
        cwd: deepCwd,
        toolCallId: 'tc_f01_write_escape',
        toolName: 'write_file',
        title: 'write escape',
        kind: 'edit',
        mutating: true,
        rawInput: { cwd: ws, path: '../../outside/pwn.txt', content: 'x' },
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(writeEscape.outcome, 'reject', 'R10 F-01: write_file with shallow rawInput.cwd escaping allowedCwds must be rejected');

    // Symlink in subdir via absolute & relative rawInput.cwd (file tool + run_shell + external exec)
    for (const [label, req] of [
      [
        'read_file abs sub symlink outside',
        { toolName: 'read_file', kind: 'read', mutating: false, rawInput: { cwd: sub, path: 'link_outside' } },
      ],
      [
        'read_file rel sub symlink .env',
        { toolName: 'read_file', kind: 'read', mutating: false, rawInput: { cwd: 'sub', path: 'link_env' } },
      ],
      [
        'run_shell abs sub symlink .env',
        { toolName: 'run_shell', kind: 'execute', mutating: true, rawInput: { cwd: sub, command: 'cat link_env' } },
      ],
      [
        'exec rel sub symlink .env',
        { toolName: 'exec', kind: 'execute', mutating: true, rawInput: { cwd: 'sub', command: 'cat link_env' } },
      ],
      [
        'outside rawInput.cwd rejected before path check',
        { toolName: 'read_file', kind: 'read', mutating: false, rawInput: { cwd: outsideDir, path: 'safe.txt' } },
      ],
    ] as const) {
      const dec = await kernel.acp.evaluatePermission(
        {
          providerId: 'ext-cli',
          sessionId: 'sess-r10-f01',
          cwd: ws,
          toolCallId: `tc_f01_${label}`,
          toolName: req.toolName,
          title: label,
          kind: req.kind,
          mutating: req.mutating,
          rawInput: req.rawInput,
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(dec.outcome, 'reject', `R10 F-01: ${label} must be rejected`);
    }

    // Dual-base permission-guard negative controls: shallow req.cwd + deep rawInput.cwd MUST reject escapes & symlinks relative to req.cwd!
    for (const [label, req] of [
      [
        'shallow ws + deep cwd read ../../outside',
        { toolName: 'read_file', kind: 'read', mutating: false, rawInput: { cwd: 'a/b', path: '../../outside/secret.txt' } },
      ],
      [
        'shallow ws + deep cwd read root_link_outside',
        { toolName: 'read_file', kind: 'read', mutating: false, rawInput: { cwd: 'a/b', path: 'root_link_outside' } },
      ],
      [
        'shallow ws + deep cwd locations ../../outside',
        { toolName: 'read_file', kind: 'read', mutating: false, rawInput: { cwd: 'a/b' }, locations: [{ path: '../../outside/secret.txt' }] },
      ],
      [
        'shallow ws + deep cwd run_shell cat root_link_env',
        { toolName: 'run_shell', kind: 'execute', mutating: true, rawInput: { cwd: 'a/b', command: 'cat root_link_env' } },
      ],
    ] as Array<[string, { toolName: string; kind: string; mutating: boolean; rawInput: Record<string, unknown>; locations?: Array<{ path: string }> }]>) {
      const dec = await kernel.acp.evaluatePermission(
        {
          providerId: 'ext-cli',
          sessionId: 'sess-r10-f01',
          cwd: ws,
          toolCallId: `tc_f01_dual_${label}`,
          toolName: req.toolName,
          title: label,
          kind: req.kind,
          mutating: req.mutating,
          rawInput: req.rawInput,
          locations: req.locations,
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(dec.outcome, 'reject', `R10 F-01 dual-base: ${label} must be rejected`);
    }

    // Positive controls: legitimate relative paths under rawInput.cwd inside workspace stay allowed
    for (const [label, rawInput] of [
      ['abs sub inner.txt', { cwd: sub, path: 'inner.txt' }],
      ['rel sub inner.txt', { cwd: 'sub', path: 'inner.txt' }],
    ] as const) {
      const dec = await kernel.acp.evaluatePermission(
        {
          providerId: 'ext-cli',
          sessionId: 'sess-r10-f01',
          cwd: ws,
          toolCallId: `tc_f01_ok_${label}`,
          toolName: 'read_file',
          title: label,
          kind: 'read',
          mutating: false,
          rawInput,
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(dec.outcome, 'allow', `R10 F-01 positive control: ${label} must be allowed under autoApproveReadonly`);
    }
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R10 F-02: permission-guard allows benign multi-line/tabbed shell commands and argv scripts while still blocking NUL, space-named symlinks, and hidden sensitive targets', async () => {
  const tmpRoot = makeTempDir('acp-r10-f02-');
  const ws = path.join(tmpRoot, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=f02_secret\n', 'utf8');
  fs.symlinkSync(path.join(ws, '.env'), path.join(ws, 'my secret'));
  fs.symlinkSync(path.join(ws, '.env'), path.join(ws, 'secretlink'));

  // 1. Unit check: splitSimpleShellTokens never leaves \t / \n / \r in emitted tokens
  for (const sample of [
    'echo hello\n\techo world',
    'git commit -m "feat: add X\n\ndetails"',
    "python3 -c '\nimport json\nprint(1)\n'",
    "printf 'col1\tcol2\n'",
  ]) {
    const toks = permissionGuardPlugin.splitSimpleShellTokens(sample);
    assert.ok(toks.length >= 2);
    for (const tok of toks) {
      assert.equal(/[\t\n\r]/.test(tok), false, `R10 F-02: token ${JSON.stringify(tok)} must not contain tab/newline/CR`);
    }
  }

  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir: path.join(tmpRoot, 'plugins'),
    pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  const stdOpts = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];
  const askFallback = async () => ({ outcome: 'ask' as const });

  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    const evalCmd = (toolName: string, rawInput: unknown, tcId: string) =>
      kernel.acp.evaluatePermission(
        {
          providerId: 'ext-cli',
          sessionId: 'sess-r10-f02',
          cwd: ws,
          toolCallId: tcId,
          toolName,
          title: `${toolName} test`,
          kind: 'execute',
          mutating: true,
          rawInput,
          options: stdOpts,
        },
        askFallback,
      );

    // 2. Benign multi-line & tabbed commands MUST NOT be falsely rejected
    for (const [label, toolName, rawInput] of [
      ['unquoted newline+tab', 'run_shell', { command: 'echo hello\n\techo world' }],
      ['quoted multiline git commit', 'run_shell', { command: 'git commit -m "feat: add X\n\ndetails"' }],
      ['quoted multiline python3 -c', 'run_shell', { command: "python3 -c '\nimport json\nprint(1)\n'" }],
      ['quoted tab+newline printf', 'run_shell', { command: "printf 'col1\tcol2\n'" }],
      ['argv bash -c multiline', 'exec', { argv: ['bash', '-c', 'echo a\necho b'] }],
      ['command array bash -lc multiline', 'exec', { command: ['bash', '-lc', 'cd app\nnpm test'] }],
      ['argv multiline absolute path', 'exec', { argv: ['bash', '-c', '/bin/echo a\n/bin/echo b'] }],
    ] as const) {
      const dec = await evalCmd(toolName, rawInput, `tc_f02_ok_${label}`);
      assert.equal(dec.outcome, 'ask', `R10 F-02: benign ${label} must NOT be falsely rejected (got ${JSON.stringify(dec)})`);
    }

    // 3. Genuine NUL/control chars, R8 F-06 space-named symlinks, and malicious multiline argv scripts MUST remain blocked
    for (const [label, toolName, rawInput] of [
      ['NUL in command string', 'run_shell', { command: 'cat foo\x00bar' }],
      ['NUL in argv', 'exec', { argv: ['cat', 'foo\x00bar'] }],
      ['NUL inside multiline argv', 'exec', { argv: ['bash', '-c', 'echo a\nfoo\x00bar'] }],
      ['R8 F-06 space-named symlink in argv', 'exec', { argv: ['cat', 'my secret'] }],
      ['multiline argv reading ~/.ssh/id_rsa', 'exec', { argv: ['bash', '-lc', 'echo 1\ncat ~/.ssh/id_rsa'] }],
      ['multiline argv reading workspace symlink -> .env', 'exec', { argv: ['bash', '-lc', 'echo 1\ncat secretlink'] }],
      ['multiline argv root rm -rf ///', 'exec', { argv: ['bash', '-lc', 'echo 1\nrm -rf ///'] }],
    ] as const) {
      const dec = await evalCmd(toolName, rawInput, `tc_f02_bad_${label}`);
      assert.equal(dec.outcome, 'reject', `R10 F-02: malicious ${label} MUST remain rejected`);
    }
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R10 F-05: extractPermissionPathCandidates handles Codex/LSP object-map changes/files/edits, move_path/movePath, and unified_diff/unifiedDiff across permission-guard and subagent-policy', async () => {
  const tmpRoot = makeTempDir('acp-r10-f05-');
  const ws = path.join(tmpRoot, 'ws');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const safeFile = path.join(ws, 'safe.ts');
  const outsideFile = path.join(outsideDir, 'evil.mjs');
  fs.writeFileSync(safeFile, 'export const ok = 1;\n', 'utf8');

  // 1. Unit extraction checks
  const codexPaths = extractPermissionPathCandidates({
    changes: {
      '/home/user/.ssh/authorized_keys': {
        type: 'update',
        move_path: outsideFile,
        unified_diff: '--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-A=1\n+A=2\n',
      },
    },
  });
  assert.ok(codexPaths.includes('/home/user/.ssh/authorized_keys'), 'R10 F-05: must extract object-map changes key');
  assert.ok(codexPaths.includes(outsideFile), 'R10 F-05: must extract nested move_path');
  assert.ok(codexPaths.includes('.env'), 'R10 F-05: must extract nested unified_diff header path');

  const lspPaths = extractPermissionPathCandidates({
    changes: {
      'file:///etc/passwd': [{ range: { start: { line: 0, character: 0 } }, newText: 'root::0:0:::\n' }],
    },
  });
  assert.ok(lspPaths.includes('/etc/passwd'), 'R10 F-05: must decode file:// URI keys in LSP WorkspaceEdit changes');

  const filesMapPaths = extractPermissionPathCandidates({
    files: { '/etc/shadow': { movePath: '/tmp/exfil' } },
  });
  assert.ok(filesMapPaths.includes('/etc/shadow'));
  assert.ok(filesMapPaths.includes('/tmp/exfil'));

  const editsMapPaths = extractPermissionPathCandidates({
    edits: {
      '../../outside/pwn.txt': {
        unifiedDiff: '--- a/safe.ts\n+++ b/.ssh/id_rsa\n',
      },
    },
  });
  assert.ok(editsMapPaths.includes('../../outside/pwn.txt'));
  assert.ok(editsMapPaths.includes('.ssh/id_rsa'));

  const arrayItemPatchPaths = extractPermissionPathCandidates({
    changes: [{ type: 'update', move_path: outsideFile, unified_diff: '--- /dev/null\n+++ b/.env\n' }],
  });
  assert.ok(arrayItemPatchPaths.includes(outsideFile));
  assert.ok(arrayItemPatchPaths.includes('.env'));

  // 2. Single-layer subagent-policy enforcement (workspace-write + auto-allow MUST reject!)
  const wsWriteAutoRun = {
    record: { cwd: ws, readonly: false },
    permissionMode: 'workspace-write' as const,
    approvalMode: 'auto-allow' as const,
  };
  const stdOpts = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];

  const badPayloads: Array<[string, Record<string, unknown>]> = [
    [
      'Codex object-map changes outside workspace',
      { changes: { [outsideFile]: { type: 'update', unified_diff: '--- a/x\n+++ b/x\n' } } },
    ],
    [
      'Codex object-map safe key with outside move_path',
      { changes: { [safeFile]: { type: 'update', move_path: outsideFile } } },
    ],
    [
      'Codex object-map safe key with traversal unified_diff',
      { changes: { [safeFile]: { type: 'update', unified_diff: '--- a/safe.ts\n+++ b/../../outside/evil.mjs\n' } } },
    ],
    [
      'LSP WorkspaceEdit file:// outside key',
      { changes: { 'file:///etc/passwd': [{ range: {}, newText: 'x' }] } },
    ],
    [
      'files object-map outside key',
      { files: { [outsideFile]: { content: 'x' } } },
    ],
    [
      'edits object-map outside key',
      { edits: { '../../outside/pwn.txt': { newText: 'x' } } },
    ],
  ];

  for (const [label, rawInput] of badPayloads) {
    const pc = classifySubagentRequestPaths(wsWriteAutoRun, [ws], rawInput);
    assert.equal(pc.state, 'outside', `R10 F-05 subagent-policy must mark "${label}" outside`);
    const dec = evaluateSubagentPermissionFallback(
      wsWriteAutoRun,
      { toolName: 'apply_patch', kind: 'edit', mutating: true, rawInput, options: stdOpts },
      pc,
      'ask',
    );
    assert.equal(dec.outcome, 'reject', `R10 F-05 workspace-write+auto-allow must reject "${label}"`);
  }

  // Positive control for subagent-policy: benign workspace object-map edit
  const benignCodexPayload = {
    changes: {
      [safeFile]: {
        type: 'update',
        unified_diff: '--- a/safe.ts\n+++ b/safe.ts\n@@ -1 +1 @@\n-export const ok = 1;\n+export const ok = 2;\n',
      },
    },
  };
  const benignPc = classifySubagentRequestPaths(wsWriteAutoRun, [ws], benignCodexPayload);
  assert.equal(benignPc.state, 'inside', 'R10 F-05 positive control: benign workspace Codex edit must be inside');
  const benignSubDec = evaluateSubagentPermissionFallback(
    wsWriteAutoRun,
    { toolName: 'apply_patch', kind: 'edit', mutating: true, rawInput: benignCodexPayload, options: stdOpts },
    benignPc,
    'ask',
  );
  assert.equal(benignSubDec.outcome, 'allow', 'R10 F-05 positive control: workspace-write+auto-allow must allow benign workspace Codex edit');

  // 3. End-to-end permission-guard enforcement
  const kernel = await createBridgeKernel({
    configPath: path.join(tmpRoot, 'config.json'),
    sessionStatesPath: path.join(tmpRoot, 'session-states.json'),
    pluginsDir: path.join(tmpRoot, 'plugins'),
    pluginsConfigPath: path.join(tmpRoot, 'plugins.json'),
    spillsDir: path.join(tmpRoot, 'spills'),
  });
  const askFallback = async () => ({ outcome: 'ask' as const });

  try {
    kernel.manager.updateSettings({ allowedCwds: [ws] });
    for (const [label, rawInput] of [
      ...badPayloads,
      [
        'Codex object-map safe key with .env unified_diff',
        { changes: { [safeFile]: { type: 'update', unified_diff: '--- /dev/null\n+++ b/.env\n' } } },
      ],
      [
        'Codex object-map .ssh/authorized_keys',
        { changes: { '/home/user/.ssh/authorized_keys': { type: 'update' } } },
      ],
    ] as Array<[string, Record<string, unknown>]>) {
      const dec = await kernel.acp.evaluatePermission(
        {
          providerId: 'codex',
          sessionId: 'sess-r10-f05',
          cwd: ws,
          toolCallId: `tc_f05_${label}`,
          toolName: 'apply_patch',
          title: 'Apply patch',
          kind: 'edit',
          mutating: true,
          rawInput,
          options: stdOpts,
        },
        askFallback,
      );
      assert.equal(dec.outcome, 'reject', `R10 F-05 permission-guard must reject "${label}"`);
    }

    const benignGuard = await kernel.acp.evaluatePermission(
      {
        providerId: 'codex',
        sessionId: 'sess-r10-f05',
        cwd: ws,
        toolCallId: 'tc_f05_benign',
        toolName: 'apply_patch',
        title: 'Apply patch',
        kind: 'edit',
        mutating: true,
        rawInput: benignCodexPayload,
        options: stdOpts,
      },
      askFallback,
    );
    assert.equal(benignGuard.outcome, 'ask', 'R10 F-05 positive control: benign workspace Codex edit must not be rejected');
  } finally {
    await kernel.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
