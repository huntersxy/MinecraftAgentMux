window.__ModuleLoader__.load({
  id: '@mc-agent/dsh-companion',
  factory(require) {
    const React = require('react');
    const { useCallback, useEffect, useMemo, useRef, useState } = React;
    const h = React.createElement;

    const NS = 'mcCompanion';
    const PANEL_ID = 'mc-companion';
    /** Host API registered by lib/runtime-manager.js (owner-authenticated). */
    const NETWORK = '/api/mc-companion';

    const EN = {
      'panel.label': 'Minecraft',
      'page.title': 'Minecraft companion',
      'page.subtitle': 'Layer console for MinecraftAgentMux · Chat + Worker via /api/layers/*',
      'page.refresh': 'Refresh',
      'common.loading': 'Loading…',
      'common.retry': 'Retry',
      'common.save': 'Save',
      'common.close': 'Close',
      'common.copy': 'Copy',
      'common.all': 'All',
      'common.start': 'Start',
      'common.stop': 'Stop',
      'common.restart': 'Restart',
      'status.connected': 'Connected',
      'status.offline': 'Offline',
      'status.error': 'Error',
      'layer.title': 'Chat / Worker layers',
      'layer.state': 'Layer state',
      'layer.owner': 'Owner',
      'layer.posture': 'Posture',
      'layer.chat': 'Chat binding (server summary)',
      'layer.chatUnbound': 'unbound',
      'layer.worker': 'Worker task',
      'layer.workerNone': 'No active Worker task',
      'layer.play': 'enabled',
      'layer.pendingDirectives': 'Pending directives',
      'layer.unackedWakeups': 'Unacknowledged wakeups',
      'layer.reportCount': 'Reports',
      'layer.lastActivity': 'Last activity',
      'layer.note': 'The DSH plugin binds the Chat layer via POST /api/layers/chat/bind and updates posture via POST /api/layers/posture; status reflects the server summary.',
      'tabs.overview': 'Overview',
      'tabs.work': 'Directives & reports',
      'tabs.presets': 'Presets',
      'tabs.map': 'Map',
      'context.title': 'Plugin ContextPacket',
      'context.empty': 'No context items yet.',
      'context.truncated': 'truncated',
      'context.kind': 'Kind',
      'context.summary': 'Summary',
      'context.provenance': 'Provenance',
      'reports.title': 'Latest Worker report',
      'reports.none': 'No Worker report yet.',
      'reports.status': 'Status',
      'reports.needsOwner': 'Needs owner input',
      'directives.title': 'Directive mailbox (plugin audience)',
      'directives.empty': 'No directives yet.',
      'directives.id': 'Directive',
      'directives.mode': 'Mode',
      'directives.urgency': 'Urgency',
      'directives.status': 'Status',
      'directives.text': 'Text',
      'directives.rev': 'Rev',
      'directives.pendingHint': 'Pending: {n}',
      'presets.title': 'Presets',
      'presets.empty': 'No presets for this scope.',
      'presets.name': 'Name',
      'presets.category': 'Category',
      'presets.version': 'Version',
      'presets.source': 'Source',
      'presets.description': 'Description',
      'presets.builtin': 'built-in',
      'presets.custom': 'custom',
      'presets.scope': 'Scope: {scope}',
      'map.title': 'World atlas map',
      'map.embedHint': 'Reusing the shared /ui/index.html?embed=1 map page through the owner proxy.',
      'map.health': 'Map health',
      'map.atlas': 'Atlas',
      'map.unavailable': 'Map API unavailable',
      'map.hotspots': 'Hotspots',
      'map.sceneSummary': 'Scene: {layers} layers · {hotspots} hotspots',
      'runtime.title': 'Runtime hosting',
      'runtime.subtitle': 'Managed MinecraftAgentMux process (status, logs, autostart, update)',
      'runtime.settings': 'Runtime configuration',
      'runtime.phase': 'Phase',
      'runtime.mode': 'Mode',
      'runtime.version': 'Version',
      'runtime.address': 'Address',
      'runtime.health': 'Health',
      'runtime.healthy': 'healthy',
      'runtime.unhealthy': 'unhealthy',
      'runtime.installDir': 'Install dir',
      'runtime.localCheckout': 'Local checkout',
      'runtime.managedPid': 'Managed PID',
      'runtime.pid': 'PID',
      'runtime.lastError': 'Last error',
      'runtime.working': 'Working…',
      'runtime.actionDone': 'Done',
      'runtime.actionFailed': 'Action failed: {msg}',
      'runtime.saveFailed': 'Could not save settings: {msg}',
      'runtime.saved': 'Settings saved.',
      'runtime.logs': 'Runtime logs',
      'runtime.noLogs': 'No logs yet.',
      'runtime.start': 'Start',
      'runtime.stop': 'Stop',
      'runtime.restart': 'Restart',
      'runtime.install': 'Install / update runtime',
      'runtime.update': 'Update now',
      'runtime.checkUpdate': 'Check for updates',
      'runtime.autoStart': 'Auto-start on DSH launch',
      'runtime.autoInstall': 'Auto-install managed copy',
      'runtime.autoUpdate': 'Auto-update periodically',
      'runtime.useLocalCheckout': 'Use local checkout when linked',
      'runtime.updateLocalCheckout': 'Update local checkout',
      'runtime.interval': 'Update interval (hours)',
      'runtime.branch': 'Source branch',
      'runtime.installDirLabel': 'Install directory',
      'runtime.sourceUrl': 'Source tarball URL (optional)',
      'runtime.sourceSha256': 'Source SHA-256 (optional)',
      'runtime.updateResult': 'Update check: {text}',
      'runtime.checked': 'checked {at} · update available: {available}',
      'runtime.notChecked': 'No update check yet.',
      'settings.title': 'Minecraft companion',
      'settings.nav': 'Minecraft companion',
      'settings.desc': 'Runtime hosting, autostart and self-update for MinecraftAgentMux.',
      'toast.ok': 'Done',
      'toast.error': 'Error',
    };

    const ZH = {
      'panel.label': 'Minecraft 陪伴',
      'page.title': 'Minecraft 陪伴',
      'page.subtitle': 'MinecraftAgentMux 分层控制台 · Chat + Worker（/api/layers/*）',
      'page.refresh': '刷新',
      'common.loading': '加载中…',
      'common.retry': '重试',
      'common.save': '保存',
      'common.close': '关闭',
      'common.copy': '复制',
      'common.all': '全部',
      'common.start': '启动',
      'common.stop': '停止',
      'common.restart': '重启',
      'status.connected': '已连接',
      'status.offline': '离线',
      'status.error': '错误',
      'layer.title': 'Chat / Worker 分层状态',
      'layer.state': '分层状态',
      'layer.owner': '主人',
      'layer.posture': '姿态',
      'layer.chat': 'Chat 绑定（服务端摘要）',
      'layer.chatUnbound': '未绑定',
      'layer.worker': 'Worker 任务',
      'layer.workerNone': '当前没有 Worker 任务',
      'layer.play': '已启用',
      'layer.pendingDirectives': '待处理指令',
      'layer.unackedWakeups': '未确认唤醒',
      'layer.reportCount': '报告数',
      'layer.lastActivity': '最近活动',
      'layer.note': 'DSH 插件通过 POST /api/layers/chat/bind 绑定 Chat 层、通过 POST /api/layers/posture 更新姿态；此处展示服务端摘要。',
      'tabs.overview': '总览',
      'tabs.work': '指令与报告',
      'tabs.presets': '预设',
      'tabs.map': '地图',
      'context.title': '插件受众 ContextPacket',
      'context.empty': '暂无上下文条目。',
      'context.truncated': '已截断',
      'context.kind': '类型',
      'context.summary': '摘要',
      'context.provenance': '来源',
      'reports.title': '最新 Worker 报告',
      'reports.none': '暂无 Worker 报告。',
      'reports.status': '状态',
      'reports.needsOwner': '需要主人决定',
      'directives.title': '指令邮箱（plugin 受众）',
      'directives.empty': '暂无指令。',
      'directives.id': '指令',
      'directives.mode': '模式',
      'directives.urgency': '紧急度',
      'directives.status': '状态',
      'directives.text': '内容',
      'directives.rev': '版本',
      'directives.pendingHint': '待处理：{n}',
      'presets.title': '预设',
      'presets.empty': '当前作用域没有预设。',
      'presets.name': '名称',
      'presets.category': '分类',
      'presets.version': '版本',
      'presets.source': '来源',
      'presets.description': '描述',
      'presets.builtin': '内置',
      'presets.custom': '自定义',
      'presets.scope': '作用域：{scope}',
      'map.title': '世界地图',
      'map.embedHint': '通过 owner 代理复用共享地图页 /ui/index.html?embed=1。',
      'map.health': '地图健康',
      'map.atlas': 'Atlas',
      'map.unavailable': '地图 API 不可用',
      'map.hotspots': '热点',
      'map.sceneSummary': '场景：{layers} 层 · {hotspots} 个热点',
      'runtime.title': '运行环境托管',
      'runtime.subtitle': '托管 MinecraftAgentMux 进程（状态、日志、自动启动与更新）',
      'runtime.settings': '运行配置',
      'runtime.phase': '阶段',
      'runtime.mode': '模式',
      'runtime.version': '版本',
      'runtime.address': '地址',
      'runtime.health': '健康',
      'runtime.healthy': '健康',
      'runtime.unhealthy': '不可达',
      'runtime.installDir': '安装目录',
      'runtime.localCheckout': '本地仓库',
      'runtime.managedPid': '托管 PID',
      'runtime.pid': 'PID',
      'runtime.lastError': '最近错误',
      'runtime.working': '处理中…',
      'runtime.actionDone': '完成',
      'runtime.actionFailed': '操作失败：{msg}',
      'runtime.saveFailed': '保存设置失败：{msg}',
      'runtime.saved': '设置已保存。',
      'runtime.logs': '运行日志',
      'runtime.noLogs': '暂无日志。',
      'runtime.start': '启动',
      'runtime.stop': '停止',
      'runtime.restart': '重启',
      'runtime.install': '安装 / 更新运行环境',
      'runtime.update': '立即更新',
      'runtime.checkUpdate': '检查更新',
      'runtime.autoStart': '随 DSH 启动时自动启动',
      'runtime.autoInstall': '自动安装托管副本',
      'runtime.autoUpdate': '定时自动更新',
      'runtime.useLocalCheckout': '链接自仓库时直接使用本地仓库',
      'runtime.updateLocalCheckout': '同时更新本地仓库',
      'runtime.interval': '更新间隔（小时）',
      'runtime.branch': '源码分支',
      'runtime.installDirLabel': '安装目录',
      'runtime.sourceUrl': '源码 tar.gz 地址（可选）',
      'runtime.sourceSha256': '源码 SHA-256（可选）',
      'runtime.updateResult': '更新检查：{text}',
      'runtime.checked': '检查于 {at} · 有可用更新：{available}',
      'runtime.notChecked': '尚未检查更新。',
      'settings.title': 'Minecraft 陪伴',
      'settings.nav': 'Minecraft 陪伴',
      'settings.desc': 'MinecraftAgentMux 的运行托管、自动启动与自更新设置。',
      'toast.ok': '完成',
      'toast.error': '错误',
    };

    function makeTranslator(t) {
      if (typeof t === 'function') return (key, params) => t(key, params);
      return (key, params) => {
        let text = EN[key] || key;
        if (params) text = text.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m));
        return text;
      };
    }

    async function hostApi(path, options = {}) {
      const init = {
        method: options.method || 'GET',
        credentials: 'same-origin',
        headers: options.body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : undefined,
      };
      if (options.body !== undefined) init.body = JSON.stringify(options.body);
      const res = await fetch(`${NETWORK}${path}`, init);
      let text = '';
      try { text = await res.text(); } catch { /* ignore */ }
      let json = null;
      if (text) {
        try { json = JSON.parse(text); } catch { json = null; }
      }
      if (!res.ok || (json && json.ok === false)) {
        const message = json?.error?.message || json?.message || `HTTP ${res.status}`;
        throw new Error(message);
      }
      return json && Object.prototype.hasOwnProperty.call(json, 'result') ? json.result : json;
    }

    /** Read-only MinecraftAgentMux API call through the owner-authenticated proxy. */
    async function mcApi(path) {
      return await hostApi(`/proxy${path}`);
    }

    function fmtTime(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      return d.toTimeString().slice(0, 8);
    }

    /* ----------------------------- locale/style ----------------------------- */

    const PAGE_CSS = `
      .mcagent-page { box-sizing: border-box; height: 100%; overflow: auto; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; line-height: 1.45; }
      .mcagent-page *, .mcagent-page *::before, .mcagent-page *::after { box-sizing: border-box; }
      .mcagent-settings-section { max-width: 720px; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; line-height: 1.45; background: transparent; }
      .mcagent-settings-section *, .mcagent-settings-section *::before, .mcagent-settings-section *::after { box-sizing: border-box; }
      .mcagent-settings-desc { margin: 0 0 12px; color: var(--dsw-alias-label-secondary); font-size: 13px; }
      .mcagent-settings-section .mcagent-card.mcagent-settings-card { background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1)); border-radius: var(--dsw-radius-xl, 14px); }
      .mcagent-shell { max-width: 1360px; margin: 0 auto; padding: 20px 24px 56px; }
      .mcagent-page-header { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
      .mcagent-page-header h1 { margin: 0; font-size: 22px; line-height: 30px; font-weight: 600; letter-spacing: -0.01em; }
      .mcagent-page-header p { margin: 4px 0 0; color: var(--dsw-alias-label-secondary); font-size: 13px; }
      .mcagent-header-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
      .mcagent-card { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; overflow: hidden; }
      .mcagent-card + .mcagent-card { margin-top: 14px; }
      .mcagent-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .mcagent-card-head h2 { margin: 0; font-size: 13px; font-weight: 600; }
      .mcagent-card-body { padding: 14px; }
      .mcagent-chip-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
      .mcagent-chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); font-size: 11px; white-space: nowrap; }
      .mcagent-chip-ok { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
      .mcagent-chip-warn { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); }
      .mcagent-chip-err { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
      .mcagent-btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; border: 1px solid transparent; border-radius: 8px; cursor: pointer; font: inherit; font-size: 12px; line-height: 18px; padding: 5px 10px; color: var(--dsw-alias-label-primary); background: transparent; white-space: nowrap; }
      .mcagent-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); }
      .mcagent-btn:disabled { opacity: 0.45; cursor: not-allowed; }
      .mcagent-btn-primary { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
      .mcagent-btn-outline { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
      .mcagent-muted { color: var(--dsw-alias-label-secondary); font-size: 12px; }
      .mcagent-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; }
      .mcagent-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
      .mcagent-kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px; margin-bottom: 10px; }
      .mcagent-kpi { background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 12px; min-width: 0; }
      .mcagent-kpi .k { color: var(--dsw-alias-label-secondary); font-size: 11px; display: block; margin-bottom: 3px; }
      .mcagent-kpi .v { font-size: 13px; font-weight: 500; overflow-wrap: anywhere; }
      .mcagent-tabs { display: flex; flex-wrap: wrap; gap: 4px; margin: 14px 0 10px; }
      .mcagent-tab { border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary); border-radius: 8px; padding: 6px 12px; font: inherit; font-size: 12px; cursor: pointer; }
      .mcagent-tab:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); }
      .mcagent-tab.active { background: var(--dsw-alias-bg-layer-1); border-color: var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary); font-weight: 600; }
      .mcagent-table { width: 100%; border-collapse: collapse; font-size: 12px; }
      .mcagent-table th, .mcagent-table td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--dsw-alias-border-l1); vertical-align: top; overflow-wrap: anywhere; }
      .mcagent-table th { color: var(--dsw-alias-label-secondary); font-weight: 500; font-size: 11px; white-space: nowrap; }
      .mcagent-table tr:last-child td { border-bottom: 0; }
      .mcagent-context-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
      .mcagent-context-item { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 10px; background: var(--dsw-alias-bg-layer-2); }
      .mcagent-context-item .kind { font-size: 11px; color: var(--dsw-alias-brand-primary); font-weight: 600; margin-right: 6px; }
      .mcagent-context-item .prov { display: block; color: var(--dsw-alias-label-secondary); font-size: 11px; margin-top: 3px; }
      .mcagent-map-frame { width: 100%; height: 640px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-2); display: block; }
      .mcagent-runtime-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px 14px; margin-bottom: 10px; }
      .mcagent-runtime-item { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); }
      .mcagent-runtime-item .k { color: var(--dsw-alias-label-secondary); font-size: 11px; }
      .mcagent-runtime-item .v { font-size: 12px; overflow-wrap: anywhere; }
      .mcagent-checkbox-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 6px 12px; margin: 8px 0; }
      .mcagent-check { display: flex; align-items: center; gap: 6px; font-size: 12px; }
      .mcagent-settings-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px; margin-top: 8px; }
      .mcagent-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .mcagent-input { font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); border-radius: 7px; padding: 5px 8px; min-width: 0; }
      .mcagent-logbox { margin: 0; padding: 10px; background: var(--dsw-alias-bg-layer-2); border-radius: 8px; font-size: 11px; line-height: 1.5; max-height: 220px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
      .mcagent-subblock { margin-top: 12px; }
      .mcagent-toast-stack { position: fixed; right: 18px; bottom: 18px; display: flex; flex-direction: column; gap: 6px; z-index: 50; }
      .mcagent-toast { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 12px; font-size: 12px; box-shadow: 0 6px 20px rgba(0,0,0,0.18); }
      .mcagent-toast.error { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
      @media (max-width: 720px) { .mcagent-shell { padding: 14px 12px 40px; } .mcagent-map-frame { height: 420px; } }
    `;

    function Styles() {
      return h('style', null, PAGE_CSS);
    }

    function Spinner() {
      return h('span', { className: 'mcagent-chip', 'aria-hidden': 'true' }, '…');
    }

    function Chip({ kind, title, children }) {
      return h('span', { className: `mcagent-chip ${kind ? `mcagent-chip-${kind}` : ''}`, title }, children);
    }

    function Button({ variant, size, disabled, onClick, title, children }) {
      return h('button', {
        type: 'button',
        className: `mcagent-btn ${variant ? `mcagent-btn-${variant}` : ''} ${size ? `mcagent-btn-${size}` : ''}`,
        disabled: Boolean(disabled),
        onClick,
        title,
      }, children);
    }

    function PanelIcon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 3 }),
        h('path', { d: 'M8 9h8M8 13h5M8 17h3' }),
      );
    }

    /* ----------------------------- runtime panel ---------------------------- */

    function useRuntimeStatus(pollMs = 1500) {
      const [runtime, setRuntime] = useState(null);
      const [error, setError] = useState(null);
      const refresh = useCallback(async () => {
        try {
          const result = await hostApi('/status');
          setRuntime(result);
          setError(null);
          return result;
        } catch (err) {
          setError(err?.message || String(err));
          return null;
        }
      }, []);
      useEffect(() => {
        let cancelled = false;
        let timer = null;
        const load = async () => {
          await refresh();
          if (cancelled) return;
          timer = setTimeout(load, pollMs);
        };
        load();
        return () => {
          cancelled = true;
          if (timer) clearTimeout(timer);
        };
      }, [pollMs, refresh]);
      return { runtime, error, refresh };
    }

    function RuntimeSettingsPanel({ t, runtime, runtimeError, refreshRuntime, toast, compact = false, settingsSurface = false }) {
      const [draft, setDraft] = useState(null);
      const [dirty, setDirty] = useState(false);
      const [busy, setBusy] = useState(null);
      const [checkResult, setCheckResult] = useState(null);
      const lastSig = useRef('');
      const settings = runtime?.settings || null;
      const sig = settings ? JSON.stringify(settings) : '';
      useEffect(() => {
        if (!settings) return;
        if (!draft || (!dirty && lastSig.current !== sig)) {
          setDraft({ ...settings });
          lastSig.current = sig;
          setDirty(false);
        }
      }, [sig, settings, draft, dirty]);
      useEffect(() => {
        if (runtime?.lastUpdateCheck) setCheckResult(runtime.lastUpdateCheck);
      }, [runtime?.lastUpdateCheck]);
      const cardClass = settingsSurface ? 'mcagent-card mcagent-settings-card' : 'mcagent-card';
      const updateField = (key, value) => {
        setDraft((prev) => ({ ...(prev || {}), [key]: value }));
        setDirty(true);
      };
      const runAction = async (label, path, method = 'POST', body = {}) => {
        setBusy(label);
        try {
          const result = await hostApi(path, { method, body: method === 'GET' ? undefined : body });
          if (path === '/check-update') setCheckResult(result);
          await refreshRuntime();
          if (path !== '/check-update') toast(t('runtime.actionDone'), 'ok');
        } catch (err) {
          toast(t('runtime.actionFailed', { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusy(null);
        }
      };
      const saveSettings = async () => {
        if (!draft) return;
        setBusy('settings');
        try {
          const payload = {
            autoStart: Boolean(draft.autoStart),
            autoInstall: Boolean(draft.autoInstall),
            autoUpdate: Boolean(draft.autoUpdate),
            updateIntervalHours: Number(draft.updateIntervalHours) || 0,
            useLocalCheckout: Boolean(draft.useLocalCheckout),
            updateLocalCheckout: Boolean(draft.updateLocalCheckout),
            installDir: draft.installDir || null,
            branch: draft.branch || null,
            sourceUrl: draft.sourceUrl || null,
            sourceSha256: draft.sourceSha256 || null,
          };
          await hostApi('/settings', { method: 'POST', body: payload });
          setDirty(false);
          toast(t('runtime.saved'), 'ok');
          await refreshRuntime();
        } catch (err) {
          toast(t('runtime.saveFailed', { msg: err?.message || String(err) }), 'error');
        } finally {
          setBusy(null);
        }
      };
      if (!runtime) {
        return h('div', { className: cardClass },
          h('div', { className: 'mcagent-card-head' }, h('h2', null, t('runtime.title'))),
          h('div', { className: 'mcagent-card-body mcagent-muted' }, runtimeError ? h('span', { className: 'mcagent-error' }, runtimeError) : t('common.loading')),
        );
      }
      const phase = runtime.phase || 'idle';
      const statusKind = runtime.healthy ? 'ok' : phase === 'error' ? 'err' : 'warn';
      const phaseLabel = runtime.healthy ? t('status.connected') : phase === 'running' ? t('runtime.working') : phase;
      const logs = Array.isArray(runtime.logs) ? runtime.logs.join('\n') : '';
      const active = Boolean(busy) || ['starting', 'stopping', 'installing', 'updating'].includes(phase);
      // A local-checkout child is owned by this manager too, so stop/restart
      // are valid there (older status payloads only expose `mode`).
      const ownsRuntime = runtime.mode === 'managed' || runtime.mode === 'local-checkout';
      const canStop = runtime.canStop !== undefined ? Boolean(runtime.canStop) : ownsRuntime;
      const canRestart = runtime.canRestart !== undefined ? Boolean(runtime.canRestart) : ownsRuntime;
      const canUpdate = runtime.canUpdate !== undefined
        ? Boolean(runtime.canUpdate)
        : runtime.mode === 'managed' || (runtime.mode === 'local-checkout' && runtime.settings?.updateLocalCheckout === true);
      const checkText = checkResult
        ? t('runtime.checked', { at: fmtTime(checkResult.checkedAt), available: checkResult.updateAvailable ? 'yes' : 'no' })
        : t('runtime.notChecked');
      return h('div', { className: cardClass },
        h('div', { className: 'mcagent-card-head' },
          h('div', null,
            h('h2', null, t('runtime.title')),
            !compact && h('div', { className: 'mcagent-muted', style: { fontSize: 11, marginTop: 2 } }, t('runtime.subtitle')),
          ),
          h('span', { className: `mcagent-status-dot mcagent-chip-${statusKind}` }, phaseLabel),
        ),
        h('div', { className: 'mcagent-card-body' },
          h('div', { className: 'mcagent-runtime-grid' },
            h('div', { className: 'mcagent-runtime-item' }, h('span', { className: 'k' }, t('runtime.phase')), h('span', { className: 'v' }, `${phase}${busy ? ` · ${t('runtime.working')}` : ''}`)),
            h('div', { className: 'mcagent-runtime-item' }, h('span', { className: 'k' }, t('runtime.mode')), h('span', { className: 'v' }, runtime.mode || '—')),
            h('div', { className: 'mcagent-runtime-item' }, h('span', { className: 'k' }, t('runtime.version')), h('span', { className: 'v' }, runtime.version || '—')),
            h('div', { className: 'mcagent-runtime-item' }, h('span', { className: 'k' }, t('runtime.address')), h('span', { className: 'v' }, `${runtime.baseUrl || '—'} · ${runtime.healthy ? t('runtime.healthy') : t('runtime.unhealthy')}`)),
            h('div', { className: 'mcagent-runtime-item' }, h('span', { className: 'k' }, t('runtime.installDir')), h('span', { className: 'v' }, runtime.installDir || '—')),
            runtime.localCheckoutRoot && h('div', { className: 'mcagent-runtime-item' }, h('span', { className: 'k' }, t('runtime.localCheckout')), h('span', { className: 'v' }, runtime.localCheckoutRoot)),
            (runtime.managedPid || runtime.health?.pid) && h('div', { className: 'mcagent-runtime-item' }, h('span', { className: 'k' }, runtime.managedPid ? t('runtime.managedPid') : t('runtime.pid')), h('span', { className: 'v' }, String(runtime.managedPid || runtime.health?.pid))),
            runtime.lastError && h('div', { className: 'mcagent-runtime-item' }, h('span', { className: 'k' }, t('runtime.lastError')), h('span', { className: 'v mcagent-error' }, runtime.lastError)),
            runtimeError && h('div', { className: 'mcagent-runtime-item' }, h('span', { className: 'k' }, 'Host API'), h('span', { className: 'v mcagent-error' }, runtimeError)),
          ),
          h('div', { className: 'mcagent-row' },
            h(Button, { variant: 'primary', size: 'sm', disabled: active, onClick: () => runAction('start', '/start') }, t('runtime.start')),
            h(Button, { size: 'sm', disabled: active || !canStop, onClick: () => runAction('stop', '/stop') }, t('runtime.stop')),
            h(Button, { size: 'sm', disabled: active || !canRestart, onClick: () => runAction('restart', '/restart') }, t('runtime.restart')),
            h(Button, { size: 'sm', disabled: active, onClick: () => runAction('install', '/install') }, t('runtime.install')),
            h(Button, { size: 'sm', disabled: active || !canUpdate, onClick: () => runAction('update', '/update') }, t('runtime.update')),
            h(Button, { size: 'sm', disabled: active, onClick: () => runAction('check', '/check-update') }, t('runtime.checkUpdate')),
          ),
          h('div', { className: 'mcagent-muted', style: { marginTop: 8 } }, checkResult ? t('runtime.updateResult', { text: checkText }) : checkText),
          h('div', { className: 'mcagent-subblock' },
            h('div', { style: { fontSize: 12, fontWeight: 500, marginBottom: 6 } }, t('runtime.settings')),
            draft && h('div', { className: 'mcagent-checkbox-grid' },
              h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: Boolean(draft.autoStart), onChange: (e) => updateField('autoStart', e.target.checked) }), t('runtime.autoStart')),
              h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: Boolean(draft.autoInstall), onChange: (e) => updateField('autoInstall', e.target.checked) }), t('runtime.autoInstall')),
              h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: Boolean(draft.useLocalCheckout), onChange: (e) => updateField('useLocalCheckout', e.target.checked) }), t('runtime.useLocalCheckout')),
              h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: Boolean(draft.updateLocalCheckout), onChange: (e) => updateField('updateLocalCheckout', e.target.checked) }), t('runtime.updateLocalCheckout')),
              h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: Boolean(draft.autoUpdate), onChange: (e) => updateField('autoUpdate', e.target.checked) }), t('runtime.autoUpdate')),
            ),
            draft && h('div', { className: 'mcagent-settings-fields' },
              h('label', { className: 'mcagent-field' }, t('runtime.interval'), h('input', { className: 'mcagent-input', type: 'number', min: 0, max: 720, value: draft.updateIntervalHours ?? 0, onChange: (e) => updateField('updateIntervalHours', Number(e.target.value)) })),
              h('label', { className: 'mcagent-field' }, t('runtime.branch'), h('input', { className: 'mcagent-input', type: 'text', value: draft.branch || '', onChange: (e) => updateField('branch', e.target.value) })),
              h('label', { className: 'mcagent-field' }, t('runtime.installDirLabel'), h('input', { className: 'mcagent-input', type: 'text', value: draft.installDir || '', placeholder: runtime.installDir || '', onChange: (e) => updateField('installDir', e.target.value) })),
              h('label', { className: 'mcagent-field' }, t('runtime.sourceUrl'), h('input', { className: 'mcagent-input', type: 'text', value: draft.sourceUrl || '', placeholder: 'https://…/tar.gz', spellCheck: false, onChange: (e) => updateField('sourceUrl', e.target.value) })),
              h('label', { className: 'mcagent-field' }, t('runtime.sourceSha256'), h('input', { className: 'mcagent-input', type: 'text', value: draft.sourceSha256 || '', placeholder: 'sha256 (optional)', spellCheck: false, onChange: (e) => updateField('sourceSha256', e.target.value) })),
            ),
            h('div', { className: 'mcagent-row', style: { marginTop: 10 } },
              h(Button, { variant: 'primary', size: 'sm', disabled: active || !dirty, onClick: saveSettings }, busy === 'settings' ? t('runtime.working') : t('common.save')),
            ),
          ),
          h('div', { className: 'mcagent-subblock' },
            h('div', { style: { fontSize: 12, fontWeight: 500, marginBottom: 6 } }, t('runtime.logs')),
            h('pre', { className: 'mcagent-logbox' }, logs || t('runtime.noLogs')),
          ),
        ),
      );
    }

    function RuntimeSettingsSection(props) {
      const t = makeTranslator(props.t);
      const { runtime, error, refresh } = useRuntimeStatus(2500);
      const [toasts, setToasts] = useState([]);
      const toast = useCallback((message, kind = 'ok') => {
        const id = `${Date.now()}-${Math.random()}`;
        setToasts((prev) => [...prev.slice(-3), { id, message, kind }]);
        setTimeout(() => setToasts((prev) => prev.filter((item) => item.id !== id)), 4200);
      }, []);
      return h(React.Fragment, null,
        h(Styles),
        h('div', { className: 'mcagent-settings-section' },
          h('p', { className: 'mcagent-settings-desc' }, t('settings.desc')),
          h(RuntimeSettingsPanel, { t, runtime, runtimeError: error, refreshRuntime: refresh, toast, compact: true, settingsSurface: true }),
          h('div', { className: 'mcagent-toast-stack' },
            toasts.map((item) => h('div', { key: item.id, className: `mcagent-toast ${item.kind === 'error' ? 'error' : ''}` }, item.message)),
          ),
        ),
      );
    }

    /* -------------------------- layer console page -------------------------- */

    function Kpi({ label, value }) {
      return h('div', { className: 'mcagent-kpi' }, h('span', { className: 'k' }, label), h('span', { className: 'v' }, value));
    }

    function provenanceLabel(prov) {
      if (!prov || typeof prov !== 'object') return '';
      const confidence = typeof prov.confidence === 'number' ? `${Math.round(prov.confidence * 100)}%` : '?';
      const observed = typeof prov.observedAt === 'number' ? `${new Date(prov.observedAt).toISOString().slice(11, 19)}Z` : '';
      return `${prov.source || 'unknown'} · ${confidence}${observed ? ` · ${observed}` : ''}`;
    }

    function ContextCard({ t, packet, error }) {
      const items = Array.isArray(packet?.items) ? packet.items : [];
      return h('div', { className: 'mcagent-card' },
        h('div', { className: 'mcagent-card-head' },
          h('h2', null, t('context.title')),
          h('div', { className: 'mcagent-chip-row' },
            packet && h(Chip, { kind: packet.truncated ? 'warn' : 'ok' }, `${items.length}${packet.truncated ? ` · ${t('context.truncated')}` : ''}`),
            packet?.audience && h(Chip, null, String(packet.audience)),
          ),
        ),
        h('div', { className: 'mcagent-card-body' },
          error && h('div', { className: 'mcagent-error' }, error),
          !error && !items.length && h('div', { className: 'mcagent-muted' }, t('context.empty')),
          items.length > 0 && h('ul', { className: 'mcagent-context-list' },
            items.map((item, index) => h('li', { key: item.id || `${item.kind}-${index}`, className: 'mcagent-context-item' },
              h('span', { className: 'kind' }, item.kind || 'item'),
              h('span', null, String(item.summary || '')),
              item.provenance && h('span', { className: 'prov' }, `${t('context.provenance')}: ${provenanceLabel(item.provenance)}`),
            )),
          ),
        ),
      );
    }

    function LatestReportCard({ t, report }) {
      return h('div', { className: 'mcagent-card' },
        h('div', { className: 'mcagent-card-head' },
          h('h2', null, t('reports.title')),
          report && h(Chip, { kind: report.status === 'completed' ? 'ok' : report.needsOwnerInput ? 'warn' : null }, report.status || 'update'),
        ),
        h('div', { className: 'mcagent-card-body' },
          !report && h('div', { className: 'mcagent-muted' }, t('reports.none')),
          report && h('div', null,
            h('div', null, String(report.summary || '')),
            h('div', { className: 'mcagent-muted', style: { marginTop: 8 } },
              `#${report.id ?? '?'} · ${fmtTime(report.at)}${report.directiveId ? ` · directive=${report.directiveId}` : ''}${report.taskId ? ` · task=${report.taskId}` : ''}${report.selfReported ? ' · self-reported' : ''}${report.needsOwnerInput ? ` · ${t('reports.needsOwner')}` : ''}`,
            ),
          ),
        ),
      );
    }

    function DirectivesCard({ t, directives, pendingCount, error }) {
      const rows = Array.isArray(directives) ? directives : [];
      return h('div', { className: 'mcagent-card' },
        h('div', { className: 'mcagent-card-head' },
          h('h2', null, t('directives.title')),
          h('div', { className: 'mcagent-chip-row' },
            Number.isFinite(Number(pendingCount)) && h(Chip, { kind: Number(pendingCount) > 0 ? 'warn' : 'ok' }, t('directives.pendingHint', { n: Number(pendingCount) })),
            h(Chip, null, String(rows.length)),
          ),
        ),
        h('div', { className: 'mcagent-card-body' },
          error && h('div', { className: 'mcagent-error' }, error),
          !error && !rows.length && h('div', { className: 'mcagent-muted' }, t('directives.empty')),
          rows.length > 0 && h('div', { style: { overflowX: 'auto' } },
            h('table', { className: 'mcagent-table' },
              h('thead', null, h('tr', null,
                h('th', null, t('directives.id')),
                h('th', null, t('directives.mode')),
                h('th', null, t('directives.urgency')),
                h('th', null, t('directives.status')),
                h('th', null, t('directives.text')),
              )),
              h('tbody', null, rows.slice().reverse().map((d, index) => h('tr', { key: d.directiveId || d.id || index },
                h('td', null, `#${d.id ?? '?'}${d.directiveId ? ` · ${String(d.directiveId).slice(0, 12)}…` : ''}`),
                h('td', null, d.mode || 'steer'),
                h('td', null, d.urgency || 'normal'),
                h('td', null, d.status || 'pending'),
                h('td', null, String(d.text || '')),
              ))),
            ),
          ),
        ),
      );
    }

    function PresetsCard({ t, presets, scopeKey, error, loading }) {
      const rows = Array.isArray(presets) ? presets : [];
      return h('div', { className: 'mcagent-card' },
        h('div', { className: 'mcagent-card-head' },
          h('h2', null, t('presets.title')),
          scopeKey && h('span', { className: 'mcagent-muted' }, t('presets.scope', { scope: scopeKey })),
        ),
        h('div', { className: 'mcagent-card-body' },
          loading && h('div', { className: 'mcagent-muted' }, t('common.loading')),
          error && h('div', { className: 'mcagent-error' }, error),
          !loading && !error && !rows.length && h('div', { className: 'mcagent-muted' }, t('presets.empty')),
          rows.length > 0 && h('div', { style: { overflowX: 'auto' } },
            h('table', { className: 'mcagent-table' },
              h('thead', null, h('tr', null,
                h('th', null, t('presets.name')),
                h('th', null, t('presets.category')),
                h('th', null, t('presets.version')),
                h('th', null, t('presets.source')),
                h('th', null, t('presets.description')),
              )),
              h('tbody', null, rows.map((entry, index) => {
                const m = entry?.manifest || entry || {};
                return h('tr', { key: m.id || m.name || index },
                  h('td', null, `${m.name || m.id || '—'}${entry?.builtin ? ` · ${t('presets.builtin')}` : ` · ${t('presets.custom')}`}`),
                  h('td', null, m.category || '—'),
                  h('td', null, m.version ?? '—'),
                  h('td', null, m.source || '—'),
                  h('td', null, m.description || ''),
                );
              })),
            ),
          ),
        ),
      );
    }

    function MapCard({ t, mapHealth, mapScene, mapError }) {
      const scene = mapScene?.scene || mapScene || null;
      const hotspots = Array.isArray(scene?.hotspots) ? scene.hotspots.length : 0;
      const layers = Array.isArray(scene?.layers) ? scene.layers.length : 0;
      return h('div', { className: 'mcagent-card' },
        h('div', { className: 'mcagent-card-head' },
          h('h2', null, t('map.title')),
          h('div', { className: 'mcagent-chip-row' },
            mapHealth && h(Chip, { kind: mapHealth.status === 'ok' ? 'ok' : 'warn' }, `${t('map.health')}: ${mapHealth.status || '?'}`),
            mapHealth && h(Chip, null, `${t('map.atlas')}: ${mapHealth.atlas || '?'}`),
          ),
        ),
        h('div', { className: 'mcagent-card-body' },
          h('div', { className: 'mcagent-muted', style: { marginBottom: 8 } }, t('map.embedHint')),
          mapError && h('div', { className: 'mcagent-error', style: { marginBottom: 8 } }, `${t('map.unavailable')}: ${mapError}`),
          scene && h('div', { className: 'mcagent-muted', style: { marginBottom: 8 } }, t('map.sceneSummary', { layers, hotspots })),
          h('iframe', {
            className: 'mcagent-map-frame',
            title: t('map.title'),
            src: `${NETWORK}/proxy/ui/index.html?embed=1&apiBase=${encodeURIComponent(`${NETWORK}/proxy`)}`,
            loading: 'lazy',
          }),
        ),
      );
    }

    function CompanionPage(props) {
      const t = makeTranslator(props.t);
      const { runtime, error: runtimeError, refresh: refreshRuntime } = useRuntimeStatus(1800);
      const [layerStatus, setLayerStatus] = useState(null);
      const [layerError, setLayerError] = useState(null);
      const [contextPacket, setContextPacket] = useState(null);
      const [contextError, setContextError] = useState(null);
      const [directives, setDirectives] = useState([]);
      const [directivesError, setDirectivesError] = useState(null);
      const [presets, setPresets] = useState([]);
      const [presetsScope, setPresetsScope] = useState('');
      const [presetsError, setPresetsError] = useState(null);
      const [presetsLoading, setPresetsLoading] = useState(false);
      const [mapHealth, setMapHealth] = useState(null);
      const [mapScene, setMapScene] = useState(null);
      const [mapError, setMapError] = useState(null);
      const [tab, setTab] = useState('overview');
      const [busy, setBusy] = useState(false);
      const [toasts, setToasts] = useState([]);
      const healthy = Boolean(runtime?.healthy);

      const toast = useCallback((message, kind = 'ok') => {
        const id = `${Date.now()}-${Math.random()}`;
        setToasts((prev) => [...prev.slice(-3), { id, message, kind }]);
        setTimeout(() => setToasts((prev) => prev.filter((item) => item.id !== id)), 4200);
      }, []);

      const refreshLayers = useCallback(async () => {
        try {
          const status = await mcApi('/api/layers/status');
          setLayerStatus(status);
          setLayerError(null);
        } catch (err) {
          setLayerError(err?.message || String(err));
        }
        try {
          const pack = await mcApi('/api/context/pack?audience=plugin');
          setContextPacket(pack?.packet || null);
          setContextError(null);
        } catch (err) {
          setContextError(err?.message || String(err));
        }
        try {
          const list = await mcApi('/api/layers/directives?audience=plugin&limit=50');
          setDirectives(Array.isArray(list?.directives) ? list.directives : []);
          setDirectivesError(null);
        } catch (err) {
          setDirectivesError(err?.message || String(err));
        }
      }, []);

      const refreshPresets = useCallback(async () => {
        setPresetsLoading(true);
        try {
          const list = await mcApi('/api/presets');
          setPresets(Array.isArray(list?.presets) ? list.presets : []);
          setPresetsScope(list?.scopeKey || '');
          setPresetsError(null);
        } catch (err) {
          setPresetsError(err?.message || String(err));
        } finally {
          setPresetsLoading(false);
        }
      }, []);

      const refreshMap = useCallback(async () => {
        try {
          const health = await mcApi('/api/map/health');
          setMapHealth(health);
          setMapError(null);
        } catch (err) {
          setMapHealth(null);
          setMapError(err?.message || String(err));
        }
        try {
          const scene = await mcApi('/api/map/scene');
          setMapScene(scene);
        } catch {
          setMapScene(null);
        }
      }, []);

      const refreshAll = useCallback(async () => {
        setBusy(true);
        await Promise.all([refreshRuntime(), healthy ? refreshLayers() : Promise.resolve(), healthy ? refreshPresets() : Promise.resolve(), healthy ? refreshMap() : Promise.resolve()]);
        setBusy(false);
      }, [refreshRuntime, refreshLayers, refreshPresets, refreshMap, healthy]);

      useEffect(() => {
        if (!healthy) return undefined;
        let cancelled = false;
        let timer = null;
        const load = async () => {
          if (cancelled) return;
          await refreshLayers();
          if (cancelled) return;
          timer = setTimeout(load, 2500);
        };
        load();
        return () => {
          cancelled = true;
          if (timer) clearTimeout(timer);
        };
      }, [healthy, refreshLayers]);

      useEffect(() => {
        if (!healthy) return;
        void refreshPresets();
        void refreshMap();
      }, [healthy, refreshPresets, refreshMap]);

      const status = layerStatus || {};
      const worker = status.worker || null;
      const chat = status.chat || null;
      const pendingCount = status.pendingDirectives ?? status.pendingDirectivesSummary?.count ?? 0;

      return h('div', { className: 'mcagent-page' },
        h(Styles),
        h('div', { className: 'mcagent-shell' },
          h('div', { className: 'mcagent-page-header' },
            h('div', null,
              h('h1', null, t('page.title')),
              h('p', null, t('page.subtitle')),
            ),
            h('div', { className: 'mcagent-header-actions' },
              h(Chip, { kind: healthy ? 'ok' : runtime ? 'err' : 'warn' }, healthy ? t('status.connected') : runtime ? t('status.offline') : t('common.loading')),
              layerStatus && h(Chip, { kind: status.state === 'worker_active' ? 'warn' : status.state === 'chat_bound' ? 'ok' : null }, `${t('layer.state')}: ${status.state || '?'}`),
              h(Button, { size: 'sm', variant: 'outline', disabled: busy, onClick: refreshAll }, busy ? t('common.loading') : t('page.refresh')),
            ),
          ),
          h(RuntimeSettingsPanel, { t, runtime, runtimeError, refreshRuntime, toast, compact: true }),
          h('div', { className: 'mcagent-card', style: { marginTop: 14 } },
            h('div', { className: 'mcagent-card-head' },
              h('h2', null, t('layer.title')),
              h('div', { className: 'mcagent-chip-row' },
                h(Chip, { kind: status.enabled ? 'ok' : null }, `${t('layer.play')}: ${status.enabled ? 'yes' : 'no'}`),
                status.owner && h(Chip, null, `${t('layer.owner')}: ${status.owner}`),
                h(Chip, null, `${t('layer.posture')}: ${status.posture || 'unknown'}`),
              ),
            ),
            h('div', { className: 'mcagent-card-body' },
              layerError && h('div', { className: 'mcagent-error', style: { marginBottom: 8 } }, layerError),
              h('div', { className: 'mcagent-kpi-row' },
                h(Kpi, { label: t('layer.state'), value: status.state || '—' }),
                h(Kpi, { label: t('layer.chat'), value: chat?.sessionId ? `${chat.sessionId}${chat.label ? ` (${chat.label})` : ''}` : t('layer.chatUnbound') }),
                h(Kpi, { label: t('layer.worker'), value: worker ? `${worker.taskId} · ${worker.status}${worker.directiveId ? ` · directive=${worker.directiveId}` : ''}` : t('layer.workerNone') }),
                h(Kpi, { label: t('layer.pendingDirectives'), value: String(pendingCount) }),
                h(Kpi, { label: t('layer.unackedWakeups'), value: String(status.unacknowledgedWakeups ?? 0) }),
                h(Kpi, { label: t('layer.reportCount'), value: String(status.reportCount ?? 0) }),
                h(Kpi, { label: t('layer.lastActivity'), value: fmtTime(status.lastActivityAt) }),
                h(Kpi, { label: t('layer.owner'), value: status.owner || '—' }),
              ),
              h('div', { className: 'mcagent-muted' }, t('layer.note')),
            ),
          ),
          h('div', { className: 'mcagent-tabs', role: 'tablist' },
            ['overview', 'work', 'presets', 'map'].map((id) => h('button', {
              key: id,
              type: 'button',
              role: 'tab',
              'aria-selected': tab === id,
              className: `mcagent-tab ${tab === id ? 'active' : ''}`,
              onClick: () => setTab(id),
            }, t(`tabs.${id}`))),
          ),
          tab === 'overview' && h(React.Fragment, null,
            h(LatestReportCard, { t, report: status.latestReport || null }),
            h(ContextCard, { t, packet: contextPacket, error: contextError }),
          ),
          tab === 'work' && h(DirectivesCard, { t, directives, pendingCount, error: directivesError }),
          tab === 'presets' && h(PresetsCard, { t, presets, scopeKey: presetsScope, error: presetsError, loading: presetsLoading }),
          tab === 'map' && h(MapCard, { t, mapHealth, mapScene, mapError }),
        ),
        h('div', { className: 'mcagent-toast-stack' },
          toasts.map((item) => h('div', { key: item.id, className: `mcagent-toast ${item.kind === 'error' ? 'error' : ''}` }, item.message)),
        ),
      );
    }

    return {
      inject: ['slots', 'locale', 'layout'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'mc-companion: locale');
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 5,
          locale: NS,
          label: () => ctx.locale.bind(NS)('panel.label'),
        }, PanelIcon));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, CompanionPage));
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'mc-companion',
          order: 40,
          locale: NS,
          label: () => ctx.locale.bind(NS)('settings.nav'),
        }, RuntimeSettingsSection));
      },
    };
  },
});
