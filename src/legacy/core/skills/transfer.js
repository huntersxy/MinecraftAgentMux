import { AgentError, CODES } from '../errors.js';
import { normalizeItemName } from '../smelting-data.js';

const matches = (slot, name) => slot?.item && normalizeItemName(slot.item.name) === name;
const countOnSide = (cont, player, name) => cont.slots.reduce((n, s) =>
  n + (s.isPlayerSlot === player && matches(s, name) ? s.item.count : 0), 0);

/** Move at most limit items. An explicit destination is needed for furnace
 * slots, where a shift-click may route a burnable input to the wrong slot. */
export async function moveStack(backend, cont, source, limit, destination = null) {
  if (!cont.open || cont.carried) throw new AgentError(CODES.ACTION_FAILED, 'Expected an open menu with an empty cursor');
  const name = normalizeItemName(source.item.name);
  const before = countOnSide(cont, source.isPlayerSlot, name);
  const amount = Math.min(source.item.count, limit);
  if (amount <= 0) return 0;
  const click = async (slot, mode) => backend.click({ slot: slot.index, mode, button: mode === 'right' ? 1 : 0 });
  if (!destination && amount === source.item.count) {
    await click(source, 'quick_move');
  } else {
    const opposite = cont.slots.filter((s) => s.isPlayerSlot !== source.isPlayerSlot);
    const dest = destination ?? opposite.find((s) => s.empty)
      ?? opposite.find((s) => matches(s, name) && s.item.count < 64);
    if (!dest || (dest.item && !matches(dest, name))) return 0;
    // For a large split into an empty slot, put the smaller remainder back
    // first. A 63/64 transfer now takes 3 clicks instead of 65.
    const remainder = source.item.count - amount;
    const reverse = dest.empty && remainder < amount;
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
      if (current.open && current.windowId === cont.windowId && current.carried) {
        await click(source, 'left');
      }
    }
  }
  const after = await backend.container();
  if (!after.open || after.windowId !== cont.windowId || after.carried) {
    throw new AgentError(CODES.ACTION_FAILED, 'Container changed or the cursor remained occupied during item transfer');
  }
  return Math.max(0, before - countOnSide(after, source.isPlayerSlot, name));
}

/** Check the actual slot change after every move. Stop when a full or
 * read-only inventory rejects a click, without reporting a phantom transfer. */
export async function transferItems(backend, requests, fromPlayer) {
  const moved = {};
  for (const req of requests) {
    const name = normalizeItemName(req.item);
    let remaining = req.count ?? 1;
    if (fromPlayer && req.count == null) remaining = countOnSide(await backend.container(), true, name);
    if (!name || !Number.isInteger(remaining) || remaining < 0) throw new AgentError(CODES.INVALID_ARGS, 'Expected an item and an integer count');
    while (remaining > 0) {
      const cont = await backend.container();
      if (!cont?.open) break;
      const source = cont.slots.find((s) => s.isPlayerSlot === fromPlayer && matches(s, name));
      if (!source) break;
      const n = await moveStack(backend, cont, source, remaining);
      if (!n) break;
      moved[name] = (moved[name] || 0) + n;
      remaining -= n;
    }
  }
  return moved;
}
