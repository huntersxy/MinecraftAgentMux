/**
 * Zero-dependency 3D third-person drone software voxel rasterizer.
 *
 * Renders a `DroneVoxelSnapshot` captured from a live or recorded Minecraft
 * world state into a real RGBA PNG (single orbit/overhead/cutaway view or a
 * 2x2 quad-view diagnostic composite: SE 3/4, NW 3/4, TOP, CUTAWAY).
 *
 * Reuses `encodePngRgba` from `map-png.ts` and has zero external dependencies.
 */
import { encodePngRgba } from './map-png.ts';

export interface DroneEntity {
  readonly id?: number | null;
  readonly name: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yawDeg?: number;
  readonly isHostile?: boolean;
  readonly isPlayer?: boolean;
}

export interface DroneSelf {
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yawDeg: number;
  readonly pitchDeg: number;
  readonly health: number | null;
  readonly food: number | null;
  readonly inWater?: boolean;
  readonly heldItem?: string | null;
}

export interface DroneVoxelSnapshot {
  readonly capturedAt: number;
  readonly dimension: string;
  readonly origin: { readonly x: number; readonly y: number; readonly z: number };
  readonly radius: number;
  readonly yMin: number;
  readonly yMax: number;
  readonly timeOfDay: number | null;
  readonly isDay: boolean | null;
  readonly isRaining?: boolean;
  readonly self: DroneSelf;
  readonly entities: readonly DroneEntity[];
  readonly palette: readonly string[];
  /** Each entry is `[x, y, z, paletteIndex]`. */
  readonly voxels: readonly (readonly [number, number, number, number])[];
  readonly label?: string;
  readonly lastDamage?: unknown;
  readonly lastDeath?: unknown;
  readonly actionBar?: string | null;
}

export type DroneRenderMode = 'single' | 'quad';

export interface RenderDroneOptions {
  readonly mode?: DroneRenderMode;
  readonly width?: number;
  readonly height?: number;
  /** Orbit yaw in degrees (0 = camera south looking north, 45 = SE looking NW). */
  readonly yaw?: number;
  /** Pitch in degrees (0 = horizontal, 90 = top-down). */
  readonly pitch?: number;
  /** Scale in pixels per block (auto-fitted from snapshot radius when omitted). */
  readonly zoom?: number;
  /** Optional horizontal cutaway Y (voxels strictly above this Y are hidden). */
  readonly cutawayY?: number | null;
  /** Override camera focus point (defaults to snapshot.origin). */
  readonly center?: { readonly x: number; readonly y: number; readonly z: number };
  /** Optional HUD label override. */
  readonly label?: string;
}

export interface RenderDroneResult {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly mode: DroneRenderMode;
  readonly renderedVoxels: number;
}

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

interface BlockStyle {
  readonly top: Rgb;
  readonly side: Rgb;
  readonly alpha: number;
  readonly inset?: number;
}

const DEFAULT_SINGLE_W = 800;
const DEFAULT_SINGLE_H = 600;
const DEFAULT_QUAD_W = 1024;
const DEFAULT_QUAD_H = 768;

const SKY_DAY: Rgb = { r: 120, g: 162, b: 204 };
const SKY_NIGHT: Rgb = { r: 18, g: 24, b: 40 };
const SKY_DUSK: Rgb = { r: 78, g: 58, b: 74 };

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
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampByte(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : Math.round(n);
}

function hashColor(name: string): Rgb {
  let h = 2166136261;
  for (let i = 0; i < name.length; i += 1) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return {
    r: 80 + ((h >>> 0) % 120),
    g: 80 + ((h >>> 8) % 120),
    b: 80 + ((h >>> 16) % 120),
  };
}

function darken(c: Rgb, factor: number): Rgb {
  return { r: clampByte(c.r * factor), g: clampByte(c.g * factor), b: clampByte(c.b * factor) };
}

