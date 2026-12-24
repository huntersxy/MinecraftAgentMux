/**
 * Server adapter registry.
 *
 * An adapter describes a known server-side compatibility layer that lets a
 * plain protocol bot (Mineflayer) join a server that would otherwise need a
 * real modded client. Adapters can be matched:
 *   - explicitly: the server advertises `[minecraftagentmux:adapter=<id>]` in its MOTD
 *     or version name (Server List Ping); the legacy `[mc-agent:adapter=<id>]`
 *     namespace is still parsed for compatibility with older compat-mod jars;
 *   - by signature: adapter.match() inspects the ping classification and the
 *     real protocol login probe result.
 *
 * Adapters are registered in code here (registerAdapter) and can be extended
 * from tests or host code via AdapterRegistry.register().
 */
import { installRecipePacketBypass } from './mineflayer-compat.js';

export const protocolOk = (outcome) => outcome === 'joined' || outcome === 'login-only';

/**
 * Legacy adapter-id aliases (pre-rename MinecraftAgentMux / mc-agent names).
 * Kept so old server jars/configs that still advertise the legacy id keep routing
 * to the same registered adapter; all new markers/docs/tests use the canonical id.
 */
export const ADAPTER_ALIASES = Object.freeze({
  'mcagent-compat': 'minecraftagentmux-compat',
});

export function canonicalAdapterId(id) {
  return Object.hasOwn(ADAPTER_ALIASES, id) ? ADAPTER_ALIASES[id] : id;
}

function isPaperLike(classification) {
  return classification?.family === 'paper' || classification?.serverSoftware === 'Paper/Purpur/Spigot' || classification?.serverSoftware === 'Youer';
}

function makeRecipeBypassInstaller() {
  return (bot) => {
    // Must be installed synchronously right after createBot(), before login.
    bot._mcAgentRecipeBypass = installRecipePacketBypass(bot._client, { enabled: true });
  };
}

