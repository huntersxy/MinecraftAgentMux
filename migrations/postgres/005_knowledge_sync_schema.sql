-- MinecraftAgentMux PostgreSQL schema: cross-bot incremental knowledge sync,
-- deletion tombstones, and mod/server portability metadata.
-- Applied by src/runtime/storage/postgres.ts after 004_map_cache_no_expiry.sql.
-- All statements are idempotent and safe to replay on existing databases.

-- 1) Portability / mod / revision metadata columns on experiences
ALTER TABLE IF EXISTS memory_experiences
  ADD COLUMN IF NOT EXISTS portability text,
  ADD COLUMN IF NOT EXISTS related_mods jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS explicit_portability boolean,
  ADD COLUMN IF NOT EXISTS source_server text,
  ADD COLUMN IF NOT EXISTS source_world_id text,
  ADD COLUMN IF NOT EXISTS mc_version text,
  ADD COLUMN IF NOT EXISTS modpack_fingerprint text,
  ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_by text,
  ADD COLUMN IF NOT EXISTS recreated_after timestamptz;

CREATE INDEX IF NOT EXISTS memory_experiences_portability_idx
  ON memory_experiences (portability, updated_at DESC);
CREATE INDEX IF NOT EXISTS memory_experiences_source_server_idx
  ON memory_experiences (source_server, updated_at DESC);

-- 2) Portability / mod / revision metadata columns on world entries
ALTER TABLE IF EXISTS memory_world_entries
  ADD COLUMN IF NOT EXISTS portability text,
  ADD COLUMN IF NOT EXISTS related_mods jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS explicit_portability boolean,
  ADD COLUMN IF NOT EXISTS source_server text,
  ADD COLUMN IF NOT EXISTS source_world_id text,
  ADD COLUMN IF NOT EXISTS mc_version text,
  ADD COLUMN IF NOT EXISTS modpack_fingerprint text,
  ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_by text,
  ADD COLUMN IF NOT EXISTS recreated_after timestamptz;

CREATE INDEX IF NOT EXISTS memory_world_entries_portability_idx
  ON memory_world_entries (portability, updated_at DESC);

-- 3) Deletion tombstones (prevent resurrection when stale clients reconnect)
CREATE TABLE IF NOT EXISTS knowledge_tombstones (
  collection text NOT NULL,
  item_key text NOT NULL,
  scope_key text,
  source_server text,
  source_world_id text,
  portability text,
  revision integer NOT NULL DEFAULT 1,
  deleted_at timestamptz NOT NULL,
  deleted_by text,
  reason text,
  sync_seq bigint,
  PRIMARY KEY (collection, item_key)
);
CREATE INDEX IF NOT EXISTS knowledge_tombstones_deleted_at_idx
  ON knowledge_tombstones (deleted_at);
CREATE INDEX IF NOT EXISTS knowledge_tombstones_collection_scope_idx
  ON knowledge_tombstones (collection, source_server, source_world_id);

-- 4) Per-(server_id, world_id, collection) incremental sync watermarks
CREATE TABLE IF NOT EXISTS knowledge_sync_state (
  server_id text NOT NULL,
  world_id text NOT NULL DEFAULT '',
  collection text NOT NULL,
  last_pulled_seq bigint NOT NULL DEFAULT 0,
  last_pushed_at timestamptz,
  server_epoch text,
  compacted_before_seq bigint NOT NULL DEFAULT 0,
  compacted_before_at timestamptz,
  modpack_fingerprint text,
  pushed_watermarks jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, world_id, collection)
);
