import assert from 'node:assert/strict';
import test from 'node:test';
import { renderDronePng, type DroneVoxelSnapshot } from '../../src/runtime/render/drone-png.ts';
import { DroneReplayRecorder } from '../../src/runtime/render/drone-replay.ts';
import { createDroneApiHandler } from '../../src/interfaces/http/drone-api.ts';

function sampleSnapshot(overrides: Partial<DroneVoxelSnapshot> = {}): DroneVoxelSnapshot {
  const palette = ['grass_block', 'cobblestone', 'spruce_planks', 'dirt', 'water', 'chest'];
  const voxels: [number, number, number, number][] = [];
  for (let x = -4; x <= 4; x += 1) {
    for (let z = -4; z <= 4; z += 1) {
      voxels.push([x, 66, z, x < -2 ? 4 : 0]);
    }
  }
  // Small house walls + dirt roof block to test cutaway rendering
  for (let x = -1; x <= 2; x += 1) {
    voxels.push([x, 67, -1, 1], [x, 68, -1, 2], [x, 70, -1, 3]);
  }
  voxels.push([0, 67, 0, 5]);
  return {
    capturedAt: 1_700_000_000_000,
    dimension: 'overworld',
    origin: { x: 0, y: 67, z: 0 },
    radius: 6,
    yMin: 64,
    yMax: 72,
    timeOfDay: 4000,
    isDay: true,
    self: {
      name: 'AgentBot',
      x: 0.5,
      y: 67,
      z: 1.5,
      yawDeg: 0,
      pitchDeg: 0,
      health: 18,
      food: 16,
      heldItem: 'stone_pickaxe',
    },
    entities: [
      { id: 42, name: 'pillager', type: 'hostile', x: 3, y: 67, z: 2, isHostile: true },
    ],
    palette,
    voxels,
    ...overrides,
  };
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

void test('renderDronePng produces valid single and quad PNGs and respects cutawayY', () => {
  const snap = sampleSnapshot();
  const single = renderDronePng(snap, { mode: 'single', width: 320, height: 240, yaw: 45, pitch: 32 });
  assert.equal(single.width, 320);
  assert.equal(single.height, 240);
  assert.equal(single.mode, 'single');
  assert.ok(single.png.subarray(0, 8).equals(PNG_MAGIC));
  assert.equal(single.renderedVoxels, snap.voxels.length);

  const cut = renderDronePng(snap, { mode: 'single', width: 320, height: 240, cutawayY: 68 });
  assert.ok(cut.renderedVoxels < single.renderedVoxels, 'cutawayY must hide voxels above cut plane');
  assert.ok(cut.png.subarray(0, 8).equals(PNG_MAGIC));

  const quad = renderDronePng(snap, { mode: 'quad', width: 512, height: 384 });
  assert.equal(quad.mode, 'quad');
  assert.ok(quad.png.subarray(0, 8).equals(PNG_MAGIC));
  assert.ok(quad.renderedVoxels > single.renderedVoxels);
});

void test('DroneReplayRecorder records changed frames and renders history frames', () => {
  const rec = new DroneReplayRecorder({ maxFrames: 4 });
  const base = sampleSnapshot({ capturedAt: 1000 });
  assert.ok(rec.recordIfChanged(base, 2000) !== null);
  assert.equal(rec.recordIfChanged({ ...base, capturedAt: 1500 }, 10_000), null, 'unchanged nearby frame is throttled');
  assert.ok(
    rec.recordIfChanged({
      ...base,
      capturedAt: 1600,
      self: { ...base.self, x: base.self.x + 0.8 },
    }, 10_000) !== null,
    'movement >= 0.6 blocks records immediately',
  );
  assert.ok(
    rec.recordIfChanged({
      ...base,
      capturedAt: 1700,
      self: { ...base.self, x: base.self.x + 0.8, heldItem: 'cobblestone' },
    }, 10_000) !== null,
    'held-item change records immediately',
  );
  assert.equal(rec.size(), 3);
  const framePng = rec.renderFrame(2, { width: 320, height: 240 });
  assert.ok(framePng?.subarray(0, 8).equals(PNG_MAGIC));
});

void test('createDroneApiHandler serves live image, snapshots, and replay frame images', async () => {
  const rec = new DroneReplayRecorder({ maxFrames: 10 });
  const snap = sampleSnapshot();
  const handler = createDroneApiHandler({
    getRecorder: () => rec,
    captureLive: () => snap,
  });

  const liveRes = await handler(new Request('http://127.0.0.1:8767/api/drone/image?mode=quad&width=512&height=384'));
  assert.equal(liveRes.status, 200);
  assert.equal(liveRes.headers.get('content-type'), 'image/png');
  const liveBuf = Buffer.from(await liveRes.arrayBuffer());
  assert.ok(liveBuf.subarray(0, 8).equals(PNG_MAGIC));

  const snapRes = await handler(new Request('http://127.0.0.1:8767/api/drone/snapshot', { method: 'POST' }));
  assert.equal(snapRes.status, 201);

  const listRes = await handler(new Request('http://127.0.0.1:8767/api/drone/frames'));
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json() as { ok: boolean; count: number };
  assert.equal(listJson.ok, true);
  assert.equal(listJson.count, 1);

  const frameRes = await handler(new Request('http://127.0.0.1:8767/api/drone/frames/0/image?width=320&height=240'));
  assert.equal(frameRes.status, 200);
  assert.equal(frameRes.headers.get('content-type'), 'image/png');
});
