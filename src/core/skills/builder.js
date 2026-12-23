/**
 * Deterministic blueprint builder with read-back verification.
 *
 * A blueprint is an array of absolute blocks:
 *   { x, y, z, name, properties?: { facing, half, ... } }
 * `origin` may be supplied to offset relative blueprint coordinates.
 */
import { AgentError, CODES } from '../errors.js';
import {
  blockPathName,
  isAirBlockName,
  isHazardBlockName,
  isLiquidBlockName,
  isReplaceableBlock,
  isSafeBuildingBlockItem,
  isSoftObstructionBlock,
  isSolidSupportBlock,
  isWorkstationBlockName,
} from '../block-taxonomy.js';
import {
  blockPosKey,
  doesBlockCollideOnPlacement,
  placementFootprint,
  playerOverlapsFootprint,
  rankStandCandidates,
} from '../placement-geometry.js';
import { clampInt, readBackendState } from '../util.js';
import { normalizeItemName } from '../smelting-data.js';
import { generateBuildPreset, listBuildPresets, validateBlueprint } from './build-presets.js';

function isAir(block) {
  return isAirBlockName(block);
}

function posKey(p) {
  return `${p.x},${p.y},${p.z}`;
}

function normalizeProperties(properties) {
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return {};
  return Object.fromEntries(Object.entries(properties).map(([key, value]) => [String(key), String(value).toLowerCase()]));
}

function sameBlock(actual, expected) {
  const expectedName = normalizeItemName(expected.name);
  const actualName = normalizeItemName(actual?.name || 'air');
  if (expectedName === 'air') return isAir(actual);
  if (actualName !== expectedName) return false;
  const wanted = normalizeProperties(expected.properties);
  const actualProps = normalizeProperties(actual?.properties);
  return Object.entries(wanted).every(([key, value]) => actualProps[key] === value);
}

function asBlueprint(args = {}) {
  const raw = args.blueprint && typeof args.blueprint === 'object' ? args.blueprint : args;
  const origin = raw.origin && typeof raw.origin === 'object'
    ? { x: Number(raw.origin.x) || 0, y: Number(raw.origin.y) || 0, z: Number(raw.origin.z) || 0 }
    : { x: 0, y: 0, z: 0 };
  const list = Array.isArray(raw.blocks) ? raw.blocks : [];
  const blocks = list.map((b, index) => {
    const name = normalizeItemName(b?.name || b?.type || b?.block);
    if (!name) throw new AgentError(CODES.INVALID_ARGS, `Blueprint block ${index} has no name`);
    const rel = b.relative === true || raw.relative === true;
    const p = {
      x: Math.floor(Number(b.x) + (rel ? origin.x : 0)),
      y: Math.floor(Number(b.y) + (rel ? origin.y : 0)),
      z: Math.floor(Number(b.z) + (rel ? origin.z : 0)),
    };
    if (![p.x, p.y, p.z].every(Number.isFinite)) throw new AgentError(CODES.INVALID_ARGS, `Blueprint block ${index} has invalid coordinates`);
    const properties = normalizeProperties({ ...(b.properties || {}), ...(b.facing ? { facing: b.facing } : {}) });
    const role = b?.role ? String(b.role) : undefined;
    return { ...p, name, properties, index, ...(role ? { role } : {}) };
  });
  if (!blocks.length) throw new AgentError(CODES.INVALID_ARGS, 'build requires blueprint.blocks[] with x,y,z,name');
  const unique = new Map();
  for (const block of blocks) unique.set(posKey(block), block);
  return [...unique.values()];
}

function materialNeeds(blocks) {
  const out = {};
  for (const block of blocks) {
    if (isAirBlockName(block.name)) continue;
    const item = block.name;
    out[item] = (out[item] || 0) + 1;
  }
  // Doors and beds place two blocks from one item.
  for (const suffix of ['_door', '_bed']) {
    for (const [name, count] of Object.entries(out)) if (name.endsWith(suffix)) out[name] = Math.ceil(count / 2);
  }
  return out;
}

// Fallback tool classification for blocks that are dug during repair/clear
// operations. Only pickaxe-required mineral/stone-family blocks are gated:
// wood, dirt, sand, flowers and other hand-breakable blocks are not blocked on
// tool availability. This is a material-family rule, not a per-blueprint case.
const PICKAXE_HARVEST_NAME_RE = /(?:stone|cobblestone|deepslate|andesite|diorite|granite|tuff|basalt|blackstone|obsidian|terracotta|bricks?|netherrack|end_stone|prismarine|purpur|quartz|calcite|dripstone|amethyst|_ore|(?:iron|gold|diamond|emerald|lapis|redstone|coal|copper|raw_iron|raw_gold|raw_copper)_block)$/;

function requiredToolFor(blockName) {
  const name = normalizeItemName(blockName);
  if (!name || isAirBlockName(name) || isLiquidBlockName(name) || isSoftObstructionBlock(name)) return null;
  const path = blockPathName(name);
  if (/(?:_door|_trapdoor|_fence|_fence_gate|_planks|_log|_wood|_sign|_carpet|_wool|_glass|_pane|_torch|_lantern|_banner|_bed)$/.test(path)) return null;
  return PICKAXE_HARVEST_NAME_RE.test(path) ? 'pickaxe' : null;
}