/** Built-in adapter definitions. */
export function builtinAdapters() {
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
      match(ctx) {
        const cl = ctx.classification;
        const markers = (cl?.adapterMarkers || []).map(canonicalAdapterId);
        if (!markers.includes('minecraftagentmux-compat')) return null;
        const p = ctx.probe?.loginProbe;
        const probeOk = protocolOk(p?.outcome);
        const evidence = [
          'Server List Ping advertises [minecraftagentmux:adapter=minecraftagentmux-compat]',
          ...(cl.modded ? [`modded server family=${cl.family} admitted by the minecraftagentmux_compat mod (MinecraftAgentMux-Compat, vanilla-protocol connection path)`] : []),
          ...(probeOk ? [`protocol login probe succeeded (${p.outcome} at ${p.stage} in ${p.durationMs}ms)`] : []),
          'minecraftagentmux_compat provides /mcagent status|payloads|session|datamaps|menu JSON interfaces and records skipped mod payloads',
        ];
        return {
          matched: true,
          confidence: 0.97,
          evidence,
          reason: 'server explicitly advertises the self-developed minecraftagentmux-compat (MinecraftAgentMux-Compat) NeoForge compat mod (protocol bot admitted directly; no game client needed)',
        };
      },
      prepare(ctx) {
        const cl = ctx.classification;
        const markers = (cl?.adapterMarkers || []).map(canonicalAdapterId);
        if (!markers.includes('minecraftagentmux-compat')) return null;
        if (!cl.modded) return null;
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
      match(ctx) {
        if (!ctx.classification?.adapterMarkers?.includes('azalea-bridge')) return null;
        return {
          matched: true,
          confidence: 0.95,
          evidence: [
            'Server List Ping advertises [minecraftagentmux:adapter=azalea-bridge]',
            ...(protocolOk(ctx.probe?.loginProbe?.outcome) ? [`protocol login probe succeeded (${ctx.probe.loginProbe.outcome} in ${ctx.probe.loginProbe.durationMs}ms)`] : []),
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
      match(ctx) {
        const cl = ctx.classification;
        if (!cl?.modded) return null;
        const marker = cl.adapterMarkers?.includes('neoforge-bot-compat');
        const probeOk = protocolOk(ctx.probe?.loginProbe?.outcome);
        if (marker) {
          return {
            matched: true,
            confidence: 0.95,
            evidence: ['Server List Ping advertises [minecraftagentmux:adapter=neoforge-bot-compat]', ...(probeOk ? [`protocol login probe succeeded (${ctx.probe.loginProbe.outcome})`] : [])],
            reason: 'server explicitly advertises the neoforge-bot-compat adapter',
          };
        }
        if (!probeOk) return null;
        const p = ctx.probe.loginProbe;
        return {
          matched: true,
          confidence: 0.78,
          evidence: [
            `modded server family=${cl.family} (${cl.evidence[0] || 'modded status'})`,
            `vanilla-protocol Mineflayer login probe succeeded: outcome=${p.outcome}, stage=${p.stage}, ${p.durationMs}ms`,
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
      match(ctx) {
        const cl = ctx.classification;
        const marker = cl?.adapterMarkers?.includes('youer');
        const byName = cl?.family === 'youer' || cl?.serverSoftware === 'Youer';
        if (!marker && !byName) return null;
        const ev = [];
        if (marker) ev.push('Server List Ping advertises [minecraftagentmux:adapter=youer]');
        if (cl.serverSoftware) ev.push(`ping software=${cl.serverSoftware}`);
        if (cl.hybrid) ev.push('hybrid modded+plugins server');
        if (ctx.probe?.loginProbe && protocolOk(ctx.probe.loginProbe.outcome)) ev.push(`protocol login probe succeeded (${ctx.probe.loginProbe.outcome})`);
        return {
          matched: true,
          confidence: marker ? 0.95 : 0.85,
          evidence: ev,
          reason: 'hybrid Youer-style server accepts Mineflayer protocol clients without a real client',
        };
      },
      prepare(ctx) {
        const cl = ctx.classification;
        const isYouer = cl?.adapterMarkers?.includes('youer') || cl?.family === 'youer' || cl?.serverSoftware === 'Youer';
        if (!isYouer) return null;
        if (cl?.mcVersion === '1.20.6') return { id: 'youer', install: recipeBypass, botOptions: {} };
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
      match(ctx) {
        const cl = ctx.classification;
        const marker = cl?.adapterMarkers?.includes('paper-recipe-compat');
        const applies = isPaperLike(cl) && cl?.mcVersion === '1.20.6';
        if (!marker && !applies) return null;
        return {
          matched: true,
          confidence: 0.8,
          evidence: [
            ...(marker ? ['Server List Ping advertises [minecraftagentmux:adapter=paper-recipe-compat]'] : []),
            `Paper-family 1.20.6 server (family=${cl.family}, software=${cl.serverSoftware || 'Paper-like'})`,
            'client-side recipe bypass is installed synchronously after createBot()',
          ],
          reason: 'Paper 1.20.6 declare_recipes packet is skipped on the client side so Mineflayer can stay connected',
        };
      },
      install: recipeBypass,
      prepare(ctx) {
        const cl = ctx.classification;
        if (!isPaperLike(cl) || cl?.mcVersion !== '1.20.6') return null;
        return { id: 'paper-recipe-compat', install: recipeBypass, botOptions: {} };
      },
      notes: 'Server recipe synchronization is lost; local static recipes remain usable.',
    },
  ];
}

/** Adapter used for explicit, unregistered markers: generic Mineflayer profile. */
export function genericMarkerAdapter(id) {
  return {
    id,
    title: `Custom protocol-bot adapter (${id})`,
    description: `Unregistered adapter id "${id}" advertised by the server via [minecraftagentmux:adapter=${id}] (legacy [mc-agent:adapter=...] also accepted). Uses the generic Mineflayer protocol-bot profile (no extra hooks).`,
    backend: 'mineflayer',
    priority: 50,
    detection: `explicit marker [minecraftagentmux:adapter=${id}]`,
    unregistered: true,
    match(ctx) {
      const markers = ctx.classification?.adapterMarkers || [];
      if (!markers.includes(id)) return null;
      return {
        matched: true,
        confidence: 0.8,
        evidence: [`Server List Ping advertises [minecraftagentmux:adapter=${id}]`, ...(protocolOk(ctx.probe?.loginProbe?.outcome) ? [`protocol login probe succeeded (${ctx.probe.loginProbe.outcome})`] : [])],
        reason: `server advertises custom adapter "${id}" (unregistered; generic protocol-bot profile)`,
      };
    },
  };
}

export class AdapterRegistry {
  constructor(adapters = builtinAdapters()) {
    this.map = new Map();
    for (const a of adapters) this.register(a);
  }

  register(adapter) {
    if (!adapter || typeof adapter.id !== 'string' || !/^[a-z0-9][a-z0-9_.-]*$/.test(adapter.id)) {
      throw new Error(`Invalid adapter id: ${adapter?.id}`);
    }
    if (this.map.has(adapter.id)) throw new Error(`Adapter already registered: ${adapter.id}`);
    this.map.set(adapter.id, { backend: 'mineflayer', priority: 50, ...adapter });
    return this;
  }

  get(id) {
    return this.map.get(canonicalAdapterId(id)) || null;
  }

  /** Resolve an adapter for manual `adapted:<id>` selection. */
  resolve(id) {
    const canonical = canonicalAdapterId(id);
    const reg = this.get(canonical);
    if (reg) return reg;
    // Allow manual selection of a custom marker id (generic profile).
    return genericMarkerAdapter(canonical);
  }

  list() {
    return [...this.map.values()].map((a) => ({
      id: a.id,
      mode: `adapted:${a.id}`,
      title: a.title,
      description: a.description,
      backend: a.backend,
      priority: a.priority,
      detection: a.detection || null,
      installsClientHooks: typeof a.install === 'function' || !!a.prepare,
      notes: a.notes || null,
    }));
  }

  /** Returns matched adapters sorted by priority + confidence, including explicit custom markers. */
  match(ctx) {
    // Normalize legacy adapter marker ids (e.g. mcagent-compat) before matching so
    // old server jars/configs still resolve to the canonical adapter.
    const rawCl = ctx?.classification;
    const normMarkers = (rawCl?.adapterMarkers || []).map(canonicalAdapterId);
    const normCtx = rawCl ? { ...ctx, classification: { ...rawCl, adapterMarkers: normMarkers } } : ctx;
    const matches = [];
    for (const a of this.map.values()) {
      if (typeof a.match !== 'function') continue;
      try {
        const r = a.match(normCtx);
        if (r?.matched) matches.push({ id: a.id, adapter: a, confidence: r.confidence ?? 0.7, evidence: r.evidence || [], reason: r.reason || '', priority: a.priority ?? 50 });
      } catch {
        // A failed matcher is not evidence that the adapter is compatible.
        continue;
      }
    }
    // explicit custom markers that are not registered
    for (const marker of normMarkers) {
      if (!this.map.has(marker) && !matches.some((m) => m.id === marker)) {
        const a = genericMarkerAdapter(marker);
        const r = a.match(normCtx);
        if (r?.matched) matches.push({ id: marker, adapter: a, confidence: r.confidence ?? 0.8, evidence: r.evidence || [], reason: r.reason || '', priority: a.priority });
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
  pickForProbe({ ping, classification }) {
    const normalized = classification
      ? { ...classification, adapterMarkers: (classification.adapterMarkers || []).map(canonicalAdapterId) }
      : classification;
    const ctx = { ping, classification: normalized, probe: null, stage: 'pre-probe' };
    for (const a of this.map.values()) {
      if (typeof a.prepare !== 'function') continue;
      try {
        const prepared = a.prepare(ctx);
        if (prepared) return { ...a, ...prepared, id: a.id, adapter: a };
      } catch {
        /* ignore broken prepare */
      }
    }
    return null;
  }
}

export function createDefaultRegistry(extra = []) {
  const reg = new AdapterRegistry();
  for (const a of extra) reg.register(a);
  return reg;
}
