#!/usr/bin/env node
/**
 * Test helper: TCP proxy that forwards to a real patched NeoForge server and
 * injects an explicit adapter marker into its Server List Ping (status) response:
 *
 *   client -> :25573 (marker proxy) -> :25572 (NeoForge + azalea-bridge coremod)
 *
 * Login/play connections are proxied byte-for-byte. Status responses get
 * " [minecraftagentmux:adapter=azalea-bridge]" appended to the MOTD, which lets the e2e
 * test exercise the explicit-marker adapter routing path without restarting the
 * server. This file is test tooling only; it is not part of the minecraft-agent-mux runtime.
 *
 * Usage: node test/e2e/marker-proxy.mjs [--listen 25573] [--target 25572] [--adapter azalea-bridge]
 */
import net from 'node:net';

function encodeVarInt(value) {
  let v = value | 0;
  const out = [];
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return Buffer.from(out);
}

function encodeString(str) {
  const b = Buffer.from(str, 'utf8');
  return Buffer.concat([encodeVarInt(b.length), b]);
}

function tryReadVarInt(buf, offset = 0) {
  let result = 0;
  let shift = 0;
  let i = offset;
  while (true) {
    if (i >= buf.length) return null;
    const b = buf[i];
    result |= (b & 0x7f) << shift;
    i++;
    if ((b & 0x80) === 0) return { value: result, size: i - offset, next: i };
    shift += 7;
    if (shift > 35) throw new Error('varint too big');
  }
}

function parseHandshakeNextState(buf) {
  try {
    const len = tryReadVarInt(buf, 0);
    if (!len) return null;
    if (buf.length < len.next + len.value) return null;
    let off = len.next;
    const pid = tryReadVarInt(buf, off);
    if (!pid) return null;
    if (pid.value !== 0x00) return { nextState: null };
    off = pid.next;
    const proto = tryReadVarInt(buf, off);
    if (!proto) return null;
    off = proto.next;
    const hlen = tryReadVarInt(buf, off);
    if (!hlen) return null;
    off = hlen.next + hlen.value + 2; // host string + port
    if (buf.length < off) return null;
    const ns = tryReadVarInt(buf, off);
    if (!ns) return null;
    return { nextState: ns.value };
  } catch {
    return null;
  }
}

export function startMarkerProxy({ listenPort = 25573, targetPort = 25572, targetHost = '127.0.0.1', adapter = 'azalea-bridge', markerText = null, logger = console } = {}) {
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: targetHost, port: targetPort });
    let clientBuf = Buffer.alloc(0);
    let modeDecided = false;
    let isStatus = false;
    let upstreamBuf = Buffer.alloc(0);
    let statusDone = false;
    let clientClosed = false;
    let upstreamClosed = false;

    const endBoth = () => {
      try {
        client.end();
      } catch {}
      try {
        upstream.end();
      } catch {}
    };
    client.on('close', () => {
      clientClosed = true;
      if (!upstreamClosed) upstream.destroy();
    });
    upstream.on('close', () => {
      upstreamClosed = true;
      if (!clientClosed) client.end();
    });
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());

    client.on('data', (chunk) => {
      if (modeDecided) {
        upstream.write(chunk);
        return;
      }
      clientBuf = Buffer.concat([clientBuf, chunk]);
      const hs = parseHandshakeNextState(clientBuf);
      if (!hs) return; // wait for full handshake
      modeDecided = true;
      isStatus = hs.nextState === 1;
      upstream.write(clientBuf);
      clientBuf = Buffer.alloc(0);
    });

    upstream.on('data', (chunk) => {
      if (!modeDecided || !isStatus || statusDone) {
        if (!clientClosed) client.write(chunk);
        return;
      }
      upstreamBuf = Buffer.concat([upstreamBuf, chunk]);
      // parse one status frame: length varint + packet
      try {
        const len = tryReadVarInt(upstreamBuf, 0);
        if (!len) return;
        const total = len.next + len.value;
        if (upstreamBuf.length < total) return;
        let off = len.next;
        const pid = tryReadVarInt(upstreamBuf, off);
        off = pid.next;
        const slen = tryReadVarInt(upstreamBuf, off);
        off = slen.next;
        const jsonText = upstreamBuf.subarray(off, off + slen.value).toString('utf8');
        const rest = upstreamBuf.subarray(total);
        const obj = JSON.parse(jsonText);
        const marker = markerText || `[minecraftagentmux:adapter=${adapter}]`;
        obj.description = `${typeof obj.description === 'string' ? obj.description : JSON.stringify(obj.description || '')} ${marker}`;
        const newJson = Buffer.from(JSON.stringify(obj), 'utf8');
        const body = Buffer.concat([encodeVarInt(0x00), encodeString(newJson.toString('utf8'))]);
        const frame = Buffer.concat([encodeVarInt(body.length), body]);
        statusDone = true;
        client.write(frame);
        if (rest.length) client.write(rest);
        logger.log?.(`[marker-proxy] injected ${marker} into status response for one client`);
        setTimeout(endBoth, 50);
      } catch (e) {
        logger.error?.('[marker-proxy] failed to rewrite status, forwarding raw', e.message);
        client.write(upstreamBuf);
        statusDone = true;
        upstreamBuf = Buffer.alloc(0);
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => resolve({ server, port: listenPort, close: () => new Promise((r) => server.close(() => r())) }));
  });
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('marker-proxy.mjs')) {
  const args = process.argv.slice(2);
  const get = (n, d) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : d;
  };
  const listen = Number(get('listen', '25573'));
  const target = Number(get('target', '25572'));
  const adapter = get('adapter', 'azalea-bridge');
  startMarkerProxy({ listenPort: listen, targetPort: target, adapter }).then(() => {
    console.log(`[marker-proxy] listening on 127.0.0.1:${listen} -> 127.0.0.1:${target} (adapter=${adapter})`);
  });
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
}
