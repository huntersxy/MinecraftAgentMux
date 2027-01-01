/**
 * Textured 3D RTS-style world renderer (zero third-party dependencies).
 *
 * Unified volume renderer for live, recorded and persisted voxel scenes:
 *  - Operates on ANY previously visited region (via `VoxelChunkStore`, merged
 *    with live chunks when loaded) with no server view-distance limitation;
 *  - Supports isometric & perspective cameras, arbitrary yaw/pitch/zoom/fov,
 *    and 14 named presets (including `orbit_quad` 4-angle inspection);
 *  - Supports rich culling & filtering (`cutawayY`, `sliceAxis`/`sliceMin`/
 *    `sliceMax`, `hideLeaves`, `hideTrees`, `hideWater`, `hideFoliage`,
 *    `hideRoof`, `structuresOnly`, `hideBlocks`, `onlyBlocks`,
 *    `highlightBlocks`, `xrayBlocks`, `surfaceOnly`);
 *  - Maps real Minecraft + Mod PNG textures streamed from `compat-mod`
 *    (`CompatAssetCache`), with alpha cutout & biome tinting;
 *  - Renders irregular blocks (from real Minecraft/Mod JSON `elements` +
 *    blockstate rotations) AND detailed multi-part Create machinery (water
 *    wheels, large water wheels, cogwheels, large cogwheels, shafts, sloped
 *    and horizontal belts, millstones, mechanical presses, mixers, basins,
 *    depots, gearboxes, encased fans, chutes, funnels, fluid pipes) plus
 *    3D entities, 3D zone overlays, world coordinate grids, sun shadows,
 *    ambient occlusion, and a rotating RTS compass.
 */
import type { Bounds3D } from '../../modules/perception/index.ts';
import type { StoredPaletteEntry, StoredVoxelEntity } from '../adapters/voxel-chunk-store.ts';
import type {
  CompatAssetCache,
  DecodedTexture,
  ModelElementSpec,
  ResolvedBlockModel,
} from './asset-cache.ts';
import { encodePngRgba } from './png-codec.ts';

export type RtsPreset =
  | 'rts_se'
  | 'rts_sw'
  | 'rts_ne'
  | 'rts_nw'
  | 'top_down'
  | 'front_n'
  | 'front_s'
  | 'front_e'
  | 'front_w'
  | 'low_hero'
  | 'cinematic'
  | 'factory_inspect'
  | 'underground'
  | 'orbit_quad'
  | 'diagnostic_quad';

export interface RtsPanelOptions {
  readonly yaw?: number;
  readonly pitch?: number;
  readonly zoom?: number;
  readonly projection?: RtsProjection;
  readonly fov?: number;
  readonly cutawayY?: number | null;
  readonly label?: string;
}
export type RtsProjection = 'isometric' | 'perspective';
export type RtsLighting = 'day' | 'noon' | 'golden_hour' | 'night' | 'flat' | 'studio';
export type RtsBackground = 'sky' | 'dark' | 'blueprint' | 'studio';

export interface RtsZoneOverlay {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
  readonly bounds: Bounds3D;
}

export interface RtsSelfMarker {
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yawDeg?: number;
}

export interface RtsSceneData {
  readonly dimension: string;
  readonly bounds: Bounds3D;
  readonly center: { readonly x: number; readonly y: number; readonly z: number };
  readonly palette: readonly StoredPaletteEntry[];
  readonly voxels: readonly (readonly [number, number, number, number])[];
  readonly entities: readonly StoredVoxelEntity[];
  readonly self?: RtsSelfMarker | null;
  readonly zones?: readonly RtsZoneOverlay[];
  readonly dataSource: 'live' | 'hybrid' | 'cached' | 'empty';
  readonly liveChunks: number;
  readonly cachedChunks: number;
  readonly missingChunks: number;
  readonly timeOfDay?: number | null;
}

export interface RenderRtsOptions {
  readonly preset?: RtsPreset;
  /** One to four independent views of the same scene. */
  readonly panels?: readonly RtsPanelOptions[];
  /** Exact orthographic pixel scale (legacy drone camera and custom views). */
  readonly pixelsPerBlock?: number;
  readonly hudDetail?: string;
  readonly yaw?: number;
  readonly pitch?: number;
  readonly zoom?: number;
  readonly projection?: RtsProjection;
  readonly fov?: number;
  readonly width?: number;
  readonly height?: number;
  readonly center?: { readonly x: number; readonly y: number; readonly z: number };
  // Culling & slicing
  readonly cutawayY?: number | null;
  readonly sliceAxis?: 'x' | 'y' | 'z';
  readonly sliceMin?: number;
  readonly sliceMax?: number;
  readonly hideLeaves?: boolean;
  readonly hideTrees?: boolean;
  readonly hideWater?: boolean;
  readonly waterOpacity?: number;
  readonly hideFoliage?: boolean;
  readonly hideRoof?: boolean;
  readonly structuresOnly?: boolean;
  readonly surfaceOnly?: boolean;
  readonly hideBlocks?: readonly string[];
  readonly onlyBlocks?: readonly string[];
  readonly highlightBlocks?: readonly string[];
  readonly xrayBlocks?: readonly string[];
  // Visual quality & overlays
  readonly useTextures?: boolean;
  readonly assetCache?: CompatAssetCache | null;
  readonly lighting?: RtsLighting;
  readonly ambientOcclusion?: boolean;
  readonly shadows?: boolean;
  readonly blockEdges?: boolean;
  readonly background?: RtsBackground;
  readonly showGrid?: boolean;
  readonly gridStep?: number;
  readonly showCoords?: boolean;
  readonly showZones?: boolean;
  readonly showEntities?: boolean;
  readonly entityLabels?: boolean;
  readonly showCompass?: boolean;
  readonly showScaleBar?: boolean;
  readonly showHud?: boolean;
  readonly title?: string;
}

export interface EffectiveRtsPanelView {
  readonly yaw: number;
  readonly pitch: number;
  readonly zoom: number;
  readonly projection: RtsProjection;
  readonly fov: number;
  readonly cutawayY: number | null;
  readonly pixelsPerBlock?: number;
  readonly label: string;
  readonly region: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
}

export interface RenderRtsResult {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly preset: RtsPreset;
  readonly projection: RtsProjection;
  readonly yaw: number;
  readonly pitch: number;
  readonly zoom: number;
  /** Actual effective values for each panel, in row-major order. */
  readonly panelViews: readonly EffectiveRtsPanelView[];
  readonly renderedVoxels: number;
  readonly culledVoxels: number;
  readonly renderedEntities: number;
  readonly texturedBlocks: number;
  readonly durationMs: number;
}

interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

interface CameraBasis {
  readonly right: Vec3;
  readonly up: Vec3;
  readonly forward: Vec3; // points from focus toward camera
  readonly camPos: Vec3;
  readonly projection: RtsProjection;
  readonly zoom: number;
  readonly focalLen: number;
  readonly ox: number;
  readonly oy: number;
}

interface ScreenVert {
  readonly x: number;
  readonly y: number;
  readonly z: number; // higher = closer to camera
  readonly u: number;
  readonly v: number;
}

interface FrameBuffer {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly depth: Float32Array;
}

interface BoxFaceSpec {
  readonly tex: DecodedTexture | null;
  readonly uv: readonly [number, number, number, number]; // normalized [0..1]
  readonly rot: number; // 0, 90, 180, 270
  readonly color: Rgb;
  readonly tint: Rgb | null;
  readonly alpha: number;
  readonly emissive?: boolean;
  readonly noCutout?: boolean;
}

type FaceDir = 'up' | 'down' | 'north' | 'south' | 'east' | 'west';

interface RenderBox {
  readonly x0: number;
  readonly y0: number;
  readonly z0: number;
  readonly x1: number;
  readonly y1: number;
  readonly z1: number;
  readonly rot?: { readonly ox: number; readonly oy: number; readonly oz: number; readonly axis: 'x' | 'y' | 'z'; readonly deg: number };
  readonly partRotX?: number;
  readonly partRotY?: number;
  readonly faces: Partial<Record<FaceDir, BoxFaceSpec>>;
  readonly isFullCube?: boolean;
  readonly translucent?: boolean;
}

