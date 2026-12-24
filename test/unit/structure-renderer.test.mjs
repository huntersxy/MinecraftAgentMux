import test from 'node:test';
import assert from 'node:assert/strict';
import { renderStructureSvg } from '../../src/legacy/core/structure-renderer.js';

const block = (x, y, z, name, properties = {}) => ({ x, y, z, name, isAir: false, solid: true, properties });

test('structure renderer preserves gate facing/open state and fence connections', () => {
  const blocks = [
    block(0, 0, 0, 'oak_fence', { north: false, south: false, east: true, west: false }),
    block(1, 0, 0, 'oak_fence_gate', { open: false, facing: 'west', powered: false, in_wall: false }),
    block(0, 0, 1, 'oak_fence'),
    block(1, 0, 1, 'oak_fence'),
  ];
  const rendered = renderStructureSvg({ blocks, center: { x: 0, y: 0, z: 0 }, radius: 2, minY: 0, maxY: 0 });
  assert.match(rendered.svg, /STRUCTURE PLAN/);
  const gate = rendered.features.find((f) => f.name === 'oak_fence_gate');
  assert.equal(gate.properties.facing, 'west');
  assert.equal(gate.properties.open, false);
  assert.equal(rendered.features.filter((f) => f.name === 'oak_fence').length, 3);
});

