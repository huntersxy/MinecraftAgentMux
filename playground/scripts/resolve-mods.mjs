#!/usr/bin/env node
/**
 * Resolve and download the playground mod set for NeoForge 1.21.1.
 *
 * - Content mods come from Modrinth (official API) or, for The Twilight Forest
 *   (not distributed on Modrinth), the official CurseForge file API.
 * - Required Modrinth dependencies are resolved transitively (same loader +
 *   game version), optional/incompatible dependencies are recorded.
 * - --locked restores downloads using the sizes and SHA-1s in the checked-in manifest.
 * - Result: playground/mod-manifest.json
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DOWNLOADS = path.join(ROOT, 'downloads');
const UA = { 'User-Agent': 'minecraft-agent-mux-playground/0.1 (local dev; mod resolver)' };
const MC_VERSION = '1.21.1';
const LOADER = 'neoforge';

const WANTED = [
  { slug: 'create', title: 'Create', category: 'content' },
  { slug: 'ae2', title: 'Applied Energistics 2', category: 'content' },
  { curseforge: 227639, slug: 'the-twilight-forest', title: 'The Twilight Forest', category: 'content' },
  { slug: 'mekanism', title: 'Mekanism', category: 'content' },
  { slug: 'immersiveengineering', title: 'Immersive Engineering', category: 'content' },
  { slug: 'farmers-delight', title: "Farmer's Delight", category: 'content' },
  { slug: 'ars-nouveau', title: 'Ars Nouveau', category: 'content' },
  { slug: 'waystones', title: 'Waystones', category: 'content' },
  { slug: 'biomes-o-plenty', title: "Biomes O' Plenty", category: 'content' },
  { slug: 'sophisticated-backpacks', title: 'Sophisticated Backpacks', category: 'content' },
  // QoL mods
  { slug: 'jade', title: 'Jade', category: 'qol', target: 'both' },
  { slug: 'jei', title: 'Just Enough Items (JEI)', category: 'qol', target: 'client' },
  // Dependencies required by jar metadata but not listed in the Modrinth version dependency array
  { slug: 'curios', title: 'Curios API', category: 'dependency', reason: 'required by Ars Nouveau (neoforge.mods.toml mandatory=true)' },
  { slug: 'geckolib', title: 'GeckoLib', category: 'dependency', reason: 'required by Ars Nouveau (neoforge.mods.toml mandatory=true)' },
];

async function fetchJson(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: UA, redirect: 'follow' });
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
      return await r.json();
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
    }
  }
  throw lastErr;
}

async function fetchBuffer(url, tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: UA, redirect: 'follow' });
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

const projectCache = new Map();
async function getProject(idOrSlug) {
  if (projectCache.has(idOrSlug)) return projectCache.get(idOrSlug);
  const p = await fetchJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(idOrSlug)}`);
  projectCache.set(idOrSlug, p);
  projectCache.set(p.id, p);
  return p;
}

async function getModrinthVersions(projectId) {
  const q = `loaders=${encodeURIComponent(JSON.stringify([LOADER]))}&game_versions=${encodeURIComponent(JSON.stringify([MC_VERSION]))}`;
  return fetchJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(projectId)}/version?${q}`);
}

function pickPrimaryFile(v) {
  const files = v.files || [];
  let f = files.find((x) => x.primary);
  if (!f) f = files.find((x) => !/(?:^|[-_])(api|sources|javadoc)\.jar$/i.test(x.filename));
  if (!f) f = files[0];
  return f;
}

function pickVersion(versions, { allowBeta = false } = {}) {
  const sorted = [...versions].sort((a, b) => Date.parse(b.date_published) - Date.parse(a.date_published));
  // Prefer a stable release; several mods (BOP/TerraBlender/GlitchCore/MezzConfig)
  // only publish 1.21.1 builds tagged "beta" on Modrinth, so fall back to the
  // newest beta/alpha when no release exists (recorded in the manifest).
  for (const type of allowBeta ? ['release', 'beta', 'alpha'] : ['release', 'beta', 'alpha']) {
    const hit = sorted.find((v) => v.version_type === type);
    if (hit) return hit;
  }
  return null;
}

const chosen = new Map(); // key: project id/slug -> entry
const incompatibleNotes = [];

async function resolveModrinth(idOrSlug, reason, opts = {}) {
  const project = await getProject(idOrSlug);
  const key = project.id;
  if (chosen.has(key)) {
    chosen.get(key).requiredBy.push(reason);
    return chosen.get(key);
  }
  const allowBeta = project.slug === 'biomes-o-plenty';
  const versions = await getModrinthVersions(project.id);
  let v = pickVersion(versions, { allowBeta });
  if (opts.forceVersionId) {
    v = versions.find((x) => x.id === opts.forceVersionId) || (await fetchJson(`https://api.modrinth.com/v2/version/${opts.forceVersionId}`));
  }
  if (!v) {
    throw new Error(`No ${LOADER} ${MC_VERSION} version found for Modrinth project ${project.slug} (${project.title}); total versions=${versions.length}`);
  }
  const file = pickPrimaryFile(v);
  const entry = {
    source: 'modrinth',
    project_id: project.id,
    slug: project.slug,
    title: project.title,
    category: opts.category || 'dependency',
    target: opts.target || 'both',
    client_side: project.client_side,
    server_side: project.server_side,
    version_id: v.id,
    version_number: v.version_number,
    version_name: v.name,
    version_type: v.version_type,
    published: v.date_published,
    game_versions: v.game_versions,
    loaders: v.loaders,
    file: {
      filename: file.filename,
      url: file.url,
      size: file.size,
      sha1: file.hashes?.sha1 || null,
      sha512: file.hashes?.sha512 || null,
    },
    dependencies: v.dependencies || [],
    requiredBy: [reason],
  };
  chosen.set(key, entry);
  // record incompatible notes
  for (const d of entry.dependencies) {
    if (d.dependency_type === 'incompatible') {
      try {
        const p = await getProject(d.project_id);
        incompatibleNotes.push({ mod: project.slug, incompatibleWith: p.slug, title: p.title });
      } catch (e) {
        incompatibleNotes.push({ mod: project.slug, incompatibleWith: d.project_id, title: `(unresolvable project id: ${e.message})` });
      }
    }
  }
  // resolve required dependencies
  for (const d of entry.dependencies) {
    if (d.dependency_type !== 'required') continue;
    if (d.project_id) {
      const depProject = await getProject(d.project_id);
      // If the dependency is bundled (embedded) we still may have to install; Modrinth only lists required external.
      await resolveModrinth(depProject.id, `${project.slug} -> required`, { forceVersionId: d.version_id || undefined, category: 'dependency', target: 'both' });
    }
  }
  return entry;
}

async function resolveCurseForge(spec) {
  const projectId = spec.curseforge;
  const all = [];
  for (let index = 0; index < 40; index += 50) {
    const page = await fetchJson(
      `https://www.curseforge.com/api/v1/mods/${projectId}/files?pageSize=50&index=${index}&sort=dateCreated&sortOrder=desc`,
    );
    const rows = page.data || [];
    all.push(...rows);
    if (rows.length < 50) break;
  }
  const candidates = all
    .filter((f) => (f.gameVersions || []).includes(MC_VERSION) && (f.gameVersions || []).includes('NeoForge'))
    .filter((f) => f.releaseType === 1)
    .filter((f) => /\.jar$/i.test(f.fileName) && !/sources|javadoc|fabric/i.test(f.fileName))
    .sort((a, b) => Date.parse(b.dateCreated) - Date.parse(a.dateCreated));
  if (!candidates.length) throw new Error(`No 1.21.1 NeoForge CurseForge file for project ${projectId}`);
  const f = candidates[0];
  const entry = {
    source: 'curseforge',
    project_id: projectId,
    slug: spec.slug,
    title: spec.title,
    category: spec.category || 'content',
    target: 'both',
    client_side: 'required',
    server_side: 'required',
    version_id: String(f.id),
    version_number: f.fileName.replace(/^twilightforest-1\.21\.1-/, '').replace(/-universal\.jar$/, ''),
    version_name: f.displayName,
    version_type: f.releaseType === 1 ? 'release' : 'beta',
    published: f.dateCreated,
    game_versions: (f.gameVersions || []).filter((v) => v === MC_VERSION),
    loaders: ['neoforge'],
    file: {
      filename: f.fileName,
      url: `https://www.curseforge.com/api/v1/mods/${projectId}/files/${f.id}/download`,
      fallback_url: `https://edge.forgecdn.net/files/${Math.floor(f.id / 1000)}/${String(f.id % 1000).padStart(3, '0')}/${encodeURIComponent(f.fileName)}`,
      size: f.fileLength,
      sha1: f.hashes?.sha1 || null,
      sha512: null,
    },
    dependencies: [],
    requiredBy: ['wanted list'],
  };
  chosen.set(`cf:${projectId}`, entry);
  return entry;
}

function sha1Of(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

async function download(entry) {
  if (path.basename(entry.file.filename) !== entry.file.filename) throw new Error('Invalid mod filename');
  const dst = path.join(DOWNLOADS, entry.file.filename);
  const expected = entry.file.sha1 || entry.file.verified_sha1;
  fs.mkdirSync(DOWNLOADS, { recursive: true });
  const cached = fs.existsSync(dst) && fs.statSync(dst).size === entry.file.size ? fs.readFileSync(dst) : null;
  const okExisting = cached && expected && sha1Of(cached) === expected;
  let buf = cached;
  if (!okExisting) {
    try {
      buf = await fetchBuffer(entry.file.url);
    } catch (e) {
      if (entry.file.fallback_url) buf = await fetchBuffer(entry.file.fallback_url);
      else throw e;
    }
  }
  const sha1 = okExisting ? expected : sha1Of(buf);
  if (expected && sha1 !== expected) {
    throw new Error(`sha1 mismatch for ${entry.file.filename}: expected ${expected}, got ${sha1}`);
  }
  if (buf.length !== entry.file.size) {
    throw new Error(`size mismatch for ${entry.file.filename}: expected ${entry.file.size}, got ${buf.length}`);
  }
  if (!okExisting) fs.writeFileSync(dst, buf);
  entry.file.local_path = path.relative(ROOT, dst).replaceAll('\\', '/');
  entry.file.verified_sha1 = sha1;
  entry.file.bytes = buf.length;
  return entry;
}

if (process.argv.includes('--locked')) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'mod-manifest.json'), 'utf8'));
  for (const entry of manifest.mods) {
    if (!entry.file.sha1 && !entry.file.verified_sha1) throw new Error('Missing checksum for ' + entry.file.filename);
    await download(entry);
  }
  console.log('Verified ' + manifest.mods.length + ' locked mods.');
  process.exit(0);
}

const manifest = {
  generatedAt: new Date().toISOString(),
  minecraft: MC_VERSION,
  loader: LOADER,
  serverNeoForge: '21.1.268',
  clientNeoForge: '21.1.268',
  wanted: WANTED,
  mods: [],
  incompatibleNotes: [],
};

for (const spec of WANTED) {
  if (spec.curseforge) {
    await resolveCurseForge(spec);
  } else {
    await resolveModrinth(spec.slug, spec.reason || 'wanted list', { category: spec.category, target: spec.target || 'both' });
  }
}

// Trigger resolution loop for any deps added during the loop (resolveModrinth recurses, so also handle curseforge none)
for (const entry of chosen.values()) {
  await download(entry);
  manifest.mods.push(entry);
}

manifest.mods.sort((a, b) => {
  const order = (e) => (e.category === 'content' ? 0 : e.category === 'qol' ? 1 : 2);
  const d = order(a) - order(b);
  return d || a.slug.localeCompare(b.slug);
});
manifest.incompatibleNotes = incompatibleNotes;

fs.writeFileSync(path.join(ROOT, 'mod-manifest.json'), JSON.stringify(manifest, null, 2));

console.log(`Resolved ${manifest.mods.length} mod files (${manifest.mods.filter((m) => m.category === 'content').length} content, ${manifest.mods.filter((m) => m.category === 'qol').length} QoL, ${manifest.mods.filter((m) => m.category === 'dependency').length} dependencies):\n`);
for (const m of manifest.mods) {
  const env = m.source === 'modrinth' ? `client=${m.client_side} server=${m.server_side}` : 'client=required server=required';
  console.log(`- [${m.category}] ${m.title} (${m.slug}) ${m.version_number} [${m.version_type}] ${env}`);
  console.log(`    file: ${m.file.filename} (${(m.file.bytes / 1048576).toFixed(2)} MB) sha1=${m.file.verified_sha1.slice(0, 12)}…`);
  console.log(`    requiredBy: ${m.requiredBy.join('; ')}`);
  const req = (m.dependencies || []).filter((d) => d.dependency_type === 'required');
  if (req.length) console.log(`    requires: ${req.map((d) => d.project_id).join(', ')}`);
}
if (incompatibleNotes.length) {
  console.log('\nIncompatibility notes:');
  for (const n of incompatibleNotes) console.log(`  ${n.mod} declares incompatible with ${n.incompatibleWith} (${n.title})`);
}
