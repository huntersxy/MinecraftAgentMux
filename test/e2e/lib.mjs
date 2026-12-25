/**
 * Shared helpers for minecraft-agent-mux e2e tests: MCP HTTP server process control,
 * official MCP SDK Streamable HTTP client, structured checks/evidence and
 * process inspection (to prove whether a game client JVM was started).
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const EVIDENCE = path.join(ROOT, 'evidence');
export const RESULTS = path.join(EVIDENCE, 'results');
export const LOGS = path.join(EVIDENCE, 'logs');
export const SCREENSHOTS = path.join(EVIDENCE, 'screenshots');

// Keep test profiles and route-cache clears separate from normal CLI sessions.
export const testEnv = {
  MC_AGENT_SERVERS_FILE: path.join(ROOT, 'test', 'e2e', 'servers.json'),
  MC_AGENT_CACHE_FILE: path.join(ROOT, 'run', 'state', 'server-cache-e2e.json'),
  ...process.env,
};

export function ensureEvidenceDirs() {
  for (const d of [EVIDENCE, RESULTS, LOGS, SCREENSHOTS]) mkdirSync(d, { recursive: true });
}

export class Recorder {
  constructor(name) {
    ensureEvidenceDirs();
    this.name = name;
    this.report = { name, startedAt: new Date().toISOString(), checks: [], steps: [], notes: [] };
  }
  check(name, cond, detail) {
    const ok = !!cond;
    const entry = { name, ok };
    if (detail !== undefined) entry.detail = typeof detail === 'string' ? detail : detail;
    this.report.checks.push(entry);
    if (!ok) console.error(`  [FAIL] ${name}${detail !== undefined ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400) : ''}`);
    else console.log(`  [ok]   ${name}`);
    return ok;
  }
  note(text, data) {
    this.report.notes.push({ at: new Date().toISOString(), text, ...(data !== undefined ? { data } : {}) });
  }
  step(name, data) {
    this.report.steps.push({ name, at: new Date().toISOString(), ...(data !== undefined ? { data } : {}) });
  }
  summary() {
    const failed = this.report.checks.filter((c) => !c.ok);
    return { total: this.report.checks.length, passed: this.report.checks.length - failed.length, failed: failed.length, failedNames: failed.map((f) => f.name) };
  }
  save(extra = {}) {
    this.report.finishedAt = new Date().toISOString();
    this.report.summary = this.summary();
    Object.assign(this.report, extra);
    const file = path.join(RESULTS, `${this.name}.json`);
    writeFileSync(file, JSON.stringify(this.report, null, 2));
    console.log(`  -> report ${file} (${this.report.summary.passed}/${this.report.summary.total} checks passed)`);
    return { file, report: this.report };
  }
}

export function tail(file, n = 40) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).slice(-n).join('\n');
  } catch {
    return '';
  }
}

export function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export async function waitFor(fn, timeoutMs = 10000, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    await sleep(intervalMs);
  }
  return null;
}

export async function waitForLog(file, regex, timeoutMs = 8000) {
  return waitFor(() => {
    const text = readText(file);
    const m = text.match(regex);
    return m ? m[0] : null;
  }, timeoutMs, 250);
}

/** Start `node src/index.ts serve --port <port>` (or `MC_AGENT_E2E_ENTRY`) and wait for /healthz. */
export async function startMcpServer({ port = 8767, tag = 'e2e', extraEnv = {}, entry = process.env.MC_AGENT_E2E_ENTRY || 'src/index.ts' } = {}) {
  ensureEvidenceDirs();
  const logFile = path.join(LOGS, `mcp-server-${tag}.log`);
  const fd = openSync(logFile, 'w');
  const proc = spawn(process.execPath, [entry, 'serve', '--port', String(port)], {
    cwd: ROOT,
    env: { ...testEnv, MC_AGENT_PORT: String(port), ...extraEnv },
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  closeSync(fd);
  const baseUrl = `http://127.0.0.1:${port}`;
  const healthy = await waitFor(async () => {
    if (proc.exitCode !== null) return { exited: true };
    try {
      const r = await fetch(baseUrl + '/healthz', { signal: AbortSignal.timeout(1500) });
      if (!r.ok) return null;
      const j = await r.json();
      return j?.ok && j.pid === proc.pid ? j : null;
    } catch {
      return null;
    }
  }, 25000, 300);
  if (!healthy || healthy.exited) {
    try {
      proc.kill();
    } catch {}
    throw new Error(`minecraft-agent-mux MCP HTTP server did not start on ${baseUrl}. Log:\n${tail(logFile, 40)}`);
  }
  return {
    proc,
    port,
    baseUrl,
    logFile,
    async stop({ timeoutMs = 30000 } = {}) {
      const pid = proc.pid;
      try {
        await fetch(baseUrl + '/api/shutdown', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
      } catch {
        /* ignore */
      }
      const exited = await waitFor(() => proc.exitCode !== null, timeoutMs, 250);
      if (!exited) {
        try {
          proc.kill();
        } catch {}
        await waitFor(() => proc.exitCode !== null, 5000, 200);
      }
      return { pid, exited: proc.exitCode !== null, exitCode: proc.exitCode };
    },
  };
}

export async function createMcpClient(baseUrl, clientName = 'minecraft-agent-mux-e2e') {
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl + '/mcp'));
  const client = new Client({ name: clientName, version: '1.0.0' });
  await client.connect(transport);
  return {
    client,
    transport,
    async close() {
      try {
        await client.close();
      } catch {}
    },
  };
}

export async function callTool(client, name, args = {}, opts = {}) {
  const t0 = Date.now();
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await client.callTool({ name, arguments: args }, undefined, { timeout: opts.timeoutMs ?? 700000 });
      const text = (res.content || [])
        .filter((c) => c && c.type === 'text')
        .map((c) => c.text)
        .join('\n');
      let payload = res.structuredContent;
      if (payload === undefined) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = { rawText: text };
        }
      }
      const images = (res.content || []).filter((c) => c && c.type === 'image').map((c) => ({ mimeType: c.mimeType, base64Length: c.data?.length || 0 }));
      return { ok: !res.isError, isError: !!res.isError, payload, text, images, ms: Date.now() - t0 };
    } catch (e) {
      lastErr = e;
      // Transient local HTTP keep-alive hiccups ("fetch failed"): retry once after a short delay.
      if (attempt === 0 && /fetch failed/i.test(String(e?.message || ''))) {
        await sleep(250);
        continue;
      }
      break;
    }
  }
  return {
    ok: false,
    isError: true,
    thrown: true,
    payload: { ok: false, error: { code: 'CALL_THREW', message: lastErr?.message || String(lastErr), cause: lastErr?.cause?.code || lastErr?.cause?.message, stack: lastErr?.stack } },
    text: lastErr?.message || String(lastErr),
    ms: Date.now() - t0,
  };
}

