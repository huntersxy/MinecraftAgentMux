/**
 * Client-side protocol compatibility for servers that send a `declare_recipes`
 * packet Mineflayer's static ProtoDef schema cannot decode.
 *
 * - Paper/Purpur/Spigot 1.20.6 (ported from the Mineflayer client compatibility
 *   module documented by the Qiandengji project, jcs130/minecraft-ai-friend
 *   paper/ops/mineflayer-client-compat.mjs): packet id 0x77.
 * - Modded NeoForge 1.21.1 (e.g. the 19-mod playground server): modded recipe
 *   serializers are encoded as varint serializer ids that minecraft-data does
 *   not map, so decoding the large declare_recipes frame misaligns and throws
 *   ("Read error for undefined : array size is abnormally large").
 *
 * This module drops only that complete frame before ProtoDef parses it; local
 * recipe data stays available, server recipe synchronization is skipped. Other
 * packet errors remain visible and no global protocol schema is modified.
 */
import minecraftData from 'minecraft-data';
import protoDef from 'protodef';

const installs = new WeakMap();
const recipePacketIds = new Map();
const unlockPacketIds = new Map();
const recipeReaders = new WeakMap();

// minecraft-data 3.120.0 lists a removed banner recipe at serializer ID 11
// in 1.21.1. Smelting is actually ID 15. Compile just the corrected packet
// reader once, without modifying the process-wide minecraft-protocol schema.
function recipeReader(proto) {
  if (recipeReaders.has(proto)) return recipeReaders.get(proto);
  const schema = structuredClone(minecraftData('1.21.1').protocol.play.toClient.types.packet_declare_recipes);
  const fields = schema[1].find((field) => field.name === 'recipes')?.type[1]?.type[1];
  const mapper = fields?.find((field) => field.name === 'type')?.type[1];
  if (mapper?.mappings?.[11] !== 'minecraft:crafting_special_banneraddpattern' ||
      mapper.mappings[16] !== 'minecraft:smelting') return null;
  const ids = Object.values(mapper.mappings);
  ids.splice(11, 1);
  mapper.mappings = Object.fromEntries(ids.entries());
  const reader = new protoDef.Compiler.ProtoDefCompiler().readCompiler;
  for (const key of ['string', 'Slot', 'ingredient', 'minecraft_smelting_format', 'minecraft_simple_recipe_format']) {
    if (typeof proto.readCtx?.[key] !== 'function') return null;
    reader.addNativeType(key, proto.readCtx[key]);
  }
  reader.addTypesToCompile({ packet_declare_recipes: schema });
  const read = reader.compile(reader.generate()).packet_declare_recipes;
  recipeReaders.set(proto, read);
  return read;
}

export function installRecipeDecoder(client) {
  if (client?.version !== '1.21.1') return;
  const id = declareRecipesPacketId(client.version);
  if (id === null) return;
  let attached;
  const attach = () => {
    const parser = client.deserializer;
    if (client.state !== 'play' || !parser?.proto || attached === parser) return;
    const read = recipeReader(parser.proto);
    if (!read) return;
    attached = parser;
    const parse = parser.parsePacketBuffer;
    parser.parsePacketBuffer = function (buf) {
      if (buf[0] === id) {
        try {
          const { size, value } = read(buf, 1);
          if (size + 1 === buf.length) {
            return { data: { name: 'declare_recipes', params: value }, metadata: { size: buf.length }, buffer: buf, fullBuffer: buf };
          }
        } catch {
          // Unknown/custom serializers must fall through to the normal error handling.
        }
      }
      return parse.call(this, buf);
    };
  };
  client.on('state', attach);
  client.once('end', () => client.off('state', attach));
  attach();
}

function lookupPlayClientPacketId(version, packetName, cache) {
  if (cache.has(version)) return cache.get(version);
  let id = null;
  try {
    const data = minecraftData(version);
    const mappings = data?.protocol?.play?.toClient?.types?.packet?.[1]?.[0]?.type?.[1]?.mappings;
    if (mappings && typeof mappings === 'object') {
      for (const [key, name] of Object.entries(mappings)) {
        if (name === packetName) {
          const n = Number(key);
          if (Number.isInteger(n) && n >= 0 && n < 128) id = n;
          break;
        }
      }
    }
  } catch {
    id = null;
  }
  cache.set(version, id);
  return id;
}

