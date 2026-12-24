/**
 * IdleController v2 — Two-Layer Autonomy + Worker-Designed IdlePlan Engine.
 *
 * Architecture:
 *   - Layer A (SurvivalReflexEngine): Always-on survival reflexes (auto-respawn,
 *     respawn escape/cover, drowning escape, auto-eat, hazard/field escape,
 *     under-attack self-defense) that protect the bot even when Layer B ambient
 *     autonomy is off or in post-task standby.
 *   - Layer B (BehaviorRegistry + IdlePlan): Data-driven ambient activities
 *     designed dynamically by the Worker model via `mc_idle({ action: "set_plan" })`
 *     (or expanded from built-in starter templates via `preset`).
 *   - Replan Triggers: When a Worker-designed plan hits inventory fullness,
 *     duration cap, or consecutive no-op ticks, emits `idle_replan_needed` so
 *     CompanionController wakes Worker once with a fresh progression digest.
 */
import { assessDamage, isPlayerSource } from '../damage-assessment.js';
import { classifyHostile } from '../combat-tactics.js';
import path from 'node:path';
import { AgentError, CODES } from '../errors.js';
import { runtimeFor } from '../task-runtime.js';
import { clampInt, readBackendState } from '../util.js';
import { normalizeItemName, scoreEquipmentItem } from '../smelting-data.js';
import {
  DEFAULT_GATHER_BLOCKS,
  DEFAULT_IDLE_PRESET,
  IDLE_PRESETS,
  SUPPORTED_ACTIONS,
  SUPPORTED_ACTIVITIES,
  SUPPORTED_MODES,
  buildPlanFromPreset,
  normalizeIdlePlan,
} from './presets.js';
import { SurvivalReflexEngine } from './reflexes.js';
import { BEHAVIOR_REGISTRY, listBehaviors } from './behaviors.js';
import { buildIdleContextDigest } from './context.js';
import { IdlePlanStore, normalizePlanName } from './plan-store.js';

const ARMOR_SLOTS = Object.freeze([
  ['helmet', 'head'],
  ['chestplate', 'torso'],
  ['leggings', 'legs'],
  ['boots', 'feet'],
]);

const BUILDING_BLOCK_RE = /leaves|log|planks|slab|stairs|fence|glass|brick|terracotta|concrete|wool|quartz|door|trapdoor|lantern|carpet|torch|bed|chest|barrel|bookshelf|wall$/i;

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function getDimension(st) {
  return String(st?.game?.dimension || st?.dimension || '').toLowerCase();
}

function isOverworldDimension(dim) {
  if (!dim) return true;
  if (dim.includes('nether') || dim.includes('the_end') || dim === 'end') return false;
  return true;
}

function isNonSurvivalMode(st) {
  const gm = String(st?.game?.gameMode || st?.gameMode || '').toLowerCase();
  return gm === 'creative' || gm === 'spectator';
}

export class IdleController {
  constructor(agent) {
    this.agent = agent;
    this.reflexes = new SurvivalReflexEngine(this);
    this.planStore = new IdlePlanStore(
      agent?.config?.stateDir ? path.join(agent.config.stateDir, 'idle-plans.json') : null,
      { logger: agent?.logger },
    );
    this._idleScriptRunning = false;
    this.config = {
      enabled: false,
      preset: null,
      mode: 'off', // off | follow | guard | wander | free
      target: null,
      homeWaypoint: null,
      anchorPos: null,
      stopDistance: 4,
      radius: 12,
      autoEat: false,
      autoRespawn: false,
      autoEquip: false,
      autoSleep: false,
      preferSurface: false,
      intervalMs: 2500,
      actionCooldownMs: 6500,
      idleDelayMs: 3000,
      gatherBlocks: [...DEFAULT_GATHER_BLOCKS],
      activities: [],
    };
    this._plan = null;
    this._planStartedAt = 0;
    this._consecutiveNoopTicks = 0;
    this._lastReplanEmitAt = 0;
    this._exploreSector = -1;
    this._savedConfig = null;
    this._anchorDimension = null;
    this._reanchorOnSurface = false;
    this._timer = null; // Layer B ambient autonomy timer (always null when enabled === false)
    this._reflexTimer = null; // Layer A lightweight reflex watcher when connected
    this._defenseTimer = null; // Layer A sustained under-attack defense loop
    this._ticking = false;
    this._reflexTicking = false;
    this._pendingUnderAttack = null;
    this._defenseStops = new Map();
    this._busyCount = 0;
    this._epoch = 0;
    this._lastBusyAt = 0;
    this._lastActionAt = 0;
    this._lastAction = null;
    this._recentActions = [];
    this._activityCooldowns = new Map();
    this._entityBlacklist = new Map();
    this._provokedIds = new Map();
    this._provokedNames = new Map();
    this._dropAttempts = new Map();
    this._posCooldowns = new Map();
    this._idleTaskId = null;
    this._equippedOnce = false;
  }

  /* ---- Backward-compatible property proxies for tests & diagnostics ---- */

  get _safetyLockUntil() {
    return this.reflexes._safetyLockUntil;
  }

  set _safetyLockUntil(val) {
    this.reflexes._safetyLockUntil = val;
  }

  get _hazardFieldCooldowns() {
    return this.reflexes._hazardFieldCooldowns;
  }

  get _lastEatFailed() {
    return this.reflexes._lastEatFailed;
  }

  set _lastEatFailed(val) {
    this.reflexes._lastEatFailed = val;
  }

  listPresets() {
    return Object.values(IDLE_PRESETS).map((p) => ({
      id: p.id,
      title: p.title,
      description: p.description,
      mode: p.config.mode,
      radius: p.config.radius,
      activities: [...p.config.activities],
      autoEat: p.config.autoEat,
      autoRespawn: p.config.autoRespawn,
      autoEquip: p.config.autoEquip,
      autoSleep: p.config.autoSleep,
      preferSurface: Boolean(p.config.preferSurface),
    }));
  }

  listBehaviors() {
    return listBehaviors();
  }

  activePlanSummary() {
    if (!this._plan) return null;
    return {
      id: this._plan.id,
      source: this._plan.source,
      summary: this._plan.summary,
      createdAt: this._plan.createdAt,
      ageMs: this._planStartedAt ? Math.max(0, Date.now() - this._planStartedAt) : 0,
      activities: this._plan.activities.map((a) => ({
        behavior: a.behavior,
        weight: a.weight,
        ...(a.cooldownMs ? { cooldownMs: a.cooldownMs } : {}),
        ...(Object.keys(a.params || {}).length ? { params: a.params } : {}),
      })),
      anchor: this._plan.anchor,
      replanWhen: this._plan.replanWhen,
    };
  }

  _hasBehaviorConfigured(cfg = this.config) {
    return Boolean(this._plan) || cfg.mode !== 'off' || Boolean(cfg.autoEat) || Boolean(cfg.autoRespawn);
  }

  _isActive() {
    return Boolean(this.config.enabled) && this._hasBehaviorConfigured(this.config);
  }

  _snapshotConfig() {
    return {
      preset: this.config.preset,
      mode: this.config.mode,
      target: this.config.target,
      homeWaypoint: this.config.homeWaypoint,
      stopDistance: this.config.stopDistance,
      radius: this.config.radius,
      autoEat: this.config.autoEat,
      autoRespawn: this.config.autoRespawn,
      autoEquip: this.config.autoEquip,
      autoSleep: this.config.autoSleep,
      preferSurface: this.config.preferSurface,
      intervalMs: this.config.intervalMs,
      actionCooldownMs: this.config.actionCooldownMs,
      idleDelayMs: this.config.idleDelayMs,
      gatherBlocks: [...this.config.gatherBlocks],
      activities: [...this.config.activities],
      plan: this._plan ? structuredClone(this._plan) : null,
    };
  }

  _saveConfigIfMeaningful() {
    if (this._hasBehaviorConfigured(this.config)) {
      this._savedConfig = this._snapshotConfig();
    }
  }

  _restoreConfig(snap) {
    if (!snap) return;
    this.config.preset = snap.preset ?? null;
    this.config.mode = snap.mode ?? 'off';
    this.config.target = snap.target ?? null;
    if (snap.homeWaypoint !== undefined) this.config.homeWaypoint = snap.homeWaypoint;
    if (snap.stopDistance !== undefined) this.config.stopDistance = snap.stopDistance;
    if (snap.radius !== undefined) this.config.radius = snap.radius;
    this.config.autoEat = Boolean(snap.autoEat);
    this.config.autoRespawn = Boolean(snap.autoRespawn);
    this.config.autoEquip = Boolean(snap.autoEquip);
    this.config.autoSleep = Boolean(snap.autoSleep);
    this.config.preferSurface = Boolean(snap.preferSurface);
    if (snap.intervalMs !== undefined) this.config.intervalMs = snap.intervalMs;
    if (snap.actionCooldownMs !== undefined) this.config.actionCooldownMs = snap.actionCooldownMs;
    if (snap.idleDelayMs !== undefined) this.config.idleDelayMs = snap.idleDelayMs;
    if (Array.isArray(snap.gatherBlocks) && snap.gatherBlocks.length) {
      this.config.gatherBlocks = [...snap.gatherBlocks];
    }
    this.config.activities = Array.isArray(snap.activities) ? [...snap.activities] : [];
    this._plan = snap.plan ? structuredClone(snap.plan) : null;
    if (this._plan) {
      this._planStartedAt = Date.now();
      this._consecutiveNoopTicks = 0;
    }
  }

