/**
 * Server adapter registry (protocol-bot compatibility profiles).
 *
 * Adapters can be matched explicitly via the SLP marker
 * `[minecraftagentmux:adapter=<id>]` (legacy `[mc-agent:adapter=<id>]` and the
 * `mcagent-compat` id remain aliases) or by signature inspection of the ping
 * classification and protocol login probe result.
 */
import { installRecipePacketBypass } from './compat.ts';
import {
  asRecord,
  isObjectLike,
  readProp,
  toText,
  toTextOr,
  type UnknownRecord,
} from './types.ts';

export type AdapterInstall = (bot: unknown, context?: UnknownRecord) => unknown;

export interface AdapterMatchContext {
  readonly ping?: unknown;
  readonly classification?: UnknownRecord | undefined;
  readonly probe?: unknown;
  readonly registry?: unknown;
  readonly [key: string]: unknown;
}

export interface AdapterPrepareContext {
  readonly ping?: unknown;
  readonly classification?: UnknownRecord | undefined;
  readonly probe?: unknown;
  readonly stage?: string;
  readonly [key: string]: unknown;
}

export interface AdapterMatchResult {
  readonly matched: boolean;
  readonly confidence?: number;
  readonly evidence?: readonly string[];
  readonly reason?: string;
}

export interface AdapterPrepareResult {
  readonly id?: string;
  readonly install?: AdapterInstall;
  readonly botOptions?: UnknownRecord;
  readonly [key: string]: unknown;
}

export interface AdapterDefinition {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  readonly backend?: string;
  readonly priority?: number;
  readonly detection?: string;
  readonly match?: (ctx: AdapterMatchContext) => AdapterMatchResult | null | undefined;
  readonly prepare?: (ctx: AdapterPrepareContext) => AdapterPrepareResult | null | undefined;
  readonly install?: AdapterInstall;
  readonly notes?: string;
  readonly unregistered?: boolean;
  readonly botOptions?: UnknownRecord;
  readonly [key: string]: unknown;
}

export interface RegisteredAdapter extends AdapterDefinition {
  readonly backend: string;
  readonly priority: number;
}

export interface PreparedAdapter extends RegisteredAdapter {
  readonly id: string;
  readonly adapter: RegisteredAdapter;
}

export interface AdapterMatch {
  readonly id: string;
  readonly adapter: RegisteredAdapter;
  readonly confidence: number;
  readonly evidence: readonly string[];
  readonly reason: string;
  readonly priority: number;
}

export interface AdapterSummary {
  readonly id: string;
  readonly mode: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
  readonly backend: string;
  readonly priority: number;
  readonly detection: string | null;
  readonly installsClientHooks: boolean;
  readonly notes: string | null;
}

export const protocolOk = (outcome: unknown): boolean => outcome === 'joined' || outcome === 'login-only';

/** Legacy adapter-id aliases kept for old server jars/configs. */
export const ADAPTER_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'mcagent-compat': 'minecraftagentmux-compat',
});

export function canonicalAdapterId(id: string): string {
  return Object.hasOwn(ADAPTER_ALIASES, id) ? (ADAPTER_ALIASES[id] ?? id) : id;
}

function markerList(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).map((item: unknown) => canonicalAdapterId(String(item)));
}

function classificationOf(ctx: AdapterMatchContext | AdapterPrepareContext | undefined): UnknownRecord {
  return asRecord(ctx?.classification);
}

function probeLoginProbe(ctx: AdapterMatchContext | AdapterPrepareContext | undefined): UnknownRecord {
  return asRecord(readProp(ctx?.probe, 'loginProbe'));
}

function isPaperLike(classification: UnknownRecord | undefined): boolean {
  return classification?.['family'] === 'paper'
    || classification?.['serverSoftware'] === 'Paper/Purpur/Spigot'
    || classification?.['serverSoftware'] === 'Youer';
}

function makeRecipeBypassInstaller(): AdapterInstall {
  return (bot: unknown): undefined => {
    // Must be installed synchronously right after createBot(), before login.
    const client = readProp(bot, '_client');
    const control = installRecipePacketBypass(client, { enabled: true });
    if (isObjectLike(bot)) bot['_mcAgentRecipeBypass'] = control;
    return undefined;
  };
}

