// Pure wakeup rules shared by the Chat and Worker layers.
export const EVENT_CLASSIFIERS = Object.freeze({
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
    // A requested disconnect is already known to whoever asked for it.
    // Never turn it into a recovery wakeup: that can wake the Worker, which
    // reconnects and gets disconnected again in a loop.
    if (d.intentional === true) return null;
    return {
      kind: 'disconnected',
      // Unexpected network drops are for the owner-facing layer only. The
      // execution layer must not be woken to auto-reconnect; a fresh explicit
      // owner request is required to come back online.
      audience: 'chat',
      priority: 'urgent',
      dedupeKey: 'disconnected',
      summary: `Disconnected from Minecraft server${d.reason ? `: ${d.reason}` : ''}.`,
      data: { reason: d.reason || null, host: d.host || null, port: d.port || null },
      recommendedAction: 'Chat: briefly inform the owner. Do not send a reconnect directive or call mc_connect automatically; wait until the owner explicitly asks to come back.',
    };
  },
});
