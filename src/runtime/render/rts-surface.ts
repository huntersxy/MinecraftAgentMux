/**
 * Sparse cartographic surface raster for the unified RTS view.
 *
 * Features:
 *  - Real block top textures sampled from `CompatAssetCache` (streamed from
 *    `compat-mod`) when zoomed in, or accurate texture average colors with
 *    biome tinting when zoomed out;
 *  - Directional NW->SE hillshading & elevation drop shadows from cell heights;
 *  - Crisp water shoreline highlights & subtle depth shading;
 *  - Structure / Create-machine contrast accents so bases and factories pop;
 *  - World-coordinate axis ticks & labels, chunk grid, North compass rose,
 *    dynamic scale bar, header HUD ribbon, and facing cone for the player;
 *  - Zero third-party dependencies (reuses `encodePngRgba` from `png-codec.ts`).
 */
import {
  COVERAGE_EXPLORED_COLOR,
  COVERAGE_UNEXPLORED_COLOR,
  DEFAULT_MAP_VIEW_RADIUS,
  MAP_DEFAULT_PIXELS,
  clampPixelIndex,
  clampPixelSize,
  createMapLayout,
  isPixelInCanvas,
  layerBucketOfHotspot,
  normalizeBounds3D,
  normalizeLayerSelector,
  resolveHotspotStyle,
  toMapPixelTransform,
  worldToPixel,
  type MapHotspotStyle,
  type MapLayout,
  type MapLayerBucket,
  type MapLayerSelector,
  type MapMarkerIcon,
  type MapPixelTransform,
  type PixelPoint,
} from '../../modules/perception/map-layout.ts';
import type {
  AtlasHotspotIndexEntry,
  AtlasMapScene,
  MapResolvedTerrainCell,
} from '../../modules/perception/map-service.ts';
import type {
  Bounds3D,
  MapHotspot,
  MapLegendEntry,
  MapScene,
  MapTransform,
  Vec2,
} from '../../modules/perception/types.ts';
import type { CompatAssetCache, DecodedTexture } from './asset-cache.ts';
import { encodePngRgba } from './png-codec.ts';

export { encodePngRgba };

export interface RenderMapPngOptions {
  /** Override canvas width (clamped to 128..2048). */
  readonly width?: number;
  /** Override canvas height (clamped to 128..2048). */
  readonly height?: number;
  /** Draw world-aligned grid lines, frame and ticks (default true). */
  readonly grid?: boolean;
  /** World-block spacing for grid lines; auto-picked when omitted. */
  readonly gridStep?: number;
  /** Grid line color, accepts `#rgb`/`#rrggbb`/`#rrggbbaa`. */
  readonly gridColor?: string;
  /** Frame and coordinate tick color. */
  readonly axisColor?: string;
  /** Background color (default `#0d131c`). */
  readonly backgroundColor?: string;
  /** Draw resolved terrain cells when the scene carries them (default true). */
  readonly showTerrain?: boolean;
  /** Draw directional hillshading & cliff contours from cell height (default true). */
  readonly showRelief?: boolean;
  /** Use compat-mod block textures when cached (default true). */
  readonly showTextures?: boolean;
  /** Optional compat-mod texture/model cache for real block textures. */
  readonly assetCache?: CompatAssetCache | null;
  /** Draw coverage cells when the scene carries them (default true). */
  readonly showCoverage?: boolean;
  /** Draw hotspot footprints/shapes (default true). */
  readonly showHotspots?: boolean;
  /** Draw numbered marker badges (default true). */
  readonly showMarkers?: boolean;
  /** Draw world coordinate labels along top & left borders (default true). */
  readonly showCoordinates?: boolean;
  /** Draw North compass rose in top-right (default true). */
  readonly showCompass?: boolean;
  /** Draw world-block scale bar in bottom-left (default true). */
  readonly showScaleBar?: boolean;
  /** Draw top cartographic header HUD bar (default true). */
  readonly showHeader?: boolean;
  /** Optional header title override. */
  readonly title?: string;
  /** Additional layer allowlist applied at render time (aliases accepted). */
  readonly layers?: readonly MapLayerSelector[];
  /** Maximum number of numbered badges drawn (default 64, clamped 0..512). */
  readonly maxMarkers?: number;
  /** Digit scale override for marker badges (clamped 1..4). */
  readonly markerScale?: number;
}

export type MapMarkerSkipReason = 'layer' | 'hidden' | 'outside-canvas' | 'limit' | 'invalid';

export interface MapMarkerPlacement {
  readonly marker: number;
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly drawn: boolean;
  readonly reason?: MapMarkerSkipReason;
}

export interface RenderMapPngResult {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly markerIndex: readonly MapMarkerPlacement[];
  readonly transform: MapPixelTransform;
  readonly worldBounds: Bounds3D;
  readonly drawnMarkers: number;
}

export interface MapImageResult {
  readonly imageBase64: string;
  readonly mimeType: 'image/png';
  readonly width: number;
  readonly height: number;
  readonly legend: readonly MapLegendEntry[];
  readonly hotspotIndex: readonly AtlasHotspotIndexEntry[];
  readonly transform: MapPixelTransform;
  readonly worldBounds: Bounds3D;
  readonly markerIndex: readonly MapMarkerPlacement[];
  readonly generatedAt: number;
}

interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

interface PixelBuffer {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

const DEFAULT_BACKGROUND: RgbaColor = { r: 0x0d, g: 0x13, b: 0x1c, a: 255 };
const DEFAULT_GRID_COLOR: RgbaColor = { r: 226, g: 238, b: 255, a: 26 };
const CHUNK_GRID_COLOR: RgbaColor = { r: 148, g: 197, b: 255, a: 46 };
const DEFAULT_AXIS_COLOR: RgbaColor = { r: 147, g: 197, b: 253, a: 210 };
const DEFAULT_HOTSPOT_COLOR: RgbaColor = { r: 148, g: 163, b: 184, a: 255 };
const BADGE_BORDER_COLOR: RgbaColor = { r: 9, g: 13, b: 22, a: 255 };
const BADGE_TEXT_DARK: RgbaColor = { r: 11, g: 18, b: 32, a: 255 };
const BADGE_TEXT_LIGHT: RgbaColor = { r: 255, g: 255, b: 255, a: 255 };
const HUD_BG: RgbaColor = { r: 10, g: 15, b: 24, a: 216 };
const HUD_BORDER: RgbaColor = { r: 51, g: 65, b: 85, a: 230 };
const HUD_TEXT: RgbaColor = { r: 226, g: 232, b: 240, a: 255 };
const HUD_ACCENT: RgbaColor = { r: 56, g: 189, b: 248, a: 255 };
const SHORELINE_TINT: RgbaColor = { r: 118, g: 182, b: 238, a: 115 };
const CREATE_ACCENT: RgbaColor = { r: 245, g: 185, b: 66, a: 165 };
const STRUCTURE_OUTLINE: RgbaColor = { r: 15, g: 23, b: 42, a: 110 };

const DEFAULT_MAX_MARKERS = 64;
const MAX_RENDER_MARKERS = 512;

const GLYPH_WIDTH = 5;
const GLYPH_HEIGHT = 7;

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

function clampByte(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : Math.round(n);
}

function parseHexColor(value: string): RgbaColor | null {
  let hex = value.trim();
  if (hex.startsWith('#')) hex = hex.slice(1);
  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    const r = hex.charAt(0);
    const g = hex.charAt(1);
    const b = hex.charAt(2);
    hex = `${r}${r}${g}${g}${b}${b}`;
  }
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex)) return null;
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
    a: hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 255,
  };
}

