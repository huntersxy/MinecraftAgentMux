-- MinecraftAgentMux PostgreSQL schema (perception / World Atlas persistence).
-- Applied by src/runtime/storage/postgres.ts after 001_memory_schema.sql.
--
-- Conventions:
--  - Every row is isolated by `scope_key`, the canonical key shared with the
--    memory module: serverKey|dimension[|encodeURIComponent(worldId)]
--    (see perceptionScopeKey / memory scopeKey).
--  - Timestamps are timestamptz; the repository maps them to/from ISO-8601
--    UTC strings. `expires_at` is optional and enables decay/pruning.
--  - Bounds, centroids, evidence, metadata, cell payloads and container
--    positions are jsonb so producers can extend their payloads without a
--    migration. No pgvector extension is required or used.
--  - All statements are idempotent so the migration runner can apply them to
--    an existing database without side effects.

CREATE TABLE IF NOT EXISTS atlas_hotspots (
  scope_key text NOT NULL,
  id text NOT NULL,
  type text NOT NULL,
  subtype text,
  label text NOT NULL DEFAULT '',
  affiliation text,
  owner_ref text,
  bounds jsonb,
  centroid jsonb,
  confidence double precision NOT NULL DEFAULT 0,
  source text,
  status text NOT NULL DEFAULT 'active',
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  memory_ref text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  first_seen timestamptz NOT NULL,
  last_seen timestamptz NOT NULL,
  expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_key, id)
);
-- Compatibility for databases whose atlas tables were created before the
-- legacy `expires_at` column existed (pre-new-runtime installs). The column is
-- still dropped again by 004_map_cache_no_expiry.sql.
ALTER TABLE IF EXISTS atlas_hotspots ADD COLUMN IF NOT EXISTS expires_at timestamptz;
CREATE INDEX IF NOT EXISTS atlas_hotspots_scope_type_idx
  ON atlas_hotspots (scope_key, type);
CREATE INDEX IF NOT EXISTS atlas_hotspots_scope_updated_idx
  ON atlas_hotspots (scope_key, updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS atlas_hotspots_expires_idx
  ON atlas_hotspots (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS atlas_cells (
  scope_key text NOT NULL,
  layer text NOT NULL,
  zoom integer NOT NULL DEFAULT 0,
  cell_x integer NOT NULL DEFAULT 0,
  cell_y integer NOT NULL DEFAULT 0,
  cell_z integer NOT NULL DEFAULT 0,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  PRIMARY KEY (scope_key, layer, zoom, cell_x, cell_y, cell_z)
);
ALTER TABLE IF EXISTS atlas_cells ADD COLUMN IF NOT EXISTS expires_at timestamptz;
CREATE INDEX IF NOT EXISTS atlas_cells_scope_layer_updated_idx
  ON atlas_cells (scope_key, layer, updated_at DESC);
CREATE INDEX IF NOT EXISTS atlas_cells_expires_idx
  ON atlas_cells (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS atlas_coverage (
  scope_key text NOT NULL,
  region_x integer NOT NULL,
  region_z integer NOT NULL,
  explored_at timestamptz NOT NULL,
  source text NOT NULL DEFAULT 'observed',
  PRIMARY KEY (scope_key, region_x, region_z)
);
CREATE INDEX IF NOT EXISTS atlas_coverage_scope_explored_idx
  ON atlas_coverage (scope_key, explored_at DESC);

CREATE TABLE IF NOT EXISTS container_item_index (
  scope_key text NOT NULL,
  item_id text NOT NULL,
  container_pos_key text NOT NULL,
  count integer NOT NULL DEFAULT 0,
  container_type text,
  container_pos jsonb NOT NULL,
  last_verified_at timestamptz NOT NULL,
  source text NOT NULL DEFAULT 'container-scan',
  confidence double precision NOT NULL DEFAULT 1,
  PRIMARY KEY (scope_key, item_id, container_pos_key)
);
CREATE INDEX IF NOT EXISTS container_item_index_item_idx
  ON container_item_index (item_id);
CREATE INDEX IF NOT EXISTS container_item_index_scope_verified_idx
  ON container_item_index (scope_key, last_verified_at DESC);
CREATE INDEX IF NOT EXISTS container_item_index_verified_idx
  ON container_item_index (last_verified_at DESC);
