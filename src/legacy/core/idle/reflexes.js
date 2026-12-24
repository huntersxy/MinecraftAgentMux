import { DANGER_HEALTH } from '../damage-assessment.js';
/**
 * Layer A: Always-On Survival Reflex Engine (`SurvivalReflexEngine`).
 *
 * Decoupled from Layer B ambient idle autonomy so the bot never starves,
 * stands in contact hazards, or ignores attackers even when ambient idle
 * is disabled or in post-task standby. Every reflex can still be explicitly
 * toggled off via `mc_idle({ action: "reflexes", reflexes: { ... } })`.
 */
import { isPlayerSource } from '../damage-assessment.js';
import { readBackendState } from '../util.js';
import { foodScore } from '../smelting-data.js';
import {
  AERIAL_MELEE_RANGE,
  AERIAL_MELEE_VERTICAL,
  classifyHostile,
  computeFleeOrigin,
  decideEncounterAction,
  evaluateCombatReadiness,
  filterReachableHostiles,
} from '../combat-tactics.js';
import {
  isHazardBlockName,
  isReplaceableBlock,
  isSolidSupportBlock,
} from '../block-taxonomy.js';
import { assessStructuralMaterial } from '../skills/build-presets.js';
import { DEFAULT_REFLEX_CONFIG } from './presets.js';

const DEFENSE_MAX_DURATION_MS = 45000;
const DEFENSE_SAFE_CONFIRM_MS = 1400;
const UNREACHABLE_TARGET_TTL_MS = 12000;

function isNonSurvivalMode(st) {
  const gm = String(st?.game?.gameMode || st?.gameMode || '').toLowerCase();
  return gm === 'creative' || gm === 'spectator';
}

export class SurvivalReflexEngine {
  constructor(controller) {
    this.ctrl = controller;
    this.config = { ...DEFAULT_REFLEX_CONFIG };
    this._respawnSafetyPromise = null;
    this._safetyLockUntil = 0;
    this._lastSafetyLockRecordAt = 0;
    this._hazardFieldCooldowns = new Map();
    this._hazardFieldDirections = new Map();
    this._lastEatFailed = false;
    this._eatRetryMs = 4000;
    this._unreachableTargets = new Map();
    this._defense = {
      active: false,
      startedAt: 0,
      lastHitAt: 0,
      safeSince: 0,
      lastThreatAt: 0,
      lastAction: null,
      lastReason: null,
      evadeFrom: null,
      unattributed: false,
    };
  }

  get agent() {
    return this.ctrl.agent;
  }

  configure(patch = {}) {
    if (!patch || typeof patch !== 'object') return this.summary();
    for (const key of Object.keys(DEFAULT_REFLEX_CONFIG)) {
      if (patch[key] !== undefined) {
        this.config[key] = Boolean(patch[key]);
      }
    }
    return this.summary();
  }

  summary() {
    return { ...this.config };
  }

  isEnabled() {
    return Boolean(this.config.enabled);
  }

  isSafetyLocked() {
    return this._safetyLockUntil > Date.now();
  }

  safetyLockSummary() {
    const remainingMs = Math.max(0, this._safetyLockUntil - Date.now());
    return {
      active: remainingMs > 0,
      until: remainingMs > 0 ? new Date(this._safetyLockUntil).toISOString() : null,
      remainingMs,
    };
  }

  refreshDeathSafetyLock() {
    const incidents = this.agent.incidents;
    if (typeof incidents?.recentDeaths !== 'function') return [];
    const deaths = incidents.recentDeaths({ scope: incidents.activeScope, withinMs: 120000, limit: 20 });
    if (!deaths.length) return deaths;
    const now = Date.now();
    // Derive the lock deadline from the latest death timestamp instead of
    // rolling it forward on every tick: a death remains visible for the full
    // 120s evidence window and used to extend the lock indefinitely while it
    // was still in that window, freezing eating and self-defense.
    const latestDeathAt = deaths.reduce((latest, death) => {
      const at = Date.parse(death?.at);
      return Number.isFinite(at) ? Math.max(latest, at) : latest;
    }, 0);
    const deadline = latestDeathAt > 0 ? latestDeathAt + 120000 : now + 120000;
    if (this._safetyLockUntil < deadline) {
      this._safetyLockUntil = deadline;
      if (this._lastSafetyLockRecordAt < now - 5000) {
        this._lastSafetyLockRecordAt = now;
        this.ctrl._record('idle_safety_lock', {
          durationMs: 120000,
          deaths: deaths.length,
          latestSource: deaths[0]?.sourceName || 'unknown',
        });
      }
    }
    return deaths;
  }

