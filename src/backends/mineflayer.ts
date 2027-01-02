/**
 * Strict TypeScript Mineflayer protocol-bot backend.
 *
 * Used for mode `mineflayer` (vanilla / Paper / Youer / etc.) and
 * `adapted:<id>` (server-side compatibility adapters). It never launches a
 * game client or JVM: it is a pure protocol bot talking to the server over TCP.
 *
 * High-level navigation (`goto`/`follow`/`mine`) is owned by
 * `src/modules/navigation` via `SessionBackendAdapter`; this class exposes
 * protocol lifecycle, world reads, actions, inventory/container/crafting and
 * `gameEvent` / `disconnected` EventEmitter streams directly.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import mineflayerImport from 'mineflayer';
import minecraftDataImport from 'minecraft-data';
import Vec3Import from 'vec3';
import type { LoggerPort } from '../ports/index.ts';
import { nodePlatform } from '../runtime/platform/node.ts';
import { AgentError, CODES } from '../shared/errors.ts';
import {
  doesBlockCollideOnPlacement,
  placementFootprint,
  playerOverlapsFootprint,
} from '../modules/building/index.ts';
import {
  DANGER_HEALTH,
  classifyHostile,
  isSolidBarrierBlock,
  sampleBarrierPositions,
} from '../modules/combat/index.ts';
import {
  applyModdedRegistry,
  clearDynamicLocalization,
  clearDynamicModdedMetadata,
  describeBlock,
  describeEntity,
  describeItem,
  fetchModdedRegistry,
  isAirBlockName,
  isDurabilityItem,
  isLavaBlockName,
  isLiquidBlockName,
  isOpenableBlock,
  isReplaceableBlock,
  isSneakPlaceTargetBlock,
  isStructureBlockName,
  materializeGridRecipe,
  normalizeItemName,
  planDigTool,
  setDynamicModdedMetadata,
  smeltingRecipesFor,
  type ModdedRegistryHandle,
  type ModdedRegistrySnapshot,
} from '../modules/knowledge/index.ts';
import {
  NAV_ENGINE,
  isWaterBlockName,
  surveyLoadedBlocks,
  type BlockSearchBotLike,
} from '../modules/navigation/index.ts';
import { isShorePickupCell, shoreCellSamples, type ShorePickupCell } from '../modules/navigation/shallow-water.ts';
import { normalizeBounds3D } from '../modules/perception/index.ts';
import { minecraftAngles, movement, slotClick, waitDuration } from './controls.ts';
import { CompatBlockStateCache } from './compat-block-state-cache.ts';
import {
  installKeepAliveWatchdog,
  installCraftingSlotTimeoutFix,
  installModdedBlockCompat,
  installProtocolDiagnostics,
  installRecipeDecoder,
  installVehiclePassengerReconcileFix,
  protocol767Packets,
  type KeepAliveWatchdogHandle,
  type ProtocolDiagnosticsHandle,
  type RecipeBypassControl,
} from './mineflayer-compat.ts';
import {
  asRecord,
  clampInt,
  errorMessage,
  finishWithin,
  flattenChat,
  isRecord,
  sleep,
  truncate,
  type UnknownRecord,
} from './util.ts';

interface Vec3Like {
  x: number;
  y: number;
  z: number;
  clone(): Vec3Like;
  floored(): Vec3Like;
  offset(dx: number, dy: number, dz: number): Vec3Like;
  plus(other: Vec3Like): Vec3Like;
  minus(other: Vec3Like): Vec3Like;
  scaled(scalar: number): Vec3Like;
  norm(): number;
  normalize(): Vec3Like;
  distanceTo(other: Vec3Like): number;
  equals(other: Vec3Like): boolean;
  toString(): string;
}

type Vec3Ctor = new (x: number, y: number, z: number) => Vec3Like;
const Vec3 = Vec3Import as unknown as Vec3Ctor;
const mineflayer = mineflayerImport as unknown as {
  createBot(options: UnknownRecord): MineflayerBotLike;
};

interface MineflayerClientLike {
  ended?: boolean;
  socket?: { destroy?: () => void };
  getMaxListeners?(): number;
  setMaxListeners?(n: number): unknown;
  on(event: string, listener: (...args: unknown[]) => void): void;
  once?(event: string, listener: (...args: unknown[]) => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
}

interface MineflayerBlockLike {
  name?: string;
  position: Vec3Like;
  stateId?: number;
  boundingBox?: string;
  shapes?: readonly (readonly number[])[];
  solid?: boolean;
  isAir?: boolean;
  properties?: UnknownRecord;
  _properties?: UnknownRecord;
  _mcAgentStateProperties?: Readonly<Record<string, string>>;
  getProperties?: () => UnknownRecord;
}

type TerrainBlockReader = (point: Vec3Like) => MineflayerBlockLike | null;

interface MineflayerItemLike {
  slot?: number;
  type: number;
  name?: string;
  displayName?: string;
  customName?: unknown;
  count: number;
  metadata?: number | null;
  stackSize?: number;
  maxDurability?: number;
  durabilityUsed?: number;
}

interface MineflayerEntityLike {
  id: number;
  name?: string;
  displayName?: string;
  type?: string;
  kind?: string;
  username?: string;
  player?: unknown;
  position: Vec3Like;
  velocity?: Vec3Like;
  yaw?: number;
  pitch?: number;
  height?: number;
  eyeHeight?: number;
  onGround?: boolean;
  isInWater?: boolean;
  isInLava?: boolean;
  health?: number;
  metadata?: UnknownRecord;
  effects?: Record<string, { id?: number; amplifier?: number; duration?: number } | undefined>;
  item?: unknown;
  itemStack?: unknown;
  getDroppedItem?: () => MineflayerItemLike | null;
}

interface MineflayerWindowLike {
  id?: number;
  type?: string;
  title?: unknown;
  slots?: (MineflayerItemLike | null | undefined)[];
  inventoryStart?: number;
  inventoryEnd?: number;
  selectedItem?: MineflayerItemLike | null;
  items?: () => MineflayerItemLike[];
  firstEmptySlotRange?: (start: number, end: number) => number | null;
}

interface MineflayerRecipeLike {
  requiresTable?: boolean;
  result?: { id?: number; count?: number; name?: string; displayName?: string };
  inShape?: unknown[];
  ingredients?: unknown[];
  delta?: { id: number; metadata?: number; count: number }[];
}

interface MineflayerRegistryLike {
  items?: Record<number, { id?: number; name?: string; displayName?: string } | undefined>;
  itemsByName?: Record<string, { id: number; name?: string; displayName?: string } | undefined>;
  blocksByName?: Record<string, { id: number; name?: string } | undefined>;
  blocksByStateId?: Record<number, { name?: string } | undefined>;
  recipes?: Record<number, MineflayerRecipeLike[] | undefined>;
}

interface MineflayerBotLike {
  _client: MineflayerClientLike;
  _mcAgentRecipeBypass?: RecipeBypassControl;
  _moddedRegistry?: {
    tools?: Readonly<Record<string, unknown>>;
    recipesByResult?: Readonly<Record<string, readonly {
      readonly id?: string;
      readonly result?: string;
      readonly resultCount?: number;
      readonly requiresTable?: boolean;
      readonly ingredients?: readonly { readonly choices?: readonly string[]; readonly count: number }[];
      readonly [key: string]: unknown;
    }[]>>;
    expandedRecipes?: ReadonlySet<unknown>;
    gridRecipeSources?: ModdedRegistryHandle['gridRecipeSources'];
  };
  version?: string;
  protocolVersion?: number;
  supportFeature?: (feature: string) => boolean;
  isAlive?: boolean;
  username?: string;
  entity?: MineflayerEntityLike;
  entities?: Record<string, MineflayerEntityLike | undefined>;
  players?: Record<string, { ping?: number } | undefined>;
  player?: { uuid?: string };
  health?: number;
  food?: number;
  foodSaturation?: number;
  oxygenLevel?: number;
  vehicle?: MineflayerEntityLike | null;
  experience?: { level?: number; points?: number; progress?: number };
  game?: {
    gameMode?: string;
    dimension?: string;
    difficulty?: string;
    hardcore?: boolean;
    serverBrand?: string;
    levelType?: string;
    serverViewDistance?: number;
  };
  time?: { age?: number; timeOfDay?: number; day?: number };
  isRaining?: boolean;
  thunderState?: number;
  heldItem?: MineflayerItemLike | null;
  quickBarSlot?: number;
  inventory?: MineflayerWindowLike;
  currentWindow?: MineflayerWindowLike | null;
  registry?: MineflayerRegistryLike;
  world?: {
    raycast?: (origin: Vec3Like, direction: Vec3Like, range: number) => { position?: Vec3Like; face?: number; intersect?: Vec3Like } | null;
    getColumn?: (chunkX: number, chunkZ: number) => unknown;
  };
  on(event: string, listener: (...args: unknown[]) => void): void;
  once(event: string, listener: (...args: unknown[]) => void): void;
  prependOnceListener(event: string, listener: (...args: unknown[]) => void): void;
  blockAt(point: Vec3Like, extraInfos?: boolean): MineflayerBlockLike | null;
  waitForChunksToLoad?: () => Promise<void>;
  waitForTicks?: (ticks: number) => Promise<void>;
  closeWindow(window: MineflayerWindowLike): void;
  getViewDirection?: () => Vec3Like;
  equip(item: MineflayerItemLike, destination: string): Promise<void>;
  updateHeldItem?: () => void;
  setQuickBarSlot(slot: number): void;
  unequip?: (destination: string) => Promise<void>;
  _syncWindow?: (window: MineflayerWindowLike) => Promise<void>;
  recipesAll(itemId: number, metadata: null, craftingTable: boolean): MineflayerRecipeLike[];
  recipesFor(itemId: number, metadata: null, minResultCount: number, craftingTable: MineflayerBlockLike | null): MineflayerRecipeLike[];
  craft(recipe: MineflayerRecipeLike, count: number, craftingTable: MineflayerBlockLike | null): Promise<void>;
  clickWindow(slot: number, mouseButton: number, mode: number): Promise<void>;
  chat(message: string): void;
  lookAt(point: Vec3Like, force?: boolean): Promise<void>;
  look(yaw: number, pitch: number, force?: boolean): Promise<void>;
  setControlState(control: string, state: boolean): void;
  getControlState(control: string): boolean;
  clearControlStates?: () => void;
  activateItem(offhand?: boolean): void;
  deactivateItem(): void;
  activateBlock(block: MineflayerBlockLike, direction?: Vec3Like): Promise<void>;
  dig(block: MineflayerBlockLike, forceLook?: boolean, digFace?: Vec3Like): Promise<void>;
  digTime?: (block: MineflayerBlockLike) => number;
  canHarvestBlock?: (block: MineflayerBlockLike) => boolean;
  stopDigging?: () => void;
  placeBlock(referenceBlock: MineflayerBlockLike, faceVector: Vec3Like): Promise<void>;
  _placeBlockWithOptions?: (
    referenceBlock: MineflayerBlockLike,
    faceVector: Vec3Like,
    options: {
      half?: 'top' | 'bottom';
      forceLook?: boolean | 'ignore';
      swingArm?: 'right' | 'left';
      offhand?: boolean;
    },
  ) => Promise<void>;
  attack(entity: MineflayerEntityLike): void;
  mount(entity: MineflayerEntityLike): Promise<void>;
  dismount(): Promise<void>;
  respawn(): void;
  tossStack(item: MineflayerItemLike): Promise<void>;
  toss(itemType: number, metadata: number | null, count: number): Promise<void>;
  quit(reason?: string): void;
}

export interface MineflayerBackendOptions {
  readonly config: unknown;
  readonly logger: LoggerPort;
  readonly mode?: string;
  readonly adapter?: unknown;
  readonly decision?: unknown;
}

interface ChatLogEntry {
  readonly at: string;
  readonly text: string;
  readonly position: unknown;
  readonly sender: string | null;
}

interface KickRecord {
  readonly at: string;
  readonly reason: string;
  readonly loggedIn: boolean;
}

interface WorldIdentityRecord {
  readonly id: string;
  readonly levelName: unknown;
  readonly hashedSeed: unknown;
  readonly dimensionKey: unknown;
  readonly capturedAt: string;
}


interface TaskRuntimeLike {
  checkpoint(): Promise<void>;
}

const CHAT_LOG_LIMIT = 300;
const MAX_REACH = 4.5;

interface WaterSourceInfo {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly distance: number;
  readonly openAbove: boolean;
  readonly visibleNow: boolean;
}

const CAPABILITIES = Object.freeze({
  connect: true,
  status: true,
  state: true,
  observe: true,
  screen: true,
  screenshot: false,
  chat: true,
  move: true,
  look: true,
  interact: true,
  click: true,
  setText: false,
  pressKey: false,
  wait: true,
  logs: true,
  rawGameCommand: false,
  goto: true,
  mine: true,
  follow: true,
  stop: true,
  path: true,
  navConfig: true,
  navAction: true,
  inventory: true,
  container: true,
  findBlocks: true,
  recipes: true,
  craft: true,
});

const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const rad = (d: number): number => (d * Math.PI) / 180;

function parseActionBarMetrics(text: string): Record<string, number> {
  const metrics: Record<string, number> = {};
  // Generic key/value extraction for mod actionbars (e.g. "Thirst: 12/20", "Temp 36.5", "口渴: 8/20")
  const pairRe = /([A-Za-z_\u4e00-\u9fa5]{2,20})\s*[:=]\s*(-?\d+(?:\.\d+)?)(?:\s*\/\s*\d+(?:\.\d+)?)?/g;
  let match: RegExpExecArray | null = pairRe.exec(text);
  while (match !== null) {
    const key = (match[1] ?? '').trim().toLowerCase();
    const val = Number(match[2]);
    if (key && Number.isFinite(val)) metrics[key] = val;
    match = pairRe.exec(text);
  }
  return metrics;
}

function readActiveEffects(bot: MineflayerBotLike, effectNames?: ReadonlyMap<number, string>): UnknownRecord[] {
  const raw = bot.entity?.effects;
  if (!raw || typeof raw !== 'object') return [];
  const regEffects = (bot.registry as unknown as { effects?: Record<string, { name?: string } | undefined> } | null)?.effects;
  const out: UnknownRecord[] = [];
  for (const key of Object.keys(raw)) {
    const eff = raw[key];
    if (!eff) continue;
    const id = typeof eff.id === 'number' ? eff.id : Number(key);
    const name = (Number.isFinite(id) ? (effectNames?.get(id) ?? regEffects?.[String(id)]?.name) : undefined) ?? `effect_${key}`;
    out.push({
      id: Number.isFinite(id) ? id : null,
      name,
      amplifier: typeof eff.amplifier === 'number' ? eff.amplifier : 0,
      duration: typeof eff.duration === 'number' ? eff.duration : null,
    });
  }
  return out;
}

function posObj(p: Vec3Like | null | undefined): { x: number; y: number; z: number } | null {
  if (!p) return null;
  return { x: r3(p.x), y: r3(p.y), z: r3(p.z) };
}

function scanPoint(value: unknown): Vec3Like | undefined {
  const { x, y, z } = asRecord(value);
  if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') return undefined;
  if (![x, y, z].every(Number.isFinite)) return undefined;
  return new Vec3(x, y, z);
}

interface SerializedItem {
  readonly slot: number | undefined;
  readonly name: string;
  readonly displayName: string;
  readonly zhName?: string;
  readonly description?: string;
  readonly customName?: string;
  readonly count: number;
  readonly durabilityUsed?: number;
  readonly maxDurability?: number;
}

function itemObj(
  item: MineflayerItemLike | null | undefined,
  registry: MineflayerRegistryLike | null = null,
): SerializedItem | null {
  if (!item) return null;
  let customName: string | null = null;
  try {
    const cn = item.customName;
    if (typeof cn === 'string') {
      customName = cn;
    } else if (isRecord(cn)) {
      const candidate = cn['value'] ?? cn['text'] ?? cn['translate'] ?? null;
      if (typeof candidate === 'string') customName = candidate;
      else if (typeof candidate === 'number' || typeof candidate === 'boolean') customName = String(candidate);
    }
  } catch {
    /* best effort: customName is optional */
  }
  const regDef = (item.name === 'unknown' || !item.name) && registry?.items?.[item.type]
    ? registry.items[item.type]
    : null;
  const name = regDef?.name ?? item.name ?? 'unknown';
  const displayName = regDef?.displayName ?? item.displayName ?? name;
  const loc = describeItem(name, { displayName });
  return {
    slot: item.slot,
    name,
    displayName,
    ...(loc.zhName ? { zhName: loc.zhName } : {}),
    ...(loc.description ? { description: loc.description } : {}),
    ...(customName ? { customName } : {}),
    count: item.count,
    ...(item.maxDurability !== undefined
      ? { durabilityUsed: item.durabilityUsed ?? 0, maxDurability: item.maxDurability }
      : {}),
  };
}

function entityItemStack(entity: MineflayerEntityLike | null | undefined): MineflayerItemLike | null {
  if (!entity) return null;
  const name = normalizeItemName(entity.name ?? entity.displayName);
  // Index 8 is not an item slot on arbitrary entities.
  if (name !== 'item' && name !== 'item_stack') return null;
  try {
    const decoded = entity.getDroppedItem?.();
    if (decoded && decoded.count > 0) return decoded;
  } catch {
    /* partially received component metadata; use the wire id below */
  }
  const raw = entity.metadata?.['item'] ?? entity.metadata?.['8'] ?? entity.item ?? entity.itemStack;
  if (isRecord(raw)) {
    const itemId = raw['itemId'];
    const itemCount = raw['itemCount'];
    if (typeof itemId === 'number' && Number.isInteger(itemId) && typeof itemCount === 'number' && itemCount > 0) {
      return { type: itemId, count: itemCount };
    }
    if (typeof raw['count'] === 'number' && raw['count'] > 0) {
      return raw as unknown as MineflayerItemLike;
    }
  }
  return null;
}

function stableJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]): number => a.localeCompare(b))
        .map(([k, v]): [string, unknown] => [k, stableJsonValue(v)]),
    );
  }
  return value;
}

/** Local comparison only; does not assert the server verified these item components. */
function harvestStackSnapshot(bot: MineflayerBotLike): UnknownRecord | null {
  const item = bot.heldItem;
  const slot = bot.quickBarSlot;
  if (!item || typeof slot !== 'number' || !Number.isInteger(slot)) return null;
  const raw = asRecord(item);
  const fields: UnknownRecord = {
    slot,
    itemSlot: item.slot,
    type: item.type,
    name: normalizeItemName(item.name),
    count: item.count,
    metadata: item.metadata,
    durabilityUsed: item.durabilityUsed,
    nbt: raw['nbt'],
    components: raw['components'],
    removedComponents: raw['removedComponents'],
    componentMap: raw['componentMap'],
  };
  // Only the exceptional local-denial path pays the snapshot cost. Unknown
  // shapes or excessive NBT/components cannot authorize a destructive action.
  let nodes = 8192;
  let bytes = 65536;
  const active = new Set<object>();
  const bounded = (value: unknown, depth: number): boolean => {
    if (--nodes < 0 || depth > 24) return false;
    if (value === null || value === undefined || typeof value === 'number'
      || typeof value === 'boolean' || typeof value === 'bigint') return true;
    if (typeof value === 'string') return (bytes -= value.length * 2) >= 0;
    if (typeof value !== 'object' || active.has(value)) return false;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return (bytes -= value.byteLength) >= 0;
    active.add(value);
    try {
      if (Array.isArray(value)) return value.length <= nodes && value.every((entry: unknown) => bounded(entry, depth + 1));
      if (value instanceof Map) {
        if (value.size > nodes) return false;
        for (const [key, entry] of value as Map<unknown, unknown>) {
          if (!bounded(key, depth + 1) || !bounded(entry, depth + 1)) return false;
        }
        return true;
      }
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return false;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if (!bounded(key, depth + 1) || !bounded((value as UnknownRecord)[key], depth + 1)) return false;
      }
      return true;
    } finally {
      active.delete(value);
    }
  };
  try {
    return bounded(fields, 0) ? structuredClone(fields) : null;
  } catch {
    return null;
  }
}

function readBlockProperties(block: MineflayerBlockLike | null | undefined): UnknownRecord | null {
  if (!block) return null;
  if (block._mcAgentStateProperties !== undefined) return { ...block._mcAgentStateProperties };
  try {
    const props = typeof block.getProperties === 'function' ? block.getProperties() : (block.properties ?? block._properties);
    return isRecord(props) ? props : null;
  } catch {
    const fallback = block.properties ?? block._properties;
    return isRecord(fallback) ? fallback : null;
  }
}

export class MineflayerBackend extends EventEmitter {
  public readonly name = 'mineflayer';
  public readonly config: unknown;
  public readonly logger: LoggerPort;
  public readonly mode: string;
  public readonly adapter: UnknownRecord | null;
  public readonly decision: unknown;
  public bot: MineflayerBotLike | null = null;
  public connected = false;
  public inWorld = false;
  public connecting = false;
  public chatLog: ChatLogEntry[] = [];
  public host: string | null = null;
  public port: number | null = null;
  public username: string | null = null;
  public version: string | null = null;
  public connectedAt: string | null = null;
  public lastError: string | null = null;
  public lastKick: KickRecord | null = null;
  public spawnCount = 0;
  public syncedRecipeCount: number | null = null;
  public recipeBypass: RecipeBypassControl | null = null;
  public protocolDiagnostics: ProtocolDiagnosticsHandle | null = null;
  public keepAliveWatchdog: KeepAliveWatchdogHandle | null = null;
  public moddedRegistry: ModdedRegistryHandle | null = null;
  public worldIdentity: WorldIdentityRecord | null = null;
  public serverViewDistance: number | null = null;
  public simulationDistance: number | null = null;
  public registryOptions: UnknownRecord | null = null;
  public taskRuntime: TaskRuntimeLike | null = null;
  private _readyWindow: MineflayerWindowLike | null = null;

  private _ended = false;
  private _lastDamage: UnknownRecord | null = null;
  private _lastDeath: UnknownRecord | null = null;
  private _pendingDeathMessage: { at: number; text: string } | null = null;
  private _lastActionBar: { at: number; text: string; metrics: Record<string, number> } | null = null;
  private readonly _damageTypeNames = new Map<number, string>();
  private readonly _mobEffectNames = new Map<number, string>();
  private _customPayloadCounts: Map<string, number> | undefined;
  private _waterSourceCache: { at: number; key: string; sources: WaterSourceInfo[] } | null = null;
  private _bridgeHttpOrigin: string | null = null;
  private _compatBlockStates: CompatBlockStateCache | null = null;
  private _serverModVitals: { at: number; data: UnknownRecord | null } | null = null;
  private _serverModVitalsInflight: Promise<void> | null = null;
  private _serverDigSpeedCache: Map<string, { at: number; info: UnknownRecord }> | undefined;
  private _regenStall: { health: number; since: number } | null = null;
  private readonly _observedHostileIds = new Set<number>();
  private readonly _observedHostileNames = new Set<string>();

  constructor(options: MineflayerBackendOptions) {
    super();
    this.config = options.config;
    this.logger = options.logger;
    this.mode = options.mode ?? 'mineflayer';
    this.adapter = isRecord(options.adapter) ? options.adapter : null;
    this.decision = options.decision ?? null;
  }

  private _adapterId(): string | null {
    const id = this.adapter?.['id'];
    return typeof id === 'string' && id !== '' ? id : null;
  }

  capabilities(): UnknownRecord {
    return { ...CAPABILITIES, customNavigator: true, navigationEngine: NAV_ENGINE };
  }

  describe(): UnknownRecord {
    return {
      backend: 'mineflayer',
      mode: this.mode,
      adapter: this._adapterId(),
      connected: this.connected,
      inWorld: this.inWorld,
      host: this.host,
      port: this.port,
      username: this.username,
      version: this.version,
      protocolVersion: this.bot?.protocolVersion ?? null,
      connectedAt: this.connectedAt,
      spawnCount: this.spawnCount,
      lastError: this.lastError,
      lastKick: this.lastKick,
      syncedRecipeCount: this.syncedRecipeCount,
      recipeBypass: this.recipeBypass
        ? { enabled: this.recipeBypass.enabled, skippedPackets: this.recipeBypass.skippedPackets }
        : null,
      protocolDiagnostics: this.protocolDiagnostics?.summary() ?? null,
      keepAlive: this.keepAliveWatchdog?.summary() ?? null,
      worldIdentity: this.worldIdentity,
      moddedRegistry: this.moddedRegistry?.summary ?? null,
      navigation: { engine: NAV_ENGINE, activeTaskId: null, canDig: null },
    };
  }

