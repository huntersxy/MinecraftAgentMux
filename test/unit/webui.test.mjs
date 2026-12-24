import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { loadConfig } from '../../src/legacy/config.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { captureWorldView, buildDashboardSnapshot } from '../../src/legacy/core/world-view.js';
import { runHttpServer } from '../../src/legacy/mcp/server.js';
import { Logger } from '../../src/legacy/core/logger.js';

function createTempAgent() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-webui-'));
  const config = loadConfig({
    runDir: dir,
    logsDir: path.join(dir, 'logs'),
    stateDir: path.join(dir, 'state'),
    screenshotsDir: path.join(dir, 'shots'),
    http: { host: '127.0.0.1', port: 0 },
  });
  const logger = new Logger({ file: path.join(dir, 'logs', 'test.log'), level: 'error' });
  const agent = new McAgent({ config, logger });
  return { agent, config, logger, dir };
}

function attachMockWorldBackend(agent) {
  const stateObj = {
    inWorld: true,
    connected: true,
    dead: false,
    username: 'ViewBot',
    position: { x: 10.5, y: 64.0, z: 20.5 },
    blockPosition: { x: 10, y: 64, z: 20 },
    yawDeg: 90,
    pitchDeg: -5,
    health: 18,
    food: 16,
    oxygen: 20,
    experience: { level: 7, progress: 0.5 },
    game: { gameMode: 'survival', dimension: 'overworld' },
    time: { timeOfDay: 4000, isDay: true },
    weather: { isRaining: false },
    heldItem: { name: 'iron_pickaxe', count: 1 },
  };

  // Solid 3x3x3 stone block centered at (10, 62, 20) so (10,62,20) is completely buried
  // and must be surface-culled, while its outer shell remains visible.
  const blockAtFn = (x, y, z) => {
    if (y === 63 && x >= 8 && x <= 12 && z >= 18 && z <= 22) return 'grass_block';
    if (y >= 61 && y <= 63 && x >= 9 && x <= 11 && z >= 19 && z <= 21) return 'stone';
    if (y === 64 && x === 12 && z === 20) return 'crafting_table';
    if (y === 64 && x === 11 && z === 21) return 'water';
    return 'air';
  };

  const mockBackend = {
    name: 'mineflayer',
    connected: true,
    inWorld: true,
    capabilities: () => ({
      state: true, observe: true, screen: true, chat: true, move: true, look: true,
      interact: true, click: true, wait: true, logs: true, goto: true, mine: true,
      follow: true, stop: true, path: true, navConfig: true, navAction: true,
      inventory: true, container: true, findBlocks: true, recipes: true, craft: true,
      screenshot: false, setText: false, pressKey: false, rawGameCommand: false,
    }),
    bot: {
      username: 'ViewBot',
      entity: { position: { x: 10.5, y: 64.0, z: 20.5 } },
      blockAt: (v) => {
        const name = blockAtFn(v.x, v.y, v.z);
        if (name === 'crafting_table') {
          return { name, stateId: 4242, getProperties: () => ({ facing: 'north' }) };
        }
        return { name };
      },
    },
    nav: {
      store: {
        active: {
          taskId: 'goto-live-1',
          type: 'goto',
          state: 'running',
          startedAt: new Date().toISOString(),
          goal: { x: 14, y: 64, z: 20 },
          progress: { distanceToGoal: 3.5 },
          _lastPath: { next: [{ x: 11, y: 64, z: 20 }, { x: 12, y: 64, z: 20 }, { x: 13, y: 64, z: 20 }] },
        },
      },
      status: async () => ({
        ok: true,
        active: true,
        paused: false,
        task: { taskId: 'goto-live-1', type: 'goto', state: 'running', elapsedMs: 1200, progress: { distanceToGoal: 3.5 } },
        recent: [],
        config: { allowBreak: true, allowPlace: true },
      }),
    },
    state: () => ({ ...stateObj }),
    observe: async () => ({
      nearbyEntities: {
        entities: [
          { id: 1, name: 'zombie', type: 'mob', position: { x: 13, y: 64, z: 20 }, distance: 2.5 },
          { id: 2, name: 'Alex', username: 'Alex', player: true, type: 'player', position: { x: 9, y: 64, z: 22 }, distance: 2.1 },
          { id: 3, name: 'item', itemName: 'coal', position: { x: 11, y: 64, z: 19 }, distance: 1.6 },
        ],
      },
    }),
    inventory: async () => ({
      ok: true,
      armor: [{ name: 'iron_chestplate', count: 1 }],
      items: [{ name: 'iron_pickaxe', count: 1 }, { name: 'cooked_beef', count: 5 }],
      counts: { iron_pickaxe: 1, cooked_beef: 5 },
      itemCount: 6,
      emptySlots: 34,
    }),
    stop: async () => ({ ok: true, stopped: true }),
    disconnect: async () => ({ ok: true, disconnected: true }),
  };

  agent.backend = mockBackend;
  agent.session = {
    mode: 'mineflayer',
    backend: 'mineflayer',
    adapter: null,
    host: '127.0.0.1',
    port: 25565,
    username: 'ViewBot',
    version: '1.21.1',
    connectedAt: new Date().toISOString(),
  };
  return mockBackend;
}

