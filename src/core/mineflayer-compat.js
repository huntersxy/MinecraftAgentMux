/**
 * Client-side protocol compatibility for Paper 1.20.6 servers (ported from the
 * Mineflayer client compatibility module documented by the Qiandengji project,
 * jcs130/minecraft-ai-friend paper/ops/mineflayer-client-compat.mjs).
 *
 * Mineflayer 4.39.x / minecraft-protocol 1.68.0 can fail while decoding a large
 * Paper 1.20.6 `declare_recipes` packet (play state, packet 0x77). This module
 * drops only that complete frame before ProtoDef parses it; local recipe data
 * stays available, server recipe synchronization is skipped. Other packet
 * errors remain visible and no global protocol schema is modified.
 */
const installs = new WeakMap();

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
    if (disposed || client.state !== 'play' || client.version !== '1.20.6') return;
    const parser = client.deserializer;
    if (!parser || typeof parser._transform !== 'function') throw new Error('Unsupported Minecraft packet parser');
    if (parsers.has(parser)) return;
    const original = parser._transform;
    function transform(chunk, encoding, callback) {
      if (active && client.state === 'play' && client.version === '1.20.6' && Buffer.isBuffer(chunk) && chunk[0] === 0x77) {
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
