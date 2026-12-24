/**
 * In-memory ThreatBoard: coalesces perception `ThreatSignal` facts by key /
 * priority, expires stale signals using the injected clock and debounces
 * alert escalation (critical escalation bypasses debounce).
 *
 * Pure data structure with respect to I/O: the only dependency is ClockPort.
 */
import type { ClockPort } from '../../ports/platform.ts';
import type { ThreatPriority, ThreatSignal } from '../perception/index.ts';
import {
  THREAT_DEFAULT_DEBOUNCE_MS,
  THREAT_DEFAULT_MAX_AGE_MS,
  THREAT_DEFAULT_MIN_CONFIDENCE,
  THREAT_DEFAULT_MIN_PRIORITY,
  THREAT_MAX_ENTRIES,
  isThreatPriorityAtLeast,
  isThreatSignalFresh,
  sanitizeThreatSignal,
  threatPriorityScore,
  threatSignalKey,
} from './rules.ts';
import type { ReflexVec3 } from './types.ts';

export interface ThreatBoardOptions {
  readonly clock: ClockPort;
  readonly maxThreats?: number;
  /** Fallback freshness window (ms) when a signal carries no explicit `expiresAt`. */
  readonly maxAgeMs?: number;
  /** Minimum interval between repeated same-priority alerts for one key. */
  readonly debounceMs?: number;
  /** Minimum priority that may raise an alert. */
  readonly minPriority?: ThreatPriority;
  readonly minConfidence?: number;
}

export interface ThreatBoardEntry {
  readonly key: string;
  readonly signal: ThreatSignal;
  readonly priorityScore: number;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  readonly lastAlertAt: number;
  readonly alertCount: number;
}

export type ThreatBoardIngestReason =
  | 'invalid'
  | 'expired'
  | 'low_confidence'
  | 'low_priority'
  | 'new'
  | 'escalated'
  | 'refreshed'
  | 'debounced';

export interface ThreatBoardIngestResult {
  readonly accepted: boolean;
  readonly alert: boolean;
  readonly escalated: boolean;
  readonly reason: ThreatBoardIngestReason;
  readonly entry: ThreatBoardEntry | null;
}

export interface ThreatBoardSnapshot {
  readonly size: number;
  readonly entries: readonly ThreatBoardEntry[];
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 1 ? fallback : floored;
}

function clampConfidence(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return THREAT_DEFAULT_MIN_CONFIDENCE;
  return Math.min(1, Math.max(0, value));
}

