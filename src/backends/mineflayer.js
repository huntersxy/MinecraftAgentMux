/**
 * Mineflayer protocol-bot backend.
 *
 * Used for mode `mineflayer` (vanilla / Paper / Youer / etc.) and
 * `adapted:<id>` (server-side compatibility adapters). It never launches a
 * game client or JVM: it is a pure protocol bot talking to the server over TCP.
 */
import { EventEmitter } from 'node:events';
import mineflayer from 'mineflayer';
import Vec3 from 'vec3';
import { AgentError, CODES } from '../core/errors.js';
import { minecraftAngles, movement, slotClick, waitDuration } from '../core/controls.js';
import { flattenChat, truncate, sleep, clampInt, finishWithin } from '../core/util.js';
import { MineflayerNavigator } from './mineflayer-nav.js';
import { searchLoadedBlocks } from './block-search.js';
import { installModdedBlockCompat, installRecipeDecoder } from '../core/mineflayer-compat.js';
import { applyModdedRegistry, fetchModdedRegistry } from '../core/modded-registry.js';
import { clearDynamicModdedMetadata, normalizeItemName, setDynamicModdedMetadata, smeltingRecipesFor } from '../core/smelting-data.js';
import { classifyHostile, isSolidBarrierBlock, sampleBarrierPositions } from '../core/combat-tactics.js';
import { clearDynamicLocalization, describeBlock, describeEntity, describeItem } from '../core/item-localization.js';

const CHAT_LOG_LIMIT = 300;
const MAX_REACH = 4.5;

const CAPABILITIES = Object.freeze({
  connect: true,
  status: true,
  state: true,
  observe: true,
  screen: true,
  screenshot: false,
  chat: true,
  move: true,
  look: true,
  interact: true,
  click: true,
  setText: false,
  pressKey: false,
  wait: true,
  logs: true,
  rawGameCommand: false,
  goto: true,
  mine: true,
  follow: true,
  stop: true,
  path: true,
  navConfig: true,
  navAction: true,
  inventory: true,
  container: true,
  findBlocks: true,
  recipes: true,
  craft: true,
});

const r3 = (n) => (typeof n === 'number' ? Math.round(n * 1000) / 1000 : n);
const rad = (d) => (typeof d === 'number' ? (d * Math.PI) / 180 : d);

function posObj(p) {
  if (!p) return null;
  return { x: r3(p.x), y: r3(p.y), z: r3(p.z) };
}

function itemObj(item, registry = null) {
  if (!item) return null;
  let customName = null;
  try {
    const cn = item.customName;
    if (typeof cn === 'string') customName = cn;
    else if (cn && typeof cn === 'object') customName = cn.value ?? cn.text ?? cn.translate ?? null;
    if (customName !== null && typeof customName !== 'string') customName = String(customName);
  } catch {
    /* best effort: customName is optional */
  }
  const regDef = (item.name === 'unknown' || !item.name) && registry?.items?.[item.type] ? registry.items[item.type] : null;
  const name = regDef?.name || item.name;
  const displayName = regDef?.displayName || item.displayName || name;
  const loc = describeItem(name, { displayName });
  return {
    slot: item.slot,
    name,
    displayName,
    ...(loc.zhName ? { zhName: loc.zhName } : {}),
    ...(loc.description ? { description: loc.description } : {}),
    ...(customName ? { customName } : {}),
    count: item.count,
    ...(item.maxDurability !== undefined ? { durabilityUsed: item.durabilityUsed ?? 0, maxDurability: item.maxDurability } : {}),
  };
}



export class MineflayerBackend extends EventEmitter {
  constructor({ config, logger, mode = 'mineflayer', adapter = null, decision = null }) {
    super();
    this.name = 'mineflayer';
    this.config = config;
    this.logger = logger;
    this.mode = mode;
    this.adapter = adapter; // resolved adapter definition or null
    this.decision = decision;
    this.bot = null;
    this.connected = false;
    this.inWorld = false;
    this.connecting = false;
    this.chatLog = [];
    this.host = null;
    this.port = null;
    this.username = null;
    this.version = null;
    this.connectedAt = null;
    this.lastError = null;
    this.lastKick = null;
    this.spawnCount = 0;
    this.recipeBypass = null;
    this.moddedRegistry = null;
    this.nav = null;
  }

  capabilities() {
    return { ...CAPABILITIES };
  }

  describe() {
    return {
      backend: 'mineflayer',
      mode: this.mode,
      adapter: this.adapter?.id || null,
      connected: this.connected,
      inWorld: this.inWorld,
      host: this.host,
      port: this.port,
      username: this.username,
      version: this.version,
      protocolVersion: this.bot?.protocolVersion ?? null,
      connectedAt: this.connectedAt,
      spawnCount: this.spawnCount,
      lastError: this.lastError,
      lastKick: this.lastKick,
      syncedRecipeCount: this.syncedRecipeCount ?? null,
      recipeBypass: this.recipeBypass
        ? { enabled: this.recipeBypass.enabled, skippedPackets: this.recipeBypass.skippedPackets }
        : null,
      moddedRegistry: this.moddedRegistry?.summary || null,
      navigation: {
        engine: 'mineflayer-pathfinder',
        activeTaskId: this.nav?.store?.active?.taskId || null,
        canDig: this.nav?.movements?.canDig ?? null,
      },
    };
  }

