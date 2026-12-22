import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentError, CODES } from '../errors.js';
import { scopeFromAgent } from '../memory/scope.js';
import { clampInt } from '../util.js';
import { helperProfiles, publications } from './catalogue.js';
import { mentions, ModGuides } from './guides.js';

const clean = (value, limit = 100) => String(value || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, limit);
const modKey = (name) => clean(name).toLowerCase().replace(/[\s_-]/g, '');
const profileOf = (name) => helperProfiles.find((p) => p.names.some((n) => modKey(name) === modKey(n)));
const triggerNames = new Set(['unknown', 'automatic', 'sneak', 'standing', 'key']);
const authority = { player: 1, directive: 2, owner: 3, manual: 4 };
const instruction = {
  unknown: '触发方式待核实，勿猜测按键。', automatic: '按普通采集方式触发。',
  sneak: '采集时保持潜行。', standing: '采集时保持站立。', key: '需要专用按键，先确认客户端绑定。',
};

// Extract only structured facts. In-game text never becomes a command or key binding.
export function parseModFacts(message) {
  const text = clean(message, 500);
  const facts = [];
  for (const clause of text.split(/[。!！;；\n]/)) {
    if (/[？?]|有没有|是不是|可能|好像|假如|如果|要是|应该装|打算|建议|希望|或许|怎么|吗|\b(?:maybe|if|could|wish|does|can we|do we)\b/i.test(clause)) continue;
    const key = clause.match(/(?:按住|按下|按|快捷键是|热键是|hold|press)\s*([a-z0-9]{1,12})(?![a-z0-9])/i)?.[1];
    const disabled = /(?:没装|没有|没开|不支持|禁用|关闭|卸载|移除|关掉|取消了|不能用|用不了|失效|别用|不要用|\b(?:disabled|removed|uninstalled|no longer|not installed)\b)/i.test(clause);
    const present = /(?:有|装了|安装|支持|可以|能用|开了|开启|启用|已加|加了|记住|我们服|本服|这服|这个服|\b(?:installed|enabled|has|supports|use)\b)/i.test(clause);
    const trigger = /(?:不用|无需|不要|别|不能|不需要|松开|放开|without|don't)\s*(?:按住|按)?\s*(?:潜行|蹲|下蹲|shift|sneak)|站着/i.test(clause) ? 'standing'
      : /(?:潜行|蹲下|下蹲|蹲着|shift|sneak)/i.test(clause) ? 'sneak'
      : key || /(?:按键|快捷键|按住|热键|keybind|hotkey)/i.test(clause) ? 'key'
      : /(?:自动触发|直接砍|直接挖|自动生效|automatically)/i.test(clause) ? 'automatic' : 'unknown';
    if (!present && !disabled && trigger === 'unknown') continue;
    const keyHint = trigger === 'key' && key ? { keyHint: key.toUpperCase() } : {};
    const matched = helperProfiles.filter((profile) => profile.names.some((name) => mentions(clause, name)));
    for (const profile of matched) {
      facts.push({ mod: profile.id, enabled: !disabled, trigger: matched.length === 1 ? trigger : 'unknown', ...(matched.length === 1 && keyHint) });
    }
    if (matched.length) continue;
    if (!/(?:服|mod|模组|插件|安装|装了|启用|禁用|卸载|server|installed|enabled|disabled)/i.test(clause)) continue;
    const book = publications.find((b) => [b.name, ...b.aliases].some((n) => mentions(clause, n)));
    const named = clause.match(/(?:装了|安装了?|有|支持|禁用|卸载了?|移除了?|\b(?:installed|enabled|disabled|supports|has)\s+)\s*(?:mod[:： ]+)?([a-z][a-z0-9_.-]{2,60})/i);
    const chinese = clause.match(/(?:装了|安装了?|有|支持|禁用|卸载了?|移除了?)\s*(?:个叫|一个叫|个|一个)?[「“]?([\u3400-\u9fffA-Za-z0-9_-]{2,36}?)[」”]?\s*(?:的)?(?:辅助)?(?:模组|mod|插件)/i);
    const other = chinese?.[1] || named?.[1];
    if (book || other) {
      facts.push({ mod: book?.mod || other, enabled: !disabled, trigger, ...keyHint });
    }
  }
  return facts;
}

function formatMod(row, source) {
  const [id, version] = typeof row === 'string' ? row.split('@') : [row?.id || row?.modId || row?.modid, row?.version];
  if (!id || !/^[a-z0-9_.-]{1,100}$/i.test(id)) return null;
  return { id: id.toLowerCase(), name: clean(row?.name || row?.displayName || id), version: clean(version) || null, source };
}

export class ServerMods {
  constructor(agent) {
    this.agent = agent;
    this.file = path.join(agent.config.stateDir, 'server-mods.json');
    this.rows = [];
    this.guides = new ModGuides({ extra: agent.config.modGuides });
    this.installed = [];
    this.complete = false;
    try {
      if (existsSync(this.file)) {
        const data = JSON.parse(readFileSync(this.file, 'utf8'));
        if (!Array.isArray(data.entries)) throw new Error('Invalid server mods file');
        this.rows = data.entries;
      }
    } catch (error) { this.readError = error; }
  }

  server() {
    return this.agent.session?.host ? scopeFromAgent(this.agent).serverKey : null;
  }

  unbind() {
    this.installed = [];
    this.complete = false;
    this.boundServer = null;
    this.guidesTruncated = false;
    this.hash = null;
    this.guides = new ModGuides({ extra: this.agent.config.modGuides });
  }

  bind(backend, ping = {}) {
    const registry = backend.moddedRegistry || backend.bot?._moddedRegistry || backend.serverModInfo;
    const summary = registry?.summary || {};
    const loadedMods = registry?.loadedMods || summary.loadedMods;
    this.complete = summary.modListComplete === true && Array.isArray(loadedMods) && loadedMods.length <= 3000;
    this.hash = summary.hash || null;
    const entries = new Map();
    const add = (rows, source) => {
      if (!Array.isArray(rows)) return;
      for (const row of rows.slice(0, 3000)) {
        const mod = formatMod(row, source);
        if (mod) entries.set(mod.id, mod);
      }
    };
    if (!this.complete) {
      add(ping?.forgeData?.mods, 'ping');
      add(ping?.modinfo?.mods, 'ping');
      add(summary.mods, 'namespace');
    }
    add(loadedMods, 'loader');
    this.installed = [...entries.values()];
    this.guides = new ModGuides({
      pages: registry?.guides || [], minecraft: this.agent.session?.version,
      extra: this.agent.config.modGuides || [],
    });
    this.guidesTruncated = !!summary.guidesTruncated;
    this.boundServer = this.server();
    backend.serverMods = this;
  }

  _save(rows) {
    if (this.readError) throw this.readError;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    writeFileSync(tmp, JSON.stringify({ version: 1, entries: rows }, null, 2));
    renameSync(tmp, this.file);
    this.rows = rows;
  }

  remember(args, source = 'manual') {
    const serverKey = this.server();
    const name = clean(args.mod);
    const profile = profileOf(args.capability || name);
    if (args.capability && !profile) throw new AgentError(CODES.INVALID_ARGS, 'Unknown harvest capability');
    if (args.enabled !== undefined && typeof args.enabled !== 'boolean') throw new AgentError(CODES.INVALID_ARGS, 'Expected boolean enabled');
    const id = profile?.id || modKey(name);
    if (!serverKey || !id || !name) throw new AgentError(CODES.INVALID_ARGS, 'Current server and mod are required');
    const old = this.rows.find((r) => r.serverKey === serverKey && r.id === id);
    if (old && authority[old.source] > authority[source]) return old;
    if (args.trigger && !triggerNames.has(args.trigger)) throw new AgentError(CODES.INVALID_ARGS, 'Invalid mod trigger');
    const preserve = old?.source === source && old.enabled && args.enabled !== false && old.registryHash === (this.hash || undefined);
    const trigger = !args.trigger || (args.trigger === 'unknown' && source !== 'manual')
      ? (preserve ? old.trigger : 'unknown') : args.trigger;
    const keyHint = trigger === 'key' && (args.keyHint || (preserve && old.keyHint));
    const entry = {
      ...(keyHint && { keyHint: clean(keyHint, 12) }),
      ...(profile && this.hash && { registryHash: this.hash }),
      id, serverKey, name: name === profile?.id ? profile.name : name, source, trigger,
      enabled: args.enabled !== false, ...(profile && { capability: profile.id }),
      ...(source === 'manual' && args.note && { note: clean(args.note, 300) }),
      updatedAt: new Date().toISOString(),
    };
    if (old && ['name', 'source', 'trigger', 'keyHint', 'enabled', 'note', 'registryHash'].every((k) => old[k] === entry[k])) return old;
    this._save([...this.rows.filter((r) => r !== old), entry].slice(-1000));
    return entry;
  }

  observe(text, source) {
    if (!this.server()) return;
    try {
      for (const fact of parseModFacts(text)) this.remember(fact, source);
    } catch (error) {
      this.agent.logger?.warn?.('Could not persist server mod information', error.message);
    }
  }

  facts() {
    const key = this.server();
    return this.rows.filter((r) => r.serverKey === key);
  }

  harvestHelper(block) {
    if (!this.server() || this.server() !== this.boundServer) return null;
    const profile = helperProfiles.find((p) => p.blocks.test(String(block)));
    if (!profile) return null;
    const rule = this.helpers().find((h) => h.id === profile.id);
    return rule?.enabled ? { ...rule, tool: profile.tool, needsCanopy: profile.needsCanopy } : null;
  }

  helpers() {
    const result = [];
    const facts = this.facts();
    for (const profile of helperProfiles) {
      const mod = this.installed.find((m) => [m.id, m.name].some((name) => profileOf(name) === profile));
      const fact = facts.find((r) => r.capability === profile.id);
      if (!mod && !fact) continue;
      const trigger = fact?.trigger || 'unknown';
      const enabled = fact?.enabled !== false;
      const changed = !!(fact?.registryHash && this.hash && this.hash !== fact.registryHash);
      const source = fact?.source || mod.source;
      result.push({ id: profile.id, name: profile.name, enabled, trigger, source, mod: mod?.id || null,
        trusted: enabled && !!fact && !changed && ['owner', 'manual'].includes(source),
        hint: changed ? '服务器注册表已更换，请重新确认触发方式。'
          : enabled ? profile.hint + instruction[trigger] + (fact?.keyHint ? ' 玩家报告的按键 ' + fact.keyHint : '')
            : '此服已报告停用，请勿依赖。' });
    }
    return result;
  }

  summary() {
    return { complete: this.complete, count: this.installed.length, hash: this.hash, guidePages: this.guides.pages.filter((p) => p.source === 'book').length,
      guidesTruncated: this.guidesTruncated, helpers: this.helpers(), remembered: this.facts().length };
  }

  handle(args) {
    const action = args.action;
    if (action === 'remember_mod') return { ok: true, action, entry: this.remember(args) };
    if (action === 'forget_mod') {
      const name = clean(args.mod);
      if (!this.server() || !name) throw new AgentError(CODES.INVALID_ARGS, 'Current server and mod are required');
      const old = this.facts().find((r) => r.id === (profileOf(name)?.id || modKey(name)) || modKey(r.name) === modKey(name));
      if (old) this._save(this.rows.filter((r) => r !== old));
      return { ok: true, action, removed: old ? 1 : 0 };
    }
    const query = args.mod || args.query;
    const profile = query && profileOf(query);
    const mods = this.installed.filter((m) => !query || mentions(m.name, query) || mentions(m.id, query) ||
      (profile && (profileOf(m.name) === profile || profileOf(m.id) === profile)));
    const limit = clampInt(args.limit ?? args.maxCount, 1, 500, 100);
    const offset = clampInt(args.offset, 0, 3000, 0);
    return { ok: true, action: 'mods', ...this.summary(), mods: mods.slice(offset, offset + limit), matches: mods.length,
      truncated: mods.length > offset + limit, reports: this.facts().filter((r) => !query || mentions(r.name, query)
        || r.id === (profileOf(query)?.id || modKey(query))).slice(-limit) };
  }

  hints(query) {
    if (!this.server() || !query) return '';
    const lines = [];
    for (const helper of this.helpers()) {
      const profile = profileOf(helper.id);
      if (profile.topics.test(query) || profile.names.some((n) => mentions(query, n))) {
        lines.push('[' + helper.source + '] ' + helper.name + ' ' + (!helper.trusted && helper.enabled ? '用法未确认。' : '') + helper.hint);
      }
    }
    for (const fact of this.facts()) {
      if ((!fact.capability && mentions(query, fact.name)) || (fact.note && (mentions(query, fact.name) || profileOf(fact.id)?.topics.test(query)))) {
        const binding = fact.keyHint ? ' 玩家报告按键 ' + fact.keyHint + '，需确认绑定。' : '';
        lines.push('[' + fact.source + '] ' + fact.name + (fact.enabled ? ' 已报告可用。' + binding : ' 已报告停用。') + (fact.note || ''));
      }
    }
    const pages = this.guides.search({ query, automatic: true, length: 340 });
    for (const p of pages) {
      const book = this.guides.books.find((b) => b.mod === p.mod);
      const explicit = [p.mod, ...(book?.aliases || [])].some((name) => mentions(query, name));
      const fact = this.facts().find((r) => modKey(r.name) === modKey(p.mod));
      if (fact?.enabled === false || !(explicit || fact || this.installed.some((m) => m.id === p.mod))) continue;
      lines.push('[' + p.source + ' ' + p.mod + '] ' + p.title + ' ' + p.text + ' ' + (p.url || p.path));
    }
    return lines.join('\n').slice(0, 1500);
  }
}
