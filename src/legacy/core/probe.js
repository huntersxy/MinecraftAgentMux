/**
 * Server probing: Server List Ping (modern 1.7+ and legacy fallback),
 * server-family classification (vanilla / Paper / Youer / NeoForge / Forge / Fabric)
 * and an optional real protocol login probe using Mineflayer.
 *
 * Everything here is read-only towards the network: SLP + a short-lived offline
 * test login named "probe" that is disconnected as soon as the result is known.
 */
import net from 'node:net';
import minecraftData from 'minecraft-data';
import mineflayer from 'mineflayer';
import mcproto from 'minecraft-protocol';
import { flattenChat, truncate, sleep } from './util.js';
import { canonicalAdapterId } from './adapters.js';
import { installRecipeDecoder } from './mineflayer-compat.js';

const DEFAULT_PROTOCOL = 767; // 1.21.1

/* -------------------------------------------------------------------------- */
/* protocol helpers                                                           */
/* -------------------------------------------------------------------------- */

export function lookupVersion(input) {
  if (input === undefined || input === null || input === '') return null;
  const s = String(input).trim();
  if (/^\d+$/.test(s)) return versionForProtocol(Number(s));
  const d = minecraftData(s);
  if (d?.version) return { minecraftVersion: d.version.minecraftVersion, protocol: d.version.version, majorVersion: d.version.majorVersion };
  return null;
}

export function protocolForVersion(version) {
  return lookupVersion(version)?.protocol ?? null;
}

export function versionForProtocol(protocol) {
  if (!Number.isFinite(protocol)) return null;
  const pc = minecraftData.versions.pc.filter((v) => v.version === protocol);
  if (!pc.length) return null;
  // prefer an actual release entry
  const release = pc.find((v) => v.releaseType === 'release') || pc[0];
  return { minecraftVersion: release.minecraftVersion, protocol: release.version, majorVersion: release.majorVersion };
}

export function isMineflayerSupported(version) {
  if (!version) return false;
  const list = mcproto.supportedVersions || [];
  if (list.includes(version)) return true;
  // exact protocol match with a supported version
  const target = lookupVersion(version);
  if (!target) return false;
  return list.some((v) => lookupVersion(v)?.protocol === target.protocol);
}

/** Resolve a requested version + ping info into the concrete version string for Mineflayer. */
export function resolveClientVersion({ requested, ping }) {
  if (requested) {
    const lv = lookupVersion(requested);
    return { version: lv?.minecraftVersion || String(requested), protocol: lv?.protocol ?? null, source: 'requested', supported: lv ? isMineflayerSupported(lv.minecraftVersion) : false };
  }
  const fromPing = classifyPing(ping);
  if (fromPing.mcVersion) {
    const lv = lookupVersion(fromPing.mcVersion);
    return { version: lv?.minecraftVersion || fromPing.mcVersion, protocol: fromPing.protocol ?? lv?.protocol ?? null, source: 'ping', supported: lv ? isMineflayerSupported(lv.minecraftVersion) : false };
  }
  if (ping?.ok && ping.raw?.version?.protocol) {
    const lv = versionForProtocol(ping.raw.version.protocol);
    if (lv) return { version: lv.minecraftVersion, protocol: lv.protocol, source: 'ping-protocol', supported: isMineflayerSupported(lv.minecraftVersion) };
  }
  return { version: null, protocol: ping?.ok ? ping.raw?.version?.protocol ?? null : null, source: 'unknown', supported: false };
}

/* -------------------------------------------------------------------------- */
/* varint / packet encoding                                                   */
/* -------------------------------------------------------------------------- */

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

