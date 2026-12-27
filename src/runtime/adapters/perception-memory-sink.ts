/**
 * Runtime adapter: passive-perception significant events -> memory module.
 *
 * The perception module defines `MemorySinkPort` and `PassiveMemoryEvent` but
 * never imports the memory module. This adapter bridges the two through narrow
 * structural ports (satisfied by `MemoryModule`, `MemoryHub` or smaller fakes):
 *
 *   - ownership evidence / place ownership changes -> world memory (placements
 *     and place ownership facts)
 *   - deaths -> incident memory (plus the episode ledger)
 *   - container openings -> world memory (container locations)
 *   - every significant event -> a deterministic episode (raw history kept out
 *     of RAG embeddings)
 *
 * Idempotency: a bounded in-memory seen set plus deterministic episode ids /
 * world-memory keys skip duplicate deliveries. Writes only mark an event as
 * handled after every selected store succeeds; failures are re-thrown so
 * `PassivePerceptionRuntime` keeps the batch pending for retry.
 */
import {
  scopeKey as toScopeKey,
  type EpisodeAppendInput,
  type ExperienceRecordInput,
  type ForgetPlacementOptions,
  type JsonRecord,
  type MemoryScope,
  type RememberOptions,
  type RememberPlacementOptions,
  type Vec3,
} from '../../modules/memory/index.ts';
import type { MemorySinkPort, PassiveMemoryEvent } from '../../modules/perception/index.ts';
import type { LoggerPort } from '../../ports/platform.ts';

const DEFAULT_MAX_SEEN_EVENTS = 4096;

export interface PerceptionMemoryWorldPort {
  rememberPlacement(options?: RememberPlacementOptions): Promise<unknown>;
  remember(options?: RememberOptions): Promise<unknown>;
  forgetPlacementAt?(options?: ForgetPlacementOptions): Promise<unknown>;
}

export interface PerceptionMemoryEpisodesPort {
  append(row: EpisodeAppendInput): Promise<unknown>;
}

export interface PerceptionMemoryExperiencePort {
  record(input?: ExperienceRecordInput): Promise<unknown>;
}

export interface PerceptionMemoryIncidentsPort {
  recordDeath(
    data?: JsonRecord,
    options?: { readonly scope?: Partial<MemoryScope> | null },
  ): Promise<unknown>;
}

/** Narrow backend shape satisfied by `MemoryModule` and `MemoryHub`. */
export interface PerceptionMemoryBackend {
  readonly world?: PerceptionMemoryWorldPort;
  readonly episodes?: PerceptionMemoryEpisodesPort;
  readonly experience?: PerceptionMemoryExperiencePort;
  readonly incidents?: PerceptionMemoryIncidentsPort;
}

