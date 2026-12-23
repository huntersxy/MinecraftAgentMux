/**
 * Persistent incident and environmental-risk memory.
 *
 * The world contains more hazards than a hand-written block list can cover.
 * This module learns from observed damage and server death messages, stores the
 * evidence with a confidence score, and lets navigation reject remembered risk
 * locations later.
 */
import { assessDamage, isPlayerSource } from './damage-assessment.js';
import { normalizeScope, scopeKey, sameScope } from './memory/scope.js';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function now() {
  return new Date().toISOString();
}

const ENTITY_HAZARD_TTL_MS = 10 * 60 * 1000;
const REPEATED_ENTITY_HAZARD_TTL_MS = 30 * 60 * 1000;
const TRANSIENT_ENVIRONMENT_TTL_MS = 5 * 60 * 1000;

// A navigation hazard is a property of a place. Only site-bound environmental
// evidence qualifies. Entity damage is recorded where the bot happened to stand,
// so treating it as a hazard would blacklist the chase/flee trail (or a nearby
// workstation) instead of the moving attacker. Entity incidents are still kept
// for identity recognition and live entity avoidance.
function isSiteBoundHazard(value) {
  return value?.sourceKind === 'environment';
}

function isTransientEnvironmentSource(value) {
  return /^(?:water|flowing water|bubble column|seagrass|tall seagrass|kelp|fire|campfire)$/i.test(String(value?.sourceName || '').trim());
}

function isActiveEntityEvidence(value, atMs = Date.now()) {
  if (value?.sourceKind === 'player' || (value?.sourceKind === 'entity' && isPlayerSource({ name: value.sourceName }))) return false;
  if (value?.sourceKind !== 'entity' && !isTransientEnvironmentSource(value)) return true;
  const lastAt = Date.parse(value?.lastAt || value?.at || '');
  if (!Number.isFinite(lastAt)) return false;
  const ttl = isTransientEnvironmentSource(value)
    ? TRANSIENT_ENVIRONMENT_TTL_MS
    : Number(value?.count) >= 3 ? REPEATED_ENTITY_HAZARD_TTL_MS : ENTITY_HAZARD_TTL_MS;
  return atMs >= lastAt && atMs - lastAt <= ttl;
}

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function posValue(pos) {
  if (!pos || ![pos.x, pos.y, pos.z].every((v) => Number.isFinite(Number(v)))) return null;
  return { x: Number(pos.x), y: Number(pos.y), z: Number(pos.z) };
}

function distance(a, b) {
  return Math.hypot((a.x || 0) - (b.x || 0), (a.y || 0) - (b.y || 0), (a.z || 0) - (b.z || 0));
}

function normalizeName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/^minecraft:/, '')
    .replace(/[\s_:-]+/g, ' ')
    .trim();
}

function compactNearbyBlock(block) {
  const position = posValue(block?.position || block?.pos);
  const name = String(block?.name || block?.displayName || '').trim();
  if (!position || !name || /^(air|cave_air|void_air|empty)$/i.test(name)) return null;
  return {
    name,
    position,
    ...(block.stateId !== undefined && block.stateId !== null ? { stateId: Number(block.stateId) } : {}),
    ...(block.boundingBox ? { boundingBox: String(block.boundingBox) } : {}),
    ...(block.solid !== undefined ? { solid: Boolean(block.solid) } : {}),
    ...(block.properties && typeof block.properties === 'object' ? { properties: clone(block.properties) } : {}),
  };
}

function compactNearbyEntity(entity) {
  const position = posValue(entity?.position || entity?.pos);
  const name = String(entity?.name || entity?.displayName || entity?.type || '').trim();
  if (!position || !name) return null;
  return {
    ...(entity.id !== undefined && entity.id !== null ? { id: entity.id } : {}),
    name,
    position,
    ...(entity.distance !== undefined && Number.isFinite(Number(entity.distance)) ? { distance: Number(entity.distance) } : {}),
    ...(entity.archetype ? { archetype: String(entity.archetype) } : {}),
    ...(entity.lineOfSight !== undefined ? { lineOfSight: Boolean(entity.lineOfSight) } : {}),
  };
}

