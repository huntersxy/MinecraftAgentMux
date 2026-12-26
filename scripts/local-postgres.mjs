#!/usr/bin/env node
/**
 * Local development PostgreSQL manager for MinecraftAgentMux.
 *
 * Uses the portable PostgreSQL distribution under .local/pg (ignored by git):
 *   .local/pg/dist/pgsql/bin  binaries
 *   .local/pg/data            cluster data directory
 *   .local/pg/postgres.log    server log
 *
 * Commands: download | start | stop | status | migrate | url
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync, createWriteStream, existsSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, rmSync, statSync,
} from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PG_ROOT = path.join(ROOT, '.local', 'pg');
const DIST = path.join(PG_ROOT, 'dist', 'pgsql');
const BIN = path.join(DIST, 'bin');
const DATA = path.join(PG_ROOT, 'data');
const LOG = path.join(PG_ROOT, 'postgres.log');
const ZIP = path.join(PG_ROOT, 'postgresql-17.6-windows-x64.zip');
const PG_URL = 'https://get.enterprisedb.com/postgresql/postgresql-17.6-1-windows-x64-binaries.zip';
const HOST = '127.0.0.1';
const PORT = '55432';
const USER = 'postgres';
const DATABASE = 'mcagent';
const MIGRATIONS = path.join(ROOT, 'migrations', 'postgres');

function exe(name) {
  return path.join(BIN, process.platform === 'win32' ? `${name}.exe` : name);
}

function run(file, args, options = {}) {
  const result = spawnSync(file, args, { stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'ignore', encoding: 'utf8' });
  return result;
}

function checkBinaries() {
  if (!existsSync(exe('initdb')) || !existsSync(exe('pg_ctl'))) {
    console.error('Portable PostgreSQL is not installed under .local/pg/dist/pgsql.');
    console.error('Run: node scripts/local-postgres.mjs download');
    process.exit(1);
  }
}

async function download(url, target) {
  mkdirSync(PG_ROOT, { recursive: true });
  if (existsSync(target) && statSync(target).size > 300 * 1024 * 1024) return;
  console.log(`Downloading ${url} ...`);
  await new Promise((resolve, reject) => {
    const request = https.get(url, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        download(new URL(response.headers.location, url).toString(), target).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        reject(new Error(`HTTP ${response.statusCode}`));
        return;
      }
      const out = createWriteStream(target);
      response.pipe(out);
      out.on('finish', () => {
        out.close(resolve);
      });
      out.on('error', reject);
    });
    request.on('error', reject);
  });
}

function extract() {
  const result = run('tar.exe', ['-xf', ZIP, '-C', path.join(PG_ROOT, 'dist')]);
  if (result.status !== 0) throw new Error('Failed to extract PostgreSQL archive');
}

function ready() {
  if (!existsSync(exe('pg_isready'))) return false;
  return run(exe('pg_isready'), ['-h', HOST, '-p', PORT, '-U', USER]).status === 0;
}

function initCluster() {
  if (existsSync(DATA)) return;
  mkdirSync(PG_ROOT, { recursive: true });
  console.log('Initializing PostgreSQL cluster...');
  const result = run(exe('initdb'), ['-D', DATA, '-U', USER, '-A', 'trust', '-E', 'UTF8', '--locale=C'], { capture: true });
  if (result.status !== 0) {
    console.error(result.stdout || '');
    console.error(result.stderr || '');
    throw new Error('initdb failed');
  }
}

function ensureDatabase() {
  const exists = run(exe('psql'), ['-h', HOST, '-p', PORT, '-U', USER, '-d', 'postgres', '-tAc', `SELECT 1 FROM pg_database WHERE datname = '${DATABASE}'`], { capture: true });
  if ((exists.stdout || '').trim() === '1') return;
  const created = run(exe('createdb'), ['-h', HOST, '-p', PORT, '-U', USER, DATABASE], { capture: true });
  if (created.status !== 0) throw new Error(created.stderr || 'createdb failed');
}

function applyMigrations() {
  if (!existsSync(MIGRATIONS)) return;
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    const result = run(exe('psql'), ['-h', HOST, '-p', PORT, '-U', USER, '-d', DATABASE, '-v', 'ON_ERROR_STOP=1', '-f', path.join(MIGRATIONS, file)], { capture: true });
    if (result.status !== 0) {
      console.error(result.stdout || '');
      console.error(result.stderr || '');
      throw new Error(`Migration failed: ${file}`);
    }
    console.log(`Applied migration ${file}`);
  }
}

function startPostgres() {
  // On Windows, postgres can inherit pg_ctl's output handles. A file keeps
  // those handles separate from Node's capture pipes and the caller's stdio.
  // The server writes its own output to LOG via -l.
  const outputDir = mkdtempSync(path.join(PG_ROOT, 'pg-ctl-'));
  const outputPath = path.join(outputDir, 'start.log');
  try {
    const output = openSync(outputPath, 'w');
    let result;
    try {
      result = spawnSync(exe('pg_ctl'), [
        '-D', DATA, '-l', LOG, '-o', `-p ${PORT} -c listen_addresses=${HOST}`, 'start',
      ], { stdio: ['ignore', output, output] });
    } finally {
      closeSync(output);
    }
    if (result.status !== 0) {
      const diagnostics = readFileSync(outputPath, 'utf8').trimEnd();
      if (diagnostics) console.error(diagnostics);
      if (result.error) console.error(result.error.message);
      if (existsSync(LOG)) console.error('See', LOG);
      throw new Error('pg_ctl start failed');
    }
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
  }
}

function start() {
  checkBinaries();
  initCluster();
  if (!ready()) {
    startPostgres();
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !ready()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    if (!ready()) throw new Error('PostgreSQL did not become ready');
  }
  ensureDatabase();
  applyMigrations();
  console.log(`PostgreSQL ready: postgresql://${USER}@${HOST}:${PORT}/${DATABASE}`);
}

function stop() {
  checkBinaries();
  if (!existsSync(DATA)) {
    console.log('No local cluster data directory.');
    return;
  }
  if (!ready()) {
    console.log('PostgreSQL is not running.');
    return;
  }
  run(exe('pg_ctl'), ['-D', DATA, '-m', 'fast', 'stop'], { capture: false });
  console.log('PostgreSQL stopped.');
}

function status() {
  checkBinaries();
  console.log(ready() ? `running at ${HOST}:${PORT}` : 'not running');
}

const command = process.argv[2] || 'status';
try {
  if (command === 'download') {
    await download(PG_URL, ZIP);
    mkdirSync(path.join(PG_ROOT, 'dist'), { recursive: true });
    extract();
    console.log('Portable PostgreSQL extracted.');
  } else if (command === 'start') {
    start();
  } else if (command === 'stop') {
    stop();
  } else if (command === 'status') {
    status();
  } else if (command === 'migrate') {
    checkBinaries();
    if (!ready()) throw new Error('PostgreSQL is not running; run start first');
    applyMigrations();
  } else if (command === 'url') {
    console.log(`postgresql://${USER}@${HOST}:${PORT}/${DATABASE}`);
  } else {
    console.error(`Unknown command "${command}". Use download|start|stop|status|migrate|url.`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
