import type { PresetCategoryManifest, PresetManifest } from './preset-types.ts';

export const SURVIVAL_CATEGORY: PresetCategoryManifest = {
  category: 'survival', toolName: 'mc_survival', title: 'Scripted survival',
  summary: 'Prefer a single script for multi-step work. Built-ins: mc_survival_escape_to_shore (bounded water rescue, confirmed air and dry shore), mc_survival_chop_tree (fells vanilla & modded tall trees, auto-pillars up for high logs, cleans up scaffold and collects drops), mc_survival_iron (gathers iron), mc_survival_mine_shaft (excavates deep mine shaft in marked mine zone). Or pass {script:"async mc => { ... }"}. Check progress with {action:"status",taskId}.',
  defaultFlow: [
    { title: 'Check supplies', detail: 'Reuse tools or gather wood and craft a pickaxe.', tools: ['mc_inventory', 'mc_craft'] },
    { title: 'Mine', detail: 'Locate a vein, approach, dig and count collected drops.', tools: ['mc_observe', 'mc_goto', 'mc_dig'] },
  ],
  usage: ['mc_survival({preset:"mc_survival_escape_to_shore"}) leaves water using observed terrain; inspect result.escaped.', 'mc_survival({preset:"mc_survival_iron",args:{ironCount:64},background:true})',
    'mc_survival({action:"status",taskId}) returns the latest task. Stop with mc_stop({taskId}).'],
  customGuide: [
    'Pass script as an async JavaScript function expression. Use await mc.inventory({}), mc.observe({action:"blocks",blockTypes:["stone"]}), mc.goto({target,...}), mc.dig({target}), mc.craft({item,mode:"execute"}).',
    'Check ok:false as well as exceptions. Verify the final inventory. For reuse, save a sandbox manifest with the same source via action save.',
  ],
  configSchema: { type: 'object', properties: {}, additionalProperties: false }, configDefaults: {},
  allowInlineScript: true,
  supportsBackground: true,
  api: [
    { name: 'mc_inventory', summary: 'Read counts, equip or eat.' },
    { name: 'mc_status', summary: 'Read session status.' },
    { name: 'mc_observe', summary: 'Inspect state, entities and nearbyBlocks.nearest.' },
    { name: 'mc_goto', summary: 'Walk to a target and wait for arrival.' },
    { name: 'mc_follow', summary: 'Follow a player or entity.' },
    { name: 'mc_dig', summary: 'Break one block.' },
    { name: 'mc_attack', summary: 'Attack a hostile entity or mob.' },
    { name: 'mc_search', summary: 'Find items stored in nearby containers (returns result ids for mc_get; does not look up crafting recipes).' },
    { name: 'mc_get', summary: 'Retrieve an item from nearby storage or drops.' },
    { name: 'mc_screen', summary: 'Inspect open GUI screens and slots.' },
    { name: 'mc_click', summary: 'Click a slot in an open GUI screen.' },
    { name: 'mc_craft', summary: 'Plan or execute a recipe.' },
    { name: 'mc_smelt', summary: 'Use a furnace.' },
    { name: 'mc_use', summary: 'Use held item or interact.' },
    { name: 'mc_look', summary: 'Aim.' },
    { name: 'mc_move', summary: 'Make a short local movement.' },
    { name: 'mc_wait', summary: 'Wait for game ticks.' },
    { name: 'mc_zone', summary: 'List, mark, check zones and get deep mine shaft plans.' },
    { name: 'mc_memory', summary: 'Recall cross-session world facts and lessons, or persist verified experience.' },
  ],
};