/** Built-in adapter definitions. */
export function builtinAdapters(): AdapterDefinition[] {
  const recipeBypass = makeRecipeBypassInstaller();
  return [
    {
      id: 'minecraftagentmux-compat',
      title: 'MinecraftAgentMux-Compat (self-developed NeoForge 21.1.x server compat mod)',
      description:
        'NeoForge 21.1.x server running the self-developed compat-mod/ (mod id minecraftagentmux_compat, display name MinecraftAgentMux-Compat): admits plain vanilla-protocol clients (Mineflayer/Azalea) by tolerating required payload negotiation and skipping mandatory registry data maps / extended clientbound enums / custom feature flags only for non-NeoForge connections, isolates OTHER PLAY connections with a clean VanillaCompatPacketEncoder (preventing third-party PacketEncoder rewriters like BandwidthOptimizer from wrapping unnegotiated packets) and sanitizes non-vanilla DataComponentTypes / extended Rarity / EntityDataSerializers / Particles / Recipes on the wire, safely drops/records unsupported clientbound mod payloads and ignores inbound mod payloads, announces [minecraftagentmux:adapter=minecraftagentmux-compat] in SLP, and exposes structured /mcagent JSON commands plus a standard 9x6 chest menu. A real client is never started.',
      backend: 'mineflayer',
      priority: 90,
      detection: 'explicit marker [minecraftagentmux:adapter=minecraftagentmux-compat] (SLP MOTD, appended by the mod; legacy [mc-agent:adapter=<id>] markers and adapter id "mcagent-compat" are still recognized as aliases)',
      match(ctx: AdapterMatchContext): AdapterMatchResult | null {
        const cl = classificationOf(ctx);
        const markers = markerList(cl['adapterMarkers']);
        if (!markers.includes('minecraftagentmux-compat')) return null;
        const p = probeLoginProbe(ctx);
        const probeOk = protocolOk(p['outcome']);
        const evidence = [
          'Server List Ping advertises [minecraftagentmux:adapter=minecraftagentmux-compat]',
          ...(cl['modded'] ? [`modded server family=${String(cl['family'])} admitted by the minecraftagentmux_compat mod (MinecraftAgentMux-Compat, vanilla-protocol connection path)`] : []),
          ...(probeOk ? [`protocol login probe succeeded (${String(p['outcome'])} at ${String(p['stage'])} in ${String(p['durationMs'])}ms)`] : []),
          'minecraftagentmux_compat provides /mcagent status|payloads|session|datamaps|menu JSON interfaces and records skipped mod payloads',
        ];
        return {
          matched: true,
          confidence: 0.97,
          evidence,
          reason: 'server explicitly advertises the self-developed minecraftagentmux-compat (MinecraftAgentMux-Compat) NeoForge compat mod (protocol bot admitted directly; no game client needed)',
        };
      },
      prepare(ctx: AdapterPrepareContext): AdapterPrepareResult | null {
        const cl = classificationOf(ctx);
        const markers = markerList(cl['adapterMarkers']);
        if (!markers.includes('minecraftagentmux-compat')) return null;
        if (!cl['modded']) return null;
        // Modded recipe serializers are not part of mineflayer's static 1.21.1 ProtoDef
        // schema; dropping the declare_recipes frame (0x77 on 1.20.6/1.21.1) avoids a
        // client-side parse error while keeping the rest of the connection intact.
        return { id: 'minecraftagentmux-compat', install: recipeBypass, botOptions: {} };
      },
      notes:
        'Self-developed MinecraftAgentMux-Compat mod source in compat-mod/ (mod id minecraftagentmux_compat, NeoForge 21.1.x, server only). v0.4.0 isolates ConnectionType.OTHER PLAY connections from third-party PacketEncoder rewriters (e.g. BandwidthOptimizer transparent transport) and sanitizes non-vanilla DataComponentTypes, extended Rarity ordinals, EntityDataSerializers, ParticleTypes, and RecipeSerializers/custom Ingredients on the wire, while keeping real NeoForge clients untouched. Also skips mandatory registry data maps / extended clientbound enums / custom feature flags and drops modded 1.21.1 declare_recipes frames client-side when enabled. Once connected, the bot/AI can use /mcagent status, /mcagent payloads, /mcagent registry, /mcagent players|nearby|where and /mcagent menu.',
    },
    {
      id: 'azalea-bridge',
      title: 'Azalea Bridge (NeoForge server-side compat coremod)',
      description:
        'NeoForge server with the azalea-bridge coremod (azalea-lab): ASM-patches NetworkComponentNegotiator, ConfigurationInitialization and NetworkRegistry so non-NeoForge protocol clients can join. Detected explicitly by a ping adapter marker.',
      backend: 'mineflayer',
      priority: 85,
      detection: 'explicit marker [minecraftagentmux:adapter=azalea-bridge] (legacy [mc-agent:adapter=...] also accepted)',
      match(ctx: AdapterMatchContext): AdapterMatchResult | null {
        const cl = classificationOf(ctx);
        if (!markerList(cl['adapterMarkers']).includes('azalea-bridge')) return null;
        return {
          matched: true,
          confidence: 0.95,
          evidence: [
            'Server List Ping advertises [minecraftagentmux:adapter=azalea-bridge]',
            ...(protocolOk(probeLoginProbe(ctx)['outcome']) ? [`protocol login probe succeeded (${String(probeLoginProbe(ctx)['outcome'])} in ${String(probeLoginProbe(ctx)['durationMs'])}ms)`] : []),
          ],
          reason: 'server explicitly advertises the azalea-bridge NeoForge compat coremod',
        };
      },
    },
    {
      id: 'neoforge-bot-compat',
      title: 'NeoForge bot compatibility (detected signature / marker)',
      description:
        'NeoForge-style server that accepts a vanilla-protocol Mineflayer login even though it is modded. Detected by the signature "modded NeoForge ping + successful Mineflayer protocol login" or by the explicit marker [minecraftagentmux:adapter=neoforge-bot-compat]. A real client is not started; the protocol bot connects directly.',
      backend: 'mineflayer',
      priority: 80,
      detection: 'signature: classification.modded && protocolProbe joined/login-only, or explicit marker',
      match(ctx: AdapterMatchContext): AdapterMatchResult | null {
        const cl = classificationOf(ctx);
        if (!cl['modded']) return null;
        const marker = markerList(cl['adapterMarkers']).includes('neoforge-bot-compat');
        const login = probeLoginProbe(ctx);
        const probeOk = protocolOk(login['outcome']);
        if (marker) {
          return {
            matched: true,
            confidence: 0.95,
            evidence: ['Server List Ping advertises [minecraftagentmux:adapter=neoforge-bot-compat]', ...(probeOk ? [`protocol login probe succeeded (${String(login['outcome'])})`] : [])],
            reason: 'server explicitly advertises the neoforge-bot-compat adapter',
          };
        }
        if (!probeOk) return null;
        const clEvidence = Array.isArray(cl['evidence']) ? cl['evidence'] : [];
        const firstEvidence = toTextOr(clEvidence[0], 'modded status');
        return {
          matched: true,
          confidence: 0.78,
          evidence: [
            `modded server family=${toText(cl['family'])} (${firstEvidence})`,
            `vanilla-protocol Mineflayer login probe succeeded: outcome=${String(login['outcome'])}, stage=${String(login['stage'])}, ${String(login['durationMs'])}ms`,
            'meaning: the server either has no client-required network components, or a server-side compat coremod (e.g. azalea-bridge / neoforge-bot-compat) bypassed NeoForge negotiation',
          ],
          reason: 'modded NeoForge-style server accepted a plain Mineflayer protocol login (server-side compat or no client-required components)',
        };
      },
    },
    {
      id: 'youer',
      title: 'Youer / Mohist hybrid server (Qiandengji-style)',
      description:
        'NeoForge+Paper hybrid server (Youer/Mohist/Arclight) that accepts vanilla protocol clients, as used by the Qiandengji (千灯纪) Youer 1.21.1 server. On 1.20.6 the Paper recipe-packet bypass is applied automatically.',
      backend: 'mineflayer',
      priority: 70,
      detection: 'Server List Ping version/MOTD mentions Youer/Mohist/Arclight',
      match(ctx: AdapterMatchContext): AdapterMatchResult | null {
        const cl = classificationOf(ctx);
        const marker = markerList(cl['adapterMarkers']).includes('youer');
        const byName = cl['family'] === 'youer' || cl['serverSoftware'] === 'Youer';
        if (!marker && !byName) return null;
        const ev: string[] = [];
        if (marker) ev.push('Server List Ping advertises [minecraftagentmux:adapter=youer]');
        if (cl['serverSoftware']) ev.push(`ping software=${toText(cl['serverSoftware'])}`);
        if (cl['hybrid']) ev.push('hybrid modded+plugins server');
        const login = probeLoginProbe(ctx);
        if (ctx.probe && protocolOk(login['outcome'])) ev.push(`protocol login probe succeeded (${String(login['outcome'])})`);
        return {
          matched: true,
          confidence: marker ? 0.95 : 0.85,
          evidence: ev,
          reason: 'hybrid Youer-style server accepts Mineflayer protocol clients without a real client',
        };
      },
      prepare(ctx: AdapterPrepareContext): AdapterPrepareResult | null {
        const cl = classificationOf(ctx);
        const isYouer = markerList(cl['adapterMarkers']).includes('youer') || cl['family'] === 'youer' || cl['serverSoftware'] === 'Youer';
        if (!isYouer) return null;
        if (cl['mcVersion'] === '1.20.6') return { id: 'youer', install: recipeBypass, botOptions: {} };
        return null;
      },
      notes: 'The Qiandengji server also provides server-side RPG plugins; they are not required to log in with a protocol bot. Its 1.20.6 recipe workaround is a client-side module, applied here per adapter and per connection.',
    },
    {
      id: 'paper-recipe-compat',
      title: 'Paper 1.20.6 recipe-packet compatibility',
      description:
        'Client-side workaround for Paper/Purpur/Spigot 1.20.6 servers whose declare_recipes packet breaks Mineflayer 4.39.x (play state 0x77). Drops only that packet before ProtoDef parsing. Ported from the Qiandengji compat module.',
      backend: 'mineflayer',
      priority: 60,
      detection: 'Server List Ping family=paper/youer/hybrid and mcVersion=1.20.6',
      match(ctx: AdapterMatchContext): AdapterMatchResult | null {
        const cl = classificationOf(ctx);
        const marker = markerList(cl['adapterMarkers']).includes('paper-recipe-compat');
        const applies = isPaperLike(cl) && cl['mcVersion'] === '1.20.6';
        if (!marker && !applies) return null;
        return {
          matched: true,
          confidence: 0.8,
          evidence: [
            ...(marker ? ['Server List Ping advertises [minecraftagentmux:adapter=paper-recipe-compat]'] : []),
            `Paper-family 1.20.6 server (family=${toText(cl['family'])}, software=${toTextOr(cl['serverSoftware'], 'Paper-like')})`,
            'client-side recipe bypass is installed synchronously after createBot()',
          ],
          reason: 'Paper 1.20.6 declare_recipes packet is skipped on the client side so Mineflayer can stay connected',
        };
      },
      install: recipeBypass,
      prepare(ctx: AdapterPrepareContext): AdapterPrepareResult | null {
        const cl = classificationOf(ctx);
        if (!isPaperLike(cl) || cl['mcVersion'] !== '1.20.6') return null;
        return { id: 'paper-recipe-compat', install: recipeBypass, botOptions: {} };
      },
      notes: 'Server recipe synchronization is lost; local static recipes remain usable.',
    },
  ];
}

