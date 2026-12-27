/**
 * Building module use cases: plan/verify, prepare_site, execute/build/repair,
 * help/presets and workstation placement.
 *
 * The service is fully dependency-injected through `BuildingDeps`. Execution
 * semantics follow the legacy structure builder: preflight the COMPLETE
 * remaining work before touching the world, place low-to-high with read-back
 * verification, resume from verified cells without double counting, retry
 * from side viewpoints, and register a protection zone only after the final
 * read-back reports the whole blueprint complete.
 */
import type { ActionContext } from '../../ports/session.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import {
  isAirBlockName,
  isLiquidBlockName,
  isSoftObstructionBlock,
  isSolidSupportBlock,
  isWorkstationBlockName,
} from '../knowledge/index.ts';
import {
  analyzeBlueprint,
  blueprintMeta,
  buildExecutionTargets,
  findUnsupportedBasePositions,
  formatPlan,
  isInsideEnclosureFootprint,
  normalizeBlueprint,
  planBaseSupport,
  posKey,
  preflightMaterials,
  preflightTools,
  sameBlock,
  selectFillMaterial,
} from './blueprint.ts';
import type {
  BlueprintAnalysis,
  BlueprintMeta,
  BlueprintPlan,
  MaterialPreflight,
  NormalizedBlueprintBlock,
} from './blueprint.ts';
import { asRecord, clampInt, firstTruthy, firstTruthyString, readField, scalarText } from './guards.ts';
import { normalizeBlockPos } from './placement-geometry.ts';
import { PlacementRunner } from './placement.ts';
import type { BuildGotoRequest, BuildStationRef, BuildBounds, BuildingDeps } from './ports.ts';
import {
  errorMessageOf,
  extractRememberedEntry,
  gotoEscaped,
  normalizeBuildError,
  readBlocksAt,
  readGameMode,
  readInventoryCounts,
  readState,
  readStatePosition,
  scopeOf,
} from './runtime.ts';
import type { BlueprintBlock, Vec3 } from './types.ts';
import { buildHelp, generateBuildPreset, listBuildPresets } from './presets.ts';
import type { BuildHelpData, ListedBuildPreset } from './presets.ts';
import { placeWorkstationNearby } from './workstation.ts';
import type { WorkstationPlacementOptions, WorkstationPlacementResult } from './workstation.ts';

export interface BuildFailureError {
  readonly code: string;
  readonly reason: string;
  readonly message: string;
  readonly details: unknown;
}

export interface BuildProgressView {
  readonly total: number;
  readonly verified: number;
  readonly remaining: number;
  readonly percent: number;
}

export interface BuildThisCallProgress {
  readonly targets: number;
  readonly attempted: number;
  readonly placed: number;
  readonly alreadyPresent: number;
}

export interface BuildCallProgress extends BuildProgressView {
  readonly thisCall?: BuildThisCallProgress | undefined;
}

export interface BuildExecuteResult extends Record<string, unknown> {
  readonly ok: boolean;
  readonly action: 'execute';
  readonly status: 'complete' | 'incomplete';
  readonly completed: boolean;
  readonly verified: boolean;
  readonly partial: boolean;
  readonly complete: boolean;
  readonly total: number;
  readonly matched: number;
  readonly missing: number;
  readonly mismatched: number;
  readonly executed?: number | undefined;
  readonly attempted?: number | undefined;
  readonly placed: number;
  readonly alreadyPresent?: number | undefined;
  readonly failed: readonly Record<string, unknown>[];
  readonly remaining: number;
  readonly moreWork?: boolean | undefined;
  readonly batched?: boolean | undefined;
  readonly batchLimit?: number | undefined;
  readonly progress: BuildCallProgress;
  readonly skipped?: number | undefined;
  readonly materials?: MaterialPreflight | undefined;
  readonly rememberedStructure?: unknown;
  readonly plan?: BlueprintPlan | undefined;
  readonly error?: BuildFailureError | undefined;
}

