/**
 * Memory module composition root helper.
 *
 * Builds the domain services and the unified hub with fully injected
 * dependencies and awaits vector-cache initialization. `dispose()` flushes
 * in-flight background work but never closes the shared `MemoryRepository`
 * (its lifecycle belongs to the runtime).
 */
import type { LoggerPort } from '../../ports/platform.ts';
import type { ChestMemory } from './chest-memory.ts';
import type { DamageClassifierPort, MemoryPlatformPorts, ModHintsPort } from './deps.ts';
import type { EmbeddingOptions } from './embedding-config.ts';
import type { EpisodeMemory } from './episodes.ts';
import type { ExperienceMemory } from './experience-memory.ts';
import { createMemoryHub, type MemoryHub } from './hub.ts';
import type { IncidentMemory } from './incident-memory.ts';
import type { TaskLearning } from './learning.ts';
import type { KnowledgeSyncRepository, ServerModContext } from './knowledge-scope.ts';
import type { RagEngine } from './rag-engine.ts';
import type { MemoryRepository } from './repository.ts';
import type { MemoryScope } from './types.ts';
import type { WorldMemory } from './world-memory.ts';

export interface MemoryModuleOptions {
  repository: MemoryRepository;
  platform: MemoryPlatformPorts;
  logger?: LoggerPort;
  embedding?: EmbeddingOptions;
  maxEntries?: number;
  maxExperiences?: number;
  maxEpisodes?: number;
  maxVectors?: number;
  syncRepository?: KnowledgeSyncRepository;
  getModContext?: () => Partial<ServerModContext>;
  damage?: DamageClassifierPort;
  mods?: ModHintsPort;
  currentScope?: () => Partial<MemoryScope> | null;
  incidentLimit?: number;
  hazardLimit?: number;
  candidateLimit?: number;
}

export interface MemoryModule {
  readonly world: WorldMemory;
  readonly episodes: EpisodeMemory;
  readonly experience: ExperienceMemory;
  readonly learning: TaskLearning;
  readonly incidents: IncidentMemory;
  readonly chests: ChestMemory;
  readonly rag: RagEngine;
  readonly hub: MemoryHub;
  dispose(): Promise<void>;
}

export async function createMemoryModule(options: MemoryModuleOptions): Promise<MemoryModule> {
  const hub = await createMemoryHub(options);
  return {
    world: hub.world,
    episodes: hub.episodes,
    experience: hub.experience,
    learning: hub.learning,
    incidents: hub.incidents,
    chests: hub.chests,
    rag: hub.rag,
    hub,
    dispose(): Promise<void> {
      return hub.dispose();
    },
  };
}
