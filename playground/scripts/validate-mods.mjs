#!/usr/bin/env node
/**
 * Validate downloaded mod jars: extract META-INF/neoforge.mods.toml, list mod ids,
 * check required dependencies against the downloaded set, and check the declared
 * NeoForge version range against server (21.1.248) / client (21.1.268).
 *
 * Outputs playground/mod-metadata.json (used for docs/evidence).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const MANIFEST = path.join(ROOT, 'mod-manifest.json');
const TMP = path.join(ROOT, 'tmp', 'meta');
const JAR = process.env.JAVA_HOME
  ? path.join(process.env.JAVA_HOME, 'bin', 'jar.exe')
  : 'C:/Program Files/Eclipse Adoptium/jdk-21.0.12.8-hotspot/bin/jar.exe';
const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));

function unquote(v) {
  return String(v ?? '')
    .trim()
    .replace(/^["']|["']$/g, '');
}

function parseToml(text) {
  const mods = [];
  const deps = [];
  let section = '';
  let curMod = null;
  let curDep = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('[[') && line.endsWith(']]')) {
      section = line.slice(2, -2).trim();
      if (section === 'mods') {
        curMod = {};
        mods.push(curMod);
      } else if (section.startsWith('dependencies')) {
        const m = section.match(/dependencies\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))/);
        curDep = { owner: m ? m[1] || m[2] || m[3] : null };
        deps.push(curDep);
        curMod = null;
      } else {
        curMod = null;
        curDep = null;
      }
      continue;
    }
    if (line.startsWith('[')) {
      section = line.slice(1, -1).trim();
      curMod = null;
      curDep = null;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (curMod) curMod[k] = unquote(v);
    else if (curDep) curDep[k] = unquote(v);
  }
  return { mods, deps };
}

/** Extract a single entry from a jar via `jar xf` in an isolated temp dir. */
function extractEntry(jarPath, entry, workDir) {
  fs.mkdirSync(workDir, { recursive: true });
  const r = spawnSync(JAR, ['xf', jarPath, entry], { cwd: workDir, stdio: 'ignore' });
  const p = path.join(workDir, ...entry.split('/'));
  if (r.status === 0 && fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  return null;
}

function versionTuple(v) {
  const m = String(v).match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
function satisfies(ver, range) {
  if (!range) return true;
  const v = versionTuple(ver);
  if (!v) return true;
  const parts = String(range).split(',');
  for (const part of parts) {
    const p = part.trim();
    if (!p) continue;
    const m = p.match(/^([\[\(])(.+?)([\]\)])$/);
    if (!m) continue;
    const [, open, num, close] = m;
    const n = versionTuple(num);
    if (!n) continue;
    if (open === '[' && cmp(v, n) < 0) return false;
    if (open === '(' && cmp(v, n) <= 0) return false;
    if (close === ']' && cmp(v, n) > 0) return false;
    if (close === ')' && cmp(v, n) >= 0) return false;
  }
  return true;
}

const result = { generatedAt: new Date().toISOString(), serverNeoForge: manifest.serverNeoForge, clientNeoForge: manifest.clientNeoForge, mods: [], problems: [] };

// First pass: extract metadata from every jar
const extracted = [];
const allModIds = new Set();
for (const entry of manifest.mods) {
  const jarPath = path.join(ROOT, 'downloads', entry.file.filename);
  const workDir = path.join(TMP, entry.slug.replace(/[^a-z0-9_.-]/gi, '_'));
  let toml = extractEntry(jarPath, 'META-INF/neoforge.mods.toml', workDir);
  if (!toml) toml = extractEntry(jarPath, 'META-INF/mods.toml', workDir);
  let jarjar = extractEntry(jarPath, 'META-INF/jarjar/metadata.json', workDir);
  let parsed = { mods: [], deps: [] };
  if (toml) parsed = parseToml(toml);
  let nestedMetadata = false;
  if (!toml && jarjar) {
    // Some Modrinth "standalone" jars only wrap the real mod jar via Jar-in-Jar
    // (e.g. mezz_config-...-standalone.jar -> META-INF/jarjar/mezz_config-...jar).
    const meta = JSON.parse(jarjar);
    for (const j of meta.jars || []) {
      if (!j.path) continue;
      const nested = path.join(workDir, ...j.path.split('/'));
      if (!fs.existsSync(nested)) extractEntry(jarPath, j.path, workDir);
      if (fs.existsSync(nested)) {
        const t = extractEntry(nested, 'META-INF/neoforge.mods.toml', path.join(workDir, '_nested_' + (j.identifier?.artifact || 'x')));
        if (t) {
          parsed = parseToml(t);
          toml = t;
          nestedMetadata = true;
          break;
        }
      }
    }
  }
  const row = {
    slug: entry.slug,
    title: entry.title,
    category: entry.category,
    target: entry.target,
    filename: entry.file.filename,
    version_number: entry.version_number,
    version_type: entry.version_type,
    source: entry.source,
    modIds: parsed.mods.map((m) => m.modId),
    modVersions: Object.fromEntries(parsed.mods.map((m) => [m.modId, m.version])),
    modNames: Object.fromEntries(parsed.mods.map((m) => [m.modId, m.displayName])),
    dependencies: parsed.deps,
    jarjar: jarjar ? JSON.parse(jarjar).jars?.map((j) => ({ artifact: j.identifier?.artifact, version: j.version?.artifactVersion, path: j.path })) || [] : [],
    metadataFound: !!toml,
    nestedMetadata,
  };
  if (!toml) result.problems.push(`${entry.slug}: no META-INF/neoforge.mods.toml found`);
  extracted.push(row);
  for (const id of row.modIds) allModIds.add(id);
}

// built-in ids provided by loader/platform
const builtin = new Set(['minecraft', 'neoforge', 'forge', 'fml', 'java', 'neoforge_']);

// Second pass: dependency and version checks
for (const row of extracted) {
  const required = row.dependencies.filter((d) => {
    const type = String(d.type || '').toLowerCase();
    if (type === 'required') return true;
    if (type === 'optional' || type === 'incompatible' || type === 'discouraged') return false;
    // Older Forge-style declarations in NeoForge 1.21.1 jars use mandatory=true/false.
    if (String(d.mandatory || '').toLowerCase() === 'true') return true;
    return false;
  });
  row.requiredDeps = required.map((d) => ({ modId: d.modId, versionRange: d.versionRange || '', side: d.side || 'BOTH', owner: d.owner }));
  const missing = [];
  for (const d of row.requiredDeps) {
    if (!d.modId) continue;
    if (d.modId === 'neoforge') {
      const clientOk = satisfies(manifest.clientNeoForge, d.versionRange);
      const serverOk = satisfies(manifest.serverNeoForge, d.versionRange);
      row.neoforgeRange = d.versionRange;
      if (!clientOk) result.problems.push(`${row.slug}: requires NeoForge ${d.versionRange}, client is ${manifest.clientNeoForge}`);
      if (!serverOk) result.problems.push(`${row.slug}: requires NeoForge ${d.versionRange}, server is ${manifest.serverNeoForge}`);
      continue;
    }
    if (!allModIds.has(d.modId) && !builtin.has(d.modId)) missing.push(d);
  }
  // Dependencies bundled inside the same jar via Jar-in-Jar are already present.
  const bundledText = row.jarjar.map((j) => `${j.artifact || ''} ${j.path || ''}`).join(' ').toLowerCase();
  const stillMissing = missing.filter((m) => !bundledText.includes(String(m.modId).toLowerCase()));
  row.bundledDeps = missing.filter((m) => bundledText.includes(String(m.modId).toLowerCase())).map((m) => m.modId);
  row.missingRequired = stillMissing;
  for (const m of stillMissing) {
    const side = (m.side || 'BOTH').toUpperCase();
    const severity = side === 'BOTH' || side === 'SERVER' ? 'MISSING required dependency' : 'client-only missing';
    result.problems.push(`${row.slug}: ${severity} ${m.modId} ${m.versionRange} (side=${side})`);
  }
  result.mods.push(row);
}

fs.writeFileSync(path.join(ROOT, 'mod-metadata.json'), JSON.stringify(result, null, 2));

console.log(`Parsed metadata for ${result.mods.length} jars, total mod ids: ${allModIds.size}`);
for (const m of result.mods) {
  console.log(`- ${m.title} [${m.category}] -> modIds=${m.modIds.join(',')} neoforge=${m.neoforgeRange || 'n/a'} required=${m.requiredDeps.filter((d) => d.modId !== 'neoforge' && d.modId !== 'minecraft').map((d) => `${d.modId}${d.versionRange}(${d.side})`).join(', ') || 'none'} jarjar=${m.jarjar.length}`);
}
if (result.problems.length) {
  console.log('\nPROBLEMS:');
  for (const p of result.problems) console.log('  ' + p);
  process.exitCode = 2;
} else {
  console.log('\nAll required dependencies and NeoForge version ranges are satisfied by the downloaded set.');
}
