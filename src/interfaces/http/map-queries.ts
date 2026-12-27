/**
 * Query/parameter parsing and scope normalization helpers for the map HTTP
 * interface. Every helper is pure, validates untrusted inputs strictly, and
 * throws `MapApiArgumentError` (400) with a client-safe message on bad input.
 */
import {
  MAP_MAX_HOTSPOTS,
  MAP_MAX_PIXELS,
  MAP_MIN_PIXELS,
  perceptionScopeKey,
} from '../../modules/perception/index.ts';
import type {
  Affiliation,
  AtlasHotspotStatus,
  Bounds3D,
  InspectHotspotOptions,
  MapHotspotFilter,
  MapHotspotStatus,
  MapHotspotType,
  MapLayerSelector,
  MapSceneRequest,
  Vec2,
  WorldSignalScope,
} from '../../modules/perception/index.ts';
import type { MapScopeSummary } from './map-types.ts';

export const MAX_SCOPE_KEY_LENGTH = 512;
export const MAX_HOTSPOT_ID_LENGTH = 512;
export const MAX_HOTSPOT_LIST_LIMIT = 1000;
export const DEFAULT_HOTSPOT_LIST_LIMIT = 100;

const MAX_FILTER_TEXT_LENGTH = 256;
const MAX_SUBTYPE_LENGTH = 128;
const MAX_SCOPE_LABEL_LENGTH = 200;
const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const HOTSPOT_TYPE_LOOKUP: Readonly<Record<string, MapHotspotType>> = {
  place: 'place',
  feature: 'feature',
  threat: 'threat',
  entity: 'entity',
  hazard: 'hazard',
  route: 'route',
  marker: 'marker',
  other: 'other',
};

const AFFILIATION_LOOKUP: Readonly<Record<string, Affiliation>> = {
  self: 'self',
  owner: 'owner',
  shared: 'shared',
  discovered: 'discovered',
};

const MAP_STATUS_LOOKUP: Readonly<Record<string, MapHotspotStatus>> = {
  active: 'active',
  live: 'live',
};

const ATLAS_STATUS_LOOKUP: Readonly<Record<string, AtlasHotspotStatus>> = {
  active: 'active',
  stale: 'stale',
  archived: 'archived',
  resolved: 'resolved',
};

const LAYER_LOOKUP: Readonly<Record<string, MapLayerSelector>> = {
  terrain: 'terrain',
  coverage: 'coverage',
  places: 'places',
  hotspots: 'hotspots',
  threats: 'threats',
  'live-entities': 'live-entities',
  routes: 'routes',
  overlay: 'overlay',
  realtime: 'realtime',
  grid: 'grid',
};

const SCOPE_HEADERS: readonly string[] = ['x-map-scope-key', 'x-map-scope'];

