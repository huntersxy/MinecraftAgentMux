/**
 * Atlas terrain writer: persists observed protocol block samples as `terrain`
 * atlas cells (bundle payload convention) so the 2D map has durable terrain
 * data. Top-down projection keeps the highest observed block per column.
 * Errors are isolated by callers; this adapter only reports upsert counts.
 */
import type { AtlasRepository, BlockSample, MapTerrainInput } from '../../modules/perception/index.ts';
import { isAirBlockName } from '../../modules/knowledge/index.ts';
import type { ClockPort, LoggerPort } from '../../ports/index.ts';
import { terrainCellsToAtlasRecords } from './atlas-map-source.ts';

export interface AtlasTerrainWriterOptions {
  readonly atlas: Pick<AtlasRepository, 'upsertCells'>;
  readonly scopeKey: string;
  readonly clock: ClockPort;
  readonly logger?: LoggerPort;
  readonly cellSize?: number;
  readonly zoom?: number;
}

export interface AtlasTerrainWriter {
  /** Converts samples into terrain cell records and upserts them; returns record count. */
  recordBlockSamples(samples: readonly BlockSample[]): Promise<number>;
  /** Current accumulated top-down terrain projection (for live MapService reads). */
  terrainSnapshot(): MapTerrainInput | undefined;
}

export function createAtlasTerrainWriter(options: AtlasTerrainWriterOptions): AtlasTerrainWriter {
  const cellSize = options.cellSize !== undefined && Number.isFinite(options.cellSize) && options.cellSize > 0
    ? options.cellSize
    : 1;
  const columns = new Map<string, { readonly x: number; readonly z: number; readonly kind: string; readonly blockName: string; readonly height: number; readonly observedAt: number }>();
  return {
    terrainSnapshot(): MapTerrainInput | undefined {
      if (columns.size === 0) return undefined;
      return { cells: [...columns.values()], cellSize };
    },
    async recordBlockSamples(samples: readonly BlockSample[]): Promise<number> {
      if (samples.length === 0) return 0;
      const now = options.clock.nowMs();
      const byColumn = new Map<string, { readonly x: number; readonly z: number; readonly y: number; readonly name: string }>();
      for (const sample of samples) {
        const x = Math.floor(sample.position.x);
        const z = Math.floor(sample.position.z);
        const y = Math.floor(sample.position.y);
        if (![x, y, z].every((n) => Number.isFinite(n))) continue;
        const name = typeof sample.name === 'string' && sample.name !== '' ? sample.name : null;
        if (name === null || isAirBlockName(name)) continue;
        const key = `${String(x)},${String(z)}`;
        const existing = byColumn.get(key);
        if (existing === undefined || y > existing.y) {
          byColumn.set(key, { x, z, y, name });
        }
      }
      if (byColumn.size === 0) return 0;
      const cells = [...byColumn.values()].map((column) => ({
        x: column.x,
        z: column.z,
        kind: column.name,
        blockName: column.name,
        height: column.y,
        observedAt: now,
      }));
      for (const cell of cells) {
        columns.set(`${String(cell.x)},${String(cell.z)}`, cell);
      }
      const records = terrainCellsToAtlasRecords(
        { cells, cellSize },
        {
          scopeKey: options.scopeKey,
          cellSize,
          updatedAt: options.clock.nowIso(),
          ...(options.zoom !== undefined ? { zoom: options.zoom } : {}),
        },
      );
      if (records.length === 0) return 0;
      await options.atlas.upsertCells(records);
      return records.length;
    },
  };
}