function parseColor(value: string | undefined, fallback: RgbaColor): RgbaColor {
  if (value === undefined) return fallback;
  return parseHexColor(value) ?? fallback;
}

function multiplyAlpha(color: RgbaColor, factor: number): RgbaColor {
  return { r: color.r, g: color.g, b: color.b, a: clampByte(color.a * factor) };
}

function scaleColor(color: RgbaColor, factor: number): RgbaColor {
  return {
    r: clampByte(color.r * factor),
    g: clampByte(color.g * factor),
    b: clampByte(color.b * factor),
    a: color.a,
  };
}

function tintColor(color: RgbaColor, tr: number, tg: number, tb: number): RgbaColor {
  return {
    r: clampByte((color.r * tr) / 255),
    g: clampByte((color.g * tg) / 255),
    b: clampByte((color.b * tb) / 255),
    a: color.a,
  };
}

function contrastTextColor(fill: RgbaColor): RgbaColor {
  const luminance = (0.299 * fill.r + 0.587 * fill.g + 0.114 * fill.b) / 255;
  return luminance > 0.62 ? BADGE_TEXT_DARK : BADGE_TEXT_LIGHT;
}

function createPixelBuffer(width: number, height: number): PixelBuffer {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

function fillBackground(buffer: PixelBuffer, color: RgbaColor): void {
  const { data, width, height } = buffer;
  // Subtle cartographic dot-grid dark canvas for unexplored void.
  for (let y = 0; y < height; y += 1) {
    const row = y * width * 4;
    const isDotY = (y & 7) === 0;
    for (let x = 0; x < width; x += 1) {
      const i = row + x * 4;
      const dot = isDotY && (x & 7) === 0 ? 7 : 0;
      data[i] = clampByte(color.r + dot);
      data[i + 1] = clampByte(color.g + dot);
      data[i + 2] = clampByte(color.b + dot + (dot > 0 ? 4 : 0));
      data[i + 3] = 255;
    }
  }
}

function blendPixel(buffer: PixelBuffer, x: number, y: number, color: RgbaColor): void {
  if (x < 0 || y < 0 || x >= buffer.width || y >= buffer.height) return;
  const index = (y * buffer.width + x) * 4;
  const { data } = buffer;
  const alpha = (color.a < 0 ? 0 : color.a > 255 ? 255 : color.a) / 255;
  if (alpha <= 0) return;
  if (alpha >= 1) {
    data[index] = color.r;
    data[index + 1] = color.g;
    data[index + 2] = color.b;
    data[index + 3] = 255;
    return;
  }
  const inverse = 1 - alpha;
  data[index] = Math.round(color.r * alpha + (data[index] ?? 0) * inverse);
  data[index + 1] = Math.round(color.g * alpha + (data[index + 1] ?? 0) * inverse);
  data[index + 2] = Math.round(color.b * alpha + (data[index + 2] ?? 0) * inverse);
  data[index + 3] = 255;
}

function fillSolidRect(
  buffer: PixelBuffer,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: RgbaColor,
): void {
  const minX = Math.max(0, Math.floor(x0));
  const maxX = Math.min(buffer.width - 1, Math.floor(x1));
  const minY = Math.max(0, Math.floor(y0));
  const maxY = Math.min(buffer.height - 1, Math.floor(y1));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) blendPixel(buffer, x, y, color);
  }
}

function drawText(
  buffer: PixelBuffer,
  x: number,
  y: number,
  text: string,
  color: RgbaColor,
  scale = 1,
): void {
  const upper = text.toUpperCase();
  let cx = Math.round(x);
  const cy = Math.round(y);
  for (let i = 0; i < upper.length; i += 1) {
    const glyph = FONT_5X7[upper.charAt(i)] ?? FONT_5X7[' '];
    if (glyph !== undefined) {
      for (let row = 0; row < GLYPH_HEIGHT; row += 1) {
        const line = glyph[row] ?? '';
        for (let col = 0; col < GLYPH_WIDTH; col += 1) {
          if (line.charAt(col) === '1') {
            fillSolidRect(buffer, cx + col * scale, cy + row * scale, cx + (col + 1) * scale - 1, cy + (row + 1) * scale - 1, color);
          }
        }
      }
    }
    cx += (GLYPH_WIDTH + 1) * scale;
  }
}

function measureTextWidth(text: string, scale = 1): number {
  if (text.length === 0) return 0;
  return (text.length * (GLYPH_WIDTH + 1) - 1) * scale;
}

