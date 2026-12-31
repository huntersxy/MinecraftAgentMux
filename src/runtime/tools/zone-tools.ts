/**
 * `mc_zone` tool handler: active/passive area marking, policy checks,
 * passive building discovery scan, and deep mine shaft planning.
 */
import type { ActionContext, LoggerPort, SessionIdentity } from '../../ports/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import {
  formatZonePolicySummary,
  type BlockSample,
  type Bounds3D,
  type MarkedZone,
  type MineShaftDirection,
  type MineShaftStyle,
  type RawSignObservation,
  type Vec3,
  type ZoneAction,
  type ZoneKind,
  type ZoneManager,
  type ZoneOrigin,
  type ZonePolicyOverrides,
} from '../../modules/perception/index.ts';
import type { ToolCallContext } from '../../tools/core/index.ts';
import type { SessionToolHost } from './session-tool-host.ts';
import { bindingUnavailable, toActionContext } from './session-tool-host.ts';

export type ZoneToolAction =
  | 'list'
  | 'mark'
  | 'update'
  | 'unmark'
  | 'delete'
  | 'check'
  | 'scan'
  | 'mining_plan';

export interface ZoneToolArgs {
  readonly action?: ZoneToolAction;
  readonly zoneId?: string;
  readonly kind?: ZoneKind;
  readonly origin?: ZoneOrigin;
  readonly label?: string;
  readonly bounds?: Bounds3D;
  readonly center?: Vec3;
  readonly position?: Vec3;
  readonly radius?: number;
  readonly yMin?: number;
  readonly yMax?: number;
  readonly bufferRadius?: number;
  readonly ownerRef?: string;
  readonly note?: string;
  readonly policy?: ZonePolicyOverrides;
  readonly checkAction?: ZoneAction;
  readonly blockName?: string;
  readonly itemName?: string;
  readonly mineShaft?: {
    readonly entry?: Vec3;
    readonly direction?: MineShaftDirection;
    readonly style?: MineShaftStyle;
    readonly targetY?: number;
  };
  readonly maxSteps?: number;
  readonly targetY?: number;
  readonly recordProgress?: {
    readonly currentY?: number;
    readonly stepsDug?: number;
    readonly targetY?: number;
  };
}

export interface ZoneHandlerDependencies {
  readonly zoneManager?: ZoneManager | null;
  readonly host?: Pick<SessionToolHost, 'observe'> | null;
  /** Optional scanner that reads live block samples around a center for passive building discovery. */
  readonly scanBlocks?: (options: { readonly center?: Vec3; readonly radius?: number }, ctx: ActionContext) => Promise<readonly BlockSample[]>;
  /** Optional scanner that reads nearby signs (front & back lines) from loaded chunks. */
  readonly scanSigns?: (options: { readonly center?: Vec3; readonly radius?: number }, ctx: ActionContext) => Promise<readonly RawSignObservation[]>;
  readonly onZoneDeleted?: (zoneId: string) => Promise<void>;
  readonly logger?: LoggerPort;
  readonly fallbackIdentity?: SessionIdentity;
}

