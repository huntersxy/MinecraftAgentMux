/**
 * Strict TypeScript default protocol backend factories.
 *
 * Exposes the migrated `MineflayerBackend` and `HeadlessMcBackend` classes
 * with zero `src/legacy/**` imports.
 */
import { MineflayerBackend } from './mineflayer.ts';
import { HeadlessMcBackend } from './headlessmc.ts';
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
