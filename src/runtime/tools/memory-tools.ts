/**
 * `mc_memory` handler plus cross-tool execution learning and failure guidance.
 *
 * Uses the server-family memory scope (serverKey + dimension, independent of
 * drifting packet-derived worldId) so lessons and facts survive reconnects and
 * are inherited by future bots. Auto-learning only records server-observed tool
 * outcomes with bounded target cardinality and never blocks physical actions.
 */
import {
  failureReason,
  globalScopeFor,
  scopeFromIdentity,
  serverScopeOf,
  type ExperienceRecord,
  type JsonRecord,
  type MemoryModule,
  type MemoryScope,
  type RagHit,
  type ServerModContext,
  type Vec3,
} from '../../modules/memory/index.ts';
import { presetScopeKey, type PresetRegistry } from '../../modules/automation/index.ts';
import type { ZoneManager } from '../../modules/perception/index.ts';
import type { LoggerPort, SessionIdentity } from '../../ports/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import { isToolCallResult, TOOL_ERROR_CODES, type ToolHandler } from '../../tools/core/index.ts';

export interface MemoryToolDependencies {
  readonly memory: MemoryModule;
  readonly getIdentity: () => SessionIdentity | null;
  readonly readPosition?: () => Promise<Vec3 | null>;
  readonly presetRegistry?: PresetRegistry | null;
  readonly zoneManager?: ZoneManager | null;
  readonly syncNow?: () => Promise<JsonRecord>;
  readonly getSyncStatus?: () => JsonRecord;
  readonly getModContext?: () => Partial<ServerModContext>;
  readonly logger?: LoggerPort;
}

export interface MemoryToolSystem {
  readonly handler: ToolHandler<Record<string, unknown>>;
  readonly wrap: <Input, Output>(name: string, handler: ToolHandler<Input, Output>) => ToolHandler<Input, Output>;
  readonly invalidate: () => void;
}

interface BriefLesson {
  task?: string | undefined;
  summary?: string | undefined;
  lessons?: readonly string[] | undefined;
  tags?: readonly string[] | undefined;
  tools?: readonly string[] | undefined;
  outcome?: string | undefined;
  portability?: string | undefined;
  relatedMods?: readonly string[] | undefined;
  applicability?: { readonly status?: string; readonly missingMods?: readonly string[] } | undefined;
}

const READ_ONLY_AUDIENCES = new Set(['chat', 'plugin']);
const WRITE_ACTIONS = new Set([
  'remember', 'save', 'note', 'forget', 'delete', 'remember_experience', 'experience_remember', 'record',
  'forget_experience', 'experience_forget', 'delete_experience', 'clear_experiences', 'clear_world',
  'clear_episodes', 'reindex',
]);
const HAZARD_CATEGORIES = new Set(['hazard', 'risk', 'warning']);
const STATION_CATEGORIES = new Set(['station', 'base', 'container', 'chest', 'furnace']);
const TOKEN_ASCII_RE = /[a-z][a-z0-9_:-]{2,}/g;
const TOKEN_CJK_RE = /[㐀-鿿]+/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function clampLimit(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.floor(n)) : fallback;
}

function cleanToken(value: unknown, fallback: string): string {
  const raw = text(value).toLowerCase().replace(/[^a-z0-9_:/.-]/g, '_').slice(0, 80);
  return raw || fallback;
}