  _applyPresetFields(preset) {
    this.config.preset = preset.id;
    this.config.mode = preset.config.mode;
    this.config.radius = preset.config.radius;
    this.config.intervalMs = preset.config.intervalMs;
    this.config.actionCooldownMs = preset.config.actionCooldownMs;
    if (preset.config.idleDelayMs !== undefined) this.config.idleDelayMs = preset.config.idleDelayMs;
    this.config.autoEat = preset.config.autoEat;
    this.config.autoRespawn = preset.config.autoRespawn;
    this.config.autoEquip = preset.config.autoEquip;
    this.config.autoSleep = preset.config.autoSleep;
    this.config.preferSurface = Boolean(preset.config.preferSurface);
    this.config.activities = [...preset.config.activities];
    if (preset.config.stopDistance !== undefined) this.config.stopDistance = preset.config.stopDistance;
    this.config.anchorPos = null;
    this._anchorDimension = null;
    this._reanchorOnSurface = false;
    this._equippedOnce = false;
    this.reflexes._lastEatFailed = false;
    this._activityCooldowns.clear();
    this._plan = buildPlanFromPreset(preset.id);
    this._planStartedAt = Date.now();
    this._consecutiveNoopTicks = 0;
  }

  _applyPlanFields(plan) {
    this._plan = plan;
    this._planStartedAt = Date.now();
    this._consecutiveNoopTicks = 0;
    this._lastReplanEmitAt = 0;
    this.config.preset = plan.source === 'preset' ? this.config.preset : 'custom_plan';
    this.config.mode = plan.anchor?.type === 'player' ? 'follow' : 'free';
    this.config.activities = plan.activities.map((a) => a.behavior);
    this.config.autoEat = true;
    this.config.autoRespawn = true;
    this.config.autoEquip = true;
    this.config.autoSleep = this.config.activities.includes('auto_sleep');
    if (plan.anchor?.radius) this.config.radius = plan.anchor.radius;
    if (plan.anchor?.preferSurface !== null && plan.anchor?.preferSurface !== undefined) {
      this.config.preferSurface = Boolean(plan.anchor.preferSurface);
    }
    if (plan.anchor?.homeWaypoint) {
      this.config.homeWaypoint = plan.anchor.homeWaypoint;
      this.config.anchorPos = null;
    } else if (plan.anchor?.type === 'position' && plan.anchor.position) {
      this.config.anchorPos = { ...plan.anchor.position };
    } else if (plan.anchor?.type === 'current') {
      this.config.homeWaypoint = null;
      this.config.anchorPos = null;
    }
    if (plan.anchor?.target) {
      this.config.target = plan.anchor.target;
    }
    const gatherSpec = plan.activities.find((a) => a.behavior === 'gather_nearby');
    if (Array.isArray(gatherSpec?.params?.blocks) && gatherSpec.params.blocks.length) {
      this.config.gatherBlocks = gatherSpec.params.blocks.map((b) => String(b).trim().toLowerCase()).filter(Boolean);
    }
    this._activityCooldowns.clear();
  }

  _getActiveBackendNav() {
    const backend = this.agent.backend;
    return backend?.nav?.store?.active || backend?.driver?.store?.active || null;
  }

  _isEscapeTask(task) {
    if (!task) return false;
    const rawGoal = task.args?.goal;
    const goalKinds = [
      task.goal?.kind,
      rawGoal && typeof rawGoal === 'object' ? rawGoal.kind : rawGoal,
    ].map((value) => String(value || '').toLowerCase());
    const action = String(task.args?.action || task.args?.mode || '').toLowerCase();
    return goalKinds.includes('flee') || goalKinds.includes('invert') || action === 'flee' || action === 'invert';
  }

  _getOwnedActiveTaskId() {
    if (!this._idleTaskId) return null;
    const active = this._getActiveBackendNav();
    if (active && active.taskId === this._idleTaskId && active.state === 'running') {
      return this._idleTaskId;
    }
    return null;
  }

  _preemptIdleTask(reason = 'Preempted by explicit command') {
    if (this._idleScriptRunning && typeof this.agent._activeScriptCancel === 'function') {
      try {
        this.agent._activeScriptCancel(reason);
      } catch {
        /* ignore */
      }
    }
    const taskId = this._idleTaskId;
    this._idleTaskId = null;
    if (!taskId) return;
    const backend = this.agent.backend;
    const active = this._getActiveBackendNav();
    const activeId = active?.taskId;
    const owned = activeId && activeId === taskId;
    if (owned && typeof backend?.stop === 'function') {
      return Promise.resolve(backend.stop({ taskId: activeId, cancelReason: reason })).catch(() => {});
    }
  }

  async beginBusy({ preempt = true } = {}) {
    this._busyCount++;
    this._epoch++;
    this._lastBusyAt = Date.now();
    if (preempt) {
      await this._preemptIdleTask('Preempted by explicit command');
    }
  }

  endBusy() {
    this._busyCount = Math.max(0, this._busyCount - 1);
    this._lastBusyAt = Date.now();
    this._consecutiveNoopTicks = 0;
    if (this._busyCount === 0 && this.reflexes.isDefenseActive()) {
      this._clearDefenseTimer();
      this._scheduleDefenseTick(80);
    }
  }

  notifyBusy({ preempt = false } = {}) {
    this._lastBusyAt = Date.now();
    if (preempt) {
      this._epoch++;
      return this._preemptIdleTask('Preempted by explicit command');
    }
  }

  notifyIdle() {
    this._lastBusyAt = Date.now();
  }

  resetSessionEvidence() {
    this._provokedIds.clear();
    this._provokedNames.clear();
    this._pendingUnderAttack = null;
    this._anchorDimension = null;
    this.config.anchorPos = null;
    this._clearDefenseTimer();
    this.reflexes.resetDefenseState();
  }

  _isKnownThreatName(name) {
    const key = normalizeItemName(name);
    if (!key) return false;
    const until = this._provokedNames.get(key) || 0;
    if (until <= Date.now()) {
      if (until) this._provokedNames.delete(key);
      return false;
    }
    return true;
  }

  _noteAttackers(data = {}) {
    const now = Date.now();
    const incidentAttacker = this.agent.incidents?.lastDamage?.details?.attacker || null;
    const rawAttacker = data.attacker || incidentAttacker;
    const attacker = typeof rawAttacker === 'string' ? { name: rawAttacker } : rawAttacker;
    const attackerName = normalizeItemName(attacker?.name || attacker?.username || '');
    if (attacker && !isPlayerSource(attacker)) {
      if (attacker.id !== undefined && attacker.id !== null) {
        this._provokedIds.set(attacker.id, now + 45000);
      }
      if (attackerName) this._provokedNames.set(attackerName, now + 45000);
    }
    let evadeFrom = attacker?.position && Number.isFinite(Number(attacker.position.x)) && Number.isFinite(Number(attacker.position.z))
      ? { x: Number(attacker.position.x), y: Number(attacker.position.y) || 0, z: Number(attacker.position.z) }
      : null;
    if (!evadeFrom && Array.isArray(data.nearbyEntities)) {
      const nearby = data.nearbyEntities.filter((entity) => (
        entity && !isPlayerSource(entity) && entity.position
        && Number.isFinite(Number(entity.position.x)) && Number.isFinite(Number(entity.position.z))
        && (entity.lineOfSight !== false)
        && (Number.isFinite(Number(entity.distance)) ? Number(entity.distance) : Infinity) <= 6
      ));
      const preferred = nearby.find((entity) => (
        classifyHostile(entity.name).hostile
        || this._isKnownThreatName(entity.name)
        || (entity.id !== undefined && this._activeProvokedSet().has(entity.id))
      )) || nearby[0];
      if (preferred) {
        evadeFrom = { x: Number(preferred.position.x), y: Number(preferred.position.y) || 0, z: Number(preferred.position.z) };
      }
    }
    const attributed = Boolean(attacker && (
      attackerName
      || (attacker.id !== undefined && attacker.id !== null)
    ));
    return { attacker, evadeFrom, unattributed: !attributed };
  }

  _clearDefenseTimer() {
    if (this._defenseTimer) {
      clearTimeout(this._defenseTimer);
      this._defenseTimer = null;
    }
  }