interface ClippedSegment {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function clipSegment(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  width: number,
  height: number,
): ClippedSegment | null {
  const maxX = width - 1;
  const maxY = height - 1;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const p = [-dx, dx, -dy, dy];
  const q = [x0, maxX - x0, y0, maxY - y0];
  let t0 = 0;
  let t1 = 1;
  for (let index = 0; index < 4; index += 1) {
    const pi = p[index];
    const qi = q[index];
    if (pi === undefined || qi === undefined) continue;
    if (pi === 0) {
      if (qi < 0) return null;
      continue;
    }
    const ratio = qi / pi;
    if (pi < 0) {
      if (ratio > t1) return null;
      if (ratio > t0) t0 = ratio;
    } else {
      if (ratio < t0) return null;
      if (ratio < t1) t1 = ratio;
    }
  }
  return {
    x0: Math.round(x0 + t0 * dx),
    y0: Math.round(y0 + t0 * dy),
    x1: Math.round(x0 + t1 * dx),
    y1: Math.round(y0 + t1 * dy),
  };
}

function drawLine(
  buffer: PixelBuffer,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: RgbaColor,
  thickness = 1,
): void {
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return;
  const segment = clipSegment(x0, y0, x1, y1, buffer.width, buffer.height);
  if (segment === null) return;
  let cx = segment.x0;
  let cy = segment.y0;
  const targetX = segment.x1;
  const targetY = segment.y1;
  const deltaX = Math.abs(targetX - cx);
  const stepX = cx < targetX ? 1 : -1;
  const deltaY = -Math.abs(targetY - cy);
  const stepY = cy < targetY ? 1 : -1;
  let error = deltaX + deltaY;
  const weight = Math.max(1, Math.min(4, Math.round(thickness)));
  for (;;) {
    for (let ox = 0; ox < weight; ox += 1) {
      for (let oy = 0; oy < weight; oy += 1) blendPixel(buffer, cx + ox, cy + oy, color);
    }
    if (cx === targetX && cy === targetY) break;
    const doubled = 2 * error;
    if (doubled >= deltaY) {
      error += deltaY;
      cx += stepX;
    }
    if (doubled <= deltaX) {
      error += deltaX;
      cy += stepY;
    }
  }
}

function fillPolygon(buffer: PixelBuffer, points: readonly PixelPoint[], color: RgbaColor): void {
  if (points.length < 3) return;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  const startY = Math.max(0, Math.ceil(minY));
  const endY = Math.min(buffer.height - 1, Math.floor(maxY));
  for (let y = startY; y <= endY; y += 1) {
    const intersections: number[] = [];
    for (let index = 0; index < points.length; index += 1) {
      const a = points[index];
      const b = points[(index + 1) % points.length];
      if (a === undefined || b === undefined) continue;
      const aAbove = a.y <= y && b.y > y;
      const bAbove = b.y <= y && a.y > y;
      if (!aAbove && !bAbove) continue;
      const ratio = (y - a.y) / (b.y - a.y);
      intersections.push(a.x + ratio * (b.x - a.x));
    }
    intersections.sort((left, right) => left - right);
    for (let index = 0; index + 1 < intersections.length; index += 2) {
      const left = intersections[index];
      const right = intersections[index + 1];
      if (left === undefined || right === undefined) continue;
      const startX = Math.max(0, Math.ceil(left));
      const endX = Math.min(buffer.width - 1, Math.floor(right));
      for (let x = startX; x <= endX; x += 1) blendPixel(buffer, x, y, color);
    }
  }
}

function strokePolyline(
  buffer: PixelBuffer,
  points: readonly PixelPoint[],
  closed: boolean,
  color: RgbaColor,
  thickness = 1,
): void {
  for (let index = 0; index + 1 < points.length; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    if (a === undefined || b === undefined) continue;
    drawLine(buffer, a.x, a.y, b.x, b.y, color, thickness);
  }
  if (!closed || points.length < 3) return;
  const last = points[points.length - 1];
  const first = points[0];
  if (last !== undefined && first !== undefined) {
    drawLine(buffer, last.x, last.y, first.x, first.y, color, thickness);
  }
}

function fillCircle(
  buffer: PixelBuffer,
  centerX: number,
  centerY: number,
  radius: number,
  color: RgbaColor,
): void {
  const minX = Math.max(0, Math.floor(centerX - radius));
  const maxX = Math.min(buffer.width - 1, Math.ceil(centerX + radius));
  const minY = Math.max(0, Math.floor(centerY - radius));
  const maxY = Math.min(buffer.height - 1, Math.ceil(centerY + radius));
  const radiusSquared = radius * radius;
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dx = x - centerX;
      const dy = y - centerY;
      if (dx * dx + dy * dy <= radiusSquared) blendPixel(buffer, x, y, color);
    }
  }
}

function strokeCircle(
  buffer: PixelBuffer,
  centerX: number,
  centerY: number,
  radius: number,
  color: RgbaColor,
): void {
  const minX = Math.max(0, Math.floor(centerX - radius - 1));
  const maxX = Math.min(buffer.width - 1, Math.ceil(centerX + radius + 1));
  const minY = Math.max(0, Math.floor(centerY - radius - 1));
  const maxY = Math.min(buffer.height - 1, Math.ceil(centerY + radius + 1));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dist = Math.hypot(x - centerX, y - centerY);
      if (Math.abs(dist - radius) <= 0.8) blendPixel(buffer, x, y, color);
    }
  }
}

function drawPointShape(
  buffer: PixelBuffer,
  icon: MapMarkerIcon,
  x: number,
  y: number,
  radius: number,
  color: RgbaColor,
): void {
  const r = Math.max(2, radius);
  switch (icon) {
    case 'diamond': {
      fillPolygon(buffer, [
        { x, y: y - r - 1 },
        { x: x + r + 1, y },
        { x, y: y + r + 1 },
        { x: x - r - 1, y },
      ], color);
      return;
    }
    case 'circle': {
      fillCircle(buffer, x, y, r + 2, BADGE_BORDER_COLOR);
      fillCircle(buffer, x, y, r, color);
      return;
    }
    case 'triangle': {
      fillPolygon(buffer, [
        { x, y: y - r - 1 },
        { x: x + r + 1, y: y + r },
        { x: x - r - 1, y: y + r },
      ], color);
      return;
    }
    case 'cross': {
      drawLine(buffer, x - r, y - r, x + r, y + r, color, 2);
      drawLine(buffer, x - r, y + r, x + r, y - r, color, 2);
      return;
    }
    case 'flag': {
      drawLine(buffer, x - r, y - r - 1, x - r, y + r, color, 2);
      fillSolidRect(buffer, x - r, y - r - 1, x + r, y - Math.floor(r / 2), color);
      return;
    }
    case 'square':
    default: {
      fillSolidRect(buffer, Math.round(x - r), Math.round(y - r), Math.round(x + r), Math.round(y + r), color);
    }
  }
}

function hotspotCenter(hotspot: MapHotspot): Vec2 | null {
  const bounds = normalizeBounds3D(hotspot.bounds);
  if (bounds !== null) {
    return {
      x: (bounds.min.x + bounds.max.x) / 2 === 0 ? 0 : (bounds.min.x + bounds.max.x) / 2,
      z: (bounds.min.z + bounds.max.z) / 2 === 0 ? 0 : (bounds.min.z + bounds.max.z) / 2,
    };
  }
  if (hotspot.polygon !== undefined) {
    let minX = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;
    let found = false;
    for (const point of hotspot.polygon) {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.z)) continue;
      found = true;
      if (point.x < minX) minX = point.x;
      if (point.x > maxX) maxX = point.x;
      if (point.z < minZ) minZ = point.z;
      if (point.z > maxZ) maxZ = point.z;
    }
    if (found) return { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2 };
  }
  const position = hotspot.position;
  if (position !== undefined && Number.isFinite(position.x) && Number.isFinite(position.z)) {
    return { x: position.x, z: position.z };
  }
  return null;
}

function markerNumberOf(hotspot: MapHotspot, index: number): number {
  if ('marker' in hotspot) {
    const marker = hotspot.marker;
    if (typeof marker === 'number' && Number.isFinite(marker) && marker > 0) return Math.round(marker);
  }
  return index + 1;
}

function resolveRenderLayers(
  layers: readonly MapLayerSelector[] | undefined,
): ReadonlySet<MapLayerBucket> | null {
  if (layers === undefined) return null;
  const allowed = new Set<MapLayerBucket>();
  for (const selector of layers) {
    const bucket = normalizeLayerSelector(selector);
    if (bucket !== null) allowed.add(bucket);
  }
  return allowed;
}

function layerMatches(allowed: ReadonlySet<MapLayerBucket> | null, bucket: MapLayerBucket): boolean {
  return allowed === null || allowed.has(bucket);
}

function worldBoundsCorners(bounds: Bounds3D): readonly Vec2[] {
  return [
    { x: bounds.min.x, z: bounds.min.z },
    { x: bounds.max.x, z: bounds.min.z },
    { x: bounds.max.x, z: bounds.max.z },
    { x: bounds.min.x, z: bounds.max.z },
  ];
}