// This is the same source a Worker can inspect, adapt and run through the script argument.
const source = `async (mc, params) => {
  const target = params.ironCount;
  const logs = ['spruce','oak','birch','jungle','acacia','dark_oak','mangrove','cherry'].map(t => t + '_log');
  const ores = ['iron_ore','deepslate_iron_ore'];
  const picks = ['netherite_pickaxe','diamond_pickaxe','iron_pickaxe','stone_pickaxe','wooden_pickaxe'];
  const pos = ({x,y,z}) => ({x,y,z});
  const key = p => [p.x,p.y,p.z].join(',');
  const blocked = new Set();
  let bag, stage = 'inventory';
  const count = item => bag.counts[item] || 0;
  const refresh = async () => {
    bag = await mc.inventory({action:'summary'});
    if (!bag.counts) throw Error('Cannot read inventory');
  };
  const check = r => {
    if (r && r.ok === false) throw Error(r.error?.message || r.message || r.reason || JSON.stringify(r).slice(0,300));
    return r;
  };
  const zoneAllowed = async p => {
    try {
      const res = await mc.zone({action:'check',position:{x:p.x,y:p.y,z:p.z},checkAction:'mine',blockName:p.block});
      return res?.allowed !== false;
    } catch { return true; }
  };
  const scan = async (blockTypes, center, radius = 16) => {
    const view = check(await mc.observe({action:'blocks', blockTypes, center, radius}));
    if (!view.nearbyBlocks) throw Error('Live block observations unavailable');
    if (view.state?.dead) throw Error('Bot is dead');
    const seen = new Set();
    const points = [];
    for (const entry of Array.isArray(view.nearbyBlocks.positions) ? view.nearbyBlocks.positions : []) {
      const pt = {block:entry.name,x:entry.x,y:entry.y,z:entry.z,distance:entry.distance};
      if (!seen.has(key(pt))) { seen.add(key(pt)); points.push(pt); }
    }
    for (const [block,p] of Object.entries(view.nearbyBlocks.nearest || {})) {
      const pt = {block,...p};
      if (!seen.has(key(pt))) { seen.add(key(pt)); points.push(pt); }
    }
    return {points:points.sort((a,b) => a.distance-b.distance), origin:view.nearbyBlocks.origin};
  };
  const firstAllowed = async (points, viable) => {
    for (const p of points) {
      if (!viable(p)) continue;
      if (await zoneAllowed(p)) return p;
      blocked.add(key(p));
    }
    return null;
  };
  const find = async names => {
    const {points,origin} = await scan(names);
    const viable = p => !blocked.has(key(p)) && !(p.x === origin.x && p.z === origin.z && p.y < origin.y);
    let point = await firstAllowed(points, viable);
    if (point && (names !== ores || point.distance <= 8)) return point;
    const {x,y,z} = origin;
    if (names === ores) {
      const candidates = [];
      for (const [dx,dz,dy] of [[0,0,0],[0,0,-12],[12,0,-12],[-12,0,-12],[0,12,-12],[0,-12,-12]]) {
        const area = await scan(names,{x:x+dx,y:y+dy,z:z+dz});
        for (const pt of area.points.filter(viable).slice(0,10)) {
          if (candidates.some(c => key(c) === key(pt)) || !(await zoneAllowed(pt))) continue;
          const near = await scan(['water','lava'],pos(pt),2);
          if (near.points.some(b => b.distance < 1.5)) continue;
          const score = Math.hypot(pt.x-x,pt.y-y,pt.z-z);
          candidates.push({...pt, score});
        }
      }
      if (candidates.length) return candidates.sort((a,b) => a.score - b.score)[0];
    }
    const levels = names === ores ? [20,5,-10] : [y];
    for (const level of levels) {
      for (const [dx,dz] of [[0,0],[12,0],[-12,0],[0,12],[0,-12],[16,16],[-16,-16]]) {
        if (level === y && !dx && !dz) continue;
        const other = await scan(names,{x:x+dx,y:level,z:z+dz});
        point = await firstAllowed(other.points, viable);
        if (point) return point;
      }
    }
    if (point) return point;
    throw Error('No reachable candidate in loaded search regions for ' + names.join(','));
  };
  const walk = async (p,range,allowBreak,allowPlace) => check(await mc.goto({
    target:{kind:'position',...pos(p)},range,allowBreak,allowPlace:Boolean(allowPlace),timeoutMs:25000
  }));
  const gather = async (names, progress, goal) => {
    let misses = 0;
    while (progress() < goal) {
      const p = await find(names);
      const before = progress();
      mc.log({stage,at:key(p),have:before,goal});
      let reason = 'drop not collected';
      try {
        if (names !== logs) {
          try { await walk(p,3.2,true,true); }
          catch (e) { mc.log({stage:'approach_retry',reason:e.message}); }
          await refresh();
          if (progress() < goal) {
            check(await mc.dig({target:{kind:'block',...pos(p)}}));
          }
          await mc.wait({ticks:6});
          try { await mc.get({from:'drops',radius:8,maxDrops:6}); } catch {}
        } else {
          if (p.distance > 2.5) await walk(p,2,false,true);
          await mc.dig({target:{kind:'block',...pos(p)}});
          await mc.wait({ticks:6});
        }
        await refresh();
        if (progress() === before) {
          const actual = await scan([p.block],pos(p),1);
          if (actual.points.some(q => key(q) === key(p))) {
            await walk(p,1.8,names !== logs,true);
            check(await mc.dig({target:{kind:'block',...pos(p)}}));
            try { await mc.get({from:'drops',radius:6,maxDrops:6}); } catch {}
          }
          await refresh();
        }
      } catch (e) {
        reason = e.message;
        if (['PRESET_CANCELLED','PRESET_BUDGET_EXCEEDED','INVENTORY_UNSYNCED'].includes(e.code)) throw e;
      }
      await refresh();
      if (progress() > before) misses = 0;
      else {
        blocked.add(key(p));
        mc.log({skipped:key(p),reason});
        if (++misses >= 18) throw Error('Mining stalled after 18 candidates; last: ' + reason);
      }
      if (names === ores && !picks.some(count) && progress() < goal) throw Error('Pickaxe depleted');
    }
  };
  const craft = async (item, amount = 1) => {
    stage = 'craft ' + item;
    const before = count(item);
    mc.log({stage,amount});
    const execute = () => mc.craft({item,count:amount,mode:'execute',strategy:'craft_direct',
      inspectChests:false,allowSubCraft:false,allowPlaceCraftingTable:true,searchRadius:8});
    let result;
    try { result = await execute(); }
    catch (e) {
      const reason = e.details?.reason || e.reason || '';
      if (reason !== 'LINE_OF_SIGHT_BLOCKED' && !String(e.message).includes('LINE_OF_SIGHT_BLOCKED')) throw e;
      const table = (await scan(['crafting_table'],undefined,8)).points[0];
      if (table) {
        try { await walk(table,1,false,true); } catch { mc.log('Cannot approach workstation'); }
      }
      await refresh();
      if (count(item) >= before + amount) return;
      try { result = await execute(); }
      catch (retry) {
        const r2 = retry.details?.reason || retry.reason || '';
        if (r2 !== 'LINE_OF_SIGHT_BLOCKED' && !String(retry.message).includes('LINE_OF_SIGHT_BLOCKED')) throw retry;
        await craft('crafting_table');
        stage = 'craft ' + item;
        result = await execute();
      }
    }
    await refresh();
    if (count(item) < before + amount) {
      check(result);
      throw Error('No verified output for ' + item);
    }
  };
  const equip = async item => {
    stage = 'equip ' + item;
    check(await mc.inventory({action:'equip',item}));
    await refresh();
    if (bag.mainHand?.name !== item) throw Error('Pickaxe not equipped: ' + item);
  };
  await refresh();
  const start = count('raw_iron');
  try {
    if (start < target && !picks.some(count)) {
      const needWoodPick = !count('wooden_pickaxe') && count('cobblestone') < 3;
      const needTable = !count('crafting_table') && !(await scan(['crafting_table'],undefined,6)).points.length;
      const needSticks = count('stick') < (needWoodPick ? 4 : 2);
      const planks = logs.map(log => log.replace('_log','_planks'));
      const sum = items => items.reduce((n,item) => n + count(item),0);
      const required = (needTable ? 4 : 0) + (needSticks ? 2 : 0) + (needWoodPick ? 3 : 0);
      stage = 'logs';
      await gather(logs, () => sum(logs), Math.ceil((required-sum(planks))/4));
      for (const log of logs) {
        if (sum(planks) >= required) break;
        if (count(log)) await craft(log.replace('_log','_planks'),4*Math.min(count(log),Math.ceil((required-sum(planks))/4)));
      }
      if (needSticks) await craft('stick',4);
      if (needTable) await craft('crafting_table');
      if (needWoodPick) await craft('wooden_pickaxe');
      if (count('cobblestone') < 3) {
        await equip('wooden_pickaxe');
        stage = 'cobblestone';
        await gather(['stone'], () => count('cobblestone'),3);
      }
      try { await craft('stone_pickaxe'); }
      catch (e) { mc.log({stage:'stone_pickaxe_skipped',reason:e.message}); }
    }
    if (count('raw_iron') < target) {
      const pick = picks.find(count);
      if (!pick) throw Error('No pickaxe available');
      await equip(pick);
      stage = 'mine_zone';
      try {
        const z = await mc.zone({ action: 'list', kind: 'mine' });
        const mine = Array.isArray(z?.zones) ? z.zones[0] : null;
        if (mine?.centroid) {
          mc.log({ stage: 'goto_mine_zone', zone: mine.label, at: key(mine.centroid) });
          await walk(mine.centroid, 3, false, true);
        }
      } catch {
        mc.log('Proceed with local zone-guarded mining');
      }
      stage = 'raw_iron';
      await gather(ores, () => count('raw_iron'),target);
    }
    await refresh();
    if (count('raw_iron') < target) throw Error('Inventory below target');
    return {target,rawIron:count('raw_iron'),gained:count('raw_iron')-start};
  } catch (e) {
    mc.log({stage,reason:e.message,rawIron:count('raw_iron'),target});
    throw e;
  }
}`;

