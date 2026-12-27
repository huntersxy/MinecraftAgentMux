/**
 * Companion module contracts: Chat + Worker dual-layer types, event routing,
 * non-destructive directives, worker reports, wakes and layer state.
 *
 * All persistence-related fields are plain data so an injected store port can
 * serialize them. Dynamic external input is always accepted as `unknown` and
 * narrowed with guards at the service boundary.
 */
import type { ClockPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import type { ContextAudience, ContextPacket, WorldSignalScope } from '../perception/index.ts';
import type { CompanionAffectState } from './affect.ts';

export type { ContextAudience, ContextPacket, WorldSignalScope };

/** Audience attached to a routed wakeup; `both` fans out to `chat` and `worker`. */
export type CompanionAudience = 'chat' | 'worker' | 'both' | 'reflex' | 'plugin';

export type StreamAudience = ContextAudience | 'all' | 'both';

export const WAKEUP_PRIORITIES = ['low', 'normal', 'urgent'] as const;
export type WakeupPriority = (typeof WAKEUP_PRIORITIES)[number];

export const PRIORITY_RANK: Readonly<Record<WakeupPriority, number>> = Object.freeze({
  low: 1,
  normal: 2,
  urgent: 3,
});

export const CHAT_POLICIES = [
  'owner_or_mention',
  'players',
  'mentions_only',
  'all',
  'off',
] as const;
export type ChatPolicy = (typeof CHAT_POLICIES)[number];

export const DIRECTIVE_MODES = [
  'steer',
  'append',
  'prepend',
  'replace_pending',
  'urgent_hint',
] as const;
export type DirectiveMode = (typeof DIRECTIVE_MODES)[number];

export const DIRECTIVE_URGENCIES = ['normal', 'high', 'immediate'] as const;
export type DirectiveUrgency = (typeof DIRECTIVE_URGENCIES)[number];

export const DIRECTIVE_STATUSES = [
  'pending',
  'accepted',
  'applied',
  'deferred',
  'superseded',
  'rejected',
] as const;
export type DirectiveStatus = (typeof DIRECTIVE_STATUSES)[number];
export type DirectiveAckStatus = Exclude<DirectiveStatus, 'pending'>;

export const UNKNOWN_EVENT_POLICIES = [
  'suppress',
  'chat',
  'worker',
  'both',
  'reflex',
  'plugin',
] as const;
export type UnknownEventPolicy = (typeof UNKNOWN_EVENT_POLICIES)[number];

export const WAKEUP_KINDS = [
  'player_chat',
  'owner_directive',
  'worker_report',
  'goal_completed',
  'goal_blocked',
  'goal_failed',
  'queue_paused',
  'queue_halted',
  'queue_idle',
  'task_completed',
  'task_failed',
  'danger_critical',
  'death',
  'disconnected',
  'player_presence',
  'idle_opportunity',
  'unknown_event',
] as const;
export type WakeupKind = (typeof WAKEUP_KINDS)[number];

export type RouteSuppressionReason =
  | 'disposed'
  | 'invalid_event'
  | 'empty_chat'
  | 'self_chat'
  | 'self_presence'
  | 'duplicate'
  | 'chat_policy_off'
  | 'chat_policy_filtered'
  | 'not_tracked_player'
  | 'not_owner'
  | 'intentional_disconnect'
  | 'idle_owned_task'
  | 'task_cancelled'
  | 'active_goal_owns_queue'
  | 'queue_not_completed'
  | 'health_above_threshold'
  | 'danger_not_critical'
  | 'unknown_event';

export type PlayerRole = 'owner' | 'companion' | 'tracked' | 'player' | 'self';

export type WorkerStopReason =
  | 'owner_request'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'plugin_unload'
  | 'idle_ttl'
  | 'disposed';

export type WorkerLifecycleOutcome = 'started' | 'steered' | 'stopped' | 'none' | 'failed';

export type CompanionLayerStateName = 'unbound' | 'chat_bound' | 'worker_active' | 'disposed';

export type WorkerTaskStatus =
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const COMPANION_ERROR_CODES = Object.freeze({
  DISPOSED: 'COMPANION_DISPOSED',
  NOT_OWNER: 'COMPANION_NOT_OWNER',
  UNKNOWN_ACTION: 'COMPANION_UNKNOWN_ACTION',
} as const);

/* ------------------------------ Event routing ------------------------------ */

/** Raw event hub envelope. `data` is dynamic input and validated per event kind. */
export interface CompanionEvent {
  readonly id?: string | number;
  readonly type: string;
  readonly at?: string;
  readonly data?: unknown;
}

export interface CompanionSourceEvent {
  readonly id?: string | number;
  readonly type: string;
  readonly at?: string;
}

export interface RouteContext {
  readonly activeGoal?: { readonly id?: string; readonly state?: string } | null;
  readonly idleOwnsTask?: (taskId: string) => boolean;
}

export interface RouteDescriptor {
  readonly kind: WakeupKind;
  readonly audience: CompanionAudience;
  readonly priority: WakeupPriority;
  readonly summary: string;
  readonly dedupeKey: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly recommendedAction: string;
  readonly at: string;
  readonly sourceEvent: CompanionSourceEvent | null;
}

export type ClassifyResult =
  | { readonly routed: true; readonly route: RouteDescriptor }
  | { readonly routed: false; readonly reason: RouteSuppressionReason };

export type ParsedChatMessage =
  | { readonly kind: 'empty'; readonly sender: null; readonly text: ''; readonly body: ''; readonly direct: false }
  | {
      readonly kind: 'presence';
      readonly sender: string;
      readonly action: 'joined' | 'left';
      readonly text: string;
      readonly body: string;
      readonly direct: false;
    }
  | {
      readonly kind: 'player_chat';
      readonly sender: string;
      readonly text: string;
      readonly body: string;
      readonly direct: boolean;
      readonly whisper: boolean;
    }
  | { readonly kind: 'system'; readonly sender: null; readonly text: string; readonly body: string; readonly direct: false };

export interface CompanionRelationshipConfig {
  readonly owner: string | null;
  readonly companions: readonly string[];
  readonly trackedPlayers: readonly string[];
}

export interface CompanionRouterConfig extends CompanionRelationshipConfig {
  readonly botUsername: string;
  readonly chatPolicy: ChatPolicy;
  readonly dangerHealthThreshold: number;
  readonly coalesceWindowMs: number;
  readonly cooldownsMs: Readonly<Record<string, number>>;
  readonly unknownEventPolicy: UnknownEventPolicy;
  readonly selfChatWindowMs: number;
  readonly outgoingChatLimit: number;
}

export interface CompanionConfigPatch {
  readonly enabled?: boolean;
  readonly owner?: string | null;
  readonly companions?: readonly string[];
  readonly trackedPlayers?: readonly string[];
  readonly posture?: string;
  readonly autoResumePosture?: boolean;
  readonly chatPolicy?: string;
  readonly dangerHealthThreshold?: number;
  readonly coalesceWindowMs?: number;
  readonly inactivityWakeupMs?: number;
  readonly unknownEventPolicy?: string;
  readonly cooldownsMs?: Readonly<Record<string, number>>;
  readonly botUsername?: string;
}

export interface ResolvedCompanionConfig extends CompanionRelationshipConfig {
  readonly enabled: boolean;
  readonly posture: string;
  readonly autoResumePosture: boolean;
  readonly chatPolicy: ChatPolicy;
  readonly dangerHealthThreshold: number;
  readonly coalesceWindowMs: number;
  readonly inactivityWakeupMs: number;
  readonly unknownEventPolicy: UnknownEventPolicy;
  readonly cooldownsMs: Readonly<Record<string, number>>;
  readonly botUsername: string;
}

/* --------------------------- Directive mailbox ---------------------------- */

export interface DirectiveOrigin {
  readonly kind: 'harness_user' | 'minecraft_owner';
  readonly messageId: string;
}

export interface CompanionDirective {
  readonly id: number;
  readonly directiveId: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly text: string;
  readonly mode: DirectiveMode;
  readonly urgency: DirectiveUrgency;
  readonly source: string;
  readonly status: DirectiveStatus;
  readonly resolution: string | null;
  readonly note: string | null;
  readonly acknowledgedAt: string | null;
  readonly origin: DirectiveOrigin | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DirectiveInput {
  readonly text?: string;
  readonly mode?: string;
  readonly urgency?: string;
  readonly source?: string;
  readonly directiveId?: string;
  readonly origin?: unknown;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DirectiveSubmitResult {
  readonly directive: CompanionDirective;
  readonly created: boolean;
  readonly deduplicated: boolean;
}

export interface DirectiveMailboxOptions {
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly limit?: number;
  readonly maxPending?: number;
  readonly dedupeWindowMs?: number;
  readonly pendingTtlMs?: number;
}

export interface DirectiveMailboxState {
  readonly nextId: number;
  readonly revision: number;
  readonly directives: readonly CompanionDirective[];
}

export interface AcknowledgeDirectiveInput {
  readonly id?: number;
  readonly directiveId?: string;
  readonly upToId?: number;
  readonly all?: boolean;
  readonly status?: DirectiveAckStatus;
  readonly resolution?: string | null;
  readonly note?: string | null;
}

export interface AcknowledgeDirectiveResult {
  readonly ok: boolean;
  readonly updated: number;
  readonly alreadyAcknowledged: boolean;
  readonly pendingCount: number;
  readonly latestRevision: number;
  readonly directive: CompanionDirective | null;
  readonly status?: DirectiveStatus;
  readonly reason?: 'UNKNOWN_DIRECTIVE';
}

export interface DirectiveListOptions {
  readonly sinceId?: number;
  readonly pendingOnly?: boolean;
  readonly limit?: number;
  readonly audience?: StreamAudience;
}

export interface DirectiveListResult {
  readonly sinceId: number;
  readonly latestRevision: number;
  readonly pendingCount: number;
  readonly count: number;
  readonly directives: readonly CompanionDirective[];
  readonly audience: StreamAudience;
}

export interface PendingDirectiveItem {
  readonly id: number;
  readonly directiveId: string;
  readonly revision: number;
  readonly mode: DirectiveMode;
  readonly urgency: DirectiveUrgency;
  readonly source: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface PendingDirectivesSummary {
  readonly count: number;
  readonly latestRevision: number;
  readonly items: readonly PendingDirectiveItem[];
  readonly hint: string;
}

export interface DirectiveDeliveryPayload {
  readonly kind: 'owner_directive';
  readonly directiveId: string;
  readonly id: number;
  readonly revision: number;
  readonly text: string;
  readonly mode: DirectiveMode;
  readonly urgency: DirectiveUrgency;
  readonly source: string;
  readonly pendingDirectives: readonly CompanionDirective[];
}

/** SSE/HTTP transport envelope for a Chat -> Worker mailbox delivery. */
export interface DirectiveDelivery {
  readonly event: 'directive';
  readonly id: string;
  readonly audience: 'worker';
  readonly at: string;
  readonly directive: CompanionDirective;
  readonly pendingCount: number;
  readonly latestRevision: number;
  readonly payload: DirectiveDeliveryPayload;
}

/* ------------------------------ Worker reports ----------------------------- */

export interface NormalizedWorkerReportInput {
  readonly directiveId: string | null;
  readonly directiveInternalId: number | null;
  readonly goalId: string | null;
  readonly taskId: string | null;
  readonly status: string;
  readonly summary: string;
  readonly priority: WakeupPriority | null;
  readonly needsOwnerInput: boolean;
  readonly data: Readonly<Record<string, unknown>> | null;
  readonly lessons: readonly string[];
  readonly tags: readonly string[];
  readonly tools: readonly string[];
}

/**
 * Experience-only learning candidate distilled from a self-reported Worker
 * report. It is NOT a verified execution outcome and must never be recorded
 * as a policy/skill win; TaskLearning records real results separately.
 */
export interface CompanionExperienceCandidate {
  readonly task: string;
  readonly summary: string;
  readonly lessons: readonly string[];
  readonly tags: readonly string[];
  readonly tools: readonly string[];
  readonly outcome: string;
  readonly status: string;
  readonly directiveId: string | null;
  readonly internalDirectiveId: number | null;
  readonly source: 'worker_report';
  readonly selfReported: true;
  readonly realOutcomeVerified: false;
}

export interface CompanionReport {
  readonly id: number;
  readonly at: string;
  readonly priority: WakeupPriority;
  readonly status: string;
  readonly summary: string;
  readonly directiveId: string | null;
  readonly internalDirectiveId: number | null;
  readonly goalId: string | null;
  readonly taskId: string | null;
  readonly needsOwnerInput: boolean;
  readonly stale: boolean;
  readonly selfReported: true;
  readonly experienceId: string | null;
  readonly experienceSkipped: string | null;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface WorkerReportLedgerEntry {
  readonly id: number;
  readonly at: string;
  readonly reportId: number | null;
  readonly outcome: 'accepted' | 'rejected';
  readonly reason: string | null;
  readonly stale: boolean;
  readonly directiveId: string | null;
  readonly internalDirectiveId: number | null;
  readonly taskId: string | null;
  readonly status: string | null;
  readonly summary: string;
}

export interface ReportServiceState {
  readonly nextReportId: number;
  readonly reports: readonly CompanionReport[];
  readonly nextLedgerId: number;
  readonly ledger: readonly WorkerReportLedgerEntry[];
}

export interface ReportProcessContext {
  readonly activeDirectiveId: string | null;
  readonly activeTaskId: string | null;
  readonly resolveDirective: (ref: {
    readonly directiveId: string | null;
    readonly internalId: number | null;
  }) => CompanionDirective | null;
}

/* -------------------------------- Wakeups --------------------------------- */

export interface CompanionBotContext {
  readonly connected: boolean;
  readonly inWorld: boolean;
  readonly username: string | null;
  readonly mode: string | null;
  readonly position: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly health: number | null;
  readonly food: number | null;
  readonly posture: string;
  readonly idleActive: boolean;
  readonly activeGoal: {
    readonly id: string | null;
    readonly goal: string | null;
    readonly state: string | null;
  } | null;
  readonly queueRunning: boolean;
  readonly queuePending: number;
}

export interface CompanionWakeup {
  readonly id: number;
  readonly at: string;
  readonly kind: WakeupKind;
  readonly audience: CompanionAudience;
  readonly priority: WakeupPriority;
  readonly summary: string;
  readonly sourceEvent: CompanionSourceEvent | null;
  readonly data: Readonly<Record<string, unknown>>;
  readonly botContext: CompanionBotContext;
  readonly recommendedAction: string;
  readonly acknowledged: boolean;
  readonly acknowledgedAt: string | null;
  readonly contexts: Readonly<Partial<Record<ContextAudience, ContextPacket>>>;
}

/** Consumer-safe wakeup view: carries only the packet of the consuming audience. */
export interface CompanionWakeupView {
  readonly id: number;
  readonly at: string;
  readonly kind: WakeupKind;
  readonly audience: CompanionAudience;
  readonly priority: WakeupPriority;
  readonly summary: string;
  readonly sourceEvent: CompanionSourceEvent | null;
  readonly data: Readonly<Record<string, unknown>>;
  readonly botContext: CompanionBotContext;
  readonly recommendedAction: string;
  readonly acknowledged: boolean;
  readonly acknowledgedAt: string | null;
  readonly context?: ContextPacket;
}

export interface CompanionListWakeupsOptions {
  readonly sinceId?: number;
  readonly unackedOnly?: boolean;
  readonly minPriority?: WakeupPriority;
  readonly kinds?: readonly string[];
  readonly audience?: StreamAudience;
  readonly limit?: number;
}

export interface CompanionWakeupList {
  readonly sinceId: number;
  readonly lastId: number;
  readonly audience: StreamAudience;
  readonly unacknowledgedCount: number;
  readonly count: number;
  readonly wakeups: readonly CompanionWakeupView[];
}

export interface CompanionWakeupAckInput {
  readonly ids?: readonly number[];
  readonly upToId?: number;
  readonly all?: boolean;
}

export interface CompanionWakeupAckResult {
  readonly ok: true;
  readonly acked: number;
  readonly unacknowledgedCount: number;
  readonly lastId: number;
}

/* --------------------------------- Streams -------------------------------- */

export type CompanionStreamEventName = 'wakeup' | 'directive' | 'layer_state';

export interface CompanionStreamFrame {
  readonly id: number;
  readonly event: CompanionStreamEventName;
  readonly audience: ContextAudience;
  readonly emittedAt: string;
  readonly context: ContextPacket | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface CompanionStreamReplay {
  readonly audience: ContextAudience;
  readonly frames: readonly CompanionStreamFrame[];
  readonly lastEventId: number;
  readonly latestEventId: number;
}

export interface CompanionStreamSession {
  readonly audience: StreamAudience;
  readonly replay: readonly CompanionStreamFrame[];
  readonly unsubscribe: () => void;
}

/* ---------------------------------- Ports --------------------------------- */

export interface CompanionEventSourcePort {
  subscribe(listener: (event: CompanionEvent) => void): () => void;
}

export interface CompanionStreamPort {
  publish(frame: CompanionStreamFrame): void;
  subscribe(audience: StreamAudience, listener: (frame: CompanionStreamFrame) => void): () => void;
}

export interface CompanionContextQuery {
  readonly audience: ContextAudience;
  readonly nowMs: number;
  readonly scope?: WorldSignalScope;
  readonly query?: string;
  readonly directive?: CompanionDirective;
  readonly wakeup?: CompanionWakeup;
  readonly report?: CompanionReport;
  readonly task?: CompanionWorkerTaskContext;
  readonly pendingDirectives?: readonly CompanionDirective[];
}

/** Wraps ContextBroker.build or any audience-aware ContextPacket provider. */
export interface CompanionContextPort {
  build(query: CompanionContextQuery): Promise<ContextPacket> | ContextPacket;
}

export interface CompanionWorkerStartRequest {
  readonly taskId: string;
  readonly wakeup: CompanionWakeupView;
  readonly directive: CompanionDirective | null;
  readonly context: ContextPacket | null;
}

export interface CompanionWorkerSteerRequest {
  readonly taskId: string;
  readonly wakeup: CompanionWakeupView;
  readonly directive: CompanionDirective | null;
  readonly context: ContextPacket | null;
}

export interface CompanionWorkerStopRequest {
  readonly taskId: string | null;
  readonly reason: WorkerStopReason;
  readonly directiveId: string | null;
  readonly reportId: number | null;
  readonly note: string | null;
  readonly at: string;
}

/**
 * Worker lifecycle is owned outside the module (DSH plugin/runtime); the
 * controller calls this port for first-worker-wakeup start, follow-up steer
 * and explicit/terminal cleanup. Directive submission never calls stopWorker.
 */
export interface CompanionWorkerLifecyclePort {
  startWorker(request: CompanionWorkerStartRequest): Promise<void> | void;
  steerWorker(request: CompanionWorkerSteerRequest): Promise<void> | void;
  stopWorker(request: CompanionWorkerStopRequest): Promise<void> | void;
}

/** Narrow learning port: experiences only, never policy wins. */
export interface CompanionLearningPort {
  recordExperience(
    candidate: CompanionExperienceCandidate,
  ): Promise<{ readonly id: string } | null> | { readonly id: string } | null;
  searchExperiences(
    query: string,
    options?: { readonly limit?: number },
  ): Promise<readonly Readonly<Record<string, unknown>>[]> | readonly Readonly<Record<string, unknown>>[];
}

export interface CompanionStatusSnapshot {
  readonly connected?: boolean;
  readonly inWorld?: boolean;
  readonly username?: string | null;
  readonly mode?: string | null;
  readonly position?: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly health?: number | null;
  readonly food?: number | null;
  readonly posture?: string | null;
  readonly idleActive?: boolean;
  readonly activeGoal?: {
    readonly id?: string;
    readonly goal?: string;
    readonly state?: string;
  } | null;
  readonly queueRunning?: boolean;
  readonly queuePending?: number;
}

export interface CompanionStatusPort {
  snapshot(): Promise<CompanionStatusSnapshot> | CompanionStatusSnapshot;
  ownsTask?(taskId: string): Promise<boolean> | boolean;
}

export interface CompanionTimerHandle {
  cancel(): void;
}

export interface CompanionSchedulerPort {
  setInterval(callback: () => void, intervalMs: number): CompanionTimerHandle;
  setTimeout(callback: () => void, delayMs: number): CompanionTimerHandle;
}

export interface CompanionPosturePort {
  isAllowed(posture: string): Promise<boolean> | boolean;
  disableIdle?(): Promise<boolean> | boolean;
  apply?(posture: string, options: { readonly owner: string | null }): Promise<void> | void;
}

export interface CompanionStorePort {
  load(): unknown;
  save(state: CompanionPersistedState): Promise<void> | void;
}

export interface MemoryCompanionStore extends CompanionStorePort {
  get(): unknown;
}

/* -------------------------------- Layer state ------------------------------ */

export interface CompanionChatBinding {
  readonly sessionId: string;
  readonly label: string | null;
  readonly boundAt: string;
  readonly owner: string | null;
}

export interface CompanionWorkerTaskContext {
  readonly taskId: string;
  readonly directiveId: string | null;
  readonly directiveInternalId: number | null;
  readonly directiveRevision: number | null;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly status: WorkerTaskStatus;
  readonly wakeupIds: readonly number[];
  readonly lastReportId: number | null;
}

export interface CompanionSummary {
  readonly state: CompanionLayerStateName;
  readonly chat: CompanionChatBinding | null;
  readonly worker: CompanionWorkerTaskContext | null;
  readonly owner: string | null;
  readonly posture: string;
  readonly enabled: boolean;
  readonly autoResumePosture: boolean;
  readonly chatPolicy: ChatPolicy;
  readonly pendingDirectives: number;
  readonly unacknowledgedWakeups: number;
  readonly reportCount: number;
  readonly latestFrameId?: number;
  readonly lastActivityAt: string;
  readonly updatedAt: string;
  readonly affect: CompanionAffectState;
}

export interface CompanionPersistedState {
  readonly version: 1;
  readonly updatedAt: string;
  readonly config: ResolvedCompanionConfig;
  readonly chat: CompanionChatBinding | null;
  readonly worker: CompanionWorkerTaskContext | null;
  readonly directives: DirectiveMailboxState;
  readonly reports: ReportServiceState;
  readonly wakeups: { readonly nextId: number; readonly entries: readonly CompanionWakeup[] };
  readonly frames: { readonly nextId: number; readonly entries: readonly CompanionStreamFrame[] };
  readonly lastActivityMs: number;
  readonly lastActivityAt: string;
  readonly affect?: CompanionAffectState;
}

/* ---------------------------- Controller results --------------------------- */

export type CompanionRouteResult =
  | { readonly routed: false; readonly reason: RouteSuppressionReason }
  | {
      readonly routed: true;
      readonly wakeup: CompanionWakeupView;
      readonly context: ContextPacket | null;
      readonly contexts: Readonly<Partial<Record<ContextAudience, ContextPacket>>>;
      readonly lifecycle: WorkerLifecycleOutcome;
    };

export interface ChatBindingResult {
  readonly binding: CompanionChatBinding;
  readonly replacedSessionId: string | null;
  readonly summary: CompanionSummary;
}

export interface CompanionUnbindResult {
  readonly unbound: string | null;
  readonly chat: CompanionChatBinding | null;
  readonly stoppedWorkerTaskId: string | null;
  readonly summary: CompanionSummary;
}

export interface SubmitDirectiveResult {
  readonly ok: true;
  readonly directive: CompanionDirective;
  readonly deduplicated: boolean;
  readonly nonDestructive: true;
  readonly activeTaskPreserved: true;
  readonly wakeupId: number | null;
  readonly delivery: DirectiveDelivery | null;
  readonly idleDisabled: boolean;
  readonly pendingCount: number;
  readonly latestRevision: number;
  readonly experiences: readonly Readonly<Record<string, unknown>>[];
  readonly lifecycle: WorkerLifecycleOutcome;
  readonly summary: CompanionSummary;
}

export type CompanionReportResult =
  | {
      readonly ok: false;
      readonly rejected: true;
      readonly reason: 'UNKNOWN_DIRECTIVE';
      readonly ledgerEntry: WorkerReportLedgerEntry;
      readonly summary: string;
    }
  | {
      readonly ok: true;
      readonly report: CompanionReport;
      readonly ledgerEntry: WorkerReportLedgerEntry;
      readonly wakeupId: number;
      readonly wakeup: CompanionWakeupView;
      readonly experience: CompanionExperienceCandidate | null;
      readonly experienceId: string | null;
      readonly experienceSkipped: string | null;
      readonly stale: boolean;
      readonly bindsToCurrentTask: boolean;
      readonly lifecycle: WorkerLifecycleOutcome;
      readonly summary: string;
    };

export interface StopWorkerResult {
  readonly ok: boolean;
  readonly stoppedTaskId: string | null;
  readonly lifecycleCalled: boolean;
  readonly reason: WorkerStopReason;
  readonly at: string;
  readonly summary: string;
}

export type CompanionActionResult =
  | { readonly action: 'bind'; readonly result: ChatBindingResult }
  | { readonly action: 'unbind'; readonly result: CompanionUnbindResult }
  | { readonly action: 'publish_event'; readonly result: CompanionRouteResult }
  | { readonly action: 'submit_directive'; readonly result: SubmitDirectiveResult }
  | { readonly action: 'acknowledge_directive'; readonly result: AcknowledgeDirectiveResult }
  | { readonly action: 'deliver_report'; readonly result: CompanionReportResult }
  | { readonly action: 'stop_worker'; readonly result: StopWorkerResult }
  | { readonly action: 'configure'; readonly summary: CompanionSummary }
  | { readonly action: 'status'; readonly summary: CompanionSummary };

export interface CompanionControllerDeps {
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly logger?: LoggerPort;
  readonly store?: CompanionStorePort;
  readonly events?: CompanionEventSourcePort;
  readonly stream?: CompanionStreamPort;
  readonly context?: CompanionContextPort;
  readonly worker?: CompanionWorkerLifecyclePort;
  readonly learning?: CompanionLearningPort;
  readonly status?: CompanionStatusPort;
  readonly scheduler?: CompanionSchedulerPort;
  readonly posture?: CompanionPosturePort;
  readonly config?: unknown;
}
