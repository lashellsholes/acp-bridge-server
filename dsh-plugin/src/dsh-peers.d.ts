declare module '@deepseek-ai/cordis' {
  export interface Logger {
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
    error(message: string, ...args: unknown[]): void;
    debug(message: string, ...args: unknown[]): void;
  }

  export interface Context {
    logger: Logger;
    llm: import('@deepseek-ai/dsh-llm').LlmRuntime;
    subagents: import('@deepseek-ai/dsh-subagent').SubagentRuntime;
    tools: import('@deepseek-ai/dsh-tools').ToolsService;
    get(key: 'workingDirectory'): {
      get(session: unknown): string | null | undefined;
      defaultDirectory?: string;
    } | undefined;
    get(key: 'sessions'): {
      get?(id: string): unknown;
    } | undefined;
    get(key: 'agents'): {
      get(id: string): { session: unknown } | undefined;
    } | undefined;
    get(key: 'sandboxPolicy'): {
      readonly defaultMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
      resolve(request?: { session?: unknown }): {
        mode: 'read-only' | 'workspace-write' | 'danger-full-access';
      };
    } | undefined;
    get(key: 'approval'): {
      readonly config?: { readonly policy?: 'ask' | 'never' };
      overrideOf(session: unknown): 'ask' | 'never' | undefined;
      request(req: {
        readonly agent: unknown;
        readonly toolName: string;
        readonly callId?: string;
        readonly reason?: string;
        readonly displayReason?: { readonly en: string; readonly [locale: string]: string };
        readonly signal?: AbortSignal;
      }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>;
    } | undefined;
    get(key: string): unknown;
    effect(fn: () => void | (() => void), label?: string): () => void;
  }
}

declare module '@deepseek-ai/schemastery' {
  export interface Schema<T = unknown> {
    default(value: T): Schema<T>;
    required(): Schema<T>;
    description(text: string): Schema<T>;
    min(value: number): Schema<T>;
    max(value: number): Schema<T>;
  }

  type z<T = unknown> = Schema<T>;

  interface SchemasteryFactory {
    <T>(schema: unknown): Schema<T>;
    string(): Schema<string>;
    number(): Schema<number>;
    boolean(): Schema<boolean>;
    array<T>(inner: Schema<T>): Schema<T[]>;
    dict<T>(inner: Schema<T>): Schema<Record<string, T>>;
    union<T extends readonly (string | number | boolean | Schema<unknown>)[]>(
      items: T,
    ): Schema<T[number] extends Schema<infer U> ? U : T[number]>;
    object<S extends Record<string, Schema<any>>>(
      dict: S,
    ): Schema<{ [K in keyof S]: S[K] extends Schema<infer T> ? T : unknown }>;
  }

  const z: SchemasteryFactory;
  export default z;
}

declare module '@deepseek-ai/dsh-llm' {
  export type ContentBlock =
    | { type: 'text'; text: string }
    | { type: 'reasoning'; text: string }
    | { type: string; [key: string]: unknown };

  export type ModelModality = 'text' | 'image';

  export interface LlmFailure {
    readonly message: string;
    readonly code: string;
    readonly status?: number;
  }

  export type FinishReason =
    | { kind: 'stop' }
    | { kind: 'tool-calls' }
    | { kind: 'max-tokens' }
    | { kind: 'aborted'; failure: LlmFailure }
    | { kind: 'error'; failure: LlmFailure };

  export interface TokenUsage {
    inputTokens: number;
    outputTokens: number;
    totalTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
  }

  export type StreamChunk =
    | { type: 'block-start'; index: number; blockType: 'text' | 'reasoning' | string }
    | { type: 'text-delta'; index: number; text: string }
    | { type: 'reasoning-delta'; index: number; text: string }
    | { type: 'block-end'; index: number; block: ContentBlock }
    | { type: 'usage'; usage: TokenUsage }
    | { type: 'finish'; reason: FinishReason };

  export interface LlmProviderInfo {
    id: string;
    name: string;
  }

  export interface LlmModelBadge {
    text: string | { en: string; [lang: string]: string };
    tone: 'neutral' | 'info' | 'success' | 'warning';
  }

  export interface LlmModelInfo {
    provider: string;
    id: string;
    name: string;
    description?: string;
    inputModalities?: readonly ModelModality[];
    badge?: LlmModelBadge;
  }

  export interface LlmModelContext {
    contextWindow: number;
  }

  export interface LlmReasoningEffortInfo {
    id: string;
    name: string;
    description?: string;
  }

  export interface LlmModelReasoningInfo {
    efforts: readonly LlmReasoningEffortInfo[];
    defaultEffort?: string;
  }

  export interface LlmResolvedModelInfo extends LlmModelInfo {
    context?: LlmModelContext;
    defaultMaxTokens?: number;
    reasoning?: LlmModelReasoningInfo;
  }

  export interface RequestMessage {
    readonly role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
    readonly content: readonly ContentBlock[];
    readonly source?: { readonly kind?: string; readonly form?: string; [key: string]: unknown };
  }

  export interface GenerateOptions {
    provider: string;
    model: string;
    reasoningEffort?: string;
    messages: RequestMessage[];
    system?: string;
    tools?: unknown[];
    temperature?: number;
    maxTokens?: number;
    stop?: string[];
    signal?: AbortSignal;
    sessionId?: string;
    purpose?: string;
  }

  export class LlmError extends Error {
    constructor(message: string, code: string, options?: { cause?: unknown; status?: number });
  }

  export abstract class LlmAdapter {
    providerInfo(provider: string): LlmProviderInfo;
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
    abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
  }

  export interface AdapterRegistrationHandle {
    (): void;
    replace(providers: string[]): void;
  }

  export interface LlmRuntime {
    registerAdapter(providers: string[], adapter: LlmAdapter): AdapterRegistrationHandle;
    listProviders(): LlmProviderInfo[];
    listModels(provider: string): Promise<LlmModelInfo[]>;
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
  }
}

declare module '@deepseek-ai/dsh-session' {
  export type SessionId = string & { readonly __brand?: 'SessionId' };
}

declare module '@deepseek-ai/dsh-subagent' {
  import type { ContentBlock } from '@deepseek-ai/dsh-llm';
  import type { SessionId } from '@deepseek-ai/dsh-session';

  export interface SubagentCapabilities {
    readonly agentOptions: boolean;
    readonly agentPreset: boolean;
    readonly outputSchema: boolean;
    readonly depthLimit: boolean;
  }

  export type SubagentStopReason = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal';

  export interface SubagentResult {
    readonly output: readonly ContentBlock[];
    readonly structured?: unknown;
    readonly diagnostic?: string;
    readonly stopReason: SubagentStopReason;
  }

  export interface SubagentRun {
    readonly id: SessionId;
    readonly result: Promise<SubagentResult>;
    dispose(): Promise<void>;
  }

  export interface SubagentStartRequest {
    readonly cwd?: string;
    readonly label?: string;
    readonly prompt: ContentBlock[];
    readonly parent: unknown;
    readonly signal: AbortSignal;
  }

  export interface ResolvedSubagentStartRequest extends SubagentStartRequest {
    readonly cwd: string;
  }

  export interface SubagentProvider {
    readonly name: string;
    readonly capabilities: SubagentCapabilities;
    readonly inheritsParentContext: boolean;
    readonly continuable?: true;
    start?(request: ResolvedSubagentStartRequest): Promise<SubagentRun>;
  }

  export interface SubagentRuntime {
    registerProvider(provider: SubagentProvider): () => void;
    getProvider(name: string): SubagentProvider | undefined;
  }

  export const NO_START_CAPABILITIES: SubagentCapabilities;

  export function assertPositiveFinite(prefix: string, name: string, value: number): void;
  export function assertUsableCwd(prefix: string, label: string, cwd: string): string;

  export class AssistantOutputFold {
    pushText(chunk: string): void;
    collect(): readonly ContentBlock[] | undefined;
  }

  export interface RunResultSettlement {
    attempt: () => Promise<SubagentResult>;
    collectOutput: () => readonly ContentBlock[];
    collectDiagnostic?: () => string | undefined;
    cancelled: () => boolean;
    onError?: (error: Error, stopReason: SubagentStopReason) => void;
    signal: AbortSignal;
    onAbort: () => void;
  }

  export function settleRunResult(parts: RunResultSettlement): Promise<SubagentResult>;

  export interface SubprocessRunHandleParts {
    id: SessionId;
    result: Promise<SubagentResult>;
    signal: AbortSignal;
    onAbort: () => void;
    requestCancel: () => void;
    teardown: () => Promise<void>;
  }

  export function subprocessRunHandle(parts: SubprocessRunHandleParts): SubagentRun;
}

declare module '@deepseek-ai/dsh-tools' {
  import type { ContentBlock } from '@deepseek-ai/dsh-llm';

  export interface ToolRunContext {
    readonly signal: AbortSignal;
    readonly callId?: string;
    readonly agent?: {
      readonly session?: {
        readonly header?: {
          readonly cwd?: string;
        };
      };
    };
  }

  export interface ToolDefinition {
    readonly name: string;
    readonly description: string;
    readonly parameters: unknown;
    readonly output: unknown;
    execute(args: unknown, exec: ToolRunContext): Promise<unknown>;
  }

  export interface ToolsService {
    register(tool: ToolDefinition): () => void;
  }

  export class ToolContextUnavailableError extends Error {
    constructor(message: string);
  }

  export function defineTool<TArgs = Record<string, any>, TOut = unknown>(spec: {
    name: string;
    description: string;
    host?: 'local' | 'bound' | 'explicit' | 'independent';
    parameters: Record<string, unknown>;
    output: {
      schema: Record<string, unknown>;
      render(args: TArgs, value: TOut): ContentBlock[];
      presentationMeta?(args: TArgs, value: TOut): unknown;
    };
    isConcurrencySafe?(args: TArgs): boolean;
    presentCall?(args: TArgs): unknown;
    execute(args: TArgs, exec: ToolRunContext): Promise<TOut>;
  }): ToolDefinition;
}