const FONT_5X7: Readonly<Record<string, readonly string[]>> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '10000', '11110', '00001', '00001', '11110'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ',': ['00000', '00000', '00000', '00000', '00110', '00100', '01000'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '|': ['00100', '00100', '00100', '00100', '00100', '00100', '00100'],
  '=': ['00000', '00000', '11111', '00000', '11111', '00000', '00000'],
  '_': ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

function clampByte(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : Math.round(n);
}

function clampNum(v: number | undefined, min: number, max: number, fallback: number): number {
  if (v === undefined || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, v));
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function normalizeVec3(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z);
  if (len < 1e-9) return { x: 0, y: 1, z: 0 };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function scaleRgb(c: Rgb, f: number): Rgb {
  return { r: clampByte(c.r * f), g: clampByte(c.g * f), b: clampByte(c.b * f) };
}

function desaturateDim(c: Rgb): Rgb {
  const lum = 0.3 * c.r + 0.59 * c.g + 0.11 * c.b;
  return {
    r: clampByte((c.r * 0.25 + lum * 0.75) * 0.42),
    g: clampByte((c.g * 0.25 + lum * 0.75) * 0.42),
    b: clampByte((c.b * 0.25 + lum * 0.75) * 0.46),
  };
}

function hashColor(name: string): Rgb {
  let h = 2166136261;
  for (let i = 0; i < name.length; i += 1) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return {
    r: 96 + ((h >>> 0) % 96),
    g: 96 + ((h >>> 8) % 96),
    b: 96 + ((h >>> 16) % 96),
  };
}

/* -------------------------------------------------------------------------- */
/* Block Classification & Wildcard Matching                                   */
/* -------------------------------------------------------------------------- */

function compileBlockMatchers(patterns: readonly string[] | undefined): readonly RegExp[] {
  if (!patterns || patterns.length === 0) return [];
  const out: RegExp[] = [];
  for (const raw of patterns) {
    const p = raw.trim().toLowerCase();
    if (!p) continue;
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    out.push(new RegExp(`^(minecraft:)?${escaped}$`, 'i'));
  }
  return out;
}

function matchesAny(name: string, matchers: readonly RegExp[]): boolean {
  if (matchers.length === 0) return false;
  const full = name.includes(':') ? name : `minecraft:${name}`;
  const short = name.replace(/^minecraft:/, '');
  for (const re of matchers) {
    if (re.test(full) || re.test(short)) return true;
  }
  return false;
}

function isLeavesBlock(name: string): boolean {
  return name.includes('leaves') || name.includes('_branch');
}

function isLogBlock(name: string): boolean {
  return name.includes('_log') || name.includes('_wood') || name.includes('stem') || name.includes('_branch');
}

function isWaterBlock(name: string): boolean {
  return name === 'water' || name.endsWith(':water') || name.includes('flowing_water') || name === 'seagrass' || name === 'tall_seagrass' || name === 'kelp';
}

function isFoliageBlock(name: string): boolean {
  return /short_grass|tall_grass|fern|flower|dandelion|poppy|tulip|orchid|daisy|cornflower|lily|rose|sprouts|bush|mushroom|vine|azalea|sapling|dead_bush|clover/i.test(name);
}

function isNaturalTerrainBlock(name: string): boolean {
  const n = name.replace(/^minecraft:/, '').toLowerCase();
  if (n.startsWith('create:')) return false;
  if (n.includes('planks') || n.includes('brick') || n.includes('stairs') || n.includes('slab')
    || n.includes('fence') || n.includes('wall') || n.includes('door') || n.includes('trapdoor')
    || n.includes('chest') || n.includes('barrel') || n.includes('crafting') || n.includes('furnace')
    || n.includes('smoker') || n.includes('campfire') || n.includes('torch') || n.includes('lantern')
    || n.includes('bed') || n.includes('glass') || n.includes('farmland') || n.includes('wheat')
    || n.includes('potato') || n.includes('carrot') || n.includes('beetroot') || n.includes('hopper')
    || n.includes('rail') || n.includes('carpet') || n.includes('sign') || n.includes('banner')
    || n.includes('anvil') || n.includes('cauldron') || n.includes('table') || n.includes('bell')
    || n.includes('cobblestone') || n.includes('stripped_') || n.includes('polished_')
    || n.includes('smooth_') || n.includes('cut_') || n.includes('concrete') || n.includes('terracotta')) {
    return false;
  }
  return /grass_block|dirt|podzol|mycelium|mud|stone$|deepslate$|andesite$|diorite$|granite$|tuff$|shale$|sand$|red_sand$|sandstone$|gravel|clay|bedrock|netherrack|snow|ice|leaves|ore$|short_grass|tall_grass|fern|flower|sprouts|bush|mushroom|seagrass|kelp|water$/i.test(n);
}

function isRoofCandidate(name: string): boolean {
  const n = name.toLowerCase();
  return n.includes('stairs') || n.includes('slab') || n.includes('planks') || n.includes('leaves')
    || n.includes('thatch') || n.includes('shingle') || n.includes('roof') || n.includes('wool');
}

function isSeeThroughBlock(name: string): boolean {
  const n = name.toLowerCase();
  if (n.startsWith('create:')) return !n.includes('casing') && !n.includes('bricks') && !n.includes('block');
  return isWaterBlock(n) || isLeavesBlock(n) || isFoliageBlock(n)
    || /glass|fence|pane|door|trapdoor|torch|lantern|wheat|potato|carrot|crop|carpet|slab|stairs|bed|chest|sign|banner|ladder|rail|button|plate|lever|campfire|cauldron|anvil|hopper|chain|bars|wall$|sugar_cane|bamboo|cactus/i.test(n);
}

function isEmissiveBlock(name: string): boolean {
  return /torch|lantern|glowstone|sea_lantern|shroomlight|campfire|lava|jack_o_lantern|redstone_lamp|beacon|candle|blaze/i.test(name);
}

function biomeTintForBlock(name: string, tintIndex: number | undefined): Rgb | null {
  const n = name.toLowerCase();
  if (isWaterBlock(n)) return { r: 64, g: 136, b: 228 };
  if (tintIndex !== undefined && tintIndex >= 0) {
    if (n.includes('spruce') || n.includes('pine')) return { r: 97, g: 153, b: 97 };
    if (n.includes('birch')) return { r: 128, g: 167, b: 85 };
    if (n.includes('leaves')) return { r: 98, g: 172, b: 78 };
    if (n.includes('grass') || n.includes('fern') || n.includes('vine') || n.includes('sugar_cane')) {
      return { r: 132, g: 196, b: 92 };
    }
  }
  if (n.includes('grass_block') && tintIndex === undefined) return null;
  return null;
}

function fallbackBlockColors(rawName: string): { readonly top: Rgb; readonly side: Rgb; readonly alpha: number } {
  const n = rawName.toLowerCase().replace(/^minecraft:/, '');
  if (n.includes('grass_block')) return { top: { r: 96, g: 162, b: 68 }, side: { r: 128, g: 92, b: 60 }, alpha: 255 };
  if (n === 'podzol') return { top: { r: 120, g: 82, b: 48 }, side: { r: 126, g: 90, b: 58 }, alpha: 255 };
  if (n.includes('dirt_path')) return { top: { r: 176, g: 146, b: 92 }, side: { r: 132, g: 96, b: 64 }, alpha: 255 };
  if (n.includes('dirt')) return { top: { r: 136, g: 96, b: 66 }, side: { r: 118, g: 82, b: 56 }, alpha: 255 };
  if (n === 'farmland') return { top: { r: 88, g: 54, b: 32 }, side: { r: 108, g: 72, b: 46 }, alpha: 255 };
  if (isWaterBlock(n)) return { top: { r: 44, g: 116, b: 208 }, side: { r: 34, g: 92, b: 172 }, alpha: 155 };
  if (n.includes('lava')) return { top: { r: 244, g: 114, b: 28 }, side: { r: 218, g: 84, b: 18 }, alpha: 240 };
  if (n.includes('stone_brick')) return { top: { r: 138, g: 142, b: 148 }, side: { r: 124, g: 128, b: 134 }, alpha: 255 };
  if (n === 'cobblestone') return { top: { r: 132, g: 134, b: 138 }, side: { r: 116, g: 118, b: 122 }, alpha: 255 };
  if (n === 'mossy_cobblestone') return { top: { r: 108, g: 128, b: 102 }, side: { r: 94, g: 112, b: 88 }, alpha: 255 };
  if (n === 'stone' || n === 'andesite' || n.endsWith(':shale')) return { top: { r: 134, g: 138, b: 144 }, side: { r: 116, g: 120, b: 126 }, alpha: 255 };
  if (n.includes('deepslate')) return { top: { r: 82, g: 86, b: 96 }, side: { r: 68, g: 72, b: 82 }, alpha: 255 };
  if (n.includes('sand')) return { top: { r: 222, g: 208, b: 152 }, side: { r: 202, g: 188, b: 134 }, alpha: 255 };
  if (n === 'gravel') return { top: { r: 142, g: 138, b: 136 }, side: { r: 124, g: 120, b: 118 }, alpha: 255 };
  if (n.includes('golden_larch_leaves')) return { top: { r: 196, g: 162, b: 56 }, side: { r: 168, g: 136, b: 44 }, alpha: 245 };
  if (n.includes('spruce_leaves') || n.includes('pine_leaves')) return { top: { r: 52, g: 94, b: 62 }, side: { r: 40, g: 76, b: 48 }, alpha: 245 };
  if (n.includes('leaves')) return { top: { r: 64, g: 122, b: 56 }, side: { r: 48, g: 96, b: 44 }, alpha: 245 };
  if (n.includes('spruce_planks') || n.includes('spruce_stairs') || n.includes('spruce_slab')) return { top: { r: 124, g: 90, b: 54 }, side: { r: 104, g: 74, b: 42 }, alpha: 255 };
  if (n.includes('birch_planks') || n.includes('birch_stairs')) return { top: { r: 204, g: 186, b: 130 }, side: { r: 182, g: 164, b: 110 }, alpha: 255 };
  if (n.includes('pine_planks') || n.includes('pine_stairs')) return { top: { r: 166, g: 124, b: 78 }, side: { r: 142, g: 104, b: 64 }, alpha: 255 };
  if (n.includes('planks') || n.includes('stairs') || n.includes('slab')) return { top: { r: 178, g: 138, b: 86 }, side: { r: 152, g: 116, b: 70 }, alpha: 255 };
  if (n.includes('_log') || n.includes('_wood')) return { top: { r: 148, g: 118, b: 78 }, side: { r: 92, g: 64, b: 38 }, alpha: 255 };
  if (n === 'chest' || n === 'trapped_chest') return { top: { r: 188, g: 132, b: 48 }, side: { r: 154, g: 104, b: 34 }, alpha: 255 };
  if (n === 'barrel') return { top: { r: 136, g: 102, b: 64 }, side: { r: 118, g: 86, b: 50 }, alpha: 255 };
  if (n === 'crafting_table') return { top: { r: 196, g: 142, b: 78 }, side: { r: 138, g: 94, b: 54 }, alpha: 255 };
  if (n.includes('furnace') || n === 'smoker') return { top: { r: 112, g: 114, b: 120 }, side: { r: 88, g: 90, b: 96 }, alpha: 255 };
  if (n === 'wheat') return { top: { r: 220, g: 198, b: 72 }, side: { r: 174, g: 162, b: 54 }, alpha: 245 };
  if (n.includes('torch') || n.includes('lantern')) return { top: { r: 255, g: 226, b: 104 }, side: { r: 245, g: 178, b: 48 }, alpha: 255 };
  if (n.includes('campfire')) return { top: { r: 235, g: 132, b: 40 }, side: { r: 112, g: 76, b: 44 }, alpha: 255 };
  if (n.includes('create:brass')) return { top: { r: 214, g: 168, b: 72 }, side: { r: 184, g: 140, b: 54 }, alpha: 255 };
  if (n.includes('create:copper')) return { top: { r: 198, g: 116, b: 82 }, side: { r: 168, g: 96, b: 66 }, alpha: 255 };
  if (n.includes('create:belt')) return { top: { r: 52, g: 56, b: 64 }, side: { r: 74, g: 78, b: 88 }, alpha: 255 };
  if (n.includes('create:water_wheel') || n.includes('create:cogwheel') || n.includes('create:large_cogwheel')) {
    return { top: { r: 168, g: 122, b: 68 }, side: { r: 134, g: 94, b: 50 }, alpha: 255 };
  }
  if (n.includes('create:shaft')) return { top: { r: 134, g: 146, b: 152 }, side: { r: 112, g: 122, b: 128 }, alpha: 255 };
  if (n.includes('create:')) return { top: { r: 144, g: 138, b: 124 }, side: { r: 118, g: 114, b: 102 }, alpha: 255 };
  const base = hashColor(n);
  return { top: base, side: scaleRgb(base, 0.84), alpha: 255 };
}

/* -------------------------------------------------------------------------- */
/* Create Mod & Irregular Block Geometry Builders                             */
/* -------------------------------------------------------------------------- */

function makeAllFaces(
  tex: DecodedTexture | null,
  color: Rgb,
  alpha = 255,
  tint: Rgb | null = null,
  emissive = false,
  noCutout = false,
): Partial<Record<FaceDir, BoxFaceSpec>> {
  const f: BoxFaceSpec = { tex, uv: [0, 0, 1, 1], rot: 0, color, tint, alpha, emissive, noCutout };
  return { up: f, down: f, north: f, south: f, east: f, west: f };
}

function makeTopSideFaces(
  topTex: DecodedTexture | null,
  sideTex: DecodedTexture | null,
  topColor: Rgb,
  sideColor: Rgb,
  alpha = 255,
  topTint: Rgb | null = null,
  sideTint: Rgb | null = null,
): Partial<Record<FaceDir, BoxFaceSpec>> {
  const upF: BoxFaceSpec = { tex: topTex, uv: [0, 0, 1, 1], rot: 0, color: topColor, tint: topTint, alpha };
  const downF: BoxFaceSpec = { tex: sideTex ?? topTex, uv: [0, 0, 1, 1], rot: 0, color: sideColor, tint: sideTint, alpha };
  const sideF: BoxFaceSpec = { tex: sideTex, uv: [0, 0, 1, 1], rot: 0, color: sideColor, tint: sideTint, alpha };
  return { up: upF, down: downF, north: sideF, south: sideF, east: sideF, west: sideF };
}

function makeOrientedBox(
  axis: 'x' | 'y' | 'z',
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  minC: number,
  maxC: number,
  faces: Partial<Record<FaceDir, BoxFaceSpec>>,
  rotDeg?: number,
): RenderBox {
  // Canonical box is along Y (`minA..maxA` is axial, `minB..maxB` & `minC..maxC` are transverse).
  if (axis === 'y') {
    return {
      x0: minB, y0: minA, z0: minC,
      x1: maxB, y1: maxA, z1: maxC,
      ...(rotDeg !== undefined && Math.abs(rotDeg) > 0.1 ? { rot: { ox: 0.5, oy: 0.5, oz: 0.5, axis: 'y', deg: rotDeg } } : {}),
      faces,
    };
  }
  if (axis === 'x') {
    return {
      x0: minA, y0: minB, z0: minC,
      x1: maxA, y1: maxB, z1: maxC,
      ...(rotDeg !== undefined && Math.abs(rotDeg) > 0.1 ? { rot: { ox: 0.5, oy: 0.5, oz: 0.5, axis: 'x', deg: rotDeg } } : {}),
      faces,
    };
  }
  return {
    x0: minB, y0: minC, z0: minA,
    x1: maxB, y1: maxC, z1: maxA,
    ...(rotDeg !== undefined && Math.abs(rotDeg) > 0.1 ? { rot: { ox: 0.5, oy: 0.5, oz: 0.5, axis: 'z', deg: rotDeg } } : {}),
    faces,
  };
}

function facingToYaw(facing: string | undefined): number {
  switch ((facing ?? 'north').toLowerCase()) {
    case 'south': return 180;
    case 'west': return 270;
    case 'east': return 90;
    case 'north':
    default: return 0;
  }
}

/**
 * High-detail procedural multi-box geometry for Create mod machinery whose
 * visual meshes rely on Flywheel/BlockEntityRenderers (so plain block JSONs
 * only show an empty block or partial frame). Uses REAL Create textures from
 * `CompatAssetCache` whenever available!
 */
function buildCreateMachineryBoxes(
  blockName: string,
  props: Readonly<Record<string, string>>,
  cache: CompatAssetCache | null,
  useTextures: boolean,
): RenderBox[] | null {
  const n = blockName.toLowerCase();
  if (!n.startsWith('create:')) return null;

  const tex = (id: string): DecodedTexture | null => (useTextures && cache !== null ? cache.getTexture(id) : null);
  // Use guaranteed 100% opaque textures for procedural Create assemblies (avoiding UV-atlas cutout PNGs like create:block/axis).
  const shaftTex = tex('minecraft:block/polished_andesite') ?? tex('create:block/andesite_casing') ?? tex('minecraft:block/andesite');
  const woodTex = tex('minecraft:block/spruce_planks') ?? tex('minecraft:block/oak_planks');
  const darkWoodTex = tex('minecraft:block/dark_oak_planks') ?? woodTex;
  const brassTex = tex('create:block/brass_casing') ?? tex('create:block/brass_block');
  const andesiteTex = tex('create:block/andesite_casing');
  const copperTex = tex('create:block/copper_casing') ?? tex('minecraft:block/copper_block');
  const beltTex = tex('create:block/belt');
  const stoneTex = tex('create:block/millstone') ?? tex('minecraft:block/stone');

  const shaftColor: Rgb = { r: 156, g: 168, b: 174 };
  const woodColor: Rgb = { r: 154, g: 112, b: 64 };
  const darkWoodColor: Rgb = { r: 106, g: 72, b: 40 };
  const brassColor: Rgb = { r: 214, g: 168, b: 72 };
  const andesiteColor: Rgb = { r: 132, g: 134, b: 130 };
  const ironColor: Rgb = { r: 86, g: 92, b: 98 };
  const beltColor: Rgb = { r: 44, g: 48, b: 56 };
  const solid = (t: DecodedTexture | null, c: Rgb): Partial<Record<FaceDir, BoxFaceSpec>> =>
    makeAllFaces(t, c, 255, null, false, true);

  const axisProp = (props['axis'] ?? 'y').toLowerCase();
  const axis: 'x' | 'y' | 'z' = axisProp === 'x' || axisProp === 'z' ? axisProp : 'y';

  if (n === 'create:shaft') {
    return [
      makeOrientedBox(axis, 0, 1, 0.36, 0.64, 0.36, 0.64, solid(shaftTex, shaftColor)),
    ];
  }

  if (n === 'create:cogwheel') {
    const boxes: RenderBox[] = [
      makeOrientedBox(axis, 0, 1, 0.36, 0.64, 0.36, 0.64, solid(shaftTex, shaftColor)),
      // Main wooden gear disc
      makeOrientedBox(axis, 0.35, 0.65, 0.14, 0.86, 0.14, 0.86, solid(woodTex, woodColor)),
      makeOrientedBox(axis, 0.35, 0.65, 0.14, 0.86, 0.14, 0.86, solid(woodTex, woodColor), 45),
      // Gear teeth (orthogonal + diagonal cross bars)
      makeOrientedBox(axis, 0.39, 0.61, 0.02, 0.98, 0.42, 0.58, solid(darkWoodTex, darkWoodColor)),
      makeOrientedBox(axis, 0.39, 0.61, 0.42, 0.58, 0.02, 0.98, solid(darkWoodTex, darkWoodColor)),
      makeOrientedBox(axis, 0.39, 0.61, 0.02, 0.98, 0.42, 0.58, solid(darkWoodTex, darkWoodColor), 45),
      makeOrientedBox(axis, 0.39, 0.61, 0.42, 0.58, 0.02, 0.98, solid(darkWoodTex, darkWoodColor), 45),
    ];
    return boxes;
  }

  if (n === 'create:large_cogwheel') {
    return [
      makeOrientedBox(axis, 0, 1, 0.36, 0.64, 0.36, 0.64, solid(shaftTex, shaftColor)),
      makeOrientedBox(axis, 0.37, 0.63, -0.14, 1.14, -0.14, 1.14, solid(woodTex, woodColor)),
      makeOrientedBox(axis, 0.37, 0.63, -0.14, 1.14, -0.14, 1.14, solid(woodTex, woodColor), 45),
      makeOrientedBox(axis, 0.40, 0.60, -0.24, 1.24, 0.42, 0.58, solid(darkWoodTex, darkWoodColor)),
      makeOrientedBox(axis, 0.40, 0.60, 0.42, 0.58, -0.24, 1.24, solid(darkWoodTex, darkWoodColor)),
      makeOrientedBox(axis, 0.40, 0.60, -0.24, 1.24, 0.42, 0.58, solid(darkWoodTex, darkWoodColor), 45),
      makeOrientedBox(axis, 0.40, 0.60, 0.42, 0.58, -0.24, 1.24, solid(darkWoodTex, darkWoodColor), 45),
    ];
  }

  if (n === 'create:water_wheel' || n === 'create:large_water_wheel') {
    const isLarge = n.includes('large');
    const pad = isLarge ? -0.45 : -0.16;
    const hi = 1 - pad;
    const boxes: RenderBox[] = [
      // Central andesite axle
      makeOrientedBox(axis, 0, 1, 0.34, 0.66, 0.34, 0.66, solid(shaftTex, shaftColor)),
      // Reinforced central hub drum
      makeOrientedBox(axis, 0.14, 0.86, 0.22, 0.78, 0.22, 0.78, solid(andesiteTex, andesiteColor)),
      // 8 Radial wooden water paddles
      makeOrientedBox(axis, 0.08, 0.92, pad, hi, 0.42, 0.58, solid(woodTex, woodColor)),
      makeOrientedBox(axis, 0.08, 0.92, 0.42, 0.58, pad, hi, solid(woodTex, woodColor)),
      makeOrientedBox(axis, 0.08, 0.92, pad, hi, 0.42, 0.58, solid(darkWoodTex, darkWoodColor), 45),
      makeOrientedBox(axis, 0.08, 0.92, 0.42, 0.58, pad, hi, solid(darkWoodTex, darkWoodColor), 45),
      // Side wooden wheel rims
      makeOrientedBox(axis, 0.05, 0.16, pad + 0.14, hi - 0.14, pad + 0.14, hi - 0.14, solid(darkWoodTex, darkWoodColor), 22.5),
      makeOrientedBox(axis, 0.84, 0.95, pad + 0.14, hi - 0.14, pad + 0.14, hi - 0.14, solid(darkWoodTex, darkWoodColor), 22.5),
    ];
    return boxes;
  }

  if (n === 'create:belt') {
    const facing = (props['facing'] ?? 'north').toLowerCase();
    const slope = (props['slope'] ?? 'horizontal').toLowerCase();
    const yaw = facingToYaw(facing);
    if (slope === 'vertical') {
      return [{
        x0: 0.12, y0: 0, z0: 0.32, x1: 0.88, y1: 1, z1: 0.68,
        partRotY: yaw,
        faces: makeAllFaces(beltTex, beltColor),
      }];
    }
    const tilt = slope === 'upward' ? -45 : slope === 'downward' ? 45 : 0;
    const boxes: RenderBox[] = [
      {
        x0: 0.06, y0: 0.18, z0: 0.0, x1: 0.94, y1: 0.56, z1: 1.0,
        ...(tilt !== 0 ? { rot: { ox: 0.5, oy: 0.37, oz: 0.5, axis: 'x', deg: tilt } } : {}),
        partRotY: yaw,
        faces: makeTopSideFaces(beltTex, andesiteTex, beltColor, ironColor),
      },
      // End shaft roller
      {
        x0: 0.0, y0: 0.28, z0: 0.38, x1: 1.0, y1: 0.48, z1: 0.62,
        partRotY: yaw,
        faces: makeAllFaces(shaftTex, shaftColor),
      },
    ];
    return boxes;
  }

  if (n === 'create:gearbox' || n === 'create:vertical_gearbox') {
    const isVert = n.includes('vertical') || axis !== 'y';
    const boxes: RenderBox[] = [
      { x0: 0.06, y0: 0.06, z0: 0.06, x1: 0.94, y1: 0.94, z1: 0.94, faces: makeAllFaces(andesiteTex, andesiteColor) },
    ];
    if (!isVert) {
      boxes.push(
        { x0: 0, y0: 0.375, z0: 0.375, x1: 1, y1: 0.625, z1: 0.625, faces: makeAllFaces(shaftTex, shaftColor) },
        { x0: 0.375, y0: 0.375, z0: 0, x1: 0.625, y1: 0.625, z1: 1, faces: makeAllFaces(shaftTex, shaftColor) },
      );
    } else {
      boxes.push(
        { x0: 0.375, y0: 0, z0: 0.375, x1: 0.625, y1: 1, z1: 0.625, faces: makeAllFaces(shaftTex, shaftColor) },
        makeOrientedBox(axis === 'x' ? 'z' : 'x', 0, 1, 0.375, 0.625, 0.375, 0.625, makeAllFaces(shaftTex, shaftColor)),
      );
    }
    return boxes;
  }

  if (n === 'create:millstone') {
    return [
      // Stone base casing
      { x0: 0.02, y0: 0, z0: 0.02, x1: 0.98, y1: 0.56, z1: 0.98, faces: makeTopSideFaces(stoneTex, andesiteTex, { r: 148, g: 144, b: 136 }, andesiteColor) },
      // Rotating inner mill wheel
      { x0: 0.12, y0: 0.56, z0: 0.12, x1: 0.88, y1: 0.94, z1: 0.88, faces: makeAllFaces(stoneTex, { r: 162, g: 158, b: 148 }) },
      // Side cog ring
      { x0: 0.0, y0: 0.14, z0: 0.38, x1: 1.0, y1: 0.36, z1: 0.62, faces: makeAllFaces(woodTex, woodColor) },
      { x0: 0.38, y0: 0.14, z0: 0.0, x1: 0.62, y1: 0.36, z1: 1.0, faces: makeAllFaces(woodTex, woodColor) },
    ];
  }

  if (n === 'create:mechanical_press') {
    const yaw = facingToYaw(props['horizontal_facing'] ?? props['facing']);
    return [
      // Upper andesite gearbox housing
      { x0: 0.06, y0: 0.25, z0: 0.06, x1: 0.94, y1: 0.96, z1: 0.94, partRotY: yaw, faces: makeAllFaces(andesiteTex, andesiteColor) },
      // Shaft through housing
      { x0: 0, y0: 0.48, z0: 0.38, x1: 1, y1: 0.72, z1: 0.62, partRotY: yaw, faces: makeAllFaces(shaftTex, shaftColor) },
      // Vertical piston pole + heavy iron stamping head
      { x0: 0.40, y0: 0.02, z0: 0.40, x1: 0.60, y1: 0.32, z1: 0.60, faces: makeAllFaces(shaftTex, ironColor) },
      { x0: 0.18, y0: -0.14, z0: 0.18, x1: 0.82, y1: 0.06, z1: 0.82, faces: makeAllFaces(andesiteTex, { r: 72, g: 76, b: 84 }) },
    ];
  }

  if (n === 'create:mechanical_mixer') {
    return [
      { x0: 0.08, y0: 0.30, z0: 0.08, x1: 0.92, y1: 0.94, z1: 0.92, faces: makeAllFaces(andesiteTex, andesiteColor) },
      // Side cog ring
      { x0: 0.0, y0: 0.44, z0: 0.38, x1: 1.0, y1: 0.62, z1: 0.62, faces: makeAllFaces(woodTex, woodColor) },
      { x0: 0.38, y0: 0.44, z0: 0.0, x1: 0.62, y1: 0.62, z1: 1.0, faces: makeAllFaces(woodTex, woodColor) },
      // Mixer whisk pole & blades
      { x0: 0.42, y0: -0.18, z0: 0.42, x1: 0.58, y1: 0.34, z1: 0.58, faces: makeAllFaces(shaftTex, ironColor) },
      { x0: 0.24, y0: -0.22, z0: 0.46, x1: 0.76, y1: 0.04, z1: 0.54, faces: makeAllFaces(shaftTex, shaftColor) },
      { x0: 0.46, y0: -0.22, z0: 0.24, x1: 0.54, y1: 0.04, z1: 0.76, faces: makeAllFaces(shaftTex, shaftColor) },
    ];
  }

  if (n === 'create:basin') {
    const wall = makeAllFaces(andesiteTex, { r: 84, g: 88, b: 96 });
    return [
      { x0: 0.06, y0: 0, z0: 0.06, x1: 0.94, y1: 0.22, z1: 0.94, faces: wall },
      { x0: 0.06, y0: 0.22, z0: 0.06, x1: 0.94, y1: 0.88, z1: 0.18, faces: wall },
      { x0: 0.06, y0: 0.22, z0: 0.82, x1: 0.94, y1: 0.88, z1: 0.94, faces: wall },
      { x0: 0.06, y0: 0.22, z0: 0.18, x1: 0.18, y1: 0.88, z1: 0.82, faces: wall },
      { x0: 0.82, y0: 0.22, z0: 0.18, x1: 0.94, y1: 0.88, z1: 0.82, faces: wall },
    ];
  }

  if (n === 'create:depot') {
    return [
      { x0: 0.04, y0: 0, z0: 0.04, x1: 0.96, y1: 0.72, z1: 0.96, faces: makeAllFaces(andesiteTex, andesiteColor) },
      { x0: 0.12, y0: 0.72, z0: 0.12, x1: 0.88, y1: 0.84, z1: 0.88, faces: makeAllFaces(shaftTex, { r: 102, g: 108, b: 116 }) },
    ];
  }

  if (n === 'create:encased_fan') {
    const yaw = facingToYaw(props['facing']);
    return [
      { x0: 0.04, y0: 0.04, z0: 0.04, x1: 0.96, y1: 0.96, z1: 0.96, partRotY: yaw, faces: makeAllFaces(andesiteTex, andesiteColor) },
      { x0: 0.18, y0: 0.18, z0: 0.0, x1: 0.82, y1: 0.82, z1: 0.12, partRotY: yaw, faces: makeAllFaces(shaftTex, { r: 64, g: 70, b: 78 }) },
    ];
  }

  if (n === 'create:chute' || n === 'create:smart_chute') {
    const isBrass = n.includes('smart');
    return [
      { x0: 0.12, y0: 0, z0: 0.12, x1: 0.88, y1: 1, z1: 0.88, faces: makeAllFaces(isBrass ? brassTex : andesiteTex, isBrass ? brassColor : ironColor) },
    ];
  }

  if (n.includes('funnel') || n.includes('tunnel')) {
    const isBrass = n.includes('brass');
    const yaw = facingToYaw(props['facing']);
    return [
      { x0: 0.14, y0: 0.12, z0: 0.0, x1: 0.86, y1: 0.86, z1: 0.56, partRotY: yaw, faces: makeAllFaces(isBrass ? brassTex : andesiteTex, isBrass ? brassColor : andesiteColor) },
      { x0: 0.20, y0: 0.18, z0: 0.52, x1: 0.80, y1: 0.78, z1: 0.66, partRotY: yaw, faces: makeAllFaces(beltTex, beltColor) },
    ];
  }

  if (n.includes('fluid_pipe') || n.includes('mechanical_pump')) {
    const isPump = n.includes('pump');
    const pipeFaces = makeAllFaces(copperTex, { r: 196, g: 118, b: 84 });
    const boxes: RenderBox[] = [
      { x0: 0.25, y0: 0.25, z0: 0.25, x1: 0.75, y1: 0.75, z1: 0.75, faces: pipeFaces },
    ];
    if (isPump) {
      boxes.push(makeOrientedBox(axis, 0.30, 0.70, 0.10, 0.90, 0.10, 0.90, makeAllFaces(woodTex, woodColor)));
    }
    if (props['north'] === 'true') boxes.push({ x0: 0.28, y0: 0.28, z0: 0, x1: 0.72, y1: 0.72, z1: 0.28, faces: pipeFaces });
    if (props['south'] === 'true') boxes.push({ x0: 0.28, y0: 0.28, z0: 0.72, x1: 0.72, y1: 0.72, z1: 1, faces: pipeFaces });
    if (props['west'] === 'true') boxes.push({ x0: 0, y0: 0.28, z0: 0.28, x1: 0.28, y1: 0.72, z1: 0.72, faces: pipeFaces });
    if (props['east'] === 'true') boxes.push({ x0: 0.72, y0: 0.28, z0: 0.28, x1: 1, y1: 0.72, z1: 0.72, faces: pipeFaces });
    if (props['up'] === 'true') boxes.push({ x0: 0.28, y0: 0.72, z0: 0.28, x1: 0.72, y1: 1, z1: 0.72, faces: pipeFaces });
    if (props['down'] === 'true') boxes.push({ x0: 0.28, y0: 0, z0: 0.28, x1: 0.72, y1: 0.28, z1: 0.72, faces: pipeFaces });
    return boxes;
  }

  return null;
}

/**
 * Converts a resolved Minecraft/Mod JSON block model (`ResolvedBlockModel`)
 * into renderable `RenderBox[]` using real textures from `CompatAssetCache`.
 */
function buildModelBoxes(
  model: ResolvedBlockModel,
  blockName: string,
  cache: CompatAssetCache | null,
  useTextures: boolean,
  waterAlpha: number,
): RenderBox[] | null {
  const fb = fallbackBlockColors(blockName);
  const alpha = isWaterBlock(blockName) ? waterAlpha : fb.alpha;
  const emissive = isEmissiveBlock(blockName);

  if (model.parts && model.parts.length > 0) {
    const out: RenderBox[] = [];
    for (const part of model.parts) {
      for (const el of part.elements) {
        const box = convertModelElement(el, blockName, part.rotX, part.rotY, cache, useTextures, alpha, emissive, fb.top);
        if (box !== null) out.push(box);
      }
    }
    if (out.length > 0) return out;
  }

  if (model.faces && Object.keys(model.faces).length > 0) {
    const faces: Partial<Record<FaceDir, BoxFaceSpec>> = {};
    const dirs: readonly FaceDir[] = ['up', 'down', 'north', 'south', 'east', 'west'];
    for (const d of dirs) {
      const tid = model.faces[d] ?? (d === 'up' || d === 'down' ? model.faces['up'] : model.faces['north']);
      const tex = useTextures && cache !== null && tid ? cache.getTexture(tid) : null;
      const tint = biomeTintForBlock(blockName, d === 'up' && blockName.includes('grass_block') ? 0 : (isLeavesBlock(blockName) || isWaterBlock(blockName) ? 0 : undefined));
      faces[d] = {
        tex,
        uv: [0, 0, 1, 1],
        rot: 0,
        color: tex ? tex.avgColor : (d === 'up' ? fb.top : fb.side),
        tint,
        alpha,
        emissive,
      };
    }
    return [{
      x0: 0, y0: 0, z0: 0, x1: 1, y1: isWaterBlock(blockName) ? 0.88 : 1, z1: 1,
      faces,
      isFullCube: !isSeeThroughBlock(blockName),
      translucent: alpha < 250,
    }];
  }
  return null;
}

function convertModelElement(
  el: ModelElementSpec,
  blockName: string,
  partRotX: number,
  partRotY: number,
  cache: CompatAssetCache | null,
  useTextures: boolean,
  alpha: number,
  emissive: boolean,
  fallbackColor: Rgb,
): RenderBox | null {
  const x0 = el.from[0] / 16;
  const y0 = el.from[1] / 16;
  const z0 = el.from[2] / 16;
  const x1 = el.to[0] / 16;
  const y1 = el.to[1] / 16;
  const z1 = el.to[2] / 16;

  const faces: Partial<Record<FaceDir, BoxFaceSpec>> = {};
  const dirs: readonly FaceDir[] = ['up', 'down', 'north', 'south', 'east', 'west'];
  let hasAnyFace = false;
  for (const d of dirs) {
    const f = el.faces[d];
    if (!f) continue;
    const tex = useTextures && cache !== null ? cache.getTexture(f.texture) : null;
    const uv: readonly [number, number, number, number] = f.uv !== undefined
      ? [f.uv[0] / 16, f.uv[1] / 16, f.uv[2] / 16, f.uv[3] / 16]
      : defaultFaceUv(d, x0, y0, z0, x1, y1, z1);
    const tint = biomeTintForBlock(blockName, f.tintindex);
    faces[d] = {
      tex,
      uv,
      rot: f.rotation ?? 0,
      color: tex ? tex.avgColor : fallbackColor,
      tint,
      alpha,
      emissive,
    };
    hasAnyFace = true;
  }
  if (!hasAnyFace) return null;

  const isUnit = !el.rotation && partRotX === 0 && partRotY === 0
    && Math.abs(x0) < 1e-3 && Math.abs(y0) < 1e-3 && Math.abs(z0) < 1e-3
    && Math.abs(x1 - 1) < 1e-3 && Math.abs(y1 - 1) < 1e-3 && Math.abs(z1 - 1) < 1e-3;

  return {
    x0, y0, z0, x1, y1, z1,
    ...(el.rotation !== undefined
      ? {
          rot: {
            ox: el.rotation.origin[0] / 16,
            oy: el.rotation.origin[1] / 16,
            oz: el.rotation.origin[2] / 16,
            axis: el.rotation.axis,
            deg: el.rotation.angle,
          },
        }
      : {}),
    ...(partRotX !== 0 ? { partRotX } : {}),
    ...(partRotY !== 0 ? { partRotY } : {}),
    faces,
    isFullCube: isUnit && !isSeeThroughBlock(blockName),
    translucent: alpha < 250,
  };
}

function defaultFaceUv(
  dir: FaceDir,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
): readonly [number, number, number, number] {
  switch (dir) {
    case 'up':
    case 'down':
      return [x0, z0, x1, z1];
    case 'north':
    case 'south':
      return [x0, 1 - y1, x1, 1 - y0];
    case 'east':
    case 'west':
      return [z0, 1 - y1, z1, 1 - y0];
  }
}

/**
 * Fallback geometry for common non-full-cube blocks (when vanilla model JSONs
 * are not yet cached or for BER blocks like chests/beds/signs).
 */
function buildProceduralFallbackBoxes(
  blockName: string,
  props: Readonly<Record<string, string>>,
  cache: CompatAssetCache | null,
  useTextures: boolean,
  waterAlpha: number,
): RenderBox[] {
  const n = blockName.toLowerCase().replace(/^minecraft:/, '');
  const fb = fallbackBlockColors(blockName);
  const topTex = useTextures && cache !== null ? cache.getBlockFaceTexture(blockName, 'up') : null;
  const sideTex = useTextures && cache !== null ? (cache.getBlockFaceTexture(blockName, 'north') ?? topTex) : null;
  const alpha = isWaterBlock(blockName) ? waterAlpha : fb.alpha;
  const topTint = biomeTintForBlock(blockName, n.includes('grass_block') || isLeavesBlock(n) || isWaterBlock(n) ? 0 : undefined);
  const sideTint = biomeTintForBlock(blockName, isLeavesBlock(n) || isWaterBlock(n) ? 0 : undefined);

  if (n.includes('torch')) {
    return [
      { x0: 0.43, y0: 0, z0: 0.43, x1: 0.57, y1: 0.58, z1: 0.57, faces: makeAllFaces(null, { r: 132, g: 94, b: 54 }) },
      { x0: 0.41, y0: 0.56, z0: 0.41, x1: 0.59, y1: 0.72, z1: 0.59, faces: makeAllFaces(null, { r: 255, g: 222, b: 92 }, 255, null, true) },
    ];
  }
  if (n.includes('lantern')) {
    return [
      { x0: 0.30, y0: 0.04, z0: 0.30, x1: 0.70, y1: 0.56, z1: 0.70, faces: makeAllFaces(null, { r: 255, g: 204, b: 84 }, 255, null, true) },
      { x0: 0.34, y0: 0.56, z0: 0.34, x1: 0.66, y1: 0.70, z1: 0.66, faces: makeAllFaces(null, { r: 62, g: 68, b: 78 }) },
    ];
  }
  if (n === 'chest' || n === 'trapped_chest' || n.endsWith('_chest')) {
    const yaw = facingToYaw(props['facing']);
    return [
      { x0: 0.06, y0: 0, z0: 0.06, x1: 0.94, y1: 0.88, z1: 0.94, partRotY: yaw, faces: makeAllFaces(null, { r: 174, g: 122, b: 46 }) },
      // Dark iron seam band between chest base and lid
      { x0: 0.055, y0: 0.58, z0: 0.055, x1: 0.945, y1: 0.64, z1: 0.945, partRotY: yaw, faces: makeAllFaces(null, { r: 58, g: 44, b: 28 }) },
      // Golden front clasp/latch
      { x0: 0.43, y0: 0.46, z0: 0.02, x1: 0.57, y1: 0.70, z1: 0.08, partRotY: yaw, faces: makeAllFaces(null, { r: 232, g: 204, b: 92 }) },
    ];
  }
  if (n.includes('campfire')) {
    return [
      { x0: 0.06, y0: 0, z0: 0.14, x1: 0.94, y1: 0.24, z1: 0.38, faces: makeAllFaces(null, { r: 108, g: 72, b: 42 }) },
      { x0: 0.06, y0: 0, z0: 0.62, x1: 0.94, y1: 0.24, z1: 0.86, faces: makeAllFaces(null, { r: 108, g: 72, b: 42 }) },
      { x0: 0.18, y0: 0.18, z0: 0.18, x1: 0.82, y1: 0.36, z1: 0.82, faces: makeAllFaces(null, { r: 245, g: 124, b: 32 }, 255, null, true) },
    ];
  }
  if (n.includes('_slab')) {
    const isTop = props['type'] === 'top';
    const isDouble = props['type'] === 'double';
    return [{
      x0: 0, y0: isTop ? 0.5 : 0, z0: 0, x1: 1, y1: isDouble || isTop ? 1 : 0.5, z1: 1,
      faces: makeTopSideFaces(topTex, sideTex, fb.top, fb.side),
      isFullCube: isDouble,
    }];
  }
  if (n.includes('_stairs')) {
    const yaw = facingToYaw(props['facing']);
    const isTop = props['half'] === 'top';
    const f = makeTopSideFaces(topTex, sideTex, fb.top, fb.side);
    return [
      { x0: 0, y0: isTop ? 0.5 : 0, z0: 0, x1: 1, y1: isTop ? 1 : 0.5, z1: 1, partRotY: yaw, faces: f },
      { x0: 0, y0: isTop ? 0 : 0.5, z0: 0, x1: 1, y1: isTop ? 0.5 : 1, z1: 0.5, partRotY: yaw, faces: f },
    ];
  }
  if (n.includes('_fence') && !n.includes('gate')) {
    const f = makeTopSideFaces(topTex, sideTex, fb.top, fb.side);
    const boxes: RenderBox[] = [{ x0: 0.375, y0: 0, z0: 0.375, x1: 0.625, y1: 1, z1: 0.625, faces: f }];
    if (props['north'] === 'true') boxes.push({ x0: 0.44, y0: 0.38, z0: 0, x1: 0.56, y1: 0.90, z1: 0.44, faces: f });
    if (props['south'] === 'true') boxes.push({ x0: 0.44, y0: 0.38, z0: 0.56, x1: 0.56, y1: 0.90, z1: 1, faces: f });
    if (props['west'] === 'true') boxes.push({ x0: 0, y0: 0.38, z0: 0.44, x1: 0.44, y1: 0.90, z1: 0.56, faces: f });
    if (props['east'] === 'true') boxes.push({ x0: 0.56, y0: 0.38, z0: 0.44, x1: 1, y1: 0.90, z1: 0.56, faces: f });
    return boxes;
  }
  if (n === 'farmland') {
    return [{
      x0: 0, y0: 0, z0: 0, x1: 1, y1: 0.9375, z1: 1,
      faces: makeTopSideFaces(topTex, sideTex, fb.top, fb.side),
    }];
  }
  if (n === 'wheat' || n === 'potatoes' || n === 'carrots' || n === 'beetroots') {
    const age = Number(props['age'] ?? 5);
    const h = Number.isFinite(age) ? Math.max(0.25, Math.min(0.95, 0.25 + (age / 7) * 0.7)) : 0.75;
    const f = makeAllFaces(topTex, fb.top, 235);
    return [
      { x0: 0.22, y0: 0, z0: 0.06, x1: 0.30, y1: h, z1: 0.94, faces: f },
      { x0: 0.70, y0: 0, z0: 0.06, x1: 0.78, y1: h, z1: 0.94, faces: f },
      { x0: 0.06, y0: 0, z0: 0.22, x1: 0.94, y1: h, z1: 0.30, faces: f },
      { x0: 0.06, y0: 0, z0: 0.70, x1: 0.94, y1: h, z1: 0.78, faces: f },
    ];
  }
  if (n.includes('_bed')) {
    return [{ x0: 0, y0: 0.18, z0: 0, x1: 1, y1: 0.56, z1: 1, faces: makeTopSideFaces(topTex, sideTex, fb.top, { r: 138, g: 98, b: 58 }) }];
  }
  if (isFoliageBlock(n)) {
    return [{ x0: 0.24, y0: 0, z0: 0.24, x1: 0.76, y1: 0.65, z1: 0.76, faces: makeAllFaces(topTex, fb.top, 210, topTint) }];
  }
  if (isWaterBlock(n)) {
    return [{
      x0: 0, y0: 0, z0: 0, x1: 1, y1: 0.88, z1: 1,
      faces: makeAllFaces(topTex, fb.top, alpha, topTint),
      translucent: true,
    }];
  }

  return [{
    x0: 0, y0: 0, z0: 0, x1: 1, y1: 1, z1: 1,
    faces: makeTopSideFaces(topTex, sideTex, topTex ? topTex.avgColor : fb.top, sideTex ? sideTex.avgColor : fb.side, alpha, topTint, sideTint),
    isFullCube: !isSeeThroughBlock(blockName),
    translucent: alpha < 250,
  }];
}

/* -------------------------------------------------------------------------- */
/* Math & Projection Helpers                                                  */
/* -------------------------------------------------------------------------- */

function rotateLocalPoint(
  p: Vec3,
  ox: number,
  oy: number,
  oz: number,
  axis: 'x' | 'y' | 'z',
  deg: number,
): Vec3 {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dx = p.x - ox;
  const dy = p.y - oy;
  const dz = p.z - oz;
  if (axis === 'x') return { x: ox + dx, y: oy + dy * c - dz * s, z: oz + dy * s + dz * c };
  if (axis === 'y') return { x: ox + dx * c + dz * s, y: oy + dy, z: oz - dx * s + dz * c };
  return { x: ox + dx * c - dy * s, y: oy + dx * s + dy * c, z: oz + dz };
}

function buildCamera(
  center: Vec3,
  yawDeg: number,
  pitchDeg: number,
  zoom: number,
  projection: RtsProjection,
  fovDeg: number,
  span: number,
  w: number,
  h: number,
): CameraBasis {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const forward: Vec3 = { x: sy * cp, y: sp, z: cy * cp };
  const right: Vec3 = { x: cy, y: 0, z: -sy };
  const up: Vec3 = { x: -sy * sp, y: cp, z: -cy * sp };

  const halfFov = ((fovDeg * Math.PI) / 180) * 0.5;
  const focalLen = (h * 0.5) / Math.max(0.15, Math.tan(halfFov));
  const camDist = Math.max(12, (span * 1.12) / Math.max(0.25, zoom));
  const camPos: Vec3 = {
    x: center.x + forward.x * camDist,
    y: center.y + forward.y * camDist,
    z: center.z + forward.z * camDist,
  };

  return {
    right,
    up,
    forward,
    camPos,
    projection,
    zoom,
    focalLen,
    ox: w * 0.5,
    oy: h * 0.52,
  };
}

function projectPoint(p: Vec3, center: Vec3, cam: CameraBasis, u = 0, v = 0): ScreenVert | null {
  if (cam.projection === 'perspective') {
    const dx = p.x - cam.camPos.x;
    const dy = p.y - cam.camPos.y;
    const dz = p.z - cam.camPos.z;
    // Depth along view direction (-forward)
    const dist = -(dx * cam.forward.x + dy * cam.forward.y + dz * cam.forward.z);
    if (dist < 0.4) return null;
    const rx = dx * cam.right.x + dy * cam.right.y + dz * cam.right.z;
    const ry = dx * cam.up.x + dy * cam.up.y + dz * cam.up.z;
    const inv = cam.focalLen / dist;
    return {
      x: cam.ox + rx * inv,
      y: cam.oy - ry * inv,
      z: -dist, // higher (less negative) = closer
      u,
      v,
    };
  }
  const rel: Vec3 = { x: p.x - center.x, y: p.y - center.y, z: p.z - center.z };
  return {
    x: cam.ox + dot(rel, cam.right) * cam.zoom,
    y: cam.oy - dot(rel, cam.up) * cam.zoom,
    z: dot(rel, cam.forward),
    u,
    v,
  };
}

/* -------------------------------------------------------------------------- */
/* Rasterizer & Drawing Primitives                                            */
/* -------------------------------------------------------------------------- */

function createFrame(width: number, height: number, bg: RtsBackground, lighting: RtsLighting): FrameBuffer {
  const rgba = new Uint8Array(width * height * 4);
  const depth = new Float32Array(width * height).fill(-1e9);

  let topRgb: Rgb;
  let botRgb: Rgb;
  if (bg === 'dark') {
    topRgb = { r: 12, g: 16, b: 24 };
    botRgb = { r: 18, g: 24, b: 36 };
  } else if (bg === 'blueprint') {
    topRgb = { r: 14, g: 34, b: 64 };
    botRgb = { r: 22, g: 52, b: 92 };
  } else if (bg === 'studio') {
    topRgb = { r: 34, g: 40, b: 50 };
    botRgb = { r: 52, g: 60, b: 74 };
  } else if (lighting === 'night') {
    topRgb = { r: 14, g: 20, b: 38 };
    botRgb = { r: 28, g: 38, b: 62 };
  } else if (lighting === 'golden_hour') {
    topRgb = { r: 96, g: 124, b: 176 };
    botRgb = { r: 234, g: 166, b: 112 };
  } else {
    topRgb = { r: 112, g: 164, b: 218 };
    botRgb = { r: 186, g: 214, b: 238 };
  }

  for (let y = 0; y < height; y += 1) {
    const t = y / Math.max(1, height - 1);
    const r = clampByte(topRgb.r * (1 - t) + botRgb.r * t);
    const g = clampByte(topRgb.g * (1 - t) + botRgb.g * t);
    const b = clampByte(topRgb.b * (1 - t) + botRgb.b * t);
    const row = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const i = row + x * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = 255;
    }
  }
  return { width, height, rgba, depth };
}

