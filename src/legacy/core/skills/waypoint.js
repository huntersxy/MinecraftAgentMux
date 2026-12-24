import { AgentError, CODES } from '../errors.js';
import { analyzeStandingColumn } from '../world-perception.js';

export async function validateWaypointTarget(skills, waypoint, { maxDrop = 1, scanBelow = 6 } = {}) {
  const { backend } = await skills._context();
  if (!waypoint || ![waypoint.x, waypoint.y, waypoint.z].every((n) => Number.isFinite(Number(n)))) {
    throw new AgentError(CODES.INVALID_ARGS, 'A waypoint with numeric x, y and z is required');
  }
  const x = Math.floor(Number(waypoint.x));
  const y = Math.floor(Number(waypoint.y));
  const z = Math.floor(Number(waypoint.z));
  const positions = [{ x, y, z }, { x, y: y + 1, z }];
  for (let offset = 1; offset <= Math.max(1, Math.floor(Number(scanBelow) || 6)); offset++) positions.push({ x, y: y - offset, z });
  const sampled = await backend.blocksAt({ positions });
  const blocks = sampled?.blocks || [];
  const analysis = analyzeStandingColumn({ position: { x, y, z }, blocks, maxDrop, scanBelow });
  // An unloaded destination is expected during progressive navigation. Let
  // the navigator warm that chunk instead of rejecting it as stale.
  if (analysis.reason === 'TARGET_CHUNK_NOT_LOADED') return { ok: true, checked: false, reason: analysis.reason, analysis };
  return { ok: analysis.ok, checked: true, reason: analysis.reason, analysis };
}

export async function waypoint(skills, args = {}) {
  const action = String(args.action || 'list').toLowerCase();
  const { backend, state, serverKey, dimension, worldId } = await skills._context();

  const resolveWaypoint = async (name) => {
    const wp = skills.waypoints.get({ serverKey, dimension, name, worldId: worldId || null, checkMismatch: !!worldId });
    if (!wp) throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${name}" not found in ${dimension}`);
    if (worldId && !wp.worldId) {
      throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${name}" has no world identity and cannot be used in the active save`, {
        reason: 'WAYPOINT_WORLD_UNVERIFIED',
        waypoint: wp,
        activeWorldId: worldId,
      });
    }
    if (wp.worldId && worldId && wp.worldId !== worldId) {
      throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${name}" belongs to another world save`, {
        reason: 'WAYPOINT_WORLD_MISMATCH',
        waypoint: wp,
        activeWorldId: worldId,
      });
    }
    return wp;
  };

  const guardWaypointTarget = async (wp, name) => {
    const checked = await skills.validateWaypointTarget(wp, { maxDrop: args.maxDrop ?? 1, scanBelow: args.scanBelow ?? 6 });
    if (checked.ok) return checked;
    throw new AgentError(CODES.ACTION_FAILED, `Waypoint "${name}" is not a walkable standing position`, {
      reason: 'WAYPOINT_TARGET_INVALID',
      waypoint: wp,
      analysis: checked.analysis,
    });
  };

  if (action === 'list') {
    const list = skills.waypoints.list({ serverKey, worldId, dimension: args.allDimensions ? null : dimension, tag: args.tag });
    return { ok: true, action: 'list', serverKey, dimension, count: list.length, waypoints: list };
  }
  if (action === 'set_home') {
    const pos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
      ? { x: Number(args.x), y: Number(args.y), z: Number(args.z) }
      : state.blockPosition || state.position;
    if (!pos) throw new AgentError(CODES.ACTION_FAILED, 'Cannot determine coordinates to set home');
    const wp = skills.waypoints.save({ serverKey, dimension, name: 'home', x: pos.x, y: pos.y, z: pos.z, tag: 'home', note: args.note || 'Home base', worldId });
    if (skills.agent?.idle) {
      skills.agent.idle.config.homeWaypoint = 'home';
      skills.agent.idle.config.anchorPos = { x: wp.x, y: wp.y, z: wp.z };
      skills.agent.idle._anchorDimension = wp.dimension || dimension || null;
    }
    return { ok: true, action: 'set_home', waypoint: wp };
  }
  if (action === 'home') {
    const wp = await resolveWaypoint('home').catch((error) => {
      if (error?.message?.includes('not found')) throw new AgentError(CODES.ACTION_FAILED, 'No "home" waypoint set yet. Call mc_waypoint({ action: "set_home" }) first.');
      throw error;
    });
    await guardWaypointTarget(wp, 'home');
    const navRes = await backend.goto({
      x: wp.x,
      y: wp.y,
      z: wp.z,
      requiredY: wp.y,
      verticalTolerance: args.verticalTolerance ?? 2,
      range: args.range ?? 2,
      timeoutMs: args.timeoutMs,
      waitMs: args.waitMs,
    });
    return { ok: navRes?.ok !== false, action: 'home', waypoint: wp, nav: navRes };
  }
  if (action === 'save') {
    if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'save requires name');
    const pos = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)) && Number.isFinite(Number(args.z))
      ? { x: Number(args.x), y: Number(args.y), z: Number(args.z) }
      : state.blockPosition || state.position;
    if (!pos) throw new AgentError(CODES.ACTION_FAILED, 'Cannot determine coordinates to save waypoint');
    const wp = skills.waypoints.save({ serverKey, dimension, name: args.name, x: pos.x, y: pos.y, z: pos.z, tag: args.tag || 'user', note: args.note || null, worldId });
    return { ok: true, action: 'save', waypoint: wp };
  }
  if (action === 'get') {
    if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'get requires name');
    return { ok: true, action: 'get', waypoint: await resolveWaypoint(args.name) };
  }
  if (action === 'delete' || action === 'remove') {
    if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'delete requires name');
    const deleted = skills.waypoints.delete({ serverKey, dimension, worldId, name: args.name });
    return { ok: deleted, action: 'delete', name: args.name, deleted };
  }
  if (action === 'goto') {
    if (!args.name) throw new AgentError(CODES.INVALID_ARGS, 'goto requires name');
    const wp = await resolveWaypoint(args.name);
    await guardWaypointTarget(wp, args.name);
    return await backend.goto({
      x: wp.x,
      y: wp.y,
      z: wp.z,
      requiredY: wp.y,
      verticalTolerance: args.verticalTolerance ?? 2,
      range: args.range ?? 1,
      timeoutMs: args.timeoutMs,
      waitMs: args.waitMs,
    });
  }
  throw new AgentError(CODES.INVALID_ARGS, `Unknown waypoint action "${args.action}". Supported: save, list, get, delete, goto`);
}