export interface BuildFailureResult extends Record<string, unknown> {
  readonly ok: false;
  readonly action: string;
  readonly status: 'incomplete';
  readonly completed: false;
  readonly verified: false;
  readonly executed: 0;
  readonly error: BuildFailureError;
}

export interface BuildFillError {
  readonly pos: Vec3;
  readonly error: string;
}

export interface BuildPrepareResult extends Record<string, unknown> {
  readonly ok: boolean;
  readonly action: 'prepare_site';
  readonly preset?: string | undefined;
  readonly holesDetected: number;
  readonly filled: number;
  readonly cleared: number;
  readonly fillErrors: readonly BuildFillError[];
}

export interface BuildPresetsResult extends Record<string, unknown> {
  readonly ok: true;
  readonly action: 'presets';
  readonly presets: ListedBuildPreset[];
}

export type BuildHandleResult =
  | BlueprintPlan
  | BuildExecuteResult
  | BuildPrepareResult
  | BuildHelpData
  | BuildPresetsResult
  | BuildFailureResult;

export interface BuildingService {
  plan(args: unknown, ctx: ActionContext): Promise<BlueprintPlan>;
  execute(args: unknown, ctx: ActionContext): Promise<BuildExecuteResult>;
  prepareSite(args: unknown, ctx: ActionContext): Promise<BuildPrepareResult>;
  placeWorkstation(
    name: string,
    options: WorkstationPlacementOptions | undefined,
    ctx: ActionContext,
  ): Promise<WorkstationPlacementResult>;
  handle(args: unknown, ctx: ActionContext): Promise<BuildHandleResult>;
}

interface ResolvedBlueprint {
  readonly blocks: NormalizedBlueprintBlock[];
  readonly meta: BlueprintMeta;
}

interface ExecuteFailureExtra {
  readonly skipped?: number | undefined;
  readonly remaining?: number | undefined;
  readonly materials?: MaterialPreflight | undefined;
}

interface RememberedStructureMeta {
  readonly name?: string | undefined;
  readonly kind?: string | undefined;
  readonly margin?: number | undefined;
  readonly origin?: Vec3 | null | undefined;
}

class DefaultBuildingService implements BuildingService {
  private readonly deps: BuildingDeps;

  constructor(deps: BuildingDeps) {
    this.deps = deps;
  }

  private assertActive(ctx: ActionContext): void {
    if (ctx.signal?.aborted) {
      throw new AgentError(CODES.CANCELLED, 'Building operation was cancelled');
    }
    if (ctx.deadlineMs !== undefined && this.deps.clock.nowMs() > ctx.deadlineMs) {
      throw new AgentError(CODES.TIMEOUT, 'Building operation exceeded its deadline');
    }
  }

  private logDebug(message: string, extra?: unknown): void {
    this.deps.logger?.debug(`building: ${message}`, extra);
  }

  private async gotoQuietly(request: BuildGotoRequest, ctx: ActionContext): Promise<unknown> {
    const approach = this.deps.approach;
    if (!approach) return null;
    try {
      return await approach.goto(request, ctx);
    } catch (error) {
      this.logDebug('safe exit move failed', error);
      return null;
    }
  }

