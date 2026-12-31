/**
 * Persistent incident and environmental-risk memory backed by the async
 * `MemoryRepository`.
 *
 * The world contains more hazards than a hand-written block list can cover.
 * This module learns from observed damage and server death messages, stores the
 * evidence with a confidence score, and lets navigation reject remembered risk
 * locations later. Damage classification is injected via `DamageClassifierPort`.
 */
import type { ClockPort, IdPort } from '../../ports/platform.ts';
import type { DamageClassifierPort, DamageHit } from './deps.ts';
import {
  asArray,
  cloneValue,
  isRecord,
  pickText,
  pickValue,
  toFiniteNumber,
  toText,
  toVec3,
  truthyText,
} from './deps.ts';
import type { MemoryRepository } from './repository.ts';
import { normalizeScope, sameScope, scopeKey } from './scope.ts';
import type {
  CandidateRecord,
  HazardRecord,
  IncidentRecord,
  JsonRecord,
  MemoryScope,
  Vec3,
} from './types.ts';

const ENTITY_HAZARD_TTL_MS = 10 * 60 * 1000;
const REPEATED_ENTITY_HAZARD_TTL_MS = 30 * 60 * 1000;
const TRANSIENT_ENVIRONMENT_TTL_MS = 5 * 60 * 1000;

export interface ParsedDeathEvidence {
  sourceName: string;
  sourceKind: string;
  type: string;
  confidence: number;
  evidence: string;
}

export interface IncidentMemoryOptions {
  clock: ClockPort;
  ids: IdPort;
  damage: DamageClassifierPort;
  incidentLimit?: number;
  hazardLimit?: number;
  candidateLimit?: number;
}

interface CompactBlock {
  name: string;
  position: Vec3;
  stateId?: number;
  boundingBox?: string;
  solid?: boolean;
  properties?: JsonRecord;
}

interface CompactEntity {
  id?: unknown;
  name: string;
  position: Vec3;
  distance?: number;
  archetype?: string;
  lineOfSight?: boolean;
}

interface DeathEvidence {
  position: Vec3 | null;
  scope: MemoryScope;
  nearbyBlocks: CompactBlock[];
  nearbyEntities: CompactEntity[];
  incident: IncidentRecord;
}

export interface RecordIncidentInput {
  type?: unknown;
  sourceName?: unknown;
  sourceKind?: unknown;
  confidence?: unknown;
  position?: unknown;
  damage?: unknown;
  health?: unknown;
  evidence?: unknown;
  sourceId?: unknown;
  scope?: Partial<MemoryScope> | null;
  details?: unknown;
}

export interface FindRiskOptions {
  scope?: Partial<MemoryScope> | null;
  radius?: unknown;
  minConfidence?: unknown;
  now?: unknown;
}

export interface ActiveHazardsOptions {
  scope?: Partial<MemoryScope> | null;
  limit?: unknown;
  now?: unknown;
}

export interface RecentOptions {
  scope?: Partial<MemoryScope> | null;
  limit?: unknown;
}

export interface RecentIncidentsResult extends JsonRecord {
  ok: true;
  incidents: IncidentRecord[];
  hazards: HazardRecord[];
  candidates: CandidateRecord[];
}

export interface RecentDeathsOptions {
  scope?: Partial<MemoryScope> | null;
  withinMs?: unknown;
  now?: unknown;
  limit?: unknown;
}

export interface IncidentSummary extends JsonRecord {
  source: 'sqlite';
  incidents: number;
  hazards: number;
  candidates: number;
  activeScope: Partial<MemoryScope>;
  lastIncident: IncidentRecord | null;
}

export interface ObserveChatOptions {
  username?: unknown;
  scope?: Partial<MemoryScope> | null;
  position?: unknown;
  players?: unknown;
}

/* --------------------------------- pure helpers -------------------------------- */

export function normalizeName(value: unknown): string {
  return truthyText(value)
    .toLowerCase()
    .replace(/^minecraft:/, '')
    .replace(/[\s_:-]+/g, ' ')
    .trim();
}

function isSiteBoundHazard(value: unknown): boolean {
  return isRecord(value) && value['sourceKind'] === 'environment';
}

function isTransientEnvironmentSource(name: unknown): boolean {
  return /^(?:water|flowing water|bubble column|seagrass|tall seagrass|kelp|fire|campfire)$/i
    .test(truthyText(name).trim());
}

function isActiveEntityEvidence(
  value: unknown,
  atMs: number,
  isPlayer: (source: unknown) => boolean,
): boolean {
  if (!isRecord(value)) return false;
  const sourceKind = value['sourceKind'];
  const sourceName = value['sourceName'];
  if (sourceKind === 'player' || (sourceKind === 'entity' && isPlayer({ name: sourceName }))) return false;
  if (sourceKind !== 'entity' && !isTransientEnvironmentSource(sourceName)) return true;
  const lastAtRaw = truthyText(value['lastAt']) || truthyText(value['at']);
  const lastAt = Date.parse(lastAtRaw);
  if (!Number.isFinite(lastAt)) return false;
  const ttl = isTransientEnvironmentSource(sourceName)
    ? TRANSIENT_ENVIRONMENT_TTL_MS
    : Number(value['count']) >= 3 ? REPEATED_ENTITY_HAZARD_TTL_MS : ENTITY_HAZARD_TTL_MS;
  return atMs >= lastAt && atMs - lastAt <= ttl;
}

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

