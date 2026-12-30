/**
 * Composition helper for the new tool layer: registers the declarative base
 * (15) and advanced (6) definitions plus dynamic domain entries, binds every
 * handler to its injected service/host port, and builds the `ToolRuntime`.
 *
 * Wiring is explicit and fail-fast at call time: a tool is always registered
 * and bound even when its service is absent, but invoking it without the
 * required dependency throws `AgentError(CAPABILITY_UNAVAILABLE)`. Service
 * level failures (structured `ok:false`, timeout, cancellation) are returned
 * unchanged as structured results.
 */
import type { ActionContext, LoggerPort, SessionIdentity } from '../../ports/index.ts';
import type { MemoryModule, ServerModContext, Vec3 as MemoryVec3 } from '../../modules/memory/index.ts';
import type { ZoneManager } from '../../modules/perception/index.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import type {
  CustomPresetSource,
  PresetExecutionDeps,
  PresetRegistry,
} from '../../modules/automation/index.ts';
import { ALL_TOOL_DEFINITIONS } from '../../tools/definitions/index.ts';
import { ToolRegistry, createToolRuntime } from '../../tools/core/index.ts';
import type {
  AnyToolDefinition,
  ToolCallContext,
  ToolCapabilityResolver,
  ToolExecutionGate,
  ToolHandler,
  ToolRuntime,
  ToolSafetyGate,
  ToolTelemetry,
  ToolTelemetrySink,
} from '../../tools/core/index.ts';
import {
  createCraftHandler,
  createFollowHandler,
  createGetHandler,
  createGotoHandler,
  createInventoryHandler,
  createSearchHandler,
  createSmeltHandler,
} from './service-adapters.ts';
import type {
  CraftToolService,
  DropPickupService,
  InventoryToolService,
  NavigationToolService,
  SearchToolService,
  SmeltToolService,
} from './service-adapters.ts';
import { createObserveHandler } from './observe-tools.ts';
import type { ObserveToolOptions } from './observe-tools.ts';
import { createZoneHandler } from './zone-tools.ts';
import type { ZoneHandlerDependencies } from './zone-tools.ts';
import { createMemoryToolSystem } from './memory-tools.ts';
import { createDomainToolDefinitions, createDomainToolHandler } from './domain-tools.ts';
import type { DomainCategoryInput } from './domain-tools.ts';
import type { SurvivalTask } from './survival-task.ts';
import { buildToolProfiles } from './profiles.ts';
import type { ToolProfileMap } from './profiles.ts';
import { bindingUnavailable, toActionContext } from './session-tool-host.ts';
import type {
  HostAttackArgs,
  HostChatArgs,
  HostClickArgs,
  HostConnectArgs,
  HostDigArgs,
  HostDisconnectArgs,
  HostInventoryArgs,
  HostLookArgs,
  HostMoveArgs,
  HostScreenArgs,
  HostStatusArgs,
  HostStopArgs,
  HostUseArgs,
  HostWaitArgs,
  SessionToolHost,
} from './session-tool-host.ts';

export interface BindToolRuntimeOptions {
  readonly survivalTask?: SurvivalTask;
  /** Registry to populate; defaults to the runtime's registry or a fresh one. */
  readonly registry?: ToolRegistry;
  /** Existing runtime to reuse; must wrap the same registry. */
  readonly runtime?: ToolRuntime;
  /** Session/backend host for base primitives and `mc_inventory` (optional). */
  readonly host?: SessionToolHost | null;
  readonly navigation?: NavigationToolService | null;
  readonly search?: SearchToolService | null;
  readonly dropPickup?: DropPickupService | null;
  readonly craft?: CraftToolService | null;
  readonly smelt?: SmeltToolService | null;
  /** Optional inventory service; when omitted `mc_inventory` goes through `host.inventory`. */
  readonly inventory?: InventoryToolService | null;
  readonly observe?: ObserveToolOptions;
  readonly zone?: Omit<ZoneHandlerDependencies, 'host' | 'logger' | 'fallbackIdentity'>;
  readonly memory?: MemoryModule | null;
  readonly getIdentity?: () => SessionIdentity | null;
  readonly readPosition?: () => Promise<MemoryVec3 | null>;
  readonly zoneManager?: ZoneManager | null;
  readonly syncNow?: () => Promise<Record<string, unknown>>;
  readonly getSyncStatus?: () => Record<string, unknown>;
  readonly getModContext?: () => Partial<ServerModContext>;
  /** Preset registry backing dynamic domain entries (`mc_fishing`, ...). */
  readonly presetRegistry?: PresetRegistry | null;
  /** Explicit domain categories; defaults to `presetRegistry.listCategories()`. */
  readonly categories?: readonly DomainCategoryInput[];
  /** Execution overrides passed to `domainEntry` (invoker/sandbox/budgets). */
  readonly presetExecution?: PresetExecutionDeps;
  readonly presetSource?: CustomPresetSource;
  readonly presetOwner?: string;
  readonly logger?: LoggerPort;
  readonly gate?: ToolExecutionGate;
  readonly capabilities?: ToolCapabilityResolver;
  readonly safety?: ToolSafetyGate;
  readonly telemetry?: ToolTelemetry | ToolTelemetrySink;
}

