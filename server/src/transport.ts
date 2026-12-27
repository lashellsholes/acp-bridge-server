import { ChildProcess, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { getAugmentedPath } from './config.js';
import { AcpEventEnvelope, DiagEvent, StdioProvider } from './types.js';

export interface AcpTransport {
  readonly kind: 'stdio' | 'direct-api';
  readonly running: boolean;
  readonly pid?: number | null;
  readonly startedAt: string | null;
  readonly lastError: string | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  send(msg: unknown): Promise<void>;
  onMessage(cb: (msg: unknown) => void): () => void;
  onDiag(cb: (ev: DiagEvent) => void): () => void;
}

export class EventHub {
  private seq = 0;
  private readonly ring: AcpEventEnvelope[] = [];
  private readonly maxRing: number;
  private readonly subscribers = new Set<(env: AcpEventEnvelope) => void>();

  constructor(maxRing = 800) {
    this.maxRing = maxRing;
  }

  get lastSeq(): number {
    return this.seq;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  publish(event: 'acp' | 'diag', data: unknown): AcpEventEnvelope {
    const env: AcpEventEnvelope = {
      seq: ++this.seq,
      event,
      data,
    };
    this.ring.push(env);
    if (this.ring.length > this.maxRing) {
      this.ring.splice(0, this.ring.length - this.maxRing);
    }
    for (const sub of this.subscribers) {
      try {
        sub(env);
      } catch {
        // ignore broken subscriber
      }
    }
    return env;
  }

  replaySince(lastEventId: number): AcpEventEnvelope[] {
    if (!Number.isFinite(lastEventId) || lastEventId <= 0) return [];
    return this.ring.filter((e) => e.seq > lastEventId);
  }

  subscribe(cb: (env: AcpEventEnvelope) => void): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }
}

export class StdioAcpTransport implements AcpTransport {
  readonly kind = 'stdio' as const;
  private child: ChildProcess | null = null;
  private msgListeners = new Set<(msg: unknown) => void>();
  private diagListeners = new Set<(ev: DiagEvent) => void>();
  private _startedAt: string | null = null;
  private _lastError: string | null = null;

  constructor(private readonly provider: StdioProvider) {}

  get running(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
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
    if (this.running) return;
    this._lastError = null;
    const rawCmd = this.provider.command.trim();
    const cmd = rawCmd.startsWith('~') ? path.join(os.homedir(), rawCmd.slice(1)) : rawCmd;
    const cwdRaw = this.provider.defaultCwd?.trim() || os.homedir();
    const cwd = cwdRaw.startsWith('~') ? path.join(os.homedir(), cwdRaw.slice(1)) : cwdRaw;

    this.emitDiag('lifecycle', `Spawning: ${cmd} ${this.provider.args.join(' ')} (cwd=${cwd})`);

    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: getAugmentedPath(),
      ...this.provider.env,
    };
    const proc = spawn(cmd, this.provider.args, {
      cwd,
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = proc;
    this._startedAt = new Date().toISOString();

    if (proc.stdout) {
      const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed);
          for (const cb of this.msgListeners) cb(parsed);
        } catch {
          // Non-JSON line on stdout: route to diagnostics instead of crashing protocol stream
          this.emitDiag('stderr', `[stdout-non-json] ${trimmed}`);
        }
      });
    }

    if (proc.stderr) {
      const rlErr = readline.createInterface({ input: proc.stderr, crlfDelay: Infinity });
      rlErr.on('line', (line) => {
        if (line.trim()) this.emitDiag('stderr', line);
      });
    }

    proc.on('error', (err) => {
      this._lastError = err.message;
      this.emitDiag('lifecycle', `Process error: ${err.message}`);
    });

    proc.on('exit', (code, signal) => {
      this.emitDiag('lifecycle', `Process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
      if (this.child === proc) {
        this.child = null;
      }
    });

    // Brief startup check so immediate ENOENT errors surface right away
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, 80);
      const onErr = (err: Error) => {
        cleanup();
        reject(new Error(`无法启动 ${cmd}: ${err.message}`));
      };
      const onExit = (code: number | null) => {
        cleanup();
        reject(new Error(`进程启动后立即退出 (exit=${code ?? 'null'})`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        proc.off('error', onErr);
        proc.off('exit', onExit);
      };
      proc.once('error', onErr);
      proc.once('exit', onExit);
    });
  }

  async stop(): Promise<void> {
    const proc = this.child;
    if (!proc) return;
    this.child = null;
    this.emitDiag('lifecycle', `Stopping process pid=${proc.pid ?? '?'}`);
    try {
      proc.stdin?.end();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 2500);
      proc.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  async send(msg: unknown): Promise<void> {
    if (!this.running || !this.child?.stdin || this.child.stdin.destroyed) {
      throw new Error('ACP 子进程未运行或 stdin 不可写');
    }
    const line = JSON.stringify(msg) + '\n';
    await new Promise<void>((resolve, reject) => {
      this.child!.stdin!.write(line, 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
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