  private async resolveBlueprint(
    args: Readonly<Record<string, unknown>>,
    ctx: ActionContext,
  ): Promise<ResolvedBlueprint> {
    const preset = args['preset'];
    const hasBlueprint = Boolean(args['blueprint']) || Boolean(args['blocks']);
    if (preset && !hasBlueprint) {
      let origin: Vec3 | null = null;
      const rawOrigin = args['origin'];
      if (rawOrigin !== undefined && rawOrigin !== null) {
        origin = normalizeBlockPos(rawOrigin);
      }
      if (!origin) {
        const x = Number(args['x']);
        const y = Number(args['y']);
        const z = Number(args['z']);
        if ([x, y, z].every(Number.isFinite)) {
          origin = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
        }
      }
      if (!origin) {
        const state = await readState(this.deps.backend, ctx);
        const position = readStatePosition(state);
        if (!position) {
          throw new AgentError(CODES.INVALID_ARGS, 'Build preset requires origin {x,y,z} or an in-world position');
        }
        origin = {
          x: Math.floor(position.x) + 2,
          y: Math.floor(position.y),
          z: Math.floor(position.z) + 2,
        };
      }
      const options = { ...args, ...asRecord(args['options']), origin };
      const generated = generateBuildPreset(preset, options);
      return { blocks: normalizeBlueprint({ blocks: generated.blocks }), meta: blueprintMeta(generated) };
    }
    const normalized = normalizeBlueprint(args);
    const nested = asRecord(args['blueprint']);
    const rawName = firstTruthy(args['name'], nested['name']);
    const rawKind = firstTruthy(args['kind'], nested['kind'], 'structure');
    const rawMargin = args['protectionMargin'] ?? nested['protectionMargin'] ?? 6;
    const margin = Number(rawMargin);
    const origin = normalizeBlockPos(args['origin']);
    const meta: BlueprintMeta = {
      ...(rawName ? { name: scalarText(rawName) } : {}),
      kind: scalarText(rawKind) || 'structure',
      protectionMargin: Number.isFinite(margin) ? margin : 6,
      ...(origin ? { origin } : {}),
    };
    return { blocks: normalized, meta };
  }

  private async analyzeResolved(
    resolved: ResolvedBlueprint,
    args: Readonly<Record<string, unknown>>,
    ctx: ActionContext,
  ): Promise<BlueprintAnalysis> {
    const actual = await readBlocksAt(this.deps.backend, resolved.blocks, ctx);
    const options = asRecord(args['options']);
    return analyzeBlueprint(resolved.blocks, actual, {
      meta: resolved.meta,
      allowUnsuitableMaterials: args['allowUnsuitableMaterials'] === true
        || options['allowUnsuitableMaterials'] === true,
    });
  }

  private async analyze(
    args: Readonly<Record<string, unknown>>,
    ctx: ActionContext,
  ): Promise<BlueprintAnalysis> {
    const resolved = await this.resolveBlueprint(args, ctx);
    return await this.analyzeResolved(resolved, args, ctx);
  }

  async plan(args: unknown, ctx: ActionContext): Promise<BlueprintPlan> {
    this.assertActive(ctx);
    const record = asRecord(args);
    const analysis = await this.analyze(record, ctx);
    return formatPlan(analysis);
  }

  async prepareSite(argsRaw: unknown, ctx: ActionContext): Promise<BuildPrepareResult> {
    this.assertActive(ctx);
    const args = asRecord(argsRaw);
    const resolved = await this.resolveBlueprint(args, ctx);
    const blocks = resolved.blocks;
    const solid = blocks.filter((block) => !isAirBlockName(block.name));
    if (solid.length === 0) {
      return {
        ok: true,
        action: 'prepare_site',
        holesDetected: 0,
        filled: 0,
        cleared: 0,
        fillErrors: [],
      };
    }
    const minY = Math.min(...solid.map((block) => block.y));
    const baseLayer = solid.filter((block) => block.y === minY);
    const supportPositions = baseLayer.map((block) => ({ x: block.x, y: block.y - 1, z: block.z }));
    const supportMap = await readBlocksAt(this.deps.backend, supportPositions, ctx);
    const holes = supportPositions.filter((pos) => !isSolidSupportBlock(supportMap.get(posKey(pos))));
    let filled = 0;
    const fillErrors: BuildFillError[] = [];
    if (holes.length > 0) {
      const counts = await readInventoryCounts(this.deps.backend, ctx);
      const fillItem = selectFillMaterial(counts, args['fillMaterial']);
      if (fillItem) {
        const fillRunner = new PlacementRunner(this.deps);
        const fillLimit = clampInt(args['maxBlocks'], 1, 256, 64);
        for (const hole of holes.slice(0, fillLimit)) {
          this.assertActive(ctx);
          try {
            const res = await fillRunner.placeBlock(
              { x: hole.x, y: hole.y, z: hole.z, name: fillItem },
              { replaceExisting: false },
              ctx,
            );
            if (readField(res, 'placed')) filled += 1;
          } catch (error) {
            fillErrors.push({ pos: hole, error: errorMessageOf(error) });
          }
        }
      }
    }
    // Clear obstructing blocks where the blueprint expects air, plus soft
    // natural ground cover sitting on planned solid cells.
    const clearBudget = clampInt(args['maxBlocks'], 1, 256, 64);
    const currentAll = await readBlocksAt(this.deps.backend, blocks, ctx);
    const clearQueue: BlueprintBlock[] = [];
    for (const target of blocks) {
      const got = currentAll.get(posKey(target));
      if (isAirBlockName(got)) continue;
      if (isAirBlockName(target.name)) {
        if (!isLiquidBlockName(got)) clearQueue.push(target);
      } else if (!sameBlock(got, target) && isSoftObstructionBlock(got) && !isLiquidBlockName(got)) {
        clearQueue.push(target);
      }
    }
    let cleared = 0;
    for (const target of clearQueue.slice(0, clearBudget)) {
      this.assertActive(ctx);
      try {
        const approach = this.deps.approach;
        if (approach) {
          try {
            await approach.approachBlock(target, { reach: 4.0, allowBreak: false }, ctx);
          } catch (error) {
            this.logDebug('approach before site clear failed', error);
          }
        }
        await this.deps.backend.interact({
          action: 'dig_block',
          x: target.x,
          y: target.y,
          z: target.z,
          timeoutMs: 15000,
        }, ctx);
        cleared += 1;
      } catch (error) {
        this.logDebug('prepare_site clear failed', error);
      }
    }
    return {
      ok: fillErrors.length === 0,
      action: 'prepare_site',
      ...(resolved.meta.preset ? { preset: resolved.meta.preset } : {}),
      holesDetected: holes.length,
      filled,
      cleared,
      fillErrors,
    };
  }

