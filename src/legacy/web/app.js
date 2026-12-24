import { VoxelViewer, buildOfflineDemoWorld } from '/ui/voxel-viewer.js';

const $ = (id) => document.getElementById(id);

const state = {
  dashboard: null,
  worldView: null,
  events: [],
  activeTab: 'builtin',
  builtinCat: 'all',
  builtinSearch: '',
  usedOnly: false,
  customFilter: 'all',
  customSearch: '',
  eventFilter: 'all',
  worldRadius: 9,
  worldRefreshMs: 1500,
  worldTimer: null,
  dashTimer: null,
  sse: null,
  editingCustomName: null,
  runningCustomName: null,
};

const DEFAULT_CT_CODE = `const st = await mc.state();
if (st.food < 16) await mc.inventory({ action: 'eat' });
return { ok: true, pos: st.blockPosition, food: st.food };`;

const DEFAULT_CT_STEPS = `[
  { "id": "st", "tool": "state" },
  { "id": "obs", "tool": "observe", "args": { "radius": 8 } }
]`;

const viewer = new VoxelViewer($('voxelCanvas'), $('hudCanvas'));

/* ------------------------------ Utilities --------------------------------- */

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toTimeString().slice(0, 8);
}

function fmtMs(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function toast(msg, kind = 'ok') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('toastStack').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function api(method, url, body = undefined) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({ ok: false, error: { message: `HTTP ${res.status}` } }));
  if (!res.ok || json.ok === false) {
    throw new Error(json?.error?.message || `Request failed (${res.status})`);
  }
  return json.result ?? json;
}

/* ------------------------------ Rendering --------------------------------- */

function renderHeader(dash) {
  const st = dash.status || {};
  const connected = !!st.connected;
  const inWorld = !!st.inWorld;
  const badge = $('connBadge');
  badge.className = `pill ${connected && inWorld ? 'pill-on' : connected ? 'pill-warn' : 'pill-off'}`;
  badge.textContent = connected && inWorld ? '在线 · 游戏中' : connected ? '已连接 · 加载中' : '离线';

  $('serverChip').textContent = st.session?.host ? `${st.session.host}:${st.session.port}` : '未连接服务器';
  $('modeChip').textContent = `mode: ${st.mode || '—'}${st.backend ? ` (${st.backend})` : ''}`;
  $('userChip').textContent = `player: ${st.username || st.session?.username || '—'}`;

  const idle = dash.idle || {};
  const btn = $('btnIdleSwitch');
  btn.classList.toggle('active', !!idle.active);
  $('btnIdleSwitchText').textContent = idle.active
    ? `闲置: 开启 (${idle.config?.preset || idle.config?.mode || 'on'})`
    : idle.enabled
      ? '闲置: 待命'
      : '闲置: 关闭';
}

function renderVitals(dash) {
  const st = dash.status || {};
  const hp = typeof st.health === 'number' ? st.health : null;
  const food = typeof st.food === 'number' ? st.food : null;
  const ox = typeof st.oxygen === 'number' ? st.oxygen : null;
  const xp = st.experience?.level ?? null;
  const xpProg = st.experience?.progress ?? 0;

  $('gameModeTag').textContent = `${st.game?.gameMode || st.gameMode || '—'} · ${st.game?.dimension || st.dimension || '—'}`;
  $('valHealth').textContent = hp !== null ? `${hp.toFixed(1)} / 20` : '—';
  $('barHealth').style.width = `${hp !== null ? Math.min(100, (hp / 20) * 100) : 0}%`;

  $('valFood').textContent = food !== null ? `${food} / 20` : '—';
  $('barFood').style.width = `${food !== null ? Math.min(100, (food / 20) * 100) : 0}%`;

  $('valOxygen').textContent = ox !== null ? `${ox} / 20` : '20 / 20';
  $('barOxygen').style.width = `${ox !== null ? Math.min(100, (ox / 20) * 100) : (st.inWorld ? 100 : 0)}%`;

  $('valXp').textContent = xp !== null ? `Lv.${xp}` : '—';
  $('barXp').style.width = `${xp !== null ? Math.min(100, Math.max(8, xpProg * 100)) : 0}%`;

  const warnEl = $('vitalsWarnings');
  if (warnEl) {
    const warnings = Array.isArray(st.warnings) ? st.warnings : [];
    if (warnings.length) {
      warnEl.classList.remove('hidden');
      warnEl.innerHTML = warnings
        .map((w) => `<span class="warn-pill ${w.level === 'critical' ? 'crit' : 'warn'}" title="${esc(w.code || '')}">${esc(w.message)}</span>`)
        .join('');
    } else {
      warnEl.classList.add('hidden');
      warnEl.innerHTML = '';
    }
  }

  const inv = dash.inventory;
  if (!inv) {
    $('invSlotsMeta').textContent = '空槽位: —';
    $('invChips').innerHTML = '<span class="muted">等待连接后加载背包数据…</span>';
    return;
  }
  $('invSlotsMeta').textContent = `空槽位: ${inv.emptySlots ?? '—'} · 总物品: ${inv.itemCount ?? 0}`;
  const metaMap = inv.itemMeta || {};
  const counts = Object.entries(inv.counts || {}).sort((a, b) => b[1] - a[1]);
  if (!counts.length && !(inv.armor || []).length) {
    $('invChips').innerHTML = '<span class="muted">背包为空</span>';
  } else {
    const fmtTip = (name, zh, desc, prefix = '') => {
      const head = `${prefix}${zh ? `${zh} (${name})` : name}`;
      return desc ? `${head}\n${desc}` : head;
    };
    const armorHtml = (inv.armor || []).map((a) => {
      const m = metaMap[a.name] || {};
      const zh = a.zhName || m.zhName || null;
      const desc = a.description || m.description || null;
      const label = zh || a.name;
      return `<span class="inv-chip" title="${esc(fmtTip(a.name, zh, desc, '护甲: '))}">[甲] ${esc(label)}</span>`;
    }).join('');
    const itemsHtml = counts.slice(0, 24).map(([name, c]) => {
      const m = metaMap[name] || {};
      const label = m.zhName || name;
      return `<span class="inv-chip" title="${esc(fmtTip(name, m.zhName, m.description))}">${esc(label)}<b>×${c}</b></span>`;
    }).join('');
    $('invChips').innerHTML = armorHtml + itemsHtml;
  }
}

