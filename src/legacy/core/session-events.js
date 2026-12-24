import { DANGER_HEALTH } from './damage-assessment.js';
import { scopeFromAgent } from './memory/scope.js';
import { runtimeFor } from './task-runtime.js';
import { getBackendTraits } from './backend-registry.js';

export function bindBackendEvents(agent, backend) {
  agent._unbindBackendEvents();
  if (!backend) return;
  const currentScope = () => scopeFromAgent(agent);
  agent.incidents.resetEvidence();
  agent.idle?.resetSessionEvidence?.();
  agent.incidents.setActiveScope(currentScope());
  agent.serverMods.bind(backend, agent.lastProbe?.ping);
  backend.taskRuntime = runtimeFor(agent);
  backend.taskLearning = agent.memoryHub.learning;
  backend.hazardMemory = agent.incidents;
  backend.worldMemory = agent.memory;
  backend._worldMemoryScope = currentScope;
  if (backend.nav) {
    backend.nav.hazardMemory = agent.incidents;
    backend.nav.worldMemory = agent.memory;
    backend.nav.worldMemoryScope = currentScope;
  }
  agent._disconnectNotified = false;
  const onDisc = (info) => {
    if (agent.backend !== backend || agent._disconnectNotified) return;
    agent._disconnectNotified = true;
    agent.idle.stop();
    agent.runtime.stop('Connection lost');
    if (agent.queue.running || agent.queue.pending.length) agent.queue.handle({ action: 'cancel', reason: 'Connection lost' }).catch(() => {});
    agent.events.emitEvent('disconnected', info || {});
  };
  const onGameEvent = ({ type, data }) => {
    if (agent.backend !== backend) return;
    const scope = currentScope();
    agent.incidents.setActiveScope(scope);
    const botName = agent.session?.username || backend.username || agent.config?.defaults?.username || 'AgentBot';
    if (type === 'chat') agent.incidents.observeChat(data, {
      username: botName, scope, position: backend.bot?.entity?.position || backend.lastState?.position,
      players: [...Object.keys(backend.bot?.players || {}), agent.companion?.config?.owner].filter(Boolean),
    });
    if (type === 'death') agent.incidents.recordDeath(data, { scope });
    if (type === 'under_attack') {
      const playerName = data.attacker?.name;
      if (data.sourceKind === 'player' || (playerName && Object.hasOwn(backend.bot?.players || {}, playerName))) {
        data = { ...data, attacker: { ...data.attacker, type: 'player' } };
      }
      const incident = agent.incidents.recordDamage(data, { scope });
      const { danger, reason, heavy, repeated } = incident.details;
      data = { ...data, danger, reason, heavy, repeated };
      if (!danger) type = 'damage_taken';
    }
    agent.events.emitEvent(type, data);
    if (type === 'under_attack') agent.idle?.notifyUnderAttack?.(data);
    if (type === 'respawn') agent.idle?.notifyRespawn?.();
  };
  if (typeof backend.on === 'function') {
    backend.on('gameEvent', onGameEvent);
    backend.on('disconnected', onDisc);
    agent._boundBackendCleanup = () => {
      backend.off?.('gameEvent', onGameEvent);
      backend.off?.('disconnected', onDisc);
    };
  }
  if (getBackendTraits(backend).pollsBridgeEvents && backend.bridge) {
    let polling = false;
    let lastAt = null;
    let seenAtLastTime = 0;
    let dead = false;
    let lowHealth = false;
    let previousHealth = null;
    agent._hmcEventPoller = setInterval(async () => {
      if (polling || agent.backend !== backend || !backend.bridge?.available) return;
      polling = true;
      try {
        const [ch, st] = await Promise.all([
          backend.bridge.chat({ lines: 50 }).catch(() => null),
          backend.bridge.state().catch(() => null),
        ]);
        if (agent.backend !== backend || !agent._hmcEventPoller) return;
        if (st?.inWorld === false && !st.dead) {
          backend.connected = backend.inWorld = false;
          onDisc({ reason: 'HeadlessMC left the world' });
          agent._unbindBackendEvents();
          return;
        }
        if (st?.inWorld) {
          backend.lastState = st;
          agent.incidents.setActiveScope(currentScope());
          if (!dead && !st.dead && Number.isFinite(previousHealth) && st.health > 0 && st.health < previousHealth) {
            onGameEvent({ type: 'under_attack', data: {
              damage: previousHealth - st.health, health: st.health, food: st.food, position: st.position,
              attacker: st.lastDamageSource || null,
            } });
          }
          previousHealth = st.dead ? null : st.health;
          if (st.dead && !dead) onGameEvent({ type: 'death', data: { position: st.position } });
          if (!st.dead && dead) onGameEvent({ type: 'respawn', data: { position: st.position } });
          dead = !!st.dead;
          const low = st.health > 0 && st.health <= DANGER_HEALTH;
          if (low && !lowHealth) agent.events.emitEvent('health_low', { health: st.health, food: st.food });
          lowHealth = low;
        }
        let skip = seenAtLastTime;
        for (const entry of ch?.chatLog || []) {
          if (!entry?.at || entry.at < lastAt) continue;
          if (entry.at === lastAt && skip > 0) { skip--; continue; }
          if (entry.at !== lastAt) {
            lastAt = entry.at;
            seenAtLastTime = skip = 0;
          }
          seenAtLastTime++;
          onGameEvent({ type: 'chat', data: entry });
        }
      } catch {
        /* a transient bridge error should not stop polling */
      } finally {
        polling = false;
      }
    }, 1500);
    agent._hmcEventPoller.unref?.();
  }

  agent.idle?.startReflexWatcher?.();

  // Local shared-play servers can opt into a persistent survival reflex. The
  // preset is applied after the world is ready, so it resumes after an MCP
  // restart without making public or explicitly configured servers wander.
  const idleDefaults = agent._serverCfg(agent.session?.host, agent.session?.port)?.idle || agent.config.idle;
  if (agent.companion?.config?.enabled && agent.companion?.config?.autoResumePosture) {
    const timer = setTimeout(() => {
      if (agent.backend !== backend || !backend.connected || !backend.inWorld) return;
      agent.companion._syncIdlePosture({ force: true }).catch((error) => agent.logger.debug?.(`companion posture sync failed: ${error.message}`));
    }, 700);
    timer.unref?.();
  } else if (idleDefaults?.enabled) {
    const timer = setTimeout(() => {
      if (agent.backend !== backend || !backend.connected || !backend.inWorld) return;
      agent.idle.handle({ ...idleDefaults, action: 'enable' }).catch((error) => agent.logger.debug?.(`default idle enable failed: ${error.message}`));
    }, 700);
    timer.unref?.();
  }
}

export function unbindBackendEvents(agent) {
  if (agent._boundBackendCleanup) {
    try {
      agent._boundBackendCleanup();
    } catch {}
    agent._boundBackendCleanup = null;
  }
  if (agent._hmcEventPoller) {
    clearInterval(agent._hmcEventPoller);
    agent._hmcEventPoller = null;
  }
  agent.idle?.stopReflexWatcher?.();
}
