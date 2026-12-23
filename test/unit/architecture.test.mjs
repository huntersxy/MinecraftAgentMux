import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { checkArchitecture } from '../../scripts/check-architecture.ts';

function write(root, rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

test('architecture guard passes on the current repository', () => {
  assert.deepEqual(checkArchitecture(process.cwd()), []);
});

test('architecture guard reports boundary, agent, any and cycle violations', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mcagent-arch-'));
  try {
    write(root, 'src/modules/navigation/index.ts', [
      "import fs from 'node:fs';",
      "import { McAgent } from '../../core/agent.js';",
      "import { Secret } from '../memory/internal.ts';",
      'export function run(agent: McAgent | any): unknown { return agent?.x ?? fs ?? Secret; }',
      '',
    ].join('\n'));
    write(root, 'src/modules/memory/index.ts', [
      "import { Nav } from '../navigation/index.ts';",
      'export const memory = Nav;',
      '',
    ].join('\n'));
    write(root, 'src/modules/memory/internal.ts', 'export const Secret = 1;\n');
    write(root, 'src/modules/misc/index.ts', 'export {};\n');
    write(root, 'src/modules/knowledge/helper.ts', 'export {};\n');

    const violations = checkArchitecture(root);
    const rules = new Set(violations.map((item) => item.rule));
    for (const expected of [
      'no-node-builtin-in-module',
      'module-dependency-boundary',
      'deep-cross-module-import',
      'no-agent-reference',
      'no-explicit-any',
      'module-cycle',
      'unknown-module',
      'missing-public-index',
    ]) {
      assert.ok(rules.has(expected), `expected rule ${expected}; got ${[...rules].join(', ')}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