  async execute(argsRaw: unknown, ctx: ActionContext): Promise<BuildExecuteResult> {
    this.assertActive(ctx);
    const args = asRecord(argsRaw);
    const resolved = await this.resolveBlueprint(args, ctx);
    const analysis = await this.analyzeResolved(resolved, args, ctx);
    const plan = formatPlan(analysis);
    const failResult = (
      code: string,
      reason: string,
      message: string,
      details: unknown,
      extra: ExecuteFailureExtra = {},
    ): BuildExecuteResult => ({
      ...plan,
      ok: false,
      action: 'execute',
      executed: 0,
      placed: 0,
      failed: [],
      verified: false,
      completed: false,
      status: 'incomplete',
      remaining: extra.remaining ?? (plan.missing + plan.mismatched),
      progress: {
        total: plan.total,
        verified: plan.matched,
        remaining: plan.missing + plan.mismatched,
        percent: plan.total > 0 ? Math.round((plan.matched / plan.total) * 100) : 100,
      },
      error: { code, reason, message, details },
      ...(extra.skipped !== undefined ? { skipped: extra.skipped } : {}),
      ...(extra.materials !== undefined ? { materials: extra.materials } : {}),
    });
    if (args['strictValidation'] === true && plan.validation.errorCount > 0) {
      return failResult(
        CODES.INVALID_ARGS,
        'BLUEPRINT_VALIDATION_FAILED',
        `Blueprint has ${plan.validation.errorCount} structural error(s); fix them before building`,
        { validation: plan.validation },
      );
    }
    const unsuitableIssues = plan.validation.issues.filter(
      (issue) => issue.code === 'UNSUITABLE_STRUCTURAL_MATERIAL',
    );
    if (unsuitableIssues.length > 0 && args['allowUnsuitableMaterials'] !== true) {
      return failResult(
        CODES.INVALID_ARGS,
        'UNSUITABLE_STRUCTURAL_MATERIAL',
        'Blueprint uses loose or fragile materials (e.g. dirt, sand, gravel, leaves, snow or ice) as structural blocks. Use durable full-cube materials, or explicitly pass allowUnsuitableMaterials:true.',
        { issues: unsuitableIssues, hint: 'No blocks were placed.' },
      );
    }
    const replaceMismatched = args['replaceMismatched'] === true;
    const targetEntries = buildExecutionTargets(analysis, { replaceMismatched });
    const targets = targetEntries.map((entry) => entry.expected);
    if (targets.length === 0) {
      if (plan.complete) {
        return {
          ...plan,
          ok: true,
          action: 'execute',
          executed: 0,
          placed: 0,
          alreadyPresent: 0,
          attempted: 0,
          failed: [],
          remaining: 0,
          moreWork: false,
          verified: true,
          completed: true,
          status: 'complete',
          skipped: plan.matched,
          progress: {
            total: plan.total,
            verified: plan.matched,
            remaining: 0,
            percent: 100,
            thisCall: { targets: 0, attempted: 0, placed: 0, alreadyPresent: 0 },
          },
        };
      }
      return failResult(
        CODES.ACTION_FAILED,
        'MISMATCHED_BLOCKS_REQUIRE_REPAIR',
        `No missing blocks can be placed, but ${plan.mismatched} blueprint cell(s) hold the wrong block. Run action="repair" (or replaceMismatched:true) to correct them.`,
        {
          mismatched: plan.mismatched,
          gaps: plan.gaps,
          hint: 'The structure is incomplete; nothing was changed.',
        },
        { skipped: plan.matched, remaining: plan.mismatched },
      );
    }
    // General perimeter support & self-trap guard: applies to any enclosed
    // single-layer perimeter, and to every ground-contact floor cell.
    const solidPlanBlocks = plan.blocks.filter((block) => !isAirBlockName(block.name));
    if (solidPlanBlocks.length >= 4 && args['checkSupport'] !== false) {
      const basePlan = planBaseSupport(plan.blocks, { checkSupport: true });
      if (basePlan.applicable && basePlan.bounds) {
        const probePositions: Vec3[] = [...basePlan.supportPositions];
        if (!basePlan.checkWholeBase) {
          for (const block of basePlan.baseLayer) {
            probePositions.push(
              { x: block.x + 1, y: block.y, z: block.z },
              { x: block.x - 1, y: block.y, z: block.z },
              { x: block.x, y: block.y, z: block.z + 1 },
              { x: block.x, y: block.y, z: block.z - 1 },
            );
          }
        }
        const supportMap = await readBlocksAt(this.deps.backend, probePositions, ctx);
        const unsupported = findUnsupportedBasePositions(basePlan, supportMap);
        if (unsupported.length > 0) {
          return failResult(
            CODES.ACTION_FAILED,
            'BUILD_SUPPORT_MISSING',
            'Blueprint base has unsupported blocks. Level or fill the ground before building (prepare_site can fill foundation holes).',
            { unsupported },
          );
        }
        const state = await readState(this.deps.backend, ctx);
        const current = readStatePosition(state);
        const bounds = basePlan.bounds;
        if (isInsideEnclosureFootprint(current, bounds)) {
          const midX = Math.floor((bounds.minX + bounds.maxX) / 2);
          const midZ = Math.floor((bounds.minZ + bounds.maxZ) / 2);
          const exits: Vec3[] = [
            { x: bounds.minX - 1, y: bounds.minY, z: midZ },
            { x: bounds.maxX + 1, y: bounds.minY, z: midZ },
            { x: midX, y: bounds.minY, z: bounds.minZ - 1 },
            { x: midX, y: bounds.minY, z: bounds.maxZ + 1 },
          ];
          let escaped = false;
          for (const exit of exits) {
            this.assertActive(ctx);
            const moved = await this.gotoQuietly({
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
            }, ctx);
            if (gotoEscaped(moved)) {
              escaped = true;
              break;
            }
          }
          if (!escaped) {
            return failResult(
              CODES.ACTION_FAILED,
              'BUILD_WOULD_TRAP_AGENT',
              'Player is inside the enclosure footprint and could not reach a safe exterior position before building.',
              {
                bounds: {
                  minX: bounds.minX,
                  maxX: bounds.maxX,
                  minZ: bounds.minZ,
                  maxZ: bounds.maxZ,
                  y: bounds.minY,
                },
                position: current,
              },
            );
          }
        }
      }
    }
    // Preflight: the COMPLETE remaining work must be coverable before the
    // first block is placed. A shortfall leaves the world untouched.
    const state = await readState(this.deps.backend, ctx);
    const isCreative = readGameMode(state) === 'creative';
    const counts = await readInventoryCounts(this.deps.backend, ctx);
    let materialReport: MaterialPreflight | null = null;
    if (args['requireMaterials'] !== false) {
      const report = preflightMaterials(targets, counts, {
        creative: isCreative,
        requireMaterials: true,
      });
      materialReport = report;
      if (report.missingMaterials.length > 0 && !isCreative) {
        return failResult(
          CODES.ACTION_FAILED,
          'MATERIALS_MISSING',
          `Cannot start building: missing ${report.missingMaterials.map((entry) => `${entry.missing} ${entry.item}`).join(', ')}. Gather or craft the missing materials and run execute again; no blocks were placed.`,
          {
            missingMaterials: report.missingMaterials,
            materials: report.items,
            hint: 'Gather/craft the missing items first. Already-built blocks stay in place and are not counted again on the next execute.',
          },
          { materials: report },
        );
      }
    }
    if (args['requireTools'] !== false && !isCreative) {
      const toolReport = preflightTools(targetEntries, counts);
      if (toolReport.missingTools.length > 0) {
        return failResult(
          CODES.ACTION_FAILED,
          'TOOLS_MISSING',
          `Cannot start building: missing required tool(s): ${toolReport.missingTools.join(', ')}. Craft the tool(s) and run execute again; no blocks were placed.`,
          {
            requiredTools: toolReport.requiredTools,
            missingTools: toolReport.missingTools,
            blocks: toolReport.blocks,
            hint: `Craft ${toolReport.missingTools.map((tool) => `any ${tool}`).join(', ')} before replacing/clearing those blocks.`,
          },
        );
      }
    }
    const maxBlocks = clampInt(args['maxBlocks'], 1, 4096, 256);
    const stopOnError = args['stopOnError'] !== false;
    const runner = new PlacementRunner(this.deps);
    const run = await runner.run({
      targets: targetEntries,
      maxBlocks,
      stopOnError,
      total: plan.total,
      initialMatched: analysis.matched.map((entry) => entry.expected),
      ctx,
    });
    const final = formatPlan(await this.analyzeResolved(resolved, args, ctx));
    let rememberedStructure: unknown = null;
    // Only a fully verified structure may be registered as a protected building.
    if (final.complete && run.placed.length > 0 && args['rememberStructure'] !== false) {
      rememberedStructure = await this.rememberBuiltStructure(final.blocks, {
        name: scalarText(firstTruthy(args['name'], final.name, resolved.meta.name)),
        kind: final.kind,
        margin: resolved.meta.protectionMargin,
        origin: resolved.meta.origin ?? normalizeBlockPos(args['origin']) ?? null,
      }, ctx);
    }
    const remaining = final.missing + final.mismatched;
    const complete = final.complete;
    return {
      ...final,
      ok: run.failed.length === 0 && complete,
      action: 'execute',
      status: complete ? 'complete' : 'incomplete',
      completed: complete,
      partial: !complete && final.matched > 0,
      attempted: run.attempted,
      placed: run.placed.length,
      alreadyPresent: run.alreadyPresent,
      failed: run.failed,
      remaining,
      moreWork: remaining > 0,
      batched: targetEntries.length > maxBlocks,
      batchLimit: maxBlocks,
      verified: complete,
      progress: {
        total: final.total,
        verified: final.matched,
        remaining,
        percent: final.total > 0 ? Math.round((final.matched / final.total) * 100) : 100,
        thisCall: {
          targets: targetEntries.length,
          attempted: run.attempted,
          placed: run.placed.length,
          alreadyPresent: run.alreadyPresent,
        },
      },
      ...(materialReport ? { materials: materialReport } : {}),
      gaps: final.gaps,
      ...(final.enclosure ? { enclosure: final.enclosure } : {}),
      ...(rememberedStructure ? { rememberedStructure } : {}),
      plan: final,
    };
  }