function drawTexturedTri(
  fb: FrameBuffer,
  a: ScreenVert,
  b: ScreenVert,
  c: ScreenVert,
  face: BoxFaceSpec,
  shade: number,
  edgeDarken: boolean,
  edgeAB: boolean,
  edgeBC: boolean,
  edgeCA: boolean,
  dimmed: boolean,
  highlightGlow: boolean,
  xray: boolean,
): void {
  const area = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  // Screen-space back-face culling (winding is CCW in screen space -> area > 0 or < 0 depending on orientation; accept both if non-opaque/foliage, otherwise check area).
  if (Math.abs(area) < 0.05) return;

  const minX = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x)));
  const maxX = Math.min(fb.width - 1, Math.ceil(Math.max(a.x, b.x, c.x)));
  const minY = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y)));
  const maxY = Math.min(fb.height - 1, Math.ceil(Math.max(a.y, b.y, c.y)));
  if (maxX < minX || maxY < minY) return;

  const invArea = 1 / area;
  const tex = face.tex;
  const tw = tex ? tex.width : 0;
  const th = tex ? tex.height : 0;
  const tint = face.tint;
  const baseAlpha = face.alpha;
  const solidBase: Rgb = dimmed
    ? desaturateDim(face.color)
    : highlightGlow
      ? { r: clampByte(face.color.r * 1.12 + 18), g: clampByte(face.color.g * 1.12 + 12), b: clampByte(face.color.b * 1.05) }
      : face.color;
  const flatR = clampByte((tint ? (solidBase.r * tint.r) / 255 : solidBase.r) * shade);
  const flatG = clampByte((tint ? (solidBase.g * tint.g) / 255 : solidBase.g) * shade);
  const flatB = clampByte((tint ? (solidBase.b * tint.b) / 255 : solidBase.b) * shade);

  for (let y = minY; y <= maxY; y += 1) {
    const py = y + 0.5;
    const rowIdx = y * fb.width;
    for (let x = minX; x <= maxX; x += 1) {
      const px = x + 0.5;
      const w0 = ((b.x - px) * (c.y - py) - (b.y - py) * (c.x - px)) * invArea;
      const w1 = ((c.x - px) * (a.y - py) - (c.y - py) * (a.x - px)) * invArea;
      const w2 = 1 - w0 - w1;
      if (w0 < -0.002 || w1 < -0.002 || w2 < -0.002) continue;

      const z = (w0 * a.z + w1 * b.z + w2 * c.z) + (xray ? 2000 : 0);
      const idx = rowIdx + x;
      const prevZ = fb.depth[idx] ?? -1e9;
      if (baseAlpha >= 250 && z <= prevZ) continue;
      if (baseAlpha < 250 && z < prevZ - 0.02) continue;

      let r = flatR;
      let g = flatG;
      let bCol = flatB;
      let pixAlpha = baseAlpha;

      if (tex !== null) {
        let u = w0 * a.u + w1 * b.u + w2 * c.u;
        let v = w0 * a.v + w1 * b.v + w2 * c.v;
        if (u < 0) u = 0; else if (u > 0.9999) u = 0.9999;
        if (v < 0) v = 0; else if (v > 0.9999) v = 0.9999;
        const tx = Math.floor(u * tw);
        const ty = Math.floor(v * th);
        const si = (ty * tw + tx) * 4;
        const ta = tex.rgba[si + 3] ?? 255;
        if (ta < 64) {
          if (!face.noCutout) continue; // alpha cutout (crops, leaves, flowers, glass frame, ladders)
          r = flatR;
          g = flatG;
          bCol = flatB;
          pixAlpha = baseAlpha;
        } else {
          r = tex.rgba[si] ?? 0;
          g = tex.rgba[si + 1] ?? 0;
          bCol = tex.rgba[si + 2] ?? 0;
          if (tint !== null) {
            r = (r * tint.r) / 255;
            g = (g * tint.g) / 255;
            bCol = (bCol * tint.b) / 255;
          }
          if (dimmed) {
            const lum = 0.3 * r + 0.59 * g + 0.11 * bCol;
            r = (r * 0.25 + lum * 0.75) * 0.42;
            g = (g * 0.25 + lum * 0.75) * 0.42;
            bCol = (bCol * 0.25 + lum * 0.75) * 0.46;
          } else if (highlightGlow) {
            r = r * 1.12 + 16;
            g = g * 1.12 + 10;
            bCol = bCol * 1.05;
          }
          r = clampByte(r * shade);
          g = clampByte(g * shade);
          bCol = clampByte(bCol * shade);
          pixAlpha = face.noCutout ? 255 : (baseAlpha < 250 ? Math.round((ta * baseAlpha) / 255) : ta);
        }
      }

      if (edgeDarken) {
        const isEdge = (edgeBC && w0 < 0.055) || (edgeCA && w1 < 0.055) || (edgeAB && w2 < 0.055);
        if (isEdge) {
          if (highlightGlow) {
            r = 255; g = 216; bCol = 82;
          } else {
            r = clampByte(r * 0.82);
            g = clampByte(g * 0.82);
            bCol = clampByte(bCol * 0.82);
          }
        }
      }

      const di = idx * 4;
      if (pixAlpha >= 245) {
        fb.depth[idx] = z;
        fb.rgba[di] = r;
        fb.rgba[di + 1] = g;
        fb.rgba[di + 2] = bCol;
        fb.rgba[di + 3] = 255;
      } else {
        const al = pixAlpha / 255;
        const inv = 1 - al;
        fb.rgba[di] = clampByte((fb.rgba[di] ?? 0) * inv + r * al);
        fb.rgba[di + 1] = clampByte((fb.rgba[di + 1] ?? 0) * inv + g * al);
        fb.rgba[di + 2] = clampByte((fb.rgba[di + 2] ?? 0) * inv + bCol * al);
        fb.rgba[di + 3] = 255;
      }
    }
  }
}

