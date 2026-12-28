import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { ProviderManager } from './manager.js';
import { clearAuditLogBuffer, getAuditLogSnapshot } from './plugins/audit-logger.js';
import { SessionStateStore } from './session-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('请求体超过大小限制');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export interface HttpServerOptions {
  host: string;
  port: number;
  token: string;
  webDistDir?: string;
  cordisCtx?: Context;
}

export function createBridgeHttpServer(manager: ProviderManager, opts: HttpServerOptions): http.Server {
  const startedAt = Date.now();
  const webDist = opts.webDistDir || path.resolve(__dirname, '../../web/dist');
  const sessionStore = opts.cordisCtx?.sessions ?? new SessionStateStore();
  const cordisCtx = opts.cordisCtx;

  const allowedOrigins = new Set<string>([
    `http://127.0.0.1:${opts.port}`,
    `http://localhost:${opts.port}`,
    `http://127.0.0.1:5173`,
    `http://localhost:5173`,
  ]);

  const checkOrigin = (req: IncomingMessage, res: ServerResponse): boolean => {
    const origin = req.headers.origin;
    if (!origin) return true; // Same-origin GET or curl/CLI
    if (allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Last-Event-ID');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      return true;
    }
    return false;
  };

  const checkAuth = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) return false;
    const provided = auth.slice(7).trim();
    return Boolean(provided && timingSafeEqualStr(provided, opts.token));
  };

  const serveStatic = (urlPath: string, res: ServerResponse): void => {
    if (!fs.existsSync(webDist)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#0f172a;color:#e2e8f0">
          <h2>acp-bridge-server API 已启动</h2>
          <p>尚未构建前端静态文件 (<code>web/dist</code>)。请运行 <code>pnpm build</code> 后刷新页面。</p>
        </body></html>`,
      );
      return;
    }

    const clean = urlPath === '/' ? '/index.html' : urlPath;
    const safeRel = path.normalize(clean).replace(/^(\.\.(\/|\\|$))+/, '');
    let filePath = path.join(webDist, safeRel);
    if (!filePath.startsWith(webDist)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(webDist, 'index.html');
    }
    const ext = path.extname(filePath);
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const headers: Record<string, string> = { 'Content-Type': mime };
    if (ext === '.html') {
      headers['Cache-Control'] = 'no-store, no-cache, must-revalidate';
    } else if (urlPath.startsWith('/assets/')) {
      headers['Cache-Control'] = 'public, max-age=31536000, immutable';
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${opts.host}:${opts.port}`);
      const pathname = urlObj.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (!checkOrigin(req, res)) {
        sendJson(res, 403, { error: 'Origin 不被允许（仅限本机同源访问）' });
        return;
      }

      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (!pathname.startsWith('/api/')) {
        serveStatic(pathname, res);
        return;
      }

      // Public health endpoint
      if (method === 'GET' && pathname === '/api/health') {
        const activePlugins = cordisCtx
          ? cordisCtx.plugins.listPublicPlugins().filter((p) => p.state === 'active').length
          : 0;
        const runningSubagents = cordisCtx
          ? cordisCtx.subagents.list(50).filter((r) => r.status === 'running' || r.status === 'queued').length
          : 0;
        sendJson(res, 200, {
          ok: true,
          name: 'acp-bridge-server',
          version: '0.3.0',
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          port: opts.port,
          host: opts.host,
          activePlugins,
          runningSubagents,
        });
        return;
      }

      // All other /api/* require Bearer token
      if (!checkAuth(req)) {
        sendJson(res, 401, { error: '未授权：请提供有效的 Bearer Token' });
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/verify') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/presets') {
        sendJson(res, 200, { presets: manager.getPresets() });
        return;
      }

      if (method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, {
          settings: manager.getSettings(),
          runtime: {
            cliPath: path.resolve(__dirname, './cli.js'),
            nodePath: process.execPath,
          },
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const settings = manager.updateSettings(body);
        sendJson(res, 200, { ok: true, settings });
        return;
      }

      if (method === 'GET' && pathname === '/api/capabilities') {
        const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
        const capabilities = await manager.listAllCapabilities(refresh);
        sendJson(res, 200, { ok: true, capabilities });
        return;
      }

      if (method === 'GET' && pathname === '/api/providers') {
        sendJson(res, 200, {
          providers: manager.listPublicProviders(),
          defaultProviderId: manager.getConfig().defaultProviderId,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/providers') {
        const body = await readJsonBody(req);
        const provider = await manager.createProvider(body);
        sendJson(res, 201, { ok: true, provider });
        return;
      }

      // Generic fetch-models without needing an already-saved provider
      if (method === 'POST' && pathname === '/api/fetch-models') {
        const body = await readJsonBody(req);
        const models = await manager.fetchDirectApiModels(String(body.providerId || ''), body);
        sendJson(res, 200, { ok: true, models });
        return;
      }

      // Subagent Orchestrator API (HTTP + SSE)
      if (pathname === '/api/subagents' && method === 'GET') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 子代理服务未初始化' });
          return;
        }
        const limit = Number(urlObj.searchParams.get('limit') || 50);
        sendJson(res, 200, {
          ok: true,
          runs: cordisCtx.subagents.list(Number.isFinite(limit) ? limit : 50),
          options: cordisCtx.subagents.getOptions(),
          targets: cordisCtx.subagents.listTargetProviders(),
        });
        return;
      }

      if (pathname === '/api/subagents/spawn' && method === 'POST') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 子代理服务未初始化' });
          return;
        }
        const body = await readJsonBody(req);
        if (Array.isArray(body.tasks)) {
          const runs = cordisCtx.subagents.spawnBatch(body.tasks);
          sendJson(res, 201, { ok: true, runs });
        } else {
          const run = cordisCtx.subagents.spawn(body);
          sendJson(res, 201, { ok: true, run, runs: [run] });
        }
        return;
      }

      if (pathname === '/api/subagents/clear' && method === 'POST') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 子代理服务未初始化' });
          return;
        }
        const cleared = cordisCtx.subagents.clearFinished();
        sendJson(res, 200, { ok: true, cleared, runs: cordisCtx.subagents.list(50) });
        return;
      }

      if (pathname === '/api/subagents/events' && method === 'GET') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 子代理服务未初始化' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const writeEvent = (eventName: string, data: unknown) => {
          if (res.writableEnded || res.destroyed) return;
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const unsub = cordisCtx.subagents.subscribe((run) => {
          writeEvent('subagent', run);
        });
        writeEvent('snapshot', {
          runs: cordisCtx.subagents.list(50),
          options: cordisCtx.subagents.getOptions(),
          targets: cordisCtx.subagents.listTargetProviders(),
        });
        res.flushHeaders?.();
        const keepAlive = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(`: keepalive ${Date.now()}\n\n`);
          }
        }, 15000);
        const cleanup = () => {
          clearInterval(keepAlive);
          unsub();
        };
        req.on('close', cleanup);
        req.on('error', cleanup);
        return;
      }

      const subM = pathname.match(/^\/api\/subagents\/([^/]+)(?:\/([^/]+))?$/);
      if (subM) {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 子代理服务未初始化' });
          return;
        }
        const runId = decodeURIComponent(subM[1]);
        const subAct = subM[2] || '';
        if (!subAct && method === 'GET') {
          const run = cordisCtx.subagents.get(runId);
          if (!run) {
            sendJson(res, 404, { error: `子代理任务 "${runId}" 不存在` });
            return;
          }
          sendJson(res, 200, { ok: true, run });
          return;
        }
        if (subAct === 'cancel' && method === 'POST') {
          const run = cordisCtx.subagents.cancel(runId);
          sendJson(res, 200, { ok: true, run });
          return;
        }
        if (subAct === 'permission' && method === 'POST') {
          const body = await readJsonBody(req);
          const requestId = String(body.requestId || '').trim();
          const decisionRaw = String(body.decision || '').trim();
          if (!requestId) {
            sendJson(res, 400, { error: '请提供 requestId' });
            return;
          }
          const decision =
            decisionRaw === 'allow' || decisionRaw === 'reject' || decisionRaw === 'cancel'
              ? decisionRaw
              : 'reject';
          const optionId = typeof body.optionId === 'string' && body.optionId.trim()
            ? body.optionId.trim()
            : undefined;
          const run = cordisCtx.subagents.respondPermission(runId, requestId, decision, optionId);
          sendJson(res, 200, { ok: true, run });
          return;
        }
        if (!subAct && method === 'DELETE') {
          cordisCtx.subagents.remove(runId);
          sendJson(res, 200, { ok: true, runs: cordisCtx.subagents.list(50) });
          return;
        }
      }

      // Context Harness API (stats, manual compact, cross-provider handoff)
      if (pathname === '/api/context/stats' && method === 'GET') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 上下文服务未初始化' });
          return;
        }
        const providerId = urlObj.searchParams.get('providerId') || '';
        const sessionId = urlObj.searchParams.get('sessionId') || '';
        if (!providerId || !sessionId) {
          sendJson(res, 400, { error: '请提供 providerId 与 sessionId 参数' });
          return;
        }
        const stats = cordisCtx.context.getSessionStats(providerId, sessionId);
        sendJson(res, 200, { ok: true, stats });
        return;
      }

      if (pathname === '/api/context/compact' && method === 'POST') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 上下文服务未初始化' });
          return;
        }
        const body = await readJsonBody(req);
        const providerId = String(body.providerId || '').trim();
        const sessionId = String(body.sessionId || '').trim();
        if (!providerId || !sessionId) {
          sendJson(res, 400, { error: '请提供 providerId 与 sessionId' });
          return;
        }
        const result = await cordisCtx.context.compactDirectSession(providerId, sessionId, {
          focus: body.focus ? String(body.focus) : undefined,
          trigger: 'manual',
          keepRecentMessages: typeof body.keepRecentMessages === 'number' ? body.keepRecentMessages : undefined,
        });
        const stats = cordisCtx.context.getSessionStats(providerId, sessionId);
        sendJson(res, 200, { ok: true, result, stats });
        return;
      }

      if (pathname === '/api/context/handoff' && method === 'POST') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 上下文服务未初始化' });
          return;
        }
        const body = await readJsonBody(req);
        const sourceProviderId = String(body.sourceProviderId || '').trim();
        if (!sourceProviderId) {
          sendJson(res, 400, { error: '请提供 sourceProviderId' });
          return;
        }
        const handoff = cordisCtx.context.buildHandoff({
          sourceProviderId,
          sourceSessionId: body.sourceSessionId ? String(body.sourceSessionId) : undefined,
          targetProviderId: body.targetProviderId ? String(body.targetProviderId) : undefined,
          cwd: body.cwd ? String(body.cwd) : undefined,
          goal: body.goal ? String(body.goal) : undefined,
          turns: Array.isArray(body.turns) ? body.turns : undefined,
          maxChars: typeof body.maxChars === 'number' ? body.maxChars : undefined,
        });
        sendJson(res, 200, { ok: true, handoff });
        return;
      }

      // Cordis Plugin Management API
      if (pathname === '/api/plugins' && method === 'GET') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 插件宿主未初始化' });
          return;
        }
        sendJson(res, 200, {
          pluginsDir: cordisCtx.plugins.pluginsDir,
          plugins: cordisCtx.plugins.listPublicPlugins(),
          services: cordisCtx.plugins.listCoreServices(),
          tools: cordisCtx.tools.listDefinitions().map((t) => ({
            name: t.name,
            kind: t.kind,
            mutating: t.mutating,
            description: t.description,
          })),
        });
        return;
      }

      if (pathname === '/api/plugins/scan' && method === 'POST') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 插件宿主未初始化' });
          return;
        }
        const plugins = await cordisCtx.plugins.scanLocalPluginsDir(true);
        sendJson(res, 200, { ok: true, plugins });
        return;
      }

      if (pathname === '/api/plugins/create-starter' && method === 'POST') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 插件宿主未初始化' });
          return;
        }
        const body = await readJsonBody(req);
        const plugin = await cordisCtx.plugins.createStarterPlugin(
          String(body.id || ''),
          body.displayName ? String(body.displayName) : undefined,
        );
        sendJson(res, 201, { ok: true, plugin, plugins: cordisCtx.plugins.listPublicPlugins() });
        return;
      }

      if (pathname === '/api/plugins/install-local' && method === 'POST') {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 插件宿主未初始化' });
          return;
        }
        const body = await readJsonBody(req);
        const plugin = await cordisCtx.plugins.installLocalPlugin(String(body.filePath || ''));
        sendJson(res, 201, { ok: true, plugin, plugins: cordisCtx.plugins.listPublicPlugins() });
        return;
      }

      if (pathname === '/api/plugins/audit-logs' && method === 'GET') {
        const limit = Number(urlObj.searchParams.get('limit') || 80);
        sendJson(res, 200, getAuditLogSnapshot(Number.isFinite(limit) ? limit : 80));
        return;
      }

      if (pathname === '/api/plugins/audit-logs/clear' && method === 'POST') {
        clearAuditLogBuffer();
        sendJson(res, 200, { ok: true, ...getAuditLogSnapshot(80) });
        return;
      }

      const pm = pathname.match(/^\/api\/plugins\/([^/]+)(?:\/([^/]+))?$/);
      if (pm) {
        if (!cordisCtx) {
          sendJson(res, 503, { error: 'Cordis 插件宿主未初始化' });
          return;
        }
        const pluginId = decodeURIComponent(pm[1]);
        const pluginAction = pm[2] || '';

        if (pluginAction === 'enable' && method === 'POST') {
          const plugin = await cordisCtx.plugins.enablePlugin(pluginId);
          sendJson(res, 200, { ok: true, plugin, plugins: cordisCtx.plugins.listPublicPlugins() });
          return;
        }
        if (pluginAction === 'disable' && method === 'POST') {
          const plugin = await cordisCtx.plugins.disablePlugin(pluginId);
          sendJson(res, 200, { ok: true, plugin, plugins: cordisCtx.plugins.listPublicPlugins() });
          return;
        }
        if (pluginAction === 'config' && method === 'PUT') {
          const body = await readJsonBody(req);
          const nextCfg =
            body && typeof body.config === 'object' && body.config !== null
              ? (body.config as Record<string, unknown>)
              : (body as Record<string, unknown>);
          const plugin = await cordisCtx.plugins.updatePluginConfig(pluginId, nextCfg);
          sendJson(res, 200, { ok: true, plugin, plugins: cordisCtx.plugins.listPublicPlugins() });
          return;
        }
        if (pluginAction === 'reload' && method === 'POST') {
          const plugin = await cordisCtx.plugins.reloadLocalPlugin(pluginId);
          sendJson(res, 200, { ok: true, plugin, plugins: cordisCtx.plugins.listPublicPlugins() });
          return;
        }
        if (!pluginAction && method === 'DELETE') {
          const deleteFile = urlObj.searchParams.get('deleteFile') === 'true';
          await cordisCtx.plugins.removeLocalPlugin(pluginId, deleteFile);
          sendJson(res, 200, { ok: true, plugins: cordisCtx.plugins.listPublicPlugins() });
          return;
        }
      }

      // Match /api/providers/:id/sessions/... (archive / trash / restore / purge)
      const sm = pathname.match(/^\/api\/providers\/([^/]+)\/sessions\/([^/]+)(?:\/([^/]+))?$/);
      if (sm) {
        const providerId = decodeURIComponent(sm[1]);
        const seg1 = decodeURIComponent(sm[2]);
        const seg2 = sm[3] ? decodeURIComponent(sm[3]) : '';

        if (seg1 === 'states' && !seg2 && method === 'GET') {
          sendJson(res, 200, { states: sessionStore.getProviderStates(providerId) });
          return;
        }

        if (seg1 === 'empty-trash' && !seg2 && method === 'POST') {
          const purgedCount = sessionStore.emptyTrash(providerId);
          sendJson(res, 200, {
            ok: true,
            purgedCount,
            states: sessionStore.getProviderStates(providerId),
          });
          return;
        }

        const sessionId = seg1;
        if (seg2 === 'archive' && method === 'POST') {
          const body = await readJsonBody(req);
          const state = sessionStore.archive(providerId, sessionId, body);
          sendJson(res, 200, { ok: true, state, states: sessionStore.getProviderStates(providerId) });
          return;
        }

        if (seg2 === 'unarchive' && method === 'POST') {
          const state = sessionStore.unarchive(providerId, sessionId);
          sendJson(res, 200, { ok: true, state, states: sessionStore.getProviderStates(providerId) });
          return;
        }

        if (seg2 === 'trash' && method === 'POST') {
          const body = await readJsonBody(req);
          const state = sessionStore.trash(providerId, sessionId, body);
          sendJson(res, 200, { ok: true, state, states: sessionStore.getProviderStates(providerId) });
          return;
        }

        if (seg2 === 'restore' && method === 'POST') {
          const state = sessionStore.restore(providerId, sessionId);
          sendJson(res, 200, { ok: true, state, states: sessionStore.getProviderStates(providerId) });
          return;
        }

        if (!seg2 && method === 'DELETE') {
          const state = sessionStore.purge(providerId, sessionId);
          sendJson(res, 200, { ok: true, state, states: sessionStore.getProviderStates(providerId) });
          return;
        }
      }

      // Match /api/providers/:id and sub-routes
      const m = pathname.match(/^\/api\/providers\/([^/]+)(?:\/([^/]+))?$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        const action = m[2] || '';

        if (!action && method === 'GET') {
          const p = manager.getPublicProvider(id);
          if (!p) {
            sendJson(res, 404, { error: `Provider "${id}" 不存在` });
            return;
          }
          sendJson(res, 200, { provider: p });
          return;
        }

        if (!action && method === 'PUT') {
          const body = await readJsonBody(req);
          const provider = await manager.updateProvider(id, body);
          sendJson(res, 200, { ok: true, provider });
          return;
        }

        if (!action && method === 'DELETE') {
          await manager.deleteProvider(id);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (action === 'start' && method === 'POST') {
          const provider = await manager.startProvider(id);
          sendJson(res, 200, { ok: true, provider });
          return;
        }

        if (action === 'stop' && method === 'POST') {
          await manager.stopProvider(id);
          sendJson(res, 200, { ok: true, provider: manager.getPublicProvider(id) });
          return;
        }

        if (action === 'probe' && method === 'POST') {
          const result = await manager.probeProvider(id);
          sendJson(res, 200, result);
          return;
        }

        if (action === 'capabilities' && method === 'GET') {
          const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
          const capabilities = await manager.inspectProviderCapabilities(id, refresh);
          sendJson(res, 200, { ok: true, capabilities });
          return;
        }

        if (action === 'fetch-models' && method === 'POST') {
          const body = await readJsonBody(req);
          const models = await manager.fetchDirectApiModels(id, body);
          sendJson(res, 200, { ok: true, models });
          return;
        }

        if (action === 'rpc' && method === 'POST') {
          const body = await readJsonBody(req);
          await manager.sendRpc(id, body);
          sendJson(res, 202, { ok: true });
          return;
        }

        if (action === 'events' && method === 'GET') {
          const hub = manager.ensureHub(id);
          const writeEnvelope = (env: { seq: number; event: string; data: unknown }) => {
            if (res.writableEnded || res.destroyed) return;
            res.write(`id: ${env.seq}\nevent: ${env.event}\ndata: ${JSON.stringify(env.data)}\n\n`);
          };

          const rawLast = req.headers['last-event-id'] || urlObj.searchParams.get('lastEventId') || '';
          const lastId = Number(Array.isArray(rawLast) ? rawLast[0] : rawLast);
          const missedEvents = Number.isFinite(lastId) && lastId > 0 ? hub.replaySince(lastId) : [];

          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });

          const unsub = hub.subscribe(writeEnvelope);
          for (const missed of missedEvents) {
            writeEnvelope(missed);
          }
          res.write(`: connected seq=${hub.lastSeq}\n\n`);
          res.flushHeaders?.();
          const keepAlive = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.write(`: keepalive ${Date.now()}\n\n`);
            }
          }, 15000);

          const cleanup = () => {
            clearInterval(keepAlive);
            unsub();
          };
          req.on('close', cleanup);
          req.on('error', cleanup);
          return;
        }
      }

      sendJson(res, 404, { error: `未知接口: ${method} ${pathname}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 400, { error: msg });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return server;
}
