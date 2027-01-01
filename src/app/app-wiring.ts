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
  projectZoneHotspotForActor,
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

const MCP_WORKER_PLAYBOOK = [
  '【MinecraftAgentMux 工具规则（执行端 worker/plugin 适用）】',
  '0. 若宿主已注入 DSH 陪伴插件角色指南（Worker/Chat 指南、mc_worker_report/mc_worker_ack 规则），角色分工与汇报规则以该指南为准；本指南只补充游戏 MCP 工具的用法。',
  '1. 查状态分工（别查错工具）：',
  '   - mc_status 只查连接状态（是否在线、服务器地址、能力、后台导航状态），**不返回坐标、血量或背包**；要看坐标/血量/饱食/主手/周围生物，用 mc_observe（默认 action:"scene"）。',
  '   - 未连接才调 mc_connect（参数 host、port 或 hostPort）；不要在任务结束时调 mc_disconnect（除非主人明确要退出）。',
  '   - 口渴与营养直接看 mc_observe 返回的 modVitals：thirst 是口渴值（满分 20，满值不缺水）、quenched 是解渴值；nutrition.values 是动态营养五项（蛋白质/碳水/脂肪/维/矿），nutrition.status 为 MALNOURISHED 时单啃面包没用，要吃肉补蛋白/脂肪、吃蔬菜水果补维/矿。',
  '2. 先看返回里的 _awareness（mc_observe/mc_goto/mc_dig/mc_attack 等会自动附带）：',
  '   - warnings（行动警告）、currentZones/nearbyZones（当前区域与权限）、nearbySigns（告示牌规则，如“闲人勿进”=禁入）、nearbyDrops（地上掉落物坐标）、recommendedMineZone（推荐矿区）。与警告冲突的动作先停一下。',
  '3. 视图体系与 RTS 全域审图（**核心能力，务必高频善用！**）：',
  '   - **RTS 3D 全域视图（强烈推荐，建造/规划/机械动力检查/远处复盘首选）**：`mc_observe({ action: "rts_image", ... })`！默认 atlas 数据源：**可以渲染已走过的任意区域（不受当前视距限制！直接传远处 `center`、`bounds` 或 `zone` 名称，或先调 `action:"explored_areas"` 查已记录区域）**；直接加载适配器 mod 传输的真实方块贴图，精准渲染**机械动力（水车/大水车/大小齿轮/传动轴/倾斜与水平传送带/石磨/压片机/搅拌器/工作盆/置物台/齿轮箱/漏斗/流体管道）等不规则结构与 3D 实体**！',
  '   - **灵活组合 RTS 参数把图看透**（绝不要只用一个默认角度盲干）：',
  '     * 旋转与俯仰：`preset:"rts_se"|"rts_sw"|"rts_ne"|"rts_nw"|"orbit_quad"(四向全景拼接)|"low_hero"(低角度透视审建筑立面)|"factory_inspect"|"top_down"|"front_n/s/e/w"`，或自由设 `yaw`(0..360)、`pitch`(-60..90)、`projection:"isometric"|"perspective"`。',
  '     * 缩放特写与全景：`radius`(4..96 格) 配 `zoom`(0.25..8)：例如 `zoom:2.5` 放大看齿轮啮合与机械动力接口，`radius:48, surfaceOnly:true` 看整个营地格局。',
  '     * 多维剔除与剖切：`hideLeaves:true`（去树冠看清林下建筑/农田）、`hideTrees:true`、`hideWater:true`/`waterOpacity:0.35`（看清水槽与河底）、`hideFoliage:true`（去杂草）、`hideRoof:true` 或 `cutawayY`（切屋顶看室内）、`sliceAxis:"x"|"z"`+`sliceMin`/`sliceMax`（竖切剖面）、`structuresOnly:true`（剔除自然地形，只留人工建筑/工作站/农田/机械动力）、`onlyBlocks:["create:*","water","chest","barrel"]`（单独隔离检查机械动力产线！）、`highlightBlocks:["torch","lantern"]`（检查布光）、`xrayBlocks`（透视）、`showGrid:true`（叠加世界坐标网格精确对齐）、`showZones:true`（叠加保护区红蓝框）。',
  '   - **精致 2D 区域地图**：`mc_observe({ action: "rts_image", terrainMode: "surface", radius: 64 })`（带真实方块贴图采样、NW→SE 地形浮雕阴影、水岸线、世界坐标刻度、指南针与比例尺），用于宏观选址、路线与多区域统筹。',
  '   - **近身四视图/纯文字三视图**：卡地形/找不到路/矿道堵死时用 `mc_observe({ action: "rts_image", sourceMode: "live", preset: "diagnostic_quad", radius: 10, useTextures: false })`（实时近身四格）；纯文字模型或 `[image unavailable]` 改用 `mc_observe({ action: "slices", radius: 10 })`。',
  '4. 拾取与找物：',
  '   - 捡地上掉落物用 mc_get({ from: "drops", radius: 16 })（全捡）或加 item/count 筛选；不要手动盲走一个个捡。',
  '   - 从箱子取物：先 mc_search({ item: "iron_ingot" }) 拿结果 id，再 mc_get({ id, count }) 精准拿取。',
  '5. 移动与交互：',
  '   - mc_goto 单次寻路到点/方块/坐标（target 如 {kind:"position",x,y,z} 或 {kind:"block",block:"crafting_table"}）；需自动垫方块/挖通时显式传 allowPlace:true / allowBreak:true；mc_goto 失败返回里的 nextToolCall 可直接照调。低血不会锁死寻路，残血也能直接 mc_goto 去食物箱/水源/安全屋回血或撤离（仍拦截岩浆/溺水/死亡）。无服务器 OP 权限时 /heal、/kill 会被拒绝，禁止反复尝试；回血优先 mc_inventory({action:"eat"}) 吃食物。',
  '   - mc_follow 持续跟随移动目标（不要反复 mc_goto 模拟）；mc_move 只用于短距离微调或上浮脱困（上浮示例：{forward:0,jump:true,allowWater:true,ticks:40}）。取消任务用 mc_stop（带 taskId 只停单个，不带全局停）。',
  '   - mc_dig 一次挖 1 格（自动走近、换工具、捡掉落）；mc_use 右键交互/垫方块；mc_attack 近战清怪首选（自动装剑/盾/甲、自动走近连打、冷却期自动举盾格挡，默认打20刀内直到击杀，传 entityId 或 type 即可）；容器先 mc_screen 看槽位再用 mc_click（快速转移 mode:"quick_move"，关窗 mode:"close"）。',
  '5b. 战斗与死亡纪律（必须遵守）：',
  '   - 有武器/盾牌/铁套时遇到近战怪（僵尸/骷髅/掠夺者等）优先反击清怪（mc_attack({entityId}) 或等系统自卫反击完成），禁止一挨打就跑路；只有血量 ≤5（2.5颗心）且无法压制、或遇到苦力怕贴脸/监守者等爆炸高危目标时才撤退回血。',
  '   - 死亡重生后禁止“改出生点/传送跑路逃避怪物”：先在出生点/箱子拿武器、盾牌、盔甲装备好，然后返回死亡点清理附近怪物并用 mc_get({from:"drops"}) 捡回掉落装备。',
  '   - 吃东西/喝水用 mc_inventory({ action: "eat" })；装备武器/盔甲用 mc_inventory({ action: "equip", item: "best_sword" 或 "best_armor" })。装水瓶：mc_use({ target: { kind: "block", x, y, z, face: "up", item: "glass_bottle" } })。',
  '6. 建筑、机械动力与农田审美铁律（**严禁把基地建成垃圾堆！**）：',
  '   - **三阶段 RTS 审图闭环（强制）**：开工前必看 `rts_image(hideLeaves:true, showGrid:true)` 规划统一地基标高与功能分区；施工中边建边用不同 `yaw`/`pitch`/`zoom`/`cutawayY` 核对对齐与外观；完工后必用 `preset:"orbit_quad"` 或对角 `rts_se`+`rts_nw` 与 `low_hero` 验收，发现浮空、溢水、歪斜、乱火把或材质打补丁立即返工！',
  '   - **整体规划与建筑美学**：先整平统一地基（或规整台阶梯田），清掉杂树碎坑，绝不在坑洼草坡上见缝插针堆方块；严控建材色板（2–3 种协调主材 + 1 种点缀，如「石砖基座 + 原木框架柱 + 统一树种木板内缩墙 + 楼梯/半砖挑檐坡屋顶」），严禁圆石/泥土/杂木胡乱混拼；立面要有框架凹凸与窗洞细节（拒绝火柴盒平墙），过道宽 ≥2 格、室内净高 ≥3 格；克制布光（用对称灯柱/灯笼或固定 5–6 格节律，严禁满地插满二三十根“火把蘑菇”）。',
  '   - **机械动力（Create）流水线工业美学**：',
  '     * 统一工业地台标高（石砖/安山砖/深板岩/木板工坊地板），所有动力干线、传送带与加工机器严格沿 X/Z 正交轴线成排对齐，**严禁石磨/齿轮箱/箱子高高低低悬空乱堆、严禁“意大利面条式”到处斜拉传动轴与齿轮箱**！',
  '     * 水车必须安置在**规整的石砖或木构水渠/动力槽**中（明确进水口、挡水框、排水渠，多水车同轴串联），通过干净的**地下动力沟槽或靠墙竖井**（善用安山/黄铜机壳包覆杂乱轴段）向地面工位供电；**严禁用丑陋的圆石乱块包水，更严禁水流外溢淹到工作区或农田**！',
  '     * 工艺流向一目了然（原料输入 → 加工工位 → 传送带/置物台 → 成品箱），留出 ≥2 格检修走道；建完后必用 `mc_observe({ action:"rts_image", onlyBlocks:["create:*","water","chest","barrel","hopper"], zoom:2.0, showGrid:true })` 专项检查产线整洁度！',
  '   - **工作方块区与农田美学（反面教材警示：严禁耕地、工作台、熔炉、水坑、齿轮、乱石混杂堆成一团！）**：',
  '     * **工作区与仓储**：工作台、熔炉/高炉/烟熏炉、分类箱柜、木桶、营火必须独立分区，靠墙排成整齐的工坊操作台（如熔炉墙 + 分类箱墙 + 中央工作台），严禁零散扔在草地泥坑里或悬空叠在机器顶上。',
  '     * **农田**：必须规划成**整块规整几何田畦**（如标准 9×9 单中心水源方田，或整齐对称的 4×8/5×9 条田/梯田），中心水源上方盖半砖或睡莲防踩踏，外围用原木/石砖/半砖收边、铺设整齐步道并配规律灯柱与储粮桶；**绝不允许把十几块耕地东抠一块西抠一块插在工作台、石堆和树根缝隙里**！',
  '7. 合成与烧炼：mc_craft 先 mode:"plan"（默认）看返回的 options/suggestedCall，再 mode:"execute"（可带 strategy 或 recipeIndex）执行；失败优先换 options 里的其他配方或补缺口，别对同一参数连刷。烧炼用 mc_smelt({ action:"plan"|"start"|"collect", input:"raw_iron" })。',
  '8. 多步长任务优先 mc_survival：砍树 preset:"mc_survival_chop_tree" args:{logCount:16}；挖铁 preset:"mc_survival_iron" args:{ironCount:32}；阶梯矿井 preset:"mc_survival_mine_shaft"。传 background:true 立即拿 taskId，之后用 { action:"status", taskId } 查进度（running 不等于完成）。',
  '9. 区域与保护：公共建筑可交互/放工具方块但禁破坏、周边禁挖矿；玩家建筑(player_build)与禁入区严禁破坏/私拿/硬闯。拿不准先用 mc_zone({ action:"check", checkAction:"mine"|"enter"|"break"|"take", position:{x,y,z} }) 自检。',
  '10. 记忆继承（mc_memory）：接手陌生任务先 action:"search"（配 query）查经验；存坐标用 action:"remember" 且坐标放 pos 字段；存经验用 action:"remember_experience"（task 与 summary 至少一个 + lessons/tags，失败传 outcome:"failed"/"blocked"）。只记稳定游戏规则/配方/技巧，绝不把工具临时 bug、报错或低血保护拦截写成永久结论；发现旧经验过时用 action:"forget_experience" 删除。',
].join('\n');

