/**
 * Worker report validation, attribution and experience isolation.
 *
 * Reports are self-reported Worker summaries routed to Chat. Attribution is
 * strict: an unknown or mismatched directive id never falls back to "the most
 * recent directive", and a late report for an old directive never completes or
 * stops the current Worker task. Terminal reports only produce an experience
 * candidate for the injected learning port; they never write policy/skill wins
 * or verified execution outcomes (TaskLearning owns real results).
 */
import { AgentError, CODES } from '../../shared/errors.ts';
import type { ClockPort } from '../../ports/platform.ts';
import {
  isRecord,
  isWakeupPriority,
  stringList,
  trimmedOrNull,
} from './router.ts';
import type {
  CompanionDirective,
  CompanionExperienceCandidate,
  CompanionReport,
  NormalizedWorkerReportInput,
  ReportProcessContext,
  ReportServiceState,
  RouteDescriptor,
  WakeupPriority,
  WorkerReportLedgerEntry,
} from './types.ts';

export type ReportProcessResult =
  | {
      readonly ok: false;
      readonly rejected: true;
      readonly reason: 'UNKNOWN_DIRECTIVE';
      readonly ledgerEntry: WorkerReportLedgerEntry;
    }
  | {
      readonly ok: true;
      readonly report: CompanionReport;
      readonly ledgerEntry: WorkerReportLedgerEntry;
      readonly experience: CompanionExperienceCandidate | null;
      readonly experienceSkipped: string | null;
      readonly bindsToCurrentTask: boolean;
      readonly stale: boolean;
      readonly directive: CompanionDirective | null;
      readonly route: RouteDescriptor;
      readonly lifecycleStop: 'completed' | 'failed' | 'cancelled' | null;
    };

type MutableReport = { -readonly [K in keyof CompanionReport]: CompanionReport[K] };

export interface ReportListResult {
  readonly sinceId: number;
  readonly lastId: number;
  readonly count: number;
  readonly reports: readonly CompanionReport[];
}

export interface ReportLedgerListResult {
  readonly sinceId: number;
  readonly lastId: number;
  readonly count: number;
  readonly entries: readonly WorkerReportLedgerEntry[];
}

export interface ReportServiceOptions {
  readonly clock: ClockPort;
  readonly limit?: number;
  readonly ledgerLimit?: number;
}

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'blocked', 'partial']);
const LIFECYCLE_END_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'stopped']);

function normalizeReportStatus(value: unknown): string {
  const raw = trimmedOrNull(value);
  if (raw === null) return 'update';
  const lowered = raw.toLowerCase().slice(0, 64);
  if (lowered === '' || lowered === 'complete') return lowered === 'complete' ? 'completed' : 'update';
  return lowered;
}

function readDirectiveRef(value: unknown): { readonly directiveId: string | null; readonly internalId: number | null } {
  if (value === undefined || value === null) return { directiveId: null, internalId: null };
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { directiveId: String(value), internalId: value };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return { directiveId: null, internalId: null };
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      return { directiveId: trimmed, internalId: Number.isFinite(numeric) ? numeric : null };
    }
    return { directiveId: trimmed, internalId: null };
  }
  throw new AgentError(CODES.INVALID_ARGS, 'Worker report "directiveId" must be a string, number, or null');
}

/** Validates external report input. Missing/blank summary or malformed fields throw INVALID_ARGS. */
export function normalizeWorkerReport(raw: unknown): NormalizedWorkerReportInput {
  if (!isRecord(raw)) {
    throw new AgentError(CODES.INVALID_ARGS, 'Worker report must be an object');
  }
  const summary = trimmedOrNull(raw['summary']);
  if (summary === null) {
    throw new AgentError(CODES.INVALID_ARGS, 'Worker report requires non-empty "summary"');
  }
  const status = normalizeReportStatus(raw['status']);
  const ref = readDirectiveRef(raw['directiveId']);
  const goalId = trimmedOrNull(raw['goalId']);
  const taskId = trimmedOrNull(raw['taskId']);
  const rawPriority = trimmedOrNull(raw['priority']);
  let priority: WakeupPriority | null = null;
  if (rawPriority !== null) {
    const lowered = rawPriority.toLowerCase();
    priority = isWakeupPriority(lowered) ? lowered : null;
  }
  const needsOwnerInput = raw['needsOwnerInput'] === true;
  const data = isRecord(raw['data']) ? { ...raw['data'] } : null;
  const experience = isRecord(data?.['experience'])
    ? data['experience']
    : isRecord(raw['experience'])
      ? raw['experience']
      : {};
  const topRecord = raw;
  const lessons = stringList(experience['lessons'] ?? experience['lesson'] ?? topRecord['lessons']);
  const tags = stringList(experience['tags'] ?? topRecord['tags']);
  const tools = stringList(
    experience['tools'] ?? topRecord['tools'] ?? (data === null ? undefined : data['tools']),
  );
  return {
    directiveId: ref.directiveId,
    directiveInternalId: ref.internalId,
    goalId,
    taskId,
    status,
    summary,
    priority,
    needsOwnerInput,
    data,
    lessons,
    tags,
    tools,
  };
}

