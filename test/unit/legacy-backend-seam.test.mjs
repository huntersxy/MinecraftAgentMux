import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const SRC = path.resolve('src');
const ALLOWED = new Set([path.resolve(SRC, 'backends/default-backends.ts')]);

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (entry === 'legacy') continue;
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walk(full));
    else if (/\.(ts|mts|js|mjs)$/.test(entry)) out.push(full);
  }
  return out;
}

void test('only the backend seam may import legacy low-level protocol backends', () => {
  const offenders = [];
  for (const file of walk(SRC)) {
    if (ALLOWED.has(file)) continue;
    const text = readFileSync(file, 'utf8');
    if (/from\s+['"][^'"]*legacy\/backends\//.test(text)) {
      offenders.push(path.relative(process.cwd(), file));
    }
  }
  assert.deepEqual(offenders, [], `unexpected legacy backend imports: ${offenders.join(', ')}`);
});
