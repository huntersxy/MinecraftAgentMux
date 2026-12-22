/**
 * Asynchronous Companion & Orchestration Controller (`CompanionController`).
 *
 * Bridges autonomous in-game execution (`IdleController`, `ActionQueue`,
 * `GoalManager`) with external AI Agents and Harnesses so the main Agent can
 * act as a **non-blocking orchestrator** rather than a blocking tick-loop:
 *
 *  1. Attention Routing & Noise Suppression:
 *     Subscribes to raw `EventHub` events and classifies only genuinely
 *     actionable signals (player chat, goal completion/block/failure, queue
 *     pause/halt, critical danger, death, disconnect, player presence) into
 *     prioritized, deduplicated Wakeup Envelopes (`urgent` | `normal` | `low`).
 *     Suppresses bot self-chat echoes and repetitive damage/idle spam.
 *
 *  2. Push-Ready Wakeup Delivery (Zero Polling Required):
 *     - Bounded persistent-cursor inbox (`listWakeups`, `ackWakeups`)
 *     - Filtered Wakeup SSE stream (`addWakeupListener` -> `/api/companion/stream`)
 *     - Filtered Wakeup Webhooks with optional HMAC-SHA256 signature
 *       (`subscribeWebhook` -> `/api/companion/webhooks`)
 *     - Optional MCP server logging notifications for connected MCP clients
 *
 *  3. Guaranteed Non-Blocking Orchestration:
 *     - `dispatch`: launches goals, queues, obtain, mine, goto, follow, craft,
 *       build, posture switches, or quick chat replies asynchronously
 *       (`waitMs: 0`) and returns immediately with an orchestration yield hint.
 *     - `update`: hot-edits in-flight plans (`append`, `prepend`,
 *       `replace_pending`, `pause`, `resume`, `cancel`, `switch_posture`,
 *       `stop_all`) without blocking or restarting the session.
 *     - `brief`: returns a compact, token-efficient snapshot for fast
 *       orchestrator decisions without full world scans.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { scopeFromAgent, sameScope } from './memory/scope.js';
import { AgentError, CODES } from './errors.js';
import { clampInt, nowIso } from './util.js';
import { IDLE_PRESETS } from './idle-controller.js';

export const PRIORITY_RANK = Object.freeze({
  low: 1,
  normal: 2,
  urgent: 3,
});

export const CHAT_POLICIES = Object.freeze([
  'owner_or_mention',
  'players',
  'mentions_only',
  'all',
  'off',
]);

export const WAKEUP_AUDIENCES = Object.freeze(['chat', 'worker', 'both']);

export const DIRECTIVE_MODES = Object.freeze(['steer', 'append', 'replace_pending', 'urgent_hint']);

export const DIRECTIVE_STATUSES = Object.freeze(['pending', 'accepted', 'applied', 'deferred', 'superseded', 'rejected']);

export const WAKEUP_KINDS = Object.freeze([
  'player_chat',
  'owner_directive',
  'worker_report',
  'goal_completed',
  'goal_blocked',
  'goal_failed',
  'queue_paused',
  'queue_halted',
  'queue_idle',
  'danger_critical',
  'death',
  'disconnected',
  'player_presence',
  'idle_opportunity',
]);

export function matchesAudience(eventAudience, filterAudience) {
  if (!filterAudience || filterAudience === 'all' || filterAudience === 'both') return true;
  const f = String(filterAudience).trim().toLowerCase();
  if (!['chat', 'worker'].includes(f)) return true;
  const evAud = String(eventAudience || 'both').trim().toLowerCase();
  return evAud === 'both' || evAud === f;
}

export const COMPANION_ORCHESTRATOR_GUIDE_MD = `# MinecraftAgentMux Async Companion Orchestrator Guide

You are operating a Minecraft companion bot through **MinecraftAgentMux** in a **non-blocking dual-layer companion model (Chat Layer + Worker Layer)** — NEVER as a blocking tick-loop controller.

## Layer Responsibilities

- **Chat Layer (Main Conversation Agent)**:
  - Owns persona, conversation memory, and user interaction across both the Harness chat and **in-game Minecraft chat**.
  - Receives \`player_chat\` directly (\`audience="chat"\`), replies in-character via \`mc_chat\`, and forwards actionable tasks/updates to the Worker via \`mc_companion(action="send_directive", text="...")\` (non-destructive, ms-level write — NEVER force-stops the Worker's current action by default).
  - Receives concise \`worker_report\` milestones/blockers (\`audience="chat"\`) and stays immediately available for the owner.
- **Worker Layer (Continuous Execution Subagent / Harness-Provided Model)**:
  - Runs independently on a Harness-provided model, wakes on \`owner_directive\` and tactical game events (\`audience="worker"\`), and orchestrates \`mc-agent\` deterministic skills asynchronously (\`waitMs: 0\`).
  - Sees new owner directives immediately via both wakeup stream and inline \`_pendingDirectives\` piggyback on tool returns — **without** the active task being force-killed.
  - **Model-Controlled Preemption**: The Worker model autonomously decides whether to keep the active step running and \`append\` / \`prepend\` / \`replace_pending\`, \`pause\`, or explicitly force-stop (\`mc_companion(action="update", operation="stop_all")\` / \`mc_stop\`). After handling a directive, call \`mc_companion(action="ack_directive", ...)\` and optionally send a short \`worker_report\` back to Chat.

## Core Operating Rules

1. **Never occupy your turn waiting or polling.**
   - Do **NOT** loop on \`mc_wait\`, \`mc_events(action="wait")\`, or repeated \`mc_observe\` / \`mc_path\` calls to watch a task finish.
   - Let \`IdleController\`, \`ActionQueue\`, and \`GoalManager\` execute autonomously in the background; yield immediately after orchestrating.
2. **In-game chat goes straight to Chat Layer.**
   - Chat Layer replies naturally in-game via \`mc_chat\` and only pushes a directive to Worker when in-world action or replanning is needed.
3. **Update directives fast and non-destructively.**
   - Use \`mc_companion(action="send_directive", text="...", mode="steer")\` from Chat Layer. The active task keeps running unless the Worker model (or explicit emergency command) chooses to force-stop it.
4. **Keep the session persistent and use compact briefings.**
   - Prefer \`mc_companion(action="brief")\` over heavy world scans. Never call \`mc_disconnect\` unless the user explicitly asks to leave the server.
5. **Idle autonomy is Worker-designed (\`mc_idle\` / \`set_plan\` / posture).**
   - Layer A survival reflexes (auto-eat, auto-respawn, respawn safety, hazard escape, under-attack defense) stay active even when Layer B ambient idle is off (configurable via \`mc_idle({ action: "reflexes", reflexes })\`).
   - Worker-designed IdlePlan: when woken by \`idle_opportunity\` (3 minutes quiet after task / replan trigger) or \`player_presence(left)\`, call \`mc_idle({ action: "plan_context" })\` if needed and submit a progression-appropriate plan via \`mc_idle({ action: "set_plan", plan: { summary, anchor, activities, replanWhen }, persist: true, planName })\` — e.g. early game: \`gather_nearby\` (logs/coal/iron) + \`collect_drops\` + \`wander\`; mid game with farm/camp: \`tend_farm\` + \`collect_furnace\` + \`inspect_chest\` + \`gather_nearby\` / \`explore\` + \`auto_sleep\`. You can also author ad-hoc sandboxed JS behaviors inline via \`{ behavior: "script", params: { code, saveAs: "<tool_name>", persist: true } }\` (automatically persisted to \`custom-tools.json\` and reusable across restarts) and save/load plans via \`save_plan\` / \`list_plans\` / \`load_plan\`.
   - Quick starter presets remain available: \`bodyguard\`, \`companion\`, \`camp_caretaker\`, \`survival_chill\`, \`gatherer\`, \`explorer\`, \`statue_safe\`, \`off\`.
   - Automatic lifecycle: a tracked player joining automatically switches to \`bodyguard\` and enables it. A player directive turns ambient idle off (keeping Layer A survival reflexes active) and disables auto-restore; after 3 minutes of inactivity (\`inactivityWakeupMs\`), the Worker is woken once (\`idle_opportunity\`) to design the next idle plan.
`;

const DEFAULT_COOLDOWNS_MS = Object.freeze({
  danger_critical: 15000,
  player_presence: 8000,
  queue_idle: 5000,
  disconnected: 5000,
  death: 4000,
});

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  owner: null,
  companions: [],
  posture: 'companion',
  autoResumePosture: true,
  chatPolicy: 'players',
  minWakeupPriority: 'normal',
  dangerHealthThreshold: 8,
  coalesceWindowMs: 1500,
  inactivityWakeupMs: 3 * 60 * 1000,
  notifyMcp: true,
  cooldownsMs: { ...DEFAULT_COOLDOWNS_MS },
});

const SYSTEM_PRESENCE_RE = /^([A-Za-z0-9_]{2,20})\s+(joined|left)\s+the\s+game\.?$/i;
const WHISPER_RE = /^([A-Za-z0-9_]{2,20})\s+whispers\s+to\s+you:\s*(.+)$/i;
const BRACKET_CHAT_RE = /^(?:\[[^\]]+\]\s*)*<([A-Za-z0-9_]{2,20})>\s*(.+)$/;
const COLON_CHAT_RE = /^(?:\[[^\]]+\]\s*)*([A-Za-z0-9_]{2,20})\s*[:：]\s*(.+)$/;

function normalizePriority(value, fallback = 'normal') {
  const s = String(value || '').trim().toLowerCase();
  return Object.hasOwn(PRIORITY_RANK, s) ? s : fallback;
}

function meetsPriority(priority, minPriority = 'low') {
  return (PRIORITY_RANK[priority] || 0) >= (PRIORITY_RANK[minPriority] || 1);
}

function normalizeNameList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function readJsonSafe(file) {
  try {
    if (file && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    /* ignore malformed persisted file */
  }
  return null;
}

