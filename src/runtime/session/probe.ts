/**
 * Server probing: Server List Ping (modern 1.7+ and legacy fallback),
 * server-family classification and an optional short-lived offline protocol
 * login probe using Mineflayer. Migrated from the legacy low-level probe.
 */
import net from 'node:net';
import minecraftDataImport from 'minecraft-data';
import mineflayer from 'mineflayer';
import mcprotoImport from 'minecraft-protocol';
import { canonicalAdapterId } from './adapters.ts';
import { installRecipeDecoder, protocol767Packets } from './compat.ts';
import {
  asRecord,
  errorCode,
  firstTruthy,
  isRecord,
  pickString,
  readProp,
  safeDebug,
  safeWarn,
  toText,
  toTextNullish,
  toTextOr,
  warningMessage,
  type LoggerLike,
  type UnknownRecord,
} from './types.ts';
import { flattenChat, sleep, truncate } from './util.ts';

const DEFAULT_PROTOCOL = 767; // 1.21.1

interface MinecraftVersionEntry {
  readonly minecraftVersion: string;
  readonly version: number;
  readonly majorVersion: string;
  readonly releaseType?: string;
}

interface MinecraftDataLookup {
  (version: string): { readonly version?: Partial<MinecraftVersionEntry> } | null | undefined;
  readonly versions: { readonly pc: readonly MinecraftVersionEntry[] };
}

const minecraftData = minecraftDataImport as unknown as MinecraftDataLookup;
const mcproto = mcprotoImport as unknown as { readonly supportedVersions?: readonly string[] };

function supportedVersions(): readonly string[] {
  return mcproto.supportedVersions ?? [];
}

function errorText(error: unknown): string {
  const message = readProp(error, 'message');
  if (typeof message === 'string' && message !== '') return message;
  return String(error);
}

/* -------------------------------------------------------------------------- */
/* Protocol helpers                                                           */
/* -------------------------------------------------------------------------- */

export interface VersionResolution {
  readonly minecraftVersion: string;
  readonly protocol: number;
  readonly majorVersion: string;
}

export function lookupVersion(input: unknown): VersionResolution | null {
  if (input === undefined || input === null || input === '') return null;
  const text = toText(input).trim();
  if (/^\d+$/.test(text)) return versionForProtocol(Number(text));
  const data = minecraftData(text);
  const version = data?.version;
  if (version !== undefined) {
    if (
      typeof version.minecraftVersion === 'string'
      && typeof version.version === 'number'
      && typeof version.majorVersion === 'string'
    ) {
      return {
        minecraftVersion: version.minecraftVersion,
        protocol: version.version,
        majorVersion: version.majorVersion,
      };
    }
  }
  return null;
}

export function protocolForVersion(version: unknown): number | null {
  return lookupVersion(version)?.protocol ?? null;
}

export function versionForProtocol(protocol: unknown): VersionResolution | null {
  if (typeof protocol !== 'number' || !Number.isFinite(protocol)) return null;
  const pc = minecraftData.versions.pc.filter((version) => version.version === protocol);
  if (pc.length === 0) return null;
  // Prefer an actual release entry.
  const release = pc.find((version) => version.releaseType === 'release') ?? pc[0];
  if (release === undefined) return null;
  return {
    minecraftVersion: release.minecraftVersion,
    protocol: release.version,
    majorVersion: release.majorVersion,
  };
}

export function isMineflayerSupported(version: unknown): boolean {
  if (!version) return false;
  const list = supportedVersions();
  if (list.some((item) => item === version)) return true;
  // Exact protocol match with a supported version.
  const target = lookupVersion(version);
  if (target === null) return false;
  return list.some((item) => lookupVersion(item)?.protocol === target.protocol);
}

export interface ResolvedClientVersion {
  readonly version: string | null;
  readonly protocol: number | null;
  readonly source: 'requested' | 'ping' | 'ping-protocol' | 'unknown';
  readonly supported: boolean;
}

