/**
 * PNG renderer adapter for perception map scenes.
 *
 * This file lives outside the `perception` domain module because it depends on
 * Node's zlib (the domain service stays zero-I/O). It renders a `MapScene` (in
 * particular an `AtlasMapScene` from `MapService`) into a real RGBA PNG using a
 * minimal built-in PNG encoder, a deterministic bitmap digit font for marker
 * numbers, and no third-party dependencies.
 *
 * Rendering is stateless and deterministic: identical scene + options produce
 * byte-identical PNG output.
 */
import { deflateSync } from 'node:zlib';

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
} from '../../modules/perception/map-service.ts';
import type {
  Bounds3D,
  MapHotspot,
  MapLegendEntry,
  MapScene,
  MapTransform,
  Vec2,
} from '../../modules/perception/types.ts';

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
  /** Background color (default `#10151c`). */
  readonly backgroundColor?: string;
  /** Draw resolved terrain cells when the scene carries them (default true). */
  readonly showTerrain?: boolean;
  /** Draw coverage cells when the scene carries them (default true). */
  readonly showCoverage?: boolean;
  /** Draw hotspot footprints/shapes (default true). */
  readonly showHotspots?: boolean;
  /** Draw numbered marker badges (default true). */
  readonly showMarkers?: boolean;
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
  /** Badge center x in canvas pixels; always within `[0, width - 1]`. */
  readonly x: number;
  /** Badge center y in canvas pixels; always within `[0, height - 1]`. */
  readonly y: number;
  readonly drawn: boolean;
  readonly reason?: MapMarkerSkipReason;
}

export interface RenderMapPngResult {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  /** One entry per scene hotspot in marker order, including skipped markers. */
  readonly markerIndex: readonly MapMarkerPlacement[];
  readonly transform: MapPixelTransform;
  readonly worldBounds: Bounds3D;
  readonly drawnMarkers: number;
}

/** AI/WebUI-friendly image payload: base64 PNG plus legend/index/transform. */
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

const PNG_SIGNATURE: Buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const DEFAULT_BACKGROUND: RgbaColor = { r: 0x10, g: 0x15, b: 0x1c, a: 255 };
const DEFAULT_GRID_COLOR: RgbaColor = { r: 255, g: 255, b: 255, a: 24 };
const DEFAULT_AXIS_COLOR: RgbaColor = { r: 147, g: 197, b: 253, a: 190 };
const DEFAULT_HOTSPOT_COLOR: RgbaColor = { r: 148, g: 163, b: 184, a: 255 };
const BADGE_BORDER_COLOR: RgbaColor = { r: 9, g: 13, b: 22, a: 255 };
const BADGE_TEXT_DARK: RgbaColor = { r: 11, g: 18, b: 32, a: 255 };
const BADGE_TEXT_LIGHT: RgbaColor = { r: 255, g: 255, b: 255, a: 255 };
const DEFAULT_MAX_MARKERS = 64;
const MAX_RENDER_MARKERS = 512;

const GLYPH_WIDTH = 5;
const GLYPH_HEIGHT = 7;
/** 5×7 bitmap digits 0..9 (rows top→bottom, '1' = filled). */
const DIGIT_GLYPHS: readonly (readonly string[])[] = [
  ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  ['11111', '10000', '10000', '11110', '00001', '00001', '11110'],
  ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
];

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let entry = 0; entry < 256; entry += 1) {
    let value = entry;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xed_b8_83_20 ^ (value >>> 1) : value >>> 1;
    }
    table[entry] = value >>> 0;
  }
  return table;
}

const CRC_TABLE: Uint32Array = buildCrcTable();

function crc32Bytes(bytes: Uint8Array): number {
  let crc = 0xff_ff_ff_ff;
  for (const value of bytes) {
    const tableEntry = CRC_TABLE[(crc ^ value) & 0xff] ?? 0;
    crc = tableEntry ^ (crc >>> 8);
  }
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  chunk.set(data, 8);
  const crc = crc32Bytes(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

function encodeIhdr(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return ihdr;
}

/**
 * Minimal PNG encoder: 8-bit RGBA (color type 6), filter 0 scanlines, one IDAT
 * chunk compressed with zlib. Throws `RangeError` on invalid dimensions/data.
 */
export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError('encodePngRgba: width and height must be positive integers');
  }
  const expected = width * height * 4;
  if (rgba.length < expected) {
    throw new RangeError(`encodePngRgba: expected ${expected} bytes, got ${rgba.length}`);
  }
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    const sourceStart = y * stride;
    raw.set(rgba.subarray(sourceStart, sourceStart + stride), rowStart + 1);
  }
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', encodeIhdr(width, height)),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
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
  const scaled = Math.round(color.a * factor);
  const alpha = scaled < 0 ? 0 : scaled > 255 ? 255 : scaled;
  return { r: color.r, g: color.g, b: color.b, a: alpha };
}

