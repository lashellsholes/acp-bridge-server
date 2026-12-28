import { Context } from '@deepseek-ai/cordis';
import { ProviderManager } from '../manager.js';
import * as auditLoggerPlugin from '../plugins/audit-logger.js';
import * as codingToolsPlugin from '../plugins/coding-tools.js';
import * as permissionGuardPlugin from '../plugins/permission-guard.js';
import * as promptPrefixPlugin from '../plugins/prompt-prefix.js';
import { AcpService } from './acp-service.js';
import { LlmService } from './llm-service.js';
import { PluginHostService } from './plugin-host.js';
import { ProvidersService } from './providers-service.js';
import { SessionsService } from './sessions-service.js';
import { ToolsService } from './tools-service.js';

export interface BridgeKernel {
  ctx: Context;
  manager: ProviderManager;
  acp: AcpService;
  llm: LlmService;
  tools: ToolsService;
  sessions: SessionsService;
  plugins: PluginHostService;
  dispose(): Promise<void>;
}

export async function createBridgeKernel(opts?: {
  pluginsDir?: string;
  pluginsConfigPath?: string;
}): Promise<BridgeKernel> {
  const ctx = new Context();

  // Mount core Cordis services in dependency order
  await ctx.plugin(AcpService);
  await ctx.plugin(LlmService);
  await ctx.plugin(ToolsService);
  await ctx.plugin(SessionsService);

  const manager = new ProviderManager(ctx);
  await ctx.plugin({
    name: 'providers-service',
    apply(subCtx) {
      new ProvidersService(subCtx, manager);
    },
  });

  await ctx.plugin({
    name: 'plugin-host-service',
    inject: ['acp', 'llm', 'tools', 'providers', 'sessions'],
    apply(subCtx) {
      new PluginHostService(subCtx, {
        pluginsDir: opts?.pluginsDir,
        configPath: opts?.pluginsConfigPath,
      });
    },
  });

  // Register Phase 1 built-in Cordis plugins
  ctx.plugins.registerBuiltin(codingToolsPlugin);
  ctx.plugins.registerBuiltin(auditLoggerPlugin);
  ctx.plugins.registerBuiltin(permissionGuardPlugin);
  ctx.plugins.registerBuiltin(promptPrefixPlugin);

  await ctx.plugins.bootAll();

  return {
    ctx,
    manager,
    acp: ctx.acp,
    llm: ctx.llm,
    tools: ctx.tools,
    sessions: ctx.sessions,
    plugins: ctx.plugins,
    async dispose() {
      await ctx.fiber.dispose();
      await manager.stopAll();
    },
  };
}