function summarizeRoles(blocks, matched, missing, mismatched) {
  const roleOf = (block) => block.role || 'other';
  const stats = new Map();
  const ensure = (role) => {
    if (!stats.has(role)) stats.set(role, { role, matched: 0, missing: 0, mismatched: 0 });
    return stats.get(role);
  };
  for (const entry of matched) ensure(roleOf(entry.expected)).matched++;
  for (const entry of missing) ensure(roleOf(entry.expected)).missing++;
  for (const entry of mismatched) ensure(roleOf(entry.expected)).mismatched++;
  const roles = {};
  const gaps = {};
  for (const [role, stat] of stats) {
    const total = stat.matched + stat.missing + stat.mismatched;
    const complete = stat.missing === 0 && stat.mismatched === 0;
    roles[role] = { role, total, matched: stat.matched, missing: stat.missing, mismatched: stat.mismatched, complete };
    if (complete) continue;
    const gapBlocks = [];
    for (const entry of missing) {
      if (roleOf(entry.expected) !== role) continue;
      gapBlocks.push({
        x: entry.expected.x, y: entry.expected.y, z: entry.expected.z,
        expected: entry.expected.name, actual: entry.actual?.name || null, status: 'missing',
      });
    }
    for (const entry of mismatched) {
      if (roleOf(entry.expected) !== role) continue;
      gapBlocks.push({
        x: entry.expected.x, y: entry.expected.y, z: entry.expected.z,
        expected: entry.expected.name, actual: entry.actual?.name || null, status: 'mismatched',
      });
    }
    gaps[role] = {
      role, total, missing: stat.missing, mismatched: stat.mismatched, complete: false,
      blocks: gapBlocks.slice(0, 64),
      truncated: gapBlocks.length > 64,
    };
  }
  return { roles, gaps };
}

function enclosureSummary(roles) {
  const out = {};
  const labels = { floor: 'floorComplete', wall: 'wallsComplete', roof: 'roofComplete', door: 'doorsComplete' };
  for (const [role, label] of Object.entries(labels)) {
    if (roles[role]) out[label] = roles[role].complete;
  }
  return Object.keys(out).length ? out : null;
}

export class StructureBuilder {
  constructor(skills) {
    this.skills = skills;
    this.agent = skills.agent;
  }

  _backend() {
    return this.agent._requireCapability('state');
  }

  async _read(blocks) {
    const backend = this._backend();
    const actual = new Map();
    for (let i = 0; i < blocks.length; i += 1024) {
      const res = await backend.blocksAt({ positions: blocks.slice(i, i + 1024) });
      const list = Array.isArray(res) ? res : (res?.blocks || []);
      for (const block of list) actual.set(posKey(block), block);
    }
    return actual;
  }

  async _resolveBlueprint(args = {}) {
    if (args.preset && !args.blueprint && !args.blocks) {
      let origin = args.origin;
      if (!origin && [args.x, args.y, args.z].every((n) => Number.isFinite(Number(n)))) {
        origin = { x: Number(args.x), y: Number(args.y), z: Number(args.z) };
      }
      if (!origin) {
        const backend = this._backend();
        const st = await readBackendState(backend);
        if (!st?.position) throw new AgentError(CODES.INVALID_ARGS, 'Build preset requires origin {x,y,z} or an in-world position');
        origin = { x: Math.floor(st.position.x) + 2, y: Math.floor(st.position.y), z: Math.floor(st.position.z) + 2 };
      }
      const generated = generateBuildPreset(args.preset, { ...args, ...(args.options || {}), origin });
      return {
        blocks: asBlueprint({ blocks: generated.blocks }),
        meta: generated,
      };
    }
    return {
      blocks: asBlueprint(args),
      meta: {
        name: args.name || args.blueprint?.name || null,
        kind: args.kind || args.blueprint?.kind || 'structure',
        protectionMargin: args.protectionMargin ?? args.blueprint?.protectionMargin ?? 6,
      },
    };
  }

  async _rememberBuiltStructure(blocks, meta = {}) {
    const memory = this.agent?.memory;
    if (!memory?.rememberStructure) return null;
    const solid = (blocks || []).filter((b) => !isAirBlockName(b.name));
    if (solid.length < 4) {
      // Even for small placements, remember any functional workstations placed.
      const backend = this._backend();
      const st = await readBackendState(backend);
      const scope = memory.scopeFromAgent(this.agent, st);
      for (const b of solid) {
        if (isWorkstationBlockName(b.name)) {
          memory.rememberPlacement({ scope, blockName: b.name, pos: b, kind: 'station' });
        }
      }
      return null;
    }
    const backend = this._backend();
    const st = await readBackendState(backend);
    const scope = memory.scopeFromAgent(this.agent, st);
    const bounds = {
      minX: Math.min(...solid.map((b) => b.x)),
      maxX: Math.max(...solid.map((b) => b.x)),
      minY: Math.min(...solid.map((b) => b.y)),
      maxY: Math.max(...solid.map((b) => b.y)),
      minZ: Math.min(...solid.map((b) => b.z)),
      maxZ: Math.max(...solid.map((b) => b.z)),
    };
    const stations = solid
      .filter((b) => isWorkstationBlockName(b.name))
      .map((b) => ({ name: b.name, pos: { x: b.x, y: b.y, z: b.z } }));
    return memory.rememberStructure({
      scope,
      name: meta.name || `${meta.kind || 'structure'}_${bounds.minX}_${bounds.minZ}`,
      kind: meta.kind || 'structure',
      bounds,
      margin: meta.protectionMargin ?? 6,
      origin: meta.origin || { x: bounds.minX, y: bounds.minY, z: bounds.minZ },
      stations,
    });
  }

