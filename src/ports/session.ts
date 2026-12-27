/**
 * Session and call-context contracts shared by all modules.
 *
 * A SessionIdentity identifies one server/dimension/save scope. ActionContext
 * is passed explicitly per call; modules never read a global "current session".
 */
export interface SessionIdentity {
  readonly serverKey: string;
  readonly host: string;
  readonly port: number;
  readonly dimension: string;
  readonly worldId?: string;
}

export interface ActionContext {
  readonly identity: SessionIdentity;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly traceId?: string;
}

export interface Disposable {
  dispose(): void | Promise<void>;
}
