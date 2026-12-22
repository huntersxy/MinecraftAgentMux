/**
 * Small high-level facade for MCP clients and small models.
 *
 * The legacy mc_* names remain available in the full catalogue. This facade
 * groups them by intent so a model can work with a handful of stable commands.
 */
import { AgentError, CODES } from './errors.js';

const COMMANDS = new Set([
  'system', 'observe', 'navigate', 'collect', 'craft', 'storage', 'inventory',
  'build', 'interact', 'survive', 'task', 'memory', 'chat', 'screen', 'companion', 'stop',
]);

function nestedArgs(args = {}) {
  const out = args.args && typeof args.args === 'object' && !Array.isArray(args.args)
    ? { ...args.args }
    : { ...args };
  delete out.command;
  delete out.args;
  return out;
}

function actionOf(args, fallback) {
  return String(args.action || fallback || '').trim().toLowerCase();
}

function unwrapDelegatedArgs(args, keepSubAction = false) {
  const out = { ...args };
  if (keepSubAction && out.subAction !== undefined) {
    out.action = out.subAction;
    delete out.subAction;
  } else {
    delete out.action;
    delete out.subAction;
  }
  return out;
}

export const ASSIST_COMMANDS = Object.freeze([...COMMANDS]);

export async function dispatchAssistant(agent, raw = {}) {
  const command = String(raw.command || raw.domain || '').trim().toLowerCase();
  if (!COMMANDS.has(command)) {
    throw new AgentError(CODES.INVALID_ARGS, `Unknown assistant command "${raw.command}". Supported: ${[...COMMANDS].join(', ')}`);
  }
  const args = nestedArgs(raw);
  let delegatedTool = command;
  let delegatedArgs = args;

  if (command === 'system') {
    const action = actionOf(args, 'status');
    if (!['status', 'probe', 'connect', 'disconnect', 'adapters', 'cache'].includes(action)) {
      throw new AgentError(CODES.INVALID_ARGS, `system action "${action}" is not supported (supported: status, probe, connect, disconnect, adapters, cache)`);
    }
    delegatedTool = action;
    delegatedArgs = unwrapDelegatedArgs(args, action === 'cache');
  } else if (command === 'observe') {
    const action = actionOf(args, 'describe_scene');
    if (['state', 'observe', 'screen', 'screenshot', 'logs', 'events'].includes(action)) {
      delegatedTool = action;
      delegatedArgs = unwrapDelegatedArgs(args, action === 'events');
    } else {
      delegatedTool = 'world';
      delegatedArgs = { ...args, action: action === 'scene' ? 'describe_scene' : action };
    }
  } else if (command === 'navigate') {
    const action = actionOf(args, 'goto');
    if (!['goto', 'follow', 'move', 'look', 'stop', 'path', 'nav_config', 'nav_action', 'waypoint'].includes(action)) {
      throw new AgentError(CODES.INVALID_ARGS, `navigate action "${action}" is not supported (supported: goto, follow, move, look, stop, path, nav_config, nav_action, waypoint)`);
    }
    delegatedTool = action;
    delegatedArgs = unwrapDelegatedArgs(args, action === 'nav_action' || action === 'waypoint');
  } else if (command === 'collect') {
    const action = actionOf(args, args.block || args.blocks ? 'mine' : 'obtain');
    if (!['obtain', 'mine', 'container'].includes(action)) {
      throw new AgentError(CODES.INVALID_ARGS, `collect action "${action}" is not supported (supported: obtain, mine, container)`);
    }
    delegatedTool = action;
    delegatedArgs = unwrapDelegatedArgs(args, action === 'container');
    if (action === 'obtain' && !delegatedArgs.mode) delegatedArgs.mode = 'execute';
    if (action === 'obtain' && delegatedArgs.waitMs === undefined) delegatedArgs.waitMs = 0;
  } else if (command === 'craft') {
    const action = actionOf(args, 'craft');
    if (!['craft', 'plan', 'execute', 'smelt', 'obtain', 'inventory'].includes(action)) {
      throw new AgentError(CODES.INVALID_ARGS, `craft action "${action}" is not supported (supported: craft, plan, execute, smelt, obtain, inventory)`);
    }
    const isCraftAlias = action === 'craft' || action === 'plan' || action === 'execute';
    delegatedTool = isCraftAlias ? 'craft' : action;
    delegatedArgs = unwrapDelegatedArgs(args, action === 'smelt' || action === 'inventory');
    if (isCraftAlias && !delegatedArgs.mode) {
      delegatedArgs.mode = action === 'plan' ? 'plan' : 'execute';
    }
  } else if (command === 'storage') {
    delegatedTool = 'container';
  } else if (command === 'inventory') {
    delegatedTool = 'inventory';
  } else if (command === 'build') {
    delegatedTool = 'build';
    delegatedArgs = { ...args, action: args.action || 'execute' };
  } else if (command === 'interact') {
    const action = actionOf(args, 'use_block');
    if (['use_block', 'place_block', 'find_blocks', 'blocks_at', 'raycast', 'describe_scene', 'inspect_entrance', 'render_structure', 'enter_pen', 'find_entities', 'sleep', 'combat_engage'].includes(action)) {
      delegatedTool = 'world';
      delegatedArgs = { ...args, action };
    } else {
      delegatedTool = 'interact';
      delegatedArgs = { ...args, action };
    }
  } else if (command === 'survive') {
    const action = actionOf(args, 'summary');
    if (['eat', 'equip', 'collect', 'summary'].includes(action)) {
      delegatedTool = 'inventory';
      delegatedArgs = { ...args, action };
    } else if (['sleep', 'combat_engage', 'find_entities'].includes(action)) {
      delegatedTool = 'world';
      delegatedArgs = { ...args, action };
    } else {
      delegatedTool = 'idle';
      delegatedArgs = { ...args, action: args.action || action };
    }
  } else if (command === 'task') {
    const action = actionOf(args, args.goal || args.objective || args.item ? 'start' : 'status');
    if (['start', 'goal', 'run', 'status', 'get', 'list', 'pause', 'resume', 'cancel', 'clear'].includes(action)) {
      delegatedTool = 'goals';
      delegatedArgs = { ...args, action };
    } else if (['enqueue', 'append', 'prepend', 'insert', 'replace_pending', 'pause_queue', 'resume_queue', 'cancel_queue', 'clear_queue', 'wait'].includes(action)) {
      delegatedTool = 'queue';
      delegatedArgs = { ...args, action: action.replace('_queue', '') };
    } else if (action === 'sequence') {
      delegatedTool = 'sequence';
    } else if (action === 'custom_tool' || action === 'custom') {
      delegatedTool = 'custom_tool';
      delegatedArgs = unwrapDelegatedArgs(args, true);
      if (!delegatedArgs.action) delegatedArgs.action = delegatedArgs.name ? 'run' : 'list';
    } else if (action === 'script') {
      delegatedTool = 'script';
      delegatedArgs = unwrapDelegatedArgs(args, false);
    } else {
      throw new AgentError(CODES.INVALID_ARGS, `task action "${action}" is not supported (supported: start, goal, run, status, get, list, pause, resume, cancel, clear, enqueue, append, prepend, insert, replace_pending, pause_queue, resume_queue, cancel_queue, clear_queue, wait, sequence, custom_tool, script)`);
    }
  } else if (command === 'memory') {
    delegatedTool = 'memory';
  } else if (command === 'chat') {
    delegatedTool = 'chat';
    delegatedArgs = { ...args };
  } else if (command === 'screen') {
    delegatedTool = actionOf(args, 'screen') === 'screenshot' ? 'screenshot' : 'screen';
  } else if (command === 'companion') {
    delegatedTool = 'companion';
    delegatedArgs = { ...args };
  } else if (command === 'stop') {
    delegatedTool = 'stop';
    delegatedArgs = { ...args };
  }

  let result;
  if (delegatedTool === 'goals') result = await agent.goals.handle(delegatedArgs);
  else if (delegatedTool === 'memory') {
    const scope = await agent._memoryScope();
    const action = String(delegatedArgs.action || '').toLowerCase();
    if ([
      'remember_experience', 'experience_remember', 'experience', 'record',
      'search_experiences', 'experience_search', 'search_experience', 'rag_search',
      'experiences', 'experience_list', 'list_experiences', 'recent_experiences',
      'forget_experience', 'experience_forget', 'delete_experience',
      'experience_stats', 'experience_summary', 'rag_status',
    ].includes(action) && agent.experienceMemory?.handle) {
      result = await agent.experienceMemory.handle(delegatedArgs, scope);
    } else {
      result = ['incidents', 'deaths', 'candidates', 'risks', 'risk_at'].includes(action)
        ? await agent.incidents.handle(delegatedArgs, scope)
        : await agent.memory.handle(delegatedArgs, scope);
    }
  }
  else result = await agent.dispatch(delegatedTool, delegatedArgs);
  return { ok: result?.ok !== false, command, delegatedTool, result };
}
