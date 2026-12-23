/**
 * Shared, data-driven digging tool selection.
 *
 * Vanilla and modded tool roles are derived from the session registry (item
 * metadata, block material speed tables and harvestTools), never from display
 * names or raw attack/rarity scores. A digging tool has to actually improve
 * the block's effective break rate; weapons are excluded unless the block's
 * own harvestTools explicitly require that weapon and no proper tool exists.
 */
import { normalizeItemName } from './smelting-data.js';

const DIG_TOOL_KINDS = new Set(['pickaxe', 'shovel', 'axe', 'hoe', 'shears']);
const WEAPON_KINDS = new Set(['sword', 'shield']);

export function toolKindOf(itemName, { registry = null, moddedTools = null } = {}) {
  const name = normalizeItemName(itemName);
  if (!name) return null;
  const modded = moddedTools?.[name];
  if (modded?.kind) return String(modded.kind).toLowerCase();
  const def = registry?.itemsByName?.[name];
  const declared = def?.tool?.kind ?? def?.toolKind ?? def?.tool_kind;
  if (declared) return String(declared).toLowerCase();
  if (name === 'shears') return 'shears';
  const suffix = name.match(/_(pickaxe|shovel|axe|hoe|sword)$/);
  return suffix ? suffix[1] : null;
}

export function isDurabilityItem(item, ctx = {}) {
  const name = normalizeItemName(typeof item === 'object' && item ? item.name : item);
  if (!name) return false;
  if (toolKindOf(name, ctx)) return true;
  if (Number(item?.maxDurability) > 0) return true;
  const def = ctx.registry?.itemsByName?.[name];
  return Number(def?.maxDurability) > 0;
}

function requiredHarvestTools(block) {
  const tools = block?.harvestTools;
  return tools && typeof tools === 'object' && Object.keys(tools).length ? tools : null;
}

function hasHarvestTool(required, itemId) {
  if (!required) return true;
  if (itemId === undefined || itemId === null) return false;
  return Boolean(required[itemId] ?? required[String(itemId)]);
}

function materialKinds(material) {
  const kinds = new Set();
  for (const part of String(material || '').split(';')) {
    const match = part.trim().toLowerCase().match(/^(?:mineable\/)?(pickaxe|shovel|axe|hoe)$/);
    if (match) kinds.add(match[1]);
  }
  return kinds;
}