function encodePacket(id, payload = Buffer.alloc(0)) {
  const body = Buffer.concat([encodeVarInt(id), payload]);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

function tryReadVarInt(buf, offset = 0) {
  let result = 0;
  let shift = 0;
  let i = offset;
  while (true) {
    if (i >= buf.length) return null; // need more bytes
    const b = buf[i];
    result |= (b & 0x7f) << shift;
    i++;
    if ((b & 0x80) === 0) return { value: result, size: i - offset, next: i };
    shift += 7;
    if (shift > 35) throw new Error('varint too big');
  }
}

function modernPing(host, port, protocol, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let buf = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => finish(new Error('status ping timeout')), timeoutMs);
    function finish(err, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    }
    socket.on('connect', () => {
      const handshakePayload = Buffer.concat([
        encodeVarInt(protocol),
        encodeString(host),
        Buffer.from([(port >> 8) & 0xff, port & 0xff]),
        encodeVarInt(1), // next state: status
      ]);
      socket.write(Buffer.concat([encodePacket(0x00, handshakePayload), encodePacket(0x00)]));
    });
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      try {
        const len = tryReadVarInt(buf, 0);
        if (!len) return;
        if (buf.length < len.next + len.value) return;
        let off = len.next;
        const pid = tryReadVarInt(buf, off);
        if (!pid) return finish(new Error('truncated packet id'));
        off = pid.next;
        if (pid.value !== 0x00) return finish(new Error(`unexpected packet id 0x${pid.value.toString(16)}`));
        const slen = tryReadVarInt(buf, off);
        if (!slen) return finish(new Error('truncated string length'));
        off = slen.next;
        if (buf.length < off + slen.value) {
          // wait for the rest: put back (rare with a single TCP read)
          return;
        }
        const jsonText = buf.subarray(off, off + slen.value).toString('utf8');
        finish(null, JSON.parse(jsonText));
      } catch (e) {
        finish(e);
      }
    });
    socket.on('error', (e) => finish(e));
    socket.on('close', () => {
      if (!done) finish(new Error('connection closed before ping response'));
    });
  });
}

function legacyPing(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let buf = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => finish(new Error('legacy ping timeout')), timeoutMs);
    function finish(err, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    }
    socket.on('connect', () => socket.write(Buffer.from([0xfe, 0x01])));
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 3 || buf[0] !== 0xff) return;
      const len = buf.readUInt16BE(1);
      if (buf.length < 3 + len * 2) return;
      const text = buf.subarray(3, 3 + len * 2).toString('utf16be');
      const parts = text.split('\0');
      finish(null, { legacy: true, text, protocol: Number(parts[1]) || undefined, versionName: parts[2], description: parts[3], players: { online: Number(parts[4]) || 0, max: Number(parts[5]) || 0 } });
    });
    socket.on('error', (e) => finish(e));
    socket.on('close', () => {
      if (!done) finish(new Error('connection closed before legacy ping response'));
    });
  });
}

/** Prefer modern SLP, fall back to legacy 1.6 ping. */
export async function serverListPing({ host, port = 25565, timeoutMs = 5000, protocol = DEFAULT_PROTOCOL } = {}) {
  const t0 = Date.now();
  try {
    const raw = await modernPing(host, port, protocol, timeoutMs);
    return { ok: true, host, port, latencyMs: Date.now() - t0, legacy: false, raw, ...summarizePing(raw) };
  } catch (modernErr) {
    try {
      const leg = await legacyPing(host, port, timeoutMs);
      const raw = { version: { name: leg.versionName, protocol: leg.protocol }, players: leg.players, description: leg.description };
      return { ok: true, host, port, latencyMs: Date.now() - t0, legacy: true, raw, ...summarizePing(raw) };
    } catch (legacyErr) {
      return {
        ok: false,
        host,
        port,
        latencyMs: Date.now() - t0,
        error: {
          code: modernErr.code || legacyErr.code || 'PING_FAILED',
          message: modernErr.message || String(modernErr),
        },
      };
    }
  }
}

