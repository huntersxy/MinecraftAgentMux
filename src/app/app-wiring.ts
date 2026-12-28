/**
 * Hot-reloadable HTTP/MCP service wiring layer.
 *
 * Extracted from `src/app/main.ts` so in-process hot reloads can freshly
 * re-import this module (and every tool definition, preset catalog, perception
 * helper, map/layer/drone adapter it touches) without dropping the listening
 * HTTP socket or the active Minecraft connection.
 */
import type { ZodError } from 'zod';
import type { LoggerPort } from '../ports/index.ts';
import { AgentError, CODES } from '../shared/errors.ts';
import { normalizeChatArgs } from '../shared/text-encoding.ts';
import { BUILTIN_CATEGORIES, BUILTIN_PRESETS } from '../modules/automation/index.ts';
import {
  ChestMemory,
  EpisodeMemory,
  ExperienceMemory,
  IncidentMemory,
  MemoryHub,
  TaskLearning,
  WorldMemory,
} from '../modules/memory/index.ts';
import type { MemoryModule } from '../modules/memory/index.ts';
import {
  createZoneManager,
  type ContextPacket,
  type Vec3,
  type ZoneAwarenessSummary,
  type ZoneManager,
} from '../modules/perception/index.ts';
import { createDomainToolDefinitionsFromRegistry } from '../runtime/tools/index.ts';
import { ALL_TOOL_DEFINITIONS, connectTool, disconnectTool } from '../tools/definitions/index.ts';
import { ToolRegistry, TOOL_ERROR_CODES } from '../tools/core/index.ts';
import type { ToolAudience, ToolCallContext, ToolCallResult, ToolRuntime } from '../tools/core/index.ts';
import type {
  AppCallerResolver,
  AppServerServices,
  HotReloadStatusSnapshot,
} from '../interfaces/http/app-server.ts';
import type { DroneApiServices } from '../interfaces/http/drone-api.ts';
import type { LayerApiServices, LayerContextPackBuilder } from '../interfaces/http/layer-types.ts';
import type { MapApiServices } from '../interfaces/http/map-types.ts';
import type { CompanionRuntime } from './companion-runtime.ts';
import type { ProcessCore } from './runtime-core.ts';
import type {
  ConnectRequest,
  ConnectResult,
  DisconnectOptions,
  DisconnectResult,
  SessionManager,
  SessionRuntimeReloadResult,
} from './session-manager.ts';

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Builds the registry of all static base/advanced tool definitions. */
export function createStaticToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  for (const definition of ALL_TOOL_DEFINITIONS) registry.register(definition);
  return registry;
}

/** Normalizes `mc_`-prefixed / short tool names to their short form. */
export function normalizeToolName(rawName: string): string {
  const trimmed = rawName.trim();
  return trimmed.startsWith('mc_') ? trimmed.slice(3) : trimmed;
}

interface ValidationIssue {
  readonly path: readonly (string | number)[];
  readonly code: string;
  readonly message: string;
}

function validationIssues(error: ZodError): readonly ValidationIssue[] {
  return error.issues.slice(0, 8).map((issue): ValidationIssue => ({
    path: issue.path.map((segment): string | number => (typeof segment === 'number' ? segment : String(segment))),
    code: issue.code,
    message: issue.message,
  }));
}

function zodInputError(tool: string, error: ZodError): AgentError {
  const issues = validationIssues(error);
  const first = issues[0];
  const pathText = first === undefined || first.path.length === 0 ? 'args' : first.path.join('.');
  const detail = first === undefined ? 'invalid arguments' : first.message;
  return new AgentError(CODES.INVALID_ARGS, `${tool} ${pathText}: ${detail}`, { tool, issues });
}

function parseConnectArgs(rawArgs: unknown): ConnectRequest {
  const parsed = connectTool.inputSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) throw zodInputError('mc_connect', parsed.error);
  const data = parsed.data;
  let host = data.host?.trim();
  let port = data.port;
  if (data.hostPort !== undefined) {
    const separator = data.hostPort.lastIndexOf(':');
    const hostPart = separator > 0 ? data.hostPort.slice(0, separator).trim() : '';
    const portPart = separator > 0 ? Number(data.hostPort.slice(separator + 1)) : Number.NaN;
    if (host === undefined || host === '') host = hostPart;
    if (port === undefined && Number.isInteger(portPart)) port = portPart;
  }
  if (host === undefined || host === '') {
    throw new AgentError(CODES.INVALID_ARGS, 'mc_connect requires host or hostPort (host:port)', {
      tool: 'mc_connect',
    });
  }
  return {
    host,
    ...(port !== undefined ? { port } : {}),
    ...(data.username !== undefined ? { username: data.username } : {}),
    ...(data.mode !== undefined ? { mode: data.mode } : {}),
    ...(data.version !== undefined ? { version: data.version } : {}),
    ...(data.auth !== undefined ? { auth: data.auth } : {}),
    ...(data.reconnect === true ? { reconnect: true } : {}),
    ...(data.forceProbe === true ? { forceProbe: true } : {}),
    ...(data.timeoutMs !== undefined ? { timeoutMs: data.timeoutMs } : {}),
  };
}

