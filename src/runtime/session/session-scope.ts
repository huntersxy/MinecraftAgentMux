/**
 * Session-scoped lifecycle container.
 *
 * One `SessionScope` exists per active game connection. The composition root
 * creates it on connect, registers every session-scoped module/service, and
 * disposes them in reverse order on disconnect or backend switch.
 */
import type { ActionContext, Disposable, SessionIdentity } from '../../ports/session.ts';

export class SessionScope {
  readonly identity: SessionIdentity;
  private readonly disposables: Disposable[] = [];
  private disposed = false;

  constructor(identity: SessionIdentity) {
    this.identity = Object.freeze({ ...identity });
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  register<T extends Disposable>(service: T): T {
    if (this.disposed) {
      throw new Error('Cannot register a service on a disposed SessionScope');
    }
    this.disposables.push(service);
    return service;
  }

  actionContext(overrides: Partial<Omit<ActionContext, 'identity'>> = {}): ActionContext {
    if (this.disposed) {
      throw new Error('Cannot create an ActionContext for a disposed SessionScope');
    }
    return { identity: this.identity, ...overrides };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const service of this.disposables.reverse()) {
      try {
        await service.dispose();
      } catch {
        // Disposal is best-effort; every service gets a chance to release.
      }
    }
    this.disposables.length = 0;
  }
}
