import type { ClockPort } from '../../ports/platform.ts';

export type CompanionAffectEvent =
  | 'owner_message' | 'owner_feed' | 'owner_praise' | 'owner_apology' | 'owner_question'
  | 'hurt_by_owner' | 'hurt_by_stranger' | 'hurt_by_world';

export interface CompanionAffectState {
  readonly valence: number;
  readonly arousal: number;
  readonly dominance: number;
  readonly intimacy: number;
  readonly conflict: number;
  readonly longing: number;
  readonly hurtDebt: number;
  readonly repairDebt: number;
  readonly lastHurtAt: number;
  readonly lastUpdatedAt: number;
  readonly lastEvents?: Readonly<Record<string, number>>;
}

export const DEFAULT_COMPANION_AFFECT: CompanionAffectState = Object.freeze({
  valence: 0.3, arousal: 0.4, dominance: 0.5, intimacy: 0.35,
  conflict: 0.05, longing: 0.35, hurtDebt: 0, repairDebt: 0,
  lastHurtAt: 0, lastUpdatedAt: 0,
});

const QUIET_RECOVERY_MS = 10 * 60 * 1000;
const EVENT_INTERVAL_MS = 30 * 1000;

function clamp(value: number, min: number, max: number): number { return Math.max(min, Math.min(max, value)); }
function clamp01(value: number): number { return clamp(value, 0, 1); }
function clampSigned(value: number): number { return clamp(value, -1, 1); }
function approach(value: number, target: number, step: number): number {
  if (value < target) return Math.min(target, value + step);
  if (value > target) return Math.max(target, value - step);
  return value;
}
function validNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function normalizeCompanionAffect(raw: unknown): CompanionAffectState {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return DEFAULT_COMPANION_AFFECT;
  const record = raw as Record<string, unknown>;
  const events = record['lastEvents'];
  const lastEvents: Record<string, number> = {};
  if (typeof events === 'object' && events !== null && !Array.isArray(events)) {
    for (const [key, value] of Object.entries(events)) {
      if (typeof value === 'number' && Number.isFinite(value)) lastEvents[key] = value;
    }
  }
  return {
    valence: clampSigned(validNumber(record['valence'], 0.3)),
    arousal: clamp01(validNumber(record['arousal'], 0.4)),
    dominance: clamp01(validNumber(record['dominance'], 0.5)),
    intimacy: clamp01(validNumber(record['intimacy'], 0.35)),
    conflict: clamp01(validNumber(record['conflict'], 0.05)),
    longing: clamp01(validNumber(record['longing'], 0.35)),
    hurtDebt: clamp01(validNumber(record['hurtDebt'], 0)),
    repairDebt: clamp01(validNumber(record['repairDebt'], 0)),
    lastHurtAt: Math.max(0, validNumber(record['lastHurtAt'], 0)),
    lastUpdatedAt: Math.max(0, validNumber(record['lastUpdatedAt'], 0)),
    ...(Object.keys(lastEvents).length === 0 ? {} : { lastEvents }),
  };
}

function eventDelta(event: CompanionAffectEvent): Partial<CompanionAffectState> {
  switch (event) {
    case 'owner_message': return { valence: 0.01, intimacy: 0.012, conflict: -0.008, arousal: 0.015, repairDebt: -0.02 };
    case 'owner_feed': return { valence: 0.06, intimacy: 0.02, arousal: 0.01, dominance: 0.01, conflict: -0.01, repairDebt: -0.03 };
    case 'owner_praise': return { valence: 0.08, intimacy: 0.03, dominance: 0.02, conflict: -0.01, hurtDebt: -0.02, repairDebt: -0.04 };
    case 'owner_apology': return { valence: 0.08, dominance: 0.01, conflict: -0.15, hurtDebt: -0.12, repairDebt: -0.25, intimacy: 0.04 };
    case 'owner_question': return { arousal: 0.03, longing: 0.03 };
    case 'hurt_by_owner': return { valence: -0.25, dominance: -0.15, conflict: 0.25, hurtDebt: 0.25, repairDebt: 0.2, intimacy: -0.12, arousal: 0.2 };
    case 'hurt_by_stranger': return { valence: -0.1, dominance: -0.05, conflict: 0.12, hurtDebt: 0.12, arousal: 0.1 };
    case 'hurt_by_world': return { valence: -0.06, dominance: -0.03, conflict: 0.08, hurtDebt: 0.1 };
  }
}