function contrastTextColor(fill: RgbaColor): RgbaColor {
  const luminance = (0.299 * fill.r + 0.587 * fill.g + 0.114 * fill.b) / 255;
  return luminance > 0.62 ? BADGE_TEXT_DARK : BADGE_TEXT_LIGHT;
}

function createPixelBuffer(width: number, height: number): PixelBuffer {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

function fillBackground(buffer: PixelBuffer, color: RgbaColor): void {
  const { data } = buffer;
  for (let index = 0; index < data.length; index += 4) {
    data[index] = color.r;
    data[index + 1] = color.g;
    data[index + 2] = color.b;
    data[index + 3] = 255;
  }
}

/** Alpha-composites one pixel over the (always opaque) buffer. */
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
  const minX = Math.max(0, x0);
  const maxX = Math.min(buffer.width - 1, x1);
  const minY = Math.max(0, y0);
  const maxY = Math.min(buffer.height - 1, y1);
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) blendPixel(buffer, x, y, color);
  }
}

interface ClippedSegment {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** Liang–Barsky clip of a segment to the integer pixel grid. */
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

/** Scanline even-odd fill of a polygon in pixel coordinates. */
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
  const exponent = Math.floor(Math.log10(rough));
  const base = 10 ** exponent;
  const fraction = rough / base;
  const magnitude = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return magnitude * base;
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
  const tickLength = Math.max(4, Math.min(10, Math.round(Math.min(buffer.width, buffer.height) / 128)));

  const firstX = Math.ceil(bounds.min.x / step - 1e-9) * step;
  const columns = Math.floor((bounds.max.x - firstX) / step + 1e-9);
  for (let index = 0; index <= columns; index += 1) {
    const gridX = firstX + index * step;
    const top = worldToPixel(transform, { x: gridX, z: bounds.min.z });
    const bottom = worldToPixel(transform, { x: gridX, z: bounds.max.z });
    drawLine(buffer, top.x, top.y, bottom.x, bottom.y, gridColor, 1);
    if (!isPixelInCanvas(top, buffer.width, buffer.height)) continue;
    const inward = worldToPixel(transform, { x: gridX, z: bounds.min.z + step });
    const dx = inward.x - top.x;
    const dy = inward.y - top.y;
    const length = Math.hypot(dx, dy);
    if (length > 1e-9) {
      drawLine(buffer, top.x, top.y, top.x + (dx / length) * tickLength, top.y + (dy / length) * tickLength, axisColor, 1);
    }
  }

  const firstZ = Math.ceil(bounds.min.z / step - 1e-9) * step;
  const rows = Math.floor((bounds.max.z - firstZ) / step + 1e-9);
  for (let index = 0; index <= rows; index += 1) {
    const gridZ = firstZ + index * step;
    const left = worldToPixel(transform, { x: bounds.min.x, z: gridZ });
    const right = worldToPixel(transform, { x: bounds.max.x, z: gridZ });
    drawLine(buffer, left.x, left.y, right.x, right.y, gridColor, 1);
    if (!isPixelInCanvas(left, buffer.width, buffer.height)) continue;
    const inward = worldToPixel(transform, { x: bounds.min.x + step, z: gridZ });
    const dx = inward.x - left.x;
    const dy = inward.y - left.y;
    const length = Math.hypot(dx, dy);
    if (length > 1e-9) {
      drawLine(buffer, left.x, left.y, left.x + (dx / length) * tickLength, left.y + (dy / length) * tickLength, axisColor, 1);
    }
  }

  const frame = worldBoundsCorners(bounds).map((corner) => worldToPixel(transform, corner));
  strokePolyline(buffer, frame, true, axisColor, 1);
}

function drawTerrain(buffer: PixelBuffer, layout: MapLayout, scene: AtlasMapScene): void {
  const terrain = scene.terrain;
  if (terrain === undefined) return;
  for (const cell of terrain.cells) {
    const color = parseColor(cell.color, DEFAULT_HOTSPOT_COLOR);
    fillWorldRect(buffer, layout.transform, cell.x, cell.z, terrain.cellSize, terrain.cellSize, color);
  }
}

