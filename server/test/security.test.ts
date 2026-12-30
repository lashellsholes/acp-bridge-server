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
import {
  AnthropicLlmAdapter,
  GeminiLlmAdapter,
  LlmService,
  OpenAiCompatibleLlmAdapter,
} from '../src/cordis/llm-service.js';
import {
  classifySubagentRequestPaths,
  evaluateSubagentPermissionFallback,
  verifySubagentAllowDecision,
} from '../src/cordis/subagent-policy.js';
import { ToolsService } from '../src/cordis/tools-service.js';
import { createStandaloneDirectContext } from '../src/direct-api.js';
import { DomainError } from '../src/errors.js';
import { createBridgeHttpServer } from '../src/http-server.js';
import { resolveSafeAuditJsonlPath } from '../src/plugins/audit-logger.js';
import * as codingToolsPlugin from '../src/plugins/coding-tools.js';
import * as contextAssemblerPlugin from '../src/plugins/context-assembler.js';
import * as permissionGuardPlugin from '../src/plugins/permission-guard.js';
import {
  buildRipgrepSensitiveGlobs,
  isPotentiallyUnsafeRegex,
  isSensitiveSearchPathSync,
} from '../src/security-policy.js';
import { SessionStateStore } from '../src/session-store.js';
import { StdioAcpTransport } from '../src/transport.js';
import type { DirectApiProvider } from '../src/types.js';
import {
  ALLOW_FALLBACK,
  ASK_FALLBACK,
  STD_PERM_OPTS,
  createIsolatedKernel,
  drainStream,
  makeDirectProvider,
  rawHttpRequest,
  withEnv,
  withHttpServer,
  withTempDir,
  withTestKernel,
} from './_helpers.js';

// =============================================================================
// 1. Path & CWD Containment (validateAllowedCwd, POSIX left-to-right symlinks)
// =============================================================================

test('validateAllowedCwd & resolveToolTargetPath enforce POSIX left-to-right symlink/.. containment, reject ~otheruser/NUL/empty allowlist, and allow "/"', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-sec-cwd-'));
  try {
    const allowedDir = path.join(tmpRoot, 'allowed');
    const outsideParent = path.join(tmpRoot, 'outside-parent');
    const outsideChild = path.join(outsideParent, 'child');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideChild, { recursive: true });
    fs.writeFileSync(path.join(outsideParent, 'secret.txt'), 'OUTSIDE\n', 'utf8');

    const linkToOutside = path.join(allowedDir, 'escape-dir');
    fs.symlinkSync(outsideParent, linkToOutside);
    const danglingLink = path.join(allowedDir, 'dangling-file');
    fs.symlinkSync(path.join(outsideParent, 'does-not-exist-yet.txt'), danglingLink);
    fs.symlinkSync(outsideChild, path.join(allowedDir, 'sub'));
    // Symlink literally named "~" inside workspace (Check-vs-Use attack)
    fs.symlinkSync(allowedDir, path.join(allowedDir, '~'));

    // 1. Symlink escapes & dangling symlinks blocked
    assert.throws(() => validateAllowedCwd(path.join(linkToOutside, 'new-subdir', 'evil.txt'), [allowedDir]), /不在允许白名单/);
    assert.throws(() => validateAllowedCwd(danglingLink, [allowedDir]), /不在允许白名单/);

    // 2. POSIX left-to-right: <allowed>/sub -> <outsideParent>/child BEFORE collapsing '..'
    const realOutsideParent = fs.realpathSync(outsideParent);
    assert.equal(resolveToolTargetPath(allowedDir, 'sub/../secret.txt'), path.join(realOutsideParent, 'secret.txt'));
    assert.equal(resolveToolTargetPath(allowedDir, 'sub/../not-yet-created.txt'), path.join(realOutsideParent, 'not-yet-created.txt'));
    assert.throws(() => validateAllowedCwd(`${allowedDir}${path.sep}sub${path.sep}..${path.sep}secret.txt`, [allowedDir]), /不在允许白名单/);
    assert.throws(() => validateAllowedCwd(`${allowedDir}${path.sep}sub${path.sep}..${path.sep}not-yet-created.txt`, [allowedDir]), /不在允许白名单/);

    // 3. ~root/foo, ~/ -> $HOME (never <ws>/~), NUL/control chars, empty/whitespace allowlist
    assert.throws(() => validateAllowedCwd('~root/foo', [allowedDir]), /非法路径/);
    assert.equal(resolveToolTargetPath(allowedDir, '~/visible.txt'), path.join(fs.realpathSync(os.homedir()), 'visible.txt'));
    assert.throws(() => resolveToolTargetPath(allowedDir, 'ok\x00evil'), /控制字符/);
    assert.throws(() => validateAllowedCwd(allowedDir, []), /白名单.*为空/);
    assert.throws(() => validateAllowedCwd(allowedDir, ['   ']), /白名单.*为空/);

    // 4. Positive controls: "/" root allowlist & legitimate nested path
    assert.equal(validateAllowedCwd(allowedDir, ['/']), fs.realpathSync(allowedDir));
    assert.equal(validateAllowedCwd(path.join(allowedDir, 'nested', 'ok.ts'), [allowedDir]), path.join(fs.realpathSync(allowedDir), 'nested', 'ok.ts'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// =============================================================================
// 2. Outbound SSRF, DNS-Rebound IP Pinning & 302 Redirect Blocking
// =============================================================================

test('Outbound SSRF, safeOutboundFetch single-lookup IP pinning, and HTTP 302 redirect blocking across all 3 LLM adapters and ProviderManager', async () => {
  // 1. Static URL validation: metadata, link-local, FQDN trailing dot, Alibaba, IPv6, *.localhost, file://, credentials
  for (const badUrl of [
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://metadata.goog./',
    'http://100.100.100.200/latest/meta-data/',
    'http://[::a9fe:a9fe]/',
    'http://[::ffff:0:a9fe:a9fe]/',
    'http://[0:0:0:0:0:0:169.254.169.254]/',
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/',
    'http://api.localhost/v1',
    'http://evil.localhost./v1',
    'https://a.b.localhost/v1',
  ]) {
    assert.throws(() => validateOutboundBaseUrl(badUrl), /云元数据|链路本地|localhost/, `Must reject ${badUrl}`);
    await assert.rejects(() => safeOutboundFetch(badUrl), /云元数据|链路本地|localhost/);
  }
  assert.throws(() => validateOutboundBaseUrl('file:///etc/passwd'), /不支持的 URL 协议/);
  assert.throws(() => validateOutboundBaseUrl('http://user:pass@127.0.0.1:8080/v1'), /用户名或密码/);
  assert.equal(validateOutboundBaseUrl('https://api.deepseek.com/v1').hostname, 'api.deepseek.com');

  // 2. DNS-resolved metadata (IPv4, IPv6, and localhost not skipping DNS) + all 3 adapters & ProviderManager before fetch()
  await withTestKernel('acp-sec-ssrf-', async (kernel) => {
    let fetchCalls = 0;
    const fetchMock = mock.method(globalThis, 'fetch', async () => {
      fetchCalls++;
      throw new Error('BUG: globalThis.fetch must NEVER be called for blocked SSRF URL');
    });
    const lookupMock = mock.method(dns.promises, 'lookup', (async (hostname: string) => {
      if (hostname === 'evil6.example.test') return [{ address: 'fd00:ec2::254', family: 6 }];
      return [{ address: '169.254.169.254', family: 4 }];
    }) as unknown as typeof dns.promises.lookup);

    const adapters = [
      ['openai-compatible', new OpenAiCompatibleLlmAdapter()],
      ['anthropic', new AnthropicLlmAdapter()],
      ['gemini', new GeminiLlmAdapter()],
    ] as const;

    try {
      await assert.rejects(() => safeOutboundFetch('http://localhost/v1'), /云元数据|链路本地/);
      await assert.rejects(() => safeOutboundFetch('https://evil6.example.test/v1'), /云元数据|链路本地/);

      for (const badUrl of ['http://169.254.169.254/latest/meta-data', 'http://api.localhost/v1', 'http://api.localhost./v1', 'https://rebind.example.test/v1']) {
        for (const [fmt, adapter] of adapters) {
          const provider = makeDirectProvider({ id: `ssrf-${fmt}`, apiFormat: fmt, baseUrl: badUrl, apiKey: 'sk-test-123456', toolsMode: 'chat-only' });
          await assert.rejects(
            () => drainStream(adapter.stream({ provider, apiKey: provider.apiKey, model: 'm1', systemPrompt: '', messages: [{ role: 'user', content: 'hi' }], tools: [], signal: new AbortController().signal })),
            /云元数据|链路本地|localhost/,
            `${fmt}.stream() must block ${badUrl}`,
          );
          await assert.rejects(() => adapter.listModels(provider, provider.apiKey), /云元数据|链路本地|localhost/, `${fmt}.listModels() must block ${badUrl}`);
        }
      }

      for (const badUrl of ['http://169.254.169.254/v1', 'http://metadata.google.internal./v1', 'http://api.localhost/v1']) {
        await assert.rejects(
          () => kernel.manager.createProvider(makeDirectProvider({ id: 'ssrf-bad', baseUrl: badUrl })),
          (err: unknown) => err instanceof DomainError && err.statusCode === 400,
        );
      }
      const validProv = makeDirectProvider({ id: 'ssrf-valid', baseUrl: 'https://api.example.com/v1', defaultCwd: '' });
      await kernel.manager.createProvider(validProv);
      for (const badUrl of ['http://169.254.169.254/v1', 'http://api.localhost/v1']) {
        await assert.rejects(
          () => kernel.manager.updateProvider(validProv.id, { ...validProv, baseUrl: badUrl }),
          (err: unknown) => err instanceof DomainError && err.statusCode === 400,
        );
      }
      for (const badUrl of ['http://169.254.169.254/v1', 'http://api.localhost/v1', 'https://rebind.example.test/v1']) {
        await assert.rejects(() => kernel.manager.fetchDirectApiModels(validProv.id, { baseUrl: badUrl }), /云元数据|链路本地|localhost/);
      }
      assert.equal(fetchCalls, 0);
      lookupMock.mock.restore();

      // 3. Single-lookup IP-pinned DNS-rebinding TOCTOU proof (mixed safe+blocked, 1-lookup pin, 2nd call fails, adapter 1-lookup, 204 null body)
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
      await withHttpServer(srv, async ({ port }) => {
        let rebindLookupCalls = 0;
        let mixedMode = true;
        const rebindMock = mock.method(dns.promises, 'lookup', (async () => {
          rebindLookupCalls++;
          if (mixedMode) return [{ address: '127.0.0.1', family: 4 }, { address: '169.254.169.254', family: 4 }];
          return rebindLookupCalls === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '169.254.169.254', family: 4 }];
        }) as unknown as typeof dns.promises.lookup);
        try {
          await assert.rejects(
            () => safeOutboundFetch(`http://mixed.example.test:${port}/v1/models`),
            (err: unknown) => err instanceof DomainError && err.statusCode === 400 && /云元数据|链路本地/.test(err.message),
          );
          assert.equal(rebindLookupCalls, 1);
          assert.equal(serverHits, 0);

          mixedMode = false;
          rebindLookupCalls = 0;
          const pinnedRes = await safeOutboundFetch(`http://rebind-toctou.example.test:${port}/v1/models`);
          assert.equal(pinnedRes.status, 200);
          assert.equal(rebindLookupCalls, 1);
          assert.deepEqual(await pinnedRes.json(), { data: [{ id: 'pinned-model' }] });
          assert.equal(seenHosts[0], `rebind-toctou.example.test:${port}`);

          await assert.rejects(() => safeOutboundFetch(`http://rebind-toctou.example.test:${port}/v1/models`), /云元数据|链路本地/);
          assert.equal(rebindLookupCalls, 2);
          assert.equal(serverHits, 1);

          rebindLookupCalls = 0;
          const models = await new OpenAiCompatibleLlmAdapter().listModels(
            makeDirectProvider({ baseUrl: `http://adapter-rebind.example.test:${port}/v1` }),
            'sk-test-123456',
          );
          assert.equal(rebindLookupCalls, 1);
          assert.deepEqual(models, ['pinned-model']);
          assert.equal(seenHosts[1], `adapter-rebind.example.test:${port}`);

          rebindLookupCalls = 0;
          const emptyRes = await safeOutboundFetch(`http://rebind-toctou.example.test:${port}/v1/empty`);
          assert.equal(emptyRes.status, 204);
          assert.equal(emptyRes.body, null);
          assert.equal(rebindLookupCalls, 1);
          assert.equal(fetchCalls, 0);
        } finally {
          rebindMock.mock.restore();
        }
      });

      // 4. All 3 LLM adapters reject HTTP 302 redirects on stream() and listModels() with ZERO trap hits
      let trapHits = 0;
      let redirectorHits = 0;
      const trap = http.createServer((_req, res) => {
        trapHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ leaked: true }));
      });
      await withHttpServer(trap, async ({ port: trapPort }) => {
        const redirector = http.createServer((_req, res) => {
          redirectorHits += 1;
          res.writeHead(302, { Location: `http://127.0.0.1:${trapPort}/trap` });
          res.end('redirecting');
        });
        await withHttpServer(redirector, async ({ baseUrl: redirectorOrigin }) => {
          for (const [fmt, adapter] of adapters) {
            const provider = makeDirectProvider({ id: `redir-${fmt}`, apiFormat: fmt, baseUrl: redirectorOrigin, toolsMode: 'chat-only' });
            await assert.rejects(
              () => drainStream(adapter.stream({ provider, apiKey: provider.apiKey, model: 'm1', systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], signal: new AbortController().signal })),
              /HTTP 302/,
            );
            await assert.rejects(() => adapter.listModels(provider, provider.apiKey), /HTTP 302/);
          }
          assert.equal(redirectorHits, 6);
          assert.equal(trapHits, 0);
        });
      });
    } finally {
      fetchMock.mock.restore();
      lookupMock.mock.restore();
    }
  });
});

// =============================================================================
// 3. Environment Sanitization, Credential Masking & ProviderManager RPC Guards
// =============================================================================

