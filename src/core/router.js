/**
 * Mode decision engine.
 *
 * Resolves a requested mode (`auto` | `mineflayer` | `adapted:<id>` | `headlessmc`)
 * against probe evidence into a concrete decision:
 *   { mode, backend, adapter, reason, evidence, confidence, alternatives, diagnostics }
 *
 * Routing policy (auto):
 *   - NeoForge/Forge/Fabric modded server + protocol bot can log in  -> adapted:<id> (protocol bot; no client)
 *   - NeoForge/Forge/Fabric modded server + protocol bot rejected    -> headlessmc (real headless client)
 *   - Vanilla / Paper / hybrid (Youer, …) + protocol bot can log in  -> mineflayer or adapted:<id> (e.g. Youer, Paper 1.20.6 compat)
 *   - Non-modded server where the protocol bot fails                 -> headlessmc fallback (real client), except auth-required
 *   - unreadable / unreachable server                                -> structured error
 */
import { canonicalAdapterId, genericMarkerAdapter, protocolOk } from './adapters.js';

export const VALID_MODES = ['auto', 'mineflayer', 'headlessmc'];

export function parseRequestedMode(mode) {
  const raw = mode === undefined || mode === null || mode === '' ? 'auto' : String(mode).trim();
  if (raw === 'auto' || raw === 'mineflayer' || raw === 'headlessmc') return { kind: raw, raw };
  if (raw.startsWith('adapted:')) {
    // Legacy adapter ids (e.g. mcagent-compat) are alias-mapped to their canonical name.
    const id = canonicalAdapterId(raw.slice('adapted:'.length).trim());
    if (/^[a-z0-9][a-z0-9_.-]*$/.test(id)) return { kind: 'adapted', adapter: id, raw: `adapted:${id}` };
    return { kind: 'invalid', raw, message: `Invalid adapter id in mode "${raw}"` };
  }
  return { kind: 'invalid', raw, message: `Unknown mode "${raw}". Use auto | mineflayer | adapted:<name> | headlessmc.` };
}

function probeDigest(probe) {
  const lp = probe?.loginProbe;
  const cl = probe?.classification;
  return {
    pingOk: !!probe?.ping?.ok,
    pingLatencyMs: probe?.ping?.latencyMs ?? null,
    versionName: probe?.ping?.version?.name ?? null,
    protocol: probe?.ping?.version?.protocol ?? null,
    family: cl?.family ?? null,
    modded: cl?.modded ?? null,
    hybrid: cl?.hybrid ?? null,
    mcVersion: cl?.mcVersion ?? null,
    clientVersion: probe?.clientVersion?.version ?? null,
    clientVersionSupported: probe?.clientVersion?.supported ?? null,
    loginOutcome: lp?.outcome ?? null,
    loginStage: lp?.stage ?? null,
    loginFailureKind: lp?.failureKind ?? null,
    loginReason: lp?.reason ?? null,
    loginDurationMs: lp?.durationMs ?? null,
    adapterMarkers: cl?.adapterMarkers || [],
    bridgePort: cl?.bridgePort ?? null,
  };
}

function probeEvidence(probe) {
  const ev = [];
  const cl = probe?.classification;
  const lp = probe?.loginProbe;
  if (probe?.ping?.ok) {
    ev.push(`Server List Ping OK in ${probe.ping.latencyMs}ms: version="${probe.ping.version?.name}" protocol=${probe.ping.version?.protocol} players=${probe.ping.players?.online ?? '?'}/${probe.ping.players?.max ?? '?'}`);
  } else {
    ev.push(`Server List Ping failed: ${probe?.ping?.error?.message || 'unknown error'}`);
  }
  if (cl?.evidence?.length) ev.push(...cl.evidence);
  if (lp) {
    if (protocolOk(lp.outcome)) {
      ev.push(`Mineflayer login probe: ${lp.outcome} at stage ${lp.stage} in ${lp.durationMs}ms (username ${lp.username}, version ${lp.version || '?'})`);
    } else if (lp.outcome === 'skipped') {
      ev.push(`Mineflayer login probe skipped: ${lp.reason}`);
    } else {
      ev.push(`Mineflayer login probe failed: outcome=${lp.outcome} stage=${lp.stage} kind=${lp.failureKind || '?'} reason=${lp.reason || '(none)'} (${lp.durationMs}ms)`);
    }
  }
  return ev;
}