  noteUnderAttack(data = {}, { attacker = null, evadeFrom = null, unattributed = false } = {}) {
    const now = Date.now();
    const defense = this._defense;
    if (!defense.active || now - defense.startedAt > DEFENSE_MAX_DURATION_MS) {
      defense.startedAt = now;
    }
    defense.active = true;
    defense.lastHitAt = now;
    defense.safeSince = 0;
    defense.lastThreatAt = now;
    defense.unattributed = Boolean(unattributed);
    if (unattributed && evadeFrom && Number.isFinite(Number(evadeFrom.x)) && Number.isFinite(Number(evadeFrom.z))) {
      defense.evadeFrom = { x: Number(evadeFrom.x), y: Number(evadeFrom.y) || 0, z: Number(evadeFrom.z) };
    } else if (attacker) {
      defense.evadeFrom = null;
    }
    return defense;
  }

  isDefenseActive() {
    const defense = this._defense;
    if (!defense.active) return false;
    const now = Date.now();
    if (now - defense.startedAt > DEFENSE_MAX_DURATION_MS) {
      this.clearDefense('max_duration');
      return false;
    }
    return true;
  }

  clearDefense(reason = '', { silent = false } = {}) {
    const defense = this._defense;
    if (!defense.active) return;
    const durationMs = defense.startedAt ? Date.now() - defense.startedAt : 0;
    defense.active = false;
    defense.safeSince = 0;
    defense.lastAction = null;
    defense.lastReason = null;
    if (!silent && reason) {
      this.ctrl._record('idle_defense_end', { reason, durationMs });
    }
  }

  resetDefenseState() {
    this.clearDefense('', { silent: true });
    this._unreachableTargets.clear();
  }

  _isTargetUnreachable(id) {
    if (id === undefined || id === null) return false;
    const until = this._unreachableTargets.get(id) || 0;
    if (until <= Date.now()) {
      if (until) this._unreachableTargets.delete(id);
      return false;
    }
    return true;
  }

  _markTargetUnreachable(id, durationMs = UNREACHABLE_TARGET_TTL_MS) {
    if (id === undefined || id === null) return;
    this._unreachableTargets.set(id, Date.now() + Math.max(1000, durationMs));
  }

  pruneTransientMaps() {
    if (this._hazardFieldDirections.size > 64) {
      for (const key of this._hazardFieldDirections.keys()) {
        if (!this._hazardFieldCooldowns.has(key)) this._hazardFieldDirections.delete(key);
      }
    }
    const now = Date.now();
    for (const [id, until] of this._unreachableTargets) {
      if (until <= now) this._unreachableTargets.delete(id);
    }
  }

  _hazardFieldKey(field) {
    const center = field?.center || {};
    return `${Math.round(Number(center.x) || 0)},${Math.round(Number(center.y) || 0)},${Math.round(Number(center.z) || 0)}`;
  }

  _watchHazardFieldEscape(taskId, fieldKey) {
    if (!taskId || !fieldKey || typeof this.agent.backend?.path !== 'function') return;
    const timer = setTimeout(async () => {
      try {
        const snapshot = await this.agent.backend.path({ taskId, probe: true });
        const task = snapshot?.task || null;
        const reason = task?.error?.reason || task?.error?.details?.reason || null;
        const traveled = Number(task?.result?.traveledDistance);
        const failed = task?.state === 'failed'
          || (task?.state === 'completed' && Number.isFinite(traveled) && traveled < 1);
        if (!failed) return;
        this._hazardFieldCooldowns.set(fieldKey, Date.now() + 15000);
        this.ctrl._record('idle_hazard_field_route_blocked', {
          fieldKey,
          taskId,
          reason: reason || 'NO_PROGRESS',
          state: task?.state || null,
          traveledDistance: Number.isFinite(traveled) ? traveled : null,
        });
        if (this._hazardFieldCooldowns.size > 64) {
          const now = Date.now();
          for (const [key, until] of this._hazardFieldCooldowns) {
            if (until <= now) this._hazardFieldCooldowns.delete(key);
          }
        }
      } catch {
        /* Navigation task may have been superseded or backend disconnected. */
      }
    }, 17000);
    timer.unref?.();
  }

