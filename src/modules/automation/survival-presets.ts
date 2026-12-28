import type { PresetCategoryManifest, PresetManifest } from './preset-types.ts';

export const SURVIVAL_CATEGORY: PresetCategoryManifest = {
  category: 'survival', toolName: 'mc_survival', title: 'Scripted survival',
  summary: 'Prefer a single script for multi-step work. For a stack of raw iron use {preset:"mc_survival_iron",args:{ironCount:64},background:true}. Or pass {script:"async mc => { const bag = await mc.inventory({}); return bag.counts }"}. Check progress with {action:"status",taskId}.',
  defaultFlow: [
    { title: 'Check supplies', detail: 'Reuse tools or gather wood and craft a pickaxe.', tools: ['mc_inventory', 'mc_craft'] },
    { title: 'Mine', detail: 'Locate a vein, approach, dig and count collected drops.', tools: ['mc_observe', 'mc_goto', 'mc_dig'] },
  ],
  usage: ['mc_survival({preset:"mc_survival_iron",args:{ironCount:64},background:true})',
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
    { name: 'mc_search', summary: 'Search items, recipes or nearby containers.' },
    { name: 'mc_get', summary: 'Retrieve an item from nearby storage or drops.' },
    { name: 'mc_screen', summary: 'Inspect open GUI screens and slots.' },
    { name: 'mc_click', summary: 'Click a slot in an open GUI screen.' },
    { name: 'mc_craft', summary: 'Plan or execute a recipe.' },
    { name: 'mc_smelt', summary: 'Use a furnace.' },
    { name: 'mc_use', summary: 'Use held item or interact.' },
    { name: 'mc_look', summary: 'Aim.' },
    { name: 'mc_move', summary: 'Make a short local movement.' },
    { name: 'mc_wait', summary: 'Wait for game ticks.' },
  ],
};

// This is the same source a Worker can inspect, adapt and run through the script argument.
const source = `async (mc, params) => {
  const target = params.ironCount;
  const logs = ['spruce','oak','birch','jungle','acacia','dark_oak','mangrove','cherry'].map(t => t + '_log');
  const ores = ['iron_ore','deepslate_iron_ore'];
  const picks = ['netherite_pickaxe','diamond_pickaxe','iron_pickaxe','stone_pickaxe'];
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
    if (r.ok === false) throw Error(r.error?.message || r.message || r.reason || JSON.stringify(r).slice(0,300));
    return r;
  };
  const scan = async (blockTypes, center, radius = 16) => {
    const view = check(await mc.observe({action:'blocks', blockTypes, center, radius}));
    if (!view.nearbyBlocks) throw Error('Live block observations unavailable');
    if (view.state?.dead || view.state?.health <= 6) throw Error('Unsafe health');
    const points = Object.entries(view.nearbyBlocks.nearest).map(([block,p]) => ({block,...p}));
    return {points:points.sort((a,b) => a.distance-b.distance), origin:view.nearbyBlocks.origin};
  };
  const find = async names => {
    const {points,origin} = await scan(names);
    const viable = p => !blocked.has(key(p)) && !(p.x === origin.x && p.z === origin.z && p.y < origin.y);
    let point = points.find(viable);
    if (point && (names !== ores || point.distance <= 6)) return point;
    const {x,y,z} = origin;
    if (names === ores) {
      const candidates = [];
      for (const [dx,dz,dy] of [[0,0,0],[0,0,-12],[12,0,-12],[-12,0,-12],[0,12,-12],[0,-12,-12]]) {
        const area = await scan(names,{x:x+dx,y:y+dy,z:z+dz});
        for (const pt of area.points.filter(viable)) {
          if (candidates.some(c => key(c) === key(pt))) continue;
          const near = await scan(['water','lava'],pos(pt),4);
          if (near.points.some(b => b.distance < 2)) continue;
          const score = Math.hypot(pt.x-x,pt.y-y,pt.z-z) + (near.points.length ? 16 : 0);
          candidates.push({...pt, score});
        }
      }
      if (candidates.length) return candidates.sort((a,b) => a.score - b.score)[0];
    }
    const levels = names === ores ? [20,5] : [y];
    for (const level of levels) {
      for (const [dx,dz] of [[0,0],[10,0],[-10,0],[0,10],[0,-10]]) {
        if (level === y && !dx && !dz) continue;
        const other = await scan(names,{x:x+dx,y:level,z:z+dz});
        point = other.points.find(viable);
        if (point) return point;
      }
    }
    throw Error('No reachable candidate in loaded search regions for ' + names.join(','));
  };
  const walk = async (p,range,allowBreak) => check(await mc.goto({
    target:{kind:'position',...pos(p)},range,allowBreak,timeoutMs:18000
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
          for (let step = 0; step < 12; step++) {
            const {origin:q} = await scan(['stone'],undefined,1);
            const dist = Math.hypot(p.x-q.x,p.y-q.y,p.z-q.z);
            if (dist <= 4) break;
            const span = Math.max(Math.abs(p.x-q.x),Math.abs(p.z-q.z),Math.abs(p.y-q.y),1);
            const dx = Math.round((p.x-q.x)*4/span), dz = Math.round((p.z-q.z)*4/span);
            const next = {x:q.x+(dx || (dz ? 0 : 3)),y:q.y+Math.round((p.y-q.y)*3/span),z:q.z+dz};
            const near = await scan(['water','lava'],next,2);
            if (near.points.length) throw Error('Fluid on route');
            await walk(next,0.55,true);
            if (progress() >= goal) break;
          }
          await walk(p,0.45,true);
        }
        else if (p.distance > 2.5) await walk(p,2,false);
        await refresh();
        if (progress() === before) {
          const actual = await scan([p.block],pos(p),1);
          if (actual.points.some(q => key(q) === key(p))) {
            check(await mc.dig({target:{kind:'block',...pos(p)}}));
          }
          await mc.wait({ticks:12});
          await refresh();
          if (progress() === before) {
            await walk(p,0.4,names !== logs);
            await mc.wait({ticks:8});
          }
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
        if (++misses >= 4) throw Error(reason);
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
      if (!item.endsWith('_pickaxe') || e.details?.reason !== 'LINE_OF_SIGHT_BLOCKED') throw e;
      const table = (await scan(['crafting_table'],undefined,8)).points[0];
      if (table) {
        try { await walk(table,1,false); } catch { mc.log('Cannot approach workstation'); }
      }
      await refresh();
      if (count(item) >= before + amount) return;
      try { result = await execute(); }
      catch (retry) {
        if (retry.details?.reason !== 'LINE_OF_SIGHT_BLOCKED') throw retry;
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
    if (bag.mainHand?.name !== item) throw Error('Pickaxe not equipped');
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
      await craft('stone_pickaxe');
    }
    if (count('raw_iron') < target) {
      await equip(picks.find(count));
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
  description: 'Reach an inventory target of raw iron. Reuse supplies or gather logs, make tools and mine.',
  paramsSchema: {
    type: 'object', additionalProperties: false,
    properties: { ironCount: { type: 'integer', minimum: 1, maximum: 64, default: 64 } },
  },
  implementation: { kind: 'sandbox', language: 'javascript', apiVersion: 1, timeoutMs: 600000, maxSteps: 2500, source },
  source: 'builtin', enabled: true, createdAt: '2026-12-27T00:00:00.000Z', updatedAt: '2026-12-27T00:00:00.000Z',
};
