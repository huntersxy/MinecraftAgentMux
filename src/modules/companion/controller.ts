/**
 * CompanionController: pure server-side Chat + Worker layer control.
 *
 * The controller owns the single Chat binding, the current Worker task
 * context, the durable non-destructive Directive Mailbox, report attribution,
 * audience-scoped context packets, stream frames and the inactivity wakeup
 * timer. Every effect (clock, ids, logger, persistence, event source, stream
 * transport, context broker, worker lifecycle, learning, status, scheduler,
 * posture) is injected. No game backend/session object is ever held here, and
 * there is no legacy control-tool protocol binding.
 */
import { AgentError, CODES } from '../../shared/errors.ts';
import type { ContextAudience, ContextItem, ContextPacket } from '../perception/index.ts';
import { createContextPacket } from '../perception/index.ts';
import type {
  AcknowledgeDirectiveResult,
  ChatBindingResult,
  CompanionActionResult,
  CompanionBotContext,
  CompanionChatBinding,
  CompanionContextPort,
  CompanionContextQuery,
  CompanionControllerDeps,
  CompanionDirective,
  CompanionExperienceCandidate,
  CompanionLayerStateName,
  CompanionLearningPort,
  CompanionPersistedState,
  CompanionPosturePort,
  CompanionReport,
  CompanionReportResult,
  CompanionRouteResult,
  CompanionSchedulerPort,
  CompanionStatusPort,
  CompanionStatusSnapshot,
  CompanionStorePort,
  CompanionStreamFrame,
  CompanionStreamPort,
  CompanionStreamReplay,
  CompanionStreamSession,
  CompanionSummary,
  CompanionTimerHandle,
  CompanionUnbindResult,
  CompanionWakeup,
  CompanionWakeupAckResult,
  CompanionWakeupList,
  CompanionWakeupView,
  CompanionWorkerLifecyclePort,
  CompanionWorkerTaskContext,
  DirectiveAckStatus,
  DirectiveDelivery,
  DirectiveListResult,
  PendingDirectivesSummary,
  ResolvedCompanionConfig,
  RouteContext,
  RouteDescriptor,
  StopWorkerResult,
  StreamAudience,
  SubmitDirectiveResult,
  WakeupPriority,
  WorkerLifecycleOutcome,
  WorkerStopReason,
  WorkerTaskStatus,
} from './types.ts';
import { COMPANION_ERROR_CODES } from './types.ts';
import { CompanionAffectEngine, normalizeCompanionAffect } from './affect.ts';
import type { CompanionAffectEvent } from './affect.ts';
import {
  CompanionEventRouter,
  CompanionRelationshipPolicy,
  DEFAULT_COMPANION_CONFIG,
  expandAudience,
  firstTrimmed,
  inactivitySummary,
  isConsumerAudience,
  isCompanionAudience,
  isRecord,
  isWakeupKind,
  isWakeupPriority,
  matchesAudience,
  meetsPriority,
  resolveCompanionConfig,
  stringList,
  toRouterConfig,
  trimmedOrNull,
} from './router.ts';
import {
  DirectiveMailbox,
  createDirectiveDelivery,
  isDirectiveAckStatus,
  normalizeStreamAudience,
  parseDirectiveMailboxState,
  parseDirectiveOrigin,
  parseDirectiveReference,
} from './directives.ts';
import {
  CompanionReportService,
  normalizeWorkerReport,
  parseReportServiceState,
} from './reports.ts';
import type { ReportLedgerListResult, ReportListResult } from './reports.ts';

const WORKER_STOP_REASONS: readonly WorkerStopReason[] = [
  'owner_request',
  'cancelled',
  'completed',
  'failed',
  'plugin_unload',
  'idle_ttl',
  'disposed',
];

const WORKER_TASK_STATUSES: readonly WorkerTaskStatus[] = [
  'running',
  'stopping',
  'stopped',
  'completed',
  'failed',
  'cancelled',
];

const DEFAULT_WAKEUP_LIMIT = 200;
const DEFAULT_FRAME_LIMIT = 500;
const PENDING_INLINE_LIMIT = 20;

interface ContextSeed {
  readonly query?: string;
  readonly directive?: CompanionDirective;
  readonly wakeup?: CompanionWakeup;
  readonly report?: CompanionReport;
}

