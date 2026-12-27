/**
 * Mode decision engine for the redesigned session runtime.
 *
 * Resolves a requested mode (`auto` | `mineflayer` | `adapted:<id>` | `headlessmc`)
 * against probe evidence into a concrete decision:
 *   { mode, backend, adapter, reason, evidence, confidence, alternatives, diagnostics }
 *
 * The routing policy and decision/error shapes match the legacy router.
 */
import {
  canonicalAdapterId,
  protocolOk,
  type AdapterMatch,
  type AdapterMatchContext,
  type RegisteredAdapter,
} from './adapters.ts';
import { asRecord, firstTruthy, toText, toTextNullish, toTextOr, type UnknownRecord } from './types.ts';

export const VALID_MODES: readonly string[] = ['auto', 'mineflayer', 'headlessmc'];

export type ParsedMode =
  | { readonly kind: 'auto' | 'mineflayer' | 'headlessmc'; readonly raw: string }
  | { readonly kind: 'adapted'; readonly adapter: string; readonly raw: string }
  | { readonly kind: 'invalid'; readonly raw: string; readonly message: string };

export function parseRequestedMode(mode?: unknown): ParsedMode {
  const raw = mode === undefined || mode === null || mode === '' ? 'auto' : toText(mode).trim();
  if (raw === 'auto' || raw === 'mineflayer' || raw === 'headlessmc') return { kind: raw, raw };
  if (raw.startsWith('adapted:')) {
    // Legacy adapter ids (e.g. mcagent-compat) are alias-mapped to their canonical name.
    const id = canonicalAdapterId(raw.slice('adapted:'.length).trim());
    if (/^[a-z0-9][a-z0-9_.-]*$/.test(id)) return { kind: 'adapted', adapter: id, raw: `adapted:${id}` };
    return { kind: 'invalid', raw, message: `Invalid adapter id in mode "${raw}"` };
  }
  return { kind: 'invalid', raw, message: `Unknown mode "${raw}". Use auto | mineflayer | adapted:<name> | headlessmc.` };
}

export interface AdapterRegistryPort {
  get(id: string): RegisteredAdapter | null;
  match(ctx: AdapterMatchContext | undefined): AdapterMatch[];
}

export interface DecisionError {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
  readonly [key: string]: unknown;
}

export interface ProbeDigest {
  pingOk: boolean;
  pingLatencyMs: unknown;
  versionName: unknown;
  protocol: unknown;
  family: unknown;
  modded: unknown;
  hybrid: unknown;
  mcVersion: unknown;
  clientVersion: unknown;
  clientVersionSupported: unknown;
  loginOutcome: unknown;
  loginStage: unknown;
  loginFailureKind: unknown;
  loginReason: unknown;
  loginDurationMs: unknown;
  adapterMarkers: unknown;
  bridgePort: unknown;
  [key: string]: unknown;
}

export interface ModeDecision {
  requestedMode: string;
  mode: string | null;
  backend: string | null;
  adapter: string | null;
  reason: string;
  evidence: string[];
  confidence: number;
  alternatives: string[];
  override: boolean;
  warning: string | null;
  probeDigest: ProbeDigest;
  error?: DecisionError;
  fromCache?: boolean;
  checkedAt?: string;
  [key: string]: unknown;
}

export function probeDigest(probe: unknown): ProbeDigest {
  const probeRecord = asRecord(probe);
  const lp = asRecord(probeRecord['loginProbe']);
  const cl = asRecord(probeRecord['classification']);
  const ping = asRecord(probeRecord['ping']);
  const pingVersion = asRecord(ping['version']);
  const clientVersion = asRecord(probeRecord['clientVersion']);
  return {
    pingOk: Boolean(ping['ok']),
    pingLatencyMs: ping['latencyMs'] ?? null,
    versionName: pingVersion['name'] ?? null,
    protocol: pingVersion['protocol'] ?? null,
    family: cl['family'] ?? null,
    modded: cl['modded'] ?? null,
    hybrid: cl['hybrid'] ?? null,
    mcVersion: cl['mcVersion'] ?? null,
    clientVersion: clientVersion['version'] ?? null,
    clientVersionSupported: clientVersion['supported'] ?? null,
    loginOutcome: lp['outcome'] ?? null,
    loginStage: lp['stage'] ?? null,
    loginFailureKind: lp['failureKind'] ?? null,
    loginReason: lp['reason'] ?? null,
    loginDurationMs: lp['durationMs'] ?? null,
    adapterMarkers: cl['adapterMarkers'] ?? [],
    bridgePort: cl['bridgePort'] ?? null,
  };
}

