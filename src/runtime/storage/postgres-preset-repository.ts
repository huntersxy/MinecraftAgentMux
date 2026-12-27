/**
 * PostgreSQL implementation of the automation module's `PresetRepository`.
 *
 * Tables (see migrations/postgres/003_preset_schema.sql):
 *  - `agent_presets`: current revision per (scope_key, name)
 *  - `agent_preset_versions`: superseded revisions archived on upsert/delete
 *
 * Conventions:
 *  - Built-in presets never enter the database; `source` is restricted to
 *    `ai` / `owner` both here and by CHECK constraints.
 *  - All values are bound as parameters (`$n`, with explicit `::jsonb` /
 *    `::timestamptz` casts). Only fixed SQL text is ever composed.
 *  - Reads parse the `manifest` jsonb and overlay the key columns on top, then
 *    run the shared manifest validator/sanitizer so null or corrupted rows are
 *    treated as absent instead of leaking malformed manifests to callers.
 *  - Timestamps are written as ISO strings (cast to timestamptz) and read back
 *    as ISO strings.
 */
import {
  PRESET_ERROR_CODES,
  emptyParamsSchema,
  isPresetRecord,
  parsePresetManifest,
  type PresetManifest,
  type PresetRepository,
} from '../../modules/automation/index.ts';
import { AgentError } from '../../shared/errors.ts';
import type { SqlQueryable } from './postgres.ts';

/* -------------------------------------------------------------------------- */
/* Row shape and conversions                                                  */
/* -------------------------------------------------------------------------- */

interface PresetRow {
  scope_key: string;
  name: string;
  category: string;
  version: number;
  description: string;
  manifest: unknown;
  implementation_kind: string;
  source: string;
  enabled: boolean;
  created_at: unknown;
  updated_at: unknown;
  [column: string]: unknown;
}

const PRESET_COLUMNS = [
  'scope_key',
  'name',
  'category',
  'version',
  'description',
  'manifest',
  'implementation_kind',
  'source',
  'enabled',
  'created_at',
  'updated_at',
].join(', ');