export const SURVIVAL_IRON: PresetManifest = {
  id: 'mc_survival_iron', name: 'mc_survival_iron', category: 'survival', version: 1,
  description: 'Reach an inventory target of raw iron. Prefers marked mine zones, reuses supplies or gathers logs, makes tools and mines.',
  paramsSchema: {
    type: 'object', additionalProperties: false,
    properties: { ironCount: { type: 'integer', minimum: 1, maximum: 64, default: 64 } },
  },
  implementation: { kind: 'sandbox', language: 'javascript', apiVersion: 1, timeoutMs: 600000, maxSteps: 2500, source },
  source: 'builtin', enabled: true, createdAt: '2026-12-27T00:00:00.000Z', updatedAt: '2026-12-27T00:00:00.000Z',
};

const mineShaftSource = `async (mc, params) => {
  const maxSteps = Math.max(1, Math.min(32, Number(params.steps ?? 10)));
  const targetY = Number.isFinite(Number(params.targetY)) ? Math.floor(Number(params.targetY)) : undefined;
  const picks = ['netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'wooden_pickaxe'];
  const check = r => {
    if (r && r.ok === false) throw Error(r.error?.message || r.message || r.reason || JSON.stringify(r).slice(0, 260));
    return r;
  };
  const bag = check(await mc.inventory({ action: 'summary' }));
  const counts = bag.counts || {};
  const pick = picks.find(p => (counts[p] || 0) > 0);
  if (!pick) throw Error('No pickaxe in inventory for shaft mining');
  check(await mc.inventory({ action: 'equip', item: pick }));

  const zl = await mc.zone({ action: 'list', kind: 'mine' });
  const zone = (Array.isArray(zl?.zones) ? zl.zones : []).find(z => !params.zoneId || z.id === params.zoneId) || null;
  let zoneId = zone?.id || params.zoneId;

  // Ground the entry Y on the real surface block (zone bounds max.y can be sky).
  if (zone?.mineShaft?.entry && (zone.mineShaft.stepsDug || 0) === 0) {
    const e = zone.mineShaft.entry;
    const ex = Math.floor(e.x), ez = Math.floor(e.z);
    const groundScan = await mc.observe({ action: 'blocks', blockTypes: ['grass_block', 'dirt', 'stone', 'deepslate', 'cobblestone', 'sand'], bounds: { min: { x: ex, y: Math.max(-60, e.y - 32), z: ez }, max: { x: ex, y: Math.min(319, e.y + 4), z: ez } }, limit: 200 });
    const ys = (groundScan?.nearbyBlocks?.positions || []).filter(p => p.x === ex && p.z === ez).map(p => p.y);
    const groundY = ys.length ? Math.max(...ys) : Math.floor(e.y) - 8;
    const entry = { x: ex, y: groundY + 1, z: ez };
    if (entry.y !== Math.floor(e.y)) {
      await mc.zone({ action: 'update', zoneId, mineShaft: { entry, direction: zone.mineShaft.direction, style: zone.mineShaft.style, targetY: targetY ?? zone.mineShaft.targetY } });
    }
  }

  const planRes = check(await mc.zone({
    action: 'mining_plan',
    ...(zoneId ? { zoneId } : {}),
    maxSteps,
    ...(targetY !== undefined ? { targetY } : {}),
  }));
  const plan = planRes.plan;
  if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
    return {
      ok: true,
      zoneId: plan?.zoneId || zoneId || null,
      reachedTarget: true,
      currentY: plan?.currentY ?? null,
      targetY: plan?.targetY ?? targetY ?? null,
      stepsCompleted: 0,
    };
  }

  const walkLocal = async (p, bursts = 8) => {
    for (let i = 0; i < bursts; i++) {
      const st = await mc.observe({ action: 'state' });
      const pos = st?.position;
      if (!pos) return null;
      const dx = (p.x + 0.5) - pos.x, dz = (p.z + 0.5) - pos.z, dy = p.y - pos.y;
      const dist = Math.hypot(dx, dz);
      if (dist < 0.6 && Math.abs(dy) < 1.6) return pos;
      const descending = dy < -0.4;
      // Jumping on descent hops across staircase steps instead of stepping down.
      await mc.look({ yaw: Math.atan2(-dx, dz) * 180 / Math.PI, pitch: descending ? 18 : 0 });
      await mc.move({ forward: 1, jump: !descending, allowWater: true, ticks: descending ? 8 : (dist > 2 ? 10 : 5) });
    }
    const st = await mc.observe({ action: 'state' });
    return st?.position || null;
  };

  let stepsCompleted = 0;
  let lastY = plan.currentY;
  let lastStepsDug = plan.steps[0].stepIndex - 1;
  for (const step of plan.steps) {
    const xsH = step.digBlocks.map(b => b.x), ysH = step.digBlocks.map(b => b.y), zsH = step.digBlocks.map(b => b.z);
    const hBounds = { min: { x: Math.min(...xsH) - 1, y: Math.min(...ysH), z: Math.min(...zsH) - 1 }, max: { x: Math.max(...xsH) + 1, y: Math.max(...ysH), z: Math.max(...zsH) + 1 } };
    const hazards = await mc.observe({ action: 'blocks', blockTypes: ['lava', 'flowing_lava'], bounds: hBounds, limit: 200 });
    const nearestHazards = hazards?.nearbyBlocks?.nearest || {};
    if (Object.keys(nearestHazards).length > 0) {
      mc.log({ stage: 'hazard_stop', step: step.stepIndex, hazards: Object.keys(nearestHazards), at: step.nextPos });
      break;
    }
    const waterScan = await mc.observe({ action: 'blocks', blockTypes: ['water', 'flowing_water'], bounds: hBounds, limit: 200 });
    const waterPositions = waterScan?.nearbyBlocks?.positions || [];
    if (waterPositions.length > 0) {
      mc.log({ stage: 'water_ahead_stop', step: step.stepIndex, waterCount: waterPositions.length, at: step.nextPos });
      break;
    }
    const atStand = await walkLocal(step.standPos, 8);
    if (atStand && Math.hypot(atStand.x - step.standPos.x, atStand.z - step.standPos.z) > 1.4) {
      try { await mc.goto({ target: { kind: 'position', ...step.standPos }, range: 1.5, allowBreak: true, allowPlace: true, timeoutMs: 15000 }); } catch {}
    }
    // Batch-read non-air blocks so already-air steps/blocks are skipped cleanly.
    const xs = step.digBlocks.map(b => b.x), ys = step.digBlocks.map(b => b.y), zs = step.digBlocks.map(b => b.z);
    const box = await mc.observe({ action: 'blocks', bounds: { min: { x: Math.min(...xs), y: Math.min(...ys), z: Math.min(...zs) }, max: { x: Math.max(...xs), y: Math.max(...ys), z: Math.max(...zs) } }, limit: 500 });
    const nonAir = new Set((box?.nearbyBlocks?.positions || []).map(p => [p.x, p.y, p.z].join(',')));
    let failedBlocks = 0;
    for (const blk of step.digBlocks) {
      if (!nonAir.has([blk.x, blk.y, blk.z].join(','))) continue;
      try {
        await mc.dig({ target: { kind: 'block', x: blk.x, y: blk.y, z: blk.z } });
      } catch (err) {
        failedBlocks += 1;
        mc.log({ stage: 'skip_block', at: [blk.x, blk.y, blk.z], reason: err?.message || String(err) });
      }
    }
    const pos = await walkLocal(step.nextPos, 8);
    const nearNext = pos && Math.hypot(pos.x - step.nextPos.x, pos.z - step.nextPos.z) < 1.8 && Math.abs(pos.y - step.nextPos.y) < 2.2;
    if (!nearNext || failedBlocks > 1) {
      mc.log({ stage: 'step_incomplete', step: step.stepIndex, failedBlocks, pos });
      break;
    }
    stepsCompleted += 1;
    lastY = step.nextPos.y;
    lastStepsDug = step.stepIndex;
    await mc.zone({
      action: 'mining_plan',
      zoneId: plan.zoneId,
      maxSteps: 1,
      recordProgress: { currentY: lastY, stepsDug: lastStepsDug, ...(targetY !== undefined ? { targetY } : {}) },
    });
    mc.log({ stage: 'shaft_step', zoneId: plan.zoneId, stepIndex: lastStepsDug, currentY: lastY, targetY: plan.targetY });
  }
  return {
    ok: true,
    zoneId: plan.zoneId,
    zoneLabel: plan.zoneLabel,
    stepsCompleted,
    currentY: lastY,
    targetY: plan.targetY,
    reachedTarget: lastY <= plan.targetY,
  };
}`;