function listProcessesViaPowerShell() {
  const tmpDir = path.join(ROOT, 'run', 'state');
  const tmp = path.join(tmpDir, `psprocs-${process.pid}-${Date.now()}.txt`);
  let fd = null;
  try {
    mkdirSync(tmpDir, { recursive: true });
    fd = openSync(tmp, 'w');
    const r = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-Command', 'Get-Process | ForEach-Object { "$($_.ProcessName)|$($_.Id)" }'],
      { stdio: ['ignore', fd, fd], windowsHide: true, timeout: 25000 },
    );
    closeSync(fd);
    fd = null;
    if (r.error) throw r.error;
    const out = readFileSync(tmp, 'utf8');
    const list = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^(.+)\|(\d+)$/);
      if (!m) continue;
      const name = /\.exe$/i.test(m[1]) ? m[1] : `${m[1]}.exe`;
      list.push({ name, pid: Number(m[2]), session: null, mem: null });
    }
    return list;
  } catch (e) {
    return [{ error: e.message }];
  } finally {
    try {
      if (fd !== null) closeSync(fd);
    } catch {}
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

export function listProcesses() {
  // Use a temp file instead of a stdout pipe so this also works in constrained
  // Windows sandboxes where child processes cannot open named pipes or where
  // tasklist is denied. Falls back to PowerShell Get-Process.
  const tmpDir = path.join(ROOT, 'run', 'state');
  const tmp = path.join(tmpDir, `tasklist-${process.pid}-${Date.now()}.txt`);
  let fd = null;
  let tasklistError = null;
  try {
    mkdirSync(tmpDir, { recursive: true });
    fd = openSync(tmp, 'w');
    const r = spawnSync('tasklist', ['/FO', 'CSV', '/NH'], { stdio: ['ignore', fd, fd], windowsHide: true, timeout: 20000 });
    closeSync(fd);
    fd = null;
    if (r.error) throw r.error;
    const out = readFileSync(tmp, 'utf8');
    if (/^\s*ERROR:/im.test(out)) throw new Error(out.trim().split(/\r?\n/)[0]);
    const list = out
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith('"'))
      .map((line) => {
        const cols = line.split('","').map((s) => s.replace(/^"|"$/g, ''));
        return { name: cols[0], pid: Number(cols[1]), session: cols[2], mem: cols[4] };
      })
      .filter((p) => Number.isFinite(p.pid));
    if (list.length) return list;
    throw new Error('tasklist returned no processes');
  } catch (e) {
    tasklistError = e.message;
  } finally {
    try {
      if (fd !== null) closeSync(fd);
    } catch {}
    try {
      unlinkSync(tmp);
    } catch {}
  }
  const ps = listProcessesViaPowerShell();
  if (ps.length && !ps[0].error) return ps;
  return [{ error: `tasklist failed (${tasklistError}); powershell failed (${ps[0]?.error || 'empty'})` }];
}

// A standalone scenario needs its own server, not an arbitrary number of Java processes.
export function checkServerBaseline(rec, baseline, ...names) {
  const expected = names.map((name) => {
    const file = path.join(ROOT, 'run', 'pids', name + '.json');
    return { name, pid: JSON.parse(readText(file) || '{}').pid };
  });
  rec.check('required test server JVMs are running and no HeadlessMC process is present',
    expected.every(({ pid }) => baseline.javaPids.includes(pid)) && baseline.headlessmcCount === 0,
    { expected, ...baseline });
}

export function summarizeProcesses(procs) {
  if (procs.some((p) => p.error)) {
    return { error: procs.find((p) => p.error).error, javaPids: [], javaCount: 0, headlessmc: [], headlessmcCount: 0 };
  }
  const java = procs.filter((p) => /^javaw?\.exe$/i.test(p.name || '')).map((p) => p.pid);
  const hmc = procs.filter((p) => /headlessmc/i.test(p.name || '')).map((p) => ({ name: p.name, pid: p.pid }));
  return { javaPids: java, javaCount: java.length, headlessmc: hmc, headlessmcCount: hmc.length };
}

export function fileSize(p) {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

export function extractFramesSummary(res) {
  // Shorten huge payloads stored in reports without losing important fields.
  const p = res?.payload;
  if (!p || typeof p !== 'object') return p;
  return p;
}
