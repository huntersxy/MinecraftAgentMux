/**
 * Episode ledger persisted through the async `MemoryRepository`.
 *
 * Only compact terminal facts and explicitly supplied reports belong here.
 * Raw arguments, scripts, chat, arbitrary result payloads and vectors stay out.
 */
import type { ClockPort, IdPort } from '../../ports/platform.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import { cloneValue, isRecord, pickText } from './deps.ts';
import type { MemoryRepository } from './repository.ts';
import { normalizeScope, scopeKey } from './scope.ts';
import type { EpisodeQuery, EpisodeRecord, JsonRecord, MemoryScope } from './types.ts';

export interface EpisodeMemoryOptions {
  ids: IdPort;
  clock: ClockPort;
  limit?: number;
}

export interface EpisodeAppendInput extends JsonRecord {
  id?: string;
  at?: string;
  scope?: Partial<MemoryScope> | null;
}

export interface HistoryAttempt extends JsonRecord {
  at?: string;
  summary?: string;
  outcome?: string;
  lessons?: readonly string[];
  tags?: readonly string[];
  tools?: readonly string[];
  directiveId?: string;
  source?: string;
}

export interface HistoryEntry extends HistoryAttempt {
  id: string;
  scope?: Partial<MemoryScope> | null;
  task?: string;
  updatedAt?: string;
  history?: readonly HistoryAttempt[];
}

export interface EpisodeListFilter {
  scope?: Partial<MemoryScope> | null;
  tool?: string | undefined;
  target?: string | undefined;
  outcome?: string | undefined;
  strategy?: string | undefined;
  experienceId?: string | undefined;
  taskId?: string | undefined;
  limit?: unknown;
}

export interface EpisodeListResult {
  ok: true;
  action: 'episodes';
  scope: Partial<MemoryScope> | null;
  count: number;
  total: number;
  episodes: EpisodeRecord[];
}

export interface EpisodeClearArgs {
  confirm?: unknown;
  allScopes?: unknown;
  [key: string]: unknown;
}

export interface EpisodeClearResult {
  ok: true;
  action: 'clear_episodes';
  scope: MemoryScope;
  removed: number;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export class EpisodeMemory {
  readonly limit: number;
  private readonly repository: MemoryRepository;
  private readonly ids: IdPort;
  private readonly clock: ClockPort;

  constructor(repository: MemoryRepository, options: EpisodeMemoryOptions) {
    this.repository = repository;
    this.ids = options.ids;
    this.clock = options.clock;
    this.limit = clampInt(options.limit, 20, 20000, 2000);
  }

  async append(row: EpisodeAppendInput): Promise<EpisodeRecord | null> {
    const existingId = row.id;
    if (existingId && await this.repository.hasEpisode(existingId)) return null;
    const at = row.at ?? this.clock.nowIso();
    const id = existingId === undefined || existingId === ''
      ? `ep-${this.ids.uuid()}` : existingId;
    const scope = normalizeScope(row.scope);
    const episode = { ...row, at, id, scope } as EpisodeRecord;
    await this.repository.insertEpisodes([episode]);
    await this.repository.trimEpisodes(this.limit);
    return episode;
  }

  /**
   * Deterministic keys make an interrupted legacy JSON -> PostgreSQL import
   * safe to retry.
   */
  async importHistory(entries: readonly HistoryEntry[]): Promise<void> {
    const seen = new Set<string>();
    const added: EpisodeRecord[] = [];
    for (const entry of entries) {
      const history = entry.history ?? [entry];
      for (let index = 0; index < history.length; index++) {
        const attempt = history[index];
        if (!attempt) continue;
        const id = `legacy-${entry.id}-${String(index)}`;
        if (seen.has(id) || await this.repository.hasEpisode(id)) continue;
        seen.add(id);
        const at = pickText(attempt.at, entry.updatedAt, this.clock.nowIso());
        const record: JsonRecord = {
          id,
          at,
          scope: normalizeScope(entry.scope),
          experienceId: entry.id,
          kind: 'report',
        };
        if (entry.task !== undefined) record['task'] = entry.task;
        const fields = ['summary', 'outcome', 'lessons', 'tags', 'tools', 'directiveId', 'source'] as const;
        for (const field of fields) {
          const value = attempt[field];
          if (value !== undefined) record[field] = value;
        }
        added.push(record as EpisodeRecord);
      }
    }
    if (!added.length) return;
    added.sort((a, b) => a.at.localeCompare(b.at));
    await this.repository.insertEpisodes(added);
    await this.repository.trimEpisodes(this.limit);
  }

  async history(experienceId: string): Promise<EpisodeRecord[]> {
    const rows = await this.repository.listEpisodes({ experienceId });
    return cloneValue(rows.slice(-20));
  }

  async list(filter: EpisodeListFilter = {}): Promise<EpisodeListResult> {
    const query: EpisodeQuery = {};
    if (filter.scope) query.scopeKey = scopeKey(filter.scope);
    if (filter.tool) query.tool = filter.tool;
    if (filter.target) query.target = filter.target;
    if (filter.outcome) query.outcome = filter.outcome;
    if (filter.strategy) query.strategy = filter.strategy;
    if (filter.experienceId) query.experienceId = filter.experienceId;
    if (filter.taskId) query.taskId = filter.taskId;
    const rows = await this.repository.listEpisodes(query);
    const sorted = [...rows].sort((a, b) => a.at.localeCompare(b.at));
    const take = clampInt(filter.limit, 1, 200, 20);
    const episodes = sorted.slice(-take).reverse();
    return {
      ok: true,
      action: 'episodes',
      scope: filter.scope ?? null,
      count: episodes.length,
      total: rows.length,
      episodes: cloneValue(episodes),
    };
  }

  async clear(
    args: EpisodeClearArgs,
    scope: Partial<MemoryScope> | null | undefined,
  ): Promise<EpisodeClearResult> {
    if (!scope?.serverKey || !scope.dimension || args.confirm !== true || args.allScopes) {
      throw new AgentError(CODES.INVALID_ARGS, 'clear_episodes requires confirm=true and a single current scope');
    }
    const normalized = normalizeScope(scope);
    const removed = await this.repository.clearEpisodes(scopeKey(normalized));
    return { ok: true, action: 'clear_episodes', scope: normalized, removed };
  }
}

export function isHistoryEntry(value: unknown): value is HistoryEntry {
  return isRecord(value) && typeof value['id'] === 'string';
}
