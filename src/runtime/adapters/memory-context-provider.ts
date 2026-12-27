/**
 * Runtime adapter: memory module RAG results -> perception `ContextProvider`.
 *
 * The provider queries `MemoryHub` (or a structurally compatible fake) with the
 * caller's audience, focus query, scope and optional position, then projects
 * the hits into `ContextItem[]` with provenance/freshness fields and an
 * audience-sized budget:
 *
 *   - `chat`   -> a few compact summaries (no raw memory payload)
 *   - `worker` -> richer list with structured memory payload for acting
 *   - `plugin` -> broadest list for UI / diagnostics
 *   - `reflex` -> excluded by default (reflex consumes threat signals)
 *
 * Memory absence or provider/source errors are isolated and yield an empty
 * list (logged), so `ContextBroker.build()` never fails because of memory.
 */
import type { ContextProvider, ContextProviderQuery } from '../../modules/perception/index.ts';
import type { ContextAudience, ContextItem } from '../../modules/perception/index.ts';
import type { JsonRecord, MemoryScope, Vec3 } from '../../modules/memory/index.ts';
import type { LoggerPort } from '../../ports/platform.ts';

export const MEMORY_CONTEXT_PROVIDER_ID = 'memory.hints';

export const DEFAULT_MEMORY_HINT_AUDIENCE_LIMITS: Readonly<Record<ContextAudience, number>> = Object.freeze({
  chat: 3,
  worker: 10,
  reflex: 0,
  plugin: 16,
});

export const DEFAULT_MEMORY_HINT_AUDIENCE_CHARS: Readonly<Record<ContextAudience, number>> = Object.freeze({
  chat: 320,
  worker: 1800,
  reflex: 0,
  plugin: 3600,
});

export interface MemoryContextSearchOptions {
  readonly query?: unknown;
  readonly scope?: Partial<MemoryScope> | null;
  readonly domains?: unknown;
  readonly allScopes?: boolean;
  readonly position?: unknown;
  readonly limit?: number;
  readonly minScore?: number;
  readonly useRemote?: boolean;
}

export interface MemoryContextDirectiveOptions {
  readonly scope?: Partial<MemoryScope> | null;
  readonly query?: unknown;
  readonly position?: unknown;
}

/**
 * Narrow memory surface accepted by the provider. `MemoryHub` satisfies it
 * directly (`search` and/or `contextPack`, plus optional `directiveHints`).
 */
export interface MemoryContextSource {
  search?(options?: MemoryContextSearchOptions): Promise<unknown>;
  contextPack?(options?: MemoryContextSearchOptions): Promise<unknown>;
  directiveHints?(options?: MemoryContextDirectiveOptions): Promise<unknown>;
}

export interface MemoryContextProviderOptions {
  readonly memory?: MemoryContextSource | null;
  readonly logger?: LoggerPort;
  readonly providerId?: string;
  readonly name?: string;
  /** Audiences served; defaults to chat/worker/plugin. */
  readonly audiences?: readonly ContextAudience[];
  readonly priority?: number;
  /** Restrict memory domains (defaults to all domains). */
  readonly domains?: readonly string[];
  /** Optional fixed/os query position forwarded to `MemoryHub.search`. */
  readonly position?: unknown;
  readonly minScore?: number;
  /** Call `directiveHints` for reusable experience hints (default true). */
  readonly includeDirectiveHints?: boolean;
  readonly maxItemsByAudience?: Partial<Record<ContextAudience, number>>;
  readonly maxCharsByAudience?: Partial<Record<ContextAudience, number>>;
  /** Optional TTL for emitted items (`expiresAt = nowMs + ttlMs`). */
  readonly ttlMs?: number;
  /** Summary truncation limits. */
  readonly chatSummaryChars?: number;
  readonly richSummaryChars?: number;
}

interface ParsedHit {
  readonly domain: string;
  readonly id: string;
  readonly docId: string;
  readonly summary: string;
  readonly score: number;
  readonly lexicalScore: number;
  readonly vectorScore: number;
  readonly pos: Vec3 | null;
  readonly distance: number | null;
  readonly updatedAt: string | null;
  readonly data: unknown;
}

