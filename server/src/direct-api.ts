import { exec } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  Agent,
  AgentSideConnection,
  AnyMessage,
  AuthenticateRequest,
  AuthenticateResponse,
  CancelNotification,
  CloseSessionRequest,
  CloseSessionResponse,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PROTOCOL_VERSION,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionConfigOption,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  ndJsonStream,
} from '@agentclientprotocol/sdk';
import { resolveDirectApiKey, validateAllowedCwd } from './config.js';
import { AcpTransport } from './transport.js';
import { DiagEvent, DirectApiProvider } from './types.js';

interface ChatMsg {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

interface DirectSession {
  id: string;
  cwd: string;
  model: string;
  toolsMode: 'chat-only' | 'coding-agent';
  title: string;
  updatedAt: string;
  messages: ChatMsg[];
  activeAbort: AbortController | null;
}

interface ToolDef {
  name: string;
  description: string;
  kind: 'read' | 'edit' | 'execute' | 'search';
  mutating: boolean;
  parameters: Record<string, unknown>;
}

const CODING_TOOLS: ToolDef[] = [
  {
    name: 'read_file',
    description: 'Read UTF-8 text from a file within the workspace.',
    kind: 'read',
    mutating: false,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative or absolute file path' },
        start_line: { type: 'integer', description: 'Optional 1-based start line' },
        end_line: { type: 'integer', description: 'Optional 1-based end line' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_dir',
    description: 'List files and subdirectories in a directory.',
    kind: 'search',
    mutating: false,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (defaults to workspace root)' },
      },
    },
  },
  {
    name: 'search_files',
    description: 'Search text across workspace files (up to 40 matches).',
    kind: 'search',
    mutating: false,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring or regex pattern' },
        path: { type: 'string', description: 'Optional subdirectory to search' },
      },
      required: ['query'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file in the workspace.',
    kind: 'edit',
    mutating: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to write' },
        content: { type: 'string', description: 'Full file content' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Replace an exact text block in an existing workspace file.',
    kind: 'edit',
    mutating: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to edit' },
        target: { type: 'string', description: 'Exact existing text to replace' },
        replacement: { type: 'string', description: 'Replacement text' },
      },
      required: ['path', 'target', 'replacement'],
    },
  },
  {
    name: 'run_shell',
    description: 'Run a shell command inside the workspace directory.',
    kind: 'execute',
    mutating: true,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
      },
      required: ['command'],
    },
  },
];

function resolveSafePath(sessionCwd: string, target: string, allowedCwds: string[]): string {
  const full = path.isAbsolute(target) ? path.resolve(target) : path.resolve(sessionCwd, target);
  // Ensure within sessionCwd or allowedCwds
  const allowed = [sessionCwd, ...allowedCwds];
  validateAllowedCwd(full, allowed);
  return full;
}

