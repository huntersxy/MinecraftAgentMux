/**
 * Pure guards and normalizers for untyped backend data.
 *
 * No I/O, no clock, no globals: every helper is a deterministic projection of
 * `unknown` values into the structural views used by the idle module.
 */
import type {
  IdleBlockView,
  IdleEntityView,
  IdleInventoryView,
  IdleItemView,
  IdleJsonRecord,
  IdleState,
  IdleVec3,
} from './types.ts';

export function isRecord(value: unknown): value is IdleJsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = toFiniteNumber(value);
  if (n === null) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Stable text projection for scalar JSON values. */
export function toText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return fallback;
}

export function toNullableText(value: unknown): string | null {
  const text = toText(value, '').trim();
  return text === '' ? null : text;
}

export function toKey(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

export function readVec3(value: unknown): IdleVec3 | null {
  if (!isRecord(value)) return null;
  const x = toFiniteNumber(value['x']);
  const y = toFiniteNumber(value['y']);
  const z = toFiniteNumber(value['z']);
  if (x === null || y === null || z === null) return null;
  return { x, y, z };
}

export function readVec3XZ(value: unknown): IdleVec3 | null {
  if (!isRecord(value)) return null;
  const x = toFiniteNumber(value['x']);
  const z = toFiniteNumber(value['z']);
  if (x === null || z === null) return null;
  return { x, y: toFiniteNumber(value['y']) ?? 0, z };
}

export function errorMessage(error: unknown, fallback = 'unknown error'): string {
  if (error instanceof Error && error.message !== '') return error.message;
  if (isRecord(error)) {
    const message = error['message'];
    if (typeof message === 'string' && message !== '') return message;
  }
  return toText(error, fallback) || fallback;
}

export function readIdleState(value: unknown): IdleState {
  const record = isRecord(value) ? value : {};
  const game = isRecord(record['game']) ? record['game'] : {};
  const time = isRecord(record['time']) ? record['time'] : null;
  const weather = isRecord(record['weather']) ? record['weather'] : null;
  const position = readVec3(record['position']);
  const blockPosition = readVec3(record['blockPosition'])
    ?? (position
      ? { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) }
      : null);
  const dimensionRaw = typeof game['dimension'] === 'string'
    ? game['dimension']
    : (typeof record['dimension'] === 'string' ? record['dimension'] : '');
  const gameModeRaw = typeof game['gameMode'] === 'string'
    ? game['gameMode']
    : (typeof record['gameMode'] === 'string' ? record['gameMode'] : '');
  const thunderState = weather ? toFiniteNumber(weather['thunderState']) : null;
  const isDayRaw = time ? time['isDay'] : undefined;
  const playersRaw: unknown = record['players'];
  const players = Array.isArray(playersRaw)
    ? playersRaw.filter((player): player is string => typeof player === 'string')
    : [];
  return {
    connected: record['connected'] !== false,
    inWorld: record['inWorld'] !== false,
    dead: record['dead'] === true,
    sleeping: record['isSleeping'] === true,
    inWater: record['inWater'] === true,
    username: toText(record['username']),
    position,
    blockPosition,
    health: toFiniteNumber(record['health']) ?? 20,
    food: toFiniteNumber(record['food']) ?? 20,
    oxygen: toFiniteNumber(record['oxygen']) ?? 20,
    dimension: dimensionRaw.trim().toLowerCase(),
    gameMode: gameModeRaw.trim().toLowerCase(),
    isDay: typeof isDayRaw === 'boolean' ? isDayRaw : null,
    isRaining: weather?.['isRaining'] === true,
    thundering: thunderState !== null && thunderState > 0,
    players,
  };
}

export function isNightOrStorm(state: IdleState): boolean {
  return state.isDay === false || state.thundering;
}

export function isOverworldDimension(dimension: string): boolean {
  const dim = dimension.trim().toLowerCase();
  if (dim === '' || dim === 'overworld' || dim === 'minecraft:overworld') return true;
  if (dim === 'end' || dim.endsWith(':end') || dim.includes('the_end') || dim.includes('nether')) return false;
  return !dim.startsWith('minecraft:the_');
}

function readItemList(value: unknown): IdleItemView[] {
  if (!Array.isArray(value)) return [];
  const items: IdleItemView[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    const name = toText(raw['name']).trim();
    if (name === '') continue;
    const countRaw = toFiniteNumber(raw['count']);
    const count = countRaw === null ? 1 : Math.max(0, Math.trunc(countRaw));
    items.push({ name, count });
  }
  return items;
}