interface ParsedDirective {
  readonly context: string | null;
  readonly experiences: readonly unknown[];
}

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function asVec3(value: unknown): Vec3 | null {
  const record = asRecord(value);
  if (record === null) return null;
  const x = Number(record['x']);
  const y = Number(record['y']);
  const z = Number(record['z']);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

function finiteOr(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return fallback;
}

function positiveOr(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 0 ? fallback : floored;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'unknown error';
}

function fitText(text: string, limit: number): string {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  if (limit <= 1) return text.slice(0, limit);
  return `${text.slice(0, limit - 1)}…`;
}

function parseHit(raw: unknown, index: number): ParsedHit | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const summary = asText(record['summary']);
  if (summary === null) return null;
  const domain = asText(record['domain']) ?? 'memory';
  const id = asText(record['id']) ?? asText(record['docId']) ?? `hit-${String(index)}`;
  const docId = asText(record['docId']) ?? `${domain}:${id}`;
  const rawDistance = record['distance'];
  const distance = typeof rawDistance === 'number' && Number.isFinite(rawDistance)
    ? Math.round(rawDistance * 10) / 10
    : null;
  const rawPos = asVec3(record['pos']);
  return {
    domain,
    id,
    docId,
    summary,
    score: finiteOr(record['score'], 0),
    lexicalScore: finiteOr(record['lexicalScore'], 0),
    vectorScore: finiteOr(record['vectorScore'], 0),
    pos: rawPos,
    distance,
    updatedAt: asText(record['updatedAt']),
    data: record['data'],
  };
}

function parseSearchHits(raw: unknown): readonly ParsedHit[] {
  const record = asRecord(raw);
  if (record === null) return [];
  const rawHits = record['hits'];
  if (!Array.isArray(rawHits)) return [];
  const hits: ParsedHit[] = [];
  for (let index = 0; index < rawHits.length; index += 1) {
    const hit = parseHit(rawHits[index], index);
    if (hit !== null) hits.push(hit);
  }
  hits.sort((a, b) => b.score - a.score);
  return hits;
}

function parseDirective(raw: unknown): ParsedDirective | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const context = asText(record['context']);
  const rawExperiences = record['experiences'];
  const experiences = Array.isArray(rawExperiences) ? rawExperiences : [];
  if (context === null && experiences.length === 0) return null;
  return { context, experiences };
}

function domainBoost(domain: string): number {
  switch (domain) {
    case 'incidents':
      return 6;
    case 'chests':
      return 3;
    case 'world':
      return 2;
    case 'experience':
      return 2;
    default:
      return 0;
  }
}

function toMemoryScope(scope: ContextProviderQuery['scope']): Partial<MemoryScope> | undefined {
  if (scope === undefined) return undefined;
  return {
    serverKey: scope.serverKey,
    dimension: scope.dimension,
    ...(scope.worldId !== undefined && scope.worldId !== '' ? { worldId: scope.worldId } : {}),
  };
}

function queryPosition(query: ContextProviderQuery): unknown {
  const record = asRecord(query);
  return record?.['position'];
}

function resolvePosition(configured: unknown, query: ContextProviderQuery): unknown {
  if (typeof configured === 'function') {
    try {
      const produced: unknown = (configured as () => unknown)();
      if (produced !== undefined && produced !== null) return produced;
    } catch {
      // fall through to the per-query position
    }
  } else if (configured !== undefined && configured !== null) {
    return configured;
  }
  return queryPosition(query);
}

function expiresAtFor(query: ContextProviderQuery, ttlMs: number | undefined): number | undefined {
  if (ttlMs === undefined || !Number.isFinite(ttlMs) || ttlMs <= 0) return undefined;
  return query.nowMs + ttlMs;
}

function hitPriority(basePriority: number, hit: ParsedHit): number {
  return Math.round(basePriority + clamp01(hit.score) * 20 + domainBoost(hit.domain));
}