/** Resolve a requested version + ping info into the concrete version string for Mineflayer. */
export function resolveClientVersion({ requested, ping }: { readonly requested?: unknown; readonly ping?: unknown }): ResolvedClientVersion {
  if (requested) {
    const lookup = lookupVersion(requested);
    return {
      version: lookup !== null && lookup.minecraftVersion !== '' ? lookup.minecraftVersion : toText(requested),
      protocol: lookup?.protocol ?? null,
      source: 'requested',
      supported: lookup !== null ? isMineflayerSupported(lookup.minecraftVersion) : false,
    };
  }
  const fromPing = classifyPing(ping);
  if (fromPing.mcVersion) {
    const lookup = lookupVersion(fromPing.mcVersion);
    return {
      version: lookup !== null && lookup.minecraftVersion !== '' ? lookup.minecraftVersion : fromPing.mcVersion,
      protocol: fromPing.protocol ?? lookup?.protocol ?? null,
      source: 'ping',
      supported: lookup !== null ? isMineflayerSupported(lookup.minecraftVersion) : false,
    };
  }
  const pingRecord = asRecord(ping);
  const rawVersion = asRecord(asRecord(pingRecord['raw'])['version']);
  if (pingRecord['ok'] && rawVersion['protocol']) {
    const lookup = versionForProtocol(rawVersion['protocol']);
    if (lookup !== null) {
      return {
        version: lookup.minecraftVersion,
        protocol: lookup.protocol,
        source: 'ping-protocol',
        supported: isMineflayerSupported(lookup.minecraftVersion),
      };
    }
  }
  const protocolRaw = pingRecord['ok'] ? rawVersion['protocol'] : undefined;
  return {
    version: null,
    protocol: typeof protocolRaw === 'number' ? protocolRaw : null,
    source: 'unknown',
    supported: false,
  };
}

/* -------------------------------------------------------------------------- */
/* Varint / packet encoding                                                   */
/* -------------------------------------------------------------------------- */

function encodeVarInt(value: number): Buffer {
  let current = value | 0;
  const out: number[] = [];
  do {
    let byte = current & 0x7f;
    current >>>= 7;
    if (current !== 0) byte |= 0x80;
    out.push(byte);
  } while (current !== 0);
  return Buffer.from(out);
}

function encodeString(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([encodeVarInt(bytes.length), bytes]);
}

function encodePacket(id: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const body = Buffer.concat([encodeVarInt(id), payload]);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

interface VarIntRead {
  readonly value: number;
  readonly size: number;
  readonly next: number;
}

function tryReadVarInt(buf: Buffer, offset = 0): VarIntRead | null {
  let result = 0;
  let shift = 0;
  let index = offset;
  for (;;) {
    if (index >= buf.length) return null;
    const byte = buf[index];
    if (byte === undefined) return null;
    result |= (byte & 0x7f) << shift;
    index += 1;
    if ((byte & 0x80) === 0) return { value: result, size: index - offset, next: index };
    shift += 7;
    if (shift > 35) throw new Error('varint too big');
  }
}

function modernPing(host: string, port: number, protocol: number, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let buf = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => {
      finish(new Error('status ping timeout'), null);
    }, timeoutMs);
    function finish(error: Error | null, value: unknown): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (error !== null) reject(error);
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
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      try {
        const length = tryReadVarInt(buf, 0);
        if (length === null) return;
        if (buf.length < length.next + length.value) return;
        let offset = length.next;
        const packetId = tryReadVarInt(buf, offset);
        if (packetId === null) {
          finish(new Error('truncated packet id'), null);
          return;
        }
        offset = packetId.next;
        if (packetId.value !== 0x00) {
          finish(new Error(`unexpected packet id 0x${packetId.value.toString(16)}`), null);
          return;
        }
        const stringLength = tryReadVarInt(buf, offset);
        if (stringLength === null) {
          finish(new Error('truncated string length'), null);
          return;
        }
        offset = stringLength.next;
        if (buf.length < offset + stringLength.value) {
          // Wait for the rest (rare with a single TCP read).
          return;
        }
        const jsonText = buf.subarray(offset, offset + stringLength.value).toString('utf8');
        const parsed: unknown = JSON.parse(jsonText);
        finish(null, parsed);
      } catch (error: unknown) {
        finish(error instanceof Error ? error : new Error(String(error)), null);
      }
    });
    socket.on('error', (error: Error) => {
      finish(error, null);
    });
    socket.on('close', () => {
      if (!done) finish(new Error('connection closed before ping response'), null);
    });
  });
}