function styleForBlock(rawName: string): BlockStyle {
  const n = rawName.toLowerCase().replace(/^minecraft:/, '');
  if (n === 'grass_block' || n === 'peat_grass_block' || n.endsWith(':peat_grass_block')) {
    return { top: { r: 96, g: 158, b: 68 }, side: { r: 122, g: 88, b: 58 }, alpha: 255 };
  }
  if (n === 'podzol') return { top: { r: 108, g: 76, b: 44 }, side: { r: 120, g: 86, b: 56 }, alpha: 255 };
  if (n === 'dirt' || n === 'coarse_dirt' || n.endsWith(':peat_dirt')) {
    return { top: { r: 134, g: 96, b: 66 }, side: { r: 112, g: 80, b: 54 }, alpha: 255 };
  }
  if (n === 'farmland') return { top: { r: 78, g: 48, b: 28 }, side: { r: 92, g: 64, b: 42 }, alpha: 255, inset: 0.04 };
  if (n === 'water' || n === 'flowing_water') {
    return { top: { r: 44, g: 108, b: 196 }, side: { r: 34, g: 86, b: 162 }, alpha: 165 };
  }
  if (n === 'lava' || n === 'flowing_lava') {
    return { top: { r: 238, g: 108, b: 28 }, side: { r: 210, g: 78, b: 18 }, alpha: 235 };
  }
  if (n === 'stone' || n.endsWith(':shale') || n === 'andesite' || n === 'diorite' || n === 'granite') {
    return { top: { r: 132, g: 134, b: 138 }, side: { r: 110, g: 112, b: 116 }, alpha: 255 };
  }
  if (n === 'cobblestone' || n === 'mossy_cobblestone') {
    const mossy = n === 'mossy_cobblestone';
    return {
      top: mossy ? { r: 118, g: 134, b: 110 } : { r: 146, g: 146, b: 150 },
      side: mossy ? { r: 96, g: 110, b: 92 } : { r: 120, g: 122, b: 126 },
      alpha: 255,
    };
  }
  if (n === 'coal_ore') return { top: { r: 78, g: 80, b: 84 }, side: { r: 62, g: 64, b: 68 }, alpha: 255 };
  if (n === 'iron_ore') return { top: { r: 154, g: 134, b: 118 }, side: { r: 132, g: 114, b: 98 }, alpha: 255 };
  if (n === 'lapis_ore') return { top: { r: 58, g: 92, b: 188 }, side: { r: 46, g: 76, b: 158 }, alpha: 255 };
  if (n.includes('zinc_ore')) return { top: { r: 158, g: 174, b: 162 }, side: { r: 130, g: 146, b: 134 }, alpha: 255 };
  if (n === 'sand') return { top: { r: 218, g: 204, b: 146 }, side: { r: 196, g: 182, b: 128 }, alpha: 255 };
  if (n === 'gravel') return { top: { r: 142, g: 138, b: 136 }, side: { r: 122, g: 118, b: 116 }, alpha: 255 };
  if (n === 'clay') return { top: { r: 160, g: 166, b: 178 }, side: { r: 138, g: 144, b: 156 }, alpha: 255 };
  if (n.includes('spruce_planks')) return { top: { r: 116, g: 86, b: 50 }, side: { r: 96, g: 70, b: 40 }, alpha: 255 };
  if (n.includes('pine_planks')) return { top: { r: 152, g: 114, b: 74 }, side: { r: 128, g: 96, b: 62 }, alpha: 255 };
  if (n.includes('planks')) return { top: { r: 168, g: 132, b: 84 }, side: { r: 140, g: 108, b: 68 }, alpha: 255 };
  if (n.includes('_log') || n.includes('_wood')) {
    return { top: { r: 142, g: 112, b: 74 }, side: { r: 86, g: 60, b: 36 }, alpha: 255 };
  }
  if (n.includes('leaves')) {
    return { top: { r: 52, g: 98, b: 48 }, side: { r: 38, g: 76, b: 36 }, alpha: 235 };
  }
  if (n === 'chest' || n === 'trapped_chest') {
    return { top: { r: 184, g: 128, b: 44 }, side: { r: 148, g: 98, b: 28 }, alpha: 255, inset: 0.08 };
  }
  if (n === 'crafting_table') return { top: { r: 196, g: 142, b: 78 }, side: { r: 132, g: 88, b: 52 }, alpha: 255 };
  if (n === 'furnace' || n === 'blast_furnace' || n === 'smoker') {
    return { top: { r: 104, g: 104, b: 108 }, side: { r: 84, g: 84, b: 88 }, alpha: 255 };
  }
  if (n.includes('_door')) return { top: { r: 120, g: 84, b: 48 }, side: { r: 98, g: 68, b: 38 }, alpha: 255, inset: 0.3 };
  if (n.includes('torch') || n.includes('lantern')) {
    return { top: { r: 255, g: 224, b: 96 }, side: { r: 244, g: 176, b: 44 }, alpha: 255, inset: 0.35 };
  }
  if (n === 'wheat') return { top: { r: 212, g: 194, b: 72 }, side: { r: 158, g: 154, b: 52 }, alpha: 220, inset: 0.2 };
  if (n.includes('sapling')) return { top: { r: 64, g: 138, b: 58 }, side: { r: 50, g: 108, b: 46 }, alpha: 230, inset: 0.28 };
  if (n.includes('short_grass') || n.includes('fern') || n.includes('sprouts') || n.includes('seagrass')) {
    return { top: { r: 78, g: 138, b: 58 }, side: { r: 64, g: 112, b: 48 }, alpha: 185, inset: 0.26 };
  }
  if (n.includes('sugar_cane')) return { top: { r: 132, g: 192, b: 92 }, side: { r: 108, g: 164, b: 74 }, alpha: 230, inset: 0.28 };
  if (n.includes('copper')) return { top: { r: 94, g: 154, b: 138 }, side: { r: 74, g: 124, b: 110 }, alpha: 255 };
  const base = hashColor(n);
  return { top: base, side: darken(base, 0.8), alpha: 255 };
}

interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

interface CameraBasis {
  readonly right: Vec3;
  readonly up: Vec3;
  readonly forward: Vec3; // points from scene toward camera (higher dot = closer to camera)
}

function cameraBasis(yawDeg: number, pitchDeg: number): CameraBasis {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  // Vector from scene center to camera position.
  const forward: Vec3 = { x: sy * cp, y: sp, z: cy * cp };
  const right: Vec3 = { x: cy, y: 0, z: -sy };
  const up: Vec3 = { x: -sy * sp, y: cp, z: -cy * sp };
  return { right, up, forward };
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

interface FrameBuffer {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly depth: Float32Array;
}

function createFrame(width: number, height: number, sky: Rgb): FrameBuffer {
  const rgba = new Uint8Array(width * height * 4);
  const depth = new Float32Array(width * height).fill(-1e9);
  for (let y = 0; y < height; y += 1) {
    const t = y / Math.max(1, height - 1);
    const r = clampByte(sky.r * (1.06 - t * 0.28));
    const g = clampByte(sky.g * (1.06 - t * 0.28));
    const b = clampByte(sky.b * (1.06 - t * 0.28));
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

function blendPixel(fb: FrameBuffer, px: number, py: number, z: number, color: Rgb, alpha: number): void {
  if (px < 0 || px >= fb.width || py < 0 || py >= fb.height) return;
  const idx = py * fb.width + px;
  if (alpha >= 250) {
    if (z <= (fb.depth[idx] ?? -1e9)) return;
    fb.depth[idx] = z;
    const i = idx * 4;
    fb.rgba[i] = color.r;
    fb.rgba[i + 1] = color.g;
    fb.rgba[i + 2] = color.b;
    fb.rgba[i + 3] = 255;
    return;
  }
  if (z < (fb.depth[idx] ?? -1e9) - 0.01) return;
  const i = idx * 4;
  const a = alpha / 255;
  const inv = 1 - a;
  fb.rgba[i] = clampByte((fb.rgba[i] ?? 0) * inv + color.r * a);
  fb.rgba[i + 1] = clampByte((fb.rgba[i + 1] ?? 0) * inv + color.g * a);
  fb.rgba[i + 2] = clampByte((fb.rgba[i + 2] ?? 0) * inv + color.b * a);
  fb.rgba[i + 3] = 255;
}

function drawQuad(
  fb: FrameBuffer,
  vp: readonly [Vec3, Vec3, Vec3, Vec3],
  center: Vec3,
  basis: CameraBasis,
  zoom: number,
  color: Rgb,
  alpha: number,
  ox: number,
  oy: number,
  edgeDarken: boolean,
): void {
  const s0 = project(vp[0], center, basis, zoom, ox, oy);
  const s1 = project(vp[1], center, basis, zoom, ox, oy);
  const s2 = project(vp[2], center, basis, zoom, ox, oy);
  const s3 = project(vp[3], center, basis, zoom, ox, oy);
  // Darken only the OUTER quad edges (s0-s1, s1-s2, s2-s3, s3-s0), never the shared diagonal s0-s2!
  drawTri(fb, s0, s1, s2, color, alpha, edgeDarken, true, true, false);
  drawTri(fb, s0, s2, s3, color, alpha, edgeDarken, false, true, true);
}

interface ScreenPt {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

function project(p: Vec3, center: Vec3, basis: CameraBasis, zoom: number, ox: number, oy: number): ScreenPt {
  const rel: Vec3 = { x: p.x - center.x, y: p.y - center.y, z: p.z - center.z };
  return {
    x: ox + dot(rel, basis.right) * zoom,
    y: oy - dot(rel, basis.up) * zoom,
    z: dot(rel, basis.forward),
  };
}

function drawTri(
  fb: FrameBuffer,
  a: ScreenPt,
  b: ScreenPt,
  c: ScreenPt,
  color: Rgb,
  alpha: number,
  edgeDarken: boolean,
  edgeAB: boolean,
  edgeBC: boolean,
  edgeCA: boolean,
): void {
  const minX = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x)));
  const maxX = Math.min(fb.width - 1, Math.ceil(Math.max(a.x, b.x, c.x)));
  const minY = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y)));
  const maxY = Math.min(fb.height - 1, Math.ceil(Math.max(a.y, b.y, c.y)));
  const area = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  if (Math.abs(area) < 1e-4) return;
  const invArea = 1 / area;
  const border = edgeDarken ? darken(color, 0.85) : color;
  for (let y = minY; y <= maxY; y += 1) {
    const py = y + 0.5;
    for (let x = minX; x <= maxX; x += 1) {
      const px = x + 0.5;
      const w0 = ((b.x - px) * (c.y - py) - (b.y - py) * (c.x - px)) * invArea; // opposite edge BC
      const w1 = ((c.x - px) * (a.y - py) - (c.y - py) * (a.x - px)) * invArea; // opposite edge CA
      const w2 = 1 - w0 - w1; // opposite edge AB
      if (w0 < -0.001 || w1 < -0.001 || w2 < -0.001) continue;
      const z = w0 * a.z + w1 * b.z + w2 * c.z;
      const isEdge = edgeDarken && (
        (edgeBC && w0 < 0.08)
        || (edgeCA && w1 < 0.08)
        || (edgeAB && w2 < 0.08)
      );
      blendPixel(fb, x, y, z, isEdge ? border : color, alpha);
    }
  }
}

