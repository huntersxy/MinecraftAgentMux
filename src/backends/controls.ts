/**
 * Movement, angle, wait and slot-click argument normalization shared by
 * protocol and real-client backends.
 */
import { AgentError, CODES } from '../shared/errors.ts';
import { clampInt } from './util.ts';

export interface MinecraftAngles {
  readonly yawDeg: number | null;
  readonly pitchDeg: number | null;
}

export interface MovementControls {
  readonly forward: number;
  readonly strafe: number;
  readonly jump: boolean;
  readonly sprint: boolean;
  readonly sneak: boolean;
}

export interface MovementPlan {
  readonly controls: MovementControls;
  readonly ticks: number;
  readonly durationMs: number;
}

export interface WaitDuration {
  readonly waitedTicks: number;
  readonly waitedMs: number;
}

export interface SlotClickPlan {
  readonly type: number;
  readonly mode: string;
  readonly button: number;
}

// The public interface uses Minecraft's native angles (south = 0, down = +90).
// Mineflayer stores radians, with north = 0 and up = +pi/2.
export function minecraftAngles(yaw: unknown, pitch: unknown): MinecraftAngles {
  const degrees = (r: number): number => Math.round((r * 18000) / Math.PI) / 100;
  return {
    yawDeg: typeof yaw === 'number' && Number.isFinite(yaw) ? degrees(Math.PI - yaw) : null,
    pitchDeg: typeof pitch === 'number' && Number.isFinite(pitch) ? degrees(-pitch) || 0 : null,
  };
}

export function movement(args: Readonly<Record<string, unknown>>): MovementPlan {
  const axis = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
  const controls: MovementControls = {
    forward: axis(args['forward']),
    strafe: axis(args['strafe']),
    jump: Boolean(args['jump']),
    sprint: Boolean(args['sprint']),
    sneak: Boolean(args['sneak']),
  };
  if (!Object.values(controls).some(Boolean)) {
    throw new AgentError(CODES.INVALID_ARGS, 'Provide forward, strafe, jump, sprint or sneak');
  }
  const durationMsArg = args['durationMs'];
  const rawTicks = durationMsArg !== undefined ? Number(durationMsArg) / 50 : args['ticks'];
  const ticks = clampInt(rawTicks, 1, 1200, 20);
  return { controls, ticks, durationMs: ticks * 50 };
}

export function waitDuration(args: { readonly ms?: unknown; readonly ticks?: unknown }): WaitDuration {
  const ms = args.ms;
  const ticks = args.ticks;
  const hasMs = typeof ms === 'number' && Number.isFinite(ms);
  const hasTicks = typeof ticks === 'number' && Number.isFinite(ticks);
  if (!hasMs && !hasTicks) {
    throw new AgentError(CODES.INVALID_ARGS, 'Provide ms or ticks');
  }
  const waitedTicks = hasMs ? clampInt(ms / 50, 1, 2400, 1) : clampInt(ticks, 1, 1200, 1);
  return { waitedTicks, waitedMs: waitedTicks * 50 };
}

const CLICK_TYPES: Readonly<Record<string, number>> = {
  left: 0,
  right: 0,
  shift: 1,
  quick_move: 1,
  number_key: 2,
  swap: 2,
  throw: 4,
};

export function slotClick(args: { readonly mode?: unknown; readonly button?: unknown }): SlotClickPlan {
  const button = args.button === undefined ? 0 : Number(args.button);
  const mode = typeof args.mode === 'string' && args.mode !== ''
    ? args.mode
    : button === 1
      ? 'right'
      : 'left';
  if (!Object.hasOwn(CLICK_TYPES, mode)) {
    throw new AgentError(CODES.INVALID_ARGS, `Unknown slot click mode "${mode}"`);
  }
  const type = CLICK_TYPES[mode] ?? 0;
  const max = type === 2 ? 8 : 1;
  if (!Number.isInteger(button) || button < 0 || button > max) {
    throw new AgentError(CODES.INVALID_ARGS, `Expected button 0..${max} for ${mode}`);
  }
  return { type, mode, button: mode === 'right' ? 1 : button };
}