function probeEvidence(probe: unknown): string[] {
  const evidence: string[] = [];
  const probeRecord = asRecord(probe);
  const cl = asRecord(probeRecord['classification']);
  const ping = asRecord(probeRecord['ping']);
  const lpRaw = probeRecord['loginProbe'];
  const lp = lpRaw !== null && lpRaw !== undefined && typeof lpRaw === 'object' ? asRecord(lpRaw) : null;
  const pingVersion = asRecord(ping['version']);
  const players = asRecord(ping['players']);
  if (ping['ok']) {
    const latency = toText(ping['latencyMs']);
    const versionName = toText(pingVersion['name']);
    const protocol = toText(pingVersion['protocol']);
    const online = toTextNullish(players['online'], '?');
    const max = toTextNullish(players['max'], '?');
    evidence.push(
      `Server List Ping OK in ${latency}ms: version="${versionName}" protocol=${protocol} players=${online}/${max}`,
    );
  } else {
    evidence.push(`Server List Ping failed: ${toTextOr(asRecord(ping['error'])['message'], 'unknown error')}`);
  }
  const classificationEvidence = cl['evidence'];
  if (Array.isArray(classificationEvidence) && classificationEvidence.length > 0) {
    evidence.push(...classificationEvidence.map((item: unknown) => String(item)));
  }
  if (lp !== null) {
    const outcome = lp['outcome'];
    if (protocolOk(outcome)) {
      evidence.push(
        `Mineflayer login probe: ${toText(outcome)} at stage ${toText(lp['stage'])} in ${toText(lp['durationMs'])}ms (username ${toText(lp['username'])}, version ${toTextOr(lp['version'], '?')})`,
      );
    } else if (outcome === 'skipped') {
      evidence.push(`Mineflayer login probe skipped: ${String(lp['reason'])}`);
    } else {
      evidence.push(
        `Mineflayer login probe failed: outcome=${toText(outcome)} stage=${toText(lp['stage'])} kind=${toTextOr(lp['failureKind'], '?')} reason=${toTextOr(lp['reason'], '(none)')} (${toText(lp['durationMs'])}ms)`,
      );
    }
  }
  return evidence;
}