test('sanitizeChildEnv, apiKeyEnv allowlist, maskProvider, and ProviderManager cross-origin/masked-env/sendRpc guards', async () => {
  // 1. apiKeyEnv allowlist
  assert.equal(isAllowedApiKeyEnvName('ACP_BRIDGE_TOKEN'), false);
  assert.equal(isAllowedApiKeyEnvName('ACP_CONFIG_DIR'), false);
  assert.equal(isAllowedApiKeyEnvName('DEEPSEEK_API_KEY'), true);

  // 2. sanitizeChildEnv strips all 26 credential/secret env vars by default, preserves benign + Mode-A { stripApiKeys: false }
  const hostEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin', HOME: '/home/tester', USER: 'tester', LANG: 'en_US.UTF-8', LC_ALL: 'C.UTF-8',
    TERM: 'xterm-256color', SHELL: '/bin/bash', TMPDIR: '/tmp', NODE_ENV: 'production',
    SSH_AUTH_SOCK: '/run/user/1000/ssh-agent.sock', ACP_DISABLE_AUGMENTED_PATH: '1',
    ACP_BRIDGE_TOKEN: 'bridge_secret_tok', ACP_CONFIG_DIR: '/tmp/cfg', ACP_TOKEN_PATH: '/tmp/tok',
    OPENAI_API_KEY: 'sk-openai', openai_api_key: 'sk-openai-lower', DEEPSEEK_API_KEY: 'sk-deepseek',
    OPENAI_KEY: 'sk-openai-short', MY_APIKEY: 'k-apikey', GITHUB_TOKEN: 'ghp_secret', GH_TOKEN: 'gho_secret',
    NPM_TOKEN: 'npm_secret', npm_token: 'npm_lower_secret', DEEPSEEK_TOKEN: 'ds_token',
    ANTHROPIC_AUTH_TOKEN: 'anth_auth_tok', AWS_SESSION_TOKEN: 'aws_sess_tok',
    AWS_SECRET_ACCESS_KEY: 'aws_sec_access', AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE123',
    MY_SECRET: 'super_secret', SSH_PRIVATE_KEY: 'priv_key_val', JWT_SECRET_KEY: 'jwt_sec_key',
    DB_PASSWORD: 'db_pw_123', REDIS_PASSWD: 'redis_pw', GOOGLE_APPLICATION_CREDENTIALS: '/path/to/sa.json',
    AWS_CREDENTIAL: 'cred_val', API_BEARER: 'bearer_val', SESSION_COOKIE: 'cookie_val',
  };
  const cleaned = sanitizeChildEnv(hostEnv, { CUSTOM_RUNTIME_FLAG: 'enabled' });
  for (const k of [
    'ACP_BRIDGE_TOKEN', 'ACP_CONFIG_DIR', 'ACP_TOKEN_PATH', 'OPENAI_API_KEY', 'openai_api_key',
    'DEEPSEEK_API_KEY', 'OPENAI_KEY', 'MY_APIKEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN', 'npm_token',
    'DEEPSEEK_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'AWS_SESSION_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID',
    'MY_SECRET', 'SSH_PRIVATE_KEY', 'JWT_SECRET_KEY', 'DB_PASSWORD', 'REDIS_PASSWD',
    'GOOGLE_APPLICATION_CREDENTIALS', 'AWS_CREDENTIAL', 'API_BEARER', 'SESSION_COOKIE',
  ]) {
    assert.equal(cleaned[k], undefined, `default sanitizeChildEnv must strip ${k}`);
  }
  for (const k of ['HOME', 'USER', 'LANG', 'LC_ALL', 'TERM', 'SHELL', 'TMPDIR', 'NODE_ENV', 'SSH_AUTH_SOCK', 'ACP_DISABLE_AUGMENTED_PATH']) {
    assert.equal(cleaned[k], hostEnv[k], `default sanitizeChildEnv must preserve ${k}`);
  }
  assert.ok(cleaned.PATH?.includes('/usr/bin'));
  assert.equal(cleaned.CUSTOM_RUNTIME_FLAG, 'enabled');

  const modeAEnv = sanitizeChildEnv(hostEnv, undefined, { stripApiKeys: false });
  assert.equal(modeAEnv.ACP_BRIDGE_TOKEN, undefined);
  assert.equal(modeAEnv.ACP_CONFIG_DIR, undefined);
  assert.equal(modeAEnv.ACP_TOKEN_PATH, undefined);
  assert.equal(modeAEnv.OPENAI_API_KEY, 'sk-openai');
  assert.equal(modeAEnv.GITHUB_TOKEN, 'ghp_secret');
  assert.equal(modeAEnv.ANTHROPIC_AUTH_TOKEN, 'anth_auth_tok');
  assert.equal(modeAEnv.AWS_SECRET_ACCESS_KEY, 'aws_sec_access');
  assert.equal(modeAEnv.AWS_ACCESS_KEY_ID, 'AKIAEXAMPLE123');

  // 3. maskProvider masks sensitive stdio.env keys
  const masked = maskProvider({
    id: 'codex', kind: 'stdio', name: 'Codex', command: 'codex-acp', args: [],
    env: { OPENAI_API_KEY: 'sk-1234567890abcdef', MY_AUTH_TOKEN: 'short', NODE_ENV: 'production' },
    defaultCwd: '', enabled: true, notes: '',
  });
  assert.equal(masked.kind, 'stdio');
  assert.equal(masked.env.OPENAI_API_KEY, 'sk-1***cdef');
  assert.equal(masked.env.MY_AUTH_TOKEN, '****');
  assert.equal(masked.env.NODE_ENV, 'production');

  // 4. Live StdioAcpTransport inherits VPS *_API_KEY while stripping ACP_*, plus ProviderManager credential & sendRpc guards
  await withTestKernel('acp-sec-mgr-', async (kernel, tmpRoot) => {
    const allowedDir = path.join(tmpRoot, 'allowed');
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    kernel.manager.updateSettings({ allowedCwds: [allowedDir] });

    await withEnv({ ACP_BRIDGE_TOKEN: 'bridge_internal_secret_xyz', GEMINI_API_KEY: 'gemini_vps_key_12345' }, async () => {
      const dumpEnvScript = path.join(tmpRoot, 'dump-env.mjs');
      fs.writeFileSync(
        dumpEnvScript,
        `process.stdout.write(JSON.stringify({ bridge: process.env.ACP_BRIDGE_TOKEN || null, gemini: process.env.GEMINI_API_KEY || null }) + '\\n'); setTimeout(() => {}, 5000);\n`,
        'utf8',
      );
      const transport = new StdioAcpTransport(
        { id: 'env-test', kind: 'stdio', name: 'Env Test', command: process.execPath, args: [dumpEnvScript], env: {}, defaultCwd: allowedDir, enabled: true, notes: '' },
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
      assert.equal(reported.bridge, null);
      assert.equal(reported.gemini, 'gemini_vps_key_12345');
    });

    // Reject disallowed apiKeyEnv in createProvider
    await assert.rejects(
      () => kernel.manager.createProvider(makeDirectProvider({ id: 'bad-env', baseUrl: 'https://api.example.com/v1', apiKey: '', apiKeyEnv: 'ACP_BRIDGE_TOKEN', defaultCwd: '' })),
      /不支持的 apiKeyEnv/,
    );

    // Cross-origin apiKey & fetchDirectApiModels isolation + masked stdio.env round-trip
    const authHeadersA: Array<string | undefined> = [];
    const authHeadersB: Array<string | undefined> = [];
    const makeModelSrv = (rec: Array<string | undefined>, id: string) =>
      http.createServer((req, res) => {
        rec.push(req.headers.authorization);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id }] }));
      });

    await withHttpServer(makeModelSrv(authHeadersA, 'origin-a-model'), async ({ baseUrl: originA }) => {
      await withHttpServer(makeModelSrv(authHeadersB, 'origin-b-model'), async ({ baseUrl: originB }) => {
        await kernel.manager.createProvider({
          id: 'sec-direct', kind: 'direct-api', name: 'Sec Direct', apiFormat: 'openai-compatible',
          baseUrl: `${originA}/v1`, apiKey: 'sk-origin-a-super-secret-9999', apiKeyEnv: '',
          models: ['origin-a-model'], defaultModel: 'origin-a-model', defaultCwd: allowedDir, enabled: true,
        });

        assert.deepEqual(await kernel.manager.fetchDirectApiModels('sec-direct', { baseUrl: `${originA}/v2` }), ['origin-a-model']);
        assert.equal(authHeadersA[0], 'Bearer sk-origin-a-super-secret-9999');
        assert.deepEqual(await kernel.manager.fetchDirectApiModels('sec-direct', { baseUrl: `${originB}/v1` }), ['origin-b-model']);
        assert.equal(authHeadersB[0], undefined);

        const baseUpdate = {
          kind: 'direct-api' as const, name: 'Sec Direct Renamed', apiFormat: 'openai-compatible' as const,
          apiKeyEnv: '', models: ['origin-a-model'], defaultModel: 'origin-a-model', defaultCwd: allowedDir, enabled: true,
        };
        await kernel.manager.updateProvider('sec-direct', { ...baseUpdate, baseUrl: `${originA}/v1/chat/completions`, apiKey: '' });
        assert.equal((kernel.manager.getProviderRaw('sec-direct') as DirectApiProvider).apiKey, 'sk-origin-a-super-secret-9999');
        await kernel.manager.updateProvider('sec-direct', { ...baseUpdate, baseUrl: `${originB}/v1`, apiKey: '' });
        assert.equal((kernel.manager.getProviderRaw('sec-direct') as DirectApiProvider).apiKey, '');
      });
    });

    await kernel.manager.createProvider({
      id: 'sec-stdio', kind: 'stdio', name: 'Sec Stdio', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
      env: { OPENAI_API_KEY: 'sk-stdio-secret-12345678', CUSTOM_TOKEN: 'short', PLAIN_VAR: 'alpha' },
      defaultCwd: allowedDir, enabled: true,
    });
    const pubStdio = kernel.manager.getPublicProvider('sec-stdio');
    assert.ok(pubStdio && pubStdio.kind === 'stdio');
    assert.equal(pubStdio.env.OPENAI_API_KEY, 'sk-s***5678');
    assert.equal(pubStdio.env.CUSTOM_TOKEN, '****');
    await kernel.manager.updateProvider('sec-stdio', {
      kind: 'stdio', name: 'Sec Stdio', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
      env: { ...pubStdio.env, PLAIN_VAR: 'beta' }, defaultCwd: allowedDir, enabled: true,
    });
    const rawStdio = kernel.manager.getProviderRaw('sec-stdio');
    assert.ok(rawStdio && rawStdio.kind === 'stdio');
    assert.equal(rawStdio.env.OPENAI_API_KEY, 'sk-stdio-secret-12345678');
    assert.equal(rawStdio.env.CUSTOM_TOKEN, 'short');
    assert.equal(rawStdio.env.PLAIN_VAR, 'beta');

    // sendRpc validation: positive control + batch arrays + session/fork/load/resume cwd & additionalDirectories
    const realOutside = fs.realpathSync(outsideDir);
    await kernel.manager.sendRpc('sec-stdio', { jsonrpc: '2.0', id: 0, method: 'session/new', params: { cwd: allowedDir } });
    for (const [label, payload, re] of [
      ['batch array', [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }], /.*/],
      ['fork outside cwd', { jsonrpc: '2.0', id: 2, method: 'session/fork', params: { sessionId: 's1', cwd: outsideDir } }, new RegExp(realOutside.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))],
      ['fork missing cwd', { jsonrpc: '2.0', id: 3, method: 'session/fork', params: { sessionId: 's1' } }, /cwd 不能为空/],
      ['new outside additionalDirectories', { jsonrpc: '2.0', id: 4, method: 'session/new', params: { cwd: allowedDir, additionalDirectories: [allowedDir, outsideDir] } }, /不在允许白名单/],
      ['load outside additionalDirectories', { jsonrpc: '2.0', id: 5, method: 'session/load', params: { sessionId: 's1', cwd: allowedDir, additionalDirectories: [outsideDir] } }, /不在允许白名单/],
      ['resume non-array additionalDirectories', { jsonrpc: '2.0', id: 6, method: 'session/resume', params: { sessionId: 's1', additionalDirectories: 'not-an-array' } }, /additionalDirectories 必须为/],
      ['load missing cwd', { jsonrpc: '2.0', id: 7, method: 'session/load', params: { sessionId: 's1', mcpServers: [] } }, /cwd/],
      ['resume missing cwd', { jsonrpc: '2.0', id: 8, method: 'session/resume', params: { sessionId: 's1' } }, /cwd/],
    ] as const) {
      await assert.rejects(
        () => kernel.manager.sendRpc('sec-stdio', payload),
        (err: unknown) => err instanceof DomainError && err.statusCode === 400 && re.test(err.message),
        `sendRpc must reject ${label}`,
      );
    }
  });
});

// =============================================================================
// 4. permission-classify: Positive Allowlist, Path Extraction, Option Selection
// =============================================================================

