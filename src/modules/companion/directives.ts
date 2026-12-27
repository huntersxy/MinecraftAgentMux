/**
 * Non-destructive Chat -> Worker Directive Mailbox.
 *
 * Writing a directive never stops, restarts or interrupts a running Worker
 * task: it only appends to the durable pending queue, increments the revision
 * and produces a delivery envelope. The Worker decides how to adapt and acks
 * by directive id; acks are idempotent and a late ack for an old directive
 * never ends a newer task.
 */
import { AgentError, CODES } from '../../shared/errors.ts';
import type { ClockPort, IdPort } from '../../ports/platform.ts';
import {
  isDirectiveMode,
  isDirectiveUrgency,
  isRecord,
  normalizeDirectiveMode,
  normalizeDirectiveUrgency,
  trimmedOrNull,
} from './router.ts';
import type {
  AcknowledgeDirectiveInput,
  AcknowledgeDirectiveResult,
  CompanionDirective,
  DirectiveAckStatus,
  DirectiveDelivery,
  DirectiveInput,
  DirectiveListOptions,
  DirectiveListResult,
  DirectiveMailboxOptions,
  DirectiveMailboxState,
  DirectiveMode,
  DirectiveOrigin,
  DirectiveStatus,
  DirectiveSubmitResult,
  DirectiveUrgency,
  PendingDirectivesSummary,
  StreamAudience,
} from './types.ts';
import { DIRECTIVE_STATUSES } from './types.ts';

const ACK_STATUSES: readonly DirectiveAckStatus[] = [
  'accepted',
  'applied',
  'deferred',
  'superseded',
  'rejected',
];

const STREAM_AUDIENCES: readonly StreamAudience[] = [
  'all',
  'both',
  'chat',
  'worker',
  'reflex',
  'plugin',
];

export function isDirectiveStatus(value: unknown): value is DirectiveStatus {
  return typeof value === 'string' && DIRECTIVE_STATUSES.some((item) => item === value);
}

export function isDirectiveAckStatus(value: unknown): value is DirectiveAckStatus {
  return typeof value === 'string' && ACK_STATUSES.some((item) => item === value);
}

export function normalizeStreamAudience(value: unknown): StreamAudience {
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (STREAM_AUDIENCES.some((item) => item === lowered)) return lowered as StreamAudience;
  }
  return 'all';
}

/** Directives are consumed by Worker and observed by plugin pages only. */
export function isDirectiveVisibleTo(audience: StreamAudience): boolean {
  return audience === 'all' || audience === 'both' || audience === 'worker' || audience === 'plugin';
}

export function parseDirectiveOrigin(value: unknown): DirectiveOrigin | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return null;
  const kind = value['kind'];
  const messageId = trimmedOrNull(value['messageId']);
  if ((kind !== 'harness_user' && kind !== 'minecraft_owner') || messageId === null) return null;
  return { kind, messageId };
}

export function isCompanionDirective(value: unknown): value is CompanionDirective {
  if (!isRecord(value)) return false;
  const id = value['id'];
  const directiveId = value['directiveId'];
  const revision = value['revision'];
  const createdAt = value['createdAt'];
  const updatedAt = value['updatedAt'];
  const text = value['text'];
  const source = value['source'];
  const resolution = value['resolution'];
  const note = value['note'];
  const acknowledgedAt = value['acknowledgedAt'];
  if (typeof id !== 'number' || !Number.isFinite(id)) return false;
  if (typeof directiveId !== 'string' || directiveId === '') return false;
  if (typeof revision !== 'number' || !Number.isFinite(revision)) return false;
  if (typeof createdAt !== 'string' || typeof updatedAt !== 'string') return false;
  if (typeof text !== 'string' || text === '') return false;
  if (typeof source !== 'string') return false;
  if (!isDirectiveMode(value['mode']) || !isDirectiveUrgency(value['urgency'])) return false;
  if (!isDirectiveStatus(value['status'])) return false;
  if (resolution !== null && typeof resolution !== 'string') return false;
  if (note !== null && typeof note !== 'string') return false;
  if (acknowledgedAt !== null && typeof acknowledgedAt !== 'string') return false;
  const origin = value['origin'];
  if (origin !== null && parseDirectiveOrigin(origin) === null) return false;
  const metadata = value['metadata'];
  if (metadata !== undefined && !isRecord(metadata)) return false;
  return true;
}

