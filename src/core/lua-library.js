import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { AgentError, CODES } from './errors.js';
import { scopeFromAgent } from './memory/scope.js';

const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
const stamp = () => new Date().toISOString();

function environment(agent) {
  const mods = agent.serverMods;
  const versions = (mods?.installed || []).map(m => [m.id, m.version]).sort();
  return digest(JSON.stringify([agent.session.version, mods?.complete, versions,
    mods?.complete ? null : (mods?.hash || agent.session.unverifiedWorldId || agent.session.connectedAt)]));
}

function metadata({ code, ...info }, env) {
  const compatible = info.environment === env;
  return { ...info, compatible, ready: compatible && !info.disabled && info.verified && info.misses < 3 };
}

// Source stays on the local Agent. A restart never auto-executes stored code.
// Named invocations send the selected revision inline to avoid stale server caches.
export class LuaLibrary {
  constructor(dir) {
    this.file = path.join(dir, 'lua-skills.json');
    this.entries = [];
    if (existsSync(this.file)) {
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.entries)) throw new Error('Invalid Lua library');
      this.entries = data.entries;
    }
  }

  save(entries) {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    writeFileSync(tmp, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
    renameSync(tmp, this.file);
    this.entries = entries;
  }

  suggest(agent, text) {
    const server = scopeFromAgent(agent).serverKey;
    const env = environment(agent);
    const seen = new Set();
    const suggestions = [];
    const target = text.toLowerCase();
    for (const row of this.entries) {
      if (row.server !== server || seen.has(row.name)) continue;
      seen.add(row.name);
      if (!metadata(row, env).ready) continue;
      const words = (row.name + ' ' + row.description).toLowerCase().split(/[^\p{L}\p{N}]+/u);
      if (words.some(word => word.length >= 2 && (target.includes(word) || (target.length >= 2 && word.includes(target))))) {
        suggestions.push(row.name);
      }
      if (suggestions.length >= 4) break;
    }
    return suggestions;
  }

  async handle(agent, args, send) {
    const scope = scopeFromAgent(agent);
    const server = scope.serverKey;
    const env = environment(agent);
    const { action, name } = args;
    const rows = this.entries.filter(e => e.server === server);
    const versions = rows.filter(e => e.name === name);
    const latest = versions[0];
    if (action === 'search' || action === 'history') {
      const q = (args.query || '').toLowerCase();
      const list = action === 'history' ? versions : rows.filter((v,i) => rows.findIndex(r => r.name === v.name) === i);
      return { ok: true, skills: list.filter(v => (v.name + ' ' + v.description).toLowerCase().includes(q))
        .map(v => metadata(v, env)) };
    }
    if (action === 'forget') {
      this.save(this.entries.filter(e => e.server !== server || e.name !== name));
      return { ok: true, removed: versions.length, serverCacheUnchanged: true };
    }
    if (action === 'unload' && latest) {
      const result = await send({ action, name });
      if (result.ok || result.error === 'script not found') {
        this.save(this.entries.map(e => e === latest ? { ...e, disabled: true } : e));
        return { ok: true, disabled: true };
      }
      return result;
    }
    if (action === 'get' && latest) return { ok: true, code: latest.code, skill: metadata(latest, env) };
    if (action === 'load' || action === 'rollback') {
      const prior = action === 'rollback' ? versions.find(v => v.revision === args.revision) : null;
      if (action === 'rollback' && !prior) throw new AgentError(CODES.INVALID_ARGS, 'Unknown revision');
      const code = prior?.code || args.code;
      const revision = digest(code + '\n' + env);
      const row = { server, name, code, revision, environment: env, updatedAt: stamp(),
        description: args.description || prior?.description || latest?.description || '',
        verified: false, misses: 0, runs: 0, successes: 0 };
      // One model turn can test and publish, but never replace the previous
      // revision on a failed observation or failed script assertion.
      let trial;
      if (args.verify === true) {
        trial = await send({ action: 'run', code, params: args.params });
        if (!trial.ok || trial.result?.ok === false) return { ...trial, ok: false, published: false };
        Object.assign(row, { verified: true, runs: 1, successes: 1, lastRun: stamp() });
      }
      const result = await send({ action: 'load', code, name });
      if (!result.ok) return result;
      const keep = this.entries.filter(e => e.server !== server || e.name !== name);
      const history = versions.filter(e => e.revision !== revision).slice(0, 4);
      this.save([row, ...history, ...keep].slice(0, 256));
      return { ...result, ...(trial && { ...trial, published: true }), skill: metadata(row, env) };
    }
    if (action === 'verify' && !latest) throw new AgentError(CODES.INVALID_ARGS, 'No saved skill to verify');
    if (latest && (action === 'run' || action === 'verify')) {
      if (action === 'run' && (latest.disabled || !metadata(latest, env).compatible || latest.misses >= 3)) {
        return { ok: false, error: 'Revalidate with action=verify before reuse', skill: metadata(latest, env) };
      }
      const attempt = agent.memoryHub?.learning?.begin(scope, 'lua', name, latest.revision);
      let result;
      try {
        result = await send({ action: 'run', code: latest.code, params: args.params });
      } catch (error) {
        attempt?.finish(error.code === CODES.CANCELLED ? 'cancelled' : 'unverified', { scored: false, reason: error.code });
        throw error;
      }
      const valid = result.ok && result.result?.ok !== false;
      attempt?.finish(valid ? 'completed' : 'failed', { scored: false, reason: valid ? undefined : 'LUA_EXECUTION_FAILED' });
      const row = { ...latest, runs: latest.runs + 1, successes: latest.successes + Number(valid),
        misses: valid ? 0 : latest.misses + 1, verified: valid, lastRun: stamp() };
      if (valid && action === 'verify') {
        row.environment = env;
        row.disabled = false;
      }
      if (this.entries.includes(latest)) this.save(this.entries.map(e => e === latest ? row : e));
      return { ...result, ok: valid, skill: metadata(row, env) };
    }
    return send(args);
  }
}
