/**
 * ContextBroker: audience-aware projection of perception facts into a
 * `ContextPacket`.
 *
 * Providers are registered explicitly (built-ins are derived from `WorldModel`
 * / runtime snapshots; memory hints come from injected providers). The broker
 * never invents missing data: a provider without data returns an empty list and
 * an unavailable source simply contributes nothing.
 */
import type { ClockPort, LoggerPort } from '../../ports/platform.ts';
import type { NormalizedSnapshot } from './adapter-normalizer.ts';
import { createContextPacket } from './builders.ts';
import { compareText, isRecord } from './geometry.ts';
import type {
  ContextAudience,
  ContextBudget,
  ContextItem,
  ContextPacket,
  PerceivedPlace,
  ThreatPriority,
  ThreatSignal,
  WorldSignal,
  WorldSignalScope,
} from './types.ts';
import type { WorldModel } from './world-model.ts';

export interface ResolvedContextBudget {
  readonly maxItems: number;
  readonly maxChars: number;
}

export interface ContextProviderQuery {
  readonly audience: ContextAudience;
  readonly nowMs: number;
  readonly scope?: WorldSignalScope;
  /** Free-form focus hint from the caller. */
  readonly query?: string;
  /** Effective limits for this build (after audience/default/call-site overrides). */
  readonly budget: ResolvedContextBudget;
}

export type ContextProviderOutput = readonly ContextItem[] | Promise<readonly ContextItem[]>;

export interface ContextProvider {
  readonly id: string;
  readonly name?: string;
  /** Audiences this provider serves; omitted means every audience. */
  readonly audiences?: readonly ContextAudience[];
  provide(query: ContextProviderQuery): ContextProviderOutput;
}

/** Runtime snapshot source implemented by `PassivePerceptionRuntime`. */
export interface SnapshotContextSource {
  latestSnapshots(): readonly NormalizedSnapshot[];
}

export type SnapshotSourceInput =
  | SnapshotContextSource
  | (() => readonly NormalizedSnapshot[])
  | readonly NormalizedSnapshot[];

export const CONTEXT_AUDIENCES: readonly ContextAudience[] = ['chat', 'worker', 'reflex', 'plugin'];

/** Default per-audience limits (chars count `summary.length`; see `estimateContextItemChars`). */
export const DEFAULT_AUDIENCE_BUDGETS: Readonly<Record<ContextAudience, ResolvedContextBudget>> = {
  chat: { maxItems: 8, maxChars: 800 },
  worker: { maxItems: 24, maxChars: 2400 },
  reflex: { maxItems: 8, maxChars: 600 },
  plugin: { maxItems: 32, maxChars: 4000 },
};

export const BUILTIN_CONTEXT_PROVIDER_IDS = {
  self: 'builtin.self',
  owner: 'builtin.owner',
  threats: 'builtin.threats',
  places: 'builtin.places',
  recentSignals: 'builtin.recent-signals',
} as const;

const THREAT_PRIORITY_SCORE: Readonly<Record<ThreatPriority, number>> = {
  low: 20,
  medium: 50,
  high: 80,
  critical: 100,
};

const BUILTIN_AUDIENCES: readonly ContextAudience[] = ['chat', 'worker', 'plugin'];
const ALL_AUDIENCES: readonly ContextAudience[] = ['chat', 'worker', 'reflex', 'plugin'];

export interface BuiltinContextProvidersOptions {
  readonly world?: WorldModel;
  readonly snapshots?: SnapshotSourceInput;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown error';
}

function formatVec3(position: { readonly x: number; readonly y: number; readonly z: number }): string {
  return `${position.x},${position.y},${position.z}`;
}

function readSnapshotList(source: SnapshotSourceInput | undefined): readonly NormalizedSnapshot[] {
  if (source === undefined) return [];
  if (typeof source === 'function') return source();
  if ('latestSnapshots' in source) return source.latestSnapshots();
  return source;
}

function snapshotItem(snapshot: NormalizedSnapshot, kind: 'self' | 'owner'): ContextItem {
  return {
    id: `${kind}:snapshot:${snapshot.key}`,
    kind,
    summary: snapshot.summary,
    priority: kind === 'self' ? 95 : 90,
    data: snapshot.payload,
    provenance: {
      source: snapshot.signal.source,
      confidence: snapshot.signal.confidence,
      observedAt: snapshot.observedAt,
      expiresAt: snapshot.expiresAt,
    },
  };
}

