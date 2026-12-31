import { isSolidSupportBlock } from '../knowledge/index.ts';
import { isKnownDryBlock, normalizeBlockRecord, type PathPosition } from './pathfinder.ts';

export interface ShorePickupCell extends PathPosition {
  readonly wet: boolean;
}

export function shoreCellKey(p: PathPosition): string {
  return `${p.x},${p.y},${p.z}`;
}

export function shoreCellSamples(cell: PathPosition): PathPosition[] {
  return [-1, 0, 1, 2].map(dy => ({ x: cell.x, y: cell.y + dy, z: cell.z }));
}

/** Explicit pickup requires a known full-height floor, a source (or dry
 * air) at the feet and two clear cells above. Never infer empty unloaded space. */
export function isShorePickupCell(cell: ShorePickupCell, rows: readonly unknown[]): boolean {
  const blocks = rows.map(normalizeBlockRecord);
  const [floor, feet, head, clearance] = shoreCellSamples(cell).map(p =>
    blocks.find(b => b !== null && shoreCellKey(b) === shoreCellKey(p)) ?? undefined);
  if (!floor || !feet || !head || !clearance
    || !isKnownDryBlock(floor) || !isSolidSupportBlock(floor)
    || (floor.standingHeight !== undefined && floor.standingHeight !== 1)
    || !isKnownDryBlock(head) || !head.isAir || !isKnownDryBlock(clearance) || !clearance.isAir) return false;
  if (!cell.wet) return isKnownDryBlock(feet) && feet.isAir;
  const props = feet.properties;
  const level = props && typeof props === 'object' && 'level' in props ? props.level : undefined;
  return feet.known && feet.name === 'water' && (level === 0 || level === '0');
}