function fillWorldRect(
  buffer: PixelBuffer,
  transform: MapTransform,
  x: number,
  z: number,
  sizeX: number,
  sizeZ: number,
  color: RgbaColor,
): void {
  if ((transform.rotationDeg ?? 0) === 0) {
    const p0 = worldToPixel(transform, { x, z });
    const p1 = worldToPixel(transform, { x: x + sizeX, z: z + sizeZ });
    const x0 = Math.max(0, Math.floor(Math.min(p0.x, p1.x)));
    const x1 = Math.min(buffer.width - 1, Math.ceil(Math.max(p0.x, p1.x)) - 1);
    const y0 = Math.max(0, Math.floor(Math.min(p0.y, p1.y)));
    const y1 = Math.min(buffer.height - 1, Math.ceil(Math.max(p0.y, p1.y)) - 1);
    if (x1 < x0 || y1 < y0) return;
    fillSolidRect(buffer, x0, y0, x1, y1, color);
    return;
  }
  fillPolygon(buffer, [
    worldToPixel(transform, { x, z }),
    worldToPixel(transform, { x: x + sizeX, z }),
    worldToPixel(transform, { x: x + sizeX, z: z + sizeZ }),
    worldToPixel(transform, { x, z: z + sizeZ }),
  ], color);
}

function niceGridStep(span: number): number {
  const rough = span / 8;
  if (!Number.isFinite(rough) || rough <= 0) return 1;
  if (span <= 40) return 4;
  if (span <= 96) return 8;
  if (span <= 200) return 16;
  const exponent = Math.floor(Math.log10(rough));
  const base = 10 ** exponent;
  const fraction = rough / base;
  const magnitude = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return magnitude * base;
}

function isWaterBlock(kind: string): boolean {
  const k = kind.toLowerCase();
  return k === 'water' || k.endsWith(':water') || k.includes('flowing_water') || k.includes('seagrass') || k.includes('kelp');
}

function isBiomeGrassBlock(kind: string): boolean {
  const k = kind.toLowerCase();
  return k.includes('grass_block') || k === 'short_grass' || k === 'tall_grass' || k === 'fern' || k === 'large_fern' || k.includes('grass_sprouts');
}

function isBiomeLeavesBlock(kind: string): boolean {
  const k = kind.toLowerCase();
  return k.includes('leaves') && !k.includes('golden') && !k.includes('cherry') && !k.includes('azalea');
}

function isCreateMachineBlock(kind: string): boolean {
  return kind.toLowerCase().startsWith('create:');
}

function isStructureBlock(kind: string): boolean {
  const k = kind.toLowerCase();
  return k.includes('planks') || k.includes('brick') || k.includes('cobblestone')
    || k.includes('stairs') || k.includes('slab') || k.includes('chest')
    || k.includes('crafting_table') || k.includes('furnace') || k.includes('barrel')
    || k.includes('bed') || k.includes('door') || k.includes('trapdoor')
    || k.includes('fence') || k.includes('farmland') || k.includes('wheat')
    || k.startsWith('create:');
}

function applyBiomeTint(kind: string, r: number, g: number, b: number): RgbaColor {
  if (isWaterBlock(kind)) {
    return tintColor({ r, g, b, a: 255 }, 68, 132, 224);
  }
  if (isBiomeGrassBlock(kind)) {
    return tintColor({ r, g, b, a: 255 }, 138, 198, 98);
  }
  if (isBiomeLeavesBlock(kind)) {
    const k = kind.toLowerCase();
    if (k.includes('spruce') || k.includes('pine')) {
      return tintColor({ r, g, b, a: 255 }, 96, 148, 102);
    }
    if (k.includes('birch')) {
      return tintColor({ r, g, b, a: 255 }, 132, 184, 96);
    }
    return tintColor({ r, g, b, a: 255 }, 104, 174, 86);
  }
  return { r, g, b, a: 255 };
}

function drawTexturedTerrainCell(
  buffer: PixelBuffer,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  tex: DecodedTexture,
  kind: string,
  shade: number,
): void {
  const tw = tex.width;
  const th = tex.height;
  const spanX = Math.max(1, x1 - x0 + 1);
  const spanY = Math.max(1, y1 - y0 + 1);
  const tint = isWaterBlock(kind)
    ? [68, 132, 224]
    : isBiomeGrassBlock(kind)
      ? [138, 198, 98]
      : isBiomeLeavesBlock(kind)
        ? [104, 174, 86]
        : null;

  for (let py = y0; py <= y1; py += 1) {
    const v = Math.min(th - 1, Math.floor(((py - y0 + 0.5) / spanY) * th));
    const dstRow = py * buffer.width * 4;
    const srcRow = v * tw * 4;
    for (let px = x0; px <= x1; px += 1) {
      const u = Math.min(tw - 1, Math.floor(((px - x0 + 0.5) / spanX) * tw));
      const si = srcRow + u * 4;
      const a = tex.rgba[si + 3] ?? 255;
      if (a < 32) continue;
      let r = tex.rgba[si] ?? 0;
      let g = tex.rgba[si + 1] ?? 0;
      let b = tex.rgba[si + 2] ?? 0;
      if (tint !== null) {
        r = (r * (tint[0] ?? 255)) / 255;
        g = (g * (tint[1] ?? 255)) / 255;
        b = (b * (tint[2] ?? 255)) / 255;
      }
      const di = dstRow + px * 4;
      buffer.data[di] = clampByte(r * shade);
      buffer.data[di + 1] = clampByte(g * shade);
      buffer.data[di + 2] = clampByte(b * shade);
      buffer.data[di + 3] = 255;
    }
  }
}

