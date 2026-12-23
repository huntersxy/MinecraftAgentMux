import { DANGER_HEALTH } from '../core/damage-assessment.js';
/**
 * Mineflayer protocol-bot backend.
 *
 * Used for mode `mineflayer` (vanilla / Paper / Youer / etc.) and
 * `adapted:<id>` (server-side compatibility adapters). It never launches a
 * game client or JVM: it is a pure protocol bot talking to the server over TCP.
 */
import { NavigationBackend } from './navigation-backend.js';
import { createHash } from 'node:crypto';
import mineflayer from 'mineflayer';
import Vec3 from 'vec3';
import { AgentError, CODES } from '../core/errors.js';
import { minecraftAngles, movement, slotClick, waitDuration } from '../core/controls.js';
import { flattenChat, truncate, sleep, clampInt, finishWithin } from '../core/util.js';
import { NAV_ENGINE } from '../core/nav-config.js';
import { surveyLoadedBlocks } from './block-search.js';
import { installKeepAliveWatchdog, installModdedBlockCompat, installProtocolDiagnostics, installRecipeDecoder } from '../core/mineflayer-compat.js';
import { applyModdedRegistry, fetchModdedRegistry } from '../core/modded-registry.js';
import { clearDynamicModdedMetadata, normalizeItemName, setDynamicModdedMetadata, smeltingRecipesFor } from '../core/smelting-data.js';
import { classifyHostile, isSolidBarrierBlock, sampleBarrierPositions } from '../core/combat-tactics.js';
import { clearDynamicLocalization, describeBlock, describeEntity, describeItem } from '../core/item-localization.js';
import { isWaterBlockName } from '../core/nav-guard.js';
import { isAirBlockName, isLavaBlockName, isLiquidBlockName, isOpenableBlock, isReplaceableBlock } from '../core/block-taxonomy.js';
import { doesBlockCollideOnPlacement, placementFootprint, playerOverlapsFootprint } from '../core/placement-geometry.js';
import { isDurabilityItem, planDigTool } from '../core/tool-selection.js';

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

function entityItemStack(entity) {
  const name = normalizeItemName(entity?.name || entity?.displayName);
  // Index 8 is not an item slot on arbitrary entities.
  if (!['item', 'item_stack'].includes(name)) return null;
  try {
    const decoded = entity.getDroppedItem?.();
    if (decoded?.count > 0) return decoded;
  } catch { /* partially received component metadata; use the wire id below */ }
  const raw = entity.metadata?.item ?? entity.metadata?.[8] ?? entity.item ?? entity.itemStack;
  if (Number.isInteger(raw?.itemId) && raw.itemCount > 0) return { type: raw.itemId, count: raw.itemCount };
  return raw?.count > 0 ? raw : null;
}



