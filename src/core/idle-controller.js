/**
 * Autonomous Idle Behavior Controller (`IdleController`).
 *
 * Eliminates "frozen bot vacuum" while the AI is thinking or between user turns:
 *   - mode: "off" | "follow" | "guard" | "wander"
 *   - autoEat: automatically eats food when hungry/low-health while idle
 *   - autoRespawn: automatically respawns on death
 *
 * Yields immediately whenever an explicit navigation task or ActionQueue job is
 * running, and resumes smoothly once the bot becomes idle again.
 */
import { AgentError, CODES } from './errors.js';
import { clampInt } from './util.js';
import { isHostileEntityName } from './smelting-data.js';

export class IdleController {
  constructor(agent) {
    this.agent = agent;
    this.config = {
      mode: 'off', // off | follow | guard | wander
      target: null, // player name for follow
      stopDistance: 4,
      radius: 8,
      autoEat: false,
      autoRespawn: false,
      intervalMs: 2500,
    };
    this._timer = null;
    this._ticking = false;
    this._lastBusyAt = 0;
    this._lastActionAt = 0;
    this._lastAction = null;
  }

  notifyBusy() {
    this._lastBusyAt = Date.now();
  }

  notifyIdle() {
    this._lastBusyAt = Date.now();
  }

  _isActive() {
    return this.config.mode !== 'off' || this.config.autoEat || this.config.autoRespawn;
  }

  _ensureTimer() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (!this._isActive()) return;
    this._timer = setInterval(() => {
      this._tick().catch(() => {});
    }, this.config.intervalMs);
    this._timer.unref?.();
  }

  stop() {
    this.config.mode = 'off';
    this.config.autoEat = false;
    this.config.autoRespawn = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _isAgentBusy() {
    if (!this.agent.backend || !this.agent.backend.connected) return true;
    if (this.agent.queue?.running) return true;
    if (this.agent.backend.nav?.store?.active?.state === 'running') return true;
    if (this.agent.backend.driver?.store?.active?.state === 'running') return true;
    if (Date.now() - this._lastBusyAt < 1800) return true;
    return false;
  }

  async _tick() {
    if (this._ticking || !this._isActive() || this._isAgentBusy()) return;
    this._ticking = true;
    try {
      const st = await this.agent.backend.state().catch(() => null);
      if (!st) return;

      // 1) Auto-respawn reflex
      if (this.config.autoRespawn && st.dead) {
        await this.agent.dispatch('interact', { action: 'respawn' }).catch(() => {});
        this._record('auto_respawn');
        return;
      }
      if (!st.inWorld || st.dead) return;

      // 2) Auto-eat reflex when hungry or injured
      if (this.config.autoEat && ((typeof st.food === 'number' && st.food <= 14) || (typeof st.health === 'number' && st.health <= 12 && st.food < 20))) {
        const res = await this.agent.skills.inventory({ action: 'eat' }).catch(() => null);
        if (res?.ok) {
          this._record('auto_eat', { item: res.item, foodAfter: res.foodAfter });
          return;
        }
      }

      // 3) Mode-specific idle behavior
      if (this.config.mode === 'follow' && this.config.target) {
        const obs = await this.agent.backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: 48, chatLimit: 0 }).catch(() => null);
        const key = String(this.config.target).toLowerCase();
        const match = (obs?.nearbyEntities?.entities || []).find(
          (e) => String(e.username || '').toLowerCase() === key || String(e.name || '').toLowerCase() === key,
        );
        if (match && match.distance > this.config.stopDistance + 1.5 && match.position) {
          await this.agent.backend.goto({ x: match.position.x, y: match.position.y, z: match.position.z, range: this.config.stopDistance, timeoutMs: 12000, waitMs: 0 }).catch(() => {});
          this._record('idle_follow', { target: this.config.target, distance: match.distance });
        }
      } else if (this.config.mode === 'guard') {
        const obs = await this.agent.backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: this.config.radius, chatLimit: 0 }).catch(() => null);
        const hostile = (obs?.nearbyEntities?.entities || []).find((e) => isHostileEntityName(e.name) && e.distance <= Math.min(6, this.config.radius));
        if (hostile) {
          if (typeof st.health === 'number' && st.health <= 8) {
            await this.agent.backend.navAction({ action: 'flee', distance: 12, waitMs: 0 }).catch(() => {});
            this._record('idle_flee', { threat: hostile.name });
          } else {
            await this.agent.skills.world({ action: 'combat_engage', entityId: hostile.id, kill: false, maxHits: 2 }).catch(() => {});
            this._record('idle_guard_attack', { target: hostile.name, entityId: hostile.id });
          }
        }
      } else if (this.config.mode === 'wander' && Date.now() - this._lastActionAt > 8000) {
        const p = st.position;
        if (p) {
          const angle = Math.random() * Math.PI * 2;
          const dist = 2 + Math.random() * Math.min(6, this.config.radius);
          await this.agent.backend.goto({ x: Math.round(p.x + Math.cos(angle) * dist), z: Math.round(p.z + Math.sin(angle) * dist), goal: 'xz', timeoutMs: 8000, waitMs: 0 }).catch(() => {});
          this._record('idle_wander');
        }
      }
    } finally {
      this._ticking = false;
    }
  }

  _record(action, data = {}) {
    this._lastActionAt = Date.now();
    this._lastAction = { at: new Date().toISOString(), action, ...data };
    this.agent.events?.emitEvent?.('idle_action', { action, ...data });
  }

  handle(args = {}) {
    const keys = Object.keys(args || {}).filter((k) => args[k] !== undefined);
    if (!keys.length || args.action === 'status') {
      return { ok: true, config: { ...this.config }, active: this._isActive(), lastAction: this._lastAction };
    }
    if (args.action === 'stop' || args.mode === 'off') {
      if (args.action === 'stop') {
        this.stop();
        return { ok: true, config: { ...this.config }, active: false };
      }
    }
    if (args.mode !== undefined) {
      const m = String(args.mode).toLowerCase();
      if (!['off', 'follow', 'guard', 'wander'].includes(m)) {
        throw new AgentError(CODES.INVALID_ARGS, `Invalid idle mode "${args.mode}". Supported: off, follow, guard, wander`);
      }
      this.config.mode = m;
    }
    if (args.target !== undefined) this.config.target = args.target ? String(args.target) : null;
    if (args.stopDistance !== undefined) this.config.stopDistance = clampInt(args.stopDistance, 1, 24, 4);
    if (args.radius !== undefined) this.config.radius = clampInt(args.radius, 2, 32, 8);
    if (args.autoEat !== undefined) this.config.autoEat = Boolean(args.autoEat);
    if (args.autoRespawn !== undefined) this.config.autoRespawn = Boolean(args.autoRespawn);
    if (args.intervalMs !== undefined) this.config.intervalMs = clampInt(args.intervalMs, 1000, 30000, 2500);
    if (this.config.mode === 'follow' && !this.config.target) {
      throw new AgentError(CODES.INVALID_ARGS, 'idle mode="follow" requires target (player name)');
    }
    this._ensureTimer();
    return { ok: true, config: { ...this.config }, active: this._isActive(), lastAction: this._lastAction };
  }
}