function drawTerrain(
  buffer: PixelBuffer,
  layout: MapLayout,
  scene: AtlasMapScene,
  options: RenderMapPngOptions,
): void {
  const terrain = scene.terrain;
  if (terrain === undefined || terrain.cells.length === 0) return;

  const cellSize = terrain.cellSize;
  const showRelief = options.showRelief !== false;
  const showTextures = options.showTextures !== false;
  const assetCache = options.assetCache ?? null;
  const ppb = layout.pixelsPerBlock * cellSize;
  const axisAligned = (layout.transform.rotationDeg ?? 0) === 0;

  // Build spatial lookup for fast relief hillshade & shoreline detection.
  const cellGrid = new Map<string, MapResolvedTerrainCell>();
  let minH = Infinity;
  let maxH = -Infinity;
  for (const cell of terrain.cells) {
    cellGrid.set(`${String(cell.x)},${String(cell.z)}`, cell);
    if (cell.height !== undefined) {
      if (cell.height < minH) minH = cell.height;
      if (cell.height > maxH) maxH = cell.height;
    }
  }
  const hasHeights = Number.isFinite(minH) && Number.isFinite(maxH);
  const hSpan = hasHeights ? Math.max(1, maxH - minH) : 1;

  for (const cell of terrain.cells) {
    const kind = cell.blockName ?? cell.kind;
    const water = isWaterBlock(kind);
    const height = cell.height;

    // 1. Directional NW -> SE hillshading + subtle elevation brightness.
    let shade = 1.0;
    let northDrop = 0;
    let westDrop = 0;
    let touchesLand = false;
    if (showRelief && height !== undefined) {
      const north = cellGrid.get(`${String(cell.x)},${String(cell.z - cellSize)}`);
      const south = cellGrid.get(`${String(cell.x)},${String(cell.z + cellSize)}`);
      const west = cellGrid.get(`${String(cell.x - cellSize)},${String(cell.z)}`);
      const east = cellGrid.get(`${String(cell.x + cellSize)},${String(cell.z)}`);

      if (water) {
        touchesLand = (north !== undefined && !isWaterBlock(north.blockName ?? north.kind))
          || (south !== undefined && !isWaterBlock(south.blockName ?? south.kind))
          || (west !== undefined && !isWaterBlock(west.blockName ?? west.kind))
          || (east !== undefined && !isWaterBlock(east.blockName ?? east.kind));
      } else {
        const dhN = north?.height !== undefined ? height - north.height : 0;
        const dhW = west?.height !== undefined ? height - west.height : 0;
        const dhS = south?.height !== undefined ? south.height - height : 0;
        const dhE = east?.height !== undefined ? east.height - height : 0;
        northDrop = north?.height !== undefined ? north.height - height : 0;
        westDrop = west?.height !== undefined ? west.height - height : 0;

        // Positive slope facing NW light brightens; shadow behind higher N/W cliff darkens.
        const slope = (dhN * 0.55 + dhW * 0.45) - (dhS * 0.2 + dhE * 0.15);
        const clampedSlope = Math.max(-3.5, Math.min(3.5, slope));
        const elevBoost = ((height - minH) / hSpan - 0.5) * 0.12;
        shade = Math.max(0.68, Math.min(1.24, 1.0 + clampedSlope * 0.068 + elevBoost));
      }
    }

    // 2. Resolve base color or real texture from compat-mod asset cache.
    const tex = showTextures && assetCache !== null ? assetCache.getBlockFaceTexture(kind, 'up') : null;
    if (axisAligned) {
      const p0 = worldToPixel(layout.transform, { x: cell.x, z: cell.z });
      const p1 = worldToPixel(layout.transform, { x: cell.x + cellSize, z: cell.z + cellSize });
      const x0 = Math.max(0, Math.floor(Math.min(p0.x, p1.x)));
      const x1 = Math.min(buffer.width - 1, Math.ceil(Math.max(p0.x, p1.x)) - 1);
      const y0 = Math.max(0, Math.floor(Math.min(p0.y, p1.y)));
      const y1 = Math.min(buffer.height - 1, Math.ceil(Math.max(p0.y, p1.y)) - 1);
      if (x1 < x0 || y1 < y0) continue;

      if (tex !== null && ppb >= 4) {
        drawTexturedTerrainCell(buffer, x0, y0, x1, y1, tex, kind, shade);
      } else {
        let baseColor = parseColor(cell.color, DEFAULT_HOTSPOT_COLOR);
        if (tex !== null) {
          baseColor = applyBiomeTint(kind, tex.avgColor.r, tex.avgColor.g, tex.avgColor.b);
        }
        const shaded = scaleColor(baseColor, shade);
        fillSolidRect(buffer, x0, y0, x1, y1, shaded);
      }

      // 3. Shoreline & cliff/structure crisp edge accents.
      if (water && touchesLand) {
        fillSolidRect(buffer, x0, y0, x1, y1, SHORELINE_TINT);
      } else if (showRelief && !water && ppb >= 3) {
        // Cast crisp 1px drop shadow along top/left edges when a tall neighbor sits N or W.
        if (northDrop >= 2) {
          fillSolidRect(buffer, x0, y0, x1, Math.min(y1, y0 + (ppb >= 8 ? 1 : 0)), { r: 8, g: 12, b: 20, a: 115 });
        }
        if (westDrop >= 2) {
          fillSolidRect(buffer, x0, y0, Math.min(x1, x0 + (ppb >= 8 ? 1 : 0)), y1, { r: 8, g: 12, b: 20, a: 95 });
        }
      }

      // 4. Crisp outline for Create machinery & player structures when zoomed in.
      if (ppb >= 5 && isCreateMachineBlock(kind)) {
        drawLine(buffer, x0, y0, x1, y0, CREATE_ACCENT, 1);
        drawLine(buffer, x0, y1, x1, y1, CREATE_ACCENT, 1);
        drawLine(buffer, x0, y0, x0, y1, CREATE_ACCENT, 1);
        drawLine(buffer, x1, y0, x1, y1, CREATE_ACCENT, 1);
      } else if (ppb >= 7 && isStructureBlock(kind)) {
        drawLine(buffer, x0, y0, x1, y0, STRUCTURE_OUTLINE, 1);
        drawLine(buffer, x0, y0, x0, y1, STRUCTURE_OUTLINE, 1);
      }
    } else {
      let baseColor = parseColor(cell.color, DEFAULT_HOTSPOT_COLOR);
      if (tex !== null) {
        baseColor = applyBiomeTint(kind, tex.avgColor.r, tex.avgColor.g, tex.avgColor.b);
      }
      fillWorldRect(buffer, layout.transform, cell.x, cell.z, cellSize, cellSize, scaleColor(baseColor, shade));
    }
  }
}

function drawCoverage(buffer: PixelBuffer, layout: MapLayout, scene: AtlasMapScene): void {
  const coverage = scene.coverage;
  if (coverage === undefined) return;
  const exploredColor = multiplyAlpha(parseColor(COVERAGE_EXPLORED_COLOR, DEFAULT_HOTSPOT_COLOR), 0.08);
  const unexploredColor = multiplyAlpha(parseColor(COVERAGE_UNEXPLORED_COLOR, DEFAULT_HOTSPOT_COLOR), 0.52);
  for (const cell of coverage.cells) {
    fillWorldRect(
      buffer,
      layout.transform,
      cell.x,
      cell.z,
      coverage.cellSize,
      coverage.cellSize,
      cell.explored ? exploredColor : unexploredColor,
    );
  }
}

