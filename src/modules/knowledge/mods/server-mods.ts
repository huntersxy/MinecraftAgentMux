import type { ClockPort, FileStorePort, HttpClientPort, IdPort, LoggerPort } from '../../../ports/platform.ts';
import { AgentError, CODES } from '../../../shared/errors.ts';
import { helperProfiles, publications } from './catalogue.ts';
import type { HelperProfile } from './catalogue.ts';
import { ModGuides, createGuideFetch, mentions } from './guides.ts';
import type { ModGuidesOptions } from './guides.ts';
import { clampInt, clean, errorMessage, firstTruthy, isRecord, isUnknownArray, readField } from './util.ts';

const modKey = (name: unknown): string => clean(name).toLowerCase().replace(/[\s_-]/g, '');
const profileOf = (name: unknown): HelperProfile | undefined =>
  helperProfiles.find((profile) => profile.names.some((alias) => modKey(name) === modKey(alias)));

export type ModTrigger = 'unknown' | 'automatic' | 'sneak' | 'standing' | 'key';

const triggerNames: ReadonlySet<string> = new Set(['unknown', 'automatic', 'sneak', 'standing', 'key']);
const authority: Readonly<Record<string, number>> = { player: 1, directive: 2, owner: 3, manual: 4 };
const instruction: Readonly<Record<ModTrigger, string>> = {
  unknown: '触发方式待核实，勿猜测按键。', automatic: '按普通采集方式触发。',
  sneak: '采集时保持潜行。', standing: '采集时保持站立。', key: '需要专用按键，先确认客户端绑定。',
};

function authorityOf(source: string): number {
  return authority[source] ?? 0;
}

function isModTrigger(value: unknown): value is ModTrigger {
  return typeof value === 'string' && triggerNames.has(value);
}

export interface ParsedModFact {
  mod: string;
  enabled: boolean;
  trigger: ModTrigger;
  keyHint?: string;
}

