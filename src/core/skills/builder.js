/**
 * Deterministic blueprint builder with read-back verification.
 *
 * A blueprint is an array of absolute blocks:
 *   { x, y, z, name, properties?: { facing, half, ... } }
 * `origin` may be supplied to offset relative blueprint coordinates.
 */
import { AgentError, CODES } from '../errors.js';
import { isAirBlockName, isHazardBlockName, isSafeBuildingBlockItem, isWorkstationBlockName } from '../block-taxonomy.js';
import { clampInt, readBackendState } from '../util.js';
import { normalizeItemName } from '../smelting-data.js';
import { generateBuildPreset, listBuildPresets, validateBlueprint } from './build-presets.js';

const AIR = new Set(['air', 'cave_air', 'void_air', '']);

function isAir(block) {
  return !block || block.isAir === true || AIR.has(normalizeItemName(block.name || ''));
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
    return { ...p, name, properties, index };
  });
  if (!blocks.length) throw new AgentError(CODES.INVALID_ARGS, 'build requires blueprint.blocks[] with x,y,z,name');
  const unique = new Map();
  for (const block of blocks) unique.set(posKey(block), block);
  return [...unique.values()];
}

function materialNeeds(blocks) {
  const out = {};
  for (const block of blocks) {
    if (AIR.has(block.name)) continue;
    const item = block.name;
    out[item] = (out[item] || 0) + 1;
  }
  // Doors and beds place two blocks from one item.
  for (const suffix of ['_door', '_bed']) {
    for (const [name, count] of Object.entries(out)) if (name.endsWith(suffix)) out[name] = Math.ceil(count / 2);
  }
  return out;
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
      if (sameBlock(got, expected)) matched.push({ expected, actual: got });
      else if (isAir(got)) missing.push({ expected, actual: got || null });
      else mismatched.push({ expected, actual: got });
    }
    const palette = {};
    for (const block of blocks) palette[block.name] = (palette[block.name] || 0) + 1;
    const validation = validateBlueprint(blocks, { kind: meta.kind });
    return { blocks, meta, matched, missing, mismatched, palette, validation };
  }

  async plan(args = {}) {
    return this._formatPlan(await this._analyze(args));
  }

  _formatPlan(analysis) {
    const { blocks, meta, matched, missing, mismatched, palette, validation } = analysis;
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
      complete: matched.length === blocks.length,
      palette,
      materialsNeeded: materialNeeds(missing.map((m) => m.expected)),
      validation,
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
      return !b || b.solid !== true || b.boundingBox !== 'block' || isHazardBlockName(b, { includeWater: true });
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

    // Clear obstructing blocks where the blueprint expects air
    const airTargets = blocks.filter((b) => isAirBlockName(b.name));
    let cleared = 0;
    if (airTargets.length) {
      const current = await this._read(airTargets);
      for (const target of airTargets.slice(0, clampInt(args.maxBlocks, 1, 256, 64))) {
        const got = current.get(posKey(target));
        if (!isAir(got)) {
          try {
            await backend.interact({ action: 'dig_block', x: target.x, y: target.y, z: target.z, timeoutMs: 15000 });
            cleared++;
          } catch {
            /* skip non-clearable */
          }
        }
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
    if (args.strictValidation === true && plan.validation?.errorCount > 0) {
      return {
        ...plan,
        ok: false,
        action: 'execute',
        executed: 0,
        verified: false,
        error: {
          code: CODES.INVALID_ARGS,
          reason: 'BLUEPRINT_VALIDATION_FAILED',
          message: `Blueprint has ${plan.validation.errorCount} structural error(s); fix them before building`,
          details: { validation: plan.validation },
        },
      };
    }
    const backend = this._backend();
    const replaceMismatched = args.replaceMismatched === true;
    const targets = [...analysis.missing, ...(replaceMismatched ? analysis.mismatched : [])]
      .map((entry) => entry.expected)
      .sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
    if (!targets.length) return { ...plan, action: 'execute', executed: 0, verified: plan.complete, skipped: plan.matched };
    // General perimeter support & self-trap guard: applies to any enclosed
    // single-layer perimeter (fences, walls, planks, etc.) rather than only fences.
    const solidPlanBlocks = plan.blocks.filter((block) => !isAirBlockName(block.name));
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
      if (isPerimeterLike || (isFenceLike && baseLayer.length >= 4)) {
        const supportPositions = baseLayer.map((block) => ({ x: block.x, y: block.y - 1, z: block.z }));
        const supportRead = await backend.blocksAt({ positions: supportPositions });
        const supportBlocks = Array.isArray(supportRead) ? supportRead : (supportRead?.blocks || []);
        const unsupported = supportPositions.filter((position) => {
          const block = supportBlocks.find((candidate) => candidate.x === position.x && candidate.y === position.y && candidate.z === position.z);
          return !block || block.solid !== true || block.boundingBox !== 'block' || isHazardBlockName(block, { includeWater: true });
        });
        if (unsupported.length) {
          return {
            action: 'execute',
            ...plan,
            ok: false,
            executed: 0,
            verified: false,
            error: {
              code: CODES.ACTION_FAILED,
              reason: 'BUILD_SUPPORT_MISSING',
              message: 'Blueprint perimeter has unsupported base blocks. Level or fill the ground before building.',
              details: { unsupported },
            },
          };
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
            return {
              action: 'execute',
              ...plan,
              ok: false,
              executed: 0,
              verified: false,
              error: {
                code: CODES.ACTION_FAILED,
                reason: 'BUILD_WOULD_TRAP_AGENT',
                message: 'Agent is inside the enclosure footprint and could not reach a safe exterior position before building.',
                details: { bounds: { minX, maxX, minZ, maxZ, y: minY }, position: current },
              },
            };
          }
        }
      }
    }
    if (args.requireMaterials !== false) {
      const inv = await backend.inventory().catch(() => null);
      const counts = inv?.counts || {};
      const need = materialNeeds(targets);
      const missingMaterials = Object.entries(need).map(([item, count]) => ({ item, need: count, have: counts[item] || 0, missing: Math.max(0, count - (counts[item] || 0)) })).filter((x) => x.missing > 0);
      if (missingMaterials.length && String((await readBackendState(backend, {}))?.game?.gameMode || '').toLowerCase() !== 'creative') {
        return { ...plan, ok: false, action: 'execute', executed: 0, verified: false, error: { code: 'ACTION_FAILED', reason: 'MATERIALS_MISSING', message: 'Blueprint materials are missing', details: { missingMaterials } } };
      }
    }
    const placed = [];
    const failed = [];
    const maxBlocks = clampInt(args.maxBlocks, 1, 4096, 256);
    const placementOffsets = [
      [0, 0, 1], [0, 0, -1], [1, 0, 0], [-1, 0, 0],
      [0, -1, 1], [0, -1, -1], [1, -1, 0], [-1, -1, 0],
    ];
    const placementArguments = (target, properties, skipApproach = false) => ({
      action: 'place_block',
      x: target.x, y: target.y, z: target.z,
      item: target.name,
      facing: properties.facing,
      pitch: properties.half === 'top' ? -60 : properties.half === 'bottom' ? 60 : undefined,
      ...(skipApproach ? { skipApproach: true } : {}),
    });
    const verifyPlacement = async (target) => {
      const readback = await backend.blocksAt({ positions: [target] });
      const after = (Array.isArray(readback) ? readback : readback?.blocks)?.[0] || null;
      return { after, matches: sameBlock(after, target) };
    };
    const retryFromSideViewpoints = async (target, properties) => {
      for (const [dx, dy, dz] of placementOffsets) {
        const view = await backend.goto({
          x: target.x + dx,
          y: target.y + dy,
          z: target.z + dz,
          range: 1,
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
        try {
          await this.skills.world(placementArguments(target, properties, true));
          const checked = await verifyPlacement(target);
          if (checked.matches) {
            placed.push({ target, actual: checked.after, retriedFrom: { x: target.x + dx, y: target.y + dy, z: target.z + dz } });
            this.agent.events?.emitEvent?.('build_progress', { placed: placed.length, total: targets.length, target, actual: checked.after, recovered: true });
            return true;
          }
        } catch {
          /* try the next side viewpoint */
        }
      }
      return false;
    };
    for (const target of targets.slice(0, maxBlocks)) {
      const properties = target.properties || {};
      if (isAirBlockName(target.name)) {
        try {
          await backend.interact({ action: 'dig_block', x: target.x, y: target.y, z: target.z, timeoutMs: 15000 });
          const checked = await verifyPlacement(target);
          if (checked.matches) {
            placed.push({ target, actual: checked.after });
            this.agent.events?.emitEvent?.('build_progress', { placed: placed.length, total: targets.length, target, actual: checked.after });
          } else {
            failed.push({ target, actual: checked.after, reason: 'CLEAR_NOT_VERIFIED' });
            this.agent.events?.emitEvent?.('build_block_failed', { target, actual: checked.after, reason: 'CLEAR_NOT_VERIFIED' });
            if (args.stopOnError !== false) break;
          }
        } catch (error) {
          failed.push({ target, reason: 'CLEAR_ERROR', error: error.message });
          this.agent.events?.emitEvent?.('build_block_failed', { target, reason: 'CLEAR_ERROR', error: error.message });
          if (args.stopOnError !== false) break;
        }
        continue;
      }
      try {
        const placement = await this.skills.world(placementArguments(target, properties));
        const checked = await verifyPlacement(target);
        if (checked.matches) {
          placed.push({ target, actual: checked.after });
          this.agent.events?.emitEvent?.('build_progress', { placed: placed.length, total: targets.length, target, actual: checked.after });
          continue;
        }
        if (await retryFromSideViewpoints(target, properties)) continue;
        failed.push({ target, actual: checked.after, reason: 'PLACEMENT_NOT_VERIFIED', placement });
        this.agent.events?.emitEvent?.('build_block_failed', { target, actual: checked.after, reason: 'PLACEMENT_NOT_VERIFIED' });
        if (args.stopOnError !== false) break;
      } catch (error) {
        if (await retryFromSideViewpoints(target, properties)) continue;
        failed.push({ target, reason: 'PLACEMENT_ERROR', error: error.message });
        this.agent.events?.emitEvent?.('build_block_failed', { target, reason: 'PLACEMENT_ERROR', error: error.message });
        if (args.stopOnError !== false) break;
      }
    }
    const final = await this.plan(args);
    let rememberedStructure = null;
    if (placed.length > 0 && args.rememberStructure !== false) {
      rememberedStructure = await this._rememberBuiltStructure(final.blocks, {
        name: args.name || final.name,
        kind: final.kind,
        protectionMargin: args.protectionMargin,
        origin: args.origin,
      }).catch(() => null);
    }
    const remaining = final.missing + final.mismatched;
    return {
      ok: failed.length === 0 && final.complete,
      action: 'execute',
      attempted: Math.min(targets.length, maxBlocks),
      placed: placed.length,
      failed,
      remaining,
      moreWork: remaining > 0,
      batched: targets.length > maxBlocks,
      batchLimit: maxBlocks,
      verified: final.complete,
      ...(rememberedStructure ? { rememberedStructure: rememberedStructure.entry } : {}),
      plan: final,
    };
  }

  async handle(args = {}) {
    const action = String(args.action || 'plan').toLowerCase();
    if (action === 'presets' || action === 'list_presets') return { ok: true, action: 'presets', presets: listBuildPresets() };
    if (action === 'prepare_site' || action === 'level' || action === 'flatten') return this.prepareSite(args);
    if (action === 'plan' || action === 'verify' || action === 'inspect') return this.plan(args);
    if (action === 'execute' || action === 'build' || action === 'repair') return this.execute({ ...args, replaceMismatched: action === 'repair' || args.replaceMismatched === true });
    throw new AgentError(CODES.INVALID_ARGS, `Unknown build action "${args.action}". Supported: presets, plan, verify, prepare_site, execute, repair`);
  }
}
