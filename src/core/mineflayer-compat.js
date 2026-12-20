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