/** Adapter used for explicit, unregistered markers: generic Mineflayer profile. */
export function genericMarkerAdapter(id: string): RegisteredAdapter {
  return {
    id,
    title: `Custom protocol-bot adapter (${id})`,
    description: `Unregistered adapter id "${id}" advertised by the server via [minecraftagentmux:adapter=${id}] (legacy [mc-agent:adapter=...] also accepted). Uses the generic Mineflayer protocol-bot profile (no extra hooks).`,
    backend: 'mineflayer',
    priority: 50,
    detection: `explicit marker [minecraftagentmux:adapter=${id}]`,
    unregistered: true,
    match(ctx: AdapterMatchContext): AdapterMatchResult | null {
      const cl = classificationOf(ctx);
      const markersRaw = cl['adapterMarkers'];
      const markers = Array.isArray(markersRaw) ? markersRaw : [];
      if (!markers.includes(id)) return null;
      const login = probeLoginProbe(ctx);
      return {
        matched: true,
        confidence: 0.8,
        evidence: [
          `Server List Ping advertises [minecraftagentmux:adapter=${id}]`,
          ...(protocolOk(login['outcome']) ? [`protocol login probe succeeded (${String(login['outcome'])})`] : []),
        ],
        reason: `server advertises custom adapter "${id}" (unregistered; generic protocol-bot profile)`,
      };
    },
  };
}

