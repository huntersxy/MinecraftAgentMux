/**
 * Memory module public API.
 *
 * Domain services are assembled by the composition root with an injected
 * `MemoryRepository` (PostgreSQL in production; in-memory in unit tests).
 */
export type * from './types.ts';
export type * from './repository.ts';
export * from './scope.ts';
export * from './knowledge-scope.ts';
export * from './deps.ts';
export * from './embedding-config.ts';
export * from './episodes.ts';
export * from './world-memory.ts';
export * from './chest-memory.ts';
export * from './experience-memory.ts';
export * from './incident-memory.ts';
export * from './learning.ts';
export * from './skill-outcomes.ts';
export * from './rag-engine.ts';
export * from './hub.ts';
export * from './module.ts';