function draw2DRect(fb: FrameBuffer, x: number, y: number, w: number, h: number, color: Rgb, alpha: number): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(fb.width, Math.ceil(x + w));
  const y1 = Math.min(fb.height, Math.ceil(y + h));
  const a = alpha / 255;
  const inv = 1 - a;
  for (let py = y0; py < y1; py += 1) {
    const row = py * fb.width;
    for (let px = x0; px < x1; px += 1) {
      const i = (row + px) * 4;
      fb.rgba[i] = clampByte((fb.rgba[i] ?? 0) * inv + color.r * a);
      fb.rgba[i + 1] = clampByte((fb.rgba[i + 1] ?? 0) * inv + color.g * a);
      fb.rgba[i + 2] = clampByte((fb.rgba[i + 2] ?? 0) * inv + color.b * a);
      fb.rgba[i + 3] = 255;
    }
  }
}

function draw2DLine(fb: FrameBuffer, x0: number, y0: number, x1: number, y1: number, color: Rgb, alpha = 255, zTest?: number): void {
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return;
  const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
  if (steps > 4000) return;
  const a = alpha / 255;
  const inv = 1 - a;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const px = Math.round(x0 + (x1 - x0) * t);
    const py = Math.round(y0 + (y1 - y0) * t);
    if (px < 0 || px >= fb.width || py < 0 || py >= fb.height) continue;
    const idx = py * fb.width + px;
    if (zTest !== undefined && zTest < (fb.depth[idx] ?? -1e9) - 0.15) continue;
    const di = idx * 4;
    fb.rgba[di] = clampByte((fb.rgba[di] ?? 0) * inv + color.r * a);
    fb.rgba[di + 1] = clampByte((fb.rgba[di + 1] ?? 0) * inv + color.g * a);
    fb.rgba[di + 2] = clampByte((fb.rgba[di + 2] ?? 0) * inv + color.b * a);
    fb.rgba[di + 3] = 255;
  }
}