  /**
   * Compute the full plan (all missing/mismatched entries) without response
   * truncation. `plan()` formats this for JSON output, while `execute()` uses
   * the complete target lists so blueprints larger than the 512-entry display
   * cap can still be built in batches.
   */
  async _analyze(args = {}) {
    const { blocks, meta } = await this._resolveBlueprint(args);
    const actual = await this._read(blocks);
    const matched = [];
    const missing = [];
    const mismatched = [];
    for (const expected of blocks) {
      const got = actual.get(posKey(expected));
      if (sameBlock(got, expected)) {
        matched.push({ expected, actual: got });
      } else if (isAir(got)) {
        missing.push({ expected, actual: got || null });
      } else if (isSoftObstructionBlock(got) && (!isAirBlockName(expected.name) || !isLiquidBlockName(got))) {
        missing.push({
          expected,
          actual: got,
          replaceable: isReplaceableBlock(got),
          clearable: true,
        });
      } else {
        mismatched.push({ expected, actual: got });
      }
    }
    const palette = {};
    for (const block of blocks) palette[block.name] = (palette[block.name] || 0) + 1;
    const validation = validateBlueprint(blocks, {
      kind: meta.kind,
      allowUnsuitableMaterials: args.allowUnsuitableMaterials === true || args.options?.allowUnsuitableMaterials === true,
    });
    return { blocks, meta, matched, missing, mismatched, palette, validation };
  }

  async plan(args = {}) {
    return this._formatPlan(await this._analyze(args));
  }

  _formatPlan(analysis) {
    const { blocks, meta, matched, missing, mismatched, palette, validation } = analysis;
    const complete = matched.length === blocks.length && missing.length === 0 && mismatched.length === 0;
    const { roles, gaps } = summarizeRoles(blocks, matched, missing, mismatched);
    const enclosure = enclosureSummary(roles);
    return {
      ok: true,
      action: 'plan',
      ...(meta.preset ? { preset: meta.preset } : {}),
      ...(meta.name ? { name: meta.name } : {}),
      kind: meta.kind || 'structure',
      total: blocks.length,
      matched: matched.length,
      missing: missing.length,
      mismatched: mismatched.length,
      complete,
      completed: complete,
      status: complete ? 'complete' : 'incomplete',
      partial: !complete && matched.length > 0,
      palette,
      materialsNeeded: materialNeeds(missing.map((m) => m.expected)),
      validation,
      roles,
      gaps,
      ...(enclosure ? { enclosure } : {}),
      blocks,
      missingBlocks: missing.slice(0, 512),
      mismatchedBlocks: mismatched.slice(0, 512),
      truncated: missing.length > 512 || mismatched.length > 512,
    };
  }

  async prepareSite(args = {}) {
    const { blocks, meta } = await this._resolveBlueprint(args);
    const backend = this._backend();
    const solid = blocks.filter((b) => !isAirBlockName(b.name));
    if (!solid.length) return { ok: true, action: 'prepare_site', cleared: 0, filled: 0 };
    const minY = Math.min(...solid.map((b) => b.y));
    const baseLayer = solid.filter((b) => b.y === minY);
    const supportPositions = baseLayer.map((b) => ({ x: b.x, y: b.y - 1, z: b.z }));
    const supportRead = await backend.blocksAt({ positions: supportPositions });
    const supportBlocks = Array.isArray(supportRead) ? supportRead : (supportRead?.blocks || []);
    const holes = supportPositions.filter((pos) => {
      const b = supportBlocks.find((c) => c.x === pos.x && c.y === pos.y && c.z === pos.z);
      return !isSolidSupportBlock(b);
    });

    let filled = 0;
    const fillErrors = [];
    if (holes.length) {
      const inv = await backend.inventory?.().catch(() => null);
      const counts = inv?.counts || {};
      const registry = backend.bot?.registry || null;
      const fillItem = normalizeItemName(args.fillMaterial || '')
        || Object.entries(counts)
          .filter(([name, count]) => Number(count) > 0 && isSafeBuildingBlockItem(name, registry))
          .sort((a, b) => Number(b[1]) - Number(a[1]))[0]?.[0]
        || null;
      if (fillItem) {
        for (const hole of holes.slice(0, clampInt(args.maxBlocks, 1, 256, 64))) {
          try {
            const res = await this.skills.world({ action: 'place_block', x: hole.x, y: hole.y, z: hole.z, item: fillItem });
            if (res?.placed) filled++;
          } catch (error) {
            fillErrors.push({ pos: hole, error: error.message });
          }
        }
      }
    }

    // Clear obstructing blocks where the blueprint expects air, plus soft
    // natural ground cover (grass, flowers, snow layers, ferns, etc.) sitting
    // on planned solid cells such as floors and walls.
    const clearBudget = clampInt(args.maxBlocks, 1, 256, 64);
    const currentAll = await this._read(blocks);
    const clearQueue = [];
    for (const target of blocks) {
      const got = currentAll.get(posKey(target));
      if (isAir(got)) continue;
      if (isAirBlockName(target.name)) {
        if (!isLiquidBlockName(got)) clearQueue.push(target);
      } else if (!sameBlock(got, target) && isSoftObstructionBlock(got) && !isLiquidBlockName(got)) {
        clearQueue.push(target);
      }
    }
    let cleared = 0;
    for (const target of clearQueue.slice(0, clearBudget)) {
      try {
        if (typeof this.skills?._approachBlock === 'function') {
          await this.skills._approachBlock(backend, target, { reach: 4.0, allowBreak: false }).catch(() => {});
        }
        await backend.interact({ action: 'dig_block', x: target.x, y: target.y, z: target.z, timeoutMs: 15000 });
        cleared++;
      } catch {
        /* skip non-clearable */
      }
    }

    return {
      ok: fillErrors.length === 0,
      action: 'prepare_site',
      ...(meta.preset ? { preset: meta.preset } : {}),
      holesDetected: holes.length,
      filled,
      cleared,
      fillErrors,
    };
  }