function summarizePing(raw) {
  const version = raw?.version || {};
  const players = raw?.players || {};
  const fd = raw?.forgeData;
  const mi = raw?.modinfo;
  return {
    version: { name: version.name ?? null, protocol: version.protocol ?? null },
    players: {
      online: players.online ?? null,
      max: players.max ?? null,
      sample: Array.isArray(players.sample) ? players.sample.slice(0, 5).map((p) => p.name) : [],
    },
    descriptionText: flattenChat(raw?.description),
    enforcesSecureChat: raw?.enforcesSecureChat ?? null,
    previewsChat: raw?.previewsChat ?? null,
    isModded: raw?.isModded ?? null,
    forgeData: fd
      ? {
          fmlNetworkVersion: fd.fmlNetworkVersion ?? null,
          channelCount: Array.isArray(fd.channels) ? fd.channels.length : 0,
          channels: Array.isArray(fd.channels) ? fd.channels.slice(0, 40) : [],
          modCount: Array.isArray(fd.mods) ? fd.mods.length : 0,
          mods: Array.isArray(fd.mods) ? fd.mods.slice(0, 30).map((m) => `${m.modId}@${m.modmarker ?? ''}`) : [],
          truncated: fd.truncated ?? false,
          keys: Object.keys(fd),
        }
      : null,
    modinfo: mi ? { type: mi.type ?? null, modCount: Array.isArray(mi.modList) ? mi.modList.length : 0, mods: (mi.modList || []).slice(0, 20) } : null,
    extraKeys: Object.keys(raw || {}).filter(
      (k) => !['version', 'players', 'description', 'enforcesSecureChat', 'previewsChat', 'favicon', 'forgeData', 'modinfo'].includes(k),
    ),
  };
}

/* -------------------------------------------------------------------------- */
/* classification                                                             */
/* -------------------------------------------------------------------------- */

const RE_MC_VERSION = /\b(1\.\d{1,2}(?:\.\d{1,2})?|2\d\.\d{1,2}(?:\.\d{1,2})?)\b/;