interface StopOutcome {
  readonly stoppedTaskId: string | null;
  readonly lifecycleCalled: boolean;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown error';
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return isRecord(value) && typeof value['then'] === 'function' && typeof value['catch'] === 'function';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/* --------------------------- Persistence guards --------------------------- */

export function isChatBinding(value: unknown): value is CompanionChatBinding {
  if (!isRecord(value)) return false;
  const sessionId = value['sessionId'];
  const label = value['label'];
  const boundAt = value['boundAt'];
  const owner = value['owner'];
  return (
    typeof sessionId === 'string' &&
    sessionId !== '' &&
    (label === null || typeof label === 'string') &&
    typeof boundAt === 'string' &&
    (owner === null || typeof owner === 'string')
  );
}

export function isWorkerTaskContext(value: unknown): value is CompanionWorkerTaskContext {
  if (!isRecord(value)) return false;
  const taskId = value['taskId'];
  const status = value['status'];
  if (typeof taskId !== 'string' || taskId === '') return false;
  if (typeof status !== 'string' || !WORKER_TASK_STATUSES.some((item) => item === status)) return false;
  for (const key of ['startedAt', 'updatedAt']) {
    if (typeof value[key] !== 'string') return false;
  }
  const directiveId = value['directiveId'];
  if (directiveId !== null && typeof directiveId !== 'string') return false;
  const internalId = value['directiveInternalId'];
  if (internalId !== null && typeof internalId !== 'number') return false;
  const revision = value['directiveRevision'];
  if (revision !== null && typeof revision !== 'number') return false;
  const lastReportId = value['lastReportId'];
  if (lastReportId !== null && typeof lastReportId !== 'number') return false;
  const wakeupIds = value['wakeupIds'];
  if (!Array.isArray(wakeupIds)) return false;
  return wakeupIds.every((item: unknown) => typeof item === 'number' && Number.isFinite(item));
}

export function isContextPacket(value: unknown): value is ContextPacket {
  if (!isRecord(value)) return false;
  if (!isConsumerAudience(value['audience'])) return false;
  const generatedAt = value['generatedAt'];
  if (typeof generatedAt !== 'number' || !Number.isFinite(generatedAt)) return false;
  if (typeof value['truncated'] !== 'boolean') return false;
  const items = value['items'];
  if (!Array.isArray(items)) return false;
  for (const item of items) {
    if (!isRecord(item)) return false;
    if (typeof item['kind'] !== 'string' || typeof item['summary'] !== 'string') return false;
    const priority = item['priority'];
    if (priority !== undefined && (typeof priority !== 'number' || !Number.isFinite(priority))) return false;
    if (!isRecord(item['provenance'])) return false;
  }
  const budget = value['budget'];
  if (budget !== undefined && !isRecord(budget)) return false;
  const metadata = value['metadata'];
  if (metadata !== undefined && !isRecord(metadata)) return false;
  return true;
}

export function isCompanionWakeup(value: unknown): value is CompanionWakeup {
  if (!isRecord(value)) return false;
  const id = value['id'];
  if (typeof id !== 'number' || !Number.isFinite(id)) return false;
  if (typeof value['at'] !== 'string' || typeof value['summary'] !== 'string') return false;
  if (!isWakeupKind(value['kind'])) return false;
  if (!isCompanionAudience(value['audience'])) return false;
  if (!isWakeupPriority(value['priority'])) return false;
  if (typeof value['recommendedAction'] !== 'string') return false;
  if (typeof value['acknowledged'] !== 'boolean') return false;
  const acknowledgedAt = value['acknowledgedAt'];
  if (acknowledgedAt !== null && typeof acknowledgedAt !== 'string') return false;
  const sourceEvent = value['sourceEvent'];
  if (sourceEvent !== null && !isRecord(sourceEvent)) return false;
  if (!isRecord(value['data']) || !isRecord(value['botContext'])) return false;
  if (!isRecord(value['contexts'])) return false;
  return true;
}

export function isStreamFrame(value: unknown): value is CompanionStreamFrame {
  if (!isRecord(value)) return false;
  const id = value['id'];
  if (typeof id !== 'number' || !Number.isFinite(id)) return false;
  const event = value['event'];
  if (event !== 'wakeup' && event !== 'directive' && event !== 'layer_state') return false;
  if (!isConsumerAudience(value['audience'])) return false;
  if (typeof value['emittedAt'] !== 'string' || !isRecord(value['payload'])) return false;
  const context = value['context'];
  if (context !== null && !isContextPacket(context)) return false;
  return true;
}

function parseStoredWakeups(raw: unknown): { readonly nextId: number; readonly entries: CompanionWakeup[] } {
  if (!isRecord(raw)) return { nextId: 1, entries: [] };
  const entries: CompanionWakeup[] = [];
  const rawEntries = raw['entries'];
  if (Array.isArray(rawEntries)) {
    for (const item of rawEntries) {
      if (isCompanionWakeup(item)) entries.push(item);
    }
  }
  entries.sort((a, b) => a.id - b.id);
  const maxId = entries.reduce((max, item) => Math.max(max, item.id), 0);
  const rawNext = typeof raw['nextId'] === 'number' && Number.isFinite(raw['nextId']) ? raw['nextId'] : 1;
  return { nextId: Math.max(Math.trunc(rawNext), maxId + 1), entries };
}

function parseStoredFrames(raw: unknown): { readonly nextId: number; readonly entries: CompanionStreamFrame[] } {
  if (!isRecord(raw)) return { nextId: 1, entries: [] };
  const entries: CompanionStreamFrame[] = [];
  const rawEntries = raw['entries'];
  if (Array.isArray(rawEntries)) {
    for (const item of rawEntries) {
      if (isStreamFrame(item)) entries.push(item);
    }
  }
  entries.sort((a, b) => a.id - b.id);
  const maxId = entries.reduce((max, item) => Math.max(max, item.id), 0);
  const rawNext = typeof raw['nextId'] === 'number' && Number.isFinite(raw['nextId']) ? raw['nextId'] : 1;
  return { nextId: Math.max(Math.trunc(rawNext), maxId + 1), entries };
}

/** Validates persisted state loaded from the injected store port. Malformed returns null. */
export function parsePersistedCompanionState(raw: unknown, fallbackNowMs = 0): CompanionPersistedState | null {
  if (!isRecord(raw) || raw['version'] !== 1) return null;
  const rawConfig = raw['config'];
  if (!isRecord(rawConfig)) return null;
  let config: ResolvedCompanionConfig;
  try {
    config = resolveCompanionConfig(DEFAULT_COMPANION_CONFIG, rawConfig);
  } catch {
    return null;
  }
  const rawChat = raw['chat'];
  const chat: CompanionChatBinding | null = isChatBinding(rawChat) ? { ...rawChat } : null;
  const rawWorker = raw['worker'];
  const worker: CompanionWorkerTaskContext | null = isWorkerTaskContext(rawWorker)
    ? { ...rawWorker, wakeupIds: [...rawWorker.wakeupIds] }
    : null;
  const directives = parseDirectiveMailboxState(raw['directives']);
  const reports = parseReportServiceState(raw['reports'], raw['reports']);
  const wakeups = parseStoredWakeups(raw['wakeups']);
  const frames = parseStoredFrames(raw['frames']);
  const lastActivityMs =
    typeof raw['lastActivityMs'] === 'number' && Number.isFinite(raw['lastActivityMs'])
      ? raw['lastActivityMs']
      : fallbackNowMs;
  const updatedAt = typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : '';
  const lastActivityAt = typeof raw['lastActivityAt'] === 'string' ? raw['lastActivityAt'] : '';
  const affect = raw['affect'];
  return {
    version: 1,
    updatedAt,
    config,
    chat,
    worker,
    directives,
    reports,
    wakeups,
    frames,
    lastActivityMs,
    lastActivityAt,
    ...(affect === undefined ? {} : { affect: normalizeCompanionAffect(affect) }),
  };
}

/* ------------------------------- Pure helpers ------------------------------ */

export function toWakeupView(wakeup: CompanionWakeup, audience?: ContextAudience): CompanionWakeupView {
  const context = audience === undefined ? undefined : wakeup.contexts[audience];
  return {
    id: wakeup.id,
    at: wakeup.at,
    kind: wakeup.kind,
    audience: wakeup.audience,
    priority: wakeup.priority,
    summary: wakeup.summary,
    sourceEvent: wakeup.sourceEvent,
    data: wakeup.data,
    botContext: wakeup.botContext,
    recommendedAction: wakeup.recommendedAction,
    acknowledged: wakeup.acknowledged,
    acknowledgedAt: wakeup.acknowledgedAt,
    ...(context === undefined ? {} : { context }),
  };
}

export function normalizeBotContext(
  snapshot: CompanionStatusSnapshot | null,
  config: ResolvedCompanionConfig,
): CompanionBotContext {
  const source: CompanionStatusSnapshot = snapshot ?? {};
  const rawPosition = source.position;
  let position: { readonly x: number; readonly y: number; readonly z: number } | null = null;
  if (rawPosition !== undefined && rawPosition !== null) {
    if (
      Number.isFinite(rawPosition.x) &&
      Number.isFinite(rawPosition.y) &&
      Number.isFinite(rawPosition.z)
    ) {
      position = {
        x: Math.round(rawPosition.x * 10) / 10,
        y: Math.round(rawPosition.y * 10) / 10,
        z: Math.round(rawPosition.z * 10) / 10,
      };
    }
  }
  const rawGoal = source.activeGoal;
  const activeGoal: CompanionBotContext['activeGoal'] =
    rawGoal === undefined || rawGoal === null
      ? null
      : {
          id: typeof rawGoal.id === 'string' ? rawGoal.id : null,
          goal: typeof rawGoal.goal === 'string' ? rawGoal.goal : null,
          state: typeof rawGoal.state === 'string' ? rawGoal.state : null,
        };
  const health =
    typeof source.health === 'number' && Number.isFinite(source.health)
      ? Math.round(source.health * 10) / 10
      : null;
  const food = typeof source.food === 'number' && Number.isFinite(source.food) ? source.food : null;
  const posture =
    typeof source.posture === 'string' && source.posture.trim() !== '' ? source.posture.trim() : config.posture;
  const username =
    typeof source.username === 'string' && source.username.trim() !== '' ? source.username.trim() : null;
  const mode = typeof source.mode === 'string' && source.mode.trim() !== '' ? source.mode.trim() : null;
  const queuePending =
    typeof source.queuePending === 'number' && Number.isFinite(source.queuePending)
      ? source.queuePending
      : 0;
  return {
    connected: source.connected === true,
    inWorld: source.inWorld === true,
    username,
    mode,
    position,
    health,
    food,
    posture,
    idleActive: source.idleActive === true,
    activeGoal,
    queueRunning: source.queueRunning === true,
    queuePending,
  };
}

function contextItem(
  kind: string,
  summary: string,
  priority: number,
  nowMs: number,
  data?: unknown,
): ContextItem {
  return {
    kind,
    summary,
    priority,
    ...(data === undefined ? {} : { data }),
    provenance: { source: 'companion', confidence: 1, observedAt: nowMs },
  };
}

function deliveryRecord(delivery: DirectiveDelivery): Readonly<Record<string, unknown>> {
  return {
    event: delivery.event,
    id: delivery.id,
    audience: delivery.audience,
    at: delivery.at,
    directive: delivery.directive,
    pendingCount: delivery.pendingCount,
    latestRevision: delivery.latestRevision,
    payload: {
      kind: delivery.payload.kind,
      directiveId: delivery.payload.directiveId,
      id: delivery.payload.id,
      revision: delivery.payload.revision,
      text: delivery.payload.text,
      mode: delivery.payload.mode,
      urgency: delivery.payload.urgency,
      source: delivery.payload.source,
      pendingDirectives: delivery.payload.pendingDirectives,
    },
  };
}

/* --------------------------------- Controller ------------------------------ */

export class CompanionController {
  readonly #clock: CompanionControllerDeps['clock'];
  readonly #ids: CompanionControllerDeps['ids'];
  readonly #logger: CompanionControllerDeps['logger'];
  readonly #store: CompanionStorePort | undefined;
  readonly #context: CompanionContextPort | undefined;
  readonly #worker: CompanionWorkerLifecyclePort | undefined;
  readonly #learning: CompanionLearningPort | undefined;
  readonly #status: CompanionStatusPort | undefined;
  readonly #scheduler: CompanionSchedulerPort | undefined;
  readonly #posture: CompanionPosturePort | undefined;
  readonly #stream: CompanionStreamPort | undefined;
  readonly #router: CompanionEventRouter;
  readonly #mailbox: DirectiveMailbox;
  readonly #reports: CompanionReportService;
  readonly #depsConfigPatch: unknown;
  readonly #wakeupLimit = DEFAULT_WAKEUP_LIMIT;
  readonly #frameLimit = DEFAULT_FRAME_LIMIT;
  #config: ResolvedCompanionConfig;
  #chat: CompanionChatBinding | null = null;
  #workerTask: CompanionWorkerTaskContext | null = null;
  #wakeups: CompanionWakeup[] = [];
  #nextWakeupId = 1;
  #frames: CompanionStreamFrame[] = [];
  #nextFrameId = 1;
  readonly #streamListeners = new Set<(frame: CompanionStreamFrame) => void>();
  #timer: CompanionTimerHandle | null = null;
  #lastActivityMs = 0;
  #lastActivityAt = '';
  #loaded = false;
  #loadPromise: Promise<void> | null = null;
  #disposed = false;
  #disposePromise: Promise<void> | null = null;
  #mutationChain: Promise<void> = Promise.resolve();
  #persistChain: Promise<void> = Promise.resolve();
  #unsubscribeEvents: (() => void) | null = null;
  readonly #affect: CompanionAffectEngine;

  constructor(deps: CompanionControllerDeps) {
    this.#clock = deps.clock;
    this.#ids = deps.ids;
    this.#logger = deps.logger;
    this.#store = deps.store;
    this.#context = deps.context;
    this.#worker = deps.worker;
    this.#learning = deps.learning;
    this.#status = deps.status;
    this.#scheduler = deps.scheduler;
    this.#posture = deps.posture;
    this.#stream = deps.stream;
    this.#depsConfigPatch = deps.config;
    this.#config = resolveCompanionConfig(DEFAULT_COMPANION_CONFIG, deps.config);
    this.#router = new CompanionEventRouter({
      clock: deps.clock,
      config: toRouterConfig(this.#config),
    });
    this.#mailbox = new DirectiveMailbox({ clock: deps.clock, ids: deps.ids });
    this.#reports = new CompanionReportService({ clock: deps.clock });
    this.#affect = new CompanionAffectEngine(deps.clock);
    this.#lastActivityMs = deps.clock.nowMs();
    this.#lastActivityAt = deps.clock.nowIso();

