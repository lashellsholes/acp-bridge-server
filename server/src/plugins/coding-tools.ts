import { exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import { validateAllowedCwd } from '../config.js';
import type { BridgePluginMeta, PluginConfigField } from '../cordis/types.js';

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
  const candidate = path.isAbsolute(target) ? target : path.resolve(sessionCwd, target);
  return validateAllowedCwd(candidate, allowedCwds);
}

function searchInDir(root: string, query: string, maxHits: number): string[] {
  const hits: string[] = [];
  let re: RegExp;
  try {
    re = new RegExp(query, 'i');
  } catch {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(escaped, 'i');
  }

  const ignoreDirs = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__']);
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || hits.length >= maxHits) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (hits.length >= maxHits) break;
      if (ent.isDirectory()) {
        if (!ignoreDirs.has(ent.name)) walk(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        const full = path.join(dir, ent.name);
        try {
          const st = fs.statSync(full);
          if (st.size > 512 * 1024) continue;
          const txt = fs.readFileSync(full, 'utf8');
          const lines = txt.split('\n');
          for (let i = 0; i < lines.length && hits.length < maxHits; i++) {
            if (re.test(lines[i])) {
              hits.push(`${path.relative(root, full)}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
            }
          }
        } catch {
          // ignore unreadable/binary files
        }
      }
    }
  };
  walk(root, 0);
  return hits;
}

async function execShellTool(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  return await new Promise<string>((resolve) => {
    const child = exec(
      command,
      { cwd, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, shell: '/bin/bash' },
      (error, stdout, stderr) => {
        const parts: string[] = [];
        if (stdout) parts.push(stdout);
        if (stderr) parts.push(`[stderr]\n${stderr}`);
        if (error && (error as any).code !== undefined) {
          parts.push(`[exit code: ${(error as any).code}]`);
        }
        resolve(parts.join('\n').trim() || '(no output)');
      },
    );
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
        const target = resolveSafePath(execCtx.cwd, String(execCtx.args.path || ''), execCtx.allowedCwds);
        const raw = fs.readFileSync(target, 'utf8');
        const lines = raw.split('\n');
        const start = Math.max(1, Number(execCtx.args.start_line || 1));
        const end = Math.min(lines.length, Number(execCtx.args.end_line || start + 240));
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
        const ents = fs.readdirSync(target, { withFileTypes: true });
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
        const hits = searchInDir(root, String(execCtx.args.query || ''), cfg.maxSearchHits);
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
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content, 'utf8');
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
          const oldTxt = fs.readFileSync(target, 'utf8');
          const needle = String(execCtx.args.target ?? '');
          if (!needle || !oldTxt.includes(needle)) {
            throw new Error(`Target snippet not found in ${target}`);
          }
          const nextTxt = oldTxt.replace(needle, String(execCtx.args.replacement ?? ''));
          fs.writeFileSync(target, nextTxt, 'utf8');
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
          return await execShellTool(
            String(execCtx.args.command || ''),
            execCtx.cwd,
            cfg.shellTimeoutMs,
            execCtx.signal,
          );
        },
      },
      ctx,
    );
  }
}
