/**
 * Structural contract for an existing Minecraft game backend instance.
 *
 * The composition root passes a live backend object (for example a
 * Mineflayer or HeadlessMC backend from `src/backends`) into the new
 * runtime adapter. The adapter must not import legacy modules, so this file
 * describes only the narrow method surface that the adapter probes and calls.
 *
 * - Every method is optional: capabilities differ between protocol bots and
 *   real clients, and missing methods are reported as structured
 *   `UNSUPPORTED_BY_MODE` errors at call time, never as silent success.
 * - Parameters and results are `unknown`; the adapter validates shapes before
 *   exposing them under a typed port.
 * - All method calls preserve the backend instance as `this` (methods are
 *   read from the object and invoked with `.call(backend, args)`).
 */
import { AgentError, CODES } from '../../shared/errors.ts';

/** Plain argument bag passed to raw backend methods. */
export type RawBackendArgs = Readonly<Record<string, unknown>>;

/** Raw backend result: the adapter narrows it with record/array guards. */
export type RawBackendResult = unknown;

/**
 * Narrow structural interface of a live game backend. Only methods the
 * adapter probes are listed. Function properties are readonly so narrowing a
 * local variable keeps the callable type intact.
 */
export interface RawGameBackend {
  /** Session/backend status snapshot (`status` is preferred over `describe`/`state`). */
  readonly status?: () => RawBackendResult;
  readonly describe?: () => RawBackendResult;
  readonly state?: () => RawBackendResult;

  /** World reads. */
  readonly observe?: (args: RawBackendArgs) => RawBackendResult;
  readonly inventory?: () => RawBackendResult;
  readonly screen?: () => RawBackendResult;
  readonly container?: () => RawBackendResult;
  readonly closeContainer?: (args?: RawBackendArgs) => RawBackendResult;
  readonly recipes?: (args: RawBackendArgs) => RawBackendResult;
  readonly blocksAt?: (args: RawBackendArgs) => RawBackendResult;
  readonly blocksBox?: (args: RawBackendArgs) => RawBackendResult;
  readonly findBlocks?: (args: RawBackendArgs) => RawBackendResult;
  readonly nearbySigns?: (args?: RawBackendArgs) => RawBackendResult;
  readonly nearbyDrops?: (args?: RawBackendArgs) => RawBackendResult;
  readonly entities?: (args: RawBackendArgs) => RawBackendResult;
  readonly raycast?: (args: RawBackendArgs) => RawBackendResult;

  /** Session lifecycle (forwarded only; SessionManager still owns lifecycle). */
  readonly connect?: (args: RawBackendArgs) => RawBackendResult;
  readonly disconnect?: (args: RawBackendArgs) => RawBackendResult;

  /** Actions. */
  readonly chat?: (args: RawBackendArgs) => RawBackendResult;
  readonly wait?: (args: RawBackendArgs) => RawBackendResult;
  readonly stop?: (args: RawBackendArgs) => RawBackendResult;
  readonly look?: (args: RawBackendArgs) => RawBackendResult;
  readonly move?: (args: RawBackendArgs) => RawBackendResult;
  readonly interact?: (args: RawBackendArgs) => RawBackendResult;
  readonly click?: (args: RawBackendArgs) => RawBackendResult;
  readonly equip?: (args: RawBackendArgs) => RawBackendResult;
  readonly craftAtMenu?: (args: RawBackendArgs) => RawBackendResult;

  /** Optional navigation control helpers. */
  readonly releaseNavigationControls?: (args?: RawBackendArgs) => RawBackendResult;
  readonly setControl?: (args: RawBackendArgs) => RawBackendResult;
}

/** Recognized capability keys, used by the structural guard and diagnostics. */
export const RAW_BACKEND_METHOD_NAMES = Object.freeze([
  'status',
  'describe',
  'state',
  'observe',
  'inventory',
  'screen',
  'container',
  'closeContainer',
  'recipes',
  'blocksAt',
  'blocksBox',
  'findBlocks',
  'nearbySigns',
  'nearbyDrops',
  'entities',
  'raycast',
  'connect',
  'disconnect',
  'chat',
  'wait',
  'stop',
  'look',
  'move',
  'interact',
  'click',
  'equip',
  'craftAtMenu',
  'releaseNavigationControls',
  'setControl',
] as const satisfies readonly (keyof RawGameBackend)[]);

export type RawBackendMethodName = (typeof RAW_BACKEND_METHOD_NAMES)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCallable(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === 'function';
}

/** Lists the recognized callable capabilities exposed by an arbitrary value. */
export function listRawBackendCapabilities(value: unknown): readonly RawBackendMethodName[] {
  if (!isRecord(value)) return [];
  const found: RawBackendMethodName[] = [];
  for (const name of RAW_BACKEND_METHOD_NAMES) {
    if (isCallable(value[name])) found.push(name);
  }
  return found;
}

/**
 * Structural type guard: an object exposing at least one recognized backend
 * method. Class instances, plain objects and proxy-backed objects are accepted;
 * primitives, arrays and empty objects are rejected.
 */
export function isRawGameBackend(value: unknown): value is RawGameBackend {
  return listRawBackendCapabilities(value).length > 0;
}

/**
 * Validates and narrows an injected backend object. Throws an `AgentError`
 * (`INVALID_ARGS`) with the missing-method diagnostics when the value is not a
 * usable backend object. Capability omissions on a valid object are reported
 * per call as `UNSUPPORTED_BY_MODE` instead of failing construction.
 */
export function resolveBackend(raw: unknown): RawGameBackend {
  if (raw === null || raw === undefined) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      'Session backend adapter requires a backend object, got ' + (raw === null ? 'null' : 'undefined'),
      { reason: 'INVALID_BACKEND', expected: [...RAW_BACKEND_METHOD_NAMES] },
    );
  }
  if (typeof raw !== 'object' && typeof raw !== 'function') {
    throw new AgentError(
      CODES.INVALID_ARGS,
      `Session backend adapter requires an object backend, got ${typeof raw}`,
      { reason: 'INVALID_BACKEND', receivedType: typeof raw, expected: [...RAW_BACKEND_METHOD_NAMES] },
    );
  }
  if (!isRecord(raw)) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      'Session backend adapter requires a non-array object backend',
      { reason: 'INVALID_BACKEND', expected: [...RAW_BACKEND_METHOD_NAMES] },
    );
  }
  const capabilities = listRawBackendCapabilities(raw);
  if (capabilities.length === 0) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      'Injected backend exposes no recognized raw backend methods; expected at least one of ' +
        RAW_BACKEND_METHOD_NAMES.join(', '),
      { reason: 'INVALID_BACKEND', expected: [...RAW_BACKEND_METHOD_NAMES], found: [] },
    );
  }
  return raw;
}