function looksLikeUuid(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(str || '').trim());
}

/**
 * Parse a Minecraft chat line into a normalized structured form without
 * hardcoding server-specific prefixes.
 */
export function parseChatMessage(raw = {}) {
  const text = String(raw.text ?? raw.message ?? '').trim();
  const rawSender = raw.sender ? String(raw.sender).trim() : null;
  if (!text) return { kind: 'empty', sender: null, text: '', body: '', direct: false };

  const presence = text.match(SYSTEM_PRESENCE_RE);
  if (presence) {
    return {
      kind: 'presence',
      sender: presence[1],
      action: presence[2].toLowerCase(),
      text,
      body: text,
      direct: false,
    };
  }

  const whisper = text.match(WHISPER_RE);
  if (whisper) {
    return {
      kind: 'player_chat',
      sender: whisper[1],
      text,
      body: whisper[2].trim(),
      direct: true,
      whisper: true,
    };
  }

  const bracket = text.match(BRACKET_CHAT_RE);
  if (bracket) {
    return {
      kind: 'player_chat',
      sender: bracket[1],
      text,
      body: bracket[2].trim(),
      direct: false,
      whisper: false,
    };
  }

  const colon = text.match(COLON_CHAT_RE);
  if (colon && !/^server$/i.test(colon[1])) {
    return {
      kind: 'player_chat',
      sender: colon[1],
      text,
      body: colon[2].trim(),
      direct: false,
      whisper: false,
    };
  }

  if (rawSender && !looksLikeUuid(rawSender)) {
    return {
      kind: 'player_chat',
      sender: rawSender,
      text,
      body: text,
      direct: false,
      whisper: false,
    };
  }

  return {
    kind: 'system',
    sender: null,
    text,
    body: text,
    direct: false,
    whisper: false,
  };
}

/**
 * Declarative mapping from raw EventHub types to companion wakeup descriptors.
 * Returning `null` suppresses noisy internal events from waking the main Agent.
 */
const EVENT_CLASSIFIERS = Object.freeze({
  goal_completed(ev) {
    const d = ev.data || {};
    return {
      kind: 'goal_completed',
      audience: 'worker',
      priority: 'normal',
      dedupeKey: `goal_completed:${d.goalId || ''}`,
      summary: `Goal completed: ${d.goal || d.goalId || 'task'}.`,
      data: { goalId: d.goalId || null, kind: d.kind || null, goal: d.goal || null },
      recommendedAction: 'Send a concise milestone summary via mc_companion(action="report") if helpful, verify posture, and yield turn.',
    };
  },
  goal_blocked(ev) {
    const d = ev.data || {};
    return {
      kind: 'goal_blocked',
      audience: 'worker',
      priority: 'urgent',
      dedupeKey: `goal_blocked:${d.goalId || ''}`,
      summary: `Goal blocked (${d.goal || d.goalId || 'task'}): ${d.blocker || 'needs replanning'}.`,
      data: { goalId: d.goalId || null, kind: d.kind || null, goal: d.goal || null, blocker: d.blocker || null },
      recommendedAction: 'Try an alternative async plan via mc_companion(action="dispatch"|"update"), or escalate to Chat via mc_companion(action="report", needsOwnerInput=true), then yield turn.',
    };
  },
  goal_failed(ev) {
    const d = ev.data || {};
    return {
      kind: 'goal_failed',
      audience: 'worker',
      priority: 'urgent',
      dedupeKey: `goal_failed:${d.goalId || ''}`,
      summary: `Goal failed (${d.goal || d.goalId || 'task'}): ${d.blocker || 'execution error'}.`,
      data: { goalId: d.goalId || null, kind: d.kind || null, goal: d.goal || null, blocker: d.blocker || null },
      recommendedAction: 'Recover asynchronously or report failure concisely to Chat via mc_companion(action="report"), then yield turn.',
    };
  },
  queue_paused(ev) {
    const d = ev.data || {};
    return {
      kind: 'queue_paused',
      audience: 'worker',
      priority: 'urgent',
      dedupeKey: `queue_paused:${d.jobId || ''}`,
      summary: `Background queue paused: ${d.message || 'safety/error pause'}.`,
      data: { jobId: d.jobId || null, message: d.message || null, health: d.health ?? null, error: d.error || null },
      recommendedAction: 'Check brief and either resume, replace_pending, or cancel via mc_companion(action="update"), then yield turn.',
    };
  },
  queue_halted(ev) {
    const d = ev.data || {};
    return {
      kind: 'queue_halted',
      audience: 'worker',
      priority: 'urgent',
      dedupeKey: `queue_halted:${d.jobId || ''}`,
      summary: `Background queue halted: ${d.message || 'step failed'}.`,
      data: { jobId: d.jobId || null, message: d.message || null, error: d.error || null },
      recommendedAction: 'Replan asynchronously or report concisely to Chat via mc_companion(action="report"), then yield turn.',
    };
  },
  queue_idle(ev, ctx) {
    // Avoid redundant wakeup right when GoalManager already tracks the job.
    const activeGoal = ctx.activeGoal;
    if (activeGoal && ['active', 'running'].includes(activeGoal.state)) return null;
    const d = ev.data || {};
    // Failed/cancelled queues already wake the Worker through queue_halted or
    // an explicit stop; only a successful completion needs the continuation signal.
    if (d.state && d.state !== 'completed') return null;
    return {
      kind: 'queue_idle',
      audience: 'worker',
      // A finished background queue is the Worker's continuation signal, so it
      // must survive the normal-priority SSE threshold (low was silently dropped).
      priority: 'normal',
      dedupeKey: `queue_idle:${d.jobId || ''}`,
      summary: `Background queue finished (${d.message || 'idle'}).`,
      data: { jobId: d.jobId || null, message: d.message || null },
      recommendedAction: 'Check the completed queue result, continue any remaining steps, report a concise milestone/completion to Chat, and yield turn.',
    };
  },
  task_completed(ev, ctx) {
    const d = ev.data || {};
    // IdleController owns its own background navigation tasks; they must never
    // wake the Worker or we would create an idle-task feedback loop.
    if (d.taskId && ctx.idleOwnsTask?.(d.taskId)) return null;
    const taskType = d.taskType || d.type || 'navigation';
    return {
      kind: 'task_completed',
      audience: 'worker',
      priority: 'normal',
      dedupeKey: `task_completed:${d.taskId || ''}`,
      summary: `Background ${taskType} task completed.`,
      data: {
        taskId: d.taskId || null,
        taskType,
        state: d.state || 'completed',
        result: d.result || null,
        elapsedMs: d.elapsedMs ?? null,
      },
      recommendedAction: 'Verify the result only if cheap, continue any remaining plan, report a concise milestone/completion to Chat, then yield turn.',
    };
  },
  task_failed(ev, ctx) {
    const d = ev.data || {};
    if (d.taskId && ctx.idleOwnsTask?.(d.taskId)) return null;
    const taskType = d.taskType || d.type || 'navigation';
    const reason = d.error?.message || d.error?.reason || d.error?.code || 'execution error';
    return {
      kind: 'task_failed',
      audience: 'worker',
      priority: 'urgent',
      dedupeKey: `task_failed:${d.taskId || ''}`,
      summary: `Background ${taskType} task failed: ${String(reason).slice(0, 300)}.`,
      data: {
        taskId: d.taskId || null,
        taskType,
        state: d.state || 'failed',
        error: d.error || null,
        result: d.result || null,
        elapsedMs: d.elapsedMs ?? null,
      },
      recommendedAction: 'Replan with an async queue/goal or report the concrete blocker to Chat with needsOwnerInput=true when the owner must decide; then yield turn.',
    };
  },
  // Cancellation is normally an explicit stop; waking the Worker would fight it.
  task_cancelled() {
    return null;
  },
  idle_replan_needed(ev) {
    const d = ev.data || {};
    const replanReason = d.reason || 'replan';
    return {
      kind: 'idle_opportunity',
      audience: 'worker',
      priority: 'normal',
      dedupeKey: `idle_replan:${d.planId || ''}:${replanReason}`,
      summary: `Current idle plan needs redesign (${replanReason}${d.summary ? `: ${d.summary}` : ''}).`,
      data: {
        reason: 'replan',
        replanReason,
        planId: d.planId || null,
        summary: d.summary || null,
      },
      recommendedAction: 'Inspect progression via mc_idle({ action: "plan_context" }) if needed and design an updated IdlePlan with mc_idle({ action: "set_plan", plan: { summary, anchor, activities, replanWhen } }) (or store items / pick a preset / disable idle), then yield turn.',
    };
  },
  death(ev) {
    const d = ev.data || {};
    return {
      kind: 'death',
      audience: 'both',
      priority: 'urgent',
      dedupeKey: 'death',
      summary: `Bot died${d.position ? ` near (${Math.round(d.position.x)}, ${Math.round(d.position.y)}, ${Math.round(d.position.z)})` : ''}.`,
      data: { position: d.position || null },
      recommendedAction: 'Worker: coordinate respawn/recovery asynchronously; Chat: briefly update owner if needed.',
    };
  },
  health_low(ev, ctx) {
    const d = ev.data || {};
    const hp = Number(d.health);
    if (!Number.isFinite(hp) || hp > ctx.config.dangerHealthThreshold) return null;
    return {
      kind: 'danger_critical',
      audience: 'worker',
      priority: 'urgent',
      dedupeKey: 'danger_critical',
      summary: `Critical health warning: ${hp}/20 HP (food ${d.food ?? '?'}/20).`,
      data: { health: hp, food: d.food ?? null, source: 'health_low' },
      recommendedAction: 'Autonomous survival reflexes handle immediate retreat/eating; intervene only if danger persists.',
    };
  },
  under_attack(ev, ctx) {
    const d = ev.data || {};
    const hp = Number(d.health);
    if (d.danger === false || !Number.isFinite(hp)) return null;
    if (hp > ctx.config.dangerHealthThreshold && !d.heavy && !d.repeated) return null;
    const attackerName = d.attacker?.username || d.attacker?.name || d.attacker?.type || 'unknown source';
    return {
      kind: 'danger_critical',
      audience: 'worker',
      priority: 'urgent',
      dedupeKey: 'danger_critical',
      summary: `Damage alert from ${attackerName} (${hp}/20 HP).`,
      data: { health: hp, damage: d.damage ?? null, attacker: d.attacker || null, position: d.position || null, source: 'under_attack' },
      recommendedAction: 'Check health and seek safety. Do not retaliate against players or infer a permanent location hazard from a hit.',
    };
  },
  disconnected(ev) {
    const d = ev.data || {};
    return {
      kind: 'disconnected',
      audience: 'both',
      priority: 'urgent',
      dedupeKey: 'disconnected',
      summary: `Disconnected from Minecraft server${d.reason ? `: ${d.reason}` : ''}.`,
      data: { reason: d.reason || null, host: d.host || null, port: d.port || null },
      recommendedAction: 'Chat: inform the owner; reconnect with mc_connect when appropriate.',
    };
  },
});