  async connect(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (this.connecting) {
      throw new AgentError(CODES.ALREADY_CONNECTED, 'A connection attempt is already in progress');
    }
    const host = typeof args['host'] === 'string' ? args['host'] : '';
    const port = typeof args['port'] === 'number' ? args['port'] : 25565;
    const username = typeof args['username'] === 'string' && args['username'] !== '' ? args['username'] : 'AgentBot';
    const version = typeof args['version'] === 'string' && args['version'] !== '' ? args['version'] : null;
    const auth = typeof args['auth'] === 'string' && args['auth'] !== '' ? args['auth'] : 'offline';
    const timeoutMs = typeof args['timeoutMs'] === 'number' ? args['timeoutMs'] : 45000;
    const spawnWaitMs = typeof args['spawnWaitMs'] === 'number' ? args['spawnWaitMs'] : 30000;
    const keepAliveTimeoutMs = args['keepAliveTimeoutMs'] ?? null;

    await this.disconnect().catch((): void => undefined);
    this.connecting = true;
    this._ended = false;
    this.syncedRecipeCount = null;
    this.host = host;
    this.port = port;
    this.username = username;
    this.chatLog = [];
    this.lastError = null;
    this.lastKick = null;
    this.spawnCount = 0;
    this.protocolDiagnostics = null;
    this.keepAliveWatchdog = null;
    this.moddedRegistry = null;
    this.worldIdentity = null;
    this._damageTypeNames.clear();
    this._mobEffectNames.clear();
    this._customPayloadCounts?.clear();
    this._waterSourceCache = null;

    // Pre-fetch modded registry snapshot BEFORE createBot() so bot.registry can be patched
    // before prismarine-block / prismarine-item / prismarine-recipe initialize on inject_allowed.
    let fetchedModReg: {
      snapshot: ModdedRegistrySnapshot | null;
      source: 'cache' | 'http' | 'file' | null;
      url: string | null;
      fromCache: boolean;
    } | null = null;
    const cfgRecord = asRecord(this.config);
    const registry = this.registryOptions ?? asRecord(cfgRecord['moddedRegistry']);
    const regUrl = typeof registry['url'] === 'string' ? registry['url'] : null;
    const regPort = typeof registry['port'] === 'number' ? registry['port'] : null;
    const regSnapshotFile = typeof registry['snapshotFile'] === 'string' ? registry['snapshotFile'] : null;
    const cacheDir = typeof cfgRecord['cacheDir'] === 'string' ? cfgRecord['cacheDir'] : null;
    const shouldFetchModReg =
      this.mode.startsWith('adapted:')
      || this.adapter !== null
      || Boolean(regUrl ?? regPort)
      || Boolean(regSnapshotFile);
    if (shouldFetchModReg) {
      try {
        fetchedModReg = await fetchModdedRegistry({
          host,
          serverPort: port,
          registryPort: regPort,
          registryUrl: regUrl,
          snapshotFile: regSnapshotFile,
          cacheDir,
          logger: {
            info: (m: string): void => {
              this.logger.info(m);
            },
            warn: (m: string): void => {
              this.logger.warn(m);
            },
          },
          deps: {
            http: nodePlatform.http,
            files: nodePlatform.files,
            clock: nodePlatform.clock,
            ids: nodePlatform.ids,
          },
        });
      } catch (e: unknown) {
        this.logger.warn('modded registry fetch failed (continuing without it)', errorMessage(e));
      }
    }
    this._compatBlockStates?.dispose();
    this._compatBlockStates = null;
    this._bridgeHttpOrigin = null;
    if (fetchedModReg?.url && /^https?:\/\//.test(fetchedModReg.url)) {
      try {
        this._bridgeHttpOrigin = new URL(fetchedModReg.url).origin;
      } catch {
        this._bridgeHttpOrigin = null;
      }
    }
    this._serverModVitals = null;

    const t0 = Date.now();
    try {
      const result = await new Promise<{ events: string[]; stage: string }>((resolve, reject) => {
        let settled = false;
        let stage = 'creating';
        let loginSeen = false;
        const events: string[] = [];
        let spawnTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (err: Error | null, value?: { events: string[]; stage: string }): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (spawnTimer !== null) clearTimeout(spawnTimer);
          if (err) reject(err);
          else resolve(value ?? { events, stage });
        };
        const timer = setTimeout((): void => {
          const diag = this.protocolDiagnostics?.summary() ?? null;
          const wrap = diag?.transportWrapperSuspected;
          const hint = wrap
            ? ` (suspected unnegotiated transport wrapper on channel ${wrap.channel}: ${wrap.packets} packets / ${wrap.bytes}B, mapChunks=0; upgrade server compat-mod to >= 0.4.0 or disable wrapper for vanilla clients)`
            : '';
          finish(
            new AgentError(
              CODES.CONNECT_FAILED,
              `Timed out after ${timeoutMs}ms waiting for spawn (stage=${stage})${hint}`,
              { stage, host, port, events, ...(diag ? { protocolDiagnostics: diag } : {}) },
            ),
          );
        }, timeoutMs);

        let bot: MineflayerBotLike;
        try {
          bot = mineflayer.createBot({
            host,
            port,
            username,
            auth,
            hideErrors: true,
            logErrors: false,
            keepAlive: false,
            ...(version ? { version } : {}),
            ...((version === '1.21' || version === '1.21.1') ? { customPackets: protocol767Packets } : {}),
          });
        } catch (e: unknown) {
          const errRec = asRecord(e);
          finish(
            new AgentError(
              CODES.CONNECT_FAILED,
              `Failed to create Mineflayer bot: ${errorMessage(e)}`,
              { stage, host, port, cause: errRec['code'] ?? errRec['name'] },
            ),
          );
          return;
        }
        this.bot = bot;

        // Fixed per-client `login` listeners: 1 (minecraft-protocol) + 8 (mineflayer
        // built-in plugins) + 2 (MinecraftAgentMux: world/view-distance + keep-alive
        // watchdog) = 11, exceeding Node's default EventEmitter threshold of 10.
        // Raise only this client instance's limit to a bounded 16 so genuine leaks
        // on any event still trigger MaxListenersExceededWarning.
        if (typeof bot._client.setMaxListeners === 'function') {
          const currentMax = typeof bot._client.getMaxListeners === 'function'
            ? bot._client.getMaxListeners()
            : 10;
          if (currentMax > 0 && currentMax < 16) {
            bot._client.setMaxListeners(16);
          }
        }

        const captureWorldIdentity = (packet: unknown): void => {
          const pkt = asRecord(packet);
          const root = isRecord(pkt['worldState']) ? pkt['worldState'] : pkt;
          const levelName = root['worldName'] ?? pkt['worldName'] ?? root['name'] ?? pkt['name'] ?? null;
          const hashedSeed = root['hashedSeed'] ?? pkt['hashedSeed'] ?? null;
          const dimensionKey = root['worldType'] ?? root['dimension'] ?? pkt['worldType'] ?? pkt['dimension'] ?? null;
          if (levelName === null && hashedSeed === null && dimensionKey === null) return;
          const evidence = {
            levelName: stableJsonValue(levelName),
            hashedSeed: stableJsonValue(hashedSeed),
            dimensionKey: stableJsonValue(dimensionKey),
          };
          const id = createHash('sha256').update(JSON.stringify(evidence)).digest('hex').slice(0, 20);
          this.worldIdentity = { id, ...evidence, capturedAt: new Date().toISOString() };
        };

        const captureViewDistance = (packet: unknown): void => {
          const pkt = asRecord(packet);
          const vd = pkt['viewDistance'];
          if (typeof vd === 'number' && Number.isFinite(vd) && vd > 0) {
            this.serverViewDistance = Math.floor(vd);
          }
          const sd = pkt['simulationDistance'];
          if (typeof sd === 'number' && Number.isFinite(sd) && sd > 0) {
            this.simulationDistance = Math.floor(sd);
          }
        };
        const onClientLogin = (packet: unknown): void => {
          captureWorldIdentity(packet);
          captureViewDistance(packet);
        };
        bot._client.on('login', onClientLogin);
        bot._client.on('respawn', captureWorldIdentity);
        bot._client.on('update_view_distance', captureViewDistance);
        bot._client.on('simulation_distance', captureViewDistance);

        // Capture dynamic damage_type and modded mob_effect registries from registry_data.
        const captureDynamicRegistries = (packet: unknown): void => {
          const pkt = asRecord(packet);
          const regId = typeof pkt['id'] === 'string' ? pkt['id'].replace(/^minecraft:/, '') : '';
          if ((regId === 'damage_type' || regId === 'mob_effect') && Array.isArray(pkt['entries'])) {
            const target = regId === 'damage_type' ? this._damageTypeNames : this._mobEffectNames;
            target.clear();
            for (let i = 0; i < pkt['entries'].length; i += 1) {
              const entry = asRecord(pkt['entries'][i]);
              const key = entry['key'];
              if (typeof key === 'string' && key.trim() !== '') {
                target.set(i, key.trim());
              }
            }
          }
        };
        bot._client.on('registry_data', captureDynamicRegistries);
        bot._client.on('custom_payload', (packet: unknown): void => {
          const ch = asRecord(packet)['channel'];
          if (typeof ch === 'string' && ch.length > 0) {
            const map = this._customPayloadCounts ?? new Map<string, number>();
            map.set(ch, (map.get(ch) ?? 0) + 1);
            this._customPayloadCounts = map;
          }
        });

        if (fetchedModReg?.snapshot) {
          const snapshot = fetchedModReg.snapshot;
          const modRegMeta = fetchedModReg;
          const injectNow = (): void => {
            if (!bot.registry || bot._moddedRegistry) return;
            try {
              const handle = applyModdedRegistry(bot, snapshot, {
                ...(modRegMeta.source !== null ? { source: modRegMeta.source } : {}),
                ...(modRegMeta.url !== null ? { url: modRegMeta.url } : {}),
                fromCache: modRegMeta.fromCache,
              });
              if (handle) {
                this.moddedRegistry = handle;
                const typedArmor = Object.fromEntries(
                  Object.entries(handle.armor)
                    .filter(([, meta]): boolean => typeof meta.slot === 'string')
                    .map(([key, meta]) => [key, { ...meta, slot: meta.slot as string }]),
                );
                setDynamicModdedMetadata({
                  foods: handle.foods,
                  armor: typedArmor,
                  tools: handle.tools,
                  hostiles: handle.hostiles,
                  smeltingByOutput: handle.smeltingByOutput,
                  logs: handle.logs,
                  planks: handle.planks,
                  tags: handle.tags,
                });
                events.push(
                  `modded registry injected (${handle.summary.counts.blocks} blocks, ${handle.summary.counts.items} items, ${handle.summary.counts.craftingRecipes} recipes)`,
                );
              }
            } catch (e: unknown) {
              events.push(`modded registry inject failed: ${errorMessage(e)}`);
              this.logger.warn('modded registry inject failed', errorMessage(e));
            }
          };
          if (bot.registry) injectNow();
          else bot.prependOnceListener('inject_allowed', injectNow);
        }

        const adapterInstall = this.adapter?.['install'];
        if (typeof adapterInstall === 'function') {
          const adapterId = this._adapterId() ?? 'unknown';
          try {
            (adapterInstall as (this: unknown, b: unknown, ctx: UnknownRecord) => unknown).call(
              this.adapter,
              bot,
              { phase: 'connect', config: this.config },
            );
            events.push(`adapter ${adapterId} hooks installed`);
          } catch (e: unknown) {
            events.push(`adapter ${adapterId} install failed: ${errorMessage(e)}`);
            this.logger.warn('adapter install failed', errorMessage(e));
          }
        }

        if (!bot._mcAgentRecipeBypass) installRecipeDecoder(bot._client);
        this.keepAliveWatchdog = installKeepAliveWatchdog(bot._client, {
          timeoutMs: keepAliveTimeoutMs,
          onAdapted: ({ previousMs, nextMs, intervalMs, reason }): void => {
            events.push(`keepalive-timeout-adapted:${previousMs}->${nextMs}`);
            this.logger.info(
              `adjusted keep-alive silence timeout from ${previousMs}ms to ${nextMs}ms (observed server interval=${Math.round(intervalMs)}ms, reason=${reason})`,
            );
          },
        });
        this.protocolDiagnostics = installProtocolDiagnostics(bot._client, {
          onTransportWrapperDetected: (info): void => {
            events.push(`transport-wrapper-suspected:${info.channel}`);
            this.logger.warn(
              `unnegotiated play packet transport wrapper suspected on channel ${info.channel} (${info.packets} packets / ${info.bytes}B, chunkBatchFinished=${info.chunkBatchFinished}, mapChunks=${info.mapChunks}); ensure server isolates ConnectionType.OTHER PLAY encoder (compat-mod >= 0.4.0)`,
            );
          },
        });
        bot._client.on('declare_recipes', (packet: unknown): void => {
          const pkt = asRecord(packet);
          this.syncedRecipeCount = Array.isArray(pkt['recipes']) ? pkt['recipes'].length : null;
        });
        bot.on('connect', (): void => {
          stage = 'connected';
          events.push('connect');
        });
        bot.once('login', (): void => {
          if (settled) return;
          loginSeen = true;
          stage = 'login';
          events.push('login');
          spawnTimer = setTimeout((): void => {
            finish(
              new AgentError(
                CODES.CONNECT_FAILED,
                `Logged in to ${host}:${port} but never received a spawn within ${spawnWaitMs}ms`,
                { stage: 'login', host, port, username, version: bot.version, events },
              ),
            );
          }, spawnWaitMs);
        });
        bot.once('spawn', (): void => {
          stage = 'spawn';
          events.push('spawn');
          finish(null, { events, stage });
        });
        bot.on('kicked', (reason: unknown, loggedIn: unknown): void => {
          const text = flattenChat(reason) || '(empty kick reason)';
          this.lastKick = { at: new Date().toISOString(), reason: text, loggedIn: Boolean(loggedIn) };
          stage = loggedIn ? 'play' : 'configuration';
          events.push(`kicked(${stage}): ${truncate(text, 300)}`);
          finish(
            new AgentError(
              CODES.CONNECT_FAILED,
              `Kicked by server during ${stage}: ${truncate(text, 500)}`,
              { stage, host, port, username, reason: text, loggedIn: Boolean(loggedIn), events },
            ),
          );
        });
        bot.on('error', (err: unknown): void => {
          if (settled) return;
          this.lastError = errorMessage(err);
          events.push(`error: ${truncate(this.lastError, 200)}`);
          if (loginSeen) return;
          finish(
            new AgentError(
              CODES.CONNECT_FAILED,
              `Connection error during ${stage}: ${this.lastError}`,
              { stage, host, port, username, cause: asRecord(err)['code'], events },
            ),
          );
        });
        bot.on('end', (reason: unknown): void => {
          const reasonText = typeof reason === 'string' ? reason : '';
          events.push(`end: ${truncate(reasonText, 200)}`);
          if (!settled) {
            finish(
              new AgentError(
                CODES.CONNECT_FAILED,
                `Connection ended during ${stage}${reasonText ? `: ${reasonText}` : ''}`,
                { stage, host, port, username, events },
              ),
            );
          }
        });
      });

      const activeBot = this.bot;
      if (!activeBot) {
        throw new AgentError(CODES.CONNECT_FAILED, 'Mineflayer bot was cleared during connect');
      }
      this.connected = true;
      this.inWorld = true;
      this.version = activeBot.version ?? null;
      this.connectedAt = new Date().toISOString();
      this.lastError = null;
      this.recipeBypass = activeBot._mcAgentRecipeBypass ?? null;
      this._attachPersistentListeners();
      if (this._bridgeHttpOrigin !== null && (this.moddedRegistry as ModdedRegistryHandle | null) !== null) {
        this._compatBlockStates = new CompatBlockStateCache(this._bridgeHttpOrigin);
      }
      installModdedBlockCompat(activeBot, this._compatBlockStates ?? undefined);
      installCraftingSlotTimeoutFix(activeBot);
      installVehiclePassengerReconcileFix(activeBot);
      try {
        if (typeof activeBot.waitForChunksToLoad === 'function') {
          await finishWithin(activeBot.waitForChunksToLoad(), 8000);
        }
      } catch {
        /* best effort */
      }
      await sleep(150);
      if (!this._isActive()) {
        throw new AgentError(CODES.CONNECT_FAILED, 'Disconnected while loading spawn chunks');
      }
      this.logger.info(
        `mineflayer bot connected to ${host}:${port} as ${username} (${activeBot.version ?? 'unknown'})`,
        { events: result.events, ms: Date.now() - t0 },
      );
      const diagHandle = this.protocolDiagnostics as ProtocolDiagnosticsHandle | null;
      const modRegHandle = this.moddedRegistry as ModdedRegistryHandle | null;
      const protocolDiagnostics = diagHandle?.summary() ?? null;
      return {
        backend: 'mineflayer',
        mode: this.mode,
        adapter: this._adapterId(),
        host,
        port,
        username,
        version: activeBot.version ?? null,
        protocolVersion: activeBot.protocolVersion ?? null,
        moddedRegistry: modRegHandle?.summary ?? null,
        ...(protocolDiagnostics ? { protocolDiagnostics } : {}),
        worldIdentity: this.worldIdentity,
        spawnEvents: result.events,
        connectDurationMs: Date.now() - t0,
      };
    } catch (e: unknown) {
      this.lastError = errorMessage(e);
      try {
        if (this.bot && !this.bot._client.ended) this.bot.quit('connect failed');
        this.bot?._client.socket?.destroy?.();
      } catch {
        /* ignore cleanup errors */
      }
      this._compatBlockStates?.dispose();
      this._compatBlockStates = null;
      (this.protocolDiagnostics as ProtocolDiagnosticsHandle | null)?.dispose();
      this.protocolDiagnostics = null;
      (this.keepAliveWatchdog as KeepAliveWatchdogHandle | null)?.dispose();
      this.keepAliveWatchdog = null;
      if ((this.moddedRegistry as ModdedRegistryHandle | null) !== null) {
        clearDynamicModdedMetadata();
        clearDynamicLocalization();
      }
      this.moddedRegistry = null;
      this.bot = null;
      this.connected = false;
      this.inWorld = false;
      throw e;
    } finally {
      this.connecting = false;
    }
  }

  private _collectDamageContext(position: Vec3Like | null | undefined): UnknownRecord {
    const bot = this.bot;
    if (!bot || !position) return { nearbyBlocks: [], nearbyEntities: [] };
    const base = typeof position.floored === 'function'
      ? position.floored()
      : new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z));
    const nearbyBlocks: UnknownRecord[] = [];
    const seenBlocks = new Set<string>();
    const offsets: readonly [number, number, number][] = [
      [0, -1, 0], [0, 0, 0], [0, 1, 0],
      [1, -1, 0], [-1, -1, 0], [0, -1, 1], [0, -1, -1],
      [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
      [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1],
    ];
    for (const [dx, dy, dz] of offsets) {
      const p = base.offset(dx, dy, dz);
      const block = bot.blockAt(p);
      if (!block || block.isAir || /^(air|cave_air|void_air)$/i.test(block.name ?? '')) continue;
      const key = `${p.x},${p.y},${p.z}`;
      if (seenBlocks.has(key)) continue;
      seenBlocks.add(key);
      const properties = isRecord(block.properties) ? block.properties : null;
      nearbyBlocks.push({
        name: block.name,
        position: { x: p.x, y: p.y, z: p.z },
        ...(block.stateId !== undefined ? { stateId: block.stateId } : {}),
        ...(block.boundingBox ? { boundingBox: block.boundingBox } : {}),
        ...(block.solid !== undefined ? { solid: block.solid } : {}),
        ...(properties ? { properties } : {}),
      });
    }

    const nearbyEntities = Object.values(bot.entities ?? {})
      .filter((entity): entity is MineflayerEntityLike => Boolean(entity && entity !== bot.entity))
      .map((entity) => {
        const distance = entity.position.distanceTo(position);
        const profile = classifyHostile(entity.name);
        const blocked = sampleBarrierPositions(position, entity.position).some((p): boolean =>
          isSolidBarrierBlock(bot.blockAt(new Vec3(p.x, p.y, p.z))),
        );
        return { entity, distance, profile, lineOfSight: !blocked };
      })
      .filter((entry): boolean => Number.isFinite(entry.distance) && entry.distance <= 16)
      .sort((a, b): number => a.distance - b.distance)
      .slice(0, 16)
      .map(({ entity, distance, profile, lineOfSight }) => ({
        id: entity.id,
        name: entity.name ?? entity.displayName ?? entity.type ?? 'unknown entity',
        type: entity.type ?? null,
        player: Boolean(entity.player ?? entity.username),
        position: posObj(entity.position),
        distance: Math.round(distance * 10) / 10,
        archetype: profile.archetype,
        lineOfSight,
      }));
    return { nearbyBlocks, nearbyEntities };
  }

  private _attachPersistentListeners(): void {
    const bot = this.bot;
    if (!bot) return;
    let source: {
      at: number;
      damageType: string | null;
      attacker: UnknownRecord | null;
      directEntity: UnknownRecord | null;
      sourcePosition: { x: number; y: number; z: number } | null;
    } | null = null;
    bot.on('error', (err: unknown): void => {
      const msg = errorMessage(err);
      this.lastError = msg;
      if (/PartialReadError|unlock_recipes|declare_recipes/i.test(msg)) {
        this.protocolDiagnostics?.recordParseError(err);
        this.logger.debug('mineflayer non-fatal packet parse warning', truncate(msg, 200));
        return;
      }
      this.logger.warn('mineflayer bot error', msg);
    });
    bot.on('kicked', (reason: unknown, loggedIn: unknown): void => {
      const text = flattenChat(reason) || '(empty kick reason)';
      this.lastKick = { at: new Date().toISOString(), reason: text, loggedIn: Boolean(loggedIn) };
      this.inWorld = false;
      this.logger.warn('mineflayer bot kicked', this.lastKick);
    });
    bot.on('end', (reason: unknown): void => {
      this._ended = true;
      this.connected = false;
      this.inWorld = false;
      this._readyWindow = null;
      if (this.bot === bot) {
        this._compatBlockStates?.dispose();
        this._compatBlockStates = null;
      }
      const reasonText = typeof reason === 'string' ? reason : '';
      this.logger.info('mineflayer bot connection ended', reasonText);
      this.emit('disconnected', { reason: reasonText });
    });
    bot.on('spawn', (): void => {
      this.spawnCount += 1;
      source = null;
      this.inWorld = true;
      this._readyWindow = null;
      this.emit('gameEvent', { type: 'respawn', data: { spawnCount: this.spawnCount } });
    });
    bot.on('windowOpen', (win: unknown): void => {
      if (isRecord(win)) this._readyWindow = win;
    });
    bot.on('windowClose', (): void => {
      this._readyWindow = null;
    });
    let observedDeathSpawn: number | null = null;
    bot.on('death', (): void => {
      this.logger.info('mineflayer bot died');
      const now = Date.now();
      const deathPosition = bot.entity?.position;
      const context = this._collectDamageContext(deathPosition);
      const recentDmg = this._lastDamage && typeof this._lastDamage['at'] === 'number' && now - this._lastDamage['at'] <= 15_000
        ? this._lastDamage
        : null;
      const deathMsg = this._pendingDeathMessage && now - this._pendingDeathMessage.at <= 5_000
        ? this._pendingDeathMessage.text
        : null;
      this._lastDeath = {
        at: now,
        message: deathMsg,
        damageType: recentDmg?.['damageType'] ?? null,
        attacker: recentDmg?.['attacker'] ?? null,
        directEntity: recentDmg?.['directEntity'] ?? null,
        position: posObj(deathPosition),
      };
      this._pendingDeathMessage = null;
      // A death callback identifies our own player; a chat broadcast does not.
      // Use only an as-yet-unconsumed recent damage packet, not the previous
      // non-fatal hit or nearby entities, to describe its possible cause.
      const observedCause = source !== null && now >= source.at && now - source.at <= 1500 ? source : null;
      const ownName = bot.username ?? this.username;
      const ownPosition = posObj(deathPosition);
      const dimension = bot.game?.dimension;
      const observedDeath = this.bot === bot && observedDeathSpawn !== this.spawnCount
        && ownName && dimension && ownPosition && this.connectedAt
        ? {
          eventKey: `${this.connectedAt}:${String(this.spawnCount)}:${String(now)}`,
          at: now,
          actorName: ownName,
          actorUuid: bot.player?.uuid ?? null,
          dimension,
          worldId: this.worldIdentity?.hashedSeed !== null ? this.worldIdentity?.id ?? null : null,
          position: ownPosition,
          damageType: observedCause?.damageType ?? null,
          attacker: observedCause?.attacker ?? null,
          causeObservedAt: observedCause?.at ?? null,
        }
        : null;
      if (observedDeath !== null) observedDeathSpawn = this.spawnCount;
      this.emit('gameEvent', {
        type: 'death',
        data: {
          position: posObj(deathPosition),
          message: deathMsg,
          damageType: recentDmg?.['damageType'] ?? null,
          attacker: recentDmg?.['attacker'] ?? null,
          directEntity: recentDmg?.['directEntity'] ?? null,
          ...context,
          ...(observedDeath !== null ? { observedSelfDeath: observedDeath } : {}),
        },
      });
    });

    let prevHealth: number | null = typeof bot.health === 'number' ? bot.health : null;
    const summarizeEntity = (e: MineflayerEntityLike | undefined): UnknownRecord | null => {
      if (!e || e === bot.entity) return null;
      return {
        id: e.id,
        name: e.name ?? e.type ?? null,
        username: e.username ?? null,
        type: e.type ?? null,
        player: Boolean(e.player),
        position: posObj(e.position),
      };
    };
    const recordObservedHostile = (e: MineflayerEntityLike | undefined): void => {
      if (!e || e === bot.entity || e.player || (e.type ?? '').toLowerCase() === 'player') return;
      if (typeof e.id === 'number') {
        this._observedHostileIds.add(e.id);
        if (this._observedHostileIds.size > 128) {
          const first = this._observedHostileIds.values().next().value;
          if (first !== undefined) this._observedHostileIds.delete(first);
        }
      }
      const normName = normalizeItemName(e.name ?? '');
      if (normName && normName !== 'entity' && normName !== 'other' && normName !== 'object' && normName !== 'projectile') {
        this._observedHostileNames.add(normName);
        if (this._observedHostileNames.size > 128) {
          const first = this._observedHostileNames.values().next().value;
          if (first !== undefined) this._observedHostileNames.delete(first);
        }
      }
    };
    bot._client.on('damage_event', (packet: unknown): void => {
      const pkt = asRecord(packet);
      if (pkt['entityId'] !== bot.entity?.id) return;
      const rawCause = pkt['sourceCauseId'];
      const rawDirect = pkt['sourceDirectId'];
      const cause = typeof rawCause === 'number' && rawCause > 0 ? rawCause : 0;
      const direct = typeof rawDirect === 'number' && rawDirect > 0 ? rawDirect : 0;
      const causeEnt = cause > 0 ? bot.entities?.[String(cause - 1)] : undefined;
      const directEnt = direct > 0 ? bot.entities?.[String(direct - 1)] : undefined;
      recordObservedHostile(causeEnt);
      recordObservedHostile(directEnt);
      const rawTypeId = pkt['sourceTypeId'];
      const regTypes = (bot.registry as unknown as { damageTypes?: Record<string, { name?: string } | undefined> } | null)?.damageTypes;
      const damageType = typeof rawTypeId === 'number'
        ? (this._damageTypeNames.get(rawTypeId)
          ?? regTypes?.[String(rawTypeId)]?.name
          ?? `type_${String(rawTypeId)}`)
        : (typeof pkt['sourceType'] === 'string' ? pkt['sourceType'] : null);
      const rawSrcPos = pkt['sourcePosition'];
      const sourcePosition = isRecord(rawSrcPos)
        && typeof rawSrcPos['x'] === 'number'
        && typeof rawSrcPos['y'] === 'number'
        && typeof rawSrcPos['z'] === 'number'
        ? { x: r3(rawSrcPos['x']), y: r3(rawSrcPos['y']), z: r3(rawSrcPos['z']) }
        : null;
      const attacker = summarizeEntity(causeEnt ?? directEnt);
      const directEntity = directEnt && directEnt !== causeEnt ? summarizeEntity(directEnt) : null;
      source = { at: Date.now(), damageType, attacker, directEntity, sourcePosition };
      this._lastDamage = {
        at: source.at,
        damage: null,
        damageType,
        attacker,
        directEntity,
        sourcePosition,
        position: posObj(bot.entity?.position),
      };
    });
    bot.on('health', (): void => {
      const hp = bot.health;
      const inWater = Boolean(bot.entity?.isInWater);
      const oxygen = typeof bot.oxygenLevel === 'number' ? bot.oxygenLevel : null;
      const foodSaturation = typeof bot.foodSaturation === 'number' ? bot.foodSaturation : null;
      if (typeof hp === 'number' && typeof prevHealth === 'number' && hp < prevHealth && hp > 0) {
        const damage = Math.round((prevHealth - hp) * 10) / 10;
        const selfPos = bot.entity?.position;
        const freshSource = source && Date.now() - source.at <= 1500 ? source : null;
        source = null;
        const activeEffects = readActiveEffects(bot, this._mobEffectNames);
        this._lastDamage = {
          at: Date.now(),
          damage,
          damageType: freshSource?.damageType ?? null,
          attacker: freshSource?.attacker ?? null,
          directEntity: freshSource?.directEntity ?? null,
          sourcePosition: freshSource?.sourcePosition ?? null,
          food: bot.food ?? null,
          oxygen,
          inWater,
          position: posObj(selfPos),
        };
        this.emit('gameEvent', {
          type: 'under_attack',
          data: {
            damage,
            health: hp,
            food: bot.food,
            foodSaturation,
            oxygen,
            inWater,
            activeEffects,
            damageType: freshSource?.damageType ?? null,
            attacker: freshSource?.attacker ?? null,
            directEntity: freshSource?.directEntity ?? null,
            sourcePosition: freshSource?.sourcePosition ?? null,
            position: posObj(selfPos),
            ...this._collectDamageContext(selfPos),
          },
        });
      }
      if (typeof hp === 'number' && prevHealth !== null && hp > prevHealth) {
        source = null;
      }
      if (typeof hp === 'number') prevHealth = hp;
      if (typeof hp === 'number' && hp > 0 && hp <= 10) {
        this.emit('gameEvent', {
          type: 'health_low',
          data: {
            health: hp,
            food: bot.food,
            foodSaturation,
            oxygen,
            inWater,
            lastDamageType: typeof this._lastDamage?.['damageType'] === 'string' ? this._lastDamage['damageType'] : null,
          },
        });
      }
    });
    bot.on('messagestr', (message: unknown, position: unknown, jsonMsg: unknown, sender: unknown): void => {
      try {
        const text = typeof message === 'string' ? message : flattenChat(jsonMsg);
        const posStr = typeof position === 'string' ? position.toLowerCase() : '';
        if (posStr === 'game_info' || posStr === 'actionbar') {
          this._lastActionBar = { at: Date.now(), text, metrics: parseActionBarMetrics(text) };
          return;
        }
        const entry: ChatLogEntry = {
          at: new Date().toISOString(),
          text,
          position: position ?? null,
          sender: typeof sender === 'string' ? sender : null,
        };
        this._pushChat(entry);
        // Capture system death broadcasts (vanilla or modded, any language) when they mention our username.
        const myName = bot.username;
        if (myName && !sender && text.includes(myName) && !/加入了游戏|退出了游戏|joined the game|left the game|传送至/i.test(text)) {
          this._pendingDeathMessage = { at: Date.now(), text };
          if (this._lastDeath && typeof this._lastDeath['at'] === 'number' && Date.now() - this._lastDeath['at'] <= 3_000 && !this._lastDeath['message']) {
            this._lastDeath = { ...this._lastDeath, message: text };
          }
        }
        this.emit('gameEvent', { type: 'chat', data: entry });
      } catch {
        /* ignore */
      }
    });
  }

  private _pushChat(entry: ChatLogEntry): void {
    this.chatLog.push(entry);
    if (this.chatLog.length > CHAT_LOG_LIMIT) {
      this.chatLog.splice(0, this.chatLog.length - CHAT_LOG_LIMIT);
    }
  }

  private _requireBot(): MineflayerBotLike {
    if (!this.bot || !this.connected) {
      throw new AgentError(CODES.NOT_CONNECTED, 'No active Mineflayer connection. Call mc_connect first.', {
        mode: this.mode,
        backend: 'mineflayer',
      });
    }
    return this.bot;
  }

  private _requireInWorld(): { bot: MineflayerBotLike; entity: MineflayerEntityLike } {
    const bot = this._requireBot();
    if (!this.inWorld || !bot.entity) {
      throw new AgentError(CODES.NOT_IN_WORLD, 'Mineflayer bot is connected but not spawned in a world yet.', {
        mode: this.mode,
        backend: 'mineflayer',
      });
    }
    return { bot, entity: bot.entity };
  }

  private async _waitTicks(ticks: number): Promise<void> {
    const bot = this._requireBot();
    if (typeof bot.waitForTicks === 'function') {
      await bot.waitForTicks(ticks);
      return;
    }
    await sleep(ticks * 50);
  }

  state(): UnknownRecord {
    const d = this.describe();
    if (!this.bot || !this.connected) {
      return { ...d, inWorld: false, capabilities: this.capabilities() };
    }
    const bot = this.bot;
    const ent = bot.entity;
    const pos = ent?.position;
    const timeOfDay = bot.time?.timeOfDay ?? null;
    let inWater = Boolean(ent?.isInWater);
    let headInWater = false;
    if (pos) {
      try {
        const feet = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)));
        const head = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y + 1), Math.floor(pos.z)));
        inWater = inWater || isWaterBlockName(feet?.name) || isWaterBlockName(head?.name);
        headInWater = isWaterBlockName(head?.name);
      } catch {
        /* Keep Mineflayer's entity flag when block data is temporarily unavailable. */
      }
    }
    const oxygen = headInWater ? (bot.oxygenLevel ?? null) : null;
    const playersMap = bot.players ?? {};
    return {
      ...d,
      inWorld: this.inWorld && Boolean(ent),
      dead: bot.health === 0,
      dimension: bot.game?.dimension ?? null,
      gameMode: bot.game?.gameMode ?? null,
      playerName: bot.username ?? this.username,
      username: bot.username ?? this.username,
      uuid: bot.player?.uuid ?? null,
      position: posObj(pos),
      blockPosition: pos ? { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) } : null,
      ...minecraftAngles(ent?.yaw, ent?.pitch),
      velocity: ent?.velocity ? posObj(ent.velocity) : null,
      onGround: ent?.onGround ?? null,
      health: bot.health ?? null,
      food: bot.food ?? null,
      foodSaturation: bot.foodSaturation ?? null,
      oxygen,
      inWater,
      headInWater,
      vehicle: bot.vehicle
        ? {
            id: bot.vehicle.id,
            name: bot.vehicle.name ?? bot.vehicle.displayName ?? null,
            type: bot.vehicle.type ?? bot.vehicle.kind ?? null,
            position: posObj(bot.vehicle.position),
          }
        : null,
      experience: bot.experience
        ? {
            level: bot.experience.level ?? null,
            points: bot.experience.points ?? null,
            progress: bot.experience.progress ?? null,
          }
        : null,
      game: {
        gameMode: bot.game?.gameMode ?? null,
        dimension: bot.game?.dimension ?? null,
        difficulty: bot.game?.difficulty ?? null,
        hardcore: bot.game?.hardcore ?? null,
        serverBrand: bot.game?.serverBrand ?? null,
        levelType: bot.game?.levelType ?? null,
        serverViewDistance: this.serverViewDistance ?? bot.game?.serverViewDistance ?? null,
        simulationDistance: this.simulationDistance ?? null,
      },
      time: {
        age: bot.time?.age ?? null,
        timeOfDay,
        day: bot.time?.day ?? null,
        isDay: typeof timeOfDay === 'number' ? timeOfDay < 13000 : null,
      },
      weather: {
        isRaining: typeof bot.isRaining === 'boolean' ? bot.isRaining : null,
        thunderState: bot.thunderState ?? null,
      },
      heldItem: itemObj(bot.heldItem),
      quickBarSlot: bot.quickBarSlot ?? null,
      lastDamage: this._lastDamage,
      lastDeath: this._lastDeath,
      observedHostiles: [...this._observedHostileNames],
      activeEffects: readActiveEffects(bot, this._mobEffectNames),
      actionBar: this._lastActionBar,
      modVitals: ((): UnknownRecord => {
        const srvData = this._serverModVitals?.data ?? null;
        const hyd = this._extractThirstInfoFromServerMod(srvData);
        return {
          actionBarMetrics: this._lastActionBar?.metrics ?? {},
          activeEffects: readActiveEffects(bot, this._mobEffectNames),
          source: srvData ? 'server-compat-snapshot' : (this._lastActionBar ? 'actionbar' : 'none'),
          thirst: hyd?.level ?? this._thirstMetric(),
          thirstMax: hyd?.max ?? 20,
          quenched: hyd?.quenched ?? null,
          nutrition: this._extractNutritionFromServerMod(srvData),
          customPayloadChannels: [...(this._customPayloadCounts ?? new Map<string, number>()).keys()].slice(0, 8),
        };
      })(),
      entityCount: Object.keys(bot.entities ?? {}).length,
      playerCount: Object.keys(playersMap).length,
      players: Object.keys(playersMap)
        .slice(0, 20)
        .map((name) => ({ name, ping: playersMap[name]?.ping ?? null })),
      nearbyWater: ((): UnknownRecord => {
        const list = this._nearbyWaterSources(bot, 10, 8);
        const usable = list.filter((w) => w.visibleNow && w.openAbove);
        const nearestUsable = usable[0] ?? null;
        const nearestAny = list[0] ?? null;
        return {
          nearest: nearestUsable,
          nearestAny,
          sources: list.slice(0, 4),
          hasReachableWaterHere: usable.some((w) => w.distance <= 4.1),
          hint: nearestUsable
            ? (usable.some((w) => w.distance <= 4.1)
              ? `当前位置可直接右键水源 (${nearestUsable.x},${nearestUsable.y},${nearestUsable.z}) 装水`
              : `附近有露天可见水源 (${nearestUsable.x},${nearestUsable.y},${nearestUsable.z})，先 mc_goto 走到其旁 2~3 格岸边再装水`)
            : nearestAny
              ? `附近水源均被石头遮挡（最近 (${nearestAny.x},${nearestAny.y},${nearestAny.z})），当前石缝/墙后位置装不到水，请绕到水源露天侧再装`
              : '附近 10 格内没有水源，不要原地尝试装水',
        };
      })(),
      warnings: this._healthWarnings(bot.health ?? null, bot.food ?? null),
      capabilities: this.capabilities(),
    };
  }

  private _thirstMetric(): number | null {
    const m = this._lastActionBar?.metrics;
    if (!m) return null;
    const v = m['thirst'] ?? m['water'];
    return typeof v === 'number' ? v : null;
  }

  private async _refreshServerModVitals(bot: MineflayerBotLike): Promise<void> {
    const base = this._bridgeHttpOrigin;
    const playerName = bot.username;
    if (!base || !playerName) return;
    const now = Date.now();
    if (this._serverModVitals && now - this._serverModVitals.at < 3000) return;
    if (this._serverModVitalsInflight !== null) return this._serverModVitalsInflight;
    this._serverModVitalsInflight = (async () => {
      try {
        const res = await fetch(`${base}/context/v1/players/${encodeURIComponent(playerName)}/snapshot`, {
          signal: AbortSignal.timeout(1200),
        });
        if (!res.ok) {
          this._serverModVitals = { at: Date.now(), data: null };
          return;
        }
        const body = asRecord(await res.json());
        const mv = body['modVitals'];
        this._serverModVitals = { at: Date.now(), data: isRecord(mv) ? mv : null };
      } catch {
        this._serverModVitals = { at: Date.now(), data: null };
      } finally {
        this._serverModVitalsInflight = null;
      }
    })();
    return this._serverModVitalsInflight;
  }

  private _extractThirstInfoFromServerMod(
    data: UnknownRecord | null,
  ): { level: number; max: number; quenched: number | null; exhaustion: number | null } | null {
    if (!data) return null;
    const att = data['attachments'];
    if (isRecord(att)) {
      for (const [k, v] of Object.entries(att)) {
        if (!k.startsWith('thirst:') || !isRecord(v)) continue;
        const level = v['thirst'];
        if (typeof level === 'number' && Number.isFinite(level)) {
          return {
            level,
            max: 20,
            quenched: typeof v['quenched'] === 'number' ? v['quenched'] : null,
            exhaustion: typeof v['exhaustion'] === 'number' ? v['exhaustion'] : null,
          };
        }
      }
    }
    const nbt = data['nbtSummary'];
    if (isRecord(nbt) && typeof nbt['thirst'] === 'number') {
      return { level: nbt['thirst'], max: 20, quenched: typeof nbt['thirst_quenched'] === 'number' ? nbt['thirst_quenched'] : null, exhaustion: null };
    }
    return null;
  }

  private _extractNutritionFromServerMod(data: UnknownRecord | null): UnknownRecord | null {
    if (!data) return null;
    const att = data['attachments'];
    if (isRecord(att)) {
      for (const [k, v] of Object.entries(att)) {
        if (isRecord(v) && /dynamicnutrition/i.test(k) && isRecord(v['values'])) {
          return {
            values: v['values'],
            status: typeof v['lastStatus'] === 'string' ? v['lastStatus'] : null,
            categoryStatus: isRecord(v['effectStatus']) ? v['effectStatus'] : null,
            savedFoodPoints: typeof v['savedFoodPoints'] === 'number' ? v['savedFoodPoints'] : null,
          };
        }
      }
    }
    return null;
  }

  private async _fetchServerDigSpeeds(
    bot: MineflayerBotLike,
    positions: readonly { x: number; y: number; z: number }[],
    force = false,
  ): Promise<void> {
    const base = this._bridgeHttpOrigin;
    const playerName = bot.username;
    if (!base || !playerName || positions.length === 0) return;
    const now = Date.now();
    const need = force
      ? positions
      : positions.filter((p) => !this._serverDigSpeedFresh(p.x, p.y, p.z, bot, now));
    if (need.length === 0) return;
    try {
      const res = await fetch(`${base}/context/v1/players/${encodeURIComponent(playerName)}/dig-speed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ positions: need.slice(0, 32).map((p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })) }),
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return;
      const body = asRecord(await res.json());
      if (!Array.isArray(body['entries'])) return;
      const cache = this._serverDigSpeedCache ?? new Map<string, { at: number; info: UnknownRecord }>();
      this._serverDigSpeedCache = cache;
      if (cache.size > 256) cache.clear();
      for (const row of body['entries']) {
        if (!isRecord(row)) continue;
        const rx = Number(row['x']);
        const ry = Number(row['y']);
        const rz = Number(row['z']);
        if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz)) continue;
        if (row['loaded'] === false) continue;
        const rawSpeeds = row['itemSpeeds'];
        const normSpeeds: Record<string, number> = {};
        if (isRecord(rawSpeeds)) {
          for (const [sk, sv] of Object.entries(rawSpeeds)) {
            if (typeof sv === 'number' && Number.isFinite(sv)) normSpeeds[normalizeItemName(sk)] = sv;
          }
        }
        cache.set(`${rx},${ry},${rz}`, { at: Date.now(), info: { ...row, itemSpeeds: normSpeeds } });
      }
    } catch {
      /* fall back to local digTime / local tool table */
    }
  }

  /** Fresh, uncached proof for an explicitly requested tool denied by the client table. */
  private async _queryExplicitHarvest(
    bot: MineflayerBotLike,
    target: Vec3Like,
    blockName: string,
    itemName: string,
    signal: AbortSignal | undefined,
    deadlineMs: number,
  ): Promise<{ row: UnknownRecord | null; detail: string }> {
    const base = this._bridgeHttpOrigin;
    const playerName = bot.username;
    const unavailable = (detail: string): { row: null; detail: string } => ({ row: null, detail });
    if (!base || !playerName) return unavailable('SERVER_ENDPOINT_UNAVAILABLE');
    const budget = Math.min(1500, Math.floor(deadlineMs - Date.now()));
    if (budget <= 0 || signal?.aborted === true) return unavailable('SERVER_REQUEST_ABORTED');
    const timeout = AbortSignal.timeout(budget);
    const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    try {
      const res = await fetch(`${base}/context/v1/players/${encodeURIComponent(playerName)}/dig-speed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ positions: [{ x: target.x, y: target.y, z: target.z }] }),
        signal: requestSignal,
      });
      if (!res.ok) return unavailable('SERVER_HTTP_ERROR');
      const body = asRecord(await res.json());
      if (body['ok'] !== true || body['source'] !== 'server' || !Array.isArray(body['entries'])) {
        return unavailable('SERVER_RESPONSE_INVALID');
      }
      if (typeof body['heldItem'] !== 'string' || normalizeItemName(body['heldItem']) !== itemName) {
        return unavailable('SERVER_HELD_MISMATCH');
      }
      const candidates = body['entries'].filter((entry: unknown): entry is UnknownRecord =>
        isRecord(entry) && entry['x'] === target.x && entry['y'] === target.y && entry['z'] === target.z);
      if (candidates.length !== 1) return unavailable('SERVER_TARGET_UNCONFIRMED');
      const row = candidates[0];
      if (row?.['loaded'] !== true) return unavailable('SERVER_TARGET_UNLOADED');
      if (typeof row['block'] !== 'string' || normalizeItemName(row['block']) !== normalizeItemName(blockName)) {
        return unavailable('SERVER_BLOCK_MISMATCH');
      }
      if (row['heldItem'] !== body['heldItem']) return unavailable('SERVER_HELD_MISMATCH');
      if (row['canHarvestDrops'] === false) return { row, detail: 'SERVER_HARVEST_DENIED' };
      if (row['canHarvestDrops'] !== true) return unavailable('SERVER_HARVEST_UNKNOWN');
      return { row, detail: 'SERVER_HARVEST_CONFIRMED' };
    } catch {
      return unavailable(requestSignal.aborted ? 'SERVER_REQUEST_ABORTED' : 'SERVER_REQUEST_FAILED');
    }
  }

  private _serverDigSpeedFresh(x: number, y: number, z: number, bot: MineflayerBotLike, now = Date.now()): boolean {
    const entry = this._serverDigSpeedCache?.get(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`);
    if (!entry || now - entry.at > 3000) return false;
    const rawCachedHeld = entry.info['heldItem'];
    const cachedHeld = typeof rawCachedHeld === 'string' ? normalizeItemName(rawCachedHeld) : '';
    const currentHeld = normalizeItemName(bot.heldItem?.name ?? '');
    const norm = (n: string): string => (n === 'air' || n === 'minecraft:air' ? '' : n);
    return norm(cachedHeld) === norm(currentHeld);
  }

  private _cachedServerDig(x: number, y: number, z: number, bot: MineflayerBotLike): UnknownRecord | null {
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const fz = Math.floor(z);
    if (!this._serverDigSpeedFresh(fx, fy, fz, bot)) return null;
    return this._serverDigSpeedCache?.get(`${fx},${fy},${fz}`)?.info ?? null;
  }

  private async _syncUseInventory(bot: MineflayerBotLike): Promise<void> {
    // Read the live window after the awaited action; do not reuse narrowing
    // from before activation, which may have opened a screen meanwhile.
    if (!bot.currentWindow && bot._syncWindow && bot.inventory) {
      await finishWithin(bot._syncWindow(bot.inventory), 2000).catch((): void => undefined);
    }
  }

  private _inventoryItemCounts(bot: MineflayerBotLike): Map<string, number> {
    const counts = new Map<string, number>();
    for (const slot of bot.inventory?.slots ?? []) {
      if (!slot || typeof slot.name !== 'string' || slot.name === '') continue;
      const name = normalizeItemName(slot.name);
      counts.set(name, (counts.get(name) ?? 0) + (typeof slot.count === 'number' ? slot.count : 1));
    }
    return counts;
  }

  private _diffInventoryCounts(before: Map<string, number>, after: Map<string, number>): { added: { name: string; count: number }[]; removed: { name: string; count: number }[] } {
    const names = new Set<string>([...before.keys(), ...after.keys()]);
    const added: { name: string; count: number }[] = [];
    const removed: { name: string; count: number }[] = [];
    for (const n of names) {
      const d = (after.get(n) ?? 0) - (before.get(n) ?? 0);
      if (d > 0) added.push({ name: n, count: d });
      else if (d < 0) removed.push({ name: n, count: -d });
    }
    return { added, removed };
  }

  private _nearbyWaterSources(
    bot: MineflayerBotLike,
    radius = 10,
    maxCount = 4,
  ): WaterSourceInfo[] {
    const ent = bot.entity;
    if (!ent) return [];
    const cx = Math.floor(ent.position.x);
    const cy = Math.floor(ent.position.y);
    const cz = Math.floor(ent.position.z);
    const key = `${String(cx)},${String(cy)},${String(cz)},${String(radius)}`;
    const now = Date.now();
    if (this._waterSourceCache?.key === key && now - this._waterSourceCache.at < 2500) {
      return this._waterSourceCache.sources.slice(0, maxCount);
    }
    const eye = ent.position.offset(0, 1.62, 0);
    const found: WaterSourceInfo[] = [];
    for (let dy = -6; dy <= 5; dy += 1) {
      const y = cy + dy;
      for (let dz = -radius; dz <= radius; dz += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          const pos = new Vec3(cx + dx, y, cz + dz);
          const block = bot.blockAt(pos, false);
          if (!block || !isWaterBlockName(block.name)) continue;
          const meta = asRecord(block)['metadata'];
          if (typeof meta === 'number' && meta > 0) continue;
          const above = bot.blockAt(pos.offset(0, 1, 0), false);
          const openAbove = above?.boundingBox !== 'block';
          let visibleNow = false;
          try {
            visibleNow = this._checkLineOfSight(bot, pos.offset(0.5, 0.85, 0.5), [pos]);
          } catch {
            visibleNow = false;
          }
          found.push({
            x: pos.x, y: pos.y, z: pos.z,
            distance: r3(eye.distanceTo(pos.offset(0.5, 0.5, 0.5))),
            openAbove, visibleNow,
          });
        }
      }
    }
    found.sort((a, b) => {
      const rankA = (a.visibleNow ? 2 : 0) + (a.openAbove ? 1 : 0);
      const rankB = (b.visibleNow ? 2 : 0) + (b.openAbove ? 1 : 0);
      return rankB !== rankA ? rankB - rankA : a.distance - b.distance;
    });
    const sources = found.slice(0, Math.max(maxCount, 6));
    this._waterSourceCache = { at: now, key, sources };
    return sources.slice(0, maxCount);
  }

  private _healthWarnings(health: number | null, food: number | null): UnknownRecord[] {
    const warnings: UnknownRecord[] = [];
    if (typeof health === 'number' && health > 0 && health <= DANGER_HEALTH) {
      warnings.push({
        code: 'LOW_HEALTH',
        message: `Health is low (${Math.round(health * 10) / 10}/20). Movement and combat are NOT locked: eat food via mc_inventory({action:"eat"}) to regenerate or retreat to a safe area; /heal and /kill do not work without server permission.`,
      });
    }
    if (typeof health === 'number' && health > 0 && health < 20 && typeof food === 'number' && food >= 18) {
      const now = Date.now();
      const stall = this._regenStall ?? null;
      if (!stall || health >= stall.health) {
        this._regenStall = { health, since: now };
      } else if (now - stall.since >= 45000) {
        warnings.push({
          code: 'REGEN_STALLED',
          message: 'HP has not increased for 45s despite food>=18 (server natural regen may be off or blocked by a mod/debuff). Retreat to a safe spot with mc_goto emergencyEscape:true; do not spam /kill or /heal.',
        });
      }
    } else {
      this._regenStall = null;
    }
    return warnings;
  }

  async observe(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const { bot } = this._requireInWorld();
    const blockQuery = args['action'] === 'blocks' ? args : undefined;
    const radius = clampInt(args['radius'], blockQuery ? 1 : 2, blockQuery ? 32 : 16, 8);
    const entityRadius = clampInt(args['entityRadius'], 1, 64, 16);
    const includeBlocks = args['includeBlocks'] !== false;
    const includeEntities = args['includeEntities'] !== false;
    const includeInventory = args['includeInventory'] !== false;
    const chatLimit = clampInt(args['chatLimit'], 0, 50, 5);
    await this._refreshServerModVitals(bot);
    const st = this.state();
    const out: UnknownRecord = {
      backend: 'mineflayer',
      mode: this.mode,
      adapter: this._adapterId(),
      observedAt: new Date().toISOString(),
      state: st,
    };

    if (includeBlocks) {
      let nearbyBlocks = this._scanNearbyBlocks(radius, blockQuery);
      if (nearbyBlocks.unloaded > 0) {
        try {
          if (typeof bot.waitForChunksToLoad === 'function') {
            await finishWithin(bot.waitForChunksToLoad(), 2500);
          }
        } catch {
          /* ignore */
        }
        await sleep(150);
        nearbyBlocks = this._scanNearbyBlocks(radius, blockQuery);
      }
      if (blockQuery && isRecord(blockQuery['bounds']) && nearbyBlocks.scanned <= 64) {
        // Small explicit precise bounds only: avoid expanding normal radius
        // observations and every navigation sample with block metadata.
        const targets = nearbyBlocks.positions.flatMap((p) => {
          const b = bot.blockAt(new Vec3(p.x, p.y, p.z), false);
          return b?.name === p.name && b.stateId !== undefined ? [{ stateId: b.stateId, name: p.name }] : [];
        });
        await this._compatBlockStates?.ensureMany(targets);
        // Re-read only the returned positions, not the entire scan. The cache
        // already queues distinct IDs during sampling; this is a snapshot of
        // current wire IDs and available properties, not texture geometry.
        const exact = nearbyBlocks.positions.map((p) => {
          const b = bot.blockAt(new Vec3(p.x, p.y, p.z), false);
          if (b?.name !== p.name) return p;
          const shapes = asRecord(b)['shapes'];
          return {
            ...p,
            stateId: b.stateId ?? null,
            properties: readBlockProperties(b),
            propertiesSource: b._mcAgentStateProperties !== undefined ? 'compat_wire_state'
              : p.name.includes(':') && !p.name.startsWith('minecraft:') ? 'unresolved_compat_state' : 'native_registry',
            boundingBox: b.boundingBox ?? null,
            // Only observed client-side collision, not authoritative server
            // voxel geometry. Cap uncommon multi-box shapes in tool output.
            ...(Array.isArray(shapes) ? {
              clientCollisionShapes: shapes.slice(0, 16),
              clientCollisionShapesTruncated: shapes.length > 16,
            } : {}),
          };
        });
        out['nearbyBlocks'] = { ...nearbyBlocks, positions: exact };
      } else out['nearbyBlocks'] = nearbyBlocks;
    }
    let nearbyEntities: { entities: { name: string | null; zhName?: string; distance: number }[] } | null = null;
    if (includeEntities) {
      nearbyEntities = this._listEntities(entityRadius, 30);
      out['nearbyEntities'] = nearbyEntities;
      out['nearbyDrops'] = this._listDrops(entityRadius, undefined, 24);
    }
    if (includeInventory) out['inventory'] = this._inventorySnapshot();
    if (chatLimit > 0) out['chat'] = this.chatLog.slice(-chatLimit);

    const warnings: UnknownRecord[] = Array.isArray(st['warnings']) ? (st['warnings'] as UnknownRecord[]) : [];
    const gameRec = asRecord(st['game']);
    const gm = typeof gameRec['gameMode'] === 'string' ? gameRec['gameMode'].toLowerCase() : '';
    if (gm !== 'creative' && gm !== 'spectator') {
      const food = st['food'];
      if (typeof food === 'number' && food <= 8) {
        warnings.push({ code: 'LOW_FOOD', message: `Hunger is low (${food}/20)` });
      }
      const timeRec = asRecord(st['time']);
      if (timeRec['isDay'] === false) {
        warnings.push({ code: 'NIGHT_TIME', message: 'It is currently night — hostile mobs spawn outdoors' });
      }
      const hostiles = (nearbyEntities?.entities ?? []).filter((e): boolean => {
        const profile = classifyHostile(e.name);
        return profile.hostile && !profile.passiveUntilProvoked && e.distance <= 14;
      });
      const nearest = hostiles[0];
      if (nearest) {
        warnings.push({
          code: 'HOSTILES_NEARBY',
          count: hostiles.length,
          nearest: { name: nearest.name, zhName: nearest.zhName ?? null, distance: nearest.distance },
          message: `${hostiles.length} hostile(s) nearby; closest: ${nearest.zhName ?? nearest.name ?? 'hostile'} (${nearest.distance}m)`,
        });
      }
    }
    if (warnings.length > 0) out['warnings'] = warnings;
    return out;
  }

  private _scanNearbyBlocks(radius: number, query?: UnknownRecord): {
    radius: number;
    origin: { x: number; y: number; z: number };
    scanned: number;
    unloaded: number;
    complete: boolean;
    nonAir: number;
    counts: Record<string, number>;
    labels: Record<string, string>;
    nearest: Record<string, { x: number; y: number; z: number; distance: number }>;
    positions: { name: string; x: number; y: number; z: number; distance: number }[];
    truncated: boolean;
  } {
    const { bot, entity } = this._requireInWorld();
    const box = asRecord(query?.['bounds']);
    const min = scanPoint(box['min']);
    const max = scanPoint(box['max']);
    const bounds = min && max ? normalizeBounds3D({ min, max }) : null;
    const center = scanPoint(query?.['center']) ?? (min && max ? min.plus(max).scaled(0.5) : entity.position);
    const base = center.floored();
    const types = query?.['blockTypes'];
    const wanted = Array.isArray(types) && types.length > 0 ? new Set(types.map(normalizeItemName)) : null;
    const typeLimit = clampInt(query?.['limit'], 1, 500, 40);
    const counts: Record<string, number> = {};
    const nearest: Record<string, { x: number; y: number; z: number; distance: number }> = {};
    const nearestSq = new Map<string, number>();
    const matchedPositions: { name: string; x: number; y: number; z: number; distance: number }[] = [];
    let scanned = 0;
    let unloaded = 0;
    let nonAir = 0;
    const r2 = radius * radius;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dy = -radius; dy <= radius; dy++) {
        const xy2 = dx * dx + dy * dy;
        if (xy2 > r2) continue;
        const limit = Math.floor(Math.sqrt(r2 - xy2));
        for (let dz = -limit; dz <= limit; dz++) {
          const d2 = xy2 + dz * dz;
          const pos = new Vec3(base.x + dx, base.y + dy, base.z + dz);
          if (bounds && (pos.x < bounds.min.x || pos.x > bounds.max.x
            || pos.y < bounds.min.y || pos.y > bounds.max.y
            || pos.z < bounds.min.z || pos.z > bounds.max.z)) continue;
          scanned += 1;
          const block = bot.blockAt(pos, false);
          if (!block) {
            unloaded += 1;
            continue;
          }
          const name = block.name;
          if (!name || name === 'air' || name === 'cave_air' || name === 'void_air') continue;
          nonAir += 1;
          counts[name] = (counts[name] ?? 0) + 1;
          if (wanted && !wanted.has(normalizeItemName(name))) continue;
          const distance = Math.round(Math.sqrt(d2) * 100) / 100;
          if (d2 < (nearestSq.get(name) ?? Infinity)) {
            nearestSq.set(name, d2);
            nearest[name] = {
              x: base.x + dx,
              y: base.y + dy,
              z: base.z + dz,
              distance,
            };
          }
          if (matchedPositions.length < 512) {
            matchedPositions.push({ name, x: base.x + dx, y: base.y + dy, z: base.z + dz, distance });
          }
        }
      }
    }
    // Keep scan coverage independent of the requested types: a valid empty
    // match must not trigger the unloaded-chunk retry in observe().
    const matches = Object.entries(counts)
      .filter(([name]) => !wanted || wanted.has(normalizeItemName(name)))
      .sort((a, b): number => b[1] - a[1]);
    const sortedCounts = Object.fromEntries(matches.slice(0, typeLimit));
    const labels: Record<string, string> = {};
    for (const bName of Object.keys(sortedCounts)) {
      const loc = describeBlock(bName);
      if (loc.zhName) labels[bName] = loc.zhName;
    }
    return {
      radius,
      origin: { x: base.x, y: base.y, z: base.z },
      scanned,
      unloaded,
      complete: unloaded === 0,
      nonAir,
      counts: sortedCounts,
      labels,
      nearest: query
        ? Object.fromEntries(Object.entries(nearest).filter(([name]) => Object.hasOwn(sortedCounts, name)))
        : nearest,
      positions: matchedPositions
        .filter((entry) => !query || Object.hasOwn(sortedCounts, entry.name))
        .sort((a, b) => a.distance - b.distance)
        .slice(0, 128),
      truncated: matches.length > typeLimit,
    };
  }

  private _listEntities(radius: number, limit = 50): {
    radius: number;
    total: number;
    entities: {
      id: number;
      type: string | null;
      name: string | null;
      displayName: string | null;
      zhName?: string;
      description?: string;
      username: string | null;
      position: { x: number; y: number; z: number } | null;
      distance: number;
      health?: number;
      player?: boolean;
      itemName?: string;
      itemCount?: number;
      item?: SerializedItem;
    }[];
    truncated: boolean;
  } {
    const { bot, entity: self } = this._requireInWorld();
    const list: {
      id: number;
      type: string | null;
      name: string | null;
      displayName: string | null;
      zhName?: string;
      description?: string;
      username: string | null;
      position: { x: number; y: number; z: number } | null;
      distance: number;
      health?: number;
      player?: boolean;
      itemName?: string;
      itemCount?: number;
      item?: SerializedItem;
    }[] = [];
    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e === self) continue;
      const dist = e.position.distanceTo(self.position);
      if (dist > radius) continue;
      const eName = e.name ?? e.displayName ?? null;
      const loc: { zhName?: string | null; description?: string | null } = e.player
        ? {}
        : describeEntity(eName, { displayName: e.displayName ?? null });
      const droppedStack = entityItemStack(e);
      const droppedItem = droppedStack ? itemObj(droppedStack, bot.registry ?? null) : null;
      list.push({
        id: e.id,
        type: e.type ?? e.kind ?? null,
        name: eName,
        displayName: e.displayName ?? null,
        ...(loc.zhName ? { zhName: loc.zhName } : {}),
        ...(loc.description ? { description: loc.description } : {}),
        username: e.username ?? null,
        position: posObj(e.position),
        distance: Math.round(dist * 100) / 100,
        ...(e.health !== undefined ? { health: e.health } : {}),
        ...(e.player ? { player: true } : {}),
        ...(droppedItem?.name ? { itemName: droppedItem.name, itemCount: droppedItem.count, item: droppedItem } : {}),
      });
    }
    list.sort((a, b): number => a.distance - b.distance);
    return { radius, total: list.length, entities: list.slice(0, limit), truncated: list.length > limit };
  }

  private _inventorySnapshot(): {
    selectedSlot: number | null;
    mainHand: SerializedItem | null;
    offHand: SerializedItem | null;
    armor: SerializedItem[];
    items: SerializedItem[];
    counts: Record<string, number>;
    itemCount: number;
    emptySlots: number;
  } {
    const bot = this._requireBot();
    const rawSlots = bot.inventory?.slots ?? [];
    const win = bot.currentWindow ?? null;
    const invStart = typeof win?.inventoryStart === 'number' && Number.isInteger(win.inventoryStart)
      ? win.inventoryStart
      : null;
    const invEnd = typeof win?.inventoryEnd === 'number' && Number.isInteger(win.inventoryEnd)
      ? win.inventoryEnd
      : null;
    const winSlots = Array.isArray(win?.slots) ? win.slots : null;
    const useOpenWindow = winSlots !== null && invStart !== null && invEnd !== null && invEnd > invStart;
    const baseInvStart = typeof bot.inventory?.inventoryStart === 'number' && Number.isInteger(bot.inventory.inventoryStart)
      ? bot.inventory.inventoryStart
      : 9;
    const selectedSlot = bot.quickBarSlot ?? null;

    const items: SerializedItem[] = [];
    let emptySlots = 0;
    let mainHand: SerializedItem | null = null;

    if (useOpenWindow) {
      const slotOffset = invStart - baseInvStart;
      const limit = Math.min(invEnd, winSlots.length);
      for (let wSlot = invStart; wSlot < limit; wSlot++) {
        const rawItem = winSlots[wSlot];
        const playerSlot = wSlot - slotOffset;
        if (!rawItem) {
          emptySlots += 1;
          continue;
        }
        const serialized = itemObj(rawItem, bot.registry ?? null);
        if (!serialized) {
          emptySlots += 1;
          continue;
        }
        const mapped: SerializedItem = { ...serialized, slot: playerSlot };
        items.push(mapped);
        if (selectedSlot !== null && playerSlot === 36 + selectedSlot) {
          mainHand = mapped;
        }
      }
      if (mainHand === null && selectedSlot === null) {
        mainHand = itemObj(bot.heldItem);
      }
    } else {
      for (const rawItem of bot.inventory?.items?.() ?? []) {
        const serialized = itemObj(rawItem, bot.registry ?? null);
        if (serialized) items.push(serialized);
      }
      for (let s = 9; s <= 44; s++) {
        if (!rawSlots[s]) emptySlots += 1;
      }
      mainHand = itemObj(bot.heldItem);
    }

    const counts: Record<string, number> = {};
    for (const it of items) counts[it.name] = (counts[it.name] ?? 0) + it.count;
    const armor: SerializedItem[] = [];
    for (const s of [5, 6, 7, 8]) {
      const slotItem = itemObj(rawSlots[s]);
      if (slotItem) armor.push(slotItem);
    }
    return {
      selectedSlot,
      mainHand,
      offHand: itemObj(rawSlots[45] ?? null),
      armor,
      items,
      counts,
      itemCount: items.reduce((n, it): number => n + it.count, 0),
      emptySlots,
    };
  }

  async inventory(): Promise<UnknownRecord> {
    const bot = this._requireBot();
    this._assertWindowSynchronized(bot.currentWindow?.id ?? 0);
    // Force an authoritative server resync when no container is open so stale
    // client caches (e.g. glass_bottle after server filled potion) self-heal immediately.
    if (!bot.currentWindow && bot._syncWindow && bot.inventory) {
      await finishWithin(bot._syncWindow(bot.inventory), 2000).catch((): void => undefined);
    }
    return { ok: true, backend: 'mineflayer', ...this._inventorySnapshot() };
  }

  private _assertWindowSynchronized(windowId: number): void {
    const failure = this.protocolDiagnostics?.windowSyncError(windowId);
    if (failure === undefined) return;
    throw new AgentError(CODES.BACKEND_ERROR, 'Inventory or container data could not be decoded; contents are unknown until a fresh snapshot arrives', {
      reason: 'INVENTORY_UNSYNCED',
      windowId,
      packetId: failure.packetId,
      at: failure.at,
    });
  }

  container(): Promise<UnknownRecord> {
    const bot = this._requireBot();
    const win = bot.currentWindow ?? null;
    this._assertWindowSynchronized(win?.id ?? 0);
    // Mineflayer creates `bot.currentWindow` immediately on `open_window` before
    // `window_items` arrives, and only emits `windowOpen` once slot contents are
    // populated. Wait until that window is synchronized before reporting it open.
    const windowReady = win !== null && this._readyWindow === win;
    if (!win || !windowReady) {
      const invSlots = (bot.inventory?.slots ?? []).map((item, index) => ({
        index,
        isPlayerSlot: true,
        ...(item ? { item: itemObj(item, bot.registry ?? null) } : { empty: true }),
      }));
      return Promise.resolve({
        ok: true,
        backend: 'mineflayer',
        open: false,
        ...(win !== null ? { opening: true, pendingWindowId: win.id ?? null } : {}),
        isPlayerInventory: true,
        screen: null,
        menuType: 'minecraft:player_inventory',
        windowId: 0,
        title: null,
        containerSlotCount: 0,
        totalSlots: invSlots.length,
        slots: invSlots,
        carried: itemObj(bot.inventory?.selectedItem ?? null),
        selectedSlot: bot.quickBarSlot ?? null,
      });
    }
    const invStart = typeof win.inventoryStart === 'number'
      ? win.inventoryStart
      : Math.max(0, (win.slots?.length ?? 0) - 36);
    const slots = (win.slots ?? []).map((item, index) => ({
      index,
      isPlayerSlot: index >= invStart,
      ...(item ? { item: itemObj(item, bot.registry ?? null) } : { empty: true }),
    }));
    const rawType = typeof win.type === 'string' && win.type !== '' ? win.type : 'container';
    const screenType = rawType.includes(':') ? rawType : `minecraft:${rawType}`;
    return Promise.resolve({
      ok: true,
      backend: 'mineflayer',
      open: true,
      isPlayerInventory: false,
      screen: screenType,
      menuType: screenType,
      windowId: win.id ?? null,
      title: win.title ? flattenChat(win.title) : null,
      containerSlotCount: invStart,
      totalSlots: slots.length,
      slots,
      carried: itemObj(win.selectedItem ?? null, bot.registry ?? null),
      selectedSlot: bot.quickBarSlot ?? null,
    });
  }

  async closeContainer(): Promise<UnknownRecord> {
    const bot = this._requireBot();
    if (bot.currentWindow) {
      try {
        bot.closeWindow(bot.currentWindow);
      } catch {
        /* ignore */
      }
      await this._waitTicks(2).catch((): void => undefined);
    }
    return { ok: true, backend: 'mineflayer', closed: true };
  }

  async screen(): Promise<UnknownRecord> {
    const c = await this.container();
    if (!c['open']) {
      return {
        backend: 'mineflayer',
        screen: null,
        open: false,
        containerSlotCount: 0,
        slots: c['slots'],
        selectedSlot: c['selectedSlot'],
        note: 'No container/window open. Mineflayer bots have no rendered GUI; use mc_observe/mc_status for world data.',
      };
    }
    return {
      backend: 'mineflayer',
      screen: c['screen'],
      open: true,
      menuType: c['menuType'],
      windowId: c['windowId'],
      title: c['title'],
      containerSlotCount: c['containerSlotCount'],
      totalSlots: c['totalSlots'],
      slots: c['slots'],
      carried: c['carried'],
      selectedSlot: c['selectedSlot'],
    };
  }

  /**
   * Full Block creation also decodes biome, lighting and block entities. Terrain
   * projections discard air, so skip only the canonical wire air state in a
   * loaded native column. Nonzero (including unknown/modded) states retain the
   * exact original blockAt path, including compatibility wrappers/properties.
   * Adapted/modded, legacy, and unsupported column implementations fall back.
   */
  private _terrainBlockReader(
    bot: MineflayerBotLike,
    column: unknown,
  ): TerrainBlockReader {
    const readBlock: TerrainBlockReader = (point) => bot.blockAt(point, false);
    if (this.mode !== 'mineflayer' || this.adapter !== null || this.moddedRegistry !== null
      || bot._moddedRegistry !== undefined || bot.supportFeature?.('blockStateId') !== true
      || bot.registry?.blocksByStateId?.[0]?.name !== 'air'
      || !isRecord(column) || typeof column['getBlockStateId'] !== 'function') {
      return readBlock;
    }
    const getStateId = column['getBlockStateId'] as (point: Vec3Like) => unknown;
    const local = new Vec3(0, 0, 0);
    let fastPath = true;
    return (point: Vec3Like): MineflayerBlockLike | null => {
      if (fastPath) {
        local.x = Math.floor(point.x) & 15;
        local.y = Math.floor(point.y);
        local.z = Math.floor(point.z) & 15;
        try {
          if (getStateId.call(column, local) === 0) return null;
        } catch {
          // Optional fast path must not make an otherwise readable column fail.
          fastPath = false;
        }
      }
      return readBlock(point);
    };
  }

  surfaceMap(args: UnknownRecord = {}): UnknownRecord {
    const { bot, entity } = this._requireInWorld();
    const serverVdRaw = this.serverViewDistance ?? bot.game?.serverViewDistance ?? null;
    const serverVd = typeof serverVdRaw === 'number' && Number.isFinite(serverVdRaw) && serverVdRaw > 0
      ? Math.floor(serverVdRaw)
      : 8;
    const serverRadius = Math.max(16, Math.min(144, serverVd * 16));
    const reqRadius = typeof args['radius'] === 'number' && Number.isFinite(args['radius']) && args['radius'] > 0
      ? Math.floor(args['radius'])
      : Math.min(128, serverRadius);
    // Always respect the server's view-distance limit and keep 1x1 block precision (no checkerboard gaps).
    const radius = Math.max(8, Math.min(reqRadius, serverRadius));
    const maxColumns = clampInt(args['maxColumns'], 64, 120_000, 100_000);
    const step = Math.max(1, Math.ceil(Math.sqrt((radius * 2 + 1) * (radius * 2 + 1) / maxColumns)));
    const ox = Math.floor(entity.position.x);
    const oy = Math.floor(entity.position.y);
    const oz = Math.floor(entity.position.z);
    const yTop = Math.min(319, oy + 40);
    const yBottom = Math.max(-64, oy - 32);
    const minX = ox - radius;
    const maxX = ox + radius;
    const minZ = oz - radius;
    const maxZ = oz + radius;
    const getColumn = bot.world?.getColumn;
    const cells: { x: number; z: number; kind: string; blockName: string; height: number; observedAt: number }[] = [];
    const observedAt = Date.now();
    const columnReaders = new Map<string, TerrainBlockReader | null>();
    const fallbackReader: TerrainBlockReader = (point) => bot.blockAt(point, false);
    const probe = new Vec3(0, 0, 0);
    for (let x = minX; x <= maxX; x += step) {
      const cx = Math.floor(x / 16);
      probe.x = x;
      for (let z = minZ; z <= maxZ; z += step) {
        const cz = Math.floor(z / 16);
        let readBlock = fallbackReader;
        if (typeof getColumn === 'function') {
          const cKey = `${String(cx)},${String(cz)}`;
          let reader = columnReaders.get(cKey);
          if (reader === undefined) {
            const col = getColumn.call(bot.world, cx, cz);
            reader = col === null || col === undefined ? null : this._terrainBlockReader(bot, col);
            columnReaders.set(cKey, reader);
          }
          if (reader === null) continue;
          readBlock = reader;
        }
        probe.z = z;
        for (let y = yTop; y >= yBottom; y -= 1) {
          probe.y = y;
          const block = readBlock(probe);
          if (!block) continue;
          const name = block.name;
          if (!name || name === 'air' || name === 'cave_air' || name === 'void_air' || isAirBlockName(name)) continue;
          cells.push({ x, z, kind: name, blockName: name, height: y, observedAt });
          break;
        }
        if (cells.length >= maxColumns) break;
      }
      if (cells.length >= maxColumns) break;
    }
    return {
      ok: true,
      serverViewDistance: serverVd,
      simulationDistance: this.simulationDistance ?? null,
      radiusBlocks: radius,
      cellSize: step,
      origin: { x: ox, y: oy, z: oz },
      cellCount: cells.length,
      cells,
    };
  }

  voxelRegion(args: UnknownRecord = {}): UnknownRecord {
    const { bot, entity } = this._requireInWorld();
    const ox = Math.floor(typeof args['x'] === 'number' && Number.isFinite(args['x']) ? args['x'] : entity.position.x);
    const oy = Math.floor(typeof args['y'] === 'number' && Number.isFinite(args['y']) ? args['y'] : entity.position.y);
    const oz = Math.floor(typeof args['z'] === 'number' && Number.isFinite(args['z']) ? args['z'] : entity.position.z);
    const radius = clampInt(args['radius'], 4, 24, 14);
    const yBelow = clampInt(args['yBelow'], 2, 16, 8);
    const yAbove = clampInt(args['yAbove'], 2, 20, 10);
    const yMin = Math.max(-64, oy - yBelow);
    const yMax = Math.min(319, oy + yAbove);
    const minX = ox - radius;
    const maxX = ox + radius;
    const minZ = oz - radius;
    const maxZ = oz + radius;
    const sx = maxX - minX + 1;
    const sy = yMax - yMin + 1;
    const sz = maxZ - minZ + 1;
    const total = sx * sy * sz;

    // Cache block names in a flat array so we can cull strictly occluded interior blocks in O(n).
    const names = new Array<string>(total).fill('');
    const opaque = new Uint8Array(total);
    const idxOf = (x: number, y: number, z: number): number =>
      (y - yMin) * sx * sz + (z - minZ) * sx + (x - minX);
    const isSeeThrough = (name: string): boolean =>
      name === ''
      || isAirBlockName(name)
      || isWaterBlockName(name)
      || isLavaBlockName(name)
      || /leaves|glass|fence|pane|door|trapdoor|torch|lantern|wheat|sapling|grass|fern|flower|sprout|mushroom|sugar_cane|crop|carpet|slab|stairs|bed|chest|table|furnace|sign|banner|vine|lily|seagrass|ladder|rail|button|plate|lever|water/i.test(name);

    const getColumn = bot.world?.getColumn;
    const columnReaders = new Map<string, TerrainBlockReader | null>();
    const fallbackReader: TerrainBlockReader = (point) => bot.blockAt(point, false);
    const readerAt = (x: number, z: number): TerrainBlockReader | null => {
      if (typeof getColumn !== 'function') return fallbackReader;
      const cx = Math.floor(x / 16);
      const cz = Math.floor(z / 16);
      const key = `${String(cx)},${String(cz)}`;
      let reader = columnReaders.get(key);
      if (reader === undefined) {
        const col = getColumn.call(bot.world, cx, cz);
        reader = col === null || col === undefined ? null : this._terrainBlockReader(bot, col);
        columnReaders.set(key, reader);
      }
      return reader;
    };
    for (let x = minX; x <= maxX; x += 1) {
      for (let z = minZ; z <= maxZ; z += 1) {
        const readBlock = readerAt(x, z);
        if (readBlock === null) continue;
        for (let y = yMin; y <= yMax; y += 1) {
          const b = readBlock(new Vec3(x, y, z));
          if (!b?.name || isAirBlockName(b.name)) continue;
          const idx = idxOf(x, y, z);
          const clean = normalizeItemName(b.name);
          names[idx] = clean;
          opaque[idx] = isSeeThrough(clean) ? 0 : 1;
        }
      }
    }

    // Palette-encode only surface/non-occluded voxels so snapshots stay small & fast.
    const palette: string[] = [];
    const paletteIdx = new Map<string, number>();
    const voxels: [number, number, number, number][] = [];
    const exposed = (x: number, y: number, z: number): boolean => {
      if (x === minX || x === maxX || y === yMin || y === yMax || z === minZ || z === maxZ) return true;
      return opaque[idxOf(x + 1, y, z)] === 0
        || opaque[idxOf(x - 1, y, z)] === 0
        || opaque[idxOf(x, y + 1, z)] === 0
        || opaque[idxOf(x, y - 1, z)] === 0
        || opaque[idxOf(x, y, z + 1)] === 0
        || opaque[idxOf(x, y, z - 1)] === 0;
    };
    for (let y = yMin; y <= yMax; y += 1) {
      for (let z = minZ; z <= maxZ; z += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          const name = names[idxOf(x, y, z)] ?? '';
          if (!name) continue;
          if (args['includeInterior'] !== true && !exposed(x, y, z)) continue;
          let pi = paletteIdx.get(name);
          if (pi === undefined) {
            pi = palette.length;
            palette.push(name);
            paletteIdx.set(name, pi);
          }
          voxels.push([x, y, z, pi]);
        }
      }
    }

    const entities: UnknownRecord[] = [];
    const allEntities = bot.entities ?? {};
    const entRadius = radius + 10;
    for (const key of Object.keys(allEntities)) {
      const e = allEntities[key] as {
        id?: number;
        name?: string;
        type?: string;
        username?: string;
        position?: Vec3Like;
        yaw?: number;
      } | undefined;
      if (!e?.position || e === entity) continue;
      const dx = e.position.x - ox;
      const dz = e.position.z - oz;
      if (Math.abs(dx) > entRadius || Math.abs(dz) > entRadius) continue;
      const entName = normalizeItemName(e.name ?? e.username ?? e.type ?? 'entity');
      const entType = (e.type ?? '').toLowerCase();
      const observedHostile = (typeof e.id === 'number' && this._observedHostileIds.has(e.id))
        || this._observedHostileNames.has(entName);
      const isHostile = observedHostile
        || entType === 'hostile'
        || /zombie|skeleton|creeper|spider|pillager|vindicator|evoker|witch|enderman|phantom|drowned|husk|stray|blaze|ghast|slime|piglin/i.test(entName);
      const isPlayer = entType === 'player';
      entities.push({
        id: typeof e.id === 'number' ? e.id : null,
        name: e.username ?? entName,
        type: entType || 'other',
        x: r3(e.position.x),
        y: r3(e.position.y),
        z: r3(e.position.z),
        yawDeg: typeof e.yaw === 'number' ? r3((-e.yaw * 180) / Math.PI) : 0,
        isHostile,
        isPlayer,
      });
    }

    const timeOfDay = typeof bot.time?.timeOfDay === 'number' ? Math.floor(bot.time.timeOfDay) : null;
    const isDay = timeOfDay === null ? null : timeOfDay < 12_500 || timeOfDay > 23_500;
    const selfState = this.state();
    const rawDim = selfState['dimension'];
    const dim = typeof rawDim === 'string' && rawDim !== ''
      ? rawDim
      : (bot.game?.dimension ?? 'overworld');
    return {
      ok: true,
      capturedAt: Date.now(),
      dimension: dim,
      origin: { x: ox, y: oy, z: oz },
      radius,
      yMin,
      yMax,
      timeOfDay,
      isDay,
      isRaining: Boolean(bot.isRaining),
      self: {
        name: bot.username ?? 'AgentBot',
        x: r3(entity.position.x),
        y: r3(entity.position.y),
        z: r3(entity.position.z),
        yawDeg: typeof entity.yaw === 'number' ? r3((-entity.yaw * 180) / Math.PI) : 0,
        pitchDeg: typeof entity.pitch === 'number' ? r3((entity.pitch * 180) / Math.PI) : 0,
        health: typeof bot.health === 'number' ? r3(bot.health) : null,
        food: typeof bot.food === 'number' ? Math.floor(bot.food) : null,
        inWater: Boolean(entity.isInWater),
        heldItem: bot.heldItem?.name ? normalizeItemName(bot.heldItem.name) : null,
      },
      entities,
      palette,
      voxels,
      voxelCount: voxels.length,
      lastDamage: this._lastDamage,
      lastDeath: this._lastDeath,
      actionBar: this._lastActionBar?.text ?? null,
    };
  }

  captureChunkColumn(args: UnknownRecord = {}): UnknownRecord | null {
    const { bot, entity } = this._requireInWorld();
    const cx = Math.floor(Number(args['chunkX']));
    const cz = Math.floor(Number(args['chunkZ']));
    if (!Number.isFinite(cx) || !Number.isFinite(cz)) return null;
    const getColumn = bot.world?.getColumn;
    const column = typeof getColumn === 'function' ? getColumn.call(bot.world, cx, cz) : undefined;
    if (typeof getColumn === 'function' && (column === null || column === undefined)) return null;
    const readBlock = this._terrainBlockReader(bot, column);
    const oy = Math.floor(entity.position.y);
    const yMin = Math.max(-64, Math.floor(typeof args['minY'] === 'number' && Number.isFinite(args['minY']) ? args['minY'] : oy - 24));
    const yMax = Math.min(319, Math.floor(typeof args['maxY'] === 'number' && Number.isFinite(args['maxY']) ? args['maxY'] : oy + 40));
    if (yMax < yMin) return null;

    const height = yMax - yMin + 1;
    const indices = new Uint16Array(height * 256);
    const palette: { readonly name: string; readonly stateId?: number; readonly props?: Readonly<Record<string, string>> }[] = [
      { name: 'air' },
    ];
    const paletteMap = new Map<string, number>();
    const probe = new Vec3(0, 0, 0);
    const baseX = cx * 16;
    const baseZ = cz * 16;

    for (let lx = 0; lx < 16; lx += 1) {
      probe.x = baseX + lx;
      for (let lz = 0; lz < 16; lz += 1) {
        probe.z = baseZ + lz;
        for (let y = yMin; y <= yMax; y += 1) {
          probe.y = y;
          const b = readBlock(probe);
          if (!b?.name || isAirBlockName(b.name)) continue;
          const bRec = b as unknown as Record<string, unknown>;
          const clean = normalizeItemName(b.name);
          const rawSid = bRec['stateId'];
          const sid = typeof rawSid === 'number' && Number.isInteger(rawSid) ? rawSid : undefined;
          let key = sid !== undefined ? `${clean}#${String(sid)}` : clean;
          let pi = paletteMap.get(key);
          if (pi === undefined) {
            let props: Record<string, string> | undefined;
            try {
              const getPropsFn = bRec['getProperties'];
              const rawProps = typeof getPropsFn === 'function'
                ? (getPropsFn as () => unknown).call(b)
                : bRec['_properties'];
              if (rawProps && typeof rawProps === 'object') {
                const entries = Object.entries(rawProps as Record<string, unknown>)
                  .filter(([, v]) => v !== undefined && v !== null)
                  .map(([k, v]) => [k, String(v)] as const);
                if (entries.length > 0) props = Object.fromEntries(entries);
              }
            } catch {
              // Modded block properties resolved via compat-mod stateId lookup
            }
            if (sid === undefined && props !== undefined) {
              key = `${clean}[${Object.entries(props).sort(([a], [c]) => a.localeCompare(c)).map(([k, v]) => `${k}=${v}`).join(',')}]`;
              pi = paletteMap.get(key);
            }
            if (pi === undefined) {
              pi = palette.length;
              palette.push({
                name: clean,
                ...(sid !== undefined ? { stateId: sid } : {}),
                ...(props !== undefined ? { props } : {}),
              });
              paletteMap.set(key, pi);
            }
          }
          indices[(y - yMin) * 256 + lz * 16 + lx] = pi;
        }
      }
    }

    const now = Date.now();
    const entities: UnknownRecord[] = [];
    for (const e of Object.values(bot.entities ?? {})) {
      const ent = e as {
        id?: number;
        name?: string;
        type?: string;
        username?: string;
        position?: Vec3Like;
        yaw?: number;
      } | undefined;
      if (!ent?.position || ent === entity) continue;
      if (Math.floor(ent.position.x / 16) !== cx || Math.floor(ent.position.z / 16) !== cz) continue;
      const entName = normalizeItemName(ent.name ?? ent.username ?? ent.type ?? 'entity');
      const entType = (ent.type ?? '').toLowerCase();
      const observedHostile = (typeof ent.id === 'number' && this._observedHostileIds.has(ent.id))
        || this._observedHostileNames.has(entName);
      const isHostile = observedHostile
        || entType === 'hostile'
        || /zombie|skeleton|creeper|spider|pillager|vindicator|evoker|witch|enderman|phantom|drowned|husk|stray|blaze|ghast|slime|piglin/i.test(entName);
      entities.push({
        id: typeof ent.id === 'number' ? ent.id : null,
        name: ent.username ?? entName,
        type: entType || 'other',
        x: r3(ent.position.x),
        y: r3(ent.position.y),
        z: r3(ent.position.z),
        yawDeg: typeof ent.yaw === 'number' ? r3((-ent.yaw * 180) / Math.PI) : 0,
        isHostile,
        isPlayer: entType === 'player',
        observedAt: now,
        live: true,
      });
    }

    return {
      chunkX: cx,
      chunkZ: cz,
      yMin,
      yMax,
      palette,
      indices,
      entities,
    };
  }

  captureLoadedChunks(args: UnknownRecord = {}): UnknownRecord[] {
    const { entity } = this._requireInWorld();
    const ox = Math.floor(entity.position.x / 16);
    const oz = Math.floor(entity.position.z / 16);
    const chunkRadius = clampInt(args['chunkRadius'], 1, 8, 4);
    const minY = typeof args['minY'] === 'number' && Number.isFinite(args['minY'])
      ? Math.floor(args['minY'])
      : Math.max(-64, Math.floor(entity.position.y) - 24);
    const maxY = typeof args['maxY'] === 'number' && Number.isFinite(args['maxY'])
      ? Math.floor(args['maxY'])
      : Math.min(319, Math.floor(entity.position.y) + 40);
    const maxChunks = clampInt(args['maxChunks'], 1, 121, 49);
    const out: UnknownRecord[] = [];
    for (let ring = 0; ring <= chunkRadius && out.length < maxChunks; ring += 1) {
      for (let dx = -ring; dx <= ring && out.length < maxChunks; dx += 1) {
        for (let dz = -ring; dz <= ring && out.length < maxChunks; dz += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
          const col = this.captureChunkColumn({ chunkX: ox + dx, chunkZ: oz + dz, minY, maxY });
          if (col !== null) out.push(col);
        }
      }
    }
    return out;
  }

  listLiveEntitiesForRender(): UnknownRecord[] {
    const { bot, entity } = this._requireInWorld();
    const now = Date.now();
    const out: UnknownRecord[] = [];
    for (const e of Object.values(bot.entities ?? {})) {
      const ent = e as {
        id?: number;
        name?: string;
        type?: string;
        username?: string;
        position?: Vec3Like;
        yaw?: number;
      } | undefined;
      if (!ent?.position || ent === entity) continue;
      const entName = normalizeItemName(ent.name ?? ent.username ?? ent.type ?? 'entity');
      const entType = (ent.type ?? '').toLowerCase();
      const observedHostile = (typeof ent.id === 'number' && this._observedHostileIds.has(ent.id))
        || this._observedHostileNames.has(entName);
      const isHostile = observedHostile
        || entType === 'hostile'
        || /zombie|skeleton|creeper|spider|pillager|vindicator|evoker|witch|enderman|phantom|drowned|husk|stray|blaze|ghast|slime|piglin/i.test(entName);
      out.push({
        id: typeof ent.id === 'number' ? ent.id : null,
        name: ent.username ?? entName,
        type: entType || 'other',
        x: r3(ent.position.x),
        y: r3(ent.position.y),
        z: r3(ent.position.z),
        yawDeg: typeof ent.yaw === 'number' ? r3((-ent.yaw * 180) / Math.PI) : 0,
        isHostile,
        isPlayer: entType === 'player',
        observedAt: now,
        live: true,
      });
    }
    return out;
  }

  async findBlocks(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const { bot, entity } = this._requireInWorld();
    const raw = args['blocks'] !== undefined ? args['blocks'] : args['block'];
    const arr: unknown[] = Array.isArray(raw)
      ? raw
      : typeof raw === 'string'
        ? raw.split(/[,\s]+/)
        : [];
    const names = [...new Set(arr.map((v): string => normalizeItemName(v)).filter((s): boolean => s !== ''))];
    if (names.length === 0) {
      throw new AgentError(CODES.INVALID_ARGS, 'blocks (array or name) is required');
    }
    const reg = bot.registry?.blocksByName ?? {};
    const idSet = new Set<number>();
    for (const n of names) {
      const id = reg[n]?.id;
      if (id !== undefined) idSet.add(id);
    }
    if (args['includeModdedContainers'] === true) {
      const MODDED_CONTAINER_PATH_RE = /(?:^|_)(?:chest|barrel|shulker_box|crate|cabinet|locker|storage_box)$/;
      for (const [blockName, entry] of Object.entries(reg)) {
        if (entry?.id === undefined || !blockName.includes(':')) continue;
        const colonIdx = blockName.indexOf(':');
        const pathPart = blockName.slice(colonIdx + 1).toLowerCase();
        if (pathPart === 'ender_chest' || pathPart.endsWith('_ender_chest')) continue;
        if (MODDED_CONTAINER_PATH_RE.test(pathPart)) idSet.add(entry.id);
      }
    }
    const ids = [...idSet];
    const radLim = clampInt(args['radius'], 1, 160, 24);
    const lim = clampInt(args['maxCount'], 1, 256, 32);
    const origin = entity.position.floored();
    if (ids.length === 0) {
      return {
        ok: true,
        backend: 'mineflayer',
        origin: { x: origin.x, y: origin.y, z: origin.z },
        radius: radLim,
        total: 0,
        truncated: false,
        blocks: [],
      };
    }
    const { positions, total, coverage } = await surveyLoadedBlocks(
      bot as unknown as BlockSearchBotLike,
      ids,
      radLim,
      lim,
      { exactTotal: true },
    );
    const found = positions.map((pos) => {
      const vec = new Vec3(pos.x, pos.y, pos.z);
      return {
        x: pos.x,
        y: pos.y,
        z: pos.z,
        name: bot.blockAt(vec, false)?.name ?? 'unknown',
        distance: Math.round(Math.hypot(pos.x - origin.x, pos.y - origin.y, pos.z - origin.z) * 100) / 100,
      };
    });
    return {
      ok: true,
      backend: 'mineflayer',
      origin: { x: origin.x, y: origin.y, z: origin.z },
      radius: radLim,
      coverage,
      total,
      truncated: total > lim,
      blocks: found,
    };
  }

  nearbySigns(args: UnknownRecord = {}): UnknownRecord {
    const { bot, entity } = this._requireInWorld();
    const ox = Math.floor(typeof args['x'] === 'number' && Number.isFinite(args['x']) ? args['x'] : entity.position.x);
    const oy = Math.floor(typeof args['y'] === 'number' && Number.isFinite(args['y']) ? args['y'] : entity.position.y);
    const oz = Math.floor(typeof args['z'] === 'number' && Number.isFinite(args['z']) ? args['z'] : entity.position.z);
    const radius = clampInt(args['radius'], 4, 64, 32);
    const limit = clampInt(args['limit'], 1, 128, 32);

    const extractComponentText = (raw: unknown): string => {
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed === '' || trimmed === '""' || trimmed === '{"text":""}') return '';
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
          try {
            return extractComponentText(JSON.parse(trimmed));
          } catch {
            return trimmed;
          }
        }
        return trimmed;
      }
      if (Array.isArray(raw)) {
        return raw.map((item) => extractComponentText(item)).join('');
      }
      if (!isRecord(raw)) return '';
      if (typeof raw['type'] === 'string' && 'value' in raw) {
        return extractComponentText(raw['value']);
      }
      let out = '';
      if (typeof raw['text'] === 'string') out += raw['text'];
      else if (isRecord(raw['text'])) out += extractComponentText(raw['text']);
      if (typeof raw['translate'] === 'string' && out === '') out += raw['translate'];
      if (Array.isArray(raw['extra'])) out += raw['extra'].map((item) => extractComponentText(item)).join('');
      else if (isRecord(raw['extra'])) out += extractComponentText(raw['extra']);
      return out;
    };

    const cleanLine = (line: string): string => line.replace(/§[0-9a-fk-or]/gi, '').replace(/\s+/g, ' ').trim();

    const extractLinesFromNbtSide = (side: unknown): string[] => {
      if (!isRecord(side)) return [];
      const sideVal = isRecord(side['value']) ? side['value'] : side;
      const messagesField = sideVal['messages'];
      let list: unknown[] = [];
      if (Array.isArray(messagesField)) {
        list = messagesField;
      } else if (isRecord(messagesField)) {
        const mv = messagesField['value'];
        if (Array.isArray(mv)) list = mv;
        else if (isRecord(mv) && Array.isArray(mv['value'])) list = mv['value'];
      }
      return list.map((entry) => cleanLine(extractComponentText(entry))).filter((line) => line !== '');
    };

    const extractSignSides = (
      tile: unknown,
      block: unknown,
    ): { readonly frontLines: string[]; readonly backLines: string[] } => {
      let frontLines: string[] = [];
      let backLines: string[] = [];
      if (isRecord(tile)) {
        const root = isRecord(tile['value']) ? tile['value'] : tile;
        frontLines = extractLinesFromNbtSide(root['front_text']);
        backLines = extractLinesFromNbtSide(root['back_text']);
        if (frontLines.length === 0 && backLines.length === 0) {
          const legacy: string[] = [];
          for (const key of ['Text1', 'Text2', 'Text3', 'Text4']) {
            if (root[key] !== undefined) {
              const line = cleanLine(extractComponentText(root[key]));
              if (line !== '') legacy.push(line);
            }
          }
          frontLines = legacy;
        }
      }
      if (frontLines.length === 0 && backLines.length === 0 && isRecord(block)) {
        const getSignText = block['getSignText'];
        if (typeof getSignText === 'function') {
          try {
            const rawSides = (getSignText as () => unknown).call(block);
            if (Array.isArray(rawSides)) {
              const rawFront = typeof rawSides[0] === 'string' ? rawSides[0] : '';
              const rawBack = typeof rawSides[1] === 'string' ? rawSides[1] : '';
              frontLines = rawFront.split(/\r?\n/).map(cleanLine).filter((line) => line !== '');
              backLines = rawBack.split(/\r?\n/).map(cleanLine).filter((line) => line !== '');
            }
          } catch {
            // Fallback to NBT-only extraction.
          }
        }
      }
      return { frontLines, backLines };
    };

    const getColumn = bot.world?.getColumn;
    if (typeof getColumn !== 'function') {
      return { ok: true, backend: 'mineflayer', origin: { x: ox, y: oy, z: oz }, radius, signs: [] };
    }

    const minCx = Math.floor((ox - radius) / 16);
    const maxCx = Math.floor((ox + radius) / 16);
    const minCz = Math.floor((oz - radius) / 16);
    const maxCz = Math.floor((oz + radius) / 16);

    const signs: {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly block: string;
      readonly frontLines: readonly string[];
      readonly backLines: readonly string[];
      readonly text: string;
      readonly distance: number;
    }[] = [];
    const seen = new Set<string>();

    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const column: unknown = getColumn.call(bot.world, cx, cz);
        if (!isRecord(column)) continue;
        const blockEntities = column['blockEntities'];
        if (!isRecord(blockEntities)) continue;
        for (const [key, tile] of Object.entries(blockEntities)) {
          const parts = key.split(',');
          const lx = Number(parts[0]);
          const ly = Number(parts[1]);
          const lz = Number(parts[2]);
          if (!Number.isInteger(lx) || !Number.isInteger(ly) || !Number.isInteger(lz)) continue;
          const wx = cx * 16 + lx;
          const wy = ly;
          const wz = cz * 16 + lz;
          const dist = Math.hypot(wx - ox, wy - oy, wz - oz);
          if (dist > radius) continue;
          const posId = `${wx},${wy},${wz}`;
          if (seen.has(posId)) continue;
          const block = bot.blockAt(new Vec3(wx, wy, wz), false);
          const blockName = block?.name ?? '';
          const tileRoot = isRecord(tile) && isRecord(tile['value']) ? tile['value'] : (isRecord(tile) ? tile : null);
          const looksLikeSign = blockName.toLowerCase().includes('sign')
            || (tileRoot !== null && ('front_text' in tileRoot || 'back_text' in tileRoot || 'Text1' in tileRoot));
          if (!looksLikeSign) continue;
          const { frontLines, backLines } = extractSignSides(tile, block);
          const text = [...frontLines, ...backLines].join(' / ');
          if (text === '') continue;
          seen.add(posId);
          signs.push({
            x: wx,
            y: wy,
            z: wz,
            block: blockName !== '' ? blockName : 'sign',
            frontLines,
            backLines,
            text,
            distance: Math.round(dist * 100) / 100,
          });
        }
      }
    }

    signs.sort((a, b) => a.distance - b.distance);
    return {
      ok: true,
      backend: 'mineflayer',
      origin: { x: ox, y: oy, z: oz },
      radius,
      total: signs.length,
      signs: signs.slice(0, limit),
    };
  }

  private _listDrops(
    radius: number,
    itemFilter?: string,
    limit = 24,
    center?: Vec3Like,
  ): {
    readonly radius: number;
    readonly origin: { readonly x: number; readonly y: number; readonly z: number };
    readonly total: number;
    readonly totalCount: number;
    readonly summaryByItem: Record<string, number>;
    readonly drops: readonly {
      readonly entityId: number;
      readonly item: string;
      readonly displayName: string;
      readonly zhName?: string;
      readonly count: number;
      readonly position: { readonly x: number; readonly y: number; readonly z: number };
      readonly distance: number;
      readonly inWater: boolean;
      readonly inLava: boolean;
    }[];
    readonly truncated: boolean;
  } {
    const { bot, entity: self } = this._requireInWorld();
    const originVec = center ?? self.position;
    const wanted = itemFilter !== undefined && itemFilter.trim() !== ''
      ? normalizeItemName(itemFilter)
      : null;
    const wantedShort = wanted?.includes(':') ? wanted.slice(wanted.indexOf(':') + 1) : wanted;
    const drops: {
      readonly entityId: number;
      readonly item: string;
      readonly displayName: string;
      readonly zhName?: string;
      readonly count: number;
      readonly position: { readonly x: number; readonly y: number; readonly z: number };
      readonly distance: number;
      readonly inWater: boolean;
      readonly inLava: boolean;
    }[] = [];
    const summaryByItem: Record<string, number> = {};
    let totalCount = 0;

    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e === self) continue;
      const eName = normalizeItemName(e.name ?? e.displayName);
      const droppedStack = entityItemStack(e);
      if (!droppedStack && eName !== 'item' && eName !== 'item_stack') continue;
      const dist = e.position.distanceTo(originVec);
      if (!Number.isFinite(dist) || dist > radius) continue;
      const serialized = droppedStack ? itemObj(droppedStack, bot.registry ?? null) : null;
      const itemName = normalizeItemName(serialized?.name ?? 'item');
      const itemShort = itemName.includes(':') ? itemName.slice(itemName.indexOf(':') + 1) : itemName;
      if (wanted !== null && itemName !== wanted && itemShort !== wantedShort) continue;
      const pos = posObj(e.position);
      if (!pos) continue;
      const count = serialized?.count ?? 1;
      const bPos = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
      const bAt = bot.blockAt(bPos, false);
      const bBelow = bot.blockAt(bPos.offset(0, -1, 0), false);
      const inWater = isWaterBlockName(bAt?.name);
      const inLava = isLavaBlockName(bAt?.name) || isLavaBlockName(bBelow?.name);
      drops.push({
        entityId: e.id,
        item: itemName,
        displayName: serialized?.displayName ?? itemName,
        ...(serialized?.zhName ? { zhName: serialized.zhName } : {}),
        count,
        position: pos,
        distance: Math.round(dist * 100) / 100,
        inWater,
        inLava,
      });
      summaryByItem[itemName] = (summaryByItem[itemName] ?? 0) + count;
      totalCount += count;
    }
    drops.sort((a, b) => a.distance - b.distance);
    const originPos = posObj(originVec) ?? { x: 0, y: 0, z: 0 };
    return {
      radius,
      origin: originPos,
      total: drops.length,
      totalCount,
      summaryByItem,
      drops: drops.slice(0, limit),
      truncated: drops.length > limit,
    };
  }

  nearbyDrops(args: UnknownRecord = {}): UnknownRecord {
    const { entity } = this._requireInWorld();
    const radius = clampInt(args['radius'], 1, 64, 16);
    const limit = clampInt(args['limit'], 1, 64, 24);
    const itemFilter = typeof args['item'] === 'string' && args['item'].trim() !== ''
      ? args['item'].trim()
      : undefined;
    const center = scanPoint(args['center']) ?? (
      Number.isFinite(Number(args['x'])) && Number.isFinite(Number(args['y'])) && Number.isFinite(Number(args['z']))
        ? new Vec3(Number(args['x']), Number(args['y']), Number(args['z']))
        : entity.position
    );
    return {
      ok: true,
      backend: 'mineflayer',
      ...this._listDrops(radius, itemFilter, limit, center),
    };
  }

  blocksAt(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const { bot } = this._requireInWorld();
    const rawPositions = args['positions'];
    const list: UnknownRecord[] = Array.isArray(rawPositions) && rawPositions.length > 0
      ? rawPositions.filter((p): p is UnknownRecord => isRecord(p))
      : Number.isFinite(Number(args['x'])) && Number.isFinite(Number(args['y'])) && Number.isFinite(Number(args['z']))
        ? [{ x: args['x'], y: args['y'], z: args['z'] }]
        : [];
    if (list.length === 0) {
      throw new AgentError(CODES.INVALID_ARGS, 'positions[] or x,y,z required');
    }
    // Collision arrays may differ even for a nominal block state. Reuse
    // geometry only by array identity within this synchronous sample.
    const standingHeights = new WeakMap<readonly (readonly number[])[], number>();
    const blocks = list.map((p) => {
      const bx = Math.floor(Number(p['x']));
      const by = Math.floor(Number(p['y']));
      const bz = Math.floor(Number(p['z']));
      const b = bot.blockAt(new Vec3(bx, by, bz));
      const name = b?.name ?? 'air';
      const isAir = !b || name === 'air' || name === 'cave_air' || name === 'void_air';
      const properties = readBlockProperties(b);
      const replaceable = isReplaceableBlock(b);
      // Preserve a non-cubic standable height from the actual collision
      // shapes, rather than guessing from slab/step block names. The player's
      // horizontal footprint at the cell center spans [0.2, 0.8].
      const shapes = b?.shapes;
      let standingHeight = shapes === undefined ? 0 : standingHeights.get(shapes);
      if (standingHeight === undefined) {
        standingHeight = 0;
        for (const shape of shapes ?? []) {
          const [minX, , minZ, maxX, maxY, maxZ] = shape;
          if (minX !== undefined && minZ !== undefined && maxX !== undefined
            && maxY !== undefined && maxZ !== undefined
            && minX < 0.8 && maxX > 0.2 && minZ < 0.8 && maxZ > 0.2
            && Number.isFinite(maxY)) {
            standingHeight = Math.max(standingHeight, maxY);
          }
        }
        if (shapes !== undefined) standingHeights.set(shapes, standingHeight);
      }
      return {
        x: bx,
        y: by,
        z: bz,
        name,
        loaded: Boolean(b),
        known: Boolean(b),
        isAir,
        replaceable,
        solid: !isAir && !replaceable && b.boundingBox === 'block',
        ...(b?.boundingBox ? { boundingBox: b.boundingBox } : {}),
        ...(standingHeight > 0 && standingHeight !== 1 ? { standingHeight } : {}),
        ...((!name.includes(':') || name.startsWith('minecraft:'))
          && /_door$/i.test(name) && shapes !== undefined && shapes.length > 0
          ? { nativeDoorShapes: shapes } : {}),
        liquid: /(?:^|:)(?:water|flowing_water|lava|flowing_lava|bubble_column)$/.test(name.toLowerCase()),
        ...(properties && Object.keys(properties).length > 0 ? { properties } : {}),
        ...(typeof b?.stateId === 'number' && Number.isInteger(b.stateId) ? { stateId: b.stateId } : {}),
      };
    });
    return Promise.resolve({ ok: true, backend: 'mineflayer', blocks });
  }

  async blocksBox(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const bounds = {
      minX: Math.floor(Number(args['minX'])),
      maxX: Math.floor(Number(args['maxX'])),
      minY: Math.floor(Number(args['minY'])),
      maxY: Math.floor(Number(args['maxY'])),
      minZ: Math.floor(Number(args['minZ'])),
      maxZ: Math.floor(Number(args['maxZ'])),
    };
    if (
      Object.values(bounds).some((v): boolean => !Number.isFinite(v))
      || bounds.maxX < bounds.minX
      || bounds.maxY < bounds.minY
      || bounds.maxZ < bounds.minZ
    ) {
      throw new AgentError(CODES.INVALID_ARGS, 'min/max coordinates are required for blocksBox');
    }
    const volume = (bounds.maxX - bounds.minX + 1) * (bounds.maxY - bounds.minY + 1) * (bounds.maxZ - bounds.minZ + 1);
    if (volume > 32000) {
      throw new AgentError(CODES.INVALID_ARGS, 'voxel box is too large (maximum 32000 cells)');
    }
    const positions: { x: number; y: number; z: number }[] = [];
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      for (let y = bounds.minY; y <= bounds.maxY; y++) {
        for (let z = bounds.minZ; z <= bounds.maxZ; z++) positions.push({ x, y, z });
      }
    }
    return { ...(await this.blocksAt({ positions })), ...bounds, volume };
  }

  raycast(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const { bot, entity } = this._requireInWorld();
    const originArg = asRecord(args['origin']);
    const start = isRecord(args['origin'])
      && [originArg['x'], originArg['y'], originArg['z']].every((n): boolean => Number.isFinite(Number(n)))
      ? new Vec3(Number(originArg['x']), Number(originArg['y']), Number(originArg['z']))
      : entity.position.offset(0, entity.height ? entity.height * 0.85 : 1.62, 0);

    const dirArg = asRecord(args['direction']);
    let dir: Vec3Like;
    if (
      isRecord(args['direction'])
      && [dirArg['x'], dirArg['y'], dirArg['z']].every((n): boolean => Number.isFinite(Number(n)))
    ) {
      dir = new Vec3(Number(dirArg['x']), Number(dirArg['y']), Number(dirArg['z']));
    } else if (
      (args['yaw'] !== undefined && Number.isFinite(Number(args['yaw'])))
      || (args['pitch'] !== undefined && Number.isFinite(Number(args['pitch'])))
    ) {
      const yawRad = (Number(args['yaw'] ?? 0) * Math.PI) / 180;
      const pitchRad = (Number(args['pitch'] ?? 0) * Math.PI) / 180;
      dir = new Vec3(
        -Math.sin(yawRad) * Math.cos(pitchRad),
        -Math.sin(pitchRad),
        Math.cos(yawRad) * Math.cos(pitchRad),
      );
    } else if (typeof bot.getViewDirection === 'function') {
      dir = bot.getViewDirection();
    } else {
      dir = new Vec3(0, 0, 1);
    }
    if (dir.norm() < 1e-6) {
      throw new AgentError(CODES.INVALID_ARGS, 'direction must not be zero');
    }
    const maxDistRaw = Number(args['maxDistance'] ?? 32);
    const range = Math.max(0.1, Math.min(256, Number.isFinite(maxDistRaw) && maxDistRaw > 0 ? maxDistRaw : 32));
    const normalized = dir.normalize();
    const hit = bot.world?.raycast?.(start, normalized, range) ?? null;
    const block = hit?.position ? bot.blockAt(hit.position, false) : null;
    return Promise.resolve({
      ok: true,
      backend: 'mineflayer',
      origin: posObj(start),
      direction: posObj(normalized),
      maxDistance: range,
      hit: block
        ? {
            x: block.position.x,
            y: block.position.y,
            z: block.position.z,
            name: block.name,
            stateId: block.stateId ?? null,
            properties: readBlockProperties(block) ?? {},
            distance: r3(start.distanceTo(block.position)),
          }
        : null,
    });
  }

  async equip(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const { bot } = this._requireInWorld();
    this._assertWindowSynchronized(0);
    const rawDest = typeof args['destination'] === 'string' && args['destination'] !== ''
      ? args['destination']
      : 'hand';
    const destMap: Readonly<Record<string, string>> = {
      hand: 'hand',
      offhand: 'off-hand',
      'off-hand': 'off-hand',
      head: 'head',
      helmet: 'head',
      torso: 'torso',
      chest: 'torso',
      chestplate: 'torso',
      legs: 'legs',
      leggings: 'legs',
      feet: 'feet',
      boots: 'feet',
    };
    const dest = destMap[rawDest.toLowerCase()];
    if (!dest) {
      throw new AgentError(CODES.INVALID_ARGS, `Unknown equip destination "${rawDest}"`);
    }
    const slot = args['slot'];
    const item = args['item'];
    let targetItem: MineflayerItemLike | null = null;
    if (slot !== undefined && slot !== null) {
      targetItem = bot.inventory?.slots?.[Number(slot)] ?? null;
    } else if (typeof item === 'string' && item !== '') {
      const wanted = normalizeItemName(item);
      targetItem = (bot.inventory?.items?.() ?? []).find((it): boolean => normalizeItemName(it.name) === wanted) ?? null;
    }
    if (!targetItem) {
      const label = typeof item === 'string' ? item : typeof slot === 'number' ? String(slot) : 'unknown';
      throw new AgentError(CODES.ACTION_FAILED, `Item "${label}" not found in inventory`);
    }
    await bot.equip(targetItem, dest);
    await this._waitTicks(1).catch((): void => undefined);
    const wantedName = normalizeItemName(targetItem.name ?? (typeof item === 'string' ? item : ''));
    if (dest === 'hand') {
      const heldName = normalizeItemName(bot.heldItem?.name ?? '');
      let confirmedName = heldName;
      for (let attempt = 0; confirmedName !== wantedName && attempt < 6; attempt++) {
        bot.updateHeldItem?.();
        await this._waitTicks(1).catch((): void => undefined);
        confirmedName = normalizeItemName(bot.heldItem?.name ?? '');
      }
      if (confirmedName !== wantedName) {
        throw new AgentError(CODES.ACTION_FAILED, `Server did not equip ${wantedName} in the hand`, {
          reason: 'EQUIP_NOT_CONFIRMED',
          requested: wantedName,
          held: confirmedName || heldName || null,
          sourceSlot: targetItem.slot,
          quickBarSlot: bot.quickBarSlot ?? null,
        });
      }
    } else if (dest === 'off-hand') {
      const heldName = normalizeItemName(bot.inventory?.slots?.[45]?.name ?? '');
      if (heldName !== wantedName) {
        throw new AgentError(CODES.ACTION_FAILED, `Server did not equip ${wantedName} in the offhand`, {
          reason: 'EQUIP_NOT_CONFIRMED',
          requested: wantedName,
          held: heldName || null,
          sourceSlot: targetItem.slot,
        });
      }
    }
    return {
      ok: true,
      backend: 'mineflayer',
      equipped: true,
      item: targetItem.name,
      destination: rawDest,
      inventory: this._inventorySnapshot(),
      state: this.state(),
    };
  }

  recipes(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const bot = this._requireBot();
    const wanted = normalizeItemName(args['item']);
    if (!wanted) throw new AgentError(CODES.INVALID_ARGS, 'item is required');
    const reg = bot.registry;
    const itemDef = reg?.itemsByName?.[wanted];
    const crafting: UnknownRecord[] = [];

    const moddedRecs = bot._moddedRegistry?.recipesByResult?.[wanted];
    if (moddedRecs && moddedRecs.length > 0) {
      for (const mr of moddedRecs) {
        const mrIngredients = mr.ingredients ?? [];
        crafting.push({
          ...mr,
          ingredients: mrIngredients.map((ing) => ({
            choices: [...(ing.choices ?? [])],
            count: ing.count,
          })),
        });
      }
    }

    if (itemDef && reg.recipes?.[itemDef.id]) {
      const rawRecipes = reg.recipes[itemDef.id] ?? [];
      interface SingleRecipe {
        id: string;
        result: string;
        resultCount: number;
        requiresTable: boolean;
        ingredients: { choices: string[]; count: number }[];
      }
      const singleList: SingleRecipe[] = [];
      for (let idx = 0; idx < rawRecipes.length; idx++) {
        const r = rawRecipes[idx];
        if (!r || bot._moddedRegistry?.expandedRecipes?.has(r)) continue;
        const resultCount = r.result?.count ?? 1;
        let requiresTable = false;
        const grouped = new Map<string, number>();
        const addIng = (rawIng: unknown): void => {
          if (rawIng === null || rawIng === undefined) return;
          const id = isRecord(rawIng) ? Number(rawIng['id']) : Number(rawIng);
          if (!Number.isFinite(id) || id < 0) return;
          const def = reg.items?.[id];
          if (!def) return;
          const name = normalizeItemName(def.name);
          grouped.set(name, (grouped.get(name) ?? 0) + 1);
        };
        if (Array.isArray(r.inShape)) {
          const h = r.inShape.length;
          const w = Math.max(0, ...r.inShape.map((row): number => (Array.isArray(row) ? row.length : 0)));
          requiresTable = h > 2 || w > 2;
          for (const row of r.inShape) {
            if (!Array.isArray(row)) continue;
            for (const cell of row) addIng(cell);
          }
        } else if (Array.isArray(r.ingredients)) {
          requiresTable = r.ingredients.length > 4;
          for (const ing of r.ingredients) addIng(ing);
        }
        const ingredients = [...grouped.entries()].map(([name, count]) => ({ choices: [name], count }));
        if (ingredients.length > 0) {
          singleList.push({
            id: `mineflayer:${wanted}:${idx}`,
            result: wanted,
            resultCount,
            requiresTable,
            ingredients,
          });
        }
      }

      // Equal ingredient counts do not establish equal shape/slot
      // legality. Keep concrete native recipes; the Compat recipes above
      // provide the authoritative multi-choice templates when available.
      for (const recipe of singleList) crafting.push({ ...recipe });
    }

    return Promise.resolve({
      ok: true,
      backend: 'mineflayer',
      item: wanted,
      crafting,
      smelting: smeltingRecipesFor(wanted, this.moddedRegistry?.smeltingByOutput ?? {}),
    });
  }

  async craftAtMenu(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const { bot } = this._requireInWorld();
    const wanted = normalizeItemName(args['item']);
    const times = clampInt(args['count'], 1, 64, 1);
    const itemDef = bot.registry?.itemsByName?.[wanted];
    if (!itemDef) throw new AgentError(CODES.INVALID_ARGS, `Unknown item "${wanted}"`);

    let tableBlock: MineflayerBlockLike | null = null;
    const tablePos = isRecord(args['tablePos']) ? args['tablePos'] : null;
    if (tablePos && Number.isFinite(Number(tablePos['x']))) {
      const tableTarget = new Vec3(
        Math.floor(Number(tablePos['x'])),
        Math.floor(Number(tablePos['y'])),
        Math.floor(Number(tablePos['z'])),
      );
      tableBlock = bot.blockAt(tableTarget);
      const tableName = normalizeItemName(tableBlock?.name ?? '');
      if (!tableBlock || (!tableName.includes('crafting_table') && !tableName.includes('workbench'))) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          `Crafting station is no longer present at (${tableTarget.x},${tableTarget.y},${tableTarget.z})`,
          {
            reason: 'CRAFTING_STATION_MISSING',
            tablePos: { x: tableTarget.x, y: tableTarget.y, z: tableTarget.z },
            block: tableBlock?.name ?? null,
          },
        );
      }
      const tableCenter = tableTarget.offset(0.5, 0.5, 0.5);
      const distance = this._checkReach(bot, tableCenter);
      this._checkAnyVisibleFaceLineOfSight(bot, tableTarget, [tableTarget]);
      this.logger.info('craft workstation access verified', {
        item: wanted,
        tablePos: { x: tableTarget.x, y: tableTarget.y, z: tableTarget.z },
        distance: r3(distance),
      });
    }

    if (bot.currentWindow) {
      try {
        bot.closeWindow(bot.currentWindow);
        await this._waitTicks(1).catch((): void => undefined);
      } catch (error: unknown) {
        throw new AgentError(CODES.ACTION_FAILED, 'Could not close the current menu before crafting', {
          menu: bot.currentWindow.title ?? bot.currentWindow.type ?? null,
          cause: errorMessage(error),
        });
      }
    }

    const invWin = bot.inventory;
    const sync = async (): Promise<void> => {
      if (bot._syncWindow && invWin && !(await finishWithin(bot._syncWindow(invWin), 5000))) {
        throw new AgentError(CODES.TIMEOUT, 'Inventory sync timed out during crafting');
      }
    };
    const clearInvCraftGrid = async (): Promise<void> => {
      if (!invWin || tableBlock) return;
      let clearedAny = false;
      for (let gridSlot = 1; gridSlot <= 4; gridSlot += 1) {
        if (invWin.slots?.[gridSlot]) {
          try {
            await bot.clickWindow(gridSlot, 0, 1);
            clearedAny = true;
          } catch {
            /* best effort cleanup */
          }
        }
      }
      if (clearedAny) {
        await this._waitTicks(2).catch((): void => undefined);
        await sync();
      }
    };
    const clearCursor = async (): Promise<void> => {
      if (!invWin?.selectedItem) return;
      for (let attempt = 0; attempt < 2 && invWin.selectedItem; attempt += 1) {
        const cursor = invWin.selectedItem;
        const maxStack = cursor.stackSize ?? 64;
        // Prefer an empty main-inventory/hotbar slot (9..44), then a matching stackable slot.
        let dest: number | undefined = invWin.firstEmptySlotRange?.(invWin.inventoryStart ?? 9, invWin.inventoryEnd ?? 45) ?? undefined;
        if (dest === undefined) {
          for (let s = 9; s <= 44; s += 1) {
            if (!invWin.slots?.[s]) {
              dest = s;
              break;
            }
          }
        }
        if (dest === undefined) {
          dest = invWin.items?.().find(
            (it): boolean => it.type === cursor.type && it.count + cursor.count <= maxStack && typeof it.slot === 'number' && it.slot >= 9 && it.slot <= 44,
          )?.slot;
        }
        if (dest === undefined) break;
        try {
          await bot.clickWindow(dest, 0, 0);
          await this._waitTicks(2).catch((): void => undefined);
          await sync();
        } catch {
          break;
        }
      }
    };
    await sync();
    await clearInvCraftGrid();
    await clearCursor();
    if (invWin?.selectedItem) {
      throw new AgentError(
        CODES.ACTION_FAILED,
        `Empty the inventory cursor before crafting (cursor holds ${invWin.selectedItem.name ?? 'item'} x${String(invWin.selectedItem.count ?? 1)}; free 1 inventory slot or drop an item first)`,
        { reason: 'INVENTORY_CURSOR_NOT_EMPTY', carried: itemObj(invWin.selectedItem) },
      );
    }

    const beforeCount = this._inventorySnapshot().counts[wanted] ?? 0;
    const prefix = `mineflayer:${wanted}:`;
    const recipeId = args['recipeId'];
    const isExactRecipeId = typeof recipeId === 'string' && recipeId.startsWith(prefix);
    const rawExpectedResultCount = Number(args['expectedResultCount']);
    const expectedResultCount = Number.isFinite(rawExpectedResultCount) && rawExpectedResultCount > 0
      ? Math.floor(rawExpectedResultCount)
      : null;
    const rawPreferredIngredients = args['preferredIngredients'];
    const preferredIngredients = Array.isArray(rawPreferredIngredients) && rawPreferredIngredients.length > 0
      ? new Set(
          rawPreferredIngredients
            .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
            .map((entry) => normalizeItemName(entry)),
        )
      : null;

    const gridSource = typeof recipeId === 'string' ? bot._moddedRegistry?.gridRecipeSources?.get(recipeId) : undefined;
    if (gridSource !== undefined && (Number(gridSource.resultId) !== itemDef.id
      || (expectedResultCount !== null && Number(gridSource.count) !== expectedResultCount))) {
      throw new AgentError(CODES.ACTION_FAILED, 'Selected grid recipe output no longer matches the plan', {
        reason: 'RECIPE_OUTPUT_MISMATCH', recipeId, item: wanted,
      });
    }
    const readStock = (): Map<number, number> => {
      const stock = new Map<number, number>();
      for (const stack of bot.inventory?.items?.() ?? []) {
        if (stack.count > 0) stock.set(stack.type, (stock.get(stack.type) ?? 0) + stack.count);
      }
      return stock;
    };
    const gridCandidate = (operations: number): MineflayerRecipeLike | null => gridSource !== undefined
      ? materializeGridRecipe(gridSource, readStock(), operations) : null;
    if (typeof recipeId === 'string' && (recipeId.startsWith('merged:') || (recipeId.startsWith('modded:') && gridSource === undefined))) {
      throw new AgentError(CODES.ACTION_FAILED, 'Selected grid recipe template is unavailable', {
        reason: 'RECIPE_TEMPLATE_UNAVAILABLE', recipeId, item: wanted,
      });
    }

    const recipesAll = gridSource === undefined ? bot.recipesAll(itemDef.id, null, true) : [];
    const selected = isExactRecipeId ? (recipesAll[Number(recipeId.slice(prefix.length))] ?? null) : null;
    const usableAtTable = (candidate: MineflayerRecipeLike | null | undefined): candidate is MineflayerRecipeLike =>
      Boolean(candidate && (!candidate.requiresTable || Boolean(tableBlock)));
    const recipesFor = gridSource === undefined ? bot.recipesFor(itemDef.id, null, 1, tableBlock) : [];
    const craftableSet = new Set<MineflayerRecipeLike>(recipesFor);
    const recipeCandidates: MineflayerRecipeLike[] = [];
    const addCandidate = (candidate: MineflayerRecipeLike | null | undefined): void => {
      if (candidate && !recipeCandidates.includes(candidate)) recipeCandidates.push(candidate);
    };
    addCandidate(selected);
    for (const candidate of recipesFor) addCandidate(candidate);
    for (const candidate of recipesAll) addCandidate(candidate);

    const candidateConsumedNames = (candidate: MineflayerRecipeLike): string[] => {
      const names: string[] = [];
      if (!Array.isArray(candidate.delta)) return names;
      for (const d of candidate.delta) {
        if (d.count >= 0) continue;
        const defName = bot.registry?.items?.[d.id]?.name;
        if (typeof defName === 'string' && defName !== '') {
          names.push(normalizeItemName(defName));
        }
      }
      return names;
    };

    const scoreCandidate = (candidate: MineflayerRecipeLike): number => {
      let score = 0;
      if (candidate === selected) score += 1000;
      if (craftableSet.has(candidate)) score += 60;
      const outCount = Math.max(1, candidate.result?.count ?? 1);
      if (expectedResultCount !== null) {
        if (outCount === expectedResultCount) score += 300;
        else score -= 250 + Math.abs(outCount - expectedResultCount) * 5;
      } else {
        // Without an explicit expectedResultCount, mildly prefer smaller output batches over bulk shortcuts.
        score -= outCount;
      }
      if (preferredIngredients !== null && preferredIngredients.size > 0) {
        const consumed = candidateConsumedNames(candidate);
        if (consumed.length > 0) {
          const allMatch = consumed.every((name) => preferredIngredients.has(name));
          const anyMatch = consumed.some((name) => preferredIngredients.has(name));
          if (allMatch) score += 180;
          else if (anyMatch) score += 40;
          else score -= 140;
        }
      }
      return score;
    };

    const rankedUsable = recipeCandidates
      .filter(usableAtTable)
      .map((candidate, idx) => ({ candidate, score: scoreCandidate(candidate), idx }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
      .map((entry) => entry.candidate);

    // Explicit recipe IDs are constraints, not score hints. A template
    // may have many valid concrete assignments; a different same-output
    // recipe is not an interchangeable fallback.
    const initialRecipe = gridSource !== undefined ? gridCandidate(times)
      : isExactRecipeId ? selected : rankedUsable[0];
    if (!initialRecipe || (initialRecipe.requiresTable && !tableBlock)
      || (expectedResultCount !== null && typeof recipeId === 'string'
        && Math.max(1, initialRecipe.result?.count ?? 1) !== expectedResultCount)) {
      throw new AgentError(
        CODES.ACTION_FAILED,
        `No craftable recipe for "${wanted}" with current inventory${tableBlock ? '' : ' (may need a crafting_table or missing ingredients)'}`,
      );
    }
    let recipe: MineflayerRecipeLike = initialRecipe;
    const initialStock = gridSource !== undefined || isExactRecipeId ? readStock() : null;

    let craftedOps = 0;
    let desyncRetries = 0;
    for (let i = 0; i < times; i++) {
      const batch = tableBlock && gridSource === undefined ? times : 1;
      let crafted = false;
      let lastCraftError: unknown = null;
      // Do not reuse yesterday's concrete choices: each operation is
      // allocated from the live stock for the remaining demand.
      const nextGrid = gridSource !== undefined ? i === 0 ? initialRecipe : gridCandidate(times - i) : null;
      if (gridSource !== undefined && !nextGrid) {
        throw new AgentError(CODES.ACTION_FAILED, 'Selected grid recipe no longer fits live inventory', {
          reason: 'RECIPE_ALLOCATION_CHANGED', recipeId, item: wanted, craftedOperations: craftedOps,
        });
      }
      const candidates: MineflayerRecipeLike[] = nextGrid ? [nextGrid] : isExactRecipeId ? [recipe]
        : [recipe, ...rankedUsable.filter((c): boolean => c !== recipe)];
      const stockBefore = nextGrid || isExactRecipeId ? readStock() : null;
      for (const candidate of candidates) {
        try {
          await bot.craft(candidate, batch, tableBlock);
          recipe = candidate;
          crafted = true;
          break;
        } catch (error: unknown) {
          lastCraftError = error;
          await clearInvCraftGrid().catch((): void => undefined);
        }
      }
      if (!crafted) {
        const itemsByNameValues = bot.registry?.itemsByName ? Object.values(bot.registry.itemsByName) : [];
        const recipeDiagnostics = candidates.map((candidate) => ({
          requiresTable: Boolean(candidate.requiresTable),
          result: candidate.result?.name ?? candidate.result?.displayName ?? wanted,
          resultCount: candidate.result?.count ?? 1,
          delta: Array.isArray(candidate.delta)
            ? candidate.delta.map((d) => ({
                id: d.id,
                metadata: d.metadata ?? 0,
                count: d.count,
                name: bot.registry?.items?.[d.id]?.name
                  ?? itemsByNameValues.find((it): boolean => it?.id === d.id)?.name
                  ?? null,
              }))
            : [],
        }));
        throw new AgentError(CODES.ACTION_FAILED, `No executable recipe for "${wanted}"`, {
          lastError: lastCraftError ? errorMessage(lastCraftError) : null,
          recipeDiagnostics,
        });
      }
      await this._waitTicks(3);
      await sync();
      const cursor = invWin?.selectedItem;
      if (invWin && cursor?.type === itemDef.id) {
        const dest = invWin.firstEmptySlotRange?.(invWin.inventoryStart ?? 9, invWin.inventoryEnd ?? 45)
          ?? invWin.items?.().find(
            (it): boolean => it.type === itemDef.id && it.count + cursor.count <= (it.stackSize ?? 64),
          )?.slot;
        if (dest !== undefined) {
          await bot.clickWindow(dest, 0, 0);
          await sync();
        }
      }
      if (invWin?.selectedItem) {
        throw new AgentError(CODES.ACTION_FAILED, 'Could not store crafting result safely', {
          carried: itemObj(invWin.selectedItem),
        });
      }
      await clearInvCraftGrid();
      const stockAfter = stockBefore !== null ? readStock() : null;
      if (nextGrid && stockBefore !== null && stockAfter !== null) {
        // Require the declared output's exact net delta. An input may be
        // returned by the server as a crafting remainder (possibly with
        // the same ID); reject overconsumption, not a legitimate return.
        // Unexpected output/overconsumption may already have consumed
        // resources: never silently retry or switch recipes.
        const mismatches = (nextGrid.delta ?? []).flatMap(({ id, count }) => {
          const observed = (stockAfter.get(id) ?? 0) - (stockBefore.get(id) ?? 0);
          const matches = id === nextGrid.result?.id ? observed === count : observed >= count;
          return matches ? [] : [{ id, expected: count, observed }];
        });
        if (mismatches.length > 0) {
          throw new AgentError(CODES.ACTION_FAILED, 'Native grid craft inventory delta differs from selected recipe; no retry performed', {
            reason: 'CRAFT_DELTA_MISMATCH', recipeId, item: wanted, mismatches, craftedOperations: craftedOps,
          });
        }
      }
      const stockUnchanged = stockBefore === null || stockAfter === null
        || (stockBefore.size === stockAfter.size && [...stockBefore].every(([id, count]) => stockAfter.get(id) === count));
      const produced = (this._inventorySnapshot().counts[wanted] ?? 0) - beforeCount;
      const resultCount = Math.max(1, recipe.result?.count ?? 1);
      craftedOps = Math.floor(Math.max(0, produced) / resultCount);
      if (craftedOps < i + 1 && gridSource === undefined && !tableBlock && desyncRetries < 1 && stockUnchanged) {
        // Recover from NeoForge/1.21.1 stateId desync right after a preceding sub-craft.
        desyncRetries += 1;
        await this._waitTicks(4);
        await sync();
        await clearInvCraftGrid();
        i -= 1;
        continue;
      }
      if ((tableBlock && gridSource === undefined) || craftedOps < i + 1) break;
    }

    const inv = this._inventorySnapshot();
    const afterCount = inv.counts[wanted] ?? 0;
    const actualStock = initialStock !== null ? readStock() : null;
    const actualInventoryDelta = initialStock !== null && actualStock !== null
      ? [...new Set([...initialStock.keys(), ...actualStock.keys()])].flatMap((id) => {
          const count = (actualStock.get(id) ?? 0) - (initialStock.get(id) ?? 0);
          return count === 0 ? [] : [{ id, item: bot.registry?.items?.[id]?.name ?? null, count }];
        }) : null;
    return {
      ok: craftedOps >= times,
      ...(actualInventoryDelta !== null ? { recipeId, actualInventoryDelta } : {}),
      backend: 'mineflayer',
      item: wanted,
      recipeResultCount: Math.max(1, recipe.result?.count ?? 1),
      craftOperations: craftedOps,
      beforeCount,
      afterCount,
      craftedCount: Math.max(0, afterCount - beforeCount),
      inventory: inv,
    };
  }

  screenshot(): Promise<never> {
    return Promise.reject(
      new AgentError(
        CODES.UNSUPPORTED_BY_MODE,
        'Mineflayer is a headless protocol bot: it has no renderer, framebuffer or window, so no screenshot can be captured. Use mc_observe / mc_status / mc_screen for structured world data, or connect with mode="headlessmc" when a real client rendering surface is required.',
        { mode: this.mode, backend: 'mineflayer', capability: 'screenshot', supported: false },
      ),
    );
  }

  async chat(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const bot = this._requireBot();
    const message = args['message'];
    if (typeof message !== 'string' || !message.trim()) {
      throw new AgentError(CODES.INVALID_ARGS, 'message must be a non-empty string');
    }
    if (message.length > 256) {
      throw new AgentError(CODES.INVALID_ARGS, `message is ${message.length} chars; Minecraft chat limit is 256`);
    }
    if (/[\r\n]/.test(message)) {
      throw new AgentError(CODES.INVALID_ARGS, 'message must be a single line');
    }
    const asCommand = message.startsWith('/');
    bot.chat(message);
    await this._waitTicks(2).catch((): void => undefined);
    return { sent: true, asCommand, message, chat: this.chatLog.slice(-5), state: this.state() };
  }

  async look(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const { bot, entity } = this._requireInWorld();
    const prev = minecraftAngles(entity.yaw, entity.pitch);
    const x = args['x'];
    const y = args['y'];
    const z = args['z'];
    const yawArg = args['yaw'];
    const pitchArg = args['pitch'];
    if (
      typeof x === 'number' && Number.isFinite(x)
      && typeof y === 'number' && Number.isFinite(y)
      && typeof z === 'number' && Number.isFinite(z)
    ) {
      await bot.lookAt(new Vec3(x, y, z), true);
    } else if (
      (typeof yawArg === 'number' && Number.isFinite(yawArg))
      || (typeof pitchArg === 'number' && Number.isFinite(pitchArg))
    ) {
      const yaw = typeof yawArg === 'number' && Number.isFinite(yawArg)
        ? Math.PI - rad(yawArg)
        : (entity.yaw ?? 0);
      const pitch = typeof pitchArg === 'number' && Number.isFinite(pitchArg)
        ? rad(-Math.max(-90, Math.min(90, pitchArg)))
        : (entity.pitch ?? 0);
      await bot.look(yaw, pitch, true);
    } else {
      throw new AgentError(CODES.INVALID_ARGS, 'Provide yaw/pitch (degrees) or x,y,z');
    }
    await this._waitTicks(1).catch((): void => undefined);
    return {
      ok: true,
      backend: 'mineflayer',
      previousYawDeg: prev.yawDeg,
      previousPitchDeg: prev.pitchDeg,
      ...minecraftAngles(bot.entity?.yaw, bot.entity?.pitch),
      state: this.state(),
    };
  }

  async move(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const { bot, entity } = this._requireInWorld();
    const { ticks, durationMs, controls } = movement(args);
    const { forward, strafe, jump, sprint, sneak } = controls;
    const startFeet = entity.position.floored();
    const startInWater = Boolean(entity.isInWater)
      || isWaterBlockName(bot.blockAt(startFeet)?.name)
      || isWaterBlockName(bot.blockAt(startFeet.offset(0, 1, 0))?.name);
    const allowWater = args['allowWater'] === true || startInWater;
    const signal = isRecord(args['signal']) ? (args['signal'] as { aborted?: boolean }) : undefined;
    if (
      (typeof args['yaw'] === 'number' && Number.isFinite(args['yaw']))
      || (typeof args['pitch'] === 'number' && Number.isFinite(args['pitch']))
    ) {
      await this.look({ yaw: args['yaw'], pitch: args['pitch'] });
    }
    const start = entity.position.clone();
    const healthBefore = bot.health ?? null;
    // Internal-only guard for explicit shallow-water pickup. The adapter has
    // already selected and zone-checked a bounded connected shore route.
    const guarded = args['shorePickupCells'];
    const shoreCells: ShorePickupCell[] = [];
    if (guarded !== undefined) {
      if (!Array.isArray(guarded) || guarded.length === 0 || guarded.length > 3) {
        throw new AgentError(CODES.INVALID_ARGS, 'Invalid shore pickup route');
      }
      for (const row of guarded) {
        if (!isRecord(row) || typeof row['x'] !== 'number' || !Number.isInteger(row['x'])
          || typeof row['y'] !== 'number' || !Number.isInteger(row['y'])
          || typeof row['z'] !== 'number' || !Number.isInteger(row['z'])
          || typeof row['wet'] !== 'boolean') {
          throw new AgentError(CODES.INVALID_ARGS, 'Invalid shore pickup cell');
        }
        shoreCells.push({ x: row['x'], y: row['y'], z: row['z'], wet: row['wet'] });
      }
    }
    const shoreGuard = async (): Promise<string | null> => {
      if (shoreCells.length === 0) return null;
      const current = bot.entity?.position;
      if (!current || bot.vehicle || bot.entity?.isInLava || bot.health === 0) return 'PICKUP_UNSAFE_STATE';
      const head = bot.blockAt(current.floored().offset(0, 1, 0));
      if (!head || isWaterBlockName(head.name)) return 'PICKUP_HEAD_SUBMERGED_OR_UNKNOWN';
      if (healthBefore !== null && typeof bot.health === 'number' && bot.health < healthBefore) return 'PICKUP_DAMAGE';
      if (!shoreCells.some(c => Math.floor(current.x) === c.x && Math.floor(current.z) === c.z
        && current.y >= c.y - 0.15 && current.y < c.y + 1.5)) return 'PICKUP_LEFT_SHALLOW_ROUTE';
      const sample = await this.blocksAt({ positions: shoreCells.flatMap(shoreCellSamples) });
      const rows = sample['blocks'];
      if (!Array.isArray(rows) || !shoreCells.every(c => isShorePickupCell(c, rows))) return 'PICKUP_SHORE_ROUTE_CHANGED';
      return null;
    };
    let safetyAbort: { reason: string; message: string; details?: UnknownRecord } | null = null;
    const set = (name: string, on: boolean): void => {
      try {
        bot.setControlState(name, on);
      } catch {
        /* ignore unsupported control */
      }
    };
    try {
      const initialShoreFailure = shoreCells.length > 0 ? await shoreGuard() : null;
      if (initialShoreFailure !== null) throw new AgentError(CODES.ACTION_FAILED, 'Shore route changed before pickup movement', { reason: initialShoreFailure });
      if (forward > 0) set('forward', true);
      if (forward < 0) set('back', true);
      if (strafe > 0) set('left', true);
      if (strafe < 0) set('right', true);
      const pulseJump = (): void => {
        if (!jump) return;
        set('jump', true);
        if (!allowWater) set('jump', false);
      };
      pulseJump();
      if (sprint) set('sprint', true);
      if (sneak) set('sneak', true);
      let remaining = ticks;
      while (remaining > 0 && !signal?.aborted) {
        if (bot.health === 0 || !bot.entity) {
          safetyAbort = { reason: 'DEATH', message: 'Movement ended on death' };
          break;
        }
        const slice = Math.min(2, remaining);
        await this._waitTicks(slice);
        remaining -= slice;
        if (signal?.aborted) break;
        const shoreFailure = shoreCells.length > 0 ? await shoreGuard() : null;
        if (shoreFailure !== null) {
          safetyAbort = { reason: shoreFailure, message: 'Shallow-water pickup safety guard stopped movement' };
          break;
        }
        if (jump && bot.entity.onGround && remaining > 0) pulseJump();
        const feet = bot.entity.position.floored();
        const feetBlock = bot.blockAt(feet);
        const headBlock = bot.blockAt(feet.offset(0, 1, 0));
        const water = Boolean(bot.entity.isInWater)
          || isWaterBlockName(feetBlock?.name)
          || isWaterBlockName(headBlock?.name);
        const feetName = (feetBlock?.name ?? '').toLowerCase();
        const headName = (headBlock?.name ?? '').toLowerCase();
        const lava = feetName === 'lava'
          || feetName === 'flowing_lava'
          || headName === 'lava'
          || headName === 'flowing_lava'
          || Boolean(bot.entity.isInLava);
        if (lava) {
          safetyAbort = {
            reason: 'DANGER_LAVA',
            message: 'Movement stopped after entering lava',
            details: { feetBlock: feetBlock?.name ?? null, headBlock: headBlock?.name ?? null },
          };
          break;
        }
        const ridingVehicle = Boolean(bot.vehicle);
        const allowWaterHere = allowWater || ridingVehicle;
        if (water && !allowWaterHere) {
          safetyAbort = {
            reason: 'DANGER_DROWNING',
            message: 'Movement stopped after entering water',
            details: { feetBlock: feetBlock?.name ?? null, headBlock: headBlock?.name ?? null, allowWater },
          };
          break;
        }
        // Never halt movement solely because HP is low: the bot must still be able
        // to walk to food, water, base, or away from danger to survive.
      }
    } finally {
      for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
        set(c, false);
      }
    }

    const end = bot.entity?.position.clone() ?? start;
    const healthAfter = bot.health ?? null;
    const endPos = posObj(end);
    const startPos = posObj(start);
    if (safetyAbort) {
      return {
        ok: false,
        backend: 'mineflayer',
        ticks,
        durationMs,
        controls,
        allowWater,
        aborted: true,
        ...safetyAbort,
        start: startPos,
        end: endPos,
        position: endPos,
        healthBefore,
        healthAfter,
        state: this.state(),
      };
    }
    return {
      ok: true,
      backend: 'mineflayer',
      ticks,
      durationMs,
      controls,
      allowWater,
      start: startPos,
      end: endPos,
      position: endPos,
      delta: { x: r3(end.x - start.x), y: r3(end.y - start.y), z: r3(end.z - start.z) },
      movedDistance: r3(start.distanceTo(end)),
      horizontalDistance: r3(Math.hypot(end.x - start.x, end.z - start.z)),
      movedUp: r3(end.y - start.y),
      healthBefore,
      healthAfter,
      health: healthAfter,
      tookDamage: typeof healthBefore === 'number' && typeof healthAfter === 'number' ? healthAfter < healthBefore : false,
      onGround: bot.entity?.onGround ?? null,
      state: this.state(),
    };
  }

  private _isActive(): boolean {
    return this.connected && this.inWorld;
  }

  private _checkReach(bot: MineflayerBotLike, target: Vec3Like): number {
    const ent = bot.entity;
    if (!ent) throw new AgentError(CODES.NOT_IN_WORLD, 'Bot entity unavailable');
    const eye = ent.position.offset(0, ent.height ? ent.height * 0.85 : 1.62, 0);
    const dist = eye.distanceTo(target);
    if (dist > MAX_REACH + 0.5) {
      throw new AgentError(
        CODES.ACTION_FAILED,
        `Target is ${Math.round(dist * 100) / 100} blocks away from the bot's eye; max reach is ${MAX_REACH}`,
        { distance: Math.round(dist * 100) / 100, maxReach: MAX_REACH },
      );
    }
    return dist;
  }

  private _digFace(bot: MineflayerBotLike, target: Vec3Like): Vec3Like | undefined {
    const center = target.offset(0.5, 0.5, 0.5);
    try {
      this._checkLineOfSight(bot, center, [target]);
      return undefined;
    } catch (error: unknown) {
      const details = isRecord(error) ? asRecord(error['details']) : {};
      if (details['reason'] !== 'LINE_OF_SIGHT_BLOCKED' || !bot.world?.raycast || !bot.entity) throw error;
      const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
      for (const axis of ['x', 'z', 'y'] as const) {
        const d = eye[axis] - center[axis];
        if (Math.abs(d) <= 0.5) continue;
        const face = new Vec3(0, 0, 0);
        face[axis] = Math.sign(d);
        const delta = center.plus(face.scaled(0.5)).minus(eye);
        const reach = delta.norm();
        if (reach > MAX_REACH) continue;
        const hit = bot.world.raycast(eye, delta.normalize(), reach + 0.01);
        if (hit?.position?.equals(target)) return face;
      }
      throw error;
    }
  }

  private _checkLineOfSight(bot: MineflayerBotLike, target: Vec3Like, allowed: readonly Vec3Like[] = []): boolean {
    const ent = bot.entity;
    if (!ent) throw new AgentError(CODES.NOT_IN_WORLD, 'Bot entity unavailable');
    const eye = ent.position.offset(0, ent.height ? ent.height * 0.85 : 1.62, 0);
    const delta = target.minus(eye);
    const distance = eye.distanceTo(target);
    const steps = Math.max(1, Math.ceil(distance / 0.2));
    const allowedKeys = new Set(allowed.map((p): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`));
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const p = eye.plus(delta.scaled(t));
      const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      if (allowedKeys.has(key)) continue;
      const block = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), false);
      if (block && /_door$/i.test(block.name ?? '')) {
        const props = readBlockProperties(block);
        if (props?.['open'] === true || props?.['open'] === 'true') continue;
      }
      if (block?.boundingBox === 'block') {
        throw new AgentError(
          CODES.ACTION_FAILED,
          `Target is occluded by ${block.name ?? 'block'} at (${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)})`,
          {
            reason: 'LINE_OF_SIGHT_BLOCKED',
            blocker: { name: block.name, x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) },
          },
        );
      }
    }
    return true;
  }

  private _checkFaceLineOfSight(
    bot: MineflayerBotLike,
    blockPos: Vec3Like,
    faceVec: Vec3Like,
    allowed: readonly Vec3Like[] = [],
  ): Vec3Like {
    const faceCenter = blockPos.offset(
      0.5 + faceVec.x * 0.5,
      0.5 + faceVec.y * 0.5,
      0.5 + faceVec.z * 0.5,
    );
    let primaryError: unknown = null;
    try {
      this._checkLineOfSight(bot, faceCenter, allowed);
      return faceCenter;
    } catch (error: unknown) {
      primaryError = error;
      const details = isRecord(error) ? asRecord(error['details']) : {};
      if (details['reason'] !== 'LINE_OF_SIGHT_BLOCKED') throw error;
    }
    // Any exposed point on the clicked face is valid in Minecraft; test inset points
    // along the two tangent axes of the face before rejecting as occluded.
    const tangents: readonly Vec3Like[] = faceVec.y !== 0
      ? [new Vec3(0.3, 0, 0), new Vec3(-0.3, 0, 0), new Vec3(0, 0, 0.3), new Vec3(0, 0, -0.3)]
      : faceVec.x !== 0
        ? [new Vec3(0, 0.3, 0), new Vec3(0, -0.3, 0), new Vec3(0, 0, 0.3), new Vec3(0, 0, -0.3)]
        : [new Vec3(0.3, 0, 0), new Vec3(-0.3, 0, 0), new Vec3(0, 0.3, 0), new Vec3(0, -0.3, 0)];
    for (const offset of tangents) {
      const sample = faceCenter.plus(offset);
      try {
        this._checkLineOfSight(bot, sample, allowed);
        return sample;
      } catch {
        /* try next point on this face */
      }
    }
    throw primaryError;
  }

  private _checkAnyVisibleFaceLineOfSight(
    bot: MineflayerBotLike,
    blockPos: Vec3Like,
    allowed: readonly Vec3Like[] = [],
  ): Vec3Like {
    const center = blockPos.offset(0.5, 0.5, 0.5);
    try {
      this._checkLineOfSight(bot, center, allowed);
      return center;
    } catch (error: unknown) {
      const details = isRecord(error) ? asRecord(error['details']) : {};
      if (details['reason'] !== 'LINE_OF_SIGHT_BLOCKED' || !bot.entity) throw error;
      const eye = bot.entity.position.offset(0, bot.entity.height ? bot.entity.height * 0.85 : 1.62, 0);
      const candidates: Vec3Like[] = [];
      if (eye.y - center.y > 0.45) candidates.push(new Vec3(0, 1, 0));
      if (eye.y - center.y < -0.45) candidates.push(new Vec3(0, -1, 0));
      if (eye.x - center.x > 0.45) candidates.push(new Vec3(1, 0, 0));
      if (eye.x - center.x < -0.45) candidates.push(new Vec3(-1, 0, 0));
      if (eye.z - center.z > 0.45) candidates.push(new Vec3(0, 0, 1));
      if (eye.z - center.z < -0.45) candidates.push(new Vec3(0, 0, -1));
      for (const face of candidates) {
        try {
          return this._checkFaceLineOfSight(bot, blockPos, face, allowed);
        } catch {
          /* try next exposed face */
        }
      }
      throw error;
    }
  }

  private _placementYawForFacing(itemName: string, facing: string): number | null {
    // Minecraft native yaw degrees: 0 = south (+Z), 90 = west (-X), 180 = north (-Z), 270 = east (+X).
    // Doors, beds, stairs and fence gates orient WITH the player's look direction;
    // containers/workstations/trapdoors/redstone front-faces orient OPPOSITE (facing the player).
    const path = normalizeItemName(itemName).split(':').pop() ?? '';
    const facesAwayFromPlayer = /(?:_door|_bed|_fence_gate|_stairs)$/.test(path);
    const awayMap: Readonly<Record<string, number>> = {
      south: 0,
      west: 90,
      north: 180,
      east: 270,
    };
    const towardMap: Readonly<Record<string, number>> = {
      south: 180,
      west: 270,
      north: 0,
      east: 90,
    };
    const table = facesAwayFromPlayer ? awayMap : towardMap;
    return table[facing] ?? null;
  }

  private _blockVec(x: unknown, y: unknown, z: unknown): Vec3Like {
    if (![x, y, z].every((v): boolean => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)))) {
      throw new AgentError(CODES.INVALID_ARGS, 'x, y and z must be numbers');
    }
    return new Vec3(Math.floor(Number(x)), Math.floor(Number(y)), Math.floor(Number(z)));
  }

  private _canPillarJumpPlace(
    bot: MineflayerBotLike,
    entity: MineflayerEntityLike,
    target: Vec3Like,
    faceVec: Vec3Like | undefined,
  ): boolean {
    if (faceVec?.x !== 0 || faceVec.y !== 1 || faceVec.z !== 0) return false;
    if (bot.vehicle || entity.isInLava) return false;
    const feetX = Math.floor(entity.position.x);
    const feetY = Math.floor(entity.position.y);
    const feetZ = Math.floor(entity.position.z);
    if (feetX !== target.x || feetZ !== target.z || feetY !== target.y) return false;
    const headroom = bot.blockAt(target.offset(0, 2, 0));
    if (!headroom || (!isAirBlockName(headroom) && !isReplaceableBlock(headroom))) return false;
    return true;
  }

  private async _performPillarJumpPlace(
    bot: MineflayerBotLike,
    reference: MineflayerBlockLike,
    target: Vec3Like,
  ): Promise<boolean> {
    const faceVec = new Vec3(0, 1, 0);
    await bot.lookAt(reference.position.offset(0.5, 1.0, 0.5), true).catch((): void => undefined);
    bot.setControlState('jump', true);
    let placed = false;
    try {
      for (let tick = 0; tick < 14; tick += 1) {
        await this._waitTicks(1);
        const curY = bot.entity?.position.y;
        if (typeof curY === 'number' && curY >= target.y + 1.02) {
          await bot.placeBlock(reference, faceVec);
          placed = true;
          break;
        }
      }
    } finally {
      try {
        bot.setControlState('jump', false);
      } catch {
        /* ignore */
      }
    }
    await this._waitTicks(3);
    return placed;
  }

  private async _ensureExplicitDigTool(
    bot: MineflayerBotLike,
    block: MineflayerBlockLike,
    requested: string,
    harvest: boolean,
  ): Promise<{ tool: string; restoreQuickBarSlot: null }> {
    const heldName = (): string => normalizeItemName(bot.heldItem?.name);
    const stack = heldName() === requested ? bot.heldItem
      : bot.inventory?.items?.().find((item) => normalizeItemName(item.name) === requested);
    if (!stack || stack.count <= 0) {
      throw new AgentError(CODES.ACTION_FAILED, 'Requested digging tool is not in inventory', {
        reason: 'TOOL_NOT_FOUND', item: requested, block: block.name,
      });
    }
    // Without a server capability retain the original fail-closed local
    // check before equipping. With it, a local rejection is provisional until
    // we can query the *actually equipped* stack against the actual block.
    const required = asRecord(block)['harvestTools'];
    if (harvest && this._bridgeHttpOrigin === null && isRecord(required) && required[String(stack.type)] !== true) {
      throw new AgentError(CODES.ACTION_FAILED, 'Requested tool does not meet the block harvest requirement', {
        reason: 'MISSING_HARVEST_TOOL', item: requested, block: block.name,
      });
    }
    if (heldName() !== requested) {
      try {
        await bot.equip(stack, 'hand');
      } catch (error: unknown) {
        throw new AgentError(CODES.ACTION_FAILED, 'Could not equip requested digging tool', {
          reason: 'EQUIP_FAILED', item: requested, block: block.name, cause: errorMessage(error),
        });
      }
      for (let attempt = 0; attempt < 4; attempt++) {
        await this._waitTicks(1);
        bot.updateHeldItem?.();
        if (heldName() === requested) break;
      }
    }
    if (heldName() !== requested) {
      throw new AgentError(CODES.ACTION_FAILED, 'Requested digging tool was not equipped', {
        reason: 'EQUIP_NOT_CONFIRMED', requested, held: heldName() || null,
      });
    }
    if (harvest && this._bridgeHttpOrigin === null && typeof bot.canHarvestBlock === 'function' && !bot.canHarvestBlock(block)) {
      throw new AgentError(CODES.ACTION_FAILED, 'Requested held tool cannot harvest target', {
        reason: 'MISSING_HARVEST_TOOL', item: requested, block: block.name,
      });
    }
    return { tool: requested, restoreQuickBarSlot: null };
  }

  private async _ensureAutoDigTool(
    bot: MineflayerBotLike,
    block: MineflayerBlockLike,
    harvest = false,
  ): Promise<{ tool: string; restoreQuickBarSlot: number | null } | null> {
    if (!bot.registry || typeof bot.inventory?.items !== 'function') return null;
    const registry = bot.registry;
    const moddedTools = bot._moddedRegistry?.tools ?? null;
    const ctx = { registry, moddedTools };
    const inventory = {
      items: bot.inventory.items(),
      mainHand: bot.heldItem
        ? {
            name: bot.heldItem.name,
            ...(bot.heldItem.maxDurability !== undefined ? { maxDurability: bot.heldItem.maxDurability } : {}),
          }
        : null,
      selectedSlot: bot.quickBarSlot ?? null,
    };
    const bx = Math.floor(block.position.x);
    const by = Math.floor(block.position.y);
    const bz = Math.floor(block.position.z);
    await this._fetchServerDigSpeeds(bot, [{ x: bx, y: by, z: bz }]);
    const srvInfo = this._cachedServerDig(bx, by, bz, bot);
    const serverDig = srvInfo
      ? {
          preferredTool: typeof srvInfo['preferredTool'] === 'string' ? srvInfo['preferredTool'] : null,
          ...(isRecord(srvInfo['itemSpeeds']) ? { itemSpeeds: srvInfo['itemSpeeds'] as Record<string, number> } : {}),
        }
      : null;
    const plan = planDigTool({
      block,
      inventory,
      registry,
      moddedTools,
      harvest,
      preserveRequiredHeldWeapon: true,
      serverDig,
    });
    if (plan.selectedName) {
      if (!plan.needsEquip) return { tool: plan.selectedName, restoreQuickBarSlot: null };
      const item = bot.inventory.items().find((it): boolean => normalizeItemName(it.name) === plan.selectedName);
      if (!item) {
        throw new AgentError(CODES.ACTION_FAILED, `No inventory stack for ${plan.selectedName}`, {
          reason: 'TOOL_NOT_FOUND',
          item: plan.selectedName,
        });
      }
      try {
        await bot.equip(item, 'hand');
      } catch (error: unknown) {
        throw new AgentError(
          CODES.ACTION_FAILED,
          `Could not equip ${plan.selectedName} for ${block.name ?? 'block'}: ${errorMessage(error)}`,
          { reason: 'EQUIP_FAILED', item: plan.selectedName, block: block.name },
        );
      }
      let heldName = '';
      for (let attempt = 0; attempt < 4; attempt++) {
        await this._waitTicks(1).catch((): void => undefined);
        bot.updateHeldItem?.();
        heldName = normalizeItemName(bot.heldItem?.name ?? '');
        if (heldName === plan.selectedName) {
          if (harvest && typeof bot.canHarvestBlock === 'function' && !bot.canHarvestBlock(block)) {
            throw new AgentError(CODES.ACTION_FAILED, `${plan.selectedName} cannot harvest ${block.name ?? 'block'}`, {
              reason: 'MISSING_HARVEST_TOOL',
              item: plan.selectedName,
              block: block.name,
            });
          }
          return { tool: plan.selectedName, restoreQuickBarSlot: null };
        }
      }
      throw new AgentError(
        CODES.ACTION_FAILED,
        `Equipped ${plan.selectedName} for ${block.name ?? 'block'} was not confirmed`,
        { reason: 'EQUIP_NOT_CONFIRMED', requested: plan.selectedName, held: heldName || null, block: block.name },
      );
    }
    if (harvest && (plan.missingHarvestTool
      || (typeof bot.canHarvestBlock === 'function' && !bot.canHarvestBlock(block)))) {
      // A legacy registry cannot enumerate all modded harvest tools. If
      // the server has confirmed the current stack can collect this exact
      // block, keep that stack rather than attempting to unequip it.
      if (srvInfo?.['canHarvestDrops'] === true
          && normalizeItemName(srvInfo['block']) === normalizeItemName(block.name)) {
        return { tool: plan.heldName ?? 'bare_hand', restoreQuickBarSlot: null };
      }
      throw new AgentError(
        CODES.ACTION_FAILED,
        `No held or inventory tool can harvest ${block.name ?? 'block'}${plan.heldName ? ` (currently holding ${plan.heldName})` : ''}`,
        { reason: 'MISSING_HARVEST_TOOL', block: block.name, held: plan.heldName },
      );
    }
    if (plan.needsUnequip) {
      const slots = bot.inventory.slots ?? [];
      for (let quick = 0; quick < 9; quick++) {
        if (!slots[36 + quick]) {
          bot.setQuickBarSlot(quick);
          bot.updateHeldItem?.();
          await this._waitTicks(1).catch((): void => undefined);
          if (!bot.heldItem) return { tool: 'bare_hand', restoreQuickBarSlot: null };
          break;
        }
      }
      // Hotbar full: move held tool into an empty main-inventory slot via unequip('hand')
      // (pre-check guarantees a main-inventory slot exists so nothing is tossed).
      const hasMainInvSpace = slots.slice(9, 36).some((slot) => !slot);
      if (hasMainInvSpace && typeof bot.unequip === 'function') {
        try {
          await bot.unequip('hand');
          bot.updateHeldItem?.();
          await this._waitTicks(1).catch((): void => undefined);
          if (!bot.heldItem) return { tool: 'bare_hand', restoreQuickBarSlot: null };
        } catch {
          /* fall back to non-durability hotbar item */
        }
      }
      // Last fallback: a non-durability stack (food/blocks) in hotbar digs at hand speed with zero tool wear.
      for (let quick = 0; quick < 9; quick++) {
        const item = slots[36 + quick];
        if (item && !isDurabilityItem(item, ctx)) {
          bot.setQuickBarSlot(quick);
          bot.updateHeldItem?.();
          await this._waitTicks(1).catch((): void => undefined);
          const nowHeld = bot.heldItem;
          if (!nowHeld || !isDurabilityItem(nowHeld, ctx)) {
            return { tool: nowHeld ? String(nowHeld.name) : 'bare_hand', restoreQuickBarSlot: null };
          }
        }
      }
      return { tool: plan.heldName ?? 'held', restoreQuickBarSlot: null };
    }
    return { tool: plan.heldName ?? 'bare_hand', restoreQuickBarSlot: null };
  }

  async interact(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const { bot, entity } = this._requireInWorld();
    const rawAction = args['action'];
    const action = typeof rawAction === 'string' ? rawAction.toLowerCase() : '';
    switch (action) {
      case 'close_container':
      case 'close_window': {
        const hadWindow = Boolean(bot.currentWindow);
        if (bot.currentWindow) {
          try {
            bot.closeWindow(bot.currentWindow);
          } catch {
            /* ignore stale window close error */
          }
          bot.currentWindow = null;
        }
        await this._waitTicks(2).catch((): void => undefined);
        return { backend: 'mineflayer', action, ok: true, closed: hadWindow, state: this.state() };
      }
      case 'fish': {
        const offhand = Boolean(args['offhand']);
        const timeoutMs = clampInt(args['timeoutMs'], 3000, 60000, 30000);
        const heldSlot = offhand ? bot.inventory?.slots?.[45] : bot.heldItem;
        const heldName = normalizeItemName(heldSlot?.name ?? '');
        if (heldName !== 'fishing_rod') {
          throw new AgentError(CODES.ACTION_FAILED, `Fishing requires holding a fishing_rod (currently holding ${heldName || 'air'})`, {
            reason: 'FISHING_ROD_REQUIRED',
          });
        }
        const rawDurBefore = heldSlot ? asRecord(heldSlot)['durabilityUsed'] : undefined;
        const durabilityBefore = typeof rawDurBefore === 'number' && Number.isFinite(rawDurBefore) ? rawDurBefore : null;
        const xpBefore = typeof bot.experience?.points === 'number' && Number.isFinite(bot.experience.points)
          ? bot.experience.points
          : null;
        const signal = args['signal'] instanceof AbortSignal ? args['signal'] : undefined;
        const cancelled = (): boolean => signal?.aborted === true;
        const rawDeadline = args['deadlineMs'];
        const deadline = typeof rawDeadline === 'number' && Number.isFinite(rawDeadline)
          ? rawDeadline : Number.POSITIVE_INFINITY;
        const castSpawnCount = this.spawnCount;
        const sameLife = (): boolean => this.bot === bot && this.connected && this.inWorld
          && this.spawnCount === castSpawnCount && (typeof bot.health !== 'number' || bot.health > 0);
        const rodStillHeld = (): boolean => normalizeItemName(
          (offhand ? bot.inventory?.slots?.[45] : bot.heldItem)?.name ?? '',
        ) === 'fishing_rod';

        const waterCandidates = this._nearbyWaterSources(bot, 10, 8);
        const targetWater = waterCandidates.find((w) => w.openAbove && w.visibleNow)
          ?? waterCandidates.find((w) => w.openAbove)
          ?? waterCandidates[0]
          ?? null;
        if (targetWater !== null) {
          if (cancelled() || Date.now() >= deadline || !sameLife()) {
            return { backend: 'mineflayer', action: 'fish', ok: false, bite: false, caught: false,
              caughtItems: [], reason: 'FISH_INTERRUPTED', state: this.state() };
          }
          const aimed = await finishWithin(
            bot.lookAt(new Vec3(targetWater.x + 0.5, targetWater.y + 0.85, targetWater.z + 0.5), true),
            Math.min(1500, Math.max(1, deadline - Date.now())),
          ).catch((): boolean => false);
          if (!aimed) {
            return { backend: 'mineflayer', action: 'fish', ok: false, bite: false, caught: false,
              caughtItems: [], reason: 'FISH_AIM_UNCONFIRMED', state: this.state() };
          }
          await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
        }

        const registry = asRecord(bot.registry);
        const regEntitiesByName = asRecord(registry['entitiesByName']);
        // Match the upstream Mineflayer fishing plugin's protocol feature:
        // before 1.14 the wire spawn object is type 90, NOT the similarly
        // named entity registry ID (e.g. 1.13.2 also has a mob ID 93).
        let versionData: UnknownRecord | undefined;
        const exactVersionData = (): UnknownRecord => {
          if (versionData !== undefined) return versionData;
          versionData = {};
          if (typeof bot.version !== 'string') return versionData;
          try {
            const lookup = minecraftDataImport as unknown as (version: string) => unknown;
            const found = asRecord(lookup(bot.version));
            const version = asRecord(found['version']);
            if (version['minecraftVersion'] === bot.version
              && (bot.protocolVersion === undefined || version['version'] === bot.protocolVersion)) {
              versionData = found;
            }
          } catch { /* A missing exact protocol schema is not evidence. */ }
          return versionData;
        };
        const namedFeature = bot.supportFeature?.('fishingBobberCorrectlyNamed');
        const versionFeature = (): unknown => {
          const data = exactVersionData();
          const feature = data['supportFeature'];
          return typeof feature === 'function'
            ? (feature as (name: string) => unknown)('fishingBobberCorrectlyNamed') : undefined;
        };
        const legacyObjectProtocol = (namedFeature ?? versionFeature()) === false;
        const legacyObject = (objects: unknown): UnknownRecord => {
          const def = asRecord(asRecord(objects)['90']);
          const name = normalizeItemName(def['name']).replace(/\s+/g, '_');
          // Verify this is the actual legacy fishing object, not an arbitrary
          // entity using the same ID on a different protocol.
          return def['id'] === 90 && def['type'] === 'object'
            && (name === 'fishing_hook' || name === 'fishing_float') ? def : {};
        };
        const liveLegacy = legacyObjectProtocol ? legacyObject(registry['objects']) : {};
        const bobberDef = legacyObjectProtocol
          ? liveLegacy['id'] === 90 ? liveLegacy : legacyObject(exactVersionData()['objects'])
          : asRecord(regEntitiesByName['fishing_bobber']);
        const bobberTypeId = bobberDef['id'];
        if (typeof bobberTypeId !== 'number' || !Number.isInteger(bobberTypeId)) {
          return { backend: 'mineflayer', action: 'fish', ok: false, bite: false, caught: false,
            caughtItems: [], reason: 'FISHING_BOBBER_TYPE_UNKNOWN', state: this.state() };
        }
        const ownerId = entity.id;
        // Modded registries can replace a vanilla entity definition's network
        // ID and omit metadataKeys. Recover only the vanilla bobber schema
        // from the exact negotiated Minecraft version, not a guessed index.
        let bitingIndex = !legacyObjectProtocol && Array.isArray(bobberDef['metadataKeys'])
          ? bobberDef['metadataKeys'].indexOf('biting') : -1;
        let biteSchema = bitingIndex >= 0 ? 'registry' : 'particle-fallback';
        if (bitingIndex < 0 && !legacyObjectProtocol) {
          const vanilla = asRecord(asRecord(exactVersionData()['entitiesByName'])['fishing_bobber']);
          if (Array.isArray(vanilla['metadataKeys'])) {
            bitingIndex = vanilla['metadataKeys'].indexOf('biting');
            if (bitingIndex >= 0) biteSchema = 'minecraft-data-version';
          }
        }
        const particleTable = asRecord(registry['particlesByName']);
        const fishParticleIds = new Set(['fishing', 'bubble']
          .map((name) => asRecord(particleTable[name])['id']
            ?? asRecord(asRecord(exactVersionData()['particlesByName'])[name])['id'])
          .filter((id): id is number => typeof id === 'number' && Number.isInteger(id)));
        type FishEnd = 'metadata' | 'particle' | 'timeout' | 'destroyed' | 'unconfirmed' | 'interrupted';
        const hook = {
          id: null as number | null,
          gone: false,
          biteBy: null as FishEnd | null,
          position: null as Vec3Like | null,
          settled: 0,
          inWater: false,
        };
        const readBite = (): FishEnd | null => hook.biteBy;
        const ownBobber = (): MineflayerEntityLike | undefined => hook.id !== null && !hook.gone
          ? bot.entities?.[String(hook.id)] : undefined;
        let castIssued = false;
        let reelAttempted = false;
        let reeled = false;
        const didReel = (): boolean => reeled;
        let invBeforeReel = this._inventoryItemCounts(bot);
        const seenEntityIds = new Set(Object.values(bot.entities ?? {}).flatMap((e) => e ? [e.id] : []));
        const startedAt = Date.now();
        const waitUntil = Math.min(startedAt + timeoutMs, deadline);

        const onSpawnEntity = (packet: unknown): void => {
          if (!castIssued || hook.id !== null || !isRecord(packet)) return;
          const eid = packet['entityId'];
          // A fishing hook spawn carries its owner entity ID in objectData.
          // Do not bind any other player's new hook or a pre-existing entity.
          if (packet['type'] === bobberTypeId && packet['objectData'] === ownerId
            && typeof eid === 'number' && Number.isInteger(eid) && !seenEntityIds.has(eid)) {
            hook.id = eid;
          }
        };
        const onEntityMetadata = (packet: unknown): void => {
          if (Date.now() >= waitUntil || cancelled() || bitingIndex < 0 || hook.id === null || hook.gone || hook.biteBy !== null
            || !isRecord(packet) || packet['entityId'] !== hook.id || !Array.isArray(packet['metadata'])) return;
          if (packet['metadata'].some((entry: unknown) => isRecord(entry)
            && entry['key'] === bitingIndex && entry['value'] === true)) hook.biteBy = 'metadata';
        };
        const onWorldParticles = (packet: unknown): void => {
          if (Date.now() >= waitUntil || cancelled() || bitingIndex >= 0 || hook.biteBy !== null || !hook.inWater || hook.settled < 3 || !isRecord(packet)) return;
          const bobber = ownBobber();
          if (!bobber?.position) return;
          const particleObj = asRecord(packet['particle']);
          const rawType = particleObj['type'] ?? packet['particleId'] ?? packet['particleName'];
          const pType = typeof rawType === 'string' ? normalizeItemName(rawType) : '';
          if (pType !== 'fishing' && pType !== 'bubble'
            && !(typeof rawType === 'number' && fishParticleIds.has(rawType))) return;
          // Exact Mineflayer upstream fishing splash signature, not an
          // arbitrary nearby particle burst. Modern named metadata wins.
          if ((packet['amount'] ?? packet['particles']) !== 6) return;
          const px = packet['x'];
          const pz = packet['z'];
          if (typeof px !== 'number' || typeof pz !== 'number') return;
          if (Math.hypot(px - bobber.position.x, pz - bobber.position.z) <= 1.23) hook.biteBy = 'particle';
        };
        const onEntityDestroy = (packet: unknown): void => {
          if (hook.id === null || !isRecord(packet) || !Array.isArray(packet['entityIds'])) return;
          if (packet['entityIds'].includes(hook.id)) {
            hook.gone = true;
            if (!reelAttempted) hook.biteBy = 'destroyed';
          }
        };
        const observeHook = (): void => {
          const bobber = ownBobber();
          if (!bobber) return;
          const prior = hook.position;
          hook.position = bobber.position;
          const meta = asRecord(bobber)['metadata'];
          if (bitingIndex >= 0 && Array.isArray(meta) && meta[bitingIndex] === true) {
            hook.biteBy ??= 'metadata';
          }
          if (bitingIndex < 0) {
            const cell = bot.blockAt(new Vec3(Math.floor(bobber.position.x), Math.floor(bobber.position.y), Math.floor(bobber.position.z)), false);
            hook.inWater = cell !== null && isWaterBlockName(cell.name);
            hook.settled = hook.inWater && prior !== null && Math.abs(prior.y - bobber.position.y) <= 0.06
              && Math.hypot(prior.x - bobber.position.x, prior.z - bobber.position.z) <= 0.06
              ? hook.settled + 1 : 0;
          }
          // Mineflayer mutates entity position objects in place.
          hook.position = new Vec3(bobber.position.x, bobber.position.y, bobber.position.z);
        };
        const reelOwnHook = (): void => {
          if (reelAttempted || !sameLife() || !rodStillHeld() || ownBobber() === undefined) return;
          observeHook();
          reelAttempted = true;
          invBeforeReel = this._inventoryItemCounts(bot);
          bot.activateItem(offhand);
          reeled = true;
        };

        bot._client.on('spawn_entity', onSpawnEntity);
        bot._client.on('entity_metadata', onEntityMetadata);
        bot._client.on('world_particles', onWorldParticles);
        bot._client.on('entity_destroy', onEntityDestroy);
        try {
          if (!sameLife() || !rodStillHeld() || cancelled() || Date.now() >= waitUntil) {
            hook.biteBy = 'interrupted';
          } else {
            castIssued = true;
            bot.activateItem(offhand);
            while (readBite() === null && Date.now() < waitUntil) {
              if (!sameLife() || !rodStillHeld() || cancelled()) {
                hook.biteBy = 'interrupted';
                break;
              }
              if (this.taskRuntime) await this.taskRuntime.checkpoint();
              if (!sameLife() || !rodStillHeld() || cancelled()) { hook.biteBy = 'interrupted'; break; }
              observeHook();
              if (readBite() === null) await sleep(Math.min(100, Math.max(1, waitUntil - Date.now())));
            }
            hook.biteBy ??= hook.id === null ? 'unconfirmed' : 'timeout';
          }
          // A timeout is a valid completed attempt, not a bite. Recover only
          // our known currently live hook and never toggle the rod twice.
          reelOwnHook();
        } finally {
          try { reelOwnHook(); } catch { /* Do not retry a failed toggle. */ }
          bot._client.off?.('spawn_entity', onSpawnEntity);
          bot._client.off?.('entity_metadata', onEntityMetadata);
          bot._client.off?.('world_particles', onWorldParticles);
          bot._client.off?.('entity_destroy', onEntityDestroy);
        }

        const finalBiteBy = readBite();
        const reelSent = didReel();
        const didBite = finalBiteBy === 'metadata' || finalBiteBy === 'particle';
        // Measure inventory after the confirmed reel, not across the entire
        // wait (unrelated pickups during casting are not a catch).
        const lootUntil = Math.min(deadline, Date.now() + (didBite && reelSent ? 3000 : 500));
        const hookRemoved = (): boolean => reelSent && hook.id !== null && sameLife()
          && (hook.gone || (bot.entities !== undefined && bot.entities[String(hook.id)] === undefined));
        let diff = this._diffInventoryCounts(invBeforeReel, this._inventoryItemCounts(bot));
        if (reelSent) {
          let synced = false;
          const syncAt = Date.now() + 1200;
          while ((!hookRemoved() || (didBite && diff.added.length === 0))
            && sameLife() && !cancelled() && Date.now() < lootUntil) {
            await sleep(Math.min(100, Math.max(1, lootUntil - Date.now())));
            if (didBite && !synced && diff.added.length === 0 && Date.now() >= syncAt
              && Date.now() < lootUntil && !cancelled() && sameLife()
              && !bot.currentWindow && bot._syncWindow && bot.inventory) {
              synced = true;
              await finishWithin(bot._syncWindow(bot.inventory), Math.min(800, Math.max(1, lootUntil - Date.now()))).catch((): void => undefined);
            }
            diff = this._diffInventoryCounts(invBeforeReel, this._inventoryItemCounts(bot));
          }
        }
        const reelConfirmed = hookRemoved();
        const afterSlot = offhand ? bot.inventory?.slots?.[45] : bot.heldItem;
        const rawDurAfter = afterSlot ? asRecord(afterSlot)['durabilityUsed'] : undefined;
        const durabilityAfter = typeof rawDurAfter === 'number' && Number.isFinite(rawDurAfter) ? rawDurAfter : null;
        const durabilityDelta = durabilityBefore !== null && durabilityAfter !== null ? durabilityAfter - durabilityBefore : null;
        const xpAfter = typeof bot.experience?.points === 'number' && Number.isFinite(bot.experience.points)
          ? bot.experience.points
          : null;
        const xpDelta = xpBefore !== null && xpAfter !== null ? xpAfter - xpBefore : null;
        const caught = didBite && reelConfirmed && diff.added.length > 0;
        return {
          backend: 'mineflayer',
          action: 'fish',
          ok: reelSent && (didBite || finalBiteBy === 'timeout'),
          caught,
          bite: didBite,
          biteBy: finalBiteBy,
          biteSchema,
          bobberTypeSource: legacyObjectProtocol ? 'legacy-object' : 'registry',
          ownBobberConfirmed: hook.id !== null,
          bobberId: hook.id,
          reeled: reelSent,
          reelConfirmed,
          reason: caught ? null : reelSent && !reelConfirmed ? 'FISH_REEL_UNCONFIRMED' : didBite ? 'FISH_CATCH_UNCONFIRMED'
            : finalBiteBy === 'timeout' ? 'FISH_TIMEOUT'
              : finalBiteBy === 'unconfirmed' ? 'FISH_BOBBER_UNCONFIRMED' : 'FISH_INTERRUPTED',
          caughtItems: caught ? diff.added : [],
          removedItems: reelSent ? diff.removed : [],
          elapsedMs: Date.now() - startedAt,
          targetWater: targetWater ? { x: targetWater.x, y: targetWater.y, z: targetWater.z, distance: targetWater.distance } : null,
          bobberPos: posObj(hook.position),
          durabilityBefore,
          durabilityAfter,
          durabilityDelta,
          xpBefore,
          xpAfter,
          xpDelta,
          state: this.state(),
        };
      }
      case 'use_item': {
        const offhand = Boolean(args['offhand']);
        const holdTicks = clampInt(args['holdTicks'], 0, 600, 0);
        const untilConsumed = args['untilConsumed'] === true;
        const before = itemObj(offhand ? bot.inventory?.slots?.[45] : bot.heldItem);
        if (!before) throw new AgentError(CODES.ACTION_FAILED, 'No item held; nothing to use');
        const beforeSlot = bot.quickBarSlot;
        bot.activateItem(offhand);
        let consumedNow = false;
        try {
          if (untilConsumed) {
            const cap = Math.max(2, holdTicks);
            for (let t = 0; t < cap; t += 2) {
              await this._waitTicks(Math.min(2, cap - t));
              const cur = itemObj(offhand ? bot.inventory?.slots?.[45] : bot.heldItem);
              if (!cur) {
                consumedNow = true;
                break;
              }
              if (cur.name !== before.name || (typeof cur.count === 'number' && typeof before.count === 'number' && cur.count < before.count)) {
                consumedNow = true;
                break;
              }
              if (!offhand && bot.quickBarSlot !== beforeSlot) break;
            }
          } else {
            await this._waitTicks(Math.max(2, holdTicks));
          }
        } finally {
          try {
            bot.deactivateItem();
          } catch {
            /* ignore */
          }
        }
        await this._waitTicks(1).catch((): void => undefined);
        let autoFilledFrom: { x: number; y: number; z: number } | null = null;
        let autoFillAdded: { name: string; count: number } | null = null;
        if (!consumedNow && !offhand && (before.name === 'glass_bottle' || before.name === 'bucket')) {
          const candidates = this._nearbyWaterSources(bot, 6, 5).filter((w) => w.distance <= 4.1 && w.visibleNow);
          for (const w of candidates) {
            const invBefore = this._inventoryItemCounts(bot);
            await bot.lookAt(new Vec3(w.x + 0.5, w.y + 0.85, w.z + 0.5), true).catch((): void => undefined);
            await this._waitTicks(2).catch((): void => undefined);
            bot.activateItem(false);
            await this._waitTicks(6).catch((): void => undefined);
            bot.deactivateItem();
            await this._waitTicks(2).catch((): void => undefined);
            const diff = this._diffInventoryCounts(invBefore, this._inventoryItemCounts(bot));
            const producedFilled = diff.added.find((a) => a.name !== before.name && /potion|water|bowl|bucket/.test(a.name));
            if (producedFilled || diff.removed.some((r) => r.name === before.name)) {
              consumedNow = true;
              autoFilledFrom = { x: w.x, y: w.y, z: w.z };
              autoFillAdded = producedFilled ?? diff.added[0] ?? null;
              break;
            }
          }
          if (!consumedNow) {
            const waterSources = this._nearbyWaterSources(bot, 10, 5);
            const nearest = waterSources[0] ?? null;
            throw new AgentError(
              CODES.ACTION_FAILED,
              nearest
                ? `手持 ${before.name} 未装到水（附近水源距离 ${String(nearest.distance)} 格或视线被挡）`
                : `手持 ${before.name} 直接对空气/石头右键无法装水：附近 10 格内没有水源`,
              {
                reason: 'WATER_SOURCE_REQUIRED',
                heldItem: before,
                nearbyWaterSources: waterSources,
                nearestWater: nearest,
                suggestion: nearest
                  ? `先 mc_goto 走到最近水源 ${String(nearest.x)},${String(nearest.y)},${String(nearest.z)} 旁的岸边（离水 2~3 格、不要站进水里），再调 mc_use({target:{kind:"block",x:${String(nearest.x)},y:${String(nearest.y)},z:${String(nearest.z)},face:"up"}})`
                  : '先用 mc_observe({action:"blocks",blockTypes:["water"],radius:24}) 或三视图找水源位置，走到水源旁再装水，不要原地对石头/空气右键',
              },
            );
          }
        }
        return {
          backend: 'mineflayer',
          action,
          ok: true,
          used: true,
          holdTicks,
          consumed: consumedNow,
          ...(autoFilledFrom !== null ? { autoFilledFrom } : {}),
          ...(autoFillAdded !== null ? { filledWith: autoFillAdded.name, itemAddedToInventory: autoFillAdded } : {}),
          itemBefore: before,
          itemAfter: itemObj(offhand ? bot.inventory?.slots?.[45] : bot.heldItem),
          state: this.state(),
        };
      }
      case 'fill_fluid': {
        const target = this._blockVec(args['x'], args['y'], args['z']);
        const failure = (reason: string, message: string, details: UnknownRecord = {}): AgentError =>
          new AgentError(CODES.ACTION_FAILED, message, { reason, target: posObj(target), ...details });
        const source = bot.blockAt(target);
        const sourceName = normalizeItemName(source?.name);
        if (!source || (sourceName !== 'water' && sourceName !== 'lava')) {
          throw failure('USE_FLUID_TARGET_NOT_FLUID', '目标不是已识别的水/岩浆源', { block: source?.name ?? null });
        }
        const level = readBlockProperties(source)?.['level'] ?? asRecord(source)['metadata'];
        if (level !== 0 && level !== '0') {
          throw failure('FLUID_SOURCE_UNCONFIRMED', '无法确认目标为静止液体源，请选取已观察的源方块', { level: level ?? null });
        }
        if (bot.currentWindow) {
          throw failure('FLUID_INVENTORY_WINDOW_OPEN', '装液前请关闭容器窗口');
        }
        const offhand = args['offhand'] === true;
        const held = (): MineflayerItemLike | null | undefined => offhand ? bot.inventory?.slots?.[45] : bot.heldItem;
        const input = normalizeItemName(held()?.name);
        const expectedInput = normalizeItemName(args['item']);
        const expectedOutput = normalizeItemName(args['expectedItem']);
        if (!input || (expectedInput && input !== expectedInput)) {
          throw failure('FLUID_ITEM_MISMATCH', '当前手持容器与装液意图不一致', {
            heldItem: input || null,
          });
        }
        if (input === expectedOutput) {
          throw failure('FLUID_FILL_NOT_CONFIRMED', '同 ID 的组件/NBT 转换无法用物品净增减确认，未发送右键', {
            input, expectedItem: expectedOutput,
          });
        }
        const aim = target.offset(0.5, 0.85, 0.5);
        const validateRay = (): void => {
          const eye = entity.position.offset(0, entity.eyeHeight ?? 1.62, 0);
          const delta = aim.minus(eye);
          const dist = delta.norm();
          if (dist > MAX_REACH) {
            throw failure('FLUID_TARGET_OUT_OF_REACH', '液体源超出手部触及距离', { distance: r3(dist) });
          }
          // Conservative path: do not raycast through another liquid source,
          // unknown cells, vegetation or other potential interaction targets.
          const steps = Math.max(1, Math.ceil(dist / 0.05));
          for (let i = 0; i < steps; i++) {
            const p = eye.plus(delta.scaled(i / steps));
            const cell = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
            if (cell.equals(target)) break;
            const blocker = bot.blockAt(cell, false);
            if (!blocker?.name || !isAirBlockName(blocker.name)) {
              throw failure('FLUID_LINE_OF_SIGHT_BLOCKED', '瞄准路径不是通往该液体源的开阔空气，请移动到无遮挡岸边', {
                blocker: blocker?.name ?? null, blockerPosition: posObj(cell),
              });
            }
          }
        };
        validateRay();
        await bot.lookAt(aim, true);
        await this._waitTicks(2);
        validateRay();
        const liveSource = bot.blockAt(target);
        const liveLevel = liveSource ? readBlockProperties(liveSource)?.['level'] ?? asRecord(liveSource)['metadata'] : null;
        if (!liveSource || normalizeItemName(liveSource.name) !== sourceName || (liveLevel !== 0 && liveLevel !== '0')
          || normalizeItemName(held()?.name) !== input) {
          throw failure('FLUID_TARGET_CHANGED', '装液前目标或手持容器已改变，请重新观察');
        }
        if (!bot.inventory?.slots) throw failure('FLUID_INVENTORY_UNAVAILABLE', '无法观察背包，拒绝未核验的装液操作');
        const before = this._inventoryItemCounts(bot);
        bot.activateItem(offhand);
        try {
          await this._waitTicks(clampInt(args['holdTicks'], 2, 20, 7));
        } finally {
          bot.deactivateItem();
        }
        await this._waitTicks(4);
        await this._syncUseInventory(bot);
        const changes = this._diffInventoryCounts(before, this._inventoryItemCounts(bot));
        const removedInput = changes.removed.find((r) => r.name === input);
        const outputCandidates = changes.added.filter((a) => a.name !== input);
        const output = expectedOutput
          ? outputCandidates.find((a) => a.name === expectedOutput)
          : outputCandidates.length === 1 ? outputCandidates[0] : undefined;
        if (!removedInput || !output) {
          throw failure('FLUID_FILL_NOT_CONFIRMED', '已发送一次装液右键，但未核验输入减少和产物增加；先检查背包，不要盲目重试', {
            input, expectedItem: expectedOutput || null, inventoryChanges: changes,
            heldItem: itemObj(held(), bot.registry ?? null),
          });
        }
        return {
          backend: 'mineflayer', action, ok: true, used: true, filled: true, fluidEffect: 'inventory',
          target: posObj(target), block: sourceName, input, filledWith: output.name,
          itemAddedToInventory: output, inventoryChanges: changes,
          blockAfter: bot.blockAt(target)?.name ?? null, state: this.state(),
        };
      }
      case 'use_block': {
        if (bot.currentWindow) {
          try {
            bot.closeWindow(bot.currentWindow);
          } catch {
            /* ignore stale window close error */
          }
          bot.currentWindow = null;
        }
        const target = this._blockVec(args['x'], args['y'], args['z']);
        const block = bot.blockAt(target);
        if (!block) throw new AgentError(CODES.ACTION_FAILED, `Block at ${target.toString()} is not loaded`);
        const beforeStateId = block.stateId ?? null;
        const openable = isOpenableBlock(block);
        const faceMap: Readonly<Record<string, Vec3Like>> = {
          up: new Vec3(0, 1, 0),
          down: new Vec3(0, -1, 0),
          north: new Vec3(0, 0, -1),
          south: new Vec3(0, 0, 1),
          east: new Vec3(1, 0, 0),
          west: new Vec3(-1, 0, 0),
        };
        const rawFace = args['face'];
        const faceVec = typeof rawFace === 'string'
          ? faceMap[rawFace.toLowerCase()]
          : Array.isArray(rawFace) && rawFace.length >= 3
            ? new Vec3(Number(rawFace[0]), Number(rawFace[1]), Number(rawFace[2]))
            : undefined;
        const isDoor = /_door$/i.test(block.name ?? '');
        const hitPoint = isDoor
          ? target.offset(0.5, 0.25, 0.5)
          : faceVec
            ? target.offset(0.5 + faceVec.x * 0.5, 0.5 + faceVec.y * 0.5, 0.5 + faceVec.z * 0.5)
            : target.offset(0.5, 0.5, 0.5);
        const dist = this._checkReach(bot, hitPoint);
        if (isDoor) await bot.lookAt(hitPoint, true).catch((): void => undefined);
        if (!isDoor) {
          try {
            if (faceVec) {
              this._checkFaceLineOfSight(bot, target, faceVec, [target]);
            } else {
              this._checkAnyVisibleFaceLineOfSight(bot, target, [target]);
            }
          } catch (losErr) {
            const heldNow = normalizeItemName(bot.heldItem?.name ?? '');
            if (heldNow === 'glass_bottle' || heldNow === 'bucket') {
              const waterSources = this._nearbyWaterSources(bot, 12, 8);
              const openWater = waterSources.filter((w) => w.visibleNow && w.openAbove);
              const alt = openWater[0] ?? null;
              const details = isRecord(losErr) && isRecord(losErr['details']) ? asRecord(losErr['details']) : {};
              const rawBlockerName = asRecord(details['blocker'])['name'];
              const blockerName = typeof rawBlockerName === 'string' ? rawBlockerName : '石头';
              throw new AgentError(
                CODES.ACTION_FAILED,
                `装水失败：从当前站位看不到这格水的可点面（视线被 ${blockerName} 挡住），隔着墙/石头装不了水`,
                {
                  reason: 'WATER_LINE_OF_SIGHT_BLOCKED',
                  blocker: details['blocker'] ?? null,
                  target: posObj(target),
                  nearbyWaterSources: waterSources.slice(0, 4),
                  nearestOpenWater: alt,
                  suggestion: alt
                    ? `不要继续对这块被挡的水右键！附近有一处视线通畅的水源 (${alt.x},${alt.y},${alt.z})（距 ${alt.distance} 格）：先 mc_goto 到其旁 2~3 格岸边（避开深水），再对水源 face:"up" 右键装水`
                    : '当前所在石缝/遮挡区附近没有可直接看到的水面：先 mc_goto 走出石缝或到河边开阔处（或用三视图 drone_image 看地形剖面找洞口水面），再装水',
                },
              );
            }
            throw losErr;
          }
        }
        const heldBefore = normalizeItemName(bot.heldItem?.name ?? '');
        const isFluidContainer = heldBefore === 'bucket' || heldBefore === 'glass_bottle';
        const isCollectibleFluid = isWaterBlockName(block.name)
          || (heldBefore === 'bucket'
            && (isLavaBlockName(block.name) || normalizeItemName(block.name) === 'powder_snow'));
        const fillingContainer = isFluidContainer && isCollectibleFluid;
        const wantSneak = args['sneak'] === true;
        const adjacentForPillar = faceVec ? target.offset(faceVec.x, faceVec.y, faceVec.z) : null;
        const adjacentBlockBefore = adjacentForPillar ? bot.blockAt(adjacentForPillar) : null;
        const adjacentNameBefore = adjacentBlockBefore?.name ?? null;
        const adjacentStateIdBefore = adjacentBlockBefore?.stateId ?? null;
        const interactiveTarget = !wantSneak && isSneakPlaceTargetBlock(block);
        // A water bucket may fill the clicked block's own waterlogged state
        // instead of placing a water block in the adjacent cell.
        const verifyWaterPour = heldBefore === 'water_bucket' && !interactiveTarget;
        if (args['offhand'] === true && (heldBefore === 'water_bucket'
          || normalizeItemName(bot.inventory?.slots?.[45]?.name) === 'water_bucket')) {
          throw new AgentError(CODES.ACTION_FAILED, 'Block water-bucket use requires the main hand; no click sent', {
            reason: 'WATER_POUR_MAIN_HAND_REQUIRED', target: posObj(target),
          });
        }
        const waterPermissions = asRecord(args['waterPourPermissions']);
        const waterFaceKnown = faceVec !== undefined && [
          new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1),
          new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0),
        ].some((v) => v.equals(faceVec));
        if (heldBefore === 'water_bucket' && (!waterFaceKnown
          || waterPermissions['target'] !== true || waterPermissions['adjacent'] !== true || waterPermissions['allAdjacent'] !== true)) {
          throw new AgentError(CODES.ACTION_FAILED, 'Water bucket block interaction requires an explicit face and placement permission for the clicked cell and all six neighbours; no click sent', {
            reason: 'WATER_POUR_TARGET_PROTECTED', target: posObj(target), permissions: waterPermissions,
          });
        }
        const waterSignal = args['signal'] instanceof AbortSignal ? args['signal'] : null;
        const waterDeadline = typeof args['deadlineMs'] === 'number' && Number.isFinite(args['deadlineMs'])
          ? args['deadlineMs'] : Number.POSITIVE_INFINITY;
        const waterLife = {
          spawned: this.spawnCount, connected: this.connectedAt, dimension: bot.game?.dimension,
          world: this.worldIdentity?.id, worldObject: bot.world, actor: bot.player?.uuid,
          entityId: entity.id,
        };
        const sameWaterLife = (): boolean => this.bot === bot && this._isActive() && bot.entity === entity
          && this.spawnCount === waterLife.spawned && this.connectedAt === waterLife.connected
          && bot.game?.dimension === waterLife.dimension && this.worldIdentity?.id === waterLife.world
          && bot.world === waterLife.worldObject && bot.player?.uuid === waterLife.actor && entity.id === waterLife.entityId
          && bot.isAlive !== false && typeof bot.health === 'number' && bot.health > 0;
        const waterActive = (): boolean => !waterSignal?.aborted && Date.now() < waterDeadline && sameWaterLife();
        const waterBounded = async (operation: () => Promise<unknown>, ms: number): Promise<boolean> => {
          if (!waterActive()) return false;
          const budget = Math.min(ms, waterDeadline - Date.now());
          if (budget <= 0) return false;
          let abort: (() => void) | undefined;
          try {
            const interrupted = new Promise<boolean>((resolve) => {
              abort = (): void => { resolve(false); };
              waterSignal?.addEventListener('abort', abort, { once: true });
              if (waterSignal?.aborted) abort();
            });
            return await Promise.race([finishWithin(operation(), budget), interrupted]) && waterActive();
          } catch {
            return false;
          } finally {
            if (abort) waterSignal?.removeEventListener('abort', abort);
          }
        };
        interface WaterCell {
          readonly name: string | null;
          readonly stateId: number | null;
          readonly waterlogged: boolean | null;
          readonly level: number | null;
        }
        const unavailableWaterCell = (): WaterCell => ({ name: null, stateId: null, waterlogged: null, level: null });
        const readWaterCell = async (position: Vec3Like): Promise<WaterCell> => {
          if (!sameWaterLife()) return unavailableWaterCell();
          let live = bot.blockAt(position);
          if (live?.name && typeof live.stateId === 'number' && live.name.includes(':') && !live.name.startsWith('minecraft:')) {
            const { stateId, name } = live;
            await waterBounded(async () => this._compatBlockStates?.ensure(stateId, name), 700);
            if (!sameWaterLife()) return unavailableWaterCell();
            live = bot.blockAt(position);
          }
          const name = live?.name ? normalizeItemName(live.name) : null;
          const modded = name?.includes(':') === true;
          const stateId = typeof live?.stateId === 'number' && Number.isInteger(live.stateId) ? live.stateId : null;
          const properties = !modded || live?._mcAgentStateProperties !== undefined ? readBlockProperties(live) : null;
          const value = properties?.['waterlogged'];
          const rawLevel = properties?.['level'];
          const parsedLevel = typeof rawLevel === 'number' ? rawLevel : typeof rawLevel === 'string' && /^(?:[0-9]|1[0-5])$/.test(rawLevel) ? Number(rawLevel) : null;
          const level = name === 'water' && parsedLevel !== null && Number.isInteger(parsedLevel) && parsedLevel >= 0 && parsedLevel <= 15 ? parsedLevel : null;
          return { name, stateId, waterlogged: value === true || value === 'true' ? true : value === false || value === 'false' ? false : null, level };
        };
        const readWaterInventory = async (): Promise<{ waterBucket: number | null; emptyBucket: number | null; synchronized: boolean }> => {
          const inventory = bot.inventory;
          if (!sameWaterLife() || !inventory?.slots || bot.currentWindow) return { waterBucket: null, emptyBucket: null, synchronized: false };
          const synchronized = bot._syncWindow ? await waterBounded(async () => bot._syncWindow?.(inventory), 2000) : waterActive();
          if (!sameWaterLife()) return { waterBucket: null, emptyBucket: null, synchronized: false };
          const counts = this._inventoryItemCounts(bot);
          return { waterBucket: counts.get('water_bucket') ?? 0, emptyBucket: counts.get('bucket') ?? 0, synchronized };
        };
        const readWaterPour = async (): Promise<{ target: WaterCell; adjacent: WaterCell; inventory: Awaited<ReturnType<typeof readWaterInventory>> }> => {
          const [targetCell, adjacentCell, inventory] = await Promise.all([
            readWaterCell(target),
            adjacentForPillar ? readWaterCell(adjacentForPillar) : Promise.resolve({ name: null, stateId: null, waterlogged: null, level: null }),
            readWaterInventory(),
          ]);
          return { target: targetCell, adjacent: adjacentCell, inventory };
        };
        const waterBefore = verifyWaterPour ? await readWaterPour() : null;
        if (waterBefore !== null && (!adjacentForPillar || waterBefore.target.name === null || waterBefore.target.stateId === null
          || waterBefore.adjacent.name === null || waterBefore.adjacent.stateId === null
          || waterBefore.target.name !== normalizeItemName(block.name) || waterBefore.target.stateId !== beforeStateId
          || waterBefore.adjacent.name !== normalizeItemName(adjacentNameBefore) || waterBefore.adjacent.stateId !== adjacentStateIdBefore
          || !waterBefore.inventory.synchronized || waterBefore.inventory.waterBucket === null || waterBefore.inventory.waterBucket <= 0
          || normalizeItemName(bot.heldItem?.name ?? '') !== heldBefore)) {
          throw new AgentError(CODES.ACTION_FAILED, 'Cannot verify water bucket destination and inventory before pouring; no click sent', {
            reason: 'WATER_POUR_STATE_UNAVAILABLE', target: posObj(target), before: waterBefore,
          });
        }

        // A filled bucket uses an item raycast, not a fabricated block-place
        // packet. Pick a point on a real local collision surface, then check the
        // actual rotated ray immediately before the only use-item action.
        let waterAimEvidence: UnknownRecord | null = null;
        let waterActionAttempted = false;
        let waterActionError: string | null = null;
        const waterPourFailure = (reason: string, message: string, details: UnknownRecord = {}): AgentError =>
          new AgentError(CODES.ACTION_FAILED, message, { reason, target: posObj(target),
            ...(adjacentForPillar ? { adjacentTarget: posObj(adjacentForPillar) } : {}), ...details });
        const pourWaterOnce = async (): Promise<void> => {
          const raycast = bot.world?.raycast?.bind(bot.world);
          const supportsItemUse = bot.supportFeature?.('useItemWithOwnPacket') === true
            || bot.supportFeature?.('useItemWithBlockPlace') === true;
          if (!supportsItemUse) {
            throw waterPourFailure('WATER_POUR_PROTOCOL_UNCONFIRMED', 'This protocol has no recognized single item-use packet; no click sent');
          }
          const faceNumber = faceVec ? [
            new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1),
            new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0),
          ].findIndex((v) => v.equals(faceVec)) : -1;
          // Compatibility hydration may synthesize full-cube collision boxes
          // for modded blocks. They are not evidence of the actual outline.
          const nativeName = normalizeItemName(block.name);
          if (!raycast || !faceVec || faceNumber < 0 || !block.shapes?.length
            || nativeName.includes(':') || nativeName.startsWith('modded_block_') || !waterBefore || !adjacentForPillar) {
            throw waterPourFailure('WATER_POUR_AIM_UNCONFIRMED', 'Cannot prove water bucket ray hits the requested face; no click sent');
          }
          const eye = (): Vec3Like => entity.position.offset(0, entity.eyeHeight ?? 1.62, 0);
          const exactHit = (direction: Vec3Like): Vec3Like | null => {
            const origin = eye();
            const hit = raycast(origin, direction, MAX_REACH);
            if (!hit?.position?.equals(target) || hit.face !== faceNumber || !hit.intersect) return null;
            const delta = hit.intersect.minus(origin);
            const distance = delta.norm();
            const along = delta.x * direction.x + delta.y * direction.y + delta.z * direction.z;
            if (!Number.isFinite(distance) || distance <= 0.01 || distance > MAX_REACH || Math.abs(along - distance) > 1e-6) return null;
            // BucketItem ignores liquid surfaces on emptying. Collision shape
            // raycast can ignore outlines with no collision; traverse every
            // crossed voxel instead of fixed-spaced samples. A tie checks all
            // touching cells, including edge/corner cases, conservatively.
            const cell = origin.floored();
            const dx = Math.sign(direction.x), dy = Math.sign(direction.y), dz = Math.sign(direction.z);
            const clearCell = (p: Vec3Like): boolean => {
              if (p.equals(target)) return true;
              const part = bot.blockAt(p, false);
              return !!part?.name && (isAirBlockName(part.name) || normalizeItemName(part.name) === 'water');
            };
            if (!clearCell(cell)) return null;
            if ((dx === 0 && Number.isInteger(origin.x)) || (dy === 0 && Number.isInteger(origin.y))
              || (dz === 0 && Number.isInteger(origin.z))) return null;
            const boundary = (position: number, coordinate: number, component: number, step: number): number =>
              step === 0 ? Number.POSITIVE_INFINITY : (coordinate + (step > 0 ? 1 : 0) - position) / component;
            let nextX = boundary(origin.x, cell.x, direction.x, dx);
            let nextY = boundary(origin.y, cell.y, direction.y, dy);
            let nextZ = boundary(origin.z, cell.z, direction.z, dz);
            // Reach is at most 4.5 blocks; 32 boundary crossings exceeds
            // the total achievable at unit direction even with supercover.
            for (let i = 0; i < 32; i++) {
              const next = Math.min(nextX, nextY, nextZ);
              if (next > distance + 1e-8) return hit.intersect;
              const sx = Math.abs(nextX - next) <= 1e-8 ? dx : 0;
              const sy = Math.abs(nextY - next) <= 1e-8 ? dy : 0;
              const sz = Math.abs(nextZ - next) <= 1e-8 ? dz : 0;
              for (const x of sx === 0 ? [0] : [0, sx]) {
                for (const y of sy === 0 ? [0] : [0, sy]) {
                  for (const z of sz === 0 ? [0] : [0, sz]) {
                    if ((x !== 0 || y !== 0 || z !== 0) && !clearCell(cell.offset(x, y, z))) return null;
                  }
                }
              }
              cell.x += sx; cell.y += sy; cell.z += sz;
              if (sx !== 0) nextX += 1 / Math.abs(direction.x);
              if (sy !== 0) nextY += 1 / Math.abs(direction.y);
              if (sz !== 0) nextZ += 1 / Math.abs(direction.z);
            }
            return null;
          };
          const axis = faceVec.x !== 0 ? 0 : faceVec.y !== 0 ? 1 : 2;
          const normal = axis === 0 ? faceVec.x : axis === 1 ? faceVec.y : faceVec.z;
          const faceCoordinate = normal > 0 ? 1 : 0;
          let aim: Vec3Like | null = null;
          for (const shape of block.shapes.slice(0, 16)) {
            const [x0, y0, z0, x1, y1, z1] = shape;
            if (shape.length !== 6 || x0 === undefined || y0 === undefined || z0 === undefined
              || x1 === undefined || y1 === undefined || z1 === undefined
              || !shape.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)
              || x0 >= x1 || y0 >= y1 || z0 >= z1) continue;
            // Try the centre first, plus inset points on the actual surface.
            // Avoid exact edge rays and don't generalize to unknown shapes.
            for (const [u, v] of [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]] as const) {
              const tx = axis === 0 ? faceCoordinate : u;
              const ty = axis === 1 ? faceCoordinate : axis === 0 ? u : v;
              const tz = axis === 2 ? faceCoordinate : v;
              const point = target.offset(x0 + (x1 - x0) * tx, y0 + (y1 - y0) * ty, z0 + (z1 - z0) * tz);
              const delta = point.minus(eye());
              if (delta.norm() <= 0.01 || delta.norm() > MAX_REACH) continue;
              const hit = exactHit(delta.normalize());
              if (hit) { aim = point; break; }
            }
            if (aim) break;
          }
          if (!aim) throw waterPourFailure('WATER_POUR_AIM_UNCONFIRMED', 'No observed ray reaches the requested water-pour surface; reposition without pouring');
          const selectedAim = aim;
          if (!await waterBounded(async () => bot.lookAt(selectedAim, true), 500)
            || !await waterBounded(async () => this._waitTicks(2), 600)) {
            throw waterPourFailure('WATER_POUR_AIM_UNCONFIRMED', 'Water bucket aim did not settle; no click sent');
          }
          if (this.taskRuntime && !await waterBounded(async () => this.taskRuntime?.checkpoint(), 1000)) {
            throw waterPourFailure('WATER_POUR_AIM_UNCONFIRMED', 'Water bucket action interrupted; no click sent');
          }
          const [yaw, pitch] = [entity.yaw, entity.pitch];
          if (typeof yaw !== 'number' || typeof pitch !== 'number' || !Number.isFinite(yaw) || !Number.isFinite(pitch)) {
            throw waterPourFailure('WATER_POUR_AIM_UNCONFIRMED', 'Current view direction unavailable; no click sent');
          }
          const actualDirection = new Vec3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
          const actualHit = exactHit(actualDirection);
          const liveTarget = bot.blockAt(target), liveAdjacent = bot.blockAt(adjacentForPillar);
          const currentCounts = this._inventoryItemCounts(bot);
          if (!actualHit || !waterActive() || bot.currentWindow
            || normalizeItemName(liveTarget?.name) !== waterBefore.target.name || liveTarget?.stateId !== waterBefore.target.stateId
            || normalizeItemName(liveAdjacent?.name) !== waterBefore.adjacent.name || liveAdjacent?.stateId !== waterBefore.adjacent.stateId
            || normalizeItemName(bot.heldItem?.name) !== heldBefore
            || (currentCounts.get('water_bucket') ?? 0) !== waterBefore.inventory.waterBucket
            || (currentCounts.get('bucket') ?? 0) !== waterBefore.inventory.emptyBucket) {
            throw waterPourFailure('WATER_POUR_AIM_UNCONFIRMED', 'Water bucket aim, destination, or inventory changed before use; no click sent');
          }
          waterAimEvidence = { method: 'activateItem', hit: posObj(actualHit), face: faceNumber, distance: r3(eye().distanceTo(actualHit)) };
          waterActionAttempted = true;
          try {
            bot.activateItem(false);
            await waterBounded(async () => this._waitTicks(2), 600);
          } catch (error) {
            waterActionError = errorMessage(error);
          } finally {
            // Release the active item, not a second use. Never send release
            // against a different life, and keep read-only evidence if it fails.
            if (sameWaterLife()) {
              try { bot.deactivateItem(); }
              catch (error) { waterActionError ??= errorMessage(error); }
            }
          }
        };

        if (isFluidContainer && !interactiveTarget && !isCollectibleFluid) {
          const waterSources = this._nearbyWaterSources(bot, 10, 5);
          const nearest = waterSources[0] ?? null;
          throw new AgentError(
            CODES.ACTION_FAILED,
            `容器装水失败：右键目标方块是 ${block.name ?? '未知'}（不是水/液体），对石头等实体方块右键不会装水`,
            {
              reason: 'USE_FLUID_TARGET_NOT_FLUID',
              block: block.name,
              target: posObj(target),
              heldItem: heldBefore,
              nearbyWaterSources: waterSources,
              nearestWater: nearest,
              suggestion: nearest
                ? `当前位置附近其实有水源！最近水源在 (${String(nearest.x)},${String(nearest.y)},${String(nearest.z)})（距离 ${String(nearest.distance)} 格），先 mc_goto 到水源旁 2~3 格岸边，再对水方块本身右键装水，别右键石头`
                : '附近 10 格内没有水源，先用 mc_observe({action:"blocks",blockTypes:["water"],radius:24}) 找水并走近，别对石头右键',
            },
          );
        }
        const waterMeta = asRecord(block)['metadata'];
        if (fillingContainer && isWaterBlockName(block.name) && typeof waterMeta === 'number' && waterMeta > 0) {
          const waterSources = this._nearbyWaterSources(bot, 10, 5);
          throw new AgentError(
            CODES.ACTION_FAILED,
            '这是流动水（非静止水源），玻璃瓶/桶只能装 source 水源',
            {
              reason: 'WATER_FLOWING_NOT_SOURCE',
              block: block.name,
              metadata: waterMeta,
              target: posObj(target),
              nearbyWaterSources: waterSources,
              suggestion: waterSources.length > 0
                ? `改用最近静止水源坐标 (${String(waterSources[0]?.x)},${String(waterSources[0]?.y)},${String(waterSources[0]?.z)}) 装水`
                : '附近 10 格内未找到静止水源，先用水桶倒出水制造水源或扩大搜索范围',
            },
          );
        }
        const shouldPillarInUseBlock = !verifyWaterPour
          && !wantSneak
          && args['allowPillar'] !== false
          && !interactiveTarget
          && !fillingContainer
          && heldBefore !== ''
          && doesBlockCollideOnPlacement(heldBefore)
          && adjacentForPillar !== null
          && (!adjacentBlockBefore || isReplaceableBlock(adjacentBlockBefore))
          && this._canPillarJumpPlace(bot, entity, adjacentForPillar, faceVec);
        const prevSneak = wantSneak ? bot.getControlState('sneak') : false;
        // Minecraft 1.21.1 AxeItem.playerHasShieldUseIntent blocks right-click stripping/scraping
        // whenever a shield is in the offhand (slot 45). Temporarily stash the shield into an empty
        // inventory slot while using an axe on a strippable log/wood block, then restore it.
        const rawBlockName = normalizeItemName(block.name ?? '');
        const bareBlockName = rawBlockName.includes(':') ? rawBlockName.slice(rawBlockName.indexOf(':') + 1) : rawBlockName;
        const isStrippableLog = heldBefore.endsWith('_axe')
          && !bareBlockName.startsWith('stripped_')
          && (/_(log|wood|stem|hyphae)$/.test(bareBlockName) || bareBlockName === 'bamboo_block');
        const offhandItem = bot.inventory?.slots?.[45];
        const offhandIsShield = isStrippableLog && normalizeItemName(offhandItem?.name ?? '') === 'shield';
        let stowedShieldSlot: number | null = null;
        if (offhandIsShield) {
          for (let s = 9; s <= 35; s += 1) {
            if (!bot.inventory?.slots?.[s]) {
              stowedShieldSlot = s;
              break;
            }
          }
          if (stowedShieldSlot !== null) {
            try {
              await bot.clickWindow(45, 0, 0);
              await bot.clickWindow(stowedShieldSlot, 0, 0);
              await this._waitTicks(2).catch((): void => undefined);
            } catch {
              stowedShieldSlot = null;
            }
          } else {
            throw new AgentError(
              CODES.ACTION_FAILED,
              '无法剥皮：副手持有盾牌且背包已满（0 个空槽），无法临时收纳盾牌绕过 Minecraft 1.21.1 剥皮拦截；请先腾出至少 1 个背包空槽后重试',
              { reason: 'OFFHAND_SHIELD_INVENTORY_FULL', block: block.name, target: posObj(target) },
            );
          }
        }
        let pillared = false;
        const verifyFluidEffect = args['verifyFluidEffect'] === true
          && isLiquidBlockName(block.name) && !fillingContainer;
        const invBeforeFill = fillingContainer ? this._inventoryItemCounts(bot) : null;
        const invBeforeFluidEffect = verifyFluidEffect ? this._inventoryItemCounts(bot) : null;
        try {
          if (shouldPillarInUseBlock) {
            pillared = await this._performPillarJumpPlace(bot, block, adjacentForPillar);
          } else {
            if (wantSneak && !prevSneak) {
              bot.setControlState('sneak', true);
              if (verifyWaterPour) {
                if (!await waterBounded(async () => this._waitTicks(1), 500)) {
                  throw waterPourFailure('WATER_POUR_AIM_UNCONFIRMED', 'Sneak state did not settle; no click sent');
                }
              } else await this._waitTicks(1).catch((): void => undefined);
            }
            if (verifyWaterPour) {
              await pourWaterOnce();
            } else {
              await bot.activateBlock(block, faceVec);
            }
            if (wantSneak && !prevSneak) {
              if (verifyWaterPour) await waterBounded(async () => this._waitTicks(1), 500);
              else await this._waitTicks(1).catch((): void => undefined);
            }
          }
        } catch (error: unknown) {
          if (verifyWaterPour && error instanceof AgentError) throw error;
          throw new AgentError(
            CODES.ACTION_FAILED,
            `Could not interact with ${block.name ?? 'block'}: ${errorMessage(error)}`,
            { reason: 'INTERACTION_REJECTED', block: block.name, target: posObj(target) },
          );
        } finally {
          if (wantSneak && !prevSneak) {
            try {
              bot.setControlState('sneak', false);
            } catch {
              /* ignore */
            }
          }
          if (stowedShieldSlot !== null) {
            try {
              await this._waitTicks(2).catch((): void => undefined);
              await bot.clickWindow(stowedShieldSlot, 0, 0);
              await bot.clickWindow(45, 0, 0);
            } catch {
              /* best effort restore */
            }
          }
        }
        const isFilledBucket = heldBefore === 'water_bucket'
          || heldBefore === 'lava_bucket'
          || heldBefore === 'powder_snow_bucket';
        const expectedFluid = heldBefore === 'water_bucket'
          ? 'water'
          : heldBefore === 'lava_bucket'
            ? 'lava'
            : heldBefore === 'powder_snow_bucket'
              ? 'powder_snow'
              : null;
        if (verifyWaterPour) await waterBounded(async () => this._waitTicks(4), 900);
        else if (!pillared) await this._waitTicks(4);
        if (fillingContainer || (isFilledBucket && !verifyWaterPour) || verifyFluidEffect) {
          await this._syncUseInventory(bot);
        }
        const checkFillDelta = (): { added: { name: string; count: number }[]; removed: { name: string; count: number }[] } => invBeforeFill !== null
          ? this._diffInventoryCounts(invBeforeFill, this._inventoryItemCounts(bot))
          : { added: [], removed: [] };
        const hasNewFluidItem = (diff: { added: { name: string; count: number }[] }): boolean =>
          diff.added.some((a) => a.name !== heldBefore && /potion|water|bucket|bowl|bottle/.test(a.name));
        let fillDiff = checkFillDelta();
        if (fillingContainer && !hasNewFluidItem(fillDiff) && normalizeItemName(bot.heldItem?.name ?? '') === heldBefore) {
          await bot.lookAt(target.offset(0.5, 0.88, 0.5), true).catch((): void => undefined);
          await this._waitTicks(2).catch((): void => undefined);
          bot.activateItem();
          await this._waitTicks(5);
          try {
            bot.deactivateItem();
          } catch {
            /* ignore */
          }
          await this._waitTicks(2).catch((): void => undefined);
          fillDiff = checkFillDelta();
        }
        // In Minecraft 1.21.1, emptying a water/lava/powder_snow bucket uses BucketItem.use()
        // (activateItem raycast), NOT block_place (useItemOn) in some modes.
        // Legacy non-water buckets retain the alternate interaction only on
        // the front side of the requested face; water pours never resend.
        const isBucketAtTarget = (): boolean => {
          if (!isFilledBucket || !adjacentForPillar || expectedFluid === null) return false;
          const adjNow = normalizeItemName(bot.blockAt(adjacentForPillar)?.name ?? '');
          return adjNow === expectedFluid;
        };
        const isBucketConsumed = (): boolean => isFilledBucket && normalizeItemName(bot.heldItem?.name ?? '') !== heldBefore;
        let waterAfter = waterBefore !== null ? await readWaterPour() : null;
        const firstWaterAfter = waterAfter;
        const waterEvidence = (): UnknownRecord | null => {
          if (waterBefore === null || waterAfter === null) return null;
          const b = waterBefore;
          const a = waterAfter;
          const waterlogged = b.target.name !== null && b.target.name === a.target.name
            && b.target.stateId !== null && a.target.stateId !== null && b.target.stateId !== a.target.stateId
            && b.target.waterlogged === false && a.target.waterlogged === true;
          // A bucket can replace existing flowing water with a source in
          // the exact destination cell; existing sources or unknown levels
          // are not evidence of a newly poured source.
          const adjacentWater = b.adjacent.name !== null && a.adjacent.name === 'water' && a.adjacent.level === 0
            && (b.adjacent.name !== 'water' || (b.adjacent.level !== null && b.adjacent.level > 0))
            && b.adjacent.stateId !== null && a.adjacent.stateId !== null && b.adjacent.stateId !== a.adjacent.stateId;
          const consumed = b.inventory.waterBucket !== null && a.inventory.waterBucket !== null ? b.inventory.waterBucket - a.inventory.waterBucket : null;
          const emptyAdded = b.inventory.emptyBucket !== null && a.inventory.emptyBucket !== null ? a.inventory.emptyBucket - b.inventory.emptyBucket : null;
          const verified = sameWaterLife() && b.inventory.synchronized && a.inventory.synchronized && consumed !== null && consumed > 0 && emptyAdded !== null && emptyAdded > 0
            && (waterlogged || adjacentWater);
          return { before: b, after: a, ...(firstWaterAfter !== a ? { firstAfter: firstWaterAfter } : {}), aim: waterAimEvidence,
            actionMayHaveChanged: waterActionAttempted, ...(waterActionError !== null ? { actionError: waterActionError } : {}),
            waterlogged, adjacentWater, consumed, emptyAdded, verified };
        };
        // A completed local read is not a server acknowledgement that the
        // first click had no effect. Even two unchanged observations can
        // precede a delayed mutation, so water pouring may only observe again.
        if (waterBefore !== null && waterEvidence()?.['verified'] !== true) {
          await waterBounded(async () => this._waitTicks(2), 300);
          waterAfter = await readWaterPour();
        }
        // Retain the legacy alternate interaction only for other filled
        // buckets. Never send a second water-pour action within this call.
        const canRetryBucket = !verifyWaterPour && !isBucketAtTarget() && !isBucketConsumed();
        if (isFilledBucket && !interactiveTarget && canRetryBucket) {
          const eyePos = new Vec3(entity.position.x, entity.position.y + 1.62, entity.position.z);
          if (faceVec) {
            const dot = (eyePos.x - hitPoint.x) * faceVec.x
              + (eyePos.y - hitPoint.y) * faceVec.y
              + (eyePos.z - hitPoint.z) * faceVec.z;
            if (dot <= 0.05) {
              throw new AgentError(
                CODES.ACTION_FAILED,
                `倒出 ${heldBefore} 失败：当前站位在目标面背面（视线与 face 朝向相反），直接倒水会落到错误方块上`,
                {
                  reason: 'BUCKET_FACE_NOT_VISIBLE',
                  block: block.name,
                  target: posObj(target),
                  ...(adjacentForPillar ? { adjacentTarget: posObj(adjacentForPillar) } : {}),
                  heldItem: heldBefore,
                  suggestion: '先移动到 target 方块对应 face 的正面一侧（如 face:"east" 就站到 x+1 侧），确保视线直击该面后再倒水',
                },
              );
            }
          }
          await bot.lookAt(hitPoint, true).catch((): void => undefined);
          await this._waitTicks(2).catch((): void => undefined);
          bot.activateItem();
          await this._waitTicks(4);
          try {
            bot.deactivateItem();
          } catch {
            /* ignore */
          }
          await this._waitTicks(2).catch((): void => undefined);
          if (!bot.currentWindow && bot._syncWindow && bot.inventory) {
            await finishWithin(bot._syncWindow(bot.inventory), 2000).catch((): void => undefined);
          }
        }
        const pouredWater = waterEvidence();
        if (verifyWaterPour && pouredWater?.['verified'] !== true) {
          throw new AgentError(CODES.ACTION_FAILED, 'Water pour not confirmed: inspect destination and inventory before retrying', {
            reason: 'WATER_POUR_NOT_CONFIRMED', target: posObj(target),
            ...(adjacentForPillar ? { adjacentTarget: posObj(adjacentForPillar) } : {}),
            waterPlacement: pouredWater,
          });
        }
        if (isFilledBucket && !verifyWaterPour && !interactiveTarget && !isBucketAtTarget()) {
          if (isBucketConsumed()) {
            throw new AgentError(
              CODES.ACTION_FAILED,
              `倒出 ${heldBefore} 后桶已变空，但目标相邻格 ${adjacentForPillar ? adjacentForPillar.toString() : ''} 不是 ${expectedFluid ?? '流体'}（流体可能落到了视线上的其他方块）`,
              {
                reason: 'BUCKET_PLACED_WRONG_POS',
                block: block.name,
                target: posObj(target),
                ...(adjacentForPillar ? { adjacentTarget: posObj(adjacentForPillar) } : {}),
                adjacentBlockAfter: adjacentForPillar ? (bot.blockAt(adjacentForPillar)?.name ?? null) : null,
                heldItem: normalizeItemName(bot.heldItem?.name ?? ''),
                suggestion: '先检查并收回周围误放的水源，再站到目标面正对面无遮挡位置倒水',
              },
            );
          }
          throw new AgentError(
            CODES.ACTION_FAILED,
            `倒出 ${heldBefore} 失败：服务端既未消耗桶也未在目标面旁生成 ${expectedFluid ?? '流体'}`,
            {
              reason: 'BUCKET_EMPTY_NOT_CONFIRMED',
              block: block.name,
              target: posObj(target),
              ...(adjacentForPillar ? { adjacentTarget: posObj(adjacentForPillar) } : {}),
              heldItem: heldBefore,
              suggestion: '确认站位能直视目标方块的可点面且相邻格为空气/可替换方块；若对水轮等带水方块附近倒水，先检查面朝方向和视线是否被遮挡',
            },
          );
        }
        const heldAfterInteraction = normalizeItemName(bot.heldItem?.name ?? '');
        const containerFilled = fillingContainer && (
          hasNewFluidItem(fillDiff)
          || heldAfterInteraction !== heldBefore
          || (heldAfterInteraction === heldBefore && fillDiff.removed.some((r) => r.name === heldBefore))
        );
        const filledAddedItem = fillDiff.added.find((a) => a.name !== heldBefore) ?? null;
        if (fillingContainer && !containerFilled) {
          const waterSources = this._nearbyWaterSources(bot, 10, 5);
          throw new AgentError(
            CODES.ACTION_FAILED,
            '对水源右键了但背包里的瓶子/桶没有变成装水状态（可能被旁边方块挡住或站位偏远）',
            {
              reason: 'BUCKET_FILL_NOT_CONFIRMED',
              block: block.name,
              metadata: waterMeta ?? null,
              target: posObj(target),
              distance: r3(dist),
              heldItem: itemObj(bot.heldItem, bot.registry ?? null),
              nearbyWaterSources: waterSources,
              suggestion: '先退到水源侧面或正上方 2~3 格开阔无遮挡位置（不要贴着石头缝），再对同一水源 face:"up" 重试；也可调 mc_observe({action:"drone_image",radius:8}) 看四格图确认水面位置',
            },
          );
        }
        let after = bot.blockAt(target);
        if (openable && after?.stateId === beforeStateId) {
          // A successful activation packet is not evidence of an open/closed
          // transition. Wait briefly for a server block update, never toggle twice.
          for (let attempt = 0; attempt < 3 && after?.stateId === beforeStateId; attempt++) {
            await this._waitTicks(2).catch((): void => undefined);
            after = bot.blockAt(target);
          }
        }
        if (after?.stateId !== undefined && after.name !== undefined) {
          await this._compatBlockStates?.ensure(after.stateId, after.name);
          // The request resolves immutable IDs, not positions. Re-read after
          // it to avoid claiming an old state if a second update arrived.
          after = bot.blockAt(target);
        }
        const afterProperties = readBlockProperties(after);
        const moddedAfter = typeof after?.name === 'string'
          && after.name.includes(':') && !after.name.startsWith('minecraft:');
        const openValue = after?.name === block.name && (!moddedAfter || after?._mcAgentStateProperties !== undefined)
          ? afterProperties?.['open'] : undefined;
        const adjacentTarget = faceVec
          ? target.offset(faceVec.x, faceVec.y, faceVec.z)
          : null;
        const adjacentAfter = adjacentTarget ? bot.blockAt(adjacentTarget) : null;
        const adjacentNameAfter = adjacentAfter?.name ?? null;
        // Preserve unknown separately: an unloaded/missing state is not
        // evidence of either a placement or a no-op.
        const adjacentBlockChanged = adjacentNameBefore !== null && adjacentNameAfter !== null
          ? adjacentNameBefore !== adjacentNameAfter ? true
            : adjacentStateIdBefore !== null && typeof adjacentAfter?.stateId === 'number'
              ? adjacentStateIdBefore !== adjacentAfter.stateId
              : isAirBlockName(adjacentNameBefore) ? false : null
          : null;
        const fluidChanges = invBeforeFluidEffect !== null
          ? this._diffInventoryCounts(invBeforeFluidEffect, this._inventoryItemCounts(bot)) : null;
        const fluidTargetChanged = after !== null
          && (after.name !== block.name || (beforeStateId !== null && after.stateId !== undefined && beforeStateId !== after.stateId));
        const fluidAdjacentChanged = adjacentBlockBefore !== null
          && adjacentAfter !== null
          && (adjacentBlockBefore.name !== adjacentAfter.name || (adjacentBlockBefore.stateId !== undefined && adjacentAfter.stateId !== undefined
            && adjacentBlockBefore.stateId !== adjacentAfter.stateId));
        const fluidInventoryChanged = fluidChanges?.removed.some((r) => r.name === heldBefore) === true;
        const verifiedFluidPlacement = verifyFluidEffect && fluidInventoryChanged
          ? (fluidAdjacentChanged && adjacentAfter.name && !isAirBlockName(adjacentAfter.name) && !isLiquidBlockName(adjacentAfter.name)
            ? adjacentTarget
            : fluidTargetChanged && after?.name && !isAirBlockName(after.name) && !isLiquidBlockName(after.name) ? target : null)
          : null;
        if (verifyFluidEffect && !fluidTargetChanged && !fluidAdjacentChanged && !fluidInventoryChanged) {
          throw new AgentError(CODES.ACTION_FAILED,
            '已对液体方块发送右键，但未观察到物品消耗或目标变化；若要装液，请明确传 target.fluidFill:true', {
              reason: 'USE_FLUID_EFFECT_UNCONFIRMED', target: posObj(target), heldItem: heldBefore,
              inventoryChanges: fluidChanges,
            });
        }
        return {
          backend: 'mineflayer',
          action,
          ok: true,
          used: true,
          ...(pouredWater !== null ? { fluidEffect: 'block', waterPlacement: pouredWater } : {}),
          ...(verifyFluidEffect ? {
            fluidEffect: fluidTargetChanged || fluidAdjacentChanged ? 'block' : 'inventory',
            inventoryChanges: fluidChanges,
            ...(verifiedFluidPlacement !== null ? { placed: true, placedPosition: posObj(verifiedFluidPlacement) } : {}),
          } : {}),
          target: posObj(target),
          block: block.name,
          distance: r3(dist),
          blockAfter: after?.name ?? null,
          ...(adjacentTarget
            ? {
                adjacentTarget: posObj(adjacentTarget),
                adjacentBlockBefore: adjacentNameBefore,
                adjacentBlockAfter: adjacentNameAfter,
                adjacentBlockChanged,
              }
            : {}),
          properties: afterProperties,
          stateId: after?.stateId ?? null,
          ...(after?._mcAgentStateProperties !== undefined ? { propertiesSource: 'compat_wire_state' }
            : moddedAfter ? { propertiesSource: 'unresolved_compat_state' } : {}),
          ...(openable
            ? {
                opened: openValue === true || openValue === 'true'
                  ? true : openValue === false || openValue === 'false' ? false : null,
                previousStateId: beforeStateId,
                stateChanged: beforeStateId !== null && after?.stateId !== undefined
                  ? beforeStateId !== after.stateId : null,
              }
            : {}),
          ...(fillingContainer
            ? {
                filled: containerFilled,
                heldItemAfter: itemObj(bot.heldItem, bot.registry ?? null),
                ...(containerFilled && filledAddedItem !== null
                  ? { filledWith: filledAddedItem.name, itemAddedToInventory: filledAddedItem, inventoryChanges: fillDiff }
                  : {}),
              }
            : {}),
          screen: await this.screen(),
          container: await this.container(),
          state: this.state(),
        };
      }
      case 'dig_block':
      case 'break_block': {
        const target = this._blockVec(args['x'], args['y'], args['z']);
        let block = bot.blockAt(target);
        if (!block) throw new AgentError(CODES.ACTION_FAILED, `Block at ${target.toString()} is not loaded`);
        if (block.name === 'air' || block.name === 'cave_air') {
          throw new AgentError(CODES.ACTION_FAILED, `Block at ${target.toString()} is already air`);
        }
        const dist = this._checkReach(bot, target.offset(0.5, 0.5, 0.5));
        let face: Vec3Like | undefined;
        let resolved = false;
        const harvest = args['harvest'] === true;
        const explicitTool = args['tool'] === undefined ? null : normalizeItemName(args['tool']);
        if (explicitTool === '') throw new AgentError(CODES.INVALID_ARGS, 'tool must be a non-empty item ID');
        const clearedOccluders = new Set<string>();
        let restoreQuickBarSlot: number | null = null;
        try {
          for (let attempt = 0; attempt < 5; attempt += 1) {
            try {
              face = this._digFace(bot, target);
              resolved = true;
              break;
            } catch (error: unknown) {
              // Do not clear a different block or switch tools for explicit harvesting.
              if (explicitTool !== null) throw error;
              const details = isRecord(error) ? asRecord(error['details']) : {};
              const blocker = isRecord(details['blocker']) ? details['blocker'] : null;
              if (!blocker || isStructureBlockName(blocker)) throw error;
              const bx = Number(blocker['x']);
              const by = Number(blocker['y']);
              const bz = Number(blocker['z']);
              if (![bx, by, bz].every(Number.isFinite)) throw error;
              const blockerPos = new Vec3(Math.floor(bx), Math.floor(by), Math.floor(bz));
              const blockerKey = `${blockerPos.x},${blockerPos.y},${blockerPos.z}`;
              if (clearedOccluders.has(blockerKey)) throw error;
              clearedOccluders.add(blockerKey);
              const blockerBlock = bot.blockAt(blockerPos);
              if (!blockerBlock || blockerBlock.name === 'air' || isStructureBlockName(blockerBlock)) throw error;
              this._checkReach(bot, blockerPos.offset(0.5, 0.5, 0.5));
              const blockerTool = await this._ensureAutoDigTool(bot, blockerBlock, false);
              const timeoutMs = clampInt(Math.max(5000, Math.ceil(bot.digTime?.(blockerBlock) ?? 0) + 2500), 500, 45000, 30000);
              try {
                if (!(await finishWithin(bot.dig(blockerBlock, true), timeoutMs))) {
                  bot.stopDigging?.();
                  throw error;
                }
              } finally {
                if (blockerTool && blockerTool.restoreQuickBarSlot !== null && typeof bot.quickBarSlot === 'number') {
                  bot.setQuickBarSlot(blockerTool.restoreQuickBarSlot);
                  await this._waitTicks(1).catch((): void => undefined);
                }
              }
              await this._waitTicks(2).catch((): void => undefined);
            }
          }
          if (!resolved) {
            throw new AgentError(CODES.ACTION_FAILED, 'Could not resolve a visible dig face', { reason: 'LINE_OF_SIGHT_BLOCKED' });
          }
          if (args['expectedBlock'] && normalizeItemName(block.name) !== normalizeItemName(args['expectedBlock'])) {
            throw new AgentError(CODES.ACTION_FAILED, 'Dig target changed since planning', {
              reason: 'TARGET_CHANGED',
              actual: block.name,
            });
          }
          const toolChoice = explicitTool !== null
            ? await this._ensureExplicitDigTool(bot, block, explicitTool, harvest)
            : await this._ensureAutoDigTool(bot, block, harvest);
          restoreQuickBarSlot = toolChoice?.restoreQuickBarSlot ?? null;
          const live = bot.blockAt(target);
          if (!live || live.name !== block.name) {
            throw new AgentError(CODES.ACTION_FAILED, 'Dig target changed while equipping the tool', {
              reason: 'TARGET_CHANGED',
              actual: live?.name ?? null,
            });
          }
          block = live;
          const t0 = Date.now();
          const requestedTimeoutMs = clampInt(args['timeoutMs'], 500, 300000, 30000);
          const heldStack = bot.heldItem;
          const required = asRecord(block)['harvestTools'];
          const localHarvestDenied = explicitTool !== null && harvest && (
            (isRecord(required) && (!heldStack || required[String(heldStack.type)] !== true))
            || (typeof bot.canHarvestBlock === 'function' && !bot.canHarvestBlock(block)));
          let serverHarvestOverride = false;
          let srvDigInfo: UnknownRecord | null;
          if (localHarvestDenied) {
            // Vanilla harvestTools is an ID list from the negotiated client
            // version, not an exhaustive list of server-side modded tools.
            const scopedOrigin = this._bridgeHttpOrigin;
            const connectedAt = this.connectedAt;
            const spawnCount = this.spawnCount;
            const dimension = bot.game?.dimension;
            const worldId = this.worldIdentity?.id;
            const actor = bot.username;
            const entityId = bot.entity?.id;
            const stateId = block.stateId;
            const blockName = block.name;
            const reject = (detail: string, canHarvestDrops: boolean | null = null): never => {
              throw new AgentError(CODES.ACTION_FAILED,
                canHarvestDrops === false ? `Held tool cannot harvest ${blockName}; confirmed by server`
                  : 'Requested tool does not meet the local block harvest requirement; server confirmation unavailable',
                { reason: 'MISSING_HARVEST_TOOL', validationDetail: detail, item: explicitTool, block: blockName, canHarvestDrops });
            };
            if (!scopedOrigin || !actor || !dimension || entityId === undefined) return reject('SESSION_UNCONFIRMED');
            if (!blockName || !Number.isInteger(stateId)) return reject('LOCAL_STATE_UNCONFIRMED');
            // The deployed endpoint confirms block ID and coordinates, not a
            // server state ID. Restrict positive overrides to registry-known
            // single-state blocks until richer state-specific proof exists.
            const stateDef = asRecord(asRecord(asRecord(bot.registry)['blocksByStateId'])[String(stateId)]);
            const normalizedBlock = normalizeItemName(blockName);
            if (normalizeItemName(stateDef['name']) !== normalizedBlock
              || stateDef['minStateId'] !== stateId || stateDef['maxStateId'] !== stateId) return reject('STATE_SPECIFIC_CONFIRMATION_REQUIRED');
            const rawState = this.moddedRegistry?.blocks[normalizedBlock];
            if (rawState !== undefined) {
              // The compatibility injector can synthesize a maxStateId when
              // it is absent. Require the raw, explicit server registry bounds.
              if (rawState.minStateId !== stateId || rawState.maxStateId !== stateId
                || (rawState.stateIds !== undefined && (!Array.isArray(rawState.stateIds)
                  || rawState.stateIds.length !== 1 || rawState.stateIds[0] !== stateId))
                || (rawState.defaultState !== undefined && rawState.defaultState !== stateId)) return reject('STATE_SPECIFIC_CONFIRMATION_REQUIRED');
            } else {
              // A native definition must really belong to this negotiated
              // version. The live mapping may be realigned by the server,
              // so compare the native state count, not its old numeric ID.
              const version = bot.version;
              let nativeSingleState = false;
              if (typeof version === 'string') {
                try {
                  const lookup = minecraftDataImport as unknown as (version: string) => unknown;
                  const data = asRecord(lookup(version));
                  const info = asRecord(data['version']);
                  const native = asRecord(asRecord(data['blocksByName'])[normalizedBlock]);
                  nativeSingleState = info['minecraftVersion'] === version
                    && (bot.protocolVersion === undefined || info['version'] === bot.protocolVersion)
                    && typeof native['minStateId'] === 'number' && Number.isInteger(native['minStateId'])
                    && native['minStateId'] === native['maxStateId']
                    && normalizeItemName(native['name']) === normalizedBlock;
                } catch { /* No trustworthy native version definition. */ }
              }
              if (!nativeSingleState) return reject('STATE_SPECIFIC_CONFIRMATION_REQUIRED');
            }
            const beforeStack = harvestStackSnapshot(bot);
            if (beforeStack?.['name'] !== explicitTool) return reject('LOCAL_STACK_UNCONFIRMED');
            const signal = args['signal'] instanceof AbortSignal ? args['signal'] : undefined;
            const deadline = args['deadlineMs'];
            const deadlineMs = typeof deadline === 'number' && Number.isFinite(deadline) ? deadline : Number.POSITIVE_INFINITY;
            const assertHarvestTime = (): void => {
              if (signal?.aborted === true) {
                throw new AgentError(CODES.CANCELLED, 'Dig cancelled before server-confirmed harvest');
              }
              if (Date.now() >= deadlineMs) {
                throw new AgentError(CODES.TIMEOUT, 'Dig deadline expired before server-confirmed harvest');
              }
            };
            assertHarvestTime();
            const fresh = await this._queryExplicitHarvest(bot, target, blockName, explicitTool, signal, deadlineMs);
            // Cancellation/expiry wins even if the fetch fails or produces a
            // mismatched row. This query never reads/writes the speed cache.
            assertHarvestTime();
            if (this.bot !== bot || !this.connected || !this.inWorld || this.connectedAt !== connectedAt
              || this.spawnCount !== spawnCount || this._bridgeHttpOrigin !== scopedOrigin
              || bot.game?.dimension !== dimension || this.worldIdentity?.id !== worldId
              || bot.username !== actor || bot.entity?.id !== entityId
              || typeof bot.health !== 'number' || bot.health <= 0) return reject('SESSION_CHANGED');
            const current = bot.blockAt(target);
            if (current?.name !== blockName || current.stateId !== stateId) return reject('LOCAL_STATE_CHANGED');
            const afterStack = harvestStackSnapshot(bot);
            if (afterStack === null || !isDeepStrictEqual(beforeStack, afterStack)) return reject('LOCAL_STACK_CHANGED');
            const row = fresh.row;
            if (row?.['canHarvestDrops'] !== true) return reject(fresh.detail, row?.['canHarvestDrops'] === false ? false : null);
            // Recheck reach and visibility after the network round trip; do
            // not clear occluders or relax the existing zone/target guards.
            this._checkReach(bot, target.offset(0.5, 0.5, 0.5));
            face = this._digFace(bot, target);
            srvDigInfo = row;
            serverHarvestOverride = true;
          } else {
            if (!this._serverDigSpeedFresh(target.x, target.y, target.z, bot)) {
              await this._fetchServerDigSpeeds(bot, [{ x: target.x, y: target.y, z: target.z }], true);
            }
            srvDigInfo = this._cachedServerDig(target.x, target.y, target.z, bot);
          }
          if (explicitTool !== null && normalizeItemName(bot.heldItem?.name) !== explicitTool) {
            throw new AgentError(CODES.ACTION_FAILED, 'Requested digging tool changed before breaking target', {
              reason: 'DIG_TOOL_CHANGED', requested: explicitTool, held: normalizeItemName(bot.heldItem?.name) || null,
            });
          }
          // Dig-speed was obtained for the currently equipped stack (cache
          // checks the held item). The server can impose state-specific or
          // modded drop requirements not represented by the local registry.
          if (harvest && srvDigInfo?.['canHarvestDrops'] === false
              && normalizeItemName(srvDigInfo['block']) === normalizeItemName(block.name)) {
            throw new AgentError(
              CODES.ACTION_FAILED,
              `Held tool cannot harvest ${block.name}; confirmed by server`,
              { reason: 'MISSING_HARVEST_TOOL', block: block.name, tool: toolChoice?.tool ?? null },
            );
          }
          const rawSrvMs = srvDigInfo && typeof srvDigInfo['digTimeMs'] === 'number' ? srvDigInfo['digTimeMs'] : NaN;
          const serverDigMs = Number.isFinite(rawSrvMs) && rawSrvMs > 0 ? Math.ceil(rawSrvMs) : null;
          const digTimeSource = serverDigMs !== null ? 'server' : 'local';
          let estimatedDigMs = serverDigMs ?? 0;
          if (estimatedDigMs <= 0 && typeof bot.digTime === 'function') {
            try {
              const rawDigMs = bot.digTime(block);
              if (typeof rawDigMs === 'number' && Number.isFinite(rawDigMs) && rawDigMs > 0) {
                estimatedDigMs = Math.ceil(rawDigMs);
              }
            } catch {
              /* ignore unsupported digTime calculation */
            }
          }
          const strictTimeout = args['strictTimeout'] === true;
          const capMs = strictTimeout ? requestedTimeoutMs : 45000;
          if (!strictTimeout && estimatedDigMs > capMs) {
            throw new AgentError(
              CODES.ACTION_FAILED,
              `Block ${block.name} would take ~${estimatedDigMs}ms to dig with ${toolChoice?.tool ?? 'held item'}; refusing to stand still`,
              { reason: 'DIG_TOO_SLOW', block: block.name, estimatedDigMs, digTimeSource, tool: toolChoice?.tool ?? null },
            );
          }
          const timeoutMs = strictTimeout
            ? requestedTimeoutMs
            : Math.min(capMs, Math.max(requestedTimeoutMs, estimatedDigMs + 5000));
          let completionTimeoutMs = timeoutMs;
          const overrideSignal = serverHarvestOverride && args['signal'] instanceof AbortSignal ? args['signal'] : undefined;
          if (serverHarvestOverride) {
            if (overrideSignal?.aborted === true) throw new AgentError(CODES.CANCELLED, 'Dig cancelled before starting');
            const deadline = args['deadlineMs'];
            const remaining = typeof deadline === 'number' && Number.isFinite(deadline)
              ? Math.floor(deadline - Date.now()) : Number.POSITIVE_INFINITY;
            // Do not start an exceptional harvest unless the current server
            // estimate plus a short positioning/packet margin fits the
            // caller's remaining time and the dig's existing timeout.
            completionTimeoutMs = Math.min(timeoutMs, remaining);
            if (serverDigMs === null || completionTimeoutMs < serverDigMs + 250) {
              throw new AgentError(CODES.TIMEOUT, 'Insufficient time to start server-confirmed harvest', {
                reason: 'DIG_BUDGET_INSUFFICIENT', estimatedDigMs: serverDigMs,
                remainingBudgetMs: Number.isFinite(remaining) ? remaining : null,
                validationDetail: serverDigMs === null ? 'SERVER_DIG_TIME_UNCONFIRMED' : 'REMAINING_DIG_BUDGET',
              });
            }
          }
          const origDigTime = bot.digTime;
          if (serverDigMs !== null && typeof origDigTime === 'function') {
            bot.digTime = (b: MineflayerBlockLike): number => {
              const bp = b.position;
              if (Math.floor(bp.x) === target.x && Math.floor(bp.y) === target.y && Math.floor(bp.z) === target.z) {
                return serverDigMs;
              }
              return origDigTime(b);
            };
          }
          let cancelDig: (() => void) | undefined;
          try {
            const digBlock = block;
            const operation = overrideSignal === undefined ? bot.dig(digBlock, true, face) : new Promise<void>((resolve, reject) => {
              let issued = false;
              cancelDig = (): void => {
                if (issued) {
                  try { bot.stopDigging?.(); } catch { /* Best effort; issued packets cannot be recalled. */ }
                }
                reject(new AgentError(CODES.CANCELLED, issued
                  ? 'Dig cancelled after starting; block state may have changed' : 'Dig cancelled before starting', {
                  reason: issued ? 'DIG_CANCELLED_AFTER_START' : 'DIG_CANCELLED_BEFORE_START',
                  actionMayHaveChanged: issued,
                }));
              };
              overrideSignal.addEventListener('abort', cancelDig, { once: true });
              if (overrideSignal.aborted) cancelDig();
              else {
                issued = true;
                void bot.dig(digBlock, true, face).then(resolve, reject);
              }
            });
            if (!(await finishWithin(operation, completionTimeoutMs))) {
              bot.stopDigging?.();
              throw new AgentError(CODES.TIMEOUT, `dig_block timed out after ${completionTimeoutMs}ms (estimated ${estimatedDigMs}ms)`, {
                reason: 'DIG_TIMEOUT',
                block: block.name,
                estimatedDigMs,
                digTimeSource,
                tool: toolChoice?.tool ?? null,
                ...(serverHarvestOverride ? { actionMayHaveChanged: true } : {}),
              });
            }
          } finally {
            if (overrideSignal !== undefined && cancelDig !== undefined) overrideSignal.removeEventListener('abort', cancelDig);
            if (serverDigMs !== null && typeof origDigTime === 'function') bot.digTime = origDigTime;
          }
          await this._waitTicks(1).catch((): void => undefined);
          const after = bot.blockAt(target);
          const broken = Boolean(after && after.name !== block.name);
          return {
            ok: broken,
            backend: 'mineflayer',
            action,
            broken,
            blockBefore: block.name,
            blockAfter: after?.name ?? null,
            target: posObj(target),
            distance: r3(dist),
            elapsedMs: Date.now() - t0,
            clearedOccluders: clearedOccluders.size,
            tool: toolChoice?.tool ?? null,
            ...(explicitTool !== null ? { toolSource: 'explicit' } : {}),
            ...(serverHarvestOverride ? { harvestValidation: 'server' } : {}),
            digTimeMs: estimatedDigMs,
            digTimeSource,
            ...(srvDigInfo ? { serverDigSpeed: { preferredTool: srvDigInfo['preferredTool'] ?? null, canHarvestDrops: srvDigInfo['canHarvestDrops'] ?? null, hardness: srvDigInfo['hardness'] ?? null } } : {}),
            state: this.state(),
          };
        } finally {
          if (restoreQuickBarSlot !== null && typeof bot.quickBarSlot === 'number') {
            const item = (bot.inventory?.slots ?? [])[36 + restoreQuickBarSlot];
            if (item && isDurabilityItem(item, { registry: bot.registry })) {
              bot.setQuickBarSlot(restoreQuickBarSlot);
            }
          }
        }
      }
      case 'place_block': {
        const target = this._blockVec(args['x'], args['y'], args['z']);
        const faceName = typeof args['face'] === 'string' && args['face'] !== '' ? args['face'] : 'up';
        const faceMap: Readonly<Record<string, Vec3Like>> = {
          up: new Vec3(0, 1, 0),
          down: new Vec3(0, -1, 0),
          north: new Vec3(0, 0, -1),
          south: new Vec3(0, 0, 1),
          east: new Vec3(1, 0, 0),
          west: new Vec3(-1, 0, 0),
        };
        const faceVec = faceMap[faceName];
        if (!faceVec) {
          throw new AgentError(CODES.INVALID_ARGS, `face must be one of ${Object.keys(faceMap).join(', ')}`);
        }
        const referencePos = target.minus(faceVec);
        const reference = bot.blockAt(referencePos);
        const dest = bot.blockAt(target);
        if (!reference || isAirBlockName(reference) || isLiquidBlockName(reference) || isReplaceableBlock(reference)) {
          throw new AgentError(
            CODES.ACTION_FAILED,
            `Support block at ${referencePos.toString()} is missing or non-solid (${reference?.name ?? 'air'})`,
            {
              reason: 'SUPPORT_BLOCK_MISSING',
              support: posObj(referencePos),
              supportBlock: reference?.name ?? null,
            },
          );
        }
        if (dest && !isReplaceableBlock(dest)) {
          throw new AgentError(
            CODES.ACTION_FAILED,
            `Target at ${target.toString()} is occupied by ${dest.name ?? 'block'}`,
            { reason: 'TARGET_OCCUPIED', target: posObj(target), occupant: dest.name },
          );
        }
        if (!bot.heldItem) throw new AgentError(CODES.ACTION_FAILED, 'No block item held in main hand');
        const heldBeforeName = normalizeItemName(bot.heldItem.name ?? '');
        let usePillarJump = false;
        if (doesBlockCollideOnPlacement(heldBeforeName)) {
          const facing = typeof args['facing'] === 'string' ? args['facing'] : undefined;
          const footprint = placementFootprint(target, heldBeforeName, facing);
          if (playerOverlapsFootprint(entity.position, footprint)) {
            if (args['allowPillar'] !== false && this._canPillarJumpPlace(bot, entity, target, faceVec)) {
              usePillarJump = true;
            } else {
              throw new AgentError(
                CODES.ACTION_FAILED,
                `Cannot place ${heldBeforeName || 'block'} at ${target.toString()}: player overlaps placement footprint`,
                {
                  reason: 'PLACEMENT_OVERLAPS_PLAYER',
                  target: posObj(target),
                  footprint,
                  playerPosition: posObj(entity.position),
                },
              );
            }
          }
        }
        const destBeforeName = normalizeItemName(dest?.name ?? 'air');
        const destBeforeStateId = typeof dest?.stateId === 'number' && Number.isInteger(dest.stateId)
          ? dest.stateId
          : null;
        const faceCenter = referencePos.offset(
          0.5 + faceVec.x * 0.5,
          0.5 + faceVec.y * 0.5,
          0.5 + faceVec.z * 0.5,
        );
        this._checkReach(bot, faceCenter);
        this._checkFaceLineOfSight(bot, referencePos, faceVec, [target, referencePos]);
        const rawFacing = typeof args['facing'] === 'string' ? args['facing'].trim().toLowerCase() : '';
        const rawHalf = typeof args['half'] === 'string' ? args['half'].trim().toLowerCase() : '';
        const half: 'top' | 'bottom' | undefined = rawHalf === 'top' || rawHalf === 'bottom' ? rawHalf : undefined;
        const pitchArg = typeof args['pitch'] === 'number' && Number.isFinite(args['pitch'])
          ? args['pitch']
          : undefined;
        const desiredYawDeg = rawFacing ? this._placementYawForFacing(heldBeforeName, rawFacing) : null;
        const hasExplicitOrientation = desiredYawDeg !== null || pitchArg !== undefined;
        if (!usePillarJump && hasExplicitOrientation) {
          const rad = (deg: number): number => (deg * Math.PI) / 180;
          const yawRad = desiredYawDeg !== null ? Math.PI - rad(desiredYawDeg) : (entity.yaw ?? 0);
          const pitchRad = pitchArg !== undefined
            ? rad(-Math.max(-90, Math.min(90, pitchArg)))
            : (entity.pitch ?? 0);
          await bot.look(yawRad, pitchRad, true).catch((): void => undefined);
          await this._waitTicks(1).catch((): void => undefined);
        }
        // Sneak when placing against interactive blocks (chests, hoppers, furnaces, doors, tables, beds, block entities)
        // so the server places the held block instead of opening/toggling the reference block.
        const needsSneak = !usePillarJump && isSneakPlaceTargetBlock(reference);
        const prevSneak = needsSneak ? bot.getControlState('sneak') : false;
        try {
          if (usePillarJump) {
            await this._performPillarJumpPlace(bot, reference, target);
          } else {
            if (needsSneak && !prevSneak) {
              bot.setControlState('sneak', true);
              await this._waitTicks(1).catch((): void => undefined);
            }
            if (typeof bot._placeBlockWithOptions === 'function' && (hasExplicitOrientation || half !== undefined)) {
              await bot._placeBlockWithOptions(reference, faceVec, {
                swingArm: 'right',
                ...(half !== undefined ? { half } : {}),
                ...(hasExplicitOrientation ? { forceLook: 'ignore' as const } : {}),
              });
            } else {
              await bot.placeBlock(reference, faceVec);
            }
          }
        } finally {
          if (needsSneak && !prevSneak) {
            try {
              bot.setControlState('sneak', false);
            } catch {
              /* ignore */
            }
          }
        }
        if (!usePillarJump) await this._waitTicks(2);
        const after = bot.blockAt(target);
        const afterName = normalizeItemName(after?.name ?? 'air');
        const placed = Boolean(
          after
          && !isAirBlockName(after)
          && (afterName !== destBeforeName
            || (destBeforeStateId !== null
              && typeof after.stateId === 'number'
              && Number.isInteger(after.stateId)
              && after.stateId !== destBeforeStateId)),
        );
        return {
          ok: placed,
          backend: 'mineflayer',
          action,
          placed,
          target: posObj(target),
          face: faceName,
          blockBefore: destBeforeName,
          blockAfter: after?.name ?? null,
          properties: readBlockProperties(after),
          heldItemAfter: itemObj(bot.heldItem, bot.registry ?? null),
          state: this.state(),
        };
      }
      case 'attack_entity': {
        const radius = clampInt(args['radius'], 1, 32, 8);
        const ent = this._findEntity(bot, {
          entityId: args['entityId'],
          type: args['type'],
          name: args['name'],
          radius,
        });
        const dist = entity.position.distanceTo(ent.position);
        const maxAttackRange = typeof args['radius'] === 'number' && args['radius'] > 0
          ? Math.min(6, args['radius'])
          : 4.5;
        if (dist > maxAttackRange) {
          throw new AgentError(
            CODES.ACTION_FAILED,
            `Entity ${ent.name ?? ent.type ?? 'target'} is ${r3(dist)} blocks away; move closer before attacking`,
            { distance: r3(dist) },
          );
        }
        await bot.lookAt(ent.position.offset(0, (ent.height ?? 1.6) * 0.6, 0), true).catch((): void => undefined);
        bot.attack(ent);
        await this._waitTicks(3);
        return {
          backend: 'mineflayer',
          action,
          attacked: true,
          entity: {
            id: ent.id,
            type: ent.type ?? ent.kind ?? null,
            name: ent.name ?? null,
            username: ent.username ?? null,
            position: posObj(ent.position),
            health: ent.health ?? null,
          },
          entityStillPresent: Boolean(bot.entities?.[String(ent.id)]),
          state: this.state(),
        };
      }
      case 'mount': {
        const radius = clampInt(args['radius'], 1, 16, 6);
        let ent: MineflayerEntityLike | undefined;
        if (args['entityId'] !== undefined || args['type'] || args['name']) {
          ent = this._findEntity(bot, {
            entityId: args['entityId'],
            type: args['type'],
            name: args['name'],
            radius,
          });
        } else {
          const origin = entity.position;
          const candidates = Object.values(bot.entities ?? {})
            .filter((e): e is MineflayerEntityLike => Boolean(e && e !== entity))
            .filter((e): boolean => {
              const n = normalizeItemName(e.name ?? e.displayName ?? '');
              return /(?:^|_)(?:boat|raft|minecart)$/.test(n)
                || ['horse', 'donkey', 'mule', 'camel', 'strider', 'pig'].includes(n);
            })
            .map((e) => ({ e, d: e.position.distanceTo(origin) }))
            .filter(({ d }): boolean => d <= radius)
            .sort((a, b): number => a.d - b.d);
          ent = candidates[0]?.e;
          if (!ent) {
            throw new AgentError(
              CODES.ACTION_FAILED,
              `No rideable vehicle entity found within ${radius} blocks`,
              { reason: 'VEHICLE_NOT_FOUND', radius },
            );
          }
        }
        const dist = entity.position.distanceTo(ent.position);
        if (dist > 5.5) {
          throw new AgentError(
            CODES.ACTION_FAILED,
            `Vehicle ${ent.name ?? ent.type ?? 'vehicle'} is ${r3(dist)} blocks away; move closer before mounting`,
            { reason: 'OUT_OF_REACH', distance: r3(dist) },
          );
        }
        await bot.lookAt(ent.position.offset(0, (ent.height ?? 0.6) * 0.5, 0), true).catch((): void => undefined);
        await bot.mount(ent);
        await this._waitTicks(2);
        const mounted = Boolean(bot.vehicle);
        const st = this.state();
        return {
          ok: mounted,
          backend: 'mineflayer',
          action,
          mounted,
          entity: {
            id: ent.id,
            type: ent.type ?? ent.kind ?? null,
            name: ent.name ?? null,
            position: posObj(ent.position),
          },
          vehicle: st['vehicle'],
          state: st,
        };
      }
      case 'dismount': {
        if (!bot.vehicle) {
          return {
            ok: true,
            backend: 'mineflayer',
            action,
            dismounted: false,
            alreadyDismounted: true,
            state: this.state(),
          };
        }
        const previous = this.state()['vehicle'];
        await bot.dismount();
        await this._waitTicks(2);
        const dismounted = !bot.vehicle;
        return {
          ok: dismounted,
          backend: 'mineflayer',
          action,
          dismounted,
          previousVehicle: previous,
          state: this.state(),
        };
      }
      case 'switch_hotbar': {
        const slot = clampInt(args['slot'], 0, 8, 0);
        bot.setQuickBarSlot(slot);
        await this._waitTicks(1);
        return {
          backend: 'mineflayer',
          action,
          slot,
          heldItem: itemObj(bot.heldItem, bot.registry ?? null),
          state: this.state(),
        };
      }
      case 'respawn': {
        bot.respawn();
        await this._waitTicks(3).catch((): void => undefined);
        return { backend: 'mineflayer', action, respawned: true, state: this.state() };
      }
      case 'drop_item': {
        const item = bot.heldItem;
        if (!item) throw new AgentError(CODES.ACTION_FAILED, 'No item held to drop');
        const countArg = args['count'];
        const hasCount = countArg !== undefined && countArg !== null && countArg !== '';
        const all = args['all'] === true && !hasCount;
        const itemName = normalizeItemName(item.name ?? bot.registry?.items?.[item.type]?.name ?? '');
        const beforeInv = this._inventorySnapshot();
        const beforeCount = beforeInv.counts[itemName] ?? item.count;
        let droppedCount: number;
        if (all) {
          droppedCount = item.count || beforeCount;
          await bot.tossStack(item);
        } else {
          const requested = hasCount ? clampInt(countArg, 1, 2304, 1) : 1;
          const available = Math.max(beforeCount, item.count);
          droppedCount = Math.min(requested, available);
          if (droppedCount <= 0) {
            throw new AgentError(CODES.ACTION_FAILED, `No ${itemName || 'held item'} left to drop`);
          }
          await bot.toss(item.type, item.metadata ?? null, droppedCount);
        }
        await this._waitTicks(2);
        const afterInv = this._inventorySnapshot();
        const afterCount = afterInv.counts[itemName] ?? Math.max(0, beforeCount - droppedCount);
        const observedDropped = Math.max(0, beforeCount - afterCount);
        if (observedDropped > 0) droppedCount = observedDropped;
        return {
          backend: 'mineflayer',
          action,
          dropped: true,
          all,
          count: droppedCount,
          droppedCount,
          itemBefore: itemObj(item, bot.registry ?? null),
          heldItemAfter: itemObj(bot.heldItem, bot.registry ?? null),
          state: this.state(),
        };
      }
      case 'equip': {
        return await this.equip({
          item: args['item'],
          slot: args['slot'],
          destination: args['destination'] ?? 'hand',
        });
      }
      default:
        throw new AgentError(
          CODES.INVALID_ARGS,
          `Unknown interact action "${typeof rawAction === 'string' ? rawAction : ''}". Supported: use_item, use_block, fill_fluid, dig_block, place_block, attack_entity, switch_hotbar, respawn, drop_item, equip, fish`,
          { backend: 'mineflayer', action },
        );
    }
  }

  private _findEntity(
    bot: MineflayerBotLike,
    query: { entityId?: unknown; type?: unknown; name?: unknown; radius: number },
  ): MineflayerEntityLike {
    const self = bot.entity;
    if (!self) throw new AgentError(CODES.NOT_IN_WORLD, 'Bot entity unavailable');
    if (query.entityId !== undefined && query.entityId !== null) {
      const idNum = Number(query.entityId);
      const ent = bot.entities?.[String(idNum)];
      if (!ent) {
        throw new AgentError(CODES.ACTION_FAILED, `Entity id ${idNum} not found in loaded entities`);
      }
      return ent;
    }
    const wantedType = query.type ?? query.name;
    if (typeof wantedType !== 'string' || wantedType === '') {
      throw new AgentError(CODES.INVALID_ARGS, 'Provide entityId or type/name');
    }
    const normalized = wantedType.toLowerCase().replace(/^minecraft:/, '');
    const candidates = Object.values(bot.entities ?? {})
      .filter((e): e is MineflayerEntityLike => Boolean(e && e !== self))
      .filter((e): boolean => {
        const n = (e.name ?? e.displayName ?? '').toLowerCase().replace(/^minecraft:/, '');
        const t = (e.type ?? e.kind ?? '').toLowerCase();
        return n === normalized || n.includes(normalized) || t === normalized || (e.username ?? '').toLowerCase() === normalized;
      })
      .map((e) => ({ e, d: e.position.distanceTo(self.position) }))
      .filter((x): boolean => x.d <= query.radius)
      .sort((a, b): number => a.d - b.d);
    const first = candidates[0];
    if (!first) {
      throw new AgentError(CODES.ACTION_FAILED, `No entity matching "${wantedType}" within ${query.radius} blocks`);
    }
    return first.e;
  }

  async click(args: UnknownRecord = {}): Promise<UnknownRecord> {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    const bot = this._requireBot();
    const slot = args['slot'];
    if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0) {
      throw new AgentError(CODES.INVALID_ARGS, 'slot (inventory slot index) is required for mineflayer mc_click');
    }
    const { mode, button: buttonNum, type: modeNum } = slotClick({
      mode: args['mode'],
      button: args['button'],
    });
    try {
      await bot.clickWindow(slot, buttonNum, modeNum);
    } catch (e: unknown) {
      throw new AgentError(CODES.ACTION_FAILED, `clickWindow failed: ${errorMessage(e)}`, {
        slot,
        button: buttonNum,
        mode: modeNum,
      });
    }
    await this._waitTicks(2).catch((): void => undefined);
    return {
      backend: 'mineflayer',
      clicked: true,
      slot,
      button: buttonNum,
      mode,
      screen: await this.screen(),
      inventory: this._inventorySnapshot(),
    };
  }

  async setText(): Promise<never> {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    throw new AgentError(
      CODES.UNSUPPORTED_BY_MODE,
      'Mineflayer protocol bots have no GUI text fields. Use mc_chat to send chat or /commands.',
      { mode: this.mode, backend: 'mineflayer', capability: 'setText', supported: false },
    );
  }

  async pressKey(): Promise<never> {
    if (this.taskRuntime) await this.taskRuntime.checkpoint();
    throw new AgentError(
      CODES.UNSUPPORTED_BY_MODE,
      'Mineflayer protocol bots have no keyboard/GUI. Use mc_move for movement controls and mc_chat for commands.',
      { mode: this.mode, backend: 'mineflayer', capability: 'pressKey', supported: false },
    );
  }

  async wait(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const duration = waitDuration({ ms: args['ms'], ticks: args['ticks'] });
    await this._waitTicks(duration.waitedTicks);
    return { backend: 'mineflayer', ...duration, state: this.state() };
  }

  logs(args: UnknownRecord = {}): Promise<UnknownRecord> {
    const n = clampInt(args['lines'], 1, 300, 50);
    return Promise.resolve({
      backend: 'mineflayer',
      chatLog: this.chatLog.slice(-n),
      total: this.chatLog.length,
    });
  }

  get navigationRegistry(): MineflayerRegistryLike | undefined {
    return this.bot?.registry;
  }

  async digWithStance(args: UnknownRecord): Promise<UnknownRecord> {
    const { bot } = this._requireInWorld();
    const signal = isRecord(args['signal']) ? (args['signal'] as { aborted?: boolean }) : undefined;
    const previous = bot.getControlState('sneak');
    try {
      if (!previous) {
        bot.setControlState('sneak', true);
        await this._waitTicks(1);
      }
      if (signal?.aborted || this.bot !== bot) {
        throw new AgentError(CODES.CANCELLED, 'Harvest interrupted');
      }
      return await this.interact(args);
    } finally {
      if (!previous) bot.setControlState('sneak', false);
    }
  }

  releaseNavigationControls(): Promise<void> {
    this.bot?.clearControlStates?.();
    this.bot?.stopDigging?.();
    return Promise.resolve();
  }

  async disconnect(): Promise<UnknownRecord> {
    this._compatBlockStates?.dispose();
    this._compatBlockStates = null;
    const bot = this.bot;
    if (!bot) {
      this.connected = false;
      this.inWorld = false;
      return { disconnected: true, wasConnected: false };
    }
    const wasConnected = this.connected;
    this.connected = false;
    this.inWorld = false;
    if (!this._ended && !bot._client.ended) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 4000);
        try {
          bot.once('end', finish);
          bot.quit('minecraft-agent-mux disconnect');
        } catch {
          finish();
        }
      });
    }
    try {
      bot._client.socket?.destroy?.();
    } catch {
      /* ignore */
    }
    this.bot = null;
    this.recipeBypass = null;
    this.protocolDiagnostics?.dispose();
    this.protocolDiagnostics = null;
    this.keepAliveWatchdog?.dispose();
    this.keepAliveWatchdog = null;
    this.moddedRegistry = null;
    clearDynamicModdedMetadata();
    clearDynamicLocalization();
    return { backend: this.name, disconnected: true, wasConnected, username: this.username };
  }
}
