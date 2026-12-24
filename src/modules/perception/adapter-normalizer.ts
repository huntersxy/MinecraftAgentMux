/**
 * Pure normalization at the passive-perception input boundary.
 *
 * Adapter-mod records (`PlayerActionEvent` / `PlayerSnapshot`) arrive from the
 * server-side compat mod. This file turns them into perception signals,
 * ownership evidence and threat facts without doing any I/O or reading a clock.
 * Provenance (`source: 'adapter-mod'`) and original timestamps are preserved;
 * unknown extension events are either retained with their original type or
 * explicitly ignored, depending on the injected policy.
 */
import type {
  AdapterArmorPiece,
  AdapterBlockRef,
  AdapterGameMode,
  AdapterInventorySummary,
  AdapterItemStack,
  AdapterPlayerRef,
  AdapterTimestamp,
  AdapterVehicleRef,
  PlayerActionEvent,
  PlayerSnapshot,
} from '../../ports/context.ts';
import { clamp01, isRecord } from './geometry.ts';
import type {
  ActorRole,
  OwnershipEvidence,
  ThreatPriority,
  ThreatSignal,
  Vec3,
  WorldSignal,
  WorldSignalScope,
} from './types.ts';

export const DEFAULT_ADAPTER_EVENT_CONFIDENCE = 0.95;
export const DEFAULT_ADAPTER_SNAPSHOT_CONFIDENCE = 0.95;
export const DEFAULT_ADAPTER_EVENT_FRESHNESS_MS = 300_000;
export const DEFAULT_ADAPTER_SNAPSHOT_FRESHNESS_MS = 30_000;
export const DEFAULT_ADAPTER_THREAT_FRESHNESS_MS = 300_000;

export type UnknownEventPolicy = 'retain' | 'ignore';
/** Unknown extension events are kept by default with `known: false`. */
export const DEFAULT_UNKNOWN_EVENT_POLICY: UnknownEventPolicy = 'retain';

/** Injected identity mapping; nothing is hardcoded. */
export interface PlayerIdentityConfig {
  readonly self?: AdapterPlayerRef;
  readonly owner?: AdapterPlayerRef;
  /** Extra owner references (e.g. renamed accounts / aliases) matched as `owner`. */
  readonly ownerAliases?: readonly AdapterPlayerRef[];
}

export interface CanonicalPlayerRef {
  readonly uuid?: string;
  readonly name?: string;
}

function normalizeUuidText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed === '' ? undefined : trimmed;
}

function normalizeNameText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function normalizePlayerUuid(value: string | undefined): string | undefined {
  return normalizeUuidText(value);
}

export function normalizePlayerName(value: string | undefined): string | undefined {
  return normalizeNameText(value);
}