const MCP_CHAT_PLAYBOOK = [
  '【MinecraftAgentMux 对话层工具说明】你是只读观察与对外说话的层（游戏内动作由执行层完成）。',
  '- 游戏内说话：mc_chat({"message":"单行不超过256字"})。注意只在宿主对话里打字不会发到 Minecraft 聊天栏。',
  '- 查状态与全域看图：mc_observe 查坐标/血量/周围环境；需要远程查看已走过的任意基地/建筑/机械动力产线或给主人规划建议时，直接用 `mc_observe({"action":"rts_image","zone":"区域名","hideLeaves":true})`（不受视距限制、带真实贴图与 3D 机械结构）或 `mc_observe({"action":"rts_image","terrainMode":"surface","radius":64})`（浮雕+贴图 2D 地图）；mc_status 只查网络连接状态；mc_zone 查区域权限；mc_memory 查历史经验。',
  '- 若宿主已注入陪伴插件 Chat 指南：下动作指令用插件原生 mc_layers({"action":"directive",...})，并在布置建造/农田/机械动力任务时明确要求整洁规划与审美观；遵守说话对象判断规则。',
  '- 不主动挖矿/移动/合成，不用 mc_wait 空轮询；不自动 mc_connect/mc_disconnect（除非主人明确要求）。',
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

  const healthVal = typeof st['health'] === 'number' ? Math.round(st['health'] * 10) / 10 : null;
  if (healthVal !== null && healthVal > 0 && healthVal <= 10) {
    zoneWarnings.unshift(`残血 ${healthVal}/20：撤退回安全处用 mc_goto 加 emergencyEscape:true；无服务器权限时 /heal、/kill 无效，勿反复尝试`);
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
    nearbyWater: isRecord(st['nearbyWater']) ? st['nearbyWater'] : null,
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
    projectZoneHotspot: (record) => {
      const active = manager.current();
      return active?.scopeKey === record.scopeKey ? active.runtime.zoneManager.projectHotspot(record) : projectZoneHotspotForActor(record);
    },
    getAssetCache: () => manager.current()?.runtime.assetCache ?? null,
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
      instructions: MCP_WORKER_PLAYBOOK,
      instructionsByAudience: {
        worker: MCP_WORKER_PLAYBOOK,
        plugin: MCP_WORKER_PLAYBOOK,
        admin: MCP_WORKER_PLAYBOOK,
        chat: MCP_CHAT_PLAYBOOK,
      },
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
