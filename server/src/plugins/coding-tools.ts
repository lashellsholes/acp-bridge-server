import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import {
  resolveBinary,
  resolveRealPathWithMissingSuffix,
  resolveToolTargetPath,
  sanitizeChildEnv,
  validateAllowedCwd,
} from '../config.js';
import type { BridgePluginMeta, PluginConfigField } from '../cordis/types.js';
import {
  buildRipgrepSensitiveGlobs,
  isPotentiallyUnsafeRegex,
  isSensitiveSearchPathAsync,
  isSensitiveSearchPathSync,
} from '../security-policy.js';
import { isProcessGroupAlive } from '../transport.js';

export const id = 'builtin:coding-tools';
export const name = 'builtin:coding-tools';
export const displayName = '内置编程工具集';
export const description =
  '为内置直连服务端提供工作区文件读写、目录列表、全文搜索与 Shell 执行工具（全部通过 Cordis 工具接缝注册，可随时停用或替换）';
export const version = '1.0.0';
export const category: BridgePluginMeta['category'] = 'tools';
export const defaultEnabled = true;
export const inject = ['tools'] as const;

export const Config = z.object({
  maxReadChars: z.number().int().min(1000).max(200_000).default(20_000),
  maxSearchHits: z.number().int().min(5).max(200).default(40),
  shellTimeoutMs: z.number().int().min(2000).max(600_000).default(60_000),
  enableShell: z.boolean().default(true),
  enableWriteTools: z.boolean().default(true),
});

export type CodingToolsConfig = z.infer<typeof Config>;

export const configFields: PluginConfigField[] = [
  {
    key: 'enableShell',
    label: '启用终端命令工具 (run_shell)',
    description: '关闭后直连代理将无法执行 Shell 命令（仍可读写和搜索文件）',
    type: 'boolean',
    defaultValue: true,
  },
  {
    key: 'enableWriteTools',
    label: '启用文件写入与编辑工具 (write_file / edit_file)',
    description: '关闭后直连代理仅保留只读与搜索工具',
    type: 'boolean',
    defaultValue: true,
  },
  {
    key: 'maxReadChars',
    label: '单次读取文件最大字符数',
    type: 'number',
    defaultValue: 20_000,
  },
  {
    key: 'maxSearchHits',
    label: '文件搜索最大命中条数',
    type: 'number',
    defaultValue: 40,
  },
  {
    key: 'shellTimeoutMs',
    label: 'Shell 命令超时时间（毫秒）',
    type: 'number',
    defaultValue: 60_000,
  },
];

function resolveSafePath(sessionCwd: string, target: string, allowedCwds: string[]): string {
  const resolved = resolveToolTargetPath(sessionCwd, target);
  return validateAllowedCwd(resolved, allowedCwds);
}

const MAX_READ_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SEARCH_FILES = 5000;
const RG_TIMEOUT_MS = 5000;

async function readBoundedRegularTextFile(target: string, signal: AbortSignal): Promise<string> {
  const st = await fs.promises.stat(target);
  if (!st.isFile()) {
    throw new Error(`目标路径不是普通文件，拒绝访问: ${target}`);
  }
  if (st.size > MAX_READ_FILE_BYTES) {
    throw new Error(
      `文件体积过大 (${st.size} 字节 > ${Math.round(MAX_READ_FILE_BYTES / (1024 * 1024))}MB 上限)，请使用 search_files 或 run_shell 分段查看`,
    );
  }
  return await fs.promises.readFile(target, { encoding: 'utf8', signal });
}

type RipgrepRunStatus = 'ok' | 'syntax_or_io_error' | 'spawn_error';

