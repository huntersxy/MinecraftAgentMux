/**
 * Wire contract and pure normalization helpers for the compat-mod adapter
 * context bridge (`/context/v1/*`).
 *
 * All paths, versions, envelopes and event limits are centralized here so
 * Java (`compat-mod`) and TypeScript stay aligned. The adapter module only
 * consumes normalized records from `src/ports/context.ts`.
 */
import type {
  AdapterArmorPiece,
  AdapterArmorSlot,
  AdapterBlockRef,
  AdapterCapabilities,
  AdapterContextSupports,
  AdapterContextUnavailableReason,
  AdapterEventBatch,
  AdapterEventCursorOptions,
  AdapterGameMode,
  AdapterInventorySummary,
  AdapterItemStack,
  AdapterPlayerRef,
  AdapterPosition,
  AdapterTimestamp,
  AdapterVehicleRef,
  PlayerActionEvent,
  PlayerSnapshot,
} from '../../ports/context.ts';

/** Contract/schema version carried by every v1 response and normalized record. */
export const COMPAT_CONTEXT_SCHEMA_VERSION = 1;
/** Wire `protocolVersion` is the string `"1"`; normalized capabilities use the number 1. */
export const COMPAT_CONTEXT_PROTOCOL_VERSION = 1;
export const COMPAT_CONTEXT_SOURCE = 'adapter-mod' as const;

/** Adapter HTTP paths, relative to the bridge base URL (e.g. `http://127.0.0.1:25595`). */
export const COMPAT_CONTEXT_CAPABILITIES_PATH = '/context/v1/capabilities';
export const COMPAT_CONTEXT_PLAYERS_PATH = '/context/v1/players';
export const COMPAT_CONTEXT_EVENTS_PATH = '/context/v1/events';

export const COMPAT_CONTEXT_CAPABILITY_SNAPSHOT = 'player.snapshot';
export const COMPAT_CONTEXT_CAPABILITY_EVENTS = 'player.events';

export const COMPAT_CONTEXT_DEFAULT_EVENT_LIMIT = 100;
export const COMPAT_CONTEXT_DEFAULT_MAX_EVENT_LIMIT = 500;

/** Environment fallbacks, checked after an explicit `baseUrl` and `discover()`. */
export const COMPAT_CONTEXT_ENV_URL = 'MC_AGENT_ADAPTER_CONTEXT_URL';
export const COMPAT_CONTEXT_ENV_LUA_URL = 'MC_AGENT_LUA_URL';
export const COMPAT_CONTEXT_ENV_LUA_PORT = 'MC_AGENT_LUA_PORT';

const MAX_SEQUENCE = Number.MAX_SAFE_INTEGER - 1;
const MAX_FIELD_LENGTH = 4096;
const MAX_PLAYER_NAME_LENGTH = 32;
const MAX_ITEM_SLOT = 4096;

export interface AdapterParseSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export interface AdapterParseFailure {
  readonly ok: false;
  readonly reason: Extract<AdapterContextUnavailableReason, 'invalid-response' | 'unsupported-version'>;
}

export type AdapterParseResult<T> = AdapterParseSuccess<T> | AdapterParseFailure;

export interface AdapterEmptyBatchOptions {
  readonly epoch?: string;
  readonly hasMore?: boolean;
}

interface OptionalIntField {
  readonly ok: boolean;
  readonly value: number | undefined;
}

interface OptionalStringField {
  readonly ok: boolean;
  readonly value: string | undefined;
}

interface ParsedItemFields {
  readonly id: string;
  readonly count: number;
  readonly slot: number | undefined;
  readonly name: string | undefined;
  readonly damage: number | undefined;
  readonly maxDamage: number | undefined;
}

interface ParsedItemResult {
  readonly ok: boolean;
  readonly item: AdapterItemStack | null;
}

interface ParsedArmorResult {
  readonly ok: boolean;
  readonly piece: AdapterArmorPiece | null;
}

interface ParsedVehicleResult {
  readonly ok: boolean;
  readonly vehicle: AdapterVehicleRef | null;
}

interface ParsedBlockResult {
  readonly ok: boolean;
  readonly block: AdapterBlockRef | null;
}

interface ParsedInventoryResult {
  readonly ok: boolean;
  readonly inventory: AdapterInventorySummary | null;
}

type JsonRecord = Record<string, unknown>;

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_FIELD_LENGTH) return null;
  return text;
}

function readNonNegativeFinite(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

function readNonNegativeInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function readPositiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return null;
  return value;
}