function legacyPing(host: string, port: number, timeoutMs: number): Promise<UnknownRecord> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let buf = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => {
      finish(new Error('legacy ping timeout'), null);
    }, timeoutMs);
    function finish(error: Error | null, value: UnknownRecord | null): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (error !== null) reject(error);
      else resolve(value ?? {});
    }
    socket.on('connect', () => {
      socket.write(Buffer.from([0xfe, 0x01]));
    });
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 3 || buf[0] !== 0xff) return;
      const length = buf.readUInt16BE(1);
      if (buf.length < 3 + length * 2) return;
      const text = Buffer.from(buf.subarray(3, 3 + length * 2)).swap16().toString('utf16le');
      const parts = text.split('\0');
      finish(null, {
        legacy: true,
        text,
        protocol: Number(parts[1]) || undefined,
        versionName: parts[2],
        description: parts[3],
        players: { online: Number(parts[4]) || 0, max: Number(parts[5]) || 0 },
      });
    });
    socket.on('error', (error: Error) => {
      finish(error, null);
    });
    socket.on('close', () => {
      if (!done) finish(new Error('connection closed before legacy ping response'), null);
    });
  });
}

export interface PingForgeDataSummary {
  readonly fmlNetworkVersion: unknown;
  readonly channelCount: number;
  readonly channels: unknown[];
  readonly modCount: number;
  readonly mods: string[];
  readonly truncated: unknown;
  readonly keys: string[];
}

export interface PingModInfoSummary {
  readonly type: unknown;
  readonly modCount: number;
  readonly mods: unknown[];
}

export interface PingSummary {
  readonly version: { readonly name: string | null; readonly protocol: number | null };
  readonly players: { readonly online: number | null; readonly max: number | null; readonly sample: string[] };
  readonly descriptionText: string;
  readonly enforcesSecureChat: unknown;
  readonly previewsChat: unknown;
  readonly isModded: unknown;
  readonly forgeData: PingForgeDataSummary | null;
  readonly modinfo: PingModInfoSummary | null;
  readonly extraKeys: string[];
}

export type ServerListPingResult =
  | (PingSummary & {
    readonly ok: true;
    readonly host: string;
    readonly port: number;
    readonly latencyMs: number;
    readonly legacy: boolean;
    readonly raw: UnknownRecord;
  })
  | {
    readonly ok: false;
    readonly host: string;
    readonly port: number;
    readonly latencyMs: number;
    readonly error: { readonly code: string; readonly message: string };
  };

function nullableString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : toText(value);
}

function nullableNumber(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' ? value : Number(value);
}

function summarizePing(raw: unknown): PingSummary {
  const rawRecord = asRecord(raw);
  const version = asRecord(rawRecord['version']);
  const players = asRecord(rawRecord['players']);
  const fdRaw = rawRecord['forgeData'];
  const fd = isRecord(fdRaw) ? fdRaw : null;
  const miRaw = rawRecord['modinfo'];
  const mi = isRecord(miRaw) ? miRaw : null;
  const sampleRaw = players['sample'];
  const sample = Array.isArray(sampleRaw)
    ? sampleRaw.slice(0, 5).map((player: unknown) => String(readProp(player, 'name')))
    : [];
  const channels = fd !== null && Array.isArray(fd['channels']) ? fd['channels'] : [];
  const mods = fd !== null && Array.isArray(fd['mods']) ? fd['mods'] : [];
  const modList = mi !== null && Array.isArray(mi['modList']) ? mi['modList'] : [];
  return {
    version: {
      name: nullableString(version['name']),
      protocol: nullableNumber(version['protocol']),
    },
    players: {
      online: nullableNumber(players['online']),
      max: nullableNumber(players['max']),
      sample,
    },
    descriptionText: flattenChat(rawRecord['description']),
    enforcesSecureChat: rawRecord['enforcesSecureChat'] ?? null,
    previewsChat: rawRecord['previewsChat'] ?? null,
    isModded: rawRecord['isModded'] ?? null,
    forgeData: fd !== null
      ? {
          fmlNetworkVersion: fd['fmlNetworkVersion'] ?? null,
          channelCount: channels.length,
          channels: channels.slice(0, 40),
          modCount: mods.length,
          mods: mods.slice(0, 30).map((mod: unknown) => `${toText(readProp(mod, 'modId'))}@${toTextNullish(readProp(mod, 'modmarker'), '')}`),
          truncated: fd['truncated'] ?? false,
          keys: Object.keys(fd),
        }
      : null,
    modinfo: mi !== null
      ? { type: mi['type'] ?? null, modCount: modList.length, mods: modList.slice(0, 20) }
      : null,
    extraKeys: Object.keys(rawRecord).filter(
      (key) => !['version', 'players', 'description', 'enforcesSecureChat', 'previewsChat', 'favicon', 'forgeData', 'modinfo'].includes(key),
    ),
  };
}

export interface ServerListPingOptions {
  readonly host: string;
  readonly port?: number;
  readonly timeoutMs?: number;
  readonly protocol?: number;
}