export const SURVIVAL_MINE_SHAFT: PresetManifest = {
  id: 'mc_survival_mine_shaft',
  name: 'mc_survival_mine_shaft',
  category: 'survival',
  version: 1,
  description: 'Continuously excavate an organized descending deep mine shaft inside a marked mine zone and persist shaft depth progress.',
  paramsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      zoneId: { type: 'string', minLength: 1, description: 'Optional marked mine zone id (defaults to nearest mine zone).' },
      steps: { type: 'integer', minimum: 1, maximum: 32, default: 10, description: 'Descending staircase steps to excavate in this run.' },
      targetY: { type: 'integer', minimum: -58, maximum: 319, description: 'Optional target depth Y override.' },
    },
  },
  implementation: { kind: 'sandbox', language: 'javascript', apiVersion: 1, timeoutMs: 600000, maxSteps: 2000, source: mineShaftSource },
  source: 'builtin',
  enabled: true,
  createdAt: '2026-12-28T00:00:00.000Z',
  updatedAt: '2026-12-28T00:00:00.000Z',
  tags: ['mining', 'shaft', 'zone'],
};

const chopTreeSource = `async (mc, params) => {
  const targetLogs = Math.max(1, Math.min(128, Number(params.logCount ?? 16)));
  const searchRadius = Math.max(6, Math.min(32, Number(params.radius ?? 24)));
  const cleanupScaffold = params.cleanupScaffold !== false;
  const maxPillarHeight = Math.max(1, Math.min(12, Number(params.maxPillarHeight ?? 8)));
  const filterBlock = typeof params.block === 'string' && params.block.trim() !== '' ? params.block.trim().toLowerCase() : null;
  const SCAFFOLD_CANDIDATES = [
    'dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack', 'stone', 'sandstone',
    'coarse_dirt', 'rooted_dirt', 'andesite', 'diorite', 'granite', 'tuff',
  ];
  const isLogName = name => {
    const n = String(name || '').toLowerCase();
    const short = n.includes(':') ? n.slice(n.indexOf(':') + 1) : n;
    if (short.startsWith('stripped_')) return false;
    return short.endsWith('_log') || short.endsWith('_stem');
  };
  const isLeafName = name => {
    const n = String(name || '').toLowerCase();
    return n.endsWith('_leaves') || n.endsWith('_wart_block') || n === 'shroomlight';
  };
  const keyOf = p => [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)].join(',');
  const check = r => {
    if (r && r.ok === false) throw Error(r.error?.message || r.message || r.reason || JSON.stringify(r).slice(0, 260));
    return r;
  };
  const readBag = async () => check(await mc.inventory({ action: 'summary' }));
  const totalLogsInBag = bag => {
    const counts = bag.counts || {};
    let total = 0;
    for (const [k, v] of Object.entries(counts)) {
      if (!isLogName(k)) continue;
      if (filterBlock && !k.toLowerCase().includes(filterBlock)) continue;
      total += Number(v) || 0;
    }
    return total;
  };
  const pickScaffold = bag => {
    const counts = bag.counts || {};
    for (const name of SCAFFOLD_CANDIDATES) {
      if ((counts[name] || 0) >= 1) return name;
    }
    for (const [k, v] of Object.entries(counts)) {
      if ((Number(v) || 0) >= 1 && k.endsWith('_planks')) return k;
    }
    return null;
  };
  const canMinePos = async (pos, blockName) => {
    try {
      const mineRes = await mc.zone({ action: 'check', checkAction: 'mine', position: pos, blockName });
      if (mineRes?.allowed === false) return false;
      const breakRes = await mc.zone({ action: 'check', checkAction: 'break', position: pos, blockName });
      if (breakRes?.allowed === false) return false;
      return true;
    } catch {
      return true;
    }
  };
  const getSelfPos = async () => {
    const st = await mc.observe({ action: 'state' });
    const p = st?.position || st?.state?.position;
    if (!p) throw Error('Player position unavailable');
    return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), rawY: p.y };
  };
  const findTreeLogsNear = async (center, radius) => {
    const obs = await mc.observe({ action: 'blocks', center, radius, limit: 120 });
    const nearest = obs?.nearbyBlocks?.nearest || {};
    const found = [];
    for (const [name, info] of Object.entries(nearest)) {
      if (!isLogName(name)) continue;
      if (filterBlock && !name.toLowerCase().includes(filterBlock)) continue;
      found.push({ name, x: Math.floor(info.x), y: Math.floor(info.y), z: Math.floor(info.z), distance: Number(info.distance) || 0 });
    }
    found.sort((a, b) => a.distance - b.distance);
    return found;
  };
  const scanColumnLogs = async (base, logName) => {
    const logs = [];
    const seen = new Set();
    for (const dy of [0, 3, 6, 9, 12, 15]) {
      const obs = await mc.observe({
        action: 'blocks',
        blockTypes: [logName],
        center: { x: base.x, y: base.y + dy, z: base.z },
        radius: 2,
      });
      const near = obs?.nearbyBlocks?.nearest?.[logName];
      if (!near) continue;
      const p = { x: Math.floor(near.x), y: Math.floor(near.y), z: Math.floor(near.z) };
      const k = keyOf(p);
      if (!seen.has(k) && p.y >= base.y - 1 && p.y <= base.y + 18) {
        seen.add(k);
        logs.push(p);
      }
    }
    logs.sort((a, b) => a.y - b.y);
    return logs;
  };

  let bag = await readBag();
  const startLogs = totalLogsInBag(bag);
  const goalLogs = startLogs + targetLogs;
  const skippedRoots = new Set();
  let treesChopped = 0;
  let pillaredMaxHeight = 0;

  for (let treeAttempt = 0; treeAttempt < 12 && totalLogsInBag(bag) < goalLogs; treeAttempt += 1) {
    const me = await getSelfPos();
    const candidates = await findTreeLogsNear(me, searchRadius);
    let root = null;
    for (const c of candidates) {
      if (skippedRoots.has(keyOf(c))) continue;
      if (!(await canMinePos(c, c.name))) {
        skippedRoots.add(keyOf(c));
        continue;
      }
      root = c;
      break;
    }
    if (!root) break;

    mc.log({ stage: 'approach_tree', log: root.name, at: keyOf(root), have: totalLogsInBag(bag) - startLogs, goal: targetLogs });
    const approachTarget = root.y > me.y + 2
      ? { x: root.x, y: me.y, z: root.z }
      : { x: root.x, y: root.y, z: root.z };
    try {
      await mc.goto({ target: { kind: 'position', ...approachTarget }, range: 2, allowBreak: false, timeoutMs: 20000 });
    } catch {
      skippedRoots.add(keyOf(root));
      continue;
    }

    const pillarBlocks = [];
    const chopped = new Set();
    let anyDugOnTree = false;

    const digIfLog = async pos => {
      if (!(await canMinePos(pos, root.name))) return false;
      try {
        const r = await mc.dig({ target: { kind: 'block', x: pos.x, y: pos.y, z: pos.z } });
        if (r && r.ok !== false) {
          chopped.add(keyOf(pos));
          anyDugOnTree = true;
          return true;
        }
      } catch {
        // Out of reach or occluded; handled by pillar-up below.
      }
      return false;
    };

    // 1) Chop reachable lower trunk logs first.
    let trunkLogs = await scanColumnLogs(root, root.name);
    for (const p of trunkLogs) {
      const cur = await getSelfPos();
      const eyeDist = Math.hypot(p.x - cur.x, p.y - (cur.y + 1.6), p.z - cur.z);
      if (eyeDist <= 4.3) {
        await digIfLog(p);
      }
    }

    // 2) Pillar up to reach remaining upper trunk logs!
    let remaining = (await scanColumnLogs(root, root.name)).filter(p => !chopped.has(keyOf(p)));
    if (remaining.length > 0) {
      // Ensure we have temporary scaffold blocks (craft 4 planks from 1 log if needed).
      bag = await readBag();
      let scaffold = pickScaffold(bag);
      if (!scaffold) {
        await mc.get({ from: 'drops', radius: 10 }).catch(() => null);
        bag = await readBag();
        scaffold = pickScaffold(bag);
        if (!scaffold) {
          const plankName = root.name.replace(/_(log|stem)$/, '_planks');
          if ((bag.counts?.[root.name] || 0) >= 1) {
            await mc.craft({ item: plankName, count: 4, mode: 'execute', strategy: 'craft_direct', allowSubCraft: false }).catch(() => null);
            bag = await readBag();
            scaffold = pickScaffold(bag);
          }
        }
      }

      if (scaffold) {
        // Step onto the base of the trunk (or stay right beside it) before pillaring up.
        try {
          await mc.goto({ target: { kind: 'position', x: root.x, y: root.y, z: root.z }, range: 0.6, allowBreak: false, timeoutMs: 8000 });
        } catch {
          // Stay at current adjacent footing if base is not directly standable.
        }

        for (let stepUp = 0; stepUp < maxPillarHeight && remaining.length > 0; stepUp += 1) {
          const cur = await getSelfPos();
          // Chop any logs already within reach from this elevation first.
          let dugHere = false;
          for (const p of remaining) {
            const eyeDist = Math.hypot(p.x - cur.x, p.y - (cur.y + 1.6), p.z - cur.z);
            if (eyeDist <= 4.3) {
              if (await digIfLog(p)) dugHere = true;
            }
          }
          remaining = (await scanColumnLogs(root, root.name)).filter(p => !chopped.has(keyOf(p)));
          if (remaining.length === 0) break;

          // Check if the lowest remaining log is still out of reach vertically.
          const lowestRem = remaining[0];
          if (lowestRem.y <= cur.y + 3 && dugHere) continue;

          // Clear leaves or logs directly above head (cur.y + 2) so jumping succeeds.
          const overheadPos = { x: cur.x, y: cur.y + 2, z: cur.z };
          const headCheck = await mc.observe({ action: 'blocks', center: overheadPos, radius: 1 });
          const overheadNames = Object.entries(headCheck?.nearbyBlocks?.nearest || {})
            .filter(([, info]) => Math.floor(info.x) === overheadPos.x && Math.floor(info.y) === overheadPos.y && Math.floor(info.z) === overheadPos.z)
            .map(([n]) => n);
          if (overheadNames.some(n => isLeafName(n) || isLogName(n))) {
            await mc.dig({ target: { kind: 'block', ...overheadPos } }).catch(() => null);
          }

          // Equip scaffold and jump-place directly underfoot!
          bag = await readBag();
          scaffold = pickScaffold(bag);
          if (!scaffold) break;
          await mc.inventory({ action: 'equip', item: scaffold, destination: 'hand' });
          const placeTarget = { x: cur.x, y: cur.y, z: cur.z };
          mc.log({ stage: 'pillar_up', height: pillarBlocks.length + 1, scaffold, at: keyOf(placeTarget) });
          try {
            await mc.use({ target: { kind: 'block', x: cur.x, y: cur.y - 1, z: cur.z, face: 'up' } });
          } catch {
            break;
          }
          const afterPos = await getSelfPos();
          if (afterPos.y > cur.y) {
            pillarBlocks.push(placeTarget);
            if (pillarBlocks.length > pillaredMaxHeight) pillaredMaxHeight = pillarBlocks.length;
          } else {
            break;
          }
        }

        // Chop any final reachable logs at the top of the pillar.
        const topPos = await getSelfPos();
        remaining = (await scanColumnLogs(root, root.name)).filter(p => !chopped.has(keyOf(p)));
        for (const p of remaining) {
          if (Math.hypot(p.x - topPos.x, p.y - (topPos.y + 1.6), p.z - topPos.z) <= 4.4) {
            await digIfLog(p);
          }
        }

        // 3) Safely descend by digging back down every temporary scaffold block placed!
        if (cleanupScaffold && pillarBlocks.length > 0) {
          mc.log({ stage: 'descend_cleanup', blocks: pillarBlocks.length });
          for (let i = pillarBlocks.length - 1; i >= 0; i -= 1) {
            const p = pillarBlocks[i];
            await mc.dig({ target: { kind: 'block', x: p.x, y: p.y, z: p.z } }).catch(() => null);
            await mc.wait({ ticks: 4 });
          }
        }
      }
    }

    // 4) Collect all fallen drops around the tree!
    await mc.wait({ ticks: 8 });
    await mc.get({ from: 'drops', radius: 14 }).catch(() => null);
    bag = await readBag();
    if (anyDugOnTree) treesChopped += 1;
    else skippedRoots.add(keyOf(root));
  }

  const finalLogs = totalLogsInBag(bag);
  return {
    ok: finalLogs > startLogs,
    gained: finalLogs - startLogs,
    totalLogs: finalLogs,
    targetLogs,
    treesChopped,
    pillaredMaxHeight,
  };
}`;

