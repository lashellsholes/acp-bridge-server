import { Context, Service } from '@deepseek-ai/cordis';
import { SessionStateRecord, SessionStateStore } from '../session-store.js';

export class SessionsService extends Service {
  readonly store: SessionStateStore;

  constructor(ctx: Context, store?: SessionStateStore) {
    super(ctx, 'sessions');
    this.store = store ?? new SessionStateStore();
  }

  getProviderStates(providerId: string): Record<string, SessionStateRecord> {
    return this.store.getProviderStates(providerId);
  }

  archive(
    providerId: string,
    sessionId: string,
    meta?: { title?: string; cwd?: string; updatedAt?: string },
  ): SessionStateRecord {
    const rec = this.store.archive(providerId, sessionId, meta);
    this.ctx.emit('session/state-changed', 'archive', rec);
    return rec;
  }

  unarchive(providerId: string, sessionId: string): SessionStateRecord {
    const rec = this.store.unarchive(providerId, sessionId);
    this.ctx.emit('session/state-changed', 'unarchive', rec);
    return rec;
  }

  trash(
    providerId: string,
    sessionId: string,
    meta?: { title?: string; cwd?: string; updatedAt?: string },
  ): SessionStateRecord {
    const rec = this.store.trash(providerId, sessionId, meta);
    this.ctx.emit('session/state-changed', 'trash', rec);
    return rec;
  }

  restore(providerId: string, sessionId: string): SessionStateRecord {
    const rec = this.store.restore(providerId, sessionId);
    this.ctx.emit('session/state-changed', 'restore', rec);
    return rec;
  }

  purge(providerId: string, sessionId: string): SessionStateRecord {
    const rec = this.store.purge(providerId, sessionId);
    this.ctx.emit('session/state-changed', 'purge', rec);
    return rec;
  }

  emptyTrash(providerId: string): number {
    const purgedCount = this.store.emptyTrash(providerId);
    this.ctx.emit('session/state-changed', 'empty-trash', { providerId, purgedCount });
    return purgedCount;
  }
}