async function runRipgrepOnce(
  rgBin: string,
  realRoot: string,
  query: string,
  maxHits: number,
  signal: AbortSignal,
  fixedStrings: boolean,
): Promise<{ status: RipgrepRunStatus; hits: string[] }> {
  if (signal.aborted) return { status: 'ok', hits: [] };
  return await new Promise<{ status: RipgrepRunStatus; hits: string[] }>((resolve) => {
    const args = [
      '--no-config',
      '--no-heading',
      '--with-filename',
      '--null',
      '-n',
      '-i',
      '--color',
      'never',
      '--max-filesize',
      '512K',
      '--max-count',
      String(maxHits),
      ...(fixedStrings ? ['--fixed-strings'] : []),
      ...buildRipgrepSensitiveGlobs(realRoot),
      '--',
      query,
      realRoot,
    ];

    const child = spawn(rgBin, args, {
      cwd: realRoot,
      env: sanitizeChildEnv(process.env),
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    const hits: string[] = [];
    let settled = false;
    let reachedCap = false;
    const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;

    const finish = (status: RipgrepRunStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve({ status, hits });
    };

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };

    const timer = setTimeout(() => {
      killChild();
      finish('ok');
    }, RG_TIMEOUT_MS);

    const onAbort = () => {
      killChild();
      finish('ok');
    };
    signal.addEventListener('abort', onAbort, { once: true });

    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (!line || hits.length >= maxHits) return;
        const nulIdx = line.indexOf('\0');
        if (nulIdx === -1) return;
        const filePart = line.slice(0, nulIdx);
        const rest = line.slice(nulIdx + 1);
        const colonIdx = rest.indexOf(':');
        if (colonIdx === -1) return;
        const lineNo = rest.slice(0, colonIdx);
        const textPart = rest.slice(colonIdx + 1);
        if (!/^\d+$/.test(lineNo)) return;
        const matchedFull = path.isAbsolute(filePart)
          ? filePart
          : path.resolve(realRoot, filePart);
        if (isSensitiveSearchPathSync(matchedFull)) {
          return;
        }
        const relFile = filePart.startsWith(rootPrefix)
          ? filePart.slice(rootPrefix.length)
          : filePart === realRoot
            ? path.basename(filePart)
            : filePart;
        hits.push(`${relFile}:${lineNo}: ${textPart.trim().slice(0, 180)}`);
        if (hits.length >= maxHits) {
          reachedCap = true;
          rl.close();
          killChild();
        }
      });
    }

    child.once('error', () => finish('spawn_error'));
    child.once('close', (code) => {
      // rg returns 0 (matches), 1 (no matches), 2 (syntax/IO error)
      if (reachedCap || code === 0 || code === 1 || signal.aborted) {
        finish('ok');
      } else if (code === 2) {
        finish('syntax_or_io_error');
      } else {
        finish('spawn_error');
      }
    });
  });
}

async function searchWithRipgrep(
  rgBin: string,
  root: string,
  query: string,
  maxHits: number,
  signal: AbortSignal,
): Promise<{ ok: boolean; hits: string[] }> {
  if (signal.aborted) return { ok: true, hits: [] };
  const realRoot = resolveRealPathWithMissingSuffix(root);
  const first = await runRipgrepOnce(rgBin, realRoot, query, maxHits, signal, false);
  if (first.status === 'ok') {
    return { ok: true, hits: first.hits };
  }
  if (first.status === 'syntax_or_io_error') {
    if (first.hits.length > 0) {
      return { ok: true, hits: first.hits };
    }
    // Never fall back to main-thread JS RegExp when rg exits 2 (e.g. unsupported lookaround):
    // retry ONCE with rg --fixed-strings literal search.
    const retry = await runRipgrepOnce(rgBin, realRoot, query, maxHits, signal, true);
    if (retry.status === 'spawn_error') {
      return { ok: false, hits: [] };
    }
    return { ok: true, hits: retry.hits };
  }
  return { ok: false, hits: [] };
}