export class AdapterRegistry {
  readonly map: Map<string, RegisteredAdapter>;

  constructor(adapters: readonly AdapterDefinition[] = builtinAdapters()) {
    this.map = new Map<string, RegisteredAdapter>();
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: AdapterDefinition | null | undefined): this {
    if (adapter === null || adapter === undefined || typeof adapter.id !== 'string' || !/^[a-z0-9][a-z0-9_.-]*$/.test(adapter.id)) {
      throw new Error(`Invalid adapter id: ${String(adapter?.id)}`);
    }
    if (this.map.has(adapter.id)) throw new Error(`Adapter already registered: ${adapter.id}`);
    this.map.set(adapter.id, { backend: 'mineflayer', priority: 50, ...adapter });
    return this;
  }

  get(id: unknown): RegisteredAdapter | null {
    const key = typeof id === 'string' ? id : String(id);
    return this.map.get(canonicalAdapterId(key)) ?? null;
  }

  /** Resolve an adapter for manual `adapted:<id>` selection. */
  resolve(id: string): RegisteredAdapter {
    const canonical = canonicalAdapterId(id);
    const reg = this.get(canonical);
    if (reg !== null) return reg;
    // Allow manual selection of a custom marker id (generic profile).
    return genericMarkerAdapter(canonical);
  }

