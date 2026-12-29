import { Context } from '@deepseek-ai/cordis';
import { ProviderManager } from '../manager.js';
import { SessionStateStore } from '../session-store.js';
import * as auditLoggerPlugin from '../plugins/audit-logger.js';
import * as codingToolsPlugin from '../plugins/coding-tools.js';
import * as contextAssemblerPlugin from '../plugins/context-assembler.js';
import * as contextCompactorPlugin from '../plugins/context-compactor.js';
import * as permissionGuardPlugin from '../plugins/permission-guard.js';
import * as promptPrefixPlugin from '../plugins/prompt-prefix.js';
import * as subagentOrchestratorPlugin from '../plugins/subagent-orchestrator.js';
import * as toolOutputPrunerPlugin from '../plugins/tool-output-pruner.js';
import { AcpService } from './acp-service.js';
import { ContextService } from './context-service.js';
import { LlmService } from './llm-service.js';
import { PluginHostService } from './plugin-host.js';
import { ProvidersService } from './providers-service.js';
import { SessionsService } from './sessions-service.js';
import { SubagentsService } from './subagents-service.js';
import { ToolsService } from './tools-service.js';

export interface BridgeKernel {
  ctx: Context;
  manager: ProviderManager;
  acp: AcpService;
  llm: LlmService;
  tools: ToolsService;
  context: ContextService;
  sessions: SessionsService;
  subagents: SubagentsService;
  plugins: PluginHostService;
  dispose(): Promise<void>;
}

export async function createBridgeKernel(opts?: {
  configPath?: string;
  sessionStatesPath?: string;
  pluginsDir?: string;
  pluginsConfigPath?: string;
  spillsDir?: string;
}): Promise<BridgeKernel> {
  const ctx = new Context();

  // Mount core Cordis services in dependency order
  await ctx.plugin(AcpService);
  await ctx.plugin(LlmService);
  await ctx.plugin(ToolsService);
  await ctx.plugin({
    name: 'context-service',
    inject: ['acp', 'llm'],
    apply(subCtx) {
      new ContextService(subCtx, { spillsDir: opts?.spillsDir });
    },
  });
  await ctx.plugin({
    name: 'sessions-service',
    apply(subCtx) {
      new SessionsService(
        subCtx,
        opts?.sessionStatesPath ? new SessionStateStore(opts.sessionStatesPath) : undefined,
      );
    },
  });

  const manager = new ProviderManager(ctx, { configPath: opts?.configPath });
  await ctx.plugin({
    name: 'providers-service',
    apply(subCtx) {
      new ProvidersService(subCtx, manager);
    },
  });

  await ctx.plugin({
    name: 'subagents-service',
    inject: ['providers', 'llm', 'tools', 'context', 'acp'],
    apply(subCtx) {
      new SubagentsService(subCtx);
    },
  });

  await ctx.plugin({
    name: 'plugin-host-service',
    inject: ['acp', 'llm', 'tools', 'context', 'providers', 'sessions', 'subagents'],
    apply(subCtx) {
      new PluginHostService(subCtx, {
        pluginsDir: opts?.pluginsDir,
        configPath: opts?.pluginsConfigPath,
      });
    },
  });

  // Register Phase 1, Phase 2 & Phase 3 built-in Cordis plugins
  ctx.plugins.registerBuiltin(codingToolsPlugin);
  ctx.plugins.registerBuiltin(auditLoggerPlugin);
  ctx.plugins.registerBuiltin(permissionGuardPlugin);
  ctx.plugins.registerBuiltin(promptPrefixPlugin);
  ctx.plugins.registerBuiltin(contextAssemblerPlugin);
  ctx.plugins.registerBuiltin(toolOutputPrunerPlugin);
  ctx.plugins.registerBuiltin(contextCompactorPlugin);
  ctx.plugins.registerBuiltin(subagentOrchestratorPlugin);

  await ctx.plugins.bootAll();

  return {
    ctx,
    manager,
    acp: ctx.acp,
    llm: ctx.llm,
    tools: ctx.tools,
    context: ctx.context,
    sessions: ctx.sessions,
    subagents: ctx.subagents,
    plugins: ctx.plugins,
    async dispose() {
      await ctx.fiber.dispose();
    },
  };
}