export class CompanionController {
  constructor(agent, file = null, { limit = 200 } = {}) {
    this.agent = agent;
    this.file = file;
    this.limit = limit;
    this.nextWakeupId = 1;
    this.inbox = [];
    this.nextDirectiveId = 1;
    this.directiveRevision = 0;
    this.directives = [];
    this.nextReportId = 1;
    this.reports = [];
    this._wakeupListeners = new Set();
    this._webhooks = new Map();
    this._lastEmitByKey = new Map();
    this._recentOutgoingChat = [];
    this._unsubscribeEvents = null;
    this._lastActivityAt = Date.now();
    this._inactivityTimer = null;

    this.config = {
      ...DEFAULT_CONFIG,
      companions: [...DEFAULT_CONFIG.companions],
      cooldownsMs: { ...DEFAULT_COOLDOWNS_MS },
    };

    this._loadPersisted();
    this._attachToEventHub();
    this._startInactivityTimer();
  }

  _loadPersisted() {
    const saved = readJsonSafe(this.file);
    if (!saved || typeof saved !== 'object') return;
    if (saved.config && typeof saved.config === 'object') {
      this._mergeConfig(saved.config);
    }
    if (Array.isArray(saved.webhooks)) {
      for (const wh of saved.webhooks) {
        if (!wh?.url || !/^https?:\/\//i.test(String(wh.url))) continue;
        const id = String(wh.id || `cwh-${randomUUID().slice(0, 8)}`);
        this._webhooks.set(id, {
          id,
          url: String(wh.url),
          minPriority: normalizePriority(wh.minPriority, 'normal'),
          audience: wh.audience && ['chat', 'worker', 'all', 'both'].includes(String(wh.audience).toLowerCase()) ? String(wh.audience).toLowerCase() : 'all',
          kinds: Array.isArray(wh.kinds) && wh.kinds.length ? new Set(wh.kinds.map(String)) : null,
          format: wh.format === 'prompt' ? 'prompt' : 'envelope',
          secret: wh.secret ? String(wh.secret) : null,
          createdAt: wh.createdAt || nowIso(),
        });
      }
    }
    if (Array.isArray(saved.directives)) {
      this.directives = saved.directives.slice(-100);
      const maxId = this.directives.reduce((m, d) => Math.max(m, Number(d?.id) || 0), 0);
      const maxRev = this.directives.reduce((m, d) => Math.max(m, Number(d?.revision) || 0), 0);
      this.nextDirectiveId = Math.max(this.nextDirectiveId, maxId + 1);
      this.directiveRevision = Math.max(this.directiveRevision, maxRev);
    }
  }

  _persist() {
    if (!this.file) return;
    try {
      const dir = path.dirname(this.file);
      mkdirSync(dir, { recursive: true });
      const payload = {
        version: 2,
        updatedAt: nowIso(),
        config: this.config,
        directives: this.directives.slice(-100),
        webhooks: [...this._webhooks.values()].map((w) => ({
          id: w.id,
          url: w.url,
          minPriority: w.minPriority,
          audience: w.audience || 'all',
          kinds: w.kinds ? [...w.kinds] : null,
          format: w.format,
          secret: w.secret,
          createdAt: w.createdAt,
        })),
      };
      const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmp, this.file);
    } catch (e) {
      this.agent?.logger?.debug?.(`companion persist failed: ${e.message}`);
    }
  }

  _attachToEventHub() {
    if (this._unsubscribeEvents) {
      try {
        this._unsubscribeEvents();
      } catch {
        /* ignore */
      }
      this._unsubscribeEvents = null;
    }
    if (typeof this.agent?.events?.subscribe === 'function') {
      this._unsubscribeEvents = this.agent.events.subscribe((ev) => this._onRawEvent(ev));
    }
  }

  shutdown() {
    this._stopInactivityTimer();
    if (this._unsubscribeEvents) {
      try {
        this._unsubscribeEvents();
      } catch {
        /* ignore */
      }
      this._unsubscribeEvents = null;
    }
    this._wakeupListeners.clear();
  }

  /**
   * Record outgoing bot chat so servers that reformat chat prefixes still
   * never trigger a self-chat wakeup echo loop.
   */
  noteOutgoingChat(message) {
    const text = String(message || '').trim();
    if (!text) return;
    const now = Date.now();
    this._recentOutgoingChat.push({ text, at: now });
    this._recentOutgoingChat = this._recentOutgoingChat.filter((entry) => now - entry.at <= 10000).slice(-20);
  }

  _botUsername() {
    return String(
      this.agent?.session?.username
      || this.agent?.backend?.username
      || this.agent?.config?.defaults?.username
      || 'AgentBot',
    ).trim();
  }

  _isSelfChat(parsed) {
    const botName = this._botUsername().toLowerCase();
    if (parsed.sender && parsed.sender.toLowerCase() === botName) return true;
    const now = Date.now();
    const body = String(parsed.body || parsed.text || '').trim();
    if (!body) return false;
    return this._recentOutgoingChat.some((entry) => (now - entry.at) <= 8000 && (entry.text === body || parsed.text.endsWith(entry.text)));
  }

  _classifyChatEvent(ev) {
    const policy = this.config.chatPolicy || 'players';
    if (policy === 'off') return null;

    const parsed = parseChatMessage(ev.data || {});
    if (parsed.kind === 'empty') return null;

    if (parsed.kind === 'presence') {
      const actor = parsed.sender;
      const botName = this._botUsername().toLowerCase();
      if (actor && actor.toLowerCase() === botName) return null;
      const isOwner = this.config.owner && actor && actor.toLowerCase() === this.config.owner.toLowerCase();
      const isCompanion = this.config.companions.some((c) => c.toLowerCase() === String(actor || '').toLowerCase());
      // When no owner is configured, treat any player as a tracked player.
      const tracked = Boolean(isOwner || isCompanion || !this.config.owner);
      if (parsed.action === 'left') {
        // A player who left cannot read an in-game reply, so never wake Chat
        // for a leave. The Worker model still decides whether to enter idle
        // mode (and which preset) after a tracked player leaves.
        if (!tracked) return null;
        return {
          kind: 'player_presence',
          audience: 'worker',
          priority: 'normal',
          dedupeKey: `player_presence:${actor}:${parsed.action}`,
          summary: `Player ${actor} left the game.`,
          data: { player: actor, action: parsed.action, isOwner: !!isOwner, isCompanion, text: parsed.text },
          recommendedAction: 'A tracked player left. Inspect progression with mc_idle({ action: "plan_context" }) if needed and design a tailored idle mode plan (IdlePlan) with mc_idle({ action: "set_plan", plan }) (e.g. gather_nearby logs/ores early game; tend_farm + collect_furnace + gather_nearby/explore once a farm exists) or pick a preset/keep idle off, then yield turn.',
        };
      }
      return {
        kind: 'player_presence',
        audience: 'chat',
        priority: isOwner ? 'normal' : 'low',
        dedupeKey: `player_presence:${actor}:${parsed.action}`,
        summary: `Player ${actor} ${parsed.action} the game.`,
        data: {
          player: actor,
          action: parsed.action,
          isOwner: !!isOwner,
          isCompanion,
          autoBodyguard: tracked,
          text: parsed.text,
        },
        recommendedAction: isOwner
          ? 'Owner joined; the runtime automatically switches to bodyguard idle posture. Optionally greet briefly in mc_chat, then yield turn.'
          : 'Informational only; no action required.',
      };
    }

    if (this._isSelfChat(parsed)) return null;

    if (parsed.kind === 'system') {
      if (policy !== 'all') return null;
      return {
        kind: 'player_chat',
        audience: 'chat',
        priority: 'low',
        dedupeKey: `system_chat:${parsed.text.slice(0, 80)}`,
        summary: `Server message: ${parsed.text}`,
        data: { sender: null, body: parsed.body, text: parsed.text, system: true, direct: false },
        recommendedAction: 'Review only if relevant to active conversation or directives, then yield turn.',
      };
    }

    const sender = parsed.sender || 'unknown';
    const senderLower = sender.toLowerCase();
    const botName = this._botUsername();
    const mentioned = Boolean(parsed.whisper)
      || (botName && new RegExp(`(?:^|\\b|@)${botName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\b|[,:：!！?？\\s]|$)`, 'i').test(parsed.body));
    const isOwner = Boolean(this.config.owner && senderLower === this.config.owner.toLowerCase());
    if (parsed.kind === 'player_chat' && parsed.sender) {
      this.agent.serverMods?.observe(parsed.body, isOwner ? 'owner' : 'player');
    }
    const isCompanion = this.config.companions.some((c) => c.toLowerCase() === senderLower);
    const direct = Boolean(parsed.direct || mentioned);

    if (policy === 'mentions_only' && !direct) return null;
    if (policy === 'owner_or_mention' && !isOwner && !isCompanion && !direct) return null;

    return {
      kind: 'player_chat',
      audience: 'chat',
      priority: 'normal',
      dedupeKey: `player_chat:${senderLower}:${parsed.body.slice(0, 64)}`,
      summary: `${isOwner ? 'Owner ' : 'Player '}${sender}${parsed.whisper ? ' whispered' : ' said'} in Minecraft chat: "${parsed.body}"`,
      data: {
        sender,
        body: parsed.body,
        text: parsed.text,
        isOwner,
        isCompanion,
        mentioned,
        whisper: !!parsed.whisper,
        direct,
      },
      recommendedAction: 'Reply directly in-character via mc_chat; if the player asked for an in-world action or plan change, pass a non-destructive directive to Worker via mc_companion(action="send_directive") (or dispatch directly in single-agent mode), then yield turn.',
    };
  }

