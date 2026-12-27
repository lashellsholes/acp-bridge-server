import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from './config.js';

export type SessionLifecycleStatus = 'active' | 'archived' | 'trashed' | 'purged';

export interface SessionStateRecord {
  sessionId: string;
  providerId: string;
  status: SessionLifecycleStatus;
  title?: string;
  cwd?: string;
  updatedAt?: string;
  archivedAt?: string;
  trashedAt?: string;
}

interface SessionStatesFile {
  version: 1;
  providers: Record<string, Record<string, SessionStateRecord>>;
}

export const SESSION_STATES_PATH =
  process.env.ACP_SESSION_STATES_PATH || path.join(CONFIG_DIR, 'session-states.json');

export class SessionStateStore {
  private data: SessionStatesFile;

  constructor() {
    this.data = this.load();
  }

  private load(): SessionStatesFile {
    try {
      if (fs.existsSync(SESSION_STATES_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(SESSION_STATES_PATH, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object') {
          return { version: 1, providers: parsed.providers };
        }
      }
    } catch {
      // fallback to empty store if corrupted
    }
    return { version: 1, providers: {} };
  }

  private save(): void {
    fs.mkdirSync(path.dirname(SESSION_STATES_PATH), { recursive: true, mode: 0o700 });
    const tmp = `${SESSION_STATES_PATH}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, SESSION_STATES_PATH);
  }

  private ensureProviderMap(providerId: string): Record<string, SessionStateRecord> {
    if (!this.data.providers[providerId]) {
      this.data.providers[providerId] = {};
    }
    return this.data.providers[providerId];
  }

  getProviderStates(providerId: string): Record<string, SessionStateRecord> {
    return { ...(this.data.providers[providerId] || {}) };
  }

  archive(
    providerId: string,
    sessionId: string,
    meta?: { title?: string; cwd?: string; updatedAt?: string },
  ): SessionStateRecord {
    const map = this.ensureProviderMap(providerId);
    const prev = map[sessionId];
    if (prev?.status === 'trashed') {
      throw new Error('回收站中的会话请先恢复，再进行存档');
    }
    if (prev?.status === 'purged') {
      throw new Error('该会话已被彻底删除');
    }
    const rec: SessionStateRecord = {
      sessionId,
      providerId,
      status: 'archived',
      title: meta?.title || prev?.title,
      cwd: meta?.cwd || prev?.cwd,
      updatedAt: meta?.updatedAt || prev?.updatedAt || new Date().toISOString(),
      archivedAt: new Date().toISOString(),
    };
    map[sessionId] = rec;
    this.save();
    return rec;
  }

  unarchive(providerId: string, sessionId: string): SessionStateRecord {
    const map = this.ensureProviderMap(providerId);
    const prev = map[sessionId];
    const rec: SessionStateRecord = {
      sessionId,
      providerId,
      status: 'active',
      title: prev?.title,
      cwd: prev?.cwd,
      updatedAt: prev?.updatedAt || new Date().toISOString(),
    };
    map[sessionId] = rec;
    this.save();
    return rec;
  }

  trash(
    providerId: string,
    sessionId: string,
    meta?: { title?: string; cwd?: string; updatedAt?: string },
  ): SessionStateRecord {
    const map = this.ensureProviderMap(providerId);
    const prev = map[sessionId];
    if (!prev || prev.status !== 'archived') {
      throw new Error('请先存档该会话，存档后才可以删除到回收站');
    }
    const rec: SessionStateRecord = {
      ...prev,
      status: 'trashed',
      title: meta?.title || prev.title,
      cwd: meta?.cwd || prev.cwd,
      updatedAt: meta?.updatedAt || prev.updatedAt || new Date().toISOString(),
      trashedAt: new Date().toISOString(),
    };
    map[sessionId] = rec;
    this.save();
    return rec;
  }

  restore(providerId: string, sessionId: string): SessionStateRecord {
    const map = this.ensureProviderMap(providerId);
    const prev = map[sessionId];
    if (!prev || (prev.status !== 'trashed' && prev.status !== 'archived')) {
      throw new Error('该会话不在回收站或存档列表中，无法恢复');
    }
    const rec: SessionStateRecord = {
      sessionId,
      providerId,
      status: 'active',
      title: prev.title,
      cwd: prev.cwd,
      updatedAt: prev.updatedAt || new Date().toISOString(),
    };
    map[sessionId] = rec;
    this.save();
    return rec;
  }

  purge(providerId: string, sessionId: string): SessionStateRecord {
    const map = this.ensureProviderMap(providerId);
    const prev = map[sessionId];
    if (!prev || prev.status !== 'trashed') {
      throw new Error('仅回收站中的会话可以彻底删除');
    }
    const rec: SessionStateRecord = {
      sessionId,
      providerId,
      status: 'purged',
      title: prev.title,
      cwd: prev.cwd,
      updatedAt: prev.updatedAt,
    };
    map[sessionId] = rec;
    this.save();
    return rec;
  }

  emptyTrash(providerId: string): number {
    const map = this.ensureProviderMap(providerId);
    let count = 0;
    for (const [sid, rec] of Object.entries(map)) {
      if (rec.status === 'trashed') {
        map[sid] = {
          sessionId: sid,
          providerId,
          status: 'purged',
          title: rec.title,
          cwd: rec.cwd,
          updatedAt: rec.updatedAt,
        };
        count++;
      }
    }
    if (count > 0) this.save();
    return count;
  }
}