  async execute(args = {}) {
    // Analyze once with the full result set: the response-facing plan caps
    // missingBlocks/mismatchedBlocks at 512 entries, but execute must process
    // every target (subject to maxBlocks per call) instead of rejecting large
    // legal blueprints.
    const analysis = await this._analyze(args);
    const plan = this._formatPlan(analysis);
    const failResult = (code, reason, message, details, extra = {}) => ({
      ...plan,
      ok: false,
      action: 'execute',
      executed: 0,
      placed: 0,
      failed: [],
      verified: false,
      completed: false,
      status: 'incomplete',
      progress: {
        total: plan.total,
        verified: plan.matched,
        remaining: plan.missing + plan.mismatched,
        percent: plan.total ? Math.round((plan.matched / plan.total) * 100) : 100,
      },
      error: { code, reason, message, details },
      ...extra,
    });
    if (args.strictValidation === true && plan.validation?.errorCount > 0) {
      return failResult(
        CODES.INVALID_ARGS,
        'BLUEPRINT_VALIDATION_FAILED',
        `Blueprint has ${plan.validation.errorCount} structural error(s); fix them before building`,
        { validation: plan.validation },
      );
    }
    const unsuitableIssues = (plan.validation?.issues || []).filter((issue) => issue.code === 'UNSUITABLE_STRUCTURAL_MATERIAL');
    if (unsuitableIssues.length && args.allowUnsuitableMaterials !== true) {
      return failResult(
        CODES.INVALID_ARGS,
        'UNSUITABLE_STRUCTURAL_MATERIAL',
        'Blueprint uses loose or fragile materials (e.g. dirt, sand, gravel, leaves, snow or ice) as structural blocks. Use durable full-cube materials, or explicitly pass allowUnsuitableMaterials:true.',
        { issues: unsuitableIssues, hint: 'No blocks were placed.' },
      );
    }
    const backend = this._backend();
    const replaceMismatched = args.replaceMismatched === true;
    const blockIndex = new Map(plan.blocks.map((block) => [posKey(block), block]));
    const isDoorCell = (block, half) => block && /_door$/.test(block.name) && block.properties?.half === half;
    const doorPartner = (lower) => {
      if (!isDoorCell(lower, 'lower')) return null;
      const upper = blockIndex.get(`${lower.x},${lower.y + 1},${lower.z}`);
      if (!isDoorCell(upper, 'upper') || upper.name !== lower.name) return null;
      if (lower.properties?.facing && upper.properties?.facing && lower.properties.facing !== upper.properties.facing) return null;
      return upper;
    };
    // Build targets from the real remaining work. Both halves of a blueprint
    // door are folded into one lower-door target: one door item fills both
    // cells, and rebuilding a half-broken door must remove and replace the pair
    // instead of trying to place an upper half alone.
    const selected = new Map();
    for (const entry of analysis.missing) {
      selected.set(posKey(entry.expected), { expected: entry.expected, actual: entry.actual || null, fromMismatched: false });
    }
    if (replaceMismatched) {
      for (const entry of analysis.mismatched) {
        selected.set(posKey(entry.expected), { expected: entry.expected, actual: entry.actual || null, fromMismatched: true });
      }
    }
    for (const lower of plan.blocks) {
      const upper = doorPartner(lower);
      if (!upper) continue;
      const lowerKey = posKey(lower);
      const upperKey = posKey(upper);
      const upperEntry = selected.get(upperKey);
      if (upperEntry) selected.delete(upperKey);
      if (upperEntry && !selected.has(lowerKey)) {
        const matchedLower = analysis.matched.find((entry) => posKey(entry.expected) === lowerKey);
        selected.set(lowerKey, { expected: lower, actual: matchedLower?.actual || null, fromMismatched: true, pairRebuild: true });
      }
      const lowerEntry = selected.get(lowerKey);
      if (lowerEntry) lowerEntry.partner = upper;
    }
    const targetEntries = [...selected.values()].sort((a, b) => a.expected.y - b.expected.y || a.expected.z - b.expected.z || a.expected.x - b.expected.x);
    const targets = targetEntries.map((entry) => entry.expected);
    if (!targets.length) {
      if (plan.complete) {
        return {
          ...plan, ok: true, action: 'execute', executed: 0, placed: 0, alreadyPresent: 0, attempted: 0, failed: [],
          remaining: 0, moreWork: false, verified: true, completed: true, status: 'complete', skipped: plan.matched,
          progress: {
            total: plan.total, verified: plan.matched, remaining: 0, percent: 100,
            thisCall: { targets: 0, attempted: 0, placed: 0, alreadyPresent: 0 },
          },
        };
      }
      return failResult(
        CODES.ACTION_FAILED,
        'MISMATCHED_BLOCKS_REQUIRE_REPAIR',
        `No missing blocks can be placed, but ${plan.mismatched} blueprint cell(s) hold the wrong block. Run action="repair" (or replaceMismatched:true) to correct them.`,
        { mismatched: plan.mismatched, gaps: plan.gaps, hint: 'The structure is incomplete; nothing was changed.' },
        { skipped: plan.matched, remaining: plan.mismatched },
      );
    }
    // General perimeter support & self-trap guard: applies to any enclosed
    // single-layer perimeter (fences, walls, planks, etc.) rather than only fences.
    const solidPlanBlocks = plan.blocks.filter((block) => !isAirBlockName(block.name));
    const hasFloorRole = plan.blocks.some((block) => block.role === 'floor');
    if (solidPlanBlocks.length >= 4 && args.checkSupport !== false) {
      const minY = Math.min(...solidPlanBlocks.map((block) => block.y));
      const baseLayer = solidPlanBlocks.filter((block) => block.y === minY);
      const minX = Math.min(...baseLayer.map((block) => block.x));
      const maxX = Math.max(...baseLayer.map((block) => block.x));
      const minZ = Math.min(...baseLayer.map((block) => block.z));
      const maxZ = Math.max(...baseLayer.map((block) => block.z));
      const isPerimeterLike = baseLayer.length >= 4
        && maxX - minX >= 2
        && maxZ - minZ >= 2
        && baseLayer.every((b) => b.x === minX || b.x === maxX || b.z === minZ || b.z === maxZ);
      const isFenceLike = baseLayer.some((block) => /(?:fence|fence_gate|wall)$/.test(normalizeItemName(block.name)));
      // Presets with a floor role (house/pad) need every ground-contact floor
      // cell supported, not just a perimeter-shaped base.
      const checkWholeBase = hasFloorRole;
      if (checkWholeBase || isPerimeterLike || (isFenceLike && baseLayer.length >= 4)) {
        const supportPositions = baseLayer.map((block) => ({ x: block.x, y: block.y - 1, z: block.z }));
        const supportRead = await backend.blocksAt({ positions: supportPositions });
        const supportBlocks = Array.isArray(supportRead) ? supportRead : (supportRead?.blocks || []);
        const unsupported = supportPositions.filter((position) => {
          const block = supportBlocks.find((candidate) => candidate.x === position.x && candidate.y === position.y && candidate.z === position.z);
          return !isSolidSupportBlock(block);
        });
        if (unsupported.length) {
          return failResult(
            CODES.ACTION_FAILED,
            'BUILD_SUPPORT_MISSING',
            'Blueprint base has unsupported blocks. Level or fill the ground before building (prepare_site can fill foundation holes).',
            { unsupported },
          );
        }
        const state = await readBackendState(backend);
        const current = state?.position;
        const currentX = Number.isFinite(Number(current?.x)) ? Math.floor(Number(current.x)) : null;
        const currentZ = Number.isFinite(Number(current?.z)) ? Math.floor(Number(current.z)) : null;
        const inside = currentX !== null && currentZ !== null
          && currentX > minX && currentX < maxX && currentZ > minZ && currentZ < maxZ;
        if (inside) {
          const exits = [
            { x: minX - 1, y: minY, z: Math.floor((minZ + maxZ) / 2) },
            { x: maxX + 1, y: minY, z: Math.floor((minZ + maxZ) / 2) },
            { x: Math.floor((minX + maxX) / 2), y: minY, z: minZ - 1 },
            { x: Math.floor((minX + maxX) / 2), y: minY, z: maxZ + 1 },
          ];
          let escaped = false;
          for (const exit of exits) {
            const moved = await backend.goto({
              x: exit.x,
              y: exit.y,
              z: exit.z,
              range: 0,
              timeoutMs: 8000,
              waitMs: 9000,
              allowBreak: false,
              allowPlace: false,
              allowParkour: false,
              allowSprint: false,
              scaffoldMin: 0,
              scaffoldBudgetMs: 0,
            }).catch(() => null);
            if (moved?.ok && !moved.running) {
              escaped = true;
              break;
            }
          }
          if (!escaped) {
            return failResult(
              CODES.ACTION_FAILED,
              'BUILD_WOULD_TRAP_AGENT',
              'Agent is inside the enclosure footprint and could not reach a safe exterior position before building.',
              { bounds: { minX, maxX, minZ, maxZ, y: minY }, position: current },
            );
          }
        }
      }
    }
    // Preflight: the COMPLETE remaining work must be coverable before the
    // first block is placed. A shortfall returns the full gap list and leaves
    // the world untouched, so the agent can gather materials and resume from
    // the already-verified blocks without demolishing anything.
    const state = await readBackendState(backend, {});
    const isCreative = String(state?.game?.gameMode || '').toLowerCase() === 'creative';
    const inv = await backend.inventory().catch(() => null);
    const counts = inv?.counts || {};
    let materialReport = null;
    if (args.requireMaterials !== false) {
      const required = materialNeeds(targets);
      const items = Object.entries(required).map(([item, count]) => {
        const have = Number(counts[item]) || 0;
        return { item, need: count, have, missing: Math.max(0, count - have) };
      });
      const missingMaterials = items.filter((entry) => entry.missing > 0);
      materialReport = { required, items, missingMaterials, checked: true, creative: isCreative };
      if (missingMaterials.length && !isCreative) {
        return failResult(
          CODES.ACTION_FAILED,
          'MATERIALS_MISSING',
          `Cannot start building: missing ${missingMaterials.map((entry) => `${entry.missing} ${entry.item}`).join(', ')}. Gather or craft the missing materials and run execute again; no blocks were placed.`,
          {
            missingMaterials,
            materials: items,
            hint: 'Gather/craft the missing items first. Already-built blocks stay in place and are not counted again on the next execute.',
          },
          { materials: materialReport },
        );
      }
    }
    if (args.requireTools !== false && !isCreative) {
      const clearTargets = [];
      for (const entry of targetEntries) {
        if (!entry.actual || isAirBlockName(entry.actual.name)) continue;
        const expectedName = entry.expected.name;
        const willDig = isAirBlockName(expectedName) || entry.fromMismatched === true;
        if (!willDig) continue;
        const tool = requiredToolFor(entry.actual.name);
        if (tool) {
          clearTargets.push({
            pos: { x: entry.expected.x, y: entry.expected.y, z: entry.expected.z },
            block: entry.actual.name,
            tool,
          });
        }
      }
      const requiredTools = [...new Set(clearTargets.map((entry) => entry.tool))];
      const hasTool = (tool) => Object.entries(counts).some(([name, count]) => Number(count) > 0 && name.endsWith(`_${tool}`));
      const missingTools = requiredTools.filter((tool) => !hasTool(tool));
      if (missingTools.length) {
        return failResult(
          CODES.ACTION_FAILED,
          'TOOLS_MISSING',
          `Cannot start building: missing required tool(s): ${missingTools.join(', ')}. Craft the tool(s) and run execute again; no blocks were placed.`,
          {
            requiredTools,
            missingTools,
            blocks: clearTargets.slice(0, 32),
            hint: `Craft ${missingTools.map((tool) => `any ${tool}`).join(', ')} before replacing/clearing those blocks.`,
          },
        );
      }
    }
    const placed = [];
    const failed = [];
    let alreadyPresent = 0;
    const maxBlocks = clampInt(args.maxBlocks, 1, 4096, 256);
    // Blueprint-space progress: denominator is always the full blueprint, never
    // the shrinking per-call target list. Recovered/pre-existing cells are
    // tracked once by coordinate so retries cannot double-count.
    const verifiedKeys = new Set(analysis.matched.map((entry) => posKey(entry.expected)));
    const progressSnapshot = () => ({
      total: plan.total,
      verified: verifiedKeys.size,
      remaining: Math.max(0, plan.total - verifiedKeys.size),
      percent: plan.total ? Math.round((verifiedKeys.size / plan.total) * 100) : 100,
    });
    const emitProgress = (extra = {}) => {
      this.agent.events?.emitEvent?.('build_progress', {
        placed: placed.length,
        total: targets.length,
        ...progressSnapshot(),
        ...extra,
      });
    };
    const recordVerified = (entries, extra = {}) => {
      for (const block of entries) verifiedKeys.add(posKey(block));
      emitProgress(extra);
    };
    const placementArguments = (target, properties, skipApproach = false, replaceExisting = false) => ({
      action: 'place_block',
      x: target.x, y: target.y, z: target.z,
      item: target.name,
      facing: properties.facing,
      pitch: properties.half === 'top' ? -60 : properties.half === 'bottom' ? 60 : undefined,
      ...(skipApproach ? { skipApproach: true } : {}),
      ...(replaceExisting ? { replaceExisting: true } : {}),
    });
    const readOne = async (pos) => {
      const readback = await backend.blocksAt({ positions: [pos] });
      return (Array.isArray(readback) ? readback : readback?.blocks)?.[0] || null;
    };
    const verifyPlacement = async (target) => {
      const after = await readOne(target);
      return { after, matches: sameBlock(after, target) };
    };
    const verifyPair = async (target, partner) => {
      const [first, second] = await Promise.all([verifyPlacement(target), verifyPlacement(partner)]);
      return { matches: first.matches && second.matches, actual: first.after, partnerActual: second.after };
    };
    const clearBlock = async (pos) => {
      try {
        if (typeof this.skills?._approachBlock === 'function') {
          await this.skills._approachBlock(backend, pos, { reach: 4.0, allowBreak: false }).catch(() => {});
        }
        await backend.interact({ action: 'dig_block', x: pos.x, y: pos.y, z: pos.z, timeoutMs: 15000 });
        const after = await readOne(pos);
        return { ok: isAirBlockName(after?.name || 'air'), after };
      } catch (error) {
        return { ok: false, after: null, error: error.message };
      }
    };
    const sampleStandMap = async (target) => {
      if (typeof backend.blocksAt !== 'function') return null;
      const positions = [];
      for (let dy = -3; dy <= 3; dy++) {
        for (let dz = -3; dz <= 3; dz++) {
          for (let dx = -3; dx <= 3; dx++) {
            positions.push({ x: target.x + dx, y: target.y + dy, z: target.z + dz });
          }
        }
      }
      const map = new Map();
      for (let i = 0; i < positions.length; i += 1024) {
        const res = await backend.blocksAt({ positions: positions.slice(i, i + 1024) }).catch(() => null);
        const list = Array.isArray(res) ? res : (res?.blocks || []);
        for (const block of list) {
          const k = blockPosKey(block);
          if (k) map.set(k, block);
        }
      }
      return map.size ? map : null;
    };
    const retryFromSideViewpoints = async (entry, replaceExisting = false) => {
      const target = entry.expected;
      const properties = target.properties || {};
      const partner = entry.partner || null;
      if (typeof backend.goto !== 'function') return false;
      const footprint = doesBlockCollideOnPlacement(target.name)
        ? placementFootprint(target, target.name, properties.facing)
        : [];
      const stNow = await readBackendState(backend);
      const blocksMap = await sampleStandMap(target);
      let candidates = rankStandCandidates(target, {
        footprint,
        currentPos: stNow?.position || null,
        maxReach: 4.0,
        blocksMap,
      });
      if (!candidates.length && blocksMap) {
        candidates = rankStandCandidates(target, {
          footprint,
          currentPos: stNow?.position || null,
          maxReach: 4.0,
          blocksMap: null,
        });
      }
      for (const cand of candidates.slice(0, 8)) {
        const view = await backend.goto({
          x: cand.x,
          y: cand.y,
          z: cand.z,
          goal: 'block',
          range: 0,
          avoidPositions: footprint,
          maxReach: 4.0,
          noFallback: true,
          timeoutMs: 8000,
          waitMs: 8000,
          allowBreak: false,
          allowPlace: false,
          allowParkour: false,
          allowSprint: false,
          scaffoldMin: 0,
          scaffoldBudgetMs: 0,
        }).catch(() => null);
        if (!view || view.ok === false || view.running) continue;
        const stAfter = await readBackendState(backend);
        if (stAfter?.position && footprint.length && playerOverlapsFootprint(stAfter.position, footprint)) {
          continue;
        }
        try {
          await this.skills.world(placementArguments(target, properties, true, replaceExisting));
          const checked = partner ? await verifyPair(target, partner) : await verifyPlacement(target);
          if (checked.matches) {
            placed.push({ target, actual: checked.after, retriedFrom: { x: cand.x, y: cand.y, z: cand.z }, ...(partner ? { partner } : {}) });
            recordVerified(partner ? [target, partner] : [target], { target, actual: checked.after, recovered: true });
            return true;
          }
        } catch {
          /* try the next side viewpoint */
        }
      }
      return false;
    };
    const recordFailure = (failure, event) => {
      failed.push(failure);
      this.agent.events?.emitEvent?.('build_block_failed', event);
      return args.stopOnError !== false;
    };
    for (const entry of targetEntries.slice(0, maxBlocks)) {
      const target = entry.expected;
      const properties = target.properties || {};
      const partner = entry.partner || null;
      const shouldReplaceExisting = entry.fromMismatched === true;
      if (partner) {
        // Door pair: verify both halves; otherwise remove both halves and place
        // one door item at the lower cell, then verify both cells.
        const current = await verifyPair(target, partner);
        if (current.matches) {
          recordVerified([target, partner], { target, actual: current.actual, recovered: true });
          continue;
        }
        let cleared = true;
        for (const pos of [target, partner]) {
          const existing = await readOne(pos);
          if (isAirBlockName(existing?.name || 'air')) continue;
          const res = await clearBlock(pos);
          if (!res.ok) {
            cleared = false;
            recordFailure(
              { target: pos, actual: res.after, reason: 'DOOR_CLEAR_NOT_VERIFIED', ...(res.error ? { error: res.error } : {}) },
              { target: pos, actual: res.after, reason: 'DOOR_CLEAR_NOT_VERIFIED' },
            );
            break;
          }
        }
        if (!cleared) {
          if (args.stopOnError !== false) break;
          continue;
        }
        try {
          const placement = await this.skills.world(placementArguments(target, properties, false, true));
          const checked = await verifyPair(target, partner);
          if (checked.matches) {
            placed.push({ target, partner, actual: checked.actual });
            recordVerified([target, partner], { target, actual: checked.actual });
            continue;
          }
          if (await retryFromSideViewpoints(entry, true)) continue;
          const failure = { target, actual: checked.actual, partnerActual: checked.partnerActual, reason: 'PLACEMENT_NOT_VERIFIED', placement };
          if (recordFailure(failure, { target, actual: checked.actual, reason: 'PLACEMENT_NOT_VERIFIED' })) break;
        } catch (error) {
          if (await retryFromSideViewpoints(entry, true)) continue;
          const failure = { target, reason: 'PLACEMENT_ERROR', error: error.message };
          if (recordFailure(failure, { target, reason: 'PLACEMENT_ERROR', error: error.message })) break;
        }
        continue;
      }
      if (isAirBlockName(target.name)) {
        const res = await clearBlock(target);
        if (res.ok) {
          placed.push({ target, actual: res.after });
          recordVerified([target], { target, actual: res.after });
        } else {
          const failure = { target, actual: res.after ?? null, reason: 'CLEAR_NOT_VERIFIED', ...(res.error ? { error: res.error } : {}) };
          if (recordFailure(failure, { target, actual: failure.actual, reason: 'CLEAR_NOT_VERIFIED', ...(res.error ? { error: res.error } : {}) })) break;
        }
        continue;
      }
      // Another blueprint cell (e.g. the second half of a bed or the upper half
      // of a door) may already have been satisfied by an earlier placement.
      // Re-read before acting and never count it again as newly placed.
      const pre = await verifyPlacement(target);
      if (pre.matches) {
        alreadyPresent++;
        recordVerified([target], { target, actual: pre.after, recovered: true });
        continue;
      }
      try {
        const placement = await this.skills.world(placementArguments(target, properties, false, shouldReplaceExisting));
        const checked = await verifyPlacement(target);
        if (checked.matches) {
          placed.push({ target, actual: checked.after });
          recordVerified([target], { target, actual: checked.after });
          continue;
        }
        if (await retryFromSideViewpoints(entry, shouldReplaceExisting)) continue;
        const failure = { target, actual: checked.after, reason: 'PLACEMENT_NOT_VERIFIED', placement };
        if (recordFailure(failure, { target, actual: checked.after, reason: 'PLACEMENT_NOT_VERIFIED' })) break;
      } catch (error) {
        if (await retryFromSideViewpoints(entry, shouldReplaceExisting)) continue;
        const failure = { target, reason: 'PLACEMENT_ERROR', error: error.message };
        if (recordFailure(failure, { target, reason: 'PLACEMENT_ERROR', error: error.message })) break;
      }
    }
    const final = await this.plan(args);
    let rememberedStructure = null;
    // Only a fully verified structure may be registered as a protected building
    // (and thus count as an established shelter). Partial shells stay unregistered.
    if (final.complete && placed.length > 0 && args.rememberStructure !== false) {
      rememberedStructure = await this._rememberBuiltStructure(final.blocks, {
        name: args.name || final.name,
        kind: final.kind,
        protectionMargin: args.protectionMargin,
        origin: args.origin,
      }).catch(() => null);
    }
    const remaining = final.missing + final.mismatched;
    const complete = final.complete === true;
    return {
      ok: failed.length === 0 && complete,
      action: 'execute',
      status: complete ? 'complete' : 'incomplete',
      completed: complete,
      partial: !complete && final.matched > 0,
      attempted: Math.min(targetEntries.length, maxBlocks),
      placed: placed.length,
      alreadyPresent,
      failed,
      remaining,
      moreWork: remaining > 0,
      batched: targetEntries.length > maxBlocks,
      batchLimit: maxBlocks,
      verified: complete,
      progress: {
        total: final.total,
        verified: final.matched,
        remaining,
        percent: final.total ? Math.round((final.matched / final.total) * 100) : 100,
        thisCall: { targets: targetEntries.length, attempted: Math.min(targetEntries.length, maxBlocks), placed: placed.length, alreadyPresent },
      },
      ...(materialReport ? { materials: materialReport } : {}),
      gaps: final.gaps,
      ...(final.enclosure ? { enclosure: final.enclosure } : {}),
      ...(rememberedStructure ? { rememberedStructure: rememberedStructure.entry } : {}),
      plan: final,
    };
  }