function drawBox(
  fb: FrameBuffer,
  min: Vec3,
  max: Vec3,
  center: Vec3,
  basis: CameraBasis,
  zoom: number,
  top: Rgb,
  sideX: Rgb,
  sideZ: Rgb,
  alpha: number,
  ox: number,
  oy: number,
  edgeDarken: boolean,
): void {
  const { x: x0, y: y0, z: z0 } = min;
  const { x: x1, y: y1, z: z1 } = max;
  const f = basis.forward;
  if (f.y > -0.01) {
    drawQuad(
      fb,
      [{ x: x0, y: y1, z: z0 }, { x: x1, y: y1, z: z0 }, { x: x1, y: y1, z: z1 }, { x: x0, y: y1, z: z1 }],
      center, basis, zoom, top, alpha, ox, oy, edgeDarken,
    );
  }
  if (f.y < 0.01) {
    drawQuad(
      fb,
      [{ x: x0, y: y0, z: z0 }, { x: x0, y: y0, z: z1 }, { x: x1, y: y0, z: z1 }, { x: x1, y: y0, z: z0 }],
      center, basis, zoom, darken(top, 0.55), alpha, ox, oy, edgeDarken,
    );
  }
  if (f.x > 0) {
    drawQuad(
      fb,
      [{ x: x1, y: y0, z: z0 }, { x: x1, y: y0, z: z1 }, { x: x1, y: y1, z: z1 }, { x: x1, y: y1, z: z0 }],
      center, basis, zoom, sideX, alpha, ox, oy, edgeDarken,
    );
  } else {
    drawQuad(
      fb,
      [{ x: x0, y: y0, z: z1 }, { x: x0, y: y0, z: z0 }, { x: x0, y: y1, z: z0 }, { x: x0, y: y1, z: z1 }],
      center, basis, zoom, darken(sideX, 0.9), alpha, ox, oy, edgeDarken,
    );
  }
  if (f.z > 0) {
    drawQuad(
      fb,
      [{ x: x0, y: y0, z: z1 }, { x: x1, y: y0, z: z1 }, { x: x1, y: y1, z: z1 }, { x: x0, y: y1, z: z1 }],
      center, basis, zoom, sideZ, alpha, ox, oy, edgeDarken,
    );
  } else {
    drawQuad(
      fb,
      [{ x: x1, y: y0, z: z0 }, { x: x0, y: y0, z: z0 }, { x: x0, y: y1, z: z0 }, { x: x1, y: y1, z: z0 }],
      center, basis, zoom, darken(sideZ, 0.86), alpha, ox, oy, edgeDarken,
    );
  }
}