export function emptyDirectiveMailboxState(): DirectiveMailboxState {
  return { nextId: 1, revision: 0, directives: [] };
}

export function parseDirectiveMailboxState(raw: unknown): DirectiveMailboxState {
  if (!isRecord(raw)) return emptyDirectiveMailboxState();
  const rawDirectives = raw['directives'];
  const directives: CompanionDirective[] = [];
  if (Array.isArray(rawDirectives)) {
    for (const item of rawDirectives) {
      if (isCompanionDirective(item)) directives.push(item);
    }
  }
  directives.sort((a, b) => a.id - b.id);
  const maxId = directives.reduce((max, item) => Math.max(max, item.id), 0);
  const maxRevision = directives.reduce((max, item) => Math.max(max, item.revision), 0);
  const rawNextId = typeof raw['nextId'] === 'number' && Number.isFinite(raw['nextId']) ? raw['nextId'] : 1;
  const rawRevision =
    typeof raw['revision'] === 'number' && Number.isFinite(raw['revision']) ? raw['revision'] : 0;
  return {
    nextId: Math.max(Math.trunc(rawNextId), maxId + 1),
    revision: Math.max(Math.trunc(rawRevision), maxRevision),
    directives,
  };
}

/** Builds the SSE/HTTP delivery envelope for a mailbox directive. */
export function createDirectiveDelivery(
  directive: CompanionDirective,
  pending: readonly CompanionDirective[],
  latestRevision: number,
): DirectiveDelivery {
  return {
    event: 'directive',
    id: directive.directiveId,
    audience: 'worker',
    at: directive.createdAt,
    directive,
    pendingCount: pending.length,
    latestRevision,
    payload: {
      kind: 'owner_directive',
      directiveId: directive.directiveId,
      id: directive.id,
      revision: directive.revision,
      text: directive.text,
      mode: directive.mode,
      urgency: directive.urgency,
      source: directive.source,
      pendingDirectives: pending,
    },
  };
}

function textOrNull(value: unknown): string | null {
  return trimmedOrNull(value);
}

export class DirectiveMailbox {
  readonly #clock: ClockPort;
  readonly #ids: IdPort;
  readonly #limit: number;
  readonly #maxPending: number;
  readonly #dedupeWindowMs: number;
  readonly #pendingTtlMs: number;
  #nextId = 1;
  #revision = 0;
  #directives: CompanionDirective[] = [];

  constructor(options: DirectiveMailboxOptions) {
    this.#clock = options.clock;
    this.#ids = options.ids;
    this.#limit = Math.min(1000, Math.max(1, Math.trunc(options.limit ?? 100)));
    this.#maxPending = Math.min(this.#limit, Math.max(1, Math.trunc(options.maxPending ?? 50)));
    this.#dedupeWindowMs = Math.min(600000, Math.max(0, Math.trunc(options.dedupeWindowMs ?? 0)));
    this.#pendingTtlMs = Math.min(7 * 24 * 60 * 60 * 1000, Math.max(0, Math.trunc(options.pendingTtlMs ?? 0)));
  }

  get latestRevision(): number {
    return this.#revision;
  }

  get size(): number {
    return this.#directives.length;
  }

  restore(state: DirectiveMailboxState): void {
    this.#directives = state.directives.filter(isCompanionDirective).map((item) => ({ ...item }));
    this.#directives.sort((a, b) => a.id - b.id);
    const maxId = this.#directives.reduce((max, item) => Math.max(max, item.id), 0);
    const maxRevision = this.#directives.reduce((max, item) => Math.max(max, item.revision), 0);
    this.#nextId = Math.max(1, Math.trunc(state.nextId), maxId + 1);
    this.#revision = Math.max(0, Math.trunc(state.revision), maxRevision);
  }

