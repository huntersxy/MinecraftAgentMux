/**
 * Navigation module public API.
 *
 * Planning/safety layer migrated to strict TypeScript:
 *  - `pathfinder`: unified voxel A* (injected world samples + clock)
 *  - `route-planner`: structured ramp/spiral/corridor access routes
 *  - `guard`: danger, stuck and damage-window decisions
 *  - `config`: navigation defaults, validation and Baritone translation
 *  - `actions`: tunnel spec and crop metadata
 *  - `block-search`: loaded-section spatial block search
 *
 * Executors (unified navigator, navigation tasks, route executor, backend
 * movement and waypoint persistence) are wired in by later integration layers
 * through explicit ports; nothing here imports a backend or session object.
 */
export * from './actions.ts';
export * from './block-search.ts';
export * from './config.ts';
export * from './guard.ts';
export * from './pathfinder.ts';
export * from './route-planner.ts';