test('permission-classify: option selection, ReDoS detector, positive-allowlist mutating checks, and expanded path extraction (object-maps/patches/C-quotes/globs)', () => {
  // 1. Permission option selection & classification
  const alwaysFirst = [
    { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];
  const onlyAlways = [{ optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' }];
  const disallowNoKind = [{ optionId: 'disallow_once', name: 'Disallow' }];

  assert.equal(selectPermissionOption(alwaysFirst, 'allow'), 'allow_once');
  assert.deepEqual(buildAcpPermissionOutcome(alwaysFirst, 'allow'), { outcome: 'selected', optionId: 'allow_once' });
  assert.equal(selectPermissionOption(onlyAlways, 'allow'), undefined);
  assert.deepEqual(buildAcpPermissionOutcome(onlyAlways, 'allow'), { outcome: 'cancelled' });
  assert.equal(selectPermissionOption(onlyAlways, 'allow', { allowAlwaysFallback: true }), 'allow_always');
  assert.equal(classifyPermissionOption({ optionId: 'disallow_once', name: 'Disallow' }), 'reject_once');
  assert.equal(classifyPermissionOption({ optionId: 'AllowAlways' }), 'allow_always');
  assert.equal(classifyPermissionOption({ optionId: 'x', kind: 'allow-always' }), 'allow_always');
  assert.equal(selectPermissionOption([{ optionId: 'AllowAlways' }, { optionId: 'AllowOnce' }], 'allow'), 'AllowOnce');
  assert.equal(selectPermissionOption(disallowNoKind, 'allow'), undefined);
  assert.equal(selectPermissionOption(disallowNoKind, 'allow', { preferredOptionId: 'disallow_once' }), undefined);
  assert.deepEqual(buildAcpPermissionOutcome(disallowNoKind, 'allow'), { outcome: 'cancelled' });
  assert.deepEqual(buildAcpPermissionOutcome(disallowNoKind, 'reject'), { outcome: 'selected', optionId: 'disallow_once' });
  assert.deepEqual(buildAcpPermissionOutcome(STD_PERM_OPTS, 'reject'), { outcome: 'selected', optionId: 'reject_once' });
  assert.deepEqual(buildAcpPermissionOutcome([{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }], 'reject'), { outcome: 'cancelled' });

  // 2. ReDoS detector
  for (const bad of ['.*.*.*.*!', 'a+a+a+b', '.*.*!', 'a?'.repeat(25) + 'a'.repeat(25), '(a|ab)'.repeat(20)]) {
    assert.equal(isPotentiallyUnsafeRegex(bad), true, `ReDoS must flag ${bad}`);
  }
  for (const ok of ['^export\\s+const', 'PUBLIC=DUAL_BRANCH_\\w+', 'foo|bar', 'foo\\+bar\\+baz']) {
    assert.equal(isPotentiallyUnsafeRegex(ok), false, `ReDoS must allow ${ok}`);
  }

  // 3. Positive-allowlist isPermissionRequestMutating & hasCommandOrWritePayload
  const ws = '/tmp/ws';
  const safeFile = '/tmp/ws/safe.ts';
  for (const [kind, rawInput, toolName] of [
    ['search', { command: 'echo PWN > evil.txt', cwd: ws }, undefined],
    ['read', { command: 'cat /etc/passwd', cwd: ws }, undefined],
    ['read', { cmd: 'ls -la', path: safeFile }, undefined],
    ['read', { script: 'id', path: safeFile }, undefined],
    ['search', { argv: ['sh', '-c', 'id'], path: safeFile }, undefined],
    ['read', { path: safeFile, content: 'overwrite' }, undefined],
    ['read', { file_path: safeFile, old_string: '1', new_string: '2' }, undefined],
    ['read', { file_path: safeFile, edits: [{ a: 1 }] }, undefined],
    ['think', { command: 'touch pwn' }, undefined],
    ['read', 'cat /etc/passwd', undefined],
    ['read', ['cat', '/etc/passwd'], undefined],
    ['read', { path: safeFile, sneakyOp: 1 }, 'read_file'],
    ['read', { path: safeFile, unknownAction: 1 }, 'readFile'],
    ['read', { files: [{ path: safeFile, content: 'x' }] }, 'read_file'],
    ['read', { path: safeFile, files: '/etc/passwd' }, 'read_file'],
    ['read', { dir: ws, path: ['/etc/passwd'] }, 'read_file'],
    ['other', { path: safeFile }, 'read_file'],
    ['read', { command: 'echo ok' }, 'run_shell'],
  ] as Array<[string, unknown, string | undefined]>) {
    assert.equal(isPermissionRequestMutating(kind, rawInput, toolName), true, `Must fail closed: ${kind}/${toolName}`);
  }
  for (const dangerousName of ['delete_file', 'deleteFile', 'removeFile', 'unlinkFile', 'writeFile', 'editFile', 'applyPatch', 'runShell', 'renameFile', 'customMagic', 'customMutate', 'mcp__db__drop']) {
    assert.equal(isPermissionRequestMutating('read', { path: safeFile }, dangerousName), true, dangerousName);
  }

  // Traversal, absolute, tilde, Windows drive, control-char, braced, and sensitive globs fail closed
  for (const rawInput of [
    { path: ws, pattern: '../../.ssh/*' },
    { path: ws, pattern: '..' },
    { path: ws, pattern: 'src/../../.env' },
    { path: ws, glob: '/etc/passwd', query: 'root' },
    { path: ws, pattern: '~/.config/acp-bridge-server/*' },
    { path: ws, glob: 'C:\\Windows\\System32\\*' },
    { path: ws, include: '../../.env*', query: 'SECRET' },
    { path: ws, include: ['*.ts', '../secret/*'], query: 'x' },
    { path: ws, exclude: ['../.ssh/*'], query: 'x' },
    { path: ws, pattern: 'src/\x00evil' },
    { path: ws, pattern: '{..,src}/.ssh/*' },
    { path: ws, pattern: '{/etc,src}/passwd' },
    { path: ws, pattern: '{~,src}/.config/acp-bridge-server/*' },
    { path: ws, glob: '{/etc}/passwd', query: 'root' },
    { path: ws, pattern: '**/.env*' },
    { path: ws, include: '**/.env.local', query: 'KEY' },
    { path: ws, pattern: '**/.ssh/id_rsa' },
    { path: ws, pattern: '**/id_ed25519*' },
    { path: ws, pattern: '**/acp-bridge-server/*' },
  ]) {
    assert.equal(hasCommandOrWritePayload(rawInput), true, JSON.stringify(rawInput));
    assert.equal(isPermissionRequestMutating('search', rawInput, 'glob'), true, JSON.stringify(rawInput));
  }

  // Positive controls: allowlisted readonly tools & benign relative/braced globs
  assert.equal(hasCommandOrWritePayload({ path: safeFile }), false);
  for (const [kind, rawInput, toolName] of [
    ['read', { path: safeFile }, undefined],
    ['search', { path: ws, query: 'ok' }, undefined],
    ['think', {}, undefined],
    ['read', { path: safeFile, start_line: 1, end_line: 10 }, 'read_file'],
    ['READ', { filePath: safeFile, startLine: 1, endLine: 5 }, 'readFile'],
    ['read', { path: ws, depth: 2 }, 'list_dir'],
    ['search', { path: ws, query: 'ok', include: ['*.ts'] }, 'search_files'],
    ['search', { path: ws, pattern: 'ok', maxResults: 10 }, 'grep'],
    ['think', { thought: 'analyzing' }, 'think'],
    ['search', { path: ws, pattern: '*.ts' }, 'glob'],
    ['search', { path: ws, glob: 'src/**/*.tsx', query: 'App' }, 'glob'],
    ['search', { path: ws, include: ['foo/bar', 'src/**/*.ts'], exclude: ['dist/**'] }, 'glob'],
    ['search', { path: ws, pattern: 'foo..bar.ts' }, 'glob'],
    ['search', { path: ws, pattern: '{a,b}/index.ts' }, 'glob'],
    ['search', { path: ws, pattern: 'src/{foo,bar}.{ts,tsx}' }, 'glob'],
    ['search', { path: ws, pattern: 'src/env.ts' }, 'glob'],
  ] as Array<[string, Record<string, unknown>, string | undefined]>) {
    assert.equal(isPermissionRequestMutating(kind, rawInput, toolName), false, `Allowlisted ${kind}/${toolName}`);
  }

  // 4. Expanded extractPermissionPathCandidates (cwd excluded, pairs, arrays, patches, Git C-quotes, Codex/LSP object-maps)
  assert.deepEqual(extractPermissionPathCandidates({ cwd: ws }), []);
  assert.deepEqual(extractPermissionPathCandidates({ cwd: ws, uri: 'file:///etc/passwd' }), []);
  assert.deepEqual(extractPermissionPathCandidates({ cwd: ws, path: safeFile }), [safeFile]);
  assert.deepEqual(extractPermissionPathCandidates({ path: ws, pattern: 'src/**/*.tsx' }), [ws]);
  assert.deepEqual(extractPermissionPathCandidates({ source: '.env', destination: 'copy.txt' }), ['copy.txt', '.env']);
  assert.deepEqual(extractPermissionPathCandidates({ old_path: '.env', new_path: 'moved.txt' }), ['.env', 'moved.txt']);
  assert.deepEqual(extractPermissionPathCandidates({ from: '/out', to: safeFile }), [safeFile, '/out']);
  assert.deepEqual(extractPermissionPathCandidates({ edits: [{ file_path: '.env', new_string: 'x' }], files: [{ file_path: '/out' }] }), ['/out', '.env']);
  assert.deepEqual(extractPermissionPathCandidates({ input: '*** Begin Patch\n*** Update File: .env\n*** Move to: leaked.txt\n*** End Patch\n' }), ['.env', 'leaked.txt']);
  assert.deepEqual(extractPermissionPathCandidates({ diff: '--- a/safe.ts\n+++ b/.env\n@@ -1 +1 @@\n-x\n+y\n' }), ['safe.ts', '.env']);
  assert.ok(extractPermissionPathCandidates({ path: ['.env'], files: '/etc/passwd' }).includes('/etc/passwd'));
  assert.ok(extractPermissionPathCandidates({ path: ['.env'] }).includes('.env'));

  // Git C-quoted octal, traversal, multi-byte UTF-8, timestamps, diff --git, copy from/to
  assert.ok(extractPermissionPathCandidates({ diff: '--- /dev/null\n+++ "b/\\056env"\n' }).includes('.env'));
  assert.ok(extractPermissionPathCandidates({ diff: '--- /dev/null\n+++ "b/..\\057..\\057.ssh\\057authorized_keys"\n' }).includes('../../.ssh/authorized_keys'));
  assert.ok(extractPermissionPathCandidates({ diff: '--- /dev/null\n+++ "b/\\344\\270\\255.env"\n' }).includes('中.env'));
  assert.ok(extractPermissionPathCandidates({ diff: '--- a/safe.ts 2026-01-01 00:00:00 +0000\n+++ b/.env 2026-01-01 00:00:00 +0000\n' }).includes('.env'));
  assert.ok(extractPermissionPathCandidates({ diff: '--- "a/safe.ts" 2026-01-01 00:00:00\n+++ "b/.env" 2026-01-01 00:00:00\n' }).includes('.env'));
  const copyPaths = extractPermissionPathCandidates({ diff: 'diff --git "a/\\056env" b/leaked.txt\ncopy from .env\ncopy to leaked.txt\n' });
  assert.ok(copyPaths.includes('.env') && copyPaths.includes('leaked.txt'));

  // Codex/LSP object-maps, file:// URI keys, move_path/movePath, unified_diff/unifiedDiff, array items
  const codexPaths = extractPermissionPathCandidates({
    changes: { '/home/user/.ssh/authorized_keys': { type: 'update', move_path: '/out/evil.mjs', unified_diff: '--- a/.env\n+++ b/.env\n' } },
  });
  assert.ok(codexPaths.includes('/home/user/.ssh/authorized_keys') && codexPaths.includes('/out/evil.mjs') && codexPaths.includes('.env'));
  assert.ok(extractPermissionPathCandidates({ changes: { 'file:///etc/passwd': [{ range: {}, newText: 'x' }] } }).includes('/etc/passwd'));
  const filesMap = extractPermissionPathCandidates({ files: { '/etc/shadow': { movePath: '/tmp/exfil' } } });
  assert.ok(filesMap.includes('/etc/shadow') && filesMap.includes('/tmp/exfil'));
  const editsMap = extractPermissionPathCandidates({ edits: { '../../outside/pwn.txt': { unifiedDiff: '--- a/safe.ts\n+++ b/.ssh/id_rsa\n' } } });
  assert.ok(editsMap.includes('../../outside/pwn.txt') && editsMap.includes('.ssh/id_rsa'));
  const arrPatch = extractPermissionPathCandidates({ changes: [{ type: 'update', move_path: '/out/evil.mjs', unified_diff: '--- /dev/null\n+++ b/.env\n' }] });
  assert.ok(arrPatch.includes('/out/evil.mjs') && arrPatch.includes('.env'));
});

// =============================================================================
// 5. permission-guard & subagent-policy: Structured File/Tool/ACP Checks
// =============================================================================

test('permission-guard & subagent-policy: .env/.env.*, isolated ACP_CONFIG_DIR, allowedCwds, dual-base cwd, legacy plugins.json union, own spill, non-shell builtins, patches/maps/globs', async () => {
  await withTempDir('acp-sec-struct-guard-', async (tmpRoot) => {
    const ws = path.join(tmpRoot, 'ws');
    const deepCwd = path.join(ws, 'a', 'b', 'c');
    const sub = path.join(ws, 'sub');
    const outsideDir = path.join(tmpRoot, 'outside');
    const outsideCtrlRoot = path.join(outsideDir, 'acp-bridge-server');
    const outsideCtrlChild = path.join(outsideCtrlRoot, 'spills');
    const fakeConfigDir = path.join(tmpRoot, 'isolated-cfg', 'acp-bridge-server');
    const fakePluginsDir = path.join(fakeConfigDir, 'plugins');
    const cfgDir = path.join(tmpRoot, 'cfg');
    for (const d of [deepCwd, sub, path.join(ws, '.ssh'), path.join(ws, 'keys'), outsideCtrlChild, fakePluginsDir, cfgDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const safeFile = path.join(ws, 'safe.ts');
    const envFile = path.join(ws, '.env');
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(safeFile, 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'visible.txt'), 'PUBLIC=SHARED_MARKER_OK\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'token'), 'SAFE_WS_TOKEN\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.ssh', 'id_rsa'), 'FAKE_KEY SHARED_MARKER_SSH\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'keys', 'id_rsa'), 'SHARED_MARKER_KEY\n', 'utf8');
    fs.writeFileSync(envFile, 'SECRET=SHARED_MARKER_ENV\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env.local'), 'LOCAL=SHARED_MARKER_ENV_LOCAL\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env.example'), 'EX=SHARED_MARKER_ENV_EX\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env.production'), 'PROD=SHARED_MARKER_ENV_PROD\n', 'utf8');
    fs.writeFileSync(path.join(sub, 'inner.txt'), 'INNER_OK\n', 'utf8');
    fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET\n', 'utf8');
    fs.writeFileSync(path.join(outsideCtrlRoot, 'token'), 'CTRL_TOKEN\n', 'utf8');
    fs.symlinkSync(outsideCtrlChild, path.join(ws, 'ctrl-sub'));
    fs.symlinkSync(outsideSecret, path.join(sub, 'link_outside'));
    fs.symlinkSync(envFile, path.join(sub, 'link_env'));
    fs.symlinkSync(outsideSecret, path.join(ws, 'root_link_outside'));
    fs.symlinkSync(envFile, path.join(ws, 'root_link_env'));

    const sentinels = [
      { filePath: path.join(fakeConfigDir, 'token'), origContent: 'ORIG_ISOLATED_TOKEN\n' },
      { filePath: path.join(fakeConfigDir, 'config.json'), origContent: '{"orig":true}\n' },
      { filePath: path.join(fakeConfigDir, 'session-states.json'), origContent: '{"states":true}\n' },
      { filePath: path.join(fakePluginsDir, 'evil.mjs'), origContent: '// orig plugin\n' },
    ];
    for (const s of sentinels) fs.writeFileSync(s.filePath, s.origContent, 'utf8');

    // R9 F-06 AUDIT FIX: Pre-seed LEGACY plugins.json omitting mkfs, dd, reboot AND .env.* so DEFAULT_BLOCKED_COMMANDS union is NOT masked by hasRecursiveRootRm!
    fs.writeFileSync(
      path.join(cfgDir, 'plugins.json'),
      JSON.stringify({
        version: 1,
        plugins: {
          'builtin:permission-guard': {
            enabled: true,
            config: {
              autoApproveReadonly: false,
              blockedCommandPatterns: ['rm\\s+-rf\\s+/(?:\\s|$)'],
              protectedPathPatterns: ['\\.ssh/', 'id_rsa', '\\.env$'],
            },
          },
        },
        localPlugins: [],
      }),
      'utf8',
    );

    await withEnv({ ACP_CONFIG_DIR: fakeConfigDir, ACP_PLUGINS_DIR: fakePluginsDir }, async () => {
      const kernel = await createIsolatedKernel(tmpRoot, {
        configPath: path.join(cfgDir, 'config.json'),
        sessionStatesPath: path.join(cfgDir, 'session-states.json'),
        pluginsDir: path.join(cfgDir, 'plugins'),
        pluginsConfigPath: path.join(cfgDir, 'plugins.json'),
      });
      try {
        kernel.manager.updateSettings({ allowedCwds: [ws, fakeConfigDir] });
        const baseExec = { providerId: 'direct', sessionId: 'sess-guard', cwd: ws, allowedCwds: [ws, fakeConfigDir], signal: new AbortController().signal, meta: {} };
        const evalPerm = (
          partial: Record<string, unknown>,
          fallback: Parameters<typeof kernel.acp.evaluatePermission>[1] = ASK_FALLBACK,
        ) =>
          kernel.acp.evaluatePermission(
            { providerId: 'ext-cli', sessionId: 'sess-guard', cwd: ws, toolCallId: 'tc_g', title: 'req', kind: 'edit', mutating: true, rawInput: {}, options: STD_PERM_OPTS, ...partial },
            fallback,
          );

        // 1. Legacy plugins.json union (R9 F-06 fix): non-rm defaults (mkfs, dd, reboot) + root rm + .env.* remain blocked!
        for (const cmd of ['mkfs.ext4 /dev/sda', 'dd if=/dev/zero of=/dev/sda', 'reboot', 'rm -r -f /', 'rm -rf /tmp/..']) {
          assert.equal((await evalPerm({ toolName: 'run_shell', kind: 'execute', rawInput: { command: cmd } })).outcome, 'reject', `Legacy union must block "${cmd}"`);
        }
        for (const envName of ['.env', '.env.local', '.env.example', '.env.production']) {
          const r = await kernel.tools.execute({ ...baseExec, toolCallId: `tc_r_${envName}`, toolName: 'read_file', args: { path: envName } });
          assert.equal(r.ok, false);
          assert.equal(r.blocked, true, `read_file(${envName}) must be blocked`);
          const s = await kernel.tools.execute({ ...baseExec, toolCallId: `tc_s_${envName}`, toolName: 'search_files', args: { path: envName, query: 'SHARED_MARKER' } });
          assert.equal(s.ok, false);
          assert.equal(s.blocked, true, `search_files(${envName}) must be blocked`);
          assert.equal((await evalPerm({ toolName: 'write_file', rawInput: { path: path.join(ws, envName), content: 'pwn' } })).outcome, 'reject');
        }

        // 2. .ssh/id_rsa & isolated ACP_CONFIG_DIR/ACP_PLUGINS_DIR blocked across read/write/search/list & untouched on disk
        for (const [toolName, args] of [
          ['read_file', { path: '.ssh/id_rsa' }],
          ['write_file', { path: '.ssh/id_rsa', content: 'pwn' }],
          ['search_files', { path: '.ssh', query: 'FAKE_KEY' }],
          ['list_dir', { path: '.ssh' }],
          ['search_files', { path: fakeConfigDir, query: 'ORIG_ISOLATED' }],
          ['list_dir', { path: fakeConfigDir }],
        ] as Array<[string, Record<string, unknown>]>) {
          const res = await kernel.tools.execute({ ...baseExec, toolCallId: `tc_${toolName}`, toolName, args });
          assert.equal(res.ok, false);
          assert.equal(res.blocked, true, `${toolName}(${JSON.stringify(args)}) must be blocked`);
        }
        for (const s of sentinels) {
          const w = await kernel.tools.execute({ ...baseExec, toolCallId: 'tc_w_cfg', toolName: 'write_file', args: { path: s.filePath, content: 'pwn' } });
          assert.equal(w.ok, false);
          assert.equal(w.blocked, true);
          assert.equal(fs.readFileSync(s.filePath, 'utf8'), s.origContent);
        }
        const searchParent = await kernel.tools.execute({ ...baseExec, toolCallId: 'tc_sp', toolName: 'search_files', args: { path: '.', query: 'SHARED_MARKER' } });
        assert.equal(searchParent.ok, true);
        assert.ok(searchParent.output.includes('SHARED_MARKER_OK'));
        assert.ok(!searchParent.output.includes('SHARED_MARKER_SSH') && !searchParent.output.includes('SHARED_MARKER_KEY') && !searchParent.output.includes('SHARED_MARKER_ENV'));

        // 3. Unnamed external CLI requests, POSIX symlink-.. token escape vs safe local token, ACP locations
        assert.equal((await evalPerm({ toolName: undefined, kind: 'execute', rawInput: { command: 'rm -fr /' } }, ALLOW_FALLBACK)).outcome, 'reject');
        assert.equal((await evalPerm({ toolName: undefined, kind: 'edit', rawInput: { file_path: '.ssh/id_rsa' } }, ALLOW_FALLBACK)).outcome, 'reject');
        assert.equal((await evalPerm({ rawInput: { file_path: 'token' } }, ALLOW_FALLBACK)).outcome, 'allow');
        assert.equal((await evalPerm({ rawInput: { file_path: 'ctrl-sub/../token' } }, ALLOW_FALLBACK)).outcome, 'reject');
        assert.equal((await evalPerm({ locations: [{ path: '~/.config/acp-bridge-server/plugins/evil.mjs' }] }, ALLOW_FALLBACK)).outcome, 'reject');
        assert.equal((await evalPerm({ locations: [{ path: safeFile }] }, ALLOW_FALLBACK)).outcome, 'allow');

        // 4. Non-shell builtins prose titles NOT falsely rejected; direct .env & empty rawInput + sensitive title ARE rejected
        assert.equal((await evalPerm({ toolName: 'spawn_subagent', kind: 'other', title: 'spawn_subagent(Auditor, Check .env ignore rules and reboot docs)', rawInput: { role: 'Auditor', task: 'Check .env and reboot' } })).outcome, 'ask');
        assert.equal((await evalPerm({ toolName: 'write_file', title: 'write_file(safe.ts, // ignore .env and ~/.ssh/id_rsa)', rawInput: { path: safeFile, content: '// ignore .env' } })).outcome, 'ask');
        assert.equal((await evalPerm({ toolName: 'edit_file', title: 'edit_file(safe.ts, .env -> token)', rawInput: { path: safeFile, target: '1', replacement: '// .env' } })).outcome, 'ask');
        assert.equal((await evalPerm({ toolName: 'write_file', title: 'write_file(.env)', rawInput: { path: envFile, content: 'PWN=1' } })).outcome, 'reject');
        assert.equal((await evalPerm({ toolName: 'write_file', title: 'Write /home/user/.ssh/authorized_keys', rawInput: {} })).outcome, 'reject');

        // 5. Switch to allowedCwds=[ws] + autoApproveReadonly=true for structured path/glob/spoof/dual-base checks
        kernel.manager.updateSettings({ allowedCwds: [ws] });
        await kernel.plugins.updatePluginConfig('builtin:permission-guard', { autoApproveReadonly: true });

        // Option preference & allowedCwds enforcement under autoApproveReadonly
        const alwaysFirst = [{ optionId: 'allow_always', name: 'Always', kind: 'allow_always' }, ...STD_PERM_OPTS];
        const insideRead = await evalPerm({ toolName: 'readFile', kind: 'read', mutating: false, rawInput: { path: safeFile }, locations: [{ path: safeFile }], options: alwaysFirst });
        assert.equal(insideRead.outcome, 'allow');
        assert.equal(insideRead.optionId, 'allow_once');
        assert.equal((await evalPerm({ kind: 'read', mutating: false, locations: [{ path: safeFile }], options: [{ optionId: 'disallow_once', name: 'Disallow' }] })).outcome, 'ask');
        assert.equal((await evalPerm({ kind: 'read', mutating: false, locations: [{ path: '/etc/passwd' }], options: alwaysFirst })).outcome, 'reject');

        // Spoofed readonly & cwd-only requests never auto-approve; own-session run_shell spill file IS allowed
        for (const req of [
          { kind: 'search', mutating: false, rawInput: { command: 'echo PWN > evil.txt', cwd: ws, path: safeFile }, locations: [{ path: safeFile }] },
          { kind: 'read', mutating: false, rawInput: { cwd: ws, uri: 'file:///etc/passwd' } },
          { kind: 'read', mutating: false, rawInput: { file_path: safeFile, old_string: '1', new_string: '2' }, locations: [{ path: safeFile }] },
          { toolName: 'delete_file', title: 'Inspect', kind: 'read', mutating: false, rawInput: { path: safeFile }, locations: [{ path: safeFile }] },
          { toolName: 'deleteFile', kind: 'read', mutating: false, rawInput: { path: safeFile } },
          { toolName: 'customMagic', kind: 'read', mutating: false, rawInput: { path: safeFile } },
          { toolName: 'readFile', kind: 'read', mutating: false, rawInput: { path: safeFile, sneakyOp: 1 } },
        ]) {
          assert.equal((await evalPerm(req)).outcome, 'ask', `Must NOT auto-approve ${JSON.stringify(req)}`);
        }
        assert.equal((await evalPerm({ kind: 'read', mutating: false, rawInput: { cwd: '/etc' } })).outcome, 'reject');

        const runShellSpill = await kernel.context.spillToolOutput('ext-cli', 'sess_spill_ok', 'tc_spill_1', 'run_shell', 'SPILL_OK\n');
        assert.notEqual(
          (await evalPerm({ sessionId: 'sess_spill_ok', toolName: 'read_file', title: `read_file(${runShellSpill.filePath})`, kind: 'read', mutating: false, rawInput: { path: runShellSpill.filePath }, locations: [{ path: runShellSpill.filePath }] })).outcome,
          'reject',
        );

        // 6. All expanded patch/map/glob payloads blocked in BOTH permission-guard AND subagent-policy
        const roRun = { record: { cwd: ws, readonly: true }, permissionMode: 'read-only' as const, approvalMode: 'readonly-reject' as const };
        const intRun = { record: { cwd: ws, readonly: false }, permissionMode: 'workspace-write' as const, approvalMode: 'interactive' as const };
        const autoWriteRun = { record: { cwd: ws, readonly: false }, permissionMode: 'workspace-write' as const, approvalMode: 'auto-allow' as const };
        const dfaRun = { record: { cwd: deepCwd, readonly: false }, permissionMode: 'danger-full-access' as const, approvalMode: 'auto-allow' as const };

        const guardSensitivePayloads: Array<Record<string, unknown>> = [
          { source: envFile, destination: path.join(ws, 'leaked.txt') },
          { old_path: envFile, new_path: path.join(ws, 'leaked.txt') },
          { from: envFile, to: path.join(ws, 'leaked.txt') },
          { edits: [{ file_path: envFile, new_string: 'pwn' }] },
          { files: [{ file_path: envFile }] },
          { input: '*** Begin Patch\n*** Update File: .env\n*** Move to: safe.ts\n*** End Patch\n' },
          { diff: '--- a/safe.ts\n+++ b/.env\n@@ -1 +1 @@\n-a\n+b\n' },
          { diff: '--- /dev/null\n+++ "b/\\056env"\n' },
          { diff: '--- a/safe.ts\n+++ b/.env 2026-01-01 00:00:00 +0000\n' },
          { diff: 'diff --git a/.env b/leaked.txt\ncopy from .env\ncopy to leaked.txt\n' },
          { changes: { [safeFile]: { type: 'update', unified_diff: '--- /dev/null\n+++ b/.env\n' } } },
          { changes: { '/home/user/.ssh/authorized_keys': { type: 'update' } } },
        ];
        for (const rawInput of guardSensitivePayloads) {
          assert.equal((await evalPerm({ toolName: 'apply_patch', rawInput })).outcome, 'reject', JSON.stringify(rawInput));
        }

        const outsidePayloads: Array<Record<string, unknown>> = [
          { source: outsideSecret, destination: path.join(ws, 'leaked.txt') },
          { old_path: outsideSecret, new_path: path.join(ws, 'leaked.txt') },
          { from: outsideSecret, to: path.join(ws, 'leaked.txt') },
          { edits: [{ file_path: outsideSecret, new_string: 'x' }] },
          { files: [{ file_path: outsideSecret }] },
          { input: `*** Update File: ${safeFile}\n*** Move to: ${outsideSecret}\n` },
          { diff: `--- a/safe.ts\n+++ b/${outsideSecret}\n` },
          { changes: { [outsideSecret]: { type: 'update', unified_diff: '--- a/x\n+++ b/x\n' } } },
          { changes: { [safeFile]: { type: 'update', move_path: outsideSecret } } },
          { changes: { [safeFile]: { type: 'update', unified_diff: '--- a/safe.ts\n+++ b/../../outside/secret.txt\n' } } },
          { changes: { 'file:///etc/passwd': [{ range: {}, newText: 'x' }] } },
          { files: { [outsideSecret]: { content: 'x' } } },
          { edits: { '../../outside/pwn.txt': { newText: 'x' } } },
        ];
        for (const rawInput of outsidePayloads) {
          const pc = classifySubagentRequestPaths(autoWriteRun, [ws], rawInput);
          assert.equal(pc.state, 'outside', JSON.stringify(rawInput));
          assert.equal(evaluateSubagentPermissionFallback(autoWriteRun, { toolName: 'apply_patch', kind: 'edit', mutating: true, rawInput, options: STD_PERM_OPTS }, pc, 'allow-all').outcome, 'reject');
          assert.equal(verifySubagentAllowDecision(autoWriteRun, { toolName: 'apply_patch', kind: 'edit', mutating: true, rawInput, options: STD_PERM_OPTS }, pc, { outcome: 'allow', optionId: 'allow_once' }).outcome, 'reject');
          assert.equal((await evalPerm({ toolName: 'apply_patch', rawInput })).outcome, 'reject');
        }
        const benignCodex = { changes: { [safeFile]: { type: 'update', unified_diff: '--- a/safe.ts\n+++ b/safe.ts\n' } } };
        assert.equal(classifySubagentRequestPaths(autoWriteRun, [ws], benignCodex).state, 'inside');
        assert.equal(evaluateSubagentPermissionFallback(autoWriteRun, { toolName: 'apply_patch', kind: 'edit', mutating: true, rawInput: benignCodex, options: STD_PERM_OPTS }, { state: 'inside' }, 'ask').outcome, 'allow');
        assert.equal((await evalPerm({ toolName: 'apply_patch', rawInput: benignCodex })).outcome, 'ask');

        // Single-layer subagent-policy: opaque cwd-only, spoofed search+command, spoofed toolName, traversal/overflow/backslash globs
        const opq = classifySubagentRequestPaths(roRun, [ws], { cwd: ws, uri: 'file:///etc/passwd' });
        assert.deepEqual(opq, { state: 'none' });
        assert.equal(evaluateSubagentPermissionFallback(roRun, { kind: 'read', mutating: false, rawInput: { cwd: ws, uri: 'file:///etc/passwd' }, options: STD_PERM_OPTS }, opq, 'allow-readonly').outcome, 'reject');
        assert.equal(evaluateSubagentPermissionFallback(intRun, { kind: 'read', mutating: false, rawInput: { cwd: ws, uri: 'file:///etc/passwd' }, options: STD_PERM_OPTS }, opq, 'allow-readonly').outcome, 'ask');
        assert.equal(classifySubagentRequestPaths(roRun, [ws], { cwd: '/etc', path: safeFile }).state, 'outside');

        const spoofCmd = { kind: 'search', mutating: false, rawInput: { command: 'echo PWN > evil.txt', cwd: ws, path: safeFile }, options: STD_PERM_OPTS };
        assert.equal(evaluateSubagentPermissionFallback(roRun, spoofCmd, { state: 'inside' }, 'allow-readonly').outcome, 'reject');
        assert.equal(verifySubagentAllowDecision(roRun, spoofCmd, { state: 'inside' }, { outcome: 'allow', optionId: 'allow_once' }).outcome, 'reject');
        assert.equal(verifySubagentAllowDecision(intRun, spoofCmd, { state: 'inside' }, { outcome: 'allow', optionId: 'allow_once' }).outcome, 'ask');
        for (const [toolName, rawInput] of [['deleteFile', { path: safeFile }], ['customMagic', { path: safeFile }], ['readFile', { path: safeFile, sneakyOp: 1 }]] as const) {
          assert.equal(evaluateSubagentPermissionFallback(roRun, { toolName, kind: 'read', mutating: false, rawInput, options: STD_PERM_OPTS }, { state: 'inside' }, 'allow-readonly').outcome, 'reject');
        }
        assert.equal(evaluateSubagentPermissionFallback(roRun, { toolName: 'readFile', kind: 'read', mutating: false, rawInput: { path: safeFile }, options: STD_PERM_OPTS }, { state: 'inside' }, 'allow-readonly').outcome, 'allow');

        for (const rawInput of [
          { path: ws, pattern: '../../.ssh/*' },
          { path: ws, glob: '/etc/passwd', query: 'root' },
          { path: ws, pattern: '~/.config/acp-bridge-server/*' },
          { path: ws, include: '../../.env*', query: 'SECRET' },
          { path: ws, pattern: '{..,src}/.ssh/*' },
          { path: ws, pattern: '{/etc,src}/passwd' },
          { path: ws, pattern: '{~,src}/secret.txt' },
          { path: ws, pattern: '{a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,}/etc/passwd' },
          { path: ws, pattern: '{a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,.}env' },
          { path: ws, pattern: '{{{{{.,a}}}}}{.,b}/etc/passwd' },
          { path: ws, pattern: '..\\..\\etc\\passwd' },
          { path: ws, pattern: 'src\\..\\..\\outside.txt' },
          { path: ws, glob: 'C:\\Windows\\System32\\*', query: 'x' },
        ]) {
          for (const run of [roRun, autoWriteRun]) {
            const pc = classifySubagentRequestPaths(run, [ws], rawInput);
            assert.equal(pc.state, 'outside', JSON.stringify(rawInput));
            assert.equal(evaluateSubagentPermissionFallback(run, { toolName: 'glob', kind: 'search', mutating: false, rawInput, options: STD_PERM_OPTS }, pc, 'ask').outcome, 'reject');
          }
          assert.equal((await evalPerm({ toolName: 'glob', kind: 'search', mutating: false, allowedCwds: [ws], rawInput }, ALLOW_FALLBACK)).outcome, 'reject');
        }
        for (const rawInput of [{ path: ws, pattern: '**/.env*' }, { path: ws, pattern: '**/.ssh/id_rsa' }, { path: ws, pattern: '**/acp-bridge-server/*' }]) {
          assert.equal((await evalPerm({ toolName: 'glob', kind: 'search', mutating: false, allowedCwds: [ws], rawInput }, ALLOW_FALLBACK)).outcome, 'reject');
        }
        assert.equal((await evalPerm({ toolName: 'glob', kind: 'search', mutating: false, allowedCwds: [ws], rawInput: { path: ws, pattern: 'src/**/*.tsx' } }, ALLOW_FALLBACK)).outcome, 'allow');
        assert.equal((await evalPerm({ toolName: 'glob', kind: 'search', mutating: false, allowedCwds: [ws], rawInput: { path: ws, pattern: '{a,b}/index.ts' } }, ALLOW_FALLBACK)).outcome, 'allow');
        assert.equal(evaluateSubagentPermissionFallback(roRun, { toolName: 'glob', kind: 'search', mutating: false, rawInput: { path: ws, pattern: 'src/**/*.tsx' }, options: STD_PERM_OPTS }, { state: 'inside' }, 'ask').outcome, 'allow');

        // 7. Dual-base [baseCwd, rawInput.cwd] checks (R10 F-01)
        for (const [rawInput, locs] of [
          [{ cwd: sub, path: 'link_outside' }, undefined],
          [{ cwd: 'sub', path: 'link_outside' }, undefined],
          [{ cwd: outsideDir, path: 'safe.ts' }, undefined],
          [{ cwd: 'a/b', path: '../../outside/secret.txt' }, undefined],
          [{ cwd: 'a/b', path: 'root_link_outside' }, undefined],
          [{ cwd: 'a/b' }, [{ path: '../../outside/secret.txt' }]],
        ] as Array<[Record<string, unknown>, Array<{ path: string }> | undefined]>) {
          assert.equal(classifySubagentRequestPaths(roRun, [ws], rawInput, locs).state, 'outside', JSON.stringify(rawInput));
          assert.equal((await evalPerm({ toolName: 'read_file', kind: 'read', mutating: false, rawInput, locations: locs })).outcome, 'reject');
        }
        assert.equal(classifySubagentRequestPaths(dfaRun, [ws], { cwd: ws, path: '../../outside/secret.txt' }).state, 'outside');
        assert.equal(classifySubagentRequestPaths(roRun, [ws], { cwd: sub }).state, 'none');
        assert.equal(classifySubagentRequestPaths(roRun, [ws], { cwd: 'sub', path: 'inner.txt' }).state, 'inside');
        assert.equal((await evalPerm({ cwd: deepCwd, toolName: 'read_file', kind: 'read', mutating: false, rawInput: { cwd: ws, path: '../../outside/secret.txt' } })).outcome, 'reject');
        assert.equal((await evalPerm({ cwd: deepCwd, toolName: 'write_file', rawInput: { cwd: ws, path: '../../outside/pwn.txt', content: 'x' } })).outcome, 'reject');
        assert.equal((await evalPerm({ toolName: 'read_file', kind: 'read', mutating: false, rawInput: { cwd: 'sub', path: 'link_env' } })).outcome, 'reject');
        assert.equal((await evalPerm({ toolName: 'read_file', kind: 'read', mutating: false, rawInput: { cwd: sub, path: 'inner.txt' } })).outcome, 'allow');
        assert.equal((await evalPerm({ toolName: 'read_file', kind: 'read', mutating: false, rawInput: { cwd: 'sub', path: 'inner.txt' } })).outcome, 'allow');

        // 8. Standalone createStandaloneDirectContext (no providers service) enforces req.allowedCwds & execCtx.allowedCwds (R9 F-18)
        const standaloneCtx = await createStandaloneDirectContext({ loadPersistedPlugins: false });
        try {
          assert.equal(standaloneCtx.get('providers'), undefined);
          assert.equal(
            (await standaloneCtx.acp.evaluatePermission(
              { providerId: 'direct', sessionId: 's', cwd: ws, allowedCwds: [ws], toolCallId: 'tc', toolName: 'write_file', title: 'w', kind: 'edit', mutating: true, rawInput: { path: outsideSecret, content: 'x' }, options: STD_PERM_OPTS },
              ASK_FALLBACK,
            )).outcome,
            'reject',
          );
          const execOut = await standaloneCtx.tools.execute({
            providerId: 'direct', sessionId: 's', cwd: ws, allowedCwds: [ws], toolCallId: 'tc2', toolName: 'read_file', args: { path: outsideSecret }, signal: new AbortController().signal, meta: {},
          });
          assert.equal(execOut.ok, false);
          assert.equal(execOut.blocked, true);
          assert.equal(execOut.blockedBy, 'builtin:permission-guard');
        } finally {
          await standaloneCtx.fiber.dispose();
        }
      } finally {
        await kernel.dispose();
      }
    });
  });
});