  _lightBotContext() {
    const agent = this.agent || {};
    const session = agent.session || null;
    const backend = agent.backend || null;
    const idleSummary = agent.idle?.summary?.() || null;
    const goalSummary = agent.goals?.summary?.() || null;
    const queue = agent.queue || null;
    const bot = backend?.bot || null;
    const pos = bot?.entity?.position
      ? { x: Math.round(bot.entity.position.x * 10) / 10, y: Math.round(bot.entity.position.y * 10) / 10, z: Math.round(bot.entity.position.z * 10) / 10 }
      : null;
    return {
      connected: Boolean(backend && backend.connected !== false && session),
      inWorld: Boolean(backend && backend.inWorld),
      username: session?.username || backend?.username || null,
      mode: session?.mode || null,
      position: pos,
      health: typeof bot?.health === 'number' ? Math.round(bot.health * 10) / 10 : null,
      food: typeof bot?.food === 'number' ? bot.food : null,
      posture: idleSummary?.preset || idleSummary?.mode || 'off',
      idleActive: Boolean(idleSummary?.active),
      activeGoal: goalSummary?.active ? { id: goalSummary.active.id, goal: goalSummary.active.goal, state: goalSummary.active.state } : null,
      queueRunning: Boolean(queue?.running),
      queuePending: Array.isArray(queue?.pending) ? queue.pending.length : 0,
    };
  }

  _shouldSuppressDuplicate(classified, now) {
    const key = classified.dedupeKey || classified.kind;
    const prevAt = this._lastEmitByKey.get(key) || 0;
    const kindCooldown = Number(this.config.cooldownsMs?.[classified.kind]);
    const windowMs = Number.isFinite(kindCooldown) && kindCooldown > 0
      ? kindCooldown
      : Math.max(0, Number(this.config.coalesceWindowMs) || 0);
    if (windowMs > 0 && (now - prevAt) < windowMs) return true;
    this._lastEmitByKey.set(key, now);
    if (this._lastEmitByKey.size > 300) {
      for (const [k, t] of this._lastEmitByKey.entries()) {
        if (now - t > 120000) this._lastEmitByKey.delete(k);
      }
    }
    return false;
  }

  _stopInactivityTimer() {
    if (this._inactivityTimer) {
      clearInterval(this._inactivityTimer);
      this._inactivityTimer = null;
    }
  }

  _startInactivityTimer() {
    this._stopInactivityTimer();
    const ms = Number(this.config.inactivityWakeupMs);
    if (!this.config.enabled || !Number.isFinite(ms) || ms <= 0) return;
    const intervalMs = Math.max(1000, Math.min(60000, Math.floor(ms / 2)));
    this._inactivityTimer = setInterval(() => {
      try {
        this._checkInactivity();
      } catch (error) {
        this.agent?.logger?.debug?.(`companion inactivity check failed: ${error.message}`);
      }
    }, intervalMs);
    this._inactivityTimer.unref?.();
  }