/** Client-safe argument error (mapped to HTTP 400 `INVALID_ARGS`). */
export class MapApiArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MapApiArgumentError';
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code === undefined) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/** Validates and trims a client-provided canonical scope key. */
export function normalizeScopeKey(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (
    trimmed === ''
    || trimmed.length > MAX_SCOPE_KEY_LENGTH
    || hasControlCharacters(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

/**
 * Reconstructs the structured scope from a canonical `serverKey|dimension[|worldId]`
 * key. Non-canonical/custom keys yield `undefined` (kept as opaque keys).
 */
export function canonicalScopeFromKey(scopeKey: string): WorldSignalScope | undefined {
  const parts = scopeKey.split('|');
  if (parts.length < 2 || parts.length > 3) return undefined;
  const [serverKey, dimension, encodedWorldId] = parts;
  if (serverKey === undefined || dimension === undefined) return undefined;
  if (serverKey === '' || dimension === '') return undefined;
  let worldId: string | undefined;
  if (encodedWorldId !== undefined) {
    if (encodedWorldId === '') return undefined;
    try {
      worldId = decodeURIComponent(encodedWorldId);
    } catch {
      return undefined;
    }
    if (worldId === '') return undefined;
  }
  const candidate: WorldSignalScope = {
    serverKey,
    dimension,
    ...(worldId !== undefined ? { worldId } : {}),
  };
  return perceptionScopeKey(candidate) === scopeKey ? candidate : undefined;
}

/** Accepts a string key, structured descriptor, session identity or invalid value. */
export function scopeKeyFromCandidate(candidate: unknown): string | undefined {
  if (typeof candidate === 'string') return normalizeScopeKey(candidate);
  if (!isRecord(candidate)) return undefined;
  const rawScopeKey = candidate['scopeKey'];
  if (typeof rawScopeKey === 'string') return normalizeScopeKey(rawScopeKey);
  if (rawScopeKey !== undefined) return undefined;
  const rawServerKey = candidate['serverKey'];
  const rawDimension = candidate['dimension'];
  if (typeof rawServerKey !== 'string' || typeof rawDimension !== 'string') return undefined;
  if (rawServerKey.trim() === '' || rawDimension.trim() === '') return undefined;
  const rawWorldId = candidate['worldId'];
  if (rawWorldId !== undefined && typeof rawWorldId !== 'string') return undefined;
  const worldId = typeof rawWorldId === 'string' ? rawWorldId.trim() : '';
  const generated = perceptionScopeKey({
    serverKey: rawServerKey,
    dimension: rawDimension,
    ...(worldId !== '' ? { worldId } : {}),
  });
  return normalizeScopeKey(generated);
}

/** Builds a normalized scope summary; returns `undefined` for unusable candidates. */
export function scopeSummaryFromCandidate(
  candidate: unknown,
  isCurrent: boolean,
): MapScopeSummary | undefined {
  const scopeKey = scopeKeyFromCandidate(candidate);
  if (scopeKey === undefined) return undefined;
  const record = isRecord(candidate) ? candidate : undefined;
  const canonical = canonicalScopeFromKey(scopeKey);
  const rawServerKey = record?.['serverKey'];
  const rawDimension = record?.['dimension'];
  const rawWorldId = record?.['worldId'];
  const serverKey = canonical?.serverKey
    ?? (typeof rawServerKey === 'string' && rawServerKey.trim() !== '' ? rawServerKey.trim() : undefined);
  const dimension = canonical?.dimension
    ?? (typeof rawDimension === 'string' && rawDimension.trim() !== '' ? rawDimension.trim() : undefined);
  const worldId = canonical?.worldId
    ?? (typeof rawWorldId === 'string' && rawWorldId.trim() !== '' ? rawWorldId.trim() : undefined);
  const rawLabel = record?.['label'];
  const trimmedLabel = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  const label = trimmedLabel !== ''
    && trimmedLabel.length <= MAX_SCOPE_LABEL_LENGTH
    && !hasControlCharacters(trimmedLabel)
    ? trimmedLabel
    : undefined;
  const active = isCurrent || record?.['active'] === true;
  return {
    scopeKey,
    ...(serverKey !== undefined ? { serverKey } : {}),
    ...(dimension !== undefined ? { dimension } : {}),
    ...(worldId !== undefined ? { worldId } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(active ? { active: true } : {}),
  };
}

/**
 * Reads the explicit scope selector from query (`scopeKey`) or headers
 * (`X-Map-Scope-Key`, alias `X-Map-Scope`). Conflicting values are rejected.
 */
export function readExplicitScopeKey(url: URL, headers: Headers): string | undefined {
  const rawQuery = readScalar(url.searchParams, 'scopeKey');
  let queryKey: string | undefined;
  if (rawQuery !== undefined) {
    queryKey = normalizeScopeKey(rawQuery);
    if (queryKey === undefined) {
      throw new MapApiArgumentError('Invalid value for query parameter "scopeKey"');
    }
  }
  let headerKey: string | undefined;
  for (const headerName of SCOPE_HEADERS) {
    const raw = headers.get(headerName);
    if (raw === null) continue;
    const normalized = normalizeScopeKey(raw);
    if (normalized === undefined) {
      throw new MapApiArgumentError(`Invalid value for header "${headerName}"`);
    }
    if (headerKey !== undefined && headerKey !== normalized) {
      throw new MapApiArgumentError('Conflicting scope headers');
    }
    headerKey = normalized;
  }
  if (queryKey !== undefined && headerKey !== undefined && queryKey !== headerKey) {
    throw new MapApiArgumentError('Conflicting scopeKey query and header values');
  }
  return queryKey ?? headerKey;
}

/** Reads a scalar query parameter; repeated occurrences are rejected. */
export function readScalar(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name);
  const [first] = values;
  if (first === undefined) return undefined;
  if (values.length > 1) {
    throw new MapApiArgumentError(`Query parameter "${name}" must be provided at most once`);
  }
  return first;
}

function readList(params: URLSearchParams, name: string): readonly string[] | undefined {
  const values = params.getAll(name);
  if (values.length === 0) return undefined;
  const tokens: string[] = [];
  for (const value of values) {
    for (const rawToken of value.split(',')) {
      const token = rawToken.trim();
      if (token === '') {
        throw new MapApiArgumentError(`Invalid empty value for query parameter "${name}"`);
      }
      tokens.push(token);
    }
  }
  return tokens;
}

function parseFiniteNumber(raw: string, name: string): number {
  const trimmed = raw.trim();
  if (trimmed === '' || !NUMBER_PATTERN.test(trimmed)) {
    throw new MapApiArgumentError(`Invalid numeric value for "${name}"`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new MapApiArgumentError(`Invalid numeric value for "${name}"`);
  }
  return normalizeZero(value);
}

function parseBooleanValue(raw: string, name: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new MapApiArgumentError(`Invalid boolean value for "${name}"`);
}

function parseOptionalNumberParam(params: URLSearchParams, name: string): number | undefined {
  const raw = readScalar(params, name);
  return raw === undefined ? undefined : parseFiniteNumber(raw, name);
}

function parseOptionalPositive(params: URLSearchParams, name: string): number | undefined {
  const value = parseOptionalNumberParam(params, name);
  if (value === undefined) return undefined;
  if (value <= 0) throw new MapApiArgumentError(`Query parameter "${name}" must be positive`);
  return value;
}

function parseOptionalNonNegative(params: URLSearchParams, name: string): number | undefined {
  const value = parseOptionalNumberParam(params, name);
  if (value === undefined) return undefined;
  if (value < 0) throw new MapApiArgumentError(`Query parameter "${name}" must be non-negative`);
  return value;
}

function parseOptionalCanvasSize(params: URLSearchParams, name: string): number | undefined {
  const value = parseOptionalNumberParam(params, name);
  if (value === undefined) return undefined;
  const rounded = Math.round(value);
  if (rounded < MAP_MIN_PIXELS) return MAP_MIN_PIXELS;
  if (rounded > MAP_MAX_PIXELS) return MAP_MAX_PIXELS;
  return rounded;
}

function parseOptionalMaxHotspots(params: URLSearchParams): number | undefined {
  const value = parseOptionalNumberParam(params, 'maxHotspots');
  if (value === undefined) return undefined;
  const rounded = Math.round(value);
  if (rounded < 0) return 0;
  if (rounded > MAP_MAX_HOTSPOTS) return MAP_MAX_HOTSPOTS;
  return rounded;
}

function parseOptionalBoolean(params: URLSearchParams, name: string): boolean | undefined {
  const raw = readScalar(params, name);
  return raw === undefined ? undefined : parseBooleanValue(raw, name);
}

function parseOptionalCenter(params: URLSearchParams): Vec2 | undefined {
  const raw = readScalar(params, 'center');
  if (raw === undefined) return undefined;
  const parts = raw.split(',');
  if (parts.length !== 2) {
    throw new MapApiArgumentError('Query parameter "center" expects x,z');
  }
  const [rawX, rawZ] = parts;
  if (rawX === undefined || rawZ === undefined) {
    throw new MapApiArgumentError('Query parameter "center" expects x,z');
  }
  return {
    x: parseFiniteNumber(rawX, 'center'),
    z: parseFiniteNumber(rawZ, 'center'),
  };
}

function parseOptionalBounds(params: URLSearchParams): Bounds3D | undefined {
  const raw = readScalar(params, 'bounds');
  if (raw === undefined) return undefined;
  const parts = raw.split(',');
  if (parts.length !== 4) {
    throw new MapApiArgumentError('Query parameter "bounds" expects minX,minZ,maxX,maxZ');
  }
  const values: number[] = [];
  for (const part of parts) values.push(parseFiniteNumber(part, 'bounds'));
  const [rawMinX, rawMinZ, rawMaxX, rawMaxZ] = values;
  if (rawMinX === undefined || rawMinZ === undefined || rawMaxX === undefined || rawMaxZ === undefined) {
    throw new MapApiArgumentError('Query parameter "bounds" expects minX,minZ,maxX,maxZ');
  }
  return {
    min: {
      x: Math.min(rawMinX, rawMaxX),
      y: 0,
      z: Math.min(rawMinZ, rawMaxZ),
    },
    max: {
      x: Math.max(rawMinX, rawMaxX),
      y: 0,
      z: Math.max(rawMinZ, rawMaxZ),
    },
  };
}

function parseLookupList<T>(
  params: URLSearchParams,
  name: string,
  lookup: Readonly<Record<string, T>>,
): readonly T[] | undefined {
  const tokens = readList(params, name);
  if (tokens === undefined) return undefined;
  const result: T[] = [];
  const seen = new Set<T>();
  for (const token of tokens) {
    const parsed = lookup[token.toLowerCase()];
    if (parsed === undefined) {
      throw new MapApiArgumentError(`Invalid value for query parameter "${name}"`);
    }
    if (!seen.has(parsed)) {
      seen.add(parsed);
      result.push(parsed);
    }
  }
  return result;
}

function parseStringList(
  params: URLSearchParams,
  name: string,
  maxLength: number,
): readonly string[] | undefined {
  const tokens = readList(params, name);
  if (tokens === undefined) return undefined;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.length > maxLength || hasControlCharacters(token)) {
      throw new MapApiArgumentError(`Invalid value for query parameter "${name}"`);
    }
    if (!seen.has(token)) {
      seen.add(token);
      result.push(token);
    }
  }
  return result;
}

/** Parses comma-separated/repeated layer selectors (`layers=places,threats`). */
export function parseLayers(params: URLSearchParams): readonly MapLayerSelector[] | undefined {
  return parseLookupList(params, 'layers', LAYER_LOOKUP);
}

/** Builds a validated `MapSceneRequest` from width/height/center/radius/bounds/layers/etc. */
export function parseSceneRequest(params: URLSearchParams): MapSceneRequest {
  const bounds = parseOptionalBounds(params);
  const center = parseOptionalCenter(params);
  const radius = parseOptionalPositive(params, 'radius');
  const width = parseOptionalCanvasSize(params, 'width');
  const height = parseOptionalCanvasSize(params, 'height');
  const zoom = parseOptionalPositive(params, 'zoom');
  const padding = parseOptionalNonNegative(params, 'padding');
  const layers = parseLayers(params);
  const maxHotspots = parseOptionalMaxHotspots(params);
  const includeOutsideBounds = parseOptionalBoolean(params, 'includeOutsideBounds');
  return {
    ...(bounds !== undefined ? { bounds } : {}),
    ...(center !== undefined ? { center } : {}),
    ...(radius !== undefined ? { radius } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(zoom !== undefined ? { zoom } : {}),
    ...(padding !== undefined ? { padding } : {}),
    ...(layers !== undefined ? { layers } : {}),
    ...(maxHotspots !== undefined ? { maxHotspots } : {}),
    ...(includeOutsideBounds !== undefined ? { includeOutsideBounds } : {}),
  };
}

/**
 * Image representation selector. `format=json` or `meta=1|true` requests the
 * base64 JSON metadata response; `format=png` (default) returns PNG bytes.
 */
export function parseImageMode(params: URLSearchParams): boolean {
  const rawFormat = readScalar(params, 'format');
  let json = false;
  if (rawFormat !== undefined) {
    const format = rawFormat.trim().toLowerCase();
    if (format === 'json') json = true;
    else if (format !== 'png') {
      throw new MapApiArgumentError('Query parameter "format" must be "png" or "json"');
    }
  }
  const rawMeta = readScalar(params, 'meta');
  if (rawMeta !== undefined && parseBooleanValue(rawMeta, 'meta')) json = true;
  return json;
}

function parseOptionalFilterText(
  params: URLSearchParams,
  name: string,
  maxLength = MAX_FILTER_TEXT_LENGTH,
): string | undefined {
  const raw = readScalar(params, name);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > maxLength || hasControlCharacters(trimmed)) {
    throw new MapApiArgumentError(`Invalid value for query parameter "${name}"`);
  }
  return trimmed;
}

function parseOptionalMinConfidence(params: URLSearchParams): number | undefined {
  const value = parseOptionalNumberParam(params, 'minConfidence');
  if (value === undefined) return undefined;
  if (value < 0 || value > 1) {
    throw new MapApiArgumentError('Query parameter "minConfidence" must be between 0 and 1');
  }
  return value;
}

function parseOptionalSince(params: URLSearchParams): number | undefined {
  const raw = readScalar(params, 'since');
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new MapApiArgumentError('Invalid value for query parameter "since"');
  }
  if (NUMBER_PATTERN.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return normalizeZero(numeric);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new MapApiArgumentError('Invalid value for query parameter "since"');
  }
  return normalizeZero(parsed);
}

function parseOptionalInteger(
  params: URLSearchParams,
  name: string,
  min: number,
): number | undefined {
  const raw = readScalar(params, name);
  if (raw === undefined) return undefined;
  const value = parseFiniteNumber(raw, name);
  if (!Number.isInteger(value) || value < min || !Number.isSafeInteger(value)) {
    throw new MapApiArgumentError(`Invalid integer value for "${name}"`);
  }
  return value;
}

function parseLifecycleStatuses(params: URLSearchParams): readonly AtlasHotspotStatus[] | undefined {
  const lifecycle = parseLookupList(params, 'lifecycleStatus', ATLAS_STATUS_LOOKUP);
  const atlas = parseLookupList(params, 'atlasStatus', ATLAS_STATUS_LOOKUP);
  if (lifecycle === undefined) return atlas;
  if (atlas === undefined) return lifecycle;
  return [...new Set<AtlasHotspotStatus>([...lifecycle, ...atlas])];
}

export interface ParsedHotspotQuery {
  readonly filter: MapHotspotFilter;
  readonly lifecycleStatuses?: readonly AtlasHotspotStatus[];
  readonly limit: number;
  readonly offset: number;
}

/** Builds the `MapService.hotspots` filter plus list pagination/lifecycle filters. */
export function parseHotspotQuery(params: URLSearchParams): ParsedHotspotQuery {
  const types = parseLookupList(params, 'type', HOTSPOT_TYPE_LOOKUP);
  const subtypes = parseStringList(params, 'subtype', MAX_SUBTYPE_LENGTH);
  const affiliations = parseLookupList(params, 'affiliation', AFFILIATION_LOOKUP);
  const statuses = parseLookupList(params, 'status', MAP_STATUS_LOOKUP);
  const lifecycleStatuses = parseLifecycleStatuses(params);
  const layers = parseLayers(params);
  const bounds = parseOptionalBounds(params);
  const placeId = parseOptionalFilterText(params, 'placeId');
  const memoryRef = parseOptionalFilterText(params, 'memoryRef');
  const minConfidence = parseOptionalMinConfidence(params);
  const since = parseOptionalSince(params);
  const text = parseOptionalFilterText(params, 'text');
  const parsedLimit = parseOptionalInteger(params, 'limit', 0);
  const limit = parsedLimit === undefined
    ? DEFAULT_HOTSPOT_LIST_LIMIT
    : Math.min(parsedLimit, MAX_HOTSPOT_LIST_LIMIT);
  const offset = parseOptionalInteger(params, 'offset', 0) ?? 0;
  const filter: MapHotspotFilter = {
    ...(types !== undefined ? { types } : {}),
    ...(subtypes !== undefined ? { subtypes } : {}),
    ...(affiliations !== undefined ? { affiliations } : {}),
    ...(statuses !== undefined ? { statuses } : {}),
    ...(layers !== undefined ? { layers } : {}),
    ...(bounds !== undefined ? { bounds } : {}),
    ...(placeId !== undefined ? { placeId } : {}),
    ...(memoryRef !== undefined ? { memoryRef } : {}),
    ...(minConfidence !== undefined ? { minConfidence } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(text !== undefined ? { text } : {}),
  };
  return {
    filter,
    limit,
    offset,
    ...(lifecycleStatuses !== undefined ? { lifecycleStatuses } : {}),
  };
}

/** Parses inspect options (`nearbyRadius`, `maxNearby`). */
export function parseInspectOptions(params: URLSearchParams): InspectHotspotOptions {
  const rawRadius = readScalar(params, 'nearbyRadius');
  let nearbyRadius: number | undefined;
  if (rawRadius !== undefined) {
    nearbyRadius = parseFiniteNumber(rawRadius, 'nearbyRadius');
    if (nearbyRadius < 0) {
      throw new MapApiArgumentError('Query parameter "nearbyRadius" must be non-negative');
    }
  }
  const parsedMaxNearby = parseOptionalInteger(params, 'maxNearby', 0);
  const maxNearby = parsedMaxNearby === undefined ? undefined : Math.min(parsedMaxNearby, 100);
  return {
    ...(nearbyRadius !== undefined ? { nearbyRadius } : {}),
    ...(maxNearby !== undefined ? { maxNearby } : {}),
  };
}

export interface ParsedRefreshOptions {
  readonly bounds?: Bounds3D;
  readonly layers?: readonly MapLayerSelector[];
}

/** Parses optional refresh scope-shaping arguments (`bounds`, `layers`). */
export function parseRefreshOptions(params: URLSearchParams): ParsedRefreshOptions {
  const bounds = parseOptionalBounds(params);
  const layers = parseLayers(params);
  return {
    ...(bounds !== undefined ? { bounds } : {}),
    ...(layers !== undefined ? { layers } : {}),
  };
}

/** Validates a hotspot id (path-decoded or query supplied). */
export function validateHotspotId(raw: string, label: string): string {
  if (
    raw.trim() === ''
    || raw.length > MAX_HOTSPOT_ID_LENGTH
    || hasControlCharacters(raw)
  ) {
    throw new MapApiArgumentError(`Invalid ${label}`);
  }
  return raw;
}

/** Decodes one path segment and validates it as a hotspot id. */
export function decodePathHotspotId(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new MapApiArgumentError('Invalid hotspot id encoding');
  }
  return validateHotspotId(decoded, 'hotspot id');
}

/** Reads the required `id` query parameter for `/api/map/inspect`. */
export function parseQueryHotspotId(params: URLSearchParams): string {
  const raw = readScalar(params, 'id');
  if (raw === undefined) throw new MapApiArgumentError('Missing required query parameter: id');
  return validateHotspotId(raw, 'hotspot id');
}

/** Type guard for persisted atlas lifecycle statuses. */
export function isAtlasHotspotStatus(value: unknown): value is AtlasHotspotStatus {
  return typeof value === 'string' && ATLAS_STATUS_LOOKUP[value] !== undefined;
}