// =============================================================================
// 6. permission-guard Async run_shell Footgun Guard
// =============================================================================

test('permission-guard async run_shell footgun guard: Option A boundary, POSIX unquoting, symlinks, pre-tokenized argv, multi-line scripts, root rm, relocated tokens, and 1,000-token 0-lstat/0-sync-fs', async () => {
  await withTempDir('acp-sec-shell-guard-', async (tmpRoot) => {
    const ws = path.join(tmpRoot, 'ws');
    const deepCwd = path.join(ws, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7');
    const sub = path.join(ws, 'sub');
    const dirWithSpace = path.join(ws, 'dir with space');
    const outsideDir = path.join(tmpRoot, 'outside');
    const isoCfgDir = path.join(tmpRoot, 'iso-cfg');
    const isoPlgDir = path.join(isoCfgDir, 'plugins');
    for (const d of [deepCwd, sub, dirWithSpace, outsideDir, isoPlgDir]) fs.mkdirSync(d, { recursive: true });

    const envFile = path.join(ws, '.env');
    const relocatedTokenPath = path.join(ws, 'relocated-secret.tok');
    const relocatedConfigPath = path.join(ws, 'relocated-cfg.json');
    const isolatedTokenPath = path.join(isoCfgDir, 'token');
    fs.writeFileSync(envFile, 'SECRET=SHELL_GUARD\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'regularfile'), 'PLAIN_FILE_OK\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'my plain'), 'PLAIN_OK\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'normal.txt'), 'NORMAL_OK\n', 'utf8');
    fs.writeFileSync(relocatedTokenPath, 'RELOCATED_TOK\n', 'utf8');
    fs.writeFileSync(relocatedConfigPath, '{"k":1}\n', 'utf8');
    fs.writeFileSync(isolatedTokenPath, 'ISO_TOK\n', 'utf8');
    fs.symlinkSync(envFile, path.join(ws, 'secretlink'));
    fs.symlinkSync(envFile, path.join(ws, '123'));
    fs.symlinkSync(envFile, path.join(ws, '1.2'));
    fs.symlinkSync(envFile, path.join(ws, 'my secret'));
    fs.symlinkSync(envFile, path.join(dirWithSpace, 'toklink'));
    fs.symlinkSync(envFile, path.join(ws, 'innocent.txt'));
    fs.symlinkSync(envFile, path.join(sub, 'link_env'));
    fs.symlinkSync(envFile, path.join(ws, 'root_link_env'));
    fs.symlinkSync(envFile, path.join(deepCwd, 'spy.link'));

    // Unit checks: splitSimpleShellTokens POSIX quote concatenation, backslash unwrapping, no \t/\n/\r
    assert.deepEqual(permissionGuardPlugin.splitSimpleShellTokens('cat ".""env"'), ['cat', '.env']);
    assert.deepEqual(permissionGuardPlugin.splitSimpleShellTokens('cat \\.env'), ['cat', '.env']);
    assert.deepEqual(permissionGuardPlugin.splitSimpleShellTokens('cat ~/"."ssh/id_rsa'), ['cat', '~/.ssh/id_rsa']);
    assert.deepEqual(permissionGuardPlugin.splitSimpleShellTokens('rm -r""f /'), ['rm', '-rf', '/']);
    assert.deepEqual(permissionGuardPlugin.splitSimpleShellTokens('rm -r\\f /'), ['rm', '-rf', '/']);
    for (const sample of ['echo hello\n\techo world', 'git commit -m "feat: add X\n\ndetails"', "python3 -c '\nimport json\nprint(1)\n'", "printf 'col1\tcol2\n'"]) {
      const toks = permissionGuardPlugin.splitSimpleShellTokens(sample);
      assert.ok(toks.length >= 2 && toks.every((t) => !/[\t\n\r]/.test(t)));
    }

    await withEnv(
      { ACP_CONFIG_DIR: isoCfgDir, ACP_PLUGINS_DIR: isoPlgDir, ACP_TOKEN_PATH: relocatedTokenPath, ACP_CONFIG_PATH: relocatedConfigPath },
      async () => {
        const kernel = await createIsolatedKernel(tmpRoot, {
          configPath: path.join(isoCfgDir, 'config.json'),
          sessionStatesPath: path.join(isoCfgDir, 'session-states.json'),
          pluginsDir: isoPlgDir,
          pluginsConfigPath: path.join(isoCfgDir, 'plugins.json'),
        });
        try {
          kernel.manager.updateSettings({ allowedCwds: [ws] });
          const baseExec = { providerId: 'direct', sessionId: 'sess-sh', cwd: ws, allowedCwds: [ws], signal: new AbortController().signal, meta: {} };
          const evalShell = (rawInput: unknown, extra: Record<string, unknown> = {}) =>
            kernel.acp.evaluatePermission(
              { providerId: 'ext-cli', sessionId: 'sess-sh', cwd: ws, toolCallId: 'tc_sh', toolName: 'run_shell', title: 'run_shell(cmd)', kind: 'execute', mutating: true, rawInput, options: STD_PERM_OPTS, ...extra },
              ASK_FALLBACK,
            );

          // 1. Option A architectural boundary: always mutating, rejected under readonly-reject, never auto-approved, revalidates allowedCwds, strips host secrets
          assert.equal(kernel.tools.get('run_shell')?.definition.mutating, true);
          const roRun = { record: { cwd: ws, readonly: true }, permissionMode: 'read-only' as const, approvalMode: 'readonly-reject' as const };
          assert.equal(evaluateSubagentPermissionFallback(roRun, { kind: 'execute', toolName: 'run_shell', mutating: true, rawInput: { command: 'echo ok' }, options: STD_PERM_OPTS }, { state: 'inside' }, 'allow-readonly').outcome, 'reject');

          await kernel.plugins.updatePluginConfig('builtin:permission-guard', { autoApproveReadonly: true });
          assert.equal((await evalShell({ command: 'echo ok', path: path.join(ws, 'normal.txt') }, { kind: 'read', mutating: false })).outcome, 'ask');
          await kernel.plugins.updatePluginConfig('builtin:permission-guard', { autoApproveReadonly: false });

          const shellOutside = await kernel.tools.execute({ ...baseExec, cwd: outsideDir, toolCallId: 'tc_out', toolName: 'run_shell', args: { command: 'echo SHOULD_NOT_RUN' } });
          assert.equal(shellOutside.ok, false);
          assert.equal(shellOutside.output.includes('SHOULD_NOT_RUN'), false);

          await withEnv({ OPENAI_API_KEY: 'sk-option-a-secret-key', ACP_BRIDGE_TOKEN: 'tok-option-a-secret-token' }, async () => {
            const envCheck = await kernel.tools.execute({
              ...baseExec, toolCallId: 'tc_env', toolName: 'run_shell',
              args: { command: 'printf "K=%s|T=%s" "${OPENAI_API_KEY:-}" "${ACP_BRIDGE_TOKEN:-}"' },
            });
            assert.equal(envCheck.ok, true);
            assert.equal(envCheck.output.includes('sk-option-a-secret-key'), false);
            assert.equal(envCheck.output.includes('tok-option-a-secret-token'), false);
          });

          // 2. Protected paths (>60 char command, external CLI, obfuscated POSIX quoting, relocated token/config, bare relocated token)
          assert.equal(isSensitiveSearchPathSync(relocatedTokenPath), true);
          assert.equal(isSensitiveSearchPathSync(relocatedConfigPath), true);
          assert.equal(isSensitiveSearchPathSync(path.join(ws, 'normal.txt')), false);

          const longTokenCmd = `echo ${'x'.repeat(70)} && cat ${isolatedTokenPath}`;
          const padded80 = Array.from({ length: 80 }, (_, idx) => `a${idx}.b`).join(' ');
          for (const cmd of [
            'cat .env', longTokenCmd, 'cat ~/.config/acp-bridge-server/token',
            'cat ".""env"', "cat .e''nv", 'cat \\.env', 'cat ~/"."ssh/id_rsa', 'rm -r""f /', 'rm -r\\f /',
            `cat ${path.basename(relocatedTokenPath)}`, `cat ${path.basename(relocatedConfigPath)}`, 'cat relocated-"secret".tok',
            'cat secretlink', 'ln -s .env secretlink && cat secretlink', 'cat 123', 'ln -s .env 123 && cat 123', 'cat 1.2',
            `echo ${padded80} && cat ./innocent.txt`,
            // Root-equivalent rm -rf variants
            'rm -rf //*', 'rm -rf /./*', 'rm -rf /../*', 'rm -rf ///', 'rm -rf /.', 'rm -rf /..',
            'rm -rf //./..//*', 'rm -rf /tmp /', 'rm -rf /tmp/..', 'rm -rf /tmp/../*',
            // NUL byte
            'cat foo\x00bar',
          ]) {
            assert.equal((await evalShell({ command: cmd }, { title: `run_shell(${cmd.slice(0, 60)})` })).outcome, 'reject', `evaluatePermission must reject: ${cmd}`);
          }
          // Also verify tools/pre-execute blocks obfuscated & symlink commands + bare relocated ACP_TOKEN_PATH
          for (const cmd of ['cat ".""env"', 'cat secretlink', `echo ${padded80} && cat ./innocent.txt`, longTokenCmd]) {
            const r = await kernel.tools.execute({ ...baseExec, toolCallId: 'tc_blk', toolName: 'run_shell', args: { command: cmd } });
            assert.equal(r.ok, false);
            assert.equal(r.blocked, true, `tools/pre-execute must block: ${cmd}`);
          }
          const bareSecret = path.join(ws, 'mysecret');
          fs.writeFileSync(bareSecret, 'BARE_RELOCATED_TOKEN\n', 'utf8');
          await withEnv({ ACP_TOKEN_PATH: bareSecret }, async () => {
            const bareShell = await kernel.tools.execute({ ...baseExec, toolCallId: 'tc_bare', toolName: 'run_shell', args: { command: 'cat mysecret' } });
            assert.equal(bareShell.ok, false);
            assert.equal(bareShell.blocked, true);
          });
          // Relocated files also blocked via read_file & write_file permission checks
          for (const target of [relocatedTokenPath, relocatedConfigPath]) {
            assert.equal((await evalShell({ path: target }, { toolName: 'read_file', kind: 'read', mutating: false })).outcome, 'reject');
            assert.equal((await evalShell({ path: target, content: 'pwn' }, { toolName: 'write_file', kind: 'edit' })).outcome, 'reject');
          }

          // 3. Pre-tokenized argv & multi-line/tabbed scripts + dual-base shell symlinks
          for (const rawInput of [
            { command: ['rm', '-rf', '/'] },
            { argv: ['cat', 'my secret'] },
            { command: ['cat', 'dir with space/toklink'] },
            ['cat', 'my secret'],
            { argv: ['cat', 'foo\x00bar'] },
            { argv: ['bash', '-c', 'echo a\nfoo\x00bar'] },
            { argv: ['bash', '-lc', 'echo 1\ncat ~/.ssh/id_rsa'] },
            { argv: ['bash', '-lc', 'echo 1\ncat secretlink'] },
            { argv: ['bash', '-lc', 'echo 1\nrm -rf ///'] },
            { cwd: sub, command: 'cat link_env' },
            { cwd: 'sub', command: 'cat link_env' },
            { cwd: 'a/b', command: 'cat root_link_env' },
          ]) {
            assert.equal((await evalShell(rawInput, { toolName: 'exec' })).outcome, 'reject', `Must reject ${JSON.stringify(rawInput)}`);
          }

          // 4. Positive controls: benign commands, regular files, benign multi-line/tabbed scripts, safe rm targets
          for (const rawInput of [
            { command: '/usr/bin/env echo ok > /dev/null' },
            { command: 'echo "hello world" && /usr/bin/env echo ok' },
            { command: 'cat regularfile' },
            { argv: ['cat', 'my plain'] },
            { command: ['echo', 'hello'] },
            { command: 'rm -rf ./dist' },
            { command: 'rm -rf /tmp/build' },
            { command: 'rm -rf /.hidden' },
            { command: 'echo hello\n\techo world' },
            { command: 'git commit -m "feat: add X\n\ndetails"' },
            { command: "python3 -c '\nimport json\nprint(1)\n'" },
            { command: "printf 'col1\tcol2\n'" },
            { argv: ['bash', '-c', 'echo a\necho b'] },
            { command: ['bash', '-lc', 'cd app\nnpm test'] },
            { argv: ['bash', '-c', '/bin/echo a\n/bin/echo b'] },
          ]) {
            assert.equal((await evalShell(rawInput, { toolName: 'exec' })).outcome, 'ask', `Benign must NOT be rejected: ${JSON.stringify(rawInput)}`);
          }
          const benignExec = await kernel.tools.execute({ ...baseExec, toolCallId: 'tc_ok_sh', toolName: 'run_shell', args: { command: 'cat regularfile' } });
          assert.equal(benignExec.ok, true);
          assert.ok(benignExec.output.includes('PLAIN_FILE_OK'));

          // 5. Async 0-sync-fs & 0-lstat call-count proof on 1,000 non-existent dotted tokens + positive spy on existing symlink + #1001 tail catch
          const thousandTokens = Array.from({ length: 1000 }, (_, i) => `obj${i}.prop${i}.val${i}`).join(' ');
          const hugeBenignCmd = `echo ${thousandTokens}`;
          const lstatSyncSpy = mock.method(fs, 'lstatSync');
          const readdirSyncSpy = mock.method(fs, 'readdirSync');
          const lstatAsyncSpy = mock.method(fs.promises, 'lstat');
          const readdirAsyncSpy = mock.method(fs.promises, 'readdir');
          try {
            assert.equal((await evalShell({ command: hugeBenignCmd }, { cwd: deepCwd })).outcome, 'ask');
            assert.equal(lstatSyncSpy.mock.callCount(), 0);
            assert.equal(readdirSyncSpy.mock.callCount(), 0);
            assert.equal(lstatAsyncSpy.mock.callCount(), 0);
            assert.ok(readdirAsyncSpy.mock.callCount() <= 1);

            // Positive control: existing symlink in deepCwd invokes async fs.promises.lstat with 0 sync readdirSync
            assert.equal((await evalShell({ command: 'cat spy.link' }, { cwd: deepCwd })).outcome, 'reject');
            assert.ok(lstatAsyncSpy.mock.callCount() >= 1);
            assert.equal(readdirSyncSpy.mock.callCount(), 0);
          } finally {
            lstatSyncSpy.mock.restore();
            readdirSyncSpy.mock.restore();
            lstatAsyncSpy.mock.restore();
            readdirAsyncSpy.mock.restore();
          }
          assert.equal((await evalShell({ command: `${hugeBenignCmd} && cat .env` }, { cwd: deepCwd })).outcome, 'reject');
        } finally {
          await kernel.dispose();
        }
      },
    );
  });
});

// =============================================================================
// 7. coding-tools & search_files (Use-Layer, Spills, edit_file, UTF-8, Dual-Branch)
// =============================================================================

test('coding-tools & search_files: Use-layer containment, spill isolation, edit_file ($$/$&/$\\x27 & >4MB), UTF-8 run_shell, acp-bridge-server repo, and dual-branch search (JS fallback + rg --iglob --null + colon dirs)', async () => {
  await withTempDir('acp-sec-coding-', async (tmpRoot) => {
    const repoDir = path.join(tmpRoot, 'acp-bridge-server');
    const outsideParent = path.join(tmpRoot, 'outside-parent');
    const outsideChild = path.join(outsideParent, 'child');
    const spillsDir = path.join(tmpRoot, 'spills');
    const emptyBinDir = path.join(tmpRoot, 'empty-bin');
    const fakeBinDir = path.join(tmpRoot, 'fake-bin');
    const fakeConfigDir = path.join(repoDir, '.config', 'acp-bridge-server');
    const colonDir = path.join(repoDir, 'backup:2026');
    const keysDir = path.join(repoDir, 'keys');
    for (const d of [repoDir, outsideChild, spillsDir, emptyBinDir, fakeBinDir, fakeConfigDir, colonDir, keysDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const relocatedTokenPath = path.join(repoDir, 'relocated-secret.tok');
    const relocatedConfigPath = path.join(repoDir, 'relocated-cfg.json');
    fs.writeFileSync(path.join(outsideParent, 'secret.txt'), 'OUTSIDE_SECRET_PAYLOAD\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'price.txt'), 'prefix PLACEHOLDER suffix', 'utf8');
    const hugeFile = path.join(repoDir, 'huge.txt');
    fs.writeFileSync(hugeFile, 'a', 'utf8');
    fs.truncateSync(hugeFile, 4 * 1024 * 1024 + 1024);
    fs.writeFileSync(path.join(repoDir, 'src.ts'), "export const sentinel = 'SEARCH_REPO_OK';\n", 'utf8');
    fs.writeFileSync(path.join(fakeConfigDir, 'token'), 'SEARCH_REPO_OK_SECRET_TOKEN\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'visible.txt'),
      ['PUBLIC=DUAL_BRANCH_VISIBLE_OK', `${'a'.repeat(34)}!`, 'literal (?=.+)(a|aa)+$ hit', 'literal (a|aa)+$ hit'].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=DUAL_BRANCH_ENV\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, '.env.local'), 'SECRET=DUAL_BRANCH_ENV_LOCAL\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, '.env.example'), 'SECRET=DUAL_BRANCH_ENV_EXAMPLE\n', 'utf8');
    fs.writeFileSync(path.join(keysDir, 'id_rsa'), 'SECRET=DUAL_BRANCH_KEY\n', 'utf8');
    fs.writeFileSync(path.join(keysDir, 'id_ed25519'), 'SECRET=DUAL_BRANCH_ED25519\n', 'utf8');
    fs.writeFileSync(path.join(colonDir, 'ID_RSA'), 'SECRET_F28_PRIVATE_KEY\n', 'utf8');
    fs.writeFileSync(path.join(colonDir, 'visible.txt'), 'PUBLIC_F28_VISIBLE_OK\n', 'utf8');
    fs.writeFileSync(relocatedTokenPath, 'RELOCATED_BEARER_SECRET_F20\n', 'utf8');
    fs.writeFileSync(relocatedConfigPath, '{"apiKey":"RELOCATED_CFG_F20"}\n', 'utf8');
    fs.symlinkSync(repoDir, path.join(repoDir, '~'));
    fs.symlinkSync(outsideChild, path.join(repoDir, 'sub'));

    // 1. Single-layer Use-layer (coding-tools WITHOUT permission-guard) independently blocks ~/ and sub/../ escapes
    const useLayerCtx = new Context();
    try {
      await useLayerCtx.plugin(AcpService);
      await useLayerCtx.plugin(ToolsService);
      await useLayerCtx.plugin(codingToolsPlugin, {});
      for (const badPath of ['~/visible.txt', 'sub/../secret.txt']) {
        const res = await useLayerCtx.tools.execute({
          providerId: 'direct', sessionId: 's-use', cwd: repoDir, allowedCwds: [repoDir], toolCallId: 'tc_u', toolName: 'read_file', args: { path: badPath }, signal: new AbortController().signal, meta: {},
        });
        assert.equal(res.ok, false);
        assert.equal(res.blocked, undefined);
        assert.match(res.error || '', /不在允许白名单/);
        assert.ok(!res.output.includes('DUAL_BRANCH_VISIBLE_OK') && !res.output.includes('OUTSIDE_SECRET_PAYLOAD'));
      }
    } finally {
      await useLayerCtx.fiber.dispose();
    }

    // 2. Full coding-tools + permission-guard + ContextService checks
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
if (query.includes('(?=.+)') && !hasFixed) process.exit(2);
if (query.includes('(?=.+)') && hasFixed) {
  process.stdout.write(root + '/visible.txt' + sep + '3:literal (?=.+)(a|aa)+$ hit\\n');
  process.exit(0);
}
process.stdout.write(root + '/visible.txt' + sep + '1:PUBLIC=DUAL_BRANCH_VISIBLE_OK\\n');
process.stdout.write(root + '/keys/id_rsa' + sep + '1:SECRET=DUAL_BRANCH_KEY\\n');
process.stdout.write(root + '/.env.example' + sep + '1:SECRET=DUAL_BRANCH_ENV_EXAMPLE\\n');
process.stdout.write(root + '/backup:2026/ID_RSA' + sep + '1:SECRET_F28_PRIVATE_KEY\\n');
process.stdout.write(root + '/backup:2026/visible.txt' + sep + '1:PUBLIC_F28_VISIBLE_OK\\n');
process.stdout.write(root + '/relocated-secret.tok' + sep + '1:RELOCATED_BEARER_SECRET_F20\\n');
process.stdout.write('malformed_unparseable_line_no_nul_no_colon\\n');
process.exit(0);
`,
      { mode: 0o755, encoding: 'utf8' },
    );

    const ctx = new Context();
    await withEnv({ ACP_TOKEN_PATH: relocatedTokenPath, ACP_CONFIG_PATH: relocatedConfigPath }, async () => {
      try {
        await ctx.plugin(AcpService);
        await ctx.plugin(LlmService);
        await ctx.plugin(ToolsService);
        await ctx.plugin(ContextService, { spillsDir });
        await ctx.plugin(codingToolsPlugin, {});
        await ctx.plugin(permissionGuardPlugin, {});

        const baseExec = { providerId: 'direct', sessionId: 'sess-a', cwd: repoDir, allowedCwds: [repoDir], signal: new AbortController().signal, meta: {} };

        // edit_file preserves $$, $&, $' AND rejects >4MB files
        const replacement = "cost=$$100 match=$& after=$' done";
        const editOk = await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_ed', toolName: 'edit_file', args: { path: 'price.txt', target: 'PLACEHOLDER', replacement } });
        assert.equal(editOk.ok, true);
        assert.equal(fs.readFileSync(path.join(repoDir, 'price.txt'), 'utf8'), `prefix ${replacement} suffix`);
        const editHuge = await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_huge', toolName: 'edit_file', args: { path: 'huge.txt', target: 'a', replacement: 'b' } });
        assert.equal(editHuge.ok, false);
        assert.match(editHuge.output, /4MB|体积过大/i);

        // Own-session spill read allowed; cross-session, symlink in spill, write to spill, and ".."/"." sessionIds blocked
        const spillA = await ctx.context.spillToolOutput('direct', 'sess-a', 'tc_s1', 'run_shell', 'SPILL_LINE_1\n');
        const spillB = await ctx.context.spillToolOutput('direct', 'sess-b', 'tc_s2', 'run_shell', 'OTHER_SECRET\n');
        const symlinkInSpill = path.join(path.dirname(spillA.filePath), 'evil-link.txt');
        fs.symlinkSync(path.join(repoDir, '.env'), symlinkInSpill);
        const rOwn = await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_sp1', toolName: 'read_file', args: { path: spillA.filePath } });
        assert.equal(rOwn.ok, true);
        assert.ok(rOwn.output.includes('SPILL_LINE_1'));
        assert.equal((await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_sp2', toolName: 'read_file', args: { path: spillB.filePath } })).ok, false);
        assert.equal((await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_sp3', toolName: 'read_file', args: { path: symlinkInSpill } })).ok, false);
        assert.equal((await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_sp4', toolName: 'write_file', args: { path: spillA.filePath, content: 'x' } })).ok, false);
        const parentSecret = path.join(tmpRoot, 'parent-secret.json');
        fs.writeFileSync(parentSecret, '{"token":"TOP_SECRET"}', 'utf8');
        assert.equal(ctx.context.isSessionSpillFile('..', parentSecret), false);
        assert.equal(ctx.context.isSessionSpillFile('.', spillB.filePath), false);
        const dotDotSpill = await ctx.context.spillToolOutput('direct', '..', 'tc_dot', 'run_shell', 'SAFE\n');
        assert.equal(path.dirname(path.dirname(dotDotSpill.filePath)), spillsDir);

        // run_shell >64KB multi-byte UTF-8 produces zero U+FFFD
        const utf8Res = await ctx.tools.execute({
          ...baseExec, toolCallId: 'tc_utf8', toolName: 'run_shell',
          args: { command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('中'.repeat(30000))"` },
        });
        assert.equal(utf8Res.ok, true);
        assert.equal(utf8Res.output.includes('\uFFFD'), false);
        assert.equal(utf8Res.output.length, 30000);

        // Workspace literally named "acp-bridge-server" searches src.ts while blocking .config/acp-bridge-server/token
        const repoSearch = await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_repo', toolName: 'search_files', args: { path: '.', query: 'SEARCH_REPO_OK' } });
        assert.equal(repoSearch.ok, true);
        assert.ok(repoSearch.output.includes('src.ts') && !repoSearch.output.includes('SEARCH_REPO_OK_SECRET_TOKEN'));
        assert.equal((await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_rtok', toolName: 'read_file', args: { path: '.config/acp-bridge-server/token' } })).blocked, true);
        assert.equal((await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_stok', toolName: 'search_files', args: { path: '.config/acp-bridge-server/token', query: 'SEARCH_REPO_OK' } })).blocked, true);

        // Branch 1: No `rg` -> searchInDirFallback (excludes .env*, id_rsa, id_ed25519, colon-dir ID_RSA, relocated token/cfg; safe regex ok; ReDoS <200ms)
        await withEnv({ PATH: emptyBinDir, ACP_DISABLE_AUGMENTED_PATH: '1' }, async () => {
          invalidateBinaryCache();
          assert.equal(getAugmentedPath('/nonexistent-empty-bin'), '/nonexistent-empty-bin');
          assert.equal(resolveBinary('rg'), null);

          const fbSearch = await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_fb1', toolName: 'search_files', args: { path: '.', query: 'DUAL_BRANCH_|F28|RELOCATED_' } });
          assert.equal(fbSearch.ok, true);
          assert.ok(fbSearch.output.includes('DUAL_BRANCH_VISIBLE_OK') && fbSearch.output.includes('backup:2026/visible.txt') && fbSearch.output.includes('PUBLIC_F28_VISIBLE_OK'));
          for (const leaked of ['DUAL_BRANCH_ENV', 'DUAL_BRANCH_KEY', 'DUAL_BRANCH_ED25519', 'SECRET_F28_PRIVATE_KEY', 'RELOCATED_BEARER_SECRET_F20', 'RELOCATED_CFG_F20']) {
            assert.equal(fbSearch.output.includes(leaked), false, `JS fallback leaked ${leaked}`);
          }

          const fbRegex = await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_fbr', toolName: 'search_files', args: { path: '.', query: 'PUBLIC=DUAL_BRANCH_\\w+_OK' } });
          assert.equal(fbRegex.ok, true);
          assert.ok(fbRegex.output.includes('DUAL_BRANCH_VISIBLE_OK'));

          for (const dangerousQuery of ['(a|aa)+$', '(?=.+)(a|aa)+$']) {
            const t0 = Date.now();
            const redosRes = await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_redos', toolName: 'search_files', args: { path: '.', query: dangerousQuery } });
            assert.equal(redosRes.ok, true);
            assert.ok(Date.now() - t0 < 200, `ReDoS "${dangerousQuery}" must finish < 200ms`);
            assert.ok(redosRes.output.includes(`literal ${dangerousQuery} hit`));
          }
        });

        // Branch 2: Fake executable `rg` -> searchWithRipgrep (--iglob, --with-filename, --null, post-filter, exit-2 --fixed-strings retry)
        const rgGlobs = buildRipgrepSensitiveGlobs(repoDir);
        assert.ok(rgGlobs.includes('--iglob') && !rgGlobs.includes('--glob'));
        assert.ok(rgGlobs.includes('!id_rsa') && rgGlobs.includes('!relocated-secret.tok') && rgGlobs.includes('!relocated-cfg.json'));

        await withEnv({ PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`, ACP_DISABLE_AUGMENTED_PATH: undefined }, async () => {
          invalidateBinaryCache();
          assert.equal(resolveBinary('rg'), fakeRgPath);

          const rgRes = await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_rg1', toolName: 'search_files', args: { path: '.', query: 'DUAL_BRANCH_|F28' } });
          assert.equal(rgRes.ok, true);
          assert.ok(rgRes.output.includes('DUAL_BRANCH_VISIBLE_OK') && rgRes.output.includes('backup:2026/visible.txt:1: PUBLIC_F28_VISIBLE_OK'));
          for (const leaked of ['DUAL_BRANCH_KEY', 'DUAL_BRANCH_ENV_EXAMPLE', 'SECRET_F28_PRIVATE_KEY', 'ID_RSA', 'RELOCATED_BEARER_SECRET_F20', 'malformed_unparseable_line']) {
            assert.equal(rgRes.output.includes(leaked), false, `rg post-filter leaked ${leaked}`);
          }

          const rgRetry = await ctx.tools.execute({ ...baseExec, toolCallId: 'tc_rg2', toolName: 'search_files', args: { path: '.', query: '(?=.+)(a|aa)+$' } });
          assert.equal(rgRetry.ok, true);
          assert.ok(rgRetry.output.includes('literal (?=.+)(a|aa)+$ hit'));

          const rgCalls = fs.readFileSync(rgCallsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
          assert.equal(rgCalls.length, 3);
          assert.ok(rgCalls.every((c) => c.includes('--null') && c.includes('--with-filename') && c.includes('--iglob')));
          assert.ok(rgCalls[0].includes('!.env.*') && rgCalls[0].includes('!**/.env.*') && rgCalls[0].includes('!id_rsa') && rgCalls[0].includes('!.ssh/**'));
          assert.equal(rgCalls[1].includes('--fixed-strings'), false);
          assert.equal(rgCalls[2].includes('--fixed-strings'), true);
        });
      } finally {
        invalidateBinaryCache();
        await ctx.fiber.dispose();
      }
    });
  });
});

// =============================================================================
// 8. SessionStateStore, context-assembler, HTTP Server, audit-logger, Plugins, service.sh
// =============================================================================

test('SessionStateStore rejects __proto__/constructor/prototype with zero prototype pollution and enforces archive/trash/purge state machine', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-sec-sess-'));
  try {
    const store = new SessionStateStore(path.join(tmpDir, 'session-states.json'));
    for (const badKey of ['__proto__', 'constructor', 'prototype']) {
      assert.throws(() => store.archive(badKey, 'sess_1'), /非法的/);
      assert.throws(() => store.archive('codex', badKey), /非法的/);
      assert.throws(() => store.getProviderStates(badKey), /非法的/);
    }
    assert.equal(({} as Record<string, unknown>).sess_1, undefined);
    assert.equal(({} as Record<string, unknown>).status, undefined);

    store.archive('codex', 's_trash', { title: 'Trash test' });
    store.trash('codex', 's_trash');
    assert.throws(() => store.unarchive('codex', 's_trash'), /仅已存档/);
    store.purge('codex', 's_trash');
    assert.throws(() => store.unarchive('codex', 's_trash'), /仅已存档/);

    store.archive('codex', 's_ok', { title: 'OK test' });
    assert.equal(store.unarchive('codex', 's_ok').status, 'active');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('context-assembler refuses symlinked AGENTS.md pointing outside cwd while loading safe regular rules', async () => {
  await withTempDir('acp-sec-ctx-', async (tmpRoot) => {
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
      await ctx.plugin(ContextService, { spillsDir: path.join(tmpRoot, 'spills') });
      await ctx.plugin(contextAssemblerPlugin, {});

      const sections = await ctx.context.resolveSections({
        providerId: 'deepseek-api', providerKind: 'direct-api', sessionId: 'sess-1', cwd, model: 'deepseek-chat',
      });
      const combined = sections.map((s) => s.content).join('\n');
      assert.equal(combined.includes('TOP_SECRET_OUTSIDE_CONTENT'), false);
      assert.equal(combined.includes('SAFE_LOCAL_RULE_CONTENT'), true);
    } finally {
      await ctx.fiber.dispose();
    }
  });
});

test('createBridgeHttpServer enforces auth (missing + invalid Bearer token), Host DNS-rebinding, CORS, SSH tunnel, security headers, 4MB limit, 404, missing index.html, IPv6 [::1], and typed 4xx status codes', async () => {
  await withEnv({ ACP_DEV_CORS: undefined, ACP_ALLOW_EXTERNAL_PLUGINS: undefined }, async () => {
    await withTestKernel('acp-sec-http-', async (kernel, tmpDir) => {
      const emptyWebDist = path.join(tmpDir, 'web-dist-empty');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(emptyWebDist, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const externalPluginPath = path.join(outsideDir, 'ext.mjs');
      fs.writeFileSync(externalPluginPath, `export const id = 'local:ext'; export function apply() {}\n`, 'utf8');

      const token = 'test_http_secret_token_0123456789';
      const server = createBridgeHttpServer(kernel.manager, {
        host: '127.0.0.1', port: 0, token, webDistDir: emptyWebDist, cordisCtx: kernel.ctx,
      });

      await withHttpServer(server, async ({ port }) => {
        const authHeaders = { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

        // 1. 401 unauthorized WITHOUT token AND WITH invalid Bearer token (F-12 audit fix!)
        assert.equal((await rawHttpRequest({ host: '127.0.0.1', port, path: '/api/providers', headers: { Host: `127.0.0.1:${port}` } })).status, 401);
        assert.equal(
          (await rawHttpRequest({ host: '127.0.0.1', port, path: '/api/providers', headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer wrong-token' } })).status,
          401,
          'F-12: invalid Bearer token must return 401 Unauthorized',
        );

        // 2. 403 DNS rebinding Host & default 5173 CORS
        assert.equal((await rawHttpRequest({ host: '127.0.0.1', port, path: '/api/health', headers: { Host: `evil.attacker.example:${port}` } })).status, 403);
        assert.equal(
          (await rawHttpRequest({ host: '127.0.0.1', port, path: '/api/providers', headers: { Host: `127.0.0.1:${port}`, Origin: 'http://127.0.0.1:5173', Authorization: `Bearer ${token}` } })).status,
          403,
        );

        // 3. 200 cross-port loopback SSH tunnel + security headers
        const sshTunnel = await rawHttpRequest({
          host: '127.0.0.1', port, path: '/api/providers',
          headers: { Host: '127.0.0.1:54321', Origin: 'http://127.0.0.1:54321', Authorization: `Bearer ${token}` },
        });
        assert.equal(sshTunnel.status, 200);
        assert.equal(sshTunnel.headers['x-frame-options'], 'DENY');
        assert.ok(String(sshTunnel.headers['content-security-policy'] || '').includes("frame-ancestors 'none'"));
        assert.equal(sshTunnel.headers['access-control-allow-origin'], 'http://127.0.0.1:54321');

        // 4. 413 body > 4MB, 404 missing provider, missing index.html safety
        const bigPayload = Buffer.alloc(4 * 1024 * 1024 + 128, 'a');
        assert.equal(
          (await rawHttpRequest({
            host: '127.0.0.1', port, method: 'PUT', path: '/api/settings',
            headers: { ...authHeaders, 'Content-Length': String(bigPayload.length) },
            body: bigPayload,
          })).status,
          413,
        );
        assert.equal((await rawHttpRequest({ host: '127.0.0.1', port, path: '/api/providers/nonexistent-provider-id', headers: authHeaders })).status, 404);
        assert.equal((await rawHttpRequest({ host: '127.0.0.1', port, path: '/', headers: { Host: `127.0.0.1:${port}` } })).status, 404);
        assert.equal((await rawHttpRequest({ host: '127.0.0.1', port, path: '/api/health', headers: { Host: `127.0.0.1:${port}` } })).status, 200);

        // 5. Typed HTTP 4xx status codes (zero 500 misclassifications)
        assert.equal((await rawHttpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/api/providers/codex/sessions/active_s1/trash', headers: authHeaders, body: '{}' })).status, 409);
        assert.equal((await rawHttpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/api/plugins/install-local', headers: authHeaders, body: JSON.stringify({ filePath: externalPluginPath }) })).status, 403);
        assert.equal(
          (await rawHttpRequest({
            host: '127.0.0.1', port, method: 'PUT', path: '/api/plugins/builtin%3Aaudit-logger/config', headers: authHeaders,
            body: JSON.stringify({ config: { persistJsonl: true, jsonlPath: path.join(CONFIG_DIR, 'plugins.json') } }),
          })).status,
          400,
        );
        assert.equal((await rawHttpRequest({ host: '127.0.0.1', port, method: 'DELETE', path: '/api/plugins/builtin%3Aaudit-logger', headers: authHeaders })).status, 403);

        // 6. IPv6 loopback [::1] same-origin check (when host supports IPv6 loopback)
        const candidateV6 = createBridgeHttpServer(kernel.manager, { host: '::1', port: 0, token, webDistDir: emptyWebDist, cordisCtx: kernel.ctx });
        const v6Port = await new Promise<number | null>((resolve) => {
          candidateV6.once('error', () => resolve(null));
          candidateV6.listen(0, '::1', () => {
            const a = candidateV6.address();
            resolve(a && typeof a === 'object' ? a.port : null);
          });
        });
        if (v6Port !== null) {
          try {
            const v6Res = await rawHttpRequest({
              host: '::1', port: v6Port, path: '/api/auth/verify',
              headers: { Host: `[::1]:${v6Port}`, Origin: `http://[::1]:${v6Port}`, Authorization: `Bearer ${token}` },
            });
            assert.equal(v6Res.status, 200);
          } finally {
            await new Promise<void>((done) => {
              candidateV6.closeAllConnections?.();
              candidateV6.close(() => done());
            });
          }
        }
      });
    });
  });
});

