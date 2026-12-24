const keyOf = (x, y, z) => `${x},${y},${z}`;
const cellKey = (x, z) => `${x},${z}`;

function escapeXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function isAir(block) {
  return !block || block.isAir || ['air', 'cave_air', 'void_air'].includes(String(block.name || '').toLowerCase());
}

function propertiesOf(block) {
  return block?.properties && typeof block.properties === 'object' ? block.properties : {};
}

function boolProperty(block, name) {
  const value = propertiesOf(block)[name];
  return value === true || value === 'true' || value === 1 || value === '1';
}

function normalizedName(block) {
  return String(block?.name || '').toLowerCase().replace(/^minecraft:/, '');
}

function isFenceLike(block) {
  const name = normalizedName(block);
  return name.endsWith('_fence') || name.endsWith('_fence_gate') || name.endsWith('_wall') || name === 'iron_bars';
}

function blockLabel(block) {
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

function drawSolid(x, y, size, block) {
  const inset = 7;
  const name = normalizedName(block);
  const hatch = name.includes('glass') ? '' : `<path d="M${x + inset},${y + size - inset} L${x + size - inset},${y + inset} M${x + inset},${y + inset} L${x + size - inset},${y + size - inset}" class="hatch"/>`;
  return `<rect x="${x + 4}" y="${y + 4}" width="${size - 8}" height="${size - 8}" class="solid"/>${hatch}<text x="${x + size / 2}" y="${y + size / 2 + 5}" class="label">${escapeXml(blockLabel(block))}</text>`;
}

import { isCropBlock, isStructureBlockName } from './block-taxonomy.js';

function drawConnections(x, y, size, block, neighbours) {
  const cx = x + size / 2;
  const cy = y + size / 2;
  const lines = [];
  if (neighbours.north) lines.push(`<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${y + 2}" class="fence"/>`);
  if (neighbours.south) lines.push(`<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${y + size - 2}" class="fence"/>`);
  if (neighbours.west) lines.push(`<line x1="${cx}" y1="${cy}" x2="${x + 2}" y2="${cy}" class="fence"/>`);
  if (neighbours.east) lines.push(`<line x1="${cx}" y1="${cy}" x2="${x + size - 2}" y2="${cy}" class="fence"/>`);
  const gate = normalizedName(block).endsWith('_fence_gate');
  if (gate && boolProperty(block, 'open')) {
    const facing = String(propertiesOf(block).facing || 'north').toLowerCase();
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

function drawDoor(x, y, size, block) {
  const p = propertiesOf(block);
  const facing = String(p.facing || 'north').toLowerCase();
  const open = boolProperty(block, 'open');
  const cx = x + size / 2;
  const cy = y + size / 2;
  const horizontal = facing === 'east' || facing === 'west';
  const end = open ? (horizontal ? `${x + size - 5},${cy}` : `${cx},${y + size - 5}`) : (horizontal ? `${x + 5},${cy}` : `${cx},${y + 5}`);
  const start = `${cx},${cy}`;
  return `<circle cx="${cx}" cy="${cy}" r="4" class="post"/><line x1="${start.split(',')[0]}" y1="${start.split(',')[1]}" x2="${end.split(',')[0]}" y2="${end.split(',')[1]}" class="door"/><text x="${cx}" y="${y + size - 5}" class="label">D${open ? '↑' : ''}</text>`;
}

function entityGlyph(entity) {
  const name = normalizedName(entity);
  const tail = name.includes(':') ? name.split(':').pop() : name;
  const clean = tail.replace(/[^a-z0-9]/g, '');
  if (entity?.type === 'player' || entity?.kind === 'player') return '@';
  if (clean.length) return clean[0].toUpperCase();
  return '@';
}

function drawEntity(entity, x0, z0, cell, left, top) {
  const px = left + (Number(entity.position.x) - x0 + 0.5) * cell;
  const py = top + (Number(entity.position.z) - z0 + 0.5) * cell;
  const glyph = entityGlyph(entity);
  return `<circle cx="${px}" cy="${py}" r="${Math.max(8, cell * 0.2)}" class="entity"/><text x="${px}" y="${py + 5}" class="entity-label">${glyph}</text>`;
}

/** Render a small black-and-white structural plan for the agent's own audits. */
function renderPlanSvg({ blocks = [], entities = [], center = { x: 0, y: 0, z: 0 }, radius = 6, minY = null, maxY = null } = {}) {
  const cx = Math.floor(Number(center.x));
  const cy = Math.floor(Number(center.y));
  const cz = Math.floor(Number(center.z));
  const r = Math.max(1, Math.min(16, Math.floor(Number(radius) || 6)));
  const low = minY === null ? cy - 1 : Math.floor(Number(minY));
  const high = maxY === null ? cy + 3 : Math.floor(Number(maxY));
  const byKey = new Map((blocks || []).map((b) => [keyOf(Math.floor(b.x), Math.floor(b.y), Math.floor(b.z)), b]));
  const topByCell = new Map();
  for (let x = cx - r; x <= cx + r; x++) {
    for (let z = cz - r; z <= cz + r; z++) {
      for (let y = high; y >= low; y--) {
        const b = byKey.get(keyOf(x, y, z));
        if (!isAir(b)) {
          topByCell.set(cellKey(x, z), { ...b, x, y, z });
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
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><style>.bg{fill:#fff}.grid{stroke:#bbb;stroke-width:1}.axis{stroke:#111;stroke-width:1.5}.solid{fill:#fff;stroke:#111;stroke-width:2}.hatch{stroke:#777;stroke-width:1}.fence{stroke:#111;stroke-width:7;stroke-linecap:square}.post{fill:#fff;stroke:#111;stroke-width:2}.gate{stroke:#111;stroke-width:4}.gate-open{stroke:#111;stroke-width:2;stroke-dasharray:4 3}.door{stroke:#111;stroke-width:3}.label{font-family:monospace;font-size:12px;text-anchor:middle;fill:#111}.entity{fill:#fff;stroke:#111;stroke-width:2}.entity-label{font-family:monospace;font-size:12px;text-anchor:middle;fill:#111;font-weight:bold}.title{font-family:monospace;font-size:16px;font-weight:bold;fill:#111}.note{font-family:monospace;font-size:11px;fill:#333}.legend{font-family:monospace;font-size:12px;fill:#111}</style><rect width="100%" height="100%" class="bg"/>`);
  parts.push(`<text x="24" y="28" class="title">STRUCTURE PLAN ${cx},${cy},${cz}</text><text x="24" y="47" class="note">top layer ${low}..${high} · black lines show connections and facing</text>`);
  for (let i = 0; i <= grid; i++) {
    const gx = left + i * cell;
    const gz = top + i * cell;
    parts.push(`<line x1="${gx}" y1="${top}" x2="${gx}" y2="${top + grid * cell}" class="grid"/><line x1="${left}" y1="${gz}" x2="${left + grid * cell}" y2="${gz}" class="grid"/>`);
  }
  for (const [key, block] of topByCell) {
    const [x, z] = key.split(',').map(Number);
    const px = left + (x - (cx - r)) * cell;
    const pz = top + (z - (cz - r)) * cell;
    const name = normalizedName(block);
    if (isFenceLike(block)) {
      const neighbours = {
        north: isFenceLike(topByCell.get(cellKey(x, z - 1))),
        south: isFenceLike(topByCell.get(cellKey(x, z + 1))),
        west: isFenceLike(topByCell.get(cellKey(x - 1, z))),
        east: isFenceLike(topByCell.get(cellKey(x + 1, z))),
      };
      parts.push(drawConnections(px, pz, cell, block, neighbours));
    } else if (name.endsWith('_door')) parts.push(drawDoor(px, pz, cell, block));
    else parts.push(drawSolid(px, pz, cell, block));
  }
  for (const entity of entities || []) {
    if (!entity?.position) continue;
    if (Number(entity.position.x) < cx - r || Number(entity.position.x) > cx + r || Number(entity.position.z) < cz - r || Number(entity.position.z) > cz + r) continue;
    parts.push(drawEntity(entity, cx - r, cz - r, cell, left, top));
  }
  parts.push(`<text x="${left}" y="${planH - 12}" class="legend">F fence · G gate · D door · A-Z mob initial · @ player</text>`);
  parts.push(`<text x="${sideLeft}" y="${sideTop - 35}" class="title">ELEVATION x=${cx}</text>`);
  for (let i = 0; i <= grid; i++) {
    const sx = sideLeft + 34 + i * sideCell;
    parts.push(`<line x1="${sx}" y1="${sideTop}" x2="${sx}" y2="${sideBase}" class="grid"/>`);
  }
  for (let row = 0; row <= sideRows; row++) {
    const sy = sideTop + row * sideCell;
    parts.push(`<line x1="${sideLeft + 34}" y1="${sy}" x2="${sideLeft + 34 + grid * sideCell}" y2="${sy}" class="grid"/>`);
  }
  for (let z = cz - r; z <= cz + r; z++) {
    for (let y = high; y >= low; y--) {
      const b = byKey.get(keyOf(cx, y, z));
      if (isAir(b)) continue;
      const sx = sideLeft + 34 + (z - (cz - r)) * sideCell;
      const sy = sideTop + (high - y) * sideCell;
      parts.push(`<rect x="${sx + 2}" y="${sy + 2}" width="${sideCell - 4}" height="${sideCell - 4}" class="solid"/><text x="${sx + sideCell / 2}" y="${sy + 14}" class="label">${escapeXml(blockLabel(b))}</text>`);
    }
  }
  parts.push(`<text x="${sideLeft + 34}" y="${sideBase + 24}" class="legend">vertical slice · y ${low}..${high}</text></svg>`);
  const features = [...topByCell.values()]
    .filter((b) => isFenceLike(b) || normalizedName(b).endsWith('_door'))
    .map((b) => ({
      x: b.x,
      y: b.y,
      z: b.z,
      name: b.name,
      properties: propertiesOf(b),
    }));
  return { svg: parts.join(''), center: { x: cx, y: cy, z: cz }, radius: r, minY: low, maxY: high, blockCount: topByCell.size, features };
}

function isHighlightedBlock(block) {
  const name = normalizedName(block);
  return isStructureBlockName(block) || isCropBlock(block) || name === 'farmland';
}

function lineArtBlockFaces(block, getBlock, project) {
  const x = Number(block.x);
  const y = Number(block.y);
  const z = Number(block.z);
  const solid = !isAir(block);
  if (!solid) return [];
  const p = (dx, dy, dz) => project(x + dx, y + dy, z + dz);
  const exposed = (dx, dy, dz) => isAir(getBlock(x + dx, y + dy, z + dz));
  const pink = isHighlightedBlock(block);
  const top = pink ? '#ef9fbd' : '#030303';
  const sideA = pink ? '#d77e9e' : '#030303';
  const sideB = pink ? '#bd6385' : '#030303';
  const face = (points, fill) => `<polygon points="${points.map((q) => `${q.x},${q.y}`).join(' ')}" fill="${fill}" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>`;
  const faces = [];
  if (exposed(0, 1, 0)) faces.push(face([p(0, 1, 0), p(1, 1, 0), p(1, 1, 1), p(0, 1, 1)], top));
  if (exposed(1, 0, 0)) faces.push(face([p(1, 1, 0), p(1, 0, 0), p(1, 0, 1), p(1, 1, 1)], sideA));
  if (exposed(0, 0, 1)) faces.push(face([p(0, 1, 1), p(1, 1, 1), p(1, 0, 1), p(0, 0, 1)], sideB));
  if (exposed(-1, 0, 0)) faces.push(face([p(0, 1, 1), p(0, 0, 1), p(0, 0, 0), p(0, 1, 0)], sideA));
  if (exposed(0, 0, -1)) faces.push(face([p(0, 1, 0), p(0, 0, 0), p(1, 0, 0), p(1, 1, 0)], sideB));
  return faces;
}

function renderLineArtSvg({ blocks = [], entities = [], center = { x: 0, y: 0, z: 0 }, radius = 10, minY = null, maxY = null } = {}) {
  const cx = Math.floor(Number(center.x));
  const cy = Math.floor(Number(center.y));
  const cz = Math.floor(Number(center.z));
  const r = Math.max(1, Math.min(16, Math.floor(Number(radius) || 10)));
  const low = minY === null ? cy - 6 : Math.floor(Number(minY));
  const high = maxY === null ? cy + 6 : Math.floor(Number(maxY));
  const visible = (blocks || []).filter((b) => !isAir(b));
  const byKey = new Map((blocks || []).map((b) => [keyOf(Math.floor(b.x), Math.floor(b.y), Math.floor(b.z)), b]));
  const getBlock = (x, y, z) => byKey.get(keyOf(Math.floor(x), Math.floor(y), Math.floor(z)));
  const scale = 18;
  const isoX = scale;
  const isoZ = scale * 0.5;
  const isoY = scale * 0.9;
  const rawProject = (x, y, z) => ({
    x: (x - cx) * isoX - (z - cz) * isoX,
    y: (x - cx) * isoZ + (z - cz) * isoZ - (y - cy) * isoY,
  });
  const bounds = [];
  for (const b of visible) {
    for (const dx of [0, 1]) {
      for (const dy of [0, 1]) {
        for (const dz of [0, 1]) bounds.push(rawProject(b.x + dx, b.y + dy, b.z + dz));
      }
    }
  }
  for (const entity of entities || []) {
    if (!entity?.position) continue;
    bounds.push(rawProject(Number(entity.position.x), Number(entity.position.y) + 0.1, Number(entity.position.z)));
  }
  const minX = bounds.length ? Math.min(...bounds.map((p) => p.x)) : -100;
  const maxX = bounds.length ? Math.max(...bounds.map((p) => p.x)) : 100;
  const minScreenY = bounds.length ? Math.min(...bounds.map((p) => p.y)) : -100;
  const maxScreenY = bounds.length ? Math.max(...bounds.map((p) => p.y)) : 100;
  const margin = 50;
  const width = Math.max(900, Math.ceil(maxX - minX + margin * 2));
  const height = Math.max(650, Math.ceil(maxScreenY - minScreenY + margin * 2));
  const project = (x, y, z) => {
    const p = rawProject(x, y, z);
    return { x: p.x - minX + margin, y: p.y - minScreenY + margin };
  };
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><style>.bg{fill:#000}.title{font-family:monospace;font-size:18px;font-weight:bold;fill:#fff}.note{font-family:monospace;font-size:12px;fill:#fff}.entity{fill:#000;stroke:#fff;stroke-width:2}.entity-label{font-family:monospace;font-size:12px;fill:#fff;text-anchor:middle;font-weight:bold}.axis{stroke:#fff;stroke-width:1;opacity:.25}</style><rect width="100%" height="100%" class="bg"/>`);
  parts.push(`<text x="24" y="30" class="title">LINE ART WORLD ${cx},${cy},${cz}</text><text x="24" y="50" class="note">white outlines · pink man-made blocks · gate facing and fence links from block state</text>`);
  const sorted = [...visible].sort((a, b) => (Number(a.x) + Number(a.z) + Number(a.y) * 0.01) - (Number(b.x) + Number(b.z) + Number(b.y) * 0.01));
  for (const block of sorted) parts.push(...lineArtBlockFaces(block, getBlock, project));
  for (const entity of entities || []) {
    if (!entity?.position) continue;
    const p = project(Number(entity.position.x), Number(entity.position.y) + 0.1, Number(entity.position.z));
    const glyph = entityGlyph(entity);
    parts.push(`<circle cx="${p.x}" cy="${p.y}" r="10" class="entity"/><text x="${p.x}" y="${p.y + 4}" class="entity-label">${glyph}</text>`);
  }
  parts.push(`<text x="24" y="${height - 18}" class="note">surface blocks ${visible.length} · black terrain · pink structures/crops · A-Z mob · @ player</text></svg>`);
  const features = visible.filter((b) => isFenceLike(b) || normalizedName(b).endsWith('_door')).map((b) => ({ x: b.x, y: b.y, z: b.z, name: b.name, properties: propertiesOf(b) }));
  return { svg: parts.join(''), center: { x: cx, y: cy, z: cz }, radius: r, minY: low, maxY: high, blockCount: visible.length, features };
}

export function renderStructureSvg(options = {}) {
  return options.style === 'line3d' ? renderLineArtSvg(options) : renderPlanSvg(options);
}

