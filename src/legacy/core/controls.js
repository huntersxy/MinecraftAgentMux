import { AgentError, CODES } from './errors.js';
import { clampInt } from './util.js';

// The public interface uses Minecraft's native angles (south = 0, down = +90).
// Mineflayer stores radians, with north = 0 and up = +pi/2.
export function minecraftAngles(yaw, pitch) {
  const degrees = (r) => Math.round(r * 18000 / Math.PI) / 100;
  return {
    yawDeg: Number.isFinite(yaw) ? degrees(Math.PI - yaw) : null,
    pitchDeg: Number.isFinite(pitch) ? degrees(-pitch) || 0 : null,
  };
}

export function movement(args) {
  const axis = (v) => Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
  const controls = {
    forward: axis(args.forward), strafe: axis(args.strafe),
    jump: !!args.jump, sprint: !!args.sprint, sneak: !!args.sneak,
  };
  if (!Object.values(controls).some(Boolean)) {
    throw new AgentError(CODES.INVALID_ARGS, 'Provide forward, strafe, jump, sprint or sneak');
  }
  const ticks = clampInt(args.durationMs !== undefined ? args.durationMs / 50 : args.ticks, 1, 1200, 20);
  return { controls, ticks, durationMs: ticks * 50 };
}

export function waitDuration({ ms, ticks }) {
  if (!Number.isFinite(ms) && !Number.isFinite(ticks)) throw new AgentError(CODES.INVALID_ARGS, 'Provide ms or ticks');
  const waitedTicks = Number.isFinite(ms) ? clampInt(ms / 50, 1, 2400, 1) : clampInt(ticks, 1, 1200, 1);
  return { waitedTicks, waitedMs: waitedTicks * 50 };
}

export function slotClick({ mode, button = 0 }) {
  mode ??= button === 1 ? 'right' : 'left';
  const types = { left: 0, right: 0, shift: 1, quick_move: 1, number_key: 2, swap: 2, throw: 4 };
  if (!Object.hasOwn(types, mode)) throw new AgentError(CODES.INVALID_ARGS, `Unknown slot click mode "${mode}"`);
  const type = types[mode];
  const max = type === 2 ? 8 : 1;
  if (!Number.isInteger(button) || button < 0 || button > max) throw new AgentError(CODES.INVALID_ARGS, `Expected button 0..${max} for ${mode}`);
  return { type, mode, button: mode === 'right' ? 1 : button };
}
