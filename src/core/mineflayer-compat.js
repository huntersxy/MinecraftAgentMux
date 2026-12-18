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

const installs = new WeakMap();
const recipePacketIds = new Map();
const unlockPacketIds = new Map();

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
