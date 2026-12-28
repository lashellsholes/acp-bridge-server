import { Context, Service } from '@deepseek-ai/cordis';
import type {
  LlmToolDefinition,
  RegisteredTool,
  ToolExecutionContext,
  ToolExecutionResult,
} from './types.js';

export class ToolsService extends Service {
  private readonly registry = new Map<string, RegisteredTool>();

  constructor(ctx: Context) {
    super(ctx, 'tools');
  }

  register(tool: RegisteredTool, ownerCtx?: Context): () => void {
    const name = tool.definition.name;
    const prev = this.registry.get(name);
    const scope = ownerCtx ?? this.ctx;
    const dispose = scope.effect(() => {
      this.registry.set(name, tool);
      return () => {
        if (this.registry.get(name) === tool) {
          if (prev) this.registry.set(name, prev);
          else this.registry.delete(name);
        }
      };
    }, `tools.register(${name})`);
    return () => {
      void dispose();
    };
  }

  get(name: string): RegisteredTool | undefined {
    return this.registry.get(name);
  }

  listDefinitions(): LlmToolDefinition[] {
    return Array.from(this.registry.values()).map((t) => t.definition);
  }

  listNames(): string[] {
    return Array.from(this.registry.keys());
  }

  async execute(execCtx: ToolExecutionContext): Promise<ToolExecutionResult> {
    const t0 = Date.now();
    const result = await this.ctx.waterfall('tools/pre-execute', execCtx, async () => {
      return await this.ctx.waterfall('tools/execute', execCtx, async () => {
        const tool = this.registry.get(execCtx.toolName);
        if (!tool) {
          return {
            ok: false,
            output: `Error: Unknown tool: ${execCtx.toolName}`,
            error: `Unknown tool: ${execCtx.toolName}`,
          };
        }
        try {
          const output = await tool.execute(execCtx);
          return { ok: true, output };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, output: `Error: ${msg}`, error: msg };
        }
      });
    });

    result.durationMs = Date.now() - t0;

    return await this.ctx.waterfall('tools/post-execute', execCtx, result, async () => result);
  }
}