  async handle(args = {}) {
    const action = String(args.action || 'plan').toLowerCase();
    try {
    if (action === 'help') {
      return {
        ok: true,
        action: 'help',
        summary: 'Plan, validate, prepare, build, verify or repair parametric presets and custom blueprints. Start with action="presets" to inspect available presets and action="plan" for a read-only site check.',
        actions: [
          { action: 'help', description: 'Show this build command reference.' },
          { action: 'presets', aliases: ['list_presets'], description: 'List parametric presets with aliases, defaults and protection margins.' },
          { action: 'plan', aliases: ['verify', 'inspect'], description: 'Read-only blueprint generation and structural validation against the current world. Supply preset (plus optional origin and overrides) or blueprint/blocks.' },
          { action: 'prepare_site', aliases: ['level', 'flatten'], description: 'Clear and level the building footprint before construction.' },
          { action: 'execute', aliases: ['build', 'repair'], description: 'Prepare and place the blueprint block by block with read-back verification; repair also replaces mismatched blocks. Use strictValidation=true to refuse structurally invalid blueprints first.' },
        ],
        guidance: [
          'For a preset, pass action plus preset and origin, plus top-level overrides such as width, depth, height, interiorHeight, facing, wall, floor, roof, door, bed, torch. Omit origin to build near the bot.',
          'Structural roles (wall/floor/roof/deck) require durable full-cube blocks; dirt, sand, gravel, leaves, snow, ice and other loose/fragile blocks are rejected unless allowUnsuitableMaterials=true is explicitly passed. A shelter door cannot be disabled; bed/torch can be disabled with false/null/air or includeBed/includeTorches:false.',
          'For a custom structure, pass blueprint or blocks using block names plus absolute coordinates, or coordinates relative to origin.',
          'execute defaults to rememberStructure=true so ONLY a fully verified structure is registered as protected in WorldMemory; incomplete builds return status="incomplete" with gaps by role and are never remembered as a finished shelter. Missing materials/tools are rejected before placing any block. Use strictValidation=true before real builds.',
        ],
        presets: listBuildPresets().map(({ id, aliases, summary }) => ({ id, aliases, summary })),
        examples: [
          { action: 'presets' },
          { action: 'plan', preset: 'starter_shelter', width: 5, depth: 5, wall: 'spruce_planks', floor: 'cobblestone', facing: 'west', strictValidation: true },
          { action: 'execute', preset: 'animal_pen', origin: { x: 10, y: 64, z: -4 }, strictValidation: true },
        ],
      };
    }
    if (action === 'presets' || action === 'list_presets') return { ok: true, action: 'presets', presets: listBuildPresets() };
    if (action === 'prepare_site' || action === 'level' || action === 'flatten') return await this.prepareSite(args);
    if (action === 'plan' || action === 'verify' || action === 'inspect') return await this.plan(args);
    if (action === 'execute' || action === 'build' || action === 'repair') return await this.execute({ ...args, replaceMismatched: action === 'repair' || args.replaceMismatched === true });
    throw new AgentError(CODES.INVALID_ARGS, `Unknown build action "${args.action}". Supported: help, presets, plan, verify, prepare_site, execute, repair`);
    } catch (error) {
      const reason = error?.details?.reason;
      if (error instanceof AgentError && reason) {
        return {
          ok: false,
          action,
          status: 'incomplete',
          completed: false,
          verified: false,
          executed: 0,
          error: { code: error.code, reason, message: error.message, details: error.details },
        };
      }
      throw error;
    }
  }
}