// Extract only structured facts. In-game text never becomes a command or key binding.
export function parseModFacts(message: unknown): ParsedModFact[] {
  const text = clean(message, 500);
  const facts: ParsedModFact[] = [];
  for (const clause of text.split(/[。!！;；\n]/)) {
    if (/[？?]|有没有|是不是|可能|好像|假如|如果|要是|应该装|打算|建议|希望|或许|怎么|吗|\b(?:maybe|if|could|wish|does|can we|do we)\b/i.test(clause)) continue;
    const key = /(?:按住|按下|按|快捷键是|热键是|hold|press)\s*([a-z0-9]{1,12})(?![a-z0-9])/i.exec(clause)?.[1];
    const disabled = /(?:没装|没有|没开|不支持|禁用|关闭|卸载|移除|关掉|取消了|不能用|用不了|失效|别用|不要用|\b(?:disabled|removed|uninstalled|no longer|not installed)\b)/i.test(clause);
    const present = /(?:有|装了|安装|支持|可以|能用|开了|开启|启用|已加|加了|记住|我们服|本服|这服|这个服|\b(?:installed|enabled|has|supports|use)\b)/i.test(clause);
    const trigger: ModTrigger = /(?:不用|无需|不要|别|不能|不需要|松开|放开|without|don't)\s*(?:按住|按)?\s*(?:潜行|蹲|下蹲|shift|sneak)|站着/i.test(clause) ? 'standing'
      : /(?:潜行|蹲下|下蹲|蹲着|shift|sneak)/i.test(clause) ? 'sneak'
        : key || /(?:按键|快捷键|按住|热键|keybind|hotkey)/i.test(clause) ? 'key'
          : /(?:自动触发|直接砍|直接挖|自动生效|automatically)/i.test(clause) ? 'automatic' : 'unknown';
    if (!present && !disabled && trigger === 'unknown') continue;
    const keyHint = trigger === 'key' && key ? { keyHint: key.toUpperCase() } : {};
    const matched = helperProfiles.filter((profile) => profile.names.some((name) => mentions(clause, name)));
    for (const profile of matched) {
      facts.push({
        mod: profile.id,
        enabled: !disabled,
        trigger: matched.length === 1 ? trigger : 'unknown',
        ...(matched.length === 1 ? keyHint : {}),
      });
    }
    if (matched.length) continue;
    if (!/(?:服|mod|模组|插件|安装|装了|启用|禁用|卸载|server|installed|enabled|disabled)/i.test(clause)) continue;
    const book = publications.find((entry) => [entry.name, ...entry.aliases].some((name) => mentions(clause, name)));
    const named = /(?:装了|安装了?|有|支持|禁用|卸载了?|移除了?|\b(?:installed|enabled|disabled|supports|has)\s+)\s*(?:mod[:： ]+)?([a-z][a-z0-9_.-]{2,60})/i.exec(clause);
    const chinese = /(?:装了|安装了?|有|支持|禁用|卸载了?|移除了?)\s*(?:个叫|一个叫|个|一个)?[「“]?([\u3400-\u9fffA-Za-z0-9_-]{2,36}?)[」”]?\s*(?:的)?(?:辅助)?(?:模组|mod|插件)/i.exec(clause);
    const other = chinese?.[1] ?? named?.[1];
    if (book || other) {
      facts.push({ mod: book ? book.mod : (other ?? ''), enabled: !disabled, trigger, ...keyHint });
    }
  }
  return facts;
}

export interface InstalledMod {
  id: string;
  name: string;
  version: string | null;
  source: string;
}

export interface ServerModRow {
  id: string;
  serverKey: string;
  name: string;
  source: string;
  trigger: ModTrigger;
  enabled: boolean;
  keyHint?: string;
  registryHash?: string;
  capability?: string;
  note?: string;
  updatedAt: string;
}

function formatMod(row: unknown, source: string): InstalledMod | null {
  let rawId: unknown;
  let rawVersion: unknown;
  let rawName: unknown;
  if (typeof row === 'string') {
    const parts = row.split('@');
    rawId = parts[0];
    rawVersion = parts[1];
  } else if (isRecord(row)) {
    rawId = firstTruthy(row['id'], row['modId'], row['modid']);
    rawVersion = row['version'];
    rawName = firstTruthy(row['name'], row['displayName']);
  }
  const id = typeof rawId === 'string' ? rawId : '';
  if (!id || !/^[a-z0-9_.-]{1,100}$/i.test(id)) return null;
  const version = clean(rawVersion);
  return {
    id: id.toLowerCase(),
    name: clean(firstTruthy(rawName, id)),
    version: version ? version : null,
    source,
  };
}

function sameRemembered(a: ServerModRow, b: ServerModRow): boolean {
  return a.name === b.name && a.source === b.source && a.trigger === b.trigger
    && a.keyHint === b.keyHint && a.enabled === b.enabled && a.note === b.note
    && a.registryHash === b.registryHash;
}

export interface ServerModsPorts {
  readonly files: FileStorePort;
  readonly ids: IdPort;
  readonly clock: ClockPort;
  readonly http: HttpClientPort;
}

export interface ServerModsDeps {
  readonly ports: ServerModsPorts;
  readonly stateDir: string;
  /** Current normalized scope server key, or null when no session is connected. */
  readonly currentScope: () => string | null;
  /** Current game version, or null/undefined when unknown. */
  readonly currentVersion?: () => string | null | undefined;
  readonly logger?: LoggerPort | null;
  readonly extraGuides?: readonly unknown[];
  readonly createGuides?: (options: ModGuidesOptions) => ModGuides;
}

export interface RememberModInput {
  mod?: unknown;
  capability?: unknown;
  enabled?: unknown;
  trigger?: unknown;
  keyHint?: unknown;
  note?: unknown;
}

export interface ServerModsActionArgs extends RememberModInput {
  action?: string | undefined;
  query?: unknown;
  limit?: unknown;
  maxCount?: unknown;
  offset?: unknown;
}

export interface ModHelperInfo {
  id: string;
  name: string;
  enabled: boolean;
  trigger: ModTrigger;
  source: string;
  mod: string | null;
  trusted: boolean;
  hint: string;
}

export interface HarvestHelper extends ModHelperInfo {
  tool: string;
  needsCanopy?: boolean | undefined;
}

export interface ServerModsSummary {
  complete: boolean;
  count: number;
  hash: string | null | undefined;
  guidePages: number;
  guidesTruncated: boolean | undefined;
  helpers: ModHelperInfo[];
  remembered: number;
}

export interface RememberModResult {
  ok: true;
  action: 'remember_mod';
  entry: ServerModRow;
}

export interface ForgetModResult {
  ok: true;
  action: 'forget_mod';
  removed: number;
}

export interface ModsListingResult extends ServerModsSummary {
  ok: true;
  action: 'mods';
  mods: InstalledMod[];
  matches: number;
  truncated: boolean;
  reports: ServerModRow[];
}

export type ServerModsHandleResult = RememberModResult | ForgetModResult | ModsListingResult;

export class ServerMods {
  readonly file: string;
  rows: ServerModRow[];
  guides: ModGuides;
  installed: InstalledMod[];
  complete: boolean;
  hash: string | null | undefined;
  guidesTruncated: boolean | undefined;
  boundServer: string | null;
  readError: Error | undefined;

  private readonly ports: ServerModsPorts;
  private readonly currentScope: () => string | null;
  private readonly currentVersion: () => string | null | undefined;
  private readonly logger: LoggerPort | null;
  private readonly extraGuides: readonly unknown[];
  private readonly createGuides: (options: ModGuidesOptions) => ModGuides;

  constructor(deps: ServerModsDeps) {
    this.ports = deps.ports;
    this.currentScope = deps.currentScope;
    this.currentVersion = deps.currentVersion ?? (() => undefined);
    this.logger = deps.logger ?? null;
    this.extraGuides = deps.extraGuides ?? [];
    const guideFetch = createGuideFetch(deps.ports.http);
    this.createGuides = deps.createGuides
      ?? ((options: ModGuidesOptions): ModGuides => new ModGuides({ ...options, fetchImpl: options.fetchImpl ?? guideFetch }));
    this.file = this.ports.files.join(deps.stateDir, 'server-mods.json');
    this.rows = [];
    this.guides = this.createGuides({ extra: this.extraGuides });
    this.installed = [];
    this.complete = false;
    this.hash = undefined;
    this.guidesTruncated = undefined;
    this.boundServer = null;
    this.readError = undefined;
    try {
      if (this.ports.files.exists(this.file)) {
        const data: unknown = JSON.parse(this.ports.files.readText(this.file));
        const entries = readField(data, 'entries');
        if (!isUnknownArray(entries)) throw new Error('Invalid server mods file');
        this.rows = [...entries] as unknown as ServerModRow[];
      }
    } catch (error) {
      this.readError = error instanceof Error ? error : new Error(errorMessage(error));
    }
  }

  server(): string | null {
    return this.currentScope();
  }

  unbind(): void {
    this.installed = [];
    this.complete = false;
    this.boundServer = null;
    this.guidesTruncated = false;
    this.hash = null;
    this.guides = this.createGuides({ extra: this.extraGuides });
  }

  bind(backend: unknown, ping: unknown = {}): void {
    const registry = firstTruthy(
      readField(backend, 'moddedRegistry'),
      readField(readField(backend, 'bot'), '_moddedRegistry'),
      readField(backend, 'serverModInfo'),
    );
    const summary = firstTruthy(readField(registry, 'summary'), {});
    const loadedMods = firstTruthy(readField(registry, 'loadedMods'), readField(summary, 'loadedMods'));
    this.complete = readField(summary, 'modListComplete') === true
      && isUnknownArray(loadedMods) && loadedMods.length <= 3000;
    const rawHash = readField(summary, 'hash');
    this.hash = typeof rawHash === 'string' && rawHash ? rawHash : null;
    const entries = new Map<string, InstalledMod>();
    const add = (rows: unknown, source: string): void => {
      if (!isUnknownArray(rows)) return;
      for (const row of rows.slice(0, 3000)) {
        const mod = formatMod(row, source);
        if (mod) entries.set(mod.id, mod);
      }
    };
    if (!this.complete) {
      add(readField(readField(ping, 'forgeData'), 'mods'), 'ping');
      add(readField(readField(ping, 'modinfo'), 'mods'), 'ping');
      add(readField(summary, 'mods'), 'namespace');
    }
    add(loadedMods, 'loader');
    this.installed = [...entries.values()];
    const version = this.currentVersion();
    this.guides = this.createGuides({
      pages: readField(registry, 'guides') ?? [],
      ...(version ? { minecraft: version } : {}),
      extra: this.extraGuides,
    });
    this.guidesTruncated = Boolean(readField(summary, 'guidesTruncated'));
    this.boundServer = this.server();
    if ((typeof backend === 'object' && backend !== null) || typeof backend === 'function') {
      Reflect.set(backend, 'serverMods', this);
    }
  }

  private save(rows: ServerModRow[]): void {
    if (this.readError) throw this.readError;
    const files = this.ports.files;
    files.ensureDir(files.dirname(this.file));
    const tmp = this.file + '.' + this.ports.ids.uuid() + '.tmp';
    files.writeText(tmp, JSON.stringify({ version: 1, entries: rows }, null, 2));
    files.rename(tmp, this.file);
    this.rows = rows;
  }

  remember(args: RememberModInput, source = 'manual'): ServerModRow {
    const serverKey = this.server();
    const name = clean(args.mod);
    const profile = profileOf(firstTruthy(args.capability, name));
    if (args.capability && !profile) throw new AgentError(CODES.INVALID_ARGS, 'Unknown harvest capability');
    if (args.enabled !== undefined && typeof args.enabled !== 'boolean') throw new AgentError(CODES.INVALID_ARGS, 'Expected boolean enabled');
    const id = profile ? profile.id : modKey(name);
    if (!serverKey || !id || !name) throw new AgentError(CODES.INVALID_ARGS, 'Current server and mod are required');
    const old = this.rows.find((row) => row.serverKey === serverKey && row.id === id);
    if (old && authorityOf(old.source) > authorityOf(source)) return old;
    const requestedTrigger = args.trigger;
    if (requestedTrigger && !isModTrigger(requestedTrigger)) throw new AgentError(CODES.INVALID_ARGS, 'Invalid mod trigger');
    const hash = this.hash;
    const preserve = old?.source === source && old.enabled
      && args.enabled !== false && old.registryHash === (hash ?? undefined);
    let trigger: ModTrigger;
    if (!requestedTrigger || (requestedTrigger === 'unknown' && source !== 'manual')) {
      trigger = preserve ? old.trigger : 'unknown';
    } else if (isModTrigger(requestedTrigger)) {
      trigger = requestedTrigger;
    } else {
      throw new AgentError(CODES.INVALID_ARGS, 'Invalid mod trigger');
    }
    const rawKeyHint = firstTruthy(args.keyHint, preserve ? old.keyHint : undefined);
    const keyHint = trigger === 'key' ? rawKeyHint : undefined;
    const entry: ServerModRow = {
      ...(keyHint ? { keyHint: clean(keyHint, 12) } : {}),
      ...(profile && hash ? { registryHash: hash } : {}),
      id,
      serverKey,
      name: name === profile?.id ? profile.name : name,
      source,
      trigger,
      enabled: args.enabled !== false,
      ...(profile ? { capability: profile.id } : {}),
      ...(source === 'manual' && args.note ? { note: clean(args.note, 300) } : {}),
      updatedAt: this.ports.clock.nowIso(),
    };
    if (old && sameRemembered(old, entry)) return old;
    this.save([...this.rows.filter((row) => row !== old), entry].slice(-1000));
    return entry;
  }

  observe(text: unknown, source: string): void {
    if (!this.server()) return;
    try {
      for (const fact of parseModFacts(text)) this.remember(fact, source);
    } catch (error) {
      this.logger?.warn('Could not persist server mod information', errorMessage(error));
    }
  }

  facts(): ServerModRow[] {
    const key = this.server();
    return this.rows.filter((row) => row.serverKey === key);
  }

  harvestHelper(block: string): HarvestHelper | null {
    if (!this.server() || this.server() !== this.boundServer) return null;
    const profile = helperProfiles.find((entry) => entry.blocks.test(block));
    if (!profile) return null;
    const rule = this.helpers().find((helper) => helper.id === profile.id);
    return rule?.enabled ? { ...rule, tool: profile.tool, needsCanopy: profile.needsCanopy } : null;
  }

  helpers(): ModHelperInfo[] {
    const result: ModHelperInfo[] = [];
    const facts = this.facts();
    for (const profile of helperProfiles) {
      const mod = this.installed.find((item) => [item.id, item.name].some((name) => profileOf(name) === profile));
      const fact = facts.find((row) => row.capability === profile.id);
      if (!mod && !fact) continue;
      const trigger: ModTrigger = fact?.trigger ?? 'unknown';
      const enabled = fact?.enabled !== false;
      const changed = Boolean(fact?.registryHash && this.hash && this.hash !== fact.registryHash);
      const source = fact?.source ?? mod?.source ?? '';
      result.push({
        id: profile.id,
        name: profile.name,
        enabled,
        trigger,
        source,
        mod: mod?.id ?? null,
        trusted: enabled && Boolean(fact) && !changed && ['owner', 'manual'].includes(source),
        hint: changed ? '服务器注册表已更换，请重新确认触发方式。'
          : enabled ? profile.hint + instruction[trigger] + (fact?.keyHint ? ' 玩家报告的按键 ' + fact.keyHint : '')
            : '此服已报告停用，请勿依赖。',
      });
    }
    return result;
  }

  summary(): ServerModsSummary {
    return {
      complete: this.complete,
      count: this.installed.length,
      hash: this.hash,
      guidePages: this.guides.pages.filter((page) => page.source === 'book').length,
      guidesTruncated: this.guidesTruncated,
      helpers: this.helpers(),
      remembered: this.facts().length,
    };
  }

  handle(args: ServerModsActionArgs & { action: 'remember_mod' }): RememberModResult;
  handle(args: ServerModsActionArgs & { action: 'forget_mod' }): ForgetModResult;
  handle(args?: ServerModsActionArgs): ModsListingResult;
  handle(args: ServerModsActionArgs = {}): ServerModsHandleResult {
    const action = args.action;
    if (action === 'remember_mod') return { ok: true, action, entry: this.remember(args) };
    if (action === 'forget_mod') {
      const name = clean(args.mod);
      if (!this.server() || !name) throw new AgentError(CODES.INVALID_ARGS, 'Current server and mod are required');
      const old = this.facts().find((row) => row.id === (profileOf(name)?.id ?? modKey(name)) || modKey(row.name) === modKey(name));
      if (old) this.save(this.rows.filter((row) => row !== old));
      return { ok: true, action, removed: old ? 1 : 0 };
    }
    const query = firstTruthy(args.mod, args.query);
    const profile = query ? profileOf(query) : undefined;
    const mods = this.installed.filter((item) => !query || mentions(item.name, query) || mentions(item.id, query)
      || (profile !== undefined && (profileOf(item.name) === profile || profileOf(item.id) === profile)));
    const limit = clampInt(args.limit ?? args.maxCount, 1, 500, 100);
    const offset = clampInt(args.offset, 0, 3000, 0);
    return {
      ok: true,
      action: 'mods',
      ...this.summary(),
      mods: mods.slice(offset, offset + limit),
      matches: mods.length,
      truncated: mods.length > offset + limit,
      reports: this.facts().filter((row) => !query || mentions(row.name, query)
        || row.id === (profileOf(query)?.id ?? modKey(query))).slice(-limit),
    };
  }

  hints(query: string): string {
    if (!this.server() || !query) return '';
    const lines: string[] = [];
    for (const helper of this.helpers()) {
      const profile = profileOf(helper.id);
      if (profile && (profile.topics.test(query) || profile.names.some((name) => mentions(query, name)))) {
        lines.push('[' + helper.source + '] ' + helper.name + ' ' + (!helper.trusted && helper.enabled ? '用法未确认。' : '') + helper.hint);
      }
    }
    for (const fact of this.facts()) {
      if ((!fact.capability && mentions(query, fact.name))
        || (fact.note && (mentions(query, fact.name) || profileOf(fact.id)?.topics.test(query) === true))) {
        const binding = fact.keyHint ? ' 玩家报告按键 ' + fact.keyHint + '，需确认绑定。' : '';
        lines.push('[' + fact.source + '] ' + fact.name + (fact.enabled ? ' 已报告可用。' + binding : ' 已报告停用。') + (fact.note ?? ''));
      }
    }
    const pages = this.guides.search({ query, automatic: true, length: 340 });
    for (const page of pages) {
      const book = this.guides.books.find((entry) => entry.mod === page.mod);
      const explicit = [page.mod, ...(book?.aliases ?? [])].some((name) => mentions(query, name));
      const fact = this.facts().find((row) => modKey(row.name) === modKey(page.mod));
      if (fact?.enabled === false
        || !(explicit || fact !== undefined || this.installed.some((item) => item.id === page.mod))) continue;
      const link = page.url ?? page.path ?? '';
      lines.push('[' + page.source + ' ' + page.mod + '] ' + page.title + ' ' + page.text + ' ' + link);
    }
    return lines.join('\n').slice(0, 1500);
  }
}