function renderIdleCard(dash) {
  const idle = dash.idle || {};
  const cfg = idle.config || {};
  const pill = $('idleStatePill');
  const st = idle.state || 'off';
  pill.textContent = st;
  pill.className = `pill ${st === 'watching' || st === 'running_task' ? 'pill-on' : st === 'paused_busy' ? 'pill-warn' : 'pill-off'}`;

  const sel = $('selIdlePreset');
  const presets = idle.presets || [];
  if (presets.length && sel.options.length !== presets.length) {
    sel.innerHTML = presets.map((p) => `<option value="${esc(p.id)}">${esc(p.id)} — ${esc(p.title)}</option>`).join('');
  }
  if (cfg.preset && [...sel.options].some((o) => o.value === cfg.preset) && document.activeElement !== sel) {
    sel.value = cfg.preset;
  }

  $('idlePresetVal').textContent = cfg.preset || '自定义';
  $('idleModeVal').textContent = `${cfg.mode || 'off'} (r=${cfg.radius ?? 12})`;
  $('idleBusyVal').textContent = idle.busyReason || '空闲可行动';
  const safetyLock = idle.safetyLock || {};
  $('idleSafetyVal').textContent = safetyLock.active
    ? `锁定中 · ${Math.ceil((safetyLock.remainingMs || 0) / 1000)}s`
    : '未锁定';
  $('idleHomeVal').textContent = cfg.homeWaypoint || (cfg.anchorPos ? `${cfg.anchorPos.x},${cfg.anchorPos.y},${cfg.anchorPos.z}` : '未设置');
  $('btnIdleToggleCard').textContent = idle.active ? '关闭' : '开启';

  const last = idle.lastAction;
  $('idleLastAction').textContent = last
    ? `最近动作：${fmtTime(last.at)} · ${last.action}${last.target ? ` (${typeof last.target === 'object' ? `${last.target.x},${last.target.z}` : last.target})` : ''}`
    : '最近动作：暂无';
}

function renderNavAndQueue(dash) {
  const nav = dash.nav || {};
  const np = $('navStatePill');
  np.textContent = nav.active ? `Nav: ${nav.paused ? 'paused' : nav.task?.type || 'running'}` : 'Nav: idle';
  np.className = `pill ${nav.active ? (nav.paused ? 'pill-warn' : 'pill-run') : 'pill-muted'}`;

  if (nav.active && nav.task) {
    const t = nav.task;
    const dist = t.progress?.distanceToGoal != null ? ` · 距目标 ${t.progress.distanceToGoal}m` : '';
    const mined = t.progress?.mined != null ? ` · 已挖 ${t.progress.mined}/${t.progress.requested ?? '?'}` : '';
    $('navBox').textContent = `[${t.type}] ${t.taskId}${dist}${mined} · 耗时 ${fmtMs(t.elapsedMs)}`;
  } else {
    const last = nav.recent?.[0];
    $('navBox').textContent = last
      ? `空闲 · 上次任务: [${last.type}] ${last.state} (${fmtMs(last.elapsedMs)})`
      : '当前无活跃导航任务';
  }

  const q = dash.queue || {};
  const qp = $('queueStatePill');
  qp.textContent = `Queue: ${q.state || 'idle'}`;
  qp.className = `pill ${q.running ? (q.paused ? 'pill-warn' : 'pill-run') : 'pill-muted'}`;
  if (q.running || q.pendingCount > 0) {
    const cur = q.activeStep ? `${q.activeStep.label || q.activeStep.tool || q.activeStep.kind}` : '等待中';
    $('queueBox').textContent = `当前步: ${cur} · 待执行 ${q.pendingCount || 0} · 已完成 ${q.completedCount || 0}`;
  } else {
    $('queueBox').textContent = `后台队列空闲（累计完成 ${q.completedCount || 0} 步）`;
  }
}

function renderBuiltinTools(dash) {
  const tools = dash.tools || { summary: {}, builtin: [], active: [], recentCalls: [] };
  const s = tools.summary || {};
  $('badgeBuiltin').textContent = `${s.builtinActive || 0}/${s.builtinTotal || 0}`;

  const banner = $('activeCallsBanner');
  if (tools.active?.length) {
    banner.className = 'deck-summary busy';
    banner.textContent = `正在执行 (${tools.active.length}): ${tools.active.map((a) => `${a.mcpName} ${fmtMs(a.elapsedMs)}`).join(' · ')}`;
  } else {
    banner.className = 'deck-summary';
    banner.textContent = '当前无正在运行的工具';
  }

  $('builtinKpis').innerHTML = `
    <div class="kpi"><div class="k">内置工具总数</div><div class="v">${s.builtinTotal || 0}</div></div>
    <div class="kpi"><div class="k">正在运行</div><div class="v" style="color:${s.builtinActive ? '#38bdf8' : 'inherit'}">${s.builtinActive || 0}</div></div>
    <div class="kpi"><div class="k">累计调用次数</div><div class="v">${s.builtinCalls || 0}</div></div>
    <div class="kpi"><div class="k">异常次数</div><div class="v" style="color:${s.builtinErrors ? '#f43f5e' : 'inherit'}">${s.builtinErrors || 0}</div></div>
  `;

  const q = state.builtinSearch.trim().toLowerCase();
  const filtered = (tools.builtin || []).filter((t) => {
    if (state.builtinCat !== 'all' && t.category !== state.builtinCat) return false;
    if (state.usedOnly && t.calls === 0 && t.inFlight === 0) return false;
    if (q && !t.mcpName.toLowerCase().includes(q) && !t.title.toLowerCase().includes(q)) return false;
    return true;
  });

  if (!filtered.length) {
    $('builtinToolGrid').innerHTML = '<div class="muted">没有匹配的内置工具</div>';
  } else {
    $('builtinToolGrid').innerHTML = filtered.map((t) => {
      const stLabel = t.status === 'running' ? '运行中' : t.status === 'ok' ? '正常' : t.status === 'error' ? '异常' : '待命';
      const cls = `tool-card ${t.status === 'running' ? 'running' : t.status === 'error' ? 'error' : ''} ${t.supported ? '' : 'unsupported'}`;
      return `
        <div class="${cls}">
          <div class="tc-top">
            <span class="tc-name">${esc(t.mcpName)}</span>
            <span class="status-dot st-${esc(t.status)}">${stLabel}</span>
          </div>
          <div class="tc-title">${esc(t.title)}${t.supported ? '' : ' · (当前模式不支持)'}</div>
          <div class="tc-metrics">
            <span>调用 ${t.calls}</span>
            <span>失败 ${t.errorCount}</span>
            <span>最近 ${fmtMs(t.lastDurationMs)}</span>
            <span>均值 ${fmtMs(t.avgDurationMs)}</span>
          </div>
          ${t.lastError ? `<div class="tc-err" title="${esc(t.lastError)}">ERR: ${esc(t.lastError)}</div>` : ''}
        </div>
      `;
    }).join('');
  }

  const rows = (tools.recentCalls || []).slice(0, 30).map((c) => `
    <tr>
      <td>${fmtTime(c.finishedAt || c.startedAt)}</td>
      <td>${esc(c.mcpName)}</td>
      <td>${c.kind === 'custom' ? '<span class="pill pill-demo">custom</span>' : 'builtin'}</td>
      <td><span class="status-dot st-${c.status === 'ok' ? 'ok' : 'error'}">${c.status}</span></td>
      <td>${fmtMs(c.durationMs)}</td>
      <td class="wrap">${esc(c.error || (c.argsSummary ? JSON.stringify(c.argsSummary) : '—'))}</td>
    </tr>
  `).join('');
  $('recentCallsBody').innerHTML = rows || '<tr><td colspan="6" class="muted">暂无调用记录</td></tr>';
}