  list(): AdapterSummary[] {
    return [...this.map.values()].map((adapter): AdapterSummary => ({
      id: adapter.id,
      mode: `adapted:${adapter.id}`,
      title: adapter.title,
      description: adapter.description,
      backend: adapter.backend,
      priority: adapter.priority,
      detection: adapter.detection ?? null,
      installsClientHooks: typeof adapter.install === 'function' || adapter.prepare !== undefined,
      notes: adapter.notes ?? null,
    }));
  }

  /** Returns matched adapters sorted by priority + confidence, including explicit custom markers. */
  match(ctx: AdapterMatchContext | undefined): AdapterMatch[] {
    // Normalize legacy adapter marker ids before matching so old server jars/configs
    // still resolve to the canonical adapter.
    const rawCl = ctx?.classification;
    const normMarkers = markerList(rawCl?.['adapterMarkers']);
    const normCtx: AdapterMatchContext = rawCl
      ? { ...ctx, classification: { ...rawCl, adapterMarkers: normMarkers } }
      : (ctx ?? {});
    const matches: AdapterMatch[] = [];
    for (const adapter of this.map.values()) {
      if (typeof adapter.match !== 'function') continue;
      try {
        const result = adapter.match(normCtx);
        if (result?.matched) {
          matches.push({
            id: adapter.id,
            adapter,
            confidence: result.confidence ?? 0.7,
            evidence: result.evidence ?? [],
            reason: result.reason ?? '',
            priority: adapter.priority,
          });
        }
      } catch {
        // A failed matcher is not evidence that the adapter is compatible.
        continue;
      }
    }
    // Explicit custom markers that are not registered.
    for (const marker of normMarkers) {
      if (!this.map.has(marker) && !matches.some((item) => item.id === marker)) {
        const adapter = genericMarkerAdapter(marker);
        const result = adapter.match?.(normCtx);
        if (result?.matched) {
          matches.push({
            id: marker,
            adapter,
            confidence: result.confidence ?? 0.8,
            evidence: result.evidence ?? [],
            reason: result.reason ?? '',
            priority: adapter.priority,
          });
        }
      }
    }
    const markers = new Set(normMarkers);
    matches.sort((a, b) => Number(markers.has(b.id)) - Number(markers.has(a.id))
      || (b.priority + b.confidence * 10) - (a.priority + a.confidence * 10));
    return matches;
  }

  /**
   * Adapter hooks needed BEFORE the protocol login probe (e.g. the client-side
   * 1.20.6 recipe bypass). Uses only ping/classification information.
   */
  pickForProbe(
    { ping, classification }: { ping?: unknown; classification?: UnknownRecord | null } = {},
  ): PreparedAdapter | null {
    const normalized: UnknownRecord | null | undefined = classification
      ? { ...classification, adapterMarkers: markerList(classification['adapterMarkers']) }
      : classification;
    const ctx: AdapterPrepareContext = {
      ping,
      classification: normalized ?? undefined,
      probe: null,
      stage: 'pre-probe',
    };
    for (const adapter of this.map.values()) {
      if (typeof adapter.prepare !== 'function') continue;
      try {
        const prepared = adapter.prepare(ctx);
        if (prepared) return { ...adapter, ...prepared, id: adapter.id, adapter };
      } catch {
        // Ignore broken prepare hooks.
      }
    }
    return null;
  }
}

export function createDefaultRegistry(extra: readonly AdapterDefinition[] = []): AdapterRegistry {
  const registry = new AdapterRegistry();
  for (const adapter of extra) registry.register(adapter);
  return registry;
}