function baseDecision(requestedMode: string, probe: unknown): ModeDecision {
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

function headlessAvailable(config: unknown): { readonly ok: true } | { readonly ok: false; readonly why: string } {
  const headless = asRecord(asRecord(config)['headlessmc']);
  if (headless['enabled'] === false) return { ok: false, why: 'headlessmc backend disabled by config' };
  return { ok: true };
}

export interface DecideModeOptions {
  readonly probe?: unknown;
  readonly registry: AdapterRegistryPort;
  readonly requestedMode?: unknown;
  readonly config?: unknown;
  readonly auth?: unknown;
}

export function decideMode(options: DecideModeOptions): ModeDecision {
  const { probe, registry, requestedMode = 'auto', config = {}, auth } = options;
  const authValue = auth === undefined ? asRecord(asRecord(config)['defaults'])['auth'] : auth;
  const parsed = parseRequestedMode(requestedMode);
  const d = baseDecision(parsed.kind === 'auto' ? 'auto' : parsed.raw, probe);
  const probeRecord = asRecord(probe);
  const ping = asRecord(probeRecord['ping']);
  const loginRaw = probeRecord['loginProbe'];
  const login = loginRaw !== null && loginRaw !== undefined && typeof loginRaw === 'object' ? asRecord(loginRaw) : null;

  if (parsed.kind === 'invalid') {
    return { ...d, error: { code: 'INVALID_ARGS', message: parsed.message } };
  }

  // ---- Manual override ----------------------------------------------------
  if (parsed.kind !== 'auto') {
    d.override = true;
    const probeOk = Boolean(ping['ok']);
    if (!probeOk && parsed.kind !== 'headlessmc') {
      return {
        ...d,
        error: {
          code: 'SERVER_UNREACHABLE',
          message: `Cannot probe ${toText(probeRecord['host'])}:${toText(probeRecord['port'])}: ${toTextOr(asRecord(ping['error'])['message'], 'server unreachable')}`,
          details: { probeDigest: d.probeDigest },
        },
      };
    }
    if (parsed.kind === 'mineflayer') {
      d.mode = 'mineflayer';
      d.backend = 'mineflayer';
      d.reason = 'manual override: mode=mineflayer (protocol bot; no game client)';
      d.confidence = 1;
      d.alternatives = ['headlessmc'];
      if (login !== null && !protocolOk(login['outcome'])) {
        d.warning = `probe indicates the protocol bot could not log in (${toTextOr(login['failureKind'], toText(login['outcome']))}: ${toTextOr(login['reason'], 'no reason')}); manual override will still attempt it`;
      }
      const probeClassification = asRecord(probeRecord['classification']);
      const probeClientVersion = asRecord(probeRecord['clientVersion']);
      if (probeClassification['mcVersion'] && probeClientVersion['supported'] === false) {
        d.warning = `Mineflayer has no data for version ${String(probeClientVersion['version'])}; the connection will likely fail`;
      }
      return d;
    }
    if (parsed.kind === 'headlessmc') {
      const available = headlessAvailable(config);
      if (!available.ok) return { ...d, error: { code: 'MODE_NOT_AVAILABLE', message: available.why } };
      d.mode = 'headlessmc';
      d.backend = 'headlessmc';
      d.reason = 'manual override: mode=headlessmc (real client launched headless by HeadlessMC; no protocol bot)';
      d.confidence = 1;
      d.alternatives = ['mineflayer'];
      if (!probeOk) {
        d.warning = `server ping failed (${toTextOr(asRecord(ping['error'])['message'], 'unreachable')}); HeadlessMC may still attempt to join`;
      }
      return d;
    }
    const adaptedParsed = parsed as Extract<ParsedMode, { readonly kind: 'adapted' }>;
    const registered = registry.get(adaptedParsed.adapter);
    d.mode = `adapted:${adaptedParsed.adapter}`;
    d.backend = 'mineflayer';
    d.adapter = adaptedParsed.adapter;
    d.reason = `manual override: mode=adapted:${adaptedParsed.adapter} (${registered ? toText(registered.title) : 'unregistered adapter id → generic Mineflayer protocol-bot profile'})`;
    d.confidence = 1;
    d.alternatives = ['mineflayer', 'headlessmc'];
    const warnings: string[] = [];
    if (registered === null) {
      warnings.push(`adapter "${adaptedParsed.adapter}" is not registered; using the generic protocol-bot profile with no adapter-specific hooks`);
    }
    if (login !== null && !protocolOk(login['outcome'])) {
      warnings.push(`probe indicates the protocol bot could not log in (${toTextOr(login['failureKind'], toText(login['outcome']))}: ${toTextOr(login['reason'], 'no reason')}); manual override will still attempt it`);
    }
    d.warning = warnings.length > 0 ? warnings.join('; ') : null;
    return d;
  }

  // ---- Auto routing -------------------------------------------------------
  const pingOk = ping['ok'];
  if (!pingOk) {
    return {
      ...d,
      error: {
        code: 'SERVER_UNREACHABLE',
        message: `Server ${toText(probeRecord['host'])}:${toText(probeRecord['port'])} did not answer Server List Ping: ${toTextOr(asRecord(ping['error'])['message'], 'unreachable')}`,
        details: { probeDigest: d.probeDigest },
      },
    };
  }

  const clRaw = asRecord(probeRecord['classification']);
  const markerValues = Array.isArray(clRaw['adapterMarkers']) ? clRaw['adapterMarkers'] : [];
  const markers = markerValues.map((marker: unknown) => canonicalAdapterId(toText(marker)));
  const cl: UnknownRecord = { ...clRaw, adapterMarkers: markers };
  const lp = login;
  const lpOutcome = lp !== null ? lp['outcome'] : undefined;
  const protoOk = protocolOk(lpOutcome);
  const failureKindRaw = lp !== null ? lp['failureKind'] : undefined;
  const failureKind = typeof failureKindRaw === 'string' && failureKindRaw !== ''
    ? failureKindRaw
    : (lpOutcome === 'skipped' ? 'unsupported-version' : 'unknown');
  const matchCtx: AdapterMatchContext = { ping: probeRecord['ping'], classification: cl, probe, registry };
  const matches = registry.match(matchCtx);
  const clientVersion = asRecord(probeRecord['clientVersion']);

  // A deliberately skipped probe is not a rejection. Never claim a successful
  // login based on a server-list ping or an account-specific rejection.
  const pingOnly = lp === null && clientVersion['supported'] === true;
  const retryWithAccount = failureKind === 'whitelist' || (failureKind === 'auth-required' && authValue === 'microsoft');
  if (retryWithAccount || (pingOnly && (!cl['modded'] || matches.length > 0 || markers.length > 0))) {
    const idValue = firstTruthy(matches[0]?.id, markers[0]);
    const id = typeof idValue === 'string' ? idValue : null;
    d.adapter = id;
    d.backend = 'mineflayer';
    d.mode = id ? `adapted:${id}` : 'mineflayer';
    d.reason = pingOnly
      ? `Ping only: compatible version ${String(clientVersion['version'])}${id ? ` with adapter ${id}` : ''}`
      : `Offline probe rejected (${failureKind}); retry with the configured account`;
    d.warning = pingOnly
      ? 'Protocol login was not tested.'
      : failureKind === 'whitelist'
        ? 'Probe username is not whitelisted; retrying with your configured account.'
        : 'Login requires an authorized account.';
    d.confidence = pingOnly ? 0.55 : 0.8;
    d.alternatives = ['headlessmc'];
    return d;
  }

  // 1) Server explicitly advertises an adapter marker.
  if (markers.length > 0) {
    if (protoOk) {
      const match = matches[0] ?? null;
      const idValue = firstTruthy(match?.id, markers[0]);
      const id = typeof idValue === 'string' ? idValue : '';
      d.mode = `adapted:${id}`;
      d.backend = 'mineflayer';
      d.adapter = id;
      d.reason = `${toTextOr(match?.reason, `server advertises adapter "${id}"`)}; protocol login probe succeeded (${toText(lpOutcome)}) → protocol bot direct, no game client`;
      d.evidence.push(...(match?.evidence ?? []));
      d.confidence = match?.confidence ?? 0.9;
      d.alternatives = ['mineflayer', 'headlessmc'];
      return d;
    }
    // Marker present but probe failed: report and continue with normal fallback logic.
    d.warning = `server advertises adapter "${toText(markers[0])}" but the protocol login probe did not succeed (${failureKind}: ${toTextOr(lp !== null ? lp['reason'] : undefined, 'no reason')})`;
  }

  // 2) Protocol probe succeeded.
  if (protoOk) {
    if (matches.length > 0) {
      const match = matches[0];
      if (match !== undefined) {
        d.mode = `adapted:${match.id}`;
        d.backend = 'mineflayer';
        d.adapter = match.id;
        d.reason = `${match.reason}; protocol bot connects directly (${toText(lpOutcome)} at stage ${toText(lp?.['stage'])} in ${toText(lp?.['durationMs'])}ms) → no game client started`;
        d.evidence.push(...match.evidence);
        d.confidence = match.confidence;
        d.alternatives = ['mineflayer', 'headlessmc'];
        return d;
      }
    }
    if (cl['modded']) {
      d.mode = 'mineflayer';
      d.backend = 'mineflayer';
      d.reason = `modded ${toText(cl['family'])} server accepted a plain Mineflayer login (${toText(lpOutcome)}) but no specific adapter matched; using plain protocol-bot mode`;
      d.confidence = 0.7;
      d.alternatives = ['headlessmc'];
      return d;
    }
    d.mode = 'mineflayer';
    d.backend = 'mineflayer';
    const software = firstTruthy(cl['serverSoftware']);
    d.reason = `${toText(cl['family'])}${software !== undefined ? ` (${toText(software)})` : ''} server accepted the Mineflayer protocol login probe (${toText(lpOutcome)} at ${toText(lp?.['stage'])} in ${toText(lp?.['durationMs'])}ms) → direct protocol bot, no game client`;
    d.confidence = 0.92;
    d.alternatives = ['headlessmc'];
    return d;
  }

  // 3) Protocol probe did not succeed -> fallbacks by failure kind / server family.
  const lpReason = toTextOr(lp !== null ? lp['reason'] : undefined, 'no probe reason');

  if (failureKind === 'auth-required') {
    return {
      ...d,
      error: {
        code: 'MODE_NOT_AVAILABLE',
        message: `Server ${String(probeRecord['host'])}:${String(probeRecord['port'])} appears to require online-mode authentication (${lpReason}). Offline Mineflayer/HeadlessMC test accounts cannot join; configure an authenticated account or an offline test server.`,
        details: { probeDigest: d.probeDigest, failureKind },
      },
    };
  }

  const available = headlessAvailable(config);
  if (!available.ok) {
    return { ...d, error: { code: 'MODE_NOT_AVAILABLE', message: available.why, details: { probeDigest: d.probeDigest } } };
  }

  if (lp === null) {
    return {
      ...d,
      mode: 'headlessmc',
      backend: 'headlessmc',
      confidence: 0.5,
      reason: pingOnly
        ? `Ping only: modded ${String(cl['family'])} server without a known protocol adapter`
        : 'Ping only: no supported Mineflayer version was identified',
      warning: 'Protocol login was not tested.',
      alternatives: ['mineflayer', 'adapted:<name> (if a server-side compat adapter is installed)'],
    };
  }

  if (cl['modded']) {
    d.mode = 'headlessmc';
    d.backend = 'headlessmc';
    d.reason = `modded ${toText(cl['family'])} server rejected/could not accept the protocol bot (${failureKind}${lp['stage'] ? ` at ${toText(lp['stage'])}` : ''}: ${lpReason}) → fallback to real headless client via HeadlessMC`;
    d.confidence = 0.9;
    d.alternatives = ['mineflayer', 'adapted:<name> (if a server-side compat adapter is installed)'];
    return d;
  }

  if (failureKind === 'unsupported-version' || failureKind === 'version-mismatch') {
    d.mode = 'headlessmc';
    d.backend = 'headlessmc';
    d.reason = `Mineflayer cannot match/log in to this ${toText(cl['family'])} server (${failureKind}: ${lpReason}) → fallback to real headless client via HeadlessMC`;
    d.confidence = 0.75;
    d.alternatives = ['mineflayer'];
    return d;
  }

  // Non-modded server, protocol bot failed for another reason (plugin kick, transient, ...).
  d.mode = 'headlessmc';
  d.backend = 'headlessmc';
  d.reason = `protocol bot could not join the ${toText(cl['family'])} server (${failureKind}${lp['stage'] ? ` at ${toText(lp['stage'])}` : ''}: ${lpReason}) → fallback to real headless client via HeadlessMC`;
  d.confidence = 0.6;
  d.alternatives = ['mineflayer'];
  return d;
}

export interface DecisionSummary {
  readonly fromCache: boolean;
  readonly checkedAt?: unknown;
  readonly requestedMode: unknown;
  readonly mode: unknown;
  readonly backend: unknown;
  readonly adapter: unknown;
  readonly reason: unknown;
  readonly confidence: unknown;
  readonly override: unknown;
  readonly warning: unknown;
  readonly alternatives: unknown;
  readonly evidence: unknown;
  readonly probeDigest: unknown;
  readonly error: unknown;
}

export function describeDecision(decision: unknown): DecisionSummary {
  const record = asRecord(decision);
  return {
    fromCache: Boolean(record['fromCache']),
    ...(record['checkedAt'] ? { checkedAt: record['checkedAt'] } : {}),
    requestedMode: record['requestedMode'],
    mode: record['mode'],
    backend: record['backend'],
    adapter: record['adapter'],
    reason: record['reason'],
    confidence: record['confidence'],
    override: record['override'],
    warning: firstTruthy(record['warning']) ?? null,
    alternatives: firstTruthy(record['alternatives']) ?? [],
    evidence: firstTruthy(record['evidence']) ?? [],
    probeDigest: firstTruthy(record['probeDigest']) ?? null,
    error: firstTruthy(record['error']) ?? null,
  };
}
