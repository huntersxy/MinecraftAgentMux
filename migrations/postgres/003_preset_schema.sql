-- MinecraftAgentMux preset system schema (automation module, custom presets).
-- Built-in presets ship with the repository source and are never stored here.
-- The migration is idempotent and is applied once by applyPostgresMigrations().
--
-- Versioning policy: `agent_presets` holds the current revision per
-- (scope_key, name). Every upsert/delete archives the superseded row into
-- `agent_preset_versions` first, so history is append-only per version.
-- Enabling/disabling updates the current row in place and does not bump the
-- version. `manifest` stores the complete PresetManifest JSON; the key columns
-- win when reading so stale payloads can never override normalized fields.

CREATE TABLE IF NOT EXISTS agent_presets (
  scope_key text NOT NULL,
  name text NOT NULL,
  category text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  description text NOT NULL,
  manifest jsonb NOT NULL,
  implementation_kind text NOT NULL CHECK (implementation_kind IN ('declarative', 'sandbox')),
  source text NOT NULL CHECK (source IN ('ai', 'owner')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_key, name)
);

CREATE INDEX IF NOT EXISTS agent_presets_scope_category_idx
  ON agent_presets (scope_key, category, updated_at DESC);
CREATE INDEX IF NOT EXISTS agent_presets_scope_updated_idx
  ON agent_presets (scope_key, updated_at DESC);
CREATE INDEX IF NOT EXISTS agent_presets_name_updated_idx
  ON agent_presets (name, updated_at DESC);

CREATE TABLE IF NOT EXISTS agent_preset_versions (
  scope_key text NOT NULL,
  name text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  category text NOT NULL,
  description text NOT NULL,
  manifest jsonb NOT NULL,
  implementation_kind text NOT NULL CHECK (implementation_kind IN ('declarative', 'sandbox')),
  source text NOT NULL CHECK (source IN ('ai', 'owner')),
  enabled boolean NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_key, name, version)
);

CREATE INDEX IF NOT EXISTS agent_preset_versions_name_idx
  ON agent_preset_versions (scope_key, name, version DESC);
CREATE INDEX IF NOT EXISTS agent_preset_versions_archived_idx
  ON agent_preset_versions (archived_at DESC);