/** Resolve the play clientbound `declare_recipes` packet id for a version (or null). */
export function declareRecipesPacketId(version) {
  return lookupPlayClientPacketId(version, 'declare_recipes', recipePacketIds);
}

/** Resolve the play clientbound `unlock_recipes` packet id for a version (or null). */
export function unlockRecipesPacketId(version) {
  return lookupPlayClientPacketId(version, 'unlock_recipes', unlockPacketIds);
}

export function installRecipePacketBypass(client, { enabled = true, dropUnlockRecipes = true } = {}) {
  if (installs.has(client)) {
    const current = installs.get(client);
    current.setEnabled(enabled);
    return current;
  }
  const parsers = new Map();
  let active = Boolean(enabled);
  let disposed = false;
  let skippedPackets = 0;
  const skippedByName = { declare_recipes: 0, unlock_recipes: 0 };
  const attach = () => {
    if (disposed || client.state !== 'play') return;
    const decId = declareRecipesPacketId(client.version);
    const unlId = dropUnlockRecipes ? unlockRecipesPacketId(client.version) : null;
    if (decId === null && unlId === null) return;
    const parser = client.deserializer;
    if (!parser || typeof parser._transform !== 'function') throw new Error('Unsupported Minecraft packet parser');
    if (parsers.has(parser)) return;
    const original = parser._transform;
    function transform(chunk, encoding, callback) {
      if (active && client.state === 'play' && Buffer.isBuffer(chunk) && chunk.length > 0) {
        const firstByte = chunk[0];
        if (decId !== null && firstByte === decId) {
          skippedPackets++;
          skippedByName.declare_recipes++;
          callback();
          return;
        }
        if (unlId !== null && firstByte === unlId) {
          skippedPackets++;
          skippedByName.unlock_recipes++;
          callback();
          return;
        }
      }
      return original.call(this, chunk, encoding, callback);
    }
    parsers.set(parser, { original, transform });
    parser._transform = transform;
  };
  const control = {
    setEnabled(value) {
      active = Boolean(value);
    },
    get enabled() {
      return active && !disposed;
    },
    get skippedPackets() {
      return skippedPackets;
    },
    get skippedByName() {
      return { ...skippedByName };
    },
    get packetId() {
      return declareRecipesPacketId(client.version);
    },
    get packetIds() {
      const out = [];
      const d = declareRecipesPacketId(client.version);
      const u = dropUnlockRecipes ? unlockRecipesPacketId(client.version) : null;
      if (d !== null) out.push(d);
      if (u !== null) out.push(u);
      return out;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      client.off('state', attach);
      client.off('end', control.dispose);
      for (const [parser, { original, transform }] of parsers) {
        if (parser._transform === transform) parser._transform = original;
      }
      parsers.clear();
      installs.delete(client);
    },
  };
  client.on('state', attach);
  client.once('end', control.dispose);
  installs.set(client, control);
  attach();
  return control;
}

/**
 * Modded-server block physics & pathfinder compatibility for Mineflayer.
 *
 * On modded NeoForge/Forge servers, chunk sections contain custom block stateIds
 * beyond vanilla minecraft-data's palette. prismarine-block maps unknown stateIds
 * to `{ type: undefined, name: '', boundingBox: 'empty', shapes: [] }`, causing
 * prismarine-physics to fall through modded ground blocks every tick while the
 * server rubberbands the bot back (`onGround: false` forever, breaking pathing/jumping).
 *
 * Wrapping `bot.blockAt` to treat unknown non-zero stateIds as solid non-diggable
 * blocks fixes ground collisions, jumping, and pathfinder obstacle avoidance on
 * modded servers without touching vanilla blocks (air has stateId === 0).
 */