function drawGridAndFrame(
  buffer: PixelBuffer,
  layout: MapLayout,
  options: RenderMapPngOptions,
): void {
  const { bounds, transform } = layout;
  const gridColor = parseColor(options.gridColor, DEFAULT_GRID_COLOR);
  const axisColor = parseColor(options.axisColor, DEFAULT_AXIS_COLOR);
  const width = bounds.max.x - bounds.min.x;
  const depth = bounds.max.z - bounds.min.z;
  const requestedStep = options.gridStep;
  let step = requestedStep !== undefined && Number.isFinite(requestedStep) && requestedStep > 0
    ? requestedStep
    : niceGridStep(Math.max(width, depth));
  const minimumStep = Math.max(width, depth) / 128;
  if (minimumStep > 0 && step < minimumStep) step = minimumStep;
  const tickLength = Math.max(5, Math.min(10, Math.round(Math.min(buffer.width, buffer.height) / 110)));
  const showCoords = options.showCoordinates !== false;
  const topOffset = options.showHeader !== false ? 26 : 0;

  const firstX = Math.ceil(bounds.min.x / step - 1e-9) * step;
  const columns = Math.floor((bounds.max.x - firstX) / step + 1e-9);
  let lastLabelX = -1000;
  for (let index = 0; index <= columns; index += 1) {
    const gridX = firstX + index * step;
    const top = worldToPixel(transform, { x: gridX, z: bounds.min.z });
    const bottom = worldToPixel(transform, { x: gridX, z: bounds.max.z });
    const isChunkLine = Math.abs(gridX % 16) < 1e-6;
    drawLine(buffer, top.x, top.y, bottom.x, bottom.y, isChunkLine ? CHUNK_GRID_COLOR : gridColor, 1);
    if (!isPixelInCanvas(top, buffer.width, buffer.height)) continue;
    drawLine(buffer, top.x, topOffset, top.x, topOffset + tickLength, axisColor, 1);
    if (showCoords && top.x > 46 && top.x < buffer.width - 78 && top.x - lastLabelX >= 52) {
      const lbl = String(Math.round(gridX));
      const lw = measureTextWidth(lbl, 1);
      fillSolidRect(buffer, top.x - lw / 2 - 3, topOffset + 2, top.x + lw / 2 + 3, topOffset + 12, HUD_BG);
      drawText(buffer, top.x - lw / 2, topOffset + 4, lbl, axisColor, 1);
      lastLabelX = top.x;
    }
  }

  const firstZ = Math.ceil(bounds.min.z / step - 1e-9) * step;
  const rows = Math.floor((bounds.max.z - firstZ) / step + 1e-9);
  let lastLabelY = -1000;
  for (let index = 0; index <= rows; index += 1) {
    const gridZ = firstZ + index * step;
    const left = worldToPixel(transform, { x: bounds.min.x, z: gridZ });
    const right = worldToPixel(transform, { x: bounds.max.x, z: gridZ });
    const isChunkLine = Math.abs(gridZ % 16) < 1e-6;
    drawLine(buffer, left.x, left.y, right.x, right.y, isChunkLine ? CHUNK_GRID_COLOR : gridColor, 1);
    if (!isPixelInCanvas(left, buffer.width, buffer.height)) continue;
    drawLine(buffer, 0, left.y, tickLength, left.y, axisColor, 1);
    if (showCoords && left.y > topOffset + 18 && left.y < buffer.height - 34 && left.y - lastLabelY >= 36) {
      const lbl = String(Math.round(gridZ));
      const lw = measureTextWidth(lbl, 1);
      fillSolidRect(buffer, 3, left.y - 5, 3 + lw + 6, left.y + 5, HUD_BG);
      drawText(buffer, 6, left.y - 3, lbl, axisColor, 1);
      lastLabelY = left.y;
    }
  }

  const frame = worldBoundsCorners(bounds).map((corner) => worldToPixel(transform, corner));
  strokePolyline(buffer, frame, true, axisColor, 1);
}

function drawCompassRose(buffer: PixelBuffer, topOffset: number): void {
  const cx = buffer.width - 36;
  const cy = topOffset + 38;
  const r = 22;
  fillCircle(buffer, cx, cy, r + 4, HUD_BG);
  strokeCircle(buffer, cx, cy, r + 4, HUD_BORDER);
  // North red-accent arrow
  fillPolygon(buffer, [
    { x: cx, y: cy - r + 4 },
    { x: cx + 5, y: cy + 2 },
    { x: cx, y: cy - 2 },
  ], { r: 239, g: 68, b: 68, a: 255 });
  fillPolygon(buffer, [
    { x: cx, y: cy - r + 4 },
    { x: cx - 5, y: cy + 2 },
    { x: cx, y: cy - 2 },
  ], { r: 248, g: 113, b: 113, a: 255 });
  // South subtle arrow
  fillPolygon(buffer, [
    { x: cx, y: cy + r - 6 },
    { x: cx + 4, y: cy + 2 },
    { x: cx - 4, y: cy + 2 },
  ], { r: 148, g: 163, b: 184, a: 210 });
  drawText(buffer, cx - 2, cy - r - 2, 'N', { r: 248, g: 113, b: 113, a: 255 }, 1);
  drawText(buffer, cx + r - 5, cy - 3, 'E', HUD_TEXT, 1);
  drawText(buffer, cx - r + 1, cy - 3, 'W', HUD_TEXT, 1);
}

function drawScaleBar(buffer: PixelBuffer, pixelsPerBlock: number): void {
  if (!Number.isFinite(pixelsPerBlock) || pixelsPerBlock <= 0) return;
  const candidates = [1, 2, 4, 8, 16, 32, 64, 128, 256];
  let chosen = 16;
  for (const c of candidates) {
    const px = c * pixelsPerBlock;
    if (px >= 48 && px <= 170) {
      chosen = c;
      break;
    }
    if (px < 48) chosen = c;
  }
  const barPx = Math.max(24, Math.min(200, Math.round(chosen * pixelsPerBlock)));
  const x0 = 14;
  const y0 = buffer.height - 26;
  const label = `${String(chosen)} BLOCKS`;
  const boxW = Math.max(barPx + 16, measureTextWidth(label, 1) + 16);
  fillSolidRect(buffer, x0 - 4, y0 - 12, x0 + boxW, y0 + 14, HUD_BG);
  strokePolyline(buffer, [
    { x: x0 - 4, y: y0 - 12 },
    { x: x0 + boxW, y: y0 - 12 },
    { x: x0 + boxW, y: y0 + 14 },
    { x: x0 - 4, y: y0 + 14 },
  ], true, HUD_BORDER, 1);
  drawText(buffer, x0 + 4, y0 - 8, label, HUD_TEXT, 1);
  // Alternating scale bar ticks
  const half = Math.floor(barPx / 2);
  fillSolidRect(buffer, x0 + 4, y0 + 3, x0 + 4 + half, y0 + 7, HUD_ACCENT);
  fillSolidRect(buffer, x0 + 4 + half, y0 + 3, x0 + 4 + barPx, y0 + 7, HUD_TEXT);
  drawLine(buffer, x0 + 4, y0 + 1, x0 + 4, y0 + 9, HUD_TEXT, 1);
  drawLine(buffer, x0 + 4 + barPx, y0 + 1, x0 + 4 + barPx, y0 + 9, HUD_TEXT, 1);
}

function drawHeaderBar(
  buffer: PixelBuffer,
  layout: MapLayout,
  options: RenderMapPngOptions,
  hasTextures: boolean,
): void {
  const h = 24;
  fillSolidRect(buffer, 0, 0, buffer.width - 1, h - 1, HUD_BG);
  drawLine(buffer, 0, h, buffer.width - 1, h, HUD_BORDER, 1);
  const cx = Math.round(layout.transform.worldOrigin.x);
  const cz = Math.round(layout.transform.worldOrigin.z);
  const spanX = Math.round(layout.bounds.max.x - layout.bounds.min.x);
  const spanZ = Math.round(layout.bounds.max.z - layout.bounds.min.z);
  const title = options.title ?? '2D MAP';
  const modeTag = hasTextures ? 'TEX+RELIEF' : 'RELIEF';
  const hud = `${title} | CTR ${String(cx)},${String(cz)} | SPAN ${String(spanX)}X${String(spanZ)} | ${modeTag} | N=-Z E=+X`;
  drawText(buffer, 10, 8, hud, HUD_TEXT, 1);
}