  _scheduleDefenseTick(delayMs = 550) {
    if (this._defenseTimer) return;
    if (!this.reflexes.isEnabled() || !this.reflexes.config.underAttackDefense) return;
    const backend = this.agent.backend;
    if (!backend?.connected || backend.inWorld === false) return;
    this._defenseTimer = setTimeout(() => {
      this._defenseTimer = null;
      if (!this.reflexes.isDefenseActive()) return;
      this.runReflexTick({ forceDefense: true }).catch(() => {});
    }, Math.max(60, Number(delayMs) || 550));
    this._defenseTimer.unref?.();
  }

  _preemptForDefense(reason = 'Preempted by under_attack self-defense') {
    const active = this._getActiveBackendNav();
    if (active?.state === 'running' && !this._isEscapeTask(active)) {
      if (this._getOwnedActiveTaskId()) {
        this._preemptIdleTask(reason);
      } else if (active.taskId && typeof this.agent.backend?.stop === 'function') {
        this._defenseStops.set(active.taskId, Date.now());
        Promise.resolve(this.agent.backend.stop({ taskId: active.taskId, cancelReason: reason })).catch(() => {});
      }
    }
    // Cancel Worker/queue work that would keep issuing ordinary movement or
    // scripted steps while the deterministic survival reflex takes over.
    const runtime = runtimeFor(this.agent);
    for (const cancel of [...(runtime.scripts || [])]) {
      try { cancel(reason); } catch { /* script already finished */ }
    }
    try { this.agent.queue?.requestCancel?.(reason); } catch { /* queue already idle */ }
    // Abort any runtime-managed long task at its next checkpoint. A fresh
    // session controller is installed for the reflexive follow-up actions.
    try { runtime.interrupt?.(reason); } catch { /* ignore */ }
    if (this._idleScriptRunning && typeof this.agent._activeScriptCancel === 'function') {
      try { this.agent._activeScriptCancel(reason); } catch { /* ignore */ }
    }
    this._lastBusyAt = 0;
  }

  notifyUnderAttack(data = {}) {
    if (!(data.danger ?? assessDamage(data).danger)) return;
    const threatInfo = this._noteAttackers(data);
    const ambientDefense = this._isActive() && this._effectiveActivities().includes('self_defense');
    const reflexDefense = this.reflexes.isEnabled() && this.reflexes.config.underAttackDefense;
    if (!ambientDefense && !reflexDefense) return;
    if (reflexDefense) {
      this.reflexes.noteUnderAttack(data, threatInfo);
    }
    // A retreat that is already running is the self-defense response. Repeated
    // hits must not cancel it and burn the flee cooldown while the bot stands
    // in the line of fire; the navigation task's own deadline/stuck guards
    // still keep the escape bounded.
    const running = this._getActiveBackendNav();
    if (running?.state === 'running' && this._isEscapeTask(running)) {
      if (reflexDefense) this._scheduleDefenseTick(500);
      return;
    }

    if (reflexDefense) {
      // Layer A owns the response whenever reflexes are enabled, even while
      // ambient idle is active without self_defense or a normal task is in
      // flight. The defense loop keeps ticking until the threat is gone.
      if (this._ticking || this._reflexTicking) {
        this._pendingUnderAttack = data;
        if (this._ticking && !this._reflexTicking) {
          this._preemptForDefense();
          this._epoch++;
        } else if (this._reflexTicking && this.reflexes._defense.lastAction !== 'engage') {
          // A respawn-safety/hazard walk inside the reflex tick can block for
          // seconds. Abort that non-escape navigation so the hit is answered
          // immediately; an in-progress counter-attack approach is preserved.
          const active = this._getActiveBackendNav();
          if (active?.state === 'running' && !this._isEscapeTask(active)
            && active.taskId && typeof this.agent.backend?.stop === 'function') {
            this._defenseStops.set(active.taskId, Date.now());
            Promise.resolve(this.agent.backend.stop({
              taskId: active.taskId,
              cancelReason: 'Preempted by under_attack self-defense',
            })).catch(() => {});
          }
        }
        this._scheduleDefenseTick(250);
        return;
      }
      this._preemptForDefense();
      this.runReflexTick({ forceDefense: true }).catch(() => {});
      return;
    }

    if (!ambientDefense) return;
    const trigger = () => this._tick().catch(() => {});
    if (this._ticking || this._reflexTicking) {
      this._pendingUnderAttack = data;
      this._preemptForDefense();
      this._epoch++;
      return;
    }
    const reason = this._busyReason();
    if (reason === 'idle_task_running') {
      this._preemptIdleTask('Preempted by under_attack self-defense');
      this._lastBusyAt = 0;
      trigger();
    } else if (reason === 'nav_active') {
      const active = this._getActiveBackendNav();
      const backend = this.agent.backend;
      this._idleTaskId = null;
      this._epoch++;
      this._lastBusyAt = 0;
      Promise.resolve(
        active?.taskId && typeof backend?.stop === 'function'
          ? backend.stop({ taskId: active.taskId, cancelReason: 'Preempted by under_attack self-defense' })
          : null,
      ).catch(() => {}).finally(() => trigger());
    } else if (reason === 'cooldown' || reason === null) {
      this._lastBusyAt = 0;
      trigger();
    }
  }

  notifyRespawn() {
    this.reflexes.refreshDeathSafetyLock();
    if (this.reflexes.isSafetyLocked()) {
      this.reflexes.tryRespawnSafety().catch(() => {});
    }
    if (this._ticking || this._reflexTicking) return;
    const ambientDefense = this._isActive() && this._effectiveActivities().includes('self_defense');
    const reflexDefense = !this._isActive() && this.reflexes.isEnabled() && this.reflexes.config.underAttackDefense;
    if (!ambientDefense && !reflexDefense) return;
    const reason = this._busyReason();
    if (reason === 'cooldown' || reason === null) {
      this._lastBusyAt = 0;
      if (ambientDefense) this._tick().catch(() => {});
      else this.runReflexTick().catch(() => {});
    }
  }

  /** Proxy helpers for existing tests that call these directly. */
  async _tryRespawnSafety() {
    return await this.reflexes.tryRespawnSafety();
  }

  async _trySelfDefense(st, epoch = this._epoch, tickCtx = null) {
    return await this.reflexes.trySelfDefense(st, epoch, tickCtx);
  }

  async _tryNightSafety(st, epoch = this._epoch, tickCtx = null) {
    return await BEHAVIOR_REGISTRY.night_safety.run({ ctrl: this, state: st, epoch, tickCtx, dim: getDimension(st) });
  }

  _activeProvokedSet() {
    const now = Date.now();
    const set = new Set();
    for (const [id, exp] of this._provokedIds) {
      if (now < exp) set.add(id);
      else this._provokedIds.delete(id);
    }
    return set;
  }

  _busyReason() {
    const backend = this.agent.backend;
    if (!backend || !backend.connected) return 'disconnected';
    if (this._busyCount > 0) return 'explicit_command';
    if (this.agent._activeScriptCancel) return 'script_running';
    if (this.agent.queue?.running) return 'queue_running';
    const activeNav = backend.nav?.store?.active;
    if (activeNav && activeNav.state === 'running') {
      return activeNav.taskId && activeNav.taskId === this._idleTaskId ? 'idle_task_running' : 'nav_active';
    }
    const activeDriver = backend.driver?.store?.active;
    if (activeDriver && activeDriver.state === 'running') {
      return activeDriver.taskId && activeDriver.taskId === this._idleTaskId ? 'idle_task_running' : 'nav_active';
    }
    if (backend.bot?.currentWindow) return 'container_open';
    const delayMs = this.config.idleDelayMs ?? 3000;
    if (delayMs > 0 && Date.now() - this._lastBusyAt < delayMs) return 'cooldown';
    return null;
  }

  _isAgentBusy() {
    return this._busyReason() !== null;
  }

  _isStale(epoch, { allowWhenDisabled = false } = {}) {
    if (epoch !== this._epoch) return true;
    if (!allowWhenDisabled && !this._isActive()) return true;
    if (this._isAgentBusy()) return true;
    return false;
  }

  _statusState() {
    if (!this.config.enabled) {
      return this._hasBehaviorConfigured() || this._savedConfig ? 'disabled' : 'off';
    }
    if (!this._isActive()) return 'off';
    const reason = this._busyReason();
    if (reason === 'idle_task_running') return 'running_task';
    if (reason) return 'paused_busy';
    if (this.reflexes.isSafetyLocked()) return 'safety_lock';
    return 'watching';
  }

  _lifecycleState() {
    if (this.reflexes.isSafetyLocked() || this._reflexTicking) return 'reflex_override';
    if (this._isActive()) {
      const reason = this._busyReason();
      return reason && reason !== 'idle_task_running' ? 'standby' : 'active';
    }
    return this.reflexes.isEnabled() ? 'standby' : 'disabled';
  }

