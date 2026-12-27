/**
 * Companion port adapters. Only structural adapters live here; concrete I/O
 * (files, PostgreSQL, timers, SSE transports, worker processes) is supplied by
 * the composition root or the rewritten DSH plugin.
 */
import type { ContextAudience, ContextPacket, WorldSignalScope } from '../perception/index.ts';
import type {
  CompanionContextPort,
  CompanionContextQuery,
  CompanionPersistedState,
  MemoryCompanionStore,
} from './types.ts';

/** Structural subset of the perception module's `ContextBroker`. */
export interface ContextBrokerLike {
  build(options: {
    readonly audience: ContextAudience;
    readonly scope?: WorldSignalScope;
    readonly query?: string;
  }): Promise<ContextPacket>;
}

/**
 * Wraps `ContextBroker.build` as a companion context port. Providers for
 * companion task/directive state can be registered on the broker (audience
 * `worker`/`plugin`/`chat`) and will see `query.query` built from the wakeup,
 * directive or report summary.
 */
export function createCompanionContextPort(broker: ContextBrokerLike): CompanionContextPort {
  return {
    build(query: CompanionContextQuery): Promise<ContextPacket> {
      return broker.build({
        audience: query.audience,
        ...(query.scope === undefined ? {} : { scope: query.scope }),
        ...(query.query === undefined ? {} : { query: query.query }),
      });
    },
  };
}

/** In-memory persistence used by tests and by callers without a state file. */
export function createMemoryCompanionStore(initial: unknown = null): MemoryCompanionStore {
  let state: unknown = initial;
  return {
    load(): unknown {
      return state;
    },
    save(next: CompanionPersistedState): void {
      state = next;
    },
    get(): unknown {
      return state;
    },
  };
}