function renderCustomTools(dash) {
  const tools = dash.tools || { custom: [], customRuns: [] };
  const allList = tools.custom || [];
  $('badgeCustom').textContent = `${allList.length}`;

  const q = state.customSearch.trim().toLowerCase();
  const list = allList.filter((t) => {
    const enabled = t.enabled !== false;
    if (state.customFilter === 'script' && t.toolKind !== 'script') return false;
    if (state.customFilter === 'sequence' && t.toolKind !== 'sequence') return false;
    if (state.customFilter === 'enabled' && !enabled) return false;
    if (state.customFilter === 'disabled' && enabled) return false;
    if (q) {
      const hay = `${t.name} ${t.title || ''} ${t.description || ''} ${(t.tags || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!allList.length) {
    $('customToolGrid').innerHTML = `
      <div class="tool-card">
        <div class="tc-name">尚未注册自定义工具</div>
        <div class="tc-title">点击右上角“+ 新建自定义工具”可创建持久化 JS 脚本或 Sequence 流水线工具，并随时查看状态或一键执行。</div>
      </div>
    `;
  } else if (!list.length) {
    $('customToolGrid').innerHTML = '<div class="muted">没有匹配的自定义工具</div>';
  } else {
    $('customToolGrid').innerHTML = list.map((t) => {
      const enabled = t.enabled !== false;
      const stLabel = !enabled ? '已停用' : t.status === 'running' ? '运行中' : t.status === 'ok' ? '正常' : t.status === 'error' ? '异常' : '待命';
      const tags = (t.tags || []).map((g) => `<span class="inv-chip">#${esc(g)}</span>`).join('');
      const schemaKeys = Object.keys(t.paramsSchema || {});
      const hasRequired = schemaKeys.some((k) => t.paramsSchema[k]?.required);
      return `
        <div class="tool-card ${t.status === 'running' ? 'running' : t.status === 'error' ? 'error' : ''}" style="${enabled ? '' : 'opacity:0.65'}">
          <div class="tc-top">
            <span class="tc-name">custom:${esc(t.name)}</span>
            <span class="status-dot st-${enabled ? esc(t.status) : 'idle'}">${stLabel}</span>
          </div>
          <div class="tc-title">${esc(t.title)} · [${esc(t.toolKind)}]${schemaKeys.length ? ` · 参数: ${esc(schemaKeys.join(', '))}` : ''}</div>
          ${t.description ? `<div class="muted">${esc(t.description)}</div>` : ''}
          <div class="tc-metrics">
            <span>调用 ${t.calls}</span>
            <span>失败 ${t.errorCount}</span>
            <span>耗时 ${fmtMs(t.lastDurationMs)}</span>
          </div>
          ${tags ? `<div class="chip-wrap">${tags}</div>` : ''}
          ${t.lastError ? `<div class="tc-err" title="${esc(t.lastError)}">ERR: ${esc(t.lastError)}</div>` : ''}
          <div class="tc-actions">
            <button class="btn btn-xs btn-primary" data-run-custom="${esc(t.name)}" ${enabled ? '' : 'disabled'}>${hasRequired ? '带参运行' : '运行'}</button>
            <button class="btn btn-xs" data-run-modal-custom="${esc(t.name)}" ${enabled ? '' : 'disabled'}>参数</button>
            <button class="btn btn-xs" data-validate-custom="${esc(t.name)}">校验</button>
            <button class="btn btn-xs" data-toggle-custom="${esc(t.name)}" data-enabled="${enabled ? '1' : '0'}">${enabled ? '停用' : '启用'}</button>
            <button class="btn btn-xs" data-edit-custom="${esc(t.name)}">编辑</button>
            <button class="btn btn-xs btn-danger-ghost" data-del-custom="${esc(t.name)}">删除</button>
          </div>
        </div>
      `;
    }).join('');
  }

  const runs = (tools.customRuns || []).slice(0, 20).map((r) => `
    <tr>
      <td>${fmtTime(r.finishedAt || r.startedAt)}</td>
      <td>${esc(r.mcpName)}</td>
      <td><span class="status-dot st-${r.status === 'ok' ? 'ok' : 'error'}">${r.status}</span></td>
      <td>${fmtMs(r.durationMs)}</td>
      <td class="wrap">${esc(r.error || (r.callsCount != null ? `${r.callsCount} calls` : r.completedSteps != null ? `${r.completedSteps}/${r.totalSteps} steps` : '—'))}</td>
    </tr>
  `).join('');
  $('customRunsBody').innerHTML = runs || '<tr><td colspan="5" class="muted">暂无自定义工具 / mc_script / mc_sequence 执行记录</td></tr>';

  const ext = dash.extensions || {};
  const modded = ext.moddedRegistry || {};
  $('extensionsGrid').innerHTML = `
    <div class="ext-card">
      <div class="t">协议适配器 (${(ext.adapters || []).length})</div>
      <div class="d">${(ext.adapters || []).map((a) => esc(a.id)).join(', ') || '无'}</div>
    </div>
    <div class="ext-card">
      <div class="t">模组动态注册表</div>
      <div class="d">${modded.loaded ? `已同步 · ${modded.blocks ?? '?'} 方块 / ${modded.items ?? '?'} 物品 / ${modded.recipes ?? '?'} 配方` : '未加载（原版服或未连接）'}</div>
    </div>
    <div class="ext-card">
      <div class="t">持久化记忆</div>
      <div class="d">路标 ${(ext.waypoints || []).length} 个 · 箱子记忆 ${ext.chestMemoryCount || 0} 个 · 路由缓存 ${ext.cacheEntries || 0} 条</div>
    </div>
    <div class="ext-card">
      <div class="t">事件订阅与推送</div>
      <div class="d">Webhook ${(ext.webhooks || []).length} 个 · SSE 客户端 ${ext.sseClients || 0} 个</div>
    </div>
  `;
}

