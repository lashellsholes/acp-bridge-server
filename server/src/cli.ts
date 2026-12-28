#!/usr/bin/env node
import readline from 'node:readline';
import { CONFIG_PATH, PLUGINS_DIR, TOKEN_PATH, loadConfig, loadOrCreateToken } from './config.js';
import { createBridgeKernel } from './cordis/kernel.js';
import { runDirectApiStdioServer } from './direct-api.js';
import { createBridgeHttpServer } from './http-server.js';

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur.startsWith('--')) {
      const key = cur.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}

/**
 * Mode 3: Thin stdio <-> HTTP+SSE proxy so Zed / JetBrains on the local machine
 * can connect through an already-mapped `http://127.0.0.1:8787` bridge service.
 */
async function runStdioProxy(baseUrl: string, providerId: string, token: string): Promise<void> {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };

  // Start provider first
  const startRes = await fetch(`${cleanUrl}/api/providers/${encodeURIComponent(providerId)}/start`, {
    method: 'POST',
    headers,
  });
  if (!startRes.ok) {
    const txt = await startRes.text();
    throw new Error(`Failed to start provider "${providerId}": HTTP ${startRes.status} ${txt}`);
  }

  let lastEventId = '';
  let stopped = false;

  let resolveSseReady!: () => void;
  let rejectSseReady!: (err: unknown) => void;
  let sseReadySettled = false;
  const sseReady = new Promise<void>((res, rej) => {
    resolveSseReady = () => {
      if (!sseReadySettled) {
        sseReadySettled = true;
        res();
      }
    };
    rejectSseReady = (err) => {
      if (!sseReadySettled) {
        sseReadySettled = true;
        rej(err);
      }
    };
  });

  // Pump SSE -> stdout
  const pumpSse = async () => {
    while (!stopped) {
      try {
        const sseHeaders: Record<string, string> = { ...headers };
        if (lastEventId) sseHeaders['Last-Event-ID'] = lastEventId;
        const res = await fetch(`${cleanUrl}/api/providers/${encodeURIComponent(providerId)}/events`, {
          headers: sseHeaders,
        });
        if (!res.ok || !res.body) {
          throw new Error(`SSE HTTP ${res.status}`);
        }
        resolveSseReady();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let curEvent = 'message';
        let curId = '';
        let curData: string[] = [];

        const flush = () => {
          if (!curData.length) return;
          const payload = curData.join('\n');
          if (curId) lastEventId = curId;
          if (curEvent === 'acp') {
            process.stdout.write(payload + '\n');
          } else if (curEvent === 'diag') {
            try {
              const d = JSON.parse(payload);
              process.stderr.write(`[${d.stream}] ${d.text}\n`);
            } catch {
              process.stderr.write(payload + '\n');
            }
          }
          curEvent = 'message';
          curId = '';
          curData = [];
        };

        while (!stopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const rawLine of lines) {
            const line = rawLine.replace(/\r$/, '');
            if (line === '') {
              flush();
            } else if (line.startsWith(':')) {
              continue;
            } else if (line.startsWith('event:')) {
              curEvent = line.slice(6).trim();
            } else if (line.startsWith('id:')) {
              curId = line.slice(3).trim();
            } else if (line.startsWith('data:')) {
              curData.push(line.slice(5).trimStart());
            }
          }
        }
      } catch (err) {
        if (!sseReadySettled) {
          rejectSseReady(err);
          return;
        }
        if (!stopped) {
          process.stderr.write(`[stdio-proxy] SSE reconnect: ${err instanceof Error ? err.message : String(err)}\n`);
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
    }
  };
  void pumpSse();

  // Wait until SSE subscription is live so early stdin messages (e.g. initialize) never miss replies
  await sseReady;

  // Pump stdin -> POST /rpc
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const res = await fetch(`${cleanUrl}/api/providers/${encodeURIComponent(providerId)}/rpc`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: trimmed,
    });
    if (!res.ok) {
      const txt = await res.text();
      process.stderr.write(`[stdio-proxy] RPC error HTTP ${res.status}: ${txt}\n`);
    }
  }
  stopped = true;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.help || args.h) {
    console.log(`acp-bridge-server — Dual-mode ACP Bridge + Built-in Direct-API ACP Server

Usage:
  acp-bridge-server [--host 127.0.0.1] [--port 8787]
      Start the pure HTTP (POST + SSE) bridge & Web UI server.

  acp-bridge-server --acp-server --provider <id>
      Run a configured direct-api provider as a standalone stdio ACP v1 server (for Zed / JetBrains).

  acp-bridge-server --stdio-proxy --url http://127.0.0.1:8787 --provider <id> [--token <token>]
      Expose a remote/mapped HTTP bridge provider as a local stdio ACP server (for Zed / JetBrains).
`);
    return;
  }

  // Mode 2: Standalone stdio ACP Server for direct-api providers
  if (args['acp-server']) {
    const providerId = String(args.provider || '').trim();
    if (!providerId) {
      process.stderr.write('Error: --acp-server requires --provider <id>\n');
      process.exit(1);
    }
    const cfg = loadConfig();
    const provider = cfg.providers.find((p) => p.id === providerId);
    if (!provider) {
      process.stderr.write(`Error: Provider "${providerId}" not found in ${CONFIG_PATH}\n`);
      process.exit(1);
    }
    if (provider.kind !== 'direct-api') {
      process.stderr.write(`Error: Provider "${providerId}" is kind="${provider.kind}", expected "direct-api"\n`);
      process.exit(1);
    }
    await runDirectApiStdioServer(provider, cfg.allowedCwds);
    return;
  }

  // Mode 3: Stdio proxy for Zed -> local SSH-mapped HTTP bridge
  if (args['stdio-proxy']) {
    const url = String(args.url || 'http://127.0.0.1:8787');
    const providerId = String(args.provider || '').trim();
    const token = String(args.token || process.env.ACP_BRIDGE_TOKEN || loadOrCreateToken());
    if (!providerId) {
      process.stderr.write('Error: --stdio-proxy requires --provider <id>\n');
      process.exit(1);
    }
    await runStdioProxy(url, providerId, token);
    return;
  }

  // Mode 1: Pure HTTP + SSE Bridge & Web UI server (127.0.0.1:8787)
  const host = String(args.host || process.env.HOST || '127.0.0.1');
  const port = Number(args.port || process.env.PORT || 8787);
  const token = loadOrCreateToken();
  const kernel = await createBridgeKernel();
  const server = createBridgeHttpServer(kernel.manager, {
    host,
    port,
    token,
    cordisCtx: kernel.ctx,
  });

  const shutdown = async (sig: string) => {
    console.log(`\nReceived ${sig}, shutting down gracefully...`);
    server.close();
    server.closeAllConnections?.();
    await kernel.dispose();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  const activePlugins = kernel.plugins.listPublicPlugins().filter((p) => p.state === 'active').length;
  server.listen(port, host, () => {
    console.log(`🚀 acp-bridge-server running at http://${host}:${port}`);
    console.log(`📄 Config : ${CONFIG_PATH}`);
    console.log(`🧩 Plugins: ${PLUGINS_DIR} (${activePlugins} active via Cordis)`);
    console.log(`🔑 Token  : ${token} (saved at ${TOKEN_PATH})`);
    console.log(
      `🔗 SSH    : ssh -N -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:${port}:127.0.0.1:${port} user@your-vps`,
    );
    void kernel.manager.warmupCapabilities();
  });
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