  exportState(): DirectiveMailboxState {
    return {
      nextId: this.#nextId,
      revision: this.#revision,
      directives: this.#directives.map((item) => ({ ...item })),
    };
  }

  findById(id: number): CompanionDirective | null {
    if (!Number.isFinite(id)) return null;
    return this.#directives.find((item) => item.id === id) ?? null;
  }

  findByDirectiveId(directiveId: string): CompanionDirective | null {
    const needle = directiveId.trim();
    if (needle === '') return null;
    const exact = this.#directives.find((item) => item.directiveId === needle);
    if (exact !== undefined) return exact;
    if (/^\d+$/.test(needle)) {
      const numeric = Number(needle);
      if (Number.isFinite(numeric)) return this.findById(numeric);
    }
    return null;
  }

  resolve(ref: { readonly directiveId: string | null; readonly internalId: number | null }): CompanionDirective | null {
    if (ref.directiveId !== null && ref.directiveId.trim() !== '') {
      const found = this.findByDirectiveId(ref.directiveId);
      if (found !== null) return found;
    }
    if (ref.internalId !== null && Number.isFinite(ref.internalId)) {
      return this.findById(ref.internalId);
    }
    return null;
  }

  pending(limit = 100): CompanionDirective[] {
    const lim = Math.min(500, Math.max(1, Math.trunc(limit)));
    return this.#directives.filter((item) => item.status === 'pending').slice(-lim);
  }

  pendingCount(): number {
    return this.#directives.reduce((count, item) => (item.status === 'pending' ? count + 1 : count), 0);
  }

  pendingSummary(limit = 5): PendingDirectivesSummary | null {
    const pending = this.pending(500);
    if (pending.length === 0) return null;
    const lim = Math.min(20, Math.max(1, Math.trunc(limit)));
    return {
      count: pending.length,
      latestRevision: this.#revision,
      items: pending.slice(-lim).map((item) => ({
        id: item.id,
        directiveId: item.directiveId,
        revision: item.revision,
        mode: item.mode,
        urgency: item.urgency,
        source: item.source,
        text: item.text,
        createdAt: item.createdAt,
      })),
      hint: 'New directive(s) arrived without force-stopping the current task. Decide whether to continue with append/prepend/replace_pending, pause, or explicitly stop the task yourself, then acknowledge the directive by id and report.',
    };
  }

