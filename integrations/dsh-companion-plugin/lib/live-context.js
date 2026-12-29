/**
 * Ephemeral, cache-preserving live context injection for DSH Minecraft layers.
 *
 * Hooks the low-level `llm/stream` waterfall: on the final outbound model
 * request for a bound Chat/Worker session, appends ONE tail `<system-reminder>`
 * user message to a derived request object and dispatches it through a fresh
 * `ctx.llm.stream` call (short-circuiting `next()` for this outer pass).
 *
 * Cache & history properties:
 * - Every message in `options.messages` stays reference-identical and in order,
 *   and system prompt / tools / call config are untouched -> prefix cache is
 *   preserved; only the small tail reminder is uncached.
 * - Nothing is written to `session.append` -> snapshots never accumulate in
 *   conversation history and stale state never persists across turns.
 * - Non-main requests (`purpose` set), non-bound sessions and re-entrant inner
 *   calls pass straight through to `next()`.
 */

const REMINDER_CLOSE_RE = /<\/system-reminder\s*>/gi;
const EPHEMERAL_ID_PREFIX = 'mc-live-';
const EPHEMERAL_TEXT_MARK = 'MinecraftAgentMux 注入的临时实时上下文';

export const DEFAULT_LIVE_CONTEXT_OPTIONS = Object.freeze({
  enabled: true,
  maxAgeMs: 1500,
  fetchTimeoutMs: 180,
  maxChars: 1100,
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function esc(value) {
  return String(value ?? '').replace(REMINDER_CLOSE_RE, '<\\/system-reminder>');
}

function trimTo(value, max) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
}

function isOwnEphemeralMessage(message) {
  if (typeof message?.id === 'string' && message.id.startsWith(EPHEMERAL_ID_PREFIX)) return true;
  const content = Array.isArray(message?.content) ? message.content : [];
  const first = content[0];
  return Boolean(isRecord(first) && typeof first.text === 'string' && first.text.includes(EPHEMERAL_TEXT_MARK));
}

function toolText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content)) return '';
  let out = '';
  for (const block of message.content) {
    if (isRecord(block) && typeof block.text === 'string') out += `${block.text}\n`;
  }
  return out;
}

/**
 * Inspects tool results produced AFTER the latest real user/wakeup input in
 * this turn. Fields already returned by a fresh tool call (mc_observe state or
 * MCP `_awareness` zones/warnings) must not be repeated by the tail snapshot.
 */
export function collectTurnToolSignals(messages) {
  const flags = { hasVitals: false, hasAwareness: false };
  if (!Array.isArray(messages)) return flags;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'user') {
      if (isOwnEphemeralMessage(m)) continue;
      break;
    }
    if (m.role !== 'tool') continue;
    const text = toolText(m);
    if (!text) continue;
    if (!flags.hasAwareness && text.includes('"_awareness"') && text.includes('"currentZones"')) {
      flags.hasAwareness = true;
    }
    if (!flags.hasVitals
      && text.includes('"position"') && text.includes('"health"')
      && text.includes('"food"') && text.includes('"heldItem"')) {
      flags.hasVitals = true;
    }
    if (flags.hasVitals && flags.hasAwareness) break;
  }
  return flags;
}