/** Prefer modern SLP, fall back to legacy 1.6 ping. */
export async function serverListPing({
  host,
  port = 25_565,
  timeoutMs = 5000,
  protocol = DEFAULT_PROTOCOL,
}: ServerListPingOptions): Promise<ServerListPingResult> {
  const startedAt = Date.now();
  try {
    const raw = await modernPing(host, port, protocol, timeoutMs);
    return {
      ok: true,
      host,
      port,
      latencyMs: Date.now() - startedAt,
      legacy: false,
      raw: asRecord(raw),
      ...summarizePing(raw),
    };
  } catch (modernError: unknown) {
    try {
      const legacy = await legacyPing(host, port, timeoutMs);
      const raw = {
        version: { name: legacy['versionName'], protocol: legacy['protocol'] },
        players: legacy['players'],
        description: legacy['description'],
      };
      return {
        ok: true,
        host,
        port,
        latencyMs: Date.now() - startedAt,
        legacy: true,
        raw: asRecord(raw),
        ...summarizePing(raw),
      };
    } catch (legacyError: unknown) {
      return {
        ok: false,
        host,
        port,
        latencyMs: Date.now() - startedAt,
        error: {
          code: errorCode(modernError) ?? errorCode(legacyError) ?? 'PING_FAILED',
          message: errorText(modernError) || String(modernError),
        },
      };
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Classification                                                             */
/* -------------------------------------------------------------------------- */

export interface ProbeClassification {
  readonly family: string;
  readonly modded: boolean;
  readonly hybrid: boolean;
  readonly evidence: string[];
  readonly mcVersion: string | null;
  readonly protocol: number | null;
  readonly versionName: string | null;
  readonly motd?: string;
  readonly adapterMarkers?: string[];
  readonly bridgePort?: number | null;
  readonly serverSoftware?: string | null;
}

const RE_MC_VERSION = /\b(1\.\d{1,2}(?:\.\d{1,2})?|2\d\.\d{1,2}(?:\.\d{1,2})?)\b/;

export function classifyPing(ping: unknown): ProbeClassification {
  const evidence: string[] = [];
  const pingRecord = asRecord(ping);
  if (!pingRecord['ok']) {
    return {
      family: 'unreachable',
      modded: false,
      hybrid: false,
      evidence: ['server list ping failed'],
      mcVersion: null,
      protocol: null,
      versionName: null,
    };
  }
  const raw = asRecord(pingRecord['raw']);
  const rawVersion = asRecord(raw['version']);
  const versionName = toTextNullish(rawVersion['name'], '');
  const motd = toTextNullish(pingRecord['descriptionText'], '');
  const hay = `${versionName}\n${motd}`;
  const low = hay.toLowerCase();
  const fdRaw = raw['forgeData'];
  const fd = isRecord(fdRaw) ? fdRaw : null;
  const fdChannelsRaw = fd !== null ? fd['channels'] : undefined;
  const fdModsRaw = fd !== null ? fd['mods'] : undefined;
  const fdChannels = Array.isArray(fdChannelsRaw) ? fdChannelsRaw : [];
  const fdMods = Array.isArray(fdModsRaw) ? fdModsRaw : [];
  const fdText = fd !== null
    ? JSON.stringify({ channels: firstTruthy(fd['channels'], []), mods: firstTruthy(fd['mods'], []) }).toLowerCase()
    : '';
  const modinfoRaw = raw['modinfo'];
  const legacyForge = modinfoRaw !== null && modinfoRaw !== undefined && typeof modinfoRaw === 'object';
  const modinfoType = isRecord(modinfoRaw) ? modinfoRaw['type'] : undefined;

  let family = 'vanilla';
  let modded = false;
  let hybrid = false;

  // --- mod loaders (ping markers) ---
  const neoByChannels = fd !== null && (fdText.includes('neoforge') || fdChannels.some((channel: unknown) => /neoforge/i.test(String(channel))));
  const neoByName = low.includes('neoforge');
  const forgeByName = /(?:^|[^a-z])forge(?:[^a-z]|$)/.test(low) && !neoByName;
  if (fd !== null && (neoByChannels || neoByName || fdMods.some((mod: unknown) => toTextOr(readProp(mod, 'modId'), '').toLowerCase().includes('neoforge')))) {
    family = 'neoforge';
    modded = true;
    evidence.push(`NeoForge: forgeData(fmlNetworkVersion=${toTextNullish(fd['fmlNetworkVersion'], '?')}, mods=${fdMods.length}, channels=${fdChannels.length})`);
  } else if (fd !== null) {
    family = 'forge';
    modded = true;
    evidence.push(`Forge: forgeData(fmlNetworkVersion=${toTextNullish(fd['fmlNetworkVersion'], '?')}, mods=${fdMods.length}, channels=${fdChannels.length})`);
  } else if (legacyForge || forgeByName) {
    family = 'forge';
    modded = true;
    evidence.push(`Forge: ${legacyForge ? `modinfo.type=${String(modinfoType)}` : 'version/MOTD mentions Forge'}`);
  } else if (raw['isModded'] === true) {
    // NeoForge 1.21.1 marks its status JSON with isModded=true and (without a query handshake) sends no forgeData.
    family = 'neoforge';
    modded = true;
    evidence.push('status.isModded=true (NeoForge/Forge-style modded server marker; no forgeData in ping)');
  }

  // Fabric is announced in the version name only when explicitly present.
  if (low.includes('fabric') && family === 'vanilla') {
    family = 'fabric';
    modded = true;
    evidence.push('version/MOTD mentions Fabric');
  }

  // --- server software / hybrid servers (may coexist with NeoForge info) ---
  const isYouer = low.includes('youer');
  const isMohist = low.includes('mohist');
  const isArclight = low.includes('arclight');
  const isPaper = /paper(?:mc)?[\s\-_:]?\d|\bpaper\b|purpur|spigot|bukkit/.test(low);
  if (isYouer) {
    hybrid = true;
    evidence.push('version/MOTD mentions Youer (NeoForge+Paper hybrid, accepts vanilla protocol clients)');
    family = 'youer';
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

  // --- adapter markers pushed by server-side compatibility mods ---
  const markerRe = /\[(?:minecraftagentmux|mc-agent):adapter=([a-z0-9_.-]+)\]/i;
  const marker = markerRe.exec(motd) ?? markerRe.exec(versionName);
  const rawMarkerId = marker?.[1] !== undefined ? marker[1].toLowerCase() : null;
  const markerId = rawMarkerId ? canonicalAdapterId(rawMarkerId) : null;
  const adapterMarkers = markerId ? [markerId] : [];
  if (marker) {
    evidence.push(`explicit adapter marker: ${String(markerId)}${rawMarkerId !== markerId ? ` (legacy alias "${String(rawMarkerId)}")` : ''}`);
  }
  const bridgeMarkerRe = /\[(?:minecraftagentmux|mc-agent):bridge=(\d{1,5})\]/i;
  const bridgeMatch = bridgeMarkerRe.exec(motd) ?? bridgeMarkerRe.exec(versionName);
  const bridgePort = bridgeMatch ? Number(bridgeMatch[1]) : null;
  const validBridgePort = bridgePort !== null && Number.isInteger(bridgePort) && bridgePort >= 1 && bridgePort <= 65_535
    ? bridgePort
    : null;
  if (validBridgePort !== null) evidence.push(`compat HTTP bridge port=${String(validBridgePort)}`);

  // --- protocol version / MC version ---
  const protocolRaw = rawVersion['protocol'];
  const protocol = typeof protocolRaw === 'number' ? protocolRaw : null;
  let mcVersion: string | null = null;
  const matchedVersion = RE_MC_VERSION.exec(versionName);
  if (matchedVersion?.[1] !== undefined) mcVersion = matchedVersion[1];
  if (mcVersion === null) {
    const fromProtocol = versionForProtocol(protocol);
    if (fromProtocol !== null) mcVersion = fromProtocol.minecraftVersion;
  }
  if (mcVersion !== null) evidence.push(`mcVersion=${mcVersion} (protocol ${protocol ?? '?'})`);
  else evidence.push(`protocol ${protocol ?? '?'} (unknown MC version)`);

  if (pingRecord['legacy']) evidence.push('responded to legacy 1.6 ping');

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
/* Protocol login probe (Mineflayer, offline, short-lived)                    */
/* -------------------------------------------------------------------------- */

export function classifyProbeFailure(
  reason: unknown,
  errCode?: unknown,
  ctx: { readonly stage?: unknown; readonly modded?: unknown } = {},
): string {
  const text = toTextOr(reason, '');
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
    // The server closed the connection right after the NeoForge configuration handshake.
    return 'modded-reject';
  }
  if (/econnrefused|econnreset|socket|closed|hang up|disconnected|end/i.test(low) || ['ECONNRESET', 'ECONNREFUSED', 'EPIPE'].includes(String(errCode))) {
    return 'connection-closed';
  }
  return 'rejected';
}

export interface ProtocolProbeResult {
  readonly outcome: string;
  readonly stage: string;
  readonly reason: string | undefined;
  readonly errorCode: unknown;
  readonly failureKind: string | null;
  readonly username: string;
  readonly version: string | null;
  readonly protocol: number | null;
  readonly durationMs: number;
  readonly events: string[];
  /** Positive transport teardown evidence; false must not permit a real login. */
  readonly transportClosed?: boolean;
}

export interface ProtocolProbeOptions {
  readonly host?: string;
  readonly port?: number;
  readonly version?: string | null;
  readonly username?: string | undefined;
  readonly timeoutMs?: number;
  readonly spawnWaitMs?: number;
  readonly adapter?: unknown;
  readonly logger?: LoggerLike | null;
  readonly moddedHint?: boolean;
}

interface ProbeBot {
  readonly version?: unknown;
  readonly protocolVersion?: unknown;
  readonly _client?: unknown;
  readonly _mcAgentRecipeBypass?: unknown;
  on(event: 'connect' | 'spawn', listener: () => void): unknown;
  on(event: 'kicked', listener: (reason: unknown, loggedIn?: unknown) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'end', listener: (reason: unknown) => void): unknown;
  removeListener(event: 'end', listener: (reason: unknown) => void): unknown;
  once(event: 'login', listener: () => void): unknown;
  quit(reason?: string): unknown;
}

interface ProbeFinishInput {
  readonly outcome: string;
  readonly stage?: string;
  readonly reason?: string;
  readonly errorCode?: unknown;
}

function probeUsernameFor(username: string | undefined): string | undefined {
  const prefix = username?.slice(0, 14);
  if (prefix === undefined || prefix === '') return undefined;
  const candidate = `${prefix}_p`;
  return candidate.toLowerCase() === username?.toLowerCase() ? `${prefix}_q` : candidate;
}

/**
 * quit() only initiates the serializer/socket shutdown. The client may still
 * consume a player slot until the server sees that connection end.
 */
function closeProbeTransport(bot: ProbeBot, deadline: number, endSeen: boolean): Promise<boolean> {
  const client = readProp(bot, '_client');
  const rawSocket = readProp(client, 'socket');
  const socket = rawSocket instanceof net.Socket ? rawSocket : null;
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (closed: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      bot.removeListener('end', onEnd);
      socket?.removeListener('close', onClose);
      resolve(closed);
    };
    const onClose = (): void => { finish(true); };
    const onEnd = (): void => {
      // minecraft-protocol can emit end on socket timeout/error as well.
      // A concrete TCP socket must actually close; end alone is not enough.
      if (socket?.closed === true || (socket === null && readProp(client, 'ended') === true)) finish(true);
    };
    const remaining = Math.max(0, Math.min(2000, deadline - Date.now()));
    const timer = setTimeout(() => {
      // Best-effort release, but do not claim confirmation from destroy().
      socket?.destroy();
      finish(false);
    }, remaining);
    // Subscribe before quit, including the synchronous end/close case.
    bot.on('end', onEnd);
    socket?.once('close', onClose);
    if (socket?.closed === true || (socket === null && endSeen && readProp(client, 'ended') === true)) {
      finish(true);
      return;
    }
    try {
      if (readProp(client, 'ended') !== true) {
        bot.quit('probe complete');
      } else {
        // endSocket has already removed its listeners and cleared its timer.
        // A second quit would create a new close timer that it cannot clear.
        // Finish only on concrete closure, even for a half-open socket.
        socket?.destroy();
      }
    } catch {
      socket?.destroy();
    }
  });
}

/**
 * Attempt a real Mineflayer login and report the outcome.
 * Resolves (never rejects) with a structured result.
 */
export async function protocolProbe(options: ProtocolProbeOptions = {}): Promise<ProtocolProbeResult> {
  const {
    host,
    port = 25_565,
    version,
    username,
    timeoutMs = 15_000,
    spawnWaitMs = 8000,
    adapter = null,
    logger = null,
    moddedHint = false,
  } = options;
  const startedAt = Date.now();
  const events: string[] = [];
  const baseUser = username !== undefined && username !== '' ? username : `probe${Math.floor(Math.random() * 9000 + 1000)}`;
  const probeUser = baseUser.slice(0, 16);
  const result = await new Promise<ProtocolProbeResult>((resolve) => {
    let settled = false;
    let stage = 'creating';
    let bot: ProbeBot | null = null;
    let loginSeen = false;
    let endSeen = false;
    let identity: { version: unknown; protocol: unknown } | null = null;
    let spawnTimer: ReturnType<typeof setTimeout> | null = null;

    function finish(input: ProbeFinishInput): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (spawnTimer !== null) clearTimeout(spawnTimer);
      const outcome = input.outcome;
      const rawVersion: unknown = firstTruthy(identity?.version, version);
      const rawProtocol: unknown = firstTruthy(identity?.protocol) ?? null;
      const out: ProtocolProbeResult = {
        outcome,
        stage: pickString(stage, input.stage),
        reason: input.reason ? truncate(input.reason, 1500) : undefined,
        errorCode: input.errorCode,
        failureKind: outcome === 'joined' || outcome === 'login-only'
          ? null
          : classifyProbeFailure(input.reason, input.errorCode, { stage: pickString(stage, input.stage), modded: moddedHint }),
        username: probeUser,
        version: rawVersion === null || rawVersion === undefined
          ? null
          : typeof rawVersion === 'string' ? rawVersion : toText(rawVersion),
        protocol: typeof rawProtocol === 'number' ? rawProtocol : null,
        durationMs: Date.now() - startedAt,
        events: events.slice(-40),
      };
      // Do not hand off a live probe to the real backend, even on one-slot servers.
      if (bot === null) {
        resolve({ ...out, transportClosed: true });
      } else {
        void closeProbeTransport(bot, startedAt + timeoutMs, endSeen).then(
          (transportClosed) => { resolve({ ...out, transportClosed }); },
          () => { resolve({ ...out, transportClosed: false }); },
        );
      }
    }

    const timer = setTimeout(() => {
      finish({ outcome: 'timeout', stage, reason: `no result within ${String(timeoutMs)}ms` });
    }, timeoutMs);

    try {
      const adapterRecord = asRecord(adapter);
      const botOptions = asRecord(adapterRecord['botOptions']);
      const createOptions: UnknownRecord = {
        host,
        port,
        username: probeUser,
        auth: 'offline',
        hideErrors: true,
        logErrors: false,
        checkTimeoutInterval: Math.min(Math.max(timeoutMs, 5000), 20_000),
        ...(version ? { version } : {}),
        ...botOptions,
        ...((version === '1.21' || version === '1.21.1') ? { customPackets: protocol767Packets } : {}),
      };
      events.push('creating bot');
      const createBot = mineflayer.createBot as unknown as (options: UnknownRecord) => unknown;
      bot = createBot(createOptions) as ProbeBot;
      identity = { version: readProp(bot, 'version'), protocol: readProp(bot, 'protocolVersion') };
      const install = readProp(adapterRecord, 'install');
      if (typeof install === 'function') {
        try {
          (install as unknown as (this: unknown, target: unknown, context: UnknownRecord) => unknown)
            .call(adapterRecord, bot, { phase: 'probe' });
          events.push(`adapter ${String(adapterRecord['id'])} installed`);
        } catch (error: unknown) {
          events.push(`adapter install failed: ${errorText(error)}`);
        }
      }
      if (!readProp(bot, '_mcAgentRecipeBypass')) installRecipeDecoder(readProp(bot, '_client'));
      bot.on('connect', () => {
        if (settled) {
          // A pending DNS/SRV lookup can complete after a probe timed out.
          const socket = readProp(readProp(bot, '_client'), 'socket');
          if (socket instanceof net.Socket) socket.destroy();
          return;
        }
        stage = 'connected';
        events.push('connect');
      });
      bot.once('login', () => {
        if (settled) return;
        loginSeen = true;
        stage = 'login';
        identity = { version: readProp(bot, 'version'), protocol: readProp(bot, 'protocolVersion') };
        events.push('login');
        spawnTimer = setTimeout(() => {
          finish({ outcome: 'login-only', stage: 'login', reason: 'logged in but no spawn within spawn wait' });
        }, spawnWaitMs);
      });
      bot.on('spawn', () => {
        stage = 'spawn';
        identity = { version: readProp(bot, 'version'), protocol: readProp(bot, 'protocolVersion') };
        events.push('spawn');
        finish({ outcome: 'joined', stage: 'spawn' });
      });
      bot.on('kicked', (reason: unknown, loggedIn?: unknown) => {
        stage = loggedIn ? 'play' : 'configuration';
        const text = flattenChat(reason);
        events.push(`kicked(${stage}): ${truncate(text, 200)}`);
        finish({ outcome: 'rejected', stage, reason: text || 'kicked (empty reason)' });
      });
      bot.on('error', (error: unknown) => {
        events.push(`error: ${truncate(errorText(error), 200)}`);
        if (loginSeen) return; // keep waiting for spawn; some harmless errors happen after login
        finish({ outcome: 'error', stage, reason: errorText(error), errorCode: errorCode(error) });
      });
      bot.on('end', (reason: unknown) => {
        endSeen = true;
        events.push(`end: ${truncate(toTextOr(reason, ''), 200)}`);
        if (loginSeen) {
          if (stage !== 'spawn') {
            finish({ outcome: 'login-only', stage: 'login', reason: `connection ended after login (${toTextOr(reason, 'no reason')})` });
          }
          return;
        }
        finish({
          outcome: 'rejected',
          stage,
          reason: `connection ended during ${stage}${reason ? `: ${toText(reason)}` : ''}`,
        });
      });
    } catch (error: unknown) {
      finish({ outcome: 'error', stage, reason: errorText(error), errorCode: errorCode(error) });
    }
  });
  safeDebug(logger, 'protocol probe result', result);
  return result;
}

/* -------------------------------------------------------------------------- */
/* Composite probe                                                            */
/* -------------------------------------------------------------------------- */

export interface SkippedLoginProbe {
  readonly outcome: 'skipped';
  readonly reason: string;
  readonly failureKind: 'unsupported-version';
}

export interface PreProbeContext {
  readonly ping: ServerListPingResult;
  readonly classification: ProbeClassification;
  readonly clientVersion: ResolvedClientVersion;
  readonly stage: string;
}

export interface ProbeServerOptions {
  readonly host: string;
  readonly port?: number;
  readonly version?: string | null;
  readonly timeoutMs?: number;
  readonly loginProbe?: boolean;
  readonly probeTimeoutMs?: number;
  readonly username?: string;
  readonly adapter?: unknown;
  readonly adapterForProbe?: ((ctx: PreProbeContext) => unknown) | null;
  readonly logger?: LoggerLike | null;
  readonly signal?: unknown;
}

export interface ServerProbeResult {
  readonly host: string;
  readonly port: number;
  readonly probedAt: string;
  readonly durationMs: number;
  readonly ping: ServerListPingResult;
  readonly classification: ProbeClassification;
  readonly clientVersion: ResolvedClientVersion;
  readonly loginProbe: ProtocolProbeResult | SkippedLoginProbe | null;
  readonly preProbeAdapter?: unknown;
}

export async function probeServer(options: ProbeServerOptions): Promise<ServerProbeResult> {
  const {
    host,
    port = 25_565,
    version,
    timeoutMs = 5000,
    loginProbe = true,
    probeTimeoutMs = 15_000,
    username,
    adapter = null,
    adapterForProbe = null,
    logger = null,
  } = options;
  const startedAt = Date.now();
  const ping = await serverListPing({
    host,
    port,
    timeoutMs,
    protocol: protocolForVersion(version) ?? DEFAULT_PROTOCOL,
  });
  const classification = classifyPing(ping);
  const clientVersion = resolveClientVersion({ requested: version, ping });
  const result: {
    host: string;
    port: number;
    probedAt: string;
    durationMs: number;
    ping: ServerListPingResult;
    classification: ProbeClassification;
    clientVersion: ResolvedClientVersion;
    loginProbe: ProtocolProbeResult | SkippedLoginProbe | null;
    preProbeAdapter?: unknown;
  } = {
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
        reason: `protocol bot has no Mineflayer data for version ${toTextOr(clientVersion.version, '(unknown)')} (supported: ${supportedVersions().join(', ')})`,
        failureKind: 'unsupported-version',
      };
    } else {
      let probeAdapter: unknown = adapter;
      if (!probeAdapter && typeof adapterForProbe === 'function') {
        try {
          probeAdapter = adapterForProbe({ ping, classification, clientVersion, stage: 'pre-probe' });
          if (probeAdapter) {
            result.preProbeAdapter = firstTruthy(readProp(probeAdapter, 'id'), readProp(probeAdapter, 'adapterId')) ?? null;
          }
        } catch (error: unknown) {
          safeWarn(logger, 'adapterForProbe failed', warningMessage(error));
        }
      }
      result.loginProbe = await protocolProbe({
        host,
        port,
        version: clientVersion.version,
        // Keep the probe distinct even when the real account name is already 16 characters.
        username: probeUsernameFor(username),
        timeoutMs: probeTimeoutMs,
        adapter: probeAdapter,
        logger,
        moddedHint: classification.modded,
      });
    }
  }
  result.durationMs = Date.now() - startedAt;
  return result;
}

export { sleep };