const GENERIC_MATCH_TOKENS = new Set(['block', 'iron', 'gold', 'stone', 'wood', 'oak', 'dark', 'light', 'like', 'contact', 'hazard', 'damage']);

function namesMatch(sourceName, blockName) {
  const source = normalizeName(sourceName);
  const block = normalizeName(blockName);
  if (!source || !block) return false;
  if (source === block || source.includes(block) || block.includes(source)) return true;
  const blockTokens = new Set(block.split(' ').filter(Boolean));
  const sourceTokens = source.split(' ').filter((x) => x.length >= 4 && !GENERIC_MATCH_TOKENS.has(x));
  return sourceTokens.some((token) => blockTokens.has(token));
}

function isOrdinaryTerrainOrDecoration(name) {
  return /(?:^|[ _:])(air|grass|dirt|stone|deepslate|sand|gravel|clay|netherrack|end stone|mycelium|podzol|farmland|path|short grass|fern|flower|leaves|vine|crop|sapling|moss)(?:$|[ _:])/.test(normalizeName(name));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseSystemDamage(text, username) {
  const raw = String(text || '').trim();
  const victim = String(username || 'Offline');
  const prefix = escapeRegExp(victim);
  let match = raw.match(new RegExp(`^${prefix} walked into (?:a |an )?(.+?)(?: while (?:trying to )?escape .*)?$`, 'i'));
  if (match) return { sourceName: match[1].trim(), sourceKind: 'environment', type: 'contact_damage', confidence: 1, evidence: raw };
  match = raw.match(new RegExp(`^${prefix} was (?:slain|killed|impaled|stung|crushed|squashed|flattened) by (.+)$`, 'i'));
  if (match) return { sourceName: match[1].trim(), sourceKind: 'entity', type: 'combat_damage', confidence: 1, evidence: raw };
  match = raw.match(new RegExp(`^${prefix} was shot by (.+)$`, 'i'));
  if (match) return { sourceName: match[1].trim(), sourceKind: 'entity', type: 'projectile_damage', confidence: 1, evidence: raw };
  match = raw.match(new RegExp(`^${prefix} was (?:pierced|stung|hit) by (.+)$`, 'i'));
  if (match) return { sourceName: match[1].trim(), sourceKind: 'unknown', type: 'damage', confidence: 0.9, evidence: raw };
  if (new RegExp(`^${prefix} was pricked to death$`, 'i').test(raw)) return { sourceName: 'cactus-like contact hazard', sourceKind: 'environment', type: 'contact_damage', confidence: 0.95, evidence: raw };
  if (new RegExp(`^${prefix} went up in flames$`, 'i').test(raw)) return { sourceName: 'fire', sourceKind: 'environment', type: 'fire_damage', confidence: 0.95, evidence: raw };
  if (new RegExp(`^${prefix} burned to death$`, 'i').test(raw)) return { sourceName: 'fire', sourceKind: 'environment', type: 'fire_damage', confidence: 0.95, evidence: raw };
  if (new RegExp(`^${prefix} drowned$`, 'i').test(raw)) return { sourceName: 'water', sourceKind: 'environment', type: 'drowning', confidence: 0.95, evidence: raw };
  if (new RegExp(`^${prefix} hit the ground too hard$`, 'i').test(raw)) return { sourceName: 'fall', sourceKind: 'environment', type: 'fall_damage', confidence: 0.95, evidence: raw };
  match = raw.match(new RegExp(`^${prefix} (?:suffocated|died from a fall|fell out of the world|was doomed to fall)$`, 'i'));
  if (match) {
    const sourceName = /suffocated/i.test(raw) ? 'suffocation' : /world/i.test(raw) ? 'void' : 'fall';
    return { sourceName, sourceKind: 'environment', type: 'environment_damage', confidence: 0.9, evidence: raw };
  }
  // Some server-side mods keep the vanilla sentence shape but use a custom
  // source name. Preserve that source instead of requiring a block allowlist.
  match = raw.match(new RegExp(`^${prefix} (?:died|was killed) (?:because of|by) (.+)$`, 'i'));
  if (match) return { sourceName: match[1].trim(), sourceKind: 'unknown', type: 'damage', confidence: 0.85, evidence: raw };
  return null;
}

export class IncidentMemory {
  constructor(file, { incidentLimit = 400, hazardLimit = 300, candidateLimit = 1000 } = {}) {
    this.file = file;
    this.incidentLimit = Math.max(50, Number(incidentLimit) || 400);
    this.hazardLimit = Math.max(50, Number(hazardLimit) || 300);
    this.candidateLimit = Math.max(100, Number(candidateLimit) || 1000);
    this.data = this._load();
    this.activeScope = { serverKey: 'local', dimension: 'overworld' };
    this.hits = [];
    this.lastDamage = null;
    this.lastDeathEvidence = null;
  }

  _load() {
    try {
      const raw = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : null;
      return {
        version: 2,
        incidents: Array.isArray(raw?.incidents) ? raw.incidents : [],
        // Ignore legacy mobile-entity "hazards" from older snapshots. Incidents
        // still retain the attacker evidence; only the static location cache is dropped.
        hazards: raw?.hazards && typeof raw.hazards === 'object'
          ? Object.fromEntries(Object.entries(raw.hazards).filter(([, hazard]) => isSiteBoundHazard(hazard)))
          : {},
        candidates: raw?.candidates && typeof raw.candidates === 'object' ? raw.candidates : {},
      };
    } catch {
      return { version: 2, incidents: [], hazards: {}, candidates: {} };
    }
  }

  _write() {
    const dir = path.dirname(this.file);
    mkdirSync(dir, { recursive: true });
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(temp, this.file);
  }

  resetEvidence() {
    this.hits = [];
    this.lastDamage = null;
    this.lastDeathEvidence = null;
  }

  setActiveScope(scope) {
    if (!sameScope(scope, this.activeScope)) this.resetEvidence();
    this.activeScope = normalizeScope(scope);
  }

  _record({ type, sourceName, sourceKind = 'unknown', confidence = 0.5, position = null, damage = null, health = null, evidence = null, sourceId = null, scope = null, details = null } = {}) {
    const normalizedScope = normalizeScope(scope || this.activeScope);
    const pos = posValue(position);
    const incident = {
      id: `incident-${Date.now()}-${randomUUID().slice(0, 8)}`,
      at: now(),
      scope: normalizedScope,
      type: String(type || 'unknown_damage'),
      sourceName: String(sourceName || 'unknown'),
      sourceKind: String(sourceKind || 'unknown'),
      confidence: Math.max(0, Math.min(1, Number(confidence) || 0)),
      ...(sourceId !== null && sourceId !== undefined ? { sourceId } : {}),
      ...(pos ? { position: pos } : {}),
      ...(damage !== null && damage !== undefined && Number.isFinite(Number(damage)) ? { damage: Number(damage) } : {}),
      ...(health !== null && health !== undefined && Number.isFinite(Number(health)) ? { health: Number(health) } : {}),
      ...(evidence ? { evidence: String(evidence).slice(0, 800) } : {}),
      ...(details && typeof details === 'object' ? { details: clone(details) } : {}),
    };
    this.data.incidents.unshift(incident);
    if (this.data.incidents.length > this.incidentLimit) this.data.incidents.length = this.incidentLimit;

    // Only high-confidence, positioned environmental evidence becomes a site
    // hazard. Moving entities stay in incident history and are avoided live.
    if (pos && isSiteBoundHazard(incident) && details?.danger !== false && incident.confidence >= 0.65 && incident.sourceName !== 'unknown') {
      const key = `${scopeKey(normalizedScope)}|${Math.round(pos.x)},${Math.round(pos.y)},${Math.round(pos.z)}|${incident.sourceName.toLowerCase()}`;
      const old = this.data.hazards[key] || {};
      this.data.hazards[key] = {
        key,
        scope: normalizedScope,
        position: pos,
        sourceName: incident.sourceName,
        sourceKind: incident.sourceKind,
        type: incident.type,
        confidence: Math.max(old.confidence || 0, incident.confidence),
        count: (old.count || 0) + 1,
        firstAt: old.firstAt || incident.at,
        lastAt: incident.at,
        radius: Math.max(1.25, Number(old.radius) || 1.25),
      };
    }
    const hazards = Object.entries(this.data.hazards);
    if (hazards.length > this.hazardLimit) {
      hazards.sort((a, b) => String(a[1].lastAt).localeCompare(String(b[1].lastAt)));
      for (const [key] of hazards.slice(0, hazards.length - this.hazardLimit)) delete this.data.hazards[key];
    }
    this._write();
    return clone(incident);
  }

  _candidateKey(scope, block) {
    const normalizedScope = normalizeScope(scope);
    const pos = posValue(block?.position);
    const name = normalizeName(block?.name);
    if (!pos || !name) return null;
    return `${scopeKey(normalizedScope)}|${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}|${name}`;
  }

  _learnEnvironmentalCandidates(blocks, scope, origin = null) {
    if (!Array.isArray(blocks) || !blocks.length) return [];
    const normalizedScope = normalizeScope(scope || this.activeScope);
    const originPos = posValue(origin);
    const originFloorY = originPos ? Math.floor(originPos.y) : null;
    const learned = [];
    for (const rawBlock of blocks) {
      const block = compactNearbyBlock(rawBlock);
      const key = this._candidateKey(normalizedScope, block);
      if (!key) continue;
      const prev = this.data.candidates[key];
      const old = prev && Date.now() - Date.parse(prev.lastAt) <= 30000 ? prev : null;
      const horizontalDistance = originPos
        ? Math.hypot(block.position.x - originPos.x, block.position.z - originPos.z)
        : Infinity;
      const verticalDistance = originFloorY === null ? Infinity : Math.abs(block.position.y - originFloorY);
      const contactLikely = Boolean(old?.contactLikely)
        || (horizontalDistance <= 1.6 && verticalDistance <= 1 && !isOrdinaryTerrainOrDecoration(block.name));
      const candidate = {
        key,
        scope: normalizedScope,
        position: block.position,
        blockName: block.name,
        ...(block.stateId !== undefined ? { stateId: block.stateId } : {}),
        ...(block.boundingBox ? { boundingBox: block.boundingBox } : {}),
        ...(block.solid !== undefined ? { solid: block.solid } : {}),
        ...(block.properties ? { properties: block.properties } : {}),
        contactLikely,
        confidence: Math.min(0.6, Math.max(0.2, Number(old?.confidence) || 0.2) + (old ? 0.12 : 0)),
        observations: (old?.observations || 0) + 1,
        firstAt: old?.firstAt || now(),
        lastAt: now(),
      };
      this.data.candidates[key] = candidate;
      learned.push(clone(candidate));
    }
    const candidates = Object.entries(this.data.candidates);
    if (candidates.length > this.candidateLimit) {
      candidates.sort((a, b) => String(a[1].lastAt).localeCompare(String(b[1].lastAt)));
      for (const [key] of candidates.slice(0, candidates.length - this.candidateLimit)) delete this.data.candidates[key];
    }
    return learned;
  }

  _promoteCandidate(candidate, { sourceName, sourceKind = 'environment', type = 'contact_damage', confidence = 0.9 } = {}) {
    if (!candidate?.key) return null;
    const live = this.data.candidates[candidate.key] || candidate;
    const at = now();
    live.confidence = Math.max(Number(live.confidence) || 0, Math.min(1, Number(confidence) || 0));
    live.sourceName = sourceName || live.blockName;
    live.sourceKind = sourceKind;
    live.type = type;
    live.lastAt = at;
    const key = `${scopeKey(live.scope)}|${Math.round(live.position.x)},${Math.round(live.position.y)},${Math.round(live.position.z)}|${String(live.sourceName).toLowerCase()}`;
    const old = this.data.hazards[key] || {};
    this.data.hazards[key] = {
      key,
      scope: live.scope,
      position: live.position,
      sourceName: live.sourceName,
      sourceKind,
      type,
      confidence: Math.max(old.confidence || 0, live.confidence),
      count: (old.count || 0) + 1,
      firstAt: old.firstAt || at,
      lastAt: at,
      radius: Math.max(1.25, Number(old.radius) || 1.25),
    };
    return this.data.hazards[key];
  }

  _promoteCandidatesFromEvidence(parsed, scope, position) {
    if (parsed?.sourceKind !== 'environment') return [];
    const normalizedScope = normalizeScope(scope || this.activeScope);
    const base = posValue(position) || this.lastDamage?.position;
    if (!base) return [];
    const all = Object.values(this.data.candidates).filter((candidate) => scopeKey(candidate.scope) === scopeKey(normalizedScope));
    const nearby = all
      .map((candidate) => ({ candidate, distance: distance(base, candidate.position) }))
      .filter(({ distance: d }) => d <= 3.5)
      .sort((a, b) => a.distance - b.distance);
    const exact = nearby.filter(({ candidate }) => namesMatch(parsed.sourceName, candidate.blockName));
    const fallbackContact = !exact.length && parsed.type === 'contact_damage'
      ? nearby.filter(({ candidate }) => candidate.contactLikely).slice(0, 2)
      : [];
    const selected = exact.length ? exact.slice(0, 3) : fallbackContact;
    const promoted = [];
    for (const { candidate } of selected) {
      promoted.push(this._promoteCandidate(candidate, parsed));
    }
    return promoted.filter(Boolean);
  }

  _rememberedEntitySource(name, scope) {
    const wanted = scopeKey(scope || this.activeScope);
    return this.data.incidents.find((incident) =>
      scopeKey(incident.scope) === wanted
      && incident.sourceKind === 'entity'
      && Number(incident.confidence) >= 0.65
      && isActiveEntityEvidence(incident)
      && namesMatch(incident.sourceName, name)) || null;
  }

  isKnownEntityHostile(name, scope = null) {
    return !isPlayerSource({ name }) && Boolean(this._rememberedEntitySource(name, scope));
  }

  recordDamage(data = {}, { scope = null } = {}) {
    const attacker = data.sourceKind === 'player' ? { ...data.attacker, type: 'player' } : data.attacker;
    this.setActiveScope(scope || this.activeScope);
    const time = Date.now();
    const actor = attacker
      ? [isPlayerSource(attacker) ? 'player' : 'entity', attacker.username ?? attacker.id ?? attacker.name].join(':')
      : 'unknown';
    this.hits = this.hits.filter((hit) => time - hit.at <= 5000).slice(-32);
    const assessment = assessDamage({ ...data, attacker }, this.hits.filter((hit) => hit.actor === actor));
    this.hits.push({ at: time, actor, damage: Number(data.damage) || 0 });
    const playerNearby = data.nearbyEntities?.some?.((e) => isPlayerSource(e) && (e.distance ?? 0) <= 6);
    const nearbyBlocks = Array.isArray(data.nearbyBlocks) ? data.nearbyBlocks.map(compactNearbyBlock).filter(Boolean).slice(0, 32) : [];
    const nearbyEntities = Array.isArray(data.nearbyEntities) ? data.nearbyEntities.map(compactNearbyEntity).filter(Boolean).slice(0, 16) : [];
    const rememberedEntity = !attacker && !playerNearby && data.damage >= 2
      ? nearbyEntities.map((entity) => ({ entity, evidence: this._rememberedEntitySource(entity.name, scope || this.activeScope) })).find((entry) => entry.evidence)?.entity
      : null;
    const effectiveAttacker = attacker || (rememberedEntity ? { ...rememberedEntity, remembered: true } : null);
    const sourceConfidence = attacker ? 0.9 : rememberedEntity ? 0.75 : 0.2;
    const incident = this._record({
      type: assessment.player ? 'player_damage' : effectiveAttacker ? 'combat_damage' : 'unattributed_damage',
      sourceName: effectiveAttacker?.username || effectiveAttacker?.name || (assessment.player ? 'player' : 'unknown source'),
      sourceKind: assessment.player ? 'player' : effectiveAttacker ? 'entity' : 'unknown',
      sourceId: effectiveAttacker?.id ?? null,
      confidence: sourceConfidence,
      position: data.position,
      damage: data.damage,
      health: data.health,
      scope,
      details: {
        ...assessment,
        danger: assessment.danger || Boolean(rememberedEntity),
        ...(effectiveAttacker ? { attacker: clone(effectiveAttacker) } : { needsCorrelation: true }),
        ...(rememberedEntity ? { rememberedEntity: true } : {}),
        ...(nearbyBlocks.length ? { nearbyBlocks } : {}),
        ...(nearbyEntities.length ? { nearbyEntities } : {}),
      },
    });
    if (!effectiveAttacker && !playerNearby && nearbyBlocks.length) {
      const learned = this._learnEnvironmentalCandidates(nearbyBlocks, scope || this.activeScope, data.position);
      // Three independent damage observations at the same contact-like block
      // are enough to create a cautious navigable risk even when the server
      // never sends a useful death sentence. Ordinary terrain and decoration
      // are excluded from this promotion path.
      for (const candidate of learned.filter((x) => x.contactLikely && x.observations >= 3)) {
        this._promoteCandidate(candidate, {
          sourceName: candidate.blockName,
          sourceKind: 'environment',
          type: 'repeated_contact_damage',
          confidence: 0.7,
        });
      }
      this._write();
    }
    this.lastDamage = incident;
    return incident;
  }

  recordDeath(data = {}, { scope = null } = {}) {
    const normalizedScope = normalizeScope(scope || this.activeScope);
    this.setActiveScope(normalizedScope);
    this.hits = [];
    if (this.lastDamage && (Date.now() - Date.parse(this.lastDamage.at) > 10000 || this.lastDamage.details?.danger === false)) this.lastDamage = null;
    const nearbyBlocks = Array.isArray(data.nearbyBlocks)
      ? data.nearbyBlocks.map(compactNearbyBlock).filter(Boolean).slice(0, 32)
      : [];
    const nearbyEntities = Array.isArray(data.nearbyEntities)
      ? data.nearbyEntities.map(compactNearbyEntity).filter(Boolean).slice(0, 16)
      : [];
    const position = data.position || this.lastDamage?.position;
    const incident = this._record({
      type: 'death',
      sourceName: this.lastDamage?.sourceName || 'unknown',
      sourceKind: this.lastDamage?.sourceKind || 'unknown',
      confidence: this.lastDamage?.confidence || 0.25,
      position,
      scope: normalizedScope,
      details: {
        ...(this.lastDamage ? { lastDamage: clone(this.lastDamage) } : {}),
        ...(nearbyBlocks.length ? { nearbyBlocks } : {}),
        ...(nearbyEntities.length ? { nearbyEntities } : {}),
      },
    });
    this.lastDeathEvidence = {
      position: posValue(position),
      scope: normalizedScope,
      nearbyBlocks,
      nearbyEntities,
      incident: clone(incident),
    };
    if (nearbyBlocks.length && !['entity', 'player'].includes(this.lastDamage?.sourceKind)) {
      this._learnEnvironmentalCandidates(nearbyBlocks, normalizedScope, position);
      this._write();
    }
    this.lastDamage = null;
    return incident;
  }

  observeChat(entry = {}, { username = 'AgentBot', scope = null, position = null, players = [] } = {}) {
    if (entry.position && entry.position !== 'system' && entry.position !== 'chat') return null;
    const parsed = parseSystemDamage(entry.text, username);
    if (!parsed) return null;
    const normalizedScope = normalizeScope(scope || this.activeScope);
    this.setActiveScope(normalizedScope);
    const deathEvidence = this.lastDeathEvidence
      && Date.now() - Date.parse(this.lastDeathEvidence.incident.at) < 10000
      && scopeKey(this.lastDeathEvidence.scope) === scopeKey(normalizedScope)
      ? this.lastDeathEvidence
      : null;
    const evidencePosition = deathEvidence?.position || position;
    const source = normalizeName(parsed.sourceName);
    const playerKill = players.some((name) => source === normalizeName(name) || source.startsWith(normalizeName(name) + ' using '));
    if (parsed.sourceKind === 'entity' && (playerKill || deathEvidence?.incident?.sourceKind === 'player')) {
      parsed.sourceKind = 'player';
    }
    if (deathEvidence?.nearbyBlocks?.length && parsed.sourceKind === 'environment') {
      this._learnEnvironmentalCandidates(deathEvidence.nearbyBlocks, normalizedScope, evidencePosition);
    }
    const incident = this._record({ ...parsed, position: evidencePosition, scope: normalizedScope });
    this._promoteCandidatesFromEvidence(parsed, normalizedScope, evidencePosition);
    this._write();
    this.lastDamage = incident;
    if (deathEvidence) this.lastDeathEvidence = null;
    return incident;
  }

  findRiskNear(position, { scope = null, radius = 1.5, minConfidence = 0.65, now: atMs = Date.now() } = {}) {
    const pos = posValue(position);
    if (!pos) return null;
    const wantedScope = scopeKey(scope || this.activeScope);
    return Object.values(this.data.hazards)
      .filter((hazard) => scopeKey(hazard.scope) === wantedScope
        && isSiteBoundHazard(hazard)
        && hazard.confidence >= minConfidence
        && isActiveEntityEvidence(hazard, atMs))
      .map((hazard) => ({ hazard, distance: distance(pos, hazard.position) }))
      .filter(({ hazard, distance: d }) => d <= Math.max(Number(radius) || 1.5, Number(hazard.radius) || 1.25))
      .sort((a, b) => a.distance - b.distance)[0]?.hazard || null;
  }

  activeHazards({ scope = null, limit = 100, now: atMs = Date.now() } = {}) {
    const wanted = scope ? scopeKey(scope) : null;
    return clone(Object.values(this.data.hazards)
      .filter((hazard) => isSiteBoundHazard(hazard)
        && (!wanted || scopeKey(hazard.scope) === wanted)
        && isActiveEntityEvidence(hazard, atMs))
      .sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
      .slice(0, Math.max(1, Math.min(this.hazardLimit, Number(limit) || 100))));
  }

  recent({ scope = null, limit = 30 } = {}) {
    const wanted = scope ? scopeKey(scope) : null;
    return {
      ok: true,
      incidents: clone(this.data.incidents.filter((x) => !wanted || scopeKey(x.scope) === wanted).slice(0, Math.max(1, Math.min(200, Number(limit) || 30)))),
      hazards: this.activeHazards({ scope, limit: 100 }),
      candidates: clone(Object.values(this.data.candidates).filter((x) => !wanted || scopeKey(x.scope) === wanted).sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt))).slice(0, 100)),
    };
  }

  recentDeaths({ scope = null, withinMs = 120000, now = Date.now(), limit = 20 } = {}) {
    const wanted = scope ? scopeKey(scope) : null;
    const windowMs = Math.max(1000, Number(withinMs) || 120000);
    return clone(this.data.incidents
      .filter((incident) => incident.type === 'death' && (!wanted || scopeKey(incident.scope) === wanted))
      .filter((incident) => {
        const at = Date.parse(incident.at);
        return Number.isFinite(at) && at <= now && now - at <= windowMs;
      })
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 20))));
  }

  searchableIncidents(scope = null, limit = 80) {
    return this.data.incidents.filter((entry) => (!scope || sameScope(entry.scope, scope)) &&
      entry.details?.danger !== false && (entry.type === 'death' || isActiveEntityEvidence(entry))).slice(0, limit);
  }

  summary(scope = null) {
    const matches = (entry) => !scope || sameScope(entry.scope, scope);
    const incidents = this.data.incidents.filter(matches);
    return {
      file: this.file, incidents: incidents.length, hazards: this.activeHazards({ scope, limit: this.hazardLimit }).length,
      candidates: Object.values(this.data.candidates).filter(matches).length,
      activeScope: scope || this.activeScope, lastIncident: incidents[0] || null,
    };
  }

  handle(args = {}, scope = null) {
    const action = String(args.action || 'recent').toLowerCase();
    if (action === 'recent' || action === 'incidents' || action === 'candidates' || action === 'risks' || action === 'list') return { ok: true, action, ...this.recent({ scope: args.allScopes === true ? null : scope, limit: args.limit }) };
    if (action === 'deaths') return { ok: true, action, deaths: this.recentDeaths({ scope: args.allScopes === true ? null : scope, withinMs: args.withinMs, limit: args.limit }) };
    if (action === 'risk_at') return { ok: true, action, risk: this.findRiskNear(args.pos || args.position, { scope, radius: args.radius, minConfidence: args.minConfidence }) };
    throw new Error(`Unknown incident-memory action "${args.action}". Supported: recent, incidents, candidates, risks, risk_at`);
  }
}