function baseDecision(requestedMode, probe) {
  return {
    requestedMode: requestedMode || 'auto',
    mode: null,
    backend: null,
    adapter: null,
    reason: '',
    evidence: probeEvidence(probe),
    confidence: 0,
    alternatives: [],
    override: false,
    warning: null,
    probeDigest: probeDigest(probe),
  };
}

function headlessAvailable(config) {
  if (config?.headlessmc?.enabled === false) return { ok: false, why: 'headlessmc backend disabled by config' };
  return { ok: true };
}

/**
 * @param {object} args
 * @param {object} args.probe  result of probeServer() (may have ping.ok=false)
 * @param {import('./adapters.js').AdapterRegistry} args.registry
 * @param {string} [args.requestedMode]
 * @param {object} [args.config]
 */
export function decideMode({ probe, registry, requestedMode = 'auto', config = {}, auth = config.defaults?.auth } = {}) {
  const parsed = parseRequestedMode(requestedMode);
  const d = baseDecision(parsed.kind === 'auto' ? 'auto' : parsed.raw, probe);

  if (parsed.kind === 'invalid') {
    return { ...d, error: { code: 'INVALID_ARGS', message: parsed.message } };
  }

  // ---- Manual override ----------------------------------------------------
  if (parsed.kind !== 'auto') {
    d.override = true;
    const probeOk = probe?.ping?.ok;
    if (!probeOk && parsed.kind !== 'headlessmc') {
      return {
        ...d,
        error: {
          code: 'SERVER_UNREACHABLE',
          message: `Cannot probe ${probe?.host}:${probe?.port}: ${probe?.ping?.error?.message || 'server unreachable'}`,
          details: { probeDigest: d.probeDigest },
        },
      };
    }
    if (parsed.kind === 'mineflayer') {
      d.mode = 'mineflayer';
      d.backend = 'mineflayer';
      d.reason = `manual override: mode=mineflayer (protocol bot; no game client)`;
      d.confidence = 1;
      d.alternatives = ['headlessmc'];
      const lp = probe?.loginProbe;
      if (lp && !protocolOk(lp.outcome)) d.warning = `probe indicates the protocol bot could not log in (${lp.failureKind || lp.outcome}: ${lp.reason || 'no reason'}); manual override will still attempt it`;
      if (probe?.classification?.mcVersion && probe.clientVersion?.supported === false) d.warning = `Mineflayer has no data for version ${probe.clientVersion.version}; the connection will likely fail`;
      return d;
    }
    if (parsed.kind === 'headlessmc') {
      const avail = headlessAvailable(config);
      if (!avail.ok) return { ...d, error: { code: 'MODE_NOT_AVAILABLE', message: avail.why } };
      d.mode = 'headlessmc';
      d.backend = 'headlessmc';
      d.reason = `manual override: mode=headlessmc (real client launched headless by HeadlessMC; no protocol bot)`;
      d.confidence = 1;
      d.alternatives = ['mineflayer'];
      if (!probeOk) d.warning = `server ping failed (${probe?.ping?.error?.message || 'unreachable'}); HeadlessMC may still attempt to join`;
      return d;
    }
    if (parsed.kind === 'adapted') {
      const reg = registry.get(parsed.adapter);
      const adapter = reg || genericMarkerAdapter(parsed.adapter);
      d.mode = `adapted:${parsed.adapter}`;
      d.backend = 'mineflayer';
      d.adapter = parsed.adapter;
      d.reason = `manual override: mode=adapted:${parsed.adapter} (${reg ? reg.title : 'unregistered adapter id → generic Mineflayer protocol-bot profile'})`;
      d.confidence = 1;
      d.alternatives = ['mineflayer', 'headlessmc'];
      const warnings = [];
      if (!reg) warnings.push(`adapter "${parsed.adapter}" is not registered; using the generic protocol-bot profile with no adapter-specific hooks`);
      const lp = probe?.loginProbe;
      if (lp && !protocolOk(lp.outcome)) warnings.push(`probe indicates the protocol bot could not log in (${lp.failureKind || lp.outcome}: ${lp.reason || 'no reason'}); manual override will still attempt it`);
      d.warning = warnings.length ? warnings.join('; ') : null;
      return d;
    }
  }

  // ---- Auto routing -------------------------------------------------------
  const pingOk = probe?.ping?.ok;
  if (!pingOk) {
    return {
      ...d,
      error: {
        code: 'SERVER_UNREACHABLE',
        message: `Server ${probe?.host}:${probe?.port} did not answer Server List Ping: ${probe?.ping?.error?.message || 'unreachable'}`,
        details: { probeDigest: d.probeDigest },
      },
    };
  }

  const clRaw = probe.classification || {};
  const cl = { ...clRaw, adapterMarkers: (clRaw.adapterMarkers || []).map(canonicalAdapterId) };
  const lp = probe.loginProbe;
  const protoOk = protocolOk(lp?.outcome);
  const failureKind = lp?.failureKind || (lp?.outcome === 'skipped' ? 'unsupported-version' : 'unknown');
  const matchCtx = { ping: probe.ping, classification: cl, probe, registry };
  const matches = registry.match(matchCtx);

  // A deliberately skipped probe is not a rejection. Never claim a successful
  // login based on a server-list ping or an account-specific rejection.
  const pingOnly = !lp && probe.clientVersion?.supported === true;
  const retryWithAccount = failureKind === 'whitelist' || (failureKind === 'auth-required' && auth === 'microsoft');
  if (retryWithAccount || (pingOnly && (!cl.modded || matches.length || cl.adapterMarkers.length))) {
    const id = matches[0]?.id || cl.adapterMarkers[0] || null;
    d.adapter = id;
    d.backend = 'mineflayer';
    d.mode = id ? `adapted:${id}` : 'mineflayer';
    d.reason = pingOnly
      ? `Ping only: compatible version ${probe.clientVersion.version}${id ? ` with adapter ${id}` : ''}`
      : `Offline probe rejected (${failureKind}); retry with the configured account`;
    d.warning = pingOnly ? 'Protocol login was not tested.'
      : failureKind === 'whitelist' ? 'Probe username is not whitelisted; retrying with your configured account.'
      : 'Login requires an authorized account.';
    d.confidence = pingOnly ? 0.55 : 0.8;
    d.alternatives = ['headlessmc'];
    return d;
  }

  // 1) server explicitly advertises an adapter marker
  if (cl.adapterMarkers?.length) {
    if (protoOk) {
      const m = matches[0] || null;
      const id = m?.id || cl.adapterMarkers[0];
      d.mode = `adapted:${id}`;
      d.backend = 'mineflayer';
      d.adapter = id;
      d.reason = `${m?.reason || `server advertises adapter "${id}"`}; protocol login probe succeeded (${lp.outcome}) → protocol bot direct, no game client`;
      d.evidence.push(...(m?.evidence || []));
      d.confidence = m?.confidence ?? 0.9;
      d.alternatives = ['mineflayer', 'headlessmc'];
      return d;
    }
    // marker present but probe failed: report and continue with normal fallback logic
    d.warning = `server advertises adapter "${cl.adapterMarkers[0]}" but the protocol login probe did not succeed (${failureKind}: ${lp?.reason || 'no reason'})`;
  }

  // 2) protocol probe succeeded
  if (protoOk) {
    if (matches.length) {
      const m = matches[0];
      d.mode = `adapted:${m.id}`;
      d.backend = 'mineflayer';
      d.adapter = m.id;
      d.reason = `${m.reason}; protocol bot connects directly (${lp.outcome} at stage ${lp.stage} in ${lp.durationMs}ms) → no game client started`;
      d.evidence.push(...m.evidence);
      d.confidence = m.confidence;
      d.alternatives = ['mineflayer', 'headlessmc'];
      return d;
    }
    if (cl.modded) {
      d.mode = 'mineflayer';
      d.backend = 'mineflayer';
      d.reason = `modded ${cl.family} server accepted a plain Mineflayer login (${lp.outcome}) but no specific adapter matched; using plain protocol-bot mode`;
      d.confidence = 0.7;
      d.alternatives = ['headlessmc'];
      return d;
    }
    d.mode = 'mineflayer';
    d.backend = 'mineflayer';
    d.reason = `${cl.family}${cl.serverSoftware ? ` (${cl.serverSoftware})` : ''} server accepted the Mineflayer protocol login probe (${lp.outcome} at ${lp.stage} in ${lp.durationMs}ms) → direct protocol bot, no game client`;
    d.confidence = 0.92;
    d.alternatives = ['headlessmc'];
    return d;
  }

  // 3) protocol probe did not succeed -> fallbacks by failure kind / server family
  const lpReason = lp?.reason || 'no probe reason';

  if (failureKind === 'auth-required') {
    return {
      ...d,
      error: {
        code: 'MODE_NOT_AVAILABLE',
        message: `Server ${probe.host}:${probe.port} appears to require online-mode authentication (${lpReason}). Offline Mineflayer/HeadlessMC test accounts cannot join; configure an authenticated account or an offline test server.`,
        details: { probeDigest: d.probeDigest, failureKind },
      },
    };
  }

  const avail = headlessAvailable(config);
  if (!avail.ok) {
    return { ...d, error: { code: 'MODE_NOT_AVAILABLE', message: avail.why, details: { probeDigest: d.probeDigest } } };
  }

  if (!lp) {
    return {
      ...d, mode: 'headlessmc', backend: 'headlessmc', confidence: 0.5,
      reason: pingOnly ? `Ping only: modded ${cl.family} server without a known protocol adapter`
        : 'Ping only: no supported Mineflayer version was identified',
      warning: 'Protocol login was not tested.',
      alternatives: ['mineflayer', 'adapted:<name> (if a server-side compat adapter is installed)'],
    };
  }

  if (cl.modded) {
    d.mode = 'headlessmc';
    d.backend = 'headlessmc';
    d.reason = `modded ${cl.family} server rejected/could not accept the protocol bot (${failureKind}${lp.stage ? ` at ${lp.stage}` : ''}: ${lpReason}) → fallback to real headless client via HeadlessMC`;
    d.confidence = 0.9;
    d.alternatives = ['mineflayer', 'adapted:<name> (if a server-side compat adapter is installed)'];
    return d;
  }

  if (failureKind === 'unsupported-version' || failureKind === 'version-mismatch') {
    d.mode = 'headlessmc';
    d.backend = 'headlessmc';
    d.reason = `Mineflayer cannot match/log in to this ${cl.family} server (${failureKind}: ${lpReason}) → fallback to real headless client via HeadlessMC`;
    d.confidence = 0.75;
    d.alternatives = ['mineflayer'];
    return d;
  }

  // Non-modded server, protocol bot failed for another reason (plugin kick, transient, ...)
  d.mode = 'headlessmc';
  d.backend = 'headlessmc';
  d.reason = `protocol bot could not join the ${cl.family} server (${failureKind}${lp?.stage ? ` at ${lp.stage}` : ''}: ${lpReason}) → fallback to real headless client via HeadlessMC`;
  d.confidence = 0.6;
  d.alternatives = ['mineflayer'];
  return d;
}

export function describeDecision(decision) {
  return {
    fromCache: !!decision.fromCache,
    ...(decision.checkedAt ? { checkedAt: decision.checkedAt } : {}),
    requestedMode: decision.requestedMode,
    mode: decision.mode,
    backend: decision.backend,
    adapter: decision.adapter,
    reason: decision.reason,
    confidence: decision.confidence,
    override: decision.override,
    warning: decision.warning || null,
    alternatives: decision.alternatives || [],
    evidence: decision.evidence || [],
    probeDigest: decision.probeDigest || null,
    error: decision.error || null,
  };
}
