import { ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  resolveRealPathWithMissingSuffix,
  sanitizeChildEnv,
  validateAllowedCwd,
} from './config.js';
import { AcpEventEnvelope, DiagEvent, StdioProvider } from './types.js';

/**
 * Check whether any process still belongs to POSIX process group `-pid`.
 * Returns false on Windows or when `process.kill(-pid, 0)` reports `ESRCH`.
 */
export function isProcessGroupAlive(pid: number | undefined | null): boolean {
  if (process.platform === 'win32' || !pid || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err: any) {
    return err?.code !== 'ESRCH';
  }
}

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
  onExit?(cb: (code: number | null, signal: NodeJS.Signals | null) => void): () => void;
}

export class EventHub {
  readonly instanceId: string = randomUUID();
  private seq = 0;
  private readonly ring: AcpEventEnvelope[] = [];
  private readonly maxRing: number;
  private readonly subscribers = new Set<(env: AcpEventEnvelope) => void>();
  private readonly closeListeners = new Set<() => void>();

  constructor(maxRing = 800) {
    this.maxRing = maxRing;
  }

  get lastSeq(): number {
    return this.seq;
  }

  get currentSeq(): number {
    return this.seq;
  }

  getLastSeq(): number {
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

  onClose(cb: () => void): () => void {
    this.closeListeners.add(cb);
    return () => {
      this.closeListeners.delete(cb);
    };
  }

  close(): void {
    this.subscribers.clear();
    const listeners = Array.from(this.closeListeners);
    this.closeListeners.clear();
    for (const cb of listeners) {
      try {
        cb();
      } catch {
        // ignore close listener error
      }
    }
  }
}

export class StdioAcpTransport implements AcpTransport {
  readonly kind = 'stdio' as const;
  private child: ChildProcess | null = null;
  private startingChild: ChildProcess | null = null;
  private startingPromise: Promise<void> | null = null;
  private stoppingPromise: Promise<void> | null = null;
  private _ready = false;
  private _stopping = false;
  private msgListeners = new Set<(msg: unknown) => void>();
  private diagListeners = new Set<(ev: DiagEvent) => void>();
  private exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  private _startedAt: string | null = null;
  private _lastError: string | null = null;

  constructor(
    private readonly provider: StdioProvider,
    private readonly getAllowedCwds?: () => string[],
  ) {}

  get running(): boolean {
    return Boolean(
      this._ready &&
        this.child &&
        !this.child.killed &&
        this.child.exitCode === null &&
        this.child.signalCode === null,
    );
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

  private killProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
    if (process.platform !== 'win32' && proc.pid) {
      try {
        process.kill(-proc.pid, signal);
        return;
      } catch (err: any) {
        if (err?.code === 'ESRCH') {
          // Fall through to direct child kill in case process group is already gone
        }
      }
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill(signal);
      } catch {
        // ignore
      }
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    if (this.startingPromise) return this.startingPromise;
    while (this.stoppingPromise) {
      await this.stoppingPromise;
    }
    if (this.running) return;
    if (this.startingPromise) return this.startingPromise;
    this._stopping = false;
    const p = this.startInternal().finally(() => {
      if (this.startingPromise === p) {
        this.startingPromise = null;
      }
    });
    this.startingPromise = p;
    return p;
  }

