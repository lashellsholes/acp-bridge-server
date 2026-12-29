#!/usr/bin/env node
import { CONFIG_PATH, PLUGINS_DIR, TOKEN_PATH, loadConfig, loadOrCreateToken } from './config.js';
import { createBridgeKernel } from './cordis/kernel.js';
import { runDirectApiStdioServer } from './direct-api.js';
import { createBridgeHttpServer } from './http-server.js';
import { runStdioProxy } from './stdio-proxy.js';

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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.help || args.h) {
    console.log(`acp-bridge-server — Dual-mode ACP Bridge + Built-in Direct-API ACP Server

Usage:
  acp-bridge-server [--host 127.0.0.1] [--port 12345]
      Start the pure HTTP (POST + SSE) bridge & Web UI server.

  acp-bridge-server --acp-server --provider <id>
      Run a configured direct-api provider as a standalone stdio ACP v1 server (for Zed / JetBrains).

  acp-bridge-server --stdio-proxy --url http://127.0.0.1:12345 --provider <id> [--token <token>]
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
    const url = String(args.url || 'http://127.0.0.1:12345');
    const providerId = String(args.provider || '').trim();
    const token = String(args.token || process.env.ACP_BRIDGE_TOKEN || loadOrCreateToken());
    if (!providerId) {
      process.stderr.write('Error: --stdio-proxy requires --provider <id>\n');
      process.exit(1);
    }
    await runStdioProxy(url, providerId, token);
    return;
  }

  // Mode 1: Pure HTTP + SSE Bridge & Web UI server (127.0.0.1:12345)
  const host = String(args.host || process.env.HOST || '127.0.0.1');
  const port = Number(args.port || process.env.PORT || 12345);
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
  const maskedToken = token.length <= 8 ? '****' : `${token.slice(0, 8)}***`;
  server.listen(port, host, () => {
    console.log(`🚀 acp-bridge-server running at http://${host}:${port}`);
    console.log(`📄 Config : ${CONFIG_PATH}`);
    console.log(`🧩 Plugins: ${PLUGINS_DIR} (${activePlugins} active via Cordis)`);
    console.log(`🔑 Token  : ${maskedToken} (saved at ${TOKEN_PATH}, read via: cat ${TOKEN_PATH})`);
    console.log(
      `🔗 SSH    : ssh -N -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:${port}:127.0.0.1:${port} user@your-vps`,
    );
    const cfg = kernel.manager.getConfig();
    if (cfg.allowedCwds.map((d) => d.trim()).filter(Boolean).length === 0) {
      console.warn(
        `⚠️  迁移警告：${CONFIG_PATH} 中的 allowedCwds 为空。当前版本已启用 fail-closed 安全策略，将拒绝未在白名单内的工作区访问，请在 Web 设置页或 config.json 中添加至少一个允许的工作区目录。`,
      );
    }
    void kernel.manager.warmupCapabilities();
  });
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