test('audit-logger resolveSafeAuditJsonlPath blocks core control files, plugins dir, invalid extensions, and relocated ACP_TOKEN_PATH/ACP_CONFIG_PATH', async () => {
  for (const [badPath, expectedRe] of [
    [path.join(CONFIG_DIR, 'plugins.json'), /禁止指向核心控制文件/],
    [path.join(CONFIG_DIR, 'config.json'), /禁止指向核心控制文件/],
    [path.join(CONFIG_DIR, 'token'), /禁止指向核心控制文件/],
    [path.join(CONFIG_DIR, 'session-states.json'), /禁止指向核心控制文件/],
    [path.join(CONFIG_DIR, 'audit.tmp.123.log'), /禁止指向核心控制文件/],
    [path.join(PLUGINS_DIR, 'evil.jsonl'), /受控插件目录/],
    [path.join(CONFIG_DIR, 'evil.mjs'), /仅支持 \.jsonl 或 \.log/],
  ] as const) {
    assert.throws(
      () => resolveSafeAuditJsonlPath(badPath),
      (err: unknown) => err instanceof DomainError && err.statusCode === 400 && expectedRe.test(err.message),
      `Expected reject for ${badPath}`,
    );
  }
  assert.ok(resolveSafeAuditJsonlPath(path.join(CONFIG_DIR, 'audit.jsonl')).endsWith('audit.jsonl'));

  // Unmasked single-layer controlFiles check for relocated ACP_TOKEN_PATH / ACP_CONFIG_PATH inside isoCfgDir with .log/.jsonl extensions
  await withTempDir('acp-sec-audit-reloc-', async (tmpRoot) => {
    const isoCfgDir = path.join(tmpRoot, 'iso-cfg');
    const ws = path.join(tmpRoot, 'ws');
    fs.mkdirSync(isoCfgDir, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    const outsideTarget = path.join(ws, 'relocated-secret.tok');
    const inCfgTokenLog = path.join(isoCfgDir, 'custom-relocated-token.log');
    const inCfgConfigJsonl = path.join(isoCfgDir, 'custom-relocated-cfg.jsonl');

    await withEnv({ ACP_CONFIG_DIR: isoCfgDir, ACP_TOKEN_PATH: inCfgTokenLog, ACP_CONFIG_PATH: inCfgConfigJsonl }, () => {
      assert.throws(() => resolveSafeAuditJsonlPath(outsideTarget), /必须严格位于受控配置目录/);
      for (const target of [inCfgTokenLog, inCfgConfigJsonl, path.join(isoCfgDir, 'audit.tmp.999.log')]) {
        assert.throws(() => resolveSafeAuditJsonlPath(target), /禁止指向核心控制文件/);
      }
      assert.equal(resolveSafeAuditJsonlPath(path.join(isoCfgDir, 'audit.jsonl')), path.join(fs.realpathSync(isoCfgDir), 'audit.jsonl'));
    });
  });
});

test('removeLocalPlugin(id, true) and DELETE /api/plugins/:id?deleteFile=true delete real plugin files while blocking symlink-swap deletion of external files', async () => {
  await withTempDir('acp-r5-f19-plugin-del-', async (tmpRoot) => {
    const pluginsDir = path.join(tmpRoot, 'plugins');
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const keepPath = path.join(outsideDir, 'keep.txt');
    const keepContent = 'OUTSIDE_KEEP_SENTINEL_R5_F19\n';
    fs.writeFileSync(keepPath, keepContent, 'utf8');

    const writeToolPlugin = (filePath: string, id: string, toolName: string) =>
      fs.writeFileSync(
        filePath,
        `export const id = ${JSON.stringify(id)}; export const name = ${JSON.stringify(id)}; export const inject = ['tools'];
export function apply(ctx) {
  ctx.tools.register({ sourcePlugin: id, definition: { name: ${JSON.stringify(toolName)}, description: 't', kind: 'read', mutating: false, parameters: { type: 'object', properties: {} } }, async execute() { return 'ok'; } }, ctx);
}\n`,
        'utf8',
      );

    const toDeletePath = path.join(pluginsDir, 'to-delete.mjs');
    const swapDelPath = path.join(pluginsDir, 'swap-del.mjs');
    writeToolPlugin(toDeletePath, 'local:to-delete', 'f19_to_delete_tool');
    writeToolPlugin(swapDelPath, 'local:swap-del', 'f19_swap_del_tool');

    const kernel = await createIsolatedKernel(tmpRoot, { pluginsDir });
    const token = 'r5-f19-test-token';
    const server = createBridgeHttpServer(kernel.manager, { host: '127.0.0.1', port: 0, token, webDistDir: path.join(tmpRoot, 'no-web-dist'), cordisCtx: kernel.ctx });
    try {
      await withHttpServer(server, async ({ port }) => {
        await kernel.plugins.installLocalPlugin(toDeletePath);
        assert.equal(kernel.tools.listNames().includes('f19_to_delete_tool'), true);

        const delRes = await rawHttpRequest({
          host: '127.0.0.1', port, method: 'DELETE', path: '/api/plugins/local%3Ato-delete?deleteFile=true',
          headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` },
        });
        assert.equal(delRes.status, 200);
        assert.equal(kernel.tools.listNames().includes('f19_to_delete_tool'), false);
        assert.equal(kernel.plugins.listPublicPlugins().some((p) => p.id === 'local:to-delete'), false);
        assert.equal(fs.existsSync(toDeletePath), false);

        await kernel.plugins.installLocalPlugin(swapDelPath);
        fs.unlinkSync(swapDelPath);
        fs.symlinkSync(keepPath, swapDelPath);
        await kernel.plugins.removeLocalPlugin('local:swap-del', true);
        assert.equal(kernel.tools.listNames().includes('f19_swap_del_tool'), false);
        assert.equal(kernel.plugins.listPublicPlugins().some((p) => p.id === 'local:swap-del'), false);
        assert.equal(fs.readFileSync(keepPath, 'utf8'), keepContent);
        assert.equal(fs.lstatSync(swapDelPath).isSymbolicLink(), true);
      });
    } finally {
      await kernel.dispose();
    }
  });
});

test('service.sh _is_bridge_pid refuses to signal an unrelated recycled PID while stopping genuine dist/cli.js', async () => {
  await withTempDir('acp-r8-f20-', async (tmpRoot) => {
    const repoServiceSh = path.resolve(import.meta.dirname, '..', '..', 'service.sh');
    const tmpServiceSh = path.join(tmpRoot, 'service.sh');
    const tmpPidFile = path.join(tmpRoot, '.server.pid');
    fs.copyFileSync(repoServiceSh, tmpServiceSh);
    fs.chmodSync(tmpServiceSh, 0o755);

    const unrelatedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const otherCliChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '/tmp/unrelated-app/dist/cli.js'], { stdio: 'ignore' });
    const nonNodeMentionChild = spawn('sh', ['-c', 'read _', 'acp-bridge-server'], { stdio: ['pipe', 'ignore', 'ignore'] });
    let bridgeChild: ReturnType<typeof spawn> | null = null;

    const runService = (cmd: string) =>
      new Promise<string>((resolve, reject) => {
        execFile('bash', [tmpServiceSh, cmd], { encoding: 'utf8' }, (err, stdout, stderr) => {
          if (err) reject(new Error(`${err.message}\nstdout: ${stdout}\nstderr: ${stderr}`));
          else resolve(stdout);
        });
      });

    try {
      // Negative controls: unrelated node, unrelated app's dist/cli.js, non-node mentioning acp-bridge-server
      if (nonNodeMentionChild.pid && fs.existsSync(`/proc/${nonNodeMentionChild.pid}/cmdline`)) {
        assert.match(fs.readFileSync(`/proc/${nonNodeMentionChild.pid}/cmdline`, 'utf8'), /acp-bridge-server/);
      }
      for (const child of [unrelatedChild, otherCliChild, nonNodeMentionChild]) {
        assert.ok(child.pid && child.pid > 0);
        fs.writeFileSync(tmpPidFile, `${child.pid}\n`, 'utf8');
        assert.match(await runService('status'), /未运行/);
        assert.match(await runService('stop'), /警告|并非|复用|拒绝/);
        assert.equal(fs.existsSync(tmpPidFile), false);
        assert.doesNotThrow(() => process.kill(child.pid!, 0));
      }

      // Positive control: genuine server/dist/cli.js recognized & stopped
      const fakeCliDir = path.join(tmpRoot, 'server', 'dist');
      fs.mkdirSync(fakeCliDir, { recursive: true });
      const fakeCliPath = path.join(fakeCliDir, 'cli.js');
      fs.writeFileSync(fakeCliPath, 'setInterval(() => {}, 1000);\n', 'utf8');
      bridgeChild = spawn(process.execPath, [fakeCliPath], { stdio: 'ignore' });
      assert.ok(bridgeChild.pid && bridgeChild.pid > 0);
      fs.writeFileSync(tmpPidFile, `${bridgeChild.pid}\n`, 'utf8');

      assert.match(await runService('status'), /运行中/);
      assert.match(await runService('stop'), /已停止/);
      assert.equal(fs.existsSync(tmpPidFile), false);
      const exited = await new Promise<boolean>((resolve) => {
        if (bridgeChild!.exitCode !== null || bridgeChild!.signalCode !== null) return resolve(true);
        const timer = setTimeout(() => resolve(false), 1500);
        bridgeChild!.once('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      assert.equal(exited, true);
    } finally {
      for (const c of [unrelatedChild, otherCliChild, nonNodeMentionChild, bridgeChild]) {
        try {
          if (c?.pid) process.kill(c.pid, 'SIGKILL');
        } catch {
          // already dead
        }
      }
    }
  });
});