export type ZoneHandler = (args: ZoneToolArgs, ctx: ToolCallContext) => Promise<unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractPosFromState(raw: unknown): Vec3 | null {
  if (!isRecord(raw)) return null;
  const source = isRecord(raw['position'])
    ? raw['position']
    : isRecord(raw['state']) && isRecord(raw['state']['position'])
      ? raw['state']['position']
      : null;
  if (source === null) return null;
  const x = source['x'];
  const y = source['y'];
  const z = source['z'];
  if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function summarizeZone(zone: MarkedZone): Record<string, unknown> {
  return {
    ...zone,
    policySummary: formatZonePolicySummary(zone),
  };
}

export function createZoneHandler(deps: ZoneHandlerDependencies = {}): ZoneHandler {
  const manager = deps.zoneManager ?? null;
  const host = deps.host ?? null;
  const fallbackIdentity = deps.fallbackIdentity;

  async function resolveCurrentPos(actionCtx: ActionContext): Promise<Vec3 | null> {
    if (host === null) return null;
    try {
      const state = await host.observe({ action: 'state' }, actionCtx);
      return extractPosFromState(state);
    } catch {
      return null;
    }
  }

  return async (args: ZoneToolArgs, ctx: ToolCallContext): Promise<unknown> => {
    if (manager === null) {
      throw bindingUnavailable('mc_zone', 'zone manager');
    }
    const action: ZoneToolAction = args.action ?? 'list';
    const admin = (ctx.audience ?? ctx.caller?.audience) === 'admin';
    const actionCtx = toActionContext(ctx, {
      tool: 'mc_zone',
      ...(fallbackIdentity !== undefined ? { fallbackIdentity } : {}),
    });

    switch (action) {
      case 'list': {
        const near = args.center ?? args.position;
        const zones = manager.listZones({
          ...(args.kind !== undefined ? { kind: args.kind } : {}),
          ...(args.origin !== undefined ? { origin: args.origin } : {}),
          ...(near !== undefined ? { near } : {}),
          ...(args.radius !== undefined ? { radius: args.radius } : {}),
        });
        const signs = manager.listSigns(near, args.radius);
        return {
          ok: true,
          action: 'list',
          scopeKey: manager.scopeKey,
          total: zones.length,
          zones: zones.map(summarizeZone),
          signsCount: signs.length,
          signs: signs.map((s) => ({
            id: s.id,
            position: s.position,
            block: s.block,
            text: s.text,
            rule: s.parsed.summary,
            noEntry: s.parsed.noEntry,
            ...(s.linkedZoneId !== undefined ? { linkedZoneId: s.linkedZoneId } : {}),
          })),
        };
      }

      case 'mark': {
        if (args.kind === undefined) {
          throw new AgentError(CODES.INVALID_ARGS, 'mc_zone action="mark" requires kind');
        }
        let center = args.center ?? args.position;
        if (args.bounds === undefined && center === undefined && args.zoneId === undefined) {
          center = (await resolveCurrentPos(actionCtx)) ?? undefined;
          if (center === undefined) {
            throw new AgentError(
              CODES.INVALID_ARGS,
              'mc_zone action="mark" requires bounds, center/position, zoneId, or a live player position',
            );
          }
        }
        const marked = await manager.markZone({
          ...(args.zoneId !== undefined ? { zoneId: args.zoneId } : {}),
          kind: args.kind,
          ...(args.label !== undefined ? { label: args.label } : {}),
          ...(args.bounds !== undefined ? { bounds: args.bounds } : {}),
          ...(center !== undefined ? { center } : {}),
          ...(args.radius !== undefined ? { radius: args.radius } : {}),
          ...(args.yMin !== undefined ? { yMin: args.yMin } : {}),
          ...(args.yMax !== undefined ? { yMax: args.yMax } : {}),
          ...(args.bufferRadius !== undefined ? { bufferRadius: args.bufferRadius } : {}),
          ...(args.policy !== undefined ? { policy: args.policy } : {}),
          ...(args.ownerRef !== undefined ? { ownerRef: args.ownerRef } : {}),
          ...(args.note !== undefined ? { note: args.note } : {}),
          ...(args.mineShaft !== undefined ? { mineShaft: args.mineShaft } : {}),
        }, { admin });
        return {
          ok: true,
          action: 'mark',
          zone: summarizeZone(marked.zone),
          promotedFromPassive: marked.promotedFromPassive,
          supersededPassiveIds: marked.supersededPassiveIds,
        };
      }

      case 'update': {
        if (args.zoneId === undefined || args.zoneId.trim() === '') {
          throw new AgentError(CODES.INVALID_ARGS, 'mc_zone action="update" requires zoneId');
        }
        const updated = await manager.updateZone(args.zoneId, {
          ...(args.kind !== undefined ? { kind: args.kind } : {}),
          ...(args.label !== undefined ? { label: args.label } : {}),
          ...(args.bounds !== undefined ? { bounds: args.bounds } : {}),
          ...(args.bufferRadius !== undefined ? { bufferRadius: args.bufferRadius } : {}),
          ...(args.policy !== undefined ? { policy: args.policy } : {}),
          ...(args.ownerRef !== undefined ? { ownerRef: args.ownerRef } : {}),
          ...(args.note !== undefined ? { note: args.note } : {}),
          ...(args.mineShaft !== undefined ? { mineShaft: args.mineShaft } : {}),
        }, { admin });
        if (updated === null) {
          return {
            ok: false,
            action: 'update',
            reason: 'ZONE_NOT_FOUND',
            message: `Zone "${args.zoneId}" does not exist in scope ${manager.scopeKey}`,
          };
        }
        return {
          ok: true,
          action: 'update',
          zone: summarizeZone(updated),
        };
      }

      case 'unmark':
      case 'delete': {
        if (args.zoneId === undefined || args.zoneId.trim() === '') {
          throw new AgentError(CODES.INVALID_ARGS, `mc_zone action="${action}" requires zoneId`);
        }
        const removed = await manager.deleteZone(args.zoneId, { admin });
        if (removed && deps.onZoneDeleted) {
          await deps.onZoneDeleted(args.zoneId).catch(() => undefined);
        }
        return {
          ok: removed,
          action,
          zoneId: args.zoneId,
          removed,
          ...(!removed ? { reason: 'ZONE_NOT_FOUND', message: `Zone "${args.zoneId}" was not found` } : {}),
        };
      }

      case 'check': {
        const pos = args.position ?? args.center ?? (await resolveCurrentPos(actionCtx));
        if (pos === null) {
          throw new AgentError(
            CODES.INVALID_ARGS,
            'mc_zone action="check" requires position/center or a live player position',
          );
        }
        const checkAction: ZoneAction = args.checkAction ?? 'mine';
        const result = manager.checkAction(pos, checkAction, {
          ...(args.blockName !== undefined ? { blockName: args.blockName } : {}),
          ...(args.itemName !== undefined ? { itemName: args.itemName } : {}),
        });
        return {
          ...result,
          ok: true,
          action: 'check',
          checkedAction: result.action,
          ...(result.blockingZone !== undefined ? { blockingZone: summarizeZone(result.blockingZone) } : {}),
          ...(result.nearestMineZone !== undefined ? { nearestMineZone: summarizeZone(result.nearestMineZone) } : {}),
          matchedZones: result.matchedZones.map((m) => ({
            relation: m.relation,
            horizontalDistance: m.horizontalDistance,
            zone: summarizeZone(m.zone),
          })),
        };
      }

      case 'scan': {
        if (deps.scanBlocks === undefined && deps.scanSigns === undefined) {
          throw bindingUnavailable('mc_zone.scan', 'live block/sign scanner');
        }
        const center = args.center ?? args.position ?? (await resolveCurrentPos(actionCtx)) ?? undefined;
        const scanOpts = {
          ...(center !== undefined ? { center } : {}),
          ...(args.radius !== undefined ? { radius: args.radius } : {}),
        };
        const samples = deps.scanBlocks !== undefined ? await deps.scanBlocks(scanOpts, actionCtx) : [];
        const ingested = await manager.ingestBlockSamples(samples);
        const rawSigns = deps.scanSigns !== undefined ? await deps.scanSigns(scanOpts, actionCtx) : [];
        const signIngested = await manager.ingestSigns(rawSigns);
        return {
          ok: true,
          action: 'scan',
          sampledBlocks: samples.length,
          createdCount: ingested.created.length + signIngested.createdZones.length,
          updatedCount: ingested.updated.length + signIngested.updatedZones.length,
          skippedByActive: ingested.skippedByActive,
          totalZones: manager.listZones().length,
          created: [...ingested.created, ...signIngested.createdZones].map(summarizeZone),
          updated: [...ingested.updated, ...signIngested.updatedZones].map(summarizeZone),
          signsScanned: signIngested.signs.length,
          totalSigns: signIngested.totalSigns,
          signs: signIngested.signs.map((s) => ({
            id: s.id,
            position: s.position,
            text: s.text,
            rule: s.parsed.summary,
            noEntry: s.parsed.noEntry,
            ...(s.linkedZoneId !== undefined ? { linkedZoneId: s.linkedZoneId } : {}),
          })),
        };
      }

      case 'mining_plan': {
        const origin = args.position ?? args.center ?? (await resolveCurrentPos(actionCtx)) ?? undefined;
        let targetZoneId = args.zoneId;
        if (targetZoneId === undefined) {
          const recommended = manager.findRecommendedMineZone(origin);
          if (recommended === undefined) {
            return {
              ok: false,
              action: 'mining_plan',
              reason: 'NO_MINE_ZONE',
              message: '当前未标记矿区（kind="mine"）。请先使用 mc_zone({ action: "mark", kind: "mine", label: "一号矿区", radius: 8 }) 标记矿区后再规划深矿井。',
            };
          }
          targetZoneId = recommended.id;
        }
        if (args.recordProgress !== undefined) {
          await manager.recordMineProgress(targetZoneId, args.recordProgress);
        }
        const plan = manager.planMineShaft({
          zoneId: targetZoneId,
          ...(origin !== undefined ? { origin } : {}),
          ...(args.maxSteps !== undefined ? { maxSteps: args.maxSteps } : {}),
          ...(args.targetY !== undefined ? { targetY: args.targetY } : {}),
        });
        if (plan === null) {
          return {
            ok: false,
            action: 'mining_plan',
            reason: 'ZONE_NOT_MINE',
            message: `区域 "${targetZoneId}" 不存在或不是矿区（kind="mine"）。`,
          };
        }
        const zone = manager.getZone(targetZoneId);
        return {
          ok: true,
          action: 'mining_plan',
          ...(zone !== undefined ? { zone: summarizeZone(zone) } : {}),
          plan,
        };
      }
    }
  };
}
