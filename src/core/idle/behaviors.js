/**
 * Layer B: Pluggable Behavior Registry (`BEHAVIOR_REGISTRY`).
 *
 * Data-driven building blocks that Worker-designed IdlePlans (and built-in
 * starter templates) compose with weights, cooldowns, and parameters.
 */
import { scopeFromAgent } from '../memory/scope.js';
import {
  BED_BLOCKS,
  FURNACE_BLOCKS,
  normalizeItemName,
  scoreEquipmentItem,
} from '../smelting-data.js';
import {
  isHazardBlockName,
  isOpenableBlock,
  isReplaceableBlock,
  isSolidSupportBlock,
} from '../block-taxonomy.js';
import { DEFAULT_GATHER_BLOCKS } from './presets.js';
import { runScript, runSequence } from '../skills/pipeline.js';
import { assessStructuralMaterial } from '../skills/build-presets.js';

function isOverworldDimension(dim) {
  if (!dim) return true;
  if (dim.includes('nether') || dim.includes('the_end') || dim === 'end') return false;
  return true;
}

export function bestPickaxeTier(inv) {
  let best = 0;
  for (const it of inv?.items || []) {
    const sc = scoreEquipmentItem(it.name, 'pickaxe');
    if (sc <= 0) continue;
    const name = normalizeItemName(it.name);
    let tier = 1;
    if (name.startsWith('netherite_') || name.startsWith('diamond_')) tier = 4;
    else if (name.startsWith('iron_')) tier = 3;
    else if (name.startsWith('stone_')) tier = 2;
    else if (name.startsWith('wooden_') || name.startsWith('golden_')) tier = 1;
    else if (sc >= 50) tier = 4;
    else if (sc >= 40) tier = 3;
    else if (sc >= 20) tier = 2;
    if (tier > best) best = tier;
  }
  return best;
}

export function requiredPickaxeTier(blockName) {
  const n = normalizeItemName(blockName);
  if (/_log$|_stem$|_wood$/.test(n)) return 0;
  if (/^(obsidian|crying_obsidian|ancient_debris)$/.test(n)) return 4;
  if (/^(deepslate_)?(gold|redstone|diamond|emerald)_ore$/.test(n)) return 3;
  if (/^(deepslate_)?(iron|copper|lapis)_ore$/.test(n)) return 2;
  if (/^(deepslate_)?coal_ore$|^nether_(quartz|gold)_ore$|^(stone|cobblestone|deepslate)$/.test(n)) return 1;
  if (/_ore$/.test(n)) return 1;
  return 0;
}

