#!/usr/bin/env node
/**
 * Minimal RCON client (Source RCON, TCP) used by the playground server scripts.
 * Local 127.0.0.1 only; default password matches playground/scripts/prepare.mjs
 * and playground/server/server.properties.
 */
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RCON_PORT = 25585;
export const DEFAULT_RCON_PASSWORD = 'mcagent-playground-rcon';

function readServerProperties() {
  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'server.properties');
    const out = {};
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
    }
    return out;
  } catch {
    return {};
  }
}

/** Execute a single RCON command and return the server response text. */
export async function rconExec(command, opts = {}) {
  const props = readServerProperties();
  const host = opts.host || '127.0.0.1';
  const port = Number(opts.port || props['rcon.port'] || DEFAULT_RCON_PORT);
  const password = opts.password || props['rcon.password'] || DEFAULT_RCON_PASSWORD;
  const timeoutMs = opts.timeoutMs || 6000;
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let buf = Buffer.alloc(0);
    let state = 'auth';
    const responses = [];
    let timer = null;
    const finish = (err) => {
      if (timer) clearTimeout(timer);
      socket.destroy();
      err ? reject(err) : resolve(responses.join('\n'));
    };
    const armTimer = (ms) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish(state === 'authed' ? null : new Error(`RCON timeout (${ms}ms) on ${host}:${port}`)), ms);
    };
    armTimer(timeoutMs);
    const send = (id, type, body) => {
      const payload = Buffer.from(body, 'utf8');
      const len = 4 + 4 + payload.length + 2;
      const pkt = Buffer.alloc(4 + len);
      pkt.writeInt32LE(len, 0);
      pkt.writeInt32LE(id, 4);
      pkt.writeInt32LE(type, 8);
      payload.copy(pkt, 12);
      pkt[12 + payload.length] = 0;
      pkt[13 + payload.length] = 0;
      socket.write(pkt);
    };
    socket.on('connect', () => send(1, 3, password));
    socket.on('error', (e) => finish(new Error(`RCON error: ${e.message}`)));
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readInt32LE(0);
        if (buf.length < 4 + len) break;
        const pkt = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        if (pkt.length < 10) continue;
        const id = pkt.readInt32LE(0);
        const type = pkt.readInt32LE(4);
        let end = 8;
        while (end < pkt.length && pkt[end] !== 0) end++;
        const body = pkt.subarray(8, end).toString('utf8');
        if (state === 'auth') {
          if (type === 2 && id === -1) return finish(new Error('RCON authentication failed (wrong password)'));
          if (type === 2) {
            state = 'authed';
            send(2, 2, command);
            armTimer(Math.min(700, timeoutMs));
          }
        } else if (type === 0 && id === 2) {
          responses.push(body);
          armTimer(Math.min(400, timeoutMs));
        }
      }
    });
  });
}

if (process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const cmd = process.argv.slice(2).join(' ');
  if (!cmd) {
    console.error('usage: node rcon.mjs <command...>');
    process.exit(2);
  }
  const result = await rconExec(cmd);
  process.stdout.write(result.endsWith('\n') ? result : result + '\n');
}
