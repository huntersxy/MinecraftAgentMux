/**
 * Pure SVG structural renderers: monochrome plan/elevation audits and an
 * isometric line-art view. No runtime, filesystem or canvas dependencies.
 */
import {
  isCropBlock,
  isStructureBlockName,
} from '../knowledge/index.ts';
import { firstTruthy, isRecord, readField } from './guards.ts';
import type { Vec3 } from './types.ts';

export interface StructureFeature {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface RenderedStructureSvg {
  readonly svg: string;
  readonly center: Vec3;
  readonly radius: number;
  readonly minY: number;
  readonly maxY: number;
  readonly blockCount: number;
  readonly features: StructureFeature[];
}

export interface StructureRenderOptions {
  readonly blocks?: readonly unknown[] | null | undefined;
  readonly entities?: readonly unknown[] | null | undefined;
  readonly center?: unknown;
  readonly radius?: unknown;
  readonly minY?: unknown;
  readonly maxY?: unknown;
  readonly style?: string | undefined;
}

interface TopCell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly block: unknown;
}

function keyOf(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function cellKey(x: number, z: number): string {
  return `${x},${z}`;
}

function textValue(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'bigint':
      return String(value);
    case 'symbol':
      return value.toString();
    default:
      return '';
  }
}

function escapeXml(value: unknown): string {
  const entities: Readonly<Record<string, string>> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;',
  };
  return textValue(value).replace(/[&<>"']/g, (character) => entities[character] ?? character);
}

function isAir(block: unknown): boolean {
  if (!block) return true;
  if (readField(block, 'isAir')) return true;
  const name = textValue(readField(block, 'name')).toLowerCase();
  return name === 'air' || name === 'cave_air' || name === 'void_air';
}

function propertiesOf(block: unknown): Readonly<Record<string, unknown>> {
  const properties = readField(block, 'properties');
  return isRecord(properties) ? properties : {};
}

function boolProperty(block: unknown, name: string): boolean {
  const value = propertiesOf(block)[name];
  return value === true || value === 'true' || value === 1 || value === '1';
}

function normalizedName(block: unknown): string {
  return textValue(readField(block, 'name')).toLowerCase().replace(/^minecraft:/, '');
}

function isFenceLike(block: unknown): boolean {
  const name = normalizedName(block);
  return name.endsWith('_fence') || name.endsWith('_fence_gate')
    || name.endsWith('_wall') || name === 'iron_bars';
}

function blockLabel(block: unknown): string {
  const name = normalizedName(block);
  if (name.endsWith('_fence_gate')) return 'G';
  if (name.endsWith('_fence')) return 'F';
  if (name.endsWith('_door')) return 'D';
  if (name.includes('glass')) return '□';
  if (name.includes('water')) return '≈';
  if (name.includes('farmland')) return '≡';
  if (name.endsWith('_planks')) return 'P';
  if (name.includes('log')) return 'L';
  if (name.includes('stone') || name.includes('cobble')) return 'S';
  if (name === 'grass_block') return '·';
  return name.slice(0, 1).toUpperCase() || '?';
}

function drawSolid(x: number, y: number, size: number, block: unknown): string {
  const inset = 7;
  const name = normalizedName(block);
  const hatch = name.includes('glass')
    ? ''
    : `<path d="M${x + inset},${y + size - inset} L${x + size - inset},${y + inset} M${x + inset},${y + inset} L${x + size - inset},${y + size - inset}" class="hatch"/>`;
  return `<rect x="${x + 4}" y="${y + 4}" width="${size - 8}" height="${size - 8}" class="solid"/>${hatch}<text x="${x + size / 2}" y="${y + size / 2 + 5}" class="label">${escapeXml(blockLabel(block))}</text>`;
}

interface FenceNeighbours {
  readonly north: boolean;
  readonly south: boolean;
  readonly west: boolean;
  readonly east: boolean;
}

function drawConnections(
  x: number,
  y: number,
  size: number,
  block: unknown,
  neighbours: FenceNeighbours,
): string {
  const cx = x + size / 2;
  const cy = y + size / 2;
  const lines: string[] = [];
  if (neighbours.north) lines.push(`<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${y + 2}" class="fence"/>`);
  if (neighbours.south) lines.push(`<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${y + size - 2}" class="fence"/>`);
  if (neighbours.west) lines.push(`<line x1="${cx}" y1="${cy}" x2="${x + 2}" y2="${cy}" class="fence"/>`);
  if (neighbours.east) lines.push(`<line x1="${cx}" y1="${cy}" x2="${x + size - 2}" y2="${cy}" class="fence"/>`);
  const gate = normalizedName(block).endsWith('_fence_gate');
  if (gate && boolProperty(block, 'open')) {
    const rawFacing = propertiesOf(block)['facing'];
    const facing = textValue(firstTruthy(rawFacing, 'north')).toLowerCase();
    const dx = facing === 'east' || facing === 'west' ? size * 0.34 : size * 0.16;
    const dy = facing === 'east' || facing === 'west' ? size * 0.16 : size * 0.34;
    lines.push(`<line x1="${cx}" y1="${cy}" x2="${cx + dx}" y2="${cy - dy}" class="gate-open"/><line x1="${cx}" y1="${cy}" x2="${cx - dx}" y2="${cy + dy}" class="gate-open"/>`);
  } else if (gate) {
    lines.push(`<line x1="${x + size * 0.25}" y1="${y + size * 0.18}" x2="${x + size * 0.25}" y2="${y + size * 0.82}" class="gate"/><line x1="${x + size * 0.75}" y1="${y + size * 0.18}" x2="${x + size * 0.75}" y2="${y + size * 0.82}" class="gate"/>`);
  }
  lines.push(`<circle cx="${cx}" cy="${cy}" r="5" class="post"/>`);
  lines.push(`<text x="${cx}" y="${y + size - 5}" class="label">${escapeXml(blockLabel(block))}</text>`);
  return lines.join('');
}

function drawDoor(x: number, y: number, size: number, block: unknown): string {
  const properties = propertiesOf(block);
  const rawFacing = properties['facing'];
  const facing = textValue(firstTruthy(rawFacing, 'north')).toLowerCase();
  const open = boolProperty(block, 'open');
  const cx = x + size / 2;
  const cy = y + size / 2;
  const horizontal = facing === 'east' || facing === 'west';
  const endX = open
    ? (horizontal ? x + size - 5 : cx)
    : (horizontal ? x + 5 : cx);
  const endY = open
    ? (horizontal ? cy : y + size - 5)
    : (horizontal ? cy : y + 5);
  return `<circle cx="${cx}" cy="${cy}" r="4" class="post"/><line x1="${cx}" y1="${cy}" x2="${endX}" y2="${endY}" class="door"/><text x="${cx}" y="${y + size - 5}" class="label">D${open ? '↑' : ''}</text>`;
}

function entityGlyph(entity: unknown): string {
  const name = normalizedName(entity);
  const tail = name.includes(':') ? (name.split(':').pop() ?? '') : name;
  const clean = tail.replace(/[^a-z0-9]/g, '');
  if (readField(entity, 'type') === 'player' || readField(entity, 'kind') === 'player') return '@';
  if (clean.length) return (clean.slice(0, 1)).toUpperCase();
  return '@';
}

function drawEntity(
  entity: unknown,
  x0: number,
  z0: number,
  cell: number,
  left: number,
  top: number,
): string {
  const position = readField(entity, 'position');
  const px = left + (Number(readField(position, 'x')) - x0 + 0.5) * cell;
  const py = top + (Number(readField(position, 'z')) - z0 + 0.5) * cell;
  const glyph = entityGlyph(entity);
  return `<circle cx="${px}" cy="${py}" r="${Math.max(8, cell * 0.2)}" class="entity"/><text x="${px}" y="${py + 5}" class="entity-label">${glyph}</text>`;
}

function featureOf(cell: TopCell): StructureFeature {
  return {
    x: cell.x,
    y: cell.y,
    z: cell.z,
    name: textValue(readField(cell.block, 'name')),
    properties: propertiesOf(cell.block),
  };
}

/** Render a small black-and-white structural plan with a side elevation. */
function renderPlanSvg({
  blocks = [],
  entities = [],
  center = { x: 0, y: 0, z: 0 },
  radius = 6,
  minY = null,
  maxY = null,
}: StructureRenderOptions = {}): RenderedStructureSvg {
  const centerRecord = isRecord(center) ? center : {};
  const cx = Math.floor(Number(centerRecord['x']));
  const cy = Math.floor(Number(centerRecord['y']));
  const cz = Math.floor(Number(centerRecord['z']));
  const r = Math.max(1, Math.min(16, Math.floor(Number(radius) || 6)));
  const low = minY === null ? cy - 1 : Math.floor(Number(minY));
  const high = maxY === null ? cy + 3 : Math.floor(Number(maxY));
  const blockList = blocks ?? [];
  const entityList = entities ?? [];
  const byKey = new Map<string, unknown>();
  for (const block of blockList) {
    const x = Math.floor(Number(readField(block, 'x')));
    const y = Math.floor(Number(readField(block, 'y')));
    const z = Math.floor(Number(readField(block, 'z')));
    byKey.set(keyOf(x, y, z), block);
  }
  const topByCell = new Map<string, TopCell>();
  for (let x = cx - r; x <= cx + r; x++) {
    for (let z = cz - r; z <= cz + r; z++) {
      for (let y = high; y >= low; y--) {
        const block = byKey.get(keyOf(x, y, z));
        if (!isAir(block)) {
          topByCell.set(cellKey(x, z), { x, y, z, block });
          break;
        }
      }
    }
  }
  const cell = 42;
  const grid = r * 2 + 1;
  const left = 34;
  const top = 78;
  const planW = left + grid * cell + 24;
  const planH = top + grid * cell + 42;
  const sideLeft = planW + 36;
  const sideTop = 78;
  const sideCell = 20;
  const sideRows = Math.max(1, high - low + 1);
  const sideBase = sideTop + sideRows * sideCell;
  const sideW = grid * sideCell + 72;
  const width = sideLeft + sideW + 24;
  const height = Math.max(planH, sideBase + 40, 330);
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><style>.bg{fill:#fff}.grid{stroke:#bbb;stroke-width:1}.axis{stroke:#111;stroke-width:1.5}.solid{fill:#fff;stroke:#111;stroke-width:2}.hatch{stroke:#777;stroke-width:1}.fence{stroke:#111;stroke-width:7;stroke-linecap:square}.post{fill:#fff;stroke:#111;stroke-width:2}.gate{stroke:#111;stroke-width:4}.gate-open{stroke:#111;stroke-width:2;stroke-dasharray:4 3}.door{stroke:#111;stroke-width:3}.label{font-family:monospace;font-size:12px;text-anchor:middle;fill:#111}.entity{fill:#fff;stroke:#111;stroke-width:2}.entity-label{font-family:monospace;font-size:12px;text-anchor:middle;fill:#111;font-weight:bold}.title{font-family:monospace;font-size:16px;font-weight:bold;fill:#111}.note{font-family:monospace;font-size:11px;fill:#333}.legend{font-family:monospace;font-size:12px;fill:#111}</style><rect width="100%" height="100%" class="bg"/>`);
  parts.push(`<text x="24" y="28" class="title">STRUCTURE PLAN ${cx},${cy},${cz}</text><text x="24" y="47" class="note">top layer ${low}..${high} · black lines show connections and facing</text>`);
  for (let index = 0; index <= grid; index++) {
    const gx = left + index * cell;
    const gz = top + index * cell;
    parts.push(`<line x1="${gx}" y1="${top}" x2="${gx}" y2="${top + grid * cell}" class="grid"/><line x1="${left}" y1="${gz}" x2="${left + grid * cell}" y2="${gz}" class="grid"/>`);
  }
  for (const [key, block] of topByCell) {
    const [rawX, rawZ] = key.split(',').map(Number);
    const x = rawX ?? 0;
    const z = rawZ ?? 0;
    const px = left + (x - (cx - r)) * cell;
    const pz = top + (z - (cz - r)) * cell;
    const name = normalizedName(block.block);
    if (isFenceLike(block.block)) {
      const neighbours: FenceNeighbours = {
        north: isFenceLike(topByCell.get(cellKey(x, z - 1))?.block),
        south: isFenceLike(topByCell.get(cellKey(x, z + 1))?.block),
        west: isFenceLike(topByCell.get(cellKey(x - 1, z))?.block),
        east: isFenceLike(topByCell.get(cellKey(x + 1, z))?.block),
      };
      parts.push(drawConnections(px, pz, cell, block.block, neighbours));
    } else if (name.endsWith('_door')) {
      parts.push(drawDoor(px, pz, cell, block.block));
    } else {
      parts.push(drawSolid(px, pz, cell, block.block));
    }
  }
  for (const entity of entityList) {
    const position = readField(entity, 'position');
    if (!position) continue;
    const x = Number(readField(position, 'x'));
    const z = Number(readField(position, 'z'));
    if (x < cx - r || x > cx + r || z < cz - r || z > cz + r) continue;
    parts.push(drawEntity(entity, cx - r, cz - r, cell, left, top));
  }
  parts.push(`<text x="${left}" y="${planH - 12}" class="legend">F fence · G gate · D door · A-Z mob initial · @ player</text>`);
  parts.push(`<text x="${sideLeft}" y="${sideTop - 35}" class="title">ELEVATION x=${cx}</text>`);
  for (let index = 0; index <= grid; index++) {
    const sx = sideLeft + 34 + index * sideCell;
    parts.push(`<line x1="${sx}" y1="${sideTop}" x2="${sx}" y2="${sideBase}" class="grid"/>`);
  }
  for (let row = 0; row <= sideRows; row++) {
    const sy = sideTop + row * sideCell;
    parts.push(`<line x1="${sideLeft + 34}" y1="${sy}" x2="${sideLeft + 34 + grid * sideCell}" y2="${sy}" class="grid"/>`);
  }
  for (let z = cz - r; z <= cz + r; z++) {
    for (let y = high; y >= low; y--) {
      const block = byKey.get(keyOf(cx, y, z));
      if (isAir(block)) continue;
      const sx = sideLeft + 34 + (z - (cz - r)) * sideCell;
      const sy = sideTop + (high - y) * sideCell;
      parts.push(`<rect x="${sx + 2}" y="${sy + 2}" width="${sideCell - 4}" height="${sideCell - 4}" class="solid"/><text x="${sx + sideCell / 2}" y="${sy + 14}" class="label">${escapeXml(blockLabel(block))}</text>`);
    }
  }
  parts.push(`<text x="${sideLeft + 34}" y="${sideBase + 24}" class="legend">vertical slice · y ${low}..${high}</text></svg>`);
  const features = [...topByCell.values()]
    .filter((entry) => isFenceLike(entry.block) || normalizedName(entry.block).endsWith('_door'))
    .map(featureOf);
  return {
    svg: parts.join(''),
    center: { x: cx, y: cy, z: cz },
    radius: r,
    minY: low,
    maxY: high,
    blockCount: topByCell.size,
    features,
  };
}

function isHighlightedBlock(block: unknown): boolean {
  const name = normalizedName(block);
  return isStructureBlockName(block) || isCropBlock(block) || name === 'farmland';
}

interface Point2 {
  readonly x: number;
  readonly y: number;
}

type ProjectFn = (x: number, y: number, z: number) => Point2;
type GetBlockFn = (x: number, y: number, z: number) => unknown;

function lineArtBlockFaces(block: unknown, getBlock: GetBlockFn, project: ProjectFn): string[] {
  const x = Number(readField(block, 'x'));
  const y = Number(readField(block, 'y'));
  const z = Number(readField(block, 'z'));
  const solid = !isAir(block);
  if (!solid) return [];
  const point = (dx: number, dy: number, dz: number): Point2 => project(x + dx, y + dy, z + dz);
  const exposed = (dx: number, dy: number, dz: number): boolean => isAir(getBlock(x + dx, y + dy, z + dz));
  const pink = isHighlightedBlock(block);
  const top = pink ? '#ef9fbd' : '#030303';
  const sideA = pink ? '#d77e9e' : '#030303';
  const sideB = pink ? '#bd6385' : '#030303';
  const face = (points: readonly Point2[], fill: string): string =>
    `<polygon points="${points.map((corner) => `${corner.x},${corner.y}`).join(' ')}" fill="${fill}" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>`;
  const faces: string[] = [];
  if (exposed(0, 1, 0)) faces.push(face([point(0, 1, 0), point(1, 1, 0), point(1, 1, 1), point(0, 1, 1)], top));
  if (exposed(1, 0, 0)) faces.push(face([point(1, 1, 0), point(1, 0, 0), point(1, 0, 1), point(1, 1, 1)], sideA));
  if (exposed(0, 0, 1)) faces.push(face([point(0, 1, 1), point(1, 1, 1), point(1, 0, 1), point(0, 0, 1)], sideB));
  if (exposed(-1, 0, 0)) faces.push(face([point(0, 1, 1), point(0, 0, 1), point(0, 0, 0), point(0, 1, 0)], sideA));
  if (exposed(0, 0, -1)) faces.push(face([point(0, 1, 0), point(0, 0, 0), point(1, 0, 0), point(1, 1, 0)], sideB));
  return faces;
}

function renderLineArtSvg({
  blocks = [],
  entities = [],
  center = { x: 0, y: 0, z: 0 },
  radius = 10,
  minY = null,
  maxY = null,
}: StructureRenderOptions = {}): RenderedStructureSvg {
  const centerRecord = isRecord(center) ? center : {};
  const cx = Math.floor(Number(centerRecord['x']));
  const cy = Math.floor(Number(centerRecord['y']));
  const cz = Math.floor(Number(centerRecord['z']));
  const r = Math.max(1, Math.min(16, Math.floor(Number(radius) || 10)));
  const low = minY === null ? cy - 6 : Math.floor(Number(minY));
  const high = maxY === null ? cy + 6 : Math.floor(Number(maxY));
  const blockList = blocks ?? [];
  const entityList = entities ?? [];
  const visible = blockList.filter((block) => !isAir(block));
  const byKey = new Map<string, unknown>();
  for (const block of blockList) {
    const x = Math.floor(Number(readField(block, 'x')));
    const y = Math.floor(Number(readField(block, 'y')));
    const z = Math.floor(Number(readField(block, 'z')));
    byKey.set(keyOf(x, y, z), block);
  }
  const getBlock: GetBlockFn = (x, y, z) => byKey.get(keyOf(Math.floor(x), Math.floor(y), Math.floor(z)));
  const scale = 18;
  const isoX = scale;
  const isoZ = scale * 0.5;
  const isoY = scale * 0.9;
  const rawProject = (x: number, y: number, z: number): Point2 => ({
    x: (x - cx) * isoX - (z - cz) * isoX,
    y: (x - cx) * isoZ + (z - cz) * isoZ - (y - cy) * isoY,
  });
  const bounds: Point2[] = [];
  for (const block of visible) {
    const bx = Number(readField(block, 'x'));
    const by = Number(readField(block, 'y'));
    const bz = Number(readField(block, 'z'));
    for (const dx of [0, 1]) {
      for (const dy of [0, 1]) {
        for (const dz of [0, 1]) bounds.push(rawProject(bx + dx, by + dy, bz + dz));
      }
    }
  }
  for (const entity of entityList) {
    const position = readField(entity, 'position');
    if (!position) continue;
    bounds.push(rawProject(
      Number(readField(position, 'x')),
      Number(readField(position, 'y')) + 0.1,
      Number(readField(position, 'z')),
    ));
  }
  const minX = bounds.length ? Math.min(...bounds.map((point) => point.x)) : -100;
  const maxX = bounds.length ? Math.max(...bounds.map((point) => point.x)) : 100;
  const minScreenY = bounds.length ? Math.min(...bounds.map((point) => point.y)) : -100;
  const maxScreenY = bounds.length ? Math.max(...bounds.map((point) => point.y)) : 100;
  const margin = 50;
  const width = Math.max(900, Math.ceil(maxX - minX + margin * 2));
  const height = Math.max(650, Math.ceil(maxScreenY - minScreenY + margin * 2));
  const project: ProjectFn = (x, y, z) => {
    const point = rawProject(x, y, z);
    return { x: point.x - minX + margin, y: point.y - minScreenY + margin };
  };
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><style>.bg{fill:#000}.title{font-family:monospace;font-size:18px;font-weight:bold;fill:#fff}.note{font-family:monospace;font-size:12px;fill:#fff}.entity{fill:#000;stroke:#fff;stroke-width:2}.entity-label{font-family:monospace;font-size:12px;fill:#fff;text-anchor:middle;font-weight:bold}.axis{stroke:#fff;stroke-width:1;opacity:.25}</style><rect width="100%" height="100%" class="bg"/>`);
  parts.push(`<text x="24" y="30" class="title">LINE ART WORLD ${cx},${cy},${cz}</text><text x="24" y="50" class="note">white outlines · pink man-made blocks · gate facing and fence links from block state</text>`);
  const sorted = [...visible].sort((a, b) =>
    (Number(readField(a, 'x')) + Number(readField(a, 'z')) + Number(readField(a, 'y')) * 0.01)
    - (Number(readField(b, 'x')) + Number(readField(b, 'z')) + Number(readField(b, 'y')) * 0.01));
  for (const block of sorted) parts.push(...lineArtBlockFaces(block, getBlock, project));
  for (const entity of entityList) {
    const position = readField(entity, 'position');
    if (!position) continue;
    const point = project(
      Number(readField(position, 'x')),
      Number(readField(position, 'y')) + 0.1,
      Number(readField(position, 'z')),
    );
    const glyph = entityGlyph(entity);
    parts.push(`<circle cx="${point.x}" cy="${point.y}" r="10" class="entity"/><text x="${point.x}" y="${point.y + 4}" class="entity-label">${glyph}</text>`);
  }
  parts.push(`<text x="24" y="${height - 18}" class="note">surface blocks ${visible.length} · black terrain · pink structures/crops · A-Z mob · @ player</text></svg>`);
  const features: StructureFeature[] = visible
    .filter((block) => isFenceLike(block) || normalizedName(block).endsWith('_door'))
    .map((block) => ({
      x: Number(readField(block, 'x')),
      y: Number(readField(block, 'y')),
      z: Number(readField(block, 'z')),
      name: textValue(readField(block, 'name')),
      properties: propertiesOf(block),
    }));
  return {
    svg: parts.join(''),
    center: { x: cx, y: cy, z: cz },
    radius: r,
    minY: low,
    maxY: high,
    blockCount: visible.length,
    features,
  };
}

export function renderStructureSvg(options: StructureRenderOptions = {}): RenderedStructureSvg {
  return options.style === 'line3d' ? renderLineArtSvg(options) : renderPlanSvg(options);
}