export function readInventory(value: unknown): IdleInventoryView {
  const record = isRecord(value) ? value : {};
  const offHandRaw: unknown = record['offHand'] ?? record['offhand'];
  const offHandItem = isRecord(offHandRaw) ? toText(offHandRaw['name']).trim() : '';
  const offHand: IdleItemView | null = offHandItem === ''
    ? null
    : { name: offHandItem, count: toFiniteNumber(isRecord(offHandRaw) ? offHandRaw['count'] : null) ?? 1 };
  const counts: Record<string, number> = {};
  if (isRecord(record['counts'])) {
    for (const [name, rawCount] of Object.entries(record['counts'])) {
      const count = toFiniteNumber(rawCount);
      if (count !== null) counts[name] = count;
    }
  }
  const emptySlots = toFiniteNumber(record['emptySlots']);
  return {
    items: readItemList(record['items']),
    armor: readItemList(record['armor']),
    offHand,
    counts,
    emptySlots: emptySlots === null ? null : Math.max(0, Math.trunc(emptySlots)),
  };
}

export function readEntity(value: unknown): IdleEntityView | null {
  if (!isRecord(value)) return null;
  const rawName = value['name'];
  const rawUsername = value['username'];
  const name = toText(rawName).trim();
  const username = toText(rawUsername).trim();
  if (name === '' && username === '') return null;
  const distance = toFiniteNumber(value['distance']);
  const itemName = toNullableText(value['itemName']);
  return {
    id: value['id'] ?? null,
    name: name || username,
    username,
    type: toText(value['type']).trim().toLowerCase(),
    player: value['player'] === true || value['type'] === 'player',
    position: readVec3(value['position']),
    distance,
    itemName,
    lineOfSight: value['lineOfSight'] !== false,
  };
}

export function readEntities(value: unknown): IdleEntityView[] {
  let rawList: unknown = value;
  if (isRecord(rawList)) {
    const nearby = rawList['nearbyEntities'];
    if (isRecord(nearby)) rawList = nearby['entities'];
    else if (Array.isArray(rawList['entities'])) rawList = rawList['entities'];
  }
  if (!Array.isArray(rawList)) return [];
  const entities: IdleEntityView[] = [];
  for (const raw of rawList) {
    const entity = readEntity(raw);
    if (entity) entities.push(entity);
  }
  entities.sort((a, b) => (a.distance ?? Number.POSITIVE_INFINITY) - (b.distance ?? Number.POSITIVE_INFINITY));
  return entities;
}

export function readBlock(value: unknown): IdleBlockView | null {
  if (!isRecord(value)) return null;
  const name = toText(value['name']).trim().toLowerCase();
  const isAirRaw = value['isAir'];
  return {
    name,
    isAir: isAirRaw === true || name === 'air' || name === 'cave_air' || name === 'void_air',
    solid: value['solid'] !== false,
    boundingBox: typeof value['boundingBox'] === 'string' ? value['boundingBox'] : null,
    x: toFiniteNumber(value['x']),
    y: toFiniteNumber(value['y']),
    z: toFiniteNumber(value['z']),
  };
}

export function readBlocks(value: unknown): (IdleBlockView | null)[] {
  let rawList: unknown = value;
  if (isRecord(rawList) && Array.isArray(rawList['blocks'])) rawList = rawList['blocks'];
  if (!Array.isArray(rawList)) return [];
  return rawList.map((raw) => readBlock(raw));
}

export function readRawBlocks(value: unknown): IdleBlockView[] {
  const blocks: IdleBlockView[] = [];
  for (const block of readBlocks(value)) {
    if (block && block.name !== '') blocks.push(block);
  }
  return blocks;
}

export function entityDistance(entity: IdleEntityView, botPos: IdleVec3 | null): number {
  if (entity.distance !== null && Number.isFinite(entity.distance)) return entity.distance;
  if (entity.position && botPos) {
    return Math.hypot(entity.position.x - botPos.x, entity.position.y - botPos.y, entity.position.z - botPos.z);
  }
  return Number.POSITIVE_INFINITY;
}

export function isPlayerEntity(entity: IdleEntityView): boolean {
  return entity.player || entity.type === 'player' || entity.username !== '';
}

export function isNavigationAccepted(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (isRecord(value) && value['ok'] === false) return false;
  return true;
}

export function navigationTaskId(value: unknown): string | null {
  if (!isNavigationAccepted(value) || !isRecord(value)) return null;
  return toKey(value['taskId']);
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function horizontalDistance(a: IdleVec3, b: IdleVec3): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}