function draw2DText(fb: FrameBuffer, x: number, y: number, text: string, color: Rgb, scale = 1): void {
  const upper = text.toUpperCase();
  let cx = Math.floor(x);
  for (let i = 0; i < upper.length; i += 1) {
    const glyph = FONT_5X7[upper.charAt(i)] ?? FONT_5X7[' '];
    if (glyph) {
      for (let gy = 0; gy < glyph.length; gy += 1) {
        const line = glyph[gy] ?? '';
        for (let gx = 0; gx < line.length; gx += 1) {
          if (line.charAt(gx) === '1') {
            draw2DRect(fb, cx + gx * scale, y + gy * scale, scale, scale, color, 255);
          }
        }
      }
    }
    cx += 6 * scale;
  }
}

function draw3DLine(
  fb: FrameBuffer,
  p0: Vec3,
  p1: Vec3,
  center: Vec3,
  cam: CameraBasis,
  color: Rgb,
  alpha = 200,
  respectDepth = false,
): void {
  const s0 = projectPoint(p0, center, cam);
  const s1 = projectPoint(p1, center, cam);
  if (!s0 || !s1) return;
  draw2DLine(fb, s0.x, s0.y, s1.x, s1.y, color, alpha, respectDepth ? (s0.z + s1.z) * 0.5 : undefined);
}

/* -------------------------------------------------------------------------- */
/* Box & Entity Rendering                                                     */
/* -------------------------------------------------------------------------- */

function transformBoxCorner(
  local: Vec3,
  box: RenderBox,
  wx: number,
  wy: number,
  wz: number,
): Vec3 {
  let p = local;
  if (box.rot !== undefined && Math.abs(box.rot.deg) > 1e-3) {
    p = rotateLocalPoint(p, box.rot.ox, box.rot.oy, box.rot.oz, box.rot.axis, box.rot.deg);
  }
  if (box.partRotX !== undefined && box.partRotX !== 0) {
    p = rotateLocalPoint(p, 0.5, 0.5, 0.5, 'x', box.partRotX);
  }
  if (box.partRotY !== undefined && box.partRotY !== 0) {
    p = rotateLocalPoint(p, 0.5, 0.5, 0.5, 'y', -box.partRotY);
  }
  return { x: wx + p.x, y: wy + p.y, z: wz + p.z };
}

function rotatedUvCorners(uv: readonly [number, number, number, number], rot: number): readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] {
  const [u0, v0, u1, v1] = uv;
  const c0: readonly [number, number] = [u0, v0];
  const c1: readonly [number, number] = [u1, v0];
  const c2: readonly [number, number] = [u1, v1];
  const c3: readonly [number, number] = [u0, v1];
  const corners = [c0, c1, c2, c3] as const;
  const shift = (((Math.round(rot / 90) % 4) + 4) % 4);
  return [
    corners[shift % 4] ?? c0,
    corners[(shift + 1) % 4] ?? c1,
    corners[(shift + 2) % 4] ?? c2,
    corners[(shift + 3) % 4] ?? c3,
  ];
}

interface LightingConfig {
  readonly sunDir: Vec3;
  readonly ambient: number;
  readonly diffuse: number;
}

function resolveLighting(mode: RtsLighting): LightingConfig {
  switch (mode) {
    case 'noon':
      return { sunDir: normalizeVec3({ x: -0.25, y: 0.94, z: -0.22 }), ambient: 0.58, diffuse: 0.48 };
    case 'golden_hour':
      return { sunDir: normalizeVec3({ x: -0.78, y: 0.46, z: -0.42 }), ambient: 0.46, diffuse: 0.62 };
    case 'night':
      return { sunDir: normalizeVec3({ x: -0.35, y: 0.85, z: 0.35 }), ambient: 0.30, diffuse: 0.34 };
    case 'flat':
      return { sunDir: normalizeVec3({ x: 0, y: 1, z: 0 }), ambient: 0.92, diffuse: 0.12 };
    case 'studio':
      return { sunDir: normalizeVec3({ x: -0.48, y: 0.78, z: -0.38 }), ambient: 0.62, diffuse: 0.44 };
    case 'day':
    default:
      return { sunDir: normalizeVec3({ x: -0.52, y: 0.76, z: -0.38 }), ambient: 0.52, diffuse: 0.52 };
  }
}

function drawRenderBox(
  fb: FrameBuffer,
  box: RenderBox,
  wx: number,
  wy: number,
  wz: number,
  center: Vec3,
  cam: CameraBasis,
  light: LightingConfig,
  aoFactor: number,
  inShadow: boolean,
  edgeDarken: boolean,
  dimmed: boolean,
  highlightGlow: boolean,
  xray: boolean,
  neighborOpaque?: {
    readonly up: boolean;
    readonly down: boolean;
    readonly north: boolean;
    readonly south: boolean;
    readonly east: boolean;
    readonly west: boolean;
  },
): void {
  const { x0, y0, z0, x1, y1, z1 } = box;
  const faceDefs: readonly {
    readonly dir: FaceDir;
    readonly corners: readonly [Vec3, Vec3, Vec3, Vec3];
    readonly normal: Vec3;
    readonly skip: boolean;
  }[] = [
    {
      dir: 'up',
      corners: [{ x: x0, y: y1, z: z0 }, { x: x1, y: y1, z: z0 }, { x: x1, y: y1, z: z1 }, { x: x0, y: y1, z: z1 }],
      normal: { x: 0, y: 1, z: 0 },
      skip: Boolean(box.isFullCube && neighborOpaque?.up === true),
    },
    {
      dir: 'down',
      corners: [{ x: x0, y: y0, z: z1 }, { x: x1, y: y0, z: z1 }, { x: x1, y: y0, z: z0 }, { x: x0, y: y0, z: z0 }],
      normal: { x: 0, y: -1, z: 0 },
      skip: Boolean(box.isFullCube && neighborOpaque?.down === true),
    },
    {
      dir: 'north',
      corners: [{ x: x1, y: y1, z: z0 }, { x: x0, y: y1, z: z0 }, { x: x0, y: y0, z: z0 }, { x: x1, y: y0, z: z0 }],
      normal: { x: 0, y: 0, z: -1 },
      skip: Boolean(box.isFullCube && neighborOpaque?.north === true),
    },
    {
      dir: 'south',
      corners: [{ x: x0, y: y1, z: z1 }, { x: x1, y: y1, z: z1 }, { x: x1, y: y0, z: z1 }, { x: x0, y: y0, z: z1 }],
      normal: { x: 0, y: 0, z: 1 },
      skip: Boolean(box.isFullCube && neighborOpaque?.south === true),
    },
    {
      dir: 'east',
      corners: [{ x: x1, y: y1, z: z1 }, { x: x1, y: y1, z: z0 }, { x: x1, y: y0, z: z0 }, { x: x1, y: y0, z: z1 }],
      normal: { x: 1, y: 0, z: 0 },
      skip: Boolean(box.isFullCube && neighborOpaque?.east === true),
    },
    {
      dir: 'west',
      corners: [{ x: x0, y: y1, z: z0 }, { x: x0, y: y1, z: z1 }, { x: x0, y: y0, z: z1 }, { x: x0, y: y0, z: z0 }],
      normal: { x: -1, y: 0, z: 0 },
      skip: Boolean(box.isFullCube && neighborOpaque?.west === true),
    },
  ];

  for (const fd of faceDefs) {
    if (fd.skip) continue;
    const fSpec = box.faces[fd.dir];
    if (!fSpec) continue;

    // Transform world normal for rotated boxes to compute back-face & sun shading.
    let nrm = fd.normal;
    if (box.rot !== undefined && Math.abs(box.rot.deg) > 1e-3) {
      nrm = rotateLocalPoint(nrm, 0, 0, 0, box.rot.axis, box.rot.deg);
    }
    if (box.partRotX !== undefined && box.partRotX !== 0) {
      nrm = rotateLocalPoint(nrm, 0, 0, 0, 'x', box.partRotX);
    }
    if (box.partRotY !== undefined && box.partRotY !== 0) {
      nrm = rotateLocalPoint(nrm, 0, 0, 0, 'y', -box.partRotY);
    }

    // Back-face cull opaque faces pointing away from camera.
    const worldCenter = transformBoxCorner(
      {
        x: (fd.corners[0].x + fd.corners[2].x) * 0.5,
        y: (fd.corners[0].y + fd.corners[2].y) * 0.5,
        z: (fd.corners[0].z + fd.corners[2].z) * 0.5,
      },
      box,
      wx,
      wy,
      wz,
    );
    const toCam: Vec3 = cam.projection === 'perspective'
      ? { x: cam.camPos.x - worldCenter.x, y: cam.camPos.y - worldCenter.y, z: cam.camPos.z - worldCenter.z }
      : cam.forward;
    if (fSpec.alpha >= 250 && dot(nrm, toCam) < -0.02) continue;

    const uvs = rotatedUvCorners(fSpec.uv, fSpec.rot);
    const s0 = projectPoint(transformBoxCorner(fd.corners[0], box, wx, wy, wz), center, cam, uvs[0][0], uvs[0][1]);
    const s1 = projectPoint(transformBoxCorner(fd.corners[1], box, wx, wy, wz), center, cam, uvs[1][0], uvs[1][1]);
    const s2 = projectPoint(transformBoxCorner(fd.corners[2], box, wx, wy, wz), center, cam, uvs[2][0], uvs[2][1]);
    const s3 = projectPoint(transformBoxCorner(fd.corners[3], box, wx, wy, wz), center, cam, uvs[3][0], uvs[3][1]);
    if (!s0 || !s1 || !s2 || !s3) continue;

    const sunDot = Math.max(0, dot(nrm, light.sunDir));
    const shadowMul = inShadow && !fSpec.emissive ? 0.72 : 1.0;
    const shade = fSpec.emissive
      ? 1.15
      : Math.max(0.28, Math.min(1.22, (light.ambient + sunDot * light.diffuse * shadowMul) * aoFactor));

    drawTexturedTri(fb, s0, s1, s2, fSpec, shade, edgeDarken, true, true, false, dimmed, highlightGlow, xray);
    drawTexturedTri(fb, s0, s2, s3, fSpec, shade, edgeDarken, false, true, true, dimmed, highlightGlow, xray);
  }
}