  _checkInactivity(now = Date.now()) {
    if (!this.config.enabled) return null;
    const thresholdMs = Number(this.config.inactivityWakeupMs);
    if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) return null;
    if (!this.agent?.backend?.connected || !this.agent?.backend?.inWorld) return null;
    const idleSummary = this.agent?.idle?.summary?.() || null;
    if (idleSummary?.active) return null;
    if (now - this._lastActivityAt < thresholdMs) return null;
    // One wakeup per quiet window. Resetting here prevents the periodic check
    // from re-waking the model on every tick until new activity arrives.
    this._lastActivityAt = now;
    return this._pushWakeup({
      kind: 'idle_opportunity',
      audience: 'worker',
      priority: 'normal',
      summary: `No ambient idle plan and no activity for ${Math.max(1, Math.round(thresholdMs / 60000))} minutes (survival reflexes remain active).`,
      data: { reason: 'inactivity', inactivityMs: thresholdMs },
      recommendedAction: 'Inspect current progression via mc_idle({ action: "plan_context" }) and design a fitting idle mode plan (IdlePlan) via mc_idle({ action: "set_plan", plan: { summary, anchor, activities, replanWhen } }) (e.g. early game gather_nearby wood/ore; with a farm add tend_farm + collect_furnace + gather_nearby/explore), or pick a preset / keep idle off, then yield turn. Do not poll.',
    });
  }

  async _applyAutoBodyguardOnJoin() {
    if (!this.config.enabled) return null;
    this.config.posture = 'bodyguard';
    this.config.autoResumePosture = true;
    this._persist();
    return await this._syncIdlePosture({ force: true }).catch(() => null);
  }

  _onRawEvent(ev) {
    if (!ev || !ev.type) return;
    this._lastActivityAt = Date.now();
    let classified = null;
    if (ev.type === 'chat') {
      classified = this._classifyChatEvent(ev);
    } else if (Object.hasOwn(EVENT_CLASSIFIERS, ev.type)) {
      const goalSummary = this.agent?.goals?.summary?.() || null;
      classified = EVENT_CLASSIFIERS[ev.type](ev, {
        config: this.config,
        activeGoal: goalSummary?.active || null,
        idleOwnsTask: (taskId) => Boolean(this.agent?.idle?.ownsTask?.(taskId)),
      });
    }
    if (!classified) return;

    const now = Date.now();
    if (this._shouldSuppressDuplicate(classified, now)) return;

    if (
      classified.kind === 'player_presence'
      && classified.data?.action === 'joined'
      && classified.data?.autoBodyguard
    ) {
      this._applyAutoBodyguardOnJoin().catch((error) => {
        this.agent?.logger?.debug?.(`companion auto bodyguard on join failed: ${error.message}`);
      });
    }

    this._pushWakeup({
      at: ev.at || nowIso(),
      kind: classified.kind,
      audience: classified.audience || 'both',
      priority: classified.priority,
      summary: classified.summary,
      sourceEvent: { id: ev.id, type: ev.type, at: ev.at },
      data: classified.data || {},
      recommendedAction: classified.recommendedAction,
    });
  }

  _pushWakeup({ at = nowIso(), kind, audience = 'both', priority = 'normal', summary, sourceEvent = null, data = {}, recommendedAction = '' }) {
    const wakeup = {
      id: this.nextWakeupId++,
      scope: this._experienceScope(),
      at,
      kind,
      audience,
      priority,
      summary,
      sourceEvent,
      data,
      botContext: this._lightBotContext(),
      recommendedAction,
      acknowledged: false,
      acknowledgedAt: null,
    };

    this.inbox.push(wakeup);
    if (this.inbox.length > this.limit) {
      this.inbox.splice(0, this.inbox.length - this.limit);
    }

    for (const listener of [...this._wakeupListeners]) {
      try {
        listener(wakeup);
      } catch {
        /* ignore listener errors */
      }
    }

    for (const wh of this._webhooks.values()) {
      if (!meetsPriority(wakeup.priority, wh.minPriority)) continue;
      if (!matchesAudience(wakeup.audience, wh.audience)) continue;
      if (wh.kinds && !wh.kinds.has(wakeup.kind)) continue;
      this._deliverWebhook(wh, wakeup);
    }

    return wakeup;
  }

  formatWakeupPrompt(wakeup) {
    const ctx = wakeup.botContext || {};
    const posStr = ctx.position ? `(${ctx.position.x}, ${ctx.position.y}, ${ctx.position.z})` : 'unknown';
    const hpStr = ctx.health !== null && ctx.health !== undefined ? `${ctx.health}/20` : '?';
    const pendingDirCount = this.pendingDirectivesCount();
    return [
      `[Minecraft Companion Wakeup #${wakeup.id} | audience=${wakeup.audience || 'both'} | priority=${wakeup.priority} | kind=${wakeup.kind}]`,
      `Summary: ${wakeup.summary}`,
      `Bot State: online=${ctx.connected && ctx.inWorld}, posture=${ctx.posture}, hp=${hpStr}, pos=${posStr}, queueRunning=${ctx.queueRunning}, activeGoal=${ctx.activeGoal?.goal || 'none'}, pendingDirectives=${pendingDirCount}`,
      `Guidance: ${wakeup.recommendedAction} Acknowledge with mc_companion(action="ack", upToId=${wakeup.id}) and yield your turn immediately without polling.`,
    ].join('\n');
  }

  _deliverWebhook(wh, wakeup) {
    const payload = wh.format === 'prompt'
      ? {
          event: 'mc_companion_wakeup',
          wakeupId: wakeup.id,
          audience: wakeup.audience || 'both',
          priority: wakeup.priority,
          kind: wakeup.kind,
          prompt: this.formatWakeupPrompt(wakeup),
          wakeup,
        }
      : {
          event: 'mc_companion_wakeup',
          wakeup,
        };
    const body = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json',
      'X-MC-Agent-Event': 'mc_companion_wakeup',
      'X-MC-Agent-Wakeup-Id': String(wakeup.id),
      'X-MC-Agent-Audience': String(wakeup.audience || 'both'),
      'X-MC-Agent-Priority': wakeup.priority,
    };
    if (wh.secret) {
      const sig = createHmac('sha256', wh.secret).update(body).digest('hex');
      headers['X-MC-Agent-Signature'] = `sha256=${sig}`;
    }
    fetch(wh.url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(5000),
    }).catch((e) => {
      this.agent?.logger?.debug?.(`companion webhook ${wh.id} failed: ${e.message}`);
    });
  }

  addWakeupListener(fn) {
    if (typeof fn !== 'function') return () => {};
    this._wakeupListeners.add(fn);
    return () => this._wakeupListeners.delete(fn);
  }

  removeWakeupListener(fn) {
    this._wakeupListeners.delete(fn);
  }

  _mergeConfig(args = {}) {
    if (args.enabled !== undefined) this.config.enabled = Boolean(args.enabled);
    if (args.owner !== undefined) {
      const o = args.owner === null ? null : String(args.owner).trim();
      this.config.owner = o || null;
      if (args.chatPolicy === undefined && this.config.owner && this.config.chatPolicy === 'players') {
        this.config.chatPolicy = 'owner_or_mention';
      }
    }
    if (args.companions !== undefined) {
      this.config.companions = normalizeNameList(args.companions);
    }
    if (args.posture !== undefined) {
      const p = String(args.posture || '').trim().toLowerCase();
      if (p !== 'off' && !Object.hasOwn(IDLE_PRESETS, p)) {
        throw new AgentError(CODES.INVALID_ARGS, `Unknown companion posture "${args.posture}". Supported: ${Object.keys(IDLE_PRESETS).join(', ')}, off`);
      }
      this.config.posture = p;
      // An explicit model/owner posture choice is authoritative: choosing a
      // real preset re-arms auto-resume, while choosing off disables it.
      if (args.autoResumePosture === undefined) this.config.autoResumePosture = p !== 'off';
    }
    if (args.autoResumePosture !== undefined) this.config.autoResumePosture = Boolean(args.autoResumePosture);
    if (args.chatPolicy !== undefined) {
      const cp = String(args.chatPolicy || '').trim().toLowerCase();
      if (!CHAT_POLICIES.includes(cp)) {
        throw new AgentError(CODES.INVALID_ARGS, `Unknown chatPolicy "${args.chatPolicy}". Supported: ${CHAT_POLICIES.join(', ')}`);
      }
      this.config.chatPolicy = cp;
    }
    if (args.minWakeupPriority !== undefined) {
      this.config.minWakeupPriority = normalizePriority(args.minWakeupPriority, this.config.minWakeupPriority);
    }
    if (args.dangerHealthThreshold !== undefined) {
      this.config.dangerHealthThreshold = clampInt(args.dangerHealthThreshold, 1, 18, this.config.dangerHealthThreshold);
    }
    if (args.coalesceWindowMs !== undefined) {
      this.config.coalesceWindowMs = clampInt(args.coalesceWindowMs, 0, 60000, this.config.coalesceWindowMs);
    }
    if (args.inactivityWakeupMs !== undefined) {
      this.config.inactivityWakeupMs = clampInt(args.inactivityWakeupMs, 0, 24 * 60 * 60 * 1000, this.config.inactivityWakeupMs);
    }
    if (args.notifyMcp !== undefined) this.config.notifyMcp = Boolean(args.notifyMcp);
    if (args.cooldownsMs && typeof args.cooldownsMs === 'object') {
      const next = { ...this.config.cooldownsMs };
      for (const [k, v] of Object.entries(args.cooldownsMs)) {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) next[k] = clampInt(n, 0, 300000, 5000);
      }
      this.config.cooldownsMs = next;
    }
  }

  async _syncIdlePosture({ force = false } = {}) {
    if (!this.agent?.idle?.handle) return null;
    if (!this.config.enabled && !force) return null;
    if (!this.config.autoResumePosture && !force) return null;
    if (!this.agent.backend?.connected || !this.agent.backend?.inWorld) return null;

    if (this.config.posture === 'off') {
      return await this.agent.idle.handle({ enabled: false }).catch(() => null);
    }
    const idleArgs = {
      action: 'enable',
      preset: this.config.posture,
      ...(this.config.owner ? { target: this.config.owner } : {}),
    };
    return await this.agent.idle.handle(idleArgs).catch(() => null);
  }

  async configure(args = {}) {
    const prevEnabled = this.config.enabled;
    this._mergeConfig(args);
    this._persist();
    if (this.config.enabled) {
      if (!prevEnabled) this._lastActivityAt = Date.now();
      this._startInactivityTimer();
    } else {
      this._stopInactivityTimer();
    }
    let idleResult = null;
    if (this.config.enabled) {
      idleResult = await this._syncIdlePosture({ force: args.posture !== undefined || !prevEnabled });
    } else if (args.stopIdle === true && this.agent?.idle?.handle) {
      idleResult = await this.agent.idle.handle({ enabled: false }).catch(() => null);
    }
    return {
      ok: true,
      action: 'configure',
      companion: this.summary(),
      ...(idleResult ? { idle: idleResult } : {}),
      orchestration: this._orchestrationHint('Companion posture configured. Yield turn to remain responsive to user instructions and wakeup events.'),
    };
  }

  async enable(args = {}) {
    return this.configure({ ...args, enabled: true });
  }

  async disable(args = {}) {
    return this.configure({ ...args, enabled: false });
  }

  listWakeups({ sinceId = 0, unackedOnly = false, minPriority = null, kinds = null, audience = null, limit = 50 } = {}) {
    const sid = Number.isFinite(Number(sinceId)) ? Number(sinceId) : 0;
    const lim = clampInt(limit, 1, 200, 50);
    const minP = minPriority ? normalizePriority(minPriority, 'low') : null;
    const aud = audience ? String(audience).trim().toLowerCase() : null;
    const kindSet = Array.isArray(kinds) && kinds.length
      ? new Set(kinds.map((k) => String(k).trim().toLowerCase()))
      : (typeof kinds === 'string' && kinds.trim() ? new Set(kinds.split(',').map((k) => k.trim().toLowerCase()).filter(Boolean)) : null);

    const matched = this.inbox.filter((w) => {
      if (!this._inScope(w)) return false;
      if (w.id <= sid) return false;
      if (unackedOnly && w.acknowledged) return false;
      if (minP && !meetsPriority(w.priority, minP)) return false;
      if (aud && !matchesAudience(w.audience, aud)) return false;
      if (kindSet && !kindSet.has(w.kind)) return false;
      return true;
    });
    const slice = matched.slice(-lim);
    const lastId = this.inbox.length ? this.inbox[this.inbox.length - 1].id : sid;
    const unackedCount = this.inbox.filter((w) => this._inScope(w) && !w.acknowledged && (!aud || matchesAudience(w.audience, aud))).length;
    return {
      ok: true,
      sinceId: sid,
      lastId,
      audience: aud || 'all',
      unackedCount,
      count: slice.length,
      wakeups: slice,
    };
  }

  /* -------- Non-Destructive Directive Mailbox (Chat -> Worker) -------- */

  pendingDirectivesCount() {
    return this.directives.filter((d) => this._inScope(d) && d.status === 'pending').length;
  }

  pendingDirectivesSummary(limit = 5) {
    const pending = this.directives.filter((d) => this._inScope(d) && d.status === 'pending');
    if (!pending.length) return null;
    const slice = pending.slice(-clampInt(limit, 1, 20, 5));
    return {
      count: pending.length,
      latestRevision: this.directiveRevision,
      items: slice.map((d) => ({
        id: d.id,
        revision: d.revision,
        mode: d.mode,
        urgency: d.urgency,
        source: d.source,
        text: d.text,
        createdAt: d.createdAt,
      })),
      hint: 'New owner directive(s) arrived without force-stopping your current task. Decide whether to continue + append/replace_pending, pause, or explicitly force-stop (stop_all / mc_stop), then call mc_companion(action="ack_directive").',
    };
  }

  /**
   * Fast, non-destructive directive submission from Chat Layer to Worker Layer.
   * NEVER automatically calls mc_stop or kills the active task — the Worker
   * model decides how to adapt (smoothly update vs. explicitly force-stop).
   */
  async sendDirective(args = {}) {
    const text = String(args.text ?? args.directiveText ?? args.instruction ?? args.message ?? '').trim();
    if (!text) {
      throw new AgentError(CODES.INVALID_ARGS, 'send_directive requires non-empty "text" (the owner instruction/update for the Worker)');
    }
    const rawMode = String(args.mode || 'steer').trim().toLowerCase();
    const mode = DIRECTIVE_MODES.includes(rawMode) ? rawMode : 'steer';
    const rawUrgency = String(args.urgency || 'normal').trim().toLowerCase();
    const urgency = ['normal', 'high', 'immediate'].includes(rawUrgency) ? rawUrgency : 'normal';
    const source = String(args.source || 'chat_layer').trim() || 'chat_layer';

    this.agent.serverMods?.observe(text, 'directive');
    const directive = {
      id: this.nextDirectiveId++,
      scope: this._experienceScope(),
      revision: ++this.directiveRevision,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      text,
      mode,
      urgency,
      source,
      status: 'pending',
      resolution: null,
      note: null,
      acknowledgedAt: null,
      ...(args.metadata && typeof args.metadata === 'object' ? { metadata: args.metadata } : {}),
    };
    this.directives.push(directive);
    if (this.directives.length > 100) {
      this.directives.splice(0, this.directives.length - 100);
    }
    this._persist();

    // A player directive takes priority over autonomous idle behavior: turn
    // idle mode off immediately and do not let companion posture auto-sync
    // restore bodyguard after the task. The model may still explicitly
    // re-enable any idle preset later if it decides that is appropriate.
    this.config.posture = 'off';
    this.config.autoResumePosture = false;
    this._lastActivityAt = Date.now();
    let idleDisabled = false;
    let idleResult = null;
    if (typeof this.agent?.idle?.handle === 'function') {
      const idleSummary = this.agent.idle.summary?.() || null;
      const shouldDisable = idleSummary ? Boolean(idleSummary.enabled || idleSummary.active) : true;
      if (shouldDisable) {
        idleDisabled = true;
        idleResult = await this.agent.idle.handle({ enabled: false }).catch((error) => {
          this.agent?.logger?.debug?.(`companion idle disable on directive failed: ${error.message}`);
          return null;
        });
      }
    }
    this._persist();

    // Attach previously distilled experiences relevant to this task so the
    // Worker can reuse proven approaches/pitfalls before planning.
    const hints = await this._memoryHints(directive);
    const relatedExperiences = hints.experiences;
    if (!this._inScope(directive)) return { ok: true, action: 'send_directive', directive, deferred: true };

    const wakeupPriority = urgency === 'normal' ? 'normal' : 'urgent';
    const wakeup = this._pushWakeup({
      at: directive.createdAt,
      kind: 'owner_directive',
      audience: 'worker',
      priority: wakeupPriority,
      summary: `Owner directive #${directive.id} (${mode}/${urgency}): "${directive.text}"`,
      sourceEvent: { id: directive.id, type: 'owner_directive', at: directive.createdAt },
      data: {
        directiveId: directive.id,
        revision: directive.revision,
        scope: directive.scope,
        ...(hints.context && { memoryContext: hints.context }),
        text: directive.text,
        mode: directive.mode,
        urgency: directive.urgency,
        source: directive.source,
        ...(relatedExperiences.length ? { experiences: relatedExperiences } : {}),
      },
      recommendedAction: 'Active task was NOT force-stopped. Idle mode was turned off and will not auto-restore bodyguard after the task; explicitly configure an idle preset later only if you decide it is appropriate. Reuse any attached past experiences only when still applicable. Evaluate current progress and choose: smooth update (mc_companion update append/prepend/replace_pending), pause, or explicit force-stop (stop_all/mc_stop). Then call mc_companion(action="ack_directive", id=' + directive.id + ').',
    });

    return {
      ok: true,
      action: 'send_directive',
      nonDestructive: true,
      activeTaskPreserved: true,
      idleDisabled,
      directive,
      wakeupId: wakeup.id,
      ...(relatedExperiences.length ? { experiences: relatedExperiences } : {}),
      ...(idleResult ? { idle: idleResult } : {}),
      orchestration: this._orchestrationHint(
        'Directive queued for Worker without interrupting the running task. Reply briefly to the owner and yield your Chat turn immediately.',
        { directiveId: directive.id, revision: directive.revision, audience: 'worker' },
      ),
    };
  }

  _experienceScope() {
    return scopeFromAgent(this.agent);
  }

  _inScope(entry) {
    return sameScope(entry.scope, this._experienceScope());
  }

  async _memoryHints({ text, scope }) {
    try {
      if (this.agent.memoryHub) {
        const position = this.agent.backend?.bot?.entity?.position || this.agent.backend?.lastState?.position;
        return await this.agent.memoryHub.directiveHints({ scope, query: text, position });
      }
      // Standalone companion integrations may supply only the experience store.
      const result = await this.agent.experienceMemory?.search?.({ scope, query: text, limit: 5 });
      return { experiences: result?.experiences || [] };
    } catch (error) {
      this.agent?.logger?.debug?.('memory retrieval failed: ' + error.message);
      return { experiences: [] };
    }
  }

  _rememberReportExperience(report) {
    const store = this.agent.memoryHub?.experience || this.agent.experienceMemory;
    if (!store?.record) return null;
    const status = String(report.status).trim().toLowerCase();
    if (!['completed', 'complete', 'failed', 'blocked', 'partial'].includes(status)) return null;
    const directive = this.directives.find((d) => d.id === Number(report.directiveId));
    const goal = this.agent.goals?.data?.goals?.find((g) => g.id === report.goalId);
    const exp = report.data?.experience || {};
    const skip = (reason) => { report.experienceSkipped = reason; return null; };
    if (report.directiveId != null && !directive) return skip('UNKNOWN_DIRECTIVE');
    if (report.goalId != null && !directive && !goal) return skip('UNKNOWN_GOAL');
    if ((directive && !this._inScope(directive)) || (goal && !this._inScope(goal))) return skip('SCOPE_MISMATCH');
    // Never guess from the last message: several tasks may be in flight.
    const task = String(exp.task || directive?.text || goal?.goal || '').trim();
    if (!task) return skip('MISSING_TASK_REFERENCE');
    return store.record({
      scope: report.scope, task,
      summary: exp.summary || report.summary,
      lessons: exp.lessons || exp.lesson || [],
      tags: exp.tags || [],
      tools: exp.tools || report.data?.tools || [],
      outcome: status === 'complete' ? 'completed' : status,
      status, directiveId: directive?.id ?? null,
      source: 'worker_report',
    });
  }

  listDirectives({ sinceId = 0, pendingOnly = false, limit = 50 } = {}) {
    const sid = Number.isFinite(Number(sinceId)) ? Number(sinceId) : 0;
    const lim = clampInt(limit, 1, 100, 50);
    const matched = this.directives.filter((d) => {
      if (!this._inScope(d)) return false;
      if (d.id <= sid) return false;
      if (pendingOnly && d.status !== 'pending') return false;
      return true;
    });
    const slice = matched.slice(-lim);
    return {
      ok: true,
      action: 'directives',
      sinceId: sid,
      latestRevision: this.directiveRevision,
      pendingCount: this.pendingDirectivesCount(),
      count: slice.length,
      directives: slice,
    };
  }

  ackDirective({ id = null, upToId = null, all = false, status = 'applied', resolution = null, note = null, reportSummary = null } = {}) {
    const st = String(status || 'applied').trim().toLowerCase();
    if (!DIRECTIVE_STATUSES.includes(st) || st === 'pending') {
      throw new AgentError(CODES.INVALID_ARGS, `ack_directive status must be one of: ${DIRECTIVE_STATUSES.filter((s) => s !== 'pending').join(', ')}`);
    }
    const targetId = id !== null && id !== undefined && Number.isFinite(Number(id)) ? Number(id) : null;
    const targetUpTo = upToId !== null && upToId !== undefined && Number.isFinite(Number(upToId)) ? Number(upToId) : null;
    const at = nowIso();
    let updated = 0;
    let lastDirective = null;
    for (const d of this.directives) {
      if (!this._inScope(d)) continue;
      if (d.status !== 'pending') continue;
      const match = all
        || (targetId !== null && d.id === targetId)
        || (targetUpTo !== null && d.id <= targetUpTo);
      if (match) {
        d.status = st;
        d.resolution = resolution ? String(resolution).trim() : null;
        d.note = note ? String(note).trim() : null;
        d.acknowledgedAt = at;
        d.updatedAt = at;
        updated++;
        lastDirective = d;
      }
    }
    if (updated > 0) this._persist();

    let report = null;
    if (reportSummary && String(reportSummary).trim()) {
      report = this.reportToChat({
        summary: String(reportSummary).trim(),
        priority: 'normal',
        directiveId: lastDirective?.id || targetId || null,
        status: st,
        data: { resolution: resolution || null },
      }).report;
    }

    return {
      ok: true,
      action: 'ack_directive',
      updated,
      pendingCount: this.pendingDirectivesCount(),
      latestRevision: this.directiveRevision,
      ...(report ? { report } : {}),
    };
  }

  /* ---------------- Worker -> Chat Milestone Reports ------------------ */

  reportToChat({ summary, priority = 'normal', directiveId = null, goalId = null, status = 'update', needsOwnerInput = false, data = null } = {}) {
    const text = String(summary || '').trim();
    if (!text) {
      throw new AgentError(CODES.INVALID_ARGS, 'report requires non-empty "summary"');
    }
    const prio = needsOwnerInput ? 'urgent' : normalizePriority(priority, 'normal');
    const report = {
      id: this.nextReportId++,
      scope: this._experienceScope(),
      at: nowIso(),
      priority: prio,
      status: String(status || 'update').trim(),
      summary: text,
      directiveId: directiveId ?? null,
      goalId: goalId ?? null,
      needsOwnerInput: Boolean(needsOwnerInput),
      ...(data && typeof data === 'object' ? { data } : {}),
    };
    const experience = this._rememberReportExperience(report);
    if (report.experienceSkipped === 'SCOPE_MISMATCH') {
      return { ok: false, action: 'report', report, reason: report.experienceSkipped };
    }
    this.reports.push(report);
    if (this.reports.length > 100) {
      this.reports.splice(0, this.reports.length - 100);
    }
    if (experience?.entry?.id) report.experienceId = experience.entry.id;

    const wakeup = this._pushWakeup({
      at: report.at,
      kind: 'worker_report',
      audience: 'chat',
      priority: prio,
      summary: `Worker report (${report.status}): ${report.summary}`,
      sourceEvent: { id: report.id, type: 'worker_report', at: report.at },
      data: report,
      recommendedAction: needsOwnerInput
        ? 'Worker needs an owner decision. Ask the owner concisely, then pass their answer via mc_companion(action="send_directive").'
        : 'Optionally share this brief update with the owner (in Harness chat or mc_chat) and yield turn.',
    });

    return {
      ok: true,
      action: 'report',
      report,
      wakeupId: wakeup.id,
      ...(experience ? { experience } : {}),
    };
  }

  listReports({ sinceId = 0, limit = 20 } = {}) {
    const sid = Number.isFinite(Number(sinceId)) ? Number(sinceId) : 0;
    const lim = clampInt(limit, 1, 100, 20);
    const slice = this.reports.filter((r) => this._inScope(r) && r.id > sid).slice(-lim);
    return {
      ok: true,
      action: 'reports',
      sinceId: sid,
      lastId: this.reports.length ? this.reports[this.reports.length - 1].id : sid,
      count: slice.length,
      reports: slice,
    };
  }

  ackWakeups({ upToId = null, ids = null, all = false } = {}) {
    const at = nowIso();
    let acked = 0;
    const idSet = Array.isArray(ids) ? new Set(ids.map((n) => Number(n)).filter(Number.isFinite)) : null;
    const upTo = upToId !== null && upToId !== undefined && Number.isFinite(Number(upToId)) ? Number(upToId) : null;
    for (const w of this.inbox) {
      if (!this._inScope(w)) continue;
      if (w.acknowledged) continue;
      const match = all
        || (idSet && idSet.has(w.id))
        || (upTo !== null && w.id <= upTo);
      if (match) {
        w.acknowledged = true;
        w.acknowledgedAt = at;
        acked++;
      }
    }
    return {
      ok: true,
      action: 'ack',
      acked,
      unackedCount: this.inbox.filter((w) => this._inScope(w) && !w.acknowledged).length,
      lastId: this.inbox.length ? this.inbox[this.inbox.length - 1].id : 0,
    };
  }

  subscribeWebhook({ url, minPriority = 'normal', audience = 'all', kinds = null, format = 'envelope', secret = null, id = null } = {}) {
    if (!url || !/^https?:\/\//i.test(String(url))) {
      throw new AgentError(CODES.INVALID_ARGS, 'webhook url must start with http:// or https://');
    }
    const wid = id ? String(id).trim() : `cwh-${randomUUID().slice(0, 8)}`;
    const aud = String(audience || 'all').trim().toLowerCase();
    const normalizedAudience = ['chat', 'worker', 'all', 'both'].includes(aud) ? aud : 'all';
    const kindList = Array.isArray(kinds) ? kinds.map(String).filter(Boolean) : (typeof kinds === 'string' && kinds.trim() ? kinds.split(',').map((s) => s.trim()).filter(Boolean) : null);
    const record = {
      id: wid,
      url: String(url),
      minPriority: normalizePriority(minPriority, 'normal'),
      audience: normalizedAudience,
      kinds: kindList?.length ? new Set(kindList) : null,
      format: format === 'prompt' ? 'prompt' : 'envelope',
      secret: secret ? String(secret) : null,
      createdAt: nowIso(),
    };
    this._webhooks.set(wid, record);
    this._persist();
    return {
      ok: true,
      action: 'subscribe',
      webhook: this._publicWebhook(record),
    };
  }

  unsubscribeWebhook({ id } = {}) {
    const wid = String(id || '').trim();
    const removed = this._webhooks.delete(wid);
    if (removed) this._persist();
    return { ok: removed, action: 'unsubscribe', id: wid, removed };
  }

  listWebhooks() {
    return {
      ok: true,
      action: 'subscriptions',
      webhooks: [...this._webhooks.values()].map((w) => this._publicWebhook(w)),
    };
  }

  _publicWebhook(w) {
    return {
      id: w.id,
      url: w.url,
      minPriority: w.minPriority,
      audience: w.audience || 'all',
      kinds: w.kinds ? [...w.kinds] : null,
      format: w.format,
      hasSecret: Boolean(w.secret),
      createdAt: w.createdAt,
    };
  }

  _orchestrationHint(hint, extra = {}) {
    return {
      mode: 'async_companion',
      nonBlocking: true,
      yieldTurn: true,
      doNotPoll: true,
      wakeupChannels: {
        sseChat: '/api/companion/stream?audience=chat',
        sseWorker: '/api/companion/stream?audience=worker',
        directives: '/api/companion/directives',
        reports: '/api/companion/reports',
        inbox: '/api/companion/wakeups',
        brief: '/api/companion/brief',
        webhooks: '/api/companion/webhooks',
      },
      hint,
      ...extra,
    };
  }

  _inferDirectiveKind(args = {}) {
    const explicit = String(args.directive || args.kind || '').trim().toLowerCase();
    if (explicit) return explicit;
    if (Array.isArray(args.steps) || args.step) return 'queue';
    if (args.preset && !args.blueprint && !args.blocks && Object.hasOwn(IDLE_PRESETS, String(args.preset).toLowerCase())) return 'posture';
    if (args.posture) return 'posture';
    if (args.blueprint || args.blocks || (args.preset && !Object.hasOwn(IDLE_PRESETS, String(args.preset).toLowerCase()))) return 'build';
    if (args.goal || args.objective) return 'goal';
    if (args.item && args.strategy) return 'craft';
    if (args.item) return 'obtain';
    if (args.block || args.blocks) return 'mine';
    if (args.x !== undefined || args.waypoint) return 'goto';
    if (args.target) return 'follow';
    if (args.message || args.messageBase64) return 'chat';
    return null;
  }

  async _sendAnnounce(announce) {
    const text = String(announce || '').trim();
    if (!text) return null;
    try {
      return await this.agent.dispatch('chat', { message: text });
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  /**
   * Dispatch any companion directive asynchronously (`waitMs: 0`) so the main
   * agent never blocks waiting for physical in-world execution.
   */
  async dispatch(args = {}) {
    const directive = this._inferDirectiveKind(args);
    if (!directive) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        'companion dispatch requires directive/kind (goal, queue, obtain, mine, craft, build, goto, follow, posture, chat) or corresponding parameters (goal, steps, item, block, x/y/z, waypoint, target, posture, message)',
      );
    }

    const params = {
      ...(args.params && typeof args.params === 'object' ? args.params : {}),
      ...args,
    };
    delete params.action;
    delete params.directive;
    delete params.kind;
    delete params.announce;
    delete params.params;

    const announceResult = args.announce ? await this._sendAnnounce(args.announce) : null;

    let delegatedTool = directive;
    let result;
    if (directive === 'goal') {
      delegatedTool = 'goals';
      result = await this.agent.goals.handle({ ...params, action: 'start', waitMs: 0 });
    } else if (directive === 'queue') {
      delegatedTool = 'queue';
      const steps = Array.isArray(params.steps) ? params.steps : (params.step ? [params.step] : null);
      if (!steps?.length) throw new AgentError(CODES.INVALID_ARGS, 'queue directive requires steps[] or step');
      result = await this.agent.dispatch('queue', { ...params, action: 'enqueue', steps, waitMs: 0 });
    } else if (directive === 'obtain') {
      delegatedTool = 'obtain';
      result = await this.agent.dispatch('obtain', { ...params, mode: 'execute', waitMs: 0 });
    } else if (directive === 'mine') {
      delegatedTool = 'mine';
      result = await this.agent.dispatch('mine', { ...params, waitMs: 0 });
    } else if (directive === 'goto') {
      delegatedTool = 'goto';
      result = await this.agent.dispatch('goto', { ...params, waitMs: 0 });
    } else if (directive === 'follow') {
      delegatedTool = 'follow';
      result = await this.agent.dispatch('follow', { ...params, waitMs: 0 });
    } else if (directive === 'craft') {
      delegatedTool = 'queue';
      const stepArgs = { ...params, mode: 'execute' };
      result = await this.agent.dispatch('queue', {
        action: 'enqueue',
        waitMs: 0,
        steps: [{ id: `craft_${params.item || 'item'}`, label: `Craft ${params.item || 'item'}`, tool: 'craft', args: stepArgs }],
      });
    } else if (directive === 'build') {
      delegatedTool = 'queue';
      const stepArgs = { ...params, action: params.buildAction || 'execute' };
      delete stepArgs.buildAction;
      result = await this.agent.dispatch('queue', {
        action: 'enqueue',
        waitMs: 0,
        steps: [{ id: `build_${params.preset || params.name || 'structure'}`, label: `Build ${params.preset || params.name || 'structure'}`, tool: 'build', args: stepArgs }],
      });
    } else if (directive === 'posture') {
      delegatedTool = 'idle';
      const posture = String(params.posture || params.preset || this.config.posture || 'companion').trim().toLowerCase();
      if (posture !== 'off' && !Object.hasOwn(IDLE_PRESETS, posture)) {
        throw new AgentError(CODES.INVALID_ARGS, `Unknown posture "${posture}". Supported: ${Object.keys(IDLE_PRESETS).join(', ')}, off`);
      }
      this.config.posture = posture;
      this.config.enabled = true;
      if (params.owner) this.config.owner = String(params.owner).trim() || null;
      this._persist();
      result = posture === 'off'
        ? await this.agent.dispatch('idle', { enabled: false })
        : await this.agent.dispatch('idle', {
            action: 'enable',
            preset: posture,
            ...(params.target || this.config.owner ? { target: params.target || this.config.owner } : {}),
            ...(params.homeWaypoint ? { homeWaypoint: params.homeWaypoint } : {}),
            ...(params.radius !== undefined ? { radius: params.radius } : {}),
          });
    } else if (directive === 'chat') {
      delegatedTool = 'chat';
      result = await this.agent.dispatch('chat', { message: params.message, messageBase64: params.messageBase64, force: params.force });
    } else {
      throw new AgentError(CODES.INVALID_ARGS, `Unsupported companion directive "${directive}". Supported: goal, queue, obtain, mine, craft, build, goto, follow, posture, chat`);
    }

    const handle = result?.jobId || result?.taskId || result?.id || null;
    return {
      ok: result?.ok !== false,
      action: 'dispatch',
      accepted: result?.ok !== false,
      execution: 'async',
      directive,
      delegatedTool,
      handle,
      ...(announceResult ? { announce: announceResult } : {}),
      result,
      orchestration: this._orchestrationHint(
        'Directive dispatched asynchronously. End your turn now and stay free to receive new instructions or pushed wakeup events — do NOT poll or wait for completion.',
        { handle, directive },
      ),
    };
  }

  /**
   * Hot-update an active asynchronous directive or posture without blocking.
   */
  async update(args = {}) {
    const operation = String(args.operation || args.op || '').trim().toLowerCase();
    if (!operation) {
      throw new AgentError(CODES.INVALID_ARGS, 'companion update requires operation (append, prepend, replace_pending, pause, resume, cancel, switch_posture, stop_all)');
    }
    const announceResult = args.announce ? await this._sendAnnounce(args.announce) : null;
    let result;

    if (['append', 'prepend', 'replace_pending'].includes(operation)) {
      const steps = Array.isArray(args.steps) ? args.steps : (args.step ? [args.step] : null);
      if (!steps?.length) throw new AgentError(CODES.INVALID_ARGS, `update operation "${operation}" requires steps[] or step`);
      result = await this.agent.dispatch('queue', { action: operation, steps, waitMs: 0 });
    } else if (operation === 'pause') {
      const activeGoal = this.agent.goals?.summary?.()?.active;
      const goalRes = activeGoal ? await this.agent.goals.handle({ action: 'pause', id: activeGoal.id }) : null;
      const queueRes = await this.agent.dispatch('queue', { action: 'pause', reason: args.reason || 'Paused by companion orchestrator' });
      result = { ok: true, goal: goalRes, queue: queueRes };
    } else if (operation === 'resume') {
      const activeGoal = this.agent.goals?.summary?.()?.active;
      const goalRes = activeGoal && activeGoal.state === 'paused'
        ? await this.agent.goals.handle({ action: 'resume', id: activeGoal.id, waitMs: 0 })
        : null;
      const queueRes = await this.agent.dispatch('queue', { action: 'resume', waitMs: 0 });
      result = { ok: true, goal: goalRes, queue: queueRes };
    } else if (operation === 'cancel') {
      const activeGoal = this.agent.goals?.summary?.()?.active;
      const goalRes = activeGoal ? await this.agent.goals.handle({ action: 'cancel', id: activeGoal.id }) : null;
      const queueRes = await this.agent.dispatch('queue', { action: 'cancel', pendingOnly: args.pendingOnly === true, reason: args.reason || 'Cancelled by companion orchestrator' });
      result = { ok: true, goal: goalRes, queue: queueRes };
    } else if (operation === 'switch_posture') {
      result = await this.dispatch({ directive: 'posture', posture: args.posture || args.preset, target: args.target, owner: args.owner, homeWaypoint: args.homeWaypoint, radius: args.radius });
    } else if (operation === 'stop_all') {
      const activeGoal = this.agent.goals?.summary?.()?.active;
      const goalRes = activeGoal ? await this.agent.goals.handle({ action: 'cancel', id: activeGoal.id }) : null;
      const queueRes = await this.agent.dispatch('queue', { action: 'cancel', reason: args.reason || 'Stopped by companion orchestrator' }).catch(() => null);
      const stopRes = this.agent.backend?.connected ? await this.agent.dispatch('stop', { reason: args.reason || 'Stopped by companion orchestrator' }).catch(() => null) : null;
      result = { ok: true, goal: goalRes, queue: queueRes, stop: stopRes };
    } else {
      throw new AgentError(CODES.INVALID_ARGS, `Unknown update operation "${operation}". Supported: append, prepend, replace_pending, pause, resume, cancel, switch_posture, stop_all`);
    }

    return {
      ok: result?.ok !== false,
      action: 'update',
      operation,
      ...(announceResult ? { announce: announceResult } : {}),
      result,
      orchestration: this._orchestrationHint('Running plan updated asynchronously. Yield turn and await further instructions or wakeup events.'),
    };
  }

  /**
   * Compact, token-efficient briefing for the orchestrator (no heavy block dumps).
   */
  async brief({ wakeupLimit = 10, includeAcked = false, audience = null } = {}) {
    let liveState = null;
    if (this.agent?.backend?.connected && typeof this.agent.backend.state === 'function') {
      liveState = await Promise.resolve().then(() => this.agent.backend.state()).catch(() => null);
    }
    const idleSummary = this.agent?.idle?.summary?.() || null;
    const goalSummary = this.agent?.goals?.summary?.() || null;
    const queue = this.agent?.queue || null;
    const wakeupsRes = this.listWakeups({ sinceId: 0, unackedOnly: !includeAcked, audience, limit: wakeupLimit });
    const pendingDirectives = this.pendingDirectivesSummary(10);
    const recentReports = this.listReports({ limit: 5 }).reports;

    const bot = liveState
      ? {
          connected: true,
          inWorld: Boolean(liveState.inWorld ?? this.agent.backend?.inWorld),
          username: this.agent.session?.username || liveState.username || null,
          mode: this.agent.session?.mode || null,
          position: liveState.position ? { x: Math.round(liveState.position.x * 10) / 10, y: Math.round(liveState.position.y * 10) / 10, z: Math.round(liveState.position.z * 10) / 10 } : null,
          health: liveState.health ?? null,
          food: liveState.food ?? null,
          dead: Boolean(liveState.dead),
          dimension: liveState.game?.dimension || liveState.dimension || null,
          isDay: liveState.time?.isDay ?? null,
          players: Array.isArray(liveState.players)
            ? liveState.players
              .map((player) => (typeof player === 'string' ? player : player?.name))
              .filter(Boolean)
            : [],
        }
      : {
          connected: Boolean(this.agent?.backend?.connected && this.agent?.session),
          inWorld: Boolean(this.agent?.backend?.inWorld),
          username: this.agent?.session?.username || null,
          mode: this.agent?.session?.mode || null,
        };

    const hasPendingWakeups = wakeupsRes.unackedCount > 0;
    return {
      ok: true,
      action: 'brief',
      audience: audience || 'all',
      at: nowIso(),
      bot,
      companion: this.summary(),
      serverMods: this.agent.serverMods?.summary(),
      idle: idleSummary ? { enabled: !!idleSummary.enabled, active: !!idleSummary.active, preset: idleSummary.preset || null, mode: idleSummary.mode || 'off', lastAction: idleSummary.lastAction || null } : null,
      activeGoal: goalSummary?.active || null,
      queue: queue ? {
        state: typeof queue._state === 'function' ? queue._state() : (queue.running ? 'running' : 'idle'),
        running: !!queue.running,
        paused: !!queue.paused,
        activeStep: queue.activeStep ? { id: queue.activeStep.id, tool: queue.activeStep.tool || queue.activeStep.kind, label: queue.activeStep.label || null } : null,
        pendingCount: Array.isArray(queue.pending) ? queue.pending.length : 0,
      } : null,
      pendingDirectives: pendingDirectives ? pendingDirectives.items : [],
      recentReports,
      wakeups: {
        lastId: wakeupsRes.lastId,
        unackedCount: wakeupsRes.unackedCount,
        items: wakeupsRes.wakeups,
      },
      orchestration: this._orchestrationHint(
        hasPendingWakeups
          ? 'Handle the unacked wakeups (reply/send_directive/dispatch/update if needed), call mc_companion(action="ack", upToId=...) and then yield your turn.'
          : 'No urgent intervention needed. Yield your turn and stay free to receive new instructions.',
        { hasPendingWakeups, pendingDirectivesCount: this.pendingDirectivesCount() },
      ),
    };
  }

  summary() {
    return {
      enabled: this.config.enabled,
      owner: this.config.owner,
      companions: [...this.config.companions],
      posture: this.config.posture,
      autoResumePosture: this.config.autoResumePosture,
      chatPolicy: this.config.chatPolicy,
      minWakeupPriority: this.config.minWakeupPriority,
      dangerHealthThreshold: this.config.dangerHealthThreshold,
      coalesceWindowMs: this.config.coalesceWindowMs,
      inactivityWakeupMs: this.config.inactivityWakeupMs,
      notifyMcp: this.config.notifyMcp,
      unackedWakeups: this.inbox.filter((w) => this._inScope(w) && !w.acknowledged).length,
      unackedChatWakeups: this.inbox.filter((w) => this._inScope(w) && !w.acknowledged && matchesAudience(w.audience, 'chat')).length,
      unackedWorkerWakeups: this.inbox.filter((w) => this._inScope(w) && !w.acknowledged && matchesAudience(w.audience, 'worker')).length,
      pendingDirectives: this.pendingDirectivesCount(),
      directiveRevision: this.directiveRevision,
      lastWakeupId: this.inbox.length ? this.inbox[this.inbox.length - 1].id : 0,
      streamSubscribers: this._wakeupListeners.size,
      webhookCount: this._webhooks.size,
    };
  }

  async handle(args = {}, { guideText = null } = {}) {
    const action = String(args.action || 'brief').trim().toLowerCase();
    if (action === 'status') return { ok: true, action: 'status', companion: this.summary() };
    if (action === 'brief') return this.brief(args);
    if (action === 'enable' || action === 'start' || action === 'on') return this.enable(args);
    if (action === 'disable' || action === 'stop' || action === 'off') return this.disable(args);
    if (action === 'configure' || action === 'config') return this.configure(args);
    if (action === 'send_directive' || action === 'steer') return this.sendDirective(args);
    if (action === 'directives') return this.listDirectives(args);
    if (action === 'ack_directive') return this.ackDirective(args);
    if (action === 'report') return this.reportToChat(args);
    if (action === 'reports') return this.listReports(args);
    if (action === 'dispatch' || action === 'order' || action === 'directive') return this.dispatch(args);
    if (action === 'update' || action === 'replan') return this.update(args);
    if (action === 'wakeups' || action === 'inbox') return this.listWakeups(args);
    if (action === 'ack') return this.ackWakeups(args);
    if (action === 'subscribe' || action === 'subscribe_webhook') return this.subscribeWebhook(args);
    if (action === 'unsubscribe' || action === 'unsubscribe_webhook') return this.unsubscribeWebhook(args);
    if (action === 'subscriptions' || action === 'list_webhooks') return this.listWebhooks();
    if (action === 'guide') {
      return {
        ok: true,
        action: 'guide',
        guide: guideText || COMPANION_ORCHESTRATOR_GUIDE_MD,
      };
    }
    throw new AgentError(
      CODES.INVALID_ARGS,
      `Unknown companion action "${args.action}". Supported: status, brief, enable, disable, configure, send_directive, directives, ack_directive, report, reports, dispatch, update, wakeups, ack, subscribe, unsubscribe, subscriptions, guide`,
    );
  }
}
