/**
 * HeadlessMC real-client navigation driver.
 *
 * Drives the official Baritone NeoForge client mod inside the HeadlessMC
 * client through chat commands (`#goto`, `#mine`, `#follow`, `#stop`, `#proc`,
 * `#eta`), parsing Baritone's chat receipts from the instance log and tracking
 * the real player position/health via headlessmc-mcp `get_state`.
 *
 * Exposes the same unified task model as the Mineflayer navigator
 * (taskId / running / completed / failed / cancelled / structured errors) so
 * mc_goto / mc_mine / mc_follow / mc_stop / mc_path behave identically in both
 * modes.
 */
import { AgentError, CODES } from '../core/errors.js';
import { NavTaskStore, serializeTask } from '../core/nav-store.js';
import { NAV_REASONS, DEFAULT_GUARD } from '../core/nav-guard.js';
import { sleep, clampInt } from '../core/util.js';
import { createNavConfig, mergeNavConfig, toBaritoneSetCommands } from './nav-config.js';
import { isHostileEntityName, normalizeItemName } from './smelting-data.js';

const r3 = (n) => (typeof n === 'number' ? Math.round(n * 1000) / 1000 : n);
const posObj = (p) => (p ? { x: r3(p.x), y: r3(p.y), z: r3(p.z) } : null);

// Baritone chat lines carry Minecraft formatting colours, which the client log
// stores as ANSI escape sequences (`\x1b[95mBaritone` ...). Strip them before
// matching so "[Baritone]" receipts parse regardless of the client's colour
// settings.
const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
function stripAnsi(s) {
  return String(s ?? '').replace(ANSI_RE, '');
}

function stripLogPrefix(raw) {
  return stripAnsi(String(raw).replace(/^\s*\d+\s+out:\s*/, '')).trim();
}

function baritoneMessage(raw) {
  // The client-mods/baritone-bridge mod keeps its legacy "mc-agent Baritone bridge"
  // log markers (mod id mcagent_baritone_bridge) to stay compatible with existing builds/tests.
  const cleaned = stripLogPrefix(raw);
  const m = cleaned.match(/\[CHAT\]\s*(.*)$/);
  if (m) {
    const t = stripAnsi(m[1]).trim();
    if (/\[Baritone\]/i.test(t)) return { text: t, isBaritone: true, chat: t };
    return { text: t, isBaritone: false, chat: t };
  }
  if (/mc-agent Baritone bridge|mcagent-baritone-bridge/i.test(cleaned)) return { text: cleaned, isBaritone: false, isBridge: true, chat: null };
  return { text: cleaned, isBaritone: false, chat: null };
}

/** Exported for unit tests: classify one headlessmc `instance_log` line. */
export function parseBaritoneLogLine(raw) {
  const parsed = baritoneMessage(raw);
  return {
    text: parsed.text,
    isBaritone: parsed.isBaritone,
    isBridge: !!parsed.isBridge,
    chat: parsed.chat,
  };
}

const BARITONE_ERROR_PATTERNS = [
  { re: /Unknown command|CommandNotFound|is not a valid|Unknown block|Invalid block|not a valid block|Not enough arguments|too many arguments/i, reason: NAV_REASONS.INVALID_ARGS },
  { re: /Unable to find any path|No path(?: found)?|No path to the goal|Goal failed|Failed to find (?:a )?path/i, reason: NAV_REASONS.NO_PATH },
];

export class HeadlessBaritoneDriver {
  constructor({ backend, logger, config = null }) {
    this.backend = backend;
    this.logger = logger;
    this.config = config || {};
    this.guard = { ...DEFAULT_GUARD, ...(config?.navigation?.guard || config?.navGuard || {}) };
    this.navConfig = createNavConfig({
      dangerHealth: this.guard.dangerHealth,
      stuckMs: this.guard.stuckMs,
      maxStuckRecoveries: this.guard.maxStuckRecoveries,
      ...(config?.navigation?.settings || {}),
    });
    this.store = new NavTaskStore({ historyLimit: 20 });
    this._seenRaw = new Set();
    this._lastReceipts = [];
  }

  getConfig() {
    return { ok: true, backend: 'headlessmc', config: { ...this.navConfig } };
  }

  async setConfig(patch = {}) {
    const { config, changed } = mergeNavConfig(this.navConfig, patch);
    this.navConfig = config;
    this.guard.dangerHealth = config.dangerHealth;
    this.guard.stuckMs = config.stuckMs;
    this.guard.maxStuckRecoveries = config.maxStuckRecoveries;
    const commands = [];
    if (this._baritone().loaded && this.backend.instance) {
      for (const cmd of toBaritoneSetCommands(changed)) {
        await this._sendAndConsume(cmd, 250, null).catch(() => {});
        commands.push(cmd);
      }
    }
    return { ok: true, backend: 'headlessmc', changed, commands, config: { ...this.navConfig } };
  }

  _hasBridge() {
    return !!this.backend?.bridge?.available;
  }

  _baritone() {
    return this.backend.baritone || {};
  }

  _assertLoaded(capability) {
    if (!this.backend.instance) {
      throw new AgentError(CODES.NOT_CONNECTED, 'HeadlessMC client is not running', { mode: 'headlessmc', backend: 'headlessmc', capability });
    }
    if (!this._baritone().loaded) {
      throw new AgentError(
        CODES.UNSUPPORTED_BY_MODE,
        `Baritone is not loaded in this real client, so "${capability}" is unavailable in headlessmc mode. Install the official Baritone NeoForge jar for 1.21.1 into the client profile (MinecraftAgentMux auto-installs cache/baritone/${'baritone-standalone-neoforge-1.11.3.jar'}).`,
        { mode: 'headlessmc', backend: 'headlessmc', capability, supported: false, capabilities: this.backend.capabilities(), baritone: this._baritone() },
      );
    }
  }

  /* --------------------------- log & state IO ---------------------------- */

  async _readLog(lines = 600) {
    try {
      return String(await this.backend._tool('instance_log', { instance: this.backend.instance, lines }, { timeoutMs: 8000 }));
    } catch {
      return '';
    }
  }

  _updateWarmupFromText(text) {
    const b = this._baritone();
    if (/mc-agent Baritone bridge v|mcagent-baritone-bridge/i.test(text)) b.bridgeLoaded = true;
    if (/Baritone loot\/registry warm-up READY/i.test(text)) {
      b.bridgeLoaded = true;
      b.warmupReady = true;
      b.warmupStatus = 'ready';
    } else if (/warm-up skipped/i.test(text)) {
      b.bridgeLoaded = true;
      b.warmupStatus = 'baritone-absent';
      b.warmupReady = false;
    } else if (/warm-up failed/i.test(text)) {
      b.bridgeLoaded = true;
      b.warmupStatus = 'failed';
      b.warmupReady = false;
    }
  }