  async tryRespawnSafety() {
    if (!this.config.enabled || !this.config.respawnSafety) return false;
    if (this._respawnSafetyPromise) return this._respawnSafetyPromise;
    this._respawnSafetyPromise = (async () => {
      const backend = this.agent.backend;
      const st = await readBackendState(backend);
      if (!st?.inWorld || st.dead || typeof backend?.blocksAt !== 'function') return false;
      const base = st.blockPosition || (st.position
        ? { x: Math.floor(st.position.x), y: Math.floor(st.position.y), z: Math.floor(st.position.z) }
        : null);
      if (!base) return false;

      const nearbyHostiles = typeof backend.nav?._findReachableHostiles === 'function'
        ? backend.nav._findReachableHostiles(16)
        : [];

      const candidates = [{ x: base.x, y: base.y, z: base.z, distance: 0 }];
      for (let radius = 1; radius <= 6; radius++) {
        for (let dx = -radius; dx <= radius; dx++) {
          for (let dz = -radius; dz <= radius; dz++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
            for (const dy of [-1, 0, 1]) {
              candidates.push({
                x: base.x + dx,
                y: base.y + dy,
                z: base.z + dz,
                distance: Math.hypot(dx, dz) + Math.abs(dy) * 0.5,
              });
            }
          }
        }
      }
      candidates.sort((a, b) => a.distance - b.distance);
      const selected = candidates.slice(0, 360);
      const positions = [];
      for (const c of selected) {
        positions.push(
          { x: c.x, y: c.y - 1, z: c.z },
          { x: c.x, y: c.y, z: c.z },
          { x: c.x, y: c.y + 1, z: c.z },
          { x: c.x, y: c.y + 2, z: c.z },
        );
      }
      const read = await backend.blocksAt({ positions }).catch(() => null);
      const blocks = read?.blocks || [];
      const contactHazard = (block) => isHazardBlockName(block, { includeWater: true });
      const airLike = (block) => !block || block.isAir || isReplaceableBlock(block) || block.solid === false || block.boundingBox === 'empty';
      const safeFloor = (block) => isSolidSupportBlock(block);
      const safeSpace = (block) => airLike(block) && !contactHazard(block);
      let chosen = null;
      let openFallback = null;
      for (let i = 0; i + 3 < blocks.length; i += 4) {
        const c = selected[i / 4];
        const floor = blocks[i];
        const feet = blocks[i + 1];
        const head = blocks[i + 2];
        const roof = blocks[i + 3];
        if (!c || !safeFloor(floor) || !safeSpace(feet) || !safeSpace(head)) continue;
        const remembered = backend.nav?.findHazardNear?.({ x: c.x, y: c.y, z: c.z });
        if (remembered) continue;
        const hostileNearby = nearbyHostiles.some((threat) => {
          const p = threat?.entity?.position;
          return p && Math.hypot((c.x + 0.5) - p.x, (c.z + 0.5) - p.z) <= 16;
        });
        if (hostileNearby) continue;
        const night = st.time?.isDay === false || (st.weather?.thunderState ?? 0) > 0;
        // A roof only counts when it is a durable structural block: loose soil,
        // sand/gravel, foliage or snow/ice are not valid shelter cover. Never
        // fabricate a partial wall around the bot; prefer a genuinely covered
        // existing column, otherwise let the under-attack reflex flee/fight.
        const covered = safeFloor(roof) && assessStructuralMaterial(roof?.name).suitable;
        if (night && covered) {
          chosen = c;
          break;
        }
        if (!night && !openFallback) openFallback = c;
      }
      if (!chosen) chosen = openFallback;
      if (!chosen) {
        return false;
      }
      if (chosen.distance === 0 && st.position
        && Math.hypot(st.position.x - (chosen.x + 0.5), st.position.z - (chosen.z + 0.5)) <= 1.5
        && Math.abs(st.position.y - chosen.y) <= 1.5) return true;
      const result = await backend.goto({
        x: chosen.x,
        y: chosen.y,
        z: chosen.z,
        range: 1,
        requiredY: chosen.y,
        verticalTolerance: 1,
        timeoutMs: 10000,
        waitMs: 8000,
        allowBreak: false,
        allowPlace: false,
        allowParkour: false,
        allowSprint: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      }).catch(() => null);
      if (result?.ok !== false) {
        this.agent.events?.emitEvent?.('idle_action', {
          action: 'idle_respawn_safety_move',
          position: { x: chosen.x, y: chosen.y, z: chosen.z },
        });
        return true;
      }
      return false;
    })().finally(() => {
      this._respawnSafetyPromise = null;
    });
    return this._respawnSafetyPromise;
  }