  private async rememberBuiltStructure(
    blocks: readonly BlueprintBlock[],
    meta: RememberedStructureMeta,
    ctx: ActionContext,
  ): Promise<unknown> {
    const memory = this.deps.memory;
    if (!memory) return null;
    const solid = blocks.filter((block) => !isAirBlockName(block.name));
    const scope = scopeOf(ctx);
    if (solid.length < 4) {
      // Small placements still remember functional workstations.
      for (const block of solid) {
        if (!isWorkstationBlockName(block.name)) continue;
        if (!memory.rememberPlacement) continue;
        try {
          await memory.rememberPlacement({
            scope,
            blockName: block.name,
            pos: { x: block.x, y: block.y, z: block.z },
            kind: 'station',
          }, ctx);
        } catch (error) {
          this.logDebug('rememberPlacement failed', error);
        }
      }
      return null;
    }
    const xs = solid.map((block) => block.x);
    const ys = solid.map((block) => block.y);
    const zs = solid.map((block) => block.z);
    const bounds: BuildBounds = {
      minX: Math.min(...xs),
      maxX: Math.max(...xs),
      minY: Math.min(...ys),
      maxY: Math.max(...ys),
      minZ: Math.min(...zs),
      maxZ: Math.max(...zs),
    };
    const stations: BuildStationRef[] = solid
      .filter((block) => isWorkstationBlockName(block.name))
      .map((block) => ({ name: block.name, pos: { x: block.x, y: block.y, z: block.z } }));
    const kind = firstTruthyString(meta.kind, 'structure');
    const name = firstTruthyString(meta.name, `${kind}_${bounds.minX}_${bounds.minZ}`);
    const origin = meta.origin ?? { x: bounds.minX, y: bounds.minY, z: bounds.minZ };
    try {
      const raw = await memory.rememberStructure({
        scope,
        name,
        kind,
        bounds,
        margin: meta.margin ?? 6,
        origin,
        stations,
      }, ctx);
      return extractRememberedEntry(raw);
    } catch (error) {
      this.logDebug('rememberStructure failed', error);
      return null;
    }
  }

