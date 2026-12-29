/**
 * Shared, data-driven digging tool selection.
 *
 * Vanilla and modded tool roles are derived from the session registry (item
 * metadata, block material speed tables and harvestTools), never from display
 * names or raw attack/rarity scores. A digging tool has to actually improve
 * the block's effective break rate; weapons are excluded unless the block's
 * own harvestTools explicitly require that weapon and no proper tool exists.
 */
import { normalizeItemName } from './items/data.ts';

const DIG_TOOL_KINDS: ReadonlySet<string> = new Set(['pickaxe', 'shovel', 'axe', 'hoe', 'shears']);
const WEAPON_KINDS: ReadonlySet<string> = new Set(['sword', 'shield']);

export interface ToolSelectionContext {
  registry?: unknown;
  moddedTools?: unknown;
}

export interface DigInventoryItem {
  name: string;
  count: number;
  type?: string | number;
  id?: string | number;
  slot?: number;
  maxDurability?: number;
  [key: string]: unknown;
}

export interface DigInventoryView {
  items: DigInventoryItem[];
  heldName: string;
  heldItem: DigInventoryItem | null;
}

export type DigToolItem = DigInventoryItem | { name: string | null };

export interface DigToolEntry {
  item: DigToolItem;
  name: string;
  id: unknown;
  kind: string | null;
  speed: number;
  canHarvest: boolean;
  rate: number;
  maxDurability: number;
  weapon: boolean;
}

export interface DigToolSelection {
  item: DigToolItem;
  name: string;
  kind: string | null;
  speed: number | null;
  canHarvest: boolean;
  rate: number;
  id?: unknown;
  maxDurability?: number;
  weapon?: boolean;
}

export interface DigToolPlan {
  selected: DigToolItem | null;
  selectedName: string | null;
  selectedKind: string | null;
  selectedSpeed: number | null;
  candidates: DigToolEntry[];
  heldName: string | null;
  heldKind: string | null;
  heldItem: DigInventoryItem | null;
  heldIsDurabilityTool: boolean;
  needsEquip: boolean;
  needsUnequip: boolean;
  missingHarvestTool: boolean;
}

export interface PlanDigToolInput {
  block?: unknown;
  inventory?: unknown;
  registry?: unknown;
  moddedTools?: unknown;
  held?: unknown;
  harvest?: boolean;
  preserveRequiredHeldWeapon?: boolean;
  serverDig?: {
    readonly preferredTool?: string | null;
    readonly itemSpeeds?: Record<string, number>;
  } | null;
}

function stringifyObject(value: object): string {
  const toStringValue: unknown = Reflect.get(value, 'toString');
  if (typeof toStringValue === 'function') {
    const text: unknown = toStringValue.call(value);
    if (typeof text === 'string') return text;
  }
  return Object.prototype.toString.call(value);
}

function stringOf(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'bigint':
    case 'undefined':
      return String(value);
    case 'symbol':
      return value.toString();
    case 'object':
    case 'function':
      return stringifyObject(value);
    default:
      return '';
  }
}

function truthyText(value: unknown): string {
  if (!value) return '';
  return stringOf(value);
}

function propertyKeyOf(value: unknown): string | symbol {
  if (typeof value === 'symbol') return value;
  return stringOf(value);
}

