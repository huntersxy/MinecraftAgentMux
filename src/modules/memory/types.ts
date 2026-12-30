/**
 * Domain types for the memory module.
 *
 * Records are persisted through `MemoryRepository` (PostgreSQL adapter in
 * `src/runtime/storage/`). Index signatures keep forward-compatible fields
 * round-trippable while the well-known columns remain explicitly typed.
 */
export type JsonRecord = Record<string, unknown>;

export interface MemoryScope {
  serverKey: string;
  dimension: string;
  worldId?: string;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type WorldEntryRecord = {
  id: string;
  key: string;
  scope: MemoryScope;
  category: string;
  value: unknown;
  note?: string | null;
  pos?: Vec3 | null;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
  portability?: 'vanilla' | 'mod' | 'server' | 'world';
  relatedMods?: string[];
  explicitPortability?: boolean;
  sourceServer?: string;
  sourceWorldId?: string;
  mcVersion?: string;
  modpackFingerprint?: string;
  revision?: number;
  updatedBy?: string;
  recreatedAfter?: string;
} & JsonRecord;

export type EpisodeRecord = {
  id: string;
  at: string;
  scope: MemoryScope;
  kind?: string;
  source?: string;
  experienceId?: string;
  task?: string;
  tool?: string;
  target?: string;
  strategy?: string;
  taskId?: string;
  jobId?: string;
  goalId?: string;
  parentTaskId?: string;
  stepId?: string;
  attemptId?: string;
  outcome?: string;
  reason?: string;
  backend?: string;
  directiveId?: string;
} & JsonRecord;

export interface EpisodeQuery {
  scopeKey?: string;
  experienceId?: string;
  tool?: string;
  target?: string;
  outcome?: string;
  strategy?: string;
  taskId?: string;
}

export type PerformanceRecord = {
  tool?: string;
  target?: string;
  strategy?: string;
  attempts?: number;
  successes?: number;
  failures?: number;
  partial?: number;
  successRate?: number;
  recentSuccess?: number;
  recentTotal?: number;
  score?: number;
  meanDurationMs?: number;
  meanMoves?: number;
  lastFailure?: string;
  consecutiveMisses?: number;
} & JsonRecord;

export type ExperienceRecord = {
  id: string;
  scope: MemoryScope;
  task?: string;
  dedupeKey?: string;
  summary?: string;
  outcome?: string;
  status?: string;
  source?: string;
  directiveId?: string;
  lessons?: string[];
  tags?: string[];
  tools?: string[];
  performance?: PerformanceRecord;
  embedding?: number[];
  embeddingModel?: string;
  attempts?: number;
  reuseCount?: number;
  createdAt?: string;
  updatedAt?: string;
  portability?: 'vanilla' | 'mod' | 'server' | 'world';
  relatedMods?: string[];
  explicitPortability?: boolean;
  sourceServer?: string;
  sourceWorldId?: string;
  mcVersion?: string;
  modpackFingerprint?: string;
  revision?: number;
  updatedBy?: string;
  recreatedAfter?: string;
} & JsonRecord;

export type IncidentRecord = {
  id: string;
  at: string;
  scope: MemoryScope;
  type: string;
  sourceName: string;
  sourceKind: string;
  confidence: number;
  sourceId?: string | number;
  position?: Vec3;
  damage?: number;
  health?: number;
  evidence?: string;
  details?: JsonRecord;
} & JsonRecord;

export type HazardRecord = {
  key: string;
  scope: MemoryScope;
  position: Vec3;
  sourceName: string;
  sourceKind: string;
  type: string;
  confidence: number;
  count: number;
  firstAt: string;
  lastAt: string;
  radius: number;
} & JsonRecord;

export type CandidateRecord = {
  key: string;
  scope: MemoryScope;
  position: Vec3;
  blockName: string;
  contactLikely: boolean;
  confidence: number;
  observations: number;
  firstAt: string;
  lastAt: string;
  stateId?: number;
  boundingBox?: unknown;
  solid?: boolean;
  properties?: JsonRecord;
  sourceName?: string;
  sourceKind?: string;
  type?: string;
} & JsonRecord;

export type ChestItemRecord = {
  slot: number | null;
  name: string;
  count: number;
  displayName?: string;
} & JsonRecord;

export type ChestRecord = {
  scope: MemoryScope;
  pos: Vec3;
  block: string;
  title: string | null;
  items: ChestItemRecord[];
  counts: Record<string, number>;
  totalItems: number;
  lastInspectedAt: string;
} & JsonRecord;

export type ChestBucketEntry = ChestRecord & {
  distance: number | null;
  ageMs: number | null;
};

export interface RagVectorRecord {
  docId: string;
  hash: string;
  vector: number[];
  model: string;
  updatedAt?: string | null;
}

export interface RagIndexPayload {
  version: number;
  model: string;
  updatedAt: string;
  vectors: Record<string, { hash: string; vector: number[]; updatedAt?: string | null }>;
}