function parseDisconnectArgs(rawArgs: unknown): DisconnectOptions {
  const parsed = disconnectTool.inputSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) throw zodInputError('mc_disconnect', parsed.error);
  const rawRecord = isRecord(rawArgs) ? rawArgs : {};
  const force = rawRecord['force'];
  if (force !== undefined && typeof force !== 'boolean') {
    throw new AgentError(CODES.INVALID_ARGS, 'mc_disconnect force: expected boolean', {
      tool: 'mc_disconnect',
    });
  }
  return {
    ...(parsed.data.keepClient !== undefined ? { keepClient: parsed.data.keepClient } : {}),
    ...(force === true ? { force: true } : {}),
  };
}

function copyJsonField(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined) return;
  try {
    const text = JSON.stringify(value);
    target[key] = JSON.parse(text) as unknown;
  } catch {
    // Optional non-serializable routing details are dropped from the summary.
  }
}

function summarizeConnectResult(result: ConnectResult): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    ok: true,
    connected: true,
    reused: result.reused,
    identity: result.identity,
    scopeKey: result.scopeKey,
    mode: result.mode,
    backend: result.backend,
    host: result.host,
    port: result.port,
    username: result.username,
    connectedAt: result.connectedAt,
  };
  if (result.owner !== undefined) summary['owner'] = result.owner;
  if (result.fromCache === true) summary['fromCache'] = true;
  copyJsonField(summary, 'probe', result.probe);
  copyJsonField(summary, 'decision', result.decision);
  return summary;
}

function summarizeDisconnectResult(result: DisconnectResult): Record<string, unknown> {
  return {
    ok: result.ok,
    disconnected: result.disconnected,
    wasConnected: result.wasConnected,
    ...(result.mode !== undefined ? { mode: result.mode } : {}),
    ...(result.backend !== undefined ? { backend: result.backend } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
}

function jsonSafeRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  try {
    const text = JSON.stringify(value);
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? { ...parsed } : {};
  } catch {
    return {};
  }
}

function wrapToolResult(summary: Record<string, unknown>): ToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(summary) }],
    structured: summary,
  };
}

function notConnectedError(rawName: string): AgentError {
  return new AgentError(CODES.NOT_CONNECTED, 'No active game session; call mc_connect first.', {
    tool: rawName,
  });
}

function enforceToolAudience(
  definition: { readonly audiences: readonly ToolAudience[] },
  ctx: ToolCallContext,
  rawName: string,
): void {
  const audience = ctx.audience ?? ctx.caller?.audience;
  if (audience === undefined || definition.audiences.includes(audience)) return;
  const tool = `mc_${normalizeToolName(rawName)}`;
  throw new AgentError(
    TOOL_ERROR_CODES.AUDIENCE_FORBIDDEN,
    `${tool} is not available to audience "${audience}"`,
    { tool, audience, allowedAudiences: [...definition.audiences] },
  );
}

const ALWAYS_INJECT_AWARENESS_TOOLS = new Set(['status', 'observe', 'zone']);
const CONDITIONAL_INJECT_AWARENESS_TOOLS = new Set(['goto', 'move', 'dig', 'attack', 'use', 'search', 'get']);

interface NearbyDropNotice {
  readonly entityId: number;
  readonly item: string;
  readonly zhName?: string;
  readonly count: number;
  readonly position: Vec3;
  readonly distance: number;
  readonly inWater?: boolean;
  readonly inLava?: boolean;
}

type EnrichedAwarenessSummary = ZoneAwarenessSummary & {
  readonly nearbyDrops?: readonly NearbyDropNotice[];
};

function extractPosFromUnknown(value: unknown): Vec3 | undefined {
  if (!isRecord(value)) return undefined;
  const readDirect = (obj: unknown): Vec3 | undefined => {
    if (!isRecord(obj)) return undefined;
    const x = obj['x'];
    const y = obj['y'];
    const z = obj['z'];
    if (typeof x === 'number' && typeof y === 'number' && typeof z === 'number'
      && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    }
    return undefined;
  };
  return readDirect(value['position'])
    ?? readDirect(isRecord(value['state']) ? value['state']['position'] : undefined)
    ?? readDirect(isRecord(value['result']) ? value['result']['position'] : undefined);
}