function extractExperience(
  input: NormalizedWorkerReportInput,
  directive: CompanionDirective | null,
): { readonly candidate: CompanionExperienceCandidate | null; readonly skipped: string | null } {
  if (!TERMINAL_STATUSES.has(input.status)) {
    return { candidate: null, skipped: null };
  }
  const experience = isRecord(input.data?.['experience']) ? input.data['experience'] : {};
  const explicitTask = trimmedOrNull(experience['task']);
  const task = explicitTask ?? directive?.text ?? '';
  if (task === '') {
    return { candidate: null, skipped: 'MISSING_TASK_REFERENCE' };
  }
  const expSummary = trimmedOrNull(experience['summary']);
  return {
    candidate: {
      task,
      summary: expSummary ?? input.summary,
      lessons: input.lessons,
      tags: input.tags,
      tools: input.tools,
      outcome: input.status,
      status: input.status,
      directiveId: directive?.directiveId ?? null,
      internalDirectiveId: directive?.id ?? null,
      source: 'worker_report',
      selfReported: true,
      realOutcomeVerified: false,
    },
    skipped: null,
  };
}

export function reportToRecord(report: CompanionReport): Readonly<Record<string, unknown>> {
  return {
    id: report.id,
    at: report.at,
    priority: report.priority,
    status: report.status,
    summary: report.summary,
    directiveId: report.directiveId,
    internalDirectiveId: report.internalDirectiveId,
    goalId: report.goalId,
    taskId: report.taskId,
    needsOwnerInput: report.needsOwnerInput,
    stale: report.stale,
    selfReported: report.selfReported,
    experienceId: report.experienceId,
    experienceSkipped: report.experienceSkipped,
    ...(report.data === undefined ? {} : { data: report.data }),
  };
}

export function isCompanionReport(value: unknown): value is CompanionReport {
  if (!isRecord(value)) return false;
  const id = value['id'];
  const at = value['at'];
  const status = value['status'];
  const summary = value['summary'];
  const needsOwnerInput = value['needsOwnerInput'];
  const stale = value['stale'];
  if (typeof id !== 'number' || !Number.isFinite(id)) return false;
  if (typeof at !== 'string' || typeof status !== 'string' || typeof summary !== 'string') return false;
  if (!isWakeupPriority(value['priority'])) return false;
  if (value['selfReported'] !== true) return false;
  if (typeof needsOwnerInput !== 'boolean' || typeof stale !== 'boolean') return false;
  for (const key of ['directiveId', 'goalId', 'taskId', 'experienceId', 'experienceSkipped']) {
    const field = value[key];
    if (field !== null && typeof field !== 'string') return false;
  }
  const internalId = value['internalDirectiveId'];
  if (internalId !== null && typeof internalId !== 'number') return false;
  const data = value['data'];
  if (data !== undefined && !isRecord(data)) return false;
  return true;
}

export function isWorkerReportLedgerEntry(value: unknown): value is WorkerReportLedgerEntry {
  if (!isRecord(value)) return false;
  const id = value['id'];
  const at = value['at'];
  const summary = value['summary'];
  const outcome = value['outcome'];
  if (typeof id !== 'number' || !Number.isFinite(id)) return false;
  if (typeof at !== 'string' || typeof summary !== 'string') return false;
  if (outcome !== 'accepted' && outcome !== 'rejected') return false;
  if (typeof value['stale'] !== 'boolean') return false;
  const reportId = value['reportId'];
  if (reportId !== null && typeof reportId !== 'number') return false;
  for (const key of ['reason', 'directiveId', 'taskId', 'status']) {
    const field = value[key];
    if (field !== null && typeof field !== 'string') return false;
  }
  const internalId = value['internalDirectiveId'];
  if (internalId !== null && typeof internalId !== 'number') return false;
  return true;
}

export function emptyReportServiceState(): ReportServiceState {
  return { nextReportId: 1, reports: [], nextLedgerId: 1, ledger: [] };
}