function mergeThreatSignals(current: ThreatSignal, incoming: ThreatSignal): ThreatSignal {
  const base = threatPriorityScore(incoming.priority) >= threatPriorityScore(current.priority) ? incoming : current;
  const observedAt = Math.max(current.observedAt, incoming.observedAt);
  const confidence = Math.max(current.confidence, incoming.confidence);
  const position: ReflexVec3 | undefined = incoming.position ?? current.position;
  const distances: number[] = [];
  if (current.distance !== undefined) distances.push(current.distance);
  if (incoming.distance !== undefined) distances.push(incoming.distance);
  const distance = distances.length > 0 ? Math.min(...distances) : undefined;
  const expiries: number[] = [];
  if (current.expiresAt !== undefined) expiries.push(current.expiresAt);
  if (incoming.expiresAt !== undefined) expiries.push(incoming.expiresAt);
  const expiresAt = expiries.length > 0 ? Math.max(...expiries) : undefined;
  const detail = incoming.detail ?? current.detail;
  return {
    ...base,
    observedAt,
    confidence,
    ...(position !== undefined ? { position } : {}),
    ...(distance !== undefined ? { distance } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
}

export class ThreatBoard {
  readonly #clock: ClockPort;
  readonly #maxThreats: number;
  readonly #maxAgeMs: number;
  readonly #debounceMs: number;
  readonly #minPriority: ThreatPriority;
  readonly #minConfidence: number;
  readonly #entries = new Map<string, ThreatBoardEntry>();

  constructor(options: ThreatBoardOptions) {
    this.#clock = options.clock;
    this.#maxThreats = positiveInteger(options.maxThreats, THREAT_MAX_ENTRIES);
    this.#maxAgeMs = positiveInteger(options.maxAgeMs, THREAT_DEFAULT_MAX_AGE_MS);
    this.#debounceMs = positiveInteger(options.debounceMs, THREAT_DEFAULT_DEBOUNCE_MS);
    this.#minPriority = options.minPriority ?? THREAT_DEFAULT_MIN_PRIORITY;
    this.#minConfidence = clampConfidence(options.minConfidence);
  }

  get debounceMs(): number {
    return this.#debounceMs;
  }

  get maxAgeMs(): number {
    return this.#maxAgeMs;
  }

  get minPriority(): ThreatPriority {
    return this.#minPriority;
  }

  ingest(signal: unknown, nowMs: number = this.#clock.nowMs()): ThreatBoardIngestResult {
    const sanitized = sanitizeThreatSignal(signal);
    if (!sanitized) {
      return { accepted: false, alert: false, escalated: false, reason: 'invalid', entry: null };
    }
    if (!isThreatSignalFresh(sanitized, nowMs, this.#maxAgeMs)) {
      return { accepted: false, alert: false, escalated: false, reason: 'expired', entry: null };
    }
    if (sanitized.confidence < this.#minConfidence) {
      return { accepted: false, alert: false, escalated: false, reason: 'low_confidence', entry: null };
    }
    const key = threatSignalKey(sanitized);
    const existingRaw = this.#entries.get(key) ?? null;
    const existing = existingRaw && isThreatSignalFresh(existingRaw.signal, nowMs, this.#maxAgeMs) ? existingRaw : null;
    if (existingRaw && !existing) this.#entries.delete(key);
    const incomingScore = threatPriorityScore(sanitized.priority);
    const existingScore = existing ? existing.priorityScore : 0;
    const escalated = existing !== null && incomingScore > existingScore;
    const merged = existing ? mergeThreatSignals(existing.signal, sanitized) : sanitized;
    const mergedScore = Math.max(incomingScore, existingScore);
    const alertable = isThreatPriorityAtLeast(merged.priority, this.#minPriority);
    let alert = false;
    if (alertable) {
      if (!existing) alert = true;
      else if (escalated) alert = true;
      else if (nowMs - existing.lastAlertAt >= this.#debounceMs) alert = true;
    }
    const entry: ThreatBoardEntry = {
      key,
      signal: merged,
      priorityScore: mergedScore,
      firstSeenAt: existing ? existing.firstSeenAt : nowMs,
      lastSeenAt: nowMs,
      lastAlertAt: alert ? nowMs : (existing ? existing.lastAlertAt : 0),
      alertCount: (existing ? existing.alertCount : 0) + (alert ? 1 : 0),
    };
    this.#entries.set(key, entry);
    this.#prune(nowMs);
    this.#enforceCapacity();
    let reason: ThreatBoardIngestReason;
    if (!alertable) reason = 'low_priority';
    else if (alert) reason = existing ? (escalated ? 'escalated' : 'refreshed') : 'new';
    else reason = 'debounced';
    return { accepted: true, alert, escalated, reason, entry };
  }

  clear(): void {
    this.#entries.clear();
  }

  get(key: string): ThreatBoardEntry | undefined {
    return this.#entries.get(key);
  }

  size(nowMs: number = this.#clock.nowMs()): number {
    this.#prune(nowMs);
    return this.#entries.size;
  }

  entries(nowMs: number = this.#clock.nowMs()): readonly ThreatBoardEntry[] {
    this.#prune(nowMs);
    const list = [...this.#entries.values()];
    list.sort((a, b) => {
      if (a.priorityScore !== b.priorityScore) return b.priorityScore - a.priorityScore;
      const aDistance = a.signal.distance ?? Number.POSITIVE_INFINITY;
      const bDistance = b.signal.distance ?? Number.POSITIVE_INFINITY;
      if (aDistance !== bDistance) return aDistance - bDistance;
      if (a.signal.observedAt !== b.signal.observedAt) return b.signal.observedAt - a.signal.observedAt;
      return a.key.localeCompare(b.key);
    });
    return list;
  }

  activeThreats(nowMs: number = this.#clock.nowMs()): readonly ThreatBoardEntry[] {
    return this.entries(nowMs);
  }

  alertableThreats(nowMs: number = this.#clock.nowMs(), minPriority: ThreatPriority = this.#minPriority): readonly ThreatBoardEntry[] {
    return this.entries(nowMs).filter((entry) => isThreatPriorityAtLeast(entry.signal.priority, minPriority));
  }

  snapshot(nowMs: number = this.#clock.nowMs()): ThreatBoardSnapshot {
    const entries = this.entries(nowMs);
    return { size: entries.length, entries };
  }

  #prune(nowMs: number): void {
    for (const [key, entry] of this.#entries) {
      if (!isThreatSignalFresh(entry.signal, nowMs, this.#maxAgeMs)) this.#entries.delete(key);
    }
  }

  #enforceCapacity(): void {
    while (this.#entries.size > this.#maxThreats) {
      let victimKey: string | null = null;
      let victimScore = Number.POSITIVE_INFINITY;
      let victimSeenAt = Number.POSITIVE_INFINITY;
      for (const [key, entry] of this.#entries) {
        if (entry.priorityScore < victimScore
          || (entry.priorityScore === victimScore && entry.lastSeenAt < victimSeenAt)
          || (entry.priorityScore === victimScore && entry.lastSeenAt === victimSeenAt && victimKey !== null && key < victimKey)) {
          victimKey = key;
          victimScore = entry.priorityScore;
          victimSeenAt = entry.lastSeenAt;
        }
      }
      if (victimKey === null) break;
      this.#entries.delete(victimKey);
    }
  }
}

export function createThreatBoard(options: ThreatBoardOptions): ThreatBoard {
  return new ThreatBoard(options);
}
