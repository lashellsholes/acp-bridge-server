import { Context, Service } from '@deepseek-ai/cordis';
import type { ProviderManager } from '../manager.js';

export class ProvidersService extends Service {
  readonly manager: ProviderManager;

  constructor(ctx: Context, manager: ProviderManager) {
    super(ctx, 'providers');
    this.manager = manager;
    this.ctx.effect(() => () => this.manager.stopAll(), 'providers.stopAll');
  }

  getConfig() {
    return this.manager.getConfig();
  }

  listPublicProviders() {
    return this.manager.listPublicProviders();
  }

  getPublicProvider(id: string) {
    return this.manager.getPublicProvider(id);
  }

  getProviderRaw(id: string) {
    return this.manager.getProviderRaw(id);
  }

  startProvider(id: string) {
    return this.manager.startProvider(id);
  }

  stopProvider(id: string) {
    return this.manager.stopProvider(id);
  }

  sendRpc(id: string, msg: unknown) {
    return this.manager.sendRpc(id, msg);
  }

  ensureHub(id: string) {
    return this.manager.ensureHub(id);
  }
}
