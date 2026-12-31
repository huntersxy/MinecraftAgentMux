/**
 * Session-scoped manager for active and passively discovered zones.
 *
 * Keeps `WorldModel` places and persisted `AtlasRepository` hotspot records
 * synchronized so zones survive restarts, show up on the 2D map, enter
 * Chat/Worker context packets, and enforce safety/mining policies across
 * tools, navigation, building, and idle autonomy.
 */
import type { ClockPort, LoggerPort } from '../../ports/platform.ts';
import {
  atlasEpochMsFromIso,
  atlasIsoFromEpochMs,
  type AtlasHotspotRecord,
  type AtlasRepository,
} from './atlas-repository.ts';
import { compareText, copyBounds, copyVec3, isRecord, positionKey } from './geometry.ts';
import type { ContextProvider } from './context-broker.ts';
import type { BlockSample, Bounds3D, ContextItem, OwnershipEvidence, Vec3 } from './types.ts';
import type { WorldModel } from './world-model.ts';
import {
  buildObservedSign,
  parseSignDirective,
  type ObservedSign,
  type RawSignObservation,
} from './signs.ts';
import {
  boundsCentroid,
  boundsFromCenterRadius,
  createInitialMineShaftState,
  createZoneId,
  defaultAffiliationForKind,
  normalizeZoneActorRef,
  projectZoneForActor,
  projectZoneHotspotForActor,
  defaultBufferRadiusForKind,
  defaultLabelForKind,
  detectPassiveBuildings,
  evaluateZoneAction,
  findNearestMineZone,
  formatZonePolicySummary,
  horizontalDistanceToBounds,
  isPositionInZoneBuffer,
  isPositionInZoneCore,
  mergeZoneBounds,
  normalizeZoneBounds,
  planMineShaftSteps,
  resolveZonePolicy,
  sanitizePolicyOverrides,
  zoneFromAtlasHotspot,
  zoneToAtlasHotspot,
  zoneToPerceivedPlace,
  zonesOverlap,
  type MarkedZone,
  type MineShaftDirection,
  type MineShaftPlan,
  type MineShaftState,
  type MineShaftStyle,
  type PassiveDiscoveryOptions,
  type ZoneAction,
  type ZoneActionCheckOptions,
  type ZoneCheckResult,
  type ZoneKind,
  type ZoneOrigin,
  type ZonePolicyOverrides,
} from './zones.ts';

export const ZONE_CONTEXT_PROVIDER_ID = 'builtin.zones';
const SELF_PLACEMENTS_HOTSPOT_ID = 'zone:meta:self_placements';
const DISMISSED_BOUNDS_HOTSPOT_ID = 'zone:meta:dismissed_bounds';
const MAX_SELF_PLACED_KEYS = 8192;

export interface ZoneManagerOptions {
  readonly clock: ClockPort;
  readonly world?: WorldModel;
  readonly atlas?: AtlasRepository | null;
  readonly scopeKey: string;
  readonly selfActorRef?: string;
  readonly logger?: LoggerPort;
}

export interface MarkZoneInput {
  readonly id?: string;
  /** Optional existing zone id (e.g. a passive building) to promote/update. */
  readonly zoneId?: string;
  readonly kind: ZoneKind;
  readonly label?: string;
  readonly bounds?: Bounds3D;
  readonly center?: Vec3;
  readonly radius?: number;
  readonly yMin?: number;
  readonly yMax?: number;
  readonly bufferRadius?: number;
  readonly policy?: ZonePolicyOverrides;
  readonly ownerRef?: string;
  readonly note?: string;
  readonly mineShaft?: {
    readonly entry?: Vec3;
    readonly direction?: MineShaftDirection;
    readonly style?: MineShaftStyle;
    readonly targetY?: number;
  };
}

export interface UpdateZoneInput {
  readonly kind?: ZoneKind;
  readonly label?: string;
  readonly bounds?: Bounds3D;
  readonly bufferRadius?: number;
  readonly policy?: ZonePolicyOverrides;
  readonly ownerRef?: string;
  readonly note?: string;
  readonly mineShaft?: Partial<MineShaftState>;
}

export interface ZoneListFilter {
  readonly kind?: ZoneKind;
  readonly origin?: ZoneOrigin;
  readonly near?: Vec3;
  readonly radius?: number;
}

export interface PassiveIngestResult {
  readonly created: readonly MarkedZone[];
  readonly updated: readonly MarkedZone[];
  readonly skippedByActive: number;
  readonly totalZones: number;
}

export interface SignIngestResult {
  readonly signs: readonly ObservedSign[];
  readonly newSigns: readonly ObservedSign[];
  readonly createdZones: readonly MarkedZone[];
  readonly updatedZones: readonly MarkedZone[];
  readonly totalSigns: number;
}

export interface ZoneAwarenessSummary {
  readonly currentZones: readonly {
    readonly id: string;
    readonly kind: ZoneKind;
    readonly origin: ZoneOrigin;
    readonly label: string;
    readonly relation: 'core' | 'buffer';
    readonly policySummary: string;
    readonly bufferRadius: number;
    readonly signTexts?: readonly string[];
  }[];
  readonly nearbyZones: readonly {
    readonly id: string;
    readonly kind: ZoneKind;
    readonly origin: ZoneOrigin;
    readonly label: string;
    readonly distance?: number;
    readonly centroid: Vec3;
    readonly policySummary: string;
    readonly signTexts?: readonly string[];
  }[];
  readonly nearbySigns: readonly {
    readonly id: string;
    readonly position: Vec3;
    readonly distance?: number;
    readonly text: string;
    readonly rule: string;
    readonly noEntry: boolean;
    readonly linkedZoneId?: string;
  }[];
  readonly recommendedMineZone?: {
    readonly id: string;
    readonly label: string;
    readonly centroid: Vec3;
    readonly currentY?: number;
    readonly targetY?: number;
  };
  readonly warnings: readonly string[];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown zone error';
}