const GENERIC_MATCH_TOKENS = new Set([
  'block', 'iron', 'gold', 'stone', 'wood', 'oak', 'dark', 'light', 'like', 'contact', 'hazard', 'damage',
]);

export function namesMatch(sourceName: unknown, blockName: unknown): boolean {
  const source = normalizeName(sourceName);
  const block = normalizeName(blockName);
  if (!source || !block) return false;
  if (source === block || source.includes(block) || block.includes(source)) return true;
  const blockTokens = new Set(block.split(' ').filter(Boolean));
  const sourceTokens = source.split(' ').filter((token) => (
    token.length >= 4 && !GENERIC_MATCH_TOKENS.has(token)
  ));
  return sourceTokens.some((token) => blockTokens.has(token));
}

function isOrdinaryTerrainOrDecoration(name: unknown): boolean {
  return /(?:^|[ _:])(air|grass|dirt|stone|deepslate|sand|gravel|clay|netherrack|end stone|mycelium|podzol|farmland|path|short grass|fern|flower|leaves|vine|crop|sapling|moss)(?:$|[ _:])/
    .test(normalizeName(name));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseDeathMessage(text: unknown, username: unknown = 'Offline'): ParsedDeathEvidence | null {
  const raw = truthyText(text).trim();
  const victim = truthyText(username) || 'Offline';
  const prefix = escapeRegExp(victim);
  let match = new RegExp(`^${prefix} walked into (?:a |an )?(.+?)(?: while (?:trying to )?escape .*)?$`, 'i').exec(raw);
  if (match) {
    return {
      sourceName: (match[1] ?? '').trim(), sourceKind: 'environment', type: 'contact_damage',
      confidence: 1, evidence: raw,
    };
  }
  match = new RegExp(`^${prefix} was (?:slain|killed|impaled|stung|crushed|squashed|flattened) by (.+)$`, 'i').exec(raw);
  if (match) {
    return {
      sourceName: (match[1] ?? '').trim(), sourceKind: 'entity', type: 'combat_damage',
      confidence: 1, evidence: raw,
    };
  }
  match = new RegExp(`^${prefix} was shot by (.+)$`, 'i').exec(raw);
  if (match) {
    return {
      sourceName: (match[1] ?? '').trim(), sourceKind: 'entity', type: 'projectile_damage',
      confidence: 1, evidence: raw,
    };
  }
  match = new RegExp(`^${prefix} was (?:pierced|stung|hit) by (.+)$`, 'i').exec(raw);
  if (match) {
    return {
      sourceName: (match[1] ?? '').trim(), sourceKind: 'unknown', type: 'damage',
      confidence: 0.9, evidence: raw,
    };
  }
  if (new RegExp(`^${prefix} was pricked to death$`, 'i').test(raw)) {
    return { sourceName: 'cactus-like contact hazard', sourceKind: 'environment', type: 'contact_damage', confidence: 0.95, evidence: raw };
  }
  if (new RegExp(`^${prefix} went up in flames$`, 'i').test(raw)) {
    return { sourceName: 'fire', sourceKind: 'environment', type: 'fire_damage', confidence: 0.95, evidence: raw };
  }
  if (new RegExp(`^${prefix} burned to death$`, 'i').test(raw)) {
    return { sourceName: 'fire', sourceKind: 'environment', type: 'fire_damage', confidence: 0.95, evidence: raw };
  }
  if (new RegExp(`^${prefix} drowned$`, 'i').test(raw)) {
    return { sourceName: 'water', sourceKind: 'environment', type: 'drowning', confidence: 0.95, evidence: raw };
  }
  if (new RegExp(`^${prefix} hit the ground too hard$`, 'i').test(raw)) {
    return { sourceName: 'fall', sourceKind: 'environment', type: 'fall_damage', confidence: 0.95, evidence: raw };
  }
  match = new RegExp(`^${prefix} (?:suffocated|died from a fall|fell out of the world|was doomed to fall)$`, 'i').exec(raw);
  if (match) {
    const sourceName = /suffocated/i.test(raw) ? 'suffocation' : /world/i.test(raw) ? 'void' : 'fall';
    return { sourceName, sourceKind: 'environment', type: 'environment_damage', confidence: 0.9, evidence: raw };
  }
  match = new RegExp(`^${prefix} (?:died|was killed) (?:because of|by) (.+)$`, 'i').exec(raw);
  if (match) {
    return {
      sourceName: (match[1] ?? '').trim(), sourceKind: 'unknown', type: 'damage',
      confidence: 0.85, evidence: raw,
    };
  }
  return null;
}

export const parseSystemDamage: (text: unknown, username?: unknown) => ParsedDeathEvidence | null = parseDeathMessage;

function compactNearbyBlock(input: unknown): CompactBlock | null {
  if (!isRecord(input)) return null;
  const position = toVec3(input['position'] ?? input['pos']);
  const name = (truthyText(input['name']) || truthyText(input['displayName'])).trim();
  if (!position || !name || /^(air|cave_air|void_air|empty)$/i.test(name)) return null;
  const stateRaw = input['stateId'];
  const boundingRaw = input['boundingBox'];
  const propertiesRaw = input['properties'];
  return {
    name,
    position,
    ...(stateRaw !== undefined && stateRaw !== null ? { stateId: Number(stateRaw) } : {}),
    ...(boundingRaw ? { boundingBox: toText(boundingRaw) } : {}),
    ...(input['solid'] !== undefined ? { solid: Boolean(input['solid']) } : {}),
    ...(isRecord(propertiesRaw) ? { properties: cloneValue(propertiesRaw) } : {}),
  };
}

function compactNearbyEntity(input: unknown): CompactEntity | null {
  if (!isRecord(input)) return null;
  const position = toVec3(input['position'] ?? input['pos']);
  const name = truthyText(input['name']) || truthyText(input['displayName']) || truthyText(input['type']);
  if (!position || !name) return null;
  const idRaw = input['id'];
  const distanceRaw = input['distance'];
  const distanceNum = Number(distanceRaw);
  return {
    ...(idRaw !== undefined && idRaw !== null ? { id: idRaw } : {}),
    name,
    position,
    ...(distanceRaw !== undefined && Number.isFinite(distanceNum) ? { distance: distanceNum } : {}),
    ...(truthyText(input['archetype']) ? { archetype: toText(input['archetype']) } : {}),
    ...(input['lineOfSight'] !== undefined ? { lineOfSight: Boolean(input['lineOfSight']) } : {}),
  };
}

function compactBlockList(value: unknown): CompactBlock[] {
  const out: CompactBlock[] = [];
  for (const item of asArray(value)) {
    const block = compactNearbyBlock(item);
    if (block) out.push(block);
  }
  return out.slice(0, 32);
}

function compactEntityList(value: unknown): CompactEntity[] {
  const out: CompactEntity[] = [];
  for (const item of asArray(value)) {
    const entity = compactNearbyEntity(item);
    if (entity) out.push(entity);
  }
  return out.slice(0, 16);
}

function attackerName(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return truthyText(value['username']) || truthyText(value['name']) || null;
}

function attackerId(value: unknown): string | number | null {
  if (!isRecord(value)) return null;
  const id = value['id'];
  if (typeof id === 'string' || typeof id === 'number') return id;
  return id === undefined || id === null ? null : toText(id);
}

/* --------------------------------- service --------------------------------- */

export class IncidentMemory {
  readonly incidentLimit: number;
  readonly hazardLimit: number;
  readonly candidateLimit: number;
  activeScope: MemoryScope = { serverKey: 'local', dimension: 'overworld' };

  private readonly repository: MemoryRepository;
  private readonly clock: ClockPort;
  private readonly ids: IdPort;
  private readonly damage: DamageClassifierPort;
  private hits: DamageHit[] = [];
  private lastDamage: IncidentRecord | null = null;
  private lastDeathEvidence: DeathEvidence | null = null;

  constructor(repository: MemoryRepository, options: IncidentMemoryOptions) {
    this.repository = repository;
    this.clock = options.clock;
    this.ids = options.ids;
    this.damage = options.damage;
    this.incidentLimit = Math.max(50, Number(options.incidentLimit) || 400);
    this.hazardLimit = Math.max(50, Number(options.hazardLimit) || 300);
    this.candidateLimit = Math.max(100, Number(options.candidateLimit) || 1000);
  }

  resetEvidence(): void {
    this.hits = [];
    this.lastDamage = null;
    this.lastDeathEvidence = null;
  }

  setActiveScope(scope: Partial<MemoryScope> | null | undefined): void {
    if (!sameScope(scope, this.activeScope)) this.resetEvidence();
    this.activeScope = normalizeScope(scope);
  }

  private async record(input: RecordIncidentInput): Promise<IncidentRecord> {
    const normalizedScope = normalizeScope(input.scope ?? this.activeScope);
    const pos = toVec3(input.position);
    const nowMs = this.clock.nowMs();
    const at = this.clock.nowIso();
    const rawDetails = isRecord(input.details) ? cloneValue(input.details) : null;
    const rawSourceId = input.sourceId;
    const sourceId = typeof rawSourceId === 'string' || typeof rawSourceId === 'number'
      ? rawSourceId
      : rawSourceId === undefined || rawSourceId === null ? null : toText(rawSourceId);
    const damage = toFiniteNumber(input.damage);
    const health = toFiniteNumber(input.health);
    const evidence = truthyText(input.evidence).slice(0, 800);
    const incident: IncidentRecord = {
      id: `incident-${String(nowMs)}-${this.ids.uuid().slice(0, 8)}`,
      at,
      scope: normalizedScope,
      type: truthyText(input.type) || 'unknown_damage',
      sourceName: truthyText(input.sourceName) || 'unknown',
      sourceKind: truthyText(input.sourceKind) || 'unknown',
      confidence: Math.max(0, Math.min(1, Number(input.confidence) || 0)),
      ...(sourceId !== null ? { sourceId } : {}),
      ...(pos ? { position: pos } : {}),
      ...(damage !== null ? { damage } : {}),
      ...(health !== null ? { health } : {}),
      ...(evidence ? { evidence } : {}),
      ...(rawDetails ? { details: rawDetails } : {}),
    };
    await this.repository.insertIncident(incident);
    await this.repository.trimIncidents(this.incidentLimit);

    // Only high-confidence, positioned environmental evidence becomes a site
    // hazard. Moving entities stay in incident history and are avoided live.
    const danger = rawDetails ? rawDetails['danger'] : undefined;
    if (pos && isSiteBoundHazard(incident) && danger !== false
      && incident.confidence >= 0.65 && incident.sourceName !== 'unknown') {
      const key = `${scopeKey(normalizedScope)}|${String(Math.round(pos.x))},${String(Math.round(pos.y))},${String(Math.round(pos.z))}|${incident.sourceName.toLowerCase()}`;
      const hazards = await this.repository.listHazards(scopeKey(normalizedScope));
      const oldHazard = hazards.find((hazard) => hazard.key === key);
      const hazard: HazardRecord = {
        key,
        scope: normalizedScope,
        position: pos,
        sourceName: incident.sourceName,
        sourceKind: incident.sourceKind,
        type: incident.type,
        confidence: Math.max(Number(oldHazard?.confidence) || 0, incident.confidence),
        count: (Number(oldHazard?.count) || 0) + 1,
        firstAt: oldHazard?.firstAt ?? incident.at,
        lastAt: incident.at,
        radius: Math.max(1.25, Number(oldHazard?.radius) || 1.25),
      };
      await this.repository.upsertHazard(hazard);
    }
    await this.repository.trimHazards(this.hazardLimit);
    return cloneValue(incident);
  }

  private candidateKey(scope: MemoryScope, block: CompactBlock): string {
    const normalized = normalizeScope(scope);
    return `${scopeKey(normalized)}|${String(Math.floor(block.position.x))},${String(Math.floor(block.position.y))},${String(Math.floor(block.position.z))}|${normalizeName(block.name)}`;
  }

  private async learnEnvironmentalCandidates(
    blocks: readonly unknown[],
    scope: Partial<MemoryScope> | null | undefined,
    origin: unknown = null,
  ): Promise<CandidateRecord[]> {
    if (!blocks.length) return [];
    const normalizedScope = normalizeScope(scope ?? this.activeScope);
    const sk = scopeKey(normalizedScope);
    const originPos = toVec3(origin);
    const originFloorY = originPos ? Math.floor(originPos.y) : null;
    const existingRows = await this.repository.listCandidates(sk);
    const existing = new Map<string, CandidateRecord>(existingRows.map((row) => [row.key, row]));
    const nowMs = this.clock.nowMs();
    const at = this.clock.nowIso();
    const learned: CandidateRecord[] = [];
    for (const rawBlock of blocks) {
      const block = compactNearbyBlock(rawBlock);
      if (!block) continue;
      const key = this.candidateKey(normalizedScope, block);
      const prev = existing.get(key);
      const old = prev && nowMs - Date.parse(prev.lastAt) <= 30000 ? prev : null;
      const horizontalDistance = originPos
        ? Math.hypot(block.position.x - originPos.x, block.position.z - originPos.z)
        : Infinity;
      const verticalDistance = originFloorY === null ? Infinity : Math.abs(block.position.y - originFloorY);
      const contactLikely = Boolean(old?.contactLikely)
        || (horizontalDistance <= 1.6 && verticalDistance <= 1 && !isOrdinaryTerrainOrDecoration(block.name));
      const candidate: CandidateRecord = {
        key,
        scope: normalizedScope,
        position: block.position,
        blockName: block.name,
        ...(block.stateId !== undefined ? { stateId: block.stateId } : {}),
        ...(block.boundingBox !== undefined ? { boundingBox: block.boundingBox } : {}),
        ...(block.solid !== undefined ? { solid: block.solid } : {}),
        ...(block.properties !== undefined ? { properties: block.properties } : {}),
        contactLikely,
        confidence: Math.min(0.6, Math.max(0.2, Number(old?.confidence) || 0.2) + (old ? 0.12 : 0)),
        observations: (Number(old?.observations) || 0) + 1,
        firstAt: old?.firstAt ?? at,
        lastAt: at,
      };
      await this.repository.upsertCandidate(candidate);
      existing.set(key, candidate);
      learned.push(cloneValue(candidate));
    }
    await this.repository.trimCandidates(this.candidateLimit);
    return learned;
  }

  private async promoteCandidate(
    candidate: CandidateRecord,
    options: {
      sourceName?: unknown;
      sourceKind?: string;
      type?: string;
      confidence?: unknown;
    } = {},
  ): Promise<HazardRecord | null> {
    if (!candidate.key) return null;
    const scope = normalizeScope(candidate.scope);
    const sk = scopeKey(scope);
    const rows = await this.repository.listCandidates(sk);
    const current = rows.find((row) => row.key === candidate.key);
    const live: CandidateRecord = cloneValue(current ?? candidate);
    const at = this.clock.nowIso();
    const rawConfidence = options.confidence === undefined ? 0.9 : Number(options.confidence) || 0;
    live.confidence = Math.max(Number.isFinite(live.confidence) ? live.confidence : 0, Math.min(1, rawConfidence));
    live.sourceName = pickText(options.sourceName, live.blockName);
    live.sourceKind = options.sourceKind ?? 'environment';
    live.type = options.type ?? 'contact_damage';
    live.lastAt = at;
    const key = `${sk}|${String(Math.round(live.position.x))},${String(Math.round(live.position.y))},${String(Math.round(live.position.z))}|${live.sourceName.toLowerCase()}`;
    const hazards = await this.repository.listHazards(sk);
    const oldHazard = hazards.find((hazard) => hazard.key === key);
    const hazard: HazardRecord = {
      key,
      scope: scope,
      position: live.position,
      sourceName: live.sourceName,
      sourceKind: live.sourceKind,
      type: live.type,
      confidence: Math.max(Number(oldHazard?.confidence) || 0, live.confidence),
      count: (Number(oldHazard?.count) || 0) + 1,
      firstAt: oldHazard?.firstAt ?? at,
      lastAt: at,
      radius: Math.max(1.25, Number(oldHazard?.radius) || 1.25),
    };
    await this.repository.upsertCandidate(live);
    await this.repository.upsertHazard(hazard);
    return cloneValue(hazard);
  }

  private async promoteCandidatesFromEvidence(
    parsed: ParsedDeathEvidence,
    scope: Partial<MemoryScope> | null | undefined,
    position: unknown,
  ): Promise<HazardRecord[]> {
    if (parsed.sourceKind !== 'environment') return [];
    const normalizedScope = normalizeScope(scope ?? this.activeScope);
    const base = toVec3(position) ?? this.lastDamage?.position ?? null;
    if (!base) return [];
    const rows = await this.repository.listCandidates(scopeKey(normalizedScope));
    const nearby = rows
      .filter((candidate) => scopeKey(candidate.scope) === scopeKey(normalizedScope))
      .map((candidate) => ({ candidate, distance: distance(base, candidate.position) }))
      .filter((item) => item.distance <= 3.5)
      .sort((a, b) => a.distance - b.distance);
    const exact = nearby.filter(({ candidate }) => namesMatch(parsed.sourceName, candidate.blockName));
    const fallbackContact = !exact.length && parsed.type === 'contact_damage'
      ? nearby.filter(({ candidate }) => candidate.contactLikely).slice(0, 2)
      : [];
    const selected = exact.length ? exact.slice(0, 3) : fallbackContact;
    const promoted: HazardRecord[] = [];
    for (const { candidate } of selected) {
      const hazard = await this.promoteCandidate(candidate, {
        sourceName: parsed.sourceName,
        sourceKind: parsed.sourceKind,
        type: parsed.type,
        confidence: parsed.confidence,
      });
      if (hazard) promoted.push(hazard);
    }
    return promoted;
  }

  private async rememberedEntitySource(
    name: unknown,
    scope: Partial<MemoryScope> | null | undefined,
  ): Promise<IncidentRecord | null> {
    const wanted = scopeKey(scope ?? this.activeScope);
    const incidents = await this.repository.listIncidents(wanted);
    const nowMs = this.clock.nowMs();
    for (const incident of incidents) {
      if (scopeKey(incident.scope) === wanted
        && incident.sourceKind === 'entity'
        && incident.confidence >= 0.65
        && isActiveEntityEvidence(incident, nowMs, (source) => this.damage.isPlayerSource(source))
        && namesMatch(incident.sourceName, name)) {
        return incident;
      }
    }
    return null;
  }

  async isKnownEntityHostile(name: unknown, scope: Partial<MemoryScope> | null = null): Promise<boolean> {
    if (this.damage.isPlayerSource({ name })) return false;
    return (await this.rememberedEntitySource(name, scope)) !== null;
  }

  async recordDamage(
    data: JsonRecord = {},
    options: { scope?: Partial<MemoryScope> | null } = {},
  ): Promise<IncidentRecord> {
    const scope = options.scope ?? null;
    const rawAttacker = data['attacker'];
    const attacker: unknown = data['sourceKind'] === 'player'
      ? (isRecord(rawAttacker) ? { ...rawAttacker, type: 'player' } : { type: 'player' })
      : rawAttacker;
    this.setActiveScope(scope ?? this.activeScope);
    const time = this.clock.nowMs();
    let actor = 'unknown';
    if (attacker) {
      const record = isRecord(attacker) ? attacker : null;
      const rawId = record?.['username'] ?? record?.['id'] ?? record?.['name'];
      actor = [this.damage.isPlayerSource(attacker) ? 'player' : 'entity', rawId].join(':');
    }
    this.hits = this.hits.filter((hit) => time - hit.at <= 5000).slice(-32);
    const assessment = this.damage.assessDamage(
      { ...data, attacker },
      this.hits.filter((hit) => hit.actor === actor),
    );
    this.hits.push({ at: time, actor, damage: Number(data['damage']) || 0 });

    const rawEntities = asArray(data['nearbyEntities']);
    const playerNearby = rawEntities.some((entity) => {
      if (!this.damage.isPlayerSource(entity)) return false;
      const distRaw = isRecord(entity) ? entity['distance'] : undefined;
      const dist = distRaw === undefined || distRaw === null ? 0 : Number(distRaw);
      return Number.isFinite(dist) && dist <= 6;
    });
    const nearbyBlocks = compactBlockList(data['nearbyBlocks']);
    const nearbyEntities = compactEntityList(data['nearbyEntities']);
    const damageCategory = typeof assessment['damageCategory'] === 'string' ? assessment['damageCategory'] : null;
    const damageCause = typeof assessment['damageCause'] === 'string' ? assessment['damageCause'] : null;
    const isNonEntityDamage = damageCategory === 'environmental';
    let rememberedEntity: CompactEntity | null = null;
    if (!attacker && !isNonEntityDamage && !playerNearby && Number(data['damage']) >= 2) {
      for (const entity of nearbyEntities) {
        const evidence = await this.rememberedEntitySource(entity.name, scope ?? this.activeScope);
        if (evidence) {
          rememberedEntity = entity;
          break;
        }
      }
    }
    const effectiveAttacker: unknown = pickValue(
      attacker,
      rememberedEntity ? { ...rememberedEntity, remembered: true } : null,
    );
    const sourceConfidence = attacker ? 0.9 : isNonEntityDamage ? 0.85 : rememberedEntity ? 0.75 : 0.2;
    const details: JsonRecord = {
      ...assessment,
      danger: assessment.danger || Boolean(rememberedEntity),
      ...(effectiveAttacker ? { attacker: cloneValue(effectiveAttacker) } : (isNonEntityDamage ? {} : { needsCorrelation: true })),
      ...(rememberedEntity ? { rememberedEntity: true } : {}),
      ...(nearbyBlocks.length ? { nearbyBlocks } : {}),
      ...(nearbyEntities.length ? { nearbyEntities } : {}),
    };
    const incident = await this.record({
      type: assessment.player
        ? 'player_damage'
        : effectiveAttacker
          ? 'combat_damage'
          : isNonEntityDamage
            ? 'environmental_damage'
            : 'unattributed_damage',
      sourceName: attackerName(effectiveAttacker) ?? (assessment.player ? 'player' : (damageCause ?? 'unknown source')),
      sourceKind: assessment.player ? 'player' : effectiveAttacker ? 'entity' : isNonEntityDamage ? 'environment' : 'unknown',
      sourceId: attackerId(effectiveAttacker),
      confidence: sourceConfidence,
      position: data['position'],
      damage: data['damage'],
      health: data['health'],
      scope,
      details,
    });
    const nonBlockCause = damageCause === 'starve'
      || damageCause === 'drown'
      || damageCause === 'dry_out'
      || damageCause === 'fall'
      || damageCause === 'fly_into_wall'
      || damageCause === 'poison'
      || damageCause === 'wither'
      || damageCause === 'magic'
      || damageCause === 'in_wall'
      || damageCause === 'cramming'
      || damageCause === 'out_of_world';
    if (!effectiveAttacker && !nonBlockCause && !playerNearby && nearbyBlocks.length) {
      const learned = await this.learnEnvironmentalCandidates(
        nearbyBlocks,
        scope ?? this.activeScope,
        data['position'],
      );
      // Three independent damage observations at the same contact-like block
      // are enough to create a cautious navigable risk even when the server
      // never sends a useful death sentence. Ordinary terrain and decoration
      // are excluded from this promotion path.
      for (const candidate of learned.filter((item) => item.contactLikely && item.observations >= 3)) {
        await this.promoteCandidate(candidate, {
          sourceName: candidate.blockName,
          sourceKind: 'environment',
          type: 'repeated_contact_damage',
          confidence: 0.7,
        });
      }
    }
    this.lastDamage = incident;
    return incident;
  }

  /**
   * Persist one backend-observed own-player death. Its event key and event
   * scope are captured before asynchronous delivery; INSERT OR IGNORE makes
   * repeat delivery idempotent. Do not learn site hazards or correlate this
   * record against an old hit, other players, or arbitrary chat.
   */
  async recordObservedSelfDeath(
    envelope: unknown,
    options: { readonly scope: MemoryScope; readonly username?: string },
  ): Promise<IncidentRecord | null> {
    if (!isRecord(envelope)) return null;
    const data = envelope['observedSelfDeath'];
    if (!isRecord(data)) return null;
    const name = truthyText(data['actorName']).trim();
    const uuid = truthyText(data['actorUuid']).trim().toLowerCase();
    const eventKey = truthyText(data['eventKey']).trim();
    const dimension = truthyText(data['dimension']).trim();
    const worldId = truthyText(data['worldId']).trim();
    const atMs = data['at'];
    const point = data['position'];
    if (!name || !eventKey || !dimension || typeof atMs !== 'number' || !Number.isSafeInteger(atMs)
      || atMs <= 0 || atMs > 8_640_000_000_000_000
      || !isRecord(point)
      || ![point['x'], point['y'], point['z']].every((v) => typeof v === 'number' && Number.isFinite(v))
      || (options.username && name.toLowerCase() !== options.username.toLowerCase())) return null;
    const position = toVec3(point);
    if (position === null) return null;
    const actualScope = normalizeScope({
      serverKey: options.scope.serverKey,
      dimension,
      // Do not associate coordinates in a different unverified dimension with
      // the old session's save identifier.
      ...(worldId ? { worldId } : normalizeScope({ dimension }).dimension === options.scope.dimension && options.scope.worldId
        ? { worldId: options.scope.worldId } : {}),
    });
    const actorKey = uuid ? `uuid:${uuid}` : `name:${name.toLowerCase()}`;
    const causeAt = data['causeObservedAt'];
    const hasCause = typeof causeAt === 'number' && Number.isFinite(causeAt) && causeAt <= atMs && atMs - causeAt <= 1500;
    const attacker = hasCause && isRecord(data['attacker']) ? data['attacker'] : null;
    const sourceName = ((attackerName(attacker) ?? (hasCause ? truthyText(data['damageType']).trim() : '')) || 'unknown').slice(0, 200);
    const sourceKind = attacker !== null && attackerName(attacker) !== null
      ? this.damage.isPlayerSource(attacker) ? 'player' : 'entity'
      : 'unknown';
    const incident: IncidentRecord = {
      id: `observed-death:${encodeURIComponent(scopeKey(actualScope))}:${encodeURIComponent(actorKey)}:${encodeURIComponent(eventKey)}`,
      at: new Date(atMs).toISOString(),
      scope: actualScope,
      type: 'death',
      sourceName,
      sourceKind,
      // Confidence describes attribution, not whether death occurred. A
      // recent packet alone must not pass the existing 0.65 hostility gate.
      confidence: sourceName === 'unknown' ? 0 : 0.6,
      position,
      ...(sourceName !== 'unknown' ? { evidence: `Possible source: ${sourceName}; recent unconsumed damage packet, exact death cause unconfirmed` } : {}),
      details: {
        deathObserved: true,
        actorRole: 'self',
        actorName: name,
        actorUuid: uuid || null,
        eventKey,
        source: 'mineflayer-self-death',
        ...(hasCause ? {
          causeObservedAt: new Date(causeAt).toISOString(),
          damageType: truthyText(data['damageType']).slice(0, 200) || null,
          causeEvidence: 'recent_unconsumed_damage_packet',
        } : {}),
      },
    };
    await this.repository.insertIncident(incident);
    await this.repository.trimIncidents(this.incidentLimit);
    return cloneValue(incident);
  }

  async recordDeath(
    data: JsonRecord = {},
    options: { scope?: Partial<MemoryScope> | null } = {},
  ): Promise<IncidentRecord> {
    const normalizedScope = normalizeScope(options.scope ?? this.activeScope);
    this.setActiveScope(normalizedScope);
    this.hits = [];
    if (this.lastDamage
      && (this.clock.nowMs() - Date.parse(this.lastDamage.at) > 10000
        || this.lastDamage.details?.['danger'] === false)) {
      this.lastDamage = null;
    }
    const nearbyBlocks = compactBlockList(data['nearbyBlocks']);
    const nearbyEntities = compactEntityList(data['nearbyEntities']);
    const position = pickValue(data['position'], this.lastDamage?.position);
    const lastConfidence = Number(this.lastDamage?.confidence) || 0.25;
    const incident = await this.record({
      type: 'death',
      sourceName: pickText(this.lastDamage?.sourceName, 'unknown'),
      sourceKind: pickText(this.lastDamage?.sourceKind, 'unknown'),
      confidence: lastConfidence,
      position,
      scope: normalizedScope,
      details: {
        ...(this.lastDamage ? { lastDamage: cloneValue(this.lastDamage) } : {}),
        ...(nearbyBlocks.length ? { nearbyBlocks } : {}),
        ...(nearbyEntities.length ? { nearbyEntities } : {}),
      },
    });
    this.lastDeathEvidence = {
      position: toVec3(position),
      scope: normalizedScope,
      nearbyBlocks,
      nearbyEntities,
      incident: cloneValue(incident),
    };
    if (nearbyBlocks.length && !['entity', 'player'].includes(this.lastDamage?.sourceKind ?? '')) {
      await this.learnEnvironmentalCandidates(nearbyBlocks, normalizedScope, position);
    }
    this.lastDamage = null;
    return incident;
  }

  async observeChat(
    entry: JsonRecord = {},
    options: ObserveChatOptions = {},
  ): Promise<IncidentRecord | null> {
    const entryPosition = entry['position'];
    if (entryPosition && entryPosition !== 'system' && entryPosition !== 'chat') return null;
    const parsed = parseDeathMessage(entry['text'], options.username === undefined ? 'AgentBot' : options.username);
    if (!parsed) return null;
    const normalizedScope = normalizeScope(options.scope ?? this.activeScope);
    this.setActiveScope(normalizedScope);
    const nowMs = this.clock.nowMs();
    const deathEvidence = this.lastDeathEvidence
      && nowMs - Date.parse(this.lastDeathEvidence.incident.at) < 10000
      && scopeKey(this.lastDeathEvidence.scope) === scopeKey(normalizedScope)
      ? this.lastDeathEvidence
      : null;
    const evidencePosition = pickValue(deathEvidence?.position, options.position);
    const source = normalizeName(parsed.sourceName);
    const playerKill = asArray(options.players).some((name) => {
      const normalized = normalizeName(name);
      return source === normalized || source.startsWith(`${normalized} using `);
    });
    if (parsed.sourceKind === 'entity' && (playerKill || deathEvidence?.incident.sourceKind === 'player')) {
      parsed.sourceKind = 'player';
    }
    if (deathEvidence?.nearbyBlocks.length && parsed.sourceKind === 'environment') {
      await this.learnEnvironmentalCandidates(deathEvidence.nearbyBlocks, normalizedScope, evidencePosition);
    }
    const incident = await this.record({
      type: parsed.type,
      sourceName: parsed.sourceName,
      sourceKind: parsed.sourceKind,
      confidence: parsed.confidence,
      evidence: parsed.evidence,
      position: evidencePosition,
      scope: normalizedScope,
    });
    await this.promoteCandidatesFromEvidence(parsed, normalizedScope, evidencePosition);
    this.lastDamage = incident;
    if (deathEvidence) this.lastDeathEvidence = null;
    return incident;
  }

  async findRiskNear(position: unknown, options: FindRiskOptions = {}): Promise<HazardRecord | null> {
    const pos = toVec3(position);
    if (!pos) return null;
    const wantedScope = scopeKey(options.scope ?? this.activeScope);
    const atMs = options.now === undefined ? this.clock.nowMs() : Number(options.now);
    const minConfidence = options.minConfidence === undefined ? 0.65 : Number(options.minConfidence);
    const wantedRadius = Number(options.radius) || 1.5;
    const hazards = await this.repository.listHazards(wantedScope);
    const matches: { hazard: HazardRecord; distance: number }[] = [];
    for (const hazard of hazards) {
      if (scopeKey(hazard.scope) !== wantedScope
        || !isSiteBoundHazard(hazard)
        || hazard.confidence < minConfidence
        || !isActiveEntityEvidence(hazard, atMs, (source) => this.damage.isPlayerSource(source))) {
        continue;
      }
      const dist = distance(pos, hazard.position);
      if (dist <= Math.max(wantedRadius, hazard.radius || 1.25)) {
        matches.push({ hazard, distance: dist });
      }
    }
    matches.sort((a, b) => a.distance - b.distance);
    return matches[0]?.hazard ?? null;
  }

  async activeHazards(options: ActiveHazardsOptions = {}): Promise<HazardRecord[]> {
    const atMs = options.now === undefined ? this.clock.nowMs() : Number(options.now);
    const scope = options.scope ?? null;
    const hazards = await this.repository.listHazards(scope ? scopeKey(scope) : null);
    const limit = Math.max(1, Math.min(this.hazardLimit, Number(options.limit) || 100));
    return cloneValue(hazards
      .filter((hazard) => isSiteBoundHazard(hazard)
        && isActiveEntityEvidence(hazard, atMs, (source) => this.damage.isPlayerSource(source)))
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
      .slice(0, limit));
  }

  async recent(options: RecentOptions = {}): Promise<RecentIncidentsResult> {
    const scope = options.scope ?? null;
    const wanted = scope ? scopeKey(scope) : null;
    const rows = await this.repository.listIncidents(wanted);
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 30));
    const incidents = rows
      .filter((incident) => !wanted || scopeKey(incident.scope) === wanted)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, limit);
    const hazards = await this.activeHazards({ scope, limit: 100 });
    const candidateRows = await this.repository.listCandidates(wanted);
    const candidates = candidateRows
      .filter((candidate) => !wanted || scopeKey(candidate.scope) === wanted)
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
      .slice(0, 100);
    return {
      ok: true,
      incidents: cloneValue(incidents),
      hazards,
      candidates: cloneValue(candidates),
    };
  }

  async recentDeaths(options: RecentDeathsOptions = {}): Promise<IncidentRecord[]> {
    const scope = options.scope ?? null;
    const wanted = scope ? scopeKey(scope) : null;
    const now = options.now === undefined ? this.clock.nowMs() : Number(options.now);
    const windowMs = Math.max(1000, Number(options.withinMs) || 120000);
    const rows = await this.repository.listIncidents(wanted);
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
    return cloneValue(rows
      .filter((incident) => incident.type === 'death' && (!wanted || scopeKey(incident.scope) === wanted))
      .filter((incident) => {
        const at = Date.parse(incident.at);
        return Number.isFinite(at) && at <= now && now - at <= windowMs;
      })
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, limit));
  }

  async searchableIncidents(
    scope: Partial<MemoryScope> | null = null,
    limit = 80,
  ): Promise<IncidentRecord[]> {
    const rows = await this.repository.listIncidents(scope ? scopeKey(scope) : null);
    const nowMs = this.clock.nowMs();
    return cloneValue(rows
      .filter((entry) => (!scope || sameScope(entry.scope, scope))
        && entry.details?.['danger'] !== false
        && (entry.type === 'death'
          || isActiveEntityEvidence(entry, nowMs, (source) => this.damage.isPlayerSource(source))))
      .slice(0, limit));
  }

  async summary(scope: Partial<MemoryScope> | null = null): Promise<IncidentSummary> {
    const matches = (entry: { scope: MemoryScope }): boolean => !scope || sameScope(entry.scope, scope);
    const incidentRows = (await this.repository.listIncidents(scope ? scopeKey(scope) : null)).filter(matches);
    const candidateRows = (await this.repository.listCandidates(scope ? scopeKey(scope) : null)).filter(matches);
    const hazards = await this.activeHazards({ scope, limit: this.hazardLimit });
    return {
      source: 'sqlite',
      incidents: incidentRows.length,
      hazards: hazards.length,
      candidates: candidateRows.length,
      activeScope: scope ?? this.activeScope,
      lastIncident: cloneValue(incidentRows[0] ?? null),
    };
  }

  async handle(args: JsonRecord = {}, scope: Partial<MemoryScope> | null = null): Promise<JsonRecord> {
    const action = truthyText(args['action'], 'recent').toLowerCase();
    if (['recent', 'incidents', 'candidates', 'risks', 'list'].includes(action)) {
      return {
        ...(await this.recent({
          scope: args['allScopes'] === true ? null : scope,
          limit: args['limit'],
        })),
        ok: true,
        action,
      };
    }
    if (action === 'deaths') {
      return {
        ok: true,
        action,
        deaths: await this.recentDeaths({
          scope: args['allScopes'] === true ? null : scope,
          withinMs: args['withinMs'],
          limit: args['limit'],
        }),
      };
    }
    if (action === 'risk_at') {
      return {
        ok: true,
        action,
        risk: await this.findRiskNear(pickValue(args['pos'], args['position']), {
          scope,
          radius: args['radius'],
          minConfidence: args['minConfidence'],
        }),
      };
    }
    throw new Error(`Unknown incident-memory action "${String(args['action'])}". Supported: recent, incidents, candidates, risks, risk_at`);
  }
}
