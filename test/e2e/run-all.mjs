#!/usr/bin/env node
/**
 * Full e2e runner: local test servers -> unit tests -> stdio smoke -> vanilla
 * (Mineflayer) -> adapted (NeoForge + azalea-bridge signature & marker) ->
 * minecraftagentmux-compat (self-developed NeoForge compat mod) -> headlessmc (real NeoForge
 * client) -> stop servers -> cleanup verification.
 *
 *   node test/e2e/run-all.mjs [--keep-servers] [--skip-unit]
 *
 * Assumes the local test servers are prepared under servers/ (see servers/README.md).
 * Services are managed via scripts/servers.mjs (ports 25570-25574) and the MCP
 * HTTP server uses port 8767. Everything is stopped and verified at the end.
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync, copyFileSync, existsSync, readdirSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ROOT, EVIDENCE, RESULTS, LOGS, ensureEvidenceDirs, listProcesses, summarizeProcesses, tail, waitFor } from './lib.mjs';

const argv = process.argv.slice(2);
const keepServers = argv.includes('--keep-servers');
const skipUnit = argv.includes('--skip-unit');
const PORT = 8767;

function run(label, args, { timeoutMs = 900000, log = true } = {}) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: timeoutMs, env: { ...process.env }, maxBuffer: 64 * 1024 * 1024 });
  const ms = Date.now() - t0;
  const out = `${r.stdout || ''}${r.stderr ? '\n[stderr]\n' + r.stderr : ''}`;
  if (log) writeFileSync(path.join(LOGS, `${label}.log`), out);
  console.log(`\n--- ${label} (exit ${r.status}, ${ms}ms) ---`);
  const lines = out.split(/\r?\n/);
  for (const l of lines.slice(-14)) if (l.trim()) console.log('  ' + l);
  return { label, exitCode: r.status, ms, out, ok: r.status === 0 };
}

function tcpOpen(port, host = '127.0.0.1', timeoutMs = 800) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (v) => {
      try {
        s.destroy();
      } catch {}
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

async function main() {
  ensureEvidenceDirs();
  const summary = { startedAt: new Date().toISOString(), steps: [], reports: {}, cleanup: null };
  let failed = false;

  // 1) ensure test servers are running
  const status0 = spawnSync(process.execPath, ['scripts/servers.mjs', 'status'], { cwd: ROOT, encoding: 'utf8' });
  const runningCount = (status0.stdout.match(/^RUNNING/gm) || []).length;
  if (runningCount < 5) {
    const start = run('servers-start', ['scripts/servers.mjs', 'start', 'all'], { timeoutMs: 180000 });
    summary.steps.push({ name: 'servers-start', ok: start.ok });
    if (!start.ok) {
      console.error('Failed to start local test servers; aborting.');
      process.exit(1);
    }
  } else {
    console.log('[run-all] all 5 local test services already running');
  }

  // 2) unit tests
  if (!skipUnit) {
    const unitFiles = readdirSync(path.join(ROOT, 'test', 'unit')).filter((f) => f.endsWith('.test.mjs')).map((f) => `test/unit/${f}`);
    let unitOk = true;
    let unitOut = '';
    for (const f of unitFiles) {
      const r = spawnSync(process.execPath, ['--test', f], { cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
      unitOut += `\n=== ${f} (exit ${r.status})\n${r.stdout || ''}${r.stderr || ''}`;
      const pass = (r.stdout || '').match(/pass (\d+)/);
      const fail = (r.stdout || '').match(/fail (\d+)/);
      console.log(`[run-all] ${f}: pass=${pass?.[1] ?? '?'} fail=${fail?.[1] ?? '?'} exit=${r.status}`);
      if (r.status !== 0) unitOk = false;
    }
    writeFileSync(path.join(LOGS, 'unit-tests.log'), unitOut);
    summary.steps.push({ name: 'unit-tests', ok: unitOk });
    if (!unitOk) failed = true;
  }

  // 3) e2e scenarios
  const scenarios = [
    { label: 'e2e-stdio-smoke', args: ['test/e2e/stdio-smoke.mjs'], report: 'e2e-stdio-smoke.json', timeoutMs: 180000 },
    { label: 'e2e-vanilla', args: ['test/e2e/vanilla.mjs'], report: 'e2e-vanilla.json', timeoutMs: 240000 },
    { label: 'e2e-nav', args: ['test/e2e/nav.mjs'], report: 'e2e-nav.json', timeoutMs: 900000 },
    { label: 'e2e-adapted', args: ['test/e2e/adapted.mjs'], report: 'e2e-adapted.json', timeoutMs: 240000 },
    { label: 'e2e-minecraftagentmux-compat', args: ['test/e2e/mcagent-compat.mjs'], report: 'e2e-minecraftagentmux-compat.json', timeoutMs: 240000 },
    { label: 'e2e-headlessmc', args: ['test/e2e/headlessmc.mjs'], report: 'e2e-headlessmc.json', timeoutMs: 420000 },
  ];
  for (const sc of scenarios) {
    const r = run(sc.label, sc.args, { timeoutMs: sc.timeoutMs });
    let reportSummary = null;
    let reportFailedNames = [];
    try {
      const rep = JSON.parse(readFileSyncSafe(path.join(RESULTS, sc.report)));
      reportSummary = rep.summary;
      reportFailedNames = (rep.checks || []).filter((c) => !c.ok).map((c) => c.name);
    } catch {
      /* ignore */
    }
    summary.steps.push({ name: sc.label, ok: r.ok && reportSummary?.failed === 0, exitCode: r.exitCode, ms: r.ms, checks: reportSummary || null });
    summary.reports[sc.label] = sc.report;
    if (reportSummary) console.log(`[run-all] ${sc.label}: ${reportSummary.passed}/${reportSummary.total} checks` + (reportFailedNames.length ? ` FAILED: ${reportFailedNames.join('; ')}` : ''));
    if (!r.ok || (reportSummary && reportSummary.failed > 0)) failed = true;
  }

  // 4) copy key logs into evidence/ and build the route matrix from actual e2e reports
  const logCopies = [
    ['run/logs/vanilla-server.log', 'vanilla-server.log'],
    ['run/logs/neoforge-unpatched-server.log', 'neoforge-unpatched-server.log'],
    ['run/logs/neoforge-patched-server.log', 'neoforge-patched-server.log'],
    ['run/logs/neoforge-mcagent-server.log', 'neoforge-minecraftagentmux-server.log'],
    ['run/logs/marker-proxy.log', 'marker-proxy.log'],
    ['run/logs/headlessmc-mcp.log', 'headlessmc-mcp.log'],
    ['.hmc-home/xdg-data/headlessmc/client/mc-agent-neoforge/logs/latest.log', 'headlessmc-client-latest.log'],
    ['.hmc-home/xdg-state/headlessmc/logs/headlessmc.log', 'headlessmc-launcher.log'],
  ];
  const copiedLogs = [];
  for (const [src, dst] of logCopies) {
    try {
      if (existsSync(path.join(ROOT, src))) {
        copyFileSync(path.join(ROOT, src), path.join(LOGS, dst));
        copiedLogs.push({ src, dst });
      }
    } catch (e) {
      console.warn(`[run-all] could not copy ${src}: ${e.message}`);
    }
  }
  try {
    const readReport = (f) => JSON.parse(readFileSync(path.join(RESULTS, f), 'utf8'));
    const stepsOf = (rep) => Object.fromEntries((rep.steps || []).map((s) => [s.name, s.data]));
    const matrix = [];
    const addEntry = (scenario, server, stepName, data, reportSummary) => {
      if (!data) return;
      matrix.push({
        scenario,
        target: data.host && data.port ? `${data.host}:${data.port}` : null,
        server,
        mode: data.mode,
        backend: data.backend,
        adapter: data.adapter ?? null,
        fromCache: data.fromCache ?? null,
        connectDurationMs: data.connectDurationMs ?? null,
        processModel: data.processModel ? { launchesGameClient: data.processModel.launchesGameClient, gamePid: data.processModel.gamePid ?? null, hmcMcpPid: data.processModel.hmcMcpPid ?? null } : null,
        reason: data.decision?.reason ?? data.reason ?? null,
        evidence: data.decision?.evidence ?? data.evidence ?? [],
        scenarioChecks: reportSummary || null,
      });
    };
    try {
      const r = readReport('e2e-vanilla.json');
      addEntry('vanilla', 'local vanilla 1.21.1 (Mineflayer target, no client)', 'mc_connect', stepsOf(r).mc_connect, r.summary);
    } catch {}
    try {
      const r = readReport('e2e-adapted.json');
      const st = stepsOf(r);
      addEntry('adapted-signature', 'NeoForge 21.1.248 + rollinggate-required + azalea-bridge 2.5.0 coremod (no marker)', 'A: mc_connect 25572', st['A: mc_connect 25572'], r.summary);
      addEntry('adapted-explicit-marker', 'marker-proxy 25573 -> patched server, SLP advertises [minecraftagentmux:adapter=azalea-bridge]', 'B: mc_connect 25573', st['B: mc_connect 25573'], r.summary);
    } catch {}
    try {
      const r = readReport('e2e-minecraftagentmux-compat.json');
      const st = stepsOf(r);
      addEntry('adapted-minecraftagentmux-compat', 'NeoForge 21.1.248 + rollinggate-required + mcagent-testmod + self-developed minecraftagentmux-compat mod (SLP marker [minecraftagentmux:adapter=minecraftagentmux-compat])', 'A: mc_connect 25574', st['A: mc_connect 25574'], r.summary);
    } catch {}
    try {
      const r = readReport('e2e-headlessmc.json');
      const st = stepsOf(r);
      addEntry('headlessmc', 'NeoForge 21.1.248 + rollinggate-required (rejects protocol bot; no compat adapter)', 'mc_connect 25571', st['mc_connect 25571'], r.summary);
    } catch {}
    const targetByScenario = { vanilla: '127.0.0.1:25570', 'adapted-signature': '127.0.0.1:25572', 'adapted-explicit-marker': '127.0.0.1:25573', 'adapted-minecraftagentmux-compat': '127.0.0.1:25574', headlessmc: '127.0.0.1:25571' };
    for (const e of matrix) {
      if (!e.target) e.target = targetByScenario[e.scenario] || null;
    }
    writeFileSync(path.join(RESULTS, 'route-matrix.json'), JSON.stringify({ generatedAt: new Date().toISOString(), entries: matrix }, null, 2));
    console.log(`[run-all] route matrix: ${matrix.map((m) => `${m.scenario}=${m.mode}`).join(', ')}`);
  } catch (e) {
    console.warn('[run-all] route matrix build failed:', e.message);
  }
  summary.copiedLogs = copiedLogs;

  // 5) stop local test servers + verify cleanup
  if (!keepServers) {
    const stop = run('servers-stop', ['scripts/servers.mjs', 'stop', 'all'], { timeoutMs: 120000 });
    summary.steps.push({ name: 'servers-stop', ok: stop.ok });
  }

  // wait for ports to close
  const ports = [25570, 25571, 25572, 25573, 25574, PORT];
  const portState = {};
  for (const p of ports) {
    const closed = await waitFor(async () => !(await tcpOpen(p)), 15000, 500);
    portState[p] = closed ? 'closed' : 'STILL LISTENING';
  }
  const procs = summarizeProcesses(listProcesses());
  const ourServerPids = [];
  // clean leftover minecraft-agent-mux MCP node processes tied to this project? report only.
  const cleanup = {
    at: new Date().toISOString(),
    keepServers,
    ports: portState,
    portsAllClosed: Object.values(portState).every((v) => v === 'closed'),
    processes: procs,
    leftoverJava: procs.javaPids,
    leftoverHeadlessMc: procs.headlessmc,
    headlessmcCount: procs.headlessmcCount,
    zombieClientFree: procs.headlessmcCount === 0,
  };
  summary.cleanup = cleanup;
  writeFileSync(path.join(RESULTS, 'cleanup.json'), JSON.stringify(cleanup, null, 2));
  console.log('[run-all] cleanup:', JSON.stringify({ portsAllClosed: cleanup.portsAllClosed, javaPids: cleanup.leftoverJava, headlessmc: cleanup.leftoverHeadlessMc }));
  if (!cleanup.portsAllClosed || cleanup.headlessmcCount !== 0) failed = true;

  summary.finishedAt = new Date().toISOString();
  summary.ok = !failed;
  writeFileSync(path.join(RESULTS, 'e2e-summary.json'), JSON.stringify(summary, null, 2));
  console.log(`\n[run-all] overall: ${failed ? 'FAILED' : 'PASSED'} — summary: ${path.join(RESULTS, 'e2e-summary.json')}`);
  process.exit(failed ? 1 : 0);
}

function readFileSyncSafe(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

main().catch((e) => {
  console.error('[run-all] fatal', e?.stack || e);
  process.exit(1);
});
