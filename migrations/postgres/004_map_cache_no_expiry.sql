-- 004: persistent map cache rows never expire by time.
-- Applied after 002_atlas_schema.sql; idempotent and safe to replay.
--
-- `atlas_cells`, `atlas_hotspots`, `atlas_coverage` and `container_item_index`
-- are long-lived map facts: a row stays valid until a newer observation
-- overwrites the same primary key (upsert) or an explicit delete/world-reset
-- path removes it. Observation times (`updated_at`, `last_seen`, `explored_at`,
-- `last_verified_at`) are freshness metadata for UI/AI only, never TTL
-- filters. Realtime threats/live entities keep their own expiry outside these
-- tables, so the legacy `expires_at` columns and expiry indexes are dropped.

ALTER TABLE IF EXISTS atlas_hotspots DROP COLUMN IF EXISTS expires_at;
DROP INDEX IF EXISTS atlas_hotspots_expires_idx;

ALTER TABLE IF EXISTS atlas_cells DROP COLUMN IF EXISTS expires_at;
DROP INDEX IF EXISTS atlas_cells_expires_idx;