export function classifyPing(ping) {
  const evidence = [];
  if (!ping?.ok) {
    return { family: 'unreachable', modded: false, hybrid: false, evidence: ['server list ping failed'], mcVersion: null, protocol: null, versionName: null };
  }
  const raw = ping.raw || {};
  const versionName = String(raw.version?.name ?? '');
  const motd = String(ping.descriptionText ?? '');
  const hay = `${versionName}\n${motd}`;
  const low = hay.toLowerCase();
  const fd = raw.forgeData && typeof raw.forgeData === 'object' ? raw.forgeData : null;
  const fdText = fd ? JSON.stringify({ channels: fd.channels || [], mods: fd.mods || [] }).toLowerCase() : '';
  const legacyForge = raw.modinfo && typeof raw.modinfo === 'object';

  let family = 'vanilla';
  let modded = false;
  let hybrid = false;

  // --- mod loaders (ping markers) ---
  const neoByChannels = fd && (fdText.includes('neoforge') || (fd.channels || []).some((c) => /neoforge/i.test(c)));
  const neoByName = /neoforge/.test(low);
  const forgeByName = /(?:^|[^a-z])forge(?:[^a-z]|$)/.test(low) && !neoByName;
  const forgeByLegacy = legacyForge && /forge|fml/i.test(String(raw.modinfo.type || '')) && !neoByName;

  if (fd && (neoByChannels || neoByName || (fd.mods || []).some((m) => /neoforge/i.test(m.modId || '')))) {
    family = 'neoforge';
    modded = true;
    evidence.push(`NeoForge: forgeData(fmlNetworkVersion=${fd.fmlNetworkVersion ?? '?'}, mods=${(fd.mods || []).length}, channels=${(fd.channels || []).length})`);
  } else if (fd) {
    family = 'forge';
    modded = true;
    evidence.push(`Forge: forgeData(fmlNetworkVersion=${fd.fmlNetworkVersion ?? '?'}, mods=${(fd.mods || []).length}, channels=${(fd.channels || []).length})`);
  } else if (legacyForge || forgeByName) {
    family = 'forge';
    modded = true;
    evidence.push(`Forge: ${legacyForge ? `modinfo.type=${raw.modinfo.type}` : 'version/MOTD mentions Forge'}`);
  } else if (raw.isModded === true) {
    // NeoForge 1.21.1 marks its status JSON with isModded=true and (without a query handshake) sends no forgeData.
    family = 'neoforge';
    modded = true;
    evidence.push('status.isModded=true (NeoForge/Forge-style modded server marker; no forgeData in ping)');
  }

  // Fabric is announced in the version name by Fabric servers ("1.21.1" is vanilla, "fabric" loader modded servers usually say "1.21.1" too; only trust explicit strings)
  if (/fabric/.test(low) && family === 'vanilla') {
    family = 'fabric';
    modded = true;
    evidence.push('version/MOTD mentions Fabric');
  }

  // --- server software / hybrid servers (may coexist with NeoForge info) ---
  const isYouer = /youer/.test(low);
  const isMohist = /mohist/.test(low);
  const isArclight = /arclight/.test(low);
  const isPaper = /paper(?:mc)?[\s\-_:]?\d|\bpaper\b|purpur|spigot|bukkit/.test(low);
  if (isYouer) {
    hybrid = true;
    evidence.push('version/MOTD mentions Youer (NeoForge+Paper hybrid, accepts vanilla protocol clients)');
    if (family !== 'neoforge' && family !== 'forge') family = 'youer';
    else family = 'youer';
  } else if (isMohist || isArclight) {
    hybrid = true;
    evidence.push('version/MOTD mentions Mohist/Arclight hybrid server');
    family = 'youer';
  } else if (isPaper && family === 'vanilla') {
    family = 'paper';
    evidence.push('version/MOTD mentions Paper/Purpur/Spigot');
  } else if (isPaper && (family === 'neoforge' || family === 'forge')) {
    hybrid = true;
    evidence.push('hybrid: modded loader + Paper family software');
  }

  // --- adapter markers pushed by server-side compatibility mods (custom MOTD tag or channel) ---
  // Canonical namespace (MinecraftAgentMux): [minecraftagentmux:adapter=<id>].
  // The legacy [mc-agent:adapter=<id>] namespace is still parsed for compatibility with
  // older compat-mod jars/configs, and the legacy adapter id "mcagent-compat" is mapped
  // to its canonical name "minecraftagentmux-compat" (see ADAPTER_ALIASES in adapters.js).
  const markerRe = /\[(?:minecraftagentmux|mc-agent):adapter=([a-z0-9_.-]+)\]/i;
  const marker = motd.match(markerRe) || versionName.match(markerRe);
  const rawMarkerId = marker ? marker[1].toLowerCase() : null;
  const markerId = rawMarkerId ? canonicalAdapterId(rawMarkerId) : null;
  const adapterMarkers = markerId ? [markerId] : [];
  if (marker) {
    evidence.push(`explicit adapter marker: ${markerId}${rawMarkerId !== markerId ? ` (legacy alias "${rawMarkerId}")` : ''}`);
  }
  const bridgeMarkerRe = /\[(?:minecraftagentmux|mc-agent):bridge=(\d{1,5})\]/i;
  const bridgeMatch = motd.match(bridgeMarkerRe) || versionName.match(bridgeMarkerRe);
  const bridgePort = bridgeMatch ? Number(bridgeMatch[1]) : null;
  const validBridgePort = Number.isInteger(bridgePort) && bridgePort >= 1 && bridgePort <= 65535 ? bridgePort : null;
  if (validBridgePort) evidence.push(`compat HTTP bridge port=${validBridgePort}`);

  // --- protocol version / MC version ---
  const protocol = raw.version?.protocol ?? null;
  let mcVersion = null;
  const vm = versionName.match(RE_MC_VERSION);
  if (vm) mcVersion = vm[1];
  if (!mcVersion) {
    const fromProto = versionForProtocol(protocol);
    if (fromProto) mcVersion = fromProto.minecraftVersion;
  }
  if (mcVersion) evidence.push(`mcVersion=${mcVersion} (protocol ${protocol ?? '?'})`);
  else evidence.push(`protocol ${protocol ?? '?'} (unknown MC version)`);

  if (ping.legacy) evidence.push('responded to legacy 1.6 ping');

  return {
    family,
    modded,
    hybrid,
    evidence,
    mcVersion,
    protocol,
    versionName,
    motd,
    adapterMarkers,
    bridgePort: validBridgePort,
    serverSoftware: isYouer ? 'Youer' : isMohist ? 'Mohist' : isArclight ? 'Arclight' : isPaper ? 'Paper/Purpur/Spigot' : null,
  };
}

/* -------------------------------------------------------------------------- */
/* protocol login probe (Mineflayer, offline, short-lived)                    */
/* -------------------------------------------------------------------------- */

