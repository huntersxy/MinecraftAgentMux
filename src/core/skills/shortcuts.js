/**
 * Session-scoped facade. Skills share the same stores and resolve the active
 * backend on each call. Cross-skill calls go through this instance so callers
 * can override a skill without replacing the rest of the session.
 */
import path from 'node:path';
import { WaypointStore } from '../waypoints.js';
import {
  approachBlock,
  moveToNonOverlappingStand,
  sampleLocalBlockMap,
  withLineOfSightRetry,
} from './block-approach.js';
import { StructureBuilder } from './builder.js';
import { ChestMemory } from './chest-memory.js';
import {
  container,
  depositToOpenContainer,
  openContainerAt,
  refreshOpenContainerMemory,
} from './container.js';
import { gatherCraftContext } from './craft-context.js';
import { craft, ensureCraftOutputCapacity } from './craft.js';
import { inventory } from './inventory.js';
import { obtain } from './obtain.js';
import { smelt } from './smelt.js';
import { validateWaypointTarget, waypoint } from './waypoint.js';
import { placeWorkstationNearby } from './workstation.js';
import { world } from './world.js';

export class AgentSkills {
  constructor(agent) {
    this.agent = agent;
    this.chestMemory = new ChestMemory(path.join(agent.config.stateDir, 'container-memory.json'));
    this.waypoints = new WaypointStore(path.join(agent.config.stateDir, 'waypoints.json'));
    this.builder = new StructureBuilder(this);
  }

  _backend(cap = 'state') {
    return this.agent._requireCapability(cap);
  }

  async _context() {
    const backend = this._backend('state');
    const st = await backend.state();
    const host = this.agent.session?.host || 'local';
    const port = this.agent.session?.port || 25565;
    const serverKey = `${host}:${port}`;
    const dimension = st?.game?.dimension || st?.dimension || 'overworld';
    const origin = st?.blockPosition || (st?.position ? { x: Math.floor(st.position.x), y: Math.floor(st.position.y), z: Math.floor(st.position.z) } : null);
    const worldId = backend.worldIdentity?.id || st?.worldIdentity?.id || null;
    return { backend, state: st, serverKey, dimension, origin, worldId };
  }

  // Keep the original helper entry points available to callers of AgentSkills.
  async _sampleLocalBlockMap(backend, center, options = {}) {
    return sampleLocalBlockMap(backend, center, options);
  }

  async _moveToNonOverlappingStand(backend, pos, options = {}) {
    return moveToNonOverlappingStand(this, backend, pos, options);
  }

  async _approachBlock(backend, pos, options = {}) {
    return approachBlock(this, backend, pos, options);
  }

  async _withLineOfSightRetry(backend, pos, fn, options = {}) {
    return withLineOfSightRetry(backend, pos, fn, options);
  }

  async _openContainerAt(backend, pos, options = {}) {
    return openContainerAt(this, backend, pos, options);
  }

  async _refreshOpenContainerMemory(backend, location) {
    return refreshOpenContainerMemory(this, backend, location);
  }

  async _depositToOpenContainer(backend, options) {
    return depositToOpenContainer(backend, options);
  }

  async _ensureCraftOutputCapacity(backend, item, requiredCount) {
    return ensureCraftOutputCapacity(backend, item, requiredCount);
  }

  async _gatherCraftContext(options) {
    return gatherCraftContext(this, options);
  }

  async _placeWorkstationNearby(backend, name, options = {}) {
    return placeWorkstationNearby(this.agent, backend, name, options);
  }

  async validateWaypointTarget(target, options = {}) {
    return validateWaypointTarget(this, target, options);
  }

  async container(args = {}) {
    return container(this, args);
  }

  async craft(args = {}) {
    return craft(this, args);
  }

  async obtain(args = {}) {
    return obtain(this, args);
  }

  async inventory(args = {}) {
    return inventory(this, args);
  }

  async smelt(args = {}) {
    return smelt(this, args);
  }

  async world(args = {}) {
    return world(this, args);
  }

  async build(args = {}) {
    return this.builder.handle(args);
  }

  async waypoint(args = {}) {
    return waypoint(this, args);
  }
}