export function installModdedBlockCompat(bot) {
  if (!bot || typeof bot.blockAt !== 'function' || bot._mcAgentModdedBlockCompat) return null;
  const origBlockAt = bot.blockAt.bind(bot);
  let patchedReads = 0;
  bot.blockAt = (point, extraInfos = true) => {
    const b = origBlockAt(point, extraInfos);
    if (!b) return b;
    if (b.stateId > 0 && (!b.name || b.type === undefined)) {
      patchedReads++;
      b.type = -1;
      b.name = `modded_block_${b.stateId}`;
      b.displayName = `Modded Block #${b.stateId}`;
      b.boundingBox = 'block';
      b.shapes = [[0, 0, 0, 1, 1, 1]];
      b.diggable = false;
    } else if (b.boundingBox === 'block' && (!Array.isArray(b.shapes) || b.shapes.length === 0)) {
      // Ensure dynamically registered solid modded blocks always expose a full-cube collision shape
      b.shapes = [[0, 0, 0, 1, 1, 1]];
    }
    // NeoForge sends open doors with a full-cube bounding box through the
    // vanilla protocol path.  Keep the block state for perception, while
    // making the live physics and pathfinder treat an open door as passable.
    if (/_door$/i.test(String(b.name || ''))) {
      let properties = null;
      try {
        properties = typeof b.getProperties === 'function' ? b.getProperties() : b.properties;
      } catch {
        properties = b.properties;
      }
      if (properties?.open === true || properties?.open === 'true') {
        b.boundingBox = 'empty';
        b.shapes = [];
        b.diggable = false;
      }
    }
    return b;
  };
  const handle = {
    get patchedReads() {
      return patchedReads;
    },
    dispose() {
      bot.blockAt = origBlockAt;
      delete bot._mcAgentModdedBlockCompat;
    },
  };
  bot._mcAgentModdedBlockCompat = handle;
  return handle;
}

const IGNORED_BUILTIN_CHANNELS = new Set([
  'minecraft:register',
  'minecraft:unregister',
  'minecraft:brand',
]);
const MAX_RECORDED_PARSE_ERRORS = 20;

/**
 * Lightweight, version-agnostic protocol diagnostics attached to a Mineflayer client.
 *
 * Tracks play-state packet flow and parse errors so that:
 *  - servers wrapping unnegotiated play packets (e.g. map_chunk / keep_alive / recipes)
 *    inside a custom_payload transport channel are detected generically instead of
 *    manifesting as an unexplained empty world and 30s read timeout;
 *  - non-fatal packet decode errors remain inspectable even when hideErrors is enabled.
 */