function mergeEvidence(existing: readonly string[], incoming: readonly string[], limit = 16): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...existing, ...incoming]) {
    const clean = item.trim();
    if (clean === '' || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.length > limit ? out.slice(out.length - limit) : out;
}

function signToAtlasHotspot(sign: ObservedSign, scopeKey: string): AtlasHotspotRecord {
  return {
    scopeKey,
    id: sign.id,
    type: 'marker',
    subtype: 'sign',
    label: sign.text.length > 48 ? `${sign.text.slice(0, 48)}…` : sign.text,
    affiliation: 'discovered',
    centroid: copyVec3(sign.position),
    bounds: normalizeZoneBounds({ min: sign.position, max: sign.position }),
    confidence: 0.98,
    source: 'sign-observed',
    status: 'active',
    evidence: [{ at: sign.lastSeenAt, action: 'read_sign', text: sign.text, rule: sign.parsed.summary }],
    metadata: {
      sign: {
        id: sign.id,
        position: copyVec3(sign.position),
        block: sign.block,
        frontLines: [...sign.frontLines],
        backLines: [...sign.backLines],
        text: sign.text,
        linkedZoneId: sign.linkedZoneId,
        firstSeenAt: sign.firstSeenAt,
        lastSeenAt: sign.lastSeenAt,
      },
      signText: sign.text,
      signRule: sign.parsed.summary,
      noEntry: sign.parsed.noEntry,
    },
    firstSeen: atlasIsoFromEpochMs(sign.firstSeenAt),
    lastSeen: atlasIsoFromEpochMs(sign.lastSeenAt),
    updatedAt: atlasIsoFromEpochMs(sign.lastSeenAt),
  };
}

function signFromAtlasHotspot(record: AtlasHotspotRecord): ObservedSign | null {
  if (record.status === 'archived' || record.status === 'resolved') return null;
  if (record.type !== 'marker' || record.subtype !== 'sign') return null;
  const rawSign = isRecord(record.metadata['sign']) ? record.metadata['sign'] : null;
  const pos = record.centroid;
  if (pos === undefined) return null;
  const text = typeof rawSign?.['text'] === 'string'
    ? rawSign['text']
    : typeof record.metadata['signText'] === 'string'
      ? record.metadata['signText']
      : record.label;
  if (text.trim() === '') return null;
  const frontLines = Array.isArray(rawSign?.['frontLines'])
    ? (rawSign['frontLines'] as unknown[]).filter((x): x is string => typeof x === 'string')
    : [text];
  const backLines = Array.isArray(rawSign?.['backLines'])
    ? (rawSign['backLines'] as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const block = typeof rawSign?.['block'] === 'string' ? rawSign['block'] : 'sign';
  const linkedZoneId = typeof rawSign?.['linkedZoneId'] === 'string' && rawSign['linkedZoneId'] !== ''
    ? rawSign['linkedZoneId']
    : undefined;
  const firstSeenAt = atlasEpochMsFromIso(record.firstSeen) ?? 0;
  const lastSeenAt = atlasEpochMsFromIso(record.lastSeen) ?? firstSeenAt;
  return {
    id: record.id,
    position: copyVec3(pos),
    block,
    frontLines,
    backLines,
    text,
    parsed: parseSignDirective(text),
    ...(linkedZoneId !== undefined ? { linkedZoneId } : {}),
    firstSeenAt,
    lastSeenAt,
  };
}

export class ZoneManager {
  readonly #clock: ClockPort;
  readonly #world: WorldModel | undefined;
  readonly #atlas: AtlasRepository | null;
  readonly #scopeKey: string;
  readonly #selfActorRef: string | undefined;
  readonly #logger: LoggerPort | undefined;
  readonly #zones = new Map<string, MarkedZone>();
  readonly #signs = new Map<string, ObservedSign>();
  readonly #selfPlacedKeys = new Set<string>();
  readonly #dismissedBounds: Bounds3D[] = [];
  #selfPlaceDirty = false;
  #selfPlaceFlushPromise: Promise<void> | null = null;

  constructor(options: ZoneManagerOptions) {
    this.#clock = options.clock;
    this.#world = options.world;
    this.#atlas = options.atlas ?? null;
    this.#scopeKey = options.scopeKey;
    this.#selfActorRef = normalizeZoneActorRef(options.selfActorRef);
    this.#logger = options.logger;
  }

  get #selfPlacementsHotspotId(): string | undefined {
    return this.#selfActorRef === undefined ? undefined : `${SELF_PLACEMENTS_HOTSPOT_ID}:${this.#selfActorRef}`;
  }

  get scopeKey(): string {
    return this.#scopeKey;
  }

  /** View-only projection: identities stay attached to canonical persisted records. */
  projectZone(zone: MarkedZone): MarkedZone {
    return projectZoneForActor(zone, this.#selfActorRef);
  }

  #foreignPrivateZone(zone: MarkedZone): boolean {
    return zone.affiliation === 'self' && this.projectZone(zone).affiliation !== 'self';
  }

  #requireEditable(zone: MarkedZone | undefined, admin: boolean): void {
    if (zone !== undefined && this.#foreignPrivateZone(zone) && !admin) {
      throw new Error('Private zone belongs to another actor or has unknown ownership; explicit administrator registration is required');
    }
  }

  projectHotspot(record: AtlasHotspotRecord): AtlasHotspotRecord {
    return projectZoneHotspotForActor(record, this.#selfActorRef);
  }

  /** Loads persisted zones from AtlasRepository and hydrates WorldModel places. */
  async hydrateFromAtlas(): Promise<number> {
    if (this.#atlas === null) return 0;
    try {
      const records = await this.#atlas.listHotspots(this.#scopeKey, { status: 'active' });
      let loaded = 0;
      for (const record of records) {
        if (record.scopeKey !== this.#scopeKey) continue;
        if (record.id === this.#selfPlacementsHotspotId) {
          const rawKeys = record.metadata['keys'];
          if (Array.isArray(rawKeys)) {
            for (const entry of rawKeys) {
              if (typeof entry === 'string' && entry !== '') {
                this.#selfPlacedKeys.add(entry);
              }
            }
            this.#trimSelfPlacedKeys();
          }
          continue;
        }
        if (record.id === DISMISSED_BOUNDS_HOTSPOT_ID) {
          const rawBounds = record.metadata['bounds'];
          if (Array.isArray(rawBounds)) {
            for (const entry of rawBounds) {
              if (!isRecord(entry)) continue;
              const min = isRecord(entry['min']) ? entry['min'] : null;
              const max = isRecord(entry['max']) ? entry['max'] : null;
              if (min === null || max === null) continue;
              const minX = Number(min['x']);
              const minY = Number(min['y']);
              const minZ = Number(min['z']);
              const maxX = Number(max['x']);
              const maxY = Number(max['y']);
              const maxZ = Number(max['z']);
              if ([minX, minY, minZ, maxX, maxY, maxZ].every(Number.isFinite)) {
                this.#dismissedBounds.push(normalizeZoneBounds({
                  min: { x: minX, y: minY, z: minZ },
                  max: { x: maxX, y: maxY, z: maxZ },
                }));
              }
            }
            while (this.#dismissedBounds.length > 160) this.#dismissedBounds.shift();
          }
          continue;
        }
        if (record.type === 'marker' && record.subtype === 'sign') {
          const sign = signFromAtlasHotspot(record);
          if (sign !== null) this.#signs.set(sign.id, sign);
          continue;
        }
        const zone = zoneFromAtlasHotspot(record);
        if (zone === null) continue;
        this.#zones.set(zone.id, zone);
        this.#world?.upsertPlace(zoneToPerceivedPlace(this.projectZone(zone)));
        loaded += 1;
      }
      return loaded;
    } catch (error: unknown) {
      this.#logger?.warn('zone-manager: failed to hydrate zones from atlas', {
        scopeKey: this.#scopeKey,
        error: errorMessage(error),
      });
      return 0;
    }
  }

  /** Records a block coordinate placed by the AI so passive scans do not treat it as another player's build. */
  recordSelfPlacement(pos: Vec3): void {
    const key = positionKey({
      x: Math.floor(pos.x),
      y: Math.floor(pos.y),
      z: Math.floor(pos.z),
    });
    if (this.#selfPlacedKeys.has(key)) return;
    this.#selfPlacedKeys.add(key);
    this.#trimSelfPlacedKeys();
    this.#schedulePersistSelfPlacements();
  }

  /** Bulk-registers self-placed coordinates (e.g. hydrated from WorldMemory). */
  recordSelfPlacements(positions: readonly Vec3[]): void {
    let added = false;
    for (const pos of positions) {
      const key = positionKey({
        x: Math.floor(pos.x),
        y: Math.floor(pos.y),
        z: Math.floor(pos.z),
      });
      if (!this.#selfPlacedKeys.has(key)) {
        this.#selfPlacedKeys.add(key);
        added = true;
      }
    }
    if (added) {
      this.#trimSelfPlacedKeys();
      this.#schedulePersistSelfPlacements();
    }
  }

  /** True when the block coordinate was recorded as placed by the AI itself. */
  isSelfPlaced(pos: Vec3): boolean {
    return this.#selfPlacedKeys.has(positionKey({
      x: Math.floor(pos.x),
      y: Math.floor(pos.y),
      z: Math.floor(pos.z),
    }));
  }

  async flushPersistence(): Promise<void> {
    if (this.#selfPlaceFlushPromise !== null) {
      await this.#selfPlaceFlushPromise;
    }
  }

  getZone(id: string): MarkedZone | undefined {
    const zone = this.#zones.get(id);
    return zone === undefined ? undefined : this.projectZone(zone);
  }

  listZones(filter?: ZoneListFilter): readonly MarkedZone[] {
    let items = [...this.#zones.values()];
    if (filter?.kind !== undefined) {
      items = items.filter((z) => z.kind === filter.kind);
    }
    if (filter?.origin !== undefined) {
      items = items.filter((z) => z.origin === filter.origin);
    }
    if (filter?.near !== undefined && filter.radius !== undefined && Number.isFinite(filter.radius)) {
      const origin = filter.near;
      const maxR = Math.max(0, filter.radius);
      items = items.filter((z) => Math.hypot(z.centroid.x - origin.x, z.centroid.z - origin.z) <= maxR);
    }
    return items.map((zone) => this.projectZone(zone)).sort((a, b) => {
      if (a.origin !== b.origin) return a.origin === 'active' ? -1 : 1;
      return compareText(a.id, b.id);
    });
  }

  /**
   * Actively marks a zone (or upgrades an existing passive zone to active).
   * Any passive `player_build` zones overlapping the newly marked active zone
   * are superseded and removed so manual markings always win cleanly.
   */
  async markZone(input: MarkZoneInput, options: { readonly admin?: boolean } = {}): Promise<{
    readonly zone: MarkedZone;
    readonly promotedFromPassive: boolean;
    readonly supersededPassiveIds: readonly string[];
  }> {
    const nowMs = this.#clock.nowMs();
    const existingTarget = input.zoneId !== undefined
      ? this.#zones.get(input.zoneId)
      : input.id !== undefined
        ? this.#zones.get(input.id)
        : undefined;

    let bounds: Bounds3D;
    if (input.bounds !== undefined) {
      bounds = normalizeZoneBounds(input.bounds);
    } else if (input.center !== undefined) {
      bounds = boundsFromCenterRadius(input.center, input.radius ?? (input.kind === 'mine' ? 8 : 6), {
        ...(input.yMin !== undefined ? { yMin: input.yMin } : {}),
        ...(input.yMax !== undefined ? { yMax: input.yMax } : {}),
      });
    } else if (existingTarget !== undefined) {
      bounds = copyBounds(existingTarget.bounds);
    } else {
      throw new Error('markZone requires bounds, center, or an existing zoneId');
    }

    const label = input.label !== undefined && input.label.trim() !== ''
      ? input.label.trim()
      : existingTarget?.label ?? defaultLabelForKind(input.kind);
    const id = existingTarget?.id
      ?? (input.id !== undefined && input.id.trim() !== ''
        ? input.id.trim()
        : createZoneId(input.kind, 'active', bounds, label));
    const bufferRadius = input.bufferRadius !== undefined && Number.isFinite(input.bufferRadius) && input.bufferRadius >= 0
      ? Math.floor(input.bufferRadius)
      : existingTarget !== undefined
        ? existingTarget.bufferRadius
        : defaultBufferRadiusForKind(input.kind);
    const policyOverrides = sanitizePolicyOverrides(
      input.kind,
      input.policy ?? existingTarget?.policyOverrides,
    );
    const policy = resolveZonePolicy(input.kind, policyOverrides);
    const centroid = boundsCentroid(bounds);
    const affiliation = defaultAffiliationForKind(input.kind);
    const ownerRef = input.ownerRef !== undefined && input.ownerRef.trim() !== ''
      ? input.ownerRef.trim()
      : existingTarget?.ownerRef;
    const claimTarget = existingTarget ?? this.#zones.get(id);
    this.#requireEditable(claimTarget, options.admin === true);
    const allowNewClaim = claimTarget === undefined
      || (existingTarget !== undefined && existingTarget.affiliation !== 'self');
    const selfActorRef = affiliation === 'self'
      ? claimTarget?.selfActorRef ?? (allowNewClaim ? this.#selfActorRef : undefined)
      : undefined;
    const note = input.note !== undefined && input.note.trim() !== ''
      ? input.note.trim()
      : existingTarget?.note;

    let mineShaft: MineShaftState | undefined = existingTarget?.mineShaft;
    if (input.kind === 'mine') {
      mineShaft = createInitialMineShaftState(bounds, {
        ...(input.mineShaft?.entry !== undefined ? { entry: input.mineShaft.entry } : mineShaft?.entry !== undefined ? { entry: mineShaft.entry } : {}),
        ...(input.mineShaft?.direction !== undefined ? { direction: input.mineShaft.direction } : mineShaft?.direction !== undefined ? { direction: mineShaft.direction } : {}),
        ...(input.mineShaft?.style !== undefined ? { style: input.mineShaft.style } : mineShaft?.style !== undefined ? { style: mineShaft.style } : {}),
        ...(input.mineShaft?.targetY !== undefined ? { targetY: input.mineShaft.targetY } : mineShaft?.targetY !== undefined ? { targetY: mineShaft.targetY } : {}),
      });
      if (existingTarget?.mineShaft !== undefined && input.mineShaft?.entry === undefined) {
        mineShaft = {
          ...mineShaft,
          currentY: existingTarget.mineShaft.currentY,
          stepsDug: existingTarget.mineShaft.stepsDug,
          ...(existingTarget.mineShaft.lastMinedAt !== undefined ? { lastMinedAt: existingTarget.mineShaft.lastMinedAt } : {}),
        };
      }
    } else {
      mineShaft = undefined;
    }

    const promotedFromPassive = existingTarget?.origin === 'passive';
    const evidence = mergeEvidence(
      existingTarget?.evidence ?? [],
      [promotedFromPassive ? `由被动发现升级为主动标记（${input.kind}）` : `主动标记为 ${input.kind}：${label}`],
    );

    const zone: MarkedZone = {
      id,
      kind: input.kind,
      origin: 'active',
      label,
      bounds,
      centroid,
      bufferRadius,
      policy,
      ...(policyOverrides !== undefined ? { policyOverrides } : {}),
      affiliation,
      ...(selfActorRef !== undefined ? { selfActorRef } : {}),
      ...(ownerRef !== undefined ? { ownerRef } : {}),
      ...(note !== undefined ? { note } : {}),
      confidence: 1,
      evidence,
      ...(mineShaft !== undefined ? { mineShaft } : {}),
      createdAt: existingTarget?.createdAt ?? nowMs,
      updatedAt: nowMs,
      lastSeenAt: nowMs,
    };

    // Supersede overlapping passive zones so active mark always wins.
    const supersededPassiveIds: string[] = [];
    for (const candidate of [...this.#zones.values()]) {
      if (candidate.id === zone.id) continue;
      if (candidate.origin !== 'passive') continue;
      // Never erase discovered player_build protections when an AI marks its own base nearby.
      if (candidate.kind === 'player_build' || this.#foreignPrivateZone(candidate)) continue;
      if (zonesOverlap(candidate.bounds, zone.bounds, 2)) {
        supersededPassiveIds.push(candidate.id);
        this.#zones.delete(candidate.id);
        this.#world?.removePlace(candidate.id);
      }
    }

    this.#zones.set(zone.id, zone);
    this.#world?.upsertPlace(zoneToPerceivedPlace(this.projectZone(zone)));
    await this.#persistUpsert(zone);
    if (supersededPassiveIds.length > 0) {
      await this.#persistDelete(supersededPassiveIds);
    }

    return { zone: this.projectZone(zone), promotedFromPassive, supersededPassiveIds };
  }

  async updateZone(id: string, patch: UpdateZoneInput, options: { readonly admin?: boolean } = {}): Promise<MarkedZone | null> {
    const existing = this.#zones.get(id);
    if (existing === undefined) return null;
    this.#requireEditable(existing, options.admin === true);
    const nowMs = this.#clock.nowMs();
    const kind = patch.kind ?? existing.kind;
    const bounds = patch.bounds !== undefined ? normalizeZoneBounds(patch.bounds) : copyBounds(existing.bounds);
    const label = patch.label !== undefined && patch.label.trim() !== '' ? patch.label.trim() : existing.label;
    const bufferRadius = patch.bufferRadius !== undefined && Number.isFinite(patch.bufferRadius) && patch.bufferRadius >= 0
      ? Math.floor(patch.bufferRadius)
      : patch.kind !== undefined && patch.kind !== existing.kind
        ? defaultBufferRadiusForKind(kind)
        : existing.bufferRadius;
    const kindChanged = patch.kind !== undefined && patch.kind !== existing.kind;
    const rawOverrides: ZonePolicyOverrides | undefined = patch.policy !== undefined
      ? { ...(kindChanged ? {} : existing.policyOverrides ?? {}), ...patch.policy }
      : kindChanged
        ? undefined
        : existing.policyOverrides;
    const policyOverrides = sanitizePolicyOverrides(kind, rawOverrides);
    const policy = resolveZonePolicy(kind, policyOverrides);
    const ownerRef = patch.ownerRef !== undefined
      ? (patch.ownerRef.trim() === '' ? undefined : patch.ownerRef.trim())
      : existing.ownerRef;
    const note = patch.note !== undefined
      ? (patch.note.trim() === '' ? undefined : patch.note.trim())
      : existing.note;

    let mineShaft: MineShaftState | undefined = existing.mineShaft;
    if (kind === 'mine') {
      const base = existing.mineShaft ?? createInitialMineShaftState(bounds);
      mineShaft = patch.mineShaft !== undefined
        ? {
            entry: patch.mineShaft.entry !== undefined ? copyVec3(patch.mineShaft.entry) : copyVec3(base.entry),
            direction: patch.mineShaft.direction ?? base.direction,
            style: patch.mineShaft.style ?? base.style,
            currentY: patch.mineShaft.currentY !== undefined ? Math.floor(patch.mineShaft.currentY) : base.currentY,
            targetY: patch.mineShaft.targetY !== undefined ? Math.floor(patch.mineShaft.targetY) : base.targetY,
            stepsDug: patch.mineShaft.stepsDug !== undefined ? Math.max(0, Math.floor(patch.mineShaft.stepsDug)) : base.stepsDug,
            ...(patch.mineShaft.lastMinedAt !== undefined
              ? { lastMinedAt: patch.mineShaft.lastMinedAt }
              : base.lastMinedAt !== undefined
                ? { lastMinedAt: base.lastMinedAt }
                : {}),
          }
        : base;
    } else {
      mineShaft = undefined;
    }

    const nextAffiliation = kindChanged ? defaultAffiliationForKind(kind) : existing.affiliation;
    const { selfActorRef: previousActor, ...existingWithoutActor } = existing;
    const selfActorRef = nextAffiliation === 'self'
      ? previousActor ?? (kindChanged && existing.affiliation !== 'self' ? this.#selfActorRef : undefined)
      : undefined;
    const updated: MarkedZone = {
      ...existingWithoutActor,
      kind,
      origin: kindChanged ? 'active' : existing.origin,
      label,
      bounds,
      centroid: boundsCentroid(bounds),
      bufferRadius,
      policy,
      ...(policyOverrides !== undefined ? { policyOverrides } : {}),
      affiliation: nextAffiliation,
      ...(selfActorRef !== undefined ? { selfActorRef } : {}),
      ...(ownerRef !== undefined ? { ownerRef } : {}),
      ...(note !== undefined ? { note } : {}),
      confidence: kindChanged ? 1 : existing.confidence,
      ...(mineShaft !== undefined ? { mineShaft } : {}),
      updatedAt: nowMs,
      lastSeenAt: nowMs,
    };

    this.#zones.set(updated.id, updated);
    this.#world?.upsertPlace(zoneToPerceivedPlace(this.projectZone(updated)));
    await this.#persistUpsert(updated);
    return this.projectZone(updated);
  }

  async deleteZone(id: string, options: { readonly admin?: boolean } = {}): Promise<boolean> {
    const existing = this.#zones.get(id);
    this.#requireEditable(existing, options.admin === true);
    let dismissedChanged = false;
    if (existing && (existing.origin === 'passive' || existing.id.startsWith('zone:passive:'))) {
      this.#dismissedBounds.push(copyBounds(existing.bounds));
      if (this.#dismissedBounds.length > 160) this.#dismissedBounds.shift();
      dismissedChanged = true;
    }
    const existed = this.#zones.delete(id);
    this.#world?.removePlace(id);
    if (existed) {
      await this.#persistDelete([id]);
    }
    if (dismissedChanged) {
      await this.#persistDismissedBounds();
    }
    return existed;
  }

  checkAction(pos: Vec3, action: ZoneAction, options?: ZoneActionCheckOptions): ZoneCheckResult {
    return evaluateZoneAction(this.listZones(), pos, action, options);
  }

  findRecommendedMineZone(origin?: Vec3): MarkedZone | undefined {
    return findNearestMineZone(this.listZones(), origin);
  }

  /** Plans the next descending deep-shaft steps inside a marked `mine` zone. */
  planMineShaft(options?: {
    readonly zoneId?: string;
    readonly origin?: Vec3;
    readonly maxSteps?: number;
    readonly targetY?: number;
  }): MineShaftPlan | null {
    const zone = options?.zoneId !== undefined
      ? this.getZone(options.zoneId)
      : this.findRecommendedMineZone(options?.origin);
    if (zone?.kind !== 'mine' || !zone.policy.allowMine) return null;
    return planMineShaftSteps(zone, {
      ...(options?.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      ...(options?.targetY !== undefined ? { targetY: options.targetY } : {}),
      nowMs: this.#clock.nowMs(),
    });
  }

  /** Persists updated shaft excavation progress on a `mine` zone. */
  async recordMineProgress(
    zoneId: string,
    progress: { readonly currentY?: number; readonly stepsDug?: number; readonly targetY?: number },
  ): Promise<MarkedZone | null> {
    const existing = this.#zones.get(zoneId);
    if (existing?.kind !== 'mine' || !this.projectZone(existing).policy.allowMine) return null;
    const nowMs = this.#clock.nowMs();
    const base = existing.mineShaft ?? createInitialMineShaftState(existing.bounds);
    const nextShaft: MineShaftState = {
      ...base,
      currentY: progress.currentY !== undefined ? Math.floor(progress.currentY) : base.currentY,
      stepsDug: progress.stepsDug !== undefined ? Math.max(base.stepsDug, Math.floor(progress.stepsDug)) : base.stepsDug,
      targetY: progress.targetY !== undefined ? Math.floor(progress.targetY) : base.targetY,
      lastMinedAt: nowMs,
    };
    return await this.updateZone(zoneId, { mineShaft: nextShaft });
  }

  /**
   * Runs passive building discovery over freshly sampled blocks and
   * creates/expands `player_build` zones while respecting active markings and
   * self-placed blocks.
   */
  async ingestBlockSamples(
    samples: readonly BlockSample[],
    options?: Omit<PassiveDiscoveryOptions, 'selfPlacedKeys' | 'existingZones'>,
  ): Promise<PassiveIngestResult> {
    if (samples.length === 0) {
      return { created: [], updated: [], skippedByActive: 0, totalZones: this.#zones.size };
    }
    const candidates = detectPassiveBuildings(samples, {
      ...(options ?? {}),
      selfPlacedKeys: this.#selfPlacedKeys,
      existingZones: this.listZones(),
    });
    const nowMs = this.#clock.nowMs();
    const created: MarkedZone[] = [];
    const updated: MarkedZone[] = [];
    let skippedByActive = 0;

    for (const candidate of candidates) {
      if (this.#dismissedBounds.some((bounds) => zonesOverlap(bounds, candidate.bounds, 4))) {
        skippedByActive += 1;
        continue;
      }
      const existingList = [...this.#zones.values()];
      const isPassiveOrigin = (z: MarkedZone): boolean =>
        z.origin === 'passive' || z.id.startsWith('zone:passive:');

      // Explicit active markings supersede passive discovery in overlapping area.
      const overlapsActive = existingList.some(
        (z) => !isPassiveOrigin(z) && z.origin === 'active' && zonesOverlap(z.bounds, candidate.bounds, 2),
      );
      if (overlapsActive) {
        skippedByActive += 1;
        continue;
      }

      // Merge into an existing nearby passive player_build zone (including ones with edited policies) to avoid fragmenting one house.
      const mergeTarget = existingList.find(
        (z) => isPassiveOrigin(z) && z.kind === 'player_build' && zonesOverlap(z.bounds, candidate.bounds, 6),
      );
      if (mergeTarget !== undefined) {
        const union = mergeZoneBounds(mergeTarget.bounds, candidate.bounds);
        const unionSpanX = union.max.x - union.min.x + 1;
        const unionSpanZ = union.max.z - union.min.z + 1;
        const unionSpanY = union.max.y - union.min.y + 1;
        const unionOverlapsActive = existingList.some(
          (z) => !isPassiveOrigin(z) && z.origin === 'active' && zonesOverlap(z.bounds, union, 2),
        );
        // Cap passive union boxes so chain-merging cannot grow a house marker over a whole cave or into an active zone.
        const mergedBounds = !unionOverlapsActive && unionSpanX <= 24 && unionSpanZ <= 24 && unionSpanY <= 14
          ? union
          : mergeTarget.bounds;
        const boundsChanged = mergedBounds.min.x !== mergeTarget.bounds.min.x
          || mergedBounds.min.y !== mergeTarget.bounds.min.y
          || mergedBounds.min.z !== mergeTarget.bounds.min.z
          || mergedBounds.max.x !== mergeTarget.bounds.max.x
          || mergedBounds.max.y !== mergeTarget.bounds.max.y
          || mergedBounds.max.z !== mergeTarget.bounds.max.z;
        const nextZone: MarkedZone = {
          ...mergeTarget,
          bounds: mergedBounds,
          centroid: boundsCentroid(mergedBounds),
          confidence: Math.max(mergeTarget.confidence, candidate.confidence),
          evidence: mergeEvidence(mergeTarget.evidence, candidate.evidence),
          updatedAt: boundsChanged ? nowMs : mergeTarget.updatedAt,
          lastSeenAt: nowMs,
        };
        this.#zones.set(nextZone.id, nextZone);
        this.#world?.upsertPlace(zoneToPerceivedPlace(this.projectZone(nextZone)));
        if (boundsChanged) {
          updated.push(nextZone);
          await this.#persistUpsert(nextZone);
        }
        continue;
      }

      const id = createZoneId('player_build', 'passive', candidate.bounds);
      const zone: MarkedZone = {
        id,
        kind: 'player_build',
        origin: 'passive',
        label: candidate.label,
        bounds: copyBounds(candidate.bounds),
        centroid: copyVec3(candidate.centroid),
        bufferRadius: defaultBufferRadiusForKind('player_build'),
        policy: resolveZonePolicy('player_build'),
        affiliation: 'discovered',
        confidence: candidate.confidence,
        evidence: [...candidate.evidence],
        createdAt: nowMs,
        updatedAt: nowMs,
        lastSeenAt: nowMs,
      };
      this.#zones.set(zone.id, zone);
      this.#world?.upsertPlace(zoneToPerceivedPlace(this.projectZone(zone)));
      created.push(zone);
      await this.#persistUpsert(zone);
    }

    return { created, updated, skippedByActive, totalZones: this.#zones.size };
  }

  /**
   * Handles adapter-mod ownership evidence:
   * - `actorRole === 'self'` -> records self-placed block so passive scans ignore it;
   * - `actorRole === 'other'` -> automatically creates/expands a passive `player_build` zone.
   */
  async ingestOwnershipEvidence(evidence: OwnershipEvidence): Promise<MarkedZone | null> {
    const pos = evidence.position;
    if (pos === undefined) return null;
    if (evidence.actorRole === 'self' && (evidence.action === 'place' || evidence.action === 'build')) {
      this.recordSelfPlacement(pos);
      return null;
    }
    if (evidence.actorRole !== 'other' || (evidence.action !== 'place' && evidence.action !== 'build')) {
      return null;
    }
    const blockBounds: Bounds3D = normalizeZoneBounds({ min: pos, max: pos });
    const existingList = [...this.#zones.values()];
    if (existingList.some((z) => z.origin === 'active' && zonesOverlap(z.bounds, blockBounds, 2))) {
      return null;
    }
    const nowMs = this.#clock.nowMs();
    const actor = evidence.actorName ?? evidence.actorRef ?? '其他玩家';
    const noteLine = `观测到玩家 ${actor} 在 (${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}) 放置了 ${evidence.blockName ?? '方块'}`;
    const mergeTarget = existingList.find(
      (z) => z.origin === 'passive' && z.kind === 'player_build' && zonesOverlap(z.bounds, blockBounds, 5),
    );
    if (mergeTarget !== undefined) {
      const mergedBounds = mergeZoneBounds(mergeTarget.bounds, blockBounds);
      const resolvedOwner = mergeTarget.ownerRef ?? evidence.actorName ?? evidence.actorRef;
      const next: MarkedZone = {
        ...mergeTarget,
        bounds: mergedBounds,
        centroid: boundsCentroid(mergedBounds),
        ...(resolvedOwner !== undefined ? { ownerRef: resolvedOwner } : {}),
        confidence: Math.max(mergeTarget.confidence, 0.9),
        evidence: mergeEvidence(mergeTarget.evidence, [noteLine]),
        updatedAt: nowMs,
        lastSeenAt: nowMs,
      };
      this.#zones.set(next.id, next);
      this.#world?.upsertPlace(zoneToPerceivedPlace(this.projectZone(next)));
      await this.#persistUpsert(next);
      return next;
    }

    const id = createZoneId('player_build', 'passive', blockBounds);
    const zone: MarkedZone = {
      id,
      kind: 'player_build',
      origin: 'passive',
      label: `${actor}的建筑`,
      bounds: blockBounds,
      centroid: copyVec3(blockBounds.min),
      bufferRadius: defaultBufferRadiusForKind('player_build'),
      policy: resolveZonePolicy('player_build'),
      affiliation: 'discovered',
      ...(evidence.actorName !== undefined || evidence.actorRef !== undefined
        ? { ownerRef: evidence.actorName ?? evidence.actorRef }
        : {}),
      confidence: 0.9,
      evidence: [noteLine],
      createdAt: nowMs,
      updatedAt: nowMs,
      lastSeenAt: nowMs,
    };
    this.#zones.set(zone.id, zone);
    this.#world?.upsertPlace(zoneToPerceivedPlace(this.projectZone(zone)));
    await this.#persistUpsert(zone);
    return zone;
  }

  hasNoEntryZones(): boolean {
    for (const zone of this.#zones.values()) {
      if (!zone.policy.allowEnter) return true;
    }
    return false;
  }

  listSigns(near?: Vec3, radius?: number): readonly ObservedSign[] {
    let items = [...this.#signs.values()];
    if (near !== undefined && radius !== undefined && Number.isFinite(radius)) {
      const maxR = Math.max(0, radius);
      items = items.filter((s) => Math.hypot(s.position.x - near.x, s.position.y - near.y, s.position.z - near.z) <= maxR);
    }
    if (near !== undefined) {
      return items.sort((a, b) => {
        const da = Math.hypot(a.position.x - near.x, a.position.y - near.y, a.position.z - near.z);
        const db = Math.hypot(b.position.x - near.x, b.position.y - near.y, b.position.z - near.z);
        return da - db || compareText(a.id, b.id);
      });
    }
    return items.sort((a, b) => compareText(a.id, b.id));
  }

  /**
   * Ingests observed nearby signs, persists them to Atlas, and automatically
   * turns directive signs (e.g. "这是农场 闲人勿进", "公共建筑", "矿区") into
   * passive zone rules or attaches them onto overlapping zones.
   */
  async ingestSigns(rawSigns: readonly RawSignObservation[]): Promise<SignIngestResult> {
    if (rawSigns.length === 0) {
      return { signs: [], newSigns: [], createdZones: [], updatedZones: [], totalSigns: this.#signs.size };
    }
    const nowMs = this.#clock.nowMs();
    const observed: ObservedSign[] = [];
    const newSigns: ObservedSign[] = [];
    const createdZones: MarkedZone[] = [];
    const updatedZones: MarkedZone[] = [];

    for (const raw of rawSigns) {
      const candidateId = `sign:${Math.floor(raw.position.x)},${Math.floor(raw.position.y)},${Math.floor(raw.position.z)}`;
      const previous = this.#signs.get(candidateId);
      const built = buildObservedSign(raw, nowMs, previous);
      if (built === null) continue;

      let sign: ObservedSign = built;
      const textChanged = previous?.text !== built.text;

      if (sign.parsed.hasRule) {
        const signPos = sign.position;
        const nearbyZones = [...this.#zones.values()]
          .map((z) => ({ zone: z, dist: horizontalDistanceToBounds(signPos, z.bounds) }))
          .filter((entry) => entry.dist <= 6 && signPos.y >= entry.zone.bounds.min.y - 4 && signPos.y <= entry.zone.bounds.max.y + 6)
          .sort((a, b) => {
            if (a.zone.origin !== b.zone.origin) return a.zone.origin === 'active' ? -1 : 1;
            return a.dist - b.dist;
          });

        const closest = nearbyZones[0]?.zone;
        const signEvidence = `告示牌 (${signPos.x},${signPos.y},${signPos.z}): 「${sign.text}」 → ${sign.parsed.summary}`;

        if (closest !== undefined) {
          const mergedSignTexts = mergeEvidence(closest.signTexts ?? [], [sign.text], 8);
          const mergedEv = mergeEvidence(closest.evidence, [signEvidence]);
          if (closest.origin === 'active') {
            // Attach readable sign text onto active zone without overriding manual policy.
            const changed = mergedSignTexts.length !== (closest.signTexts?.length ?? 0);
            const nextActive: MarkedZone = {
              ...closest,
              signTexts: mergedSignTexts,
              evidence: mergedEv,
              lastSeenAt: nowMs,
              ...(changed ? { updatedAt: nowMs } : {}),
            };
            this.#zones.set(nextActive.id, nextActive);
            this.#world?.upsertPlace(zoneToPerceivedPlace(this.projectZone(nextActive)));
            if (changed) {
              updatedZones.push(nextActive);
              await this.#persistUpsert(nextActive);
            }
            sign = { ...sign, linkedZoneId: nextActive.id };
          } else {
            // Upgrade passive zone with sign's semantic kind, label & policy (e.g. farm + allowEnter:false).
            const nextKind = sign.parsed.kind ?? closest.kind;
            const mergedOverrides: ZonePolicyOverrides | undefined = sign.parsed.policyOverrides !== undefined
              ? { ...(closest.policyOverrides ?? {}), ...sign.parsed.policyOverrides }
              : closest.policyOverrides;
            const nextPolicy = resolveZonePolicy(nextKind, mergedOverrides);
            const nextLabel = sign.parsed.label ?? closest.label;
            const nextBuffer = nextKind !== closest.kind
              ? defaultBufferRadiusForKind(nextKind)
              : closest.bufferRadius;
            const changed = textChanged
              || nextKind !== closest.kind
              || nextLabel !== closest.label
              || nextPolicy.allowEnter !== closest.policy.allowEnter
              || nextPolicy.allowMine !== closest.policy.allowMine;
            const nextPassive: MarkedZone = {
              ...closest,
              kind: nextKind,
              label: nextLabel,
              bufferRadius: nextBuffer,
              policy: nextPolicy,
              ...(mergedOverrides !== undefined ? { policyOverrides: mergedOverrides } : {}),
              affiliation: defaultAffiliationForKind(nextKind),
              signTexts: mergedSignTexts,
              evidence: mergedEv,
              confidence: Math.max(closest.confidence, 0.96),
              lastSeenAt: nowMs,
              ...(changed ? { updatedAt: nowMs } : {}),
            };
            this.#zones.set(nextPassive.id, nextPassive);
            this.#world?.upsertPlace(zoneToPerceivedPlace(this.projectZone(nextPassive)));
            if (changed) {
              updatedZones.push(nextPassive);
              await this.#persistUpsert(nextPassive);
            }
            sign = { ...sign, linkedZoneId: nextPassive.id };
          }
        } else {
          // Auto-create a passive sign-derived zone around the sign.
          const kind: ZoneKind = sign.parsed.kind ?? (sign.parsed.noEntry ? 'protected' : 'player_build');
          const radius = kind === 'farm' || kind === 'mine' || kind === 'public_building' || kind === 'protected' ? 8 : 6;
          const bounds = boundsFromCenterRadius(signPos, radius, {
            yMin: Math.max(-64, signPos.y - 3),
            yMax: Math.min(319, signPos.y + 8),
          });
          const id = `zone:passive:sign:${kind}:${signPos.x},${signPos.y},${signPos.z}`;
          const existingById = this.#zones.get(id);
          const policy = resolveZonePolicy(kind, sign.parsed.policyOverrides);
          const label = sign.parsed.label ?? defaultLabelForKind(kind);
          const mineShaft = kind === 'mine' ? createInitialMineShaftState(bounds) : undefined;
          const zone: MarkedZone = {
            id,
            kind,
            origin: 'passive',
            label,
            bounds,
            centroid: boundsCentroid(bounds),
            bufferRadius: defaultBufferRadiusForKind(kind),
            policy,
            ...(sign.parsed.policyOverrides !== undefined ? { policyOverrides: sign.parsed.policyOverrides } : {}),
            affiliation: defaultAffiliationForKind(kind),
            signTexts: [sign.text],
            confidence: 0.96,
            evidence: [signEvidence],
            ...(mineShaft !== undefined ? { mineShaft } : {}),
            createdAt: existingById?.createdAt ?? nowMs,
            updatedAt: textChanged || existingById === undefined ? nowMs : existingById.updatedAt,
            lastSeenAt: nowMs,
          };
          this.#zones.set(zone.id, zone);
          this.#world?.upsertPlace(zoneToPerceivedPlace(this.projectZone(zone)));
          if (existingById === undefined) {
            createdZones.push(zone);
            await this.#persistUpsert(zone);
          } else if (textChanged) {
            updatedZones.push(zone);
            await this.#persistUpsert(zone);
          }
          sign = { ...sign, linkedZoneId: zone.id };
        }
      }

      this.#signs.set(sign.id, sign);
      observed.push(sign);
      if (previous === undefined) newSigns.push(sign);
      if (textChanged || sign.linkedZoneId !== previous.linkedZoneId) {
        await this.#persistSign(sign);
      }
    }

    return {
      signs: observed,
      newSigns,
      createdZones: createdZones.map((zone) => this.projectZone(zone)),
      updatedZones: updatedZones.map((zone) => this.projectZone(zone)),
      totalSigns: this.#signs.size,
    };
  }

  /**
   * Builds a compact, high-signal awareness block suitable for direct MCP tool
   * response injection so even small/weaker LLMs immediately see nearby signs,
   * active/passive zone policies, and safety reminders.
   */
  buildAwarenessSummary(origin?: Vec3): ZoneAwarenessSummary {
    const allZones = this.listZones();
    const currentZones: {
      readonly id: string;
      readonly kind: ZoneKind;
      readonly origin: ZoneOrigin;
      readonly label: string;
      readonly relation: 'core' | 'buffer';
      readonly policySummary: string;
      readonly bufferRadius: number;
      readonly signTexts?: readonly string[];
    }[] = [];
    const warnings: string[] = [];

    if (origin !== undefined) {
      for (const zone of allZones) {
        if (isPositionInZoneCore(origin, zone)) {
          currentZones.push({
            id: zone.id,
            kind: zone.kind,
            origin: zone.origin,
            label: zone.label,
            relation: 'core',
            policySummary: formatZonePolicySummary(zone),
            bufferRadius: zone.bufferRadius,
            ...(zone.signTexts !== undefined && zone.signTexts.length > 0 ? { signTexts: zone.signTexts } : {}),
          });
          if (!zone.policy.allowEnter) {
            warnings.push(`⚠️ 你正处于禁入区域「${zone.label}」内，请立即离开！`);
          } else if (zone.kind === 'public_building') {
            warnings.push(`ℹ️ 你位于公共建筑「${zone.label}」内：可以使用/拿取/储存/摆放工具方块，但禁止破坏或周边${zone.bufferRadius}格内挖矿。`);
          } else if (zone.kind === 'player_build') {
            warnings.push(`⚠️ 你靠近玩家建筑「${zone.label}」：严禁破坏、挖矿、放置或私拿箱子。`);
          }
        } else if (isPositionInZoneBuffer(origin, zone) && !zone.policy.allowMine) {
          currentZones.push({
            id: zone.id,
            kind: zone.kind,
            origin: zone.origin,
            label: zone.label,
            relation: 'buffer',
            policySummary: formatZonePolicySummary(zone),
            bufferRadius: zone.bufferRadius,
            ...(zone.signTexts !== undefined && zone.signTexts.length > 0 ? { signTexts: zone.signTexts } : {}),
          });
          warnings.push(`ℹ️ 你位于「${zone.label}」的${zone.bufferRadius}格禁采保护缓冲区内：如需挖矿请远离或前往已标记矿区。`);
        }
      }
    }

    const nearbyZones = allZones
      .map((zone) => ({
        zone,
        distance: origin !== undefined ? Math.round(horizontalDistanceToBounds(origin, zone.bounds) * 10) / 10 : undefined,
      }))
      .filter((entry) => entry.distance === undefined || entry.distance <= 64)
      .sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0))
      .slice(0, 6)
      .map(({ zone, distance }) => ({
        id: zone.id,
        kind: zone.kind,
        origin: zone.origin,
        label: zone.label,
        ...(distance !== undefined ? { distance } : {}),
        centroid: copyVec3(zone.centroid),
        policySummary: formatZonePolicySummary(zone),
        ...(zone.signTexts !== undefined && zone.signTexts.length > 0 ? { signTexts: zone.signTexts } : {}),
      }));

    const nearbySigns = this.listSigns(origin, origin !== undefined ? 48 : undefined)
      .slice(0, 6)
      .map((sign) => {
        const distance = origin !== undefined
          ? Math.round(Math.hypot(sign.position.x - origin.x, sign.position.y - origin.y, sign.position.z - origin.z) * 10) / 10
          : undefined;
        if (sign.parsed.noEntry && (distance === undefined || distance <= 24)) {
          warnings.push(`🪧 附近禁入告示牌 (${sign.position.x},${sign.position.y},${sign.position.z})：「${sign.text}」→ ${sign.parsed.summary}`);
        }
        return {
          id: sign.id,
          position: copyVec3(sign.position),
          ...(distance !== undefined ? { distance } : {}),
          text: sign.text,
          rule: sign.parsed.summary,
          noEntry: sign.parsed.noEntry,
          ...(sign.linkedZoneId !== undefined ? { linkedZoneId: sign.linkedZoneId } : {}),
        };
      });

    const recommendedMine = this.findRecommendedMineZone(origin);

    return {
      currentZones,
      nearbyZones,
      nearbySigns,
      ...(recommendedMine !== undefined
        ? {
            recommendedMineZone: {
              id: recommendedMine.id,
              label: recommendedMine.label,
              centroid: copyVec3(recommendedMine.centroid),
              ...(recommendedMine.mineShaft !== undefined
                ? {
                    currentY: recommendedMine.mineShaft.currentY,
                    targetY: recommendedMine.mineShaft.targetY,
                  }
                : {}),
            },
          }
        : {}),
      warnings: [...new Set(warnings)].slice(0, 6),
    };
  }

  /** Builds a ContextBroker provider exposing all marked zones and nearby signs to Chat/Worker/Plugin. */
  createContextProvider(): ContextProvider {
    return {
      id: ZONE_CONTEXT_PROVIDER_ID,
      name: 'MarkedZonesAndSigns',
      audiences: ['chat', 'worker', 'plugin'],
      provide: (): readonly ContextItem[] => {
        const zones = this.listZones();
        const zoneItems: ContextItem[] = zones.map((zone): ContextItem => {
          const originTag = zone.origin === 'active' ? '主动标记' : '被动发现';
          const shaftText = zone.mineShaft !== undefined
            ? ` 矿井进度Y=${zone.mineShaft.currentY}->${zone.mineShaft.targetY}(${zone.mineShaft.stepsDug}步)`
            : '';
          const signNote = zone.signTexts !== undefined && zone.signTexts.length > 0
            ? ` 告示牌:「${zone.signTexts.join('；')}」`
            : '';
          const summary = `zone[${originTag}] ${zone.kind} "${zone.label}" [${formatZonePolicySummary(zone)}] at (${zone.centroid.x},${zone.centroid.y},${zone.centroid.z}) bounds (${zone.bounds.min.x},${zone.bounds.min.y},${zone.bounds.min.z})..(${zone.bounds.max.x},${zone.bounds.max.y},${zone.bounds.max.z})${shaftText}${signNote}`;
          return {
            id: `zone:${zone.id}`,
            kind: 'zone',
            summary,
            priority: !zone.policy.allowEnter ? 72 : zone.origin === 'active' ? 62 : 52,
            data: zone,
            provenance: {
              source: zone.origin === 'active' ? 'runtime' : 'protocol-observed',
              confidence: zone.confidence,
              observedAt: zone.lastSeenAt,
            },
          };
        });
        const signItems: ContextItem[] = this.listSigns().slice(0, 12).map((sign): ContextItem => ({
          id: sign.id,
          kind: 'sign',
          summary: `sign at (${sign.position.x},${sign.position.y},${sign.position.z}): "${sign.text}" [${sign.parsed.summary}]`,
          priority: sign.parsed.noEntry ? 70 : 55,
          data: sign,
          provenance: {
            source: 'protocol-observed',
            confidence: 0.98,
            observedAt: sign.lastSeenAt,
          },
        }));
        return [...zoneItems, ...signItems];
      },
    };
  }

  #trimSelfPlacedKeys(): void {
    while (this.#selfPlacedKeys.size > MAX_SELF_PLACED_KEYS) {
      const oldest = this.#selfPlacedKeys.values().next().value;
      if (oldest === undefined) break;
      this.#selfPlacedKeys.delete(oldest);
    }
  }

  #schedulePersistSelfPlacements(): void {
    if (this.#atlas === null) return;
    this.#selfPlaceDirty = true;
    if (this.#selfPlaceFlushPromise !== null) return;
    this.#selfPlaceFlushPromise = Promise.resolve().then(async () => {
      try {
        while (this.#selfPlaceDirty) {
          this.#selfPlaceDirty = false;
          await this.#persistSelfPlacementsNow();
        }
      } finally {
        this.#selfPlaceFlushPromise = null;
        if (this.#selfPlaceDirty) this.#schedulePersistSelfPlacements();
      }
    });
  }

  async #persistSelfPlacementsNow(): Promise<void> {
    const id = this.#selfPlacementsHotspotId;
    if (this.#atlas === null || id === undefined) return;
    const nowIso = atlasIsoFromEpochMs(this.#clock.nowMs());
    try {
      await this.#atlas.upsertHotspot({
        scopeKey: this.#scopeKey,
        id,
        type: 'other',
        subtype: 'zone:meta',
        label: 'AI self-placed blocks',
        affiliation: 'self',
        confidence: 1,
        source: 'zone-meta',
        status: 'active',
        evidence: [],
        metadata: {
          version: 1,
          keys: [...this.#selfPlacedKeys],
        },
        firstSeen: nowIso,
        lastSeen: nowIso,
        updatedAt: nowIso,
      });
    } catch (error: unknown) {
      this.#logger?.warn('zone-manager: failed to persist self placements', {
        scopeKey: this.#scopeKey,
        error: errorMessage(error),
      });
    }
  }

  async #persistDismissedBounds(): Promise<void> {
    if (this.#atlas === null) return;
    const nowIso = atlasIsoFromEpochMs(this.#clock.nowMs());
    try {
      await this.#atlas.upsertHotspot({
        scopeKey: this.#scopeKey,
        id: DISMISSED_BOUNDS_HOTSPOT_ID,
        type: 'other',
        subtype: 'zone:meta',
        label: 'Dismissed passive zone bounds',
        affiliation: 'self',
        confidence: 1,
        source: 'zone-meta',
        status: 'active',
        evidence: [],
        metadata: {
          version: 1,
          bounds: this.#dismissedBounds.map(copyBounds),
        },
        firstSeen: nowIso,
        lastSeen: nowIso,
        updatedAt: nowIso,
      });
    } catch (error: unknown) {
      this.#logger?.warn('zone-manager: failed to persist dismissed bounds', {
        scopeKey: this.#scopeKey,
        error: errorMessage(error),
      });
    }
  }

  async #persistSign(sign: ObservedSign): Promise<void> {
    if (this.#atlas === null) return;
    try {
      await this.#atlas.upsertHotspot(signToAtlasHotspot(sign, this.#scopeKey));
    } catch (error: unknown) {
      this.#logger?.warn('zone-manager: failed to persist sign', {
        scopeKey: this.#scopeKey,
        signId: sign.id,
        error: errorMessage(error),
      });
    }
  }

  async #persistUpsert(zone: MarkedZone): Promise<void> {
    if (this.#atlas === null) return;
    try {
      await this.#atlas.upsertHotspot(zoneToAtlasHotspot(zone, this.#scopeKey));
    } catch (error: unknown) {
      this.#logger?.warn('zone-manager: failed to persist zone', {
        scopeKey: this.#scopeKey,
        zoneId: zone.id,
        error: errorMessage(error),
      });
    }
  }

  async #persistDelete(ids: readonly string[]): Promise<void> {
    if (this.#atlas === null || ids.length === 0) return;
    try {
      await this.#atlas.deleteHotspots(this.#scopeKey, ids);
    } catch (error: unknown) {
      this.#logger?.warn('zone-manager: failed to delete persisted zones', {
        scopeKey: this.#scopeKey,
        ids,
        error: errorMessage(error),
      });
    }
  }
}

export function createZoneManager(options: ZoneManagerOptions): ZoneManager {
  return new ZoneManager(options);
}