function readIntegerInRange(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

function readSequenceNumber(value: unknown): number | null {
  const parsed = readNonNegativeInteger(value);
  return parsed !== null && parsed <= MAX_SEQUENCE ? parsed : null;
}

function readOptionalIntField(record: JsonRecord, key: string, min: number, max: number): OptionalIntField {
  const raw = record[key];
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  const parsed = readIntegerInRange(raw, min, max);
  return parsed === null ? { ok: false, value: undefined } : { ok: true, value: parsed };
}

function readOptionalStringField(record: JsonRecord, key: string): OptionalStringField {
  const raw = record[key];
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  const parsed = readNonEmptyString(raw);
  return parsed === null ? { ok: false, value: undefined } : { ok: true, value: parsed };
}

function parseEpochMs(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length === 0) return null;
  if (/^\d+$/u.test(text)) {
    const numeric = Number(text);
    return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parseAdapterTimestamp(value: unknown, fallbackObservedAt: number | null = null): AdapterTimestamp | null {
  if (isJsonRecord(value)) {
    const observedRaw = value['observedAt'];
    const observedAt = observedRaw === undefined || observedRaw === null
      ? fallbackObservedAt
      : parseEpochMs(observedRaw);
    if (observedAt === null) return null;
    const serverRaw = value['serverTime'];
    if (serverRaw === undefined || serverRaw === null) return { observedAt };
    const serverTime = parseEpochMs(serverRaw);
    if (serverTime === null) return null;
    return { serverTime, observedAt };
  }
  if (value === undefined || value === null) {
    return fallbackObservedAt === null ? null : { observedAt: fallbackObservedAt };
  }
  const scalar = parseEpochMs(value);
  return scalar === null ? null : { observedAt: scalar };
}

export function normalizePlayerUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  const canonical = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
  const compact = /^[0-9a-f]{32}$/u;
  if (compact.test(text)) {
    return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
  }
  return canonical.test(text) ? text : null;
}

export function normalizePlayerName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (name === '.' || name === '..') return null;
  if (!/^[A-Za-z0-9_.-]{1,32}$/u.test(name)) return null;
  if (name.length > MAX_PLAYER_NAME_LENGTH) return null;
  return name;
}

/** Validates and normalizes a caller- or wire-supplied player reference. */
export function normalizePlayerRef(value: unknown): AdapterPlayerRef | null {
  if (!isJsonRecord(value)) return null;
  const uuid = normalizePlayerUuid(value['uuid']);
  const name = normalizePlayerName(value['name']);
  if (uuid === null && name === null) return null;
  return {
    ...(uuid !== null ? { uuid } : {}),
    ...(name !== null ? { name } : {}),
  };
}