    this.#initializeStore();
    if (deps.events !== undefined) {
      this.#unsubscribeEvents = deps.events.subscribe((event) => {
        void this.publishEvent(event).catch((error: unknown) => {
          this.#logError('event handling failed', error);
        });
      });
    }
  }

  /* ------------------------------ Lifecycle ------------------------------ */

  async ready(): Promise<void> {
    await this.#ensureLoaded();
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#mutationChain.then(operation, operation);
    this.#mutationChain = run.then(
      (): void => undefined,
      (): void => undefined,
    );
    return run;
  }

  /* ------------------------------- Config -------------------------------- */

  configure(patch: unknown): Promise<CompanionSummary> {
    return this.#serialize(async (): Promise<CompanionSummary> => {
    await this.#ensureLoaded();
    this.#assertNotDisposed();
    let postureCheck: ((posture: string) => boolean) | undefined;
    if (isRecord(patch) && typeof patch['posture'] === 'string') {
      const normalized = patch['posture'].trim().toLowerCase();
      if (normalized !== '' && normalized !== 'off' && this.#posture !== undefined) {
        let allowed = false;
        try {
          allowed = await this.#posture.isAllowed(normalized);
        } catch (error: unknown) {
          this.#logError('posture validation failed', error);
        }
        if (!allowed) {
          throw new AgentError(CODES.INVALID_ARGS, `Unknown companion posture "${patch['posture']}".`);
        }
        postureCheck = (name: string): boolean => name === normalized;
      }
    }
    const previousEnabled = this.#config.enabled;
    const next = resolveCompanionConfig(
      this.#config,
      patch,
      postureCheck === undefined ? undefined : { isPostureAllowed: postureCheck },
    );
    this.#config = next;
    this.#router.updateConfig(toRouterConfig(next));
    if (next.enabled && !previousEnabled) {
      this.#lastActivityMs = this.#clock.nowMs();
      this.#lastActivityAt = this.#clock.nowIso();
    }
    const postureRequested = isRecord(patch) && typeof patch['posture'] === 'string' && patch['posture'].trim() !== '';
    this.#armInactivityTimer();
    if (this.#posture?.apply !== undefined && (postureRequested || (next.enabled && next.autoResumePosture))) {
      try {
        await this.#posture.apply(next.posture, { owner: next.owner });
      } catch (error: unknown) {
        this.#logError('posture apply failed', error);
      }
    }
    await this.#persist();
    return this.#summary();
    });
  }

  /* ------------------------------ Chat binding --------------------------- */

  attachChat(input: unknown): Promise<ChatBindingResult> {
    return this.#serialize(async (): Promise<ChatBindingResult> => {
    await this.#ensureLoaded();
    this.#assertNotDisposed();
    let sessionId: string | null = null;
    let label: string | null = null;
    let ownerProvided = false;
    let ownerValue: string | null = null;
    if (typeof input === 'string') {
      sessionId = trimmedOrNull(input);
    } else if (isRecord(input)) {
      sessionId = firstTrimmed(input, ['sessionId', 'chatSessionId', 'session', 'id']);
      label = trimmedOrNull(input['label']);
      if (Object.hasOwn(input, 'owner')) {
        const rawOwner = input['owner'];
        if (rawOwner !== null && typeof rawOwner !== 'string') {
          throw new AgentError(CODES.INVALID_ARGS, 'attachChat "owner" must be a string or null');
        }
        ownerProvided = true;
        ownerValue = rawOwner;
      }
    }
    if (sessionId === null) {
      throw new AgentError(CODES.INVALID_ARGS, 'attachChat requires a non-empty "sessionId"');
    }
    if (ownerProvided) {
      this.#config = resolveCompanionConfig(this.#config, { owner: ownerValue });
      this.#router.updateConfig(toRouterConfig(this.#config));
    }
    const previous = this.#chat;
    const nowIso = this.#clock.nowIso();
    const sameSession = previous?.sessionId === sessionId;
    const binding: CompanionChatBinding = {
      sessionId,
      label: label ?? (sameSession ? previous.label : null),
      boundAt: sameSession ? previous.boundAt : nowIso,
      owner: this.#config.owner,
    };
    this.#chat = binding;
    this.#touch();
    this.#armInactivityTimer();
    const summary = this.#summary();
    this.#emitStateFrame(summary);
    await this.#persist();
    const replacedSessionId = previous !== null && !sameSession ? previous.sessionId : null;
    return { binding, replacedSessionId, summary };
    });
  }

  /** Compatibility alias for binding the single Chat layer. */
  async bind(input: unknown): Promise<ChatBindingResult> {
    return this.attachChat(input);
  }

  unbind(input?: unknown): Promise<CompanionUnbindResult> {
    return this.#serialize(async (): Promise<CompanionUnbindResult> => {
    await this.#ensureLoaded();
    this.#assertNotDisposed();
    let sessionId: string | null = null;
    let stopWorkerFlag = false;
    if (typeof input === 'string') {
      sessionId = trimmedOrNull(input);
    } else if (isRecord(input)) {
      sessionId = firstTrimmed(input, ['sessionId', 'chatSessionId', 'session']);
      stopWorkerFlag = input['stopWorker'] === true;
    }
    const current = this.#chat;
    if (current === null) {
      return { unbound: null, chat: null, stoppedWorkerTaskId: null, summary: this.#summary() };
    }
    if (sessionId !== null && sessionId !== current.sessionId) {
      return { unbound: null, chat: current, stoppedWorkerTaskId: null, summary: this.#summary() };
    }
    this.#chat = null;
    this.#cancelInactivityTimer();
    let stoppedWorkerTaskId: string | null = null;
    if (stopWorkerFlag) {
      const stopped = await this.#stopWorkerInternal({
        taskId: null,
        reason: 'plugin_unload',
        directiveId: null,
        note: 'chat unbound',
        reportId: null,
      });
      stoppedWorkerTaskId = stopped.stoppedTaskId;
    }
    this.#touch();
    const summary = this.#summary();
    this.#emitStateFrame(summary);
    await this.#persist();
    return { unbound: current.sessionId, chat: null, stoppedWorkerTaskId, summary };
    });
  }

  /* ------------------------------ Event intake --------------------------- */

  publishEvent(event: unknown): Promise<CompanionRouteResult> {
    return this.#serialize(async (): Promise<CompanionRouteResult> => {
    await this.#ensureLoaded();
    if (this.#disposed) return { routed: false, reason: 'disposed' };
    this.#touch();
    this.#updateAffect(event);

    let idleOwned = false;
    if (isRecord(event)) {
      const eventType = event['type'];
      const data = event['data'];
      if ((eventType === 'task_completed' || eventType === 'task_failed') && isRecord(data)) {
        if (data['idleOwned'] === true || data['owner'] === 'idle') {
          idleOwned = true;
        } else {
          const taskId = firstTrimmed(data, ['taskId']);
          if (taskId !== null) idleOwned = await this.#ownsIdleTask(taskId);
        }
      }
    }
    const snapshot = await this.#safeStatusSnapshot();
    this.#router.updateConfig(toRouterConfig(this.#config, snapshot.username ?? null));
    const ownsIdle = idleOwned
      ? (): boolean => true
      : (): boolean => false;
    const activeGoal = snapshot.activeGoal;
    const routeContext: RouteContext = {
      ...(activeGoal === undefined || activeGoal === null ? {} : { activeGoal }),
      idleOwnsTask: ownsIdle,
    };
    const classified = this.#router.classify(event, routeContext);
    if (!classified.routed) return { routed: false, reason: classified.reason };
    const emitted = await this.#emitWakeup(classified.route, {}, snapshot);
    await this.#persist();
    const primaryAudience = expandAudience(classified.route.audience)[0];
    const context = primaryAudience === undefined ? null : (emitted.contexts[primaryAudience] ?? null);
    const view =
      primaryAudience === undefined ? emitted.view : toWakeupView(emitted.wakeup, primaryAudience);
    return {
      routed: true,
      wakeup: view,
      context,
      contexts: emitted.contexts,
      lifecycle: emitted.lifecycle,
    };
    });
  }

  async onEvent(event: unknown): Promise<CompanionRouteResult> {
    return this.publishEvent(event);
  }

  /** Records outgoing bot chat so server-reformatted echoes never wake Chat. */
  noteOutgoingChat(message: string): void {
    this.#router.noteOutgoingChat(message);
  }

  /* ------------------------------- Directives ---------------------------- */

  submitDirective(input: unknown): Promise<SubmitDirectiveResult> {
    return this.#serialize(async (): Promise<SubmitDirectiveResult> => {
    await this.#ensureLoaded();
    this.#assertNotDisposed();
    if (!isRecord(input)) {
      throw new AgentError(CODES.INVALID_ARGS, 'submitDirective requires an object');
    }
    const author = firstTrimmed(input, ['author', 'sender', 'requestedBy', 'owner']);
    if (author !== null) {
      const relationships = new CompanionRelationshipPolicy(this.#config);
      if (!relationships.canIssueDirective(author)) {
        throw new AgentError(
          COMPANION_ERROR_CODES.NOT_OWNER,
          `Only the configured owner can authorize a Worker directive (got "${author}")`,
        );
      }
    }
    const metadata = isRecord(input['metadata']) ? { ...input['metadata'] } : undefined;
    const rawOrigin = input['origin'] ?? metadata?.['origin'];
    const source = firstTrimmed(input, ['source']) ?? 'chat_layer';
    if (source === 'dsh_chat' && parseDirectiveOrigin(rawOrigin) === null) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'Missing DSH input origin. Update the DSH companion plugin before sending directives.',
      );
    }
    const rawDirectiveId = input['directiveId'];
    let externalId: string | undefined;
    if (rawDirectiveId !== undefined && rawDirectiveId !== null) {
      const parsed = parseDirectiveReference(rawDirectiveId);
      if (parsed === null) {
        throw new AgentError(CODES.INVALID_ARGS, 'directiveId must be a non-empty string or number');
      }
      externalId = parsed;
    }
    const textValue =
      typeof input['text'] === 'string'
        ? input['text']
        : (firstTrimmed(input, ['directiveText', 'instruction', 'message']) ?? '');
    const modeValue = trimmedOrNull(input['mode']);
    const urgencyValue = trimmedOrNull(input['urgency']);
    const submitted = this.#mailbox.submit({
      text: textValue,
      ...(modeValue === null ? {} : { mode: modeValue }),
      ...(urgencyValue === null ? {} : { urgency: urgencyValue }),
      source,
      ...(externalId === undefined ? {} : { directiveId: externalId }),
      ...(rawOrigin === undefined || rawOrigin === null ? {} : { origin: rawOrigin }),
      ...(metadata === undefined ? {} : { metadata }),
    });
    const directive = submitted.directive;
    if (submitted.deduplicated) {
      return {
        ok: true,
        directive,
        deduplicated: true,
        nonDestructive: true,
        activeTaskPreserved: true,
        wakeupId: null,
        delivery: null,
        idleDisabled: false,
        pendingCount: this.#mailbox.pendingCount(),
        latestRevision: this.#mailbox.latestRevision,
        experiences: [],
        lifecycle: 'none',
        summary: this.#summary(),
      };
    }

    this.#touch();
    let idleDisabled = false;
    if (this.#posture?.disableIdle !== undefined) {
      try {
        idleDisabled = await this.#posture.disableIdle();
      } catch (error: unknown) {
        this.#logError('idle disable on directive failed', error);
      }
    }
    // A player directive turns ambient idle off and does not auto-restore it.
    // It never stops the Worker task itself.
    this.#config = { ...this.#config, posture: 'off', autoResumePosture: false };
    this.#router.updateConfig(toRouterConfig(this.#config));

    let experiences: readonly Readonly<Record<string, unknown>>[] = [];
    if (this.#learning !== undefined) {
      try {
        const found = await this.#learning.searchExperiences(directive.text, { limit: 5 });
        experiences = found.map((item) => ({ ...item }));
      } catch (error: unknown) {
        this.#logError('directive experience lookup failed', error);
      }
    }

    const delivery = createDirectiveDelivery(
      directive,
      this.#mailbox.pending(PENDING_INLINE_LIMIT),
      this.#mailbox.latestRevision,
    );
    const workerContext = await this.#buildContext('worker', { directive, query: directive.text });
    const pluginContext = await this.#buildContext('plugin', { directive, query: directive.text });
    const payload = deliveryRecord(delivery);
    this.#emitFrame({
      event: 'directive',
      audience: 'worker',
      emittedAt: directive.createdAt,
      context: workerContext,
      payload,
    });
    this.#emitFrame({
      event: 'directive',
      audience: 'plugin',
      emittedAt: directive.createdAt,
      context: pluginContext,
      payload,
    });

    const priority: WakeupPriority = directive.urgency === 'normal' ? 'normal' : 'urgent';
    const route: RouteDescriptor = {
      kind: 'owner_directive',
      audience: 'worker',
      priority,
      summary: `Directive #${directive.id} (${directive.mode}/${directive.urgency}): "${directive.text}"`,
      dedupeKey: `owner_directive:${directive.directiveId}`,
      data: {
        directiveId: directive.id,
        externalDirectiveId: directive.directiveId,
        revision: directive.revision,
        text: directive.text,
        mode: directive.mode,
        urgency: directive.urgency,
        source: directive.source,
        pendingCount: this.#mailbox.pendingCount(),
        ...(experiences.length > 0 ? { experiences } : {}),
      },
      recommendedAction:
        'Active task was NOT force-stopped. Evaluate current progress and choose a non-destructive update (append/prepend/replace_pending), pause, or an explicit stop you decide yourself; acknowledge the directive by id, then report concisely to Chat. Only Chat speaks to players.',
      at: directive.createdAt,
      sourceEvent: { id: directive.id, type: 'owner_directive', at: directive.createdAt },
    };
    const emitted = await this.#emitWakeup(
      route,
      { directive },
      undefined,
      { worker: workerContext, plugin: pluginContext },
    );
    await this.#persist();
    return {
      ok: true,
      directive,
      deduplicated: false,
      nonDestructive: true,
      activeTaskPreserved: true,
      wakeupId: emitted.wakeup.id,
      delivery,
      idleDisabled,
      pendingCount: this.#mailbox.pendingCount(),
      latestRevision: this.#mailbox.latestRevision,
      experiences,
      lifecycle: emitted.lifecycle,
      summary: this.#summary(),
    };
    });
  }

  /** Compatibility alias matching the legacy Chat -> Worker method name. */
  async sendDirective(input: unknown): Promise<SubmitDirectiveResult> {
    return this.submitDirective(input);
  }

  acknowledgeDirective(input: unknown): Promise<AcknowledgeDirectiveResult> {
    return this.#serialize(async (): Promise<AcknowledgeDirectiveResult> => {
    await this.#ensureLoaded();
    this.#assertNotDisposed();
    if (!isRecord(input)) {
      throw new AgentError(CODES.INVALID_ARGS, 'acknowledgeDirective requires an object');
    }
    let id: number | undefined;
    const rawId = input['id'];
    if (rawId !== undefined && rawId !== null) {
      if (typeof rawId === 'number' && Number.isFinite(rawId)) id = rawId;
      else if (typeof rawId === 'string' && /^\d+$/.test(rawId.trim())) id = Number(rawId.trim());
      else throw new AgentError(CODES.INVALID_ARGS, 'acknowledgeDirective "id" must be a finite number');
    }
    let upToId: number | undefined;
    const rawUpTo = input['upToId'];
    if (rawUpTo !== undefined && rawUpTo !== null) {
      if (typeof rawUpTo === 'number' && Number.isFinite(rawUpTo)) upToId = rawUpTo;
      else throw new AgentError(CODES.INVALID_ARGS, 'acknowledgeDirective "upToId" must be a finite number');
    }
    let directiveId: string | undefined;
    const rawDirectiveId = input['directiveId'];
    if (rawDirectiveId !== undefined && rawDirectiveId !== null) {
      const parsed = parseDirectiveReference(rawDirectiveId);
      if (parsed === null) {
        throw new AgentError(CODES.INVALID_ARGS, 'directiveId must be a non-empty string or number');
      }
      directiveId = parsed;
    }
    let status: DirectiveAckStatus | undefined;
    const rawStatus = trimmedOrNull(input['status']);
    if (rawStatus !== null) {
      const lowered = rawStatus.toLowerCase();
      if (!isDirectiveAckStatus(lowered)) {
        throw new AgentError(
          CODES.INVALID_ARGS,
          'acknowledgeDirective status must be one of: accepted, applied, deferred, superseded, rejected',
        );
      }
      status = lowered;
    }
    const rawResolution = input['resolution'];
    const resolution = rawResolution === null ? null : typeof rawResolution === 'string' ? rawResolution : undefined;
    const rawNote = input['note'];
    const note = rawNote === null ? null : typeof rawNote === 'string' ? rawNote : undefined;
    const result = this.#mailbox.acknowledge({
      ...(id === undefined ? {} : { id }),
      ...(upToId === undefined ? {} : { upToId }),
      ...(directiveId === undefined ? {} : { directiveId }),
      ...(status === undefined ? {} : { status }),
      ...(resolution === undefined ? {} : { resolution }),
      ...(note === undefined ? {} : { note }),
      ...(input['all'] === true ? { all: true } : {}),
    });
    if (result.updated > 0) {
      this.#touch();
      await this.#persist();
    }
    return result;
    });
  }

  /* -------------------------------- Reports ------------------------------ */

  deliverReport(raw: unknown): Promise<CompanionReportResult> {
    return this.#serialize(async (): Promise<CompanionReportResult> => {
    await this.#ensureLoaded();
    this.#assertNotDisposed();
    const normalized = normalizeWorkerReport(raw);
    this.#touch();
    const activeDirectiveId = this.#workerTask?.directiveId ?? null;
    const activeTaskId = this.#workerTask?.taskId ?? null;
    const processed = this.#reports.process(normalized, {
      activeDirectiveId,
      activeTaskId,
      resolveDirective: (ref) => this.#mailbox.resolve(ref),
    });
    if (!processed.ok) {
      await this.#persist();
      return {
        ok: false,
        rejected: true,
        reason: processed.reason,
        ledgerEntry: processed.ledgerEntry,
        summary: `report rejected: ${processed.reason}`,
      };
    }

    let report: CompanionReport = processed.report;
    const candidate: CompanionExperienceCandidate | null = processed.experience;
    let experienceId: string | null = null;
    let experienceSkipped: string | null = processed.experienceSkipped;
    if (candidate !== null) {
      if (this.#learning === undefined) {
        experienceSkipped = 'NO_LEARNING_PORT';
      } else {
        try {
          const recorded = await this.#learning.recordExperience(candidate);
          if (recorded !== null && recorded.id !== '') {
            experienceId = recorded.id;
          } else {
            experienceSkipped = 'MEMORY_WRITE_EMPTY';
          }
        } catch (error: unknown) {
          this.#logError('experience record failed', error);
          experienceSkipped = 'MEMORY_WRITE_FAILED';
        }
      }
    }
    if (candidate !== null || experienceSkipped !== processed.experienceSkipped) {
      const updated = this.#reports.attachExperience(report.id, experienceId, experienceSkipped);
      if (updated !== null) report = updated;
    }

    let lifecycle: WorkerLifecycleOutcome = 'none';
    const currentTask = this.#workerTask;
    if (processed.bindsToCurrentTask && activeTaskId !== null && currentTask?.taskId === activeTaskId) {
      if (processed.lifecycleStop !== null) {
        const stopped = await this.#stopWorkerInternal({
          taskId: activeTaskId,
          reason: processed.lifecycleStop,
          directiveId: report.directiveId,
          note: `terminal worker report #${report.id}`,
          reportId: report.id,
        });
        lifecycle = stopped.lifecycleCalled ? 'stopped' : 'none';
      } else {
        this.#workerTask = {
          ...currentTask,
          lastReportId: report.id,
          updatedAt: this.#clock.nowIso(),
        };
      }
    }

    const emitted = await this.#emitWakeup(processed.route, { report });
    await this.#persist();
    return {
      ok: true,
      report,
      ledgerEntry: processed.ledgerEntry,
      wakeupId: emitted.wakeup.id,
      wakeup: toWakeupView(emitted.wakeup, 'chat'),
      experience: candidate,
      experienceId,
      experienceSkipped,
      stale: processed.stale,
      bindsToCurrentTask: processed.bindsToCurrentTask,
      lifecycle,
      summary: emitted.wakeup.summary,
    };
    });
  }

  /* ------------------------------ Worker stop ---------------------------- */

  stopWorker(input?: unknown): Promise<StopWorkerResult> {
    return this.#serialize(async (): Promise<StopWorkerResult> => {
    await this.#ensureLoaded();
    this.#assertNotDisposed();
    let taskId: string | null = null;
    let directiveId: string | null = null;
    let note: string | null = null;
    let reason: WorkerStopReason = 'owner_request';
    if (isRecord(input)) {
      taskId = firstTrimmed(input, ['taskId']);
      directiveId = firstTrimmed(input, ['directiveId']);
      note = trimmedOrNull(input['note']);
      const rawReason = trimmedOrNull(input['reason']);
      if (rawReason !== null) {
        if (!WORKER_STOP_REASONS.some((item) => item === rawReason)) {
          throw new AgentError(
            CODES.INVALID_ARGS,
            `stopWorker reason must be one of: ${WORKER_STOP_REASONS.join(', ')}`,
          );
        }
        reason = rawReason as WorkerStopReason;
      }
    }
    if (taskId !== null && this.#workerTask !== null && taskId !== this.#workerTask.taskId) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        `taskId "${taskId}" does not match the active Worker task`,
      );
    }
    const stopped = await this.#stopWorkerInternal({ taskId, reason, directiveId, note, reportId: null });
    this.#touch();
    const summary = this.#summary();
    this.#emitStateFrame(summary);
    await this.#persist();
    const text =
      stopped.stoppedTaskId === null
        ? 'no active Worker task to stop'
        : `Worker task ${stopped.stoppedTaskId} stopped (${reason})`;
    return {
      ok: true,
      stoppedTaskId: stopped.stoppedTaskId,
      lifecycleCalled: stopped.lifecycleCalled,
      reason,
      at: this.#clock.nowIso(),
      summary: text,
    };
    });
  }

  /* -------------------------------- Queries ------------------------------ */

  summary(): CompanionSummary {
    return this.#summary();
  }

  getState(): CompanionSummary {
    return this.#summary();
  }

  listWakeups(options: unknown = {}): CompanionWakeupList {
    const record = isRecord(options) ? options : {};
    const sinceId = Math.max(0, readOptionalNumber(record['sinceId']) ?? 0);
    const limit = clamp(readOptionalNumber(record['limit']) ?? 50, 1, 200);
    const unackedOnly = record['unackedOnly'] === true;
    const audience = normalizeStreamAudience(record['audience']);
    const rawMinimum = trimmedOrNull(record['minPriority']);
    const minimum: WakeupPriority | null =
      rawMinimum !== null && isWakeupPriority(rawMinimum.toLowerCase())
        ? (rawMinimum.toLowerCase() as WakeupPriority)
        : null;
    let kindSet: Set<string> | null = null;
    const rawKinds = record['kinds'];
    if (Array.isArray(rawKinds)) {
      const list = stringList(rawKinds);
      kindSet = list.length > 0 ? new Set(list) : null;
    } else if (typeof rawKinds === 'string' && rawKinds.trim() !== '') {
      const list = rawKinds
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '');
      kindSet = list.length > 0 ? new Set(list) : null;
    }
    const matched = this.#wakeups.filter((wakeup) => {
      if (wakeup.id <= sinceId) return false;
      if (unackedOnly && wakeup.acknowledged) return false;
      if (minimum !== null && !meetsPriority(wakeup.priority, minimum)) return false;
      if (kindSet !== null && !kindSet.has(wakeup.kind)) return false;
      return matchesAudience(wakeup.audience, audience);
    });
    const slice = matched.slice(-limit);
    const last = this.#wakeups.at(-1);
    const viewAudience: ContextAudience | undefined =
      audience === 'all' || audience === 'both' ? undefined : audience;
    return {
      sinceId,
      lastId: last === undefined ? sinceId : last.id,
      audience,
      unacknowledgedCount: this.#wakeups.filter(
        (wakeup) => !wakeup.acknowledged && matchesAudience(wakeup.audience, audience),
      ).length,
      count: slice.length,
      wakeups: slice.map((wakeup) => toWakeupView(wakeup, viewAudience)),
    };
  }

  async ackWakeups(input: unknown = {}): Promise<CompanionWakeupAckResult> {
    await this.#ensureLoaded();
    this.#assertNotDisposed();
    const record = isRecord(input) ? input : {};
    const idSet = new Set<number>();
    const rawIds = record['ids'];
    if (Array.isArray(rawIds)) {
      for (const item of rawIds) {
        if (typeof item === 'number' && Number.isFinite(item)) idSet.add(item);
      }
    }
    const upTo = readOptionalNumber(record['upToId']) ?? null;
    const all = record['all'] === true;
    const nowIso = this.#clock.nowIso();
    let acked = 0;
    for (let index = 0; index < this.#wakeups.length; index += 1) {
      const wakeup = this.#wakeups[index];
      if (wakeup === undefined || wakeup.acknowledged) continue;
      const match = all || idSet.has(wakeup.id) || (upTo !== null && wakeup.id <= upTo);
      if (!match) continue;
      this.#wakeups[index] = { ...wakeup, acknowledged: true, acknowledgedAt: nowIso };
      acked += 1;
    }
    if (acked > 0) await this.#persist();
    const last = this.#wakeups.at(-1);
    return {
      ok: true,
      acked,
      unacknowledgedCount: this.#wakeups.filter((wakeup) => !wakeup.acknowledged).length,
      lastId: last === undefined ? 0 : last.id,
    };
  }

  pendingDirectivesCount(): number {
    return this.#mailbox.pendingCount();
  }

  pendingDirectivesSummary(limit = 5): PendingDirectivesSummary | null {
    return this.#mailbox.pendingSummary(limit);
  }

  listDirectives(options: unknown = {}): DirectiveListResult {
    const record = isRecord(options) ? options : {};
    const sinceId = Math.max(0, readOptionalNumber(record['sinceId']) ?? 0);
    const limit = readOptionalNumber(record['limit']) ?? 50;
    return this.#mailbox.list({
      sinceId,
      limit,
      pendingOnly: record['pendingOnly'] === true,
      audience: normalizeStreamAudience(record['audience']),
    });
  }

  listReports(options: unknown = {}): ReportListResult {
    const record = isRecord(options) ? options : {};
    const sinceId = readOptionalNumber(record['sinceId']);
    const limit = readOptionalNumber(record['limit']);
    return this.#reports.listReports({
      ...(sinceId === undefined ? {} : { sinceId }),
      ...(limit === undefined ? {} : { limit }),
    });
  }

  listReportLedger(options: unknown = {}): ReportLedgerListResult {
    const record = isRecord(options) ? options : {};
    const sinceId = readOptionalNumber(record['sinceId']);
    const limit = readOptionalNumber(record['limit']);
    return this.#reports.listLedger({
      ...(sinceId === undefined ? {} : { sinceId }),
      ...(limit === undefined ? {} : { limit }),
    });
  }

  /* -------------------------------- Streams ------------------------------ */

  openStream(
    audience: StreamAudience,
    listener: (frame: CompanionStreamFrame) => void,
    options: { readonly lastEventId?: number } = {},
  ): CompanionStreamSession {
    const normalized = normalizeStreamAudience(audience);
    const cursor = readOptionalNumber(options.lastEventId) ?? 0;
    const matchesFrame = (frame: CompanionStreamFrame): boolean =>
      normalized === 'all' || normalized === 'both' || frame.audience === normalized;
    let active = !this.#disposed;
    const wrapped = (frame: CompanionStreamFrame): void => {
      if (active && matchesFrame(frame)) this.#notifyListener(listener, frame);
    };
    const replay = active
      ? this.#frames.filter((frame) => frame.id > cursor && matchesFrame(frame))
      : [];
    for (const frame of replay) this.#notifyListener(listener, frame);
    if (active) this.#streamListeners.add(wrapped);
    const unsubscribe = (): void => {
      if (!active) return;
      active = false;
      this.#streamListeners.delete(wrapped);
    };
    return { audience: normalized, replay, unsubscribe };
  }

  audienceStream(
    audience: ContextAudience,
    options: { readonly lastEventId?: number; readonly limit?: number } = {},
  ): CompanionStreamReplay {
    if (!isConsumerAudience(audience)) {
      throw new AgentError(CODES.INVALID_ARGS, `Unknown stream audience "${String(audience)}"`);
    }
    const since = readOptionalNumber(options.lastEventId) ?? 0;
    const limit = clamp(readOptionalNumber(options.limit) ?? 100, 1, 500);
    const matched = this.#frames.filter((frame) => frame.audience === audience && frame.id > since);
    const slice = matched.slice(-limit);
    const latestFrame = this.#frames.filter((frame) => frame.audience === audience).at(-1);
    const last = slice.at(-1);
    return {
      audience,
      frames: slice,
      lastEventId: last === undefined ? since : last.id,
      latestEventId: latestFrame === undefined ? 0 : latestFrame.id,
    };
  }

  async getContext(
    audience: ContextAudience,
    options: { readonly query?: string; readonly directive?: CompanionDirective; readonly report?: CompanionReport } = {},
  ): Promise<ContextPacket> {
    await this.#ensureLoaded();
    this.#assertNotDisposed();
    if (!isConsumerAudience(audience)) {
      throw new AgentError(CODES.INVALID_ARGS, `Unknown context audience "${String(audience)}"`);
    }
    const seed: ContextSeed = {
      ...(options.query === undefined ? {} : { query: options.query }),
      ...(options.directive === undefined ? {} : { directive: options.directive }),
      ...(options.report === undefined ? {} : { report: options.report }),
    };
    return this.#buildContext(audience, seed);
  }

  /* ------------------------------ Action shim ---------------------------- */

  /**
   * Compatibility dispatcher for common server-side actions. New code should
   * call the clearly named methods directly. There is no control-tool protocol
   * binding here.
   */
  async handle(action: string, payload?: unknown): Promise<CompanionActionResult> {
    switch (action) {
      case 'bind':
      case 'attach_chat':
      case 'attachChat':
        return { action: 'bind', result: await this.attachChat(payload) };
      case 'unbind':
        return { action: 'unbind', result: await this.unbind(payload) };
      case 'publish_event':
      case 'on_event':
      case 'onEvent':
      case 'publishEvent':
        return { action: 'publish_event', result: await this.publishEvent(payload) };
      case 'submit_directive':
      case 'send_directive':
      case 'sendDirective':
      case 'submitDirective':
        return { action: 'submit_directive', result: await this.submitDirective(payload) };
      case 'ack_directive':
      case 'acknowledge_directive':
      case 'acknowledgeDirective':
        return { action: 'acknowledge_directive', result: await this.acknowledgeDirective(payload) };
      case 'report':
      case 'deliver_report':
      case 'deliverReport':
      case 'reportToChat':
        return { action: 'deliver_report', result: await this.deliverReport(payload) };
      case 'stop_worker':
      case 'stopWorker':
        return { action: 'stop_worker', result: await this.stopWorker(payload) };
      case 'configure':
      case 'posture':
        return { action: 'configure', summary: await this.configure(payload) };
      case 'status':
      case 'summary':
      case 'state':
        await this.#ensureLoaded();
        return { action: 'status', summary: this.#summary() };
      default:
        throw new AgentError(COMPANION_ERROR_CODES.UNKNOWN_ACTION, `Unknown companion action "${action}"`);
    }
  }

  /* -------------------------------- Dispose ------------------------------ */

  dispose(): Promise<void> {
    if (this.#disposePromise !== null) return this.#disposePromise;
    this.#disposed = true;
    this.#disposePromise = (async (): Promise<void> => {
      await this.#mutationChain;
      this.#cancelInactivityTimer();
      if (this.#unsubscribeEvents !== null) {
        try {
          this.#unsubscribeEvents();
        } catch (error: unknown) {
          this.#logError('event unsubscribe failed', error);
        }
        this.#unsubscribeEvents = null;
      }
      await this.#ensureLoaded();
      if (this.#workerTask !== null) {
        const taskId = this.#workerTask.taskId;
        const directiveId = this.#workerTask.directiveId;
        await this.#stopWorkerInternal({
          taskId,
          reason: 'disposed',
          directiveId,
          note: 'controller disposed',
          reportId: null,
        });
      }
      const summary = this.#summary();
      this.#emitStateFrame(summary);
      this.#streamListeners.clear();
      await this.#persist();
    })();
    return this.#disposePromise;
  }

  /* ------------------------------- Internals ----------------------------- */

  #initializeStore(): void {
    const store = this.#store;
    if (store === undefined) {
      this.#loaded = true;
      return;
    }
    let loaded: unknown;
    try {
      loaded = store.load();
    } catch (error: unknown) {
      this.#logError('state load failed', error);
      this.#loaded = true;
      return;
    }
    if (isPromiseLike(loaded)) {
      this.#loadPromise = Promise.resolve(loaded)
        .then(
          (raw) => {
            this.#applyLoaded(raw);
          },
          (error: unknown) => {
            this.#logError('state load failed', error);
          },
        )
        .finally(() => {
          this.#loaded = true;
        });
      return;
    }
    this.#applyLoaded(loaded);
    this.#loaded = true;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    const pending = this.#loadPromise;
    if (pending !== null) await pending;
    this.#loaded = true;
  }

  #applyLoaded(raw: unknown): void {
    if (raw !== null && raw !== undefined) {
      const parsed = parsePersistedCompanionState(raw, this.#lastActivityMs);
      if (parsed === null) {
        this.#log('warn', 'ignored malformed persisted companion state');
      } else {
        this.#config = parsed.config;
        this.#chat = parsed.chat;
        this.#workerTask = parsed.worker;
        this.#mailbox.restore(parsed.directives);
        this.#reports.restore(parsed.reports);
        this.#wakeups = parsed.wakeups.entries.slice(-this.#wakeupLimit);
        this.#nextWakeupId = Math.max(1, parsed.wakeups.nextId);
        this.#frames = parsed.frames.entries.slice(-this.#frameLimit);
        this.#nextFrameId = Math.max(1, parsed.frames.nextId);
        this.#lastActivityMs = parsed.lastActivityMs;
        this.#lastActivityAt = parsed.lastActivityAt;
        this.#affect.restore(parsed.affect);
      }
    }
    try {
      this.#config = resolveCompanionConfig(this.#config, this.#depsConfigPatch);
    } catch (error: unknown) {
      this.#logError('config override failed', error);
    }
    this.#router.updateConfig(toRouterConfig(this.#config));
    this.#router.reset();
    this.#armInactivityTimer();
  }

  #persist(): Promise<void> {
    const store = this.#store;
    if (store === undefined) return Promise.resolve();
    const run = this.#persistChain.then(async (): Promise<void> => {
      const state: CompanionPersistedState = {
        version: 1,
        updatedAt: this.#clock.nowIso(),
        config: {
          ...this.#config,
          companions: [...this.#config.companions],
          trackedPlayers: [...this.#config.trackedPlayers],
          cooldownsMs: { ...this.#config.cooldownsMs },
        },
        chat: this.#chat === null ? null : { ...this.#chat },
        worker:
          this.#workerTask === null
            ? null
            : { ...this.#workerTask, wakeupIds: [...this.#workerTask.wakeupIds] },
        directives: this.#mailbox.exportState(),
        reports: this.#reports.exportState(),
        wakeups: { nextId: this.#nextWakeupId, entries: this.#wakeups.map((item) => ({ ...item })) },
        frames: { nextId: this.#nextFrameId, entries: this.#frames.map((item) => ({ ...item })) },
        lastActivityMs: this.#lastActivityMs,
        lastActivityAt: this.#lastActivityAt,
        affect: this.#affect.snapshot(),
      };
      try {
        await store.save(state);
      } catch (error: unknown) {
        this.#logError('persist failed', error);
      }
    });
    this.#persistChain = run.then(
      (): void => undefined,
      (): void => undefined,
    );
    return run;
  }

  #summary(): CompanionSummary {
    const state: CompanionLayerStateName = this.#disposed
      ? 'disposed'
      : this.#workerTask !== null
        ? 'worker_active'
        : this.#chat !== null
          ? 'chat_bound'
          : 'unbound';
    return {
      state,
      chat: this.#chat === null ? null : { ...this.#chat },
      worker:
        this.#workerTask === null
          ? null
          : { ...this.#workerTask, wakeupIds: [...this.#workerTask.wakeupIds] },
      owner: this.#config.owner,
      posture: this.#config.posture,
      enabled: this.#config.enabled,
      autoResumePosture: this.#config.autoResumePosture,
      chatPolicy: this.#config.chatPolicy,
      pendingDirectives: this.#mailbox.pendingCount(),
      unacknowledgedWakeups: this.#wakeups.filter((wakeup) => !wakeup.acknowledged).length,
      reportCount: this.#reports.reportCount,
      latestFrameId: Math.max(0, this.#nextFrameId - 1),
      lastActivityAt: this.#lastActivityAt,
      updatedAt: this.#clock.nowIso(),
      affect: this.#affect.snapshot(),
    };
  }

  #assertNotDisposed(): void {
    if (this.#disposed) {
      throw new AgentError(COMPANION_ERROR_CODES.DISPOSED, 'Companion controller is disposed');
    }
  }

  #touch(): void {
    this.#lastActivityMs = this.#clock.nowMs();
    this.#lastActivityAt = this.#clock.nowIso();
  }

  #log(level: 'debug' | 'info' | 'warn' | 'error', message: string, extra?: unknown): void {
    const logger = this.#logger;
    if (logger === undefined) return;
    logger[level](`companion: ${message}`, extra);
  }

  #logError(contextMessage: string, error: unknown): void {
    this.#log('warn', `${contextMessage}: ${errorText(error)}`);
  }

  async #safeStatusSnapshot(): Promise<CompanionStatusSnapshot> {
    const status = this.#status;
    if (status === undefined) return {};
    try {
      return await status.snapshot();
    } catch (error: unknown) {
      this.#logError('status snapshot failed', error);
      return {};
    }
  }

  async #ownsIdleTask(taskId: string): Promise<boolean> {
    const status = this.#status;
    if (status?.ownsTask === undefined) return false;
    try {
      return await status.ownsTask(taskId);
    } catch (error: unknown) {
      this.#logError('idle task ownership check failed', error);
      return false;
    }
  }

  #armInactivityTimer(): void {
    this.#cancelInactivityTimer();
    if (
      this.#disposed ||
      !this.#config.enabled ||
      this.#chat === null ||
      this.#config.inactivityWakeupMs <= 0 ||
      this.#scheduler === undefined
    ) {
      return;
    }
    const intervalMs = Math.max(1000, Math.min(60000, Math.floor(this.#config.inactivityWakeupMs / 2)));
    this.#timer = this.#scheduler.setInterval(() => {
      void this.#checkInactivity().catch((error: unknown) => {
        this.#logError('inactivity check failed', error);
      });
    }, intervalMs);
  }

  #cancelInactivityTimer(): void {
    if (this.#timer !== null) {
      this.#timer.cancel();
      this.#timer = null;
    }
  }

  async #checkInactivity(): Promise<void> {
    if (this.#disposed || !this.#config.enabled || this.#chat === null) return;
    const thresholdMs = this.#config.inactivityWakeupMs;
    if (thresholdMs <= 0) return;
    const snapshot = await this.#safeStatusSnapshot();
    if (snapshot.connected !== true || snapshot.inWorld !== true) return;
    if (snapshot.idleActive === true) return;
    const now = this.#clock.nowMs();
    if (now - this.#lastActivityMs < thresholdMs) return;
    this.#lastActivityMs = now;
    this.#lastActivityAt = this.#clock.nowIso();
    const route: RouteDescriptor = {
      kind: 'idle_opportunity',
      audience: 'worker',
      priority: 'normal',
      summary: inactivitySummary(thresholdMs),
      dedupeKey: `inactivity:${now}`,
      data: { reason: 'inactivity', inactivityMs: thresholdMs },
      recommendedAction:
        'Inspect current progression and design a fitting idle plan or preset, or keep idle off; then yield the turn. Do not poll.',
      at: this.#clock.nowIso(),
      sourceEvent: null,
    };
    await this.#emitWakeup(route, {}, snapshot);
    await this.#persist();
  }

  #emitFrame(frame: Omit<CompanionStreamFrame, 'id'>): void {
    const withId: CompanionStreamFrame = { id: this.#nextFrameId, ...frame };
    this.#nextFrameId += 1;
    this.#frames.push(withId);
    while (this.#frames.length > this.#frameLimit) this.#frames.shift();
    const stream = this.#stream;
    if (stream !== undefined) {
      try {
        stream.publish(withId);
      } catch (error: unknown) {
        this.#logError('stream publish failed', error);
      }
    }
    for (const listener of [...this.#streamListeners]) {
      this.#notifyListener(listener, withId);
    }
  }

  #emitStateFrame(summary: CompanionSummary): void {
    this.#emitFrame({
      event: 'layer_state',
      audience: 'plugin',
      emittedAt: this.#clock.nowIso(),
      context: null,
      payload: { layerState: summary },
    });
  }

  #notifyListener(listener: (frame: CompanionStreamFrame) => void, frame: CompanionStreamFrame): void {
    try {
      listener(frame);
    } catch (error: unknown) {
      this.#logError('stream listener failed', error);
    }
  }

  #fallbackItems(
    audience: ContextAudience,
    seed: ContextSeed,
    pending: readonly CompanionDirective[],
    nowMs: number,
  ): ContextItem[] {
    const items: ContextItem[] = [];
    items.push(contextItem('affect', this.#affect.render(), 72, nowMs, this.#affect.snapshot()));
    const includeTaskDetails = audience !== 'chat' && audience !== 'reflex';
    if (includeTaskDetails && seed.directive !== undefined) {
      items.push(
        contextItem(
          'directive',
          `Worker directive (${seed.directive.mode}/${seed.directive.urgency}) #${seed.directive.id}: ${seed.directive.text}`,
          100,
          nowMs,
          { directiveId: seed.directive.directiveId, revision: seed.directive.revision },
        ),
      );
    }
    if (includeTaskDetails && pending.length > 0) {
      const ids = pending.map((item) => `#${item.id}`).join(', ');
      items.push(
        contextItem('pending_directives', `Pending Worker directives (${pending.length}): ${ids}`, 90, nowMs, {
          count: pending.length,
        }),
      );
    }
    if (this.#workerTask !== null) {
      items.push(
        contextItem(
          'task_state',
          `Worker task ${this.#workerTask.taskId} status=${this.#workerTask.status}${
            this.#workerTask.directiveId === null ? '' : ` directive=${this.#workerTask.directiveId}`
          }`,
          85,
          nowMs,
          { taskId: this.#workerTask.taskId, status: this.#workerTask.status },
        ),
      );
    }
    if (seed.report !== undefined) {
      items.push(
        contextItem(
          'worker_report',
          `Worker report (${seed.report.status}): ${seed.report.summary}`,
          95,
          nowMs,
          { reportId: seed.report.id, status: seed.report.status },
        ),
      );
    }
    if (seed.wakeup !== undefined) {
      items.push(
        contextItem(
          'wakeup',
          `Wakeup ${seed.wakeup.kind} (${seed.wakeup.priority}): ${seed.wakeup.summary}`,
          80,
          nowMs,
          { kind: seed.wakeup.kind },
        ),
      );
    }
    if (audience === 'chat') return items.slice(0, 6);
    if (audience === 'reflex') return items.slice(0, 4);
    if (audience === 'worker') return items.slice(0, 12);
    return items.slice(0, 24);
  }

  async #buildContext(audience: ContextAudience, seed: ContextSeed): Promise<ContextPacket> {
    const nowMs = this.#clock.nowMs();
    const pending = this.#mailbox.pending(PENDING_INLINE_LIMIT);
    const queryText =
      seed.query ??
      (seed.directive === undefined ? undefined : seed.directive.text) ??
      (seed.report === undefined ? undefined : seed.report.summary) ??
      seed.wakeup?.summary;
    const query: CompanionContextQuery = {
      audience,
      nowMs,
      ...(queryText === undefined ? {} : { query: queryText }),
      ...(seed.directive === undefined ? {} : { directive: seed.directive }),
      ...(seed.wakeup === undefined ? {} : { wakeup: seed.wakeup }),
      ...(seed.report === undefined ? {} : { report: seed.report }),
      ...(this.#workerTask === null ? {} : { task: this.#workerTask }),
      ...(pending.length === 0 ? {} : { pendingDirectives: pending }),
    };
    const port = this.#context;
    if (port !== undefined) {
      try {
        const packet = await port.build(query);
        if (packet.items.length > 0) {
          const affectItem = this.#affectContextItem(nowMs);
          const hasAffect = packet.items.some((item) => item.kind === 'affect');
          const budgetFull = packet.budget?.maxItems !== undefined && packet.items.length >= packet.budget.maxItems;
          const items = hasAffect || budgetFull ? packet.items : [affectItem, ...packet.items];
          if (packet.audience === audience) return { ...packet, items };
          return createContextPacket({
            audience,
            generatedAt: packet.generatedAt,
            items,
            truncated: packet.truncated,
            ...(packet.scope === undefined ? {} : { scope: packet.scope }),
            ...(packet.budget === undefined ? {} : { budget: packet.budget }),
            ...(packet.metadata === undefined ? {} : { metadata: packet.metadata }),
          });
        }
        const fallbackItems = this.#fallbackItems(audience, seed, pending, nowMs);
        return createContextPacket({
          audience,
          generatedAt: packet.generatedAt,
          items: fallbackItems,
          truncated: false,
          ...(packet.scope === undefined ? {} : { scope: packet.scope }),
          ...(packet.budget === undefined ? {} : { budget: packet.budget }),
          metadata: { ...(packet.metadata ?? {}), fallbackItems: true },
        });
      } catch (error: unknown) {
        this.#logError(`context build failed for ${audience}`, error);
      }
    }
    return createContextPacket({
      audience,
      generatedAt: nowMs,
      items: this.#fallbackItems(audience, seed, pending, nowMs),
      metadata: { fallbackItems: true },
    });
  }

  #updateAffect(event: unknown): void {
    if (!isRecord(event)) return;
    const type = typeof event['type'] === 'string' ? event['type'] : '';
    const data = isRecord(event['data']) ? event['data'] : {};
    let affectEvent: CompanionAffectEvent | null = null;
    if (type === 'under_attack' || type === 'health_low' || type === 'death') {
      let attacker = firstTrimmed(data, ['attacker', 'source', 'lastDamageSource']);
      if (attacker === null && isRecord(data['attacker'])) {
        attacker = firstTrimmed(data['attacker'], ['name', 'username', 'type']);
      }
      if (attacker !== null && this.#config.owner !== null && attacker.toLowerCase() === this.#config.owner.toLowerCase()) affectEvent = 'hurt_by_owner';
      else if (attacker !== null) affectEvent = 'hurt_by_stranger';
      else affectEvent = 'hurt_by_world';
    } else if (type === 'chat' || type === 'player_chat') {
      let text = firstTrimmed(data, ['text', 'message', 'body']);
      let sender = firstTrimmed(data, ['sender', 'username', 'player']);
      if (sender === null && text !== null) {
        const vanilla = /^<([^>\s]+)>\s*(.+)$/.exec(text);
        if (vanilla !== null) {
          sender = vanilla[1] ?? null;
          text = vanilla[2] ?? text;
        }
      }
      if (text !== null && sender !== null && this.#config.owner !== null && sender.toLowerCase() === this.#config.owner.toLowerCase()) {
        const lower = text.toLowerCase();
        if (/(sorry|apolog|my fault|对不起|抱歉|我错了)/.test(lower)) affectEvent = 'owner_apology';
        else if (/(good job|well done|good girl|做得好|辛苦|乖)/.test(lower)) affectEvent = 'owner_praise';
        else if (/[?？]$/.test(text)) affectEvent = 'owner_question';
        else affectEvent = 'owner_message';
      }
    } else if (type === 'owner_feed') affectEvent = 'owner_feed';
    else if (type === 'owner_praise') affectEvent = 'owner_praise';
    if (affectEvent !== null) this.#affect.apply(affectEvent);
    else if (type === 'idle_opportunity') this.#affect.recover();
  }

  #clearWorkerTaskIf(taskId: string): void {
    const current = this.#workerTask;
    if (current?.taskId === taskId) this.#workerTask = null;
  }

  #affectContextItem(nowMs: number): ContextItem {
    return contextItem('affect', this.#affect.render(), 72, nowMs, this.#affect.snapshot());
  }

  async #emitWakeup(
    route: RouteDescriptor,
    extras: { readonly directive?: CompanionDirective; readonly report?: CompanionReport } = {},
    snapshot?: CompanionStatusSnapshot,
    prebuilt?: Readonly<Partial<Record<ContextAudience, ContextPacket>>>,
  ): Promise<{
    readonly wakeup: CompanionWakeup;
    readonly view: CompanionWakeupView;
    readonly contexts: Partial<Record<ContextAudience, ContextPacket>>;
    readonly lifecycle: WorkerLifecycleOutcome;
  }> {
    const statusSnapshot = snapshot ?? (await this.#safeStatusSnapshot());
    const botContext = normalizeBotContext(statusSnapshot, this.#config);
    const id = this.#nextWakeupId;
    this.#nextWakeupId += 1;
    const base: CompanionWakeup = {
      id,
      at: route.at,
      kind: route.kind,
      audience: route.audience,
      priority: route.priority,
      summary: route.summary,
      sourceEvent: route.sourceEvent,
      data: route.data,
      botContext,
      recommendedAction: route.recommendedAction,
      acknowledged: false,
      acknowledgedAt: null,
      contexts: {},
    };
    const targetAudiences = new Set<ContextAudience>([...expandAudience(route.audience), 'plugin']);
    const contexts: Partial<Record<ContextAudience, ContextPacket>> = {};
    for (const audience of targetAudiences) {
      const existing = prebuilt?.[audience];
      const packet =
        existing ??
        (await this.#buildContext(audience, {
          wakeup: base,
          ...(extras.directive === undefined ? {} : { directive: extras.directive }),
          ...(extras.report === undefined ? {} : { report: extras.report }),
        }));
      contexts[audience] = packet;
    }
    const wakeup: CompanionWakeup = { ...base, contexts };
    this.#wakeups.push(wakeup);
    while (this.#wakeups.length > this.#wakeupLimit) this.#wakeups.shift();

    const view = toWakeupView(wakeup);
    const emittedAt = this.#clock.nowIso();
    for (const audience of targetAudiences) {
      this.#emitFrame({
        event: 'wakeup',
        audience,
        emittedAt,
        context: contexts[audience] ?? null,
        payload: {
          wakeup: view,
          ...(extras.directive === undefined ? {} : { directive: extras.directive }),
          ...(extras.report === undefined ? {} : { report: extras.report }),
        },
      });
    }
    let lifecycle: WorkerLifecycleOutcome = 'none';
    if (route.audience === 'worker' || route.audience === 'both') {
      lifecycle = await this.#activateWorker(wakeup, extras, contexts.worker ?? null);
    }
    return { wakeup, view, contexts, lifecycle };
  }

  async #activateWorker(
    wakeup: CompanionWakeup,
    extras: { readonly directive?: CompanionDirective; readonly report?: CompanionReport },
    workerContext: ContextPacket | null,
  ): Promise<WorkerLifecycleOutcome> {
    let directive: CompanionDirective | null = extras.directive ?? null;
    if (directive === null && wakeup.kind === 'owner_directive') {
      const rawRef = wakeup.data['externalDirectiveId'] ?? wakeup.data['directiveId'];
      const ref = parseDirectiveReference(rawRef);
      if (ref !== null) directive = this.#mailbox.findByDirectiveId(ref);
    }
    const view = toWakeupView(wakeup);
    const existing = this.#workerTask;
    if (existing === null) {
      const taskId = this.#ids.uuid();
      this.#workerTask = {
        taskId,
        directiveId: directive?.directiveId ?? null,
        directiveInternalId: directive?.id ?? null,
        directiveRevision: directive?.revision ?? null,
        startedAt: wakeup.at,
        updatedAt: wakeup.at,
        status: 'running',
        wakeupIds: [wakeup.id],
        lastReportId: null,
      };
      const port = this.#worker;
      if (port === undefined) return 'none';
      try {
        await port.startWorker({ taskId, wakeup: view, directive, context: workerContext });
        return 'started';
      } catch (error: unknown) {
        this.#clearWorkerTaskIf(taskId);
        this.#logError('worker start failed', error);
        return 'failed';
      }
    }
    const wakeupIds = [...existing.wakeupIds, wakeup.id].slice(-20);
    this.#workerTask = {
      ...existing,
      updatedAt: wakeup.at,
      status: 'running',
      wakeupIds,
      ...(directive === null
        ? {}
        : {
            directiveId: directive.directiveId,
            directiveInternalId: directive.id,
            directiveRevision: directive.revision,
          }),
    };
    const port = this.#worker;
    if (port === undefined) return 'none';
    try {
      await port.steerWorker({ taskId: existing.taskId, wakeup: view, directive, context: workerContext });
      return 'steered';
    } catch (error: unknown) {
      this.#logError('worker steer failed', error);
      return 'failed';
    }
  }

  async #stopWorkerInternal(input: {
    readonly taskId: string | null;
    readonly reason: WorkerStopReason;
    readonly directiveId: string | null;
    readonly note: string | null;
    readonly reportId: number | null;
  }): Promise<StopOutcome> {
    const activeTaskId = this.#workerTask?.taskId ?? null;
    const targetTaskId = input.taskId ?? activeTaskId;
    if (targetTaskId === null) return { stoppedTaskId: null, lifecycleCalled: false };
    if (activeTaskId !== null && targetTaskId !== activeTaskId) {
      throw new AgentError(CODES.INVALID_ARGS, `taskId "${targetTaskId}" does not match the active Worker task`);
    }
    const directiveId = input.directiveId ?? this.#workerTask?.directiveId ?? null;
    const at = this.#clock.nowIso();
    const port = this.#worker;
    let lifecycleCalled = false;
    if (port !== undefined) {
      lifecycleCalled = true;
      try {
        await port.stopWorker({
          taskId: targetTaskId,
          reason: input.reason,
          directiveId,
          reportId: input.reportId,
          note: input.note,
          at,
        });
      } catch (error: unknown) {
        this.#logError('worker stop failed', error);
      }
    }
    if (this.#workerTask !== null && this.#workerTask.taskId === targetTaskId) {
      this.#workerTask = null;
    }
    return { stoppedTaskId: targetTaskId, lifecycleCalled };
  }
}

/** Creates a companion controller from fully injected ports. */
export function createCompanionController(deps: CompanionControllerDeps): CompanionController {
  return new CompanionController(deps);
}