  /**
   * Pre-ambient vitals reflexes: respawn, death safety lock, drowning.
   * Returns `'handled'` if an action was taken or execution should stop this
   * tick, `'safety_lock'` when ambient movement is blocked after a recent death
   * (callers may still run under-attack defense and eating), or `'continue'`.
   */
  async runVitalsReflexes(st, epoch, tickCtx, { reflexOnly = false } = {}) {
    const allowRespawn = reflexOnly
      ? (this.config.enabled && this.config.autoRespawn)
      : Boolean(this.ctrl.config.autoRespawn);
    if (allowRespawn && st.dead) {
      if (!this.ctrl._onCooldown('auto_respawn', 5000)) {
        this.ctrl._markActivity('auto_respawn');
        await this.agent.backend.interact({ action: 'respawn' }).catch(() => {});
        this.ctrl._record('auto_respawn');
      }
      return 'handled';
    }
    if (!st.inWorld || st.dead) return 'handled';

    this.refreshDeathSafetyLock();
    if (this._safetyLockUntil > Date.now()) {
      // While actively defending, do not block the combat/flee reflex behind a
      // potentially long respawn-safety walk.
      if (!this._defense.active) await this.tryRespawnSafety().catch(() => {});
      return 'safety_lock';
    }

    const nonSurvival = isNonSurvivalMode(st);
    if (nonSurvival) return 'continue';

    // Drowning survival reflex
    if (this.config.enabled && this.config.drowningEscape && typeof st.oxygen === 'number' && st.oxygen <= 8 && !this.ctrl._onCooldown('auto_oxygen', 8000)) {
      this.ctrl._markActivity('auto_oxygen');
      // Terrestrial A* rejects submerged starts, so first try the protocol
      // backend's bounded buoyancy and open-surface retreat.
      if (st.inWater && typeof this.agent.backend.move === 'function') {
        const res = await this.agent.backend.move({ jump: true, allowWater: true, forward: 0, ticks: 20 }).catch(() => null);
        this.ctrl._record('idle_avoid_drowning', { oxygen: st.oxygen, ok: res?.ok ?? false, reason: res?.reason || null });
        const after = res?.state;
        const stillDrowning = res?.ok === false || (after?.inWater && typeof after?.oxygen === 'number' && after.oxygen <= 8);
        if (!stillDrowning) return 'handled';
        // Still trapped under a ceiling/ice: allow faster retry and fall through to surface recovery.
        if (this.ctrl._activityCooldowns) this.ctrl._activityCooldowns.set('auto_oxygen', Date.now() - 6000);
      }
      if (typeof this.agent.backend.navAction === 'function') {
        const res = await this.agent.backend.navAction({ action: 'surface', radius: 12, timeoutMs: 12000, waitMs: 0 }).catch(() => null);
        const taskId = await this.ctrl._adoptIdleTask(res, epoch, { allowWhenDisabled: reflexOnly });
        if (taskId) {
          this.ctrl._record('idle_avoid_drowning', { oxygen: st.oxygen, taskId });
          return 'handled';
        }
      } else if (typeof this.agent.backend.move === 'function') {
        await this.agent.backend.move({ jump: true, ticks: 12 }).catch(() => {});
        this.ctrl._record('idle_avoid_drowning', { oxygen: st.oxygen });
        return 'handled';
      }
    }

    return 'continue';
  }

  /**
   * Auto-eat reflex. Kept separate from death safety lock so a respawn lock
   * never freezes recovery; callers run combat/flee before eating so a meal is
   * not started in the middle of a melee where incoming damage interrupts it.
   */
  async runAutoEatReflex(st, epoch, tickCtx, { reflexOnly = false } = {}) {
    const allowEat = reflexOnly
      ? (this.config.enabled && this.config.autoEat)
      : Boolean(this.ctrl.config.autoEat);
    if (!allowEat || isNonSurvivalMode(st)) return false;
    const food = typeof st.food === 'number' ? st.food : 20;
    const health = typeof st.health === 'number' ? st.health : 20;
    const hungry = food <= 14;
    const injuredWithRoom = health <= 12 && food < 20;
    if (
      !hungry && !injuredWithRoom
    ) {
      return false;
    }
    const cooldownMs = this._lastEatFailed ? 15000 : (this._eatRetryMs || 4000);
    if (this.ctrl._onCooldown('auto_eat', cooldownMs)) return false;
    // Disengage first: while a defense episode is active (or in a Layer A
    // reflex tick where self-defense just ran), do not start a meal in contact
    // range where the next hit would interrupt it.
    if ((reflexOnly || this._defense.active) && await this._hasImmediateThreat(st, tickCtx)) return false;

    const inv = await tickCtx.getInventory();
    if (this.ctrl._isStale(epoch, { allowWhenDisabled: reflexOnly })) return false;
    if (!inv) {
      // An unavailable inventory snapshot is not evidence of having no food.
      this._lastEatFailed = false;
      this._eatRetryMs = 1500;
      this.ctrl._markActivity('auto_eat');
      return false;
    }
    const hasFood = (inv.items || []).some((it) => Number(it?.count ?? 1) > 0 && foodScore(it?.name) > 0);
    if (!hasFood) {
      this._lastEatFailed = true;
      this.ctrl._markActivity('auto_eat');
      return false;
    }

    this._lastEatFailed = false;
    this._eatRetryMs = 1200;
    this.ctrl._markActivity('auto_eat');
    const res = await this.agent.skills.inventory({ action: 'eat' }).catch(() => null);
    this.ctrl._markActivity('auto_eat');
    if (res?.ok) {
      this._eatRetryMs = 4000;
      this._lastEatFailed = false;
      this.ctrl._record('auto_eat', { item: res.item, foodAfter: res.foodAfter });
      return true;
    }
    // Food exists, so the stack is not the problem: most often a hit reset the
    // use action. Retry shortly after the next safe gap instead of serving a
    // 15-second "no food" penalty while the bot still carries the stack.
    this._lastEatFailed = false;
    this._eatRetryMs = 1200;
    this.ctrl._record('auto_eat_retry', {
      item: res?.item || null,
      reason: res?.error?.reason || 'EAT_NOT_CONFIRMED',
    });
    return false;
  }