  private async startInternal(): Promise<void> {
    this._lastError = null;
    const rawCmd = this.provider.command.trim();
    const cmd = rawCmd.startsWith('~') ? path.join(os.homedir(), rawCmd.slice(1)) : rawCmd;
    const allowed = this.getAllowedCwds?.();
    const cwdRaw =
      this.provider.defaultCwd?.trim() ||
      (allowed && allowed.length > 0 ? allowed[0] : '') ||
      os.homedir();
    const cwd = allowed
      ? validateAllowedCwd(cwdRaw, allowed)
      : resolveRealPathWithMissingSuffix(cwdRaw);

    this.emitDiag('lifecycle', `Spawning: ${cmd} ${this.provider.args.join(' ')} (cwd=${cwd})`);

    const mergedEnv = sanitizeChildEnv(process.env, this.provider.env, { stripApiKeys: false });
    const proc = spawn(cmd, this.provider.args, {
      cwd,
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    this.startingChild = proc;

    proc.stdin?.on('error', (err) => {
      this._lastError = err.message;
      this.emitDiag('lifecycle', `Process stdin error: ${err.message}`);
    });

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
      if (this.startingChild === proc) {
        this.startingChild = null;
      }
      if (this.child === proc) {
        this.child = null;
        this._ready = false;
      }
      for (const cb of this.exitListeners) {
        try {
          cb(code, signal);
        } catch {
          // ignore listener error
        }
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

    if (this._stopping || proc.exitCode !== null || proc.signalCode !== null || proc.killed) {
      this.startingChild = null;
      const pgid = proc.pid;
      if (proc.exitCode === null && proc.signalCode === null && !proc.killed) {
        this.killProcessTree(proc, 'SIGTERM');
      }
      if (pgid && isProcessGroupAlive(pgid)) {
        const cleanupTimer = setTimeout(() => {
          if (isProcessGroupAlive(pgid)) {
            try {
              process.kill(-pgid, 'SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 500);
        cleanupTimer.unref?.();
      }
      throw new Error(`进程启动过程中已停止: ${cmd}`);
    }

    this.startingChild = null;
    this.child = proc;
    this._ready = true;
    this._startedAt = new Date().toISOString();
  }

  async stop(): Promise<void> {
    this._stopping = true;
    this._ready = false;
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }
    const proc = this.child ?? this.startingChild;
    if (!proc) return;
    this.child = null;
    this.startingChild = null;
    this.emitDiag('lifecycle', `Stopping process pid=${proc.pid ?? '?'}`);
    const teardown = (async () => {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const pgid = proc.pid;
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const drainRemainingGroup = (maxWaitMs: number) => {
          if (!pgid || !isProcessGroupAlive(pgid)) {
            done();
            return;
          }
          const deadline = Date.now() + maxWaitMs;
          const poll = () => {
            if (!isProcessGroupAlive(pgid)) {
              done();
              return;
            }
            if (Date.now() >= deadline) {
              try {
                process.kill(-pgid, 'SIGKILL');
              } catch {
                // ignore
              }
              done();
              return;
            }
            setTimeout(poll, 50);
          };
          setTimeout(poll, 50);
        };
        if (proc.exitCode !== null || proc.signalCode !== null) {
          if (pgid && isProcessGroupAlive(pgid)) {
            try {
              process.kill(-pgid, 'SIGKILL');
            } catch {
              // ignore
            }
          }
          done();
          return;
        }
        const killTimer = setTimeout(() => {
          this.killProcessTree(proc, 'SIGKILL');
          done();
        }, 2500);
        proc.once('exit', () => {
          clearTimeout(killTimer);
          drainRemainingGroup(500);
        });
        try {
          this.killProcessTree(proc, 'SIGTERM');
        } catch {
          clearTimeout(killTimer);
          done();
        }
      });
    })().finally(() => {
      if (this.stoppingPromise === teardown) {
        this.stoppingPromise = null;
      }
    });
    this.stoppingPromise = teardown;
    return teardown;
  }

  async send(msg: unknown): Promise<void> {
    const stdin = this.child?.stdin;
    if (!this.running || !stdin || stdin.destroyed || !stdin.writable) {
      throw new Error('ACP 子进程未运行或 stdin 不可写');
    }
    const line = JSON.stringify(msg) + '\n';
    await new Promise<void>((resolve, reject) => {
      stdin.write(line, 'utf8', (err) => {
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

  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): () => void {
    this.exitListeners.add(cb);
    return () => this.exitListeners.delete(cb);
  }
}
