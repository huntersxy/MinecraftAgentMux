/**
 * Public contracts for the Chat+Worker layer control and context HTTP/SSE API.
 *
 * The HTTP layer is a transport-only adapter: every stateful capability is
 * injected (`companion`, optional `context`/`presets`/`identity`/`logger`).
 * It holds no global state, never imports `McAgent`/legacy servers, never
 * mutates the game world and never decides Worker lifecycle on its own.
 * Only the explicit `POST /api/layers/worker/stop` route calls `stopWorker`.
 */
import type { ClockPort, LoggerPort } from '../../ports/platform.ts';
import type { SessionIdentity } from '../../ports/session.ts';
import type { PresetEntry, PresetManifest, PresetRegistry } from '../../modules/automation/index.ts';
import type {
  AcknowledgeDirectiveResult,
  ChatBindingResult,
  ChatPolicy,
  CompanionDirective,
  CompanionExperienceCandidate,
  CompanionLayerStateName,
  CompanionReport,
  CompanionReportResult,
  CompanionStreamFrame,
  CompanionStreamReplay,
  CompanionStreamSession,
  CompanionSummary,
  ContextAudience,
  ContextPacket,
  DirectiveListResult,
  DirectiveMode,
  DirectiveStatus,
  DirectiveUrgency,
  PendingDirectivesSummary,
  ReportListResult,
  StopWorkerResult,
  StreamAudience,
  SubmitDirectiveResult,
  WakeupPriority,
  WorkerLifecycleOutcome,
  WorkerReportLedgerEntry,
  WorkerTaskStatus,
} from '../../modules/companion/index.ts';
import type { ContextBroker, ContextBuildOptions, WorldSignalScope } from '../../modules/perception/index.ts';

/**
 * Minimal structural companion surface required by the HTTP layer.
 * A real `CompanionController` satisfies it; tests and alternate hosts may
 * implement only the methods they support (optional capabilities degrade to
 * structured 501/503 responses or `null` status fields).
 */
export interface LayerCompanion {
  readonly disposed?: boolean;
  summary(): CompanionSummary;
  getState?(): CompanionSummary;
  pendingDirectivesSummary?(limit?: number): PendingDirectivesSummary | null;
  listDirectives?(options?: unknown): DirectiveListResult;
  listReports?(options?: unknown): ReportListResult;
  submitDirective(input: unknown): Promise<SubmitDirectiveResult>;
  acknowledgeDirective(input: unknown): Promise<AcknowledgeDirectiveResult>;
  deliverReport(raw: unknown): Promise<CompanionReportResult>;
  stopWorker(input?: unknown): Promise<StopWorkerResult>;
  /** Optional Chat layer binding (`POST /api/layers/chat/bind`). */
  attachChat?(input: unknown): Promise<ChatBindingResult>;
  /** Optional server-side config/posture update (`POST /api/layers/posture`). */
  configure?(patch: unknown): Promise<CompanionSummary>;
  openStream?(
    audience: StreamAudience,
    listener: (frame: CompanionStreamFrame) => void,
    options?: { readonly lastEventId?: number },
  ): CompanionStreamSession;
  audienceStream?(
    audience: ContextAudience,
    options?: { readonly lastEventId?: number; readonly limit?: number },
  ): CompanionStreamReplay;
}

/** Query passed to an injected context pack callback. */
export interface LayerContextPackQuery {
  readonly audience: ContextAudience;
  readonly query?: string;
  readonly scope?: WorldSignalScope;
}

/** Builds one audience-trimmed `ContextPacket` (alternative to a `ContextBroker`). */
export type LayerContextPackBuilder = (
  query: LayerContextPackQuery,
) => ContextPacket | Promise<ContextPacket>;

/** A `ContextBroker`-like source (its concrete class or a test double). */
export interface LayerContextBrokerLike {
  build(options: ContextBuildOptions): ContextPacket | Promise<ContextPacket>;
}

export type LayerContextSource = LayerContextBrokerLike | LayerContextPackBuilder;

/** Resolves the active session identity (sync or async) for preset/context scope. */
export type LayerIdentityProvider = () =>
  | SessionIdentity
  | null
  | undefined
  | Promise<SessionIdentity | null | undefined>;

/** Injectable options for the SSE stream route. */
export interface LayerStreamOptions {
  /** Initial SSE comment sent on connect; `false` disables it. Default: `connected`. */
  readonly initialComment?: string | false;
  /** Interval in ms for `: heartbeat` comments; omitted or <= 0 disables it. */
  readonly heartbeatMs?: number;
}

export interface LayerLiveSnapshotQuery {
  readonly audience: ContextAudience;
}

/** Injected services bundle for {@link LayerApiServices}. */
export interface LayerApiServices {
  readonly companion: LayerCompanion;
  /** Context source for `GET /api/context/pack`; absent => 503 `CONTEXT_UNAVAILABLE`. */
  readonly context?: LayerContextSource | ContextBroker;
  /** Optional preset registry backing `/api/presets*`; absent => 503 `PRESETS_UNAVAILABLE`. */
  readonly presets?: PresetRegistry;
  /** Optional clock kept for composition symmetry (no wall-clock reads in this layer). */
  readonly clock?: ClockPort;
  readonly logger?: LoggerPort;
  /** Session identity provider used for preset scope and implicit context scope. */
  readonly identity?: LayerIdentityProvider;
  /** Alias for {@link identity}; `resolveIdentity` takes precedence when both are set. */
  readonly resolveIdentity?: LayerIdentityProvider;
  readonly stream?: LayerStreamOptions;
  /** In-memory live game snapshot for per-request ephemeral prompt context (`GET /api/layers/live`). */
  readonly liveSnapshot?: (query: LayerLiveSnapshotQuery) => unknown;
}