function lookup(container: unknown, key: unknown): unknown {
  if (container === null || container === undefined) return undefined;
  if (typeof container !== 'object' && typeof container !== 'function') return undefined;
  const result: unknown = Reflect.get(container, propertyKeyOf(key));
  return result;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function nonEmptyOrNull(value: string): string | null {
  if (value) return value;
  return null;
}

export function toolKindOf(itemName: unknown, { registry = null, moddedTools = null }: ToolSelectionContext = {}): string | null {
  const name = normalizeItemName(itemName);
  if (!name) return null;
  const modded = lookup(moddedTools, name);
  const moddedKind = lookup(modded, 'kind');
  if (moddedKind) return truthyText(moddedKind).toLowerCase();
  const def = lookup(lookup(registry, 'itemsByName'), name);
  const declared = lookup(lookup(def, 'tool'), 'kind') ?? lookup(def, 'toolKind') ?? lookup(def, 'tool_kind');
  if (declared) return truthyText(declared).toLowerCase();
  if (name === 'shears') return 'shears';
  const suffix = /_(pickaxe|shovel|axe|hoe|sword)$/.exec(name);
  return suffix?.[1] ?? null;
}

export function isDurabilityItem(item: unknown, ctx: ToolSelectionContext = {}): boolean {
  const name = normalizeItemName(typeof item === 'object' && item ? lookup(item, 'name') : item);
  if (!name) return false;
  if (toolKindOf(name, ctx)) return true;
  if (Number(lookup(item, 'maxDurability')) > 0) return true;
  const def = lookup(lookup(ctx.registry, 'itemsByName'), name);
  return Number(lookup(def, 'maxDurability')) > 0;
}

function requiredHarvestTools(block: unknown): Record<string, unknown> | null {
  const tools = lookup(block, 'harvestTools');
  return tools && typeof tools === 'object' && Object.keys(tools).length ? (tools as Record<string, unknown>) : null;
}

function hasHarvestTool(required: Record<string, unknown> | null, itemId: unknown): boolean {
  if (!required) return true;
  if (itemId === undefined || itemId === null) return false;
  const direct = lookup(required, itemId);
  if (direct !== null && direct !== undefined) return Boolean(direct);
  return Boolean(lookup(required, stringOf(itemId)));
}

function materialKinds(material: unknown): Set<string> {
  const kinds = new Set<string>();
  for (const part of truthyText(material).split(';')) {
    const match = /^(?:mineable\/)?(pickaxe|shovel|axe|hoe)$/.exec(part.trim().toLowerCase());
    const kind = match?.[1];
    if (kind) kinds.add(kind);
  }
  return kinds;
}

export function digInventoryView(inventory: unknown, explicitHeld: unknown = null): DigInventoryView {
  const inventoryItems = lookup(inventory, 'items');
  const rawItems: readonly unknown[] = isUnknownArray(inventory)
    ? inventory
    : isUnknownArray(inventoryItems)
      ? inventoryItems
      : [];
  const byName = new Map<string, DigInventoryItem>();
  for (const rawItem of rawItems) {
    const name = normalizeItemName(lookup(rawItem, 'name'));
    const rawCount = lookup(rawItem, 'count');
    const count = rawCount === undefined ? 1 : Number(rawCount);
    if (!name || !Number.isFinite(count) || count <= 0) continue;
    if (!byName.has(name)) {
      const base: Record<string, unknown> = rawItem && (typeof rawItem === 'object' || typeof rawItem === 'function')
        ? { ...(rawItem as Record<string, unknown>) }
        : {};
      byName.set(name, { ...base, name, count });
    }
  }
  if (!byName.size && inventory && !isUnknownArray(inventory)) {
    const counts = lookup(inventory, 'counts');
    if (counts && typeof counts === 'object') {
      for (const entry of Object.entries(counts)) {
        const rawName = entry[0];
        const rawCount: unknown = entry[1];
        const name = normalizeItemName(rawName);
        const count = Number(rawCount);
        if (name && Number.isFinite(count) && count > 0 && !byName.has(name)) {
          byName.set(name, { name, count });
        }
      }
    }
  }
  const items = [...byName.values()];
  const explicitHeldName: unknown = typeof explicitHeld === 'string' ? explicitHeld : lookup(explicitHeld, 'name');
  const heldRaw = explicitHeldName
    ?? lookup(lookup(inventory, 'mainHand'), 'name')
    ?? lookup(lookup(inventory, 'heldItem'), 'name')
    ?? lookup(lookup(inventory, 'held'), 'name')
    ?? lookup(lookup(inventory, 'selectedItem'), 'name')
    ?? '';
  let heldName = normalizeItemName(heldRaw);
  let heldItem = items.find((item) => item.name === heldName) ?? null;
  if (!heldName && !isUnknownArray(inventory) && rawItems.length) {
    const selectedSlot = lookup(inventory, 'selectedSlot');
    if (typeof selectedSlot === 'number' && Number.isInteger(selectedSlot)) {
      const selectedAbsSlot = 36 + selectedSlot;
      const selected = rawItems.find((item) => Number(lookup(item, 'slot')) === selectedAbsSlot);
      heldName = normalizeItemName(lookup(selected, 'name'));
      if (selected) {
        heldItem = items.find((item) => item.name === heldName) ?? null;
      } else {
        heldItem = null;
      }
    }
  }
  return { items, heldName, heldItem };
}

/**
 * Plan the hand equipment for one block dig.
 *
 * `harvest=true` is used for extraction: a block with harvestTools must use a
 * harvest-capable tool and returns `missingHarvestTool` when none is owned.
 * `harvest=false` is route/site clearing: the best beneficial proper tool is
 * used, otherwise the plan falls back to bare hand (`selected=null`) and asks
 * to switch off a held durability tool/weapon.
 * `preserveRequiredHeldWeapon` lets a low-level dig handler keep a weapon the
 * caller intentionally equipped for a block whose harvestTools includes it.
 */
export function planDigTool({
  block = null,
  inventory = null,
  registry = null,
  moddedTools = null,
  held = null,
  harvest = false,
  preserveRequiredHeldWeapon = false,
  serverDig = null,
}: PlanDigToolInput = {}): DigToolPlan {
  const ctx: ToolSelectionContext = { registry, moddedTools };
  const view = digInventoryView(inventory, held);
  const heldName = view.heldName;
  const heldKind = toolKindOf(heldName, ctx);
  const required = requiredHarvestTools(block);
  const blockMaterial = lookup(block, 'material');
  const materials = lookup(registry, 'materials');
  let materialSpeeds: unknown = null;
  if (materials && blockMaterial !== undefined) materialSpeeds = lookup(materials, blockMaterial);
  const kindsInMaterial = materialKinds(blockMaterial);
  const blockKnown = Boolean(block) && (Boolean(materialSpeeds) || Boolean(required) || kindsInMaterial.size > 0);
  const bareRate = 1 / (required ? 100 : 30);

  const candidates: DigToolEntry[] = [];
  const weapons: DigToolEntry[] = [];
  for (const item of view.items) {
    const name = normalizeItemName(item.name);
    const def = lookup(lookup(registry, 'itemsByName'), name) ?? null;
    const id = lookup(def, 'id') ?? item.type ?? item.id;
    const kind = toolKindOf(name, ctx);
    const meta = lookup(moddedTools, name);
    const canHarvest = required ? hasHarvestTool(required, id) : true;
    let speed = 0;
    const srvPref = serverDig?.preferredTool ?? null;
    const serverPreferredMismatch = srvPref !== null
      && ['pickaxe', 'shovel', 'axe', 'hoe'].includes(srvPref)
      && kind !== srvPref
      && !(required && canHarvest);
    const offPreferredKind = serverPreferredMismatch
      || (kind !== null && kindsInMaterial.size > 0 && !kindsInMaterial.has(kind) && !(required && canHarvest));
    if (materialSpeeds && id !== undefined && !offPreferredKind) {
      const raw = Number(lookup(materialSpeeds, id));
      if (Number.isFinite(raw) && raw > 0) speed = raw;
    }
    const metaSpeed = Number(lookup(meta, 'speed'));
    if (!speed && kind && meta && metaSpeed > 0
      && (DIG_TOOL_KINDS.has(kind) || Boolean(required && canHarvest))
      && (kindsInMaterial.has(kind) || kindsInMaterial.size === 0 || Boolean(required && canHarvest))) {
      speed = metaSpeed;
    }
    if (!speed && required && canHarvest && kind && (DIG_TOOL_KINDS.has(kind) || WEAPON_KINDS.has(kind))) speed = 1;
    if (!offPreferredKind && serverDig?.itemSpeeds) {
      const srvSpeed = Number(serverDig.itemSpeeds[name]);
      if (Number.isFinite(srvSpeed) && srvSpeed > 0) speed = srvSpeed;
    }
    if (!speed) continue;

    const entry: DigToolEntry = {
      item,
      name,
      id,
      kind,
      speed,
      canHarvest,
      rate: speed / (canHarvest ? 30 : 100),
      maxDurability: Number(lookup(def, 'maxDurability') ?? item.maxDurability ?? 0),
      weapon: kind !== null && WEAPON_KINDS.has(kind),
    };
    if (entry.weapon) {
      weapons.push(entry);
      continue;
    }
    // Unclassified items only qualify when the material table itself gives
    // them a real digging speed; known dig tool kinds must also be effective.
    if (!kind || !DIG_TOOL_KINDS.has(kind)) {
      if (!(entry.speed > 1) || !(entry.rate > bareRate + 1e-9)) continue;
    }
    if (harvest) {
      if (required && !canHarvest) continue;
      if (!required && !(entry.speed > 1)) continue;
    } else if (!(entry.rate > bareRate + 1e-9)) {
      continue;
    }
    candidates.push(entry);
  }

  const rank = (a: DigToolEntry, b: DigToolEntry): number => (b.rate - a.rate)
    || (Number(b.canHarvest) - Number(a.canHarvest))
    || (b.speed - a.speed)
    || (b.maxDurability - a.maxDurability)
    || a.name.localeCompare(b.name);
  candidates.sort(rank);

  let selected: DigToolSelection | null = null;
  if (candidates.length) {
    if (!harvest) {
      // Retain an already adequate clearing tool; a weapon can never enter
      // this candidate set, so it cannot be preserved by accident.
      selected = candidates.find((c) => c.name === heldName) ?? candidates[0] ?? null;
    } else {
      selected = candidates[0] ?? null;
    }
  } else {
    const usableWeapons = weapons.filter((entry) => Boolean(required && entry.canHarvest)).sort(rank);
    if (usableWeapons.length) {
      if (harvest) selected = usableWeapons[0] ?? null;
      else if (preserveRequiredHeldWeapon) selected = usableWeapons.find((entry) => entry.name === heldName) ?? null;
    }
  }

  // Registry data can be incomplete for modded blocks/materials. Keep a
  // non-weapon tool that fits the material class (or when the material is
  // unknown) instead of stripping it merely because no speed table entry
  // exists; never extend this to swords/shields.
  const heldEntry = view.items.find((item) => item.name === heldName) ?? null;
  const heldDef = lookup(lookup(registry, 'itemsByName'), heldName) ?? null;
  const heldId = heldEntry?.id ?? heldEntry?.type ?? lookup(heldDef, 'id');
  const heldCanHarvest = required ? hasHarvestTool(required, heldId) : null;
  const heldIsNonWeaponDigger = heldKind !== null && DIG_TOOL_KINDS.has(heldKind) && !WEAPON_KINDS.has(heldKind);
  const heldFitsContext = heldIsNonWeaponDigger && Boolean(blockMaterial)
    && (!blockKnown || kindsInMaterial.has(heldKind) || Boolean(required && heldCanHarvest));
  if (!selected && !harvest && heldFitsContext && heldName) {
    selected = {
      item: heldEntry ?? { name: heldName },
      name: heldName,
      kind: heldKind,
      speed: null,
      canHarvest: heldCanHarvest ?? true,
      rate: bareRate,
    };
  }

  const selectedName = selected?.name ?? null;
  const selectedItem = selected
    ? (view.items.find((item) => item.name === selectedName) ?? selected.item)
    : null;
  return {
    selected: selectedItem,
    selectedName,
    selectedKind: selected?.kind ?? null,
    selectedSpeed: selected?.speed ?? null,
    candidates,
    heldName: nonEmptyOrNull(heldName),
    heldKind,
    heldItem: view.heldItem,
    heldIsDurabilityTool: Boolean(heldName) && isDurabilityItem(view.heldItem ?? { name: heldName }, ctx),
    needsEquip: Boolean(selectedName && selectedName !== heldName),
    needsUnequip: !selectedName && Boolean(heldName) && isDurabilityItem(view.heldItem ?? { name: heldName }, ctx),
    missingHarvestTool: Boolean(harvest && required && !selectedName),
  };
}