function snapshotProvider(role: 'self' | 'owner', snapshots: SnapshotSourceInput): ContextProvider {
  const id = role === 'self' ? BUILTIN_CONTEXT_PROVIDER_IDS.self : BUILTIN_CONTEXT_PROVIDER_IDS.owner;
  return {
    id,
    name: role === 'self' ? 'SelfState' : 'OwnerContext',
    audiences: BUILTIN_AUDIENCES,
    provide(query: ContextProviderQuery): readonly ContextItem[] {
      const items: ContextItem[] = [];
      for (const snapshot of readSnapshotList(snapshots)) {
        if (snapshot.role !== role) continue;
        if (snapshot.expiresAt <= query.nowMs) continue;
        items.push(snapshotItem(snapshot, role));
      }
      return items;
    },
  };
}

function threatItem(threat: ThreatSignal, index: number): ContextItem {
  const position = threat.position === undefined ? '' : ` at ${formatVec3(threat.position)}`;
  return {
    id: `threat:${threat.id ?? `${threat.kind}:${index}`}`,
    kind: 'threat',
    summary: `threat ${threat.kind}: ${threat.priority} ${threat.target.name}${position}`,
    priority: THREAT_PRIORITY_SCORE[threat.priority],
    data: threat,
    provenance: {
      source: threat.source,
      confidence: threat.confidence,
      observedAt: threat.observedAt,
      ...(threat.expiresAt !== undefined ? { expiresAt: threat.expiresAt } : {}),
    },
  };
}

function threatProvider(world: WorldModel): ContextProvider {
  return {
    id: BUILTIN_CONTEXT_PROVIDER_IDS.threats,
    name: 'ThreatBoard',
    audiences: ALL_AUDIENCES,
    provide(query: ContextProviderQuery): readonly ContextItem[] {
      const items: ContextItem[] = [];
      const threats = world.threats(query.nowMs);
      for (let index = 0; index < threats.length; index += 1) {
        const threat = threats[index];
        if (threat !== undefined) items.push(threatItem(threat, index));
      }
      return items;
    },
  };
}

function placeItem(place: PerceivedPlace): ContextItem {
  const owned = place.affiliation !== 'discovered';
  const evidence = place.evidence;
  const latest = evidence.length > 0 ? evidence[evidence.length - 1] : undefined;
  return {
    id: `place:${place.id}`,
    kind: 'place',
    summary: `place ${place.type} "${place.label}" (${place.affiliation}) at ${formatVec3(place.centroid)}`,
    priority: owned ? 45 : 25,
    data: place,
    provenance: {
      source: latest?.source ?? 'runtime',
      confidence: place.confidence,
      observedAt: place.lastSeenAt,
    },
  };
}

function placeProvider(world: WorldModel): ContextProvider {
  return {
    id: BUILTIN_CONTEXT_PROVIDER_IDS.places,
    name: 'PlaceBoard',
    audiences: BUILTIN_AUDIENCES,
    provide(): readonly ContextItem[] {
      return world.places().map(placeItem);
    },
  };
}

function signalSummary(signal: WorldSignal): string {
  const payload = signal.payload;
  if (isRecord(payload)) {
    const summary = payload['summary'];
    if (typeof summary === 'string' && summary !== '') return summary;
  }
  return signal.kind ?? 'world signal';
}