function buildHitItem(
  hit: ParsedHit,
  index: number,
  query: ContextProviderQuery,
  config: {
    readonly providerId: string;
    readonly verbose: boolean;
    readonly chatSummaryChars: number;
    readonly richSummaryChars: number;
    readonly basePriority: number;
    readonly ttlMs: number | undefined;
  },
): ContextItem {
  const summary = fitText(hit.summary, config.verbose ? config.richSummaryChars : config.chatSummaryChars);
  const observedAt = hit.updatedAt !== null && Number.isFinite(Date.parse(hit.updatedAt))
    ? Date.parse(hit.updatedAt)
    : query.nowMs;
  const confidence = round3(Math.max(0.1, clamp01(hit.score)));
  const expiresAt = expiresAtFor(query, config.ttlMs);
  const data: JsonRecord = config.verbose
    ? {
      domain: hit.domain,
      id: hit.id,
      docId: hit.docId,
      score: round3(hit.score),
      lexicalScore: round3(hit.lexicalScore),
      vectorScore: round3(hit.vectorScore),
      pos: hit.pos,
      distance: hit.distance,
      updatedAt: hit.updatedAt,
      data: hit.data,
    }
    : {
      domain: hit.domain,
      id: hit.id,
      score: round3(hit.score),
      updatedAt: hit.updatedAt,
    };
  return {
    id: `${config.providerId}:${hit.domain}:${hit.id}:${String(index)}`,
    kind: 'memory',
    summary,
    priority: hitPriority(config.basePriority, hit),
    data,
    provenance: {
      source: 'memory-prior',
      confidence,
      observedAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
  };
}

function buildDirectiveItem(
  directive: ParsedDirective,
  query: ContextProviderQuery,
  config: {
    readonly providerId: string;
    readonly verbose: boolean;
    readonly chatSummaryChars: number;
    readonly richSummaryChars: number;
    readonly basePriority: number;
    readonly ttlMs: number | undefined;
  },
): ContextItem | null {
  const rawContext = directive.context
    ?? directive.experiences
      .map((experience) => asText(asRecord(experience)?.['summary']) ?? asText(asRecord(experience)?.['task']))
      .filter((value): value is string => value !== null)
      .join('; ');
  if (rawContext.trim() === '') return null;
  const summary = fitText(rawContext, config.verbose ? config.richSummaryChars : config.chatSummaryChars);
  const expiresAt = expiresAtFor(query, config.ttlMs);
  return {
    id: `${config.providerId}:directive-hints`,
    kind: 'memory',
    summary,
    priority: Math.round(config.basePriority + 1),
    data: config.verbose
      ? {
        kind: 'directive-hints',
        context: rawContext,
        experiences: directive.experiences,
      }
      : { kind: 'directive-hints' },
    provenance: {
      source: 'memory-prior',
      confidence: 0.5,
      observedAt: query.nowMs,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
  };
}

/** Creates one `ContextProvider` projecting memory hits into context items. */
export function createMemoryContextProvider(
  options: MemoryContextProviderOptions = {},
): ContextProvider {
  const providerId = asText(options.providerId) ?? MEMORY_CONTEXT_PROVIDER_ID;
  const name = asText(options.name) ?? 'MemoryHints';
  const audiences: readonly ContextAudience[] = options.audiences === undefined
    ? ['chat', 'worker', 'plugin']
    : [...options.audiences];
  const basePriority = finiteOr(options.priority, 40);
  const chatSummaryChars = Math.max(0, positiveOr(options.chatSummaryChars, 160));
  const richSummaryChars = Math.max(0, positiveOr(options.richSummaryChars, 600));
  const ttlMs = options.ttlMs;
  const includeDirectiveHints = options.includeDirectiveHints !== false;
  const logger = options.logger;
  const memory = options.memory ?? null;
  const domains = options.domains === undefined ? undefined : [...options.domains];
  const minScore = options.minScore;
  const configuredPosition = options.position;
  const maxItemsByAudience = options.maxItemsByAudience ?? {};
  const maxCharsByAudience = options.maxCharsByAudience ?? {};

  return {
    id: providerId,
    name,
    audiences,
    async provide(query: ContextProviderQuery): Promise<readonly ContextItem[]> {
      try {
        if (memory === null) return [];
        const audience = query.audience;
        if (!audiences.includes(audience)) return [];
        const budget = query.budget;
        const audienceItems = maxItemsByAudience[audience];
        const audienceChars = maxCharsByAudience[audience];
        const maxItems = Math.max(
          0,
          Math.min(
            budget.maxItems,
            audienceItems !== undefined && Number.isFinite(audienceItems)
              ? Math.floor(audienceItems)
              : DEFAULT_MEMORY_HINT_AUDIENCE_LIMITS[audience],
          ),
        );
        const maxChars = Math.max(
          0,
          Math.min(
            budget.maxChars,
            audienceChars !== undefined && Number.isFinite(audienceChars)
              ? Math.floor(audienceChars)
              : DEFAULT_MEMORY_HINT_AUDIENCE_CHARS[audience],
          ),
        );
        if (maxItems <= 0 || maxChars <= 0) return [];

        const focus = asText(query.query);
        const scope = toMemoryScope(query.scope);
        const position = resolvePosition(configuredPosition, query);
        const searchOptions: MemoryContextSearchOptions = {
          ...(focus !== null ? { query: focus } : {}),
          ...(scope !== undefined ? { scope: { ...scope } } : {}),
          ...(domains !== undefined ? { domains } : {}),
          ...(position !== undefined && position !== null ? { position } : {}),
          limit: Math.max(1, maxItems),
          ...(minScore !== undefined ? { minScore } : {}),
        };

        let rawResult: unknown;
        try {
          if (typeof memory.search === 'function') {
            rawResult = await memory.search(searchOptions);
          } else if (typeof memory.contextPack === 'function') {
            rawResult = await memory.contextPack(searchOptions);
          } else {
            return [];
          }
        } catch (error) {
          logger?.warn(`memory context provider search failed: ${errorMessage(error)}`);
          return [];
        }

        const hits = parseSearchHits(rawResult);
        const verbose = audience !== 'chat';
        const config = {
          providerId,
          verbose,
          chatSummaryChars,
          richSummaryChars,
          basePriority,
          ttlMs,
        };
        const items: ContextItem[] = [];
        let usedChars = 0;
        for (let index = 0; index < hits.length; index += 1) {
          const hit = hits[index];
          if (hit === undefined) continue;
          if (items.length >= maxItems) break;
          const item = buildHitItem(hit, index, query, config);
          let summary = item.summary;
          let cost = summary.length;
          if (usedChars + cost > maxChars) {
            if (items.length > 0) break;
            const available = maxChars;
            if (available < 8) break;
            summary = fitText(hit.summary, available);
            cost = summary.length;
            const fitted: ContextItem = { ...item, summary };
            items.push(fitted);
            usedChars += cost;
            break;
          }
          items.push(item);
          usedChars += cost;
        }

        if (
          includeDirectiveHints
          && items.length < maxItems
          && typeof memory.directiveHints === 'function'
        ) {
          const directiveOptions: MemoryContextDirectiveOptions = {
            ...(scope !== undefined ? { scope: { ...scope } } : {}),
            ...(focus !== null ? { query: focus } : {}),
            ...(position !== undefined && position !== null ? { position } : {}),
          };
          try {
            const rawDirective = await memory.directiveHints(directiveOptions);
            const directive = parseDirective(rawDirective);
            if (directive !== null) {
              const directiveItem = buildDirectiveItem(directive, query, config);
              if (directiveItem !== null) {
                const available = maxChars - usedChars;
                if (available >= 8) {
                  const summary = available < directiveItem.summary.length
                    ? fitText(directiveItem.summary, available)
                    : directiveItem.summary;
                  if (summary !== '') {
                    items.push({ ...directiveItem, summary });
                  }
                }
              }
            }
          } catch (error) {
            logger?.debug(`memory context directive hints failed: ${errorMessage(error)}`);
          }
        }

        return items;
      } catch (error) {
        logger?.warn(`memory context provider failed: ${errorMessage(error)}`);
        return [];
      }
    },
  };
}

/** Factory returning a `ContextProvider[]` ready for `ContextBroker` registration. */
export function createMemoryContextProviders(
  options: MemoryContextProviderOptions = {},
): readonly ContextProvider[] {
  return [createMemoryContextProvider(options)];
}