  /** Enqueues a directive. Never touches any running Worker task. */
  submit(input: DirectiveInput): DirectiveSubmitResult {
    const rawText = input.text;
    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (text === '') {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'Directive requires non-empty "text" (the owner instruction or update for the Worker)',
      );
    }
    const mode: DirectiveMode = normalizeDirectiveMode(input.mode);
    const urgency: DirectiveUrgency = normalizeDirectiveUrgency(input.urgency);
    const source = trimmedOrNull(input.source) ?? 'chat_layer';
    const origin = parseDirectiveOrigin(input.origin);
    if (input.origin !== undefined && input.origin !== null && origin === null) {
      throw new AgentError(CODES.INVALID_ARGS, 'Directive origin is malformed');
    }
    const suppliedId = trimmedOrNull(input.directiveId);
    if (suppliedId !== null) {
      const existing = this.#directives.find((item) => item.directiveId === suppliedId);
      if (existing !== undefined) {
        return { directive: existing, created: false, deduplicated: true };
      }
    }
    if (origin !== null) {
      const existing = this.#directives.find(
        (item) =>
          item.source === source &&
          item.origin?.kind === origin.kind &&
          item.origin.messageId === origin.messageId,
      );
      if (existing !== undefined) {
        return { directive: existing, created: false, deduplicated: true };
      }
    }
    if (this.#dedupeWindowMs > 0) {
      const nowMs = this.#clock.nowMs();
      const existing = this.#directives.find((item) => {
        if (item.status !== 'pending' || item.source !== source || item.text !== text || item.mode !== mode) {
          return false;
        }
        const createdAtMs = Date.parse(item.createdAt);
        return Number.isFinite(createdAtMs) && nowMs - createdAtMs <= this.#dedupeWindowMs;
      });
      if (existing !== undefined) {
        return { directive: existing, created: false, deduplicated: true };
      }
    }

    this.cleanup();
    const nowIso = this.#clock.nowIso();
    const directive: CompanionDirective = {
      id: this.#nextId,
      directiveId: suppliedId ?? this.#ids.uuid(),
      revision: this.#revision + 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      text,
      mode,
      urgency,
      source,
      status: 'pending',
      resolution: null,
      note: null,
      acknowledgedAt: null,
      origin,
      ...(input.metadata !== undefined && isRecord(input.metadata) ? { metadata: { ...input.metadata } } : {}),
    };
    this.#nextId += 1;
    this.#revision = directive.revision;

    const pending = this.#directives.filter((item) => item.status === 'pending');
    if (pending.length >= this.#maxPending) {
      const oldest = pending[0];
      if (oldest !== undefined) {
        this.#replace({
          ...oldest,
          status: 'superseded',
          note: 'superseded by a newer directive (pending limit reached)',
          acknowledgedAt: nowIso,
          updatedAt: nowIso,
        });
      }
    }
    this.#directives.push(directive);
    this.#trim();
    return { directive, created: true, deduplicated: false };
  }

  /** Alias matching the legacy Chat -> Worker method name. */
  sendDirective(input: DirectiveInput): DirectiveSubmitResult {
    return this.submit(input);
  }

  /** Pending directives visible to a consumer audience (Worker/plugin only). */
  pendingForAudience(audience: StreamAudience, limit = 100): CompanionDirective[] {
    return isDirectiveVisibleTo(normalizeStreamAudience(audience)) ? this.pending(limit) : [];
  }

  /** Bulk-acknowledges pending directives up to `upToId`; never affects newer ones. */
  prune(nowMs: number = this.#clock.nowMs()): { readonly expired: number } {
    let expired = 0;
    if (this.#pendingTtlMs > 0) {
      const nowIso = this.#clock.nowIso();
      for (const item of [...this.#directives]) {
        if (item.status !== 'pending') continue;
        const createdAtMs = Date.parse(item.createdAt);
        if (Number.isFinite(createdAtMs) && nowMs - createdAtMs >= this.#pendingTtlMs) {
          this.#replace({
            ...item,
            status: 'superseded',
            note: 'expired before acknowledgement',
            acknowledgedAt: nowIso,
            updatedAt: nowIso,
          });
          expired += 1;
        }
      }
    }
    this.#trim();
    return { expired };
  }

  acknowledge(input: AcknowledgeDirectiveInput): AcknowledgeDirectiveResult {
    const status = input.status ?? 'applied';
    if (!isDirectiveAckStatus(status)) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        `Directive acknowledge status must be one of: ${ACK_STATUSES.join(', ')}`,
      );
    }
    const nowIso = this.#clock.nowIso();
    const id = typeof input.id === 'number' && Number.isFinite(input.id) ? input.id : null;
    const upToId =
      typeof input.upToId === 'number' && Number.isFinite(input.upToId) ? input.upToId : null;
    const all = input.all === true;
    const externalId = trimmedOrNull(input.directiveId);
    const resolution = textOrNull(input.resolution);
    const note = textOrNull(input.note);

    const matchesTarget = (item: CompanionDirective): boolean => {
      if (all) return true;
      if (id !== null && item.id === id) return true;
      if (externalId !== null && (item.directiveId === externalId || (upToId === null && item.id === Number(externalId)))) {
        return true;
      }
      if (upToId !== null && item.id <= upToId) return true;
      return false;
    };

    // Single-id ack path: unknown ids and already-acknowledged (late) directives
    // are reported without touching any other pending directive.
    if (!all && upToId === null) {
      let target: CompanionDirective | null = null;
      if (externalId !== null) {
        target = this.findByDirectiveId(externalId);
      } else if (id !== null) {
        target = this.findById(id);
      }
      if (target === null) {
        return {
          ok: false,
          updated: 0,
          alreadyAcknowledged: false,
          pendingCount: this.pendingCount(),
          latestRevision: this.#revision,
          directive: null,
          reason: 'UNKNOWN_DIRECTIVE',
        };
      }
      if (target.status !== 'pending') {
        return {
          ok: true,
          updated: 0,
          alreadyAcknowledged: true,
          pendingCount: this.pendingCount(),
          latestRevision: this.#revision,
          directive: target,
          status: target.status,
        };
      }
      const updated: CompanionDirective = {
        ...target,
        status,
        resolution,
        note,
        acknowledgedAt: nowIso,
        updatedAt: nowIso,
      };
      this.#replace(updated);
      return {
        ok: true,
        updated: 1,
        alreadyAcknowledged: false,
        pendingCount: this.pendingCount(),
        latestRevision: this.#revision,
        directive: updated,
        status,
      };
    }

    let updatedCount = 0;
    let lastUpdated: CompanionDirective | null = null;
    for (const item of [...this.#directives]) {
      if (item.status !== 'pending') continue;
      if (!matchesTarget(item)) continue;
      const updated: CompanionDirective = {
        ...item,
        status,
        resolution,
        note,
        acknowledgedAt: nowIso,
        updatedAt: nowIso,
      };
      this.#replace(updated);
      updatedCount += 1;
      lastUpdated = updated;
    }
    return {
      ok: true,
      updated: updatedCount,
      alreadyAcknowledged: false,
      pendingCount: this.pendingCount(),
      latestRevision: this.#revision,
      directive: lastUpdated,
      ...(lastUpdated === null ? {} : { status }),
    };
  }

  deliver(directive: CompanionDirective, pendingLimit = 20): DirectiveDelivery {
    return createDirectiveDelivery(directive, this.pending(pendingLimit), this.#revision);
  }

  list(options: DirectiveListOptions = {}): DirectiveListResult {
    const audience = normalizeStreamAudience(options.audience);
    const sinceId =
      typeof options.sinceId === 'number' && Number.isFinite(options.sinceId) ? options.sinceId : 0;
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 50)));
    const visible = isDirectiveVisibleTo(audience);
    if (!visible) {
      return {
        sinceId,
        latestRevision: this.#revision,
        pendingCount: 0,
        count: 0,
        directives: [],
        audience,
      };
    }
    const matched = this.#directives.filter((item) => {
      if (item.id <= sinceId) return false;
      if (options.pendingOnly === true && item.status !== 'pending') return false;
      return true;
    });
    const slice = matched.slice(-limit);
    return {
      sinceId,
      latestRevision: this.#revision,
      pendingCount: this.pendingCount(),
      count: slice.length,
      directives: slice,
      audience,
    };
  }

  #replace(next: CompanionDirective): void {
    const index = this.#directives.findIndex((item) => item.id === next.id);
    if (index >= 0) this.#directives[index] = next;
  }

  #trim(): void {
    while (this.#directives.length > this.#limit) {
      const nonPending = this.#directives.findIndex((item) => item.status !== 'pending');
      const dropIndex = nonPending >= 0 ? nonPending : 0;
      this.#directives.splice(dropIndex, 1);
    }
  }

  /** Removes expired pending directives when a TTL is configured. */
  cleanup(nowMs: number = this.#clock.nowMs()): void {
    this.prune(nowMs);
  }
}

/** Convenience helper used by the controller to validate a directive reference. */
export function parseDirectiveReference(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}