  async _hasImmediateThreat(st, tickCtx, radius = 6) {
    if (!this.config.underAttackDefense) return false;
    const botPos = st?.position;
    let entities = [];
    if (tickCtx?.getEntities) {
      entities = await tickCtx.getEntities(radius);
    } else {
      entities = await this.agent.backend
        ?.observe?.({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: radius, chatLimit: 0 })
        .then((obs) => obs?.nearbyEntities?.entities || [])
        .catch(() => []) || [];
    }
    const provoked = this.ctrl._activeProvokedSet?.() || new Set();
    return entities.some((entity) => {
      if (!entity?.position || isPlayerSource(entity)) return false;
      const dist = typeof entity.distance === 'number'
        ? entity.distance
        : botPos
          ? Math.hypot(entity.position.x - botPos.x, entity.position.y - botPos.y, entity.position.z - botPos.z)
          : Infinity;
      if (dist > radius) return false;
      const profile = classifyHostile(entity.name);
      const known = this.ctrl._isKnownThreatName?.(entity.name)
        || this.agent.backend?.hazardMemory?.isKnownEntityHostile?.(entity.name);
      return (profile.hostile && !profile.passiveUntilProvoked)
        || Boolean(known)
        || provoked.has(entity.id);
    });
  }

  /**
   * Hazard & dense contact-hazard field escape reflexes.
   */
  async runHazardReflexes(st, epoch, { reflexOnly = false } = {}) {
    if (!this.config.enabled || !this.config.hazardEscape || isNonSurvivalMode(st)) return false;
    const pos = st?.position;
    if (!pos) return false;

    if (!this.ctrl._onCooldown('hazard_escape', 2500)) {
      const hazard = this.agent.backend.nav?.findHazardNear?.(pos);
      if (hazard) {
        this.ctrl._markActivity('hazard_escape');
        const res = await Promise.resolve(this.agent.backend.navAction?.({
          action: 'flee',
          x: hazard.pos?.x,
          y: hazard.pos?.y,
          z: hazard.pos?.z,
          distance: 7,
          timeoutMs: 12000,
          waitMs: 0,
          allowBreak: false,
          allowPlace: false,
          scaffoldMin: 0,
          scaffoldBudgetMs: 0,
        })).catch(() => null);
        const taskId = await this.ctrl._adoptIdleTask(res, epoch, { allowWhenDisabled: reflexOnly });
        if (taskId || (res && res.ok !== false && !this.ctrl._isStale(epoch, { allowWhenDisabled: reflexOnly }))) {
          this.ctrl._record('idle_escape_hazard', {
            hazard: hazard.name || 'environmental hazard',
            position: hazard.pos || null,
            remembered: Boolean(hazard.remembered),
            taskId: taskId || null,
          });
          return true;
        }
      }
    }

    if (!this.ctrl._onCooldown('hazard_field_escape', 10000)) {
      const field = this.agent.backend.nav?.findHazardFieldNear?.(pos, 8);
      const fieldKey = field ? this._hazardFieldKey(field) : null;
      const fieldBlockedUntil = fieldKey ? (this._hazardFieldCooldowns.get(fieldKey) || 0) : 0;
      if (field && fieldBlockedUntil <= Date.now()) {
        this.ctrl._markActivity('hazard_field_escape');
        const dx = Number(pos.x) - Number(field.center?.x ?? pos.x);
        const dz = Number(pos.z) - Number(field.center?.z ?? pos.z);
        const length = Math.hypot(dx, dz) || 1;
        const directionAttempt = fieldKey ? (this._hazardFieldDirections.get(fieldKey) || 0) : 0;
        const baseAngle = Math.atan2(dz / length, dx / length);
        const angle = baseAngle + directionAttempt * (Math.PI / 2);
        if (fieldKey) this._hazardFieldDirections.set(fieldKey, (directionAttempt + 1) % 4);
        const escapeTarget = {
          x: Math.round((Number(pos.x) + Math.cos(angle) * 14) * 2) / 2,
          z: Math.round((Number(pos.z) + Math.sin(angle) * 14) * 2) / 2,
        };
        const res = typeof this.agent.backend.goto === 'function'
          ? await Promise.resolve(this.agent.backend.goto({
            ...escapeTarget,
            goal: 'xz',
            range: 2,
            timeoutMs: 16000,
            waitMs: 0,
            allowBreak: false,
            allowPlace: false,
            allowParkour: false,
            allowSprint: false,
            maxFallHeight: 2,
            progressive: true,
            progressiveStep: 10,
            progressiveThreshold: 12,
            hazardDetourRadius: 10,
            scaffoldMin: 0,
            scaffoldBudgetMs: 0,
          })).catch(() => null)
          : await Promise.resolve(this.agent.backend.navAction?.({
            action: 'flee',
            x: field.center?.x,
            y: field.center?.y,
            z: field.center?.z,
            distance: 12,
            timeoutMs: 16000,
            waitMs: 0,
            allowBreak: false,
            allowPlace: false,
            scaffoldMin: 0,
            scaffoldBudgetMs: 0,
          })).catch(() => null);
        const taskId = await this.ctrl._adoptIdleTask(res, epoch, { allowWhenDisabled: reflexOnly });
        if (taskId || (res && res.ok !== false && !this.ctrl._isStale(epoch, { allowWhenDisabled: reflexOnly }))) {
          if (taskId) this._watchHazardFieldEscape(taskId, fieldKey);
          this.ctrl._record('idle_escape_hazard_field', {
            count: field.count,
            center: field.center,
            fieldKey,
            nearest: field.nearest || null,
            target: escapeTarget,
            taskId: taskId || null,
          });
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Combat self-defense / flee reflex (used both by Layer A under-attack reflex
   * and by Layer B `self_defense` behavior).
   */
  async trySelfDefense(st, epoch = this.ctrl._epoch, tickCtx = null, { reflexOnly = false } = {}) {
    if (isNonSurvivalMode(st)) return false;
    const activeEscape = this.ctrl._getActiveBackendNav?.();
    if (activeEscape?.state === 'running' && this.ctrl._isEscapeTask?.(activeEscape)) return false;
    const isBodyguard = !reflexOnly && (this.ctrl.config.mode === 'guard' || this.ctrl.config.preset === 'bodyguard');
    const night = st?.time?.isDay === false || (typeof st?.weather?.thunderState === 'number' && st.weather.thunderState > 0);
    const baseRadius = reflexOnly ? 12 : this.ctrl.config.radius;
    const guardRange = isBodyguard
      ? Math.min(night ? 24 : 12, Math.max(12, baseRadius))
      : reflexOnly ? 12 : Math.min(8, baseRadius);
    const scanRange = isBodyguard && night
      ? Math.max(32, guardRange)
      : Math.max(reflexOnly ? 16 : 14, Math.min(20, baseRadius));
    const entities = tickCtx
      ? await tickCtx.getEntities(scanRange)
      : await this.agent.backend
        .observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: scanRange, chatLimit: 0 })
        .then((obs) => (obs?.nearbyEntities?.entities || []).slice().sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity)))
        .catch(() => []);

    const botPos = st?.position || null;
    const nonBlacklisted = entities.filter((e) => !isPlayerSource(e) && !this.ctrl._isEntityBlacklisted(e.id));
    const provokedIds = this.ctrl._activeProvokedSet();
    const threats = await filterReachableHostiles(nonBlacklisted, botPos, {
      blocksAt: typeof this.agent.backend?.blocksAt === 'function' ? (a) => this.agent.backend.blocksAt(a) : null,
      maxDistance: scanRange,
      provokedIds,
      knownHostile: (name) => Boolean(
        this.ctrl._isKnownThreatName?.(name)
        || this.agent.backend?.hazardMemory?.isKnownEntityHostile?.(name),
      ),
      includeBlocked: true,
    });
    if (epoch !== this.ctrl._epoch) return false;
    const now = Date.now();
    // Threats inside guardRange drive the decision. Ranged/flying threats can
    // still hit from farther away, so keep evading until they are actually at
    // a safe distance instead of turning back into work at the old 8m cutoff.
    const decisionThreats = threats.filter((threat) => {
      if (isBodyguard) return threat.distance <= guardRange;
      if (threat.distance <= guardRange) return true;
      const fleeDistance = Number(threat.profile.fleeDistance) || (threat.profile.aerial ? 32 : 16);
      return (threat.profile.archetype === 'extreme'
        || threat.profile.archetype === 'ranged'
        || threat.profile.aerial)
        && threat.distance <= Math.min(scanRange, Math.max(guardRange, fleeDistance));
    });

    if (!decisionThreats.length) {
      const defense = this._defense;
      let evadeOrigin = defense.evadeFrom;
      if (defense.active && defense.unattributed && !evadeOrigin) {
        // The event may not carry a nearby entity list (e.g. adapted/real-client
        // bridges). Use the nearest observed non-player as a retreat reference
        // when the damage could not be attributed to a known hostile name.
        const nearest = entities
          .filter((entity) => entity?.position && !isPlayerSource(entity))
          .map((entity) => {
            const dist = typeof entity.distance === 'number'
              ? entity.distance
              : botPos
                ? Math.hypot(entity.position.x - botPos.x, entity.position.y - botPos.y, entity.position.z - botPos.z)
                : Infinity;
            return { entity, dist };
          })
          .filter(({ dist }) => dist <= 8)
          .sort((a, b) => a.dist - b.dist)[0];
        evadeOrigin = nearest?.entity?.position || null;
      }
      if (defense.active && evadeOrigin && (defense.unattributed || now - defense.lastHitAt < 5000)) {
        defense.safeSince = 0;
        const fled = await this._startFlee(st, epoch, {
          origin: evadeOrigin,
          distance: 16,
          reason: 'unattributed_attack',
          threatName: 'unknown attacker',
          threatCount: threats.length,
          reflexOnly,
        });
        if (fled) return true;
      } else if (defense.active) {
        if (!defense.safeSince) defense.safeSince = now;
        if (now - defense.safeSince >= DEFENSE_SAFE_CONFIRM_MS) {
          this.clearDefense('threats_cleared');
        }
      }
      return false;
    }
    if (this._defense.active) {
      this._defense.safeSince = 0;
      this._defense.lastThreatAt = now;
    }

    let ownerPos = null;
    if (!reflexOnly && this.ctrl._effectiveActivities().includes('follow_player')) {
      const selfName = String(st?.username || '').toLowerCase();
      const owner = this.ctrl.config.target
        ? entities.find((e) => String(e.username || e.name || '').toLowerCase() === String(this.ctrl.config.target).toLowerCase())
        : entities.find((e) => (e.player || e.type === 'player') && String(e.username || e.name || '').toLowerCase() !== selfName);
      ownerPos = owner?.position || null;
    }

    const inv = tickCtx ? await tickCtx.getInventory() : await this.agent.backend.inventory?.().catch(() => null);
    if (epoch !== this.ctrl._epoch) return false;
    const readiness = evaluateCombatReadiness(inv);

    const decision = decideEncounterAction({
      state: st,
      threats: decisionThreats,
      readiness,
      mode: reflexOnly ? 'free' : this.ctrl.config.mode,
      preset: reflexOnly ? null : this.ctrl.config.preset,
      ownerPos,
      allowFight: true,
      guardRadius: guardRange,
    });

    if (decision.action === 'none') return false;

    const target = decision.target;
    let effectiveDecision = decision;
    if (decision.action === 'engage' && target && this._isTargetUnreachable(target.id)) {
      effectiveDecision = {
        action: 'flee',
        reason: 'target_unreachable',
        primaryThreat: decision.primaryThreat,
        fleeOrigin: computeFleeOrigin(botPos, decisionThreats),
        threats: decision.threats,
      };
    }

    if (effectiveDecision.action === 'flee') {
      const primary = effectiveDecision.primaryThreat || decisionThreats[0];
      const origin = effectiveDecision.fleeOrigin || primary?.entity?.position || botPos;
      return await this._startFlee(st, epoch, {
        origin,
        distance: Number(primary?.profile?.fleeDistance) || 16,
        reason: effectiveDecision.reason,
        threatName: primary?.entity?.name || 'hostile',
        threatCount: decisionThreats.length,
        reflexOnly,
      });
    }

    if (this._defense.active) {
      this._defense.lastAction = 'engage';
      this._defense.lastReason = decision.reason;
    }
    const res = await this.agent.skills.world({
      action: 'combat_engage',
      entityId: target.id,
      kill: false,
      maxHits: isBodyguard ? 6 : 5,
      timeoutMs: 5000,
      autoEquip: true,
      useShield: decision.useShield,
      autoFlee: true,
      dangerHealth: DANGER_HEALTH,
      allowTerrainModification: false,
    }).catch(() => null);

    if (res && (res.ok || res.hits > 0 || res.fled)) {
      this.agent.events?.emitEvent?.('hostile_encounter', {
        action: res.fled ? 'flee' : 'engage',
        target: target.name,
        strategy: res.strategy || decision.strategy,
        hits: res.hits ?? 0,
        killed: !!res.killed,
        fled: !!res.fled,
      });
      this.ctrl._record(res.fled ? 'idle_flee' : 'idle_guard_attack', {
        target: target.name,
        entityId: target.id,
        strategy: res.strategy || decision.strategy,
        hits: res.hits ?? 1,
        killed: !!res.killed,
      });
      if (this._defense.active) {
        this._defense.lastAction = res.fled ? 'flee' : 'engage';
        this._defense.lastReason = res.fled ? 'combat_auto_flee' : decision.reason;
      }
      return true;
    }
    const abortReason = res?.abortReason || res?.error?.reason || 'COMBAT_FAILED';
    if (['TARGET_UNREACHABLE', 'TARGET_OUT_OF_REACH', 'TARGET_NOT_FOUND', 'NO_PATH', 'NAVIGATION_TIMEOUT', 'NAVIGATION_FAILED'].includes(abortReason)) {
      this._markTargetUnreachable(target.id);
    }
    this.ctrl._record('idle_guard_attack_failed', {
      target: target.name || null,
      entityId: target.id ?? null,
      reason: abortReason,
    });
    // An attacking enemy must not become "ignored" after one failed approach.
    // Fall back to an explicit retreat right away; the next defense tick will
    // retry fighting only if the target is still reachable.
    const fallbackOrigin = computeFleeOrigin(botPos, decisionThreats)
      || decision.primaryThreat?.entity?.position
      || target.position
      || botPos;
    return await this._startFlee(st, epoch, {
      origin: fallbackOrigin,
      distance: Number(decision.primaryThreat?.profile?.fleeDistance) || 16,
      reason: `combat_failed:${abortReason}`,
      threatName: target.name || 'hostile',
      threatCount: decisionThreats.length,
      reflexOnly,
    });
  }

