/**
 * Transactional container transfers with per-click verification.
 *
 * All backend I/O goes through the injected port. The cursor/slot arithmetic
 * keeps the legacy click-saving strategy (put the smaller remainder back
 * first) and verifies the actual slot counts before reporting a move.
 */
import { CODES, AgentError } from '../../shared/errors.ts';
import { normalizeItemName } from '../knowledge/index.ts';
import type {
  ClickMode,
  ContainerSlotView,
  ContainerView,
  DepositToOpenContainerOptions,
  TransferRequest,
} from './types.ts';
import type { InventoryBackendPort } from './ports.ts';

function matchesSlot(slot: ContainerSlotView, name: string): boolean {
  return Boolean(slot.item) && normalizeItemName(slot.item?.name) === name;
}

function isEmptySlot(slot: ContainerSlotView): boolean {
  if (slot.empty) return true;
  return !slot.item;
}

export function countOnSide(
  container: ContainerView,
  isPlayerSlot: boolean | undefined,
  name: string,
): number {
  let total = 0;
  for (const slot of container.slots ?? []) {
    if (slot.isPlayerSlot !== isPlayerSlot) continue;
    if (!matchesSlot(slot, name)) continue;
    total += slot.item?.count ?? 0;
  }
  return total;
}

/**
 * Move at most `limit` items. An explicit destination is needed for furnace
 * slots, where a shift-click may route a burnable input to the wrong slot.
 */
export async function moveStack(
  backend: InventoryBackendPort,
  cont: ContainerView,
  source: ContainerSlotView,
  limit: number,
  destination: ContainerSlotView | null = null,
): Promise<number> {
  if (!cont.open || cont.carried) {
    throw new AgentError(CODES.ACTION_FAILED, 'Expected an open menu with an empty cursor');
  }
  const sourceItem = source.item;
  if (!sourceItem) {
    throw new AgentError(CODES.INVALID_ARGS, 'Expected a source slot with an item');
  }
  const name = normalizeItemName(sourceItem.name);
  const before = countOnSide(cont, source.isPlayerSlot, name);
  const amount = Math.min(sourceItem.count, limit);
  if (amount <= 0) return 0;
  const click = async (slot: ContainerSlotView, mode: ClickMode): Promise<void> => {
    await backend.click({ slot: slot.index, mode, button: mode === 'right' ? 1 : 0 });
  };
  if (!destination && amount === sourceItem.count) {
    await click(source, 'quick_move');
  } else {
    const opposite = (cont.slots ?? []).filter((slot) => slot.isPlayerSlot !== source.isPlayerSlot);
    const dest = destination
      ?? opposite.find((slot) => isEmptySlot(slot))
      ?? opposite.find((slot) => matchesSlot(slot, name) && (slot.item?.count ?? 0) < 64);
    if (!dest || (dest.item && !matchesSlot(dest, name))) return 0;
    // For a large split into an empty slot, put the smaller remainder back
    // first. A 63/64 transfer now takes 3 clicks instead of 65.
    const remainder = sourceItem.count - amount;
    const reverse = !dest.item && remainder < amount;
    await click(source, 'left');
    try {
      if (reverse || !remainder) {
        for (let i = 0; i < remainder; i++) await click(source, 'right');
        await click(dest, 'left');
      } else {
        for (let i = 0; i < amount; i++) await click(dest, 'right');
      }
    } finally {
      const current = await backend.container();
      if (current?.open && current.windowId === cont.windowId && current.carried) {
        await click(source, 'left');
      }
    }
  }
  const after = await backend.container();
  if (!after?.open || after.windowId !== cont.windowId || after.carried) {
    throw new AgentError(
      CODES.ACTION_FAILED,
      'Container changed or the cursor remained occupied during item transfer',
    );
  }
  return Math.max(0, before - countOnSide(after, source.isPlayerSlot, name));
}

/**
 * Check the actual slot change after every move. Stop when a full or
 * read-only inventory rejects a click, without reporting a phantom transfer.
 */
export async function transferItems(
  backend: InventoryBackendPort,
  requests: readonly TransferRequest[],
  fromPlayer: boolean,
): Promise<Record<string, number>> {
  const moved: Record<string, number> = {};
  for (const req of requests) {
    const name = normalizeItemName(req.item);
    let remaining = req.count ?? 1;
    if (fromPlayer && (req.count === undefined || req.count === null)) {
      const initial = await backend.container();
      remaining = initial ? countOnSide(initial, true, name) : 0;
    }
    if (!name || !Number.isInteger(remaining) || remaining < 0) {
      throw new AgentError(CODES.INVALID_ARGS, 'Expected an item and an integer count');
    }
    while (remaining > 0) {
      const cont = await backend.container();
      if (!cont?.open) break;
      const source = (cont.slots ?? []).find(
        (slot) => slot.isPlayerSlot === fromPlayer && matchesSlot(slot, name),
      );
      if (!source) break;
      const n = await moveStack(backend, cont, source, remaining);
      if (!n) break;
      moved[name] = (moved[name] ?? 0) + n;
      remaining -= n;
    }
  }
  return moved;
}

/**
 * Deposit explicit requests, or every player-held item except `allExcept`
 * (normalized names) into the currently open container.
 */
export async function depositToOpenContainer(
  backend: InventoryBackendPort,
  options: DepositToOpenContainerOptions = {},
): Promise<Record<string, number>> {
  const items = options.items;
  if (items?.length) return transferItems(backend, items, true);
  const kept = new Set((options.allExcept ?? []).map((item) => normalizeItemName(item)));
  const cont = await backend.container();
  const names = new Set<string>();
  for (const slot of cont?.slots ?? []) {
    if (slot.isPlayerSlot !== true || !slot.item) continue;
    names.add(normalizeItemName(slot.item.name));
  }
  const requests: TransferRequest[] = [];
  for (const item of names) {
    if (!kept.has(item)) requests.push({ item });
  }
  return transferItems(backend, requests, true);
}