export const SURVIVAL_CHOP_TREE: PresetManifest = {
  id: 'mc_survival_chop_tree',
  name: 'mc_survival_chop_tree',
  category: 'survival',
  version: 1,
  description: 'Fell vanilla or modded trees (including tall trunks): auto-pillars up with temporary scaffold blocks to chop high logs, safely descends and cleans up the pillar, respects protected zones, and collects all dropped logs.',
  paramsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      logCount: { type: 'integer', minimum: 1, maximum: 128, default: 16, description: 'Number of additional logs to collect (default 16).' },
      block: { type: 'string', minLength: 1, description: 'Optional log name filter (e.g. "pine_log", "oak_log").' },
      radius: { type: 'integer', minimum: 6, maximum: 32, default: 24, description: 'Tree search radius in blocks (default 24).' },
      maxPillarHeight: { type: 'integer', minimum: 1, maximum: 12, default: 8, description: 'Max temporary pillar height in blocks (default 8).' },
      cleanupScaffold: { type: 'boolean', default: true, description: 'Dig back down temporary scaffold blocks after chopping upper logs (default true).' },
    },
  },
  implementation: { kind: 'sandbox', language: 'javascript', apiVersion: 1, timeoutMs: 300000, maxSteps: 1800, source: chopTreeSource },
  source: 'builtin',
  enabled: true,
  createdAt: '2026-12-28T00:00:00.000Z',
  updatedAt: '2026-12-28T00:00:00.000Z',
  tags: ['wood', 'tree', 'pillar', 'gather'],
};

