/**
 * Minimal structural scope shape used to accept memory-module scopes without
 * creating a perception -> memory dependency.
 */
export interface MemoryScopeLike {
  readonly serverKey?: string;
  readonly dimension?: string;
  readonly worldId?: string;
}