export function parseReportServiceState(rawReports: unknown, rawLedger: unknown): ReportServiceState {
  const reports: CompanionReport[] = [];
  const ledger: WorkerReportLedgerEntry[] = [];
  if (isRecord(rawReports) && Array.isArray(rawReports['reports'])) {
    for (const item of rawReports['reports']) {
      if (isCompanionReport(item)) reports.push({ ...item });
    }
  }
  if (isRecord(rawLedger) && Array.isArray(rawLedger['ledger'])) {
    for (const item of rawLedger['ledger']) {
      if (isWorkerReportLedgerEntry(item)) ledger.push({ ...item });
    }
  }
  reports.sort((a, b) => a.id - b.id);
  ledger.sort((a, b) => a.id - b.id);
  const maxReportId = reports.reduce((max, item) => Math.max(max, item.id), 0);
  const maxLedgerId = ledger.reduce((max, item) => Math.max(max, item.id), 0);
  const rawNextReport =
    isRecord(rawReports) && typeof rawReports['nextReportId'] === 'number' && Number.isFinite(rawReports['nextReportId'])
      ? rawReports['nextReportId']
      : 1;
  const rawNextLedger =
    isRecord(rawLedger) && typeof rawLedger['nextLedgerId'] === 'number' && Number.isFinite(rawLedger['nextLedgerId'])
      ? rawLedger['nextLedgerId']
      : 1;
  return {
    nextReportId: Math.max(Math.trunc(rawNextReport), maxReportId + 1),
    reports,
    nextLedgerId: Math.max(Math.trunc(rawNextLedger), maxLedgerId + 1),
    ledger,
  };
}

/** Owns the report/audit ledger; the controller drives memory writes and routing. */
export class CompanionReportService {
  readonly #clock: ClockPort;
  readonly #limit: number;
  readonly #ledgerLimit: number;
  #nextReportId = 1;
  #nextLedgerId = 1;
  readonly #reports: MutableReport[] = [];
  readonly #ledger: WorkerReportLedgerEntry[] = [];

  constructor(options: ReportServiceOptions) {
    this.#clock = options.clock;
    this.#limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 100)));
    this.#ledgerLimit = Math.min(1000, Math.max(1, Math.trunc(options.ledgerLimit ?? 200)));
  }

  restore(state: ReportServiceState): void {
    this.#reports.length = 0;
    for (const report of state.reports.filter(isCompanionReport)) {
      this.#reports.push({ ...report });
    }
    this.#reports.sort((a, b) => a.id - b.id);
    this.#ledger.length = 0;
    for (const entry of state.ledger.filter(isWorkerReportLedgerEntry)) {
      this.#ledger.push({ ...entry });
    }
    this.#ledger.sort((a, b) => a.id - b.id);
    const maxReportId = this.#reports.reduce((max, item) => Math.max(max, item.id), 0);
    const maxLedgerId = this.#ledger.reduce((max, item) => Math.max(max, item.id), 0);
    this.#nextReportId = Math.max(1, Math.trunc(state.nextReportId), maxReportId + 1);
    this.#nextLedgerId = Math.max(1, Math.trunc(state.nextLedgerId), maxLedgerId + 1);
  }

  exportState(): ReportServiceState {
    return {
      nextReportId: this.#nextReportId,
      reports: this.#reports.map((item) => ({ ...item })),
      nextLedgerId: this.#nextLedgerId,
      ledger: this.#ledger.map((item) => ({ ...item })),
    };
  }

  get reportCount(): number {
    return this.#reports.length;
  }

  get ledgerCount(): number {
    return this.#ledger.length;
  }