function drawSelfHeadingCone(
  buffer: PixelBuffer,
  pixel: PixelPoint,
  yawDeg: number,
): void {
  // Minecraft yaw: 0 = South (+Z = down on map), 90 = West (-X = left), -90 = East (+X = right), 180 = North (-Z = up).
  const rad = (yawDeg * Math.PI) / 180;
  const dirX = -Math.sin(rad);
  const dirY = Math.cos(rad);
  const len = 24;
  const spread = 0.42;
  const lx = -Math.sin(rad - spread);
  const ly = Math.cos(rad - spread);
  const rx = -Math.sin(rad + spread);
  const ry = Math.cos(rad + spread);
  fillPolygon(buffer, [
    { x: pixel.x, y: pixel.y },
    { x: pixel.x + lx * len, y: pixel.y + ly * len },
    { x: pixel.x + dirX * (len + 4), y: pixel.y + dirY * (len + 4) },
    { x: pixel.x + rx * len, y: pixel.y + ry * len },
  ], { r: 34, g: 211, b: 238, a: 85 });
  strokeCircle(buffer, pixel.x, pixel.y, 11, { r: 34, g: 211, b: 238, a: 220 });
}

function resolveMarkerScale(width: number, height: number, override: number | undefined): number {
  if (override !== undefined && Number.isFinite(override)) {
    return Math.max(1, Math.min(4, Math.round(override)));
  }
  return Math.max(1, Math.min(3, Math.floor(Math.min(width, height) / 360)));
}

interface BadgeMetrics {
  readonly scale: number;
  readonly width: number;
  readonly height: number;
}

function badgeMetrics(marker: number, scale: number): BadgeMetrics {
  const digitCount = String(marker).length;
  const textWidth = digitCount * GLYPH_WIDTH * scale + (digitCount - 1) * scale;
  const padding = 2 * scale;
  return {
    scale,
    width: textWidth + padding * 2 + 4,
    height: GLYPH_HEIGHT * scale + padding * 2 + 4,
  };
}

function drawMarkerBadge(
  buffer: PixelBuffer,
  marker: number,
  anchorX: number,
  anchorY: number,
  fill: RgbaColor,
  scale: number,
): PixelPoint | null {
  const metrics = badgeMetrics(marker, scale);
  if (metrics.width > buffer.width || metrics.height > buffer.height) return null;
  const left = Math.max(0, Math.min(buffer.width - metrics.width, Math.round(anchorX - metrics.width / 2)));
  const top = Math.max(0, Math.min(buffer.height - metrics.height, Math.round(anchorY - metrics.height / 2)));
  // Drop shadow + crisp dark border + white inner rim
  fillSolidRect(buffer, left + 2, top + 2, left + metrics.width + 1, top + metrics.height + 1, { r: 0, g: 0, b: 0, a: 120 });
  fillSolidRect(buffer, left, top, left + metrics.width - 1, top + metrics.height - 1, BADGE_BORDER_COLOR);
  fillSolidRect(buffer, left + 1, top + 1, left + metrics.width - 2, top + metrics.height - 2, { r: 255, g: 255, b: 255, a: 185 });
  fillSolidRect(buffer, left + 2, top + 2, left + metrics.width - 3, top + metrics.height - 3, fill);
  const textColor = contrastTextColor(fill);
  const padding = 2 * metrics.scale + 2;
  drawText(buffer, left + padding, top + padding, String(marker), textColor, metrics.scale);
  return { x: Math.floor(left + metrics.width / 2), y: Math.floor(top + metrics.height / 2) };
}

function isAtlasScene(scene: MapScene): scene is AtlasMapScene {
  if (!('pixelWidth' in scene) || !('pixelHeight' in scene) || !('hotspotIndex' in scene)) return false;
  return typeof scene.pixelWidth === 'number'
    && typeof scene.pixelHeight === 'number'
    && Array.isArray(scene.hotspotIndex);
}

function resolveRenderLayout(
  scene: MapScene,
  ext: AtlasMapScene | null,
  options: RenderMapPngOptions,
): MapLayout {
  const bounds = normalizeBounds3D(scene.bounds) ?? {
    min: { x: -DEFAULT_MAP_VIEW_RADIUS, y: 0, z: -DEFAULT_MAP_VIEW_RADIUS },
    max: { x: DEFAULT_MAP_VIEW_RADIUS, y: 0, z: DEFAULT_MAP_VIEW_RADIUS },
  };
  const zoom = scene.zoom;
  if (options.width !== undefined || options.height !== undefined) {
    return createMapLayout({
      bounds,
      zoom,
      ...(options.width !== undefined ? { width: options.width } : {}),
      ...(options.height !== undefined ? { height: options.height } : {}),
    });
  }
  if (ext !== null) {
    return createMapLayout({ bounds, width: ext.pixelWidth, height: ext.pixelHeight, zoom: ext.zoom });
  }
  if (scene.transform !== undefined) {
    const width = clampPixelSize(MAP_DEFAULT_PIXELS, MAP_DEFAULT_PIXELS);
    const height = clampPixelSize(MAP_DEFAULT_PIXELS, MAP_DEFAULT_PIXELS);
    const transform = toMapPixelTransform(scene.transform);
    return {
      bounds,
      width,
      height,
      zoom,
      pixelsPerBlock: transform.pixelsPerBlock,
      transform,
    };
  }
  return createMapLayout({ bounds, zoom });
}

interface SceneHotspotEntry {
  readonly hotspot: MapHotspot;
  readonly marker: number;
  readonly layerId: MapLayerBucket;
  readonly style: MapHotspotStyle;
}

function collectSceneHotspots(scene: MapScene): readonly SceneHotspotEntry[] {
  const entries: SceneHotspotEntry[] = [];
  const hotspots = scene.hotspots;
  for (let index = 0; index < hotspots.length; index += 1) {
    const hotspot = hotspots[index];
    if (hotspot === undefined) continue;
    entries.push({
      hotspot,
      marker: markerNumberOf(hotspot, index),
      layerId: layerBucketOfHotspot(hotspot),
      style: resolveHotspotStyle(hotspot),
    });
  }
  return entries;
}