function signalItem(signal: WorldSignal, index: number): ContextItem {
  const freshnessExpiresAt = signal.freshnessMs === undefined ? undefined : signal.at + signal.freshnessMs;
  const expiresAt = signal.expiresAt ?? freshnessExpiresAt;
  return {
    id: `signal:${signal.id ?? `${signal.kind ?? 'world'}:${signal.seq ?? index}`}`,
    kind: 'signal',
    summary: signalSummary(signal),
    priority: signal.kind === 'death' ? 70 : 30,
    data: signal,
    provenance: {
      source: signal.source,
      confidence: signal.confidence,
      observedAt: signal.at,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
  };
}

function recentSignalsProvider(world: WorldModel): ContextProvider {
  return {
    id: BUILTIN_CONTEXT_PROVIDER_IDS.recentSignals,
    name: 'RecentEvents',
    audiences: BUILTIN_AUDIENCES,
    provide(query: ContextProviderQuery): readonly ContextItem[] {
      const items: ContextItem[] = [];
      const signals = world.signals(query.nowMs);
      for (let index = 0; index < signals.length; index += 1) {
        const signal = signals[index];
        if (signal !== undefined) items.push(signalItem(signal, index));
      }
      return items;
    },
  };
}

/** Creates the built-in perception providers for whichever sources are present. */
export function createPerceptionContextProviders(
  options: BuiltinContextProvidersOptions,
): readonly ContextProvider[] {
  const providers: ContextProvider[] = [];
  if (options.snapshots !== undefined) {
    providers.push(snapshotProvider('self', options.snapshots), snapshotProvider('owner', options.snapshots));
  }
  if (options.world !== undefined) {
    providers.push(
      threatProvider(options.world),
      placeProvider(options.world),
      recentSignalsProvider(options.world),
    );
  }
  return providers;
}

export interface ContextBuildOptions {
  readonly audience: ContextAudience;
  readonly scope?: WorldSignalScope;
  readonly query?: string;
  readonly budget?: ContextBudget;
  /** Restrict this build to the listed provider ids (optional). */
  readonly providerIds?: readonly string[];
}

export interface ContextBrokerOptions {
  readonly clock: ClockPort;
  readonly logger?: LoggerPort;
  readonly world?: WorldModel;
  readonly snapshots?: SnapshotSourceInput;
  /** Register built-in perception providers (default true). */
  readonly builtins?: boolean;
  readonly providers?: readonly ContextProvider[];
  /** External memory hints provider(s); registered after other providers. */
  readonly memoryHints?: readonly ContextProvider[];
  readonly defaultBudget?: ContextBudget;
  readonly audienceBudgets?: Partial<Record<ContextAudience, ContextBudget>>;
}

/** Character cost of a context item for budget trimming. */
export function estimateContextItemChars(item: ContextItem): number {
  return item.summary.length;
}

function normalizeLimit(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const floored = Math.floor(value);
  return floored < 0 ? undefined : floored;
}

function mergeBudget(base: ResolvedContextBudget, override: ContextBudget | undefined): ResolvedContextBudget {
  if (override === undefined) return base;
  const maxItems = normalizeLimit(override.maxItems);
  const maxChars = normalizeLimit(override.maxChars);
  return {
    maxItems: maxItems ?? base.maxItems,
    maxChars: maxChars ?? base.maxChars,
  };
}

function isContextItemLike(value: unknown): value is ContextItem {
  if (!isRecord(value)) return false;
  if (typeof value['kind'] !== 'string' || typeof value['summary'] !== 'string') return false;
  const priority = value['priority'];
  if (priority !== undefined && (typeof priority !== 'number' || !Number.isFinite(priority))) return false;
  const provenance = value['provenance'];
  if (!isRecord(provenance)) return false;
  if (typeof provenance['source'] !== 'string') return false;
  if (typeof provenance['confidence'] !== 'number' || !Number.isFinite(provenance['confidence'])) return false;
  if (typeof provenance['observedAt'] !== 'number' || !Number.isFinite(provenance['observedAt'])) return false;
  const expiresAt = provenance['expiresAt'];
  if (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))) return false;
  return true;
}

interface ProviderOutcome {
  readonly provider: ContextProvider;
  readonly output: unknown;
  readonly error: string | null;
}

interface ProviderFailure {
  readonly providerId: string;
  readonly message: string;
}

interface ContextCandidate {
  readonly item: ContextItem;
  readonly order: number;
  readonly priority: number;
  readonly observedAt: number;
}

export class ContextBroker {
  readonly #clock: ClockPort;
  readonly #logger: LoggerPort | undefined;
  readonly #providers: ContextProvider[] = [];
  readonly #defaultBudget: ContextBudget | undefined;
  readonly #audienceBudgets: Partial<Record<ContextAudience, ContextBudget>>;

  constructor(options: ContextBrokerOptions) {
    this.#clock = options.clock;
    this.#logger = options.logger;
    this.#defaultBudget = options.defaultBudget;
    this.#audienceBudgets = options.audienceBudgets ?? {};
    if (options.builtins !== false) {
      const builtinOptions: BuiltinContextProvidersOptions = {
        ...(options.world !== undefined ? { world: options.world } : {}),
        ...(options.snapshots !== undefined ? { snapshots: options.snapshots } : {}),
      };
      for (const provider of createPerceptionContextProviders(builtinOptions)) {
        this.register(provider);
      }
    }
    for (const provider of options.providers ?? []) this.register(provider);
    for (const provider of options.memoryHints ?? []) this.register(provider);
  }

  /** Registers a provider; returns an idempotent unregister function. */
  register(provider: ContextProvider): () => void {
    if (typeof provider.id !== 'string' || provider.id.trim() === '') {
      throw new Error('ContextProvider.id must be a non-empty string');
    }
    if (typeof provider.provide !== 'function') {
      throw new Error(`ContextProvider "${provider.id}" must implement provide()`);
    }
    if (this.#providers.some((existing) => existing.id === provider.id)) {
      throw new Error(`ContextProvider "${provider.id}" is already registered`);
    }
    this.#providers.push(provider);
    let active = true;
    return (): void => {
      if (!active) return;
      active = false;
      this.unregister(provider.id);
    };
  }

  unregister(id: string): boolean {
    const index = this.#providers.findIndex((provider) => provider.id === id);
    if (index < 0) return false;
    this.#providers.splice(index, 1);
    return true;
  }

