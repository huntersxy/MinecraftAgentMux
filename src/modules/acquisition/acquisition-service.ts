/**
 * Acquisition execution-layer composition.
 *
 * `createAcquisitionService` wires the craft, obtain and smelt services from
 * one injected backend/ports bundle. Callers that only need one capability can
 * still create `CraftService`/`ObtainService`/`SmeltService` individually via
 * their factories.
 */
import type { ClockPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import type { ActionContext } from '../../ports/session.ts';
import {
  createCraftService,
  type CraftResult,
  type CraftService,
} from './craft-service.ts';
import {
  createObtainService,
  type ObtainResult,
  type ObtainService,
} from './obtain-service.ts';
import type {
  AcquisitionEventPort,
  AcquisitionLearningPort,
  ContainerWithdrawPort,
  CraftBackendPort,
  CraftDeps,
  DropCollectorPort,
  MemoryPort,
  MiningPort,
  ObtainDeps,
  ObtainPort,
  OpenContainerPort,
  SmeltBackendPort,
  SmeltDeps,
  WaitPort,
  WorkstationPort,
} from './ports.ts';
import {
  createSmeltService,
  type SmeltResult,
  type SmeltService,
} from './smelt-service.ts';

export interface AcquisitionDeps {
  readonly backend: CraftBackendPort & SmeltBackendPort;
  readonly clock: ClockPort;
  readonly ids?: IdPort | undefined;
  readonly logger?: LoggerPort | undefined;
  readonly memory?: MemoryPort | undefined;
  readonly openContainer?: OpenContainerPort | undefined;
  readonly container?: ContainerWithdrawPort | undefined;
  readonly workstations?: WorkstationPort | undefined;
  readonly wait?: WaitPort | undefined;
  readonly events?: AcquisitionEventPort | undefined;
  readonly learning?: AcquisitionLearningPort | undefined;
  readonly executor?: ObtainPort | undefined;
  readonly mining?: MiningPort | undefined;
  readonly collectDrops?: DropCollectorPort | undefined;
}

export type AcquisitionService = CraftService & ObtainService & SmeltService;

export function createAcquisitionService(deps: AcquisitionDeps): AcquisitionService {
  const smeltDeps: SmeltDeps = {
    backend: deps.backend,
    clock: deps.clock,
    ids: deps.ids,
    logger: deps.logger,
    memory: deps.memory,
    workstations: deps.workstations,
    collectDrops: deps.collectDrops,
    events: deps.events,
    learning: deps.learning,
  };
  const smeltService = createSmeltService(smeltDeps);

  const craftDeps: CraftDeps = {
    backend: deps.backend,
    clock: deps.clock,
    ids: deps.ids,
    logger: deps.logger,
    memory: deps.memory,
    openContainer: deps.openContainer,
    container: deps.container,
    workstations: deps.workstations,
    wait: deps.wait,
    events: deps.events,
    learning: deps.learning,
    smelt: {
      start: (request, ctx) => smeltService.smelt({ action: 'start', ...request }, ctx),
    },
  };
  const craftService = createCraftService(craftDeps);

  const obtainDeps: ObtainDeps = {
    backend: deps.backend,
    clock: deps.clock,
    ids: deps.ids,
    logger: deps.logger,
    memory: deps.memory,
    openContainer: deps.openContainer,
    wait: deps.wait,
    events: deps.events,
    learning: deps.learning,
    container: deps.container,
    executor: deps.executor,
    mining: deps.mining,
    craft: {
      craft: (args, ctx) => craftService.craft(args, ctx),
    },
    smelt: {
      smelt: (args, ctx) => smeltService.smelt(args, ctx),
    },
  };
  const obtainService = createObtainService(obtainDeps);

  return {
    craft: (args: unknown, ctx: ActionContext): Promise<CraftResult> =>
      craftService.craft(args, ctx),
    obtain: (args: unknown, ctx: ActionContext): Promise<ObtainResult> =>
      obtainService.obtain(args, ctx),
    smelt: (args: unknown, ctx: ActionContext): Promise<SmeltResult> =>
      smeltService.smelt(args, ctx),
  };
}