function eventCategory(type) {
  const t = String(type || '');
  if (t === 'chat') return 'chat';
  if (t.startsWith('tool_') || t === 'custom_tool_updated') return 'tool';
  if (t.startsWith('idle_')) return 'idle';
  if (t.startsWith('queue_') || t.startsWith('step_')) return 'queue';
  if (t === 'death' || t === 'health_low' || t === 'disconnected' || t === 'under_attack' || t === 'hostile_encounter') return 'danger';
  return 'other';
}

function renderEvents() {
  $('badgeEvents').textContent = String(state.events.length);
  const list = state.events.filter((ev) => {
    if (state.eventFilter === 'all') return true;
    return eventCategory(ev.type) === state.eventFilter;
  });
  const html = list.slice(-120).reverse().map((ev) => {
    const cat = eventCategory(ev.type);
    const body = ev.type === 'chat'
      ? `${ev.data?.sender ? `<${ev.data.sender}> ` : ''}${ev.data?.text || ev.data?.message || JSON.stringify(ev.data)}`
      : JSON.stringify(ev.data || {});
    return `
      <div class="ev-row">
        <span class="ev-time">${fmtTime(ev.at)}</span>
        <span class="ev-type t-${cat}">${esc(ev.type)}</span>
        <span class="ev-msg">${esc(body)}</span>
      </div>
    `;
  }).join('');
  $('eventFeed').innerHTML = html || '<div class="muted">等待事件流入…</div>';
}

function renderWorldMeta(w) {
  const isDemo = !w || !w.inWorld || w.isDemo;
  const badge = $('viewModeBadge');
  badge.textContent = isDemo ? '离线演示视图' : `实时世界 · ${w.backend || 'live'}`;
  badge.className = `pill ${isDemo ? 'pill-demo' : 'pill-on'}`;

  const bot = w?.bot;
  if (bot) {
    const p = bot.position || { x: 0, y: 0, z: 0 };
    $('metaCoords').textContent = `X ${p.x.toFixed(1)} · Y ${p.y.toFixed(1)} · Z ${p.z.toFixed(1)}`;
    $('metaFacing').textContent = `Yaw ${Math.round(bot.yawDeg || 0)}° · Pitch ${Math.round(bot.pitchDeg || 0)}°`;
    $('ovDim').textContent = bot.dimension || 'overworld';
    $('ovTime').textContent = `${bot.isDay === false ? '夜晚' : '白天'}${bot.isRaining ? ' · 雨' : ''}`;
    const heldEl = $('ovHeld');
    heldEl.textContent = bot.heldItem
      ? `手持: ${bot.heldItemZh ? `${bot.heldItemZh} (${bot.heldItem})` : bot.heldItem}`
      : '空手';
    heldEl.title = bot.heldItemDesc || '';
  }
  $('metaBlocks').textContent = `${w?.voxelCount ?? 0} 可见方块 · ${(w?.voxelStates || []).length} 状态块 · ${(w?.entities || []).length} 实体`;
  $('metaFps').textContent = `${viewer.fps} FPS`;

  const inspectorMode = $('inspectorMode');
  if (inspectorMode) inspectorMode.textContent = viewer.cameraMode.replace('_', ' ');
  const bounds = $('inspectorBounds');
  if (bounds) bounds.textContent = w?.radius ? `±${w.radius} · Y-${w.yDown ?? '?'} / Y+${w.yUp ?? '?'}` : '—';
  const entityCount = $('inspectorEntityCount');
  if (entityCount) entityCount.textContent = String((w?.entities || []).length);
  const pathEl = $('inspectorPath');
  if (pathEl) pathEl.textContent = w?.taskType ? `${w.taskType} · ${(w.path || []).length} 节点` : '空闲';
  const goalEl = $('inspectorGoal');
  if (goalEl) goalEl.textContent = w?.goal ? `${w.goal.x},${w.goal.y ?? '?'},${w.goal.z}` : '—';
  const entitiesEl = $('inspectorEntities');
  if (entitiesEl) {
    const rows = (w?.entities || []).slice(0, 5).map((e) => {
      const label = e.zhName || e.name || e.rawName || 'entity';
      const p = e.position || {};
      const d = e.distance == null ? '?' : Math.round(e.distance * 10) / 10;
      return `${label}  ${d}m  (${Math.floor(p.x ?? 0)},${Math.floor(p.y ?? 0)},${Math.floor(p.z ?? 0)})`;
    });
    entitiesEl.textContent = rows.length ? rows.join('\n') : '附近没有实体';
  }
  const paletteEl = $('inspectorPalette');
  if (paletteEl) {
    const names = (w?.palette || []).slice(0, 8).map((name) => w.paletteLabels?.[name] || name);
    paletteEl.textContent = names.length ? `方块 ${names.join(' · ')}` : '方块采样等待中…';
  }
}