  has(id: string): boolean {
    return this.#providers.some((provider) => provider.id === id);
  }

  providerIds(): readonly string[] {
    return this.#providers.map((provider) => provider.id);
  }

  /**
   * Builds an audience-trimmed packet. Provider exceptions, malformed outputs
   * and expired items are isolated; they are reported in packet metadata and
   * never cause `build()` to reject.
   */
  async build(options: ContextBuildOptions): Promise<ContextPacket> {
    const nowMs = this.#clock.nowMs();
    const audience = options.audience;
    let limits: ResolvedContextBudget = DEFAULT_AUDIENCE_BUDGETS[audience];
    limits = mergeBudget(limits, this.#defaultBudget);
    limits = mergeBudget(limits, this.#audienceBudgets[audience]);
    limits = mergeBudget(limits, options.budget);

    const allowedIds = options.providerIds !== undefined ? new Set(options.providerIds) : null;
    const selected = this.#providers.filter((provider) => {
      if (allowedIds !== null && !allowedIds.has(provider.id)) return false;
      if (provider.audiences === undefined) return true;
      return provider.audiences.includes(audience);
    });

    const query: ContextProviderQuery = {
      audience,
      nowMs,
      budget: { maxItems: limits.maxItems, maxChars: limits.maxChars },
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      ...(options.query !== undefined ? { query: options.query } : {}),
    };

    const outcomes: readonly ProviderOutcome[] = await Promise.all(selected.map(async (provider): Promise<ProviderOutcome> => {
      try {
        const output: unknown = await provider.provide(query);
        return { provider, output, error: null };
      } catch (error: unknown) {
        return { provider, output: null, error: errorMessage(error) };
      }
    }));

    const failures: ProviderFailure[] = [];
    const succeededProviders: string[] = [];
    const candidates: ContextCandidate[] = [];
    let order = 0;
    for (const outcome of outcomes) {
      const providerId = outcome.provider.id;
      if (outcome.error !== null) {
        failures.push({ providerId, message: outcome.error });
        this.#warn(`provider ${providerId} failed: ${outcome.error}`);
        continue;
      }
      if (!Array.isArray(outcome.output)) {
        const message = 'provider returned a non-array result';
        failures.push({ providerId, message });
        this.#warn(`provider ${providerId}: ${message}`);
        continue;
      }
      succeededProviders.push(providerId);
      let malformed = 0;
      for (const rawItem of outcome.output as readonly unknown[]) {
        if (!isContextItemLike(rawItem)) {
          malformed += 1;
          continue;
        }
        candidates.push({
          item: rawItem,
          order,
          priority: rawItem.priority ?? 0,
          observedAt: rawItem.provenance.observedAt,
        });
        order += 1;
      }
      if (malformed > 0) {
        const message = `${malformed} malformed item(s) skipped`;
        failures.push({ providerId, message });
        this.#warn(`provider ${providerId}: ${message}`);
      }
    }

    candidates.sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      if (a.observedAt !== b.observedAt) return b.observedAt - a.observedAt;
      return a.order - b.order;
    });

    const accepted: ContextItem[] = [];
    let usedChars = 0;
    let truncated = false;
    let droppedItems = 0;
    let expiredItemsRemoved = 0;
    const droppedKinds = new Set<string>();
    for (const candidate of candidates) {
      const expiresAt = candidate.item.provenance.expiresAt;
      if (expiresAt !== undefined && expiresAt <= nowMs) {
        expiredItemsRemoved += 1;
        continue;
      }
      const cost = estimateContextItemChars(candidate.item);
      const overItems = accepted.length >= limits.maxItems;
      const overChars = usedChars + cost > limits.maxChars;
      if (overItems || overChars) {
        truncated = true;
        droppedItems += 1;
        droppedKinds.add(candidate.item.kind);
        continue;
      }
      accepted.push(candidate.item);
      usedChars += cost;
    }

    const budget: ContextBudget = {
      maxItems: limits.maxItems,
      maxChars: limits.maxChars,
      usedItems: accepted.length,
      usedChars,
      truncated,
      droppedKinds: [...droppedKinds].sort(compareText),
    };
    const metadata: Record<string, unknown> = {
      providers: succeededProviders,
      failedProviders: failures,
      candidateItems: candidates.length,
      droppedItems,
      expiredItemsRemoved,
    };
    return createContextPacket({
      audience,
      generatedAt: nowMs,
      items: accepted,
      truncated,
      budget,
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      metadata,
    });
  }

  #warn(message: string): void {
    this.#logger?.warn(`perception.context: ${message}`);
  }
}

export function createContextBroker(options: ContextBrokerOptions): ContextBroker {
  return new ContextBroker(options);
}