export function classifyProbeFailure(reason, errCode, ctx = {}) {
  const text = String(reason || '');
  const low = text.toLowerCase();
  if (/mods that require|neoforge|fml|missing required|incompatible client|mod (?:list|reject|mismatch)|channel negotiat|unsupported channel|network component|registry data|mandatory data map|extended enum|extensible enum|feature\s*flags?|install neoforge|running neoforge|does not support vanilla clients/i.test(low)) {
    return 'modded-reject';
  }
  if (/white-?list|not whitelisted/i.test(low)) return 'whitelist';
  if (/online.?mode|authenticate|invalid session|failed to verify username|not authenticated|premium account/i.test(low)) return 'auth-required';
  if (/outdated (?:client|server)|incompatible version|unsupported version|older than|newer than/i.test(low)) return 'version-mismatch';
  if (/server is full|full server/i.test(low)) return 'full';
  if (errCode === 'ETIMEDOUT' || errCode === 'timeout') return 'timeout';
  if (ctx.stage === 'configuration' && ctx.modded && (!text || text === 'kicked (empty reason)' || /socket|closed|end|kicked/i.test(low))) {
    // The server closed the connection right after the NeoForge configuration handshake without a readable reason.
    return 'modded-reject';
  }
  if (/econnrefused|econnreset|socket|closed|hang up|disconnected|end/i.test(low) || ['ECONNRESET', 'ECONNREFUSED', 'EPIPE'].includes(errCode)) return 'connection-closed';
  return 'rejected';
}

/**
 * Attempt a real Mineflayer login and report the outcome.
 * Resolves (never rejects) with a structured result.
 */
export async function protocolProbe({
  host,
  port = 25565,
  version,
  username,
  timeoutMs = 15000,
  spawnWaitMs = 8000,
  adapter = null,
  logger = null,
  moddedHint = false,
} = {}) {
  const t0 = Date.now();
  const events = [];
  const probeUser = (username || `probe${Math.floor(Math.random() * 9000 + 1000)}`).slice(0, 16);
  const res = await new Promise((resolve) => {
    let settled = false;
    let stage = 'creating';
    let bot = null;
    let loginSeen = false;
    let identity = null;
    let spawnTimer = null;
    const timer = setTimeout(() => finish({ outcome: 'timeout', stage, reason: `no result within ${timeoutMs}ms` }), timeoutMs);

    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (spawnTimer) clearTimeout(spawnTimer);
      const out = {
        outcome: result.outcome,
        stage: result.stage || stage,
        reason: result.reason ? truncate(String(result.reason), 1500) : undefined,
        errorCode: result.errorCode,
        failureKind: result.outcome === 'joined' || result.outcome === 'login-only' ? null : classifyProbeFailure(result.reason, result.errorCode, { stage: result.stage || stage, modded: moddedHint }),
        username: probeUser,
        version: identity?.version || version || null,
        protocol: identity?.protocol || null,
        durationMs: Date.now() - t0,
        events: events.slice(-40),
      };
      // Mineflayer plugins need their 'end' listeners to release timers.
      try {
        if (bot && !bot._client?.ended) bot.quit('probe complete');
      } catch {}
      resolve(out);
    }

    try {
      const opts = {
        host,
        port,
        username: probeUser,
        auth: 'offline',
        hideErrors: true,
        logErrors: false,
        checkTimeoutInterval: Math.min(Math.max(timeoutMs, 5000), 20000),
        ...(version ? { version } : {}),
        ...(adapter?.botOptions || {}),
      };
      events.push('creating bot');
      bot = mineflayer.createBot(opts);
      identity = { version: bot.version, protocol: bot.protocolVersion };
      if (adapter?.install) {
        try {
          adapter.install(bot, { phase: 'probe' });
          events.push(`adapter ${adapter.id} installed`);
        } catch (e) {
          events.push(`adapter install failed: ${e.message}`);
        }
      }
      if (!bot._mcAgentRecipeBypass) installRecipeDecoder(bot._client);
      bot.on('connect', () => {
        stage = 'connected';
        events.push('connect');
      });
      bot.once('login', () => {
        if (settled) return;
        loginSeen = true;
        stage = 'login';
        identity = { version: bot.version, protocol: bot.protocolVersion };
        events.push('login');
        spawnTimer = setTimeout(() => finish({ outcome: 'login-only', stage: 'login', reason: 'logged in but no spawn within spawn wait' }), spawnWaitMs);
      });
      bot.on('spawn', () => {
        stage = 'spawn';
        identity = { version: bot.version, protocol: bot.protocolVersion };
        events.push('spawn');
        finish({ outcome: 'joined', stage: 'spawn' });
      });
      bot.on('kicked', (reason, loggedIn) => {
        stage = loggedIn ? 'play' : 'configuration';
        const text = flattenChat(reason);
        events.push(`kicked(${stage}): ${truncate(text, 200)}`);
        finish({ outcome: 'rejected', stage, reason: text || 'kicked (empty reason)' });
      });
      bot.on('error', (err) => {
        events.push(`error: ${truncate(err?.message || String(err), 200)}`);
        if (loginSeen) return; // keep waiting for spawn; some harmless errors happen after login
        finish({ outcome: 'error', stage, reason: err?.message || String(err), errorCode: err?.code });
      });
      bot.on('end', (reason) => {
        events.push(`end: ${truncate(String(reason || ''), 200)}`);
        if (loginSeen) {
          if (stage !== 'spawn') finish({ outcome: 'login-only', stage: 'login', reason: `connection ended after login (${reason || 'no reason'})` });
          return;
        }
        finish({ outcome: 'rejected', stage, reason: `connection ended during ${stage}${reason ? `: ${reason}` : ''}` });
      });
    } catch (e) {
      finish({ outcome: 'error', stage, reason: e?.message || String(e), errorCode: e?.code });
    }
  });
  if (logger) logger.debug?.('protocol probe result', res);
  return res;
}