export function formatLiveContextBody(snapshot, {
  audience = 'worker',
  ageMs = 0,
  maxChars = 1100,
  omit = {},
} = {}) {
  if (!isRecord(snapshot)) return '';
  const posture = snapshot.posture ? esc(snapshot.posture) : null;
  if (snapshot.online !== true || snapshot.inWorld !== true) {
    return [
      `Minecraft 实时状态（临时上下文）：bot ${snapshot.online === true ? '在线但不在世界中（可能死亡重生/重连中）' : '离线或未连接'}${posture ? `，层姿态 ${posture}` : ''}。`,
      '不要盲猜游戏内状态；确认连接可用 mc_status。',
    ].join('\n');
  }

  const pos = isRecord(snapshot.position) ? snapshot.position : null;
  const bodyLines = [];
  if (omit.vitals !== true) {
    const posText = pos ? `${pos.x}, ${pos.y}, ${pos.z}` : '未知';
    let vitals = `坐标 ${posText} (${esc(snapshot.dimension || 'overworld')}) | 生命 ${snapshot.health ?? '?'}/20 | 饱食 ${snapshot.food ?? '?'}/20`;
    if (snapshot.dead === true) vitals += ' | 已死亡!';
    if (snapshot.headInWater === true) vitals += ` | 头在水中，氧气 ${snapshot.oxygen ?? '?'}`;
    else if (snapshot.inWater === true) vitals += ' | 脚在浅水中';
    if (snapshot.isDay === false) vitals += ' | 夜晚';
    if (snapshot.raining === true) vitals += ' | 下雨';
    bodyLines.push(vitals);

    let heldLine = '主手 空手';
    if (isRecord(snapshot.held) && snapshot.held.name) {
      heldLine = `主手 ${esc(snapshot.held.name)}×${snapshot.held.count ?? 1}`;
      if (typeof snapshot.held.durabilityLeft === 'number' && typeof snapshot.held.maxDurability === 'number') {
        const low = snapshot.held.maxDurability >= 50 && snapshot.held.durabilityLeft <= Math.max(8, Math.floor(snapshot.held.maxDurability * 0.15));
        heldLine += `(耐久 ${snapshot.held.durabilityLeft}/${snapshot.held.maxDurability}${low ? '，偏低建议更换' : ''})`;
      }
    }
    bodyLines.push(heldLine);
    const heldName = String(snapshot.held?.name || '');
    if (/bottle|bucket|瓶|桶/.test(heldName) && isRecord(snapshot.nearbyWater)) {
      const nw = snapshot.nearbyWater.nearest;
      bodyLines.push(isRecord(nw)
        ? `附近水源：(${nw.x},${nw.y},${nw.z}) 距 ${nw.distance}m（装水须对水源方块右键，勿对石头/隔墙）`
        : '附近10格内无水源（不要原地右键装水，先找水/看三视图）');
    }
  }

  const worker = isRecord(snapshot.worker) ? snapshot.worker : null;
  const layerBits = [];
  if (posture) layerBits.push(`姿态 ${posture}`);
  if (audience === 'chat') {
    layerBits.push(worker ? `Worker ${esc(worker.status || 'active')}` : 'Worker 空闲');
  }
  if (typeof snapshot.pendingDirectives === 'number' && snapshot.pendingDirectives > 0) {
    layerBits.push(`待处理指令 ${snapshot.pendingDirectives}`);
  }
  if (layerBits.length) bodyLines.push(layerBits.join(' | '));

  if (omit.awareness !== true && Array.isArray(snapshot.currentZones) && snapshot.currentZones.length) {
    bodyLines.push(`当前区域: ${snapshot.currentZones.slice(0, 3).map((z) => `${esc(z.label)}(${esc(z.kind)}${z.relation === 'buffer' ? '/缓冲' : ''})`).join('、')}`);
  }
  if (omit.vitals !== true && Array.isArray(snapshot.threats) && snapshot.threats.length) {
    bodyLines.push(`附近敌对怪(14格内): ${snapshot.threats.slice(0, 4).map((t) => `${esc(t.name)}(${t.distance}m)`).join('、')}`);
  }
  if (omit.awareness !== true && Array.isArray(snapshot.zoneWarnings) && snapshot.zoneWarnings.length) {
    bodyLines.push(`提醒: ${snapshot.zoneWarnings.slice(0, 2).map((w) => trimTo(esc(w), 120)).join('；')}`);
  }

  if (!bodyLines.length) return '';
  const ageLabel = ageMs > 3000 ? `（采样于 ${(ageMs / 1000).toFixed(1)}s 前）` : '';
  const lines = [`Minecraft 实时状态${ageLabel}：`, ...bodyLines];

  const full = lines.map((line) => line.replace(/[ \t]+/g, ' ').trim()).join('\n').trim();
  const budget = Math.max(200, maxChars - 120);
  return full.length <= budget ? full : `${full.slice(0, budget - 1)}…`;
}

export function buildEphemeralUserMessage(body) {
  const text = `<system-reminder>\n以下为 ${EPHEMERAL_TEXT_MARK}（不写入会话历史，下一步自动刷新覆盖）：\n${esc(body)}\n</system-reminder>`;
  const uuid = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return Object.freeze({
    id: `${EPHEMERAL_ID_PREFIX}${uuid}`,
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  });
}

export class LiveContextInjector {
  constructor({
    ctx,
    fetchSnapshot,
    isTargetSession,
    options = {},
    logger = null,
  }) {
    this.ctx = ctx;
    this.fetchSnapshot = fetchSnapshot;
    this.isTargetSession = isTargetSession;
    this.options = {
      ...DEFAULT_LIVE_CONTEXT_OPTIONS,
      ...(isRecord(options) ? options : {}),
    };
    this.logger = logger;
    this.cache = new Map();
    this.inflight = new Map();
    this.derivedRequests = new WeakSet();
    this.disposed = false;
    this.disposeHook = null;
    this.statsData = { injected: 0, cacheHits: 0, fetches: 0, staleUsed: 0, passthrough: 0, skipped: 0 };
  }

  install() {
    if (this.options.enabled === false || this.disposed || typeof this.ctx?.on !== 'function') return false;
    if (this.disposeHook) return true;
    const hook = this.ctx.on('llm/stream', (options, next) => this.handleStream(options, next), {
      global: true,
      prepend: true,
    });
    this.disposeHook = typeof hook === 'function' ? hook : () => undefined;
    return true;
  }

  dispose() {
    this.disposed = true;
    try {
      this.disposeHook?.();
    } catch {
      // disposal best-effort
    }
    this.disposeHook = null;
    this.cache.clear();
    this.inflight.clear();
  }