export class CompanionAffectEngine {
  #state: CompanionAffectState;
  readonly #clock: ClockPort;
  constructor(clock: ClockPort, initial?: unknown) { this.#clock = clock; this.#state = normalizeCompanionAffect(initial); }
  restore(initial: unknown): void { this.#state = normalizeCompanionAffect(initial); }
  snapshot(): CompanionAffectState {
    return { ...this.#state, ...(this.#state.lastEvents === undefined ? {} : { lastEvents: { ...this.#state.lastEvents } }) };
  }
  apply(event: CompanionAffectEvent): boolean {
    const now = this.#clock.nowMs();
    const last = this.#state.lastEvents?.[event] ?? 0;
    if (last > 0 && now - last < EVENT_INTERVAL_MS) return false;
    const delta = eventDelta(event);
    const next = { ...this.#state } as Record<string, unknown>;
    for (const key of ['valence', 'arousal', 'dominance', 'intimacy', 'conflict', 'longing', 'hurtDebt', 'repairDebt'] as const) {
      const change = delta[key];
      if (change === undefined) continue;
      const value = this.#state[key] + change;
      next[key] = key === 'valence' ? clampSigned(value) : clamp01(value);
    }
    this.#state = {
      ...(next as unknown as CompanionAffectState),
      lastEvents: { ...(this.#state.lastEvents ?? {}), [event]: now },
      lastHurtAt: event.startsWith('hurt_') ? now : this.#state.lastHurtAt,
      lastUpdatedAt: now,
    };
    return true;
  }
  recover(): boolean {
    const now = this.#clock.nowMs();
    if (this.#state.lastHurtAt > 0 && now - this.#state.lastHurtAt < QUIET_RECOVERY_MS) return false;
    const before = this.#state;
    this.#state = {
      ...before,
      valence: approach(before.valence, 0.3, 0.05),
      arousal: approach(before.arousal, 0.35, 0.03),
      dominance: approach(before.dominance, 0.5, 0.03),
      conflict: approach(before.conflict, 0.05, 0.03),
      hurtDebt: approach(before.hurtDebt, 0, 0.03),
      repairDebt: approach(before.repairDebt, 0, 0.03),
      longing: clamp01(before.longing + 0.02),
      lastUpdatedAt: now,
    };
    return JSON.stringify(before) !== JSON.stringify(this.#state);
  }
  render(): string {
    const p = this.#state;
    const percent = (value: number): string => String(Math.round(clamp01(value) * 100)) + '%';
    const signed = String(Math.round(clampSigned(p.valence) * 100)) + '%';
    let text = 'mood valence ' + signed + ', arousal ' + percent(p.arousal) + ', dominance ' + percent(p.dominance)
      + '; relationship intimacy ' + percent(p.intimacy) + ', conflict ' + percent(p.conflict) + ', longing ' + percent(p.longing);
    if (p.repairDebt > 0.2) text += '; owner repair debt ' + percent(p.repairDebt) + ', an apology would help';
    else if (p.hurtDebt > 0.3) text += '; recent hurt ' + percent(p.hurtDebt) + ', use a protective tone';
    const advice = this.styleAdvice();
    return advice === '' ? text : text + '; style ' + advice;
  }
  styleAdvice(): string {
    const p = this.#state;
    if (p.repairDebt > 0.2) return 'allow a little vulnerability and acknowledge the owner mistake';
    if (p.hurtDebt > 0.3) return 'be gentle and brief about the recent hardship';
    if (p.intimacy > 0.6 && p.longing > 0.5 && p.conflict < 0.1) return 'be warmer and more attached while staying factual';
    if (p.valence < 0.25) return 'keep the reply short and soft';
    if (p.conflict < 0.1 && p.intimacy < 0.4) return 'stay polite and build familiarity gradually';
    return '';
  }
}