/** Canonicalizes a player reference; returns `null` when it carries no usable identity. */
export function canonicalPlayerRef(ref: AdapterPlayerRef | null | undefined): CanonicalPlayerRef | null {
  if (ref === null || ref === undefined) return null;
  const uuid = normalizeUuidText(ref.uuid);
  const name = normalizeNameText(ref.name);
  if (uuid === undefined && name === undefined) return null;
  return {
    ...(uuid !== undefined ? { uuid } : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

/** Stable key for maps/dedup: UUID when known, otherwise lower-cased name. */
export function playerRefKey(ref: AdapterPlayerRef | null | undefined): string | null {
  const canonical = canonicalPlayerRef(ref);
  if (canonical === null) return null;
  if (canonical.uuid !== undefined) return `uuid:${canonical.uuid}`;
  return `name:${(canonical.name ?? '').toLowerCase()}`;
}

/**
 * Identity match by UUID first (when both sides carry one), otherwise by
 * case-insensitive username. Missing fields never match by guesswork.
 */
export function samePlayerRef(
  a: AdapterPlayerRef | null | undefined,
  b: AdapterPlayerRef | null | undefined,
): boolean {
  const left = canonicalPlayerRef(a);
  const right = canonicalPlayerRef(b);
  if (left === null || right === null) return false;
  if (left.uuid !== undefined && right.uuid !== undefined) return left.uuid === right.uuid;
  if (left.name !== undefined && right.name !== undefined) {
    return left.name.toLowerCase() === right.name.toLowerCase();
  }
  return false;
}

/** Resolves the actor role of a player reference against injected identities. */
export function matchPlayerRole(
  ref: AdapterPlayerRef | null | undefined,
  identity?: PlayerIdentityConfig,
): ActorRole {
  if (canonicalPlayerRef(ref) === null) return 'unknown';
  if (identity === undefined) return 'other';
  if (samePlayerRef(ref, identity.self)) return 'self';
  if (samePlayerRef(ref, identity.owner)) return 'owner';
  for (const alias of identity.ownerAliases ?? []) {
    if (samePlayerRef(ref, alias)) return 'owner';
  }
  return 'other';
}

export type ActionEventCategory =
  | 'ownership'
  | 'inventory'
  | 'container'
  | 'player'
  | 'world'
  | 'death'
  | 'extension';

const ACTION_EVENT_CATEGORIES: ReadonlyMap<string, ActionEventCategory> = new Map<string, ActionEventCategory>([
  ['block_placed', 'ownership'],
  ['block_broken', 'ownership'],
  ['item_used', 'inventory'],
  ['item_dropped', 'inventory'],
  ['crafted', 'inventory'],
  ['container_opened', 'container'],
  ['player_joined', 'player'],
  ['player_left', 'player'],
  ['dimension_changed', 'world'],
  ['death', 'death'],
]);

/** Category of a known v1 event type; `undefined` for extension event types. */
export function actionEventCategory(type: string): ActionEventCategory | undefined {
  return ACTION_EVENT_CATEGORIES.get(type);
}

export function isKnownActionEventType(type: string): boolean {
  return ACTION_EVENT_CATEGORIES.has(type);
}

export interface NormalizedActionPayload {
  readonly type: string;
  readonly category: ActionEventCategory;
  readonly known: boolean;
  readonly actorRole: ActorRole;
  readonly player: AdapterPlayerRef;
  readonly summary: string;
  readonly dimension?: string;
  readonly position?: Vec3;
  readonly block?: AdapterBlockRef;
  readonly item?: AdapterItemStack;
  /** Extension payload exactly as reported by the adapter. */
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface NormalizedActionEvent {
  readonly type: string;
  readonly category: ActionEventCategory;
  readonly known: boolean;
  readonly seq: number;
  readonly at: number;
  readonly actorRole: ActorRole;
  readonly player: AdapterPlayerRef;
  readonly playerKey: string;
  readonly signal: WorldSignal<NormalizedActionPayload>;
  /** Block place/break attribution evidence, when the event carries a position. */
  readonly ownership?: OwnershipEvidence;
  /** Death facts also become a threat signal for the ThreatBoard. */
  readonly threat?: ThreatSignal;
}

export interface NormalizeActionEventOptions {
  readonly identity?: PlayerIdentityConfig;
  readonly scope?: WorldSignalScope;
  /** Event epoch; folded into signal/evidence IDs so restarts do not collide. */
  readonly epoch?: string;
  readonly confidence?: number;
  readonly eventFreshnessMs?: number;
  readonly threatFreshnessMs?: number;
  readonly unknownEvents?: UnknownEventPolicy;
}

export interface NormalizeSnapshotOptions {
  readonly identity?: PlayerIdentityConfig;
  readonly scope?: WorldSignalScope;
  readonly confidence?: number;
  readonly snapshotFreshnessMs?: number;
}

export type InventoryExposure = 'detailed' | 'summary-only' | 'unavailable';

export interface SnapshotSignalPayload {
  readonly player: AdapterPlayerRef;
  readonly role: ActorRole;
  readonly summary: string;
  readonly position: Vec3;
  readonly dimension: string;
  readonly health: number;
  readonly maxHealth?: number;
  readonly food: number;
  readonly saturation: number;
  readonly xpLevel: number;
  readonly gameMode: AdapterGameMode;
  readonly sleeping: boolean;
  readonly vehicle: AdapterVehicleRef | null;
  readonly selectedHotbarSlot: number;
  readonly heldItem: AdapterItemStack | null;
  readonly offhand?: AdapterItemStack | null;
  readonly armor: readonly AdapterArmorPiece[];
  readonly inventory: AdapterInventorySummary | null;
  readonly inventoryExposure: InventoryExposure;
  readonly timestamp: AdapterTimestamp;
  readonly schemaVersion: number;
}

export interface NormalizedSnapshot {
  readonly key: string;
  readonly player: AdapterPlayerRef;
  readonly role: ActorRole;
  readonly observedAt: number;
  readonly expiresAt: number;
  readonly scope?: WorldSignalScope;
  readonly signal: WorldSignal<SnapshotSignalPayload>;
  readonly payload: SnapshotSignalPayload;
  readonly summary: string;
}

function positiveOr(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function readVec3(value: unknown): Vec3 | undefined {
  if (!isRecord(value)) return undefined;
  const x = value['x'];
  const y = value['y'];
  const z = value['z'];
  if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') return undefined;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
  return { x, y, z };
}

function readPlayerRef(value: unknown): { readonly ref: AdapterPlayerRef; readonly canonical: CanonicalPlayerRef } | null {
  if (!isRecord(value)) return null;
  const rawUuid = value['uuid'];
  const rawName = value['name'];
  const uuid = typeof rawUuid === 'string' ? normalizeUuidText(rawUuid) : undefined;
  const name = typeof rawName === 'string' ? normalizeNameText(rawName) : undefined;
  if (uuid === undefined && name === undefined) return null;
  return {
    ref: {
      ...(uuid !== undefined ? { uuid } : {}),
      ...(name !== undefined ? { name } : {}),
    },
    canonical: {
      ...(uuid !== undefined ? { uuid } : {}),
      ...(name !== undefined ? { name } : {}),
    },
  };
}

function readBlockRef(value: unknown): AdapterBlockRef | undefined {
  const position = readVec3(value);
  if (position === undefined || !isRecord(value)) return undefined;
  const id = nonEmpty(typeof value['id'] === 'string' ? value['id'] : undefined);
  const dimension = nonEmpty(typeof value['dimension'] === 'string' ? value['dimension'] : undefined);
  return {
    ...position,
    ...(id !== undefined ? { id } : {}),
    ...(dimension !== undefined ? { dimension } : {}),
  };
}

function isStackLike(value: unknown): value is AdapterItemStack {
  if (!isRecord(value)) return false;
  const id = value['id'];
  const count = value['count'];
  return typeof id === 'string' && id.trim() !== '' && typeof count === 'number' && Number.isFinite(count) && count >= 0;
}

function isArmorPieceLike(value: unknown): value is AdapterArmorPiece {
  if (!isRecord(value)) return false;
  const slot = value['slot'];
  return (slot === 'feet' || slot === 'legs' || slot === 'chest' || slot === 'head') && isStackLike(value);
}

function isVehicleLike(value: unknown): value is AdapterVehicleRef {
  if (!isRecord(value)) return false;
  const type = value['type'];
  return typeof type === 'string' && type.trim() !== '';
}

function isTimestampLike(value: unknown): value is AdapterTimestamp {
  if (!isRecord(value)) return false;
  const observedAt = value['observedAt'];
  const serverTime = value['serverTime'];
  if (typeof observedAt !== 'number' || !Number.isFinite(observedAt)) return false;
  if (serverTime !== undefined && (typeof serverTime !== 'number' || !Number.isFinite(serverTime))) return false;
  return true;
}

function isInventoryLike(value: unknown): value is AdapterInventorySummary {
  if (!isRecord(value)) return false;
  if (typeof value['summaryOnly'] !== 'boolean') return false;
  const slots = value['slots'];
  if (!Array.isArray(slots)) return false;
  for (const slot of slots) {
    if (!isStackLike(slot)) return false;
  }
  for (const key of ['totalSlots', 'usedSlots', 'itemCount'] as const) {
    const numeric = value[key];
    if (numeric !== undefined && (typeof numeric !== 'number' || !Number.isFinite(numeric))) return false;
  }
  return true;
}

const GAME_MODES: ReadonlySet<string> = new Set<AdapterGameMode>([
  'survival',
  'creative',
  'adventure',
  'spectator',
  'unknown',
]);

function isActionEventLike(value: unknown): value is PlayerActionEvent {
  if (!isRecord(value)) return false;
  const seq = value['seq'];
  const at = value['at'];
  const type = value['type'];
  const source = value['source'];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return false;
  if (typeof at !== 'number' || !Number.isFinite(at)) return false;
  if (typeof type !== 'string' || type.trim() === '') return false;
  if (source !== 'adapter-mod') return false;
  if (readPlayerRef(value['player']) === null) return false;
  return true;
}

function isSnapshotLike(value: unknown): value is PlayerSnapshot {
  if (!isRecord(value)) return false;
  if (typeof value['schemaVersion'] !== 'number' || !Number.isFinite(value['schemaVersion'])) return false;
  if (value['source'] !== 'adapter-mod') return false;
  if (readPlayerRef(value['player']) === null) return false;
  if (readVec3(value['position']) === undefined) return false;
  if (typeof value['dimension'] !== 'string') return false;
  if (!isTimestampLike(value['timestamp'])) return false;
  for (const key of ['health', 'food', 'saturation', 'xpLevel', 'selectedHotbarSlot'] as const) {
    const numeric = value[key];
    if (typeof numeric !== 'number' || !Number.isFinite(numeric)) return false;
  }
  const maxHealth = value['maxHealth'];
  if (maxHealth !== undefined && (typeof maxHealth !== 'number' || !Number.isFinite(maxHealth))) return false;
  const gameMode = value['gameMode'];
  if (typeof gameMode !== 'string' || !GAME_MODES.has(gameMode)) return false;
  if (typeof value['sleeping'] !== 'boolean') return false;
  const vehicle = value['vehicle'];
  if (vehicle !== null && !isVehicleLike(vehicle)) return false;
  const heldItem = value['heldItem'];
  if (heldItem !== null && !isStackLike(heldItem)) return false;
  if ('offhand' in value) {
    const offhand = value['offhand'];
    if (offhand !== undefined && offhand !== null && !isStackLike(offhand)) return false;
  }
  const armor = value['armor'];
  if (!Array.isArray(armor)) return false;
  for (const piece of armor) {
    if (!isArmorPieceLike(piece)) return false;
  }
  const inventory = value['inventory'];
  if (inventory !== null && !isInventoryLike(inventory)) return false;
  return true;
}

function actorLabel(role: ActorRole, canonical: CanonicalPlayerRef): string {
  const name = canonical.name ?? canonical.uuid ?? 'unknown';
  switch (role) {
    case 'self':
      return `self(${name})`;
    case 'owner':
      return `owner(${name})`;
    case 'other':
      return `player(${name})`;
    case 'unknown':
      return 'unknown player';
  }
}

function describeAction(
  type: string,
  category: ActionEventCategory | undefined,
  actor: string,
  blockName: string | undefined,
  itemName: string | undefined,
  dimension: string | undefined,
  position: Vec3 | undefined,
): string {
  let text: string;
  if (category === undefined) {
    text = `${actor} emitted ${type}`;
  } else {
    switch (type) {
      case 'block_placed':
        text = `${actor} placed ${blockName ?? 'a block'}`;
        break;
      case 'block_broken':
        text = `${actor} broke ${blockName ?? 'a block'}`;
        break;
      case 'item_used':
        text = `${actor} used ${itemName ?? blockName ?? 'an item'}`;
        break;
      case 'item_dropped':
        text = `${actor} dropped ${itemName ?? 'an item'}`;
        break;
      case 'crafted':
        text = `${actor} crafted ${itemName ?? 'an item'}`;
        break;
      case 'container_opened':
        text = `${actor} opened ${blockName ?? 'a container'}`;
        break;
      case 'player_joined':
        text = `${actor} joined`;
        break;
      case 'player_left':
        text = `${actor} left`;
        break;
      case 'dimension_changed':
        text = `${actor} changed dimension to ${dimension ?? 'an unspecified dimension'}`;
        break;
      case 'death':
        text = `${actor} died`;
        break;
      default:
        text = `${actor} emitted ${type}`;
        break;
    }
  }
  return position === undefined ? text : `${text} at ${position.x},${position.y},${position.z}`;
}

export function describeNormalizedActionPayload(payload: NormalizedActionPayload): string {
  return payload.summary;
}

/**
 * Normalizes one adapter action event.
 *
 * Returns `null` for malformed records and for unknown extension events when
 * `unknownEvents: 'ignore'` is configured. Known event types are always kept.
 */
export function normalizePlayerActionEvent(
  event: PlayerActionEvent,
  options: NormalizeActionEventOptions = {},
): NormalizedActionEvent | null {
  if (!isActionEventLike(event)) return null;
  const category = actionEventCategory(event.type);
  if (category === undefined && (options.unknownEvents ?? DEFAULT_UNKNOWN_EVENT_POLICY) === 'ignore') {
    return null;
  }
  const player = readPlayerRef(event.player);
  if (player === null) return null;
  const role = matchPlayerRole(player.ref, options.identity);
  const confidence = clamp01(options.confidence ?? DEFAULT_ADAPTER_EVENT_CONFIDENCE);
  const freshnessMs = positiveOr(options.eventFreshnessMs, DEFAULT_ADAPTER_EVENT_FRESHNESS_MS);
  const threatFreshnessMs = positiveOr(options.threatFreshnessMs, DEFAULT_ADAPTER_THREAT_FRESHNESS_MS);
  const epochPart = nonEmpty(options.epoch) ?? 'unknown';
  const position = readVec3(event.block) ?? readVec3(event.position);
  const block = readBlockRef(event.block);
  const dimension = nonEmpty(event.dimension) ?? nonEmpty(event.block?.dimension);
  const item = isStackLike(event.item) ? event.item : undefined;
  const blockName = nonEmpty(event.block?.id) ?? item?.id;
  const itemName = item?.id ?? nonEmpty(event.block?.id);
  const effectiveCategory: ActionEventCategory = category ?? 'extension';
  const summary = describeAction(
    event.type,
    category,
    actorLabel(role, player.canonical),
    blockName,
    itemName,
    dimension,
    position,
  );
  const payload: NormalizedActionPayload = {
    type: event.type,
    category: effectiveCategory,
    known: category !== undefined,
    actorRole: role,
    player: player.ref,
    summary,
    ...(dimension !== undefined ? { dimension } : {}),
    ...(position !== undefined ? { position } : {}),
    ...(block !== undefined ? { block } : {}),
    ...(item !== undefined ? { item } : {}),
    ...(event.payload !== undefined ? { payload: event.payload } : {}),
  };
  const signal: WorldSignal<NormalizedActionPayload> = {
    id: `adapter-event:${epochPart}:${event.seq}`,
    kind: event.type,
    source: 'adapter-mod',
    at: event.at,
    seq: event.seq,
    confidence,
    freshnessMs,
    payload,
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
    metadata: {
      adapterType: event.type,
      known: category !== undefined,
      actorRole: role,
      playerKey: playerRefKey(player.ref) ?? 'unknown',
      schemaVersion: event.schemaVersion,
    },
  };

  let ownership: OwnershipEvidence | undefined;
  if ((event.type === 'block_placed' || event.type === 'block_broken') && position !== undefined) {
    const action = event.type === 'block_placed' ? 'place' : 'break';
    const actorRef = player.canonical.uuid ?? player.canonical.name;
    ownership = {
      id: `adapter-evidence:${epochPart}:${event.seq}:${event.type}`,
      at: event.at,
      source: 'adapter-mod',
      action,
      ...(actorRef !== undefined ? { actorRef } : {}),
      ...(player.canonical.name !== undefined ? { actorName: player.canonical.name } : {}),
      actorRole: role,
      ...(role === 'self' ? { affiliation: 'self' as const } : {}),
      ...(role === 'owner' ? { affiliation: 'owner' as const } : {}),
      position,
      ...(blockName !== undefined ? { blockName } : {}),
      confidence,
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      detail: {
        eventType: event.type,
        eventSeq: event.seq,
        ...(dimension !== undefined ? { dimension } : {}),
        ...(block?.id !== undefined ? { blockId: block.id } : {}),
        ...(item?.id !== undefined ? { itemId: item.id } : {}),
        ...(block !== undefined ? { block: { x: block.x, y: block.y, z: block.z } } : {}),
      },
    };
  }

  let threat: ThreatSignal | undefined;
  if (event.type === 'death') {
    const priority: ThreatPriority = role === 'owner' || role === 'self' ? 'high' : 'medium';
    const targetName = player.canonical.name ?? player.canonical.uuid ?? 'player';
    const targetId = player.canonical.uuid ?? player.canonical.name;
    threat = {
      id: `adapter-threat:${epochPart}:${event.seq}`,
      kind: 'player-death',
      priority,
      target: {
        ...(targetId !== undefined ? { id: targetId } : {}),
        name: targetName,
        category: 'player',
      },
      ...(position !== undefined ? { position } : {}),
      ...(role === 'owner' ? { relativeTo: 'owner' } : {}),
      ...(role === 'self' ? { relativeTo: 'self' } : {}),
      confidence,
      observedAt: event.at,
      expiresAt: event.at + threatFreshnessMs,
      source: 'adapter-mod',
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      detail: {
        eventSeq: event.seq,
        actorRole: role,
        ...(dimension !== undefined ? { dimension } : {}),
      },
    };
  }

  return {
    type: event.type,
    category: effectiveCategory,
    known: category !== undefined,
    seq: event.seq,
    at: event.at,
    actorRole: role,
    player: player.ref,
    playerKey: playerRefKey(player.ref) ?? 'unknown',
    signal,
    ...(ownership !== undefined ? { ownership } : {}),
    ...(threat !== undefined ? { threat } : {}),
  };
}

/** Normalizes a page of adapter events, dropping invalid/ignored records. */
export function normalizePlayerActionEvents(
  events: readonly PlayerActionEvent[],
  options: NormalizeActionEventOptions = {},
): readonly NormalizedActionEvent[] {
  const normalized: NormalizedActionEvent[] = [];
  for (const event of events) {
    const item = normalizePlayerActionEvent(event, options);
    if (item !== null) normalized.push(item);
  }
  return normalized;
}

function formatPosition(position: Vec3): string {
  return `${position.x},${position.y},${position.z}`;
}

function describeInventory(inventory: AdapterInventorySummary | null): string {
  if (inventory === null) return 'unavailable';
  if (inventory.summaryOnly) {
    const parts: string[] = [];
    if (inventory.usedSlots !== undefined) {
      parts.push(inventory.totalSlots !== undefined
        ? `${inventory.usedSlots}/${inventory.totalSlots} slots used`
        : `${inventory.usedSlots} slots used`);
    }
    if (inventory.itemCount !== undefined) parts.push(`${inventory.itemCount} items`);
    return parts.length === 0 ? 'summary only' : `summary only (${parts.join(', ')})`;
  }
  const parts: string[] = [`${inventory.slots.length} listed stacks`];
  if (inventory.itemCount !== undefined) parts.push(`${inventory.itemCount} items`);
  return `detailed (${parts.join(', ')})`;
}

function inventoryExposureOf(inventory: AdapterInventorySummary | null): InventoryExposure {
  if (inventory === null) return 'unavailable';
  return inventory.summaryOnly ? 'summary-only' : 'detailed';
}

function describeStack(stack: AdapterItemStack | null): string {
  if (stack === null) return 'empty';
  return `${stack.id} x${stack.count}`;
}

export function summarizeSnapshotPayload(payload: SnapshotSignalPayload): string {
  const name = payload.player.name ?? payload.player.uuid ?? 'unknown';
  const maxHealth = payload.maxHealth === undefined ? '' : `/${payload.maxHealth}`;
  const riding = payload.vehicle === null ? '' : `, riding ${payload.vehicle.type}`;
  const sleeping = payload.sleeping ? ', sleeping' : '';
  const offhand = payload.offhand === undefined || payload.offhand === null
    ? ''
    : `, offhand ${describeStack(payload.offhand)}`;
  const armor = payload.armor
    .map((piece) => `${piece.slot}:${piece.id}`)
    .join(',');
  return `${payload.role} ${name} at ${formatPosition(payload.position)} in ${payload.dimension}: `
    + `health ${payload.health}${maxHealth}, food ${payload.food}, saturation ${payload.saturation}, `
    + `xp ${payload.xpLevel}, ${payload.gameMode}${sleeping}${riding}, `
    + `main hand ${describeStack(payload.heldItem)}${offhand}, `
    + `armor [${armor}], inventory ${describeInventory(payload.inventory)}`;
}

/**
 * Normalizes an adapter player snapshot into a player-context signal.
 *
 * Returns `null` for `null`/`undefined` or malformed snapshots; optional
 * fields that the adapter did not provide stay absent/`null` instead of being
 * filled with guesses.
 */
export function normalizePlayerSnapshot(
  snapshot: PlayerSnapshot | null | undefined,
  options: NormalizeSnapshotOptions = {},
): NormalizedSnapshot | null {
  if (!isSnapshotLike(snapshot)) return null;
  const player = readPlayerRef(snapshot.player);
  const position = readVec3(snapshot.position);
  if (player === null || position === undefined) return null;
  const role = matchPlayerRole(player.ref, options.identity);
  const key = playerRefKey(player.ref);
  if (key === null) return null;
  const confidence = clamp01(options.confidence ?? DEFAULT_ADAPTER_SNAPSHOT_CONFIDENCE);
  const freshnessMs = positiveOr(options.snapshotFreshnessMs, DEFAULT_ADAPTER_SNAPSHOT_FRESHNESS_MS);
  const observedAt = snapshot.timestamp.observedAt;
  const inventory = snapshot.inventory;
  const armor: AdapterArmorPiece[] = snapshot.armor.map((piece) => ({ ...piece }));
  const base: Omit<SnapshotSignalPayload, 'summary'> = {
    player: player.ref,
    role,
    position: { x: position.x, y: position.y, z: position.z },
    dimension: snapshot.dimension,
    health: snapshot.health,
    ...(snapshot.maxHealth !== undefined ? { maxHealth: snapshot.maxHealth } : {}),
    food: snapshot.food,
    saturation: snapshot.saturation,
    xpLevel: snapshot.xpLevel,
    gameMode: snapshot.gameMode,
    sleeping: snapshot.sleeping,
    vehicle: snapshot.vehicle,
    selectedHotbarSlot: snapshot.selectedHotbarSlot,
    heldItem: snapshot.heldItem,
    ...(snapshot.offhand !== undefined ? { offhand: snapshot.offhand } : {}),
    armor,
    inventory,
    inventoryExposure: inventoryExposureOf(inventory),
    timestamp: {
      observedAt,
      ...(snapshot.timestamp.serverTime !== undefined ? { serverTime: snapshot.timestamp.serverTime } : {}),
    },
    schemaVersion: snapshot.schemaVersion,
  };
  const summary = summarizeSnapshotPayload({ ...base, summary: '' });
  const payload: SnapshotSignalPayload = { ...base, summary };
  const signal: WorldSignal<SnapshotSignalPayload> = {
    id: `adapter-snapshot:${key}:${observedAt}`,
    kind: 'player-snapshot',
    source: 'adapter-mod',
    at: observedAt,
    confidence,
    freshnessMs,
    payload,
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
    metadata: {
      playerKey: key,
      role,
      inventoryExposure: payload.inventoryExposure,
    },
  };
  return {
    key,
    player: player.ref,
    role,
    observedAt,
    expiresAt: observedAt + freshnessMs,
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
    signal,
    payload,
    summary,
  };
}
