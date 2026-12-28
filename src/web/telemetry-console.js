/**
 * Real-time Mission Control Telemetry Console for MinecraftAgentMux WebUI.
 *
 * Drives the Left Flight/Vitals/Protocol rail, Bottom Multi-Channel Telemetry
 * Dock (Oscilloscope, SSE Event Stream, 3D Drone PiP, Roster & Capabilities),
 * Right Layer Control & Context/Preset Inspector, and Session Connect modal.
 *
 * Strictly consumes real backend endpoints (`/api/status`, `/api/layers/*`,
 * `/api/context/pack`, `/api/presets`, `/api/drone/*`, `/api/tool`, `/healthz`)
 * without fabricating metrics or mutating `map-viewer.js`.
 */

import {
  createOscilloscopeChart,
  renderAttitudeCompassSvg,
  renderDaylightArcSvg,
} from './telemetry-charts.js';
import { createWorld3DViewer } from './world-3d-viewer.js';

const MAX_SAMPLES = 90;
const MAX_LOGS = 180;
const POSTURES = [
  { id: 'companion', label: '伴随' },
  { id: 'bodyguard', label: '护卫' },
  { id: 'camp_caretaker', label: '营地' },
  { id: 'survival_chill', label: '生存' },
  { id: 'gatherer', label: '采集' },
  { id: 'explorer', label: '探索' },
  { id: 'statue_safe', label: '警戒' },
  { id: 'off', label: '关闭' },
];

