/**
 * Transitional backend seam for the low-level protocol implementations.
 *
 * The new runtime/session stack is fully migrated, but the concrete
 * Mineflayer/HeadlessMC classes still live under `src/legacy/backends/**`
 * (their navigation/block/tool helper closure is large). This module is the
 * ONLY non-legacy file allowed to import those classes, so the eventual
 * migration can replace this seam with strict-TS implementations without
 * touching the session manager or composition roots.
 */
import { MineflayerBackend } from '../legacy/backends/mineflayer.js';
import { HeadlessMcBackend } from '../legacy/backends/headlessmc.js';
import type {
  LegacyHeadlessMcBackendOptions,
  LegacyMineflayerBackendOptions,
} from '../runtime/session/connector.ts';

export type DefaultMineflayerBackendOptions = LegacyMineflayerBackendOptions;
export type DefaultHeadlessMcBackendOptions = LegacyHeadlessMcBackendOptions;

export const DefaultMineflayerBackend = MineflayerBackend as unknown as new (
  options: DefaultMineflayerBackendOptions,
) => unknown;

export const DefaultHeadlessMcBackend = HeadlessMcBackend as unknown as new (
  options: DefaultHeadlessMcBackendOptions,
) => unknown;