async function searchInDirFallback(
  root: string,
  query: string,
  maxHits: number,
  signal: AbortSignal,
): Promise<string[]> {
  const hits: string[] = [];
  const lowerQuery = query.toLowerCase();
  let re: RegExp | null = null;
  if (!isPotentiallyUnsafeRegex(query)) {
    try {
      re = new RegExp(query, 'i');
    } catch {
      re = null;
    }
  }
  const matchesLine = (line: string): boolean =>
    re && line.length <= 2048 ? re.test(line) : line.toLowerCase().includes(lowerQuery);

  const ignoreDirs = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    '.next',
    '__pycache__',
    '.ssh',
  ]);
  let scannedFiles = 0;
  const deadlineAt = Date.now() + RG_TIMEOUT_MS;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (
      depth > 8 ||
      hits.length >= maxHits ||
      scannedFiles >= MAX_SEARCH_FILES ||
      signal.aborted ||
      Date.now() >= deadlineAt
    ) {
      return;
    }
    if (await isSensitiveSearchPathAsync(dir)) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (hits.length >= maxHits || scannedFiles >= MAX_SEARCH_FILES || signal.aborted) break;
      if (ent.isDirectory()) {
        if (!ignoreDirs.has(ent.name)) {
          await walk(path.join(dir, ent.name), depth + 1);
        }
      } else if (ent.isFile()) {
        const full = path.join(dir, ent.name);
        if (await isSensitiveSearchPathAsync(full)) continue;
        scannedFiles++;
        try {
          const st = await fs.promises.stat(full);
          if (!st.isFile() || st.size > 512 * 1024) continue;
          const txt = await fs.promises.readFile(full, 'utf8');
          if (signal.aborted) break;
          const lines = txt.split('\n');
          for (let i = 0; i < lines.length && hits.length < maxHits; i++) {
            if (matchesLine(lines[i])) {
              hits.push(`${path.relative(root, full)}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
            }
          }
        } catch {
          // ignore unreadable/binary files
        }
      }
    }
  };
  await walk(root, 0);
  return hits;
}

async function searchInDir(
  root: string,
  query: string,
  maxHits: number,
  signal: AbortSignal,
): Promise<string[]> {
  if (!query || signal.aborted) return [];
  const rgBin = resolveBinary('rg');
  if (rgBin) {
    const rgRes = await searchWithRipgrep(rgBin, root, query, maxHits, signal);
    if (rgRes.ok) return rgRes.hits;
  }
  return await searchInDirFallback(root, query, maxHits, signal);
}

async function execShellTool(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) return '(cancelled)';
  const maxBytes = 2 * 1024 * 1024;
  const shellBin = resolveBinary('bash') || resolveBinary('sh') || '/bin/sh';
  return await new Promise<string>((resolve) => {
    const child = spawn(shellBin, ['-c', command], {
      cwd,
      env: sanitizeChildEnv(process.env),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let totalBytes = 0;
    let truncated = false;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let finished = false;
    let terminated = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    const killGroup = (sig: NodeJS.Signals) => {
      if (process.platform !== 'win32' && child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch (err: any) {
          if (err?.code === 'ESRCH') {
            return;
          }
          // fallback to direct child kill
        }
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const terminateTree = () => {
      terminated = true;
      killGroup('SIGTERM');
      if (!killEscalationTimer) {
        killEscalationTimer = setTimeout(() => {
          killEscalationTimer = null;
          if (!child.pid || process.platform === 'win32' || isProcessGroupAlive(child.pid)) {
            killGroup('SIGKILL');
          }
        }, 1500);
        killEscalationTimer.unref?.();
      }
    };

    const clearEscalation = (force = false) => {
      if (!killEscalationTimer) return;
      if (!force && terminated && child.pid && isProcessGroupAlive(child.pid)) {
        return;
      }
      clearTimeout(killEscalationTimer);
      killEscalationTimer = null;
    };

    const finish = (exitCode: number | null, extraNote?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeoutTimer);
      signal.removeEventListener('abort', onAbort);
      if (!stdoutTruncated) stdout += stdoutDecoder.end();
      if (!stderrTruncated) stderr += stderrDecoder.end();
      const parts: string[] = [];
      if (stdout) parts.push(stdout);
      if (stderr) parts.push(`[stderr]\n${stderr}`);
      if (truncated) parts.push('[output truncated at 2MB]');
      if (extraNote) parts.push(extraNote);
      if (exitCode !== null && exitCode !== 0) {
        parts.push(`[exit code: ${exitCode}]`);
      }
      resolve(parts.join('\n').trim() || '(no output)');
    };

    const appendChunk = (target: 'stdout' | 'stderr', chunk: Buffer) => {
      if (totalBytes >= maxBytes) {
        truncated = true;
        if (target === 'stdout') stdoutTruncated = true;
        else stderrTruncated = true;
        return;
      }
      const remain = maxBytes - totalBytes;
      let slice: Buffer;
      if (chunk.length > remain) {
        truncated = true;
        if (target === 'stdout') stdoutTruncated = true;
        else stderrTruncated = true;
        let end = remain;
        while (end > 0 && (chunk[end] & 0xc0) === 0x80) {
          end--;
        }
        slice = chunk.subarray(0, end);
        totalBytes = maxBytes;
      } else {
        slice = chunk;
        totalBytes += slice.length;
      }
      if (slice.length === 0) return;
      if (target === 'stdout') stdout += stdoutDecoder.write(slice);
      else stderr += stderrDecoder.write(slice);
    };

    child.stdout?.on('data', (c: Buffer) => appendChunk('stdout', c));
    child.stderr?.on('data', (c: Buffer) => appendChunk('stderr', c));

    const timeoutTimer = setTimeout(() => {
      terminateTree();
      finish(null, `[timed out after ${timeoutMs}ms]`);
    }, timeoutMs);

    const onAbort = () => {
      terminateTree();
      finish(null, '[cancelled]');
    };
    signal.addEventListener('abort', onAbort, { once: true });

    child.once('error', (err) => {
      clearEscalation(true);
      finish(null, `[spawn error: ${err.message}]`);
    });
    child.once('exit', () => {
      clearEscalation();
    });
    child.once('close', (code) => {
      clearEscalation();
      finish(code);
    });
  });
}

export function apply(ctx: Context, rawConfig?: Partial<CodingToolsConfig>) {
  const cfg = Config.parse(rawConfig ?? {});

  ctx.tools.register(
    {
      sourcePlugin: id,
      definition: {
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
      async execute(execCtx) {
        const resolved = resolveToolTargetPath(execCtx.cwd, String(execCtx.args.path || ''));
        const target = ctx.get('context')?.isSessionSpillFile(execCtx.sessionId, resolved)
          ? resolved
          : validateAllowedCwd(resolved, execCtx.allowedCwds);
        const raw = await readBoundedRegularTextFile(target, execCtx.signal);
        const lines = raw.split('\n');
        const start = Math.max(1, Number(execCtx.args.start_line || 1));
        // Default to 200 lines (strictly below tool-output-pruner's default 220-line spill threshold)
        const end = Math.min(lines.length, Number(execCtx.args.end_line || start + 199));
        return lines
          .slice(start - 1, end)
          .map((l, idx) => `${start + idx}: ${l}`)
          .join('\n')
          .slice(0, cfg.maxReadChars);
      },
    },
    ctx,
  );

  ctx.tools.register(
    {
      sourcePlugin: id,
      definition: {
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
      async execute(execCtx) {
        const target = resolveSafePath(execCtx.cwd, String(execCtx.args.path || '.'), execCtx.allowedCwds);
        const ents = await fs.promises.readdir(target, { withFileTypes: true });
        return ents
          .slice(0, 200)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .join('\n');
      },
    },
    ctx,
  );

  ctx.tools.register(
    {
      sourcePlugin: id,
      definition: {
        name: 'search_files',
        description: `Search text across workspace files (up to ${cfg.maxSearchHits} matches).`,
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
      async execute(execCtx) {
        const root = resolveSafePath(execCtx.cwd, String(execCtx.args.path || '.'), execCtx.allowedCwds);
        const hits = await searchInDir(
          root,
          String(execCtx.args.query || ''),
          cfg.maxSearchHits,
          execCtx.signal,
        );
        return hits.length ? hits.join('\n') : '(no matches)';
      },
    },
    ctx,
  );

  if (cfg.enableWriteTools) {
    ctx.tools.register(
      {
        sourcePlugin: id,
        definition: {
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
        async execute(execCtx) {
          const target = resolveSafePath(execCtx.cwd, String(execCtx.args.path || ''), execCtx.allowedCwds);
          const content = String(execCtx.args.content ?? '');
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          await fs.promises.writeFile(target, content, 'utf8');
          return `Wrote ${target} (${content.length} chars)`;
        },
      },
      ctx,
    );

    ctx.tools.register(
      {
        sourcePlugin: id,
        definition: {
          name: 'edit_file',
          description: 'Replace an exact text snippet inside an existing workspace file.',
          kind: 'edit',
          mutating: true,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'File path to edit' },
              target: { type: 'string', description: 'Exact existing snippet to replace' },
              replacement: { type: 'string', description: 'Replacement text' },
            },
            required: ['path', 'target', 'replacement'],
          },
        },
        async execute(execCtx) {
          const target = resolveSafePath(execCtx.cwd, String(execCtx.args.path || ''), execCtx.allowedCwds);
          const oldTxt = await readBoundedRegularTextFile(target, execCtx.signal);
          const needle = String(execCtx.args.target ?? '');
          if (!needle || !oldTxt.includes(needle)) {
            throw new Error(`Target snippet not found in ${target}`);
          }
          const replacement = String(execCtx.args.replacement ?? '');
          const nextTxt = oldTxt.replace(needle, () => replacement);
          await fs.promises.writeFile(target, nextTxt, { encoding: 'utf8', signal: execCtx.signal });
          return `Updated ${target}`;
        },
      },
      ctx,
    );
  }

  if (cfg.enableShell) {
    ctx.tools.register(
      {
        sourcePlugin: id,
        definition: {
          name: 'run_shell',
          description: 'Run a bash command in the session workspace directory.',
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
        async execute(execCtx) {
          const safeCwd = validateAllowedCwd(execCtx.cwd, execCtx.allowedCwds);
          return await execShellTool(
            String(execCtx.args.command || ''),
            safeCwd,
            cfg.shellTimeoutMs,
            execCtx.signal,
          );
        },
      },
      ctx,
    );
  }
}