function renderDashboard(dash) {
  state.dashboard = dash;
  renderHeader(dash);
  renderVitals(dash);
  renderIdleCard(dash);
  renderNavAndQueue(dash);
  renderBuiltinTools(dash);
  renderCustomTools(dash);
}

/* ----------------------------- Data Sync ---------------------------------- */

async function fetchDashboard() {
  try {
    const dash = await api('GET', '/api/dashboard');
    renderDashboard(dash);
    if (!state.events.length && dash.events?.items?.length) {
      state.events = dash.events.items.slice();
      renderEvents();
    }
  } catch (e) {
    /* keep last rendered snapshot */
  }
}

async function fetchWorldView() {
  try {
    const w = await api('GET', `/api/world/view?radius=${state.worldRadius}`);
    if (w && w.inWorld && w.bot) {
      state.worldView = w;
      viewer.setWorldData(w);
      renderWorldMeta(w);
    } else {
      const demo = buildOfflineDemoWorld(performance.now() / 1000);
      if (!viewer.isDemo) viewer.setWorldData(demo);
      renderWorldMeta(demo);
    }
  } catch {
    const demo = buildOfflineDemoWorld(performance.now() / 1000);
    renderWorldMeta(demo);
  }
}

function scheduleWorldRefresh() {
  if (state.worldTimer) clearInterval(state.worldTimer);
  state.worldTimer = null;
  if (state.worldRefreshMs > 0) {
    state.worldTimer = setInterval(() => {
      if (!document.hidden) fetchWorldView();
    }, state.worldRefreshMs);
  }
}

function connectSSE() {
  if (state.sse) state.sse.close();
  const ind = $('sseIndicator');
  const es = new EventSource('/api/events/stream');
  state.sse = es;
  es.onopen = () => ind.classList.add('live');
  es.onerror = () => ind.classList.remove('live');

  let dashDebounce = null;
  const triggerRefresh = () => {
    if (dashDebounce) return;
    dashDebounce = setTimeout(() => {
      dashDebounce = null;
      fetchDashboard();
    }, 220);
  };

  const onAnyEvent = (raw) => {
    try {
      const ev = JSON.parse(raw.data);
      if (!state.events.some((x) => x.id === ev.id)) {
        state.events.push(ev);
        if (state.events.length > 200) state.events.shift();
        renderEvents();
      }
      if (['tool_start', 'tool_done', 'idle_state', 'idle_action', 'connected', 'disconnected', 'custom_tool_updated', 'queue_idle', 'step_done', 'step_start'].includes(ev.type)) {
        triggerRefresh();
      }
    } catch {
      /* ignore */
    }
  };

  // Listen to common named SSE events
  for (const type of [
    'chat', 'death', 'respawn', 'health_low', 'under_attack', 'hostile_encounter', 'connected', 'disconnected',
    'step_start', 'step_done', 'step_failed', 'queue_paused', 'queue_idle', 'queue_enqueued', 'queue_halted',
    'idle_action', 'idle_state', 'tool_start', 'tool_done', 'custom_tool_updated',
  ]) {
    es.addEventListener(type, onAnyEvent);
  }
}

/* ----------------------------- Interactions ------------------------------- */

