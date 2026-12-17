#!/usr/bin/env node
/**
 * Download the official Baritone NeoForge release for Minecraft 1.21.1 into
 * cache/baritone/ (cache/ is gitignored, so this script is how a fresh checkout
 * gets the jar). Baritone is LGPL-3.0 and is used here only as a client-side mod
 * jar inside the HeadlessMC client profile — no Baritone code is copied into
 * minecraft-agent-mux.
 *
 *   node scripts/fetch-baritone.mjs [--version 1.11.3] [--force]
 *
 * Release page: https://github.com/cabaletta/baritone/releases
 * Expected SHA-256 for 1.11.3 is pinned below and re-verified after download.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEST = path.join(ROOT, 'cache', 'baritone');
const KNOWN = {
  '1.11.3': {
    'baritone-standalone-neoforge-1.11.3.jar': 'a6b3bb3df1a1bdead9ca86035c8778c379718aaafeac90d1a6348bdcbf93159d',
    'baritone-api-neoforge-1.11.3.jar': '7f9f40952c49e78388e4e9ceaa6fd91a5b662238e06c997b3de5438177f99d8d',
  },
};

const argv = process.argv.slice(2);
const version = argv.includes('--version') ? argv[argv.indexOf('--version') + 1] : '1.11.3';
const force = argv.includes('--force');
const pinned = KNOWN[version];
if (!pinned) {
  console.error(`No pinned hashes for Baritone ${version}. Known versions: ${Object.keys(KNOWN).join(', ')}`);
  console.error('Add the version + SHA-256 values from the official release page first (never download unverified jars).');
  process.exit(1);
}

mkdirSync(DEST, { recursive: true });
const base = `https://github.com/cabaletta/baritone/releases/download/v${version}/`;
const results = [];
let failed = false;
for (const [file, expected] of Object.entries(pinned)) {
  const dest = path.join(DEST, file);
  if (!force && existsSync(dest)) {
    const sha = createHash('sha256').update(readFileSync(dest)).digest('hex');
    if (sha === expected) {
      console.log(`[baritone] ${file} already present and verified (${statSync(dest).size} bytes)`);
      results.push({ file, bytes: statSync(dest).size, sha256: sha, cached: true });
      continue;
    }
    console.warn(`[baritone] ${file} exists but its SHA-256 differs; re-downloading`);
  }
  console.log(`[baritone] downloading ${base}${file}`);
  const res = await fetch(base + file, { headers: { 'User-Agent': 'minecraft-agent-mux' } });
  if (!res.ok) {
    console.error(`[baritone] download failed: HTTP ${res.status}`);
    failed = true;
    continue;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const sha = createHash('sha256').update(buf).digest('hex');
  if (sha !== expected) {
    console.error(`[baritone] SHA-256 mismatch for ${file}: got ${sha}, expected ${expected} — refusing to keep the file`);
    failed = true;
    continue;
  }
  writeFileSync(dest, buf);
  console.log(`[baritone] ${file} ok (${buf.length} bytes, sha256 ${sha.slice(0, 16)}…)`);
  results.push({ file, bytes: buf.length, sha256: sha, cached: false });
}
const meta = {
  downloadedAt: new Date().toISOString(),
  release: `v${version}`,
  source: base,
  license: 'LGPL-3.0 (client-side mod jar only; not vendored into minecraft-agent-mux source)',
  files: results,
};
writeFileSync(path.join(DEST, 'downloaded.json'), JSON.stringify(meta, null, 2));
console.log(`[baritone] metadata: ${path.join(DEST, 'downloaded.json')}`);
if (failed) process.exit(1);