  async _startFlee(st, epoch, {
    origin = null,
    distance = 16,
    reason = 'flee',
    threatName = 'hostile',
    threatCount = 0,
    reflexOnly = false,
  } = {}) {
    if (this.ctrl._onCooldown('idle_flee', 900)) return false;
    const pos = st?.position || null;
    const from = origin && Number.isFinite(Number(origin.x)) && Number.isFinite(Number(origin.z))
      ? origin
      : pos;
    if (!from) return false;
    const desiredDistance = Math.max(14, Math.min(32, Number(distance) || 16));
    this.ctrl._markActivity('idle_flee');
    let taskId = null;
    let navAttempted = false;
    if (typeof this.agent.backend?.navAction === 'function') {
      navAttempted = true;
      const res = await this.agent.backend.navAction({
        action: 'flee',
        x: Number(from.x),
        y: Number.isFinite(Number(from.y)) ? Number(from.y) : Number(st?.position?.y) || 64,
        z: Number(from.z),
        distance: desiredDistance,
        timeoutMs: desiredDistance >= 24 ? 15000 : 12000,
        waitMs: 0,
        emergencyEscape: true,
        allowBreak: false,
        allowPlace: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      }).catch(() => null);
      taskId = await this.ctrl._adoptIdleTask(res, epoch, { allowWhenDisabled: reflexOnly });
      if (taskId || (res && res.ok !== false && epoch === this.ctrl._epoch)) {
        this._defense.lastAction = 'flee';
        this._defense.lastReason = reason;
        this.agent.events?.emitEvent?.('hostile_encounter', {
          action: 'flee',
          reason,
          threat: threatName,
          threatCount,
          health: st?.health,
        });
        this.ctrl._record('idle_flee', {
          threat: threatName,
          reason,
          threatCount,
          health: st?.health,
          distance: desiredDistance,
          origin: { x: Number(from.x), y: Number(from.y) || null, z: Number(from.z) },
          taskId: taskId || null,
          emergencyEscape: true,
        });
        return true;
      }
    }
    // Navigation can be unavailable or fail on a blocked route. A bounded
    // direct sprint away keeps the bot moving (still death/lava/drowning
    // guarded) while the next defense tick retries the proper flee task.
    const moved = await this._emergencyStep(st, from);
    if (moved) {
      this._defense.lastAction = 'flee';
      this._defense.lastReason = reason;
      this.agent.events?.emitEvent?.('hostile_encounter', {
        action: 'flee',
        reason: `${reason}:direct_step`,
        threat: threatName,
        threatCount,
        health: st?.health,
      });
      this.ctrl._record('idle_flee', {
        threat: threatName,
        reason,
        threatCount,
        health: st?.health,
        distance: desiredDistance,
        fallback: navAttempted ? 'nav_failed_direct_step' : 'direct_step',
      });
      return true;
    }
    return false;
  }

  async _emergencyStep(st, origin) {
    const backend = this.agent.backend;
    if (typeof backend?.move !== 'function' || !st?.position) return false;
    let dx = Number(st.position.x) - Number(origin?.x ?? st.position.x - 1);
    let dz = Number(st.position.z) - Number(origin?.z ?? st.position.z);
    let length = Math.hypot(dx, dz);
    if (!Number.isFinite(length) || length < 0.05) {
      dx = 1;
      dz = 0;
      length = 1;
    }
    const yaw = Math.atan2(-(dx / length), dz / length) * 180 / Math.PI;
    const res = await backend.move({
      forward: 1,
      sprint: true,
      jump: true,
      durationMs: 900,
      yaw,
      pitch: 0,
      emergencyEscape: true,
    }).catch(() => null);
    return Boolean(res && res.ok !== false);
  }
}
