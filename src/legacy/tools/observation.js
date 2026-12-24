import { z } from 'zod';
import { READ_ONLY } from './annotations.js';

export const observationTools = [
  {
    name: 'state', category: 'observation', label: '玩家与世界状态',
    aliases: ['get_state'],
    backendMethod: 'state',
    title: 'Player and world state (unified)',
    description: 'Unified player & world state across protocol and real-client modes: position, blockPosition, yawDeg/pitchDeg, health/food/oxygen/XP, game (gameMode/dimension/difficulty), time, weather, heldItem, quickBarSlot, players.',
    inputSchema: {},
    annotations: READ_ONLY,
  },
  {
    name: 'observe', category: 'observation', label: '综合环境观测',
    backendMethod: 'observe',
    title: 'Composite observation snapshot (unified)',
    description:
      'Unified one-call world observation across all modes: state + nearbyBlocks (counts & nearest coordinates) + nearbyEntities + inventory + recent chat. In headlessmc mode, optionally pass includeRender=true to also capture HUD/GUI renderedText.',
    inputSchema: {
      radius: z.number().int().min(2).max(16).optional().describe('Block scan radius (default 8)'),
      blockRadius: z.number().int().min(2).max(16).optional().describe('Alias of radius'),
      entityRadius: z.number().int().min(1).max(64).optional().describe('Entity scan radius (default 16)'),
      includeBlocks: z.boolean().optional(),
      includeEntities: z.boolean().optional(),
      includeInventory: z.boolean().optional(),
      chatLimit: z.number().int().min(0).max(50).optional(),
      includeRender: z.boolean().optional().describe('headlessmc optional: capture rendered on-screen text (default false when client bridge is active)'),
      renderMs: z.number().int().min(50).max(2000).optional().describe('headlessmc: render capture window in ms (default 250)'),
    },
    annotations: READ_ONLY,
  },
  {
    name: 'screen', category: 'observation', label: '容器与界面槽位',
    backendMethod: 'screen',
    title: 'Current screen / open container (unified)',
    description:
      'Unified open container & GUI view across all modes: returns open, screen/menuType, title, containerSlotCount, slots (with isPlayerSlot & item), carried item, plus GUI elements[] when in headlessmc mode.',
    inputSchema: {},
    annotations: READ_ONLY,
  },
  {
    name: 'screenshot', category: 'observation', label: '客户端截图',
    backendMethod: 'screenshot',
    response: 'screenshot',
    title: 'Capture a screenshot (backend-dependent)',
    description:
      'Attempts a PNG screenshot. headlessmc: tries HMC-Specifics `screenshot`; HeadlessMC runs with LWJGL rendering patched out, so this normally returns a structured UNSUPPORTED_BY_MODE error with guidance (use mc_screen + mc_observe renderedText). mineflayer/adapted: always returns UNSUPPORTED_BY_MODE because protocol bots have no renderer. Never crashes; returns { isError:true, error:{ code:"UNSUPPORTED_BY_MODE", ... } }.',
    inputSchema: {
      save: z.boolean().optional().describe('Save under run/screenshots (default true when available)'),
      name: z.string().optional().describe('File name (e.g. shot.png)'),
    },
    annotations: READ_ONLY,
  },
];