function drawRect(fb: FrameBuffer, x: number, y: number, w: number, h: number, color: Rgb, alpha: number): void {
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

function drawText(fb: FrameBuffer, x: number, y: number, text: string, color: Rgb, scale = 1): void {
  const upper = text.toUpperCase();
  let cx = Math.floor(x);
  for (let i = 0; i < upper.length; i += 1) {
    const ch = upper.charAt(i);
    const glyph = FONT_5X7[ch] ?? FONT_5X7[' '];
    if (glyph) {
      for (let gy = 0; gy < glyph.length; gy += 1) {
        const line = glyph[gy] ?? '';
        for (let gx = 0; gx < line.length; gx += 1) {
          if (line.charAt(gx) === '1') {
            drawRect(fb, cx + gx * scale, y + gy * scale, scale, scale, color, 255);
          }
        }
      }
    }
    cx += (5 + 1) * scale;
  }
}

function drawCrosshair(fb: FrameBuffer, x: number, y: number, size: number, color: Rgb): void {
  drawRect(fb, x - size, y, size * 2 + 1, 2, color, 255);
  drawRect(fb, x, y - size, 2, size * 2 + 1, color, 255);
}

interface ViewSpec {
  readonly label: string;
  readonly yaw: number;
  readonly pitch: number;
  readonly cutawayY: number | null;
}

function renderPanel(
  fb: FrameBuffer,
  snapshot: DroneVoxelSnapshot,
  view: ViewSpec,
  center: Vec3,
  zoom: number,
  region: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): number {
  const sub = createFrame(
    region.w,
    region.h,
    snapshot.isDay === false
      ? SKY_NIGHT
      : snapshot.timeOfDay !== null && snapshot.timeOfDay > 11_500 && snapshot.timeOfDay < 13_500
        ? SKY_DUSK
        : SKY_DAY,
  );
  const basis = cameraBasis(view.yaw, view.pitch);
  const ox = region.w / 2;
  const oy = region.h / 2 + region.h * 0.04;

  const opaqueList: (readonly [number, number, number, BlockStyle])[] = [];
  const waterList: { readonly x: number; readonly y: number; readonly z: number; readonly style: BlockStyle; readonly depth: number }[] = [];
  for (const [vx, vy, vz, pi] of snapshot.voxels) {
    if (view.cutawayY !== null && vy > view.cutawayY) continue;
    const blockName = snapshot.palette[pi] ?? '';
    const style = styleForBlock(blockName);
    if (style.alpha < 250) {
      waterList.push({
        x: vx,
        y: vy,
        z: vz,
        style,
        depth: dot({ x: vx + 0.5 - center.x, y: vy + 0.5 - center.y, z: vz + 0.5 - center.z }, basis.forward),
      });
    } else {
      opaqueList.push([vx, vy, vz, style]);
    }
  }

  for (const [vx, vy, vz, style] of opaqueList) {
    const pad = style.inset ?? 0;
    drawBox(
      sub,
      { x: vx + pad, y: vy, z: vz + pad },
      { x: vx + 1 - pad, y: vy + 1 - (pad > 0.15 ? 0.1 : 0), z: vz + 1 - pad },
      center,
      basis,
      zoom,
      style.top,
      darken(style.side, 0.92),
      darken(style.side, 0.78),
      style.alpha,
      ox,
      oy,
      pad === 0,
    );
  }

  // Draw entities (AgentBot + threats + mobs + players)
  const self = snapshot.self;
  const drawAvatar = (x: number, y: number, z: number, body: Rgb, head: Rgb, marker: Rgb | null): void => {
    // Legs + torso + head
    drawBox(
      sub,
      { x: x - 0.25, y, z: z - 0.25 },
      { x: x + 0.25, y: y + 0.75, z: z + 0.25 },
      center, basis, zoom, darken(body, 0.85), darken(body, 0.7), darken(body, 0.6), 255, ox, oy, false,
    );
    drawBox(
      sub,
      { x: x - 0.3, y: y + 0.75, z: z - 0.3 },
      { x: x + 0.3, y: y + 1.4, z: z + 0.3 },
      center, basis, zoom, body, darken(body, 0.88), darken(body, 0.76), 255, ox, oy, false,
    );
    drawBox(
      sub,
      { x: x - 0.28, y: y + 1.4, z: z - 0.28 },
      { x: x + 0.28, y: y + 1.95, z: z + 0.28 },
      center, basis, zoom, head, darken(head, 0.9), darken(head, 0.8), 255, ox, oy, false,
    );
    if (marker) {
      // High-visibility vertical beacon pillar above important entities so they're unmistakable
      drawBox(
        sub,
        { x: x - 0.1, y: y + 2.1, z: z - 0.1 },
        { x: x + 0.1, y: y + 4.4, z: z + 0.1 },
        center, basis, zoom, marker, marker, darken(marker, 0.85), 220, ox, oy, false,
      );
    }
  };

  drawAvatar(
    self.x,
    self.y,
    self.z,
    { r: 224, g: 52, b: 52 }, // AgentBot red shirt
    { r: 245, g: 214, b: 176 },
    { r: 56, g: 189, b: 248 }, // cyan drone beacon
  );

  for (const e of snapshot.entities) {
    if (
      Math.abs(e.x - snapshot.origin.x) > snapshot.radius + 0.5
      || Math.abs(e.z - snapshot.origin.z) > snapshot.radius + 0.5
      || e.y < snapshot.yMin - 0.5
      || (view.cutawayY !== null && e.y > view.cutawayY + 0.5)
    ) {
      continue;
    }
    if (e.isHostile) {
      drawAvatar(
        e.x,
        e.y,
        e.z,
        { r: 112, g: 44, b: 56 },
        { r: 148, g: 162, b: 152 },
        { r: 239, g: 68, b: 68 }, // red threat beacon
      );
    } else if (e.isPlayer) {
      drawAvatar(
        e.x,
        e.y,
        e.z,
        { r: 34, g: 197, b: 94 },
        { r: 245, g: 214, b: 176 },
        { r: 74, g: 222, b: 128 },
      );
    }
  }

  // Sort translucent voxels back-to-front before compositing
  waterList.sort((a, b) => a.depth - b.depth);
  for (const w of waterList) {
    const pad = w.style.inset ?? 0;
    drawBox(
      sub,
      { x: w.x + pad, y: w.y, z: w.z + pad },
      { x: w.x + 1 - pad, y: w.y + (w.style.alpha < 200 ? 0.88 : 1), z: w.z + 1 - pad },
      center,
      basis,
      zoom,
      w.style.top,
      darken(w.style.side, 0.92),
      darken(w.style.side, 0.78),
      w.style.alpha,
      ox,
      oy,
      false,
    );
  }

  // Small crosshair at self position
  const selfPt = project({ x: self.x, y: self.y + 1, z: self.z }, center, basis, zoom, ox, oy);
  drawCrosshair(sub, selfPt.x - 1, selfPt.y - 1, 5, { r: 255, g: 255, b: 255 });

  // Panel label badge
  drawRect(sub, 6, 6, Math.min(sub.width - 12, view.label.length * 7 + 16), 16, { r: 10, g: 14, b: 22 }, 195);
  drawText(sub, 12, 10, view.label, { r: 226, g: 232, b: 240 }, 1);

  // Subtle border
  drawRect(sub, 0, 0, sub.width, 1, { r: 30, g: 41, b: 59 }, 255);
  drawRect(sub, 0, 0, 1, sub.height, { r: 30, g: 41, b: 59 }, 255);

  // Blit panel into main framebuffer
  for (let py = 0; py < sub.height; py += 1) {
    const srcRow = py * sub.width * 4;
    const dstRow = (region.y + py) * fb.width * 4 + region.x * 4;
    fb.rgba.set(sub.rgba.subarray(srcRow, srcRow + sub.width * 4), dstRow);
  }

  return opaqueList.length + waterList.length;
}

export function renderDronePng(
  snapshot: DroneVoxelSnapshot,
  options: RenderDroneOptions = {},
): RenderDroneResult {
  const mode: DroneRenderMode = options.mode === 'quad' ? 'quad' : 'single';
  const width = clampInt(options.width, 256, 1920, mode === 'quad' ? DEFAULT_QUAD_W : DEFAULT_SINGLE_W);
  const height = clampInt(options.height, 192, 1440, mode === 'quad' ? DEFAULT_QUAD_H : DEFAULT_SINGLE_H);
  const center: Vec3 = options.center ?? snapshot.origin;
  const fb = createFrame(width, height, { r: 10, g: 14, b: 22 });

  const span = Math.max(8, snapshot.radius * 2 + 1);
  let renderedVoxels = 0;

  if (mode === 'quad') {
    const pw = Math.floor(width / 2);
    const ph = Math.floor((height - 26) / 2);
    const autoZoom = Math.min(pw, ph) / (span * 1.18);
    const zoom = typeof options.zoom === 'number' && Number.isFinite(options.zoom) && options.zoom > 0
      ? options.zoom
      : autoZoom;
    const cutY = options.cutawayY !== undefined ? options.cutawayY : Math.floor(snapshot.self.y) + 1;
    const views: readonly { readonly spec: ViewSpec; readonly x: number; readonly y: number }[] = [
      { spec: { label: 'SE 3/4', yaw: 45, pitch: 32, cutawayY: null }, x: 0, y: 26 },
      { spec: { label: 'NW 3/4', yaw: 225, pitch: 32, cutawayY: null }, x: pw, y: 26 },
      { spec: { label: 'TOP DOWN', yaw: 0, pitch: 86, cutawayY: null }, x: 0, y: 26 + ph },
      { spec: { label: `CUT Y=${String(cutY ?? 'OFF')}`, yaw: 35, pitch: 38, cutawayY: cutY }, x: pw, y: 26 + ph },
    ];
    for (const v of views) {
      renderedVoxels += renderPanel(fb, snapshot, v.spec, center, zoom, { x: v.x, y: v.y, w: pw, h: ph });
    }
  } else {
    const ph = height - 26;
    const autoZoom = Math.min(width, ph) / (span * 1.15);
    const zoom = typeof options.zoom === 'number' && Number.isFinite(options.zoom) && options.zoom > 0
      ? options.zoom
      : autoZoom;
    const yaw = typeof options.yaw === 'number' && Number.isFinite(options.yaw) ? options.yaw : 45;
    const pitch = typeof options.pitch === 'number' && Number.isFinite(options.pitch) ? options.pitch : 32;
    const cutLabel = options.cutawayY !== undefined && options.cutawayY !== null
      ? ` CUT Y=${String(options.cutawayY)}`
      : '';
    renderedVoxels = renderPanel(
      fb,
      snapshot,
      { label: `YAW ${String(Math.round(yaw))} PITCH ${String(Math.round(pitch))}${cutLabel}`, yaw, pitch, cutawayY: options.cutawayY ?? null },
      center,
      zoom,
      { x: 0, y: 26, w: width, h: ph },
    );
  }

  // Top HUD bar
  drawRect(fb, 0, 0, width, 26, { r: 9, g: 13, b: 22 }, 255);
  const hostileCount = snapshot.entities.filter((e) => e.isHostile).length;
  const tag = options.label ?? snapshot.label ?? 'LIVE';
  const hpText = snapshot.self.health === null ? '?' : String(Math.round(snapshot.self.health));
  const foodText = snapshot.self.food === null ? '?' : String(Math.round(snapshot.self.food));
  const timeText = snapshot.timeOfDay === null
    ? '?'
    : `${String(snapshot.timeOfDay)} ${snapshot.isDay === false ? 'NIGHT' : 'DAY'}`;
  const dmgRec = typeof snapshot.lastDamage === 'object' && snapshot.lastDamage !== null
    ? (snapshot.lastDamage as Record<string, unknown>)
    : null;
  const dmgType = typeof dmgRec?.['damageType'] === 'string' ? dmgRec['damageType'] : null;
  const dmgAttackerObj = typeof dmgRec?.['attacker'] === 'object' && dmgRec['attacker'] !== null
    ? (dmgRec['attacker'] as Record<string, unknown>)
    : null;
  const dmgAttacker = typeof dmgAttackerObj?.['name'] === 'string' ? dmgAttackerObj['name'] : null;
  const dmgSuffix = dmgAttacker || dmgType ? ` | HIT:${(dmgAttacker ?? dmgType ?? '').slice(0, 14)}` : '';
  const hud = `${tag} | POS ${String(Math.round(snapshot.self.x))},${String(Math.round(snapshot.self.y))},${String(Math.round(snapshot.self.z))} | HP ${hpText} FD ${foodText} | T ${timeText} | THREAT ${String(hostileCount)}${dmgSuffix}`;
  drawText(fb, 10, 9, hud, { r: 226, g: 232, b: 240 }, 1);

  return {
    png: encodePngRgba(width, height, fb.rgba),
    width,
    height,
    mode,
    renderedVoxels,
  };
}