function drawEntity3D(
  fb: FrameBuffer,
  ent: StoredVoxelEntity,
  center: Vec3,
  cam: CameraBasis,
  light: LightingConfig,
  showLabel: boolean,
  isSelf: boolean,
): void {
  const ex = ent.x;
  const ey = ent.y;
  const ez = ent.z;
  const nameLow = ent.name.toLowerCase();
  const typeLow = ent.type.toLowerCase();

  let ringColor: Rgb = { r: 74, g: 222, b: 128 };
  let bodyColor: Rgb = { r: 162, g: 142, b: 118 };
  let headColor: Rgb = { r: 228, g: 196, b: 162 };
  let silhouette: 'humanoid' | 'quadruped' | 'creeper' | 'spider' | 'item' | 'vehicle' = 'humanoid';

  if (isSelf) {
    ringColor = { r: 34, g: 211, b: 238 };
    bodyColor = { r: 224, g: 56, b: 56 };
    headColor = { r: 245, g: 214, b: 176 };
  } else if (ent.isPlayer) {
    ringColor = { r: 52, g: 211, b: 153 };
    bodyColor = { r: 56, g: 142, b: 228 };
    headColor = { r: 245, g: 214, b: 176 };
  } else if (ent.isHostile) {
    ringColor = { r: 239, g: 68, b: 68 };
    if (nameLow.includes('creeper')) {
      silhouette = 'creeper';
      bodyColor = { r: 74, g: 176, b: 74 };
      headColor = { r: 86, g: 194, b: 86 };
    } else if (nameLow.includes('spider')) {
      silhouette = 'spider';
      bodyColor = { r: 56, g: 48, b: 54 };
      headColor = { r: 168, g: 38, b: 38 };
    } else if (nameLow.includes('skeleton') || nameLow.includes('stray')) {
      bodyColor = { r: 204, g: 204, b: 198 };
      headColor = { r: 222, g: 222, b: 216 };
    } else {
      bodyColor = { r: 62, g: 122, b: 78 };
      headColor = { r: 88, g: 148, b: 84 };
    }
  } else if (typeLow === 'item' || nameLow === 'item') {
    silhouette = 'item';
    ringColor = { r: 250, g: 204, b: 21 };
    bodyColor = { r: 245, g: 196, b: 62 };
  } else if (/minecart|boat|contraption|carriage/i.test(nameLow)) {
    silhouette = 'vehicle';
    ringColor = { r: 245, g: 158, b: 11 };
    bodyColor = { r: 128, g: 136, b: 148 };
    headColor = { r: 194, g: 154, b: 78 };
  } else if (/cow|pig|sheep|horse|donkey|wolf|cat|fox|goat|llama|deer|bear|boar|hamster|rabbit/i.test(nameLow)) {
    silhouette = 'quadruped';
    ringColor = { r: 134, g: 239, b: 172 };
    if (nameLow.includes('pig')) { bodyColor = { r: 232, g: 158, b: 166 }; headColor = bodyColor; }
    else if (nameLow.includes('sheep')) { bodyColor = { r: 234, g: 232, b: 224 }; headColor = { r: 212, g: 186, b: 164 }; }
    else if (nameLow.includes('cow')) { bodyColor = { r: 96, g: 68, b: 50 }; headColor = { r: 124, g: 94, b: 74 }; }
    else { bodyColor = { r: 164, g: 126, b: 88 }; headColor = { r: 182, g: 144, b: 102 }; }
  } else {
    // Villager / maid / passive humanoid
    ringColor = { r: 167, g: 139, b: 250 };
    bodyColor = { r: 146, g: 96, b: 168 };
    headColor = { r: 242, g: 212, b: 186 };
  }

  // Ground RTS selection ring
  const ringR = silhouette === 'vehicle' ? 0.85 : silhouette === 'item' ? 0.32 : 0.52;
  const segs = 12;
  for (let i = 0; i < segs; i += 1) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    draw3DLine(
      fb,
      { x: ex + Math.cos(a0) * ringR, y: ey + 0.05, z: ez + Math.sin(a0) * ringR },
      { x: ex + Math.cos(a1) * ringR, y: ey + 0.05, z: ez + Math.sin(a1) * ringR },
      center,
      cam,
      ringColor,
      210,
      false,
    );
  }

  const drawPart = (dx0: number, dy0: number, dz0: number, dx1: number, dy1: number, dz1: number, c: Rgb): void => {
    const box: RenderBox = {
      x0: dx0, y0: dy0, z0: dz0, x1: dx1, y1: dy1, z1: dz1,
      faces: makeAllFaces(null, c),
    };
    drawRenderBox(fb, box, ex, ey, ez, center, cam, light, 1, false, false, false, false, false);
  };

  if (silhouette === 'item') {
    drawPart(-0.16, 0.14, -0.16, 0.16, 0.46, 0.16, bodyColor);
  } else if (silhouette === 'vehicle') {
    drawPart(-0.48, 0.08, -0.48, 0.48, 0.62, 0.48, bodyColor);
    drawPart(-0.36, 0.62, -0.36, 0.36, 0.78, 0.36, headColor);
  } else if (silhouette === 'spider') {
    drawPart(-0.55, 0.12, -0.45, 0.55, 0.58, 0.45, bodyColor);
    drawPart(-0.22, 0.20, -0.62, 0.22, 0.56, -0.36, headColor);
  } else if (silhouette === 'quadruped') {
    drawPart(-0.36, 0.38, -0.52, 0.36, 1.02, 0.52, bodyColor);
    drawPart(-0.24, 0.68, -0.78, 0.24, 1.18, -0.42, headColor);
    drawPart(-0.32, 0, -0.42, -0.14, 0.40, -0.24, scaleRgb(bodyColor, 0.75));
    drawPart(0.14, 0, -0.42, 0.32, 0.40, -0.24, scaleRgb(bodyColor, 0.75));
    drawPart(-0.32, 0, 0.24, -0.14, 0.40, 0.42, scaleRgb(bodyColor, 0.75));
    drawPart(0.14, 0, 0.24, 0.32, 0.40, 0.42, scaleRgb(bodyColor, 0.75));
  } else if (silhouette === 'creeper') {
    drawPart(-0.24, 0, -0.24, 0.24, 1.25, 0.24, bodyColor);
    drawPart(-0.28, 1.25, -0.28, 0.28, 1.78, 0.28, headColor);
  } else {
    // Humanoid (self / player / hostile / villager / maid)
    drawPart(-0.22, 0, -0.16, 0.22, 0.74, 0.16, scaleRgb(bodyColor, 0.72));
    drawPart(-0.28, 0.74, -0.18, 0.28, 1.42, 0.18, bodyColor);
    drawPart(-0.25, 1.42, -0.25, 0.25, 1.92, 0.25, headColor);
  }

  // Self facing indicator + vertical beacon
  if (isSelf || ent.isHostile || ent.isPlayer) {
    drawPart(-0.07, 2.15, -0.07, 0.07, 3.6, 0.07, ringColor);
  }

  if (showLabel && silhouette !== 'item') {
    const topPt = projectPoint({ x: ex, y: ey + (silhouette === 'quadruped' ? 1.5 : 2.35), z: ez }, center, cam);
    if (topPt && topPt.x > 16 && topPt.x < fb.width - 60 && topPt.y > 32 && topPt.y < fb.height - 20) {
      const tag = ent.name.replace(/^minecraft:/, '').slice(0, 14);
      const tw = tag.length * 6 + 6;
      draw2DRect(fb, topPt.x - tw / 2, topPt.y - 12, tw, 11, { r: 10, g: 14, b: 22 }, 195);
      draw2DText(fb, topPt.x - tw / 2 + 3, topPt.y - 10, tag, ringColor, 1);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Overlays: World Grid, 3D Zones, Compass, Scale Bar, HUD                    */
/* -------------------------------------------------------------------------- */

function drawGroundGrid(
  fb: FrameBuffer,
  bounds: Bounds3D,
  gridY: number,
  step: number,
  center: Vec3,
  cam: CameraBasis,
  showCoords: boolean,
): void {
  const s = Math.max(2, Math.round(step));
  const minX = Math.ceil(bounds.min.x / s) * s;
  const maxX = Math.floor(bounds.max.x / s) * s;
  const minZ = Math.ceil(bounds.min.z / s) * s;
  const maxZ = Math.floor(bounds.max.z / s) * s;

  for (let x = minX; x <= maxX; x += s) {
    const isChunk = x % 16 === 0;
    draw3DLine(
      fb,
      { x, y: gridY, z: bounds.min.z },
      { x, y: gridY, z: bounds.max.z },
      center,
      cam,
      isChunk ? { r: 56, g: 189, b: 248 } : { r: 226, g: 232, b: 240 },
      isChunk ? 115 : 55,
      true,
    );
    if (showCoords && isChunk) {
      const pt = projectPoint({ x, y: gridY + 0.2, z: bounds.max.z }, center, cam);
      if (pt && pt.x > 20 && pt.x < fb.width - 40 && pt.y > 32 && pt.y < fb.height - 20) {
        const lbl = `X${String(x)}`;
        draw2DRect(fb, pt.x - 12, pt.y - 5, lbl.length * 6 + 4, 10, { r: 10, g: 15, b: 24 }, 185);
        draw2DText(fb, pt.x - 10, pt.y - 3, lbl, { r: 125, g: 211, b: 252 }, 1);
      }
    }
  }
  for (let z = minZ; z <= maxZ; z += s) {
    const isChunk = z % 16 === 0;
    draw3DLine(
      fb,
      { x: bounds.min.x, y: gridY, z },
      { x: bounds.max.x, y: gridY, z },
      center,
      cam,
      isChunk ? { r: 56, g: 189, b: 248 } : { r: 226, g: 232, b: 240 },
      isChunk ? 115 : 55,
      true,
    );
    if (showCoords && isChunk) {
      const pt = projectPoint({ x: bounds.min.x, y: gridY + 0.2, z }, center, cam);
      if (pt && pt.x > 20 && pt.x < fb.width - 40 && pt.y > 32 && pt.y < fb.height - 20) {
        const lbl = `Z${String(z)}`;
        draw2DRect(fb, pt.x - 12, pt.y - 5, lbl.length * 6 + 4, 10, { r: 10, g: 15, b: 24 }, 185);
        draw2DText(fb, pt.x - 10, pt.y - 3, lbl, { r: 125, g: 211, b: 252 }, 1);
      }
    }
  }
}

function drawZoneBoxes(
  fb: FrameBuffer,
  zones: readonly RtsZoneOverlay[],
  viewBounds: Bounds3D,
  center: Vec3,
  cam: CameraBasis,
): void {
  for (const z of zones) {
    const b = z.bounds;
    if (b.max.x < viewBounds.min.x || b.min.x > viewBounds.max.x || b.max.z < viewBounds.min.z || b.min.z > viewBounds.max.z) {
      continue;
    }
    const color: Rgb = z.kind === 'mine'
      ? { r: 245, g: 158, b: 11 }
      : z.kind === 'player_build' || z.kind === 'protected'
        ? { r: 244, g: 63, b: 94 }
        : z.kind === 'farm'
          ? { r: 132, g: 204, b: 22 }
          : { r: 14, g: 165, b: 233 };

    const y0 = Math.max(viewBounds.min.y, b.min.y);
    const y1 = Math.min(viewBounds.max.y, Math.max(y0 + 3, b.max.y));
    const corners0: Vec3[] = [
      { x: b.min.x, y: y0, z: b.min.z },
      { x: b.max.x + 1, y: y0, z: b.min.z },
      { x: b.max.x + 1, y: y0, z: b.max.z + 1 },
      { x: b.min.x, y: y0, z: b.max.z + 1 },
    ];
    const corners1: Vec3[] = corners0.map((c) => ({ ...c, y: y1 }));
    for (let i = 0; i < 4; i += 1) {
      const next = (i + 1) % 4;
      const a0 = corners0[i];
      const b0 = corners0[next];
      const a1 = corners1[i];
      const b1 = corners1[next];
      if (!a0 || !b0 || !a1 || !b1) continue;
      draw3DLine(fb, a0, b0, center, cam, color, 200, false);
      draw3DLine(fb, a1, b1, center, cam, color, 150, false);
      draw3DLine(fb, a0, a1, center, cam, color, 140, false);
    }
  }
}

function drawRtsCompass(fb: FrameBuffer, yawDeg: number, topOffset: number): void {
  const cx = fb.width - 38;
  const cy = topOffset + 38;
  const r = 22;
  draw2DRect(fb, cx - r - 6, cy - r - 6, (r + 6) * 2, (r + 6) * 2, { r: 10, g: 15, b: 24 }, 195);
  // Project world North (0,0,-1) and East (1,0,0) into screen plane using camera yaw.
  const rad = (yawDeg * Math.PI) / 180;
  // Right = (cos(yaw), 0, -sin(yaw)), Screen-Up projected to XZ ~ (-sin(yaw), 0, -cos(yaw))
  const northX = Math.sin(rad);
  const northY = -Math.cos(rad);
  const eastX = Math.cos(rad);
  const eastY = Math.sin(rad);
  draw2DLine(fb, cx, cy, cx + northX * (r - 4), cy + northY * (r - 4), { r: 248, g: 113, b: 113 }, 255);
  draw2DLine(fb, cx, cy, cx - northX * (r - 8), cy - northY * (r - 8), { r: 148, g: 163, b: 184 }, 210);
  draw2DLine(fb, cx, cy, cx + eastX * (r - 6), cy + eastY * (r - 6), { r: 56, g: 189, b: 248 }, 230);
  draw2DText(fb, cx + northX * (r + 1) - 3, cy + northY * (r + 1) - 3, 'N', { r: 248, g: 113, b: 113 }, 1);
  draw2DText(fb, cx + eastX * (r + 1) - 3, cy + eastY * (r + 1) - 3, 'E', { r: 56, g: 189, b: 248 }, 1);
}

function drawRtsScaleBar(fb: FrameBuffer, pxPerBlock: number): void {
  if (!Number.isFinite(pxPerBlock) || pxPerBlock <= 0.1 || pxPerBlock > 160) return;
  const choices = [1, 2, 4, 8, 16, 32, 64];
  let blocks = 8;
  for (const c of choices) {
    const px = c * pxPerBlock;
    if (px >= 42 && px <= 160) {
      blocks = c;
      break;
    }
    if (px < 42) blocks = c;
  }
  const barPx = Math.max(24, Math.min(180, Math.round(blocks * pxPerBlock)));
  const x0 = 14;
  const y0 = fb.height - 26;
  const label = `${String(blocks)}B`;
  draw2DRect(fb, x0 - 4, y0 - 12, Math.max(barPx + 14, label.length * 6 + 14), 24, { r: 10, g: 15, b: 24 }, 200);
  draw2DText(fb, x0 + 2, y0 - 9, label, { r: 226, g: 232, b: 240 }, 1);
  draw2DRect(fb, x0 + 2, y0 + 2, Math.floor(barPx / 2), 4, { r: 56, g: 189, b: 248 }, 255);
  draw2DRect(fb, x0 + 2 + Math.floor(barPx / 2), y0 + 2, Math.ceil(barPx / 2), 4, { r: 226, g: 232, b: 240 }, 255);
}

/* -------------------------------------------------------------------------- */
/* Preset Resolution & Panel Render                                           */
/* -------------------------------------------------------------------------- */

interface PresetDefaults {
  readonly yaw: number;
  readonly pitch: number;
  readonly projection: RtsProjection;
  readonly zoomMul: number;
  readonly lighting?: RtsLighting;
}

const PRESET_DEFAULTS: Readonly<Record<RtsPreset, PresetDefaults>> = {
  rts_se: { yaw: 45, pitch: 38, projection: 'isometric', zoomMul: 1.0 },
  rts_sw: { yaw: 315, pitch: 38, projection: 'isometric', zoomMul: 1.0 },
  rts_ne: { yaw: 135, pitch: 38, projection: 'isometric', zoomMul: 1.0 },
  rts_nw: { yaw: 225, pitch: 38, projection: 'isometric', zoomMul: 1.0 },
  top_down: { yaw: 0, pitch: 87, projection: 'isometric', zoomMul: 1.0 },
  front_n: { yaw: 180, pitch: 12, projection: 'isometric', zoomMul: 1.05 },
  front_s: { yaw: 0, pitch: 12, projection: 'isometric', zoomMul: 1.05 },
  front_e: { yaw: 90, pitch: 12, projection: 'isometric', zoomMul: 1.05 },
  front_w: { yaw: 270, pitch: 12, projection: 'isometric', zoomMul: 1.05 },
  low_hero: { yaw: 38, pitch: 18, projection: 'perspective', zoomMul: 1.15 },
  cinematic: { yaw: 52, pitch: 24, projection: 'perspective', zoomMul: 1.1, lighting: 'golden_hour' },
  factory_inspect: { yaw: 45, pitch: 34, projection: 'isometric', zoomMul: 1.35, lighting: 'studio' },
  underground: { yaw: 40, pitch: 44, projection: 'isometric', zoomMul: 1.1, lighting: 'studio' },
  orbit_quad: { yaw: 45, pitch: 38, projection: 'isometric', zoomMul: 1.0 },
  diagnostic_quad: { yaw: 45, pitch: 32, projection: 'isometric', zoomMul: 1.0 },
};

interface PreparedVoxel {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly boxes: readonly RenderBox[];
  readonly isFullCube: boolean;
  readonly translucent: boolean;
  readonly dimmed: boolean;
  readonly highlighted: boolean;
  readonly xray: boolean;
  readonly textured: boolean;
}

interface PreparedScene {
  readonly opaque: readonly PreparedVoxel[];
  readonly translucent: readonly PreparedVoxel[];
  readonly opaqueLookup: ReadonlySet<string>;
  readonly topHeightMap: ReadonlyMap<string, number>;
  readonly culledCount: number;
  readonly texturedBlocks: number;
}

function voxelKey(x: number, y: number, z: number): string {
  return `${String(x)},${String(y)},${String(z)}`;
}

function colKey(x: number, z: number): string {
  return `${String(x)},${String(z)}`;
}

function prepareVoxels(scene: RtsSceneData, options: RenderRtsOptions): PreparedScene {
  const hideMatchers = compileBlockMatchers(options.hideBlocks);
  const onlyMatchers = compileBlockMatchers(options.onlyBlocks);
  const highlightMatchers = compileBlockMatchers(options.highlightBlocks);
  const xrayMatchers = compileBlockMatchers(options.xrayBlocks);
  const hasHighlight = highlightMatchers.length > 0;
  const cache = options.assetCache ?? null;
  const useTextures = options.useTextures !== false;
  const waterOpacity = clampNum(options.waterOpacity, 0, 1, 0.58);
  const waterAlpha = clampByte(waterOpacity * 255);

  const hideLeaves = options.hideLeaves === true || options.hideTrees === true;
  const hideTrees = options.hideTrees === true;
  const hideWater = options.hideWater === true || waterOpacity <= 0.01;
  const hideFoliage = options.hideFoliage === true;
  const structuresOnly = options.structuresOnly === true;
  const hideRoof = options.hideRoof === true;
  const cutawayY = options.cutawayY ?? null;

  // Build column max-Y map first if `hideRoof` or `surfaceOnly` or `shadows` is enabled.
  const columnMaxY = new Map<string, number>();
  const columnRoofY = new Map<string, number>();
  for (const [vx, vy, vz, pi] of scene.voxels) {
    const pe = scene.palette[pi];
    if (!pe || (cutawayY !== null && vy > cutawayY)) continue;
    const ck = colKey(vx, vz);
    const prev = columnMaxY.get(ck);
    if (prev === undefined || vy > prev) columnMaxY.set(ck, vy);
    if (hideRoof && isRoofCandidate(pe.name)) {
      const prevR = columnRoofY.get(ck);
      if (prevR === undefined || vy > prevR) columnRoofY.set(ck, vy);
    }
  }

  // First pass: filter voxels & build full-cube occlusion set.
  const surviving: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly pe: StoredPaletteEntry;
    readonly dimmed: boolean;
    readonly highlighted: boolean;
    readonly xray: boolean;
  }[] = [];
  const opaqueLookup = new Set<string>();
  const visibleTopHeight = new Map<string, number>();
  let culledCount = 0;

  for (const [vx, vy, vz, pi] of scene.voxels) {
    const pe = scene.palette[pi];
    if (!pe?.name) continue;
    const name = pe.name;

    if (cutawayY !== null && vy > cutawayY) { culledCount += 1; continue; }
    if (options.sliceAxis !== undefined) {
      const coord = options.sliceAxis === 'x' ? vx : options.sliceAxis === 'y' ? vy : vz;
      if (options.sliceMin !== undefined && coord < options.sliceMin) { culledCount += 1; continue; }
      if (options.sliceMax !== undefined && coord > options.sliceMax) { culledCount += 1; continue; }
    }
    if (hideLeaves && isLeavesBlock(name)) { culledCount += 1; continue; }
    if (hideTrees && isLogBlock(name)) { culledCount += 1; continue; }
    if (hideWater && isWaterBlock(name)) { culledCount += 1; continue; }
    if (hideFoliage && isFoliageBlock(name)) { culledCount += 1; continue; }
    if (structuresOnly && isNaturalTerrainBlock(name)) { culledCount += 1; continue; }
    if (onlyMatchers.length > 0 && !matchesAny(name, onlyMatchers)) { culledCount += 1; continue; }
    if (hideMatchers.length > 0 && matchesAny(name, hideMatchers)) { culledCount += 1; continue; }
    if (hideRoof && isRoofCandidate(name)) {
      const roofTop = columnRoofY.get(colKey(vx, vz));
      if (roofTop !== undefined && vy >= roofTop - 2 && vy >= scene.center.y + 2) {
        culledCount += 1;
        continue;
      }
    }
    if (options.surfaceOnly === true) {
      const top = columnMaxY.get(colKey(vx, vz));
      if (top !== undefined && vy < top - 3) { culledCount += 1; continue; }
    }

    const highlighted = hasHighlight && matchesAny(name, highlightMatchers);
    const dimmed = hasHighlight && !highlighted;
    const xray = xrayMatchers.length > 0 && matchesAny(name, xrayMatchers);

    surviving.push({ x: vx, y: vy, z: vz, pe, dimmed, highlighted, xray });
    if (!isSeeThroughBlock(name)) {
      opaqueLookup.add(voxelKey(vx, vy, vz));
    }
    const ck = colKey(vx, vz);
    const prevTop = visibleTopHeight.get(ck);
    if (prevTop === undefined || vy > prevTop) visibleTopHeight.set(ck, vy);
  }

  // Second pass: resolve geometry per palette entry (cached per palette index!) & skip fully occluded interior cubes.
  const spanXZ = Math.max(scene.bounds.max.x - scene.bounds.min.x, scene.bounds.max.z - scene.bounds.min.z);
  const simplifyCreate = spanXZ > 110;
  const boxesByPalette = new Map<string, { readonly boxes: readonly RenderBox[]; readonly textured: boolean }>();

  const resolvePaletteBoxes = (pe: StoredPaletteEntry): { readonly boxes: readonly RenderBox[]; readonly textured: boolean } => {
    const stateInfo = pe.stateId !== undefined && cache !== null ? cache.getStateInfo(pe.stateId) : null;
    const blockName = stateInfo?.block ?? pe.name;
    const props: Readonly<Record<string, string>> = {
      ...(pe.props ?? {}),
      ...(stateInfo?.properties ?? {}),
    };
    const cacheKey = stateInfo?.stateKey
      ?? `${blockName}[${Object.entries(props).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(',')}]`;
    const cached = boxesByPalette.get(cacheKey);
    if (cached !== undefined) return cached;

    let boxes: RenderBox[] | null = null;
    if (!simplifyCreate) {
      boxes = buildCreateMachineryBoxes(blockName, props, cache, useTextures);
    }
    const shortName = blockName.toLowerCase().replace(/^minecraft:/, '');
    if (boxes === null && (shortName === 'chest' || shortName === 'trapped_chest')) {
      boxes = buildProceduralFallbackBoxes(blockName, props, cache, useTextures, waterAlpha);
    }
    if (boxes === null && cache !== null) {
      const model = cache.getModel(cacheKey) ?? cache.getModel(blockName);
      if (model !== null) {
        boxes = buildModelBoxes(model, blockName, cache, useTextures, waterAlpha);
      }
    }
    boxes ??= buildProceduralFallbackBoxes(blockName, props, cache, useTextures, waterAlpha);
    const textured = boxes.some((b) => Object.values(b.faces).some((f) => f.tex !== null));
    const res = { boxes, textured };
    boxesByPalette.set(cacheKey, res);
    return res;
  };

  const opaque: PreparedVoxel[] = [];
  const translucent: PreparedVoxel[] = [];
  let texturedBlocks = 0;

  for (const s of surviving) {
    const isFullOpaque = opaqueLookup.has(voxelKey(s.x, s.y, s.z));
    if (isFullOpaque && !s.xray) {
      const buried = opaqueLookup.has(voxelKey(s.x + 1, s.y, s.z))
        && opaqueLookup.has(voxelKey(s.x - 1, s.y, s.z))
        && opaqueLookup.has(voxelKey(s.x, s.y + 1, s.z))
        && opaqueLookup.has(voxelKey(s.x, s.y - 1, s.z))
        && opaqueLookup.has(voxelKey(s.x, s.y, s.z + 1))
        && opaqueLookup.has(voxelKey(s.x, s.y, s.z - 1));
      if (buried) {
        culledCount += 1;
        continue;
      }
    }
    const resolved = resolvePaletteBoxes(s.pe);
    if (resolved.textured) texturedBlocks += 1;
    const isTrans = resolved.boxes.some((b) => b.translucent === true);
    const pv: PreparedVoxel = {
      x: s.x,
      y: s.y,
      z: s.z,
      boxes: resolved.boxes,
      isFullCube: isFullOpaque && resolved.boxes.length === 1 && resolved.boxes[0]?.isFullCube === true,
      translucent: isTrans,
      dimmed: s.dimmed,
      highlighted: s.highlighted,
      xray: s.xray,
      textured: resolved.textured,
    };
    if (isTrans) translucent.push(pv);
    else opaque.push(pv);
  }

  return {
    opaque,
    translucent,
    opaqueLookup,
    topHeightMap: visibleTopHeight,
    culledCount,
    texturedBlocks,
  };
}

function renderRtsPanel(
  fb: FrameBuffer,
  region: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  scene: RtsSceneData,
  prepared: PreparedScene,
  panelView: {
    readonly yaw: number;
    readonly pitch: number;
    readonly zoomMul: number;
    readonly projection: RtsProjection;
    readonly fov: number;
    readonly label: string;
    readonly cutawayOverride?: number | null;
  },
  options: RenderRtsOptions,
): { readonly renderedVoxels: number; readonly renderedEntities: number; readonly pxPerBlock: number; readonly actualZoom: number } {
  const lightingMode: RtsLighting = options.lighting ?? 'day';
  const bgMode: RtsBackground = options.background ?? 'sky';
  const light = resolveLighting(lightingMode);
  const sub = createFrame(region.w, region.h, bgMode, lightingMode);

  const center: Vec3 = options.center ?? scene.center;
  const spanX = Math.max(4, scene.bounds.max.x - scene.bounds.min.x + 1);
  const spanZ = Math.max(4, scene.bounds.max.z - scene.bounds.min.z + 1);
  const spanY = Math.max(4, scene.bounds.max.y - scene.bounds.min.y + 1);
  const span = Math.max(spanX, spanZ, spanY * 0.9);
  const basePpb = Math.min(region.w, region.h) / (span * 1.18);
  // Legacy HTTP drone zoom is absolute and historically unbounded; accept
  // positive finite scales to a numerical safety ceiling, not the MCP schema cap.
  const absolute = options.pixelsPerBlock;
  const pxPerBlock = absolute !== undefined && Number.isFinite(absolute) && absolute > 0
    ? Math.min(1_000_000, absolute) : basePpb * panelView.zoomMul;
  const cam = buildCamera(
    center,
    panelView.yaw,
    panelView.pitch,
    panelView.projection === 'perspective' ? panelView.zoomMul : pxPerBlock,
    panelView.projection,
    panelView.fov,
    span,
    region.w,
    region.h,
  );

  const enableAo = options.ambientOcclusion !== false;
  const enableShadows = options.shadows ?? (span <= 56 && lightingMode !== 'flat');
  const edgeDarken = options.blockEdges === true;
  const cutY = panelView.cutawayOverride !== undefined ? panelView.cutawayOverride : null;

  let renderedVoxels = 0;

  // Render opaque voxels.
  for (const v of prepared.opaque) {
    if (cutY !== null && v.y > cutY) continue;
    renderedVoxels += 1;

    let aoFactor = 1.0;
    if (enableAo) {
      let occ = 0;
      if (prepared.opaqueLookup.has(voxelKey(v.x - 1, v.y + 1, v.z))) occ += 1;
      if (prepared.opaqueLookup.has(voxelKey(v.x + 1, v.y + 1, v.z))) occ += 1;
      if (prepared.opaqueLookup.has(voxelKey(v.x, v.y + 1, v.z - 1))) occ += 1;
      if (prepared.opaqueLookup.has(voxelKey(v.x, v.y + 1, v.z + 1))) occ += 1;
      aoFactor = 1.0 - occ * 0.055;
    }

    let inShadow = false;
    if (enableShadows) {
      // Quick directional column height shadow probe toward the sun (NW by default).
      const stepX = light.sunDir.x >= 0 ? 1 : -1;
      const stepZ = light.sunDir.z >= 0 ? 1 : -1;
      for (let d = 1; d <= 6; d += 1) {
        const sx = v.x + stepX * d;
        const sz = v.z + stepZ * d;
        const topH = prepared.topHeightMap.get(colKey(sx, sz));
        if (topH !== undefined && topH >= v.y + Math.ceil(d * 1.15)) {
          inShadow = true;
          break;
        }
      }
    }

    const neighborOpaque = v.isFullCube
      ? {
          up: prepared.opaqueLookup.has(voxelKey(v.x, v.y + 1, v.z)) && (cutY === null || v.y + 1 <= cutY),
          down: prepared.opaqueLookup.has(voxelKey(v.x, v.y - 1, v.z)),
          north: prepared.opaqueLookup.has(voxelKey(v.x, v.y, v.z - 1)),
          south: prepared.opaqueLookup.has(voxelKey(v.x, v.y, v.z + 1)),
          east: prepared.opaqueLookup.has(voxelKey(v.x + 1, v.y, v.z)),
          west: prepared.opaqueLookup.has(voxelKey(v.x - 1, v.y, v.z)),
        }
      : undefined;

    for (const box of v.boxes) {
      drawRenderBox(
        sub,
        box,
        v.x,
        v.y,
        v.z,
        center,
        cam,
        light,
        aoFactor,
        inShadow,
        edgeDarken || v.highlighted,
        v.dimmed,
        v.highlighted,
        v.xray,
        neighborOpaque,
      );
    }
  }

  // Render translucent voxels sorted back-to-front.
  if (prepared.translucent.length > 0) {
    const sorted = prepared.translucent
      .filter((v) => cutY === null || v.y <= cutY)
      .map((v) => ({
        v,
        depth: dot({ x: v.x + 0.5 - center.x, y: v.y + 0.5 - center.y, z: v.z + 0.5 - center.z }, cam.forward),
      }))
      .sort((a, b) => a.depth - b.depth);
    for (const { v } of sorted) {
      renderedVoxels += 1;
      for (const box of v.boxes) {
        drawRenderBox(sub, box, v.x, v.y, v.z, center, cam, light, 1, false, false, v.dimmed, v.highlighted, v.xray);
      }
    }
  }

  // World coordinate grid on focus ground plane.
  if (options.showGrid === true) {
    const gridY = Math.floor(center.y);
    drawGroundGrid(sub, scene.bounds, gridY, options.gridStep ?? 8, center, cam, options.showCoords !== false);
  }

  // 3D Zone bounding boxes.
  if (options.showZones === true && scene.zones && scene.zones.length > 0) {
    drawZoneBoxes(sub, scene.zones, scene.bounds, center, cam);
  }

  // 3D Entities + self avatar.
  let renderedEntities = 0;
  if (options.showEntities !== false) {
    const showLabels = options.entityLabels !== false;
    if (scene.self) {
      const s = scene.self;
      if (s.x >= scene.bounds.min.x - 1 && s.x <= scene.bounds.max.x + 1
        && s.z >= scene.bounds.min.z - 1 && s.z <= scene.bounds.max.z + 1) {
        drawEntity3D(sub, {
          name: s.name,
          type: 'player',
          x: s.x,
          y: s.y,
          z: s.z,
          ...(s.yawDeg !== undefined ? { yawDeg: s.yawDeg } : {}),
          isPlayer: true,
          observedAt: Date.now(),
          live: true,
        }, center, cam, light, showLabels, true);
        renderedEntities += 1;
      }
    }
    for (const ent of scene.entities) {
      if (cutY !== null && ent.y > cutY + 0.5) continue;
      drawEntity3D(sub, ent, center, cam, light, showLabels, false);
      renderedEntities += 1;
    }
  }

  // Focus center crosshair + optional coord badge.
  const ctrPt = projectPoint(center, center, cam);
  if (ctrPt && ctrPt.x > 8 && ctrPt.x < sub.width - 8 && ctrPt.y > 8 && ctrPt.y < sub.height - 8) {
    draw2DRect(sub, ctrPt.x - 5, ctrPt.y, 11, 1, { r: 255, g: 255, b: 255 }, 220);
    draw2DRect(sub, ctrPt.x, ctrPt.y - 5, 1, 11, { r: 255, g: 255, b: 255 }, 220);
  }

  // Panel corner tag
  const lblW = Math.min(sub.width - 12, panelView.label.length * 6 + 14);
  draw2DRect(sub, 6, 6, lblW, 15, { r: 10, g: 15, b: 24 }, 200);
  draw2DText(sub, 12, 10, panelView.label, { r: 226, g: 232, b: 240 }, 1);

  if (options.showCompass !== false && sub.width >= 260 && sub.height >= 220) {
    drawRtsCompass(sub, panelView.yaw, 6);
  }
  if (options.showScaleBar !== false && panelView.projection === 'isometric' && sub.width >= 260) {
    drawRtsScaleBar(sub, pxPerBlock);
  }

  // Border + blit into parent framebuffer
  draw2DRect(sub, 0, 0, sub.width, 1, { r: 30, g: 41, b: 59 }, 255);
  draw2DRect(sub, 0, 0, 1, sub.height, { r: 30, g: 41, b: 59 }, 255);
  for (let py = 0; py < sub.height; py += 1) {
    const srcRow = py * sub.width * 4;
    const dstRow = (region.y + py) * fb.width * 4 + region.x * 4;
    fb.rgba.set(sub.rgba.subarray(srcRow, srcRow + sub.width * 4), dstRow);
  }

  return { renderedVoxels, renderedEntities, pxPerBlock, actualZoom: panelView.projection === 'isometric' ? pxPerBlock / basePpb : panelView.zoomMul };
}

export function diagnosticPanels(cutawayY: number | null): readonly RtsPanelOptions[] {
  return [
    { label: 'SE 3/4', yaw: 45, pitch: 32, cutawayY: null },
    { label: 'NW 3/4', yaw: 225, pitch: 32, cutawayY: null },
    { label: 'TOP DOWN', yaw: 0, pitch: 90, cutawayY: null },
    { label: 'CUTAWAY', yaw: 35, pitch: 38, cutawayY },
  ];
}

export function renderRtsPng(
  scene: RtsSceneData,
  options: RenderRtsOptions = {},
): RenderRtsResult {
  const t0 = Date.now();
  const preset: RtsPreset = options.preset ?? 'rts_se';
  const def = PRESET_DEFAULTS[preset];
  const width = Math.round(clampNum(options.width, 256, 1920, 1024));
  const height = Math.round(clampNum(options.height, 192, 1440, 768));
  const yaw = options.yaw !== undefined && Number.isFinite(options.yaw) ? ((options.yaw % 360) + 360) % 360 : def.yaw;
  const pitch = clampNum(options.pitch, -60, 90, def.pitch);
  const zoomMul = clampNum(options.zoom, 0.25, 8.0, def.zoomMul);
  const projection: RtsProjection = options.projection ?? def.projection;
  const fov = clampNum(options.fov, 20, 85, 46);
  const effectiveOptions: RenderRtsOptions = {
    ...options,
    lighting: options.lighting ?? def.lighting ?? 'day',
  };

  const hudH = options.showHud !== false ? 26 : 0;
  const fb = createFrame(width, height, 'dark', effectiveOptions.lighting ?? 'day');
  let renderedVoxels = 0;
  let renderedEntities = 0;
  let culledVoxels = 0;
  let texturedBlocks = 0;
  const panelViews: EffectiveRtsPanelView[] = [];
  const defaultPanels: readonly RtsPanelOptions[] = preset === 'orbit_quad' ? [
    { label: 'RTS SE 45', yaw: 45, pitch: 36 },
    { label: 'RTS SW 315', yaw: 315, pitch: 36 },
    { label: 'RTS NW 225', yaw: 225, pitch: 36 },
    { label: 'RTS NE 135', yaw: 135, pitch: 36 },
  ] : preset === 'diagnostic_quad'
    ? diagnosticPanels(options.cutawayY !== undefined ? options.cutawayY : Math.floor(scene.self?.y ?? scene.center.y) + 1)
    : [{}];
  const views = options.panels?.length ? options.panels.slice(0, 4) : defaultPanels;
  const across = views.length > 1 ? 2 : 1;
  const down = Math.ceil(views.length / across);
  // Only reuse immediately adjacent equal preparations; keep at most one
  // prepared volume alive (independent cutaways must recompute occlusion).
  let prepared: PreparedScene | null = null;
  let preparedCut: number | null | undefined;
  for (let i = 0; i < views.length; i += 1) {
    const view = views[i] ?? {};
    const cut = view.cutawayY === undefined ? options.cutawayY ?? null : view.cutawayY;
    if (prepared === null || preparedCut !== cut) {
      prepared = null;
      prepared = prepareVoxels(scene, { ...effectiveOptions, cutawayY: cut });
      preparedCut = cut;
    }
    const col = i % across;
    const row = Math.floor(i / across);
    const x = Math.floor(width * col / across);
    const y = hudH + Math.floor((height - hudH) * row / down);
    const w = Math.floor(width * (col + 1) / across) - x;
    const h = hudH + Math.floor((height - hudH) * (row + 1) / down) - y;
    const viewYaw = view.yaw !== undefined && Number.isFinite(view.yaw) ? ((view.yaw % 360) + 360) % 360 : yaw;
    const viewPitch = clampNum(view.pitch, -60, 90, pitch);
    const viewZoom = clampNum(view.zoom, 0.25, 8, zoomMul);
    const viewProjection = view.projection ?? projection;
    const viewFov = clampNum(view.fov, 20, 85, fov);
    const cutTag = cut !== null ? ` CUT Y=${String(cut)}` : '';
    const scaleTag = viewProjection === 'isometric' && effectiveOptions.pixelsPerBlock !== undefined
      && Number.isFinite(effectiveOptions.pixelsPerBlock) && effectiveOptions.pixelsPerBlock > 0
      ? `PPB=${String(Math.min(1_000_000, effectiveOptions.pixelsPerBlock))}` : `X${viewZoom.toFixed(1)}`;
    const label = (view.label ?? `${preset.toUpperCase()} YAW=${String(Math.round(viewYaw))} PITCH=${String(Math.round(viewPitch))} ${scaleTag}`).slice(0, 72) + cutTag;
    const region = { x, y, w, h };
    const r = renderRtsPanel(fb, region, scene, prepared, {
      yaw: viewYaw, pitch: viewPitch, zoomMul: viewZoom,
      projection: viewProjection, fov: viewFov, cutawayOverride: cut, label,
    }, effectiveOptions);
    panelViews.push({
      yaw: viewYaw, pitch: viewPitch, zoom: r.actualZoom, projection: viewProjection,
      fov: viewFov, cutawayY: cut,
      ...(viewProjection === 'isometric' ? { pixelsPerBlock: r.pxPerBlock } : {}),
      label, region,
    });
    renderedVoxels += r.renderedVoxels;
    renderedEntities = Math.max(renderedEntities, r.renderedEntities);
    culledVoxels = Math.max(culledVoxels, prepared.culledCount);
    texturedBlocks = Math.max(texturedBlocks, prepared.texturedBlocks);
  }

  if (hudH > 0) {
    draw2DRect(fb, 0, 0, width, hudH, { r: 9, g: 13, b: 22 }, 255);
    draw2DRect(fb, 0, hudH - 1, width, 1, { r: 42, g: 56, b: 78 }, 255);
    const c = options.center ?? scene.center;
    const filters: string[] = [];
    if (options.hideLeaves || options.hideTrees) filters.push('NOLEAF');
    if (options.hideWater) filters.push('NOWATER');
    if (options.hideRoof) filters.push('NOROOF');
    if (options.structuresOnly) filters.push('STRUCT');
    if (options.onlyBlocks?.length) filters.push('ONLY');
    const distinctCuts = new Set(panelViews.map((view) => view.cutawayY));
    if (distinctCuts.size === 1) {
      const cut = panelViews[0]?.cutawayY;
      if (cut !== undefined && cut !== null) filters.push(`Y<=${String(cut)}`);
    } else {
      filters.push('PANEL CUTS');
    }
    const filterStr = filters.length > 0 ? ` | ${filters.join(',')}` : '';
    const srcTag = scene.dataSource.toUpperCase();
    const texTag = texturedBlocks > 0 ? 'TEX' : 'FLAT';
    const title = options.title ?? 'RTS VIEW';
    const hud = `${title}${options.hudDetail ? ` | ${options.hudDetail}` : ''} | CTR ${String(Math.round(c.x))},${String(Math.round(c.y))},${String(Math.round(c.z))} | ${srcTag}(L${String(scene.liveChunks)}/C${String(scene.cachedChunks)}) | ${texTag} | VOX ${String(renderedVoxels)}${filterStr}`;
    draw2DText(fb, 10, 9, hud, { r: 226, g: 232, b: 240 }, 1);
  }

  return {
    png: encodePngRgba(width, height, fb.rgba),
    width,
    height,
    preset,
    projection: panelViews[0]?.projection ?? projection,
    yaw: panelViews[0]?.yaw ?? yaw,
    pitch: panelViews[0]?.pitch ?? pitch,
    zoom: panelViews[0]?.zoom ?? zoomMul,
    panelViews,
    renderedVoxels,
    culledVoxels,
    renderedEntities,
    texturedBlocks,
    durationMs: Date.now() - t0,
  };
}