test('world-view: surface-culled voxel extraction encodes exposed blocks, entities, path and home', async () => {
  const { agent, dir } = createTempAgent();
  try {
    // Disconnected returns clean empty snapshot
    const offline = await captureWorldView(agent);
    assert.equal(offline.ok, true);
    assert.equal(offline.inWorld, false);
    assert.equal(offline.voxelCount, 0);

    attachMockWorldBackend(agent);
    await agent.dispatch('idle', { action: 'set_home', x: 10, y: 64, z: 20 });

    const view = await captureWorldView(agent, { radius: 4, yDown: 4, yUp: 3 });
    assert.equal(view.ok, true);
    assert.equal(view.inWorld, true);
    assert.deepEqual(view.origin, { x: 10, y: 64, z: 20 });
    assert.ok(view.palette.includes('grass_block'));
    assert.ok(view.palette.includes('crafting_table'));
    assert.ok(view.palette.includes('water'));
    assert.ok(view.voxelStates.some((block) => block.name === 'crafting_table'
      && block.stateId === 4242 && block.properties?.facing === 'north'));

    // Verify buried center block (10,62,20) => rel (0,-2,0) was culled!
    const hasBuriedCenter = (() => {
      for (let i = 0; i < view.voxels.length; i += 4) {
        if (view.voxels[i] === 0 && view.voxels[i + 1] === -2 && view.voxels[i + 2] === 0) return true;
      }
      return false;
    })();
    assert.equal(hasBuriedCenter, false, 'completely buried opaque stone block must be culled');

    // Entities classified properly
    const kinds = Object.fromEntries(view.entities.map((e) => [e.name, e.kind]));
    assert.equal(kinds.zombie, 'hostile');
    assert.equal(kinds.Alex, 'player');
    assert.equal(kinds.item, 'item');

    // Active navigation path & home waypoint included
    assert.equal(view.path.length, 3);
    assert.deepEqual(view.goal, { x: 14, y: 64, z: 20 });
    assert.equal(view.home?.name, 'home');
    assert.equal(view.home?.x, 10);

    agent.incidents.recordDamage({
      damage: 2,
      health: 16,
      position: { x: 12, y: 64, z: 20 },
      attacker: { id: 77, name: 'zombie', position: { x: 12, y: 64, z: 20 } },
    }, { scope: agent.incidents.activeScope });
    agent.incidents.recordDamage({
      damage: 2,
      health: 14,
      position: { x: 16, y: 64, z: 26 },
      attacker: { id: 78, name: 'skeleton', position: { x: 16, y: 64, z: 26 } },
    }, { scope: agent.incidents.activeScope });
    agent.incidents.observeChat(
      { position: 'system', text: 'AgentBot walked into a cactus' },
      { username: 'AgentBot', scope: agent.incidents.activeScope, position: { x: 12, y: 64, z: 20 } },
    );
    const withHazard = await captureWorldView(agent, { radius: 4, yDown: 4, yUp: 3 });
    assert.equal(withHazard.hazards.some((hazard) => hazard.sourceName === 'cactus'), true);
    assert.equal(withHazard.hazards.some((hazard) => hazard.sourceName === 'zombie'), false);
    assert.equal(withHazard.hazards.some((hazard) => hazard.sourceName === 'skeleton'), false);
  } finally {
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tool-monitor & webui HTTP routes: built-in status, custom tool CRUD/run, dashboard, world view & static UI', async () => {
  const { agent, config, logger, dir } = createTempAgent();
  attachMockWorldBackend(agent);
  const { httpServer } = await runHttpServer({ agent, config, logger });
  const { port } = httpServer.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1) Static WebUI assets served cleanly
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /idleSafetyVal/);
    assert.match(html, /voxelCanvas/);
    assert.match(html, /内置工具状态/);
    assert.match(html, /自定义工具状态/);
    assert.match(html, /智能透明/);
    assert.match(html, /全部半透明/);

    const jsRes = await fetch(`${base}/ui/voxel-viewer.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /javascript/);
    const viewerJs = await jsRes.text();
    assert.match(viewerJs, /computeOcclusion/);
    assert.match(viewerJs, /setOpacityMode/);

    const cssRes = await fetch(`${base}/ui/styles.css`);
    assert.equal(cssRes.status, 200);

    // Path traversal blocked
    const travRes = await fetch(`${base}/ui/..%2Fconfig.js`);
    assert.ok(travRes.status === 403 || travRes.status === 404);

    // 2) Built-in tool call tracking via /api/tool
    await fetch(`${base}/api/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'idle', args: { preset: 'survival_chill' } }),
    });
    const toolsJson = await (await fetch(`${base}/api/tools`)).json();
    assert.equal(toolsJson.ok, true);
    const idleMetric = toolsJson.result.builtin.find((t) => t.name === 'idle');
    assert.ok(idleMetric.calls >= 1);
    assert.equal(idleMetric.status, 'ok');
    const screenshotMetric = toolsJson.result.builtin.find((t) => t.name === 'screenshot');
    assert.equal(screenshotMetric.supported, false, 'capability support reflects active backend');

    // 3) Custom tool registration, persistence, execution & telemetry
    const regRes = await (await fetch(`${base}/api/custom-tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'check_vitals',
        title: '检查角色状态',
        description: '返回当前坐标和血量',
        kind: 'script',
        code: 'const st = await mc.state(); return { hp: st.health, pos: st.blockPosition };',
        tags: ['diag', 'vitals'],
      }),
    })).json();
    assert.equal(regRes.ok, true);
    assert.equal(regRes.result.tool.name, 'check_vitals');

    const runRes = await (await fetch(`${base}/api/custom-tools/check_vitals/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(runRes.ok, true);
    assert.equal(runRes.result.ok, true, JSON.stringify(runRes));
    assert.equal(runRes.result.result.hp, 18);

    // 4) Dashboard snapshot aggregates status, idle, nav, builtin & custom tools
    const dashRes = await (await fetch(`${base}/api/dashboard`)).json();
    assert.equal(dashRes.ok, true, JSON.stringify(dashRes));
    assert.equal(dashRes.result.status.connected, true);
    assert.equal(dashRes.result.idle.active, true);
    assert.equal(dashRes.result.nav.active, true);
    assert.ok(dashRes.result.extensions.memoryHub, 'dashboard extensions expose unified MemoryHub stats');
    assert.equal(typeof dashRes.result.extensions.memoryHub.experiences, 'number');
    assert.equal(dashRes.result.extensions.memoryHub.rag.mode, 'local_bm25');
    assert.equal(dashRes.result.extensions.memoryHub.rag.remoteConfigured, false);
    const customEntry = dashRes.result.tools.custom.find((c) => c.name === 'check_vitals');
    assert.ok(customEntry);
    assert.equal(customEntry.calls, 1);
    assert.equal(customEntry.status, 'ok');
    assert.ok(dashRes.result.tools.customRuns.length >= 1);

    // 5) World view HTTP endpoint
    const wvRes = await (await fetch(`${base}/api/world/view?radius=4`)).json();
    assert.equal(wvRes.ok, true);
    assert.equal(wvRes.result.inWorld, true);
    assert.ok(wvRes.result.voxelCount > 0);

    // 6) Delete custom tool
    const delRes = await (await fetch(`${base}/api/custom-tools/check_vitals`, { method: 'DELETE' })).json();
    assert.equal(delRes.ok, true);
    assert.equal(delRes.result.deleted, true);

    // Also verify buildDashboardSnapshot works directly
    const directDash = await buildDashboardSnapshot(agent);
    assert.equal(directDash.ok, true);
    assert.equal(directDash.tools.custom.length, 0);
  } finally {
    agent.idle.stop();
    await new Promise((r) => httpServer.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
