#!/usr/bin/env node
/**
 * Build the client-side Baritone warm-up bridge mod with plain javac/jar (no
 * Gradle, no network): compiles against the NeoForge 1.21.1 client libraries
 * already present in .hmc-home/mc/libraries, then packages a NeoForge mod jar.
 *
 *   node client-mods/baritone-bridge/build.mjs
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync, rmSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const MOD_ID = 'mcagent_baritone_bridge';
const VERSION = '0.1.0';
const BUILD = path.join(HERE, 'build');
const CLASSES = path.join(BUILD, 'classes');
const OUT_JAR = path.join(BUILD, `${MOD_ID}-${VERSION}.jar`);
const JAVA_HOME = process.env.JAVA_HOME;
const JAVAC = JAVA_HOME ? path.join(JAVA_HOME, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac') : 'javac';
const JAR = JAVA_HOME ? path.join(JAVA_HOME, 'bin', process.platform === 'win32' ? 'jar.exe' : 'jar') : 'jar';
const LIB_ROOT = path.join(ROOT, '.hmc-home', 'mc', 'libraries');

function walkJars(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJars(p, out);
    else if (ent.name.endsWith('.jar')) out.push(p);
  }
  return out;
}

function findClientJar() {
  const base = path.join(LIB_ROOT, 'net', 'minecraft', 'client');
  if (!existsSync(base)) return null;
  for (const d of readdirSync(base)) {
    const dir = path.join(base, d);
    if (!statSync(dir).isDirectory()) continue;
    const jar = readdirSync(dir).find((f) => f.endsWith('.jar'));
    if (jar) return path.join(dir, jar);
  }
  return null;
}

if (JAVA_HOME && !existsSync(path.join(JAVA_HOME, 'bin'))) {
  console.error(`JDK not found: ${JAVA_HOME} (set JAVA_HOME)`);
  process.exit(1);
}
const libs = walkJars(LIB_ROOT);
if (!libs.length) {
  console.error('Missing NeoForge client libraries. See docs/headlessmc.md before building the bridge.');
  process.exit(1);
}
const clientJar = findClientJar();
const cp = [...libs, ...(clientJar ? [clientJar] : [])];
if (!clientJar) console.warn('warning: Minecraft client jar not found under .hmc-home/mc/libraries');
const cpFile = path.join(BUILD, 'classpath.txt');
const argsFile = path.join(BUILD, 'javac.args');
rmSync(CLASSES, { recursive: true, force: true });
mkdirSync(path.join(CLASSES, 'META-INF'), { recursive: true });
writeFileSync(cpFile, cp.join(path.delimiter));

const sources = [];
function walkJava(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJava(p);
    else if (ent.name.endsWith('.java')) sources.push(p);
  }
}
walkJava(path.join(HERE, 'src', 'main', 'java'));
writeFileSync(argsFile, ['-encoding', 'UTF-8', '-source 21', '-target 21', '-Xlint:deprecation', '-d', CLASSES, '-cp', cp.join(path.delimiter), ...sources].join('\n'));

const comp = spawnSync(JAVAC, [`@${argsFile}`], { encoding: 'utf8', timeout: 180000 });
if (comp.status !== 0) {
  console.error('javac failed:\n', comp.error?.message || comp.stdout || '', comp.stderr || '');
  process.exit(comp.status || 1);
}
copyFileSync(path.join(HERE, 'src', 'main', 'resources', 'META-INF', 'neoforge.mods.toml'), path.join(CLASSES, 'META-INF', 'neoforge.mods.toml'));
const manifest = path.join(BUILD, 'MANIFEST.MF');
writeFileSync(manifest, `Manifest-Version: 1.0\r\nImplementation-Title: ${MOD_ID}\r\nImplementation-Version: ${VERSION}\r\n\r\n`);
rmSync(OUT_JAR, { force: true });
const jar = spawnSync(JAR, ['cfm', OUT_JAR, manifest, '-C', CLASSES, '.'], { encoding: 'utf8', timeout: 60000 });
if (jar.status !== 0) {
  console.error('jar failed:\n', jar.error?.message || jar.stdout || '', jar.stderr || '');
  process.exit(jar.status || 1);
}
writeFileSync(path.join(BUILD, 'build-info.json'), JSON.stringify({ builtAt: new Date().toISOString(), modId: MOD_ID, version: VERSION, jar: OUT_JAR, bytes: statSync(OUT_JAR).size, sources: sources.map((s) => path.relative(ROOT, s)) }, null, 2));
console.log(`built ${OUT_JAR} (${statSync(OUT_JAR).size} bytes)`);
