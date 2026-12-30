import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createBridgeKernel, type BridgeKernel } from '../src/cordis/kernel.js';
import type { DirectApiProvider } from '../src/types.js';

export const STD_PERM_OPTS = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
];

export const ASK_FALLBACK = async () => ({ outcome: 'ask' as const });
export const ALLOW_FALLBACK = async () => ({ outcome: 'allow' as const, optionId: 'allow_once' });

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function withTempDir<T>(prefix: string, fn: (tmpDir: string) => Promise<T> | T): Promise<T> {
  const tmpDir = makeTempDir(prefix);
  try {
    return await fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function createIsolatedKernel(
  tmpDir: string,
  overrides: Partial<Parameters<typeof createBridgeKernel>[0]> = {},
): Promise<BridgeKernel> {
  return createBridgeKernel({
    configPath: path.join(tmpDir, 'config.json'),
    sessionStatesPath: path.join(tmpDir, 'session-states.json'),
    pluginsDir: path.join(tmpDir, 'plugins'),
    pluginsConfigPath: path.join(tmpDir, 'plugins.json'),
    spillsDir: path.join(tmpDir, 'spills'),
    ...overrides,
  });
}

export async function withTestKernel<T>(
  prefix: string,
  fn: (kernel: BridgeKernel, tmpDir: string) => Promise<T>,
  kernelOverrides?: Partial<Parameters<typeof createBridgeKernel>[0]>,
): Promise<T> {
  return withTempDir(prefix, async (tmpDir) => {
    const kernel = await createIsolatedKernel(tmpDir, kernelOverrides);
    try {
      return await fn(kernel, tmpDir);
    } finally {
      await kernel.dispose();
    }
  });
}

export async function withHttpServer<T>(
  server: http.Server,
  fn: (info: { port: number; baseUrl: string; server: http.Server }) => Promise<T>,
  host = '127.0.0.1',
): Promise<T> {
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const hostLiteral = host.includes(':') ? `[${host}]` : host;
  const baseUrl = `http://${hostLiteral}:${addr.port}`;
  try {
    return await fn({ port: addr.port, baseUrl, server });
  } finally {
    await new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    });
  }
}

export function rawHttpRequest(opts: {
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

export function makeDirectProvider(overrides: Partial<DirectApiProvider> = {}): DirectApiProvider {
  return {
    id: 'mock-direct',
    kind: 'direct-api',
    name: 'Mock Direct',
    apiFormat: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'secret-key-123',
    apiKeyEnv: '',
    models: ['m1'],
    defaultModel: 'm1',
    systemPrompt: 'sys',
    toolsMode: 'coding-agent',
    defaultCwd: '/tmp',
    enabled: true,
    notes: '',
    ...overrides,
  };
}

export function writeMockAcpCli(dir: string, filename: string, body: string): string {
  const scriptPath = path.join(dir, filename);
  fs.writeFileSync(scriptPath, body, { mode: 0o755, encoding: 'utf8' });
  return scriptPath;
}

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: [T] extends [void] ? () => void : (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res as (value?: T | PromiseLike<T>) => void;
    reject = rej;
  });
  return { promise, resolve: resolve as Deferred<T>['resolve'], reject };
}

export async function drainStream<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const chunk of iter) out.push(chunk);
  return out;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitUntil(
  pred: () => boolean,
  label: string,
  timeoutMs = 4000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (!pred()) {
    throw new Error(`Timed out waiting for: ${label}`);
  }
}

export async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, prev] of saved.entries()) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }
}