export function renderRtsSurfacePng(
  scene: MapScene,
  options: RenderMapPngOptions = {},
): RenderMapPngResult {
  const ext = isAtlasScene(scene) ? scene : null;
  const layout = resolveRenderLayout(scene, ext, options);
  const { width, height, transform, bounds } = layout;
  const buffer = createPixelBuffer(width, height);
  fillBackground(buffer, parseColor(options.backgroundColor, DEFAULT_BACKGROUND));
  const allowedLayers = resolveRenderLayers(options.layers);

  if (ext !== null && options.showTerrain !== false && layerMatches(allowedLayers, 'terrain')) {
    drawTerrain(buffer, layout, ext, options);
  }
  if (ext !== null && options.showCoverage !== false && layerMatches(allowedLayers, 'coverage')) {
    drawCoverage(buffer, layout, ext);
  }
  if (options.grid !== false) drawGridAndFrame(buffer, layout, options);

  const entries = collectSceneHotspots(scene);
  const showHotspots = options.showHotspots !== false;
  const showMarkers = options.showMarkers !== false;
  const shapeRadius = Math.max(3, Math.min(6, Math.round(Math.min(width, height) / 220)));
  const markerScale = resolveMarkerScale(width, height, options.markerScale);

  if (showHotspots) {
    for (const entry of entries) {
      if (!layerMatches(allowedLayers, entry.layerId)) continue;
      const { hotspot, style } = entry;
      const color = parseColor(style.color, DEFAULT_HOTSPOT_COLOR);
      const polygon = hotspot.polygon;
      if (polygon !== undefined && polygon.length >= 3) {
        const points = polygon
          .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.z))
          .map((point) => worldToPixel(transform, point));
        if (points.length >= 3) {
          fillPolygon(buffer, points, multiplyAlpha(color, 52 / 255));
          strokePolyline(buffer, points, true, BADGE_BORDER_COLOR, 3);
          strokePolyline(buffer, points, true, multiplyAlpha(color, 235 / 255), 2);
          continue;
        }
      }
      const boundsValue = normalizeBounds3D(hotspot.bounds);
      if (boundsValue !== null) {
        const corners = worldBoundsCorners(boundsValue).map((corner) => worldToPixel(transform, corner));
        fillPolygon(buffer, corners, multiplyAlpha(color, 36 / 255));
        strokePolyline(buffer, corners, true, multiplyAlpha(BADGE_BORDER_COLOR, 0.7), 3);
        strokePolyline(buffer, corners, true, color, 2);
        continue;
      }
      const center = hotspotCenter(hotspot);
      if (center === null) continue;
      const pixel = worldToPixel(transform, center);
      if (hotspot.subtype === 'self') {
        const rawYaw = hotspot.metadata?.['yawDeg'];
        if (typeof rawYaw === 'number' && Number.isFinite(rawYaw)) {
          drawSelfHeadingCone(buffer, pixel, rawYaw);
        }
      }
      drawPointShape(buffer, style.icon, pixel.x, pixel.y, shapeRadius, color);
    }
  }

  const rawMaxMarkers = options.maxMarkers;
  const maxMarkers = rawMaxMarkers === undefined || !Number.isFinite(rawMaxMarkers)
    ? DEFAULT_MAX_MARKERS
    : Math.max(0, Math.min(MAX_RENDER_MARKERS, Math.round(rawMaxMarkers)));
  const markerIndex: MapMarkerPlacement[] = [];
  let drawnMarkers = 0;
  for (const entry of entries) {
    const { hotspot, marker, layerId, style } = entry;
    const center = hotspotCenter(hotspot);
    const anchor = center === null ? null : worldToPixel(transform, center);
    const fallbackX = clampPixelIndex(anchor?.x ?? 0, width);
    const fallbackY = clampPixelIndex(anchor?.y ?? 0, height);
    let skipReason: MapMarkerSkipReason | undefined;
    let position: PixelPoint | null = null;
    if (!layerMatches(allowedLayers, layerId)) {
      skipReason = 'layer';
    } else if (!showMarkers) {
      skipReason = 'hidden';
    } else if (anchor === null || center === null) {
      skipReason = 'invalid';
    } else if (!isPixelInCanvas(anchor, width, height)) {
      skipReason = 'outside-canvas';
    } else if (drawnMarkers >= maxMarkers) {
      skipReason = 'limit';
    } else {
      const color = parseColor(style.color, DEFAULT_HOTSPOT_COLOR);
      position = drawMarkerBadge(buffer, marker, anchor.x, anchor.y, color, markerScale);
      if (position === null) skipReason = 'invalid';
      else drawnMarkers += 1;
    }
    markerIndex.push(position !== null && skipReason === undefined
      ? { marker, id: hotspot.id, x: position.x, y: position.y, drawn: true }
      : {
        marker,
        id: hotspot.id,
        x: fallbackX,
        y: fallbackY,
        drawn: false,
        ...(skipReason !== undefined ? { reason: skipReason } : {}),
      });
  }

  // Cartographic HUD overlays (drawn last so they stay crisp & unobstructed).
  const topOffset = options.showHeader !== false ? 25 : 0;
  if (options.showHeader !== false && width >= 256) {
    drawHeaderBar(buffer, layout, options, (options.assetCache?.getStats().textures ?? 0) > 0 && options.showTextures !== false);
  }
  if (options.showCompass !== false && width >= 256 && height >= 256) {
    drawCompassRose(buffer, topOffset);
  }
  if (options.showScaleBar !== false && width >= 256 && height >= 200) {
    drawScaleBar(buffer, layout.pixelsPerBlock);
  }

  const png = encodePngRgba(width, height, buffer.data);
  return {
    png,
    width,
    height,
    markerIndex,
    transform: {
      worldOrigin: { ...transform.worldOrigin },
      pixelOrigin: { ...transform.pixelOrigin },
      pixelsPerBlock: transform.pixelsPerBlock,
      ...(transform.rotationDeg !== undefined ? { rotationDeg: transform.rotationDeg } : {}),
    },
    worldBounds: bounds,
    drawnMarkers,
  };
}

function buildImageHotspotIndex(
  scene: MapScene,
  result: RenderMapPngResult,
  ext: AtlasMapScene | null,
): readonly AtlasHotspotIndexEntry[] {
  const atlasEntries = new Map<string, AtlasHotspotIndexEntry>();
  if (ext !== null) {
    for (const entry of ext.hotspotIndex) atlasEntries.set(`${entry.marker}:${entry.id}`, entry);
  }
  const entries: AtlasHotspotIndexEntry[] = [];
  const hotspots = scene.hotspots;
  for (let index = 0; index < hotspots.length; index += 1) {
    const hotspot = hotspots[index];
    if (hotspot === undefined) continue;
    const marker = markerNumberOf(hotspot, index);
    const base = atlasEntries.get(`${marker}:${hotspot.id}`);
    const style = resolveHotspotStyle(hotspot);
    const center = base?.center ?? hotspotCenter(hotspot) ?? { x: 0, z: 0 };
    const pixel = worldToPixel(result.transform, center);
    const rawConfidence = base?.confidence ?? hotspot.confidence;
    const confidence = Number.isFinite(rawConfidence)
      ? Math.max(0, Math.min(1, rawConfidence))
      : 0;
    const subtype = base?.subtype ?? hotspot.subtype;
    const affiliation = base?.affiliation ?? hotspot.affiliation;
    entries.push({
      marker,
      id: hotspot.id,
      type: hotspot.type,
      label: hotspot.label,
      layerId: base?.layerId ?? layerBucketOfHotspot(hotspot),
      color: base?.color ?? style.color,
      center,
      pixel,
      inCanvas: isPixelInCanvas(pixel, result.width, result.height),
      confidence,
      status: base?.status ?? (hotspot.layer === 'realtime' ? 'live' : 'active'),
      ...(subtype !== undefined ? { subtype } : {}),
      ...(affiliation !== undefined ? { affiliation } : {}),
    });
  }
  return entries;
}

export function renderRtsSurfaceImage(
  scene: MapScene,
  options: RenderMapPngOptions = {},
): MapImageResult {
  const rendered = renderRtsSurfacePng(scene, options);
  const ext = isAtlasScene(scene) ? scene : null;
  return {
    imageBase64: rendered.png.toString('base64'),
    mimeType: 'image/png',
    width: rendered.width,
    height: rendered.height,
    legend: scene.legend,
    hotspotIndex: buildImageHotspotIndex(scene, rendered, ext),
    transform: rendered.transform,
    worldBounds: rendered.worldBounds,
    markerIndex: rendered.markerIndex,
    generatedAt: scene.generatedAt,
  };
}
