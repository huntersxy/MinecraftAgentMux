-- MinecraftAgentMux PostgreSQL schema (memory module, final normalized model).
-- Applied to the local development cluster started by scripts/local-postgres.mjs.
-- All timestamps are timestamptz; vectors are double precision[] (cosine is
-- evaluated by the deterministic Java/TS engine, so no pgvector extension is
-- required).

CREATE TABLE IF NOT EXISTS memory_world_entries (
  scope_key text NOT NULL,
  entry_key text NOT NULL,
  id text NOT NULL,
  server_key text NOT NULL,
  dimension text NOT NULL,
  world_id text,
  category text NOT NULL DEFAULT 'general',
  value jsonb,
  note text,
  pos_x double precision,
  pos_y double precision,
  pos_z double precision,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_key, entry_key)
);
CREATE INDEX IF NOT EXISTS memory_world_entries_updated_idx ON memory_world_entries (updated_at DESC);
CREATE INDEX IF NOT EXISTS memory_world_entries_expires_idx ON memory_world_entries (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_world_entries_category_idx ON memory_world_entries (scope_key, category);

CREATE TABLE IF NOT EXISTS memory_episodes (
  id text PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  kind text,
  source text,
  scope_key text,
  server_key text,
  dimension text,
  world_id text,
  experience_id text,
  task text,
  tool text,
  target text,
  strategy text,
  task_id text,
  job_id text,
  goal_id text,
  parent_task_id text,
  step_id text,
  attempt_id text,
  outcome text,
  reason text,
  backend text,
  directive_id text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS memory_episodes_scope_at_idx ON memory_episodes (scope_key, at DESC);
CREATE INDEX IF NOT EXISTS memory_episodes_experience_idx ON memory_episodes (experience_id);
CREATE INDEX IF NOT EXISTS memory_episodes_task_idx ON memory_episodes (task_id);

CREATE TABLE IF NOT EXISTS memory_experiences (
  id text PRIMARY KEY,
  scope_key text NOT NULL,
  server_key text NOT NULL,
  dimension text NOT NULL,
  world_id text,
  dedupe_key text,
  task text,
  summary text,
  outcome text,
  status text,
  source text,
  directive_id text,
  lessons jsonb NOT NULL DEFAULT '[]'::jsonb,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  tools jsonb NOT NULL DEFAULT '[]'::jsonb,
  performance jsonb,
  embedding double precision[],
  embedding_model text,
  attempts integer NOT NULL DEFAULT 0,
  reuse_count integer NOT NULL DEFAULT 0,
  created_at timestamptz,
  updated_at timestamptz,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS memory_experiences_scope_updated_idx ON memory_experiences (scope_key, updated_at DESC);
CREATE INDEX IF NOT EXISTS memory_experiences_dedupe_idx ON memory_experiences (scope_key, dedupe_key, outcome);

CREATE TABLE IF NOT EXISTS memory_incidents (
  id text PRIMARY KEY,
  at timestamptz NOT NULL,
  scope_key text NOT NULL,
  server_key text NOT NULL,
  dimension text NOT NULL,
  world_id text,
  type text,
  source_name text,
  source_kind text,
  confidence double precision,
  source_id text,
  damage double precision,
  health double precision,
  evidence text,
  pos_x double precision,
  pos_y double precision,
  pos_z double precision,
  details jsonb,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS memory_incidents_scope_at_idx ON memory_incidents (scope_key, at DESC);
CREATE INDEX IF NOT EXISTS memory_incidents_source_idx ON memory_incidents (scope_key, source_kind, source_name);

CREATE TABLE IF NOT EXISTS memory_hazards (
  hazard_key text PRIMARY KEY,
  scope_key text NOT NULL,
  server_key text NOT NULL,
  dimension text NOT NULL,
  world_id text,
  source_name text,
  source_kind text,
  type text,
  confidence double precision,
  count integer NOT NULL DEFAULT 0,
  radius double precision NOT NULL DEFAULT 1.25,
  pos_x double precision NOT NULL,
  pos_y double precision NOT NULL,
  pos_z double precision NOT NULL,
  first_at timestamptz,
  last_at timestamptz,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS memory_hazards_scope_idx ON memory_hazards (scope_key, last_at DESC);

CREATE TABLE IF NOT EXISTS memory_candidates (
  candidate_key text PRIMARY KEY,
  scope_key text NOT NULL,
  server_key text NOT NULL,
  dimension text NOT NULL,
  world_id text,
  block_name text NOT NULL,
  state_id integer,
  pos_x double precision NOT NULL,
  pos_y double precision NOT NULL,
  pos_z double precision NOT NULL,
  contact_likely boolean NOT NULL DEFAULT false,
  confidence double precision NOT NULL DEFAULT 0.2,
  observations integer NOT NULL DEFAULT 0,
  first_at timestamptz,
  last_at timestamptz,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS memory_candidates_scope_idx ON memory_candidates (scope_key, last_at DESC);

CREATE TABLE IF NOT EXISTS memory_chests (
  scope_key text NOT NULL,
  pos_key text NOT NULL,
  block text NOT NULL,
  title text,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  total_items integer NOT NULL DEFAULT 0,
  pos_x double precision NOT NULL,
  pos_y double precision NOT NULL,
  pos_z double precision NOT NULL,
  last_inspected_at timestamptz NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (scope_key, pos_key)
);
CREATE INDEX IF NOT EXISTS memory_chests_scope_idx ON memory_chests (scope_key, last_inspected_at DESC);

CREATE TABLE IF NOT EXISTS memory_rag_vectors (
  doc_id text PRIMARY KEY,
  text_hash text NOT NULL,
  model text NOT NULL,
  vector double precision[] NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS memory_rag_vectors_model_idx ON memory_rag_vectors (model, updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_meta (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
