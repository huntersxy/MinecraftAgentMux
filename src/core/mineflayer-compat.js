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

/** Resolve the play clientbound `declare_recipes` packet id for a version (or null). */
export function declareRecipesPacketId(version) {
  if (recipePacketIds.has(version)) return recipePacketIds.get(version);
  let id = null;
  try {
    const data = minecraftData(version);
    const mappings = data?.protocol?.play?.toClient?.types?.packet?.[1]?.[0]?.type?.[1]?.mappings;
    if (mappings && typeof mappings === 'object') {
      for (const [key, name] of Object.entries(mappings)) {
        if (name === 'declare_recipes') {
          const n = Number(key);
          if (Number.isInteger(n) && n >= 0 && n < 128) id = n;
          break;
        }
      }
    }
  } catch {
    id = null;
  }
  recipePacketIds.set(version, id);
  return id;
}

export function installRecipePacketBypass(client, { enabled = true } = {}) {
  if (installs.has(client)) {
    const current = installs.get(client);
    current.setEnabled(enabled);
    return current;
  }
  const parsers = new Map();
  let active = Boolean(enabled);
  let disposed = false;
  let skippedPackets = 0;
  const attach = () => {
    if (disposed || client.state !== 'play') return;
    if (declareRecipesPacketId(client.version) === null) return;
    const parser = client.deserializer;
    if (!parser || typeof parser._transform !== 'function') throw new Error('Unsupported Minecraft packet parser');
    if (parsers.has(parser)) return;
    const original = parser._transform;
    function transform(chunk, encoding, callback) {
      const packetId = declareRecipesPacketId(client.version);
      if (active && client.state === 'play' && packetId !== null && Buffer.isBuffer(chunk) && chunk.length > 0 && chunk[0] === packetId) {
        skippedPackets++;
        callback();
        return;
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
    get packetId() {
      return declareRecipesPacketId(client.version);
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
