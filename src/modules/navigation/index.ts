/**
 * Navigation module public API.
 *
 * Planning/safety layers (strict TypeScript, no backend/session objects):
 *  - `pathfinder`: unified voxel A* (injected world samples + clock)
 *  - `route-planner`: structured ramp/spiral/corridor access routes
 *  - `guard`: danger, stuck and damage-window decisions
 *  - `config`: navigation defaults, validation and Baritone translation
 *  - `actions`: tunnel spec and crop metadata
 *  - `block-search`: loaded-section spatial block search
 *
 * Execution/service layer (fully injected through explicit ports):
 *  - `ports`: world reads, movement/look controls, optional block ops,
 *    inventory, place/waypoint resolvers, events
 *  - `service`: `NavigationService` (`goto`, `follow`, `stop`, `status`,
 *    task queries) created via `createNavigationService`
 *  - `waypoints`: scoped waypoint repository/resolver contracts and helpers
 */
export * from './actions.ts';
export * from './block-search.ts';
export * from './config.ts';
export * from './guard.ts';
export * from './pathfinder.ts';
export type * from './ports.ts';
export * from './route-planner.ts';
export * from './service.ts';
export * from './waypoints.ts';