function parseManifestObject(value: unknown): Record<string, unknown> {
  if (isPresetRecord(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return isPresetRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function isoOrFallback(value: unknown, fallback: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof fallback === 'string' && fallback.trim() !== '') {
    const parsed = Date.parse(fallback);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(0).toISOString();
}

function normalizeIso(value: string, field: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new AgentError(PRESET_ERROR_CODES.INVALID, `Preset ${field} must be an ISO-8601 timestamp.`);
  }
  return new Date(parsed).toISOString();
}

function readImplementation(raw: unknown, kind: string): unknown {
  if (!isPresetRecord(raw)) return null;
  if (kind === 'declarative') {
    if (raw['kind'] !== 'declarative' || !Array.isArray(raw['steps'])) return null;
    return { kind: 'declarative', steps: raw['steps'] };
  }
  if (kind === 'sandbox') {
    if (raw['kind'] !== 'sandbox' || typeof raw['source'] !== 'string') return null;
    return {
      kind: 'sandbox',
      language: 'javascript',
      apiVersion: 1,
      source: raw['source'],
      ...(typeof raw['timeoutMs'] === 'number' ? { timeoutMs: raw['timeoutMs'] } : {}),
      ...(typeof raw['maxSteps'] === 'number' ? { maxSteps: raw['maxSteps'] } : {}),
    };
  }
  return null;
}

/** Merges JSON payload + key columns; malformed/empty rows return null. */
function manifestFromRow(row: PresetRow): PresetManifest | null {
  const raw = parseManifestObject(row.manifest);
  const merged: Record<string, unknown> = {
    ...raw,
    id: row.name,
    name: row.name,
    category: row.category,
    version: row.version,
    description: row.description,
    implementation: readImplementation(raw['implementation'], row.implementation_kind),
    source: row.source,
    enabled: row.enabled,
    createdAt: isoOrFallback(row.created_at, raw['createdAt']),
    updatedAt: isoOrFallback(row.updated_at, raw['updatedAt']),
    paramsSchema: raw['paramsSchema'] === undefined ? emptyParamsSchema() : raw['paramsSchema'],
  };
  const parsed = parsePresetManifest(merged, { allowBuiltinSource: false });
  return parsed.manifest;
}

function jsonParam(value: unknown): string {
  const normalized = value === undefined ? null : value;
  try {
    const json: unknown = JSON.stringify(normalized);
    return typeof json === 'string' ? json : 'null';
  } catch {
    return 'null';
  }
}

function assertNonEmpty(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AgentError(PRESET_ERROR_CODES.INVALID, `${field} must be a non-empty string.`);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* SQL                                                                        */
/* -------------------------------------------------------------------------- */

const SELECT_PRESET = `SELECT ${PRESET_COLUMNS} FROM agent_presets`;

const SQL = {
  list:
    `${SELECT_PRESET} WHERE scope_key = $1 ORDER BY category ASC, name ASC`,
  get:
    `${SELECT_PRESET} WHERE scope_key = $1 AND name = $2`,
  listVersions:
    `SELECT ${PRESET_COLUMNS} FROM agent_preset_versions WHERE scope_key = $1 AND name = $2 ORDER BY version DESC`,
  getVersion:
    `SELECT ${PRESET_COLUMNS} FROM agent_preset_versions WHERE scope_key = $1 AND name = $2 AND version = $3
     UNION ALL
     SELECT ${PRESET_COLUMNS} FROM agent_presets WHERE scope_key = $1 AND name = $2 AND version = $3
     LIMIT 1`,
  setEnabled:
    `UPDATE agent_presets
     SET enabled = $3,
         updated_at = now(),
         manifest = jsonb_set(manifest, '{enabled}', to_jsonb($3::boolean), true)
     WHERE scope_key = $1 AND name = $2
     RETURNING ${PRESET_COLUMNS}`,
  upsert:
    `WITH archived AS (
       INSERT INTO agent_preset_versions (
         scope_key, name, version, category, description, manifest,
         implementation_kind, source, enabled, created_at, updated_at
       )
       SELECT scope_key, name, version, category, description, manifest,
              implementation_kind, source, enabled, created_at, updated_at
       FROM agent_presets
       WHERE scope_key = $1 AND name = $2
       ON CONFLICT (scope_key, name, version) DO UPDATE SET
         category = EXCLUDED.category,
         description = EXCLUDED.description,
         manifest = EXCLUDED.manifest,
         implementation_kind = EXCLUDED.implementation_kind,
         source = EXCLUDED.source,
         enabled = EXCLUDED.enabled,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         archived_at = now()
     )
     INSERT INTO agent_presets (
       scope_key, name, category, version, description, manifest,
       implementation_kind, source, enabled, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::timestamptz, $11::timestamptz
     )
     ON CONFLICT (scope_key, name) DO UPDATE SET
       category = EXCLUDED.category,
       version = EXCLUDED.version,
       description = EXCLUDED.description,
       manifest = EXCLUDED.manifest,
       implementation_kind = EXCLUDED.implementation_kind,
       source = EXCLUDED.source,
       enabled = EXCLUDED.enabled,
       updated_at = EXCLUDED.updated_at`,
  delete:
    `WITH archived AS (
       INSERT INTO agent_preset_versions (
         scope_key, name, version, category, description, manifest,
         implementation_kind, source, enabled, created_at, updated_at
       )
       SELECT scope_key, name, version, category, description, manifest,
              implementation_kind, source, enabled, created_at, updated_at
       FROM agent_presets
       WHERE scope_key = $1 AND name = $2
       ON CONFLICT (scope_key, name, version) DO UPDATE SET
         category = EXCLUDED.category,
         description = EXCLUDED.description,
         manifest = EXCLUDED.manifest,
         implementation_kind = EXCLUDED.implementation_kind,
         source = EXCLUDED.source,
         enabled = EXCLUDED.enabled,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         archived_at = now()
     )
     DELETE FROM agent_presets WHERE scope_key = $1 AND name = $2`,
} as const;

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Creates a PostgreSQL-backed `PresetRepository`. The pool only needs the
 * `SqlQueryable.query` surface (pg.Pool, pg.PoolClient or a test double).
 */
export function createPostgresPresetRepository(pool: SqlQueryable): PresetRepository {
  return {
    async list(scopeKey: string): Promise<PresetManifest[]> {
      const scope = assertNonEmpty(scopeKey, 'scopeKey');
      const result = await pool.query<PresetRow>(SQL.list, [scope]);
      const manifests: PresetManifest[] = [];
      for (const row of result.rows) {
        const manifest = manifestFromRow(row);
        if (manifest !== null) manifests.push(manifest);
      }
      return manifests;
    },

    async get(scopeKey: string, name: string): Promise<PresetManifest | null> {
      const scope = assertNonEmpty(scopeKey, 'scopeKey');
      const presetName = assertNonEmpty(name, 'name');
      const result = await pool.query<PresetRow>(SQL.get, [scope, presetName]);
      const row = result.rows[0];
      return row === undefined ? null : manifestFromRow(row);
    },

    async upsert(scopeKey: string, preset: PresetManifest): Promise<void> {
      const scope = assertNonEmpty(scopeKey, 'scopeKey');
      const name = assertNonEmpty(preset.name, 'preset.name');
      if (preset.source !== 'ai' && preset.source !== 'owner') {
        throw new AgentError(
          PRESET_ERROR_CODES.INVALID,
          'Only custom presets (source "ai" or "owner") are stored in PostgreSQL; built-in presets live in source.',
          { name, source: preset.source },
        );
      }
      const createdAt = normalizeIso(preset.createdAt, 'createdAt');
      const updatedAt = normalizeIso(preset.updatedAt, 'updatedAt');
      const manifestJson = jsonParam(preset);
      await pool.query(SQL.upsert, [
        scope,
        name,
        preset.category,
        preset.version,
        preset.description,
        manifestJson,
        preset.implementation.kind,
        preset.source,
        preset.enabled,
        createdAt,
        updatedAt,
      ]);
    },

    async delete(scopeKey: string, name: string): Promise<boolean> {
      const scope = assertNonEmpty(scopeKey, 'scopeKey');
      const presetName = assertNonEmpty(name, 'name');
      const result = await pool.query(SQL.delete, [scope, presetName]);
      return (result.rowCount ?? 0) > 0;
    },

    async setEnabled(scopeKey: string, name: string, enabled: boolean): Promise<PresetManifest | null> {
      const scope = assertNonEmpty(scopeKey, 'scopeKey');
      const presetName = assertNonEmpty(name, 'name');
      const result = await pool.query<PresetRow>(SQL.setEnabled, [scope, presetName, enabled]);
      const row = result.rows[0];
      return row === undefined ? null : manifestFromRow(row);
    },

    async listVersions(scopeKey: string, name: string): Promise<PresetManifest[]> {
      const scope = assertNonEmpty(scopeKey, 'scopeKey');
      const presetName = assertNonEmpty(name, 'name');
      const result = await pool.query<PresetRow>(SQL.listVersions, [scope, presetName]);
      const manifests: PresetManifest[] = [];
      for (const row of result.rows) {
        const manifest = manifestFromRow(row);
        if (manifest !== null) manifests.push(manifest);
      }
      return manifests;
    },

    async getVersion(scopeKey: string, name: string, version: number): Promise<PresetManifest | null> {
      const scope = assertNonEmpty(scopeKey, 'scopeKey');
      const presetName = assertNonEmpty(name, 'name');
      if (!Number.isInteger(version) || version < 1) {
        throw new AgentError(PRESET_ERROR_CODES.INVALID, 'version must be a positive integer.');
      }
      const result = await pool.query<PresetRow>(SQL.getVersion, [scope, presetName, version]);
      const row = result.rows[0];
      return row === undefined ? null : manifestFromRow(row);
    },
  };
}