function tokensOf(input: string): Set<string> {
  const out = new Set<string>();
  const s = input.toLowerCase();
  for (const m of s.matchAll(TOKEN_ASCII_RE)) {
    out.add(m[0]);
    for (const part of m[0].split(/[_:.-]/)) if (part.length >= 2) out.add(part);
  }
  for (const run of s.match(TOKEN_CJK_RE) ?? []) {
    for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}

async function withTimeout<T>(pending: Promise<T>, ms: number, fallback: T): Promise<T> {
  const box: { timer?: ReturnType<typeof setTimeout> } = {};
  try {
    return await Promise.race([
      pending,
      new Promise<T>((resolve) => {
        box.timer = setTimeout(() => { resolve(fallback); }, ms);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (box.timer !== undefined) clearTimeout(box.timer);
  }
}

function asVec3(value: unknown): Vec3 | null {
  if (!isRecord(value)) return null;
  const x = value['x'];
  const y = value['y'];
  const z = value['z'];
  return typeof x === 'number' && typeof y === 'number' && typeof z === 'number' ? { x, y, z } : null;
}

function errorMessageOf(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (isRecord(value) && typeof value['message'] === 'string') return value['message'];
  return '';
}

function resultErrorRecord(result: Record<string, unknown>): Record<string, unknown> | null {
  return isRecord(result['error']) ? result['error'] : null;
}

function reasonCodeFrom(value: unknown): string {
  const upper = (typeof value === 'string' ? value : '').trim().toUpperCase();
  return /^[A-Z][A-Z0-9_]{0,79}$/.test(upper) ? upper : '';
}

function extractFailureReason(result: unknown, error?: unknown): string {
  if (error !== undefined) return failureReason(error);
  if (!isRecord(result)) return '';
  const err = resultErrorRecord(result);
  const errDetails = err && isRecord(err['details']) ? err['details'] : null;
  const details = isRecord(result['details']) ? result['details'] : null;
  for (const candidate of [errDetails?.['reason'], err?.['reason'], err?.['code'], details?.['reason'], result['reason']]) {
    const code = reasonCodeFrom(candidate);
    if (code) return code;
  }
  return result['ok'] === false ? 'ACTION_FAILED' : '';
}

interface LearningPlan {
  readonly learnTool: string;
  readonly target: string;
  readonly strategy: string;
  readonly attempt: { finish(outcome: unknown, facts?: Record<string, unknown>): Promise<unknown> };
}

function makeLearningPlan(
  tool: string,
  args: Record<string, unknown>,
  begin: (learnTool: string, target: string, strategy: string) => { finish(outcome: unknown, facts?: Record<string, unknown>): Promise<unknown> },
): LearningPlan | null {
  const action = text(args['action']).toLowerCase();
  if (tool === 'dig') {
    const t = isRecord(args['target']) ? args['target'] : {};
    return { learnTool: 'mine', target: cleanToken(t['block'], 'block'), strategy: text(t['kind']) === 'nearest' ? 'nearest' : 'coords', attempt: begin('mine', cleanToken(t['block'], 'block'), text(t['kind']) === 'nearest' ? 'nearest' : 'coords') };
  }
  if (tool === 'craft') {
    if (text(args['mode']).toLowerCase() !== 'execute') return null;
    const item = cleanToken(args['item'], 'item');
    const strategy = cleanToken(args['strategy'], 'auto');
    return { learnTool: 'craft', target: item, strategy, attempt: begin('craft', item, strategy) };
  }
  if (tool === 'smelt') {
    if (['plan', 'status', 'cancel'].includes(action)) return null;
    const act = action === 'collect' ? 'collect' : 'start';
    const item = cleanToken(args['input'] ?? args['item'], 'iron');
    return { learnTool: 'smelt', target: item, strategy: act, attempt: begin('smelt', item, act) };
  }
  if (tool === 'goto') {
    if (action && action !== 'goto') return null;
    const t = isRecord(args['target']) ? args['target'] : {};
    const target = cleanToken(t['kind'], 'position');
    const strategy = `${args['allowBreak'] === true ? 'break' : 'walk'}-${args['allowPlace'] === true ? 'place' : 'stay'}`;
    return { learnTool: 'goto', target, strategy, attempt: begin('goto', target, strategy) };
  }
  if (tool === 'get') {
    const from = isRecord(args['from']) ? 'container' : text(args['from']).toLowerCase();
    const target = cleanToken(args['item'], from === 'drops' ? 'drops' : 'container_item');
    const strategy = from === 'drops' ? 'drops' : args['id'] !== undefined ? 'indexed' : 'container';
    return { learnTool: 'obtain', target, strategy, attempt: begin('obtain', target, strategy) };
  }
  if (tool === 'inventory') {
    if (action !== 'eat') return null;
    const target = cleanToken(args['item'], 'food');
    return { learnTool: 'eat', target, strategy: 'eat', attempt: begin('eat', target, 'eat') };
  }
  if (tool === 'attack') {
    const target = cleanToken(args['type'] ?? args['entityType'], 'entity');
    return { learnTool: 'combat', target, strategy: 'melee', attempt: begin('combat', target, 'melee') };
  }
  if (tool === 'survival' || tool === 'mc_survival') {
    if (typeof args['preset'] !== 'string' || !args['preset'].trim()) return null;
    if (action && action !== 'execute' && action !== 'run') return null;
    const preset = text(args['preset']).slice(0, 80);
    return { learnTool: 'survival', target: preset, strategy: 'preset', attempt: begin('survival', preset, 'preset') };
  }
  return null;
}

function verifyOutcome(plan: LearningPlan, result: unknown, error?: unknown): { outcome: string; facts: Record<string, unknown> } {
  if (error !== undefined) return { outcome: 'failed', facts: { reason: failureReason(error) } };
  const r = isRecord(result) ? result : {};
  const ok = r['ok'] === true || r['broken'] === true || r['eaten'] === true;
  const reason = extractFailureReason(r);
  if (plan.learnTool === 'smelt' && plan.strategy === 'collect') {
    const collected = isRecord(r['collected']) ? Object.keys(r['collected']).length : 0;
    return {
      outcome: ok && collected > 0 ? 'completed' : ok ? 'unverified' : 'failed',
      facts: reason ? { reason } : {},
    };
  }
  if (plan.learnTool === 'craft') {
    const produced = typeof r['producedCount'] === 'number' ? r['producedCount'] : typeof r['produced'] === 'number' ? r['produced'] : null;
    if (ok && (produced === null || produced > 0)) return { outcome: 'completed', facts: produced !== null ? { achieved: produced } : {} };
    return { outcome: 'failed', facts: { reason: reason || 'SHORTFALL' } };
  }
  if (plan.learnTool === 'survival') {
    const state = text(r['state']).toLowerCase();
    if (state === 'cancelled') return { outcome: 'cancelled', facts: { reason: 'CANCELLED' } };
    const succeeded = state === 'completed' || (r['ok'] === true && state !== 'failed');
    return { outcome: succeeded ? 'completed' : 'failed', facts: { reason: succeeded ? '' : reason || 'PRESET_FAILED' } };
  }
  return { outcome: ok ? 'completed' : 'failed', facts: { ...(reason ? { reason } : {}) } };
}

function compactWorldEntry(entry: { key: string; category: string; pos?: Vec3 | null; note?: string | null; value: unknown }): Record<string, unknown> {
  const value = isRecord(entry.value) ? entry.value : null;
  return {
    key: entry.key,
    category: entry.category,
    ...(entry.pos ? { pos: entry.pos } : {}),
    ...(value?.['name'] || value?.['kind'] ? { name: value['name'] ?? value['kind'] } : {}),
    ...(entry.note ? { note: entry.note.slice(0, 200) } : {}),
  };
}

function compactExperience(entry: BriefLesson): Record<string, unknown> {
  return {
    task: entry.task ?? '',
    summary: (entry.summary ?? '').slice(0, 240),
    lessons: (entry.lessons ?? []).slice(0, 4),
    ...(entry.tags?.length ? { tags: entry.tags.slice(0, 6) } : {}),
    ...(entry.tools?.length ? { tools: entry.tools.slice(0, 6) } : {}),
    ...(entry.portability ? { portability: entry.portability } : {}),
    ...(entry.relatedMods?.length ? { relatedMods: entry.relatedMods.slice(0, 8) } : {}),
    ...(entry.applicability?.status && entry.applicability.status !== 'compatible'
      ? { applicabilityStatus: entry.applicability.status, ...(entry.applicability.missingMods?.length ? { missingMods: entry.applicability.missingMods } : {}) }
      : {}),
    outcome: entry.outcome ?? 'completed',
  };
}

export function createMemoryToolSystem(deps: MemoryToolDependencies): MemoryToolSystem {
  const { memory } = deps;
  let cachedLessons: { loadedAt: number; index: { tokens: Set<string>; entry: ExperienceRecord }[] } = { loadedAt: 0, index: [] };
  let lessonLoad: Promise<void> | null = null;
  let briefCache: { at: number; text: string } | null = null;
  let activeSurvivalRuns = 0;

  const currentIdentity = (): SessionIdentity | null => deps.getIdentity();
  const currentScope = (): MemoryScope => {
    const identity = currentIdentity();
    return serverScopeOf(identity ? scopeFromIdentity(identity) : null);
  };
  const learningScope = (): MemoryScope => {
    const identity = currentIdentity();
    return identity ? scopeFromIdentity(identity) : currentScope();
  };
  const serverPresetScopeKey = (): string | null => {
    const identity = currentIdentity();
    if (!identity) return null;
    return presetScopeKey({ serverKey: identity.serverKey, host: identity.host, port: identity.port, dimension: identity.dimension });
  };

  const invalidate = (): void => {
    cachedLessons = { ...cachedLessons, loadedAt: 0 };
    briefCache = null;
  };

  const ensureLessonCache = (): Promise<void> => {
    if (lessonLoad !== null) return lessonLoad;
    if (Date.now() - cachedLessons.loadedAt < 30_000) return Promise.resolve();
    lessonLoad = (async () => {
      try {
        const entries = await memory.experience.listEntries(currentScope(), 'server');
        const index: { tokens: Set<string>; entry: ExperienceRecord }[] = [];
        for (const entry of entries.slice(0, 400)) {
          if (entry.performance || entry.source === 'execution') continue;
          if (!text(entry.summary) && !(entry.lessons?.length)) continue;
          const joined = `${entry.task ?? ''} ${entry.summary ?? ''} ${(entry.lessons ?? []).join(' ')} ${(entry.tags ?? []).join(' ')} ${(entry.tools ?? []).join(' ')}`;
          index.push({ tokens: tokensOf(joined), entry });
        }
        cachedLessons = { loadedAt: Date.now(), index };
      } catch (error: unknown) {
        deps.logger?.debug('memory-tools: lesson cache refresh failed', { error: errorMessageOf(error) });
      } finally {
        lessonLoad = null;
      }
    })();
    return lessonLoad;
  };
  void ensureLessonCache();

  const findHint = (query: string): string | null => {
    const generic = new Set(['mc', 'craft', 'dig', 'goto', 'move', 'item', 'block', 'mine', 'use', 'get', 'line', 'sight', 'blocked', 'action', 'failed', 'error', 'code']);
    const qTokens = tokensOf(query);
    if (!qTokens.size || cachedLessons.index.length === 0) return null;
    let best: { score: number; specific: number; entry: ExperienceRecord } | null = null;
    for (const item of cachedLessons.index) {
      let score = 0;
      let specific = 0;
      for (const token of qTokens) {
        if (!item.tokens.has(token)) continue;
        score += token.length >= 6 ? 2 : 1;
        if (!generic.has(token) && token.length >= 3) specific += token.length >= 6 ? 2 : 1;
      }
      if (specific >= 2 && (item.entry.lessons?.length || item.entry.summary)) {
        const weight = score + specific + (item.entry.lessons?.length ? 1 : 0);
        if (!best || weight > best.score) best = { score: weight, specific, entry: item.entry };
      }
    }
    if (!best) return null;
    const e = best.entry;
    const lesson = (e.lessons ?? [])[0] ?? '';
    const summary = (e.summary ?? e.task ?? '').slice(0, 130);
    const tip = lesson ? `｜建议：${lesson.slice(0, 150)}` : '';
    return `过往经验参考：${summary}${tip}`.slice(0, 340);
  };

  const withHint = (value: unknown, hint: string | null): unknown => {
    if (!hint) return value;
    if (isToolCallResult(value)) {
      const structured = isRecord(value.structured) && value.structured['ok'] === false
        ? { ...value.structured, experienceHint: hint }
        : value.structured;
      const content = value.content.map((block) =>
        block.type === 'text' && block.text.includes('"ok":false')
          ? { ...block, text: block.text.replace(/^\s*\{/, `{"experienceHint":${JSON.stringify(hint)},`) }
          : block);
      return { ...value, content, ...(structured !== undefined ? { structured } : {}) };
    }
    if (isRecord(value) && value['ok'] === false) return { ...value, experienceHint: hint };
    return value;
  };

  const buildBriefing = async (query?: string): Promise<JsonRecord> => {
    const scope = currentScope();
    const pos = deps.readPosition
      ? await withTimeout(deps.readPosition(), 400, null)
      : null;
    const safe = async <T>(p: Promise<T>, fallback: T): Promise<T> => {
      try { return await withTimeout(p, 2500, fallback); } catch { return fallback; }
    };

    const [worldRes, expEntries, hazards, customPresets] = await Promise.all([
      safe(memory.world.recall({ scope, family: true, limit: 200 }), null),
      safe(memory.experience.listEntries(scope, 'server', { modContext: deps.getModContext?.() ?? null }), [] as ExperienceRecord[]),
      safe(memory.incidents.activeHazards({ scope, limit: 8 }), []),
      safe(
        (async () => {
          const key = serverPresetScopeKey();
          if (key === null || deps.presetRegistry === null || deps.presetRegistry === undefined) return [];
          return await deps.presetRegistry.listPresets({ scopeKey: key, category: 'survival' });
        })(),
        [],
      ),
    ]);

    const worldEntries = worldRes?.entries ?? [];
    const stations = worldEntries
      .filter((e) => STATION_CATEGORIES.has(e.category) || /^(station|base|chest|furnace):/.test(e.key))
      .slice(0, 24)
      .map(compactWorldEntry);
    const hazardNotes = worldEntries
      .filter((e) => HAZARD_CATEGORIES.has(e.category) || e.key.startsWith('hazard:'))
      .slice(0, 12)
      .map((e) => ({ key: e.key, pos: e.pos ?? null, note: e.note ?? text(isRecord(e.value) ? e.value['note'] : e.value).slice(0, 200) }));

    let curated: BriefLesson[] = [];
    if (query) {
      const found = await safe(memory.experience.search({
        scope,
        query,
        scopeMode: 'server',
        limit: 8,
        modContext: deps.getModContext?.() ?? null,
      }), null);
      curated = found?.experiences ?? [];
    } else {
      curated = expEntries
        .filter((e) => !e.performance && e.source !== 'execution'
          && (!e.outcome || e.outcome === 'completed' || e.outcome === 'partial')
          && ((e.lessons !== undefined && e.lessons.length > 0) || text(e.summary) !== ''))
        .sort((a, b) => (b.lessons?.length ?? 0) - (a.lessons?.length ?? 0) || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
        .slice(0, 8);
    }

    const strategyStats = expEntries
      .flatMap((e) => (e.performance && (e.performance.attempts ?? 0) >= 3 ? [e.performance] : []))
      .sort((a, b) => (b.attempts ?? 0) - (a.attempts ?? 0))
      .slice(0, 8)
      .map((p) => ({
        tool: p.tool,
        target: p.target,
        strategy: p.strategy,
        attempts: p.attempts,
        successRate: typeof p.successRate === 'number' ? Math.round(p.successRate * 100) / 100 : undefined,
        ...(p.lastFailure ? { lastFailure: p.lastFailure } : {}),
      }));

    const zones = deps.zoneManager?.listZones() ?? [];
    const mines = zones.filter((z) => z.kind === 'mine').slice(0, 6).map((z) => ({
      id: z.id,
      label: z.label,
      ...(z.mineShaft ? { shaft: { currentY: z.mineShaft.currentY, targetY: z.mineShaft.targetY } } : {}),
      bounds: z.bounds,
    }));
    const protectedZones = zones.filter((z) => !z.policy.allowBreak && z.origin !== 'passive').slice(0, 8).map((z) => ({
      id: z.id,
      kind: z.kind,
      label: z.label,
      bounds: z.bounds,
    }));

    const customList = customPresets.filter((entry) => !entry.builtin).slice(0, 12).map((entry) => ({
      preset: entry.manifest.name,
      description: entry.manifest.description.slice(0, 160),
    }));

    const lines: string[] = [`【跨会话继承简报 scope=${scope.serverKey}|${scope.dimension}】`];
    if (stations.length) {
      const st = stations.slice(0, 12).map((s) => {
        const p = asVec3(s['pos']);
        const label = text(s['name']) || text(s['key']);
        return `${label}(${p ? `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}` : text(s['category'])})`;
      });
      lines.push(`基地与站点：${st.join('、')}`);
    }
    if (hazardNotes.length) {
      lines.push(`危险与避坑位置：${hazardNotes.slice(0, 6).map((h) => {
        const p = asVec3(h.pos);
        const label = text(h.note) || h.key;
        return `${label}${p ? `@(${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)})` : ''}`;
      }).join('；')}`);
    }
    const hzLine = entityHazardsLine(hazards);
    if (hzLine !== null) lines.push(hzLine);
    if (curated.length) {
      lines.push(`可复用经验（历史参考，与当前实测冲突时以实测为准）：${curated.slice(0, 6).map((e, i) => {
        const firstLesson = e.lessons?.[0];
        return `${i + 1}. ${(e.summary ?? e.task ?? '').slice(0, 90)}${firstLesson ? ` -> ${firstLesson.slice(0, 80)}` : ''}`;
      }).join(' | ')}`);
    }
    if (mines.length) lines.push(`已标记矿区：${mines.map((m) => `${m.label}${m.shaft ? `(深${m.shaft.currentY}->${m.shaft.targetY})` : ''}`).join('、')}`);
    if (protectedZones.length) lines.push(`禁破坏保护区（勿挖/勿拆）：${protectedZones.map((z) => `${z.label}@[${z.bounds.min.x},${z.bounds.min.z}]`).join('、')}`);
    if (customList.length) lines.push(`可复用自定义预设（直接 mc_survival({preset:"名称"})）：${customList.map((c) => `${c.preset}(${c.description})`).join('、')}`);
    if (strategyStats.length) {
      lines.push(`工具策略统计：${strategyStats.map((s) => `${s.tool ?? ''}:${s.target ?? ''}/${s.strategy ?? ''} 成功率${Math.round((s.successRate ?? 0) * 100)}%(${s.attempts ?? 0}次)`).join('，')}`);
    }
    lines.push('查细节：mc_memory({action:"search",query:"..."})；新坐标用 remember，新经验用 remember_experience（跨服通用加 global:true；只记稳定游戏规律，不记工具 bug/临时保护现象）；发现过期经验用 action:"forget_experience" 传 id 或 task 清理。');

    return {
      ok: true,
      action: 'briefing',
      scope,
      position: pos,
      stations,
      hazardNotes,
      entityHazards: hazards.map((h) => ({ sourceName: h.sourceName, type: h.type, position: h.position, count: h.count })),
      lessons: curated.map(compactExperience),
      zones: { mines, protected: protectedZones },
      customPresets: customList,
      strategyStats,
      briefingText: lines.join('\n'),
    };
  };

  const handler: ToolHandler<Record<string, unknown>> = async (rawArgs, ctx) => {
    const args: Record<string, unknown> = rawArgs;
    const audience = ctx.audience ?? ctx.caller?.audience ?? 'worker';
    const action = (text(args['action']).toLowerCase() || (text(args['task']) || text(args['summary']) ? 'remember_experience' : text(args['key']) || text(args['query']) ? (text(args['query']) ? 'search' : 'recall') : 'briefing'));
    const readOnly = READ_ONLY_AUDIENCES.has(audience);
    if (readOnly && WRITE_ACTIONS.has(action)) {
      throw new AgentError(TOOL_ERROR_CODES.SAFETY_BLOCKED, `mc_memory action "${action}" is not allowed for audience "${audience}"`, { action, audience });
    }
    const scope = currentScope();
    const pos = args['position'] ?? args['pos'];
    const global = args['global'] === true;
    const writeScope = global ? globalScopeFor(scope) : scope;

    try {
      switch (action) {
        case 'briefing':
        case 'inherit':
        case 'onboard':
          return await buildBriefing(text(args['query']) || undefined);

        case 'search':
        case 'rag_search':
        case 'context_pack': {
          const res = await memory.hub.search({
            query: args['query'] ?? args['task'] ?? '',
            scope,
            domains: args['domains'],
            allScopes: args['allScopes'] === true,
            position: pos,
            limit: clampLimit(args['limit'], 8, 30),
            minScore: typeof args['minScore'] === 'number' ? args['minScore'] : 0.05,
            scopeMode: args['strictScope'] === true ? 'exact' : 'server',
            includeIncompatible: args['includeIncompatible'] === true,
            modContext: deps.getModContext?.() ?? null,
          });
          if (action === 'context_pack') return { ok: true, action, count: res.count, contextBlock: res.contextBlock, hits: res.hits.map(legacySlimHit) };
          if (res.mode !== 'local_bm25') return { ok: true, action: 'search', mode: res.mode, count: res.count, totalCandidates: res.totalCandidates, contextBlock: res.contextBlock, hits: res.hits.map(legacySlimHit), note: '历史经验仅供参考，与当前工具实测冲突时以实测为准；过期经验可用 forget_experience(id) 删除' };
          const hits = res.hits.map(slimHit);
          return { ok: true, action: 'search', mode: res.mode, count: res.count, totalCandidates: res.totalCandidates, contextBlock: compactSearchContext(res.contextBlock, res.hits), hits, note: '历史经验仅供参考，与当前工具实测冲突时以实测为准；local_bm25 的 lexicalCoverage 是实际文字匹配加权比例，score 是排序分而非置信概率；世界记忆摘要截断时用 key 执行 recall 取完整内容；过期经验可用 forget_experience(id) 删除' };
        }

        case 'search_experiences':
        case 'experience_search': {
          const res = await memory.experience.search({
            scope,
            query: args['query'] ?? args['task'] ?? '',
            limit: clampLimit(args['limit'], 6, 25),
            allScopes: args['allScopes'] === true,
            scopeMode: args['strictScope'] === true ? 'exact' : 'server',
            includeIncompatible: args['includeIncompatible'] === true,
            modContext: deps.getModContext?.() ?? null,
          });
          return { ...res, experiences: res.experiences.map((e) => ({ ...compactExperience(e), id: e.id, score: e.score })) };
        }

        case 'remember':
        case 'save':
        case 'note': {
          const key = text(args['key']) || `${text(args['category']) || 'note'}:${Date.now().toString(36)}`;
          const noteText = text(args['note']) || text(args['summary']) || text(args['text']);
          const res = await memory.world.remember({
            scope: writeScope,
            key,
            category: text(args['category']) || 'general',
            value: args['value'] !== undefined ? args['value'] : { note: noteText },
            ...(noteText ? { note: noteText } : {}),
            ...(args['pos'] ? { pos: args['pos'] } : {}),
            ...(args['ttlMs'] !== undefined ? { ttlMs: args['ttlMs'] } : {}),
          });
          invalidate();
          return res;
        }

        case 'recall':
        case 'recall_world':
        case 'get': {
          if (args['key'] || args['category'] || (!args['query'] && action !== 'recall')) {
            return await memory.world.recall({
              scope,
              key: args['key'],
              category: args['category'],
              query: args['query'],
              limit: clampLimit(args['limit'], 30, 200),
              family: true,
            });
          }
          const res = await memory.hub.search({
            query: args['query'] ?? '',
            scope,
            allScopes: args['allScopes'] === true,
            position: pos,
            limit: clampLimit(args['limit'], 10, 30),
            scopeMode: 'server',
          });
          if (res.mode !== 'local_bm25') return { ok: true, action: 'recall', count: res.count, contextBlock: res.contextBlock, hits: res.hits.map(legacySlimHit) };
          const hits = res.hits.map(slimHit);
          return { ok: true, action: 'recall', count: res.count, contextBlock: compactSearchContext(res.contextBlock, res.hits), hits, note: '词法覆盖度不是语义置信概率；世界记忆摘要截断时用 key 执行 recall 取完整内容。' };
        }

        case 'stations':
        case 'placements':
          return await memory.world.recall({ scope, category: 'station', family: true, limit: clampLimit(args['limit'], 30, 100) });

        case 'remember_experience':
        case 'experience_remember':
        case 'record': {
          const modCtx = deps.getModContext?.();
          const recorded = await memory.experience.record({
            scope: writeScope,
            task: args['task'] ?? args['query'],
            summary: args['summary'] ?? args['note'],
            lessons: args['lessons'] ?? args['lesson'],
            tags: args['tags'],
            tools: args['tools'],
            outcome: args['outcome'] ?? 'completed',
            status: args['status'],
            source: 'mc_memory',
            portability: args['portability'],
            relatedMods: args['relatedMods'],
            ...(modCtx?.serverId ? { sourceServer: modCtx.serverId } : {}),
            ...(modCtx?.worldId ? { sourceWorldId: modCtx.worldId } : {}),
            ...(modCtx?.mcVersion ? { mcVersion: modCtx.mcVersion } : {}),
            ...(modCtx?.modpackFingerprint ? { modpackFingerprint: modCtx.modpackFingerprint } : {}),
          });
          if (!recorded) throw new AgentError(CODES.INVALID_ARGS, 'remember_experience requires task or summary');
          invalidate();
          void ensureLessonCache();
          return {
            ok: true,
            id: recorded.entry.id,
            duplicate: recorded.duplicate === true,
            scope: recorded.entry.scope,
            portability: recorded.entry['portability'],
            relatedMods: recorded.entry['relatedMods'] ?? [],
            revision: recorded.entry['revision'] ?? 1,
          };
        }

        case 'experiences':
        case 'list_experiences':
        case 'experience_list': {
          const res = await memory.experience.list({
            scope,
            limit: clampLimit(args['limit'], 15, 50),
            allScopes: args['allScopes'] === true,
            scopeMode: args['allScopes'] === true ? 'exact' : 'server',
            includeHistory: args['includeHistory'] === true,
            includeIncompatible: args['includeIncompatible'] === true,
            modContext: deps.getModContext?.() ?? null,
          });
          const slim = res.experiences.map((e) => {
            const rec = e as unknown as ExperienceRecord & { id: string; history?: unknown };
            return {
              id: rec.id,
              ...compactExperience(rec),
              ...(rec.performance ? { performance: rec.performance } : {}),
              ...(Array.isArray(rec.history) ? { historyCount: rec.history.length } : {}),
            };
          });
          return { ok: true, action: 'experiences', count: slim.length, total: res.total, experiences: slim };
        }

        case 'forget_experience':
        case 'experience_forget': {
          const fScope = args['allScopes'] === true ? null : scope;
          const rawId = text(args['id']).trim();
          if (rawId) {
            invalidate();
            void ensureLessonCache();
            return await memory.experience.forget({ id: rawId, scope: fScope });
          }
          const taskText = text(args['task']).trim();
          if (taskText) {
            const list = await memory.experience.listEntries(fScope, 'server');
            const matches = list.filter((e) => e.task === taskText || (taskText.length >= 4 && text(e.task).includes(taskText)));
            let removed = 0;
            for (const item of matches.slice(0, 10)) {
              const r = await memory.experience.forget({ id: item.id, scope: fScope });
              if (r.removed) removed += r.removed;
            }
            invalidate();
            void ensureLessonCache();
            return { ok: removed > 0, action: 'forget_experience', removed };
          }
          return await memory.experience.forget({ id: rawId, scope: fScope });
        }

        case 'forget':
        case 'delete':
          return await memory.world.forget({ scope, key: args['key'], category: args['category'] });

        case 'strategy_stats': {
          const entries = await memory.experience.listEntries(scope, 'server');
          const toolFilter = text(args['tool']).toLowerCase();
          const targetFilter = text(args['target']).toLowerCase();
          const strategyFilter = text(args['strategy']).toLowerCase();
          const strategies = entries
            .map((e) => e.performance)
            .filter((p): p is NonNullable<typeof p> => Boolean(p))
            .filter((p) => !toolFilter || text(p.tool).toLowerCase().includes(toolFilter))
            .filter((p) => !targetFilter || text(p.target).toLowerCase().includes(targetFilter))
            .filter((p) => !strategyFilter || text(p.strategy).toLowerCase().includes(strategyFilter))
            .sort((a, b) => (b.attempts ?? 0) - (a.attempts ?? 0))
            .slice(0, clampLimit(args['limit'], 20, 100))
            .map((p) => ({
              tool: p.tool,
              target: p.target,
              strategy: p.strategy,
              attempts: p.attempts ?? 0,
              successes: p.successes ?? 0,
              failures: p.failures ?? 0,
              successRate: typeof p.successRate === 'number' ? Math.round(p.successRate * 100) / 100 : null,
              meanDurationMs: p.meanDurationMs ?? null,
              ...(p.lastFailure ? { lastFailure: p.lastFailure } : {}),
            }));
          return { ok: true, action: 'strategy_stats', scope, count: strategies.length, strategies };
        }

        case 'stats':
          return await memory.hub.stats({ scope: args['strictScope'] === true ? scope : null });

        case 'sync_now':
        case 'sync': {
          if (!deps.syncNow) {
            return { ok: true, action: 'sync_now', status: 'unsupported', reason: 'knowledge_sync_not_wired' };
          }
          const result = await deps.syncNow();
          invalidate();
          void ensureLessonCache();
          return { action: 'sync_now', ...result };
        }

        case 'sync_status': {
          if (!deps.getSyncStatus) {
            return { ok: true, action: 'sync_status', enabled: false, reason: 'knowledge_sync_not_wired' };
          }
          return { ok: true, action: 'sync_status', ...deps.getSyncStatus() };
        }

        case 'reindex':
          invalidate();
          return await memory.hub.reindex({ scope });

        default:
          return await memory.hub.handle({ ...args, action }, scope, { position: pos });
      }
    } catch (error: unknown) {
      throw error instanceof AgentError
        ? error
        : new AgentError(CODES.ACTION_FAILED, `mc_memory ${action} failed: ${errorMessageOf(error) || 'unknown error'}`, { action });
    }
  };

  const wrap = <Input, Output>(name: string, target: ToolHandler<Input, Output>): ToolHandler<Input, Output> => {
    if (name === 'memory') return target;
    if (name === 'status') {
      const statusWrap: ToolHandler<Input, Output> = async (args, ctx) => {
        const result = await target(args, ctx);
        void ensureLessonCache();
        try {
          const brief = await withTimeout(
            briefCache !== null && Date.now() - briefCache.at < 20_000
              ? Promise.resolve(briefCache.text)
              : buildBriefing().then((b) => {
                const textValue = text(b['briefingText']).slice(0, 2200);
                briefCache = { at: Date.now(), text: textValue };
                return textValue;
              }),
            600,
            briefCache?.text ?? '',
          );
          if (brief && isRecord(result)) return { ...result, memoryBriefing: brief };
        } catch {
          // Briefing hints are best-effort.
        }
        return result;
      };
      return statusWrap;
    }

    const learningWrap: ToolHandler<Input, Output> = async (args, ctx) => {
      const audience = ctx.audience ?? ctx.caller?.audience ?? 'worker';
      const recordArgs: Record<string, unknown> = isRecord(args) ? args : {};
      const isSurvival = name === 'survival' || name === 'mc_survival';
      const canLearn = !READ_ONLY_AUDIENCES.has(audience) && (isSurvival || activeSurvivalRuns === 0);
      const learnToolName = name.startsWith('mc_') ? name.slice(3) : name;
      const buildPlan = canLearn ? makeLearningPlan(learnToolName, recordArgs, (lt, t, s) =>
        memory.learning.begin(learningScope(), lt, t, s, {})) : null;

      void ensureLessonCache();
      if (isSurvival) activeSurvivalRuns += 1;
      try {
        const result = await target(args, ctx);
        if (buildPlan !== null) {
          const verified = verifyOutcome(buildPlan, result);
          void buildPlan.attempt.finish(verified.outcome, verified.facts).catch(() => undefined);
        }
        const failed = isRecord(result) && result['ok'] === false
          || (isToolCallResult(result) && isRecord(result.structured) && result.structured['ok'] === false);
        if (failed && learnToolName !== 'observe' && learnToolName !== 'screen') {
          const reason = extractFailureReason(isToolCallResult(result) ? result.structured : result);
          const targetRec = isRecord(recordArgs['target']) ? recordArgs['target'] : null;
          const targetDesc = learnToolName === 'dig' && targetRec !== null ? text(targetRec['block']) : '';
          const hint = findHint(`${learnToolName} ${reason} ${targetDesc} ${text(recordArgs['item'])}`);
          return withHint(result, hint) as Output;
        }
        return result;
      } catch (error: unknown) {
        if (buildPlan !== null) {
          void buildPlan.attempt.finish('failed', { reason: failureReason(error) }).catch(() => undefined);
        }
        try {
          if (isRecord(error) && !(error instanceof Error && error.name === 'AbortError')) {
            const code = failureReason(error);
            if (code !== 'INVALID_ARGS' && code !== 'CANCELLED') {
              const hint = findHint(`${learnToolName} ${code} ${text(recordArgs['item'])}`);
              if (hint) {
                const details = isRecord(error['details']) ? error['details'] : {};
                if (!text(details['suggestion'])) error['details'] = { ...details, experienceHint: hint };
              }
            }
          }
        } catch {
          // Never let hint attachment change error propagation.
        }
        throw error;
      } finally {
        if (isSurvival) activeSurvivalRuns = Math.max(0, activeSurvivalRuns - 1);
      }
    };
    return learningWrap;
  };

  return { handler, wrap, invalidate };
}

/** Keep ordinary search previews in hits instead of repeating long world notes in contextBlock. */
function compactSearchContext(context: string, hits: readonly RagHit[]): string {
  if (!hits.some((hit) => hit.domain === 'world')) return context;
  return hits.slice(0, 10).map((hit, idx) => {
    if (hit.domain !== 'world') {
      const dist = hit.distance !== null ? ` (${hit.distance}m)` : '';
      return `${idx + 1}. ${hit.summary}${dist} [score=${hit.score}]`;
    }
    const data = isRecord(hit.data) ? hit.data : null;
    const key = text(data?.['key']);
    return `${idx + 1}. [world/${text(data?.['category'])}] ${key}（详情见 hits.summary；完整记录按 key recall） [score=${hit.score}]`;
  }).join('\n');
}

function legacySlimHit(hit: unknown): Record<string, unknown> {
  if (!isRecord(hit)) return {};
  const data = isRecord(hit['data']) ? hit['data'] : null;
  const rawId = text(hit['id']).replace(/^experience:/, '');
  return {
    ...(rawId ? { id: rawId } : {}),
    domain: hit['domain'],
    summary: text(hit['summary']).slice(0, 320),
    ...(data?.['lessons'] ? { lessons: data['lessons'] } : {}),
    ...(hit['pos'] ? { pos: hit['pos'] } : {}),
    ...(typeof hit['score'] === 'number' ? { score: Math.round(hit['score'] * 100) / 100 } : {}),
  };
}

function slimHit(hit: unknown): Record<string, unknown> {
  if (!isRecord(hit)) return {};
  const data = isRecord(hit['data']) ? hit['data'] : null;
  const rawId = text(hit['id']).replace(/^experience:/, '');
  const world = hit['domain'] === 'world';
  // World key/category/position have independent fields; do not consume the
  // note budget by repeating those prefixes, especially for waypoint routes.
  const fullSummary = world && text(data?.['note']) !== '' ? text(data?.['note']) : text(hit['summary']);
  const summaryTruncated = fullSummary.length > 320;
  return {
    ...(rawId ? { id: rawId } : {}),
    domain: hit['domain'],
    summary: world && summaryTruncated ? `${fullSummary.slice(0, 317)}...` : fullSummary.slice(0, 320),
    ...(world ? {
      key: text(data?.['key']),
      category: text(data?.['category']),
      updatedAt: text(hit['updatedAt']) || null,
      summaryTruncated,
    } : {}),
    ...(data?.['lessons'] ? { lessons: data['lessons'] } : {}),
    ...(hit['pos'] ? { pos: hit['pos'] } : {}),
    ...(typeof hit['score'] === 'number' ? { score: Math.round(hit['score'] * 100) / 100 } : {}),
    ...(typeof hit['lexicalCoverage'] === 'number' ? { lexicalCoverage: hit['lexicalCoverage'] } : {}),
    ...(Array.isArray(hit['matchedTerms']) ? { matchedTerms: hit['matchedTerms'] } : {}),
  };
}

function entityHazardsLine(hazards: readonly { sourceName: string; position: { x: number; y: number; z: number }; count: number }[]): string | null {
  if (!hazards.length) return null;
  return `近期生物威胁热点：${hazards.slice(0, 4).map((h) => `${h.sourceName}@(${Math.round(h.position.x)},${Math.round(h.position.y)},${Math.round(h.position.z)})x${h.count}`).join('、')}`;
}
