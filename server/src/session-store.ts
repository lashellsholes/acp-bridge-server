import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from './config.js';
import { badRequest, conflict } from './errors.js';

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

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeKey(key: string, label: string): void {
  if (typeof key !== 'string' || !key.trim() || key.length > 256 || DANGEROUS_KEYS.has(key)) {
    throw badRequest(`非法的 ${label}: "${String(key)}"`);
  }
}

function createNullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export class SessionStateStore {
  private data: SessionStatesFile;
  private readonly filePath: string;

  constructor(filePath: string = SESSION_STATES_PATH) {
    this.filePath = filePath;
    this.data = this.load();
  }

  private load(): SessionStatesFile {
    const providers = createNullProtoRecord<Record<string, SessionStateRecord>>();
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object') {
          for (const [provKey, rawMap] of Object.entries(parsed.providers as Record<string, unknown>)) {
            if (DANGEROUS_KEYS.has(provKey) || !rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
              continue;
            }
            const safeMap = createNullProtoRecord<SessionStateRecord>();
            for (const [sessKey, rec] of Object.entries(rawMap as Record<string, unknown>)) {
              if (DANGEROUS_KEYS.has(sessKey) || !rec || typeof rec !== 'object') continue;
              safeMap[sessKey] = rec as SessionStateRecord;
            }
            providers[provKey] = safeMap;
          }
          return { version: 1, providers };
        }
      }
    } catch {
      // fallback to empty store if corrupted
    }
    return { version: 1, providers };
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  private ensureProviderMap(providerId: string): Record<string, SessionStateRecord> {
    assertSafeKey(providerId, 'providerId');
    if (!Object.prototype.hasOwnProperty.call(this.data.providers, providerId)) {
      this.data.providers[providerId] = createNullProtoRecord<SessionStateRecord>();
    }
    return this.data.providers[providerId];
  }

  getProviderStates(providerId: string): Record<string, SessionStateRecord> {
    assertSafeKey(providerId, 'providerId');
    if (!Object.prototype.hasOwnProperty.call(this.data.providers, providerId)) {
      return {};
    }
    return { ...this.data.providers[providerId] };
  }

  archive(
    providerId: string,
    sessionId: string,
    meta?: { title?: string; cwd?: string; updatedAt?: string },
  ): SessionStateRecord {
    assertSafeKey(sessionId, 'sessionId');
    const map = this.ensureProviderMap(providerId);
    const prev = map[sessionId];
    if (prev?.status === 'trashed') {
      throw conflict('回收站中的会话请先恢复，再进行存档');
    }
    if (prev?.status === 'purged') {
      throw conflict('该会话已被彻底删除');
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
    assertSafeKey(sessionId, 'sessionId');
    const map = this.ensureProviderMap(providerId);
    const prev = map[sessionId];
    if (!prev || prev.status !== 'archived') {
      throw conflict('仅已存档的会话可以取消存档');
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

  trash(
    providerId: string,
    sessionId: string,
    meta?: { title?: string; cwd?: string; updatedAt?: string },
  ): SessionStateRecord {
    assertSafeKey(sessionId, 'sessionId');
    const map = this.ensureProviderMap(providerId);
    const prev = map[sessionId];
    if (!prev || prev.status !== 'archived') {
      throw conflict('请先存档该会话，存档后才可以删除到回收站');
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
    assertSafeKey(sessionId, 'sessionId');
    const map = this.ensureProviderMap(providerId);
    const prev = map[sessionId];
    if (!prev || (prev.status !== 'trashed' && prev.status !== 'archived')) {
      throw conflict('该会话不在回收站或存档列表中，无法恢复');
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
    assertSafeKey(sessionId, 'sessionId');
    const map = this.ensureProviderMap(providerId);
    const prev = map[sessionId];
    if (!prev || prev.status !== 'trashed') {
      throw conflict('仅回收站中的会话可以彻底删除');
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