function mergePlayerRefs(primary: AdapterPlayerRef | null, fallback: AdapterPlayerRef | null): AdapterPlayerRef | null {
  const uuid = primary?.uuid ?? fallback?.uuid;
  const name = primary?.name ?? fallback?.name;
  if (uuid === undefined && name === undefined) return null;
  return {
    ...(uuid !== undefined ? { uuid } : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

/** Path segment for `/players/{ref}/snapshot`: UUID when valid, otherwise name. */
export function compatPlayerRefSegment(ref: AdapterPlayerRef): string | null {
  const normalized = normalizePlayerRef(ref);
  if (normalized === null) return null;
  return normalized.uuid ?? normalized.name ?? null;
}

export function parseAdapterPosition(value: unknown): AdapterPosition | null {
  if (!isJsonRecord(value)) return null;
  const x = readFiniteNumber(value['x']);
  const y = readFiniteNumber(value['y']);
  const z = readFiniteNumber(value['z']);
  if (x === null || y === null || z === null) return null;
  return { x, y, z };
}

function parseItemFields(record: JsonRecord, readNumericSlot: boolean): { readonly ok: boolean; readonly fields: ParsedItemFields | null } {
  const idRaw = record['id'] ?? record['item'] ?? record['itemId'];
  const countRaw = record['count'];
  const id = readNonEmptyString(idRaw);
  if (id === null) {
    if (countRaw === undefined || countRaw === null || countRaw === 0) {
      return { ok: true, fields: null };
    }
    return { ok: false, fields: null };
  }
  if (id === 'minecraft:air' || id === 'air') {
    return { ok: true, fields: null };
  }
  let count = 1;
  if (countRaw !== undefined && countRaw !== null) {
    const parsedCount = readNonNegativeInteger(countRaw);
    if (parsedCount === null) return { ok: false, fields: null };
    if (parsedCount === 0) return { ok: true, fields: null };
    count = parsedCount;
  }
  const name = readOptionalStringField(record, 'name');
  if (!name.ok) return { ok: false, fields: null };
  const damage = readOptionalIntField(record, 'damage', 0, MAX_SEQUENCE);
  if (!damage.ok) return { ok: false, fields: null };
  const maxDamage = readOptionalIntField(record, 'maxDamage', 0, MAX_SEQUENCE);
  if (!maxDamage.ok) return { ok: false, fields: null };
  let slot: number | undefined;
  if (readNumericSlot) {
    const parsedSlot = readOptionalIntField(record, 'slot', 0, MAX_ITEM_SLOT);
    if (!parsedSlot.ok) return { ok: false, fields: null };
    slot = parsedSlot.value;
  }
  return {
    ok: true,
    fields: { id, count, slot, name: name.value, damage: damage.value, maxDamage: maxDamage.value },
  };
}

function toItemStack(fields: ParsedItemFields): AdapterItemStack {
  return {
    id: fields.id,
    count: fields.count,
    ...(fields.slot !== undefined ? { slot: fields.slot } : {}),
    ...(fields.name !== undefined ? { name: fields.name } : {}),
    ...(fields.damage !== undefined ? { damage: fields.damage } : {}),
    ...(fields.maxDamage !== undefined ? { maxDamage: fields.maxDamage } : {}),
  };
}

function parseItemStack(value: unknown): ParsedItemResult {
  if (value === undefined || value === null) return { ok: true, item: null };
  if (!isJsonRecord(value)) return { ok: false, item: null };
  const parsed = parseItemFields(value, true);
  if (!parsed.ok) return { ok: false, item: null };
  return { ok: true, item: parsed.fields === null ? null : toItemStack(parsed.fields) };
}

function parseArmorSlot(value: unknown): AdapterArmorSlot | null {
  if (typeof value !== 'string') return null;
  const slot = value.trim().toLowerCase();
  if (slot === 'feet' || slot === 'legs' || slot === 'chest' || slot === 'head') return slot;
  return null;
}

function parseArmorPiece(value: unknown): ParsedArmorResult {
  if (!isJsonRecord(value)) return { ok: false, piece: null };
  const slot = parseArmorSlot(value['slot']);
  if (slot === null) return { ok: false, piece: null };
  const parsed = parseItemFields(value, false);
  if (!parsed.ok) return { ok: false, piece: null };
  if (parsed.fields === null) return { ok: true, piece: null };
  const fields = parsed.fields;
  return {
    ok: true,
    piece: {
      slot,
      id: fields.id,
      count: fields.count,
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.damage !== undefined ? { damage: fields.damage } : {}),
      ...(fields.maxDamage !== undefined ? { maxDamage: fields.maxDamage } : {}),
    },
  };
}

function parseVehicle(value: unknown): ParsedVehicleResult {
  if (value === undefined || value === null) return { ok: true, vehicle: null };
  if (typeof value === 'string') {
    const type = readNonEmptyString(value);
    return type === null ? { ok: false, vehicle: null } : { ok: true, vehicle: { type } };
  }
  if (!isJsonRecord(value)) return { ok: false, vehicle: null };
  const type = readNonEmptyString(value['type']) ?? readNonEmptyString(value['id']);
  if (type === null) return { ok: false, vehicle: null };
  const id = readOptionalStringField(value, 'id');
  if (!id.ok) return { ok: false, vehicle: null };
  const name = readOptionalStringField(value, 'name');
  if (!name.ok) return { ok: false, vehicle: null };
  return {
    ok: true,
    vehicle: {
      type,
      ...(id.value !== undefined ? { id: id.value } : {}),
      ...(name.value !== undefined ? { name: name.value } : {}),
    },
  };
}

function parseBlockRef(value: unknown, eventDimension: string | undefined): ParsedBlockResult {
  if (value === undefined || value === null) return { ok: true, block: null };
  if (!isJsonRecord(value)) return { ok: false, block: null };
  const position = parseAdapterPosition(value);
  if (position === null) return { ok: false, block: null };
  const idRaw = value['id'] ?? value['name'] ?? value['block'] ?? value['blockId'];
  let id: string | undefined;
  if (idRaw !== undefined && idRaw !== null) {
    const parsedId = readNonEmptyString(idRaw);
    if (parsedId === null) return { ok: false, block: null };
    id = parsedId;
  }
  const rawDimension = value['dimension'];
  let dimension = eventDimension;
  if (rawDimension !== undefined && rawDimension !== null) {
    const parsedDimension = readNonEmptyString(rawDimension);
    if (parsedDimension === null) return { ok: false, block: null };
    dimension = parsedDimension;
  }
  return {
    ok: true,
    block: {
      ...position,
      ...(id !== undefined ? { id } : {}),
      ...(dimension !== undefined ? { dimension } : {}),
    },
  };
}

function parseInventory(value: unknown): ParsedInventoryResult {
  if (value === undefined || value === null) return { ok: true, inventory: null };
  if (!isJsonRecord(value)) return { ok: false, inventory: null };
  const summaryRaw = value['summaryOnly'];
  let summaryOnly = false;
  if (summaryRaw !== undefined && summaryRaw !== null) {
    if (typeof summaryRaw !== 'boolean') return { ok: false, inventory: null };
    summaryOnly = summaryRaw;
  } else if (typeof value['complete'] === 'boolean') {
    summaryOnly = !value['complete'];
  }
  const slotsRaw = value['slots'] ?? value['items'];
  const slots: AdapterItemStack[] = [];
  if (slotsRaw === undefined || slotsRaw === null) {
    if (!summaryOnly) return { ok: false, inventory: null };
  } else {
    if (!isUnknownArray(slotsRaw)) return { ok: false, inventory: null };
    for (const entry of slotsRaw) {
      if (entry === undefined || entry === null) continue;
      const parsed = parseItemStack(entry);
      if (!parsed.ok) return { ok: false, inventory: null };
      if (parsed.item !== null) slots.push(parsed.item);
    }
  }
  const totalSlots = readOptionalIntField(value, 'totalSlots', 0, MAX_ITEM_SLOT);
  if (!totalSlots.ok) return { ok: false, inventory: null };
  const usedSlots = readOptionalIntField(value, 'usedSlots', 0, MAX_ITEM_SLOT);
  if (!usedSlots.ok) return { ok: false, inventory: null };
  const itemCount = readOptionalIntField(value, 'itemCount', 0, MAX_SEQUENCE);
  if (!itemCount.ok) return { ok: false, inventory: null };
  return {
    ok: true,
    inventory: {
      summaryOnly,
      slots,
      ...(totalSlots.value !== undefined ? { totalSlots: totalSlots.value } : {}),
      ...(usedSlots.value !== undefined ? { usedSlots: usedSlots.value } : {}),
      ...(itemCount.value !== undefined ? { itemCount: itemCount.value } : {}),
    },
  };
}

function parseGameMode(value: unknown): AdapterGameMode | null {
  if (typeof value !== 'string') return null;
  const mode = value.trim().toLowerCase();
  if (mode === 'survival' || mode === 'creative' || mode === 'adventure' || mode === 'spectator' || mode === 'unknown') {
    return mode;
  }
  return null;
}

function parseEventType(value: unknown): string | null {
  const text = readNonEmptyString(value);
  if (text === null || text.length > 128) return null;
  return /^[A-Za-z][A-Za-z0-9_.:-]*$/u.test(text) ? text : null;
}

function checkEnvelope(record: JsonRecord): AdapterParseFailure | null {
  const schema = record['schemaVersion'];
  if (typeof schema !== 'number' || !Number.isInteger(schema) || schema < 1) {
    return { ok: false, reason: 'invalid-response' };
  }
  if (schema !== COMPAT_CONTEXT_SCHEMA_VERSION) {
    return { ok: false, reason: 'unsupported-version' };
  }
  if (record['ok'] !== undefined && record['ok'] !== true) {
    return { ok: false, reason: 'invalid-response' };
  }
  if (record['error'] !== undefined) {
    return { ok: false, reason: 'invalid-response' };
  }
  if (record['source'] !== COMPAT_CONTEXT_SOURCE) {
    return { ok: false, reason: 'invalid-response' };
  }
  return null;
}

function parseProtocolVersion(raw: unknown): number | 'invalid' | 'unsupported' {
  let value: number | null = null;
  if (typeof raw === 'number') {
    value = Number.isSafeInteger(raw) ? raw : null;
  } else if (typeof raw === 'string' && /^\d+$/u.test(raw.trim())) {
    const numeric = Number(raw.trim());
    value = Number.isSafeInteger(numeric) ? numeric : null;
  }
  if (value === null || value < 1) return 'invalid';
  return value === COMPAT_CONTEXT_PROTOCOL_VERSION ? value : 'unsupported';
}

function parseEventCursor(record: JsonRecord): { readonly ok: boolean; readonly cursor: AdapterEventCursorOptions | null } {
  const raw = record['eventCursor'];
  if (raw === undefined || raw === null) {
    return { ok: true, cursor: { firstSeq: 1 } };
  }
  if (!isJsonRecord(raw)) return { ok: false, cursor: null };
  let firstSeq = 1;
  const firstRaw = raw['firstSeq'];
  if (firstRaw !== undefined && firstRaw !== null) {
    const parsed = readSequenceNumber(firstRaw);
    if (parsed === null) return { ok: false, cursor: null };
    firstSeq = parsed;
  }
  const latestRaw = raw['latestSeq'];
  let latestSeq: number | undefined;
  if (latestRaw !== undefined && latestRaw !== null) {
    const parsed = readSequenceNumber(latestRaw);
    if (parsed === null) return { ok: false, cursor: null };
    latestSeq = parsed;
  }
  const maxRaw = raw['maxLimit'];
  let maxLimit: number | undefined;
  if (maxRaw !== undefined && maxRaw !== null) {
    const parsed = readPositiveInteger(maxRaw);
    if (parsed === null) return { ok: false, cursor: null };
    maxLimit = parsed;
  }
  return {
    ok: true,
    cursor: {
      firstSeq,
      ...(latestSeq !== undefined ? { latestSeq } : {}),
      ...(maxLimit !== undefined ? { maxLimit } : {}),
    },
  };
}

function parseSupports(record: JsonRecord): AdapterContextSupports | undefined {
  const raw = record['supports'];
  if (!isJsonRecord(raw)) return undefined;
  const supports: {
    snapshot?: boolean;
    events?: boolean;
    inventory?: boolean;
    exposeInventory?: boolean;
    worldAttribution?: boolean;
    allowlistConfigured?: boolean;
    eventBufferSize?: number;
  } = {};
  if (typeof raw['snapshot'] === 'boolean') supports.snapshot = raw['snapshot'];
  if (typeof raw['events'] === 'boolean') supports.events = raw['events'];
  if (typeof raw['inventory'] === 'boolean') supports.inventory = raw['inventory'];
  if (typeof raw['exposeInventory'] === 'boolean') supports.exposeInventory = raw['exposeInventory'];
  if (typeof raw['worldAttribution'] === 'boolean') supports.worldAttribution = raw['worldAttribution'];
  if (typeof raw['allowlistConfigured'] === 'boolean') supports.allowlistConfigured = raw['allowlistConfigured'];
  const bufferSize = readNonNegativeInteger(raw['eventBufferSize']);
  if (bufferSize !== null) supports.eventBufferSize = bufferSize;
  return supports;
}

/** Validates `GET /context/v1/capabilities` and normalizes it to the port contract. */
export function parseCompatCapabilities(data: unknown): AdapterParseResult<AdapterCapabilities> {
  if (!isJsonRecord(data)) return { ok: false, reason: 'invalid-response' };
  const envelopeFailure = checkEnvelope(data);
  if (envelopeFailure !== null) return envelopeFailure;

  const protocol = parseProtocolVersion(data['protocolVersion']);
  if (protocol === 'invalid') return { ok: false, reason: 'invalid-response' };
  if (protocol === 'unsupported') return { ok: false, reason: 'unsupported-version' };

  const modVersion = readNonEmptyString(data['modVersion']);
  if (modVersion === null) return { ok: false, reason: 'invalid-response' };
  const adapter = readOptionalStringField(data, 'adapter');
  if (!adapter.ok) return { ok: false, reason: 'invalid-response' };
  const eventEpoch = readOptionalStringField(data, 'eventEpoch');
  if (!eventEpoch.ok) return { ok: false, reason: 'invalid-response' };

  const rawCapabilities = data['capabilities'];
  if (!isUnknownArray(rawCapabilities)) return { ok: false, reason: 'invalid-response' };
  const capabilities: string[] = [];
  const seen = new Set<string>();
  for (const tokenRaw of rawCapabilities) {
    const token = readNonEmptyString(tokenRaw);
    if (token === null || token.length > 128) continue;
    if (!seen.has(token)) {
      seen.add(token);
      capabilities.push(token);
    }
  }

  const cursorResult = parseEventCursor(data);
  if (!cursorResult.ok || cursorResult.cursor === null) return { ok: false, reason: 'invalid-response' };

  let eventTypes: string[] | undefined;
  const rawEventTypes = data['eventTypes'];
  if (rawEventTypes !== undefined && rawEventTypes !== null) {
    if (!isUnknownArray(rawEventTypes)) return { ok: false, reason: 'invalid-response' };
    eventTypes = [];
    for (const typeRaw of rawEventTypes) {
      const type = parseEventType(typeRaw);
      if (type !== null) eventTypes.push(type);
    }
  }
  const supports = parseSupports(data);

  return {
    ok: true,
    value: {
      schemaVersion: COMPAT_CONTEXT_SCHEMA_VERSION,
      source: COMPAT_CONTEXT_SOURCE,
      protocolVersion: protocol,
      modVersion,
      ...(adapter.value !== undefined ? { adapter: adapter.value } : {}),
      capabilities,
      ...(eventEpoch.value !== undefined ? { eventEpoch: eventEpoch.value } : {}),
      eventCursor: cursorResult.cursor,
      ...(eventTypes !== undefined ? { eventTypes } : {}),
      ...(supports !== undefined ? { supports } : {}),
    },
  };
}

/** Validates `GET /context/v1/players/{ref}/snapshot` and normalizes it. */
export function parseCompatSnapshot(
  data: unknown,
  requestedPlayer: AdapterPlayerRef,
): AdapterParseResult<PlayerSnapshot> {
  if (!isJsonRecord(data)) return { ok: false, reason: 'invalid-response' };
  const envelopeFailure = checkEnvelope(data);
  if (envelopeFailure !== null) return envelopeFailure;

  let responsePlayer: AdapterPlayerRef | null = null;
  const rawPlayer = data['player'];
  if (rawPlayer !== undefined && rawPlayer !== null) {
    responsePlayer = normalizePlayerRef(rawPlayer);
    if (responsePlayer === null) return { ok: false, reason: 'invalid-response' };
  }
  const player = mergePlayerRefs(responsePlayer, normalizePlayerRef(requestedPlayer));
  if (player === null) return { ok: false, reason: 'invalid-response' };

  const position = parseAdapterPosition(data['position']);
  if (position === null) return { ok: false, reason: 'invalid-response' };
  const dimension = readNonEmptyString(data['dimension']);
  if (dimension === null) return { ok: false, reason: 'invalid-response' };
  const health = readNonNegativeFinite(data['health']);
  if (health === null) return { ok: false, reason: 'invalid-response' };
  const maxHealth = readNonNegativeFinite(data['maxHealth']);
  if (data['maxHealth'] !== undefined && data['maxHealth'] !== null && maxHealth === null) {
    return { ok: false, reason: 'invalid-response' };
  }
  const food = readIntegerInRange(data['food'], 0, 20);
  if (food === null) return { ok: false, reason: 'invalid-response' };
  const saturation = readNonNegativeFinite(data['saturation']);
  if (saturation === null) return { ok: false, reason: 'invalid-response' };
  const xpLevel = readNonNegativeInteger(data['xpLevel']);
  if (xpLevel === null) return { ok: false, reason: 'invalid-response' };
  const gameMode = parseGameMode(data['gameMode']);
  if (gameMode === null) return { ok: false, reason: 'invalid-response' };

  let sleeping = false;
  const sleepingRaw = data['sleeping'];
  if (sleepingRaw !== undefined && sleepingRaw !== null) {
    if (typeof sleepingRaw !== 'boolean') return { ok: false, reason: 'invalid-response' };
    sleeping = sleepingRaw;
  }

  const vehicleResult = parseVehicle(data['vehicle']);
  if (!vehicleResult.ok) return { ok: false, reason: 'invalid-response' };
  const selectedHotbarSlot = readIntegerInRange(data['selectedHotbarSlot'], 0, 8);
  if (selectedHotbarSlot === null) return { ok: false, reason: 'invalid-response' };

  const heldItemResult = parseItemStack(data['heldItem']);
  if (!heldItemResult.ok) return { ok: false, reason: 'invalid-response' };
  const offhandResult = parseItemStack(data['offhand']);
  if (!offhandResult.ok) return { ok: false, reason: 'invalid-response' };

  const armor: AdapterArmorPiece[] = [];
  const armorRaw = data['armor'];
  if (armorRaw !== undefined && armorRaw !== null) {
    if (!isUnknownArray(armorRaw)) return { ok: false, reason: 'invalid-response' };
    for (const entry of armorRaw) {
      if (entry === undefined || entry === null) continue;
      const parsedPiece = parseArmorPiece(entry);
      if (!parsedPiece.ok) return { ok: false, reason: 'invalid-response' };
      if (parsedPiece.piece !== null) armor.push(parsedPiece.piece);
    }
  }

  const inventoryResult = parseInventory(data['inventory']);
  if (!inventoryResult.ok) return { ok: false, reason: 'invalid-response' };

  const atFallback = parseEpochMs(data['at']);
  const timestamp = parseAdapterTimestamp(data['timestamp'], atFallback);
  if (timestamp === null) return { ok: false, reason: 'invalid-response' };

  return {
    ok: true,
    value: {
      schemaVersion: COMPAT_CONTEXT_SCHEMA_VERSION,
      source: COMPAT_CONTEXT_SOURCE,
      player,
      position,
      dimension,
      health,
      ...(maxHealth !== null ? { maxHealth } : {}),
      food,
      saturation,
      xpLevel,
      gameMode,
      sleeping,
      vehicle: vehicleResult.vehicle,
      selectedHotbarSlot,
      heldItem: heldItemResult.item,
      offhand: offhandResult.item,
      armor,
      inventory: inventoryResult.inventory,
      timestamp,
    },
  };
}

function parsePlayerEvent(value: unknown): PlayerActionEvent | null {
  if (!isJsonRecord(value)) return null;
  const seq = readSequenceNumber(value['seq']);
  if (seq === null) return null;
  const at = parseEpochMs(value['at']);
  if (at === null) return null;
  const type = parseEventType(value['type']);
  if (type === null) return null;
  const player = normalizePlayerRef(value['player']);
  if (player === null) return null;

  const dimension = readOptionalStringField(value, 'dimension');
  if (!dimension.ok) return null;

  let position: AdapterPosition | undefined;
  const rawPosition = value['position'];
  if (rawPosition !== undefined && rawPosition !== null) {
    const parsedPosition = parseAdapterPosition(rawPosition);
    if (parsedPosition === null) return null;
    position = parsedPosition;
  }

  const blockResult = parseBlockRef(value['block'], dimension.value);
  if (!blockResult.ok) return null;
  const itemResult = parseItemStack(value['item']);
  if (!itemResult.ok) return null;

  let payload: Readonly<Record<string, unknown>> | undefined;
  const rawPayload = value['payload'];
  if (rawPayload !== undefined && rawPayload !== null) {
    if (!isJsonRecord(rawPayload)) return null;
    payload = rawPayload;
  }

  return {
    schemaVersion: COMPAT_CONTEXT_SCHEMA_VERSION,
    source: COMPAT_CONTEXT_SOURCE,
    seq,
    at,
    type,
    player,
    ...(dimension.value !== undefined ? { dimension: dimension.value } : {}),
    ...(position !== undefined ? { position } : {}),
    ...(blockResult.block !== null ? { block: blockResult.block } : {}),
    ...(itemResult.item !== null ? { item: itemResult.item } : {}),
    ...(payload !== undefined ? { payload } : {}),
  };
}

/**
 * Validates `GET /context/v1/events` and normalizes it.
 *
 * `since` is inclusive: events with `seq < since` or malformed events are
 * dropped; the result is ordered by ascending `seq` with duplicates removed.
 * `nextSeq` is always the next expected sequence number (`last returned seq + 1`,
 * or the echoed cursor for an empty page), never behind the requested cursor
 * within one epoch.
 */
export function parseCompatEventBatch(
  data: unknown,
  since: number,
  requestedLimit: number,
): AdapterParseResult<AdapterEventBatch> {
  if (!isJsonRecord(data)) return { ok: false, reason: 'invalid-response' };
  const envelopeFailure = checkEnvelope(data);
  if (envelopeFailure !== null) return envelopeFailure;

  const rawEvents = data['events'];
  if (!isUnknownArray(rawEvents)) return { ok: false, reason: 'invalid-response' };

  const validEvents: PlayerActionEvent[] = [];
  for (const rawEvent of rawEvents) {
    const event = parsePlayerEvent(rawEvent);
    if (event === null) continue;
    if (event.seq < since) continue;
    validEvents.push(event);
  }
  validEvents.sort((left, right) => left.seq - right.seq);
  const deduped: PlayerActionEvent[] = [];
  for (const event of validEvents) {
    const previous = deduped[deduped.length - 1];
    if (previous?.seq === event.seq) continue;
    deduped.push(event);
  }

  const limit = Math.max(1, Math.min(requestedLimit, MAX_SEQUENCE));
  const truncatedByLimit = deduped.length > limit;
  const events = truncatedByLimit ? deduped.slice(0, limit) : deduped;
  const lastKept = events.length > 0 ? events[events.length - 1] : undefined;
  const maxKeptSeq = lastKept?.seq;

  const epoch = readOptionalStringField(data, 'epoch');
  if (!epoch.ok) return { ok: false, reason: 'invalid-response' };
  const latest = readOptionalIntField(data, 'latestSeq', 0, MAX_SEQUENCE);
  if (!latest.ok) return { ok: false, reason: 'invalid-response' };
  const earliest = readOptionalIntField(data, 'earliestSeq', 0, MAX_SEQUENCE);
  if (!earliest.ok) return { ok: false, reason: 'invalid-response' };

  let hasMore: boolean | undefined;
  const hasMoreRaw = data['hasMore'];
  if (hasMoreRaw !== undefined && hasMoreRaw !== null) {
    if (typeof hasMoreRaw !== 'boolean') return { ok: false, reason: 'invalid-response' };
    hasMore = hasMoreRaw;
  }
  let truncated: boolean | undefined;
  const truncatedRaw = data['truncated'];
  if (truncatedRaw !== undefined && truncatedRaw !== null) {
    if (typeof truncatedRaw !== 'boolean') return { ok: false, reason: 'invalid-response' };
    truncated = truncatedRaw;
  }

  let serverNext: number | undefined;
  const rawNext = data['nextSeq'];
  if (rawNext !== undefined && rawNext !== null) {
    const parsedNext = readSequenceNumber(rawNext);
    if (parsedNext === null) return { ok: false, reason: 'invalid-response' };
    serverNext = parsedNext;
  }

  let nextSeq: number;
  if (truncatedByLimit && maxKeptSeq !== undefined) {
    nextSeq = maxKeptSeq + 1;
    hasMore = true;
  } else if (maxKeptSeq !== undefined) {
    const fallback = maxKeptSeq + 1;
    const latestBound = latest.value !== undefined ? latest.value + 1 : MAX_SEQUENCE;
    nextSeq = serverNext !== undefined && serverNext >= fallback && serverNext <= latestBound
      ? serverNext
      : fallback;
  } else {
    const latestBound = latest.value !== undefined ? latest.value + 1 : MAX_SEQUENCE;
    nextSeq = serverNext !== undefined && serverNext >= since && serverNext <= latestBound
      ? serverNext
      : since;
  }

  return {
    ok: true,
    value: {
      schemaVersion: COMPAT_CONTEXT_SCHEMA_VERSION,
      source: COMPAT_CONTEXT_SOURCE,
      events,
      nextSeq,
      ...(hasMore !== undefined ? { hasMore } : {}),
      ...(epoch.value !== undefined ? { epoch: epoch.value } : {}),
      ...(latest.value !== undefined ? { latestSeq: latest.value } : {}),
      ...(earliest.value !== undefined ? { earliestSeq: earliest.value } : {}),
      ...(truncated !== undefined ? { truncated } : {}),
    },
  };
}

/** Stable empty batch used for unavailable/unsupported/error reads. */
export function createCompatEmptyBatch(nextSeq: number, options: AdapterEmptyBatchOptions = {}): AdapterEventBatch {
  const safeNext = Number.isSafeInteger(nextSeq) && nextSeq >= 0 ? nextSeq : 0;
  return {
    schemaVersion: COMPAT_CONTEXT_SCHEMA_VERSION,
    source: COMPAT_CONTEXT_SOURCE,
    events: [],
    nextSeq: safeNext,
    hasMore: options.hasMore ?? false,
    ...(options.epoch !== undefined ? { epoch: options.epoch } : {}),
  };
}

/**
 * Normalizes an adapter base URL: http(s) only, no credentials/query/hash,
 * no trailing slash. A legacy trailing `/lua` path is removed because the
 * context endpoints live at the bridge root.
 */
export function normalizeCompatContextBaseUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text.length === 0 || text.length > MAX_FIELD_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.hostname.length === 0) return null;
  if (parsed.username.length > 0 || parsed.password.length > 0) return null;
  parsed.search = '';
  parsed.hash = '';
  let pathname = parsed.pathname.replace(/\/+$/u, '');
  if (pathname.toLowerCase().endsWith('/lua')) pathname = pathname.slice(0, -4);
  parsed.pathname = pathname;
  return parsed.toString().replace(/\/+$/u, '');
}

/** Builds `/context/v1/players/{ref}/snapshot` for a validated reference. */
export function compatSnapshotPath(ref: string): string {
  return `${COMPAT_CONTEXT_PLAYERS_PATH}/${encodeURIComponent(ref)}/snapshot`;
}

/** Builds `/context/v1/events?since=...&limit=...`. */
export function compatEventsPath(since: number, limit: number): string {
  const params = new URLSearchParams();
  params.set('since', String(since));
  params.set('limit', String(limit));
  return `${COMPAT_CONTEXT_EVENTS_PATH}?${params.toString()}`;
}
