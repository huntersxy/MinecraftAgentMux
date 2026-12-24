import { normalizeItemName } from '../smelting-data.js';

// A full player inventory (36 stacks of 64). Craft and drop requests use deltas.
export const MAX_INVENTORY_COUNT = 36 * 64;

export function blocksList(res) {
  return Array.isArray(res) ? res : (res?.blocks || []);
}

export function inventoryCountOf(inv, itemName) {
  if (!inv) return null;
  if (inv.counts && typeof inv.counts === 'object') {
    const count = Number(inv.counts[itemName] || 0);
    return Number.isFinite(count) ? count : 0;
  }
  if (Array.isArray(inv.items)) {
    let seen = false;
    let total = 0;
    for (const item of inv.items) {
      if (normalizeItemName(item?.name || '') !== itemName) continue;
      seen = true;
      total += Number(item.count) || 0;
    }
    if (seen) return total;
  }
  return null;
}