function searchInDir(root: string, query: string, maxHits = 40): string[] {
  const hits: string[] = [];
  let re: RegExp;
  try {
    re = new RegExp(query, 'i');
  } catch {
    re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }

  const skipDirs = new Set(['.git', 'node_modules', 'dist', 'build', '.venv', '__pycache__']);
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || hits.length >= maxHits) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (hits.length >= maxHits) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name)) walk(full, depth + 1);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          if (st.size > 512 * 1024) continue;
          const lines = fs.readFileSync(full, 'utf8').split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (re.test(lines[i])) {
              hits.push(`${path.relative(root, full)}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
              if (hits.length >= maxHits) break;
            }
          }
        } catch {
          // binary or unreadable
        }
      }
    }
  };

  walk(root, 0);
  return hits;
}

async function execShellTool(command: string, cwd: string, signal: AbortSignal): Promise<string> {
  return await new Promise<string>((resolve) => {
    const child = exec(command, { cwd, timeout: 60000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      const parts: string[] = [];
      if (stdout) parts.push(stdout);
      if (stderr) parts.push(`[stderr]\n${stderr}`);
      if (err && (err as NodeJS.ErrnoException).code) {
        parts.push(`[exit=${(err as NodeJS.ErrnoException).code}]`);
      }
      resolve(parts.join('\n').slice(0, 20000) || '(no output)');
    });
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.once('exit', () => signal.removeEventListener('abort', onAbort));
  });
}

function extractPromptText(prompt: PromptRequest['prompt']): string {
  const parts: string[] = [];
  for (const blk of prompt) {
    if (blk.type === 'text') {
      parts.push(blk.text);
    } else if (blk.type === 'resource_link') {
      parts.push(`[resource_link name=${blk.name} uri=${blk.uri}]`);
    } else if (blk.type === 'resource' && 'text' in blk.resource && typeof blk.resource.text === 'string') {
      parts.push(blk.resource.text);
    }
  }
  return parts.join('\n');
}

function buildConfigOptions(provider: DirectApiProvider, sess: DirectSession): SessionConfigOption[] {
  const modelList = Array.from(new Set([provider.defaultModel, ...provider.models].filter(Boolean)));
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: sess.model,
      options: modelList.map((m) => ({ value: m, name: m })),
    },
    {
      id: 'tools_mode',
      name: 'Tools Mode',
      category: 'mode',
      type: 'select',
      currentValue: sess.toolsMode,
      options: [
        { value: 'coding-agent', name: 'Coding Agent (读写/搜索/Shell)' },
        { value: 'chat-only', name: 'Chat Only (纯对话无工具)' },
      ],
    },
  ];
}

interface StreamTurnResult {
  assistantText: string;
  thoughtText: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}

export class DirectApiAgent implements Agent {
  private readonly sessions = new Map<string, DirectSession>();

  constructor(
    private readonly conn: AgentSideConnection,
    private readonly getProvider: () => DirectApiProvider,
    private readonly getAllowedCwds: () => string[],
    private readonly emitDiag?: (stream: 'stderr' | 'lifecycle', text: string) => void,
  ) {}

  async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
    const p = this.getProvider();
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: `acp-bridge-direct:${p.id}`,
        title: p.name,
        version: '0.1.0',
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: false,
          audio: false,
          embeddedContext: true,
        },
        sessionCapabilities: {
          list: {},
          resume: {},
          close: {},
        },
      },
      authMethods: [],
    };
  }

  async authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse> {
    return {};
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const p = this.getProvider();
    const cwd = validateAllowedCwd(params.cwd || p.defaultCwd || process.cwd(), this.getAllowedCwds());
    const id = 'sess_' + crypto.randomBytes(6).toString('hex');
    const sess: DirectSession = {
      id,
      cwd,
      model: p.defaultModel,
      toolsMode: p.toolsMode || 'coding-agent',
      title: '新对话',
      updatedAt: new Date().toISOString(),
      messages: [],
      activeAbort: null,
    };
    this.sessions.set(id, sess);
    return {
      sessionId: id,
      configOptions: buildConfigOptions(p, sess),
    };
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    const items = Array.from(this.sessions.values())
      .filter((s) => !params.cwd || s.cwd === params.cwd)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((s) => ({
        sessionId: s.id,
        cwd: s.cwd,
        title: s.title,
        updatedAt: s.updatedAt,
      }));
    return { sessions: items };
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (!sess) throw new Error(`Session not found: ${params.sessionId}`);
    for (const msg of sess.messages) {
      if (msg.role === 'user') {
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: msg.content } },
        });
      } else if (msg.role === 'assistant' && msg.content) {
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: msg.content } },
        });
      }
    }
    return { configOptions: buildConfigOptions(this.getProvider(), sess) };
  }

  async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (!sess) throw new Error(`Session not found: ${params.sessionId}`);
    return { configOptions: buildConfigOptions(this.getProvider(), sess) };
  }

  async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (sess) {
      sess.activeAbort?.abort();
      this.sessions.delete(params.sessionId);
    }
    return {};
  }

  async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (!sess) throw new Error(`Session not found: ${params.sessionId}`);
    const p = this.getProvider();
    if (params.configId === 'model' && typeof params.value === 'string') {
      sess.model = params.value;
    } else if (params.configId === 'tools_mode' && (params.value === 'chat-only' || params.value === 'coding-agent')) {
      sess.toolsMode = params.value;
    }
    const configOptions = buildConfigOptions(p, sess);
    await this.conn.sessionUpdate({
      sessionId: sess.id,
      update: { sessionUpdate: 'config_option_update', configOptions },
    });
    return { configOptions };
  }

  async cancel(params: CancelNotification): Promise<void> {
    const sess = this.sessions.get(params.sessionId);
    if (sess?.activeAbort) {
      sess.activeAbort.abort();
    }
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const sess = this.sessions.get(params.sessionId);
    if (!sess) throw new Error(`Session not found: ${params.sessionId}`);
    if (sess.activeAbort) throw new Error('该会话已有正在进行的请求，请等待完成或先取消');

    const userText = extractPromptText(params.prompt).trim();
    if (!userText) return { stopReason: 'end_turn' };

    if (sess.messages.length === 0) {
      sess.title = userText.slice(0, 42);
      await this.conn.sessionUpdate({
        sessionId: sess.id,
        update: { sessionUpdate: 'session_info_update', title: sess.title, updatedAt: new Date().toISOString() },
      });
    }

    sess.messages.push({ role: 'user', content: userText });
    sess.updatedAt = new Date().toISOString();

    const abort = new AbortController();
    sess.activeAbort = abort;

    try {
      const p = this.getProvider();
      const apiKey = resolveDirectApiKey(p);
      const maxSteps = sess.toolsMode === 'coding-agent' ? 12 : 1;

      for (let step = 0; step < maxSteps; step++) {
        if (abort.signal.aborted) return { stopReason: 'cancelled' };

        let turn: StreamTurnResult;
        if (p.apiFormat === 'anthropic') {
          turn = await this.runAnthropicStream(p, apiKey, sess, abort.signal);
        } else if (p.apiFormat === 'gemini') {
          turn = await this.runGeminiStream(p, apiKey, sess, abort.signal);
        } else {
          turn = await this.runOpenAiStream(p, apiKey, sess, abort.signal);
        }

        if (abort.signal.aborted) return { stopReason: 'cancelled' };

        if (turn.usage && (turn.usage.totalTokens || turn.usage.inputTokens)) {
          const used = turn.usage.totalTokens ?? ((turn.usage.inputTokens || 0) + (turn.usage.outputTokens || 0));
          await this.conn.sessionUpdate({
            sessionId: sess.id,
            update: { sessionUpdate: 'usage_update', used, size: 128000 },
          });
        }

        if (turn.toolCalls.length === 0 || sess.toolsMode !== 'coding-agent') {
          sess.messages.push({ role: 'assistant', content: turn.assistantText });
          sess.updatedAt = new Date().toISOString();
          return { stopReason: 'end_turn' };
        }

        // Persist assistant tool-call turn & execute tools sequentially
        sess.messages.push({
          role: 'assistant',
          content: turn.assistantText || '',
          tool_calls: turn.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          })),
        });

        for (const tc of turn.toolCalls) {
          if (abort.signal.aborted) return { stopReason: 'cancelled' };
          const output = await this.executeToolWithPermission(sess, tc, abort.signal);
          sess.messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: output,
          });
        }
      }

      return { stopReason: 'max_turn_requests' };
    } catch (err) {
      if (abort.signal.aborted) return { stopReason: 'cancelled' };
      const msg = err instanceof Error ? err.message : String(err);
      this.emitDiag?.('stderr', `[direct-api error] ${msg}`);
      throw err;
    } finally {
      sess.activeAbort = null;
      sess.updatedAt = new Date().toISOString();
    }
  }

  private async executeToolWithPermission(
    sess: DirectSession,
    tc: { id: string; name: string; arguments: string },
    signal: AbortSignal,
  ): Promise<string> {
    const def = CODING_TOOLS.find((t) => t.name === tc.name);
    let parsedArgs: Record<string, unknown> = {};
    try {
      parsedArgs = JSON.parse(tc.arguments || '{}');
    } catch {
      parsedArgs = { raw: tc.arguments };
    }

    const title = `${tc.name}(${Object.values(parsedArgs).map((v) => String(v).slice(0, 60)).join(', ')})`;
    await this.conn.sessionUpdate({
      sessionId: sess.id,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: tc.id,
        title,
        kind: def?.kind ?? 'other',
        status: def?.mutating ? 'pending' : 'in_progress',
        rawInput: parsedArgs,
      },
    });

    if (def?.mutating) {
      const perm = await this.conn.requestPermission({
        sessionId: sess.id,
        toolCall: {
          toolCallId: tc.id,
          title,
          kind: def.kind,
          status: 'pending',
          rawInput: parsedArgs,
        },
        options: [
          { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
          { optionId: 'reject_once', name: '拒绝本次', kind: 'reject_once' },
        ],
      });

      const approved =
        perm.outcome.outcome === 'selected' && perm.outcome.optionId.startsWith('allow');
      if (!approved) {
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: tc.id,
            status: 'failed',
            rawOutput: { error: 'User rejected permission' },
          },
        });
        return 'Error: User rejected permission for this tool call.';
      }
      await this.conn.sessionUpdate({
        sessionId: sess.id,
        update: { sessionUpdate: 'tool_call_update', toolCallId: tc.id, status: 'in_progress' },
      });
    }

    try {
      const result = await this.runLocalTool(sess, tc.name, parsedArgs, signal);
      await this.conn.sessionUpdate({
        sessionId: sess.id,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: tc.id,
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: result.slice(0, 4000) } }],
          rawOutput: { text: result.slice(0, 4000) },
        },
      });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.conn.sessionUpdate({
        sessionId: sess.id,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: tc.id,
          status: 'failed',
          rawOutput: { error: msg },
        },
      });
      return `Error: ${msg}`;
    }
  }

  private async runLocalTool(
    sess: DirectSession,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<string> {
    const allowedCwds = this.getAllowedCwds();
    if (name === 'read_file') {
      const target = resolveSafePath(sess.cwd, String(args.path || ''), allowedCwds);
      const raw = fs.readFileSync(target, 'utf8');
      const lines = raw.split('\n');
      const start = Math.max(1, Number(args.start_line || 1));
      const end = Math.min(lines.length, Number(args.end_line || start + 240));
      return lines
        .slice(start - 1, end)
        .map((l, idx) => `${start + idx}: ${l}`)
        .join('\n')
        .slice(0, 20000);
    }
    if (name === 'list_dir') {
      const target = resolveSafePath(sess.cwd, String(args.path || '.'), allowedCwds);
      const ents = fs.readdirSync(target, { withFileTypes: true });
      return ents
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .join('\n');
    }
    if (name === 'search_files') {
      const root = resolveSafePath(sess.cwd, String(args.path || '.'), allowedCwds);
      const hits = searchInDir(root, String(args.query || ''), 40);
      return hits.length ? hits.join('\n') : '(no matches)';
    }
    if (name === 'write_file') {
      const target = resolveSafePath(sess.cwd, String(args.path || ''), allowedCwds);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(args.content ?? ''), 'utf8');
      return `Wrote ${target} (${String(args.content ?? '').length} chars)`;
    }
    if (name === 'edit_file') {
      const target = resolveSafePath(sess.cwd, String(args.path || ''), allowedCwds);
      const oldTxt = fs.readFileSync(target, 'utf8');
      const needle = String(args.target ?? '');
      if (!needle || !oldTxt.includes(needle)) {
        throw new Error(`Target snippet not found in ${target}`);
      }
      const nextTxt = oldTxt.replace(needle, String(args.replacement ?? ''));
      fs.writeFileSync(target, nextTxt, 'utf8');
      return `Updated ${target}`;
    }
    if (name === 'run_shell') {
      return await execShellTool(String(args.command || ''), sess.cwd, signal);
    }
    throw new Error(`Unknown tool: ${name}`);
  }

  private async runOpenAiStream(
    p: DirectApiProvider,
    apiKey: string,
    sess: DirectSession,
    signal: AbortSignal,
  ): Promise<StreamTurnResult> {
    const base = p.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const messages: ChatMsg[] = [];
    if (p.systemPrompt?.trim()) {
      messages.push({
        role: 'system',
        content: `${p.systemPrompt.trim()}\nWorkspace directory: ${sess.cwd}`,
      });
    }
    messages.push(...sess.messages);

    const body: Record<string, unknown> = {
      model: sess.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (p.temperature !== undefined) body.temperature = p.temperature;
    if (p.maxTokens !== undefined) body.max_tokens = p.maxTokens;
    if (sess.toolsMode === 'coding-agent') {
      body.tools = CODING_TOOLS.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    const resp = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      throw new Error(`API HTTP ${resp.status}: ${errTxt.slice(0, 400)}`);
    }

    let assistantText = '';
    let thoughtText = '';
    let usage: StreamTurnResult['usage'];
    const tcMap = new Map<number, { id: string; name: string; arguments: string }>();

    const ct = resp.headers.get('content-type') || '';
    if (!ct.includes('text/event-stream') && !resp.body) {
      const j = (await resp.json()) as Record<string, any>;
      const msg = j.choices?.[0]?.message || {};
      if (msg.reasoning_content) {
        thoughtText = String(msg.reasoning_content);
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: thoughtText } },
        });
      }
      if (msg.content) {
        assistantText = String(msg.content);
        await this.conn.sessionUpdate({
          sessionId: sess.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: assistantText } },
        });
      }
      const calls = Array.isArray(msg.tool_calls)
        ? msg.tool_calls.map((c: any) => ({
            id: String(c.id || crypto.randomUUID()),
            name: String(c.function?.name || ''),
            arguments: String(c.function?.arguments || '{}'),
          }))
        : [];
      return { assistantText, thoughtText, toolCalls: calls };
    }

    const reader = resp.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let chunk: any;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }
        if (chunk.usage) {
          usage = {
            inputTokens: chunk.usage.prompt_tokens,
            outputTokens: chunk.usage.completion_tokens,
            totalTokens: chunk.usage.total_tokens,
          };
        }
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;

        const rText = delta.reasoning_content ?? delta.reasoning;
        if (typeof rText === 'string' && rText.length > 0) {
          thoughtText += rText;
          await this.conn.sessionUpdate({
            sessionId: sess.id,
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: rText } },
          });
        }
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          assistantText += delta.content;
          await this.conn.sessionUpdate({
            sessionId: sess.id,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: delta.content } },
          });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tcDelta of delta.tool_calls) {
            const idx = Number(tcDelta.index ?? 0);
            const cur = tcMap.get(idx) ?? {
              id: tcDelta.id || `tc_${Date.now()}_${idx}`,
              name: '',
              arguments: '',
            };
            if (tcDelta.id) cur.id = tcDelta.id;
            if (tcDelta.function?.name) cur.name += tcDelta.function.name;
            if (tcDelta.function?.arguments) cur.arguments += tcDelta.function.arguments;
            tcMap.set(idx, cur);
          }
        }
      }
    }

    return {
      assistantText,
      thoughtText,
      toolCalls: Array.from(tcMap.values()).filter((t) => t.name),
      usage,
    };
  }

  private async runAnthropicStream(
    p: DirectApiProvider,
    apiKey: string,
    sess: DirectSession,
    signal: AbortSignal,
  ): Promise<StreamTurnResult> {
    const base = p.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/v1/messages') ? base : `${base}/v1/messages`;

    const anthMsgs: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
    for (const m of sess.messages) {
      if (m.role === 'user') {
        anthMsgs.push({ role: 'user', content: m.content });
      } else if (m.role === 'assistant') {
        const blocks: unknown[] = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        if (m.tool_calls) {
          for (const tc of m.tool_calls) {
            let inp: unknown = {};
            try {
              inp = JSON.parse(tc.function.arguments || '{}');
            } catch {
              inp = {};
            }
            blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: inp });
          }
        }
        anthMsgs.push({ role: 'assistant', content: blocks.length ? blocks : '' });
      } else if (m.role === 'tool') {
        anthMsgs.push({
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content }],
        });
      }
    }

    const body: Record<string, unknown> = {
      model: sess.model,
      max_tokens: p.maxTokens ?? 8192,
      system: `${p.systemPrompt || ''}\nWorkspace directory: ${sess.cwd}`.trim(),
      messages: anthMsgs,
      stream: true,
    };
    if (sess.toolsMode === 'coding-agent') {
      body.tools = CODING_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      throw new Error(`Anthropic HTTP ${resp.status}: ${errTxt.slice(0, 400)}`);
    }

    let assistantText = '';
    let thoughtText = '';
    const tcMap = new Map<number, { id: string; name: string; arguments: string }>();
    let inputTokens = 0;
    let outputTokens = 0;

    const reader = resp.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        let ev: any;
        try {
          ev = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
        }
        if (ev.type === 'message_start' && ev.message?.usage) {
          inputTokens = ev.message.usage.input_tokens || 0;
        } else if (ev.type === 'message_delta' && ev.usage) {
          outputTokens = ev.usage.output_tokens || 0;
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          tcMap.set(Number(ev.index), {
            id: String(ev.content_block.id || crypto.randomUUID()),
            name: String(ev.content_block.name || ''),
            arguments: '',
          });
        } else if (ev.type === 'content_block_delta') {
          const d = ev.delta || {};
          if (d.type === 'thinking_delta' && d.thinking) {
            thoughtText += d.thinking;
            await this.conn.sessionUpdate({
              sessionId: sess.id,
              update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: d.thinking } },
            });
          } else if (d.type === 'text_delta' && d.text) {
            assistantText += d.text;
            await this.conn.sessionUpdate({
              sessionId: sess.id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: d.text } },
            });
          } else if (d.type === 'input_json_delta' && d.partial_json) {
            const cur = tcMap.get(Number(ev.index));
            if (cur) cur.arguments += d.partial_json;
          }
        }
      }
    }

    return {
      assistantText,
      thoughtText,
      toolCalls: Array.from(tcMap.values()).filter((t) => t.name),
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
    };
  }

  private async runGeminiStream(
    p: DirectApiProvider,
    apiKey: string,
    sess: DirectSession,
    signal: AbortSignal,
  ): Promise<StreamTurnResult> {
    const base = p.baseUrl.replace(/\/+$/, '');
    const modelPath = sess.model.startsWith('models/') ? sess.model : `models/${sess.model}`;
    const url = `${base}/v1beta/${modelPath}:streamGenerateContent?alt=sse${apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''}`;

    const contents: Array<{ role: string; parts: unknown[] }> = [];
    for (const m of sess.messages) {
      if (m.role === 'user') {
        contents.push({ role: 'user', parts: [{ text: m.content }] });
      } else if (m.role === 'assistant') {
        const parts: unknown[] = [];
        if (m.content) parts.push({ text: m.content });
        if (m.tool_calls) {
          for (const tc of m.tool_calls) {
            let argsObj: unknown = {};
            try {
              argsObj = JSON.parse(tc.function.arguments || '{}');
            } catch {
              argsObj = {};
            }
            parts.push({ functionCall: { name: tc.function.name, args: argsObj } });
          }
        }
        contents.push({ role: 'model', parts });
      } else if (m.role === 'tool') {
        contents.push({
          role: 'user',
          parts: [{ functionResponse: { name: m.tool_call_id || 'tool', response: { output: m.content } } }],
        });
      }
    }

    const body: Record<string, unknown> = {
      contents,
      systemInstruction: {
        parts: [{ text: `${p.systemPrompt || ''}\nWorkspace directory: ${sess.cwd}`.trim() }],
      },
    };
    if (sess.toolsMode === 'coding-agent') {
      body.tools = [
        {
          functionDeclarations: CODING_TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      throw new Error(`Gemini HTTP ${resp.status}: ${errTxt.slice(0, 400)}`);
    }

    let assistantText = '';
    let thoughtText = '';
    const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
    let usage: StreamTurnResult['usage'];

    const reader = resp.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        let ev: any;
        try {
          ev = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
        }
        if (ev.usageMetadata) {
          usage = {
            inputTokens: ev.usageMetadata.promptTokenCount,
            outputTokens: ev.usageMetadata.candidatesTokenCount,
            totalTokens: ev.usageMetadata.totalTokenCount,
          };
        }
        const parts = ev.candidates?.[0]?.content?.parts || [];
        for (const part of parts) {
          if (part.thought && typeof part.text === 'string') {
            thoughtText += part.text;
            await this.conn.sessionUpdate({
              sessionId: sess.id,
              update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: part.text } },
            });
          } else if (typeof part.text === 'string' && part.text.length > 0) {
            assistantText += part.text;
            await this.conn.sessionUpdate({
              sessionId: sess.id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text } },
            });
          } else if (part.functionCall) {
            toolCalls.push({
              id: `gem_${Date.now()}_${toolCalls.length}`,
              name: String(part.functionCall.name || ''),
              arguments: JSON.stringify(part.functionCall.args || {}),
            });
          }
        }
      }
    }

    return { assistantText, thoughtText, toolCalls, usage };
  }
}

export class DirectApiAcpTransport implements AcpTransport {
  readonly kind = 'direct-api' as const;
  readonly pid = null;
  private _running = false;
  private _startedAt: string | null = null;
  private _lastError: string | null = null;
  private inboundWriter: WritableStreamDefaultWriter<AnyMessage> | null = null;
  private outboundAbort: AbortController | null = null;
  private msgListeners = new Set<(msg: unknown) => void>();
  private diagListeners = new Set<(ev: DiagEvent) => void>();

  constructor(
    private readonly getProvider: () => DirectApiProvider,
    private readonly getAllowedCwds: () => string[],
  ) {}

  get running(): boolean {
    return this._running;
  }

  get startedAt(): string | null {
    return this._startedAt;
  }

  get lastError(): string | null {
    return this._lastError;
  }

  private emitDiag(stream: 'stderr' | 'lifecycle', text: string): void {
    const ev: DiagEvent = { stream, text, ts: Date.now() };
    for (const cb of this.diagListeners) cb(ev);
  }

  async start(): Promise<void> {
    if (this._running) return;
    this._lastError = null;
    const inbound = new TransformStream<AnyMessage, AnyMessage>();
    const outbound = new TransformStream<AnyMessage, AnyMessage>();
    this.inboundWriter = inbound.writable.getWriter();
    this.outboundAbort = new AbortController();

    new AgentSideConnection(
      (conn) =>
        new DirectApiAgent(conn, this.getProvider, this.getAllowedCwds, (s, t) =>
          this.emitDiag(s, t),
        ),
      { readable: inbound.readable, writable: outbound.writable },
    );

    this._running = true;
    this._startedAt = new Date().toISOString();
    const p = this.getProvider();
    this.emitDiag('lifecycle', `Started built-in Direct-API ACP Server (${p.apiFormat} @ ${p.baseUrl})`);

    const reader = outbound.readable.getReader();
    const pump = async () => {
      try {
        while (this._running) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const cb of this.msgListeners) cb(value);
        }
      } catch (err) {
        if (this._running) {
          this._lastError = err instanceof Error ? err.message : String(err);
          this.emitDiag('stderr', `Outbound stream error: ${this._lastError}`);
        }
      }
    };
    void pump();
  }

  async stop(): Promise<void> {
    if (!this._running) return;
    this._running = false;
    this.outboundAbort?.abort();
    try {
      await this.inboundWriter?.close();
    } catch {
      // ignore
    }
    this.inboundWriter = null;
    this.emitDiag('lifecycle', 'Stopped built-in Direct-API ACP Server');
  }

  async send(msg: unknown): Promise<void> {
    if (!this._running || !this.inboundWriter) {
      throw new Error('内置 Direct-API ACP Server 未运行');
    }
    await this.inboundWriter.write(msg as AnyMessage);
  }

  onMessage(cb: (msg: unknown) => void): () => void {
    this.msgListeners.add(cb);
    return () => this.msgListeners.delete(cb);
  }

  onDiag(cb: (ev: DiagEvent) => void): () => void {
    this.diagListeners.add(cb);
    return () => this.diagListeners.delete(cb);
  }
}

/**
 * Expose the exact same built-in Direct-API ACP Server directly over process stdin/stdout
 * so Zed / JetBrains / any ACP client can connect with `--acp-server --provider <id>`.
 */
export async function runDirectApiStdioServer(
  provider: DirectApiProvider,
  allowedCwds: string[],
): Promise<void> {
  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );
  const conn = new AgentSideConnection(
    (c) =>
      new DirectApiAgent(
        c,
        () => provider,
        () => allowedCwds,
        (_s, text) => process.stderr.write(`${text}\n`),
      ),
    stream,
  );
  await conn.closed;
}