function readNearbyDropNotices(backend: unknown, radius = 16, limit = 8): readonly NearbyDropNotice[] {
  if (!isRecord(backend) || typeof backend['nearbyDrops'] !== 'function') return [];
  try {
    const raw = (backend['nearbyDrops'] as (args?: Record<string, unknown>) => unknown).call(backend, { radius, limit });
    if (!isRecord(raw) || !Array.isArray(raw['drops'])) return [];
    const out: NearbyDropNotice[] = [];
    for (const entry of raw['drops']) {
      if (!isRecord(entry) || !isRecord(entry['position'])) continue;
      const entityId = typeof entry['entityId'] === 'number' ? entry['entityId'] : Number.NaN;
      const px = Number(entry['position']['x']);
      const py = Number(entry['position']['y']);
      const pz = Number(entry['position']['z']);
      if (!Number.isFinite(entityId) || ![px, py, pz].every(Number.isFinite)) continue;
      const item = typeof entry['item'] === 'string' && entry['item'] !== '' ? entry['item'] : 'item';
      const zhName = typeof entry['zhName'] === 'string' && entry['zhName'] !== '' ? entry['zhName'] : undefined;
      const count = typeof entry['count'] === 'number' && Number.isFinite(entry['count']) ? Math.max(1, Math.floor(entry['count'])) : 1;
      const distance = typeof entry['distance'] === 'number' && Number.isFinite(entry['distance']) ? entry['distance'] : 0;
      out.push({
        entityId,
        item,
        ...(zhName !== undefined ? { zhName } : {}),
        count,
        position: { x: Math.round(px * 10) / 10, y: Math.round(py * 10) / 10, z: Math.round(pz * 10) / 10 },
        distance,
        ...(entry['inWater'] === true ? { inWater: true } : {}),
        ...(entry['inLava'] === true ? { inLava: true } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function hasAnyAwarenessContent(summary: EnrichedAwarenessSummary, alwaysInclude: boolean): boolean {
  if (
    summary.warnings.length > 0
    || summary.currentZones.length > 0
    || summary.nearbySigns.length > 0
    || (summary.nearbyDrops !== undefined && summary.nearbyDrops.length > 0)
  ) {
    return true;
  }
  return alwaysInclude && (summary.nearbyZones.length > 0 || summary.recommendedMineZone !== undefined);
}

function injectAwarenessIntoToolResult(
  result: ToolCallResult,
  awareness: EnrichedAwarenessSummary,
): ToolCallResult {
  const hasImage = result.content.some((block) => block.type === 'image');
  const nextStructured = isRecord(result.structured)
    ? { ...result.structured, _awareness: awareness }
    : result.structured;
  if (hasImage) {
    return {
      ...result,
      ...(nextStructured !== undefined ? { structured: nextStructured } : {}),
    };
  }
  const nextContent = result.content.map((block, index) => {
    if (index !== 0 || block.type !== 'text') return block;
    try {
      const parsed: unknown = JSON.parse(block.text);
      if (isRecord(parsed)) {
        return { type: 'text' as const, text: JSON.stringify({ ...parsed, _awareness: awareness }) };
      }
    } catch {
      // Non-JSON text block: append a concise awareness line instead.
      const lines: string[] = [];
      for (const w of awareness.warnings) lines.push(w);
      for (const s of awareness.nearbySigns.slice(0, 3)) {
        lines.push(`告示牌 (${s.position.x},${s.position.y},${s.position.z}): 「${s.text}」 (${s.rule})`);
      }
      if (lines.length > 0) {
        return { type: 'text' as const, text: `${block.text}\n[世界感知提示] ${lines.join(' | ')}` };
      }
    }
    return block;
  });
  return {
    ...result,
    content: nextContent,
    ...(nextStructured !== undefined ? { structured: nextStructured } : {}),
  };
}

/**
 * Builds the dynamic `toolRuntime` service for the HTTP app server.
 * Automatically injects compact `_awareness` context (nearby signs, active/
 * passive zone rules, recommended mine zone, safety warnings) into key tool
 * outputs so even smaller LLMs always stay aware of world rules.
 */
export function createDynamicToolRuntime(
  getManager: () => SessionManager | null,
  options: { readonly onOutgoingChat?: (message: string) => void } = {},
): Pick<ToolRuntime, 'invoke'> {
  return {
    async invoke(
      name: string,
      rawArgs?: unknown,
      ctx: ToolCallContext = {},
    ): Promise<ToolCallResult> {
      const shortName = normalizeToolName(name);
      const manager = getManager();
      if (shortName === 'connect' || shortName === 'disconnect') {
        if (manager === null) throw notConnectedError(name);
        if (shortName === 'connect') {
          enforceToolAudience(connectTool, ctx, name);
          const result = await manager.connect(parseConnectArgs(rawArgs));
          return wrapToolResult(jsonSafeRecord(summarizeConnectResult(result)));
        }
        enforceToolAudience(disconnectTool, ctx, name);
        const result = await manager.disconnect(parseDisconnectArgs(rawArgs));
        return wrapToolResult(jsonSafeRecord(summarizeDisconnectResult(result)));
      }

      const active = manager?.current() ?? null;
      if (active === null) {
        if (shortName === 'status') {
          if (manager === null) throw notConnectedError(name);
          return wrapToolResult(jsonSafeRecord(await manager.status()));
        }
        throw notConnectedError(name);
      }

      const audience: ToolAudience = ctx.audience ?? ctx.caller?.audience ?? 'worker';
      let result = await active.runtime.invokeTool(shortName, rawArgs, {
        audience,
        ...(ctx.caller !== undefined ? { caller: ctx.caller } : {}),
        ...(ctx.traceId !== undefined ? { traceId: ctx.traceId } : {}),
        ...(ctx.deadlineMs !== undefined ? { deadlineMs: ctx.deadlineMs } : {}),
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      if (shortName === 'chat' && options.onOutgoingChat !== undefined && isRecord(rawArgs)) {
        try {
          const message = typeof rawArgs['message'] === 'string'
            ? rawArgs['message']
            : normalizeChatArgs(rawArgs).message;
          options.onOutgoingChat(message);
        } catch {
          // Echo suppression is best-effort; the chat itself already succeeded.
        }
      }
      const alwaysInject = ALWAYS_INJECT_AWARENESS_TOOLS.has(shortName);
      if (alwaysInject || CONDITIONAL_INJECT_AWARENESS_TOOLS.has(shortName)) {
        try {
          const origin = extractPosFromUnknown(result.structured)
            ?? extractPosFromUnknown(active.runtime.protocolPerceptionBridge?.latestSnapshot()?.state);
          const baseAwareness = active.runtime.zoneManager.buildAwarenessSummary(origin);
          const nearbyDrops = readNearbyDropNotices(active.runtime.backend, 16, 8);
          let awareness: EnrichedAwarenessSummary = baseAwareness;
          if (nearbyDrops.length > 0) {
            const totalItems = nearbyDrops.reduce((sum, d) => sum + d.count, 0);
            const preview = nearbyDrops
              .slice(0, 3)
              .map((d) => `${d.zhName ?? d.item}x${d.count}(${d.distance}m)`)
              .join('、');
            const dropHint = `附近地面有 ${totalItems} 个掉落物（${preview}），可直接调用 mc_get({ from: "drops" }) 一键拾取！`;
            awareness = {
              ...baseAwareness,
              nearbyDrops,
              warnings: [...baseAwareness.warnings, dropHint],
            };
          }
          if (hasAnyAwarenessContent(awareness, alwaysInject)) {
            result = injectAwarenessIntoToolResult(result, awareness);
          }
        } catch {
          // Awareness injection must never fail the underlying tool call.
        }
      }
      return result;
    },
  };
}

export interface AppWiringDeps {
  readonly core: ProcessCore;
  readonly companion: CompanionRuntime;
  readonly manager: SessionManager;
  readonly logger: LoggerPort;
  readonly version: string;
  readonly webRoot?: string;
  readonly ownerIdentity?: string;
  readonly shutdown: () => void;
  readonly reloadRuntime: (reason: string) => Promise<SessionRuntimeReloadResult>;
  readonly getHotReloadStatus?: () => HotReloadStatusSnapshot;
  readonly requestProcessRestart?: (reason: string) => Promise<void>;
}

function hotSwapPrototypeMethods(instance: unknown, ctor: unknown): void {
  if ((typeof instance !== 'object' && typeof instance !== 'function') || instance === null || typeof ctor !== 'function') return;
  const proto = Object.getPrototypeOf(instance) as object | null;
  const freshProto = (ctor as { prototype?: object }).prototype ?? null;
  if (proto === null || freshProto === null || proto === Object.prototype) return;
  for (const name of Object.getOwnPropertyNames(freshProto)) {
    if (name === 'constructor') continue;
    const desc = Object.getOwnPropertyDescriptor(freshProto, name);
    if (desc !== undefined) Object.defineProperty(proto, name, desc);
  }
}

/**
 * Process-core memory service instances outlive SessionRuntime hot reloads.
 * Refresh their method tables from this fresh module graph (RagEngine uses JS
 * #private fields so it is deliberately left untouched; MemoryHub.search
 * pre-filters family-scoped documents itself).
 */
export function refreshMemoryDomainMethods(memory: MemoryModule | null): boolean {
  if (memory === null) return false;
  hotSwapPrototypeMethods(memory.hub, MemoryHub);
  hotSwapPrototypeMethods(memory.world, WorldMemory);
  hotSwapPrototypeMethods(memory.experience, ExperienceMemory);
  hotSwapPrototypeMethods(memory.learning, TaskLearning);
  hotSwapPrototypeMethods(memory.episodes, EpisodeMemory);
  hotSwapPrototypeMethods(memory.incidents, IncidentMemory);
  hotSwapPrototypeMethods(memory.chests, ChestMemory);
  return true;
}

/**
 * Refreshes built-in preset categories and manifests on the long-lived
 * `ProcessCore.presetRegistry` from this freshly loaded module graph.
 */
export function refreshBuiltinPresets(core: ProcessCore): boolean {
  refreshMemoryDomainMethods(core.memory);
  if (core.presetRegistry === null) return false;
  core.presetRegistry.reloadBuiltins(BUILTIN_CATEGORIES, BUILTIN_PRESETS);
  return true;
}

const MCP_PLAYBOOK_INSTRUCTIONS = [
  '【MinecraftAgentMux 使用指南 — 所有模型必读】',
  '1. 连接与起步：先调用 mc_status 确认是否在线、当前坐标与背包状态（返回里的 memoryBriefing 会自动附上历史继承简报；也可直接调 mc_memory({ action: "briefing" }) 获取完整简报：基地/工作台/熔炉/箱子坐标、历史经验、危险点、矿区与自定义预设）。未连接时才调用 mc_connect。任务完成后不要调用 mc_disconnect（除非玩家明确要求退出）。',
  '1.5 记忆与经验继承（mc_memory，跨重连、跨 bot 共享，不受 worldId 变化影响）：',
  '   - 接手新任务前先查经验：mc_memory({ action: "search", query: "铁镐 NO_PATH  drowning" })（中英文与工具名均可）；action:"context_pack" 返回分组上下文。',
  '   - 主动沉淀：记住坐标/箱子/路线/危险点用 mc_memory({ action: "remember", category: "station|base|mine|hazard|route|tip", key, value, note, pos })；总结可复用教训用 mc_memory({ action: "remember_experience", task, summary, lessons, tags, tools, global: false })（跨服通用技巧传 global:true）。',
  '   - 可复用的多步脚本流程：用 mc_survival({ action: "save", preset: { name: "mc_survival_xxx", category: "survival", description, implementation: { kind: "sandbox", language: "javascript", apiVersion: 1, source }, paramsSchema: { type: "object", properties: {} } } }) 保存，后续同服任何会话都能直接执行。',
  '2. 阅读自动注入的 _awareness：mc_status / mc_observe / mc_goto / mc_dig / mc_attack / mc_zone 等返回结果中会自动附带 _awareness 字段，包含：',
  '   - nearbySigns：附近自动读取的告示牌原文与规则（例如“这是农场 闲人勿进”→ 自动标记为禁入农场 allowEnter=false，严禁进入、破坏或拿取）。',
  '   - nearbyDrops：附近地面掉落物清单（物品名、数量、精确坐标、距离）——不用自己盲找！',
  '   - currentZones / nearbyZones：当前及附近被动发现或主动标记的区域与权限。',
  '   - recommendedMineZone：推荐的已标记矿区及矿井深度进度。',
  '   - warnings：直接行动提醒。每次行动前务必先看 _awareness！',
  '3. 掉落物查看与一键拾取（不要手动盲走寻路去捡！）：',
  '   - 查看附近所有掉落物坐标：mc_observe({ action: "drops", radius: 16 })（mc_observe 默认 scene 和 _awareness.nearbyDrops 也会自动列出）。',
  '   - 一键拾取附近全部安全掉落物：mc_get({ from: "drops", radius: 16 })；只捡指定物品：mc_get({ from: "drops", item: "pine_log", count: 4 })。',
  '   - 挖单格并自动捡起掉落物：mc_dig({ target: { kind: "block", x, y, z } })（默认自动换对应采集工具并拾取掉落物，传 allowDrop:true 才不捡）。',
  '4. 砍树与够不到的高段树干（自动垫脚上树 + 安全拆柱下来）：',
  '   - 砍树首选一键预设（支持原版与模组树，如松木 pine_log，自动避开玩家房屋，高段树干自动垫土/圆石/木板上去砍完再拆柱安全下来并捡完掉落物）：',
  '     mc_survival({ preset: "mc_survival_chop_tree", args: { logCount: 16 } })。',
  '   - 手动垫脚上高处：可用 mc_goto({ target: { kind: "position", x, y, z }, allowPlace: true })（支持自动垂直垫脚），或手持泥土/圆石/木板后对脚下正下方方块顶面调用 mc_use({ target: { kind: "block", x, y: feetY - 1, z, face: "up" } })，系统会自动起跳并在脚下垫高一格。',
  '5. 区域标记与保护规则（mc_zone）：',
  '   - 查看所有区域与告示牌：mc_zone({ action: "list" })；立即扫描附近建筑与告示牌：mc_zone({ action: "scan" })。',
  '   - 公共建筑（如出生点房子）：mc_zone({ action: "mark", kind: "public_building", label: "出生点公共屋", radius: 8, bufferRadius: 24 })。公共建筑内可以交互使用、拿取/储存物资、摆放工具方块（工作台/熔炉/箱子/火把/床），但禁止破坏建筑，且周边 24 格内禁止挖矿，采矿请远离！',
  '   - 矿区（持续挖深矿井，避免满地图坑）：mc_zone({ action: "mark", kind: "mine", label: "一号矿区", radius: 8, mineShaft: { direction: "north", targetY: -54 } })；查询下一步阶梯矿井计划：mc_zone({ action: "mining_plan" })；直接持续挖深矿井：mc_survival({ preset: "mc_survival_mine_shaft", args: { steps: 12, targetY: -54 }, background: true })。',
  '   - 玩家建筑（player_build，系统会自动被动发现）与禁入区（allowEnter=false，如告示牌写“闲人勿进/禁止进入”）：严禁进入（如禁入）、严禁破坏、严禁私拿箱子、严禁在周边禁采区挖矿。',
  '   - 行动前自检：mc_zone({ action: "check", checkAction: "mine" | "enter" | "break" | "place_utility" | "take", position: { x, y, z } })。',
  '6. 常用工具分工速查：',
  '   - 观察世界：mc_observe({ action: "scene" | "state" | "entities" | "drops" | "blocks" | "hotspots" | "map_image" | "drone_image" })。查附近生物/敌对怪用 action:"entities"（按距离排序）；寻路卡住或地形不明时优先用 action:"drone_image" 看四视图与剖切图。',
  '   - 移动：单次到达用 mc_goto（支持 position / block / entity / place / waypoint，需垫高时传 allowPlace:true），跟随目标用 mc_follow，短步微调用 mc_move，取消运行中任务用 mc_stop。',
  '   - 找物与拿取：地上掉落物用 mc_get({ from: "drops" })；箱子物资先 mc_search({ item: "iron_ingot" }) 拿到结果 id，再 mc_get({ id, count }) 精准拿取。',
  '   - 合成与烧炼：mc_craft 默认 mode:"plan" 查看方案（自动优先低浪费配方并遵循 recipeIndex），确认后传 mode:"execute" 执行；烧炼用 mc_smelt({ action: "plan" | "start" | "status" | "collect", input: "raw_iron" })。',
  '   - 方块/物品/界面：mc_dig（自动走近目标+换对应工具+拾取掉落物）、mc_use（右键使用/放置/脚下垫高）、mc_attack（攻击实体）、mc_inventory（summary/list/equip/eat 自动选食物/drop）、mc_screen + mc_click（操作容器；mc_click({mode:"close"}) 关闭界面）。',
  '   - 多步采集/砍树/挖矿/长任务：优先用 mc_survival（内置 mc_survival_chop_tree、mc_survival_iron、mc_survival_mine_shaft，或传自定义 async script + background:true），通过 mc_survival({ action: "status", taskId }) 查进度。',
].join('\n');

function roundCoord(value: unknown, digits = 1): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value * (digits === 1 ? 10 : 100)) / (digits === 1 ? 10 : 100)
    : null;
}

async function buildLiveSnapshotPayload(
  active: ReturnType<SessionManager['current']>,
  companion: CompanionRuntime,
  audience: string,
): Promise<Record<string, unknown>> {
  let summary: Record<string, unknown> | null = null;
  try {
    summary = companion.companion.summary() as unknown as Record<string, unknown>;
  } catch {
    // summary is best-effort
  }
  const posture = typeof summary?.['posture'] === 'string' ? summary['posture'] : null;
  const workerSummary = isRecord(summary?.['worker']) ? summary['worker'] as Record<string, unknown> : null;
  const workerBrief = workerSummary !== null
    ? {
        status: workerSummary['status'] ?? null,
        ...(workerSummary['taskId'] ? { taskId: workerSummary['taskId'] } : {}),
      }
    : null;
  const common = {
    online: active !== null,
    posture,
    layerState: summary?.['state'] ?? null,
    pendingDirectives: typeof summary?.['pendingDirectives'] === 'number' ? summary['pendingDirectives'] : 0,
    worker: workerBrief,
  };
  if (active === null) return { ...common, inWorld: false };

  const rawStateFn = (active.runtime.backend as { state?: unknown } | null)?.state;
  let st: Record<string, unknown> | null = null;
  if (typeof rawStateFn === 'function') {
    try {
      const raw = await Promise.race([
        Promise.resolve((rawStateFn as () => unknown).call(active.runtime.backend)),
        new Promise<null>((resolve) => {
          const t = setTimeout(() => { resolve(null); }, 80);
          t.unref();
        }),
      ]);
      if (isRecord(raw)) st = raw;
    } catch {
      // fall through with offline partial snapshot
    }
  }
  if (st === null) return { ...common, inWorld: false };

  const posRec = isRecord(st['position']) ? st['position'] : null;
  const pos = posRec !== null
    ? { x: roundCoord(posRec['x']) ?? 0, y: roundCoord(posRec['y']) ?? 0, z: roundCoord(posRec['z']) ?? 0 }
    : null;
  const heldRaw = isRecord(st['heldItem']) ? st['heldItem'] : null;
  let held: Record<string, unknown> | null = null;
  if (heldRaw !== null && typeof heldRaw['name'] === 'string') {
    const maxDur = typeof heldRaw['maxDurability'] === 'number' ? heldRaw['maxDurability'] : null;
    const usedDur = typeof heldRaw['durabilityUsed'] === 'number' ? heldRaw['durabilityUsed'] : 0;
    held = {
      name: heldRaw['zhName'] ?? heldRaw['name'],
      id: heldRaw['name'],
      count: heldRaw['count'] ?? 1,
      ...(maxDur !== null ? { durabilityLeft: maxDur - usedDur, maxDurability: maxDur } : {}),
    };
  }

  const threats: { name: string; distance: number }[] = [];
  if (pos !== null) {
    try {
      const snap = active.runtime.captureDroneSnapshot({ radius: 12, yBelow: 4, yAbove: 6 });
      for (const e of snap?.entities ?? []) {
        if (e.isHostile !== true) continue;
        const d = Math.hypot(e.x - pos.x, e.y - pos.y, e.z - pos.z);
        if (d <= 14) threats.push({ name: e.name, distance: Math.round(d * 10) / 10 });
      }
      threats.sort((a, b) => a.distance - b.distance);
    } catch {
      // threat scan optional
    }
  }

  let zoneWarnings: string[] = [];
  const currentZones: { label: string; kind: string; relation: string }[] = [];
  if (pos !== null) {
    try {
      const awareness = active.runtime.zoneManager.buildAwarenessSummary(pos);
      zoneWarnings = awareness.warnings.slice(0, 3).map((w) => w.slice(0, 120));
      for (const z of awareness.currentZones.slice(0, 3)) {
        currentZones.push({ label: z.label, kind: z.kind, relation: z.relation });
      }
    } catch {
      // zone awareness optional
    }
  }

  return {
    ...common,
    inWorld: st['inWorld'] === true,
    dead: st['dead'] === true,
    dimension: st['dimension'] ?? null,
    position: pos,
    blockPosition: isRecord(st['blockPosition']) ? st['blockPosition'] : null,
    health: typeof st['health'] === 'number' ? Math.round(st['health'] * 10) / 10 : null,
    food: st['food'] ?? null,
    oxygen: st['oxygen'] ?? null,
    inWater: st['inWater'] === true,
    headInWater: st['headInWater'] === true,
    onGround: st['onGround'] ?? null,
    isDay: isRecord(st['time']) ? st['time']['isDay'] : null,
    raining: isRecord(st['weather']) ? st['weather']['isRaining'] : null,
    held,
    threats: threats.slice(0, 4),
    zoneWarnings,
    currentZones: audience === 'worker' || currentZones.length > 0 ? currentZones : [],
  };
}

/**
 * Constructs all request-bound `AppServerServices` fresh from the current
 * module graph. Safe to invoke on startup and on every hot reload.
 */
export function buildAppWiringServices(deps: AppWiringDeps): AppServerServices {
  const { core, companion, manager, logger, version } = deps;

  const staticRegistry = createStaticToolRegistry();
  if (core.presetRegistry !== null) {
    for (const definition of createDomainToolDefinitionsFromRegistry(core.presetRegistry)) {
      staticRegistry.register(definition);
    }
  }
  const toolRuntime = createDynamicToolRuntime(
    (): SessionManager => manager,
    { onOutgoingChat: (message: string): void => { companion.companion.noteOutgoingChat(message); } },
  );

  const dynamicContext: LayerContextPackBuilder = async (query): Promise<ContextPacket> => {
    const broker = manager.current()?.runtime.contextBroker;
    if (broker === undefined) {
      throw new AgentError(CODES.NOT_CONNECTED, 'No active game session context');
    }
    return await broker.build({
      audience: query.audience,
      ...(query.query !== undefined ? { query: query.query } : {}),
      ...(query.scope !== undefined ? { scope: query.scope } : {}),
    });
  };

  const liveCache = new Map<string, { at: number; value: Record<string, unknown> }>();
  const liveSnapshotProvider: NonNullable<LayerApiServices['liveSnapshot']> = async (query) => {
    const cached = liveCache.get(query.audience);
    if (cached !== undefined && Date.now() - cached.at < 1000) return cached.value;
    const value = await buildLiveSnapshotPayload(manager.current(), companion, query.audience);
    liveCache.set(query.audience, { at: Date.now(), value });
    return value;
  };

  const layerServices: LayerApiServices = {
    ...companion.layerServices({
      context: dynamicContext,
      identity: () => manager.current()?.identity ?? null,
      ...(core.presetRegistry !== null ? { presets: core.presetRegistry } : {}),
      clock: core.platform.clock,
      logger,
      stream: { heartbeatMs: 15_000 },
    }),
    liveSnapshot: liveSnapshotProvider,
  };

  const makeFallbackZones = async (scopeKey: string): Promise<ZoneManager> => {
    const fallback = createZoneManager({
      clock: core.platform.clock,
      atlas: core.atlasRepository,
      scopeKey,
      logger,
    });
    await fallback.hydrateFromAtlas();
    return fallback;
  };

  const mapServices: MapApiServices = {
    clock: core.platform.clock,
    logger,
    ...(core.atlasRepository !== null ? { atlas: core.atlasRepository } : {}),
    getMapService: () => manager.current()?.runtime.mapService,
    session: {
      currentScope: () => manager.current()?.identity ?? null,
      identity: () => manager.current()?.identity ?? null,
    },
    listScopes: () => {
      const active = manager.current();
      return active === null ? [] : [active.scopeKey];
    },
    refresh: {
      refresh: async () => {
        const runtime = manager.current()?.runtime;
        if (runtime === undefined) {
          return { accepted: false, reason: 'NO_ACTIVE_SESSION', message: 'No active session perception bridge to refresh' };
        }
        const bridge = runtime.protocolPerceptionBridge;
        if (bridge !== null) await bridge.refresh();
        const scanned = runtime.refreshSurfaceMap();
        const zoneScan = await runtime.scanZones({ radius: 18 }).catch(() => null);
        return {
          accepted: true,
          message: scanned > 0
            ? `Refreshed surface map (${String(scanned)} cells)${zoneScan !== null ? ` & scanned zones (${String(zoneScan.totalZones)} total)` : ''}`
            : 'Protocol perception refreshed',
        };
      },
    },
    zones: {
      listZones: async (scopeKey) => {
        const active = manager.current();
        if (active?.scopeKey === scopeKey) return active.runtime.zoneManager.listZones();
        return (await makeFallbackZones(scopeKey)).listZones();
      },
      markZone: async (scopeKey, input) => {
        const active = manager.current();
        if (active?.scopeKey === scopeKey) return await active.runtime.zoneManager.markZone(input);
        return await (await makeFallbackZones(scopeKey)).markZone(input);
      },
      updateZone: async (scopeKey, id, patch) => {
        const active = manager.current();
        if (active?.scopeKey === scopeKey) return await active.runtime.zoneManager.updateZone(id, patch);
        return await (await makeFallbackZones(scopeKey)).updateZone(id, patch);
      },
      deleteZone: async (scopeKey, id) => {
        const active = manager.current();
        if (active?.scopeKey === scopeKey) return await active.runtime.zoneManager.deleteZone(id);
        return await (await makeFallbackZones(scopeKey)).deleteZone(id);
      },
      scanZones: async (scopeKey, scanOptions) => {
        const active = manager.current();
        if (active?.scopeKey !== scopeKey) {
          throw new AgentError(CODES.NOT_CONNECTED, 'Passive zone scan requires an active session in this scope');
        }
        return await active.runtime.scanZones(scanOptions);
      },
      listSigns: async (scopeKey) => {
        const active = manager.current();
        if (active?.scopeKey === scopeKey) return active.runtime.zoneManager.listSigns();
        return (await makeFallbackZones(scopeKey)).listSigns();
      },
    },
  };

  const resolveCaller: AppCallerResolver = () => {
    const active = manager.current();
    return active === null ? {} : { session: active.identity };
  };

  const droneServices: DroneApiServices = {
    getRecorder: () => manager.current()?.runtime.droneRecorder ?? null,
    captureLive: (captureOptions) => manager.current()?.runtime.captureDroneSnapshot(captureOptions) ?? null,
  };

  return {
    toolRuntime,
    toolRegistry: staticRegistry,
    getToolRegistry: () => manager.current()?.runtime.toolRegistry ?? staticRegistry,
    map: mapServices,
    layer: layerServices,
    drone: droneServices,
    build: async (input, signal) => {
      const active = manager.current();
      const building = active?.runtime.buildingService;
      if (active === null || building === null || building === undefined) {
        throw new AgentError(CODES.NOT_CONNECTED, 'No active session building service');
      }
      return await building.handle(input, {
        identity: active.identity,
        ...(signal !== undefined ? { signal } : {}),
      });
    },
    idle: async (input) => {
      const active = manager.current();
      const idleController = active?.runtime.idleController;
      if (idleController === null || idleController === undefined) {
        return { ok: false, error: 'NO_ACTIVE_SESSION' };
      }
      return await idleController.handle(input);
    },
    session: manager.bindServerHooks(),
    status: () => manager.status(),
    logger,
    mcp: {
      enabled: true,
      audience: 'admin',
      serverName: 'minecraft-agent-mux',
      serverVersion: version,
      instructions: MCP_PLAYBOOK_INSTRUCTIONS,
    },
    resolveCaller,
    shutdown: deps.shutdown,
    reloadRuntime: deps.reloadRuntime,
    ...(deps.getHotReloadStatus !== undefined ? { getHotReloadStatus: deps.getHotReloadStatus } : {}),
    ...(deps.requestProcessRestart !== undefined ? { requestProcessRestart: deps.requestProcessRestart } : {}),
    ...(deps.webRoot !== undefined ? { webRoot: deps.webRoot } : {}),
    ...(deps.ownerIdentity !== undefined ? { ownerIdentity: deps.ownerIdentity } : {}),
    version,
  };
}