function bindEvents() {
  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${state.activeTab}`));
    });
  });

  // Camera modes
  document.querySelectorAll('#camModeGroup .btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#camModeGroup .btn').forEach((b) => b.classList.toggle('active', b === btn));
      viewer.setCameraMode(btn.dataset.cam);
    });
  });

  // Block opacity modes (smart cutaway | all translucent | solid)
  const applyOpacityMode = (mode) => {
    const valid = ['smart', 'translucent', 'solid'].includes(mode) ? mode : 'smart';
    viewer.setOpacityMode(valid);
    document.querySelectorAll('#opacityModeGroup .btn').forEach((b) => b.classList.toggle('active', b.dataset.opacity === valid));
    try { localStorage.setItem('mcagent.voxelOpacityMode', valid); } catch {}
  };
  document.querySelectorAll('#opacityModeGroup .btn').forEach((btn) => {
    btn.addEventListener('click', () => applyOpacityMode(btn.dataset.opacity));
  });
  try {
    const savedOpacity = localStorage.getItem('mcagent.voxelOpacityMode');
    if (savedOpacity) applyOpacityMode(savedOpacity);
  } catch {}
  $('btnResetCam').addEventListener('click', () => viewer.resetCamera());
  $('selRadius').addEventListener('change', (e) => {
    state.worldRadius = Number(e.target.value) || 9;
    fetchWorldView();
  });
  $('selRefresh').addEventListener('change', (e) => {
    state.worldRefreshMs = Number(e.target.value) || 0;
    scheduleWorldRefresh();
  });
  $('btnRefreshWorld').addEventListener('click', () => fetchWorldView());

  // Idle toggle buttons (header + card)
  const toggleIdle = async () => {
    try {
      const res = await api('POST', '/api/tool', { tool: 'idle', args: { action: 'toggle' } });
      toast(res.active ? `闲置模式已开启 (${res.config?.preset || res.config?.mode})` : '闲置模式已关闭（配置已保留）');
      await fetchDashboard();
    } catch (e) {
      toast(e.message, 'err');
    }
  };
  $('btnIdleSwitch').addEventListener('click', toggleIdle);
  $('btnIdleToggleCard').addEventListener('click', toggleIdle);

  $('btnApplyPreset').addEventListener('click', async () => {
    const preset = $('selIdlePreset').value;
    if (!preset) return;
    try {
      await api('POST', '/api/tool', { tool: 'idle', args: { preset } });
      toast(`已启用闲置预设：${preset}`);
      await fetchDashboard();
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  $('btnSetHome').addEventListener('click', async () => {
    try {
      const res = await api('POST', '/api/tool', { tool: 'idle', args: { action: 'set_home' } });
      const wp = res.waypoint;
      toast(`已设为家 (${wp.x}, ${wp.y}, ${wp.z})`);
      await fetchDashboard();
      await fetchWorldView();
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  // Emergency Stop & Queue controls
  $('btnEmergencyStop').addEventListener('click', async () => {
    try {
      await api('POST', '/api/tool', { tool: 'stop', args: { reason: 'Stopped from WebUI' } });
      toast('已发送紧急停止指令');
      await fetchDashboard();
    } catch (e) {
      toast(e.message, 'err');
    }
  });
  $('btnQueuePause').addEventListener('click', async () => {
    try { await api('POST', '/api/tool', { tool: 'queue', args: { action: 'pause' } }); toast('队列已暂停'); fetchDashboard(); } catch (e) { toast(e.message, 'err'); }
  });
  $('btnQueueResume').addEventListener('click', async () => {
    try { await api('POST', '/api/tool', { tool: 'queue', args: { action: 'resume' } }); toast('队列已恢复'); fetchDashboard(); } catch (e) { toast(e.message, 'err'); }
  });
  $('btnQueueCancel').addEventListener('click', async () => {
    try { await api('POST', '/api/tool', { tool: 'queue', args: { action: 'cancel' } }); toast('队列已清空'); fetchDashboard(); } catch (e) { toast(e.message, 'err'); }
  });

  // Built-in filters
  document.querySelectorAll('#builtinCatPills .f-pill').forEach((p) => {
    p.addEventListener('click', () => {
      state.builtinCat = p.dataset.cat;
      document.querySelectorAll('#builtinCatPills .f-pill').forEach((x) => x.classList.toggle('active', x === p));
      if (state.dashboard) renderBuiltinTools(state.dashboard);
    });
  });
  $('inpBuiltinSearch').addEventListener('input', (e) => {
    state.builtinSearch = e.target.value;
    if (state.dashboard) renderBuiltinTools(state.dashboard);
  });
  $('chkUsedOnly').addEventListener('change', (e) => {
    state.usedOnly = e.target.checked;
    if (state.dashboard) renderBuiltinTools(state.dashboard);
  });

  // Event filters & chat
  document.querySelectorAll('#eventTypePills .f-pill').forEach((p) => {
    p.addEventListener('click', () => {
      state.eventFilter = p.dataset.ev;
      document.querySelectorAll('#eventTypePills .f-pill').forEach((x) => x.classList.toggle('active', x === p));
      renderEvents();
    });
  });
  $('chatForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('inpChat').value.trim();
    if (!msg) return;
    try {
      await api('POST', '/api/tool', { tool: 'chat', args: { message: msg } });
      $('inpChat').value = '';
      toast('聊天消息已发送');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Modals close
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
  });

  // Connect modal
  $('btnConnectModal').addEventListener('click', () => $('connectModal').classList.remove('hidden'));
  $('connectForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('btnConnectSubmit');
    btn.disabled = true;
    btn.textContent = '连接中…';
    try {
      const res = await api('POST', '/api/connect', {
        hostPort: $('connHostPort').value.trim(),
        username: $('connUser').value.trim(),
        mode: $('connMode').value,
      });
      $('connectModal').classList.add('hidden');
      toast(`已连接 ${res.host}:${res.port} (${res.mode})`);
      await Promise.all([fetchDashboard(), fetchWorldView()]);
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '连接';
    }
  });
  $('btnDisconnectAction').addEventListener('click', async () => {
    try {
      await api('POST', '/api/disconnect', {});
      $('connectModal').classList.add('hidden');
      toast('已断开服务器连接');
      await Promise.all([fetchDashboard(), fetchWorldView()]);
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Custom tool filters
  document.querySelectorAll('#customFilterPills .f-pill').forEach((p) => {
    p.addEventListener('click', () => {
      state.customFilter = p.dataset.cfilter || 'all';
      document.querySelectorAll('#customFilterPills .f-pill').forEach((x) => x.classList.toggle('active', x === p));
      if (state.dashboard) renderCustomTools(state.dashboard);
    });
  });
  $('inpCustomSearch')?.addEventListener('input', (e) => {
    state.customSearch = e.target.value;
    if (state.dashboard) renderCustomTools(state.dashboard);
  });

  // Custom tool modal & card actions
  const syncKindFields = () => {
    const isSeq = $('ctKind').value === 'sequence';
    $('ctCodeWrap').classList.toggle('hidden', isSeq);
    $('ctStepsWrap').classList.toggle('hidden', !isSeq);
    $('ctTimeoutWrap')?.classList.toggle('hidden', isSeq);
    $('ctMaxCallsWrap')?.classList.toggle('hidden', isSeq);
  };
  $('ctKind').addEventListener('change', syncKindFields);

  const buildDraftPayload = () => {
    const kind = $('ctKind').value;
    const defaultArgsText = $('ctDefaultArgs')?.value?.trim() || '{}';
    const paramsSchemaText = $('ctParamsSchema')?.value?.trim() || '{}';
    const payload = {
      name: $('ctName').value.trim(),
      title: $('ctTitle').value.trim() || $('ctName').value.trim(),
      description: $('ctDesc').value.trim(),
      kind,
      tags: $('ctTags').value.split(',').map((s) => s.trim()).filter(Boolean),
      defaultArgs: JSON.parse(defaultArgsText),
      paramsSchema: JSON.parse(paramsSchemaText),
    };
    const timeoutVal = $('ctTimeoutMs')?.value?.trim();
    const maxCallsVal = $('ctMaxCalls')?.value?.trim();
    if (timeoutVal) payload.timeoutMs = Number(timeoutVal);
    if (maxCallsVal) payload.maxCalls = Number(maxCallsVal);
    if (kind === 'script') {
      payload.code = $('ctCode').value;
    } else {
      payload.steps = JSON.parse($('ctSteps').value);
    }
    return payload;
  };

  $('btnValidateDraft')?.addEventListener('click', async () => {
    const box = $('ctDraftStatus');
    try {
      const payload = buildDraftPayload();
      const res = await api('POST', '/api/custom-tools/validate', payload);
      const warnText = res.warnings?.length ? ` · 提示: ${res.warnings.join('; ')}` : '';
      box.textContent = `校验通过 (${res.kind})${res.preview ? ` · ${res.preview.totalSteps} 步` : ' · 语法正确'}${warnText}`;
      box.className = 'draft-status ok';
    } catch (err) {
      box.textContent = `校验失败: ${err.message}`;
      box.className = 'draft-status err';
    }
  });

  $('btnExportCustomTools')?.addEventListener('click', async () => {
    try {
      const data = await api('GET', '/api/custom-tools/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `custom-tools-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast(`已导出 ${data.count || 0} 个自定义工具`);
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('btnImportCustomTools')?.addEventListener('click', () => $('importCustomFile')?.click());
  $('importCustomFile')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await api('POST', '/api/custom-tools/import', parsed);
      const errDetail = res.errors?.length ? ` (${res.errors[0].name}: ${res.errors[0].error})` : '';
      toast(`导入完成：成功 ${res.imported?.length || 0}，跳过 ${res.skipped?.length || 0}，失败 ${res.errors?.length || 0}${errDetail}`, res.errors?.length ? 'err' : 'ok');
      await fetchDashboard();
    } catch (err) {
      toast(`导入失败: ${err.message}`, 'err');
    } finally {
      e.target.value = '';
    }
  });

  $('btnNewCustomTool').addEventListener('click', () => {
    state.editingCustomName = null;
    $('customModalTitle').textContent = '新建自定义工具';
    $('ctName').value = '';
    $('ctName').disabled = false;
    $('ctTitle').value = '';
    $('ctDesc').value = '';
    $('ctTags').value = '';
    if ($('ctTimeoutMs')) $('ctTimeoutMs').value = '';
    if ($('ctMaxCalls')) $('ctMaxCalls').value = '';
    if ($('ctDefaultArgs')) $('ctDefaultArgs').value = '{}';
    if ($('ctParamsSchema')) $('ctParamsSchema').value = '{}';
    $('ctCode').value = DEFAULT_CT_CODE;
    $('ctSteps').value = DEFAULT_CT_STEPS;
    $('ctKind').value = 'script';
    if ($('ctDraftStatus')) $('ctDraftStatus').className = 'draft-status hidden';
    syncKindFields();
    $('customToolModal').classList.remove('hidden');
  });

  $('customToolForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = buildDraftPayload();
      await api('POST', '/api/custom-tools', payload);
      $('customToolModal').classList.add('hidden');
      toast(`已保存自定义工具 custom:${payload.name}`);
      await fetchDashboard();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  const openRunCustomModal = (def) => {
    state.runningCustomName = def.name;
    $('runCustomTitle').textContent = `运行 custom:${def.name} (${def.toolKind})`;
    $('runCustomDesc').textContent = def.description || def.title || '';
    const schema = def.paramsSchema || {};
    const defaults = def.defaultArgs || {};
    const keys = Object.keys(schema);
    if (!keys.length) {
      $('runCustomSchemaFields').innerHTML = '<div class="muted">此工具未声明 paramsSchema，可在下方输入原始 JSON 参数直接运行。</div>';
    } else {
      $('runCustomSchemaFields').innerHTML = keys.map((k) => {
        const rule = schema[k] || {};
        const initVal = defaults[k] !== undefined ? defaults[k] : rule.default;
        const reqBadge = rule.required ? ' *' : '';
        const metaHint = [rule.type || 'any', rule.description || ''].filter(Boolean).join(' · ');
        if (Array.isArray(rule.enum) && rule.enum.length) {
          const opts = rule.enum.map((v) => `<option value="${esc(v)}" ${String(initVal) === String(v) ? 'selected' : ''}>${esc(v)}</option>`).join('');
          return `<label class="field"><span>${esc(k)}${reqBadge} (${esc(metaHint)})</span><select data-param-key="${esc(k)}" data-param-type="${esc(rule.type || 'string')}">${opts}</select></label>`;
        }
        if (rule.type === 'boolean') {
          return `<label class="field"><span>${esc(k)}${reqBadge} (${esc(metaHint)})</span><select data-param-key="${esc(k)}" data-param-type="boolean"><option value="true" ${initVal === true ? 'selected' : ''}>true</option><option value="false" ${initVal !== true ? 'selected' : ''}>false</option></select></label>`;
        }
        if (rule.type === 'number') {
          const minAttr = rule.min !== undefined ? `min="${esc(rule.min)}"` : '';
          const maxAttr = rule.max !== undefined ? `max="${esc(rule.max)}"` : '';
          return `<label class="field"><span>${esc(k)}${reqBadge} (${esc(metaHint)})</span><input type="number" step="any" ${minAttr} ${maxAttr} data-param-key="${esc(k)}" data-param-type="number" value="${initVal !== undefined ? esc(initVal) : ''}" ${rule.required ? 'required' : ''} /></label>`;
        }
        const strVal = initVal !== undefined ? (typeof initVal === 'object' ? JSON.stringify(initVal) : String(initVal)) : '';
        return `<label class="field"><span>${esc(k)}${reqBadge} (${esc(metaHint)})</span><input type="text" data-param-key="${esc(k)}" data-param-type="${esc(rule.type || 'string')}" value="${esc(strVal)}" ${rule.required ? 'required' : ''} /></label>`;
      }).join('');
    }
    $('runCustomRawJson').value = '{}';
    $('runCustomOutput').textContent = '';
    $('runCustomOutput').className = 'run-output hidden';
    $('runCustomModal').classList.remove('hidden');
  };

  const collectRunModalParams = () => {
    const params = {};
    $('runCustomSchemaFields').querySelectorAll('[data-param-key]').forEach((el) => {
      const key = el.dataset.paramKey;
      const type = el.dataset.paramType;
      const raw = el.value;
      if (raw === '' && type !== 'string') return;
      if (type === 'number') {
        if (raw !== '') params[key] = Number(raw);
      } else if (type === 'boolean') {
        params[key] = raw === 'true';
      } else if (type === 'object' || type === 'array') {
        if (raw.trim()) params[key] = JSON.parse(raw);
      } else if (raw !== '') {
        params[key] = raw;
      }
    });
    const rawText = $('runCustomRawJson').value.trim();
    if (rawText && rawText !== '{}') {
      const extra = JSON.parse(rawText);
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
        throw new Error('原始参数必须是 JSON 对象');
      }
      Object.assign(params, extra);
    }
    return params;
  };

  $('btnRunCustomValidate')?.addEventListener('click', async () => {
    if (!state.runningCustomName) return;
    const out = $('runCustomOutput');
    try {
      const params = collectRunModalParams();
      const res = await api('POST', `/api/custom-tools/${encodeURIComponent(state.runningCustomName)}/validate`, params);
      out.textContent = JSON.stringify(res, null, 2);
      out.className = 'run-output';
      toast(`custom:${state.runningCustomName} 校验通过`);
    } catch (err) {
      out.textContent = `校验失败: ${err.message}`;
      out.className = 'run-output err';
      toast(err.message, 'err');
    }
  });

  $('runCustomForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.runningCustomName) return;
    const btn = $('btnRunCustomExec');
    const out = $('runCustomOutput');
    btn.disabled = true;
    btn.textContent = '执行中…';
    try {
      const params = collectRunModalParams();
      const res = await api('POST', `/api/custom-tools/${encodeURIComponent(state.runningCustomName)}/run`, params);
      out.textContent = JSON.stringify(res, null, 2);
      out.className = res?.ok === false ? 'run-output err' : 'run-output';
      toast(`custom:${state.runningCustomName} ${res?.ok === false ? '执行返回失败' : '执行完成'}`, res?.ok === false ? 'err' : 'ok');
      await fetchDashboard();
    } catch (err) {
      out.textContent = `执行失败: ${err.message}`;
      out.className = 'run-output err';
      toast(`custom:${state.runningCustomName} 失败: ${err.message}`, 'err');
      await fetchDashboard();
    } finally {
      btn.disabled = false;
      btn.textContent = '执行';
    }
  });

  $('customToolGrid').addEventListener('click', async (e) => {
    const runName = e.target.dataset?.runCustom;
    const runModalName = e.target.dataset?.runModalCustom;
    const validateName = e.target.dataset?.validateCustom;
    const toggleName = e.target.dataset?.toggleCustom;
    const editName = e.target.dataset?.editCustom;
    const delName = e.target.dataset?.delCustom;
    if (runModalName) {
      const def = (state.dashboard?.tools?.custom || []).find((t) => t.name === runModalName);
      if (def) openRunCustomModal(def);
    } else if (runName) {
      const def = (state.dashboard?.tools?.custom || []).find((t) => t.name === runName);
      const schema = def?.paramsSchema || {};
      const hasRequired = Object.keys(schema).some((k) => schema[k]?.required && def?.defaultArgs?.[k] === undefined && schema[k]?.default === undefined);
      if (def && hasRequired) {
        openRunCustomModal(def);
        return;
      }
      try {
        toast(`正在运行 custom:${runName}…`);
        const res = await api('POST', `/api/custom-tools/${encodeURIComponent(runName)}/run`, {});
        const preview = JSON.stringify(res?.result ?? res).slice(0, 140);
        toast(`custom:${runName} ${res?.ok === false ? '返回失败' : '执行完成'}: ${preview}`, res?.ok === false ? 'err' : 'ok');
        await fetchDashboard();
      } catch (err) {
        toast(`custom:${runName} 失败: ${err.message}`, 'err');
        await fetchDashboard();
      }
    } else if (validateName) {
      try {
        const res = await api('POST', `/api/custom-tools/${encodeURIComponent(validateName)}/validate`, {});
        toast(`custom:${validateName} 校验通过 (${res.kind})`);
      } catch (err) {
        toast(`custom:${validateName} 校验失败: ${err.message}`, 'err');
      }
    } else if (toggleName) {
      try {
        const nextEnabled = e.target.dataset.enabled !== '1';
        await api('PATCH', `/api/custom-tools/${encodeURIComponent(toggleName)}`, { enabled: nextEnabled });
        toast(`custom:${toggleName} 已${nextEnabled ? '启用' : '停用'}`);
        await fetchDashboard();
      } catch (err) {
        toast(err.message, 'err');
      }
    } else if (editName) {
      const def = (state.dashboard?.tools?.custom || []).find((t) => t.name === editName);
      if (!def) return;
      state.editingCustomName = editName;
      $('customModalTitle').textContent = `编辑自定义工具 custom:${editName}`;
      $('ctName').value = def.name;
      $('ctName').disabled = true;
      $('ctTitle').value = def.title || '';
      $('ctDesc').value = def.description || '';
      $('ctTags').value = (def.tags || []).join(', ');
      if ($('ctTimeoutMs')) $('ctTimeoutMs').value = def.timeoutMs ?? '';
      if ($('ctMaxCalls')) $('ctMaxCalls').value = def.maxCalls ?? '';
      if ($('ctDefaultArgs')) $('ctDefaultArgs').value = JSON.stringify(def.defaultArgs || {}, null, 2);
      if ($('ctParamsSchema')) $('ctParamsSchema').value = JSON.stringify(def.paramsSchema || {}, null, 2);
      $('ctKind').value = def.toolKind || 'script';
      $('ctCode').value = def.code || DEFAULT_CT_CODE;
      $('ctSteps').value = def.steps ? JSON.stringify(def.steps, null, 2) : DEFAULT_CT_STEPS;
      if ($('ctDraftStatus')) $('ctDraftStatus').className = 'draft-status hidden';
      syncKindFields();
      $('customToolModal').classList.remove('hidden');
    } else if (delName) {
      if (!window.confirm(`确定要删除自定义工具 custom:${delName} 吗？`)) return;
      try {
        await api('DELETE', `/api/custom-tools/${encodeURIComponent(delName)}`);
        toast(`已删除 custom:${delName}`);
        await fetchDashboard();
      } catch (err) {
        toast(err.message, 'err');
      }
    }
  });
}

/* ------------------------------- Bootstrap -------------------------------- */

bindEvents();
connectSSE();
fetchDashboard();
fetchWorldView();
scheduleWorldRefresh();
state.dashTimer = setInterval(() => {
  if (!document.hidden) fetchDashboard();
}, 2500);
setInterval(() => {
  if (!document.hidden) $('metaFps').textContent = `${viewer.fps} FPS`;
}, 900);