function q(role, root = document) {
  return root.querySelector(`[data-mc-role="${role}"]`);
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = String(v);
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'dataset' && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (k === 'on' && typeof v === 'object') {
      for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    } else if (v === true) {
      node.setAttribute(k, '');
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function fmtNum(value, digits = 1, fallback = '—') {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : fallback;
}

function fmtInt(value, fallback = '—') {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : fallback;
}

function fmtTime(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'T+00:00:00';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return `T+${pad(h)}:${pad(m)}:${pad(s)}`;
}

function vectorSpeed(vel) {
  if (!vel || typeof vel !== 'object') return null;
  const { x, y, z } = vel;
  if (![x, y, z].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  return Math.sqrt(x * x + y * y + z * z);
}

function setText(node, value) {
  if (node) node.textContent = value;
}

async function fetchJson(url, options = {}) {
  const t0 = performance.now();
  const res = await fetch(url, {
    headers: { accept: 'application/json', ...(options.headers ?? {}) },
    ...options,
  });
  const rttMs = Math.round(performance.now() - t0);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { ok: res.ok && body?.ok !== false, status: res.status, body, rttMs };
}

function updateSegmentedBar(container, fraction, tone) {
  if (!container) return;
  const clamped = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
  const fill = container.querySelector('.meter-fill');
  if (fill) fill.style.width = `${(clamped * 100).toFixed(1)}%`;
  container.dataset.tone = tone;
}

function healthTone(hp) {
  if (typeof hp !== 'number' || !Number.isFinite(hp)) return 'muted';
  if (hp <= 6) return 'danger';
  if (hp <= 12) return 'warn';
  return 'ok';
}

function oxygenTone(o2, inWater) {
  if (typeof o2 !== 'number' || !Number.isFinite(o2)) return 'muted';
  if (o2 <= 6) return 'danger';
  if (inWater || o2 < 20) return 'warn';
  return 'accent';
}

export function initTelemetryConsole() {
  const root = document.getElementById('map-root');
  if (!root || root.classList.contains('is-embedded')) return null;

  const state = {
    pollIntervalMs: 2000,
    pollTimer: null,
    clockTimer: null,
    droneTimer: null,
    sse: null,
    sseConnected: false,
    ssePaused: false,
    activeDockTab: 'oscilloscope',
    activeSideTab: 'detail',
    dockCollapsed: false,
    logFilter: 'all',
    contextAudience: 'worker',
    connectedAtMs: null,
    serverStartedAtMs: null,
    lastStatus: null,
    lastLayers: null,
    lastDroneFrame: null,
    lastRttMs: null,
    samples: [],
    logs: [],
    prevSnapshot: null,
    presetsLoadedForScope: null,
    contextCache: null,
    droneMode: 'single',
  };

  const els = {
    metClock: q('met-clock'),
    utcClock: q('utc-clock'),
    rttReadout: q('rtt-readout'),
    callsign: q('callsign'),
    sessionLinkState: q('session-link-state'),
    pollRate: q('poll-rate'),
    sessionModalBtn: q('session-modal-btn'),
    sessionDialog: q('session-dialog'),
    sessionForm: q('session-form'),
    sessionHost: q('session-host'),
    sessionPort: q('session-port'),
    sessionUser: q('session-user'),
    sessionAuth: q('session-auth'),
    sessionConnectSubmit: q('session-connect-submit'),
    sessionDisconnectBtn: q('session-disconnect-btn'),
    sessionDialogClose: q('session-dialog-close'),
    sessionDialogMsg: q('session-dialog-msg'),

    // Left Rail - Attitude & Kinematics
    attitudeSvg: q('attitude-svg'),
    coordX: q('coord-x'),
    coordY: q('coord-y'),
    coordZ: q('coord-z'),
    blockCoord: q('block-coord'),
    speedVal: q('speed-val'),
    velVec: q('vel-vec'),
    dimensionVal: q('dimension-val'),
    gamemodeVal: q('gamemode-val'),
    navEngineVal: q('nav-engine-val'),

    // Left Rail - Bio-Vitals
    hpVal: q('hp-val'),
    hpState: q('hp-state'),
    hpBar: q('hp-bar'),
    foodVal: q('food-val'),
    foodSat: q('food-sat'),
    foodBar: q('food-bar'),
    o2Val: q('o2-val'),
    o2State: q('o2-state'),
    o2Bar: q('o2-bar'),
    xpVal: q('xp-val'),
    xpPts: q('xp-pts'),
    xpBar: q('xp-bar'),
    heldItemName: q('held-item-name'),
    heldItemMeta: q('held-item-meta'),
    effectsList: q('effects-list'),
    threatBanner: q('threat-banner'),

    // Left Rail - World & Protocol
    daylightSvg: q('daylight-svg'),
    worldDay: q('world-day'),
    worldWeather: q('world-weather'),
    protoServer: q('proto-server'),
    protoChunks: q('proto-chunks'),
    protoBatches: q('proto-batches'),
    protoKeepalive: q('proto-keepalive'),
    protoErrors: q('proto-errors'),
    protoBypass: q('proto-bypass'),
    protoPing: q('proto-ping'),
    regMods: q('reg-mods'),
    regBlocks: q('reg-blocks'),
    regItems: q('reg-items'),
    regRecipes: q('reg-recipes'),
    regEntities: q('reg-entities'),
    regGuides: q('reg-guides'),
    modListWrap: q('mod-list-wrap'),

    // Bottom Dock
    dock: q('telemetry-dock'),
    dockToggle: q('dock-toggle'),
    dockTabs: root.querySelectorAll('[data-dock-tab]'),
    dockPanels: root.querySelectorAll('[data-dock-panel]'),
    oscCanvas: q('osc-canvas'),
    oscLegend: q('osc-legend'),
    oscHover: q('osc-hover'),
    oscStats: q('osc-stats'),
    sseStatus: q('sse-status'),
    logFilter: q('log-filter'),
    logPauseBtn: q('log-pause-btn'),
    logClearBtn: q('log-clear-btn'),
    eventLog: q('event-log'),
    dronePipImg: q('drone-pip-img'),
    dronePipMeta: q('drone-pip-meta'),
    dronePipModeBtn: q('drone-pip-mode'),
    dronePipRefreshBtn: q('drone-pip-refresh'),
    dronePipSnapBtn: q('drone-pip-snap'),
    rosterCount: q('roster-count'),
    rosterList: q('roster-list'),
    capSummary: q('cap-summary'),
    capGrid: q('cap-grid'),

    // Right Rail - Companion & Inspector Tabs
    layerState: q('layer-state'),
    layerPosture: q('layer-posture'),
    layerPending: q('layer-pending'),
    layerReports: q('layer-reports'),
    layerWakeups: q('layer-wakeups'),
    layerLatestReport: q('layer-latest-report'),
    postureButtons: q('posture-buttons'),
    cmdTarget: q('cmd-target'),
    cmdMode: q('cmd-mode'),
    cmdInput: q('cmd-input'),
    cmdForm: q('cmd-form'),
    cmdFeedback: q('cmd-feedback'),
    stopWorkerBtn: q('stop-worker-btn'),
    sideTabs: root.querySelectorAll('[data-side-tab]'),
    sidePanels: root.querySelectorAll('[data-side-panel]'),
    contextAudience: q('context-audience'),
    contextRefreshBtn: q('context-refresh-btn'),
    contextList: q('context-list'),
    presetsCount: q('presets-count'),
    presetsSearch: q('presets-search'),
    presetsList: q('presets-list'),
    zoneForm: q('zone-form'),
    zoneKind: q('zone-kind'),
    zoneLabel: q('zone-label'),
    zoneX: q('zone-x'),
    zoneY: q('zone-y'),
    zoneZ: q('zone-z'),
    zoneRadius: q('zone-radius'),
    zoneBuffer: q('zone-buffer'),
    zoneFillPos: q('zone-fill-pos'),
    zoneScanBtn: q('zone-scan-btn'),
    zoneRefreshBtn: q('zone-refresh-btn'),
    zoneCount: q('zone-count'),
    zoneFeedback: q('zone-feedback'),
    zoneList: q('zone-list'),

    // Dual-Stage (2D + Interactive 3D World)
    dualStage: q('dual-stage'),
    stageModeBtns: root.querySelectorAll('[data-stage-mode]'),
    wideStageBtn: q('wide-stage-btn'),
    world3dMount: q('world3d-mount'),
    world3dSummary: q('world3d-summary'),
    world3dHover: q('world3d-hover'),
    world3dState: q('world3d-state'),
    w3dFollow: q('w3d-follow'),
    w3dIso: q('w3d-iso'),
    w3dTop: q('w3d-top'),
    w3dLow: q('w3d-low'),
    w3dReset: q('w3d-reset'),
    w3dRadius: q('w3d-radius'),
    w3dCutEnable: q('w3d-cut-enable'),
    w3dCutSlider: q('w3d-cut-slider'),
    w3dCutVal: q('w3d-cut-val'),
  };

  /* ------------------------------------------------------------------------ */
  /* Live Interactive 3D Voxel World Model & Dual-Stage Switcher              */
  /* ------------------------------------------------------------------------ */

  const world3d = els.world3dMount
    ? createWorld3DViewer({
        mountEl: els.world3dMount,
        summaryEl: els.world3dSummary,
        hoverEl: els.world3dHover,
        stateEl: els.world3dState,
        cutEnableEl: els.w3dCutEnable,
        cutSliderEl: els.w3dCutSlider,
        cutValEl: els.w3dCutVal,
        radiusSelectEl: els.w3dRadius,
        followBtnEl: els.w3dFollow,
        presetIsoBtnEl: els.w3dIso,
        presetTopBtnEl: els.w3dTop,
        presetLowBtnEl: els.w3dLow,
        resetBtnEl: els.w3dReset,
      })
    : null;

  function triggerStageResize() {
    requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'));
      world3d?.resize();
      if (!state.dockCollapsed && state.activeDockTab === 'oscilloscope') osc.redraw();
    });
  }

  for (const btn of els.stageModeBtns) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.stageMode || 'split';
      if (els.dualStage) els.dualStage.dataset.mode = mode;
      for (const b of els.stageModeBtns) {
        b.classList.toggle('is-active', b.dataset.stageMode === mode);
      }
      triggerStageResize();
    });
  }

  if (els.wideStageBtn) {
    els.wideStageBtn.addEventListener('click', () => {
      const next = !root.classList.contains('is-wide-stage');
      root.classList.toggle('is-wide-stage', next);
      els.wideStageBtn.classList.toggle('is-active', next);
      els.wideStageBtn.setAttribute('aria-pressed', String(next));
      triggerStageResize();
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Mission Event Log                                                        */
  /* ------------------------------------------------------------------------ */

  function pushLog(channel, level, summary, detail = '') {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: fmtTime(new Date()),
      channel,
      level,
      summary,
      detail,
    };
    state.logs.unshift(entry);
    if (state.logs.length > MAX_LOGS) state.logs.length = MAX_LOGS;
    if (!state.ssePaused) renderEventLog();
  }

  function renderEventLog() {
    const host = els.eventLog;
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    const filtered = state.logFilter === 'all'
      ? state.logs
      : state.logs.filter((item) => item.channel === state.logFilter || item.level === state.logFilter);

    if (filtered.length === 0) {
      host.appendChild(el('div', { class: 'empty-hint', text: '暂无匹配的实时事件记录。' }));
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of filtered.slice(0, 80)) {
      frag.appendChild(
        el(
          'div',
          { class: 'log-row', dataset: { level: item.level } },
          el('span', { class: 'log-time', text: item.time }),
          el('span', { class: 'log-chan', text: item.channel }),
          el('span', { class: 'log-msg', text: item.detail ? `${item.summary} · ${item.detail}` : item.summary }),
        ),
      );
    }
    host.appendChild(frag);
  }

  /* ------------------------------------------------------------------------ */
  /* Oscilloscope Chart                                                       */
  /* ------------------------------------------------------------------------ */

  const osc = createOscilloscopeChart(els.oscCanvas, (sample) => {
    if (!els.oscHover) return;
    if (!sample) {
      els.oscHover.textContent = '悬停波形查看精确采样点';
      return;
    }
    els.oscHover.textContent = `${sample.timeLabel} · HP ${fmtNum(sample.health, 1)} · O2 ${fmtNum(sample.oxygen, 0)} · Y ${fmtNum(sample.altitude, 1)} · |V| ${fmtNum(sample.speed, 3)} · 敌对 ${fmtInt(sample.hostiles)}`;
  });

  if (els.oscLegend) {
    for (const ch of osc.CHANNELS) {
      const btn = el(
        'button',
        {
          type: 'button',
          class: 'osc-ch-btn is-on',
          dataset: { channel: ch.key },
          'aria-pressed': 'true',
          on: {
            click: () => {
              const next = btn.getAttribute('aria-pressed') !== 'true';
              btn.setAttribute('aria-pressed', String(next));
              btn.classList.toggle('is-on', next);
              osc.setChannelVisible(ch.key, next);
            },
          },
        },
        el('span', { class: 'osc-swatch', style: `background:${ch.color}` }),
        el('span', { text: ch.label }),
      );
      els.oscLegend.appendChild(btn);
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Tabs & Collapsible Controls                                              */
  /* ------------------------------------------------------------------------ */

  function setDockTab(tabId) {
    state.activeDockTab = tabId;
    for (const btn of els.dockTabs) {
      const active = btn.dataset.dockTab === tabId;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const panel of els.dockPanels) {
      panel.hidden = panel.dataset.dockPanel !== tabId;
    }
    if (tabId === 'oscilloscope') {
      requestAnimationFrame(() => osc.redraw());
    }
    if (tabId === 'drone') {
      refreshDronePip();
    }
  }

  for (const btn of els.dockTabs) {
    btn.addEventListener('click', () => {
      if (state.dockCollapsed) setDockCollapsed(false);
      setDockTab(btn.dataset.dockTab || 'oscilloscope');
    });
  }

  function setDockCollapsed(collapsed) {
    state.dockCollapsed = collapsed;
    if (els.dock) els.dock.classList.toggle('is-collapsed', collapsed);
    if (els.dockToggle) {
      els.dockToggle.textContent = collapsed ? '展开遥测舱' : '收起';
      els.dockToggle.setAttribute('aria-expanded', String(!collapsed));
    }
    if (!collapsed && state.activeDockTab === 'oscilloscope') {
      requestAnimationFrame(() => osc.redraw());
    }
  }

  if (els.dockToggle) {
    els.dockToggle.addEventListener('click', () => setDockCollapsed(!state.dockCollapsed));
  }

  function setSideTab(tabId) {
    state.activeSideTab = tabId;
    for (const btn of els.sideTabs) {
      const active = btn.dataset.sideTab === tabId;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const panel of els.sidePanels) {
      panel.hidden = panel.dataset.sidePanel !== tabId;
    }
    if (tabId === 'context') void loadContextPack();
    if (tabId === 'presets') void loadPresets();
    if (tabId === 'zones') void loadZones();
  }

  for (const btn of els.sideTabs) {
    btn.addEventListener('click', () => setSideTab(btn.dataset.sideTab || 'detail'));
  }

  // Auto-open Hotspots detail tab when user clicks any marker on the 2D map
  const markersHost = root.querySelector('[data-map-role="markers"]');
  if (markersHost) {
    markersHost.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.closest('.map-marker')) {
        setSideTab('detail');
      }
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Render Status & Telemetry Panels                                         */
  /* ------------------------------------------------------------------------ */

  function detectTransitions(statusResult) {
    const prev = state.prevSnapshot;
    const s = statusResult?.state ?? null;
    const next = {
      connected: Boolean(statusResult?.connected),
      inWorld: Boolean(statusResult?.inWorld),
      dimension: s?.dimension ?? null,
      health: typeof s?.health === 'number' ? Math.round(s.health * 10) / 10 : null,
      oxygen: typeof s?.oxygen === 'number' ? s.oxygen : null,
      inWater: Boolean(s?.inWater),
      playerNames: Array.isArray(s?.players) ? s.players.map((p) => p.name).sort() : [],
      hostileCount: Array.isArray(s?.observedHostiles) ? s.observedHostiles.length : 0,
      parseErrors: s?.protocolDiagnostics?.totalParseErrors ?? 0,
    };

    if (prev !== null) {
      if (prev.connected !== next.connected) {
        pushLog(
          'SESSION',
          next.connected ? 'ok' : 'warn',
          next.connected ? `会话已连接 (${statusResult.username ?? 'bot'})` : '会话已断开',
          statusResult.host ? `${statusResult.host}:${statusResult.port}` : '',
        );
      }
      if (prev.dimension !== next.dimension && next.dimension) {
        pushLog('WORLD', 'info', `维度切换: ${prev.dimension ?? 'none'} → ${next.dimension}`);
      }
      if (prev.health !== null && next.health !== null && Math.abs(prev.health - next.health) >= 0.5) {
        const delta = next.health - prev.health;
        pushLog(
          'VITALS',
          delta < 0 ? 'warn' : 'ok',
          `生命值变化 ${delta > 0 ? '+' : ''}${delta.toFixed(1)} HP`,
          `当前 ${next.health.toFixed(1)} / 20`,
        );
      }
      if (!prev.inWater && next.inWater) {
        pushLog('VITALS', 'warn', '检测到入水状态', `O2 ${next.oxygen ?? '—'}`);
      } else if (prev.inWater && !next.inWater) {
        pushLog('VITALS', 'info', '已离开水域');
      }
      if (prev.parseErrors < next.parseErrors) {
        pushLog('PROTO', 'error', `协议解析错误增加至 ${next.parseErrors}`);
      }
      const prevSet = new Set(prev.playerNames);
      const nextSet = new Set(next.playerNames);
      for (const name of next.playerNames) {
        if (!prevSet.has(name)) pushLog('ROSTER', 'info', `玩家进入视野/列表: ${name}`);
      }
      for (const name of prev.playerNames) {
        if (!nextSet.has(name)) pushLog('ROSTER', 'muted', `玩家离开列表: ${name}`);
      }
    } else if (next.connected) {
      pushLog(
        'SESSION',
        'ok',
        `遥测链路已锁定 ${statusResult.username ?? 'Agent'}`,
        `${statusResult.host ?? ''}:${statusResult.port ?? ''} · ${statusResult.mode ?? ''}`,
      );
    }

    state.prevSnapshot = next;
  }

  function renderStatus(result) {
    state.lastStatus = result;
    const connected = Boolean(result?.connected);
    const inWorld = Boolean(result?.inWorld);
    const s = result?.state ?? null;

    if (result?.connectedAt) {
      const parsed = Date.parse(result.connectedAt);
      state.connectedAtMs = Number.isNaN(parsed) ? null : parsed;
    } else {
      state.connectedAtMs = null;
    }

    // Top bar callsign & link state
    const callsign = result?.username
      ? `${result.username} · ${result.host ?? ''}:${result.port ?? ''}`
      : '未连接游戏会话';
    setText(els.callsign, callsign);

    if (els.sessionLinkState) {
      const modeText = connected
        ? (inWorld ? '● 在轨运行' : '▲ 握手中')
        : '○ 待命离线';
      els.sessionLinkState.textContent = modeText;
      els.sessionLinkState.dataset.tone = connected ? (inWorld ? 'ok' : 'warn') : 'muted';
    }
    if (els.sessionModalBtn) {
      els.sessionModalBtn.textContent = connected ? '会话管理' : '连接服务器';
    }

    // Attitude & Kinematics
    renderAttitudeCompassSvg(els.attitudeSvg, s);
    setText(els.coordX, fmtNum(s?.position?.x, 2));
    setText(els.coordY, fmtNum(s?.position?.y, 2));
    setText(els.coordZ, fmtNum(s?.position?.z, 2));
    setText(
      els.blockCoord,
      s?.blockPosition ? `(${s.blockPosition.x}, ${s.blockPosition.y}, ${s.blockPosition.z})` : '(—, —, —)',
    );
    const spd = vectorSpeed(s?.velocity);
    setText(els.speedVal, spd !== null ? spd.toFixed(3) : '—');
    setText(
      els.velVec,
      s?.velocity ? `(${fmtNum(s.velocity.x, 2)},${fmtNum(s.velocity.y, 2)},${fmtNum(s.velocity.z, 2)})` : '(—,—,—)',
    );
    setText(els.dimensionVal, s?.dimension ?? result?.identity?.dimension ?? '—');
    setText(els.gamemodeVal, s?.gameMode ?? '—');
    setText(els.navEngineVal, s?.navigation?.engine ?? '—');

    // Bio-Vitals
    const hp = typeof s?.health === 'number' ? s.health : null;
    const hpT = healthTone(hp);
    setText(els.hpVal, hp !== null ? `${hp.toFixed(1)} / 20` : '— / 20');
    if (els.hpState) {
      els.hpState.textContent = hp === null ? '无信号' : hp <= 6 ? '危急' : hp <= 12 ? '偏低' : '正常';
      els.hpState.dataset.tone = hpT;
    }
    updateSegmentedBar(els.hpBar, hp !== null ? hp / 20 : 0, hpT);

    const food = typeof s?.food === 'number' ? s.food : null;
    const foodT = food === null ? 'muted' : food <= 6 ? 'danger' : food <= 12 ? 'warn' : 'ok';
    setText(els.foodVal, food !== null ? `${food} / 20` : '— / 20');
    setText(els.foodSat, `饱和 ${fmtNum(s?.foodSaturation, 1)}`);
    updateSegmentedBar(els.foodBar, food !== null ? food / 20 : 0, foodT);

    const o2 = typeof s?.oxygen === 'number' ? s.oxygen : null;
    const ambientO2 = connected && o2 === null && !s?.inWater;
    const o2T = ambientO2 ? 'accent' : oxygenTone(o2, Boolean(s?.inWater));
    setText(els.o2Val, o2 !== null ? `${o2} / 20` : ambientO2 ? '20 / 20' : '— / 20');
    if (els.o2State) {
      els.o2State.textContent = o2 !== null
        ? (s?.inWater ? '水下消耗' : '充足')
        : ambientO2
          ? '陆地常压'
          : '无信号';
      els.o2State.dataset.tone = o2T;
    }
    updateSegmentedBar(els.o2Bar, o2 !== null ? o2 / 20 : ambientO2 ? 1 : 0, o2T);

    const xp = s?.experience;
    setText(els.xpVal, xp ? `LV ${xp.level}` : 'LV —');
    setText(els.xpPts, xp ? `${xp.points} pts · ${Math.round((xp.progress ?? 0) * 100)}%` : '—');
    updateSegmentedBar(els.xpBar, xp?.progress ?? 0, xp ? 'accent' : 'muted');

    // Held Item
    const held = s?.heldItem;
    if (held) {
      setText(els.heldItemName, held.zhName || held.displayName || held.name);
      setText(els.heldItemMeta, `${held.name} · ×${held.count} · 快捷栏 #${(s.quickBarSlot ?? 0) + 1}`);
    } else {
      setText(els.heldItemName, connected ? '空手' : '—');
      setText(els.heldItemMeta, connected ? `快捷栏 #${(s?.quickBarSlot ?? 0) + 1}` : '未连接');
    }

    // Active Effects
    if (els.effectsList) {
      while (els.effectsList.firstChild) els.effectsList.removeChild(els.effectsList.firstChild);
      const effects = Array.isArray(s?.activeEffects) ? s.activeEffects : [];
      if (effects.length === 0) {
        els.effectsList.appendChild(el('span', { class: 'muted-inline', text: '无激活状态效果' }));
      } else {
        for (const eff of effects.slice(0, 6)) {
          const dur = eff.duration === -1 ? '∞' : `${Math.round((eff.duration ?? 0) / 20)}s`;
          els.effectsList.appendChild(
            el('span', {
              class: 'effect-text',
              text: `${eff.name ?? `effect_${eff.id}`} Lv.${(eff.amplifier ?? 0) + 1} (${dur})`,
            }),
          );
        }
      }
    }

    // Threat / Damage Watch
    if (els.threatBanner) {
      const hostiles = Array.isArray(s?.observedHostiles) ? s.observedHostiles : [];
      const droneHostiles = state.lastDroneFrame?.hostileCount ?? 0;
      const totalHostiles = Math.max(hostiles.length, droneHostiles);
      if (!connected) {
        els.threatBanner.dataset.tone = 'muted';
        els.threatBanner.textContent = '威胁监测待命 · 连接后自动追踪敌对实体与受击事件';
      } else if (s?.dead) {
        els.threatBanner.dataset.tone = 'danger';
        els.threatBanner.textContent = '✖ 角色已阵亡 · 等待重生指令';
      } else if (totalHostiles > 0) {
        els.threatBanner.dataset.tone = 'warn';
        els.threatBanner.textContent = `▲ 近域侦测 ${totalHostiles} 个敌对目标 · 周边实体共 ${fmtInt(s?.entityCount)}`;
      } else {
        els.threatBanner.dataset.tone = 'ok';
        els.threatBanner.textContent = `● 近域安全 · 周边实体 ${fmtInt(s?.entityCount)} · 暂无受击记录`;
      }
    }

    // World Environment & Daylight Cycle
    renderDaylightArcSvg(els.daylightSvg, s?.time, s?.weather);
    setText(
      els.worldDay,
      s?.time ? `第 ${s.time.day} 天 · ${s.time.timeOfDay} ticks · ${s.time.isDay ? '白昼' : '黑夜'}` : '世界时钟未同步',
    );
    const weatherText = !s?.weather
      ? '—'
      : s.weather.thunderState > 0
        ? '雷暴'
        : s.weather.isRaining
          ? '降雨'
          : '晴朗';
    const viewSim = s?.game ? `视距 ${s.game.serverViewDistance ?? '—'}ch / 模拟 ${s.game.simulationDistance ?? '—'}ch` : '';
    setText(els.worldWeather, viewSim ? `${weatherText} · ${viewSim}` : weatherText);

    // Protocol Diagnostics
    const diag = s?.protocolDiagnostics;
    const digest = result?.decision?.probeDigest;
    setText(
      els.protoServer,
      s?.game?.serverBrand
        ? `${s.game.serverBrand} ${s.version ?? ''} (proto ${s.protocolVersion ?? '—'}) · ${result.mode ?? ''}`
        : connected ? (result.mode ?? '—') : '未连接',
    );
    setText(els.protoChunks, fmtInt(diag?.mapChunks));
    setText(els.protoBatches, fmtInt(diag?.chunkBatchFinished));
    setText(els.protoKeepalive, fmtInt(diag?.keepAlives));
    setText(els.protoErrors, fmtInt(diag?.totalParseErrors));
    if (els.protoErrors) {
      els.protoErrors.dataset.tone = (diag?.totalParseErrors ?? 0) > 0 ? 'danger' : 'ok';
    }
    setText(els.protoBypass, fmtInt(s?.recipeBypass?.skippedPackets));
    setText(
      els.protoPing,
      typeof digest?.pingLatencyMs === 'number' ? `${digest.pingLatencyMs} ms` : '—',
    );

    // Modded Registry Counts
    const reg = s?.moddedRegistry;
    const c = reg?.counts;
    setText(els.regMods, c ? `${fmtInt(c.loadedMods)} (${fmtInt(c.mods)})` : '—');
    setText(els.regBlocks, fmtInt(c?.blocks));
    setText(els.regItems, fmtInt(c?.items));
    setText(els.regRecipes, fmtInt(c?.craftingRecipes));
    setText(els.regEntities, fmtInt(c?.entities));
    setText(els.regGuides, fmtInt(c?.guides));

    if (els.modListWrap) {
      while (els.modListWrap.firstChild) els.modListWrap.removeChild(els.modListWrap.firstChild);
      const mods = Array.isArray(reg?.mods) ? reg.mods : [];
      if (mods.length === 0) {
        els.modListWrap.appendChild(el('span', { class: 'muted-inline', text: '无扩展模组目录' }));
      } else {
        els.modListWrap.appendChild(el('span', { class: 'mod-list-text', text: mods.join(' · ') }));
      }
    }

    // Roster & Capability Matrix (Bottom Dock Tab 4)
    renderRosterAndCapabilities(s);

    // Record live time-series sample when connected
    if (connected && s) {
      const hostilesFromState = Array.isArray(s.observedHostiles) ? s.observedHostiles.length : 0;
      const hostiles = Math.max(hostilesFromState, state.lastDroneFrame?.hostileCount ?? 0);
      state.samples.push({
        at: Date.now(),
        timeLabel: fmtTime(new Date()),
        health: typeof s.health === 'number' ? s.health : null,
        oxygen: typeof s.oxygen === 'number' ? s.oxygen : null,
        altitude: typeof s.position?.y === 'number' ? s.position.y : null,
        speed: spd,
        hostiles,
      });
      if (state.samples.length > MAX_SAMPLES) {
        state.samples.splice(0, state.samples.length - MAX_SAMPLES);
      }
      osc.setSamples(state.samples);
      setText(
        els.oscStats,
        `采样 ${state.samples.length}/${MAX_SAMPLES} · 周期 ${state.pollIntervalMs > 0 ? `${state.pollIntervalMs / 1000}s` : '暂停'} · 实体 ${fmtInt(s.entityCount)} · 区块 ${fmtInt(diag?.mapChunks)}`,
      );
    }

    detectTransitions(result);

    // Auto-load presets once scope appears
    if (result?.scopeKey && state.presetsLoadedForScope !== result.scopeKey && state.activeSideTab === 'presets') {
      void loadPresets();
    }
  }

  function renderRosterAndCapabilities(s) {
    if (els.rosterList) {
      while (els.rosterList.firstChild) els.rosterList.removeChild(els.rosterList.firstChild);
      const players = Array.isArray(s?.players) ? s.players : [];
      setText(els.rosterCount, `${players.length} 人在线`);
      if (players.length === 0) {
        els.rosterList.appendChild(el('div', { class: 'empty-hint', text: '暂无在线玩家数据' }));
      } else {
        for (const p of players) {
          const isSelf = p.name === s?.playerName;
          const pingTone = p.ping <= 60 ? 'ok' : p.ping <= 150 ? 'warn' : 'danger';
          els.rosterList.appendChild(
            el(
              'div',
              { class: 'roster-row' },
              el('span', { class: 'roster-name', text: isSelf ? `${p.name} (本机)` : p.name }),
              el('span', {
                class: 'roster-ping',
                dataset: { tone: pingTone },
                text: `${p.ping ?? 0} ms`,
              }),
            ),
          );
        }
      }
    }

    if (els.capGrid) {
      while (els.capGrid.firstChild) els.capGrid.removeChild(els.capGrid.firstChild);
      const caps = s?.capabilities && typeof s.capabilities === 'object' ? s.capabilities : null;
      if (!caps) {
        setText(els.capSummary, '等待能力矩阵…');
        els.capGrid.appendChild(el('div', { class: 'empty-hint', text: '连接会话后显示后端 GO/NO-GO 能力自检' }));
        return;
      }
      const entries = Object.entries(caps).filter(([, v]) => typeof v === 'boolean');
      const goCount = entries.filter(([, v]) => v === true).length;
      setText(els.capSummary, `GO ${goCount} / ${entries.length} · 导航 ${caps.navigationEngine ?? '—'}`);
      const frag = document.createDocumentFragment();
      for (const [name, enabled] of entries) {
        frag.appendChild(
          el(
            'div',
            { class: 'cap-cell', dataset: { state: enabled ? 'go' : 'nogo' } },
            el('span', { class: 'cap-name', text: name }),
            el('span', { class: 'cap-flag', text: enabled ? 'GO' : 'NO' }),
          ),
        );
      }
      els.capGrid.appendChild(frag);
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Companion Layers Status, Posture & Commands                              */
  /* ------------------------------------------------------------------------ */

  function renderPostureButtons(activePosture) {
    if (!els.postureButtons) return;
    while (els.postureButtons.firstChild) els.postureButtons.removeChild(els.postureButtons.firstChild);
    for (const p of POSTURES) {
      const isCurrent = activePosture === p.id;
      els.postureButtons.appendChild(
        el('button', {
          type: 'button',
          class: isCurrent ? 'seg-btn is-active' : 'seg-btn',
          'aria-pressed': String(isCurrent),
          title: `切换姿态为 ${p.id}`,
          text: p.label,
          on: {
            click: () => {
              void applyPosture(p.id);
            },
          },
        }),
      );
    }
  }

  function renderLayersStatus(data) {
    state.lastLayers = data;
    if (!data) return;
    setText(els.layerState, data.state ?? '—');
    if (els.layerState) {
      els.layerState.dataset.tone = (data.state === 'chat_bound' || data.state === 'worker_active') ? 'ok' : 'muted';
    }
    const postureLabel = POSTURES.find((p) => p.id === data.posture)?.label ?? data.posture ?? '—';
    setText(els.layerPosture, postureLabel);
    setText(els.layerPending, fmtInt(data.pendingDirectives ?? 0));
    setText(els.layerReports, fmtInt(data.reportCount ?? 0));
    setText(els.layerWakeups, fmtInt(data.unacknowledgedWakeups ?? 0));
    if (els.layerLatestReport) {
      const rep = data.latestReport;
      els.layerLatestReport.textContent = rep
        ? `[${rep.status ?? 'report'}] ${rep.summary ?? ''}`
        : '暂无 Worker 执行回报';
    }
    renderPostureButtons(data.posture ?? 'companion');
  }

  async function applyPosture(posture) {
    setText(els.cmdFeedback, `正在切换姿态 → ${posture}…`);
    try {
      const res = await fetchJson('/api/layers/posture', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ posture }),
      });
      if (!res.ok) {
        setText(els.cmdFeedback, `姿态切换失败: ${res.body?.error?.message ?? `HTTP ${res.status}`}`);
        return;
      }
      setText(els.cmdFeedback, `姿态已更新为 ${posture}`);
      pushLog('LAYER', 'ok', `姿态切换为 ${posture}`);
      void pollOnce();
    } catch (err) {
      setText(els.cmdFeedback, `姿态切换异常: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (els.cmdForm) {
    els.cmdForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const text = els.cmdInput?.value.trim() ?? '';
      if (!text) {
        setText(els.cmdFeedback, '请输入指令或游戏内消息内容');
        return;
      }
      const target = els.cmdTarget?.value ?? 'directive';
      const mode = els.cmdMode?.value ?? 'steer';
      setText(els.cmdFeedback, target === 'chat' ? '发送游戏内聊天中…' : '投递 Worker 指令中…');
      try {
        let res;
        if (target === 'chat') {
          res = await fetchJson('/api/tool', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-mc-audience': 'chat' },
            body: JSON.stringify({ tool: 'mc_chat', args: { message: text } }),
          });
        } else {
          res = await fetchJson('/api/layers/directives', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text, mode, urgency: 'normal', source: 'api' }),
          });
        }
        if (!res.ok) {
          setText(els.cmdFeedback, `发送失败: ${res.body?.error?.message ?? `HTTP ${res.status}`}`);
          pushLog('CMD', 'error', '指令发送失败', res.body?.error?.message ?? '');
          return;
        }
        if (els.cmdInput) els.cmdInput.value = '';
        setText(els.cmdFeedback, target === 'chat' ? `已发送聊天: ${text}` : `已入队指令 (${mode})`);
        pushLog('CMD', 'ok', target === 'chat' ? `发送游戏聊天: ${text}` : `投递指令 [${mode}]: ${text}`);
        void pollOnce();
      } catch (err) {
        setText(els.cmdFeedback, `请求异常: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  if (els.cmdTarget && els.cmdMode) {
    const syncCmdMode = () => {
      els.cmdMode.hidden = els.cmdTarget.value === 'chat';
    };
    els.cmdTarget.addEventListener('change', syncCmdMode);
    syncCmdMode();
  }

  if (els.stopWorkerBtn) {
    els.stopWorkerBtn.addEventListener('click', async () => {
      setText(els.cmdFeedback, '正在发送停止 Worker 信号…');
      try {
        const res = await fetchJson('/api/layers/worker/stop', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reason: 'owner_request' }),
        });
        if (!res.ok) {
          setText(els.cmdFeedback, `停止失败: ${res.body?.error?.message ?? `HTTP ${res.status}`}`);
          return;
        }
        setText(els.cmdFeedback, '已发送 Worker 停止信号');
        pushLog('LAYER', 'warn', '已请求停止 Worker 任务');
        void pollOnce();
      } catch (err) {
        setText(els.cmdFeedback, `请求异常: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Context Pack & Presets Inspector                                         */
  /* ------------------------------------------------------------------------ */

  async function loadContextPack() {
    const host = els.contextList;
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    host.appendChild(el('div', { class: 'empty-hint', text: '正在拉取上下文包…' }));
    const aud = els.contextAudience?.value ?? state.contextAudience;
    state.contextAudience = aud;
    try {
      const res = await fetchJson(`/api/context/pack?audience=${encodeURIComponent(aud)}`);
      while (host.firstChild) host.removeChild(host.firstChild);
      if (!res.ok) {
        host.appendChild(el('div', { class: 'empty-hint', text: res.body?.error?.message ?? '当前无可用上下文包（请先连接游戏会话）' }));
        return;
      }
      const items = res.body?.packet?.items ?? [];
      if (items.length === 0) {
        host.appendChild(el('div', { class: 'empty-hint', text: '上下文包为空' }));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const item of items.slice(0, 24)) {
        const conf = typeof item.provenance?.confidence === 'number'
          ? `${Math.round(item.provenance.confidence * 100)}%`
          : '—';
        frag.appendChild(
          el(
            'div',
            { class: 'ctx-item' },
            el(
              'div',
              { class: 'ctx-item-head' },
              el('span', { class: 'ctx-kind', text: `${item.kind ?? 'item'} · P${item.priority ?? 0}` }),
              el('span', { class: 'ctx-meta', text: `${item.provenance?.source ?? 'system'} · ${conf}` }),
            ),
            el('div', { class: 'ctx-summary', text: item.summary ?? item.id ?? '' }),
          ),
        );
      }
      host.appendChild(frag);
    } catch (err) {
      while (host.firstChild) host.removeChild(host.firstChild);
      host.appendChild(el('div', { class: 'empty-hint', text: `读取失败: ${err instanceof Error ? err.message : String(err)}` }));
    }
  }

  if (els.contextAudience) {
    els.contextAudience.addEventListener('change', () => void loadContextPack());
  }
  if (els.contextRefreshBtn) {
    els.contextRefreshBtn.addEventListener('click', () => void loadContextPack());
  }

  let cachedPresets = [];

  function renderPresetsList() {
    const host = els.presetsList;
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    const term = (els.presetsSearch?.value ?? '').trim().toLowerCase();
    const list = term === ''
      ? cachedPresets
      : cachedPresets.filter((item) => {
          const m = item.manifest ?? item;
          return `${m.name ?? ''} ${m.category ?? ''} ${m.description ?? ''}`.toLowerCase().includes(term);
        });
    setText(els.presetsCount, `${list.length} / ${cachedPresets.length}`);
    if (list.length === 0) {
      host.appendChild(el('div', { class: 'empty-hint', text: cachedPresets.length === 0 ? '暂无预设数据（连接会话后加载）' : '无匹配预设' }));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const item of list.slice(0, 40)) {
      const m = item.manifest ?? item;
      frag.appendChild(
        el(
          'div',
          { class: 'preset-row' },
          el(
            'div',
            { class: 'preset-head' },
            el('span', { class: 'preset-name', text: m.name ?? m.id ?? 'unnamed' }),
            el('span', { class: 'preset-cat', text: `${m.category ?? 'general'} · v${m.version ?? 1}` }),
          ),
          el('div', { class: 'preset-desc', text: m.description ?? '' }),
        ),
      );
    }
    host.appendChild(frag);
  }

  async function loadPresets() {
    const host = els.presetsList;
    if (!host) return;
    try {
      const res = await fetchJson('/api/presets');
      if (!res.ok) {
        cachedPresets = [];
        renderPresetsList();
        return;
      }
      cachedPresets = Array.isArray(res.body?.presets) ? res.body.presets : [];
      state.presetsLoadedForScope = res.body?.scopeKey ?? null;
      renderPresetsList();
    } catch {
      cachedPresets = [];
      renderPresetsList();
    }
  }

  if (els.presetsSearch) {
    els.presetsSearch.addEventListener('input', renderPresetsList);
  }

  /* ------------------------------------------------------------------------ */
  /* Active & Passive Zone Marking Panel                                      */
  /* ------------------------------------------------------------------------ */

  const ZONE_KIND_LABELS = {
    public_building: '公共建筑',
    mine: '矿区',
    player_build: '玩家建筑',
    base: '基地',
    farm: '农田',
    protected: '保护区',
  };

  function currentMapScopeParam() {
    const sel = root.querySelector('[data-map-role="scope-select"]');
    const val = sel && typeof sel.value === 'string' ? sel.value.trim() : '';
    return val ? `?scopeKey=${encodeURIComponent(val)}` : '';
  }

  function renderZonesList(zones) {
    const host = els.zoneList;
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    setText(els.zoneCount, `${zones.length} 个区域`);
    if (zones.length === 0) {
      host.appendChild(el('div', { class: 'empty-hint', text: '暂无标记区域（可填写表单主动标记，或点击“扫描附近建筑”被动发现）' }));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const z of zones) {
      const originLabel = z.origin === 'passive' ? '被动发现' : '主动标记';
      const kindLabel = ZONE_KIND_LABELS[z.kind] ?? z.kind;
      const b = z.bounds;
      const coordText = b && b.min && b.max
        ? `(${b.min.x},${b.min.y},${b.min.z}) → (${b.max.x},${b.max.y},${b.max.z})`
        : z.centroid
          ? `(${z.centroid.x},${z.centroid.y},${z.centroid.z})`
          : '—';
      const extraParts = [];
      if (typeof z.bufferRadius === 'number' && z.bufferRadius > 0) extraParts.push(`禁采缓冲 ${z.bufferRadius} 格`);
      if (z.mineShaft) extraParts.push(`矿井 Y=${z.mineShaft.currentY}→${z.mineShaft.targetY} (${z.mineShaft.stepsDug}步)`);
      if (z.policySummary) extraParts.push(z.policySummary);

      const actionRow = el('div', { class: 'mc-zone-card-actions' });
      if (z.origin === 'passive' || z.kind === 'player_build') {
        const promoteBtn = el('button', { type: 'button', class: 'btn btn-xs', text: '转为公共建筑' });
        promoteBtn.addEventListener('click', async () => {
          setText(els.zoneFeedback, `正在将「${z.label}」设为公共建筑…`);
          try {
            const res = await fetchJson(`/api/map/zones${currentMapScopeParam()}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ zoneId: z.id, kind: 'public_building', label: z.label }),
            });
            if (res.ok) {
              setText(els.zoneFeedback, `已将「${z.label}」标记为公共建筑`);
              await loadZones();
              root.querySelector('[data-map-role="refresh-button"]')?.click();
            } else {
              setText(els.zoneFeedback, `操作失败: ${res.body?.error?.message ?? `HTTP ${res.status}`}`);
            }
          } catch (err) {
            setText(els.zoneFeedback, `操作异常: ${err instanceof Error ? err.message : String(err)}`);
          }
        });
        actionRow.appendChild(promoteBtn);
      }
      const delBtn = el('button', { type: 'button', class: 'btn btn-xs btn-danger', text: '删除' });
      delBtn.addEventListener('click', async () => {
        setText(els.zoneFeedback, `正在删除「${z.label}」…`);
        try {
          const res = await fetchJson(`/api/map/zones/${encodeURIComponent(z.id)}${currentMapScopeParam()}`, { method: 'DELETE' });
          if (res.ok) {
            setText(els.zoneFeedback, `已删除区域「${z.label}」`);
            await loadZones();
            root.querySelector('[data-map-role="refresh-button"]')?.click();
          } else {
            setText(els.zoneFeedback, `删除失败: ${res.body?.error?.message ?? `HTTP ${res.status}`}`);
          }
        } catch (err) {
          setText(els.zoneFeedback, `删除异常: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
      actionRow.appendChild(delBtn);

      frag.appendChild(
        el(
          'div',
          { class: `mc-zone-card mc-zone-kind-${z.kind}` },
          el(
            'div',
            { class: 'mc-zone-card-head' },
            el('span', { class: 'mc-zone-card-title', text: z.label ?? z.id }),
            el('span', { class: 'mc-zone-badge', text: `${originLabel} · ${kindLabel}` }),
          ),
          el('div', { class: 'mc-zone-card-meta', text: coordText }),
          el('div', { class: 'mc-zone-card-policy', text: extraParts.join(' · ') }),
          actionRow,
        ),
      );
    }
    host.appendChild(frag);
  }

  async function loadZones() {
    if (!els.zoneList) return;
    try {
      const res = await fetchJson(`/api/map/zones${currentMapScopeParam()}`);
      if (!res.ok) {
        renderZonesList([]);
        return;
      }
      const zones = Array.isArray(res.body?.zones) ? res.body.zones : [];
      renderZonesList(zones);
    } catch {
      renderZonesList([]);
    }
  }

  if (els.zoneFillPos) {
    els.zoneFillPos.addEventListener('click', () => {
      const pos = state.lastStatus?.position ?? state.lastStatus?.state?.position;
      if (!pos || !Number.isFinite(Number(pos.x))) {
        setText(els.zoneFeedback, '尚未获取到角色实时坐标');
        return;
      }
      if (els.zoneX) els.zoneX.value = String(Math.floor(Number(pos.x)));
      if (els.zoneY) els.zoneY.value = String(Math.floor(Number(pos.y)));
      if (els.zoneZ) els.zoneZ.value = String(Math.floor(Number(pos.z)));
      setText(els.zoneFeedback, `已填入当前坐标 (${Math.floor(Number(pos.x))}, ${Math.floor(Number(pos.y))}, ${Math.floor(Number(pos.z))})`);
    });
  }

  if (els.zoneForm) {
    els.zoneForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const kind = els.zoneKind?.value ?? 'public_building';
      const label = els.zoneLabel?.value.trim() ?? '';
      const rawX = els.zoneX?.value.trim() ?? '';
      const rawY = els.zoneY?.value.trim() ?? '';
      const rawZ = els.zoneZ?.value.trim() ?? '';
      const pos = state.lastStatus?.position ?? state.lastStatus?.state?.position;
      const x = rawX !== '' ? Number(rawX) : (pos ? Math.floor(Number(pos.x)) : Number.NaN);
      const y = rawY !== '' ? Number(rawY) : (pos ? Math.floor(Number(pos.y)) : Number.NaN);
      const z = rawZ !== '' ? Number(rawZ) : (pos ? Math.floor(Number(pos.z)) : Number.NaN);
      if (![x, y, z].every(Number.isFinite)) {
        setText(els.zoneFeedback, '请填写坐标 X/Y/Z，或连接游戏后点击“当前坐标”');
        return;
      }
      const radius = Number(els.zoneRadius?.value ?? 8);
      const rawBuf = els.zoneBuffer?.value.trim() ?? '';
      const bufferRadius = rawBuf !== '' ? Number(rawBuf) : undefined;
      setText(els.zoneFeedback, '正在保存区域标记…');
      try {
        const res = await fetchJson(`/api/map/zones${currentMapScopeParam()}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind,
            ...(label !== '' ? { label } : {}),
            center: { x, y, z },
            radius: Number.isFinite(radius) && radius >= 1 ? radius : 8,
            ...(bufferRadius !== undefined && Number.isFinite(bufferRadius) ? { bufferRadius } : {}),
          }),
        });
        if (!res.ok) {
          setText(els.zoneFeedback, `标记失败: ${res.body?.error?.message ?? `HTTP ${res.status}`}`);
          return;
        }
        setText(els.zoneFeedback, `已标记「${res.body?.zone?.label ?? label}」`);
        if (els.zoneLabel) els.zoneLabel.value = '';
        await loadZones();
        root.querySelector('[data-map-role="refresh-button"]')?.click();
      } catch (err) {
        setText(els.zoneFeedback, `标记异常: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  if (els.zoneScanBtn) {
    els.zoneScanBtn.addEventListener('click', async () => {
      setText(els.zoneFeedback, '正在扫描附近玩家建筑…');
      try {
        const res = await fetchJson(`/api/map/zones/scan${currentMapScopeParam()}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ radius: 18 }),
        });
        if (!res.ok) {
          setText(els.zoneFeedback, `扫描失败: ${res.body?.error?.message ?? `HTTP ${res.status}`}`);
          return;
        }
        setText(els.zoneFeedback, `扫描完成：新增 ${res.body?.createdCount ?? 0} 个，更新 ${res.body?.updatedCount ?? 0} 个，共 ${res.body?.totalZones ?? 0} 个区域`);
        await loadZones();
        root.querySelector('[data-map-role="refresh-button"]')?.click();
      } catch (err) {
        setText(els.zoneFeedback, `扫描异常: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  if (els.zoneRefreshBtn) {
    els.zoneRefreshBtn.addEventListener('click', () => void loadZones());
  }

  /* ------------------------------------------------------------------------ */
  /* Live 3D Drone Picture-in-Picture                                         */
  /* ------------------------------------------------------------------------ */

  function refreshDronePip() {
    if (!els.dronePipImg) return;
    const connected = Boolean(state.lastStatus?.connected);
    if (!connected) {
      setText(els.dronePipMeta, '未连接游戏会话 · 暂无 3D 无人机画面');
      els.dronePipImg.hidden = true;
      return;
    }
    els.dronePipImg.hidden = false;
    const qs = new URLSearchParams({
      mode: state.droneMode,
      yaw: '45',
      pitch: '32',
      radius: '12',
      _t: String(Date.now()),
    });
    els.dronePipImg.src = `/api/drone/image?${qs.toString()}`;
    const f = state.lastDroneFrame;
    setText(
      els.dronePipMeta,
      f
        ? `帧 #${f.index + 1} · 体素 ${fmtInt(f.voxelCount)} · 实体 ${fmtInt(f.entityCount)} · 敌对 ${fmtInt(f.hostileCount)} · ${state.droneMode === 'quad' ? '四视图' : '单机位'}`
        : `实时渲染 (${state.droneMode === 'quad' ? '四视图' : '单机位'})`,
    );
  }

  if (els.dronePipModeBtn) {
    els.dronePipModeBtn.addEventListener('click', () => {
      state.droneMode = state.droneMode === 'single' ? 'quad' : 'single';
      els.dronePipModeBtn.textContent = state.droneMode === 'single' ? '切四视图' : '切单机位';
      refreshDronePip();
    });
  }
  if (els.dronePipRefreshBtn) {
    els.dronePipRefreshBtn.addEventListener('click', refreshDronePip);
  }
  if (els.dronePipSnapBtn) {
    els.dronePipSnapBtn.addEventListener('click', async () => {
      try {
        const res = await fetchJson('/api/drone/snapshot?radius=14', { method: 'POST' });
        if (res.ok) {
          pushLog('DRONE', 'ok', `已抓拍 3D 历史帧 #${(res.body?.frame?.index ?? 0) + 1}`);
          refreshDronePip();
        } else {
          pushLog('DRONE', 'warn', '抓拍失败', res.body?.error?.message ?? '');
        }
      } catch (err) {
        pushLog('DRONE', 'error', '抓拍请求异常', err instanceof Error ? err.message : String(err));
      }
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Session Connect / Disconnect Dialog                                      */
  /* ------------------------------------------------------------------------ */

  if (els.sessionModalBtn && els.sessionDialog) {
    els.sessionModalBtn.addEventListener('click', () => {
      if (state.lastStatus?.host && els.sessionHost && !els.sessionHost.value) {
        els.sessionHost.value = state.lastStatus.host;
      }
      if (state.lastStatus?.port && els.sessionPort && !els.sessionPort.value) {
        els.sessionPort.value = String(state.lastStatus.port);
      }
      if (state.lastStatus?.username && els.sessionUser && !els.sessionUser.value) {
        els.sessionUser.value = state.lastStatus.username;
      }
      if (els.sessionDisconnectBtn) {
        els.sessionDisconnectBtn.disabled = !state.lastStatus?.connected;
      }
      setText(els.sessionDialogMsg, '');
      els.sessionDialog.showModal();
    });
  }

  if (els.sessionDialogClose && els.sessionDialog) {
    els.sessionDialogClose.addEventListener('click', () => els.sessionDialog.close());
  }

  if (els.sessionForm) {
    els.sessionForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const host = els.sessionHost?.value.trim() ?? '';
      const port = Number(els.sessionPort?.value ?? 25565);
      const username = els.sessionUser?.value.trim() ?? '';
      const auth = els.sessionAuth?.value ?? 'offline';
      if (!host) {
        setText(els.sessionDialogMsg, '请填写服务器地址');
        return;
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        setText(els.sessionDialogMsg, '端口必须是 1-65535 的整数');
        return;
      }
      if (els.sessionConnectSubmit) els.sessionConnectSubmit.disabled = true;
      setText(els.sessionDialogMsg, `正在连接 ${host}:${port}…`);
      try {
        const res = await fetchJson('/api/tool', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-mc-audience': 'admin' },
          body: JSON.stringify({
            tool: 'mc_connect',
            args: {
              host,
              port,
              ...(username ? { username } : {}),
              auth,
            },
          }),
        });
        if (!res.ok) {
          setText(els.sessionDialogMsg, `连接失败: ${res.body?.error?.message ?? `HTTP ${res.status}`}`);
          return;
        }
        setText(els.sessionDialogMsg, '连接成功，正在同步世界数据…');
        pushLog('SESSION', 'ok', `手动连接成功: ${host}:${port}`, username || 'default');
        await fetch('/api/map/refresh', { method: 'POST' }).catch(() => undefined);
        await pollOnce();
        root.querySelector('[data-map-role="refresh-button"]')?.click();
        els.sessionDialog?.close();
      } catch (err) {
        setText(els.sessionDialogMsg, `连接异常: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (els.sessionConnectSubmit) els.sessionConnectSubmit.disabled = false;
      }
    });
  }

  if (els.sessionDisconnectBtn) {
    els.sessionDisconnectBtn.addEventListener('click', async () => {
      els.sessionDisconnectBtn.disabled = true;
      setText(els.sessionDialogMsg, '正在断开当前会话…');
      try {
        const res = await fetchJson('/api/tool', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-mc-audience': 'admin' },
          body: JSON.stringify({ tool: 'mc_disconnect', args: {} }),
        });
        if (!res.ok) {
          setText(els.sessionDialogMsg, `断开失败: ${res.body?.error?.message ?? `HTTP ${res.status}`}`);
          els.sessionDisconnectBtn.disabled = false;
          return;
        }
        setText(els.sessionDialogMsg, '已断开会话');
        pushLog('SESSION', 'warn', '已手动断开游戏会话');
        await pollOnce();
        els.sessionDialog?.close();
      } catch (err) {
        setText(els.sessionDialogMsg, `断开异常: ${err instanceof Error ? err.message : String(err)}`);
        els.sessionDisconnectBtn.disabled = false;
      }
    });
  }

  /* ------------------------------------------------------------------------ */
  /* SSE Live Event Stream (`/api/layers/stream?audience=plugin`)             */
  /* ------------------------------------------------------------------------ */

  function connectSse() {
    if (typeof EventSource === 'undefined') {
      setText(els.sseStatus, 'SSE 不支持');
      return;
    }
    if (state.sse) state.sse.close();
    const es = new EventSource('/api/layers/stream?audience=plugin');
    state.sse = es;

    es.onopen = () => {
      state.sseConnected = true;
      if (els.sseStatus) {
        els.sseStatus.textContent = '● SSE 实时流已连接';
        els.sseStatus.dataset.tone = 'ok';
      }
    };

    const handleFrame = (eventName, rawData) => {
      let parsed = null;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        parsed = null;
      }
      if (eventName === 'heartbeat' || parsed?.type === 'heartbeat') return;
      const payload = parsed?.payload && typeof parsed.payload === 'object' ? parsed.payload : null;
      const item = payload?.wakeup ?? payload?.directive ?? payload?.report ?? null;
      const summary = parsed?.event ?? parsed?.summary ?? parsed?.type ?? eventName;
      const detail = item?.summary ?? item?.text ?? item?.kind ?? item?.status ?? parsed?.text ?? parsed?.message ?? parsed?.status ?? '';
      pushLog('SSE', 'info', String(summary), typeof detail === 'string' ? detail.slice(0, 120) : '');
    };

    es.onmessage = (ev) => handleFrame('message', ev.data);
    for (const evType of ['ready', 'layer_state', 'directive', 'report', 'wakeup', 'posture', 'status', 'event']) {
      es.addEventListener(evType, (ev) => handleFrame(evType, ev.data));
    }

    es.onerror = () => {
      state.sseConnected = false;
      if (els.sseStatus) {
        els.sseStatus.textContent = '▲ SSE 重连中…';
        els.sseStatus.dataset.tone = 'warn';
      }
    };
  }

  if (els.logFilter) {
    els.logFilter.addEventListener('change', () => {
      state.logFilter = els.logFilter.value;
      renderEventLog();
    });
  }
  if (els.logPauseBtn) {
    els.logPauseBtn.addEventListener('click', () => {
      state.ssePaused = !state.ssePaused;
      els.logPauseBtn.textContent = state.ssePaused ? '恢复滚动' : '暂停';
      if (!state.ssePaused) renderEventLog();
    });
  }
  if (els.logClearBtn) {
    els.logClearBtn.addEventListener('click', () => {
      state.logs = [];
      renderEventLog();
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Polling & Clocks                                                         */
  /* ------------------------------------------------------------------------ */

  async function pollOnce() {
    const [statusRes, layersRes, droneRes, healthRes] = await Promise.all([
      fetchJson('/api/status').catch(() => null),
      fetchJson('/api/layers/status').catch(() => null),
      fetchJson('/api/drone/frames').catch(() => null),
      state.serverStartedAtMs === null ? fetchJson('/healthz').catch(() => null) : Promise.resolve(null),
    ]);

    if (healthRes?.ok && typeof healthRes.body?.uptimeMs === 'number') {
      state.serverStartedAtMs = Date.now() - healthRes.body.uptimeMs;
    }

    if (droneRes?.ok && Array.isArray(droneRes.body?.frames) && droneRes.body.frames.length > 0) {
      state.lastDroneFrame = droneRes.body.frames[droneRes.body.frames.length - 1];
    } else if (droneRes?.ok) {
      state.lastDroneFrame = null;
    }

    if (statusRes?.ok) {
      state.lastRttMs = statusRes.rttMs;
      setText(els.rttReadout, `${statusRes.rttMs} ms`);
      renderStatus(statusRes.body?.result ?? null);
    }

    if (layersRes?.ok) {
      renderLayersStatus(layersRes.body);
    }

    if (!state.dockCollapsed && state.activeDockTab === 'drone') {
      refreshDronePip();
    }
  }

  function schedulePoller() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.pollIntervalMs > 0) {
      state.pollTimer = setInterval(() => {
        void pollOnce();
      }, state.pollIntervalMs);
    }
  }

  if (els.pollRate) {
    els.pollRate.addEventListener('change', () => {
      const val = Number(els.pollRate.value);
      state.pollIntervalMs = Number.isFinite(val) ? val : 2000;
      schedulePoller();
      world3d?.setPollInterval(state.pollIntervalMs);
      pushLog('SYS', 'info', state.pollIntervalMs > 0 ? `遥测轮询周期设为 ${state.pollIntervalMs / 1000}s` : '遥测轮询已暂停');
    });
  }

  const mapRefreshBtn = root.querySelector('[data-map-role="refresh-button"]');
  if (mapRefreshBtn) {
    mapRefreshBtn.addEventListener('click', () => {
      world3d?.refresh();
    });
  }

  function tickClocks() {
    const now = Date.now();
    const baseMs = state.connectedAtMs ?? state.serverStartedAtMs;
    setText(els.metClock, baseMs !== null ? fmtDuration(now - baseMs) : 'T+00:00:00');
    setText(els.utcClock, `${fmtTime(new Date(now))} LOC`);
  }

  // Handle window resize & theme switches for Canvas oscilloscope
  const onResize = () => {
    if (!state.dockCollapsed && state.activeDockTab === 'oscilloscope') osc.redraw();
  };
  window.addEventListener('resize', onResize);

  const themeObserver = typeof MutationObserver !== 'undefined'
    ? new MutationObserver(() => {
        if (!state.dockCollapsed && state.activeDockTab === 'oscilloscope') osc.redraw();
      })
    : null;
  themeObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  // Initial boot
  renderPostureButtons('companion');
  renderEventLog();
  tickClocks();
  state.clockTimer = setInterval(tickClocks, 1000);
  void pollOnce();
  schedulePoller();
  connectSse();

  return {
    pollOnce,
    destroy() {
      if (state.pollTimer) clearInterval(state.pollTimer);
      if (state.clockTimer) clearInterval(state.clockTimer);
      if (state.sse) state.sse.close();
      window.removeEventListener('resize', onResize);
      themeObserver?.disconnect();
      world3d?.destroy();
      osc.destroy();
    },
  };
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      initTelemetryConsole();
    });
  } else {
    initTelemetryConsole();
  }
}
