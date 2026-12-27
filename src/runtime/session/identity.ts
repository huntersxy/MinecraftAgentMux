/** Session identity derivation shared by the default connector and manager. */
import type { SessionIdentity } from '../../ports/index.ts';
import { asRecord, isRecord, readProp, stringField, type UnknownRecord } from './types.ts';

const DIMENSION_PREFIX = 'minecraft:';

export function normalizeWorldId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function normalizeDimension(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let dimension = value.trim().toLowerCase();
  if (dimension.startsWith(DIMENSION_PREFIX)) dimension = dimension.slice(DIMENSION_PREFIX.length);
  dimension = dimension.trim();
  return dimension === '' ? undefined : dimension;
}

export function dimensionFromState(state: UnknownRecord): string | undefined {
  const game = asRecord(state['game']);
  return normalizeDimension(stringField(game, 'dimension'))
    ?? normalizeDimension(stringField(state, 'dimension'));
}

export function verifiedWorldId(value: unknown): string | undefined {
  if (typeof value === 'string') return normalizeWorldId(value);
  if (!isRecord(value)) return undefined;
  // Legacy scope logic: a capture whose hashedSeed is explicitly null is not a verified save identity.
  if (value['hashedSeed'] === null) return undefined;
  return normalizeWorldId(value['id']) ?? normalizeWorldId(value['worldId']);
}

export function deriveWorldId(backend: unknown, state: UnknownRecord, seed: string | undefined): string | undefined {
  const direct = normalizeWorldId(seed) ?? normalizeWorldId(readProp(backend, 'worldId'));
  if (direct !== undefined) return direct;
  const candidates = [
    readProp(backend, 'worldIdentity'),
    readProp(backend, 'identity'),
    state['worldIdentity'],
    state['identity'],
  ];
  for (const candidate of candidates) {
    const found = verifiedWorldId(candidate);
    if (found !== undefined) return found;
  }
  return normalizeWorldId(state['worldId']);
}

export interface IdentitySeed {
  readonly dimension?: string;
  readonly worldId?: string;
}

export function readIdentitySeed(value: unknown): IdentitySeed | undefined {
  if (!isRecord(value)) return undefined;
  const dimension = stringField(value, 'dimension');
  const worldId = normalizeWorldId(value['worldId']);
  if (dimension === undefined && worldId === undefined) return undefined;
  return {
    ...(dimension !== undefined ? { dimension } : {}),
    ...(worldId !== undefined ? { worldId } : {}),
  };
}

export interface IdentityRequest {
  readonly host: string;
  readonly port: number;
}

export function buildIdentity(
  request: IdentityRequest,
  seed: IdentitySeed | undefined,
  backend: unknown,
  state: UnknownRecord | undefined,
): SessionIdentity {
  const { host, port } = request;
  const dimension = normalizeDimension(seed?.dimension)
    ?? dimensionFromState(state ?? {})
    ?? 'overworld';
  const worldId = deriveWorldId(backend, state ?? {}, seed?.worldId);
  return {
    serverKey: `${host}:${port}`,
    host,
    port,
    dimension,
    ...(worldId !== undefined ? { worldId } : {}),
  };
}