/* -------------------------------------------------------------------------- */
/* Response envelopes                                                         */
/* -------------------------------------------------------------------------- */

export interface LayerApiErrorDetail {
  readonly code: string;
  readonly message: string;
}

export interface LayerApiErrorResponse {
  readonly ok: false;
  readonly error: LayerApiErrorDetail;
}

export interface LayerStatusChat {
  readonly sessionId: string;
  readonly label: string | null;
  readonly boundAt: string;
  readonly owner: string | null;
}

export interface LayerStatusWorker {
  readonly taskId: string;
  readonly status: WorkerTaskStatus;
  readonly directiveId: string | null;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly lastReportId: number | null;
}

/** Pending directive metadata only: instruction text stays out of status. */
export interface LayerStatusPendingItem {
  readonly id: number;
  readonly directiveId: string;
  readonly revision: number;
  readonly mode: DirectiveMode;
  readonly urgency: DirectiveUrgency;
  readonly source: string;
  readonly createdAt: string;
}

export interface LayerStatusPendingSummary {
  readonly count: number;
  readonly latestRevision: number;
  readonly items: readonly LayerStatusPendingItem[];
}

/** Latest report projection: no raw `data` payload is exposed here. */
export interface LayerStatusLatestReport {
  readonly id: number;
  readonly at: string;
  readonly status: string;
  readonly summary: string;
  readonly directiveId: string | null;
  readonly goalId: string | null;
  readonly taskId: string | null;
  readonly priority: WakeupPriority;
  readonly stale: boolean;
  readonly selfReported: true;
  readonly needsOwnerInput: boolean;
  readonly experienceId: string | null;
  readonly experienceSkipped: string | null;
}

export interface LayerStatusResponse {
  readonly ok: true;
  readonly state: CompanionLayerStateName;
  readonly chat: LayerStatusChat | null;
  readonly worker: LayerStatusWorker | null;
  readonly owner: string | null;
  readonly posture: string;
  readonly enabled: boolean;
  readonly autoResumePosture: boolean;
  readonly chatPolicy: ChatPolicy;
  readonly pendingDirectives: number;
  readonly unacknowledgedWakeups: number;
  readonly reportCount: number;
  readonly latestEventId?: number;
  readonly lastActivityAt: string;
  readonly updatedAt: string;
  readonly pendingDirectivesSummary: LayerStatusPendingSummary | null;
  readonly latestReport: LayerStatusLatestReport | null;
}

export interface LayerContextPackResponse {
  readonly ok: true;
  readonly audience: ContextAudience;
  readonly scopeKey?: string;
  readonly packet: ContextPacket;
}

/** Successful directive submission: 201 when created, 200 when deduplicated. */
export interface LayerDirectiveSubmitResponse extends SubmitDirectiveResult {
  readonly created: boolean;
}

export interface LayerDirectiveListResponse extends DirectiveListResult {
  readonly ok: true;
}

export interface LayerDirectiveAckResponse {
  readonly ok: true;
  readonly updated: number;
  readonly alreadyAcknowledged: boolean;
  readonly pendingCount: number;
  readonly latestRevision: number;
  readonly directive: CompanionDirective | null;
  readonly status?: DirectiveStatus;
}

/** Accepted Worker report; the chat wakeup view/context stays on the chat stream. */
export interface LayerReportAcceptedResponse {
  readonly ok: true;
  readonly report: CompanionReport;
  readonly ledgerEntry: WorkerReportLedgerEntry;
  readonly wakeupId: number;
  readonly stale: boolean;
  readonly bindsToCurrentTask: boolean;
  readonly lifecycle: WorkerLifecycleOutcome;
  readonly experience: CompanionExperienceCandidate | null;
  readonly experienceId: string | null;
  readonly experienceSkipped: string | null;
  readonly summary: string;
}

export interface LayerReportRejectedResponse {
  readonly ok: false;
  readonly error: LayerApiErrorDetail;
  readonly rejected: true;
  readonly ledgerEntry: WorkerReportLedgerEntry;
}

export interface LayerWorkerStopResponse extends StopWorkerResult {
  readonly ok: true;
}

export interface LayerPresetListResponse {
  readonly ok: true;
  readonly scopeKey: string;
  readonly category?: string;
  readonly presets: readonly PresetEntry[];
}

export interface LayerPresetDetailResponse {
  readonly ok: true;
  readonly scopeKey: string;
  readonly category: string;
  readonly preset: PresetEntry;
}

export interface LayerPresetSaveResponse {
  readonly ok: true;
  readonly scopeKey: string;
  readonly created: boolean;
  readonly previousVersion: number | null;
  readonly preset: PresetManifest;
}