export interface PerceptionMemorySinkOptions {
  readonly memory?: PerceptionMemoryBackend | null;
  /** Optional explicit incident store override (defaults to `memory.incidents`). */
  readonly incidentMemory?: PerceptionMemoryIncidentsPort | null;
  readonly logger?: LoggerPort;
  /** Bound for the in-memory duplicate suppression set (default 4096). */
  readonly maxSeenEvents?: number;
}

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function asVec3(value: unknown): Vec3 | null {
  const record = asRecord(value);
  if (record === null) return null;
  const x = Number(record['x']);
  const y = Number(record['y']);
  const z = Number(record['z']);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

function asIso(value: number): string {
  const ms = Number.isFinite(value) ? value : Date.now();
  return new Date(ms).toISOString();
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown error';
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 1 ? fallback : floored;
}

/**
 * Stable identity for duplicate suppression: ownership evidence ids dominate
 * (shared by retries of the same adapter event), while place-ownership events
 * are additionally separated by their affected places.
 */
function eventIdentity(event: PassiveMemoryEvent): string {
  const evidenceId = asText(event.ownership?.id);
  if (evidenceId !== null) {
    const placeSegment = event.type === 'place-ownership-changed'
      ? (event.placeIds ?? []).join('+')
      : '';
    return placeSegment === '' ? evidenceId : `${evidenceId}:${placeSegment}`;
  }
  return asText(event.id) ?? `${String(event.seq ?? event.at)}:${event.summary}`;
}

function scopeFromEvent(event: PassiveMemoryEvent): Partial<MemoryScope> | null {
  const candidates: readonly unknown[] = [
    event.scope,
    event.signal.scope,
    event.ownership?.scope,
  ];
  for (const candidate of candidates) {
    const record = asRecord(candidate);
    if (record === null) continue;
    const serverKey = asText(record['serverKey']);
    const dimension = asText(record['dimension']);
    const worldId = asText(record['worldId']);
    if (serverKey === null && dimension === null) continue;
    return {
      ...(serverKey !== null ? { serverKey } : {}),
      ...(dimension !== null ? { dimension } : {}),
      ...(worldId !== null ? { worldId } : {}),
    };
  }
  return null;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Creates a `MemorySinkPort` for `PassivePerceptionRuntime({ memory })`.
 * Without any configured store the sink is a no-op; store failures propagate.
 */
export function createPerceptionMemorySink(
  options: PerceptionMemorySinkOptions = {},
): MemorySinkPort {
  const memory = options.memory ?? null;
  const incidents = options.incidentMemory ?? memory?.incidents ?? null;
  const logger = options.logger;
  const maxSeen = positiveLimit(options.maxSeenEvents, DEFAULT_MAX_SEEN_EVENTS);
  const seen = new Set<string>();

  const markSeen = (key: string): void => {
    seen.add(key);
    while (seen.size > maxSeen) {
      const oldest = seen.values().next();
      if (oldest.done === true) break;
      seen.delete(oldest.value);
    }
  };

  const writeEvent = async (event: PassiveMemoryEvent): Promise<void> => {
    const scope = scopeFromEvent(event);
    const scopeOption = scope ?? undefined;
    const payload = asRecord(event.signal.payload);
    const payloadBlock = asRecord(payload?.['block']);
    const payloadItem = asRecord(payload?.['item']);
    const payloadPlayer = asRecord(payload?.['player']);
    const evidence = event.ownership;
    const position = asVec3(evidence?.position)
      ?? asVec3(payload?.['position'])
      ?? asVec3(payloadBlock);
    const actorRole = asText(event.actorRole) ?? asText(evidence?.actorRole);
    const actorName = asText(evidence?.actorName) ?? asText(payloadPlayer?.['name']);
    const actorRef = asText(evidence?.actorRef) ?? asText(payloadPlayer?.['uuid']);
    const blockName = asText(evidence?.blockName) ?? asText(payloadBlock?.['id']);
    const itemName = asText(payloadItem?.['id']);
    const summary = asText(event.summary) ?? `${event.type} event`;
    const at = asIso(event.at);
    const rawKey = eventIdentity(event);
    const scopeSegment = toScopeKey(scope);
    const episodeId = `perception:${scopeSegment}:${event.type}:${rawKey}`;

    // 1) Every significant perception event becomes a deterministic episode.
    const episodes = memory?.episodes;
    if (episodes !== undefined) {
      const target = blockName ?? itemName ?? asText(payloadPlayer?.['name'])
        ?? event.placeIds?.[0] ?? event.type;
      const row: EpisodeAppendInput = {
        id: episodeId,
        at,
        kind: 'perception',
        source: 'perception',
        ...(scopeOption !== undefined ? { scope: scopeOption } : {}),
        tool: 'perception',
        target,
        strategy: event.type,
        outcome: 'observed',
        task: summary.slice(0, 500),
        memoryEventType: event.type,
        memoryEventId: event.id,
        ...(event.seq !== undefined ? { seq: event.seq } : {}),
        ...(actorRole !== null ? { actorRole } : {}),
        ...(actorName !== null ? { actorName } : {}),
        ...(actorRef !== null ? { actorRef } : {}),
        ...(position !== null ? { position } : {}),
        ...(blockName !== null ? { blockName } : {}),
        ...(itemName !== null ? { itemName } : {}),
        ...(event.placeIds !== undefined && event.placeIds.length > 0
          ? { placeIds: [...event.placeIds] }
          : {}),
        ...(evidence !== undefined ? { evidence: cloneJson(evidence) } : {}),
      };
      await episodes.append(row);
    }

    const world = memory?.world;
    if (event.type === 'ownership-evidence' && evidence !== undefined) {
      const action = evidence.action.trim().toLowerCase();
      if (action === 'break' || action === 'harvest') {
        if (world?.forgetPlacementAt !== undefined && position !== null) {
          await world.forgetPlacementAt({
            ...(scopeOption !== undefined ? { scope: scopeOption } : {}),
            pos: position,
            ...(blockName !== null ? { blockName } : {}),
          });
        }
      } else if (world !== undefined && blockName !== null && position !== null) {
        await world.rememberPlacement({
          ...(scopeOption !== undefined ? { scope: scopeOption } : {}),
          blockName,
          pos: position,
          note: summary.slice(0, 500),
        });
      } else if (world !== undefined && position !== null) {
        // General ownership evidence without a placeable block still leaves a
        // scoped fact trail (e.g. use/harvest at a coordinate).
        await world.remember({
          ...(scopeOption !== undefined ? { scope: scopeOption } : {}),
          key: `perception:ownership:${rawKey}`,
          category: 'ownership_evidence',
          value: cloneJson({
            id: asText(evidence.id),
            action: evidence.action,
            actorRole,
            actorName,
            actorRef,
            affiliation: asText(evidence.affiliation),
            blockName,
            source: evidence.source,
          }),
          note: summary.slice(0, 500),
          pos: position,
        });
      }
    } else if (event.type === 'place-ownership-changed' && world !== undefined) {
      const placeIds = new Set<string>(event.placeIds ?? []);
      if (evidence?.placeId !== undefined && evidence.placeId.trim() !== '') {
        placeIds.add(evidence.placeId);
      }
      const value = cloneJson({
        affiliation: evidence?.affiliation ?? null,
        action: evidence?.action ?? null,
        actorRole,
        actorName,
        actorRef,
        ownerRef: actorRef,
        source: event.signal.source,
        summary,
      });
      if (placeIds.size === 0) {
        await world.remember({
          ...(scopeOption !== undefined ? { scope: scopeOption } : {}),
          key: `perception:place-change:${rawKey}`,
          category: 'place_ownership',
          value,
          note: summary.slice(0, 500),
          ...(position !== null ? { pos: position } : {}),
        });
      } else {
        for (const placeId of placeIds) {
          await world.remember({
            ...(scopeOption !== undefined ? { scope: scopeOption } : {}),
            key: `perception:place:${placeId}`,
            category: 'place_ownership',
            value: { ...value, placeId },
            note: summary.slice(0, 500),
            ...(position !== null ? { pos: position } : {}),
          });
        }
      }
    } else if (event.type === 'death' && incidents !== null) {
      const data: JsonRecord = {
        ...(position !== null ? { position } : {}),
        ...(actorName !== null ? { playerName: actorName } : {}),
        ...(actorRef !== null ? { playerId: actorRef } : {}),
      };
      const nearbyBlocks = payload?.['nearbyBlocks'];
      if (Array.isArray(nearbyBlocks)) data['nearbyBlocks'] = nearbyBlocks;
      const nearbyEntities = payload?.['nearbyEntities'];
      if (Array.isArray(nearbyEntities)) data['nearbyEntities'] = nearbyEntities;
      await incidents.recordDeath(data, { scope: scopeOption ?? null });
    } else if (event.type === 'container-opened' && world !== undefined && position !== null) {
      const floor = {
        x: Math.floor(position.x),
        y: Math.floor(position.y),
        z: Math.floor(position.z),
      };
      await world.remember({
        ...(scopeOption !== undefined ? { scope: scopeOption } : {}),
        key: `perception:container:${String(floor.x)},${String(floor.y)},${String(floor.z)}`,
        category: 'container',
        value: {
          blockName,
          position: floor,
          actorName,
          actorRef,
          actorRole,
          source: event.signal.source,
        },
        note: summary.slice(0, 500),
        pos: floor,
      });
    }
  };

  return {
    async write(events: readonly PassiveMemoryEvent[]): Promise<void> {
      for (const event of events) {
        const eventId = asText(event.id);
        const dedupeKey = `${event.type}:${eventIdentity(event)}`;
        if (seen.has(dedupeKey)) continue;
        try {
          await writeEvent(event);
          markSeen(dedupeKey);
        } catch (error) {
          logger?.warn(
            `perception.memory sink failed for ${event.type}${eventId !== null ? ` (${eventId})` : ''}: ${errorMessage(error)}`,
          );
          throw error;
        }
      }
    },
  };
}

/** Short alias for composition roots that refer to the bridge as "memory sink". */
export const createMemorySink = createPerceptionMemorySink;