export function installProtocolDiagnostics(client, { onTransportWrapperDetected = null } = {}) {
  if (!client || typeof client.on !== 'function') return null;
  let disposed = false;
  let notifiedWrapper = false;
  let mapChunkCount = 0;
  let chunkBatchFinishedCount = 0;
  let keepAliveCount = 0;
  let loginSeen = false;
  const customPayloads = new Map();
  const parseErrors = [];
  let totalParseErrors = 0;
  const wrappedParsers = new Map();

  const suspectedWrapper = () => {
    if (mapChunkCount > 0 || !loginSeen) return null;
    let top = null;
    for (const [channel, stats] of customPayloads) {
      if (IGNORED_BUILTIN_CHANNELS.has(channel)) continue;
      if (!top || stats.bytes > top.bytes || (stats.bytes === top.bytes && stats.count > top.count)) {
        top = { channel, packets: stats.count, bytes: stats.bytes };
      }
    }
    if (!top) return null;
    const chunkMismatch = chunkBatchFinishedCount > 0 && top.packets >= 3;
    const heavyPayloadNoChunks = top.bytes >= 8192 && top.packets >= 3;
    if (!chunkMismatch && !heavyPayloadNoChunks) return null;
    return {
      ...top,
      chunkBatchFinished: chunkBatchFinishedCount,
      mapChunks: mapChunkCount,
    };
  };

  const checkWrapper = () => {
    if (notifiedWrapper || disposed) return;
    const suspect = suspectedWrapper();
    if (!suspect) return;
    notifiedWrapper = true;
    try {
      onTransportWrapperDetected?.(suspect);
    } catch {
      /* diagnostics must never disrupt a connection */
    }
  };

  const onPacket = (data, meta) => {
    if (disposed || meta?.state !== 'play') return;
    const name = meta.name;
    if (name === 'login') {
      loginSeen = true;
    } else if (name === 'map_chunk') {
      mapChunkCount++;
    } else if (name === 'chunk_batch_finished') {
      chunkBatchFinishedCount++;
      checkWrapper();
    } else if (name === 'keep_alive') {
      keepAliveCount++;
    } else if (name === 'custom_payload') {
      const ch = String(data?.channel || 'unknown');
      const len = Buffer.isBuffer(data?.data) ? data.data.length : (data?.data?.byteLength || 0);
      const cur = customPayloads.get(ch) || { count: 0, bytes: 0 };
      cur.count++;
      cur.bytes += len;
      customPayloads.set(ch, cur);
      checkWrapper();
    }
  };

  const attachParser = () => {
    if (disposed || client.state !== 'play') return;
    const parser = client.deserializer;
    if (!parser || typeof parser.parsePacketBuffer !== 'function' || wrappedParsers.has(parser)) return;
    const original = parser.parsePacketBuffer;
    const wrapped = function (buf) {
      try {
        return original.call(this, buf);
      } catch (err) {
        totalParseErrors++;
        if (parseErrors.length >= MAX_RECORDED_PARSE_ERRORS) parseErrors.shift();
        const packetId = Buffer.isBuffer(buf) && buf.length > 0 ? `0x${buf[0].toString(16)}` : null;
        parseErrors.push({
          at: new Date().toISOString(),
          packetId,
          length: Buffer.isBuffer(buf) ? buf.length : null,
          error: String(err?.message || err).slice(0, 240),
          head: Buffer.isBuffer(buf) ? buf.subarray(0, 24).toString('hex') : null,
        });
        throw err;
      }
    };
    wrappedParsers.set(parser, { original, wrapped });
    parser.parsePacketBuffer = wrapped;
  };

  const onState = () => attachParser();

  const summary = () => {
    const topChannels = [...customPayloads.entries()]
      .filter(([ch]) => !IGNORED_BUILTIN_CHANNELS.has(ch))
      .map(([channel, s]) => ({ channel, packets: s.count, bytes: s.bytes }))
      .sort((a, b) => b.bytes - a.bytes || b.packets - a.packets)
      .slice(0, 5);
    return {
      mapChunks: mapChunkCount,
      chunkBatchFinished: chunkBatchFinishedCount,
      keepAlives: keepAliveCount,
      totalParseErrors,
      recentParseErrors: parseErrors.slice(-5),
      topCustomPayloads: topChannels,
      transportWrapperSuspected: suspectedWrapper(),
    };
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    client.off?.('packet', onPacket);
    client.off?.('state', onState);
    client.off?.('end', dispose);
    for (const [parser, { original, wrapped }] of wrappedParsers) {
      if (parser.parsePacketBuffer === wrapped) parser.parsePacketBuffer = original;
    }
    wrappedParsers.clear();
  };

  client.on('packet', onPacket);
  client.on('state', onState);
  client.once?.('end', dispose);
  attachParser();

  return {
    recordParseError(err) {
      totalParseErrors++;
      if (parseErrors.length >= MAX_RECORDED_PARSE_ERRORS) parseErrors.shift();
      parseErrors.push({
        at: new Date().toISOString(),
        packetId: null,
        length: null,
        error: String(err?.message || err).slice(0, 240),
        head: null,
      });
    },
    get transportWrapperSuspected() {
      return suspectedWrapper();
    },
    summary,
    dispose,
  };
}

export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 30000;
export const MIN_KEEP_ALIVE_TIMEOUT_MS = 1000;
export const MAX_KEEP_ALIVE_TIMEOUT_MS = 600000;
export const MAX_AUTO_KEEP_ALIVE_TIMEOUT_MS = 300000;

export function normalizeKeepAliveTimeoutMs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') {
    throw new RangeError(`keepAliveTimeoutMs must be 0 (disable) or an integer in ${MIN_KEEP_ALIVE_TIMEOUT_MS}..${MAX_KEEP_ALIVE_TIMEOUT_MS} ms`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || (n !== 0 && (n < MIN_KEEP_ALIVE_TIMEOUT_MS || n > MAX_KEEP_ALIVE_TIMEOUT_MS))) {
    throw new RangeError(`keepAliveTimeoutMs must be 0 (disable) or an integer in ${MIN_KEEP_ALIVE_TIMEOUT_MS}..${MAX_KEEP_ALIVE_TIMEOUT_MS} ms`);
  }
  return n;
}

/**
 * Replaces minecraft-protocol's fixed keep_alive watchdog (`keepAlive: false`)
 * so that:
 *  - keep_alive packets are always echoed back to the server (including when
 *    the client-side silence timer is disabled with `timeoutMs === 0`);
 *  - explicit `timeoutMs` values (from mc_connect, servers.json, or env) are
 *    honored directly without drift;
 *  - when `timeoutMs` is null (auto mode), the silence timer starts at 30s and
 *    widens upward (capped at `maxAutoTimeoutMs`) when the server's observed
 *    PLAY keep_alive interval exceeds 75% of the base timeout (e.g. servers
 *    running PacketFixer, which raises keepConnectionAlive's 15s constant to
 *    120s and would otherwise trip Mineflayer's 30s timer at 150s).
 */