  stats() {
    return { ...this.statsData };
  }

  resolveLlm() {
    const direct = this.ctx.llm;
    if (direct && typeof direct.stream === 'function') return direct;
    const viaGet = typeof this.ctx.get === 'function' ? this.ctx.get('llm') : null;
    return viaGet && typeof viaGet.stream === 'function' ? viaGet : null;
  }

  async fetchFresh(audience, timeoutMs) {
    const existing = this.inflight.get(audience);
    if (existing) return existing;
    const controller = new AbortController();
    let timer = null;
    const task = (async () => {
      this.statsData.fetches += 1;
      try {
        const pending = Promise.resolve(this.fetchSnapshot(audience, controller.signal));
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(null);
          }, timeoutMs);
        });
        const result = await Promise.race([pending, timeout]);
        if (isRecord(result) && result.ok !== false) {
          this.cache.set(audience, { snapshot: result, fetchedAt: Date.now() });
          return { snapshot: result, fetchedAt: Date.now() };
        }
        return null;
      } catch (error) {
        try { this.logger?.debug?.(`mc-companion: live snapshot fetch failed: ${error?.message || error}`); } catch { /* ignore */ }
        return null;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    })();
    const tracked = task.finally(() => {
      if (this.inflight.get(audience) === tracked) this.inflight.delete(audience);
    });
    this.inflight.set(audience, tracked);
    return tracked;
  }

  renderFor(audience, snapshot, fetchedAt, omit) {
    const ageMs = Math.max(0, Date.now() - fetchedAt);
    const body = formatLiveContextBody(snapshot, {
      audience,
      ageMs,
      omit,
      maxChars: Number(this.options.maxChars) || DEFAULT_LIVE_CONTEXT_OPTIONS.maxChars,
    });
    return body ? buildEphemeralUserMessage(body) : null;
  }

  handleStream(options, next) {
    if (this.disposed || this.options.enabled === false) return next();
    if (options === null || typeof options !== 'object') return next();
    if (this.derivedRequests.has(options)) return next();
    if (options.purpose !== undefined && options.purpose !== null) {
      this.statsData.skipped += 1;
      return next();
    }
    const sessionId = options.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      this.statsData.skipped += 1;
      return next();
    }
    const audience = this.isTargetSession(sessionId);
    if (audience !== 'chat' && audience !== 'worker') {
      this.statsData.skipped += 1;
      return next();
    }
    const llm = this.resolveLlm();
    if (llm === null || !Array.isArray(options.messages)) {
      this.statsData.passthrough += 1;
      return next();
    }

    const toolSignals = collectTurnToolSignals(options.messages);
    const omit = { vitals: toolSignals.hasVitals, awareness: toolSignals.hasAwareness };
    const now = Date.now();
    const cached = this.cache.get(audience);
    const maxAge = Math.max(100, Number(this.options.maxAgeMs) || DEFAULT_LIVE_CONTEXT_OPTIONS.maxAgeMs);

    // Fresh cache path: build derived request synchronously, stream without outer next().
    if (cached && now - cached.fetchedAt <= maxAge) {
      const message = this.renderFor(audience, cached.snapshot, cached.fetchedAt, omit);
      if (message !== null) {
        this.statsData.cacheHits += 1;
        this.statsData.injected += 1;
        return this.streamDerived(llm, options, message);
      }
      this.statsData.passthrough += 1;
      return next();
    }

    const fetchTimeout = Math.max(30, Math.min(1500, Number(this.options.fetchTimeoutMs) || DEFAULT_LIVE_CONTEXT_OPTIONS.fetchTimeoutMs));
    const self = this;
    return (async function* () {
      const fresh = await self.fetchFresh(audience, fetchTimeout);
      if (fresh) {
        const message = self.renderFor(audience, fresh.snapshot, fresh.fetchedAt, omit);
        if (message !== null) {
          self.statsData.injected += 1;
          yield* self.streamDerived(llm, options, message);
          return;
        }
        self.statsData.passthrough += 1;
        yield* next();
        return;
      }
      // Stale fallback: reuse last snapshot with age label; never block the turn.
      const fallback = self.cache.get(audience);
      if (fallback) {
        self.statsData.staleUsed += 1;
        const message = self.renderFor(audience, fallback.snapshot, fallback.fetchedAt, omit);
        if (message !== null) {
          self.statsData.injected += 1;
          yield* self.streamDerived(llm, options, message);
          return;
        }
      }
      self.statsData.passthrough += 1;
      yield* next();
    })();
  }

  async *streamDerived(llm, options, message) {
    const messages = Object.freeze([...options.messages, message]);
    const derived = Object.freeze({ ...options, messages });
    this.derivedRequests.add(derived);
    try {
      const stream = llm.stream(derived);
      for await (const chunk of stream) yield chunk;
    } finally {
      this.derivedRequests.delete(derived);
    }
  }
}