// Local deterministic rescue. Use the existing cancellable tool gateway and
// authoritative navigation guards instead of open-loop horizontal swimming.
// A complete small-box observation is required before inferring empty cells.
const escapeToShoreSource = `async (mc, params) => {
  const now = Date.now;
  const deadline = now() + params.timeoutMs;
  const water = name => ['water','flowing_water','bubble_column'].includes(String(name).replace(/^minecraft:/,''));
  const pos = p => ({x:Math.floor(p.x),y:Math.floor(p.y),z:Math.floor(p.z)});
  const key = (x,y,z) => [x,y,z].join(',');
  const finitePos = p => p && [p.x,p.y,p.z].every(Number.isFinite);
  let state, pulses = 0, attempts = 0, observations = 0, lastFailure = null;
  const readState = async () => {
    const raw = await mc.observe({action:'state'});
    const s = raw.state || raw;
    if (raw.ok === false || s.inWorld !== true || s.dead === true || !finitePos(s.position)
        || typeof s.inWater !== 'boolean' || typeof s.headInWater !== 'boolean') {
      throw Error('WATER_STATE_UNAVAILABLE: live water/position telemetry required');
    }
    state = s;
    return s;
  };
  const dry = () => state.inWater === false && state.headInWater === false && state.onGround === true;
  const result = (reason) => ({
    ok: dry(), escaped: dry(), reason, breathing: state.headInWater === false,
    inWater: state.inWater, onGround: state.onGround ?? null, oxygen: state.oxygen ?? null,
    position: state.position, pulses, attempts, observations, lastFailure,
  });
  // Missing cells are air only for a fully observed, unfiltered, untruncated
  // rectangular sample. The backend caps positions at 128; every box fits.
  const scan = async (min,max) => {
    if (now() >= deadline) return null;
    const center = pos({x:(min.x+max.x)/2,y:(min.y+max.y)/2,z:(min.z+max.z)/2});
    const radius = Math.max(1,Math.ceil(Math.hypot(
      Math.max(center.x-min.x,max.x-center.x),
      Math.max(center.y-min.y,max.y-center.y),
      Math.max(center.z-min.z,max.z-center.z))));
    const volume = (max.x-min.x+1)*(max.y-min.y+1)*(max.z-min.z+1);
    if (volume > 125) return null;
    const r = await mc.observe({action:'blocks',center,bounds:{min,max},radius,limit:128});
    observations++;
    const b = r.nearbyBlocks;
    if (r.ok === false || !b || b.complete !== true || b.unloaded !== 0
        || b.scanned !== volume || b.truncated !== false || !Array.isArray(b.positions)
        || b.nonAir !== b.positions.length) return null;
    const cells = new Map();
    for (const e of b.positions) {
      if (!Number.isInteger(e.x) || !Number.isInteger(e.y) || !Number.isInteger(e.z)
          || e.x<min.x || e.x>max.x || e.y<min.y || e.y>max.y || e.z<min.z || e.z>max.z
          || typeof e.name !== 'string' || !e.name || cells.has(key(e.x,e.y,e.z))) return null;
      cells.set(key(e.x,e.y,e.z),e.name);
    }
    return (x,y,z) => x>=min.x && x<=max.x && y>=min.y && y<=max.y && z>=min.z && z<=max.z
      ? (cells.get(key(x,y,z)) || '') : null;
  };
  const zoneAllows = async p => (await mc.zone({action:'check',checkAction:'enter',position:p})).allowed === true;
  const rise = async () => {
    let stalled = 0;
    while (state.headInWater && pulses < 10 && now() + 500 < deadline) {
      const p = pos(state.position);
      // An upward-only pulse is permitted through observed water/air, not
      // through ice, roof, lava or unobserved cells.
      const col = await scan({x:p.x,y:p.y+1,z:p.z},{x:p.x,y:p.y+3,z:p.z});
      await readState();
      if (!state.headInWater) break;
      const q = pos(state.position);
      if (q.x!==p.x || q.y!==p.y || q.z!==p.z) { stalled++; if(stalled>=3) break; continue; }
      if (!col || [1,2,3].some(d => {const b=col(p.x,p.y+d,p.z); return b!=='' && !water(b);})
          || !(await zoneAllows({x:p.x,y:p.y+1,z:p.z}))) {
        lastFailure = 'UPWARD_PATH_BLOCKED_OR_UNKNOWN'; break;
      }
      await readState();
      if (!state.headInWater) break;
      const atMove = pos(state.position);
      if (atMove.x!==p.x || atMove.y!==p.y || atMove.z!==p.z) { stalled++; if(stalled>=3) break; continue; }
      if (now()+400>=deadline) break;
      const prev=state.position.y;
      try {
        const r=await mc.move({forward:0,jump:true,allowWater:true,emergencyEscape:true,durationMs:400});
        if(r.ok===false) lastFailure=r.reason || 'BUOYANCY_FAILED';
      } catch(e) { lastFailure=e.code || 'BUOYANCY_FAILED'; }
      pulses++;
      await readState();
      stalled = state.position.y-prev<0.08 ? stalled+1 : 0;
      if(stalled>=3 || state.inLava===true) break;
    }
    return state.headInWater === false;
  };
  await readState();
  if (!state.inWater && !state.headInWater) return result(dry()?'ALREADY_DRY':'NOT_IN_WATER');
  if (state.inLava===true || state.vehicle) return result('UNSUPPORTED_WATER_STATE');
  if (!(await rise())) return result(lastFailure || 'BREATHABLE_SURFACE_NOT_REACHED');
  if (dry()) return result('ESCAPED');

  // At the breathable surface, inspect bounded nearby dry landing cells.
  // Native A* still verifies collision/support and zone traversal live.
  const support = name => typeof name==='string' && name!=='' && !water(name)
    && !/(?:lava|magma|fire|cactus|berry_bush|powder_snow|campfire|pointed_dripstone|tnt|wither_rose)/i.test(name);
  const tried = new Set();
  while (attempts < 3 && now()+1200 < deadline) {
    if (state.headInWater && !(await rise())) return result(lastFailure || 'BREATHABLE_SURFACE_NOT_REACHED');
    if (dry()) return result('ESCAPED');
    const p = pos(state.position);
    const candidates = [];
    const offsets = [[0,0],[-5,0],[5,0],[0,-5],[0,5],[-5,-5],[-5,5],[5,-5],[5,5]];
    for (const [dx,dz] of offsets) {
      if (now()+1200>=deadline) break;
      const box = await scan({x:p.x+dx-2,y:p.y-2,z:p.z+dz-2},{x:p.x+dx+2,y:p.y+2,z:p.z+dz+2});
      await readState();
      if (state.headInWater || dry()) break;
      if (!box) continue;
      for(let x=p.x+dx-2;x<=p.x+dx+2;x++) for(let z=p.z+dz-2;z<=p.z+dz+2;z++) {
        for(let y=p.y-1;y<=p.y+1;y++) {
          const distance=Math.hypot(x+0.5-state.position.x,y-state.position.y,z+0.5-state.position.z);
          if(distance>params.radius || tried.has(key(x,y,z))) continue;
          if(box(x,y,z)==='' && box(x,y+1,z)==='' && support(box(x,y-1,z))) {
            candidates.push({x,y,z,distance});
          }
        }
      }
      // Keep the search local if a nearby candidate is already observed.
      if(candidates.some(c=>c.distance<=3)) break;
    }
    if (dry()) return result('ESCAPED');
    if (state.headInWater) { if (!(await rise())) return result(lastFailure||'BREATHABLE_SURFACE_NOT_REACHED'); continue; }
    candidates.sort((a,b)=>a.distance-b.distance || a.y-b.y || a.x-b.x || a.z-b.z);
    let target=null;
    for(const c of candidates.slice(0,6)) {
      tried.add(key(c.x,c.y,c.z));
      if(await zoneAllows({x:c.x,y:c.y,z:c.z})) {target=c;break;}
    }
    if (!target) return result('NO_CONFIRMED_ACCESSIBLE_SHORE');
    // Re-read after the scan and zone checks; do not start a horizontal
    // journey when newly submerged or with missing telemetry.
    await readState();
    if(state.headInWater) continue;
    if(dry()) return result('ESCAPED');
    const remaining=deadline-now();
    if(remaining<1200) break;
    attempts++;
    try {
      const r=await mc.goto({target:{kind:'position',x:target.x+0.5,y:target.y,z:target.z+0.5},
        range:0.35,timeoutMs:Math.min(4500,remaining-200),allowBreak:false,allowPlace:false,
        allowWater:true,emergencyEscape:true,background:false});
      if(r.ok===false) lastFailure=r.reason || r.error?.code || 'SHORE_NAVIGATION_FAILED';
    } catch(e) { lastFailure=e.code || 'SHORE_NAVIGATION_FAILED'; }
    await readState();
    if(dry()) return result('ESCAPED');
  }
  return result(now()>=deadline-1200?'RESCUE_BUDGET_EXHAUSTED':'SHORE_NOT_REACHED');
}`;

export const SURVIVAL_ESCAPE_TO_SHORE: PresetManifest = {
  id: 'mc_survival_escape_to_shore',
  name: 'mc_survival_escape_to_shore',
  category: 'survival',
  version: 1,
  description: 'Explicit water rescue: rise vertically through observed water/air, then navigate to confirmed dry shoreline; reports actual dry ground, never digs or places.',
  paramsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      radius: { type: 'integer', minimum: 2, maximum: 10, default: 8, description: 'Maximum local shore search distance.' },
      timeoutMs: { type: 'integer', minimum: 3000, maximum: 20000, default: 15000, description: 'Overall rescue time budget (milliseconds).' },
    },
  },
  implementation: { kind: 'sandbox', language: 'javascript', apiVersion: 1, timeoutMs: 22000, maxSteps: 120, source: escapeToShoreSource },
  source: 'builtin',
  enabled: true,
  createdAt: '2026-12-31T00:00:00.000Z',
  updatedAt: '2026-12-31T00:00:00.000Z',
  tags: ['water', 'escape', 'survival'],
};