  process(input: NormalizedWorkerReportInput, context: ReportProcessContext): ReportProcessResult {
    const at = this.#clock.nowIso();
    const hasReference = input.directiveId !== null || input.directiveInternalId !== null;
    const directive = context.resolveDirective({
      directiveId: input.directiveId,
      internalId: input.directiveInternalId,
    });
    if (hasReference && directive === null) {
      const rejectedEntry = this.#pushLedger({
        id: this.#nextLedgerId,
        at,
        reportId: null,
        outcome: 'rejected',
        reason: 'UNKNOWN_DIRECTIVE',
        stale: false,
        directiveId: input.directiveId,
        internalDirectiveId: input.directiveInternalId,
        taskId: input.taskId,
        status: input.status,
        summary: input.summary,
      });
      return { ok: false, rejected: true, reason: 'UNKNOWN_DIRECTIVE', ledgerEntry: rejectedEntry };
    }

    const activeDirectiveId = context.activeDirectiveId;
    const activeTaskId = context.activeTaskId;
    let bindsToCurrentTask = false;
    if (directive !== null) {
      bindsToCurrentTask =
        activeDirectiveId !== null &&
        activeTaskId !== null &&
        directive.directiveId === activeDirectiveId &&
        (input.taskId === null || input.taskId === activeTaskId);
    } else if (input.taskId !== null && activeTaskId !== null && input.taskId === activeTaskId) {
      bindsToCurrentTask = true;
    }
    let stale = false;
    if (directive !== null && !bindsToCurrentTask) {
      if (activeTaskId !== null || directive.status === 'superseded' || directive.status === 'rejected') {
        stale = true;
      }
    }

    const priority: WakeupPriority = input.needsOwnerInput ? 'urgent' : (input.priority ?? 'normal');
    const reportId = this.#nextReportId;
    this.#nextReportId += 1;
    const extracted = extractExperience(input, directive);
    const report: MutableReport = {
      id: reportId,
      at,
      priority,
      status: input.status,
      summary: input.summary,
      directiveId: directive?.directiveId ?? null,
      internalDirectiveId: directive?.id ?? null,
      goalId: input.goalId,
      taskId: input.taskId,
      needsOwnerInput: input.needsOwnerInput,
      stale,
      selfReported: true,
      experienceId: null,
      experienceSkipped: extracted.skipped,
      ...(input.data === null ? {} : { data: { ...input.data } }),
    };
    this.#reports.push(report);
    while (this.#reports.length > this.#limit) this.#reports.shift();

    const ledgerEntry = this.#pushLedger({
      id: this.#nextLedgerId,
      at,
      reportId: report.id,
      outcome: 'accepted',
      reason: stale ? 'STALE_DIRECTIVE' : null,
      stale,
      directiveId: report.directiveId,
      internalDirectiveId: report.internalDirectiveId,
      taskId: report.taskId,
      status: report.status,
      summary: report.summary,
    });

    const lifecycleStop: 'completed' | 'failed' | 'cancelled' | null =
      bindsToCurrentTask && LIFECYCLE_END_STATUSES.has(input.status)
        ? input.status === 'completed'
          ? 'completed'
          : input.status === 'failed'
            ? 'failed'
            : 'cancelled'
        : null;

    return {
      ok: true,
      report: { ...report },
      ledgerEntry,
      experience: extracted.candidate,
      experienceSkipped: extracted.skipped,
      bindsToCurrentTask,
      stale,
      directive,
      route: {
        kind: 'worker_report',
        audience: 'chat',
        priority,
        summary: `Worker report (${report.status}): ${report.summary}`,
        dedupeKey: `worker_report:${report.id}`,
        data: reportToRecord(report),
        recommendedAction: input.needsOwnerInput
          ? 'Worker needs an owner decision. Ask the owner concisely through the Chat voice channel, then submit the owner\'s answer as a non-destructive directive to the Worker mailbox. Only Chat speaks to players.'
          : 'Chat may optionally share this brief update with the owner and yield the turn. Worker never speaks to players directly.',
        at,
        sourceEvent: { id: report.id, type: 'worker_report', at },
      },
      lifecycleStop,
    };
  }

  attachExperience(reportId: number, experienceId: string | null, skipped: string | null): CompanionReport | null {
    const report = this.#reports.find((item) => item.id === reportId);
    if (report === undefined) return null;
    report.experienceId = experienceId;
    if (skipped !== null) report.experienceSkipped = skipped;
    return { ...report };
  }

  listReports(options: { readonly sinceId?: number; readonly limit?: number } = {}): ReportListResult {
    const sinceId =
      typeof options.sinceId === 'number' && Number.isFinite(options.sinceId) ? options.sinceId : 0;
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 20)));
    const matched = this.#reports.filter((item) => item.id > sinceId);
    const slice = matched.slice(-limit);
    const last = this.#reports.at(-1);
    return {
      sinceId,
      lastId: last === undefined ? sinceId : last.id,
      count: slice.length,
      reports: slice.map((item) => ({ ...item })),
    };
  }

  listLedger(options: { readonly sinceId?: number; readonly limit?: number } = {}): ReportLedgerListResult {
    const sinceId =
      typeof options.sinceId === 'number' && Number.isFinite(options.sinceId) ? options.sinceId : 0;
    const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 20)));
    const matched = this.#ledger.filter((item) => item.id > sinceId);
    const slice = matched.slice(-limit);
    const last = this.#ledger.at(-1);
    return {
      sinceId,
      lastId: last === undefined ? sinceId : last.id,
      count: slice.length,
      entries: slice.map((item) => ({ ...item })),
    };
  }

  #pushLedger(entry: WorkerReportLedgerEntry): WorkerReportLedgerEntry {
    this.#nextLedgerId = Math.max(this.#nextLedgerId, entry.id + 1);
    this.#ledger.push(entry);
    while (this.#ledger.length > this.#ledgerLimit) this.#ledger.shift();
    return entry;
  }
}
