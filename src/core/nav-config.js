/**
 * Unified Baritone-inspired navigation configuration shared between
 * MineflayerNavigator and HeadlessBaritoneDriver.
 *
 * Allows AI agents to tune pathfinding, digging, bridging, parkour, hazard
 * avoidance, mob avoidance, and safety guards identically regardless of
 * whether the session uses a protocol bot or a real Baritone client.
 */

export const DEFAULT_NAV_CONFIG = Object.freeze({
  allowBreak: true,
  allowPlace: true,
  allow1by1towers: false, // mineflayer-pathfinder 1x1 tower placement often places before centering, blocking itself
  allowParkour: true,
  allowSprint: true,
  canOpenDoors: true,
  maxFallHeight: 3,
  avoidHazards: true,
  avoidHostileMobs: true,
  // Give ranged mobs enough space to be detected before they start firing.
  hostileAvoidRadius: 12,
  dontCreateFlow: true,
  dontMineUnderFallingBlock: true,
  protectBuilds: true, // protect player houses/structures (planks/doors/glass/chests/non-tree logs) and remembered build zones from mining & pathfinder digging
  buildProtectionMargin: 6, // horizontal exclusion margin (blocks) around remembered houses/pens/farms
  noVerticalShaft: true, // deprecated compatibility field; structured routes are always enforced now
  routeShape: 'auto', // auto | ramp | spiral for access routes (auto chooses the cheapest safe ramp/spiral)
  routeWidth: 1, // 1..3 blocks wide ramp/drift treads
  routeHeadroom: 3, // 2..3 blocks of vertical clearance above each tread
  routeSearchRadius: 24, // maximum horizontal search for a safe surface/route entrance
  protectRoutes: true, // never mine or carve through a remembered route's floor/pillar/headroom
  legitMine: false,
  autoTool: true,
  digCost: 3,
  placeCost: 20,
  // Keep the navigation default aligned with the direct-interaction guard.
  dangerHealth: 10,
  stuckMs: 6000,
  maxStuckRecoveries: 3,
  blocksToAvoidBreaking: [],
});

const BOOL_KEYS = new Set([
  'allowBreak',
  'allowPlace',
  'allow1by1towers',
  'allowParkour',
  'allowSprint',
  'canOpenDoors',
  'avoidHazards',
  'avoidHostileMobs',
  'dontCreateFlow',
  'dontMineUnderFallingBlock',
  'protectBuilds',
  'noVerticalShaft',
  'protectRoutes',
  'legitMine',
  'autoTool',
]);

const NUM_LIMITS = {
  maxFallHeight: [1, 20],
  hostileAvoidRadius: [0, 32],
  digCost: [0.1, 100],
  placeCost: [0.1, 100],
  dangerHealth: [0, 19],
  buildProtectionMargin: [0, 32],
  stuckMs: [2000, 120000],
  maxStuckRecoveries: [0, 10],
  routeWidth: [1, 3],
  routeHeadroom: [2, 3],
  routeSearchRadius: [4, 64],
};

export function createNavConfig(overrides = {}) {
  return mergeNavConfig(DEFAULT_NAV_CONFIG, overrides).config;
}

function parseBool(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'false' || s === '0' || s === 'no' || s === 'off' || s === '') return false;
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  }
  return Boolean(v);
}

export function mergeNavConfig(current = DEFAULT_NAV_CONFIG, patch = {}) {
  const next = { ...DEFAULT_NAV_CONFIG, ...(current || {}) };
  const changed = {};
  if (!patch || typeof patch !== 'object') return { config: next, changed };

  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (BOOL_KEYS.has(k)) {
      const b = parseBool(v);
      if (next[k] !== b) changed[k] = b;
      next[k] = b;
    } else if (NUM_LIMITS[k]) {
      const [lo, hi] = NUM_LIMITS[k];
      const n = Number(v);
      if (Number.isFinite(n)) {
        const clamped = Math.max(lo, Math.min(hi, n));
        if (next[k] !== clamped) changed[k] = clamped;
        next[k] = clamped;
      }
    } else if (k === 'blocksToAvoidBreaking' && Array.isArray(v)) {
      const cleaned = [...new Set(v.map((s) => String(s || '').trim().toLowerCase().replace(/^minecraft:/, '')).filter(Boolean))];
      const prev = Array.isArray(next[k]) ? next[k] : [];
      if (prev.length !== cleaned.length || prev.some((item, idx) => item !== cleaned[idx])) {
        changed[k] = cleaned;
      }
      next[k] = cleaned;
    } else if (k === 'routeShape') {
      const shape = String(v || '').trim().toLowerCase();
      if (['auto', 'ramp', 'spiral'].includes(shape)) {
        if (next[k] !== shape) changed[k] = shape;
        next[k] = shape;
      }
    }
  }
  return { config: next, changed };
}

/**
 * Translate unified nav config fields into Baritone `#set` commands so
 * real-client Baritone stays in sync with Mineflayer's Movements settings.
 */
export function toBaritoneSetCommands(patch = {}) {
  const cmds = [];
  if (patch.allowBreak !== undefined) cmds.push(`#set allowBreak ${patch.allowBreak ? 'true' : 'false'}`);
  if (patch.allowPlace !== undefined) cmds.push(`#set allowPlace ${patch.allowPlace ? 'true' : 'false'}`);
  if (patch.allowParkour !== undefined) cmds.push(`#set allowParkour ${patch.allowParkour ? 'true' : 'false'}`);
  if (patch.allowSprint !== undefined) cmds.push(`#set allowSprint ${patch.allowSprint ? 'true' : 'false'}`);
  if (patch.maxFallHeight !== undefined) cmds.push(`#set maxFallHeightNoWater ${Math.round(patch.maxFallHeight)}`);
  if (patch.avoidHostileMobs !== undefined) cmds.push(`#set avoidance ${patch.avoidHostileMobs ? 'true' : 'false'}`);
  if (patch.legitMine !== undefined) cmds.push(`#set legitMine ${patch.legitMine ? 'true' : 'false'}`);
  if (patch.autoTool !== undefined) cmds.push(`#set autoTool ${patch.autoTool ? 'true' : 'false'}`);
  if (patch.digCost !== undefined) cmds.push(`#set blockBreakAdditionalPenalty ${Math.max(0, Math.round((patch.digCost - 1) * 5))}`);
  if (patch.placeCost !== undefined) cmds.push(`#set blockPlacementPenalty ${Math.max(1, Math.round(patch.placeCost * 20))}`);
  return cmds;
}