  async _consume(task = null) {
    const rawText = await this._readLog(600);
    this._updateWarmupFromText(rawText);
    const out = [];
    for (const raw of rawText.split(/\r?\n/)) {
      if (!raw.trim()) continue;
      if (this._seenRaw.has(raw)) continue;
      this._seenRaw.add(raw);
      const cleaned = stripLogPrefix(raw);
      if (!/\[Baritone\]|\[CHAT\]|mc-agent Baritone bridge|mcagent-baritone-bridge/i.test(cleaned)) continue;
      const parsed = baritoneMessage(raw);
      out.push(parsed);
      if (task && task.state === 'running' && task.receipts) {
        if (parsed.isBaritone || parsed.isBridge) {
          task.receipts.push(parsed.text);
          if (task.receipts.length > 60) task.receipts.splice(0, task.receipts.length - 60);
        }
        if (parsed.chat && !parsed.isBaritone) {
          task.chatNotes = task.chatNotes || [];
          task.chatNotes.push(parsed.chat);
          if (task.chatNotes.length > 30) task.chatNotes.shift();
        }
      }
    }
    if (out.length) this._lastReceipts = out.slice(-20);
    return out;
  }

  async _scanTaskLogs(task) {
    const msgs = await this._consume(task);
    return msgs;
  }

  async _getState(timeoutMs = 2500) {
    if (!this.backend.instance) return { busy: true, error: 'no_instance' };
    const r = await this.backend._tool('get_state', { instance: this.backend.instance }, { timeoutMs, raw: true }).catch((e) => ({ isError: true, text: e.message }));
    if (r.isError) return { busy: true, error: String(r.text || '').slice(0, 200) };
    let j;
    try {
      j = JSON.parse(r.text);
    } catch {
      return { busy: true, error: 'non-json get_state' };
    }
    const m = j.metrics || {};
    const p = m['player.position'];
    return {
      busy: false,
      inWorld: !!j.inWorld,
      dead: !!j.dead,
      screen: j.screen ?? null,
      health: typeof m['player.health'] === 'number' ? m['player.health'] : null,
      food: typeof m['player.food'] === 'number' ? m['player.food'] : null,
      position: p && typeof p.x === 'number' ? { x: r3(p.x), y: r3(p.y), z: r3(p.z), yaw: typeof p.yaw === 'number' ? r3(p.yaw) : null, pitch: typeof p.pitch === 'number' ? r3(p.pitch) : null } : null,
      dimension: m['world.dimension'] ?? null,
      players: m['players.list'] ?? null,
    };
  }

  async _send(message) {
    await this.backend._tool('chat', { instance: this.backend.instance, message }, { timeoutMs: 15000 });
  }

  /** Send a Baritone/chat command and collect receipts that arrive within waitMs. */
  async _sendAndConsume(message, waitMs, task = null) {
    if (task) {
      task.commands = task.commands || [];
      task.commands.push(message);
    }
    await this._send(message);
    await sleep(Math.max(150, waitMs));
    return await this._consume(task);
  }