  summary() {
    const busyReason = this._busyReason();
    return {
      enabled: Boolean(this.config.enabled),
      active: this._isActive(),
      state: this._statusState(),
      lifecycleState: this._lifecycleState(),
      preset: this.config.preset,
      mode: this.config.mode,
      homeWaypoint: this.config.homeWaypoint,
      busy: busyReason !== null,
      busyReason,
      activeIdleTaskId: this._getOwnedActiveTaskId(),
      safetyLock: this.reflexes.safetyLockSummary(),
      reflexes: this.reflexes.summary(),
      plan: this.activePlanSummary(),
      hasSavedConfig: Boolean(this._savedConfig || this._hasBehaviorConfigured()),
      lastAction: this._lastAction,
    };
  }

  ownsTask(taskId) {
    return Boolean(taskId && this._idleTaskId && String(taskId) === String(this._idleTaskId));
  }

  _persistInlineScripts(plan) {
    const persistedTools = [];
    if (!plan || !Array.isArray(plan.activities) || !this.agent?.tools) return persistedTools;
    for (const act of plan.activities) {
      if (act.behavior !== 'script') continue;
      const p = act.params || {};
      if (!p.persist && !p.saveAs) continue;
      const rawName = String(p.saveAs || p.name || `idle_script_${Date.now().toString(36)}`).trim();
      const safeName = rawName.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 48) || `idle_${Date.now().toString(36)}`;
      const isCode = typeof p.code === 'string' && p.code.trim().length > 0;
      const toolPayload = {
        name: safeName,
        title: String(p.title || safeName),
        description: String(p.description || `AI-authored idle behavior (${plan.summary || 'idle'})`),
        kind: isCode ? 'script' : 'sequence',
        ...(isCode ? { code: p.code } : { steps: p.steps }),
        timeoutMs: Math.max(1000, Math.min(30000, Number(p.timeoutMs) || 12000)),
        maxCalls: Math.max(1, Math.min(40, Number(p.maxCalls) || 12)),
        tags: ['idle', 'ai_generated'],
      };
      if (this.agent.tools.getCustomTool?.(safeName)) {
        this.agent.tools.updateCustomTool(safeName, toolPayload);
      } else {
        this.agent.tools.registerCustomTool(toolPayload);
      }
      persistedTools.push(safeName);
      // Rewrite plan activity to reference the persisted custom tool so reloaded plans stay self-contained
      act.behavior = 'custom_tool';
      act.params = {
        name: safeName,
        args: p.args || p.params || {},
      };
    }
    return persistedTools;
  }

  _statusPayload(extra = {}) {
    const busyReason = this._busyReason();
    return {
      ok: true,
      enabled: Boolean(this.config.enabled),
      active: this._isActive(),
      state: this._statusState(),
      lifecycleState: this._lifecycleState(),
      busy: busyReason !== null,
      busyReason,
      safetyLock: this.reflexes.safetyLockSummary(),
      reflexes: this.reflexes.summary(),
      plan: this.activePlanSummary(),
      activeIdleTaskId: this._getOwnedActiveTaskId(),
      hasSavedConfig: Boolean(this._savedConfig || this._hasBehaviorConfigured()),
      config: { ...this.config },
      lastAction: this._lastAction,
      recentActions: this._recentActions.slice(-8),
      availablePresets: Object.keys(IDLE_PRESETS),
      availableBehaviors: Object.keys(BEHAVIOR_REGISTRY),
      ...extra,
    };
  }

  _nextTickDelayMs() {
    const base = Math.max(1000, Number(this.config.intervalMs) || 2500);
    if (this._consecutiveNoopTicks <= 2) return base;
    const factor = Math.min(3, 1 + (this._consecutiveNoopTicks - 2) * 0.4);
    return Math.min(10000, Math.round(base * factor));
  }

  _ensureTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this._isActive()) return;
    const schedule = () => {
      if (!this._isActive()) {
        this._timer = null;
        return;
      }
      this._timer = setTimeout(async () => {
        await this._tick().catch(() => {});
        if (this._isActive()) schedule();
        else this._timer = null;
      }, this._nextTickDelayMs());
      this._timer.unref?.();
    };
    schedule();
  }

  /** Lightweight background watcher for Layer A always-on reflexes when connected. */
  startReflexWatcher() {
    this.stopReflexWatcher();
    if (!this.reflexes.isEnabled()) return;
    this._reflexTimer = setInterval(() => {
      if (this.reflexes.isEnabled() && this._effectiveHasReflexWatch()) {
        this.runReflexTick().catch(() => {});
      }
    }, 3500);
    this._reflexTimer.unref?.();
  }

  stopReflexWatcher() {
    if (this._reflexTimer) {
      clearInterval(this._reflexTimer);
      this._reflexTimer = null;
    }
  }

  _effectiveHasReflexWatch() {
    return !this._isActive() || !this._effectiveActivities().includes('self_defense');
  }

  async disable({ reason = 'Idle disabled' } = {}) {
    this._saveConfigIfMeaningful();
    const wasActive = this._isActive();
    this.config.enabled = false;
    this._epoch++;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    await this._preemptIdleTask(reason);
    if (wasActive) {
      this.agent.events?.emitEvent?.('idle_state', {
        enabled: false,
        active: false,
        preset: this.config.preset,
        mode: this.config.mode,
        reason,
      });
    }
  }

  async enable({ autoBindHome = true } = {}) {
    let usedDefaultPreset = false;
    let restoredSavedConfig = false;
    if (!this._hasBehaviorConfigured(this.config)) {
      if (this._savedConfig && this._hasBehaviorConfigured(this._savedConfig)) {
        this._restoreConfig(this._savedConfig);
        restoredSavedConfig = true;
      } else {
        this._applyPresetFields(IDLE_PRESETS[DEFAULT_IDLE_PRESET]);
        usedDefaultPreset = true;
      }
    }
    if (this.config.mode === 'follow' && !this.config.target && !this.config.preset && !this._plan) {
      throw new AgentError(CODES.INVALID_ARGS, 'idle mode="follow" requires target (player name), or use preset="companion" to auto-follow the nearest player');
    }
    if (autoBindHome && !this.config.homeWaypoint && this.config.mode === 'free') {
      await this._tryAutoBindHomeWaypoint();
    }
    const wasActive = this._isActive();
    this.config.enabled = true;
    this._consecutiveNoopTicks = 0;
    this._saveConfigIfMeaningful();
    this._ensureTimer();
    if (!wasActive && this._isActive()) {
      this.agent.events?.emitEvent?.('idle_state', {
        enabled: true,
        active: true,
        preset: this.config.preset,
        mode: this.config.mode,
        planId: this._plan?.id || null,
        restoredSavedConfig,
        usedDefaultPreset,
      });
    }
    return { restoredSavedConfig, usedDefaultPreset };
  }

  stop() {
    this._saveConfigIfMeaningful();
    const wasActive = this._isActive();
    this._epoch++;
    const preemptPromise = this._preemptIdleTask('Idle stopped');
    this.config.enabled = false;
    this.config.preset = null;
    this.config.mode = 'off';
    this.config.autoEat = false;
    this.config.autoRespawn = false;
    this.config.autoEquip = false;
    this.config.autoSleep = false;
    this.config.preferSurface = false;
    this.config.activities = [];
    this._plan = null;
    this._planStartedAt = 0;
    this._consecutiveNoopTicks = 0;
    this._equippedOnce = false;
    this.reflexes._lastEatFailed = false;
    this._reanchorOnSurface = false;
    this._idleTaskId = null;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._clearDefenseTimer();
    this.stopReflexWatcher();
    if (wasActive) {
      this.agent.events?.emitEvent?.('idle_state', {
        enabled: false,
        active: false,
        preset: null,
        mode: 'off',
        reason: 'stopped',
      });
    }
    return preemptPromise;
  }

  _onCooldown(activity, cooldownMs) {
    if (!cooldownMs || cooldownMs <= 0) return false;
    const last = this._activityCooldowns.get(activity) || 0;
    return Date.now() - last < cooldownMs;
  }

  _markActivity(activity) {
    this._activityCooldowns.set(activity, Date.now());
  }

  _isEntityBlacklisted(id) {
    if (id === undefined || id === null) return false;
    const exp = this._entityBlacklist.get(id);
    if (!exp) return false;
    if (Date.now() >= exp) {
      this._entityBlacklist.delete(id);
      return false;
    }
    return true;
  }

  _blacklistEntity(id, durationMs = 20000) {
    if (id === undefined || id === null) return;
    this._entityBlacklist.set(id, Date.now() + durationMs);
  }

  _isPosOnCooldown(pos) {
    const exp = this._posCooldowns.get(posKey(pos));
    if (!exp) return false;
    if (Date.now() >= exp) {
      this._posCooldowns.delete(posKey(pos));
      return false;
    }
    return true;
  }

  _markPosCooldown(pos, durationMs = 60000) {
    this._posCooldowns.set(posKey(pos), Date.now() + durationMs);
  }

  _pruneTransientMaps() {
    const now = Date.now();
    if (this._entityBlacklist.size > 64) {
      for (const [k, exp] of this._entityBlacklist) {
        if (now >= exp) this._entityBlacklist.delete(k);
      }
    }
    if (this._posCooldowns.size > 128) {
      for (const [k, exp] of this._posCooldowns) {
        if (now >= exp) this._posCooldowns.delete(k);
      }
    }
    this.reflexes.pruneTransientMaps();
    if (this._dropAttempts.size > 64) {
      for (const [k, v] of this._dropAttempts) {
        if (now - v.lastAt > 60000) this._dropAttempts.delete(k);
      }
    }
  }

  async _adoptIdleTask(res, epoch, { allowWhenDisabled = false } = {}) {
    if (!res || res.ok === false) return null;
    const taskId = res.taskId || null;
    if (!taskId) return null;
    if (epoch !== this._epoch || (!allowWhenDisabled && !this._isActive()) || this._busyCount > 0) {
      const backend = this.agent.backend;
      if (typeof backend?.stop === 'function') {
        await Promise.resolve(backend.stop({ taskId, cancelReason: 'Preempted before idle task settled' })).catch(() => {});
      }
      return null;
    }
    this._idleTaskId = taskId;
    return taskId;
  }

  _effectiveActivities() {
    if (Array.isArray(this.config.activities) && this.config.activities.length) {
      return this.config.activities;
    }
    if (this.config.mode === 'follow') return ['follow_player'];
    if (this.config.mode === 'guard') return ['self_defense'];
    if (this.config.mode === 'wander') return ['wander', 'look_around'];
    if (this.config.mode === 'free') return ['self_defense', 'collect_drops', 'look_around', 'wander'];
    return [];
  }

  _planSpecsFor(acts) {
    const map = new Map();
    if (this._plan?.activities?.length) {
      for (const entry of this._plan.activities) {
        map.set(entry.behavior, entry);
      }
    }
    return acts.map((id) => map.get(id) || {
      behavior: id,
      weight: BEHAVIOR_REGISTRY[id]?.defaultWeight ?? 1,
      cooldownMs: BEHAVIOR_REGISTRY[id]?.defaultCooldownMs ?? 10000,
      params: {},
    });
  }

  async _tryAutoBindHomeWaypoint() {
    try {
      const wp = await this.agent.skills.waypoint({ action: 'get', name: 'home' });
      if (wp?.waypoint) {
        this.config.homeWaypoint = 'home';
        this.config.anchorPos = { x: wp.waypoint.x, y: wp.waypoint.y, z: wp.waypoint.z };
        this._anchorDimension = wp.waypoint.dimension || null;
      }
    } catch {
      /* no home waypoint saved yet or not connected */
    }
  }

  async _resolveAnchor(st) {
    const dim = getDimension(st) || null;
    if (this._anchorDimension && dim && this._anchorDimension !== dim) {
      this.config.anchorPos = null;
      this._anchorDimension = dim;
    }
    if (this.config.homeWaypoint) {
      try {
        const wp = await this.agent.skills.waypoint({ action: 'get', name: this.config.homeWaypoint });
        if (wp?.waypoint) {
          const validation = await this.agent.skills.validateWaypointTarget(wp.waypoint).catch(() => ({ ok: true, checked: false }));
          if (validation.ok === false) {
            this._record('idle_home_waypoint_invalid', {
              name: this.config.homeWaypoint,
              reason: validation.reason || validation.analysis?.reason || 'WAYPOINT_TARGET_INVALID',
              analysis: validation.analysis || null,
            });
            this.config.homeWaypoint = null;
            this.config.anchorPos = null;
            return st?.position || null;
          }
          this._anchorDimension = dim || wp.waypoint.dimension || null;
          return { x: wp.waypoint.x, y: wp.waypoint.y, z: wp.waypoint.z, fromWaypoint: true };
        }
      } catch (error) {
        const reason = error?.details?.reason;
        if (reason === 'WAYPOINT_WORLD_MISMATCH' || reason === 'WAYPOINT_WORLD_UNVERIFIED') {
          this._record('idle_home_waypoint_unusable', {
            name: this.config.homeWaypoint,
            reason,
            waypoint: error.details?.waypoint || null,
          });
          this.config.homeWaypoint = null;
          this.config.anchorPos = null;
          return st?.position || null;
        }
      }
    }
    if (!this.config.anchorPos && st?.position) {
      this.config.anchorPos = {
        x: Math.round(st.position.x),
        y: Math.round(st.position.y),
        z: Math.round(st.position.z),
      };
      this._anchorDimension = dim;
    }
    return this.config.anchorPos || st?.position || null;
  }

  _createTickContext(acts) {
    let entitiesPromise = null;
    let entitiesRadius = 0;
    let invPromise = null;
    const maxNeededRadius = acts.includes('follow_player')
      ? 48
      : Math.max(12, Math.min(20, this.config.radius));

    return {
      getEntities: async (radius = 12) => {
        if (!entitiesPromise || radius > entitiesRadius) {
          entitiesRadius = Math.max(radius, maxNeededRadius);
          entitiesPromise = this.agent.backend
            .observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: entitiesRadius, chatLimit: 0 })
            .then((obs) => {
              const list = Array.isArray(obs?.nearbyEntities?.entities) ? obs.nearbyEntities.entities.slice() : [];
              list.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
              return list;
            })
            .catch(() => []);
        }
        return entitiesPromise;
      },
      getInventory: async () => {
        if (!invPromise) {
          invPromise = this.agent.backend.inventory().catch(() => null);
        }
        return invPromise;
      },
    };
  }

  /**
   * Layer A standalone tick: runs when ambient idle is disabled/standby so
   * always-on reflexes (respawn, drowning, eat, hazard escape, under-attack)
   * still protect the bot without walking off or doing chores.
   */
  async runReflexTick({ forceDefense = false } = {}) {
    if (!this.reflexes.isEnabled()) return false;
    if (this._ticking || this._reflexTicking) {
      if (forceDefense) this._scheduleDefenseTick(250);
      return false;
    }
    if (!forceDefense) {
      const reason = this._busyReason();
      if (reason && reason !== 'cooldown') return false;
    }
    this._reflexTicking = true;
    const epoch = this._epoch;
    let nextDelay = 550;
    try {
      const backend = this.agent.backend;
      if (!backend?.connected || backend.inWorld === false) {
        this.reflexes.clearDefense('disconnected');
        return false;
      }
      if (forceDefense) {
        if (this._busyCount > 0) {
          // Re-issue preemption: a script/tool may have registered its cancel
          // hook just after the damage event arrived.
          this._preemptForDefense();
          return false;
        }
        const active = this._getActiveBackendNav();
        if (active?.state === 'running') {
          if (this._isEscapeTask(active)) {
            // Keep the explicit flee task alive and watch for its completion.
            nextDelay = 450;
            return false;
          }
          if (active.taskId === this._idleTaskId) this._idleTaskId = null;
          const markedAt = active.taskId ? (this._defenseStops.get(active.taskId) || 0) : 0;
          const alreadyStopping = markedAt && Date.now() - markedAt < 1500;
          if (!alreadyStopping && active.taskId && typeof backend.stop === 'function') {
            this._defenseStops.set(active.taskId, Date.now());
            await Promise.resolve(backend.stop({
              taskId: active.taskId,
              cancelReason: 'Preempted by under_attack self-defense',
            })).catch(() => null);
          }
          this._lastBusyAt = 0;
          nextDelay = 150;
          return false;
        }
        const reason = this._busyReason();
        if (reason === 'script_running' || reason === 'queue_running') {
          this._preemptForDefense();
          nextDelay = 180;
          return false;
        }
        if (reason && reason !== 'cooldown') {
          nextDelay = 220;
          return false;
        }
      }
      const st = await readBackendState(backend);
      if (!st || epoch !== this._epoch || this._busyCount > 0) return false;
      const tickCtx = this._createTickContext([]);
      const vitals = await this.reflexes.runVitalsReflexes(st, epoch, tickCtx, { reflexOnly: true });
      if (vitals === 'handled') return true;
      const safetyLocked = vitals === 'safety_lock';
      if (!safetyLocked && await this.reflexes.runHazardReflexes(st, epoch, { reflexOnly: true })) return true;
      if (this.reflexes.config.underAttackDefense) {
        const defended = await this.reflexes.trySelfDefense(st, epoch, tickCtx, { reflexOnly: true });
        if (defended) return true;
      }
      if (await this.reflexes.runAutoEatReflex(st, epoch, tickCtx, { reflexOnly: true })) return true;
      return false;
    } finally {
      this._reflexTicking = false;
      if (this._pendingUnderAttack) {
        const pending = this._pendingUnderAttack;
        this._pendingUnderAttack = null;
        queueMicrotask(() => this.notifyUnderAttack(pending));
      }
      if (forceDefense && this.reflexes.isDefenseActive()) {
        this._scheduleDefenseTick(nextDelay);
      }
    }
  }

  async _checkReplanTriggers(tickCtx) {
    const plan = this._plan;
    if (!plan || plan.source !== 'worker') return;
    const now = Date.now();
    if (now - this._lastReplanEmitAt < 60000) return;
    const rules = plan.replanWhen || {};

    let triggerReason = null;
    if (rules.maxDurationMs > 0 && this._planStartedAt && (now - this._planStartedAt) >= rules.maxDurationMs) {
      triggerReason = 'plan_duration_reached';
    } else if (rules.maxNoopTicks > 0 && this._consecutiveNoopTicks >= rules.maxNoopTicks) {
      triggerReason = 'plan_exhausted_no_work';
    } else if (rules.inventoryFreeSlotsLte > 0) {
      const inv = await tickCtx.getInventory();
      if (inv && typeof inv.emptySlots === 'number' && inv.emptySlots <= rules.inventoryFreeSlotsLte) {
        triggerReason = 'inventory_nearly_full';
      }
    }

    if (!triggerReason) return;
    this._lastReplanEmitAt = now;
    this._consecutiveNoopTicks = 0;
    this._record('idle_replan_needed', { reason: triggerReason, planId: plan.id, summary: plan.summary });
    this.agent.events?.emitEvent?.('idle_replan_needed', {
      reason: triggerReason,
      planId: plan.id,
      summary: plan.summary,
    });
  }

  async _tick() {
    if (this._ticking || !this._isActive() || this._isAgentBusy()) return;
    this._ticking = true;
    const epoch = this._epoch;
    let acted = false;
    try {
      this._pruneTransientMaps();
      if (this._idleTaskId && !this._getOwnedActiveTaskId()) {
        this._idleTaskId = null;
      }

      const st = await readBackendState(this.agent.backend);
      if (!st || this._isStale(epoch)) return;

      const acts = this._effectiveActivities();
      const tickCtx = this._createTickContext(acts);
      const nonSurvival = isNonSurvivalMode(st);

      // Layer A: Vitals reflexes (respawn, death safety lock, drowning)
      const vitals = await this.reflexes.runVitalsReflexes(st, epoch, tickCtx, { reflexOnly: false });
      if (vitals === 'handled') {
        acted = true;
        return;
      }
      const safetyLocked = vitals === 'safety_lock';
      if (safetyLocked) {
        // The death safety lock blocks ambient chores/movement, but an actual
        // attacker or hunger still needs a deterministic response.
        const canDefend = this.reflexes.config.underAttackDefense
          || this._effectiveActivities().includes('self_defense');
        if (!nonSurvival && canDefend) {
          const defended = await this.reflexes.trySelfDefense(st, epoch, tickCtx, { reflexOnly: false });
          if (defended) {
            acted = true;
            return;
          }
        }
        if (await this.reflexes.runAutoEatReflex(st, epoch, tickCtx, { reflexOnly: false })) {
          acted = true;
          return;
        }
        return;
      }

      if (!acts.length) {
        if (await this.reflexes.runAutoEatReflex(st, epoch, tickCtx, { reflexOnly: false })) {
          acted = true;
        }
        return;
      }

      // Auto-equip armor upgrades on idle start (re-checked every 60s)
      if (this.config.autoEquip && (!this._equippedOnce || !this._onCooldown('auto_equip', 60000))) {
        this._equippedOnce = true;
        this._markActivity('auto_equip');
        const inv = await tickCtx.getInventory();
        if (this._isStale(epoch)) return;
        if (inv && this._hasArmorUpgrade(inv)) {
          const eq = await this._equipArmorUpgrades(inv, epoch);
          if (eq.length) {
            this._record('idle_auto_equip', { equipped: eq.map((e) => e.item) });
            acted = true;
            return;
          }
        }
      }

      const anchor = await this._resolveAnchor(st);
      if (this._isStale(epoch)) return;
      const pos = st.position;
      const dim = getDimension(st);
      const nightOrStorm = st.time?.isDay === false || (typeof st.weather?.thunderState === 'number' && st.weather.thunderState > 0);
      const specs = this._planSpecsFor(acts);
      const specById = new Map(specs.map((s) => [s.behavior, s]));
      const ctx = { ctrl: this, state: st, anchor, dim, epoch, tickCtx };

      // Seek cover before night-time hazard escape or combat decisions
      if (!nonSurvival && specById.has('night_safety') && nightOrStorm) {
        const spec = specById.get('night_safety');
        if (!this._onCooldown('night_safety', spec.cooldownMs ?? 20000)) {
          const didSeekCover = await BEHAVIOR_REGISTRY.night_safety.run(ctx, spec.params);
          if (didSeekCover || this._isStale(epoch)) {
            acted = Boolean(didSeekCover);
            return;
          }
        }
      }

      // Layer A: Hazard & dense hazard-field escape reflexes
      if (await this.reflexes.runHazardReflexes(st, epoch, { reflexOnly: false })) {
        acted = true;
        return;
      }

      // High-priority reactive behaviors
      if (!nonSurvival && specById.has('self_defense')) {
        const didDefend = await BEHAVIOR_REGISTRY.self_defense.run(ctx, specById.get('self_defense').params);
        if (didDefend || this._isStale(epoch)) {
          acted = Boolean(didDefend);
          return;
        }
      }

      // Eat in a safe gap after combat/flee has been given first refusal.
      if (await this.reflexes.runAutoEatReflex(st, epoch, tickCtx, { reflexOnly: false })) {
        acted = true;
        return;
      }

      if (this.reflexes.isSafetyLocked()) return;

      if (specById.has('follow_player')) {
        const didFollow = await BEHAVIOR_REGISTRY.follow_player.run(ctx, specById.get('follow_player').params);
        if (didFollow || this._isStale(epoch)) {
          acted = Boolean(didFollow);
          return;
        }
      }

      // Anti-caveman surface preference (Overworld only)
      if (this.config.preferSurface && pos && isOverworldDimension(dim) && !specById.has('follow_player') && !this._onCooldown('auto_surface', 25000)) {
        const underground = await this._isUnderground(st, anchor);
        if (this._isStale(epoch)) return;
        if (!underground && this._reanchorOnSurface) {
          this._reanchorOnSurface = false;
          if (!this.config.homeWaypoint) {
            this.config.anchorPos = { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) };
            this._anchorDimension = dim || null;
          }
        }
        if (underground) {
          this._markActivity('auto_surface');
          if (this.config.homeWaypoint && anchor?.fromWaypoint && anchor.y > pos.y + 4) {
            const res = await this.agent.backend.goto({ x: anchor.x, y: anchor.y, z: anchor.z, requiredY: anchor.y, verticalTolerance: 2, range: 3, timeoutMs: 25000, waitMs: 0, allowBreak: false, allowPlace: false, scaffoldMin: 0, scaffoldBudgetMs: 0 }).catch(() => null);
            const taskId = await this._adoptIdleTask(res, epoch);
            if (taskId || (res && res.ok !== false && !this._isStale(epoch))) {
              this._record('idle_return_surface_home', { home: this.config.homeWaypoint, anchor });
              acted = true;
              return;
            }
          }
          if (typeof this.agent.backend.navAction === 'function') {
            const res = await this.agent.backend.navAction({ action: 'surface', radius: 24, timeoutMs: 30000, waitMs: 0 }).catch(() => null);
            const taskId = await this._adoptIdleTask(res, epoch);
            if (taskId) {
              this._reanchorOnSurface = !this.config.homeWaypoint;
              this._record('idle_go_surface', { fromY: Math.round(pos.y), taskId });
              acted = true;
              return;
            }
          }
        }
      }

      // Gentle leash back to anchor/home if drifted far outside radius
      if (anchor && pos && this.config.mode !== 'follow' && !specById.has('follow_player')) {
        const distHome = Math.hypot(pos.x - anchor.x, pos.z - anchor.z);
        if (distHome > this.config.radius + 6 && !this._onCooldown('return_home', 15000)) {
          this._markActivity('return_home');
          const res = await this.agent.backend.goto({
            x: anchor.x,
            y: anchor.y,
            z: anchor.z,
            requiredY: anchor.y,
            verticalTolerance: 2,
            range: Math.max(3, Math.floor(this.config.radius / 2)),
            timeoutMs: 12000,
            waitMs: 0,
            allowBreak: false,
            allowPlace: false,
            scaffoldMin: 0,
            scaffoldBudgetMs: 0,
          }).catch(() => null);
          const taskId = await this._adoptIdleTask(res, epoch);
          if (taskId || (res && res.ok !== false && !this._isStale(epoch))) {
            this._record('idle_return_home', { distanceFromHome: Math.round(distHome * 10) / 10, anchor });
            acted = true;
            return;
          }
        }
      }

      // Respect global ambient action cooldown
      if (Date.now() - this._lastActionAt < this.config.actionCooldownMs) return;

      // Data-driven chore behaviors (ordered by weight descending)
      const choreSpecs = specs
        .filter((s) => BEHAVIOR_REGISTRY[s.behavior]?.category === 'chore')
        .sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1));

      for (const spec of choreSpecs) {
        if (this._isStale(epoch)) return;
        const def = BEHAVIOR_REGISTRY[spec.behavior];
        if (spec.behavior === 'auto_sleep' && !this.config.autoSleep && this._plan?.source !== 'worker') continue;
        if (def.canRun && !def.canRun(ctx, spec.params)) continue;
        const cd = spec.cooldownMs ?? def.defaultCooldownMs;
        if (this._onCooldown(spec.behavior, cd)) continue;
        const ok = await def.run(ctx, spec.params);
        if (ok) {
          acted = true;
          return;
        }
      }

      // Data-driven ambient behaviors (weighted variety rotation)
      const ambientSpecs = specs.filter((s) => BEHAVIOR_REGISTRY[s.behavior]?.category === 'ambient');
      if (ambientSpecs.length) {
        const lastAct = this._recentActions[this._recentActions.length - 1]?.action || '';
        const ordered = ambientSpecs.slice().sort((a, b) => {
          const aRecent = lastAct.includes(a.behavior) ? 1 : 0;
          const bRecent = lastAct.includes(b.behavior) ? 1 : 0;
          if (aRecent !== bRecent) return aRecent - bRecent;
          const scoreA = (a.weight ?? 1) * (0.6 + Math.random() * 0.8);
          const scoreB = (b.weight ?? 1) * (0.6 + Math.random() * 0.8);
          return scoreB - scoreA;
        });

        for (const spec of ordered) {
          if (this._isStale(epoch)) return;
          const def = BEHAVIOR_REGISTRY[spec.behavior];
          if (def.canRun && !def.canRun(ctx, spec.params)) continue;
          const cd = spec.cooldownMs ?? def.defaultCooldownMs;
          const cdKey = spec.behavior === 'custom_tool' && spec.params?.name
            ? `custom_tool:${spec.params.name}`
            : spec.behavior === 'script'
              ? `script:${spec.params?.saveAs || spec.params?.name || 'inline'}`
              : spec.behavior;
          if (this._onCooldown(cdKey, cd)) continue;
          const ok = await def.run(ctx, spec.params);
          if (ok) {
            acted = true;
            return;
          }
        }
      }

      // Check Worker-plan replan triggers when nothing fired or inventory filled
      await this._checkReplanTriggers(tickCtx);
    } finally {
      if (acted) this._consecutiveNoopTicks = 0;
      else this._consecutiveNoopTicks++;
      this._ticking = false;
      if (this._pendingUnderAttack) {
        const pending = this._pendingUnderAttack;
        this._pendingUnderAttack = null;
        queueMicrotask(() => this.notifyUnderAttack(pending));
      }
    }
  }

  _findArmorUpgrades(inv) {
    const upgrades = [];
    const worn = inv?.armor || [];
    const items = inv?.items || [];
    for (const [cat, dest] of ARMOR_SLOTS) {
      let wornBest = 0;
      for (const w of worn) {
        const sc = scoreEquipmentItem(w?.name, cat);
        if (sc > wornBest) wornBest = sc;
      }
      let invBest = null;
      let invBestScore = wornBest;
      for (const it of items) {
        const sc = scoreEquipmentItem(it?.name, cat);
        if (sc > invBestScore) {
          invBestScore = sc;
          invBest = it;
        }
      }
      if (invBest) {
        upgrades.push({ item: invBest.name, destination: dest, category: cat, score: invBestScore });
      }
    }
    const offName = normalizeItemName(inv?.offHand?.name);
    if (!offName) {
      const shield = items.find((it) => scoreEquipmentItem(it?.name, 'shield') > 0);
      if (shield) {
        upgrades.push({ item: shield.name, destination: 'offhand', category: 'shield', score: 100 });
      }
    }
    return upgrades;
  }

  _hasArmorUpgrade(inv) {
    return this._findArmorUpgrades(inv).length > 0;
  }

  async _equipArmorUpgrades(inv, epoch) {
    const upgrades = this._findArmorUpgrades(inv);
    if (!upgrades.length) return [];
    const equipped = [];
    for (const u of upgrades) {
      if (this._isStale(epoch)) break;
      const res = await this.agent.backend.equip({ item: u.item, destination: u.destination }).catch(() => null);
      if (res && res.ok !== false) {
        equipped.push(u);
      }
    }
    return equipped;
  }

  async _isUnderground(st, anchor = null) {
    const pos = st?.blockPosition || (st?.position ? { x: Math.floor(st.position.x), y: Math.floor(st.position.y), z: Math.floor(st.position.z) } : null);
    if (!pos || typeof this.agent.backend?.blocksAt !== 'function') return false;

    if (this.config.homeWaypoint && anchor?.fromWaypoint) {
      const distHome = Math.hypot(pos.x - anchor.x, pos.z - anchor.z);
      if (distHome <= this.config.radius && Math.abs(pos.y - anchor.y) <= 4) {
        return false;
      }
    }

    const checks = [{ x: pos.x, y: pos.y - 1, z: pos.z }];
    for (let dy = 2; dy <= 28; dy += 2) {
      checks.push({ x: pos.x, y: pos.y + dy, z: pos.z });
    }
    const res = await Promise.resolve().then(() => this.agent.backend.blocksAt({ positions: checks })).catch(() => null);
    const list = res?.blocks || [];
    if (!list.length) return false;

    const underName = String(list[0]?.name || '');
    if (/leaves$/i.test(underName)) return true;

    const overhead = list.slice(1);
    const solidOverhead = overhead.filter((b) => b && b.solid && !BUILDING_BLOCK_RE.test(String(b.name || '')));
    return solidOverhead.length >= 2;
  }

  _record(action, data = {}) {
    this._lastActionAt = Date.now();
    const entry = { at: new Date().toISOString(), action, ...data };
    this._lastAction = entry;
    this._recentActions.push(entry);
    if (this._recentActions.length > 25) this._recentActions.shift();
    this.agent.events?.emitEvent?.('idle_action', { action, ...data });
  }

  async handle(args = {}) {
    const keys = Object.keys(args || {}).filter((k) => args[k] !== undefined);
    const action = args.action !== undefined ? String(args.action).trim().toLowerCase() : null;
    if (action && !SUPPORTED_ACTIONS.has(action)) {
      throw new AgentError(CODES.INVALID_ARGS, `Unknown idle action "${args.action}". Supported: ${[...SUPPORTED_ACTIONS].join(', ')}`);
    }

    if (action === 'presets' || action === 'list_presets') {
      return {
        ok: true,
        action: 'presets',
        enabled: Boolean(this.config.enabled),
        active: this._isActive(),
        activePreset: this.config.preset,
        presets: this.listPresets(),
      };
    }

    if (action === 'behaviors') {
      return {
        ok: true,
        action: 'behaviors',
        behaviors: this.listBehaviors(),
      };
    }

    if (action === 'list_plans') {
      return {
        ok: true,
        action: 'list_plans',
        plans: this.planStore.list(),
      };
    }

    if (action === 'save_plan') {
      const targetPlan = args.plan ? normalizeIdlePlan(args.plan, { source: 'worker' }) : this._plan;
      if (!targetPlan) {
        throw new AgentError(CODES.INVALID_ARGS, 'No active idle plan to save; provide plan or call set_plan first');
      }
      const persistedTools = this._persistInlineScripts(targetPlan);
      const saved = this.planStore.save(targetPlan, {
        name: args.planName || args.name || targetPlan.name,
        markActive: this._plan === targetPlan,
      });
      return this._statusPayload({
        action: 'save_plan',
        savedPlan: saved,
        persistedTools,
      });
    }

    if (action === 'load_plan') {
      const ref = args.planName || args.name;
      const loaded = ref ? this.planStore.get(ref) : this.planStore.getLastActive();
      if (!loaded) {
        throw new AgentError(CODES.INVALID_ARGS, ref ? `Saved idle plan "${ref}" not found` : 'No saved idle plan available to load');
      }
      const plan = normalizeIdlePlan(loaded, { source: loaded.source || 'worker' });
      plan.name = loaded.name;
      this._applyPlanFields(plan);
      if (plan.anchor?.type === 'home' || plan.anchor?.type === 'home_or_current') {
        if (!this.config.homeWaypoint) await this._tryAutoBindHomeWaypoint();
      }
      if (args.enabled !== false) {
        this.config.enabled = true;
        this._saveConfigIfMeaningful();
        this._ensureTimer();
      } else {
        await this.disable({ reason: 'Loaded idle plan while disabled' });
      }
      return this._statusPayload({ action: 'load_plan', loadedPlan: plan.name });
    }

    if (action === 'delete_plan') {
      const ref = args.planName || args.name;
      if (!ref) throw new AgentError(CODES.INVALID_ARGS, 'delete_plan requires planName (or name)');
      const deleted = this.planStore.delete(ref);
      return {
        ok: true,
        action: 'delete_plan',
        name: String(ref),
        deleted,
        plans: this.planStore.list(),
      };
    }

    if (action === 'plan_context') {
      const digest = await buildIdleContextDigest(this.agent, {
        reason: args.reason || 'requested',
        availableBehaviors: this.listBehaviors(),
      });
      return {
        ok: true,
        action: 'plan_context',
        context: digest,
      };
    }

    if (action === 'reflexes') {
      if (args.reflexes && typeof args.reflexes === 'object') {
        this.reflexes.configure(args.reflexes);
      }
      return this._statusPayload({ action: 'reflexes' });
    }

    if (action === 'set_home') {
      const saved = await this.agent.skills.waypoint({ action: 'set_home', x: args.x, y: args.y, z: args.z, note: args.note });
      this._anchorDimension = saved?.waypoint?.dimension || this._anchorDimension;
      return this._statusPayload({
        action: 'set_home',
        waypoint: saved.waypoint,
      });
    }

    if (!keys.length || action === 'status') {
      return this._statusPayload({ action: 'status' });
    }

    if (action === 'stop') {
      await this.stop();
      return this._statusPayload({ action: 'stop' });
    }

    if (args.reflexes && typeof args.reflexes === 'object') {
      this.reflexes.configure(args.reflexes);
    }

    if (action === 'set_plan' || args.plan !== undefined) {
      const plan = normalizeIdlePlan(args.plan, { source: 'worker' });
      const persistedTools = this._persistInlineScripts(plan);
      const shouldPersistPlan = args.persist === true || Boolean(args.planName) || Boolean(plan.name);
      let savedPlan = null;
      if (shouldPersistPlan) {
        const planName = normalizePlanName(args.planName || args.name || plan.name || plan.id);
        plan.name = planName;
        savedPlan = this.planStore.save(plan, { name: planName, markActive: true });
      }
      this._applyPlanFields(plan);
      if (plan.anchor?.type === 'home' || plan.anchor?.type === 'home_or_current') {
        if (!this.config.homeWaypoint) await this._tryAutoBindHomeWaypoint();
      }
      const wantsOff = args.enabled === false;
      if (!wantsOff) {
        this.config.enabled = true;
        this._saveConfigIfMeaningful();
        this._ensureTimer();
        this.agent.events?.emitEvent?.('idle_state', {
          enabled: true,
          active: true,
          preset: this.config.preset,
          mode: this.config.mode,
          planId: plan.id,
          planSummary: plan.summary,
        });
      } else {
        await this.disable({ reason: 'Idle plan pre-configured while disabled' });
      }
      return this._statusPayload({
        action: action || 'set_plan',
        ...(savedPlan ? { savedPlan: { name: savedPlan.name, id: savedPlan.id } } : {}),
        ...(persistedTools.length ? { persistedTools } : {}),
      });
    }

    // Handle preset="off" / "none" shorthand
    if (args.preset !== undefined) {
      const pKey = String(args.preset || '').trim().toLowerCase();
      if (pKey === 'off' || pKey === 'none') {
        await this.stop();
        return this._statusPayload({ action: 'stop' });
      }
    }

    // Toggle fast-path when turning OFF
    const isToggleOff = action === 'toggle' && (this.config.enabled || this._isActive());
    if (isToggleOff) {
      await this.disable({ reason: 'Idle toggled off by AI' });
      return this._statusPayload({ action: 'toggle', toggledTo: false });
    }

    // Apply named preset first, then allow explicit fields to override it
    if (args.preset !== undefined) {
      const pKey = String(args.preset || '').trim().toLowerCase();
      const preset = IDLE_PRESETS[pKey];
      if (!preset) {
        throw new AgentError(CODES.INVALID_ARGS, `Unknown idle preset "${args.preset}". Supported: ${Object.keys(IDLE_PRESETS).join(', ')}, off`);
      }
      this._applyPresetFields(preset);
      if (args.homeWaypoint === undefined && !this.config.homeWaypoint && preset.config.mode === 'free') {
        await this._tryAutoBindHomeWaypoint();
      }
    }

    if (args.mode !== undefined) {
      const m = String(args.mode).trim().toLowerCase();
      if (!SUPPORTED_MODES.has(m)) {
        throw new AgentError(CODES.INVALID_ARGS, `Invalid idle mode "${args.mode}". Supported: ${[...SUPPORTED_MODES].join(', ')}`);
      }
      this.config.mode = m;
      if (args.preset === undefined) {
        this.config.preset = null;
        this._plan = null;
      }
    }
    if (args.target !== undefined) this.config.target = args.target ? String(args.target) : null;
    if (args.homeWaypoint !== undefined) {
      this.config.homeWaypoint = args.homeWaypoint ? String(args.homeWaypoint) : null;
      this.config.anchorPos = null;
    }
    if (args.stopDistance !== undefined) this.config.stopDistance = clampInt(args.stopDistance, 1, 24, 4);
    if (args.radius !== undefined) this.config.radius = clampInt(args.radius, 2, 64, 12);
    if (args.autoEat !== undefined) this.config.autoEat = Boolean(args.autoEat);
    if (args.autoRespawn !== undefined) this.config.autoRespawn = Boolean(args.autoRespawn);
    if (args.autoEquip !== undefined) this.config.autoEquip = Boolean(args.autoEquip);
    if (args.autoSleep !== undefined) this.config.autoSleep = Boolean(args.autoSleep);
    if (args.preferSurface !== undefined) this.config.preferSurface = Boolean(args.preferSurface);
    if (args.intervalMs !== undefined) this.config.intervalMs = clampInt(args.intervalMs, 1000, 30000, 2500);
    if (args.actionCooldownMs !== undefined) this.config.actionCooldownMs = clampInt(args.actionCooldownMs, 1000, 120000, 6500);
    if (args.idleDelayMs !== undefined) this.config.idleDelayMs = clampInt(args.idleDelayMs, 0, 60000, 3000);
    if (Array.isArray(args.activities)) {
      const normalized = args.activities.map((a) => String(a).trim().toLowerCase());
      const invalid = normalized.filter((a) => !SUPPORTED_ACTIVITIES.has(a));
      if (invalid.length) {
        throw new AgentError(CODES.INVALID_ARGS, `Unknown idle activity(s): ${invalid.join(', ')}. Supported: ${[...SUPPORTED_ACTIVITIES].join(', ')}`);
      }
      this.config.activities = normalized;
    }
    if (Array.isArray(args.gatherBlocks) && args.gatherBlocks.length) {
      this.config.gatherBlocks = args.gatherBlocks.map((b) => String(b).trim().toLowerCase()).filter(Boolean);
    }

    if (this.config.mode === 'follow' && !this.config.target && !this.config.preset && !this._plan) {
      throw new AgentError(CODES.INVALID_ARGS, 'idle mode="follow" requires target (player name), or use preset="companion" to auto-follow the nearest player');
    }

    const wantsDisable = action === 'disable' || action === 'off' || action === 'pause' || args.enabled === false;
    const wantsEnable = action === 'enable' || action === 'on' || action === 'start' || action === 'resume' || action === 'toggle' || args.enabled === true;

    if (wantsDisable) {
      await this.disable({ reason: action === 'pause' ? 'Idle paused by AI' : 'Idle disabled by AI' });
      return this._statusPayload({ action: action || 'disable' });
    }

    if (wantsEnable) {
      const meta = await this.enable({ autoBindHome: args.homeWaypoint === undefined });
      return this._statusPayload({
        action: action || 'enable',
        ...(action === 'toggle' ? { toggledTo: true } : {}),
        ...meta,
      });
    }

    if (args.mode !== undefined && this.config.mode === 'off' && args.autoEat !== true && args.autoRespawn !== true) {
      await this.disable({ reason: 'Idle mode set to off' });
      return this._statusPayload({ action: 'disable' });
    }

    const implicitActivate = args.preset !== undefined
      || (args.mode !== undefined && this.config.mode !== 'off')
      || args.autoEat === true
      || args.autoRespawn === true;

    if (implicitActivate) {
      this.config.enabled = true;
    }
    this._saveConfigIfMeaningful();
    this._ensureTimer();
    return this._statusPayload();
  }
}
