import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AgentError, CODES } from '../errors.js';
import { normalizeScope, sameScope } from './scope.js';
import { clampInt } from '../util.js';

// Only compact terminal facts and explicitly supplied reports belong here.
// Raw arguments, scripts, chat, arbitrary result payloads and vectors stay out.
export class EpisodeMemory {
  constructor(file, { limit = 2000 } = {}) {
    this.file = file;
    this.limit = clampInt(limit, 20, 20000, 2000);
    this.rows = [];
    if (file && existsSync(file)) {
      try {
        const data = JSON.parse(readFileSync(file, 'utf8'));
        if (data.version !== 1 || !Array.isArray(data.episodes)) throw new Error('Invalid episode store');
        this.rows = data.episodes;
      } catch (error) {
        // Do not overwrite an unreadable store with the next observation.
        this.readError = error;
      }
    }
  }

  _save(rows) {
    if (this.readError) throw this.readError;
    if (this.file) {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.' + randomUUID() + '.tmp';
      writeFileSync(tmp, JSON.stringify({ version: 1, episodes: rows }), 'utf8');
      renameSync(tmp, this.file);
    }
    this.rows = rows;
  }

  append(row) {
    if (row.id && this.rows.some((e) => e.id === row.id)) return null;
    const episode = { at: new Date().toISOString(), ...row, id: row.id || 'ep-' + randomUUID(), scope: normalizeScope(row.scope) };
    this._save([...this.rows, episode].slice(-this.limit));
    return episode;
  }

  // Deterministic keys make an interrupted v1 upgrade safe to retry.
  importHistory(entries) {
    const ids = new Set(this.rows.map((e) => e.id));
    const added = [];
    for (const entry of entries) {
      const history = entry.history || [entry];
      for (const [index, attempt] of history.entries()) {
        const id = 'legacy-' + entry.id + '-' + index;
        if (ids.has(id)) continue;
        const { summary, outcome, lessons, tags, tools, directiveId, source } = attempt;
        added.push({ id, at: attempt.at || entry.updatedAt, scope: normalizeScope(entry.scope),
          task: entry.task, experienceId: entry.id, kind: 'report', summary, outcome, lessons, tags, tools, directiveId, source });
      }
    }
    if (added.length) {
      const rows = [...this.rows, ...added].sort((a, b) => String(a.at).localeCompare(String(b.at)));
      this._save(rows.slice(-this.limit));
    }
  }

  history(experienceId) {
    return structuredClone(this.rows.filter((e) => e.experienceId === experienceId).slice(-20));
  }

  list({ scope, tool, target, outcome, strategy, experienceId, taskId, limit } = {}) {
    if (this.readError) throw this.readError;
    const rows = this.rows.filter((row) => (!scope || sameScope(row.scope, scope))
      && (!tool || row.tool === tool) && (!target || row.target === target)
      && (!outcome || row.outcome === outcome) && (!strategy || row.strategy === strategy)
      && (!experienceId || row.experienceId === experienceId)
      && (!taskId || [row.taskId, row.jobId, row.goalId, row.parentTaskId, row.stepId, row.attemptId].includes(taskId)));
    const episodes = rows.slice(-clampInt(limit, 1, 200, 20)).reverse();
    return { ok: true, action: 'episodes', scope, count: episodes.length, total: rows.length, episodes: structuredClone(episodes) };
  }

  clear(args, scope) {
    if (!scope?.serverKey || !scope.dimension || args.confirm !== true || args.allScopes) {
      throw new AgentError(CODES.INVALID_ARGS, 'clear_episodes requires confirm=true and a single current scope');
    }
    const keep = this.rows.filter((row) => !sameScope(row.scope, scope));
    const removed = this.rows.length - keep.length;
    if (removed) this._save(keep);
    return { ok: true, action: 'clear_episodes', scope, removed };
  }
}