export class MineflayerBackend extends NavigationBackend {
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
    this.protocolDiagnostics = null;
    this.keepAliveWatchdog = null;
    this.moddedRegistry = null;
    this.nav = null;
    this.worldIdentity = null;
  }

  capabilities() {
    return { ...CAPABILITIES, customNavigator: true, navigationEngine: NAV_ENGINE };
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
      protocolDiagnostics: this.protocolDiagnostics?.summary() || null,
      keepAlive: this.keepAliveWatchdog?.summary?.() || null,
      worldIdentity: this.worldIdentity,
      moddedRegistry: this.moddedRegistry?.summary || null,
      navigation: this._navigationSummary(),
    };
  }

  async connect({ host, port = 25565, username = 'AgentBot', version = null, auth = 'offline', timeoutMs = 45000, spawnWaitMs = 30000, keepAliveTimeoutMs = null } = {}) {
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
    this.protocolDiagnostics = null;
    this.keepAliveWatchdog = null;
    this.moddedRegistry = null;
    this.worldIdentity = null;

    // Pre-fetch modded registry snapshot BEFORE createBot() so bot.registry can be patched
    // before prismarine-block / prismarine-item / prismarine-recipe initialize on inject_allowed.
    let fetchedModReg = null;
    const registry = this.registryOptions || this.config?.moddedRegistry || {};
    const shouldFetchModReg =
      this.mode.startsWith('adapted:') ||
      Boolean(this.adapter) ||
      Boolean(registry.url || registry.port) ||
      Boolean(registry.snapshotFile);
    if (shouldFetchModReg) {
      try {
        fetchedModReg = await fetchModdedRegistry({
          host,
          serverPort: port,
          registryPort: registry.port ?? null,
          registryUrl: registry.url ?? null,
          snapshotFile: registry.snapshotFile ?? null,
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
          const diag = this.protocolDiagnostics?.summary() || null;
          const wrap = diag?.transportWrapperSuspected;
          const hint = wrap
            ? ` (suspected unnegotiated transport wrapper on channel ${wrap.channel}: ${wrap.packets} packets / ${wrap.bytes}B, mapChunks=0; upgrade server compat-mod to >= 0.4.0 or disable wrapper for vanilla clients)`
            : '';
          finish(new AgentError(CODES.CONNECT_FAILED, `Timed out after ${timeoutMs}ms waiting for spawn (stage=${stage})${hint}`, { stage, host, port, events, ...(diag ? { protocolDiagnostics: diag } : {}) }));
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
            keepAlive: false,
            ...(version ? { version } : {}),
          });
        } catch (e) {
          finish(new AgentError(CODES.CONNECT_FAILED, `Failed to create Mineflayer bot: ${e.message}`, { stage, host, port, cause: e.code || e.name }));
          return;
        }
        this.bot = bot;

        const captureWorldIdentity = (packet) => {
          const root = packet?.worldState && typeof packet.worldState === 'object' ? packet.worldState : packet || {};
          const levelName = root.worldName ?? packet?.worldName ?? root.name ?? packet?.name ?? null;
          const hashedSeed = root.hashedSeed ?? packet?.hashedSeed ?? null;
          const dimensionKey = root.worldType ?? root.dimension ?? packet?.worldType ?? packet?.dimension ?? null;
          if (levelName === null && hashedSeed === null && dimensionKey === null) return;
          const stable = (value) => {
            if (value === null || value === undefined) return null;
            if (typeof value === 'bigint') return value.toString();
            if (Array.isArray(value)) return value.map(stable);
            if (typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)]));
            return value;
          };
          const evidence = { levelName: stable(levelName), hashedSeed: stable(hashedSeed), dimensionKey: stable(dimensionKey) };
          const id = createHash('sha256').update(JSON.stringify(evidence)).digest('hex').slice(0, 20);
          this.worldIdentity = { id, ...evidence, capturedAt: new Date().toISOString() };
        };
        bot._client.on('login', captureWorldIdentity);
        bot._client.on('respawn', captureWorldIdentity);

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
        this.keepAliveWatchdog = installKeepAliveWatchdog(bot._client, {
          timeoutMs: keepAliveTimeoutMs,
          onAdapted: ({ previousMs, nextMs, intervalMs, reason }) => {
            events.push(`keepalive-timeout-adapted:${previousMs}->${nextMs}`);
            this.logger?.info?.(
              `adjusted keep-alive silence timeout from ${previousMs}ms to ${nextMs}ms (observed server interval=${Math.round(intervalMs)}ms, reason=${reason})`,
            );
          },
        });
        this.protocolDiagnostics = installProtocolDiagnostics(bot._client, {
          onTransportWrapperDetected: (info) => {
            events.push(`transport-wrapper-suspected:${info.channel}`);
            this.logger?.warn?.(
              `unnegotiated play packet transport wrapper suspected on channel ${info.channel} (${info.packets} packets / ${info.bytes}B, chunkBatchFinished=${info.chunkBatchFinished}, mapChunks=${info.mapChunks}); ensure server isolates ConnectionType.OTHER PLAY encoder (compat-mod >= 0.4.0)`,
            );
          },
        });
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
        this.nav = this._createNavigator();
      } catch (e) {
        this.logger.warn('navigation initialisation failed', e.message);
        this.nav = null;
      }
      this.logger.info(`mineflayer bot connected to ${host}:${port} as ${username} (${this.bot.version})`, { events: result.events, ms: Date.now() - t0 });
      const protocolDiagnostics = this.protocolDiagnostics?.summary() || null;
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
        ...(protocolDiagnostics ? { protocolDiagnostics } : {}),
        worldIdentity: this.worldIdentity,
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
      this.protocolDiagnostics?.dispose?.();
      this.protocolDiagnostics = null;
      this.keepAliveWatchdog?.dispose?.();
      this.keepAliveWatchdog = null;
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

  _collectDamageContext(position) {
    const bot = this.bot;
    if (!bot || !position) return { nearbyBlocks: [], nearbyEntities: [] };
    const base = position.floored?.() || new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z));
    const nearbyBlocks = [];
    const seenBlocks = new Set();
    const offsets = [
      [0, -1, 0], [0, 0, 0], [0, 1, 0],
      [1, -1, 0], [-1, -1, 0], [0, -1, 1], [0, -1, -1],
      [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
      [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1],
    ];
    for (const [dx, dy, dz] of offsets) {
      const p = base.offset(dx, dy, dz);
      const block = bot.blockAt?.(p);
      if (!block || block.isAir || /^(air|cave_air|void_air)$/i.test(String(block.name || ''))) continue;
      const key = `${p.x},${p.y},${p.z}`;
      if (seenBlocks.has(key)) continue;
      seenBlocks.add(key);
      const properties = block.properties && typeof block.properties === 'object' ? block.properties : null;
      nearbyBlocks.push({
        name: block.name,
        position: { x: p.x, y: p.y, z: p.z },
        ...(block.stateId !== undefined ? { stateId: block.stateId } : {}),
        ...(block.boundingBox ? { boundingBox: block.boundingBox } : {}),
        ...(block.solid !== undefined ? { solid: block.solid } : {}),
        ...(properties ? { properties } : {}),
      });
    }

    const nearbyEntities = Object.values(bot.entities || {})
      .filter((entity) => entity && entity !== bot.entity && entity.position)
      .map((entity) => {
        const distance = entity.position.distanceTo(position);
        const profile = classifyHostile(entity.name);
        const blocked = sampleBarrierPositions(position, entity.position)
          .some((p) => isSolidBarrierBlock(bot.blockAt(new Vec3(p.x, p.y, p.z))));
        return {
          entity,
          distance,
          profile,
          lineOfSight: !blocked,
        };
      })
      .filter((entry) => Number.isFinite(entry.distance) && entry.distance <= 16)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 16)
      .map(({ entity, distance, profile, lineOfSight }) => ({
        id: entity.id,
        name: entity.name || entity.displayName || entity.type || 'unknown entity',
        type: entity.type || null,
        player: Boolean(entity.player || entity.username),
        position: posObj(entity.position),
        distance: Math.round(distance * 10) / 10,
        archetype: profile.archetype,
        lineOfSight,
      }));
    return { nearbyBlocks, nearbyEntities };
  }

  _attachPersistentListeners() {
    const bot = this.bot;
    if (!bot) return;
    bot.on('error', (err) => {
      const msg = err?.message || String(err);
      this.lastError = msg;
      // Suppress noisy non-fatal ProtoDef PartialReadError spam on modded servers (e.g. unlock_recipes / custom NBT)
      if (/PartialReadError|unlock_recipes|declare_recipes/i.test(msg)) {
        this.protocolDiagnostics?.recordParseError?.(err);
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
      if (this.nav) void this.nav.dispose().catch(() => {});
      this.nav = null;
      this.emit('disconnected', { reason: String(reason || '') });
    });
    bot.on('spawn', () => {
      this.spawnCount++;
      this.inWorld = true;
      this.emit('gameEvent', { type: 'respawn', data: { spawnCount: this.spawnCount } });
    });
    bot.on('death', () => {
      this.logger.info('mineflayer bot died');
      const deathPosition = bot.entity?.position;
      const context = this._collectDamageContext(deathPosition);
      this.emit('gameEvent', {
        type: 'death',
        data: {
          position: posObj(deathPosition),
          ...context,
        },
      });
    });
    let prevHealth = typeof bot.health === 'number' ? bot.health : null;
    // Damage Event uses optional entity IDs encoded as id + 1. Prefer the
    // responsible entity over the projectile. Proximity alone is not blame.
    let source = null;
    bot._client?.on?.('damage_event', (packet) => {
      if (packet.entityId !== bot.entity?.id) return;
      const cause = packet.sourceCauseId || packet.sourceDirectId;
      const e = cause ? bot.entities?.[cause - 1] : null;
      source = { at: Date.now(), attacker: e && e !== bot.entity ? {
        id: e.id, name: e.name || e.type, username: e.username, type: e.type, player: Boolean(e.player),
        position: e.position ? posObj(e.position) : null,
      } : null };
    });
    bot.on('health', () => {
      const hp = bot.health;
      if (typeof hp === 'number' && typeof prevHealth === 'number' && hp < prevHealth && hp > 0) {
        const damage = Math.round((prevHealth - hp) * 10) / 10;
        const selfPos = bot.entity?.position;
        const attacker = source && Date.now() - source.at <= 1000 ? source.attacker : null;
        source = null;
        this.emit('gameEvent', {
          type: 'under_attack',
          data: { damage, health: hp, food: bot.food, attacker, position: posObj(selfPos), ...this._collectDamageContext(selfPos) },
        });
      }
      if (hp <= 0 || hp > prevHealth) source = null;
      if (typeof hp === 'number') prevHealth = hp;
      if (typeof hp === 'number' && hp > 0 && hp <= 10) {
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
    let inWater = Boolean(ent?.isInWater);
    if (pos && typeof bot.blockAt === 'function') {
      try {
        const feet = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)));
        const head = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y + 1), Math.floor(pos.z)));
        inWater = inWater || isWaterBlockName(feet?.name) || isWaterBlockName(head?.name);
      } catch {
        /* Keep Mineflayer's entity flag when block data is temporarily unavailable. */
      }
    }
    const oxygen = inWater ? (bot.oxygenLevel ?? null) : null;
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
      oxygen,
      inWater,
      vehicle: bot.vehicle ? {
        id: bot.vehicle.id ?? null,
        name: bot.vehicle.name ?? bot.vehicle.displayName ?? null,
        type: bot.vehicle.type ?? bot.vehicle.kind ?? null,
        position: posObj(bot.vehicle.position),
      } : null,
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
      if (typeof st?.health === 'number' && st.health <= DANGER_HEALTH) {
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
      const droppedStack = entityItemStack(e);
      const droppedItem = droppedStack ? itemObj(droppedStack, bot.registry) : null;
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
        ...(droppedItem?.name ? { itemName: droppedItem.name, itemCount: droppedItem.count, item: droppedItem } : {}),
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
    const radLim = clampInt(radius, 1, 160, 24);
    const lim = clampInt(maxCount, 1, 256, 32);
    const origin = bot.entity.position.floored();
    if (!ids.length) {
      return { ok: true, backend: 'mineflayer', origin: { x: origin.x, y: origin.y, z: origin.z }, radius: radLim, total: 0, truncated: false, blocks: [] };
    }
    const { positions, total, coverage } = await surveyLoadedBlocks(bot, ids, radLim, lim, { exactTotal: true });
    const found = positions.map((pos) => ({
      x: pos.x, y: pos.y, z: pos.z, name: bot.blockAt(pos, false)?.name || 'unknown',
      distance: Math.round(pos.distanceTo(origin) * 100) / 100,
    }));
    return {
      ok: true,
      backend: 'mineflayer',
      origin: { x: origin.x, y: origin.y, z: origin.z },
      radius: radLim,
      coverage,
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
      let properties = null;
      try {
        properties = typeof b?.getProperties === 'function' ? b.getProperties() : (b?._properties || null);
      } catch {
        properties = null;
      }
      const replaceable = isReplaceableBlock(b);
      return {
        x: bx,
        y: by,
        z: bz,
        name,
        loaded: !!b,
        known: !!b,
        isAir,
        replaceable,
        solid: !isAir && !replaceable && b?.boundingBox === 'block',
        ...(b?.boundingBox ? { boundingBox: b.boundingBox } : {}),
        liquid: /(?:^|:)(?:water|flowing_water|lava|flowing_lava|bubble_column)$/.test(String(name).toLowerCase()),
        ...(properties && Object.keys(properties).length ? { properties } : {}),
        ...(Number.isInteger(b?.stateId) ? { stateId: b.stateId } : {}),
      };
    });
    return { ok: true, backend: 'mineflayer', blocks };
  }

  async blocksBox({ minX, maxX, minY, maxY, minZ, maxZ } = {}) {
    const bounds = { minX: Math.floor(Number(minX)), maxX: Math.floor(Number(maxX)), minY: Math.floor(Number(minY)), maxY: Math.floor(Number(maxY)), minZ: Math.floor(Number(minZ)), maxZ: Math.floor(Number(maxZ)) };
    if (Object.values(bounds).some((v) => !Number.isFinite(v)) || bounds.maxX < bounds.minX || bounds.maxY < bounds.minY || bounds.maxZ < bounds.minZ) {
      throw new AgentError(CODES.INVALID_ARGS, 'min/max coordinates are required for blocksBox');
    }
    const volume = (bounds.maxX - bounds.minX + 1) * (bounds.maxY - bounds.minY + 1) * (bounds.maxZ - bounds.minZ + 1);
    if (volume > 32000) throw new AgentError(CODES.INVALID_ARGS, 'voxel box is too large (maximum 32000 cells)');
    const positions = [];
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      for (let y = bounds.minY; y <= bounds.maxY; y++) {
        for (let z = bounds.minZ; z <= bounds.maxZ; z++) positions.push({ x, y, z });
      }
    }
    return { ...(await this.blocksAt({ positions })), ...bounds, volume };
  }

  async raycast({ origin, direction, yaw, pitch, maxDistance = 32 } = {}) {
    const bot = this._requireInWorld();
    const start = origin && [origin.x, origin.y, origin.z].every((n) => Number.isFinite(Number(n)))
      ? new Vec3(Number(origin.x), Number(origin.y), Number(origin.z))
      : bot.entity.position.offset(0, bot.entity.height ? bot.entity.height * 0.85 : 1.62, 0);
    let dir;
    if (direction && [direction.x, direction.y, direction.z].every((n) => Number.isFinite(Number(n)))) {
      dir = new Vec3(Number(direction.x), Number(direction.y), Number(direction.z));
    } else if (Number.isFinite(Number(yaw)) || Number.isFinite(Number(pitch))) {
      const yawRad = Number(yaw || 0) * Math.PI / 180;
      const pitchRad = Number(pitch || 0) * Math.PI / 180;
      dir = new Vec3(-Math.sin(yawRad) * Math.cos(pitchRad), -Math.sin(pitchRad), Math.cos(yawRad) * Math.cos(pitchRad));
    } else if (typeof bot.getViewDirection === 'function') {
      dir = bot.getViewDirection();
    } else {
      dir = new Vec3(0, 0, 1);
    }
    if (dir.norm() < 1e-6) throw new AgentError(CODES.INVALID_ARGS, 'direction must not be zero');
    const range = Math.max(0.1, Math.min(256, Number(maxDistance) || 32));
    const hit = bot.world?.raycast?.(start, dir.normalize(), range) || null;
    const block = hit?.position ? bot.blockAt(hit.position, false) : null;
    return {
      ok: true,
      backend: 'mineflayer',
      origin: posObj(start),
      direction: posObj(dir.normalize()),
      maxDistance: range,
      hit: block ? {
        x: block.position.x,
        y: block.position.y,
        z: block.position.z,
        name: block.name,
        stateId: block.stateId ?? null,
        properties: typeof block.getProperties === 'function' ? block.getProperties() : (block._properties || {}),
        distance: r3(start.distanceTo(block.position)),
      } : null,
    };
  }

  async equip({ item, slot, destination = 'hand' } = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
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
    if (dest === 'hand') {
      const heldName = normalizeItemName(bot.heldItem?.name || '');
      const wantedName = normalizeItemName(targetItem.name || item || '');
      let confirmedName = heldName;
      for (let attempt = 0; confirmedName !== wantedName && attempt < 6; attempt++) {
        bot.updateHeldItem?.();
        await this._waitTicks(1).catch(() => {});
        confirmedName = normalizeItemName(bot.heldItem?.name || '');
      }
      if (confirmedName !== wantedName) {
        throw new AgentError(CODES.ACTION_FAILED, `Server did not equip ${wantedName} in the hand`, {
          reason: 'EQUIP_NOT_CONFIRMED',
          requested: wantedName,
          held: confirmedName || heldName || null,
          sourceSlot: targetItem.slot,
          quickBarSlot: bot.quickBarSlot ?? null,
        });
      }
    } else if (dest === 'off-hand') {
      const heldName = normalizeItemName(bot.inventory?.slots?.[45]?.name || '');
      const wantedName = normalizeItemName(targetItem.name || item || '');
      if (heldName !== wantedName) {
        throw new AgentError(CODES.ACTION_FAILED, `Server did not equip ${wantedName} in the offhand`, {
          reason: 'EQUIP_NOT_CONFIRMED',
          requested: wantedName,
          held: heldName || null,
          sourceSlot: targetItem.slot,
        });
      }
    }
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
        // Keep original indices for recipeId, but don't advertise generated
        // tag permutations a second time as independent craft options.
        if (bot._moddedRegistry?.expandedRecipes?.has(r)) continue;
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
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const bot = this._requireInWorld();
    const wanted = normalizeItemName(item);
    const times = clampInt(count, 1, 64, 1);
    const itemDef = bot.registry?.itemsByName?.[wanted];
    if (!itemDef) throw new AgentError(CODES.INVALID_ARGS, `Unknown item "${wanted}"`);
    let tableBlock = null;
    if (tablePos && Number.isFinite(Number(tablePos.x))) {
      const tableTarget = new Vec3(Math.floor(tablePos.x), Math.floor(tablePos.y), Math.floor(tablePos.z));
      tableBlock = bot.blockAt(tableTarget);
      const tableName = normalizeItemName(tableBlock?.name || '');
      if (!tableBlock || (!tableName.includes('crafting_table') && !tableName.includes('workbench'))) {
        throw new AgentError(CODES.ACTION_FAILED, `Crafting station is no longer present at (${tableTarget.x},${tableTarget.y},${tableTarget.z})`, {
          reason: 'CRAFTING_STATION_MISSING',
          tablePos: { x: tableTarget.x, y: tableTarget.y, z: tableTarget.z },
          block: tableBlock?.name || null,
        });
      }
      // bot.craft(recipe, ..., tableBlock) sends the crafting packets directly.
      // Mineflayer does not enforce the in-game reach/occlusion rule for that
      // helper, so enforce the same physical condition as use_block first.
      const tableCenter = tableTarget.offset(0.5, 0.5, 0.5);
      const distance = this._checkReach(bot, tableCenter);
      this._checkLineOfSight(bot, tableCenter, [tableTarget]);
      this.logger?.info?.('craft workstation access verified', {
        item: wanted,
        tablePos: { x: tableTarget.x, y: tableTarget.y, z: tableTarget.z },
        distance: r3(distance),
      });
    }
    if (bot.currentWindow) {
      try {
        bot.closeWindow(bot.currentWindow);
        await this._waitTicks(1).catch(() => {});
      } catch (error) {
        throw new AgentError(CODES.ACTION_FAILED, 'Could not close the current menu before crafting', {
          menu: bot.currentWindow?.title || bot.currentWindow?.type || null,
          cause: error?.message || String(error),
        });
      }
    }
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
    const usableAtTable = (candidate) => candidate && (!candidate.requiresTable || !!tableBlock);
    // The mod registry may expose a recipe as modded:<namespace>:<name> while
    // Mineflayer stores the executable recipe under its local recipe table.
    // Keep exact Mineflayer IDs when supplied, then fall back to an executable
    // recipe for the same result.
    const recipesFor = bot.recipesFor(itemDef.id, null, 1, tableBlock) || [];
    const recipesAll = bot.recipesAll(itemDef.id, null, true) || [];
    const recipeCandidates = [];
    const addCandidate = (candidate) => {
      if (candidate && !recipeCandidates.includes(candidate)) recipeCandidates.push(candidate);
    };
    addCandidate(selected);
    for (const candidate of recipesFor) addCandidate(candidate);
    for (const candidate of recipesAll) addCandidate(candidate);
    let recipe = recipeCandidates.find(usableAtTable);
    if (!recipe || (isExactRecipeId && !selected) || (recipe.requiresTable && !tableBlock)) {
      throw new AgentError(CODES.ACTION_FAILED, `No craftable recipe for "${wanted}" with current inventory${tableBlock ? '' : ' (may need a crafting_table or missing ingredients)'}`);
    }
    let craftedOps = 0;
    for (let i = 0; i < times; i++) {
      // Mineflayer can keep a crafting table open for the whole batch.
      const batch = tableBlock ? times : 1;
      let crafted = false;
      let lastCraftError = null;
      const candidates = [recipe, ...recipeCandidates.filter((candidate) => candidate !== recipe)]
        .filter((candidate) => usableAtTable(candidate));
      for (const candidate of candidates) {
        try {
          await bot.craft(candidate, batch, tableBlock);
          recipe = candidate;
          crafted = true;
          break;
        } catch (error) {
          lastCraftError = error;
        }
      }
      if (!crafted) {
        const recipeDiagnostics = candidates.map((candidate) => ({
          requiresTable: !!candidate.requiresTable,
          result: candidate.result?.name || candidate.result?.displayName || wanted,
          delta: Array.isArray(candidate.delta) ? candidate.delta.map((d) => ({
            id: d.id,
            metadata: d.metadata ?? 0,
            count: d.count,
            name: bot.registry?.items?.[d.id]?.name || (bot.registry?.itemsByName
              ? Object.values(bot.registry.itemsByName).find((item) => item.id === d.id)?.name || null
              : null),
          })) : [],
        }));
        throw new AgentError(CODES.ACTION_FAILED, `No executable recipe for "${wanted}"`, {
          lastError: lastCraftError?.message || null,
          recipeDiagnostics,
        });
      }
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
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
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
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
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
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const bot = this._requireInWorld();
    const { ticks, durationMs, controls } = movement(args);
    const { forward, strafe, jump, sprint, sneak } = controls;
    const allowWater = args.allowWater === true;
    // Navigation sets this only for explicit emergency flee goals; death,
    // lava and drowning guards below still apply.
    const emergencyEscape = args.emergencyEscape === true;
    if (Number.isFinite(args.yaw) || Number.isFinite(args.pitch)) await this.look({ yaw: args.yaw, pitch: args.pitch });
    const start = bot.entity.position.clone();
    const healthBefore = bot.health ?? null;
    let safetyAbort = null;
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
      // Mineflayer queues a jump on the rising edge of the control state.
      // Keeping the state true for the whole movement can leave a protocol
      // bot standing at a one-block step when the queued jump was consumed
      // before the collision was ready. Pulse it once now and again whenever
      // the bot is back on the ground.
      const pulseJump = () => {
        if (!jump) return;
        set('jump', true);
        // Swimming needs continuous upward input on every physics tick.
        // A single queued land jump sinks as soon as the player leaves shore.
        if (!allowWater) set('jump', false);
      };
      pulseJump();
      if (sprint) set('sprint', true);
      if (sneak) set('sneak', true);
      let remaining = ticks;
      const prior = this._swimSurface;
      let lastBreath = prior?.bot === bot && prior.dimension === bot.game?.dimension &&
        Date.now() - prior.at < 10000 && prior.pos.distanceTo(start) < 6 ? prior.pos : null;
      while (remaining > 0 && !args.signal?.aborted) {
        if (bot.health === 0 || !bot.entity) {
          safetyAbort = { reason: 'DEATH', message: 'Movement ended on death' };
          break;
        }
        if (allowWater && jump && bot.entity.isInWater) {
          const feet = bot.entity.position.floored();
          const head = bot.blockAt(feet.offset(0, 1, 0));
          const overhead = bot.blockAt(feet.offset(0, 2, 0));
          if (head && isAirBlockName(head) && overhead && isAirBlockName(overhead)) {
            lastBreath = bot.entity.position.clone();
            this._swimSurface = { bot, pos: lastBreath, dimension: bot.game?.dimension, at: Date.now() };
          }
          // A swimmer can glide underneath a frozen surface and remain
          // trapped there even with jump held. Stop before oxygen runs out.
          if (isWaterBlockName(head) && overhead?.boundingBox === 'block') {
            safetyAbort = { reason: 'DANGER_DROWNING', message: 'Blocked surface above swimmer' };
            break;
          }
        }
        const slice = Math.min(2, remaining);
        await this._waitTicks(slice);
        remaining -= slice;
        if (args.signal?.aborted) break;
        if (jump && bot.entity?.onGround && remaining > 0) pulseJump();
        const feet = bot.entity?.position?.floored?.();
        const feetBlock = feet ? bot.blockAt(feet) : null;
        const headBlock = feet ? bot.blockAt(feet.offset(0, 1, 0)) : null;
        const water = Boolean(bot.entity?.isInWater)
          || isWaterBlockName(feetBlock?.name)
          || isWaterBlockName(headBlock?.name);
        const lava = ['lava', 'flowing_lava'].includes(String(feetBlock?.name || '').toLowerCase())
          || ['lava', 'flowing_lava'].includes(String(headBlock?.name || '').toLowerCase())
          || Boolean(bot.entity?.isInLava);
        if (lava) {
          safetyAbort = { reason: 'DANGER_LAVA', message: 'Movement stopped after entering lava', details: { feetBlock: feetBlock?.name || null, headBlock: headBlock?.name || null } };
          break;
        }
        const ridingVehicle = Boolean(bot.vehicle);
        const allowWaterHere = allowWater || ridingVehicle;
        if (water && allowWaterHere && Number.isFinite(bot.oxygenLevel) && bot.oxygenLevel <= 8) {
          safetyAbort = { reason: 'DANGER_DROWNING', message: 'Low oxygen; stop horizontal movement and surface', details: { oxygen: bot.oxygenLevel } };
          break;
        }
        if (water && !allowWaterHere) {
          safetyAbort = { reason: 'DANGER_DROWNING', message: 'Movement stopped after entering water', details: { feetBlock: feetBlock?.name || null, headBlock: headBlock?.name || null, allowWater } };
          break;
        }
        if (!emergencyEscape && typeof bot.health === 'number' && bot.health > 0 && bot.health <= DANGER_HEALTH) {
          safetyAbort = { reason: 'DANGER_LOW_HEALTH', message: 'Movement stopped at critically low health', details: { health: bot.health } };
          break;
        }
      }
      if (allowWater && safetyAbort?.reason === 'DANGER_DROWNING' && bot.health !== 0 && bot.entity) {
        for (const key of ['forward','back','left','right','sneak','sprint']) set(key, false);
        set('jump', true);
        const findOpenSurface = (origin) => {
          const base = origin?.floored?.();
          if (!base || typeof base.offset !== 'function') return null;
          let best = null;
          let bestDist = Infinity;
          for (let dx = -4; dx <= 4; dx++) {
            for (let dz = -4; dz <= 4; dz++) {
              if (dx === 0 && dz === 0) continue;
              for (let dy = 0; dy <= 2; dy++) {
                const feet = base.offset(dx, dy, dz);
                const feetB = bot.blockAt(feet);
                const headB = bot.blockAt(feet.offset(0, 1, 0));
                const overB = bot.blockAt(feet.offset(0, 2, 0));
                if (!feetB || !headB || !overB) continue;
                if (isLavaBlockName(feetB.name) || isLavaBlockName(headB.name)) continue;
                if (feetB.boundingBox === 'block') continue;
                if (!isAirBlockName(headB) || !isAirBlockName(overB)) continue;
                const dist = Math.hypot(dx, dy, dz);
                if (dist < bestDist) {
                  bestDist = dist;
                  best = feet.offset(0.5, 0, 0.5);
                }
              }
            }
          }
          return best;
        };
        const curPos = bot.entity.position;
        const usableLastBreath = lastBreath && Math.hypot(lastBreath.x - curPos.x, lastBreath.z - curPos.z) > 0.45 ? lastBreath : null;
        const retreat = usableLastBreath || findOpenSurface(curPos) || start;
        for (let n = 0; n < 30 && !args.signal?.aborted && bot.entity && bot.health !== 0; n++) {
          const p = bot.entity.position;
          const dx = retreat.x - p.x, dz = retreat.z - p.z;
          const reverse = Math.hypot(dx, dz) > 0.45 && isWaterBlockName(bot.blockAt(p.floored().offset(0, 1, 0)));
          if (reverse) await this.look({ yaw: Math.atan2(-dx, dz) * 180 / Math.PI, pitch: 0 });
          set('forward', reverse);
          await this._waitTicks(2);
          if (!bot.entity || (bot.oxygenLevel > 8 && (!bot.entity.isInWater ||
              isAirBlockName(bot.blockAt(bot.entity.position.floored().offset(0, 1, 0)))))) break;
        }
      }
    } finally {
      for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
        try {
          bot.setControlState(c, false);
        } catch {
          /* ignore */
        }
      }
    }
    const end = bot.entity?.position?.clone() || start;
    const healthAfter = bot.health ?? null;
    const endPos = posObj(end);
    const startPos = posObj(start);
    if (safetyAbort) {
      return {
        ok: false,
        backend: 'mineflayer',
        ticks, durationMs, controls, allowWater,
        aborted: true,
        ...safetyAbort,
        start: startPos,
        end: endPos,
        position: endPos,
        healthBefore,
        healthAfter,
        state: this.state(),
      };
    }
    return {
      ok: true,
      backend: 'mineflayer',
      ticks, durationMs, controls, allowWater,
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

  _digFace(bot, target) {
    const center = target.offset(0.5, 0.5, 0.5);
    try {
      this._checkLineOfSight(bot, center, [target]);
      return undefined;
    } catch (error) {
      if (error.details?.reason !== 'LINE_OF_SIGHT_BLOCKED' || !bot.world?.raycast) throw error;
      // The near face of an upper or lower tread may be exposed even when
      // the centre ray intersects another block. Require a real first hit.
      const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0);
      for (const axis of ['x', 'z', 'y']) {
        const d = eye[axis] - center[axis];
        if (Math.abs(d) <= 0.5) continue;
        const face = new Vec3(0, 0, 0);
        face[axis] = Math.sign(d);
        const delta = center.plus(face.scaled(0.5)).minus(eye);
        const reach = delta.norm();
        if (reach > MAX_REACH) continue;
        const hit = bot.world.raycast(eye, delta.normalize(), reach + 0.01);
        if (hit?.position?.equals(target)) return face;
      }
      throw error;
    }
  }

  _checkLineOfSight(bot, target, allowed = []) {
    const eye = bot.entity.position.offset(0, bot.entity.height ? bot.entity.height * 0.85 : 1.62, 0);
    const delta = target.minus(eye);
    const distance = eye.distanceTo(target);
    const steps = Math.max(1, Math.ceil(distance / 0.2));
    const allowedKeys = new Set(allowed.map((p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`));
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const p = eye.plus(delta.scaled(t));
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      if (allowedKeys.has(key)) continue;
      const block = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), false);
      // Mineflayer reports an open two-block door with a full block bounding
      // box on this NeoForge server.  Its state is still passable, so do not
      // mistake an open door for a wall while approaching the next block.
      if (block && /_door$/i.test(String(block.name || ''))) {
        let props = null;
        try {
          props = typeof block.getProperties === 'function' ? block.getProperties() : block.properties;
        } catch {
          props = block.properties;
        }
        if (props?.open === true || props?.open === 'true') continue;
      }
      if (block && block.boundingBox === 'block') {
        throw new AgentError(CODES.ACTION_FAILED, `Target is occluded by ${block.name} at (${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)})`, {
          reason: 'LINE_OF_SIGHT_BLOCKED',
          blocker: { name: block.name, x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) },
        });
      }
    }
    return true;
  }

  _blockVec(x, y, z) {
    if (![x, y, z].every((v) => Number.isFinite(Number(v)))) throw new AgentError(CODES.INVALID_ARGS, 'x, y and z must be numbers');
    return new Vec3(Math.floor(Number(x)), Math.floor(Number(y)), Math.floor(Number(z)));
  }

  /**
   * Final pre-dig guard for every protocol dig request (navigator, skills and
   * mc_interact alike). It selects by block material/harvest metadata and
   * switches off a held blade/tool that does not improve this block, rather
   * than silently wearing it while digging dirt or plants.
   */
  async _ensureAutoDigTool(bot, block) {
    if (this.nav?.config?.autoTool === false) return null;
    if (!block || !bot?.registry || typeof bot.inventory?.items !== 'function' || typeof bot.equip !== 'function') return null;
    const registry = bot.registry;
    const moddedTools = bot._moddedRegistry?.tools || null;
    const ctx = { registry, moddedTools };
    const inventory = {
      items: bot.inventory.items(),
      mainHand: bot.heldItem ? { name: bot.heldItem.name, maxDurability: bot.heldItem.maxDurability } : null,
      selectedSlot: bot.quickBarSlot,
    };
    const plan = planDigTool({
      block,
      inventory,
      registry,
      moddedTools,
      harvest: false,
      preserveRequiredHeldWeapon: true,
    });
    if (plan.selectedName) {
      if (!plan.needsEquip) return { tool: plan.selectedName };
      const item = bot.inventory.items().find((it) => normalizeItemName(it?.name) === plan.selectedName);
      if (!item) throw new AgentError(CODES.ACTION_FAILED, `No inventory stack for ${plan.selectedName}`, { reason: 'TOOL_NOT_FOUND', item: plan.selectedName });
      try {
        await bot.equip(item, 'hand');
      } catch (error) {
        throw new AgentError(CODES.ACTION_FAILED, `Could not equip ${plan.selectedName} for ${block.name}: ${error.message}`, { reason: 'EQUIP_FAILED', item: plan.selectedName, block: block.name });
      }
      let heldName = '';
      for (let attempt = 0; attempt < 4; attempt++) {
        await this._waitTicks(1).catch(() => {});
        bot.updateHeldItem?.();
        heldName = normalizeItemName(bot.heldItem?.name || '');
        if (heldName === plan.selectedName) return { tool: plan.selectedName };
      }
      throw new AgentError(CODES.ACTION_FAILED, `Equipped ${plan.selectedName} for ${block.name} was not confirmed`, {
        reason: 'EQUIP_NOT_CONFIRMED', requested: plan.selectedName, held: heldName || null, block: block.name,
      });
    }
    if (plan.needsUnequip) {
      const slots = bot.inventory?.slots || [];
      let safeSlot = -1;
      for (let quick = 0; quick < 9; quick++) {
        const item = slots[36 + quick];
        if (!item) {
          safeSlot = quick;
          break;
        }
        if (safeSlot < 0 && !isDurabilityItem(item, ctx)) safeSlot = quick;
      }
      if (safeSlot < 0 || typeof bot.setQuickBarSlot !== 'function') {
        throw new AgentError(CODES.ACTION_FAILED, `No safe bare-hand slot for ${block.name}; refusing to dig with ${plan.heldName}`, {
          reason: 'BARE_HAND_UNAVAILABLE', block: block.name, held: plan.heldName,
        });
      }
      bot.setQuickBarSlot(safeSlot);
      const heldAfter = bot.heldItem;
      if (heldAfter && isDurabilityItem(heldAfter, ctx)) {
        throw new AgentError(CODES.ACTION_FAILED, `Bare-hand slot switch for ${block.name} was not confirmed`, {
          reason: 'BARE_HAND_NOT_CONFIRMED', block: block.name, held: normalizeItemName(heldAfter.name || '') || null,
        });
      }
      return { tool: 'bare_hand' };
    }
    return { tool: 'bare_hand' };
  }

  async interact(args = {}) {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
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
        const isDoor = /_door$/i.test(String(block.name || ''));
        const hitPoint = isDoor ? target.offset(0.5, 0.25, 0.5) : target.offset(0.5, 0.5, 0.5);
        const dist = this._checkReach(bot, hitPoint);
        if (isDoor) await bot.lookAt(hitPoint, true).catch(() => {});
        // A closed two-block door naturally has its upper half in the same
        // sight line. The clicked lower half is the intended interaction
        // target, so the generic voxel ray check would reject a valid door
        // click when the wall behind it is solid.
        if (!isDoor) this._checkLineOfSight(bot, hitPoint, [target]);
        const faceMap = { up: new Vec3(0, 1, 0), down: new Vec3(0, -1, 0), north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1), east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0) };
        const faceVec = typeof args.face === 'string' ? faceMap[args.face.toLowerCase()] : Array.isArray(args.face) ? new Vec3(...args.face) : undefined;
        const heldBefore = normalizeItemName(bot.heldItem?.name || '');
        const isFluidContainer = heldBefore === 'bucket' || heldBefore === 'glass_bottle';
        const isCollectibleFluid = isWaterBlockName(block.name) || (heldBefore === 'bucket' && (isLavaBlockName(block.name) || normalizeItemName(block.name) === 'powder_snow'));
        const fillingContainer = isFluidContainer && isCollectibleFluid;
        try {
          await bot.activateBlock(block, faceVec);
        } catch (error) {
          throw new AgentError(CODES.ACTION_FAILED, `Could not interact with ${block.name}: ${error.message}`, { reason: 'INTERACTION_REJECTED', block: block.name, target: posObj(target) });
        }
        await this._waitTicks(4);
        // Fluid-container use needs an inventory post-condition. Retry once
        // with a centered hit point, then fail loudly if the held item did not
        // change from the empty container.
        if (fillingContainer && normalizeItemName(bot.heldItem?.name || '') === heldBefore) {
          await bot.lookAt(hitPoint, true).catch(() => {});
          bot.activateItem();
          await this._waitTicks(4);
        }
        const heldAfterInteraction = normalizeItemName(bot.heldItem?.name || '');
        const containerFilled = fillingContainer && heldAfterInteraction !== heldBefore;
        if (fillingContainer && !containerFilled) {
          throw new AgentError(CODES.ACTION_FAILED, 'Fluid container interaction was not confirmed by the inventory state', {
            reason: 'BUCKET_FILL_NOT_CONFIRMED',
            block: block.name,
            target: posObj(target),
            heldItem: itemObj(bot.heldItem, bot.registry),
          });
        }
        const after = bot.blockAt(target);
        let afterProperties = null;
        try {
          afterProperties = typeof after?.getProperties === 'function' ? after.getProperties() : (after?.properties || null);
        } catch {
          afterProperties = after?.properties || null;
        }
        return {
          backend: 'mineflayer', action, used: true, target: posObj(target), block: block.name, distance: r3(dist),
          blockAfter: after?.name || null,
          properties: afterProperties,
          ...(isOpenableBlock(block) ? { opened: afterProperties?.open === true || afterProperties?.open === 'true' } : {}),
          ...(fillingContainer ? { filled: containerFilled, heldItemAfter: itemObj(bot.heldItem, bot.registry) } : {}),
          screen: await this.screen(), container: await this.container(), state: this.state(),
        };
      }
      case 'dig_block':
      case 'break_block': {
        const target = this._blockVec(args.x, args.y, args.z);
        const block = bot.blockAt(target);
        if (!block) throw new AgentError(CODES.ACTION_FAILED, `Block at ${target} is not loaded`);
        if (block.name === 'air' || block.name === 'cave_air') throw new AgentError(CODES.ACTION_FAILED, `Block at ${target} is already air`);
        const dist = this._checkReach(bot, target.offset(0.5, 0.5, 0.5));
        const face = this._digFace(bot, target);
        if (args.expectedBlock && normalizeItemName(block.name) !== normalizeItemName(args.expectedBlock)) {
          throw new AgentError(CODES.ACTION_FAILED, 'Dig target changed since planning', { reason: 'TARGET_CHANGED', actual: block.name });
        }
        await this._ensureAutoDigTool(bot, block);
        const t0 = Date.now();
        const timeoutMs = clampInt(args.timeoutMs, 500, 60000, 30000);
        if (!await finishWithin(bot.dig(block, true, face), timeoutMs)) {
          bot.stopDigging?.();
          throw new AgentError(CODES.TIMEOUT, `dig_block timed out after ${timeoutMs}ms`);
        }
        await this._waitTicks(1).catch(() => {});
        const after = bot.blockAt(target);
        const broken = !!after && after.name !== block.name;
        return { ok: broken, backend: 'mineflayer', action, broken, blockBefore: block.name, blockAfter: after?.name ?? null, target: posObj(target), distance: r3(dist), elapsedMs: Date.now() - t0, state: this.state() };
      }
      case 'place_block': {
        const target = this._blockVec(args.x, args.y, args.z);
        const faceName = String(args.face || 'up');
        const faceMap = { up: new Vec3(0, 1, 0), down: new Vec3(0, -1, 0), north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1), east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0) };
        const faceVec = faceMap[faceName];
        if (!faceVec) throw new AgentError(CODES.INVALID_ARGS, `face must be one of ${Object.keys(faceMap).join(', ')}`);
        const reference = bot.blockAt(target.minus(faceVec));
        const dest = bot.blockAt(target);
        if (!reference || isAirBlockName(reference) || isLiquidBlockName(reference) || isReplaceableBlock(reference)) {
          throw new AgentError(CODES.ACTION_FAILED, `Support block at ${target.minus(faceVec)} is missing or non-solid (${reference?.name || 'air'})`, {
            reason: 'SUPPORT_BLOCK_MISSING',
            support: posObj(target.minus(faceVec)),
            supportBlock: reference?.name || null,
          });
        }
        if (dest && !isReplaceableBlock(dest)) {
          throw new AgentError(CODES.ACTION_FAILED, `Target at ${target} is occupied by ${dest.name}`, {
            reason: 'TARGET_OCCUPIED',
            target: posObj(target),
            occupant: dest.name,
          });
        }
        if (!bot.heldItem) throw new AgentError(CODES.ACTION_FAILED, 'No block item held in main hand');
        const heldBeforeName = normalizeItemName(bot.heldItem.name || '');
        if (doesBlockCollideOnPlacement(heldBeforeName)) {
          const footprint = placementFootprint(target, heldBeforeName, args.facing);
          if (playerOverlapsFootprint(bot.entity.position, footprint)) {
            throw new AgentError(CODES.ACTION_FAILED, `Cannot place ${heldBeforeName || 'block'} at ${target}: player overlaps placement footprint`, {
              reason: 'PLACEMENT_OVERLAPS_PLAYER',
              target: posObj(target),
              footprint,
              playerPosition: posObj(bot.entity.position),
            });
          }
        }
        const destBeforeName = normalizeItemName(dest?.name || 'air');
        const destBeforeStateId = Number.isInteger(dest?.stateId) ? dest.stateId : null;
        // Aim at the lower part of the destination.  A valid block placed
        // beneath a solid upper wall block used to look occluded because the
        // center ray crossed that upper block first.
        const hitPoint = target.offset(0.5, 0.25, 0.5);
        this._checkReach(bot, hitPoint);
        this._checkLineOfSight(bot, hitPoint, [target, target.minus(faceVec)]);
        await bot.placeBlock(reference, faceVec);
        await this._waitTicks(2);
        const after = bot.blockAt(target);
        const afterName = normalizeItemName(after?.name || 'air');
        const placed = Boolean(
          after
          && !isAirBlockName(after)
          && (afterName !== destBeforeName
            || (destBeforeStateId !== null && Number.isInteger(after.stateId) && after.stateId !== destBeforeStateId))
        );
        return { ok: placed, backend: 'mineflayer', action, placed, target: posObj(target), face: faceName, blockBefore: destBeforeName, blockAfter: after?.name ?? null, heldItemAfter: itemObj(bot.heldItem, bot.registry), state: this.state() };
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
      case 'mount': {
        const radius = clampInt(args.radius, 1, 16, 6);
        let ent;
        if (args.entityId !== undefined || args.type || args.name) {
          ent = this._findEntity(bot, { entityId: args.entityId, type: args.type, name: args.name, radius });
        } else {
          // Default to nearest rideable vehicle entity (boat, raft, minecart, horse, etc.)
          const origin = bot.entity.position;
          const candidates = Object.values(bot.entities || {})
            .filter((e) => e && e !== bot.entity && e.position)
            .filter((e) => {
              const n = normalizeItemName(e.name || e.displayName || '');
              return /(?:^|_)(?:boat|raft|minecart)$/.test(n) || ['horse', 'donkey', 'mule', 'camel', 'strider', 'pig'].includes(n);
            })
            .map((e) => ({ e, d: e.position.distanceTo(origin) }))
            .filter(({ d }) => d <= radius)
            .sort((a, b) => a.d - b.d);
          ent = candidates[0]?.e;
          if (!ent) {
            throw new AgentError(CODES.ACTION_FAILED, `No rideable vehicle entity found within ${radius} blocks`, { reason: 'VEHICLE_NOT_FOUND', radius });
          }
        }
        const dist = bot.entity.position.distanceTo(ent.position);
        if (dist > 5.5) {
          throw new AgentError(CODES.ACTION_FAILED, `Vehicle ${ent.name || ent.type} is ${r3(dist)} blocks away; move closer before mounting`, { reason: 'OUT_OF_REACH', distance: r3(dist) });
        }
        await bot.lookAt(ent.position.offset(0, (ent.height || 0.6) * 0.5, 0), true).catch(() => {});
        await bot.mount(ent);
        await this._waitTicks(2);
        const mounted = Boolean(bot.vehicle);
        return {
          ok: mounted,
          backend: 'mineflayer',
          action,
          mounted,
          entity: { id: ent.id, type: ent.type ?? ent.kind ?? null, name: ent.name ?? null, position: posObj(ent.position) },
          vehicle: this.state().vehicle,
          state: this.state(),
        };
      }
      case 'dismount': {
        if (!bot.vehicle) {
          return { ok: true, backend: 'mineflayer', action, dismounted: false, alreadyDismounted: true, state: this.state() };
        }
        const previous = this.state().vehicle;
        await bot.dismount();
        await this._waitTicks(2);
        const dismounted = !bot.vehicle;
        return { ok: dismounted, backend: 'mineflayer', action, dismounted, previousVehicle: previous, state: this.state() };
      }
      case 'switch_hotbar': {
        const slot = clampInt(args.slot, 0, 8, 0);
        bot.setQuickBarSlot(slot);
        await this._waitTicks(1);
        return { backend: 'mineflayer', action, slot, heldItem: itemObj(bot.heldItem, bot.registry), state: this.state() };
      }
      case 'respawn': {
        bot.respawn();
        await this._waitTicks(3).catch(() => {});
        return { backend: 'mineflayer', action, respawned: true, state: this.state() };
      }
      case 'drop_item': {
        const item = bot.heldItem;
        if (!item) throw new AgentError(CODES.ACTION_FAILED, 'No item held to drop');
        const hasCount = args.count !== undefined && args.count !== null && args.count !== '';
        const all = args.all === true && !hasCount;
        const itemName = normalizeItemName(item.name || bot.registry?.items?.[item.type]?.name || '');
        const beforeInv = this._inventorySnapshot();
        const beforeCount = Number.isFinite(Number(beforeInv.counts?.[itemName]))
          ? Number(beforeInv.counts[itemName])
          : (Number(item.count) || 0);
        let droppedCount;
        if (all) {
          droppedCount = Number(item.count) || beforeCount;
          await bot.tossStack(item);
        } else {
          const requested = hasCount ? clampInt(args.count, 1, 2304, 1) : 1;
          const available = Math.max(beforeCount, Number(item.count) || 0);
          droppedCount = Math.min(requested, available);
          if (droppedCount <= 0) throw new AgentError(CODES.ACTION_FAILED, `No ${itemName || 'held item'} left to drop`);
          await bot.toss(item.type, item.metadata ?? null, droppedCount);
        }
        await this._waitTicks(2);
        const afterInv = this._inventorySnapshot();
        const afterCount = Number.isFinite(Number(afterInv.counts?.[itemName]))
          ? Number(afterInv.counts[itemName])
          : Math.max(0, beforeCount - droppedCount);
        const observedDropped = Math.max(0, beforeCount - afterCount);
        if (observedDropped > 0) droppedCount = observedDropped;
        return {
          backend: 'mineflayer',
          action,
          dropped: true,
          all,
          count: droppedCount,
          droppedCount,
          itemBefore: itemObj(item, bot.registry),
          heldItemAfter: itemObj(bot.heldItem, bot.registry),
          state: this.state(),
        };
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
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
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
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    throw new AgentError(CODES.UNSUPPORTED_BY_MODE, 'Mineflayer protocol bots have no GUI text fields. Use mc_chat to send chat or /commands.', { mode: this.mode, backend: 'mineflayer', capability: 'setText', supported: false });
  }

  async pressKey() {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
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

  get navigationRegistry() {
    return this.bot?.registry;
  }

  _checkNavigationSession() {
    this._requireInWorld();
  }

  async digWithStance({ signal, ...args }) {
    const bot = this._requireInWorld();
    const previous = !!bot.getControlState('sneak');
    try {
      if (!previous) {
        bot.setControlState('sneak', true);
        await this._waitTicks(1);
      }
      if (signal.aborted || this.bot !== bot) throw new AgentError(CODES.CANCELLED, 'Harvest interrupted');
      return await this.interact(args);
    } finally {
      if (!previous) bot.setControlState('sneak', false);
    }
  }

  async releaseNavigationControls() {
    this.bot?.clearControlStates?.();
    this.bot?.stopDigging?.();
  }

  async disconnect() {
    const bot = this.bot;
    if (!bot) {
      await this.nav?.dispose?.();
      this.nav = null;
      this.connected = false;
      this.inWorld = false;
      return { disconnected: true, wasConnected: false };
    }
    const wasConnected = this.connected;
    this.connected = false;
    this.inWorld = false;
    try {
      await this.nav?.dispose?.();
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
    this.protocolDiagnostics?.dispose?.();
    this.protocolDiagnostics = null;
    this.keepAliveWatchdog?.dispose?.();
    this.keepAliveWatchdog = null;
    this.moddedRegistry = null;
    clearDynamicModdedMetadata();
    clearDynamicLocalization();
    return { backend: this.name, disconnected: true, wasConnected, username: this.username };
  }
}