  async placeWorkstation(
    name: string,
    options: WorkstationPlacementOptions | undefined,
    ctx: ActionContext,
  ): Promise<WorkstationPlacementResult> {
    this.assertActive(ctx);
    return await placeWorkstationNearby(this.deps, name, options, ctx);
  }

  async handle(args: unknown, ctx: ActionContext): Promise<BuildHandleResult> {
    const record = asRecord(args);
    const rawAction = scalarText(record['action']) || 'plan';
    const action = rawAction.toLowerCase();
    try {
      switch (action) {
        case 'help':
          return buildHelp();
        case 'presets':
        case 'list_presets':
          return { ok: true, action: 'presets', presets: listBuildPresets() };
        case 'prepare_site':
        case 'level':
        case 'flatten':
          return await this.prepareSite(record, ctx);
        case 'plan':
        case 'verify':
        case 'inspect':
          return await this.plan(record, ctx);
        case 'execute':
        case 'build':
          return await this.execute(record, ctx);
        case 'repair':
          return await this.execute({ ...record, replaceMismatched: true }, ctx);
        default:
          throw new AgentError(
            CODES.INVALID_ARGS,
            `Unknown build action "${rawAction}". Supported: help, presets, plan, verify, prepare_site, execute, repair`,
          );
      }
    } catch (error) {
      const failure = normalizeBuildError(error, CODES.INTERNAL_ERROR);
      const reason = readField(failure.details, 'reason');
      if (typeof reason === 'string' && reason) {
        return {
          ok: false,
          action,
          status: 'incomplete',
          completed: false,
          verified: false,
          executed: 0,
          error: {
            code: failure.code,
            reason,
            message: failure.message,
            details: failure.details,
          },
        };
      }
      throw failure;
    }
  }
}

export function createBuildingService(deps: BuildingDeps): BuildingService {
  return new DefaultBuildingService(deps);
}