export interface BoundToolRuntime {
  readonly registry: ToolRegistry;
  readonly runtime: ToolRuntime;
  /** All definitions registered in the registry, in registration order. */
  readonly definitions: readonly AnyToolDefinition[];
  /** Definitions generated from preset categories. */
  readonly domainDefinitions: readonly AnyToolDefinition[];
  readonly profiles: ToolProfileMap;
}

/**
 * Registers and binds the complete tool surface. Safe to call with a shared
 * registry whose definitions were already registered; existing handlers are
 * replaced with the newly injected wiring.
 */
export function bindToolRuntime(options: BindToolRuntimeOptions = {}): BoundToolRuntime {
  const existingRuntime = options.runtime;
  const registry = options.registry ?? existingRuntime?.registry ?? new ToolRegistry();
  if (existingRuntime !== undefined && existingRuntime.registry !== registry) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      'bindToolRuntime: the provided ToolRuntime wraps a different ToolRegistry than "registry"',
      { registry: 'mismatch' },
    );
  }

  for (const definition of ALL_TOOL_DEFINITIONS) {
    if (!registry.has(definition.name)) registry.register(definition);
  }

  const presetRegistry = options.presetRegistry ?? null;
  const categoryInputs: readonly DomainCategoryInput[] = options.categories
    ?? (presetRegistry !== null ? presetRegistry.listCategories() : []);
  const domainDefinitions = createDomainToolDefinitions(categoryInputs, presetRegistry);
  for (const definition of domainDefinitions) {
    if (!registry.has(definition.name)) registry.register(definition);
  }

  const host = options.host ?? null;
  const fallbackIdentity: SessionIdentity | undefined = host?.defaultIdentity;
  const handlerDefaults = fallbackIdentity !== undefined ? { fallbackIdentity } : {};
  const actionContextFor = (tool: string, ctx: ToolCallContext): ActionContext => toActionContext(ctx, {
    tool,
    ...(fallbackIdentity !== undefined ? { fallbackIdentity } : {}),
  });

  const memorySystem = options.memory !== null && options.memory !== undefined
    ? createMemoryToolSystem({
      memory: options.memory,
      getIdentity: options.getIdentity ?? (() => fallbackIdentity ?? null),
      ...(options.readPosition !== undefined ? { readPosition: options.readPosition } : {}),
      presetRegistry,
      zoneManager: options.zoneManager ?? null,
      ...(options.syncNow !== undefined ? { syncNow: options.syncNow } : {}),
      ...(options.getSyncStatus !== undefined ? { getSyncStatus: options.getSyncStatus } : {}),
      ...(options.getModContext !== undefined ? { getModContext: options.getModContext } : {}),
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
    })
    : null;

  const bind = <Input, Output>(name: string, handler: ToolHandler<Input, Output>): void => {
    const effective = memorySystem !== null && name !== 'memory'
      ? memorySystem.wrap(name, handler)
      : handler;
    registry.bind(name, effective, { replace: true });
  };

  const callHost = async (
    name: string,
    ctx: ToolCallContext,
    run: (target: SessionToolHost, actionCtx: ActionContext) => unknown,
  ): Promise<unknown> => {
    if (host === null) throw bindingUnavailable(`mc_${name}`, 'session tool host');
    const result = await run(host, actionContextFor(`mc_${name}`, ctx));
    return result;
  };

  /* ------------------------------ base: session ------------------------------ */
  bind('status', async (args: HostStatusArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('status', ctx, (target, actionCtx) => target.status(args, actionCtx)));
  bind('connect', async (args: HostConnectArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('connect', ctx, (target, actionCtx) => target.connect(args, actionCtx)));
  bind('disconnect', async (args: HostDisconnectArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('disconnect', ctx, (target, actionCtx) => target.disconnect(args, actionCtx)));
  bind('chat', async (args: HostChatArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('chat', ctx, (target, actionCtx) => target.chat(args, actionCtx)));
  bind('wait', async (args: HostWaitArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('wait', ctx, (target, actionCtx) => target.wait(args, actionCtx)));
  bind('stop', async (args: HostStopArgs, ctx: ToolCallContext): Promise<unknown> => {
    if (options.survivalTask?.stop(args.taskId) && args.taskId !== undefined) {
      return options.survivalTask.status(args.taskId);
    }
    return await callHost('stop', ctx, (target, actionCtx) => target.stop(args, actionCtx));
  });

  /* ------------------------------ base: actions ------------------------------ */
  bind('look', async (args: HostLookArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('look', ctx, (target, actionCtx) => target.look(args, actionCtx)));
  bind('move', async (args: HostMoveArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('move', ctx, (target, actionCtx) => target.move(args, actionCtx)));
  bind('use', async (args: HostUseArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('use', ctx, (target, actionCtx) => target.use(args, actionCtx)));
  bind('attack', async (args: HostAttackArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('attack', ctx, (target, actionCtx) => target.attack(args, actionCtx)));
  bind('dig', async (args: HostDigArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('dig', ctx, (target, actionCtx) => target.dig(args, actionCtx)));
  bind('click', async (args: HostClickArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('click', ctx, (target, actionCtx) => target.click(args, actionCtx)));
  bind('screen', async (args: HostScreenArgs, ctx: ToolCallContext): Promise<unknown> =>
    await callHost('screen', ctx, (target, actionCtx) => target.screen(args, actionCtx)));

  /* ----------------------------- base: observe ------------------------------- */
  bind('observe', createObserveHandler({
    ...(options.observe ?? {}),
    host: options.host ?? null,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(fallbackIdentity !== undefined ? { fallbackIdentity } : {}),
  }));

  /* ----------------------------- base: inventory ----------------------------- */
  const inventoryService = options.inventory ?? null;
  if (inventoryService !== null) {
    bind('inventory', createInventoryHandler(inventoryService, handlerDefaults));
  } else {
    bind('inventory', async (args: HostInventoryArgs, ctx: ToolCallContext): Promise<unknown> =>
      await callHost('inventory', ctx, (target, actionCtx) => target.inventory(args, actionCtx)));
  }

  /* ------------------------------- advanced ---------------------------------- */
  bind('search', createSearchHandler(options.search, handlerDefaults));
  bind('get', createGetHandler(options.search, {
    ...handlerDefaults,
    ...(options.dropPickup !== undefined ? { dropPickup: options.dropPickup } : {}),
  }));
  bind('craft', createCraftHandler(options.craft, handlerDefaults));
  bind('smelt', createSmeltHandler(options.smelt, handlerDefaults));
  bind('goto', createGotoHandler(options.navigation, handlerDefaults));
  bind('follow', createFollowHandler(options.navigation, handlerDefaults));
  bind('zone', createZoneHandler({
    ...(options.zone ?? {}),
    host: options.host ?? null,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(fallbackIdentity !== undefined ? { fallbackIdentity } : {}),
  }));

  bind('memory', memorySystem !== null
    ? memorySystem.handler
    : () => { throw bindingUnavailable('mc_memory', 'memory module'); });

  /* -------------------------------- domain ----------------------------------- */
  for (const definition of domainDefinitions) {
    bind(definition.name, createDomainToolHandler(definition.name, {
      ...(options.survivalTask ? { survivalTask: options.survivalTask } : {}),
      presetRegistry,
      ...(options.presetSource !== undefined ? { source: options.presetSource } : {}),
      ...(options.presetOwner !== undefined ? { owner: options.presetOwner } : {}),
      ...(options.presetExecution !== undefined ? { execution: options.presetExecution } : {}),
      ...(fallbackIdentity !== undefined ? { fallbackIdentity } : {}),
    }));
  }

  const runtime = existingRuntime ?? createToolRuntime({
    registry,
    ...(options.gate !== undefined ? { gate: options.gate } : {}),
    ...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
    ...(options.safety !== undefined ? { safety: options.safety } : {}),
    ...(options.telemetry !== undefined ? { telemetry: options.telemetry } : {}),
  });
  const definitions = registry.list();
  return {
    registry,
    runtime,
    definitions,
    domainDefinitions,
    profiles: buildToolProfiles(definitions),
  };
}