export const BEHAVIOR_REGISTRY = Object.freeze({
  self_defense: {
    id: 'self_defense',
    category: 'reactive',
    description: '遇怪自卫或护主迎击/拉扯（受击与靠近敌对实体）',
    defaultWeight: 5,
    defaultCooldownMs: 0,
    async run(ctx) {
      return await ctx.ctrl.reflexes.trySelfDefense(ctx.state, ctx.epoch, ctx.tickCtx);
    },
  },

  night_safety: {
    id: 'night_safety',
    category: 'reactive',
    description: '主人离线且夜间/雷暴时优先寻床或天然遮蔽（禁挖禁放）',
    defaultWeight: 5,
    defaultCooldownMs: 20000,
    async run(ctx, params = {}) {
      const { ctrl, state: st, epoch, tickCtx } = ctx;
      const entities = tickCtx
        ? await tickCtx.getEntities(48)
        : await ctrl.agent.backend.observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: 48, chatLimit: 0 })
          .then((obs) => (obs?.nearbyEntities?.entities || []))
          .catch(() => []);
      if (ctrl._isStale(epoch)) return false;
      const selfName = String(st?.username || '').toLowerCase();
      const ownerKey = String(params.target || ctrl.config.target || '').toLowerCase();
      const ownerOnline = entities.some((entity) => {
        if (!(entity?.player || entity?.type === 'player' || entity?.username)) return false;
        const name = String(entity.username || entity.name || '').toLowerCase();
        if (!name || name === selfName) return false;
        return ownerKey ? name === ownerKey : true;
      });
      if (ownerOnline) return false;
      ctrl._markActivity('night_safety');

      if (!ctrl._onCooldown('auto_sleep', 45000)) {
        const slept = await BEHAVIOR_REGISTRY.auto_sleep.run(ctx, params);
        if (slept || ctrl._isStale(epoch)) return slept;
      }

      const base = st?.blockPosition || (st?.position
        ? { x: Math.floor(st.position.x), y: Math.floor(st.position.y), z: Math.floor(st.position.z) }
        : null);
      if (!base || typeof ctrl.agent.backend?.blocksAt !== 'function') return false;
      const candidates = [];
      for (let radius = 0; radius <= 8; radius++) {
        for (let dx = -radius; dx <= radius; dx++) {
          for (let dz = -radius; dz <= radius; dz++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
            for (const dy of [-2, -1, 0, 1, 2]) {
              candidates.push({ x: base.x + dx, y: base.y + dy, z: base.z + dz, distance: Math.hypot(dx, dz) + Math.abs(dy) * 0.25 });
            }
          }
        }
      }
      candidates.sort((a, b) => a.distance - b.distance);
      const selected = candidates.slice(0, 600);
      const positions = [];
      for (const candidate of selected) {
        positions.push(
          { x: candidate.x, y: candidate.y - 1, z: candidate.z },
          { x: candidate.x, y: candidate.y, z: candidate.z },
          { x: candidate.x, y: candidate.y + 1, z: candidate.z },
          { x: candidate.x, y: candidate.y + 2, z: candidate.z },
        );
      }
      const res = await Promise.resolve(ctrl.agent.backend.blocksAt({ positions })).catch(() => null);
      if (ctrl._isStale(epoch)) return false;
      const blocks = res?.blocks || [];
      const isAirLike = (block) => !block || block.isAir || isReplaceableBlock(block) || block.solid === false || block.boundingBox === 'empty';
      const isPassable = (block) => isAirLike(block) && !isOpenableBlock(block) && !isHazardBlockName(block, { includeWater: true });
      const isSolidSafe = (block) => isSolidSupportBlock(block);
      let chosen = null;
      for (let i = 0; i + 3 < blocks.length; i += 4) {
        const candidate = selected[i / 4];
        const floor = blocks[i];
        const feet = blocks[i + 1];
        const head = blocks[i + 2];
        const roof = blocks[i + 3];
        if (!candidate || !isSolidSafe(floor) || !isPassable(feet) || !isPassable(head)) continue;
        // Loose soil/sand/foliage/snow/ice above the head is not a reliable roof.
        if (!isSolidSafe(roof) || !assessStructuralMaterial(roof?.name).suitable) continue;
        const localHazard = ctrl.agent.backend.nav?.findHazardNear?.({ x: candidate.x, y: candidate.y, z: candidate.z });
        if (localHazard) continue;
        chosen = candidate;
        break;
      }
      if (!chosen) return false;
      const current = st?.position;
      if (current && Math.hypot(current.x - (chosen.x + 0.5), current.z - (chosen.z + 0.5)) <= 1.5
        && Math.abs(current.y - chosen.y) <= 1.5) {
        ctrl._record('idle_cover_already_safe', { position: { x: chosen.x, y: chosen.y, z: chosen.z } });
        return true;
      }
      const gotoResult = await ctrl.agent.backend.goto({
        x: chosen.x,
        y: chosen.y,
        z: chosen.z,
        range: 1,
        requiredY: chosen.y,
        verticalTolerance: 1,
        timeoutMs: 12000,
        waitMs: 0,
        allowBreak: false,
        allowPlace: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      }).catch(() => null);
      const taskId = await ctrl._adoptIdleTask(gotoResult, epoch);
      if (taskId || (gotoResult && gotoResult.ok !== false && !ctrl._isStale(epoch))) {
        ctrl._record('idle_seek_cover', { position: { x: chosen.x, y: chosen.y, z: chosen.z }, taskId: taskId || null });
        return true;
      }
      return false;
    },
  },

  follow_player: {
    id: 'follow_player',
    category: 'reactive',
    description: '跟随指定玩家或最近在线玩家',
    defaultWeight: 4,
    defaultCooldownMs: 2000,
    async run(ctx, params = {}) {
      const { ctrl, state: st, epoch, tickCtx } = ctx;
      if (ctrl._onCooldown('follow_player', params.cooldownMs ?? 2000)) return false;
      const entities = tickCtx
        ? await tickCtx.getEntities(48)
        : await ctrl.agent.backend
          .observe({ includeBlocks: false, includeInventory: false, includeEntities: true, entityRadius: 48, chatLimit: 0 })
          .then((obs) => (obs?.nearbyEntities?.entities || []).slice().sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity)))
          .catch(() => []);

      const selfName = String(st?.username || '').toLowerCase();
      const targetName = params.target || ctrl.config.target;
      let match = null;
      if (targetName) {
        const key = String(targetName).toLowerCase();
        match = entities.find((e) => String(e.username || '').toLowerCase() === key || String(e.name || '').toLowerCase() === key);
      } else {
        match = entities.find((e) =>
          (e.player || e.type === 'player')
          && (e.username || e.name)
          && String(e.username || e.name).toLowerCase() !== selfName);
      }
      const stopDistance = Number(params.stopDistance) || ctrl.config.stopDistance;
      if (match && match.distance > stopDistance + 1.5 && match.position) {
        if (ctrl._isStale(epoch)) return false;
        ctrl._markActivity('follow_player');
        const res = await ctrl.agent.backend.goto({
          x: match.position.x,
          y: match.position.y,
          z: match.position.z,
          range: stopDistance,
          timeoutMs: 10000,
          waitMs: 0,
          allowBreak: false,
          allowPlace: false,
          scaffoldMin: 0,
          scaffoldBudgetMs: 0,
        }).catch(() => null);
        const taskId = await ctrl._adoptIdleTask(res, epoch);
        if (taskId || (res && res.ok !== false && !ctrl._isStale(epoch))) {
          ctrl._record('idle_follow', { target: match.username || match.name, distance: Math.round(match.distance * 10) / 10 });
          return true;
        }
      }
      return false;
    },
  },

  auto_sleep: {
    id: 'auto_sleep',
    category: 'chore',
    description: '主世界夜间或雷暴时自动找附近床睡觉',
    defaultWeight: 4,
    defaultCooldownMs: 45000,
    canRun(ctx) {
      const { state: st, dim } = ctx;
      const canSleepNow = st.time?.isDay === false || (typeof st.weather?.thunderState === 'number' && st.weather.thunderState > 0);
      return canSleepNow && !st.isSleeping && isOverworldDimension(dim);
    },
    async run(ctx, params = {}) {
      const { ctrl, epoch } = ctx;
      ctrl._markActivity('auto_sleep');
      const radius = Math.min(20, Number(params.radius) || Math.min(16, ctrl.config.radius));
      const found = await ctrl.agent.backend.findBlocks({ blocks: BED_BLOCKS, radius, maxCount: 2 }).catch(() => null);
      if (ctrl._isStale(epoch) || !found?.blocks?.length) return false;
      const res = await ctrl.agent.skills.world({ action: 'sleep', radius }).catch(() => null);
      if (res?.ok) {
        ctrl._record('idle_sleep', { bed: res.bed });
        return true;
      }
      return false;
    },
  },

  collect_drops: {
    id: 'collect_drops',
    category: 'chore',
    description: '拾取周边地面掉落物',
    defaultWeight: 3,
    defaultCooldownMs: 10000,
    async run(ctx, params = {}) {
      const { ctrl, state: st, anchor, epoch, tickCtx } = ctx;
      ctrl._markActivity('collect_drops');
      const inv = await tickCtx.getInventory();
      if (ctrl._isStale(epoch)) return false;
      if (inv && typeof inv.emptySlots === 'number' && inv.emptySlots <= 0) return false;

      const maxDist = Math.min(16, Number(params.radius) || Math.min(10, ctrl.config.radius));
      const entities = await tickCtx.getEntities(maxDist);
      if (ctrl._isStale(epoch)) return false;

      const botPos = st?.position || null;
      const drop = entities.find((e) => {
        if (!e.position || ctrl._isEntityBlacklisted(e.id)) return false;
        const n = String(e.name || '').toLowerCase();
        if (n !== 'item' && !e.itemName) return false;
        if ((e.distance ?? Infinity) > maxDist) return false;
        if (botPos && Math.abs(e.position.y - botPos.y) > 4) return false;
        if (anchor && Math.hypot(e.position.x - anchor.x, e.position.z - anchor.z) > ctrl.config.radius + 4) return false;
        return true;
      });
      if (!drop) return false;

      const prev = ctrl._dropAttempts.get(drop.id);
      const attempts = prev && (Date.now() - prev.lastAt < 30000) ? prev.count + 1 : 1;
      ctrl._dropAttempts.set(drop.id, { count: attempts, lastAt: Date.now() });
      if (attempts > 2) {
        ctrl._blacklistEntity(drop.id, 60000);
        return false;
      }

      const res = await ctrl.agent.backend.goto({
        x: drop.position.x,
        y: drop.position.y,
        z: drop.position.z,
        range: 1,
        timeoutMs: 5000,
        stuckMs: 2500,
        waitMs: 0,
        allowBreak: false,
        allowPlace: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      }).catch(() => null);
      const taskId = await ctrl._adoptIdleTask(res, epoch);
      if (taskId || (res && res.ok !== false && !ctrl._isStale(epoch))) {
        ctrl._record('idle_collect_drops', {
          dropId: drop.id,
          item: drop.itemName || drop.name,
          distance: Math.round((drop.distance ?? 0) * 10) / 10,
          ...(taskId ? { taskId } : {}),
        });
        return true;
      }
      ctrl._blacklistEntity(drop.id, 45000);
      return false;
    },
  },

  collect_furnace: {
    id: 'collect_furnace',
    category: 'chore',
    description: '收取附近熔炉/高炉/烟熏炉成品',
    defaultWeight: 2,
    defaultCooldownMs: 25000,
    async run(ctx, params = {}) {
      const { ctrl, epoch, tickCtx } = ctx;
      ctrl._markActivity('collect_furnace');
      const inv = await tickCtx.getInventory();
      if (ctrl._isStale(epoch)) return false;
      if (inv && typeof inv.emptySlots === 'number' && inv.emptySlots <= 0) return false;

      const radius = Math.min(20, Number(params.radius) || Math.min(12, ctrl.config.radius));
      const found = await ctrl.agent.backend.findBlocks({ blocks: FURNACE_BLOCKS, radius, maxCount: 6 }).catch(() => null);
      if (ctrl._isStale(epoch)) return false;
      const furnaces = (found?.blocks || []).filter((f) => !ctrl._isPosOnCooldown(f));
      if (!furnaces.length) return false;

      const f = furnaces[0];
      const col = await ctrl.agent.skills.smelt({ action: 'collect', x: f.x, y: f.y, z: f.z }).catch(() => null);
      if (col?.ok && Object.keys(col.collected || {}).length > 0) {
        ctrl._markPosCooldown(f, 20000);
        ctrl._record('idle_collect_furnace', { pos: { x: f.x, y: f.y, z: f.z }, collected: col.collected });
        return true;
      }
      ctrl._markPosCooldown(f, 60000);
      return false;
    },
  },

  tend_farm: {
    id: 'tend_farm',
    category: 'chore',
    description: '维护附近或已记忆的农田（收割成熟作物并自动补种，适配原版与模组作物）',
    defaultWeight: 3,
    defaultCooldownMs: 45000,
    async run(ctx, params = {}) {
      const { ctrl, state: st, epoch, tickCtx } = ctx;
      ctrl._markActivity('tend_farm');
      if (typeof ctrl.agent.backend?.navAction !== 'function') return false;
      const inv = await tickCtx.getInventory();
      if (ctrl._isStale(epoch)) return false;
      if (inv && typeof inv.emptySlots === 'number' && inv.emptySlots <= 1) return false;

      const radius = Math.min(32, Number(params.radius) || Math.max(16, ctrl.config.radius));
      // If WorldMemory has a remembered crop_farm and we are far from it, walk near it first
      let farmOrigin = params.origin || null;
      if (!farmOrigin) {
        const memory = ctrl.agent.memory;
        const opts = { scope: scopeFromAgent(ctrl.agent, st), limit: 16 };
        const farms = (memory?.findStructures?.(opts) ?? memory?.listStructures?.(opts) ?? [])
          .filter((s) => /farm/i.test(String(s?.preset || s?.kind || s?.name || '')));
        if (farms.length && st?.position) {
          farms.sort((a, b) => {
            const pa = a.origin || a.center || { x: 0, z: 0 };
            const pb = b.origin || b.center || { x: 0, z: 0 };
            return Math.hypot(pa.x - st.position.x, pa.z - st.position.z) - Math.hypot(pb.x - st.position.x, pb.z - st.position.z);
          });
          farmOrigin = farms[0]?.origin || farms[0]?.center || null;
        }
      }

      if (farmOrigin && st?.position && Math.hypot(farmOrigin.x - st.position.x, farmOrigin.z - st.position.z) > radius) {
        const goRes = await ctrl.agent.backend.goto({
          x: farmOrigin.x,
          y: farmOrigin.y,
          z: farmOrigin.z,
          range: Math.max(4, Math.floor(radius / 2)),
          timeoutMs: 15000,
          waitMs: 0,
          allowBreak: false,
          allowPlace: false,
          scaffoldMin: 0,
          scaffoldBudgetMs: 0,
        }).catch(() => null);
        const goTaskId = await ctrl._adoptIdleTask(goRes, epoch);
        if (goTaskId) {
          ctrl._record('idle_goto_farm', { origin: farmOrigin, taskId: goTaskId });
          return true;
        }
      }

      const res = await ctrl.agent.backend.navAction({
        action: 'farm',
        radius,
        replant: params.replant !== false,
        timeoutMs: 18000,
        waitMs: 0,
      }).catch(() => null);
      const taskId = await ctrl._adoptIdleTask(res, epoch);
      if (taskId || (res && res.ok !== false && (res.harvested > 0 || res.planted > 0))) {
        ctrl._record('idle_tend_farm', {
          radius,
          origin: farmOrigin || null,
          ...(taskId ? { taskId } : {}),
          ...(res?.harvested !== undefined ? { harvested: res.harvested } : {}),
        });
        return true;
      }
      return false;
    },
  },

  inspect_chest: {
    id: 'inspect_chest',
    category: 'chore',
    description: '盘点附近未记录箱子并写入 ChestMemory',
    defaultWeight: 1,
    defaultCooldownMs: 40000,
    async run(ctx, params = {}) {
      const { ctrl, epoch } = ctx;
      ctrl._markActivity('inspect_chest');
      const radius = Math.min(20, Number(params.radius) || Math.min(16, ctrl.config.radius));
      const scan = await ctrl.agent.skills.container({ action: 'scan', radius, maxCount: 8 }).catch(() => null);
      if (ctrl._isStale(epoch)) return false;
      const unindexed = (scan?.containers || []).find((c) => !c.indexed && !ctrl._isPosOnCooldown(c.pos));
      if (!unindexed) return false;

      const res = await ctrl.agent.skills.container({ action: 'inspect', x: unindexed.pos.x, y: unindexed.pos.y, z: unindexed.pos.z, timeoutMs: 12000 }).catch(() => null);
      if (res?.ok && (res.inspectedCount ?? 0) > 0) {
        ctrl._record('idle_inspect_chest', { pos: unindexed.pos, totalItems: res.inspected?.[0]?.totalItems ?? res.recorded?.totalItems ?? 0 });
        return true;
      }
      ctrl._markPosCooldown(unindexed.pos, 180000);
      return false;
    },
  },

  gather_nearby: {
    id: 'gather_nearby',
    category: 'ambient',
    description: '安全采集附近木材或露头矿石（自动按镐子等级过滤并避开建筑保护区）',
    defaultWeight: 2,
    defaultCooldownMs: 20000,
    async run(ctx, params = {}) {
      const { ctrl, epoch, tickCtx } = ctx;
      ctrl._markActivity('gather_nearby');
      if (typeof ctrl.agent.backend?.mine !== 'function' || typeof ctrl.agent.backend?.findBlocks !== 'function') return false;
      const inv = await tickCtx.getInventory();
      if (ctrl._isStale(epoch)) return false;
      const minFreeSlots = Number.isFinite(Number(params.minFreeSlots)) ? Number(params.minFreeSlots) : 3;
      if (inv && typeof inv.emptySlots === 'number' && inv.emptySlots <= minFreeSlots) return false;

      const pickTier = inv ? bestPickaxeTier(inv) : 4;
      const rawBlocks = Array.isArray(params.blocks) && params.blocks.length
        ? params.blocks.map((b) => String(b).trim().toLowerCase()).filter(Boolean)
        : (Array.isArray(ctrl.config.gatherBlocks) && ctrl.config.gatherBlocks.length ? ctrl.config.gatherBlocks : DEFAULT_GATHER_BLOCKS);
      const harvestableBlocks = rawBlocks.filter((b) => requiredPickaxeTier(b) <= pickTier);
      if (!harvestableBlocks.length) return false;

      const radius = Math.min(24, Number(params.radius) || Math.min(14, ctrl.config.radius));
      const found = await ctrl.agent.backend.findBlocks({ blocks: harvestableBlocks, radius, maxCount: 6 }).catch(() => null);
      if (ctrl._isStale(epoch) || !found?.blocks?.length) return false;

      const uniqueFound = [...new Set(found.blocks.map((b) => b.name).filter(Boolean))];
      const count = Math.max(1, Math.min(6, Number(params.maxPerRun) || 1));
      const res = await ctrl.agent.backend.mine({
        blocks: uniqueFound,
        count,
        radius,
        legitMine: true,
        timeoutMs: 12000,
        waitMs: 0,
        collect: true,
      }).catch(() => null);
      const taskId = await ctrl._adoptIdleTask(res, epoch);
      if (taskId) {
        ctrl._record('idle_gather_nearby', { block: uniqueFound[0], blocks: uniqueFound, count, taskId });
        return true;
      }
      return false;
    },
  },

  explore: {
    id: 'explore',
    category: 'ambient',
    description: '围绕锚点按扇区轮换向外探索周边安全地表区域',
    defaultWeight: 1,
    defaultCooldownMs: 18000,
    async run(ctx, params = {}) {
      const { ctrl, state: st, anchor, epoch } = ctx;
      ctrl._markActivity('explore');
      const center = anchor || st?.position;
      if (!center) return false;
      const botPos = st?.position || center;
      const exploreRadius = Math.min(64, Math.max(12, Number(params.radius) || Math.max(24, ctrl.config.radius)));

      // Rotate across 8 compass sectors so exploration expands smoothly instead of oscillating
      const sector = (ctrl._exploreSector = ((ctrl._exploreSector ?? -1) + 1) % 8);
      const angle = (sector * Math.PI) / 4 + (Math.random() - 0.5) * 0.35;
      const dist = Math.max(8, Math.min(exploreRadius, 10 + Math.random() * (exploreRadius * 0.55)));
      const tx = Math.round(center.x + Math.cos(angle) * dist);
      const tz = Math.round(center.z + Math.sin(angle) * dist);
      if (Math.hypot(tx - botPos.x, tz - botPos.z) < 4) return false;
      if (ctrl.agent.backend.nav?.findHazardNear?.({ x: tx, y: Math.floor(botPos.y ?? center.y ?? 64), z: tz })) return false;

      if (ctrl._isStale(epoch)) return false;
      const res = await ctrl.agent.backend.goto({
        x: tx,
        z: tz,
        goal: 'xz',
        range: 3,
        timeoutMs: 14000,
        waitMs: 0,
        allowBreak: false,
        allowPlace: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      }).catch(() => null);
      const taskId = await ctrl._adoptIdleTask(res, epoch);
      if (taskId || (res && res.ok !== false && !ctrl._isStale(epoch))) {
        ctrl._record('idle_explore', { sector, target: { x: tx, z: tz }, radius: exploreRadius });
        return true;
      }
      return false;
    },
  },

  wander: {
    id: 'wander',
    category: 'ambient',
    description: '在锚点安全半径内小范围轻松漫步',
    defaultWeight: 1,
    defaultCooldownMs: 9000,
    async run(ctx, params = {}) {
      const { ctrl, state: st, anchor, epoch } = ctx;
      ctrl._markActivity('wander');
      const center = anchor || st?.position;
      if (!center) return false;
      const botPos = st?.position || center;
      const radius = Math.min(48, Number(params.radius) || ctrl.config.radius);
      const maxOffset = Math.min(8, Math.max(2, radius * 0.6));

      const candidates = [];
      for (let i = 0; i < 4; i++) {
        const angle = Math.random() * Math.PI * 2;
        const dist = 2 + Math.random() * maxOffset;
        const tx = Math.round(center.x + Math.cos(angle) * dist);
        const tz = Math.round(center.z + Math.sin(angle) * dist);
        if (Math.hypot(tx - botPos.x, tz - botPos.z) < 2) continue;
        if (anchor && Math.hypot(tx - anchor.x, tz - anchor.z) > radius) continue;
        candidates.push({ x: tx, z: tz });
      }
      if (!candidates.length) return false;

      let chosen = candidates[0];
      if (typeof ctrl.agent.backend?.blocksAt === 'function' && Number.isFinite(botPos.y)) {
        const y = Math.floor(botPos.y);
        const probes = [];
        for (const c of candidates) {
          probes.push({ x: c.x, y, z: c.z }, { x: c.x, y: y - 1, z: c.z });
        }
        const res = await Promise.resolve().then(() => ctrl.agent.backend.blocksAt({ positions: probes })).catch(() => null);
        if (ctrl._isStale(epoch)) return false;
        const blocks = res?.blocks || [];
        if (blocks.length === probes.length) {
          const safe = candidates.find((c, idx) => {
            const feet = blocks[idx * 2];
            const floor = blocks[idx * 2 + 1];
            if (isHazardBlockName(feet, { includeWater: true }) || isHazardBlockName(floor, { includeWater: true })) return false;
            if (ctrl.agent.backend.nav?.findHazardNear?.({ x: c.x, y, z: c.z })) return false;
            return true;
          });
          if (!safe) return false;
          chosen = safe;
        }
      }

      if (ctrl._isStale(epoch)) return false;
      const res = await ctrl.agent.backend.goto({
        x: chosen.x,
        z: chosen.z,
        goal: 'xz',
        range: 2,
        timeoutMs: 8000,
        waitMs: 0,
        allowBreak: false,
        allowPlace: false,
        scaffoldMin: 0,
        scaffoldBudgetMs: 0,
      }).catch(() => null);
      const taskId = await ctrl._adoptIdleTask(res, epoch);
      if (taskId || (res && res.ok !== false && !ctrl._isStale(epoch))) {
        ctrl._record('idle_wander', { target: { x: chosen.x, z: chosen.z } });
        return true;
      }
      return false;
    },
  },

  look_around: {
    id: 'look_around',
    category: 'ambient',
    description: '自然转头观察附近玩家、生物或风景',
    defaultWeight: 1,
    defaultCooldownMs: 6000,
    async run(ctx) {
      const { ctrl, state: st, epoch, tickCtx } = ctx;
      ctrl._markActivity('look_around');
      if (typeof ctrl.agent.backend?.look !== 'function') return false;
      const entities = await tickCtx.getEntities(12);
      if (ctrl._isStale(epoch)) return false;

      const selfName = String(st?.username || '').toLowerCase();
      const candidates = entities.filter((e) => {
        if (!e.position) return false;
        const dist = e.distance ?? Infinity;
        if (dist < 1.5 || dist > 10) return false;
        if (e.username && String(e.username).toLowerCase() === selfName) return false;
        const n = String(e.name || '').toLowerCase();
        if (n === 'item' || e.itemName) return false;
        return true;
      });

      const interesting = candidates.find((e) => e.player || e.type === 'player') || candidates[0] || null;
      if (interesting) {
        await ctrl.agent.backend.look({ x: interesting.position.x, y: interesting.position.y + 1.2, z: interesting.position.z }).catch(() => {});
        ctrl._record('idle_look_at', { target: interesting.username || interesting.name, distance: Math.round((interesting.distance ?? 0) * 10) / 10 });
        return true;
      }
      const yaw = Math.round((Math.random() * 360 - 180) * 10) / 10;
      const pitch = Math.round((Math.random() * 24 - 12) * 10) / 10;
      await ctrl.agent.backend.look({ yaw, pitch }).catch(() => {});
      ctrl._record('idle_look_around', { yaw, pitch });
      return true;
    },
  },

  script: {
    id: 'script',
    category: 'ambient',
    description: 'AI 临时编写的沙盒 JS 脚本或步骤流水线（支持 params.persist=true / params.saveAs 持久化为可复用工具）',
    defaultWeight: 2,
    defaultCooldownMs: 25000,
    async run(ctx, params = {}) {
      const { ctrl, epoch } = ctx;
      const label = String(params.saveAs || params.name || 'inline').trim();
      ctrl._markActivity(`script:${label}`);
      const timeoutMs = Math.max(1000, Math.min(30000, Number(params.timeoutMs) || 12000));
      const maxCalls = Math.max(1, Math.min(40, Number(params.maxCalls) || 12));
      const runInside = typeof ctrl.agent._runAsIdleScript === 'function'
        ? (fn) => ctrl.agent._runAsIdleScript(fn)
        : (fn) => fn();

      ctrl._idleScriptRunning = true;
      try {
        let res = null;
        if (typeof params.code === 'string' && params.code.trim()) {
          res = await runInside(() => runScript(ctrl.agent, {
            code: params.code,
            params: params.args || params.params || {},
            timeoutMs,
            maxCalls,
          })).catch(() => null);
        } else if (Array.isArray(params.steps) && params.steps.length) {
          res = await runInside(() => runSequence(ctrl.agent, {
            steps: params.steps,
            waitMs: timeoutMs,
          })).catch(() => null);
        }
        if (ctrl._isStale(epoch)) return false;
        if (res && res.ok !== false) {
          ctrl._record('idle_script', { name: label, persisted: Boolean(params.persistedAs) });
          return true;
        }
        return false;
      } finally {
        ctrl._idleScriptRunning = false;
      }
    },
  },

  custom_tool: {
    id: 'custom_tool',
    category: 'ambient',
    description: '在闲置轮换中调用已持久化注册的自定义工具（params: { name, args }）',
    defaultWeight: 1,
    defaultCooldownMs: 30000,
    async run(ctx, params = {}) {
      const { ctrl, epoch } = ctx;
      const toolName = String(params.name || '').trim();
      if (!toolName || typeof ctrl.agent.runCustomTool !== 'function') return false;
      ctrl._markActivity(`custom_tool:${toolName}`);
      const runInside = typeof ctrl.agent._runAsIdleScript === 'function'
        ? (fn) => ctrl.agent._runAsIdleScript(fn)
        : (fn) => fn();
      ctrl._idleScriptRunning = true;
      try {
        const res = await runInside(() => ctrl.agent.runCustomTool(toolName, params.args || {})).catch(() => null);
        if (ctrl._isStale(epoch)) return false;
        if (res && res.ok !== false) {
          ctrl._record('idle_custom_tool', { name: toolName });
          return true;
        }
        return false;
      } finally {
        ctrl._idleScriptRunning = false;
      }
    },
  },
});

export function listBehaviors() {
  return Object.values(BEHAVIOR_REGISTRY).map((b) => ({
    id: b.id,
    category: b.category,
    description: b.description,
    defaultWeight: b.defaultWeight,
    defaultCooldownMs: b.defaultCooldownMs,
  }));
}