export function installKeepAliveWatchdog(client, {
  timeoutMs = null,
  baseTimeoutMs = DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  maxAutoTimeoutMs = MAX_AUTO_KEEP_ALIVE_TIMEOUT_MS,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onAdapted = null,
} = {}) {
  if (!client || typeof client.on !== 'function') return null;
  const configured = normalizeKeepAliveTimeoutMs(timeoutMs);
  const autoAdapt = configured === null;
  const initialTimeoutMs = autoAdapt ? Math.max(MIN_KEEP_ALIVE_TIMEOUT_MS, baseTimeoutMs) : configured;
  const cap = Math.max(initialTimeoutMs, maxAutoTimeoutMs);
  let effectiveTimeoutMs = initialTimeoutMs;
  let timer = null;
  let disposed = false;
  let adapted = false;
  let playEnteredAt = client.state === 'play' ? now() : null;
  let lastPlayKeepAliveAt = null;
  let observedIntervalMs = null;

  const stopTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const armTimer = () => {
    stopTimer();
    if (disposed || effectiveTimeoutMs === 0) return;
    const waitMs = effectiveTimeoutMs;
    timer = setTimer(() => {
      timer = null;
      if (disposed || client.ended) return;
      client.emit('error', new Error(`client timed out after ${waitMs} milliseconds`));
      client.end('keepAliveError');
    }, waitMs);
  };

  const maybeAdapt = (intervalMs, reason) => {
    if (!autoAdapt || !Number.isFinite(intervalMs) || intervalMs <= 0) return;
    if (observedIntervalMs === null || intervalMs > observedIntervalMs) {
      observedIntervalMs = intervalMs;
    }
    if (intervalMs <= baseTimeoutMs * 0.75) return;
    const candidate = Math.min(cap, Math.max(effectiveTimeoutMs, Math.ceil(intervalMs * 1.5 + 15000)));
    if (candidate <= effectiveTimeoutMs) return;
    const previousMs = effectiveTimeoutMs;
    effectiveTimeoutMs = candidate;
    adapted = true;
    try {
      onAdapted?.({ previousMs, nextMs: candidate, intervalMs, reason });
    } catch {
      /* callbacks must never disrupt keep_alive handling */
    }
  };

  const onState = (newState) => {
    const st = newState || client.state;
    if (st === 'play' && playEnteredAt === null) {
      playEnteredAt = now();
    }
  };

  const onLogin = () => {
    if (client.state === 'play' && playEnteredAt === null) {
      playEnteredAt = now();
    }
  };

  const onKeepAlive = (packet) => {
    if (disposed) return;
    const ts = now();
    if (client.state === 'play') {
      if (lastPlayKeepAliveAt === null) {
        if (playEnteredAt !== null) maybeAdapt(ts - playEnteredAt, 'initial_play_interval');
      } else {
        maybeAdapt(ts - lastPlayKeepAliveAt, 'play_interval');
      }
      lastPlayKeepAliveAt = ts;
    }
    armTimer();
    if (!client.ended && typeof client.write === 'function') {
      client.write('keep_alive', { keepAliveId: packet.keepAliveId });
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopTimer();
    client.off?.('state', onState);
    client.off?.('login', onLogin);
    client.off?.('keep_alive', onKeepAlive);
    client.off?.('end', dispose);
  };

  client.on('state', onState);
  client.on('login', onLogin);
  client.on('keep_alive', onKeepAlive);
  client.once?.('end', dispose);

  return {
    get configuredTimeoutMs() { return configured; },
    get effectiveTimeoutMs() { return effectiveTimeoutMs; },
    get observedIntervalMs() { return observedIntervalMs; },
    get autoAdapt() { return autoAdapt; },
    get adapted() { return adapted; },
    summary() {
      return {
        configuredTimeoutMs: configured,
        effectiveTimeoutMs,
        observedIntervalMs,
        autoAdapt,
        adapted,
      };
    },
    dispose,
  };
}