export function digInventoryView(inventory, explicitHeld = null) {
  const rawItems = Array.isArray(inventory) ? inventory : (Array.isArray(inventory?.items) ? inventory.items : []);
  const byName = new Map();
  for (const item of rawItems) {
    const name = normalizeItemName(item?.name);
    const count = item?.count === undefined ? 1 : Number(item.count);
    if (!name || !Number.isFinite(count) || count <= 0) continue;
    if (!byName.has(name)) byName.set(name, { ...item, name, count });
  }
  if (!byName.size && inventory && !Array.isArray(inventory) && inventory.counts && typeof inventory.counts === 'object') {
    for (const [rawName, rawCount] of Object.entries(inventory.counts)) {
      const name = normalizeItemName(rawName);
      const count = Number(rawCount);
      if (name && Number.isFinite(count) && count > 0 && !byName.has(name)) byName.set(name, { name, count });
    }
  }
  const items = [...byName.values()];
  let heldName = normalizeItemName(
    (typeof explicitHeld === 'string' ? explicitHeld : explicitHeld?.name)
    ?? inventory?.mainHand?.name ?? inventory?.heldItem?.name ?? inventory?.held?.name ?? inventory?.selectedItem?.name ?? '',
  );
  let heldItem = items.find((item) => item.name === heldName) || null;
  if (!heldName && !Array.isArray(inventory) && Number.isInteger(inventory?.selectedSlot) && rawItems.length) {
    const selectedAbsSlot = 36 + inventory.selectedSlot;
    const selected = rawItems.find((item) => Number(item?.slot) === selectedAbsSlot);
    heldName = normalizeItemName(selected?.name);
    heldItem = selected ? items.find((item) => item.name === heldName) || null : null;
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
} = {}) {
  const ctx = { registry, moddedTools };
  const view = digInventoryView(inventory, held);
  const heldName = view.heldName || '';
  const heldKind = toolKindOf(heldName, ctx);
  const required = requiredHarvestTools(block);
  const materialSpeeds = registry?.materials && block?.material !== undefined ? registry.materials?.[block.material] : null;
  const kindsInMaterial = materialKinds(block?.material);
  const blockKnown = Boolean(block && (materialSpeeds || required || kindsInMaterial.size));
  const bareRate = 1 / (required ? 100 : 30);

  const candidates = [];
  const weapons = [];
  for (const item of view.items) {
    const name = normalizeItemName(item.name);
    const def = registry?.itemsByName?.[name] || null;
    const id = def?.id ?? item.type ?? item.id;
    const kind = toolKindOf(name, ctx);
    const meta = moddedTools?.[name] || null;
    const canHarvest = required ? hasHarvestTool(required, id) : true;
    let speed = 0;
    if (materialSpeeds && id !== undefined && id !== null) {
      const raw = Number(materialSpeeds[id] ?? materialSpeeds[String(id)]);
      if (Number.isFinite(raw) && raw > 0) speed = raw;
    }
    if (!speed && kind && meta && Number(meta.speed) > 0
      && (DIG_TOOL_KINDS.has(kind) || Boolean(required && canHarvest))
      && (kindsInMaterial.has(kind) || kindsInMaterial.size === 0 || Boolean(required && canHarvest))) {
      speed = Number(meta.speed);
    }
    if (!speed && required && canHarvest && kind && (DIG_TOOL_KINDS.has(kind) || WEAPON_KINDS.has(kind))) speed = 1;
    if (!speed) continue;

    const entry = {
      item,
      name,
      id,
      kind,
      speed,
      canHarvest,
      rate: speed / (canHarvest ? 30 : 100),
      maxDurability: Number(def?.maxDurability ?? item.maxDurability ?? 0),
      weapon: WEAPON_KINDS.has(kind),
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

  const rank = (a, b) => (b.rate - a.rate)
    || (Number(b.canHarvest) - Number(a.canHarvest))
    || (b.speed - a.speed)
    || (b.maxDurability - a.maxDurability)
    || a.name.localeCompare(b.name);
  candidates.sort(rank);

  let selected = null;
  if (candidates.length) {
    if (!harvest) {
      // Retain an already adequate clearing tool; a weapon can never enter
      // this candidate set, so it cannot be preserved by accident.
      selected = candidates.find((c) => c.name === heldName) || candidates[0];
    } else {
      selected = candidates[0];
    }
  } else {
    const usableWeapons = weapons.filter((entry) => Boolean(required && entry.canHarvest)).sort(rank);
    if (usableWeapons.length) {
      if (harvest) selected = usableWeapons[0];
      else if (preserveRequiredHeldWeapon) selected = usableWeapons.find((entry) => entry.name === heldName) || null;
    }
  }

  // Registry data can be incomplete for modded blocks/materials. Keep a
  // non-weapon tool that fits the material class (or when the material is
  // unknown) instead of stripping it merely because no speed table entry
  // exists; never extend this to swords/shields.
  const heldEntry = view.items.find((item) => item.name === heldName) || null;
  const heldDef = registry?.itemsByName?.[heldName] || null;
  const heldId = heldEntry?.id ?? heldEntry?.type ?? heldDef?.id;
  const heldCanHarvest = required ? hasHarvestTool(required, heldId) : null;
  const heldIsNonWeaponDigger = Boolean(heldKind && DIG_TOOL_KINDS.has(heldKind) && !WEAPON_KINDS.has(heldKind));
  const heldFitsContext = heldIsNonWeaponDigger && Boolean(block?.material)
    && (!blockKnown || kindsInMaterial.has(heldKind) || Boolean(required && heldCanHarvest));
  if (!selected && !harvest && heldFitsContext && heldName) {
    selected = {
      item: heldEntry || { name: heldName },
      name: heldName,
      kind: heldKind,
      speed: null,
      canHarvest: heldCanHarvest ?? true,
      rate: bareRate,
    };
  }

  const selectedName = selected?.name || null;
  const selectedItem = selected ? (view.items.find((item) => item.name === selectedName) || selected.item || { name: selectedName }) : null;
  return {
    selected: selectedItem,
    selectedName,
    selectedKind: selected?.kind || null,
    selectedSpeed: selected?.speed ?? null,
    candidates,
    heldName: heldName || null,
    heldKind,
    heldItem: view.heldItem,
    heldIsDurabilityTool: Boolean(heldName) && isDurabilityItem(view.heldItem || { name: heldName }, ctx),
    needsEquip: Boolean(selectedName && selectedName !== heldName),
    needsUnequip: !selectedName && Boolean(heldName) && isDurabilityItem(view.heldItem || { name: heldName }, ctx),
    missingHarvestTool: Boolean(harvest && required && !selectedName),
  };
}