function drawCoverage(buffer: PixelBuffer, layout: MapLayout, scene: AtlasMapScene): void {
  const coverage = scene.coverage;
  if (coverage === undefined) return;
  const exploredColor = multiplyAlpha(parseColor(COVERAGE_EXPLORED_COLOR, DEFAULT_HOTSPOT_COLOR), 0.14);
  const unexploredColor = multiplyAlpha(parseColor(COVERAGE_UNEXPLORED_COLOR, DEFAULT_HOTSPOT_COLOR), 0.62);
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

function resolveMarkerScale(width: number, height: number, override: number | undefined): number {
  if (override !== undefined && Number.isFinite(override)) {
    return Math.max(1, Math.min(4, Math.round(override)));
  }
  return Math.max(1, Math.min(3, Math.floor(Math.min(width, height) / 256)));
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
    width: textWidth + padding * 2 + 2,
    height: GLYPH_HEIGHT * scale + padding * 2 + 2,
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
  fillSolidRect(buffer, left, top, left + metrics.width - 1, top + metrics.height - 1, BADGE_BORDER_COLOR);
  fillSolidRect(buffer, left + 1, top + 1, left + metrics.width - 2, top + metrics.height - 2, fill);
  const textColor = contrastTextColor(fill);
  const padding = 2 * metrics.scale + 1;
  const textTop = top + padding;
  let cursorX = left + padding;
  const text = String(marker);
  for (const character of text) {
    const glyph = DIGIT_GLYPHS[character.charCodeAt(0) - 48];
    if (glyph !== undefined) {
      for (let row = 0; row < GLYPH_HEIGHT; row += 1) {
        const rowPattern = glyph[row];
        if (rowPattern === undefined) continue;
        for (let column = 0; column < GLYPH_WIDTH; column += 1) {
          if (rowPattern.charAt(column) !== '1') continue;
          const pixelX = cursorX + column * metrics.scale;
          const pixelY = textTop + row * metrics.scale;
          fillSolidRect(
            buffer,
            pixelX,
            pixelY,
            pixelX + metrics.scale - 1,
            pixelY + metrics.scale - 1,
            textColor,
          );
        }
      }
    }
    cursorX += (GLYPH_WIDTH + 1) * metrics.scale;
  }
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

/**
 * Renders a `MapScene` to PNG.
 *
 * Scene bounds/zoom determine the default canvas and transform; `options.width`
 * / `options.height` resize the canvas (re-fitting the same world bounds).
 * `markerIndex` always has one entry per scene hotspot and its `marker` numbers
 * match the badges drawn on the image (numbers beyond `maxMarkers`, hidden
 * layers or outside the canvas are listed with `drawn: false`).
 */
export function renderMapPng(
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
    drawTerrain(buffer, layout, ext);
  }
  if (ext !== null && options.showCoverage !== false && layerMatches(allowedLayers, 'coverage')) {
    drawCoverage(buffer, layout, ext);
  }
  if (options.grid !== false) drawGridAndFrame(buffer, layout, options);

  const entries = collectSceneHotspots(scene);
  const showHotspots = options.showHotspots !== false;
  const showMarkers = options.showMarkers !== false;
  const shapeRadius = Math.max(3, Math.min(6, Math.round(Math.min(width, height) / 256)));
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
          fillPolygon(buffer, points, multiplyAlpha(color, 70 / 255));
          strokePolyline(buffer, points, true, multiplyAlpha(color, 230 / 255), 2);
          continue;
        }
      }
      const boundsValue = normalizeBounds3D(hotspot.bounds);
      if (boundsValue !== null) {
        const corners = worldBoundsCorners(boundsValue).map((corner) => worldToPixel(transform, corner));
        fillPolygon(buffer, corners, multiplyAlpha(color, 46 / 255));
        strokePolyline(buffer, corners, true, color, 2);
        continue;
      }
      const center = hotspotCenter(hotspot);
      if (center === null) continue;
      const pixel = worldToPixel(transform, center);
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

/**
 * Builds the marker→hotspot index against the *rendered* transform so
 * pixel coordinates stay correct even when options resize the canvas.
 */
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

/**
 * Convenience wrapper for AI/UI consumers: renders the PNG and returns the
 * base64 payload together with legend, marker→hotspot index, transform and
 * world bounds. `hotspotIndex` carries the same markers/labels/colors as the
 * scene but its `pixel`/`inCanvas` fields are recomputed against the rendered
 * transform (so they stay correct when options resize the canvas).
 */
export function renderMapImage(
  scene: MapScene,
  options: RenderMapPngOptions = {},
): MapImageResult {
  const rendered = renderMapPng(scene, options);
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