  async _stopBaritone(task = null) {
    try {
      await this._sendAndConsume('#stop', 400, task);
      if (task) {
        const tail = (task.receipts || []).slice(-3).join(' | ');
        this.store.addEvent(task, 'baritone_stop', tail || 'sent #stop');
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  async _pollWarmup(timeoutMs = 90000) {
    const deadline = Date.now() + timeoutMs;
    let sentBridgeCheck = false;
    while (Date.now() < deadline) {
      await this._consume(null);
      const b = this._baritone();
      if (b.warmupReady) return { ready: true, status: 'ready' };
      if (b.warmupStatus === 'failed') return { ready: false, status: 'failed' };
      if (b.warmupStatus === 'baritone-absent') return { ready: false, status: 'baritone-absent' };
      // If the bridge mod is not even mentioned in the log after the first pass, it is not installed.
      if (!b.bridgeLoaded && !sentBridgeCheck && Date.now() > deadline - timeoutMs + 4000) {
        sentBridgeCheck = true;
        await this._consume(null);
        if (!this._baritone().bridgeLoaded) return { ready: false, status: 'bridge_missing' };
      }
      await sleep(600);
    }
    return { ready: false, status: this._baritone().bridgeLoaded ? 'timeout' : 'bridge_missing' };
  }

  /* --------------------------- task bookkeeping -------------------------- */

  _startTask(type, args, { timeoutMs, goal = null, extra = {} } = {}) {
    this._cancelActive(`Superseded by a new ${type} task`);
    const task = this.store.create({ type, args, goal });
    Object.assign(task, {
      backend: 'headlessmc',
      timeoutMs,
      _startedAtMs: Date.now(),
      _deadline: Date.now() + timeoutMs,
      receipts: [],
      commands: [],
      chatNotes: [],
      progress: {},
      ...extra,
    });
    this.store.activate(task);
    return task;
  }

  _cancelActive(message) {
    const task = this.store.active;
    if (task && task.state === 'running') {
      this.store.finish(task, 'cancelled', { error: { code: CODES.CANCELLED, reason: NAV_REASONS.CANCELLED, message } });
      return task;
    }
    return null;
  }

  _fail(task, reason, message, { code = CODES.ACTION_FAILED, details = undefined, result = undefined } = {}) {
    if (!task || task.state !== 'running') return;
    const error = { code, reason, message, ...(details !== undefined ? { details } : {}) };
    this.store.finish(task, 'failed', { result: result ?? task.result ?? null, error });
  }

  _complete(task, result) {
    if (!task || task.state !== 'running') return;
    this.store.finish(task, 'completed', { result });
  }

  _remainingMs(task) {
    return Math.max(0, task._deadline - Date.now());
  }

  _finishReturn(task, waitMs) {
    return this.store.waitFor(task, waitMs).then((snap) => ({
      ...snap,
      waitedMs: Math.min(waitMs, snap.elapsedMs ?? waitMs),
      ok: task.state === 'running' ? true : task.state === 'completed',
      running: task.state === 'running',
    }));
  }

  _findBaritoneError(msgs) {
    for (const m of msgs) {
      if (!m.isBaritone) continue;
      for (const p of BARITONE_ERROR_PATTERNS) {
        if (p.re.test(m.text)) return { reason: p.reason, message: m.text.replace(/^\[Baritone\]\s*/, '') };
      }
      if (/cannot|could not|failed to/i.test(m.text) && /path|goal|block|entity/i.test(m.text)) {
        return { reason: NAV_REASONS.NO_PATH, message: m.text.replace(/^\[Baritone\]\s*/, '') };
      }
    }
    return null;
  }

  _progressFromState(task, st) {
    if (!st || st.busy) return;
    if (st.position) task.progress.position = st.position;
    if (typeof st.health === 'number') task.progress.health = st.health;
    if (typeof st.food === 'number') task.progress.food = st.food;
    task.progress.elapsedMs = Date.now() - task._startedAtMs;
  }

  /* --------------------------------- goto -------------------------------- */

  _parseGotoArgs(args = {}) {
    const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
    let x = num(args.x);
    let y = num(args.y);
    let z = num(args.z);
    if ((x === null || z === null) && (args.target !== undefined || args.player !== undefined || args.username !== undefined)) {
      throw new AgentError(CODES.INVALID_ARGS, 'In headlessmc (Baritone) mode goto takes coordinates only: use x,z (Baritone #goto x z) or x,y,z (Baritone #goto x y z). To approach a player use mc_follow, or resolve their coordinates first.', { mode: 'headlessmc', backend: 'headlessmc', capability: 'goto' });
    }
    if (!Number.isFinite(x) || !Number.isFinite(z)) throw new AgentError(CODES.INVALID_ARGS, 'goto requires finite x and z (optionally y) in headlessmc mode');
    const hasY = Number.isFinite(y);
    const tx = Math.floor(x);
    const ty = hasY ? Math.floor(y) : null;
    const tz = Math.floor(z);
    const command = hasY ? `#goto ${tx} ${ty} ${tz}` : `#goto ${tx} ${tz}`;
    const distance = (pos) => {
      if (!pos) return null;
      const dx = Math.floor(pos.x) - tx;
      const dz = Math.floor(pos.z) - tz;
      if (!hasY) return r3(Math.hypot(dx, dz));
      const dy = Math.floor(pos.y) - ty;
      return r3(Math.sqrt(dx * dx + dz * dz + dy * dy));
    };
    const arrived = (pos) => {
      if (!pos) return false;
      if (Math.floor(pos.x) !== tx || Math.floor(pos.z) !== tz) return false;
      if (hasY && Math.abs(Math.floor(pos.y) - ty) > 0) return false;
      return true;
    };
    return {
      tx, ty, tz, hasY, command, distance, arrived,
      goal: hasY ? { kind: 'block', x: tx, y: ty, z: tz } : { kind: 'xz', x: tx, z: tz },
    };
  }

  async _resolveGotoTargetViaBridge(args = {}) {
    const next = { ...args };
    const hasCoords = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.z));
    if (hasCoords) return next;
    // Block name target: `#goto <block>` or resolve nearest via bridge
    if (typeof args.block === 'string' && args.block.trim()) {
      const bName = normalizeItemName(args.block);
      if (this._hasBridge()) {
        const found = await this.backend.bridge.findBlocks({ blocks: [bName], radius: clampInt(args.radius, 2, 64, 48), maxCount: 1 }).catch(() => null);
        const first = found?.blocks?.[0];
        if (first) {
          next.x = first.x;
          next.y = first.y;
          next.z = first.z;
          if (next.range === undefined) next.range = 3;
          return next;
        }
      }
      return { ...next, _baritoneBlock: bName };
    }
    // Player / entity target via bridge
    const wanted = args.target || args.player || args.username || args.type || args.name;
    if ((wanted || args.entityId !== undefined) && this._hasBridge()) {
      const obs = await this.backend.bridge.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: 64, chatLimit: 0 }).catch(() => null);
      const entities = obs?.nearbyEntities?.entities || [];
      let match = null;
      if (args.entityId !== undefined) {
        match = entities.find((e) => e.id === Number(args.entityId));
      } else {
        const key = normalizeItemName(wanted);
        match = entities.find((e) =>
          normalizeItemName(e.username) === key ||
          normalizeItemName(e.name) === key ||
          normalizeItemName(e.displayName) === key ||
          normalizeItemName(e.name).includes(key),
        );
      }
      if (!match?.position) {
        throw new AgentError(CODES.ACTION_FAILED, `Target "${wanted ?? args.entityId}" is not visible within 64 blocks`, { reason: NAV_REASONS.TARGET_NOT_FOUND });
      }
      next.x = match.position.x;
      next.y = match.position.y;
      next.z = match.position.z;
      if (next.range === undefined) next.range = 2;
      return next;
    }
    return next;
  }

  async goto(args = {}) {
    this._assertLoaded('goto');
    const resolved = await this._resolveGotoTargetViaBridge(args);
    const goalMode = String(resolved.goal || resolved.mode || '').toLowerCase();
    // GoalY: `#goto <y>`
    if ((goalMode === 'y' || (resolved.x === undefined && resolved.z === undefined && Number.isFinite(Number(resolved.y)))) && Number.isFinite(Number(resolved.y))) {
      const ty = Math.floor(Number(resolved.y));
      return await this._runBaritoneGoalCommand('goto', `#goto ${ty}`, { kind: 'y', y: ty }, (pos) => pos && Math.abs(Math.floor(pos.y) - ty) <= 1, resolved);
    }
    // Direct Baritone `#goto <block>` when bridge couldn't pre-locate
    if (resolved._baritoneBlock) {
      const bn = resolved._baritoneBlock;
      return await this._runBaritoneGoalCommand('goto', `#goto ${bn}`, { kind: 'block_type', block: bn }, () => false, resolved, { completeOnIdle: true });
    }
    // Invert / flee
    if (goalMode === 'invert' || goalMode === 'flee') {
      const x = Number.isFinite(Number(resolved.x)) ? Math.floor(Number(resolved.x)) : null;
      const y = Number.isFinite(Number(resolved.y)) ? Math.floor(Number(resolved.y)) : null;
      const z = Number.isFinite(Number(resolved.z)) ? Math.floor(Number(resolved.z)) : null;
      if (x === null || z === null) throw new AgentError(CODES.INVALID_ARGS, 'goal="invert" requires x and z');
      const dist = clampInt(resolved.distance ?? resolved.range, 4, 64, 16);
      const goalCmd = y !== null ? `#goal ${x} ${y} ${z}` : `#goal ${x} ${z}`;
      return await this._runBaritoneGoalCommand(
        'goto',
        [goalCmd, '#invert'],
        { kind: 'invert', x, y, z, distance: dist },
        (pos) => pos && Math.hypot(pos.x - x, pos.z - z) >= dist,
        resolved,
      );
    }
    const parsed = this._parseGotoArgs(resolved);
    const tol = Number.isFinite(Number(resolved.range)) ? Math.max(0, Math.min(32, Number(resolved.range))) : 0;
    if (tol > 0) {
      const origArrived = parsed.arrived;
      parsed.arrived = (pos) => {
        if (origArrived(pos)) return true;
        const d = parsed.distance(pos);
        return typeof d === 'number' && d <= tol + 0.5;
      };
      parsed.goal = { ...parsed.goal, range: tol };
    }
    const timeoutMs = clampInt(resolved.timeoutMs, 1000, 1800000, 180000);
    const waitMs = resolved.waitMs !== undefined ? clampInt(resolved.waitMs, 0, 1800000, timeoutMs) : timeoutMs;
    const task = this._startTask('goto', { ...args, goal: parsed.goal }, {
      timeoutMs,
      goal: parsed.goal,
      extra: { _parsed: parsed, _lastPos: null, _lastMoveAt: 0, _startPos: null },
    });
    task._runPromise = (async () => {
      try {
        await this._consume(task);
        await this._stopBaritone(task);
        const init = await this._getState(4000);
        if (!init.busy) {
          task._startPos = init.position || null;
          task.progress.position = init.position;
          task.progress.health = init.health;
          task.progress.distanceToGoal = parsed.distance(init.position);
          task._lastPos = init.position;
          task._lastMoveAt = Date.now();
        } else {
          task._lastMoveAt = Date.now();
        }
        if (init.dead) {
          this._fail(task, NAV_REASONS.DEATH, 'Client player is dead; respawn first', { details: { command: parsed.command } });
          return;
        }
        const startMsgs = await this._sendAndConsume(parsed.command, 700, task);
        let err = this._findBaritoneError(startMsgs);
        if (err) {
          await this._stopBaritone(task);
          this._fail(task, err.reason, err.message, { details: { command: parsed.command, receipts: task.receipts.slice(-10) } });
          return;
        }
        if (!task.receipts.some((r) => /Going to:/i.test(r)) && !task.receipts.some((r) => /Goal/i.test(r))) {
          // wait a little longer for the receipt
          await sleep(500);
          await this._consume(task);
        }
        const stuckMs = clampInt(args.stuckMs, 2000, 300000, 15000);
        while (task.state === 'running') {
          await sleep(700);
          if (task.state !== 'running') break;
          const now = Date.now();
          const msgs = await this._consume(task);
          err = this._findBaritoneError(msgs);
          if (err) {
            await this._stopBaritone(task);
            this._fail(task, err.reason, err.message, { details: { command: parsed.command, receipts: task.receipts.slice(-15), progress: task.progress } });
            return;
          }
          const st = await this._getState(2500);
          if (!st.busy) {
            this._progressFromState(task, st);
            if (st.dead) {
              this._fail(task, NAV_REASONS.DEATH, 'Client player died during goto', { details: { command: parsed.command, progress: task.progress, receipts: task.receipts.slice(-15) } });
              return;
            }
            if (st.position) {
              task.progress.distanceToGoal = parsed.distance(st.position);
              if (parsed.arrived(st.position)) {
                await sleep(250);
                await this._consume(task);
                this._complete(task, {
                  arrived: true,
                  command: parsed.command,
                  goal: task.goal,
                  start: task._startPos,
                  end: st.position,
                  traveledDistance: task._startPos ? r3(Math.hypot(st.position.x - task._startPos.x, st.position.y - task._startPos.y, st.position.z - task._startPos.z)) : null,
                  elapsedMs: now - task._startedAtMs,
                  receipts: task.receipts.slice(-20),
                  baritoneVersion: this._baritone().version || null,
                });
                return;
              }
              if (!task._lastPos || Math.hypot(st.position.x - task._lastPos.x, st.position.y - task._lastPos.y, st.position.z - task._lastPos.z) >= 0.5) {
                task._lastPos = st.position;
                task._lastMoveAt = now;
              }
            }
            if (typeof st.health === 'number' && st.health <= this.guard.dangerHealth) {
              await this._stopBaritone(task);
              this._fail(task, NAV_REASONS.DANGER_LOW_HEALTH, `Client health dropped to ${st.health} (<= ${this.guard.dangerHealth}); stopped goto to avoid death`, { details: { health: st.health, position: st.position, command: parsed.command } });
              return;
            }
          }
          if (now - task._lastMoveAt > stuckMs) {
            // Ask Baritone whether it still has a process in control.
            const procMsgs = await this._sendAndConsume('#proc', 450, task);
            const procText = procMsgs.filter((m) => m.isBaritone).map((m) => m.text).join('\n');
            const receiptsProc = task.receipts.slice(-6).join(' | ');
            if (/No process in control/i.test(receiptsProc) || /No process in control/i.test(procText)) {
              await this._stopBaritone(task);
              this._fail(task, NAV_REASONS.NO_PATH, `Baritone stopped without reaching the goal (no process in control at ${JSON.stringify(task.progress.position)})`, { details: { command: parsed.command, progress: task.progress, receipts: task.receipts.slice(-15) } });
              return;
            }
            await this._stopBaritone(task);
            this._fail(task, NAV_REASONS.STUCK, `Client position did not change for ${stuckMs}ms during goto`, { details: { command: parsed.command, progress: task.progress, receipts: task.receipts.slice(-15) } });
            return;
          }
          if (Date.now() >= task._deadline) {
            await this._stopBaritone(task);
            this._fail(task, NAV_REASONS.TIMEOUT, `goto timed out after ${timeoutMs}ms at ${JSON.stringify(task.progress.position)}`, { code: CODES.TIMEOUT, details: { command: parsed.command, progress: task.progress, receipts: task.receipts.slice(-15) } });
            return;
          }
        }
      } catch (e) {
        if (task.state === 'running') this._fail(task, e?.details?.reason || NAV_REASONS.INTERNAL_ERROR, e?.message || String(e), { code: e?.code || CODES.INTERNAL_ERROR });
      }
    })();
    return await this._finishReturn(task, waitMs);
  }

  async _runBaritoneGoalCommand(type, commands, goalDesc, arrivedFn, args = {}, { completeOnIdle = false } = {}) {
    const cmdList = Array.isArray(commands) ? commands : [commands];
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, 120000);
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, timeoutMs) : timeoutMs;
    const task = this._startTask(type, { ...args, goal: goalDesc }, {
      timeoutMs,
      goal: goalDesc,
      extra: { _startPos: null, _lastPos: null, _lastMoveAt: Date.now() },
    });
    task._runPromise = (async () => {
      try {
        await this._consume(task);
        await this._stopBaritone(task);
        const init = await this._getState(4000);
        if (!init.busy) {
          task._startPos = init.position || null;
          task._lastPos = init.position || null;
          this._progressFromState(task, init);
        }
        if (init.dead) {
          this._fail(task, NAV_REASONS.DEATH, 'Client player is dead; respawn first');
          return;
        }
        for (const c of cmdList) {
          const msgs = await this._sendAndConsume(c, 600, task);
          const err = this._findBaritoneError(msgs);
          if (err) {
            await this._stopBaritone(task);
            this._fail(task, err.reason, err.message, { details: { command: c, receipts: task.receipts.slice(-10) } });
            return;
          }
        }
        const stuckMs = clampInt(args.stuckMs, 2000, 300000, 18000);
        let lastProcCheck = 0;
        while (task.state === 'running') {
          await sleep(700);
          if (task.state !== 'running') break;
          const now = Date.now();
          const msgs = await this._consume(task);
          const err = this._findBaritoneError(msgs);
          if (err) {
            await this._stopBaritone(task);
            this._fail(task, err.reason, err.message, { details: { commands: cmdList, receipts: task.receipts.slice(-15) } });
            return;
          }
          const st = await this._getState(2500);
          if (!st.busy) {
            this._progressFromState(task, st);
            if (st.dead) {
              this._fail(task, NAV_REASONS.DEATH, `Client player died during ${type}`);
              return;
            }
            if (typeof st.health === 'number' && st.health <= this.guard.dangerHealth) {
              await this._stopBaritone(task);
              this._fail(task, NAV_REASONS.DANGER_LOW_HEALTH, `Client health dropped to ${st.health}; stopped ${type}`);
              return;
            }
            if (st.position) {
              if (arrivedFn && arrivedFn(st.position)) {
                await this._stopBaritone(task);
                this._complete(task, { arrived: true, commands: cmdList, goal: goalDesc, start: task._startPos, end: st.position, elapsedMs: now - task._startedAtMs, receipts: task.receipts.slice(-20) });
                return;
              }
              if (!task._lastPos || Math.hypot(st.position.x - task._lastPos.x, st.position.y - task._lastPos.y, st.position.z - task._lastPos.z) >= 0.5) {
                task._lastPos = st.position;
                task._lastMoveAt = now;
              }
            }
          }
          if (completeOnIdle && now - task._startedAtMs > 2500 && now - lastProcCheck > 2500) {
            lastProcCheck = now;
            const pm = await this._sendAndConsume('#proc', 350, task);
            const pt = pm.filter((m) => m.isBaritone).map((m) => m.text).join('\n');
            if (/No process in control/i.test(pt)) {
              this._complete(task, { arrived: true, commands: cmdList, goal: goalDesc, start: task._startPos, end: task.progress.position || null, elapsedMs: now - task._startedAtMs, receipts: task.receipts.slice(-20) });
              return;
            }
          }
          if (now - task._lastMoveAt > stuckMs) {
            await this._stopBaritone(task);
            this._fail(task, NAV_REASONS.STUCK, `Client position did not change for ${stuckMs}ms during ${type}`, { details: { commands: cmdList, progress: task.progress, receipts: task.receipts.slice(-15) } });
            return;
          }
          if (Date.now() >= task._deadline) {
            await this._stopBaritone(task);
            this._fail(task, NAV_REASONS.TIMEOUT, `${type} timed out after ${timeoutMs}ms`, { code: CODES.TIMEOUT, details: { commands: cmdList, receipts: task.receipts.slice(-15) } });
            return;
          }
        }
      } catch (e) {
        if (task.state === 'running') this._fail(task, e?.details?.reason || NAV_REASONS.INTERNAL_ERROR, e?.message || String(e), { code: e?.code || CODES.INTERNAL_ERROR });
      }
    })();
    return await this._finishReturn(task, waitMs);
  }

  /* --------------------------------- mine -------------------------------- */

  _parseMineArgs(args = {}) {
    const hasCoords = args.x !== undefined || args.y !== undefined || args.z !== undefined;
    const hasRegion = args.from !== undefined || args.to !== undefined || args.region !== undefined;
    if (hasCoords || hasRegion) {
      throw new AgentError(CODES.INVALID_ARGS, 'In headlessmc (Baritone) mode mc_mine supports block name(s) and count/quantity only (Baritone #mine <quantity> <block>). Coordinate/region mining is available in mineflayer mode.', { mode: 'headlessmc', backend: 'headlessmc', capability: 'mine' });
    }
    let raw = args.block !== undefined ? args.block : args.blocks;
    if (raw === undefined || raw === null) throw new AgentError(CODES.INVALID_ARGS, 'mine requires block (e.g. "oak_log" or ["stone","coal_ore"]) in headlessmc mode');
    const arr = Array.isArray(raw) ? raw : String(raw).split(/[,\s]+/);
    const blocks = [...new Set(arr.map((s) => String(s).trim().toLowerCase().replace(/^minecraft:/, '')).filter(Boolean))];
    if (!blocks.length) throw new AgentError(CODES.INVALID_ARGS, 'mine requires at least one block name');
    for (const b of blocks) {
      if (!/^[a-z0-9_]+$/.test(b)) throw new AgentError(CODES.INVALID_ARGS, `Invalid block name "${b}"`);
    }
    let quantity = 1;
    if (args.all === true || Number(args.count) === 0 || Number(args.quantity) === 0) quantity = 0;
    else if (args.count !== undefined || args.quantity !== undefined) {
      const q = Number(args.count ?? args.quantity);
      if (!Number.isFinite(q) || q < 0) throw new AgentError(CODES.INVALID_ARGS, 'count must be a positive integer (0 = mine all matching blocks)');
      quantity = Math.floor(q);
    }
    const command = `#mine ${quantity > 0 ? `${quantity} ` : ''}${blocks.join(' ')}`;
    return { blocks, quantity, command };
  }

  async mine(args = {}) {
    this._assertLoaded('mine');
    // Coordinate mining when client bridge is active (unified parity with Mineflayer!)
    const hasCoords = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z));
    const from = args.from || args.region?.min || args.region?.from || null;
    const to = args.to || args.region?.max || args.region?.to || null;
    const hasRegion = !!(from && to);

    if (hasCoords && this._hasBridge()) {
      const tx = Math.floor(Number(args.x));
      const ty = Math.floor(Number(args.y));
      const tz = Math.floor(Number(args.z));
      const invBefore = (await this.backend.bridge.inventory().catch(() => ({ counts: {} }))).counts || {};
      const go = await this.goto({ x: tx, y: ty, z: tz, range: 3, timeoutMs: clampInt(args.timeoutMs, 5000, 180000, 60000) });
      if (!go.ok) return go;
      const dig = await this.backend.bridge.interact({ action: 'dig_block', x: tx, y: ty, z: tz, timeoutMs: 30000 });
      await sleep(300);
      const invAfter = (await this.backend.bridge.inventory().catch(() => ({ counts: {} }))).counts || {};
      const collected = {};
      for (const [k, v] of Object.entries(invAfter)) {
        const d = v - (invBefore[k] || 0);
        if (d > 0) collected[k] = d;
      }
      return {
        ok: !!dig.broken,
        taskId: go.taskId,
        type: 'mine',
        state: dig.broken ? 'completed' : 'failed',
        result: { mined: dig.broken ? 1 : 0, minedBlocks: dig.broken ? [{ block: dig.blockBefore, pos: { x: tx, y: ty, z: tz } }] : [], collected },
      };
    }

    if (hasRegion) {
      // Baritone `#sel` cleararea supports box clearing natively!
      const cmds = [
        '#sel clear',
        `#sel pos1 ${Math.floor(from.x)} ${Math.floor(from.y)} ${Math.floor(from.z)}`,
        `#sel pos2 ${Math.floor(to.x)} ${Math.floor(to.y)} ${Math.floor(to.z)}`,
        '#sel cleararea',
      ];
      return await this._runBaritoneGoalCommand('mine', cmds, { type: 'clear_area', from, to }, () => false, args, { completeOnIdle: true });
    }

    const parsed = this._parseMineArgs(args);
    // Unified count semantics: default `countMode: 'delta'` adds current inventory count
    // when bridge is available so `count: 4` mines 4 MORE items just like Mineflayer!
    let effectiveCommand = parsed.command;
    let effectiveQuantity = parsed.quantity;
    let invBefore = null;
    if (this._hasBridge()) {
      const inv = await this.backend.bridge.inventory().catch(() => null);
      invBefore = inv?.counts || null;
      if (invBefore && parsed.quantity > 0 && args.countMode !== 'total') {
        const currentTotal = parsed.blocks.reduce((sum, b) => sum + (invBefore[b] || 0), 0);
        effectiveQuantity = currentTotal + parsed.quantity;
        effectiveCommand = `#mine ${effectiveQuantity} ${parsed.blocks.join(' ')}`;
      }
    }
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, 180000);
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, timeoutMs) : timeoutMs;
    const task = this._startTask('mine', { ...args, blocks: parsed.blocks, quantity: effectiveQuantity, requestedDelta: parsed.quantity }, {
      timeoutMs,
      goal: { type: 'mine', blocks: parsed.blocks, quantity: effectiveQuantity, requestedDelta: parsed.quantity, countMode: args.countMode || (invBefore ? 'delta' : 'total') },
      extra: { _parsed: { ...parsed, quantity: effectiveQuantity, command: effectiveCommand }, _invBefore: invBefore, _sawMining: false, _lastProcAt: 0, _lastProgressAt: Date.now() },
    });
    task._runPromise = (async () => {
      try {
        await this._consume(task);
        const warm = await this._pollWarmup(clampInt(args.warmupTimeoutMs, 5000, 180000, 90000));
        if (!warm.ready) {
          const reason = warm.status === 'bridge_missing' ? NAV_REASONS.WARMUP_REQUIRED : warm.status === 'baritone-absent' ? NAV_REASONS.BARITONE_UNAVAILABLE : NAV_REASONS.WARMUP_REQUIRED;
          this._fail(task, reason, `Baritone loot/registry warm-up did not complete (${warm.status}); #mine would deadlock the client thread without the MinecraftAgentMux Baritone bridge`, {
            details: { warmup: warm, bridgeLoaded: !!this._baritone().bridgeLoaded, bridgeJar: this._baritone().bridgeJar, command: parsed.command },
          });
          return;
        }
        task.progress.baritoneNote = 'Baritone #mine quantity is the desired total inventory count of the block(s); 0 mines all it can find.';
        await this._stopBaritone(task);
        // Make the scan mode explicit: Baritone persists settings in its profile,
        // so a previous run's legitMine=true must not silently change #mine.
        await this._sendAndConsume(`#set legitMine ${args.legitMine === true ? 'true' : 'false'}`, 450, task);
        const init = await this._getState(3000);
        if (!init.busy) this._progressFromState(task, init);
        if (init.dead) {
          this._fail(task, NAV_REASONS.DEATH, 'Client player is dead; respawn first');
          return;
        }
        await this._sendAndConsume(task._parsed.command, 650, task);
        const inspect = (msgs, now) => {
          for (const m of msgs) {
            if (!m.isBaritone) continue;
            const t = m.text.replace(/^\[Baritone\]\s*/, '').trim();
            if (/^Mining\s+\[/i.test(t)) {
              task._sawMining = true;
              task._sawMiningAt = now;
              task.progress.sawMining = true;
              task._lastProgressAt = now;
              this.store.addEvent(task, 'baritone_mining', t);
            } else if (/^Have\s+(\d+)\s+valid items?/i.test(t)) {
              const validItems = Number(t.match(/^Have\s+(\d+)/i)?.[1] ?? null);
              return { kind: 'complete', reason: 'quantity_reached', validItems, line: t };
            } else if (/No locations for .* known, cancelling/i.test(t)) {
              return { kind: task._sawMining && parsed.quantity === 0 ? 'complete' : 'fail', reason: task._sawMining ? 'no_more_locations' : 'NO_LOCATIONS', line: t };
            } else if (/Unable to find any path .*canceling mine/i.test(t)) {
              return { kind: 'fail', reason: NAV_REASONS.NO_PATH, line: t };
            } else if (/Unable to find any path .*blacklisting/i.test(t)) {
              this.store.addEvent(task, 'baritone_blacklist', t);
            } else if (/Unable to mine when allowBreak is false/i.test(t)) {
              return { kind: 'fail', reason: NAV_REASONS.INVALID_ARGS, line: t };
            } else if (/Unknown command|Unknown block|is not a valid|Invalid/i.test(t)) {
              return { kind: 'fail', reason: NAV_REASONS.INVALID_ARGS, line: t };
            }
          }
          return null;
        };
        const handle = (outcome, now) => {
          if (outcome.kind === 'complete') {
            this._complete(task, {
              minedRequested: parsed.quantity,
              blocks: parsed.blocks,
              command: parsed.command,
              baritoneResult: { reason: outcome.reason, line: outcome.line, validItems: outcome.validItems ?? null },
              receipts: task.receipts.slice(-25),
              elapsedMs: now - task._startedAtMs,
              baritoneNote: task.progress.baritoneNote,
            });
            return true;
          }
          this._fail(task, outcome.reason, outcome.line || `Baritone #mine failed (${outcome.reason})`, {
            details: { command: parsed.command, blocks: parsed.blocks, quantity: parsed.quantity, receipts: task.receipts.slice(-25), progress: task.progress },
            result: { command: parsed.command, blocks: parsed.blocks, receipts: task.receipts.slice(-25) },
          });
          return true;
        };
        {
          const now = Date.now();
          const outcome = inspect(await this._consume(task), now);
          if (outcome) {
            if (outcome.kind === 'fail') await this._stopBaritone(task);
            handle(outcome, now);
            return;
          }
        }
        while (task.state === 'running') {
          await sleep(600);
          if (task.state !== 'running') break;
          const now = Date.now();
          const msgs = await this._consume(task);
          let outcome = inspect(msgs, now);
          if (outcome) {
            if (outcome.kind === 'fail') await this._stopBaritone(task);
            handle(outcome, now);
            return;
          }
          const st = await this._getState(2500);
          if (!st.busy) {
            this._progressFromState(task, st);
            if (st.dead) {
              this._fail(task, NAV_REASONS.DEATH, 'Client player died during mine', { details: { command: parsed.command, receipts: task.receipts.slice(-15) } });
              return;
            }
            if (typeof st.health === 'number' && st.health <= this.guard.dangerHealth) {
              await this._stopBaritone(task);
              this._fail(task, NAV_REASONS.DANGER_LOW_HEALTH, `Client health dropped to ${st.health} (<= ${this.guard.dangerHealth}); stopped mine to avoid death`, { details: { health: st.health, position: st.position, command: parsed.command } });
              return;
            }
          }
          // Poll Baritone process state periodically once mining has started.
          // Give Baritone a moment to register its mine process before treating
          // "No process in control" as a real completion signal.
          if (task._sawMining && now - (task._sawMiningAt || now) > 2500 && now - task._lastProcAt > 2500) {
            task._lastProcAt = now;
            const procMsgs = await this._sendAndConsume('#proc', 350, task);
            outcome = inspect(procMsgs, Date.now());
            if (outcome) {
              if (outcome.kind === 'fail') await this._stopBaritone(task);
              handle(outcome, now);
              return;
            }
            const procText = procMsgs.filter((m) => m.isBaritone).map((m) => m.text).join('\n');
            if (/No process in control/i.test(procText) && task._sawMining) {
              this._complete(task, {
                minedRequested: parsed.quantity,
                blocks: parsed.blocks,
                command: parsed.command,
                baritoneResult: { reason: parsed.quantity === 0 ? 'process_finished' : 'process_finished_before_quantity_log', line: 'No process in control' },
                receipts: task.receipts.slice(-25),
                elapsedMs: now - task._startedAtMs,
                baritoneNote: task.progress.baritoneNote,
              });
              return;
            }
          }
          if (Date.now() >= task._deadline) {
            await this._stopBaritone(task);
            this._fail(task, NAV_REASONS.TIMEOUT, `mine timed out after ${timeoutMs}ms`, { code: CODES.TIMEOUT, details: { command: parsed.command, receipts: task.receipts.slice(-20), progress: task.progress }, result: { command: parsed.command, receipts: task.receipts.slice(-20) } });
            return;
          }
        }
      } catch (e) {
        if (task.state === 'running') this._fail(task, e?.details?.reason || NAV_REASONS.INTERNAL_ERROR, e?.message || String(e), { code: e?.code || CODES.INTERNAL_ERROR });
      }
    })();
    return await this._finishReturn(task, waitMs);
  }

  /* -------------------------------- follow ------------------------------- */

  _parseFollowArgs(args = {}) {
    if (args.entityId !== undefined && args.entityId !== null) {
      throw new AgentError(CODES.INVALID_ARGS, 'follow by entityId is available in mineflayer mode; in headlessmc (Baritone) mode use a player name or entity type', { mode: 'headlessmc', backend: 'headlessmc', capability: 'follow' });
    }
    let kind = null;
    let target = null;
    const playerName = args.player || args.username || args.target;
    if (playerName) {
      kind = 'player';
      target = String(playerName);
    } else if (args.type || args.entityType) {
      kind = 'entity';
      target = String(args.type || args.entityType).toLowerCase().replace(/^minecraft:/, '');
    } else {
      throw new AgentError(CODES.INVALID_ARGS, 'follow requires a player name (target/player/username) or an entity type (type) in headlessmc mode');
    }
    const stopDistance = Number.isFinite(Number(args.stopDistance)) ? clampInt(args.stopDistance, 1, 32, 3) : Number.isFinite(Number(args.distance)) ? clampInt(args.distance, 1, 32, 3) : 3;
    return { kind, target, stopDistance, followCommand: `#follow ${kind} ${target}` };
  }

  async follow(args = {}) {
    this._assertLoaded('follow');
    const parsed = this._parseFollowArgs(args);
    const timeoutMs = clampInt(args.timeoutMs, 1000, 1800000, 60000);
    const waitMs = args.waitMs !== undefined ? clampInt(args.waitMs, 0, 1800000, timeoutMs) : Math.min(timeoutMs, 5000);
    const task = this._startTask('follow', { ...args, target: parsed.target, targetKind: parsed.kind, stopDistance: parsed.stopDistance }, {
      timeoutMs,
      goal: { type: 'follow', target: parsed.target, targetKind: parsed.kind, stopDistance: parsed.stopDistance },
      extra: { _parsed: parsed, _startPos: null, _samples: [], _lastSampleAt: 0, _lastPos: null, _lastMoveAt: Date.now(), _acknowledged: false },
    });
    task._runPromise = (async () => {
      try {
        await this._consume(task);
        await this._stopBaritone(task);
        const init = await this._getState(4000);
        if (!init.busy) {
          task._startPos = init.position || null;
          task._lastPos = init.position;
          this._progressFromState(task, init);
        }
        if (init.dead) {
          this._fail(task, NAV_REASONS.DEATH, 'Client player is dead; respawn first');
          return;
        }
        await this._sendAndConsume(`#set followRadius ${parsed.stopDistance}`, 450, task);
        const msgs = await this._sendAndConsume(parsed.followCommand, 900, task);
        const joined = [...msgs, ...task.receipts.slice(-6).map((text) => ({ text, isBaritone: true }))];
        for (const m of joined) {
          if (!m.isBaritone) continue;
          if (/No entit|Unable to find|not found|Unknown player|No player|CommandNotFound|Invalid/i.test(m.text)) {
            await this._stopBaritone(task);
            this._fail(task, NAV_REASONS.TARGET_NOT_FOUND, m.text.replace(/^\[Baritone\]\s*/, ''), { details: { command: parsed.followCommand, target: parsed.target, receipts: task.receipts.slice(-15) } });
            return;
          }
        }
        task._acknowledged = task.receipts.some((r) => /Following these entities|Following these types|Following all/i.test(r));
        task.progress.acknowledged = task._acknowledged;
        if (!task._acknowledged) {
          await sleep(600);
          await this._consume(task);
          task._acknowledged = task.receipts.some((r) => /Following these entities|Following these types|Following all/i.test(r));
          task.progress.acknowledged = task._acknowledged;
        }
        while (task.state === 'running') {
          await sleep(650);
          if (task.state !== 'running') break;
          const now = Date.now();
          const lines = await this._consume(task);
          // target left the game?
          if (parsed.kind === 'player') {
            const left = lines.find((m) => m.chat && new RegExp(`\\b${parsed.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b.*left the game`, 'i').test(m.chat));
            if (left) {
              await this._stopBaritone(task);
              this._fail(task, NAV_REASONS.TARGET_LOST, `Follow target ${parsed.target} left the game`, { details: { target: parsed.target, chat: left.chat, receipts: task.receipts.slice(-15) } });
              return;
            }
          }
          const st = await this._getState(2500);
          if (!st.busy) {
            this._progressFromState(task, st);
            if (st.dead) {
              this._fail(task, NAV_REASONS.DEATH, 'Client player died during follow', { details: { receipts: task.receipts.slice(-15) } });
              return;
            }
            if (typeof st.health === 'number' && st.health <= this.guard.dangerHealth) {
              await this._stopBaritone(task);
              this._fail(task, NAV_REASONS.DANGER_LOW_HEALTH, `Client health dropped to ${st.health} (<= ${this.guard.dangerHealth}); stopped follow to avoid death`, { details: { health: st.health, position: st.position } });
              return;
            }
            if (st.position) {
              if (task._lastPos && Math.hypot(st.position.x - task._lastPos.x, st.position.z - task._lastPos.z) >= 0.3) {
                task._lastPos = st.position;
                task._lastMoveAt = now;
              }
              if (now - task._lastSampleAt >= 1000) {
                task._lastSampleAt = now;
                task._samples.push({ at: new Date().toISOString(), position: st.position });
                if (task._samples.length > 30) task._samples.shift();
                task.progress.samples = task._samples.length;
              }
            }
          }
          if (Date.now() >= task._deadline) {
            await this._stopBaritone(task);
            const endPos = (await this._getState(1500)).position || task.progress.position || null;
            this._complete(task, {
              following: true,
              endedBy: 'timeout',
              target: { kind: parsed.kind, name: parsed.target },
              stopDistance: parsed.stopDistance,
              commands: task.commands.slice(),
              acknowledged: task._acknowledged,
              start: task._startPos,
              end: endPos,
              movedDistance: task._startPos && endPos ? r3(Math.hypot(endPos.x - task._startPos.x, endPos.y - task._startPos.y, endPos.z - task._startPos.z)) : null,
              samples: task._samples.slice(-12),
              receipts: task.receipts.slice(-25),
              elapsedMs: now - task._startedAtMs,
            });
            return;
          }
        }
      } catch (e) {
        if (task.state === 'running') this._fail(task, e?.details?.reason || NAV_REASONS.INTERNAL_ERROR, e?.message || String(e), { code: e?.code || CODES.INTERNAL_ERROR });
      }
    })();
    return await this._finishReturn(task, waitMs);
  }

  /* ---------------------------- stop / status ---------------------------- */

  async stop({ taskId, cancelReason } = {}) {
    let target = this.store.active;
    if (taskId) {
      const t = this.store.find(taskId);
      if (!t) throw new AgentError(CODES.INVALID_ARGS, `Unknown navigation taskId "${taskId}"`, { reason: 'TASK_NOT_FOUND' });
      if (t.state !== 'running') {
        return { ok: true, stopped: false, taskId: t.taskId, state: t.state, sentStop: false, message: `Task ${t.taskId} is already ${t.state}`, recent: this.store.recent(5) };
      }
      target = t;
    }
    const wasRunning = !!target && target.state === 'running';
    const taskIdOut = target?.taskId || null;
    if (wasRunning) {
      this.store.finish(target, 'cancelled', { error: { code: CODES.CANCELLED, reason: NAV_REASONS.CANCELLED, message: cancelReason || 'Navigation cancelled by mc_stop' } });
    }
    const loaded = !!this._baritone().loaded;
    const msgs = loaded ? await this._sendAndConsume('#stop', 500, null) : [];
    const receipts = msgs.filter((m) => m.isBaritone).map((m) => m.text);
    const canceledReceipt = receipts.some((r) => /cancel|stop/i.test(r));
    const state = await this._getState(2000);
    return {
      ok: true,
      stopped: wasRunning || canceledReceipt,
      wasTaskRunning: wasRunning,
      taskId: taskIdOut,
      state: wasRunning ? 'cancelled' : 'idle',
      sentStop: loaded,
      receipts,
      clientState: state.busy ? null : { position: state.position, health: state.health, dead: state.dead },
      baritoneLoaded: loaded,
      recent: this.store.recent(5),
    };
  }

  async status({ taskId, probe = true } = {}) {
    let task;
    if (taskId) {
      task = this.store.find(taskId);
      if (!task) throw new AgentError(CODES.INVALID_ARGS, `Unknown navigation taskId "${taskId}"`, { reason: 'TASK_NOT_FOUND' });
    } else {
      task = this.store.active;
    }
    let st = await this._getState(2500);
    if (task && task.state === 'running' && !st.busy) this._progressFromState(task, st);
    const snap = task ? serializeTask(task) : null;
    if (snap && task.state === 'running') snap.elapsedMs = Date.now() - Date.parse(task.startedAt);
    const procLines = [];
    const etaLines = [];
    if (probe !== false && this._baritone().loaded) {
      const p = await this._sendAndConsume('#proc', 450, null);
      for (const m of p) if (m.isBaritone) procLines.push(m.text);
      const e = await this._sendAndConsume('#eta', 450, null);
      for (const m of e) if (m.isBaritone) etaLines.push(m.text);
      st = await this._getState(2500);
      if (task && task.state === 'running' && !st.busy) this._progressFromState(task, st);
    }
    return {
      ok: true,
      active: !!(this.store.active && this.store.active.state === 'running'),
      task: snap,
      path: {
        mode: 'baritone',
        proc: procLines.slice(-8),
        eta: etaLines.slice(-5),
        processActive: !procLines.some((l) => /No process in control/i.test(l)) && procLines.length > 0,
        note: 'Baritone has no #path status command (#path starts pathing toward the current goal). Process/path status is queried via #proc and #eta and parsed from chat receipts.',
      },
      clientState: st.busy ? { busy: true, error: st.error } : { position: st.position, health: st.health, dead: st.dead, dimension: st.dimension },
      baritone: {
        loaded: !!this._baritone().loaded,
        version: this._baritone().version || null,
        warmupReady: !!this._baritone().warmupReady,
        bridgeLoaded: !!this._baritone().bridgeLoaded,
      },
      recent: this.store.recent(10),
      commands: task?.commands || [],
      config: { ...this.navConfig },
    };
  }

  /* ------------------ Baritone-style extended nav actions ----------------- */

  async navAction(args = {}) {
    this._assertLoaded('navAction');
    const action = String(args.action || '').toLowerCase();
    switch (action) {
      case 'pause': {
        const msgs = await this._sendAndConsume('#pause', 400, null);
        return { ok: true, action: 'pause', paused: true, receipts: msgs.filter((m) => m.isBaritone).map((m) => m.text) };
      }
      case 'resume': {
        const msgs = await this._sendAndConsume('#resume', 400, null);
        return { ok: true, action: 'resume', resumed: true, receipts: msgs.filter((m) => m.isBaritone).map((m) => m.text) };
      }
      case 'explore': {
        const ox = Number.isFinite(Number(args.originX)) ? Math.floor(Number(args.originX)) : null;
        const oz = Number.isFinite(Number(args.originZ)) ? Math.floor(Number(args.originZ)) : null;
        const cmd = ox !== null && oz !== null ? `#explore ${ox} ${oz}` : '#explore';
        return await this._runBaritoneGoalCommand('explore', cmd, { type: 'explore', originX: ox, originZ: oz }, () => false, { timeoutMs: 60000, waitMs: 5000, ...args });
      }
      case 'surface': {
        return await this._runBaritoneGoalCommand('surface', '#surface', { type: 'surface' }, () => false, args, { completeOnIdle: true });
      }
      case 'tunnel': {
        const height = clampInt(args.height, 2, 5, 2);
        const width = clampInt(args.width, 1, 5, 1);
        const depth = clampInt(args.depth, 1, 64, 16);
        return await this._runBaritoneGoalCommand('tunnel', `#tunnel ${height} ${width} ${depth}`, { type: 'tunnel', height, width, depth }, () => false, args, { completeOnIdle: true });
      }
      case 'farm': {
        const radius = args.radius !== undefined ? clampInt(args.radius, 2, 64, 16) : null;
        const cmd = radius ? `#farm ${radius}` : '#farm';
        return await this._runBaritoneGoalCommand('farm', cmd, { type: 'farm', radius }, () => false, { timeoutMs: 90000, ...args }, { completeOnIdle: true });
      }
      case 'flee':
      case 'invert': {
        let fx = Number.isFinite(Number(args.x)) ? Number(args.x) : null;
        let fy = Number.isFinite(Number(args.y)) ? Number(args.y) : null;
        let fz = Number.isFinite(Number(args.z)) ? Number(args.z) : null;
        if ((fx === null || fz === null) && this._hasBridge()) {
          const obs = await this.backend.bridge.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: 24, chatLimit: 0 }).catch(() => null);
          const hostile = (obs?.nearbyEntities?.entities || []).find((e) => isHostileEntityName(e.name));
          if (hostile?.position) {
            fx = hostile.position.x;
            fy = hostile.position.y;
            fz = hostile.position.z;
          }
        }
        if (fx === null || fz === null) {
          const st = await this._getState(2500);
          fx = st.position?.x ?? 0;
          fy = st.position?.y ?? 64;
          fz = st.position?.z ?? 0;
        }
        return await this.goto({ x: fx, y: fy, z: fz, goal: 'invert', distance: args.distance ?? 16, timeoutMs: args.timeoutMs ?? 60000, waitMs: args.waitMs });
      }
      case 'clear_area': {
        if (!args.from || !args.to) throw new AgentError(CODES.INVALID_ARGS, 'clear_area requires from:{x,y,z} and to:{x,y,z}');
        return await this.mine({ from: args.from, to: args.to, timeoutMs: args.timeoutMs, waitMs: args.waitMs });
      }
      default:
        throw new AgentError(CODES.INVALID_ARGS, `Unknown navAction "${args.action}". Supported: explore, surface, tunnel, farm, flee, clear_area, pause, resume`);
    }
  }
}