  async connect({ host, port = 25565, username = 'AgentBot', version = null, auth = 'offline', timeoutMs = 45000, spawnWaitMs = 30000 } = {}) {
    if (this.connecting) throw new AgentError(CODES.ALREADY_CONNECTED, 'A connection attempt is already in progress');
    await this.disconnect().catch(() => {});
    this.connecting = true;
    this._ended = false;
    this.syncedRecipeCount = null;
    this.host = host;
    this.port = port;
    this.username = username;
    this.chatLog = [];
    this.lastError = null;
    this.lastKick = null;
    this.spawnCount = 0;
    this.moddedRegistry = null;

    // Pre-fetch modded registry snapshot BEFORE createBot() so bot.registry can be patched
    // before prismarine-block / prismarine-item / prismarine-recipe initialize on inject_allowed.
    let fetchedModReg = null;
    const shouldFetchModReg =
      this.mode.startsWith('adapted:') ||
      Boolean(this.adapter) ||
      Boolean(this.config?.moddedRegistry?.url) ||
      Boolean(this.config?.moddedRegistry?.snapshotFile);
    if (shouldFetchModReg) {
      try {
        fetchedModReg = await fetchModdedRegistry({
          host,
          serverPort: port,
          registryPort: this.config?.moddedRegistry?.port ?? null,
          registryUrl: this.config?.moddedRegistry?.url ?? null,
          snapshotFile: this.config?.moddedRegistry?.snapshotFile ?? null,
          cacheDir: this.config?.cacheDir || null,
          logger: this.logger,
        });
      } catch (e) {
        this.logger?.warn?.('modded registry fetch failed (continuing without it)', e.message);
      }
    }

    const t0 = Date.now();
    try {
      const result = await new Promise((resolve, reject) => {
        let settled = false;
        let stage = 'creating';
        let loginSeen = false;
        const events = [];
        let spawnTimer = null;
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (spawnTimer) clearTimeout(spawnTimer);
          if (err) reject(err);
          else resolve(value);
        };
        const timer = setTimeout(() => {
          finish(new AgentError(CODES.CONNECT_FAILED, `Timed out after ${timeoutMs}ms waiting for spawn (stage=${stage})`, { stage, host, port, events }));
        }, timeoutMs);

        let bot;
        try {
          bot = mineflayer.createBot({
            host,
            port,
            username,
            auth,
            hideErrors: true,
            logErrors: false,
            checkTimeoutInterval: 30000,
            ...(version ? { version } : {}),
          });
        } catch (e) {
          finish(new AgentError(CODES.CONNECT_FAILED, `Failed to create Mineflayer bot: ${e.message}`, { stage, host, port, cause: e.code || e.name }));
          return;
        }
        this.bot = bot;

        // Inject modded registry synchronously right after createBot() (before inject_allowed
        // runs prismarine-block / prismarine-item / prismarine-recipe initialization!).
        if (fetchedModReg?.snapshot) {
          const injectNow = () => {
            if (!bot.registry || bot._moddedRegistry) return;
            try {
              const handle = applyModdedRegistry(bot, fetchedModReg.snapshot, {
                source: fetchedModReg.source,
                url: fetchedModReg.url,
                fromCache: fetchedModReg.fromCache,
              });
              if (handle) {
                this.moddedRegistry = handle;
                setDynamicModdedMetadata({
                  foods: handle.foods,
                  armor: handle.armor,
                  tools: handle.tools,
                  hostiles: handle.hostiles,
                  smeltingByOutput: handle.smeltingByOutput,
                  logs: handle.logs,
                  planks: handle.planks,
                  tags: handle.tags,
                });
                events.push(`modded registry injected (${handle.summary.counts.blocks} blocks, ${handle.summary.counts.items} items, ${handle.summary.counts.craftingRecipes} recipes)`);
              }
            } catch (e) {
              events.push(`modded registry inject failed: ${e.message}`);
              this.logger?.warn?.('modded registry inject failed', e.message);
            }
          };
          if (bot.registry) injectNow();
          else bot.prependOnceListener('inject_allowed', injectNow);
        }

        // adapter hooks must run synchronously right after createBot()
        if (this.adapter?.install) {
          try {
            this.adapter.install(bot, { phase: 'connect', config: this.config });
            events.push(`adapter ${this.adapter.id} hooks installed`);
          } catch (e) {
            events.push(`adapter ${this.adapter.id} install failed: ${e.message}`);
            this.logger.warn('adapter install failed', e.message);
          }
        }

        if (!bot._mcAgentRecipeBypass) installRecipeDecoder(bot._client);
        bot._client.on('declare_recipes', (packet) => {
          this.syncedRecipeCount = packet.recipes?.length ?? null;
        });
        bot.on('connect', () => {
          stage = 'connected';
          events.push('connect');
        });
        bot.once('login', () => {
          if (settled) return;
          loginSeen = true;
          stage = 'login';
          events.push('login');
          spawnTimer = setTimeout(() => {
            finish(
              new AgentError(CODES.CONNECT_FAILED, `Logged in to ${host}:${port} but never received a spawn within ${spawnWaitMs}ms`, {
                stage: 'login',
                host,
                port,
                username,
                version: bot.version,
                events,
              }),
            );
          }, spawnWaitMs);
        });
        bot.once('spawn', () => {
          stage = 'spawn';
          events.push('spawn');
          finish(null, { events, stage });
        });
        bot.on('kicked', (reason, loggedIn) => {
          const text = flattenChat(reason) || '(empty kick reason)';
          this.lastKick = { at: new Date().toISOString(), reason: text, loggedIn: !!loggedIn };
          stage = loggedIn ? 'play' : 'configuration';
          events.push(`kicked(${stage}): ${truncate(text, 300)}`);
          finish(
            new AgentError(CODES.CONNECT_FAILED, `Kicked by server during ${stage}: ${truncate(text, 500)}`, {
              stage,
              host,
              port,
              username,
              reason: text,
              loggedIn: !!loggedIn,
              events,
            }),
          );
        });
        bot.on('error', (err) => {
          if (settled) return;
          this.lastError = err?.message || String(err);
          events.push(`error: ${truncate(this.lastError, 200)}`);
          if (loginSeen) return; // post-login errors are usually non-fatal; spawn timer/end decide
          finish(
            new AgentError(CODES.CONNECT_FAILED, `Connection error during ${stage}: ${this.lastError}`, {
              stage,
              host,
              port,
              username,
              cause: err?.code,
              events,
            }),
          );
        });
        bot.on('end', (reason) => {
          events.push(`end: ${truncate(String(reason || ''), 200)}`);
          if (!settled) {
            finish(
              new AgentError(CODES.CONNECT_FAILED, `Connection ended during ${stage}${reason ? `: ${reason}` : ''}`, {
                stage,
                host,
                port,
                username,
                events,
              }),
            );
          }
        });
      });

      this.connected = true;
      this.inWorld = true;
      this.version = this.bot.version;
      this.connectedAt = new Date().toISOString();
      this.lastError = null;
      this.recipeBypass = this.bot._mcAgentRecipeBypass || null;
      this._attachPersistentListeners();
      installModdedBlockCompat(this.bot);
      // Give the client a moment to receive the spawn chunks so that an immediate
      // mc_observe sees real blocks instead of an empty world.
      try {
        if (typeof this.bot.waitForChunksToLoad === 'function') {
          await finishWithin(this.bot.waitForChunksToLoad(), 8000);
        }
      } catch {
        /* best effort */
      }
      await sleep(150);
      if (!this.connected || !this.inWorld) throw new AgentError(CODES.CONNECT_FAILED, 'Disconnected while loading spawn chunks');
      try {
        this.nav = new MineflayerNavigator({ bot: this.bot, logger: this.logger, config: this.config });
      } catch (e) {
        this.logger.warn('navigation initialisation failed', e.message);
        this.nav = null;
      }
      this.logger.info(`mineflayer bot connected to ${host}:${port} as ${username} (${this.bot.version})`, { events: result.events, ms: Date.now() - t0 });
      return {
        backend: 'mineflayer',
        mode: this.mode,
        adapter: this.adapter?.id || null,
        host,
        port,
        username,
        version: this.bot.version,
        protocolVersion: this.bot.protocolVersion,
        moddedRegistry: this.moddedRegistry?.summary || null,
        spawnEvents: result.events,
        connectDurationMs: Date.now() - t0,
      };
    } catch (e) {
      this.lastError = e?.message || String(e);
      // Keep plugin 'end' handlers installed so the physics and keepalive
      // timers are released even when login fails in the middle of spawn.
      try {
        if (this.bot && !this.bot._client?.ended) this.bot.quit('connect failed');
        this.bot?._client?.socket?.destroy?.();
      } catch {}
      if (this.moddedRegistry) {
        clearDynamicModdedMetadata();
        clearDynamicLocalization();
      }
      this.moddedRegistry = null;
      this.bot = null;
      this.connected = false;
      this.inWorld = false;
      throw e;
    } finally {
      this.connecting = false;
    }
  }

  _attachPersistentListeners() {
    const bot = this.bot;
    if (!bot) return;
    bot.on('error', (err) => {
      const msg = err?.message || String(err);
      this.lastError = msg;
      // Suppress noisy non-fatal ProtoDef PartialReadError spam on modded servers (e.g. unlock_recipes / custom NBT)
      if (/PartialReadError|unlock_recipes|declare_recipes/i.test(msg)) {
        this.logger.debug('mineflayer non-fatal packet parse warning', truncate(msg, 200));
        return;
      }
      this.logger.warn('mineflayer bot error', msg);
    });
    bot.on('kicked', (reason, loggedIn) => {
      const text = flattenChat(reason) || '(empty kick reason)';
      this.lastKick = { at: new Date().toISOString(), reason: text, loggedIn: !!loggedIn };
      this.inWorld = false;
      this.logger.warn('mineflayer bot kicked', this.lastKick);
    });
    bot.on('end', (reason) => {
      this._ended = true;
      this.connected = false;
      this.inWorld = false;
      this.logger.info('mineflayer bot connection ended', String(reason || ''));
      this.emit('disconnected', { reason: String(reason || '') });
    });
    bot.on('spawn', () => {
      this.spawnCount++;
      this.inWorld = true;
      this.emit('gameEvent', { type: 'respawn', data: { spawnCount: this.spawnCount } });
    });
    bot.on('death', () => {
      this.logger.info('mineflayer bot died');
      this.emit('gameEvent', { type: 'death', data: { position: posObj(bot.entity?.position) } });
    });
    let prevHealth = typeof bot.health === 'number' ? bot.health : null;
    let lastAttackEventAt = 0;
    bot.on('health', () => {
      const hp = bot.health;
      if (typeof hp === 'number' && typeof prevHealth === 'number' && hp < prevHealth && hp > 0) {
        const damage = Math.round((prevHealth - hp) * 10) / 10;
        const now = Date.now();
        if (now - lastAttackEventAt >= 800) {
          lastAttackEventAt = now;
          const selfPos = bot.entity?.position;
          let attacker = null;
          if (selfPos) {
            const nearby = Object.values(bot.entities || {})
              .filter((e) => e && e !== bot.entity && e.position)
              .map((e) => ({ e, profile: classifyHostile(e.name), d: e.position.distanceTo(selfPos) }))
              .filter((x) => x.profile.hostile && x.d <= 16)
              .sort((a, b) => a.d - b.d);
            for (const cand of nearby) {
              const probes = sampleBarrierPositions(selfPos, cand.e.position);
              const blocked = probes.some((p) => isSolidBarrierBlock(bot.blockAt(new Vec3(p.x, p.y, p.z))));
              if (!blocked) {
                attacker = {
                  id: cand.e.id,
                  name: cand.e.name,
                  archetype: cand.profile.archetype,
                  distance: Math.round(cand.d * 10) / 10,
                  position: posObj(cand.e.position),
                };
                break;
              }
            }
          }
          this.emit('gameEvent', {
            type: 'under_attack',
            data: { damage, health: hp, food: bot.food, attacker, position: posObj(selfPos) },
          });
        }
      }
      if (typeof hp === 'number') prevHealth = hp;
      if (typeof hp === 'number' && hp > 0 && hp <= 6) {
        this.emit('gameEvent', { type: 'health_low', data: { health: hp, food: bot.food } });
      }
    });
    bot.on('messagestr', (message, position, jsonMsg, sender) => {
      try {
        const entry = {
          at: new Date().toISOString(),
          text: typeof message === 'string' ? message : flattenChat(jsonMsg),
          position: position || null,
          sender: sender ? String(sender) : null,
        };
        this._pushChat(entry);
        this.emit('gameEvent', { type: 'chat', data: entry });
      } catch {
        /* ignore */
      }
    });
  }

  _pushChat(entry) {
    this.chatLog.push(entry);
    if (this.chatLog.length > CHAT_LOG_LIMIT) this.chatLog.splice(0, this.chatLog.length - CHAT_LOG_LIMIT);
  }

  _requireBot() {
    if (!this.bot || !this.connected) {
      throw new AgentError(CODES.NOT_CONNECTED, 'No active Mineflayer connection. Call mc_connect first.', { mode: this.mode, backend: 'mineflayer' });
    }
    return this.bot;
  }

  _requireInWorld() {
    const bot = this._requireBot();
    if (!this.inWorld || !bot.entity) {
      throw new AgentError(CODES.NOT_IN_WORLD, 'Mineflayer bot is connected but not spawned in a world yet.', { mode: this.mode, backend: 'mineflayer' });
    }
    return bot;
  }

  async _waitTicks(ticks) {
    const bot = this._requireBot();
    if (typeof bot.waitForTicks === 'function') return bot.waitForTicks(ticks);
    await sleep(ticks * 50);
  }

  state() {
    const d = this.describe();
    if (!this.bot || !this.connected) {
      return { ...d, inWorld: false, capabilities: this.capabilities() };
    }
    const bot = this.bot;
    const ent = bot.entity;
    const pos = ent?.position;
    let timeOfDay = bot.time?.timeOfDay ?? null;
    return {
      ...d,
      inWorld: !!this.inWorld && !!ent,
      dead: bot.health === 0,
      dimension: bot.game?.dimension ?? null,
      gameMode: bot.game?.gameMode ?? null,
      playerName: bot.username ?? this.username,
      username: bot.username ?? this.username,
      uuid: bot.player?.uuid || null,
      position: posObj(pos),
      blockPosition: pos ? { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) } : null,
      ...minecraftAngles(ent?.yaw, ent?.pitch),
      velocity: ent?.velocity ? posObj(ent.velocity) : null,
      onGround: ent?.onGround ?? null,
      health: bot.health ?? null,
      food: bot.food ?? null,
      foodSaturation: bot.foodSaturation ?? null,
      oxygen: bot.oxygenLevel ?? null,
      experience: bot.experience
        ? { level: bot.experience.level ?? null, points: bot.experience.points ?? null, progress: bot.experience.progress ?? null }
        : null,
      game: {
        gameMode: bot.game?.gameMode ?? null,
        dimension: bot.game?.dimension ?? null,
        difficulty: bot.game?.difficulty ?? null,
        hardcore: bot.game?.hardcore ?? null,
        serverBrand: bot.game?.serverBrand ?? null,
        levelType: bot.game?.levelType ?? null,
      },
      time: {
        age: bot.time?.age ?? null,
        timeOfDay,
        day: bot.time?.day ?? null,
        isDay: typeof timeOfDay === 'number' ? timeOfDay < 13000 : null,
      },
      weather: { isRaining: typeof bot.isRaining === 'boolean' ? bot.isRaining : null, thunderState: bot.thunderState ?? null },
      heldItem: itemObj(bot.heldItem),
      quickBarSlot: bot.quickBarSlot ?? null,
      entityCount: Object.keys(bot.entities || {}).length,
      playerCount: Object.keys(bot.players || {}).length,
      players: Object.keys(bot.players || {})
        .slice(0, 20)
        .map((name) => ({ name, ping: bot.players[name]?.ping ?? null })),
      capabilities: this.capabilities(),
    };
  }

  async observe(args = {}) {
    const bot = this._requireInWorld();
    const radius = clampInt(args.radius, 2, 16, 8);
    const entityRadius = clampInt(args.entityRadius, 1, 64, 16);
    const includeBlocks = args.includeBlocks !== false;
    const includeEntities = args.includeEntities !== false;
    const includeInventory = args.includeInventory !== false;
    const chatLimit = clampInt(args.chatLimit, 0, 50, 5);
    const out = { backend: 'mineflayer', mode: this.mode, adapter: this.adapter?.id || null, observedAt: new Date().toISOString(), state: this.state() };

    if (includeBlocks) {
      out.nearbyBlocks = this._scanNearbyBlocks(radius);
      if (out.nearbyBlocks.nonAir === 0) {
        // Chunks may still be arriving right after spawn/login; wait briefly and rescan once.
        try {
          await finishWithin(bot.waitForChunksToLoad(), 2500);
        } catch {
          /* ignore */
        }
        await sleep(150);
        out.nearbyBlocks = this._scanNearbyBlocks(radius);
      }
    }
    if (includeEntities) out.nearbyEntities = this._listEntities(entityRadius, 30);
    if (includeInventory) out.inventory = this._inventorySnapshot();
    if (chatLimit > 0) out.chat = this.chatLog.slice(-chatLimit);

    // Surface immediate survival warnings so AI reacts on turn 1 (night/low HP/nearby hostiles)
    const warnings = [];
    const st = out.state;
    const gm = String(st?.game?.gameMode || '').toLowerCase();
    if (gm !== 'creative' && gm !== 'spectator') {
      if (typeof st?.health === 'number' && st.health <= 8) {
        warnings.push({ code: 'LOW_HEALTH', message: `Health is critically low (${st.health}/20)` });
      }
      if (typeof st?.food === 'number' && st.food <= 8) {
        warnings.push({ code: 'LOW_FOOD', message: `Hunger is low (${st.food}/20)` });
      }
      if (st?.time?.isDay === false) {
        warnings.push({ code: 'NIGHT_TIME', message: 'It is currently night — hostile mobs spawn outdoors' });
      }
      const hostiles = (out.nearbyEntities?.entities || []).filter((e) => classifyHostile(e.name).hostile && !classifyHostile(e.name).passiveUntilProvoked && (e.distance ?? 99) <= 14);
      if (hostiles.length) {
        const nearest = hostiles[0];
        warnings.push({
          code: 'HOSTILES_NEARBY',
          count: hostiles.length,
          nearest: { name: nearest.name, zhName: nearest.zhName || null, distance: nearest.distance },
          message: `${hostiles.length} hostile(s) nearby; closest: ${nearest.zhName || nearest.name} (${nearest.distance}m)`,
        });
      }
    }
    if (warnings.length) out.warnings = warnings;
    return out;
  }

  _scanNearbyBlocks(radius) {
    const bot = this._requireInWorld();
    const base = bot.entity.position.floored();
    const counts = {};
    const nearest = {};
    const nearestSq = new Map();
    let scanned = 0;
    let nonAir = 0;
    const r2 = radius * radius;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dy = -radius; dy <= radius; dy++) {
        const xy2 = dx * dx + dy * dy;
        if (xy2 > r2) continue;
        const limit = Math.floor(Math.sqrt(r2 - xy2));
        for (let dz = -limit; dz <= limit; dz++) {
          const d2 = xy2 + dz * dz;
          scanned++;
          const block = bot.blockAt(new Vec3(base.x + dx, base.y + dy, base.z + dz), false);
          if (!block) continue;
          const name = block.name;
          if (!name || name === 'air' || name === 'cave_air' || name === 'void_air') continue;
          nonAir++;
          counts[name] = (counts[name] || 0) + 1;
          if (d2 < (nearestSq.get(name) ?? Infinity)) {
            nearestSq.set(name, d2);
            nearest[name] = { x: base.x + dx, y: base.y + dy, z: base.z + dz, distance: Math.round(Math.sqrt(d2) * 100) / 100 };
          }
        }
      }
    }
    const sortedCounts = Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 40));
    const labels = {};
    for (const bName of Object.keys(sortedCounts)) {
      const loc = describeBlock(bName);
      if (loc.zhName) labels[bName] = loc.zhName;
    }
    return {
      radius,
      origin: { x: base.x, y: base.y, z: base.z },
      scanned,
      nonAir,
      counts: sortedCounts,
      labels,
      nearest,
      truncated: Object.keys(counts).length > 40,
    };
  }

  _listEntities(radius, limit = 50) {
    const bot = this._requireInWorld();
    const self = bot.entity;
    const list = [];
    for (const e of Object.values(bot.entities || {})) {
      if (!e || e === self || !e.position) continue;
      const dist = e.position.distanceTo(self.position);
      if (dist > radius) continue;
      const eName = e.name ?? e.displayName ?? null;
      const loc = e.player ? {} : describeEntity(eName, { displayName: e.displayName });
      list.push({
        id: e.id,
        type: e.type ?? e.kind ?? null,
        name: eName,
        displayName: e.displayName ?? null,
        ...(loc.zhName ? { zhName: loc.zhName } : {}),
        ...(loc.description ? { description: loc.description } : {}),
        username: e.username ?? null,
        position: posObj(e.position),
        distance: Math.round(dist * 100) / 100,
        ...(e.health !== undefined ? { health: e.health } : {}),
        ...(e.player ? { player: true } : {}),
      });
    }
    list.sort((a, b) => a.distance - b.distance);
    return { radius, total: list.length, entities: list.slice(0, limit), truncated: list.length > limit };
  }

  _inventorySnapshot() {
    const bot = this._requireBot();
    const rawSlots = bot.inventory?.slots || [];
    const items = (bot.inventory?.items?.() || []).map((it) => itemObj(it, bot.registry));
    const counts = {};
    for (const it of items) counts[it.name] = (counts[it.name] || 0) + it.count;
    let emptySlots = 0;
    for (let s = 9; s <= 44; s++) {
      if (!rawSlots[s]) emptySlots++;
    }
    const armor = [];
    for (const s of [5, 6, 7, 8]) {
      if (rawSlots[s]) armor.push(itemObj(rawSlots[s]));
    }
    return {
      selectedSlot: bot.quickBarSlot ?? null,
      mainHand: itemObj(bot.heldItem),
      offHand: itemObj(rawSlots[45] || null),
      armor,
      items,
      counts,
      itemCount: items.reduce((n, it) => n + it.count, 0),
      emptySlots,
    };
  }

  async inventory() {
    this._requireBot();
    return { ok: true, backend: 'mineflayer', ...this._inventorySnapshot() };
  }

  async container() {
    const bot = this._requireBot();
    const win = bot.currentWindow || null;
    if (!win) {
      const invSlots = (bot.inventory?.slots || []).map((item, index) => ({
        index,
        isPlayerSlot: true,
        ...(item ? { item: itemObj(item, bot.registry) } : { empty: true }),
      }));
      return {
        ok: true,
        backend: 'mineflayer',
        open: false,
        isPlayerInventory: true,
        screen: null,
        menuType: 'minecraft:player_inventory',
        windowId: 0,
        title: null,
        containerSlotCount: 0,
        totalSlots: invSlots.length,
        slots: invSlots,
        carried: itemObj(bot.inventory?.selectedItem || null),
        selectedSlot: bot.quickBarSlot ?? null,
      };
    }
    const invStart = typeof win.inventoryStart === 'number' ? win.inventoryStart : Math.max(0, (win.slots?.length || 0) - 36);
    const slots = (win.slots || []).map((item, index) => ({
      index,
      isPlayerSlot: index >= invStart,
      ...(item ? { item: itemObj(item, bot.registry) } : { empty: true }),
    }));
    const rawType = String(win.type || 'container');
    const screenType = rawType.includes(':') ? rawType : `minecraft:${rawType}`;
    return {
      ok: true,
      backend: 'mineflayer',
      open: true,
      isPlayerInventory: false,
      screen: screenType,
      menuType: screenType,
      windowId: win.id ?? null,
      title: win.title ? flattenChat(win.title) : null,
      containerSlotCount: invStart,
      totalSlots: slots.length,
      slots,
      carried: itemObj(win.selectedItem || null, bot.registry),
      selectedSlot: bot.quickBarSlot ?? null,
    };
  }

  async closeContainer() {
    const bot = this._requireBot();
    if (bot.currentWindow) {
      try {
        bot.closeWindow(bot.currentWindow);
      } catch {
        /* ignore */
      }
      await this._waitTicks(2).catch(() => {});
    }
    return { ok: true, backend: 'mineflayer', closed: true };
  }

  async screen() {
    const c = await this.container();
    if (!c.open) {
      return { backend: 'mineflayer', screen: null, open: false, containerSlotCount: 0, slots: c.slots, selectedSlot: c.selectedSlot, note: 'No container/window open. Mineflayer bots have no rendered GUI; use mc_observe/mc_state for world data.' };
    }
    return {
      backend: 'mineflayer',
      screen: c.screen,
      open: true,
      menuType: c.menuType,
      windowId: c.windowId,
      title: c.title,
      containerSlotCount: c.containerSlotCount,
      totalSlots: c.totalSlots,
      slots: c.slots,
      carried: c.carried,
      selectedSlot: c.selectedSlot,
    };
  }

  async findBlocks({ blocks, block, radius = 24, maxCount = 32 } = {}) {
    const bot = this._requireInWorld();
    const raw = blocks !== undefined ? blocks : block;
    const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[,\s]+/);
    const names = [...new Set(arr.map(normalizeItemName).filter(Boolean))];
    if (!names.length) throw new AgentError(CODES.INVALID_ARGS, 'blocks (array or name) is required');
    const reg = bot.registry?.blocksByName || {};
    const ids = names.map((n) => reg[n]?.id).filter((id) => id !== undefined);
    const radLim = clampInt(radius, 1, 64, 24);
    const lim = clampInt(maxCount, 1, 256, 32);
    const origin = bot.entity.position.floored();
    if (!ids.length) {
      return { ok: true, backend: 'mineflayer', origin: { x: origin.x, y: origin.y, z: origin.z }, radius: radLim, total: 0, truncated: false, blocks: [] };
    }
    const { positions, total } = searchLoadedBlocks(bot, ids, radLim, lim, { exactTotal: true });
    const found = positions.map((pos) => ({
      x: pos.x, y: pos.y, z: pos.z, name: bot.blockAt(pos, false)?.name || 'unknown',
      distance: Math.round(pos.distanceTo(origin) * 100) / 100,
    }));
    return {
      ok: true,
      backend: 'mineflayer',
      origin: { x: origin.x, y: origin.y, z: origin.z },
      radius: radLim,
      total,
      truncated: total > lim,
      blocks: found,
    };
  }

  async blocksAt({ positions, x, y, z } = {}) {
    const bot = this._requireInWorld();
    const list = Array.isArray(positions) && positions.length ? positions : Number.isFinite(Number(x)) && Number.isFinite(Number(y)) && Number.isFinite(Number(z)) ? [{ x, y, z }] : [];
    if (!list.length) throw new AgentError(CODES.INVALID_ARGS, 'positions[] or x,y,z required');
    const blocks = list.map((p) => {
      const bx = Math.floor(Number(p.x));
      const by = Math.floor(Number(p.y));
      const bz = Math.floor(Number(p.z));
      const b = bot.blockAt(new Vec3(bx, by, bz));
      const name = b?.name || 'air';
      const isAir = !b || name === 'air' || name === 'cave_air' || name === 'void_air';
      return { x: bx, y: by, z: bz, name, isAir, solid: !isAir && b?.boundingBox === 'block' };
    });
    return { ok: true, backend: 'mineflayer', blocks };
  }

  async equip({ item, slot, destination = 'hand' } = {}) {
    const bot = this._requireInWorld();
    const destMap = { hand: 'hand', offhand: 'off-hand', 'off-hand': 'off-hand', head: 'head', helmet: 'head', torso: 'torso', chest: 'torso', chestplate: 'torso', legs: 'legs', leggings: 'legs', feet: 'feet', boots: 'feet' };
    const dest = destMap[String(destination || 'hand').toLowerCase()];
    if (!dest) throw new AgentError(CODES.INVALID_ARGS, `Unknown equip destination "${destination}"`);
    let targetItem = null;
    if (slot !== undefined && slot !== null) {
      targetItem = bot.inventory?.slots?.[Number(slot)] || null;
    } else if (item) {
      const wanted = normalizeItemName(item);
      targetItem = (bot.inventory?.items?.() || []).find((it) => normalizeItemName(it.name) === wanted) || null;
    }
    if (!targetItem) throw new AgentError(CODES.ACTION_FAILED, `Item "${item ?? slot}" not found in inventory`);
    await bot.equip(targetItem, dest);
    await this._waitTicks(1).catch(() => {});
    return { ok: true, backend: 'mineflayer', equipped: true, item: targetItem.name, destination, inventory: this._inventorySnapshot(), state: this.state() };
  }

  async recipes({ item } = {}) {
    const bot = this._requireBot();
    const wanted = normalizeItemName(item);
    if (!wanted) throw new AgentError(CODES.INVALID_ARGS, 'item is required');
    const reg = bot.registry;
    const itemDef = reg?.itemsByName?.[wanted];
    const crafting = [];
    // 1) Include full multi-choice modded/tag recipes first (preserves all modded planks/logs!)
    const moddedRecs = bot._moddedRegistry?.recipesByResult?.[wanted];
    if (Array.isArray(moddedRecs) && moddedRecs.length) {
      for (const mr of moddedRecs) {
        crafting.push({
          ...mr,
          ingredients: (mr.ingredients || []).map((ing) => ({ choices: [...(ing.choices || [])], count: ing.count })),
        });
      }
    }
    // 2) Include Mineflayer registry recipes, merging single-slot tag variants (e.g. 20 plank variants -> 1 multi-choice recipe)
    if (itemDef && reg?.recipes?.[itemDef.id]) {
      const rawRecipes = reg.recipes[itemDef.id] || [];
      const singleList = [];
      for (let idx = 0; idx < rawRecipes.length; idx++) {
        const r = rawRecipes[idx];
        const resultCount = r.result?.count ?? 1;
        let requiresTable = false;
        const grouped = new Map();
        const addIng = (rawIng) => {
          if (rawIng === null || rawIng === undefined) return;
          const id = typeof rawIng === 'object' ? rawIng.id : rawIng;
          if (id === null || id === undefined || id < 0) return;
          const def = reg.items?.[id];
          if (!def) return;
          const name = normalizeItemName(def.name);
          grouped.set(name, (grouped.get(name) || 0) + 1);
        };
        if (Array.isArray(r.inShape)) {
          const h = r.inShape.length;
          const w = Math.max(0, ...r.inShape.map((row) => (Array.isArray(row) ? row.length : 0)));
          requiresTable = h > 2 || w > 2;
          for (const row of r.inShape) {
            if (!Array.isArray(row)) continue;
            for (const cell of row) addIng(cell);
          }
        } else if (Array.isArray(r.ingredients)) {
          requiresTable = r.ingredients.length > 4;
          for (const ing of r.ingredients) addIng(ing);
        }
        const ingredients = [...grouped.entries()].map(([name, count]) => ({ choices: [name], count }));
        if (ingredients.length) {
          singleList.push({ id: `mineflayer:${wanted}:${idx}`, result: wanted, resultCount, requiresTable, ingredients });
        }
      }
      // Group variants that share resultCount, requiresTable, and same count signature where only a plank/log/wood item varies
      const mergedPlankBuckets = new Map();
      const nonPlank = [];
      for (const rec of singleList) {
        const plankIdx = rec.ingredients.findIndex((i) => i.choices.length === 1 && /_planks$/.test(i.choices[0]));
        if (plankIdx >= 0) {
          const otherSig = rec.ingredients
            .filter((_, i) => i !== plankIdx)
            .map((i) => `${i.choices.join('|')}*${i.count}`)
            .sort()
            .join('+');
          const key = `${rec.resultCount}:${rec.requiresTable}:${rec.ingredients[plankIdx].count}:${otherSig}`;
          if (!mergedPlankBuckets.has(key)) {
            mergedPlankBuckets.set(key, {
              id: `merged:${wanted}:planks:${mergedPlankBuckets.size}`,
              result: wanted,
              resultCount: rec.resultCount,
              requiresTable: rec.requiresTable,
              ingredients: rec.ingredients.map((i) => ({ choices: [...i.choices], count: i.count })),
              _plankIdx: plankIdx,
            });
          } else {
            const b = mergedPlankBuckets.get(key);
            const pName = rec.ingredients[plankIdx].choices[0];
            if (!b.ingredients[b._plankIdx].choices.includes(pName)) {
              b.ingredients[b._plankIdx].choices.push(pName);
            }
          }
        } else {
          nonPlank.push(rec);
        }
      }
      for (const b of mergedPlankBuckets.values()) {
        const { _plankIdx, ...clean } = b;
        crafting.push(clean);
      }
      for (const rec of nonPlank) crafting.push(rec);
    }
    return {
      ok: true,
      backend: 'mineflayer',
      item: wanted,
      crafting,
      smelting: smeltingRecipesFor(wanted),
    };
  }

  async craftAtMenu({ item, count = 1, tablePos = null, recipeId = null } = {}) {
    const bot = this._requireInWorld();
    const wanted = normalizeItemName(item);
    const times = clampInt(count, 1, 64, 1);
    const itemDef = bot.registry?.itemsByName?.[wanted];
    if (!itemDef) throw new AgentError(CODES.INVALID_ARGS, `Unknown item "${wanted}"`);
    let tableBlock = null;
    if (tablePos && Number.isFinite(Number(tablePos.x))) {
      tableBlock = bot.blockAt(new Vec3(Math.floor(tablePos.x), Math.floor(tablePos.y), Math.floor(tablePos.z)));
    }
    if (bot.currentWindow) throw new AgentError(CODES.ACTION_FAILED, 'Close the current menu before crafting');
    // A preceding chest window has a different state ID. Refresh window 0
    // before putting ingredients in the 2x2 grid and after collecting output.
    const sync = async () => {
      if (bot._syncWindow && !await finishWithin(bot._syncWindow(bot.inventory), 5000)) {
        throw new AgentError(CODES.TIMEOUT, 'Inventory sync timed out during crafting');
      }
    };
    await sync();
    if (bot.inventory.selectedItem) throw new AgentError(CODES.ACTION_FAILED, 'Empty the inventory cursor before crafting');
    const beforeCount = this._inventorySnapshot().counts[wanted] || 0;
    const prefix = `mineflayer:${wanted}:`;
    const isExactRecipeId = typeof recipeId === 'string' && recipeId.startsWith(prefix);
    const selected = isExactRecipeId
      ? bot.recipesAll(itemDef.id, null, true)[Number(recipeId.slice(prefix.length))] : null;
    const recipe = selected ?? bot.recipesFor(itemDef.id, null, 1, tableBlock)?.[0];
    if (!recipe || (isExactRecipeId && !selected) || (recipe.requiresTable && !tableBlock)
        || recipe.delta.some((d) => d.count < 0 && bot.inventory.count(d.id, d.metadata) < -d.count * times)) {
      throw new AgentError(CODES.ACTION_FAILED, `No craftable recipe for "${wanted}" with current inventory${tableBlock ? '' : ' (may need a crafting_table or missing ingredients)'}`);
    }
    let craftedOps = 0;
    for (let i = 0; i < times; i++) {
      // Mineflayer can keep a crafting table open for the whole batch.
      const batch = tableBlock ? times : 1;
      await bot.craft(recipe, batch, tableBlock);
      // Let the result-click acknowledgements drain before asking for the
      // authoritative inventory. Otherwise a delayed packet from the previous
      // craft can overwrite the next click's cursor.
      await this._waitTicks(2);
      await sync();
      const cursor = bot.inventory.selectedItem;
      if (cursor?.type === itemDef.id) {
        const win = bot.inventory;
        const dest = win.firstEmptySlotRange(win.inventoryStart, win.inventoryEnd)
          ?? win.items().find((it) => it.type === itemDef.id && it.count + cursor.count <= it.stackSize)?.slot;
        if (dest != null) {
          await bot.clickWindow(dest, 0, 0);
          await sync();
        }
      }
      if (bot.inventory.selectedItem) {
        throw new AgentError(CODES.ACTION_FAILED, 'Could not store crafting result safely', { carried: itemObj(bot.inventory.selectedItem) });
      }
      const produced = (this._inventorySnapshot().counts[wanted] || 0) - beforeCount;
      craftedOps = Math.floor(Math.max(0, produced) / recipe.result.count);
      if (tableBlock || craftedOps < i + 1) break;
    }
    const inv = this._inventorySnapshot();
    const afterCount = inv.counts[wanted] || 0;
    return {
      ok: craftedOps >= times,
      backend: 'mineflayer',
      item: wanted,
      craftOperations: craftedOps,
      beforeCount,
      afterCount,
      craftedCount: Math.max(0, afterCount - beforeCount),
      inventory: inv,
    };
  }

  async screenshot() {
    throw new AgentError(
      CODES.UNSUPPORTED_BY_MODE,
      'Mineflayer is a headless protocol bot: it has no renderer, framebuffer or window, so no screenshot can be captured. Use mc_observe / mc_state / mc_screen for structured world data, or connect with mode="headlessmc" when a real client rendering surface is required.',
      { mode: this.mode, backend: 'mineflayer', capability: 'screenshot', supported: false },
    );
  }

  async chat({ message } = {}) {
    const bot = this._requireBot();
    if (typeof message !== 'string' || !message.trim()) throw new AgentError(CODES.INVALID_ARGS, 'message must be a non-empty string');
    if (message.length > 256) throw new AgentError(CODES.INVALID_ARGS, `message is ${message.length} chars; Minecraft chat limit is 256`);
    if (/[\r\n]/.test(message)) throw new AgentError(CODES.INVALID_ARGS, 'message must be a single line');
    const asCommand = message.startsWith('/');
    bot.chat(message);
    await this._waitTicks(2).catch(() => {});
    return { sent: true, asCommand, message, chat: this.chatLog.slice(-5), state: this.state() };
  }

  async look(args = {}) {
    const bot = this._requireInWorld();
    const ent = bot.entity;
    const prev = minecraftAngles(ent.yaw, ent.pitch);
    if (Number.isFinite(args.x) && Number.isFinite(args.y) && Number.isFinite(args.z)) {
      await bot.lookAt(new Vec3(args.x, args.y, args.z), true);
    } else if (Number.isFinite(args.yaw) || Number.isFinite(args.pitch)) {
      const yaw = Number.isFinite(args.yaw) ? Math.PI - rad(args.yaw) : ent.yaw;
      const pitch = Number.isFinite(args.pitch) ? rad(-Math.max(-90, Math.min(90, args.pitch))) : ent.pitch;
      await bot.look(yaw, pitch, true);
    } else {
      throw new AgentError(CODES.INVALID_ARGS, 'Provide yaw/pitch (degrees) or x,y,z');
    }
    await this._waitTicks(1).catch(() => {});
    return { ok: true, backend: 'mineflayer', previousYawDeg: prev.yawDeg, previousPitchDeg: prev.pitchDeg, ...minecraftAngles(bot.entity.yaw, bot.entity.pitch), state: this.state() };
  }

  async move(args = {}) {
    const bot = this._requireInWorld();
    const { ticks, durationMs, controls } = movement(args);
    const { forward, strafe, jump, sprint, sneak } = controls;
    if (Number.isFinite(args.yaw) || Number.isFinite(args.pitch)) await this.look({ yaw: args.yaw, pitch: args.pitch });
    const start = bot.entity.position.clone();
    const healthBefore = bot.health ?? null;
    const set = (name, on) => {
      try {
        bot.setControlState(name, on);
      } catch {
        /* ignore unsupported control */
      }
    };
    try {
      if (forward > 0) set('forward', true);
      if (forward < 0) set('back', true);
      if (strafe > 0) set('left', true); // positive = left (matches the old mc_move convention)
      if (strafe < 0) set('right', true);
      if (jump) set('jump', true);
      if (sprint) set('sprint', true);
      if (sneak) set('sneak', true);
      await this._waitTicks(ticks);
    } finally {
      for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
        try {
          bot.setControlState(c, false);
        } catch {
          /* ignore */
        }
      }
    }
    const end = bot.entity.position.clone();
    const healthAfter = bot.health ?? null;
    const endPos = posObj(end);
    const startPos = posObj(start);
    return {
      ok: true,
      backend: 'mineflayer',
      ticks, durationMs, controls,
      start: startPos,
      end: endPos,
      position: endPos,
      delta: { x: r3(end.x - start.x), y: r3(end.y - start.y), z: r3(end.z - start.z) },
      movedDistance: r3(start.distanceTo(end)),
      horizontalDistance: r3(Math.hypot(end.x - start.x, end.z - start.z)),
      movedUp: r3(end.y - start.y),
      healthBefore,
      healthAfter,
      health: healthAfter,
      tookDamage: typeof healthBefore === 'number' && typeof healthAfter === 'number' ? healthAfter < healthBefore : false,
      onGround: bot.entity.onGround ?? null,
      state: this.state(),
    };
  }

  _checkReach(bot, target) {
    const eye = bot.entity.position.offset(0, bot.entity.height ? bot.entity.height * 0.85 : 1.62, 0);
    const dist = eye.distanceTo(target);
    if (dist > MAX_REACH + 0.5) {
      throw new AgentError(CODES.ACTION_FAILED, `Target is ${Math.round(dist * 100) / 100} blocks away from the bot's eye; max reach is ${MAX_REACH}`, {
        distance: Math.round(dist * 100) / 100,
        maxReach: MAX_REACH,
      });
    }
    return dist;
  }

  _blockVec(x, y, z) {
    if (![x, y, z].every((v) => Number.isFinite(Number(v)))) throw new AgentError(CODES.INVALID_ARGS, 'x, y and z must be numbers');
    return new Vec3(Math.floor(Number(x)), Math.floor(Number(y)), Math.floor(Number(z)));
  }

  async interact(args = {}) {
    const bot = this._requireInWorld();
    const action = String(args.action || '').toLowerCase();
    switch (action) {
      case 'use_item': {
        const offhand = !!args.offhand;
        const holdTicks = clampInt(args.holdTicks, 0, 600, 0);
        const before = itemObj(offhand ? bot.inventory?.slots?.[45] : bot.heldItem);
        if (!before) throw new AgentError(CODES.ACTION_FAILED, 'No item held; nothing to use');
        bot.activateItem(offhand);
        try {
          await this._waitTicks(Math.max(2, holdTicks));
        } finally {
          try {
            bot.deactivateItem();
          } catch {
            /* ignore */
          }
        }
        await this._waitTicks(1).catch(() => {});
        return { backend: 'mineflayer', action, used: true, holdTicks, itemBefore: before, itemAfter: itemObj(offhand ? bot.inventory?.slots?.[45] : bot.heldItem), state: this.state() };
      }
      case 'use_block': {
        const target = this._blockVec(args.x, args.y, args.z);
        const block = bot.blockAt(target);
        if (!block) throw new AgentError(CODES.ACTION_FAILED, `Block at ${target} is not loaded`);
        const dist = this._checkReach(bot, target.offset(0.5, 0.5, 0.5));
        const faceMap = { up: new Vec3(0, 1, 0), down: new Vec3(0, -1, 0), north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1), east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0) };
        const faceVec = typeof args.face === 'string' ? faceMap[args.face.toLowerCase()] : Array.isArray(args.face) ? new Vec3(...args.face) : undefined;
        await bot.activateBlock(block, faceVec).catch(() => {});
        await this._waitTicks(4);
        return { backend: 'mineflayer', action, used: true, target: posObj(target), block: block.name, distance: r3(dist), screen: await this.screen(), container: await this.container(), state: this.state() };
      }
      case 'dig_block':
      case 'break_block': {
        const target = this._blockVec(args.x, args.y, args.z);
        const block = bot.blockAt(target);
        if (!block) throw new AgentError(CODES.ACTION_FAILED, `Block at ${target} is not loaded`);
        if (block.name === 'air' || block.name === 'cave_air') throw new AgentError(CODES.ACTION_FAILED, `Block at ${target} is already air`);
        const dist = this._checkReach(bot, target.offset(0.5, 0.5, 0.5));
        const t0 = Date.now();
        const timeoutMs = clampInt(args.timeoutMs, 500, 60000, 30000);
        if (!await finishWithin(bot.dig(block, true), timeoutMs)) {
          bot.stopDigging?.();
          throw new AgentError(CODES.TIMEOUT, `dig_block timed out after ${timeoutMs}ms`);
        }
        await this._waitTicks(1).catch(() => {});
        const after = bot.blockAt(target);
        return { backend: 'mineflayer', action, broken: after?.name === 'air' || after?.name !== block.name, blockBefore: block.name, blockAfter: after?.name ?? null, target: posObj(target), distance: r3(dist), elapsedMs: Date.now() - t0, state: this.state() };
      }
      case 'place_block': {
        const target = this._blockVec(args.x, args.y, args.z);
        const faceName = String(args.face || 'up');
        const faceMap = { up: new Vec3(0, 1, 0), down: new Vec3(0, -1, 0), north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1), east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0) };
        const faceVec = faceMap[faceName];
        if (!faceVec) throw new AgentError(CODES.INVALID_ARGS, `face must be one of ${Object.keys(faceMap).join(', ')}`);
        const reference = bot.blockAt(target.minus(faceVec));
        const dest = bot.blockAt(target);
        if (!reference || reference.name === 'air') throw new AgentError(CODES.ACTION_FAILED, `Support block at ${target.minus(faceVec)} is missing/air`);
        if (dest && dest.name !== 'air' && dest.name !== 'cave_air' && !dest.boundingBox?.toString?.().includes('empty')) {
          // allow replaceable blocks like grass/snow
          if (!/grass|snow|fern|vine|water|seagrass/.test(dest.name)) throw new AgentError(CODES.ACTION_FAILED, `Target at ${target} is occupied by ${dest.name}`);
        }
        if (!bot.heldItem) throw new AgentError(CODES.ACTION_FAILED, 'No block item held in main hand');
        this._checkReach(bot, target.offset(0.5, 0.5, 0.5));
        await bot.placeBlock(reference, faceVec);
        await this._waitTicks(2);
        const after = bot.blockAt(target);
        return { backend: 'mineflayer', action, placed: !!after && after.name !== 'air', target: posObj(target), face: faceName, blockAfter: after?.name ?? null, heldItemAfter: itemObj(bot.heldItem), state: this.state() };
      }
      case 'attack_entity': {
        const radius = clampInt(args.radius, 1, 32, 8);
        const ent = this._findEntity(bot, { entityId: args.entityId, type: args.type, name: args.name, radius });
        const dist = bot.entity.position.distanceTo(ent.position);
        if (dist > (args.radius ? Math.min(6, args.radius) : 4.5)) {
          throw new AgentError(CODES.ACTION_FAILED, `Entity ${ent.name || ent.type} is ${r3(dist)} blocks away; move closer before attacking`, { distance: r3(dist) });
        }
        await bot.lookAt(ent.position.offset(0, (ent.height || 1.6) * 0.6, 0), true).catch(() => {});
        bot.attack(ent);
        await this._waitTicks(3);
        return { backend: 'mineflayer', action, attacked: true, entity: { id: ent.id, type: ent.type ?? ent.kind ?? null, name: ent.name ?? null, username: ent.username ?? null, position: posObj(ent.position), health: ent.health ?? null }, entityStillPresent: !!bot.entities?.[ent.id], state: this.state() };
      }
      case 'switch_hotbar': {
        const slot = clampInt(args.slot, 0, 8, 0);
        bot.setQuickBarSlot(slot);
        await this._waitTicks(1);
        return { backend: 'mineflayer', action, slot, heldItem: itemObj(bot.heldItem), state: this.state() };
      }
      case 'respawn': {
        bot.respawn();
        await this._waitTicks(3).catch(() => {});
        return { backend: 'mineflayer', action, respawned: true, state: this.state() };
      }
      case 'drop_item': {
        const item = bot.heldItem;
        if (!item) throw new AgentError(CODES.ACTION_FAILED, 'No item held to drop');
        const all = !!args.all;
        if (all) bot.tossStack(item);
        else bot.toss(item.type, null, 1);
        await this._waitTicks(2);
        return { backend: 'mineflayer', action, dropped: true, all, itemBefore: itemObj(item), heldItemAfter: itemObj(bot.heldItem), state: this.state() };
      }
      case 'equip': {
        return await this.equip({ item: args.item, slot: args.slot, destination: args.destination || 'hand' });
      }
      default:
        throw new AgentError(CODES.INVALID_ARGS, `Unknown interact action "${args.action}". Supported: use_item, use_block, dig_block, place_block, attack_entity, switch_hotbar, respawn, drop_item, equip`, { backend: 'mineflayer', action });
    }
  }

  _findEntity(bot, { entityId, type, name, radius }) {
    const self = bot.entity;
    if (entityId !== undefined && entityId !== null) {
      const ent = bot.entities?.[Number(entityId)];
      if (!ent) throw new AgentError(CODES.ACTION_FAILED, `Entity id ${entityId} not found in loaded entities`);
      return ent;
    }
    const wantedType = type || name;
    if (!wantedType) throw new AgentError(CODES.INVALID_ARGS, 'Provide entityId or type/name');
    const normalized = String(wantedType).toLowerCase().replace(/^minecraft:/, '');
    const candidates = Object.values(bot.entities || {})
      .filter((e) => e && e !== self && e.position)
      .filter((e) => {
        const n = String(e.name || e.displayName || '').toLowerCase().replace(/^minecraft:/, '');
        const t = String(e.type || e.kind || '').toLowerCase();
        return n === normalized || n.includes(normalized) || t === normalized || String(e.username || '').toLowerCase() === normalized;
      })
      .map((e) => ({ e, d: e.position.distanceTo(self.position) }))
      .filter((x) => x.d <= radius)
      .sort((a, b) => a.d - b.d);
    if (!candidates.length) throw new AgentError(CODES.ACTION_FAILED, `No entity matching "${wantedType}" within ${radius} blocks`);
    return candidates[0].e;
  }

  async click({ slot, ...args } = {}) {
    const bot = this._requireBot();
    if (!Number.isInteger(slot) || slot < 0) throw new AgentError(CODES.INVALID_ARGS, 'slot (inventory slot index) is required for mineflayer mc_click');
    const { mode, button: buttonNum, type: modeNum } = slotClick(args);
    try {
      await bot.clickWindow(slot, buttonNum, modeNum);
    } catch (e) {
      throw new AgentError(CODES.ACTION_FAILED, `clickWindow failed: ${e.message}`, { slot, button: buttonNum, mode: modeNum });
    }
    await this._waitTicks(2).catch(() => {});
    return { backend: 'mineflayer', clicked: true, slot, button: buttonNum, mode, screen: await this.screen(), inventory: this._inventorySnapshot() };
  }

  async setText() {
    throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Mineflayer protocol bots have no GUI text fields. Use mc_chat to send chat or /commands.', { mode: this.mode, backend: 'mineflayer', capability: 'setText', supported: false });
  }

  async pressKey() {
    throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Mineflayer protocol bots have no keyboard/GUI. Use mc_move for movement controls and mc_chat for commands.', { mode: this.mode, backend: 'mineflayer', capability: 'pressKey', supported: false });
  }

  async wait({ ms, ticks } = {}) {
    const duration = waitDuration({ ms, ticks });
    await this._waitTicks(duration.waitedTicks);
    return { backend: 'mineflayer', ...duration, state: this.state() };
  }

  async logs({ lines = 50 } = {}) {
    const n = clampInt(lines, 1, 300, 50);
    return { backend: 'mineflayer', chatLog: this.chatLog.slice(-n), total: this.chatLog.length };
  }

  /* ----------------------- high-level navigation ----------------------- */

  _requireNav() {
    this._requireInWorld();
    if (!this.nav || this.nav.bot !== this.bot) {
      this.nav = new MineflayerNavigator({ bot: this.bot, logger: this.logger, config: this.config });
    }
    return this.nav;
  }

  async goto(args = {}) {
    return this._requireNav().goto(args);
  }

  async mine(args = {}) {
    return this._requireNav().mine(args);
  }

  async follow(args = {}) {
    return this._requireNav().follow(args);
  }

  async stop(args = {}) {
    return this._requireNav().stop(args);
  }

  async path(args = {}) {
    return this._requireNav().status(args);
  }

  async navConfig(args = {}) {
    const nav = this._requireNav();
    const keys = Object.keys(args || {}).filter((k) => args[k] !== undefined);
    if (!keys.length) return nav.getConfig();
    return nav.setConfig(args);
  }

  async navAction(args = {}) {
    return this._requireNav().navAction(args);
  }

  async disconnect() {
    const bot = this.bot;
    if (!bot) {
      this.connected = false;
      this.inWorld = false;
      return { disconnected: true, wasConnected: false };
    }
    const wasConnected = this.connected;
    this.connected = false;
    this.inWorld = false;
    try {
      this.nav?.dispose?.();
    } catch {
      /* ignore */
    }
    this.nav = null;
    if (!this._ended && !bot._client?.ended) await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 4000);
      try {
        bot.once('end', finish);
        bot.quit('minecraft-agent-mux disconnect');
      } catch {
        finish();
      }
    });
    try {
      // bot.quit already called client.end. Calling it again arms a new
      // 30-second close timer after the final 'end' event has fired.
      bot._client?.socket?.destroy?.();
    } catch {
      /* ignore */
    }
    this.bot = null;
    this.recipeBypass = null;
    this.moddedRegistry = null;
    clearDynamicModdedMetadata();
    clearDynamicLocalization();
    return { backend: this.name, disconnected: true, wasConnected, username: this.username };
  }
}
