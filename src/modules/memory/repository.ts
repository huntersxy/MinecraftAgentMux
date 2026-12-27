/**
 * Persistence port required by the memory module.
 *
 * The PostgreSQL implementation lives in
 * `src/runtime/storage/postgres-memory-repository.ts`; the module itself never
 * imports `pg`, SQL or Node built-ins. All methods are asynchronous and
 * operate on already-normalized records. `scopeKey` arguments are the
 * canonical scope key produced by `scopeKey(scope)`.
 */
import type {
  CandidateRecord,
  ChestRecord,
  EpisodeQuery,
  EpisodeRecord,
  ExperienceRecord,
  HazardRecord,
  IncidentRecord,
  RagVectorRecord,
  WorldEntryRecord,
} from './types.ts';

export interface MemoryRepository {
  // World memory entries
  listWorldEntries(scopeKey: string | null): Promise<WorldEntryRecord[]>;
  upsertWorldEntry(entry: WorldEntryRecord): Promise<void>;
  upsertWorldEntries(entries: readonly WorldEntryRecord[]): Promise<void>;
  deleteWorldEntries(scopeKey: string, keys: readonly string[]): Promise<number>;
  deleteExpiredWorldEntries(nowIso: string): Promise<number>;
  trimWorldEntries(maxEntries: number): Promise<void>;

  // Episodes
  hasEpisode(id: string): Promise<boolean>;
  insertEpisodes(entries: readonly EpisodeRecord[]): Promise<void>;
  listEpisodes(query: EpisodeQuery): Promise<EpisodeRecord[]>;
  clearEpisodes(scopeKey: string): Promise<number>;
  trimEpisodes(limit: number): Promise<void>;

  // Experiences
  listExperiences(scopeKey: string | null): Promise<ExperienceRecord[]>;
  getExperience(id: string): Promise<ExperienceRecord | null>;
  upsertExperience(entry: ExperienceRecord): Promise<void>;
  deleteExperiences(ids: readonly string[]): Promise<number>;
  trimExperiences(maxEntries: number): Promise<void>;

  // Incidents
  listIncidents(scopeKey: string | null): Promise<IncidentRecord[]>;
  insertIncident(record: IncidentRecord): Promise<void>;
  trimIncidents(limit: number): Promise<void>;

  // Site hazards learned from incidents
  listHazards(scopeKey: string | null): Promise<HazardRecord[]>;
  upsertHazard(record: HazardRecord): Promise<void>;
  deleteHazards(keys: readonly string[]): Promise<number>;
  trimHazards(limit: number): Promise<void>;

  // Environment candidates
  listCandidates(scopeKey: string | null): Promise<CandidateRecord[]>;
  upsertCandidate(record: CandidateRecord): Promise<void>;
  deleteCandidates(keys: readonly string[]): Promise<number>;
  trimCandidates(limit: number): Promise<void>;

  // Chests
  listChests(scopeKey: string): Promise<ChestRecord[]>;
  listAllChests(): Promise<ChestRecord[]>;
  getChest(scopeKey: string, posKey: string): Promise<ChestRecord | null>;
  upsertChest(scopeKey: string, record: ChestRecord): Promise<void>;
  deleteChest(scopeKey: string, posKey: string): Promise<boolean>;

  // RAG vector cache
  loadVectors(model: string): Promise<RagVectorRecord[]>;
  saveVectors(model: string, records: readonly RagVectorRecord[]): Promise<void>;
  trimVectors(model: string, maxVectors: number): Promise<void>;

  ping(): Promise<void>;
}