/* -------------------------------------------------------------------------- */
/* composite probe                                                            */
/* -------------------------------------------------------------------------- */

export async function probeServer({ host, port = 25565, version, timeoutMs = 5000, loginProbe = true, probeTimeoutMs = 15000, username, adapter = null, adapterForProbe = null, logger = null, signal = null } = {}) {
  const t0 = Date.now();
  const ping = await serverListPing({ host, port, timeoutMs, protocol: protocolForVersion(version) || DEFAULT_PROTOCOL });
  const classification = classifyPing(ping);
  const clientVersion = resolveClientVersion({ requested: version, ping });
  const result = {
    host,
    port,
    probedAt: new Date().toISOString(),
    durationMs: 0,
    ping,
    classification,
    clientVersion,
    loginProbe: null,
  };
  if (ping.ok && loginProbe) {
    if (!clientVersion.version || !isMineflayerSupported(clientVersion.version)) {
      result.loginProbe = {
        outcome: 'skipped',
        reason: `protocol bot has no Mineflayer data for version ${clientVersion.version || '(unknown)'} (supported: ${(mcproto.supportedVersions || []).join(', ')})`,
        failureKind: 'unsupported-version',
      };
    } else {
      let probeAdapter = adapter;
      if (!probeAdapter && typeof adapterForProbe === 'function') {
        try {
          probeAdapter = adapterForProbe({ ping, classification, clientVersion, stage: 'pre-probe' });
          if (probeAdapter) result.preProbeAdapter = probeAdapter.id || probeAdapter.adapterId || null;
        } catch (e) {
          logger?.warn?.('adapterForProbe failed', e?.message || e);
        }
      }
      const prefix = username?.slice(0, 14);
      const probeName = prefix ? `${prefix}_p` : undefined;
      result.loginProbe = await protocolProbe({
        host,
        port,
        version: clientVersion.version,
        // Keep the probe distinct even when the real account name is already 16 characters.
        username: probeName && probeName.toLowerCase() === username.toLowerCase() ? `${prefix}_q` : probeName,
        timeoutMs: probeTimeoutMs,
        adapter: probeAdapter,
        logger,
        moddedHint: classification.modded,
      });
    }
  }
  result.durationMs = Date.now() - t0;
  return result;
}

export { sleep };
