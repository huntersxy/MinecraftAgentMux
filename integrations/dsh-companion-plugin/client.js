window.__ModuleLoader__.load({
  id: '@mc-agent/dsh-companion',
  factory(require) {
    const React = require('react');
    const { useCallback, useEffect, useMemo, useRef, useState } = React;
    const h = React.createElement;

    const NS = 'mcCompanion';
    const PANEL_ID = 'mc-companion';
    const NETWORK = '/api/mc-companion';

    const EN = {
      'panel.label': 'Minecraft',
      'page.title': 'Minecraft companion',
      'page.subtitle': 'Live console for MinecraftAgentMux · Chat + Worker companion',
      'page.settings': 'Runtime settings',
      'common.loading': 'Loading…',
      'common.retry': 'Retry',
      'common.close': 'Close',
      'common.cancel': 'Cancel',
      'common.save': 'Save',
      'common.apply': 'Apply',
      'common.refresh': 'Refresh',
      'common.copy': 'Copy',
      'common.search': 'Search',
      'common.all': 'All',
      'common.none': 'None',
      'common.pause': 'Pause',
      'common.resume': 'Resume',
      'common.start': 'Start',
      'common.stop': 'Stop',
      'common.restart': 'Restart',
      'status.online': 'Online · in game',
      'status.connected': 'Connected · loading',
      'status.offline': 'Offline',
      'status.noServer': 'No server connected',
      'status.idleOn': 'Idle: on ({mode})',
      'status.idleStandby': 'Idle: standby',
      'status.idleOff': 'Idle: off',
      'status.sse': 'Events',
      'actions.connect': 'Connect server',
      'actions.stop': 'Emergency stop',
      'world.title': '3D third-person view',
      'world.demo': 'Offline demo view',
      'world.live': 'Live world · {backend}',
      'world.hint': 'Drag to rotate · wheel to zoom',
      'world.viewerLoading': 'Loading WebGL world renderer…',
      'world.viewerError': 'Unable to load the WebGL world renderer',
      'world.webglUnsupported': 'WebGL is not available in this browser',
      'world.cam.third': 'Third person',
      'world.cam.orbit': 'Free orbit',
      'world.cam.top': 'Top down',
      'world.opacity.smart': 'Smart cutaway',
      'world.opacity.translucent': 'Translucent',
      'world.opacity.solid': 'Solid',
      'world.reset': 'Reset camera',
      'world.radius': 'Radius',
      'world.refresh': 'Refresh',
      'world.refreshBlocks': 'Refresh blocks',
      'world.pause': 'Paused',
      'world.inspector': 'Live inspection',
      'world.bounds': 'Bounds',
      'world.entities': 'Entities',
      'world.path': 'Path',
      'world.goal': 'Goal',
      'world.noEntities': 'No entities nearby',
      'world.waiting': 'Waiting for live data…',
      'world.blocks': 'blocks',
      'world.states': 'states',
      'world.overlay.held': 'Held: {name}',
      'world.overlay.emptyHand': 'Empty hand',
      'world.day': 'Day',
      'world.night': 'Night',
      'world.rain': 'Rain',
      'vitals.title': 'Vitals & inventory',
      'vitals.health': 'Health',
      'vitals.food': 'Food',
      'vitals.oxygen': 'Oxygen',
      'vitals.xp': 'XP level',
      'vitals.inventory': 'Inventory',
      'vitals.emptySlots': 'Empty slots: {n}',
      'vitals.totalItems': 'total items: {n}',
      'vitals.waiting': 'Waiting for inventory data after connecting…',
      'vitals.empty': 'Inventory is empty',
      'idle.title': 'Idle autonomy (mc_idle)',
      'idle.enablePreset': 'Enable preset',
      'idle.toggle': 'Toggle',
      'idle.setHome': 'Set home',
      'idle.preset': 'Preset',
      'idle.mode': 'Mode',
      'idle.busy': 'Busy reason',
      'idle.safety': 'Safety lock',
      'idle.home': 'Home waypoint',
      'idle.free': 'Free to act',
      'idle.unlocked': 'Unlocked',
      'idle.locked': 'Locked · {s}s',
      'idle.unset': 'Not set',
      'idle.lastAction': 'Last action: {value}',
      'idle.noAction': 'Last action: none',
      'nav.title': 'Navigation & background queue',
      'nav.navIdle': 'Nav: idle',
      'nav.navPaused': 'Nav: paused',
      'nav.navRunning': 'Nav: {type}',
      'nav.noActive': 'No active navigation task',
      'nav.lastTask': 'Idle · last task: [{type}] {state} ({ms})',
      'nav.queue': 'Queue: {state}',
      'nav.pauseQueue': 'Pause queue',
      'nav.resumeQueue': 'Resume queue',
      'nav.clearQueue': 'Clear queue',
      'nav.currentStep': 'Current step: {step} · pending {pending} · done {done}',
      'nav.queueIdle': 'Queue idle ({done} steps completed)',
      'tabs.builtin': 'Built-in tools',
      'tabs.custom': 'Custom tools',
      'tabs.events': 'Live events & chat',
      'tabs.activeCalls': 'Running now ({n}): {list}',
      'tabs.noActiveCalls': 'No tools are running',
      'tools.filter.all': 'All',
      'tools.filter.lifecycle': 'Session',
      'tools.filter.observation': 'Perception',
      'tools.filter.navigation': 'Navigation',
      'tools.filter.skills': 'Skills',
      'tools.filter.orchestration': 'Orchestration',
      'tools.filter.controls': 'Low-level controls',
      'tools.usedOnly': 'Used / running only',
      'tools.search': 'Filter tool name or title…',
      'tools.noMatch': 'No matching built-in tools',
      'tools.total': 'Built-in tools',
      'tools.running': 'Running',
      'tools.calls': 'Total calls',
      'tools.errors': 'Errors',
      'tools.title': 'Recent tool calls',
      'tools.time': 'Time',
      'tools.tool': 'Tool',
      'tools.kind': 'Kind',
      'tools.status': 'Status',
      'tools.duration': 'Duration',
      'tools.details': 'Arguments / error',
      'tools.noCalls': 'No recent calls',
      'tools.status.running': 'Running',
      'tools.status.ok': 'OK',
      'tools.status.error': 'Error',
      'tools.status.idle': 'Standby',
      'tools.unsupported': 'not supported in current mode',
      'custom.confirmDelete': 'Delete custom tool "{name}"? This cannot be undone.',
      'custom.filter.script': 'script',
      'custom.filter.sequence': 'sequence',
      'custom.filter.enabled': 'Enabled',
      'custom.filter.disabled': 'Disabled',
      'custom.search': 'Search custom tool name or tags…',
      'custom.export': 'Export JSON',
      'custom.import': 'Import JSON',
      'custom.new': 'New custom tool',
      'custom.emptyTitle': 'No custom tools yet',
      'custom.emptyDesc': 'Create a persistent JavaScript or sequence tool and run it here.',
      'custom.noMatch': 'No matching custom tools',
      'custom.run': 'Run',
      'custom.runParams': 'Parameters',
      'custom.validate': 'Validate',
      'custom.disable': 'Disable',
      'custom.enable': 'Enable',
      'custom.edit': 'Edit',
      'custom.delete': 'Delete',
      'custom.calls': 'calls',
      'custom.failed': 'failed',
      'custom.runs': 'Recent custom tool runs',
      'custom.noRuns': 'No custom tool runs yet',
      'custom.detail': 'Detail',
      'custom.extensions': 'Extensions & runtime',
      'custom.adapters': 'Protocol adapters',
      'custom.modded': 'Modded dynamic registry',
      'custom.moddedValue': 'Loaded · {blocks} blocks / {items} items / {recipes} recipes',
      'custom.moddedOff': 'Not loaded (vanilla or offline)',
      'custom.memory': 'Persistent memory',
      'custom.memoryValue': 'Waypoints {ways} · chest memories {chests} · cache {cache}',
      'custom.memoryHubValue': 'World {world} · experiences {experiences} · risks {hazards} · incidents {incidents} · chests {chests} · episodes {episodes}',
      'custom.memoryRagValue': 'RAG {mode} · cached vectors {vectors}',
      'custom.events': 'Event subscriptions',
      'custom.eventsValue': 'Webhooks {hooks} · SSE clients {clients}',
      'events.all': 'All events',
      'events.chat': 'Chat',
      'events.tool': 'Tool calls',
      'events.idle': 'Idle behavior',
      'events.queue': 'Queue',
      'events.danger': 'Danger & lifecycle',
      'events.chatPlaceholder': 'Send in-game chat or /command…',
      'events.send': 'Send',
      'events.waiting': 'Waiting for events…',
      'events.sent': 'Chat message sent',
      'connect.title': 'Connect Minecraft server',
      'connect.hostPort': 'Server address (host:port)',
      'connect.username': 'Player name',
      'connect.mode': 'Connection mode',
      'connect.disconnect': 'Disconnect current session',
      'connect.submit': 'Connect',
      'connect.connecting': 'Connecting…',
      'connect.mode.auto': 'auto (smart routing)',
      'connect.mode.mineflayer': 'mineflayer (protocol bot)',
      'connect.mode.adapted': 'adapted:compat (modded protocol)',
      'connect.mode.headlessmc': 'headlessmc (real client)',
      'customModal.title.new': 'New custom tool',
      'customModal.title.edit': 'Edit custom tool',
      'customModal.name': 'Tool name',
      'customModal.displayTitle': 'Display title',
      'customModal.kind': 'Kind',
      'customModal.desc': 'Description',
      'customModal.tags': 'Tags (comma separated)',
      'customModal.timeout': 'Timeout (ms)',
      'customModal.maxCalls': 'Max calls',
      'customModal.defaultArgs': 'defaultArgs (JSON object)',
      'customModal.paramsSchema': 'paramsSchema (JSON object)',
      'customModal.code': 'Async JS body (uses mc.* SDK and args)',
      'customModal.steps': 'Sequence steps (JSON array)',
      'customModal.validateDraft': 'Validate draft',
      'customModal.save': 'Save custom tool',
      'customModal.invalidJson': 'Invalid JSON: {msg}',
      'customModal.validated': 'Validated ({kind}){extra}',
      'runModal.title': 'Run custom:{name}',
      'runModal.rawArgs': 'Raw JSON arguments (override fields above)',
      'runModal.validate': 'Validate',
      'runModal.execute': 'Execute',
      'runModal.emptySchema': 'This tool has no declared parameters.',
      'events.toolStart': 'Tool call',
      'runtime.title': 'DSH runtime & installation hosting',
      'runtime.subtitle': 'Install, update and host MinecraftAgentMux automatically so installing this DSH plugin is enough.',
      'runtime.phase': 'State',
      'runtime.mode': 'Runtime source',
      'runtime.version': 'Version',
      'runtime.address': 'Address',
      'runtime.installDir': 'Install directory',
      'runtime.managedPid': 'Managed PID',
      'runtime.pid': 'Health PID',
      'runtime.localCheckout': 'Local repo root',
      'runtime.lastError': 'Last error',
      'runtime.actions': 'Runtime actions',
      'runtime.start': 'Start',
      'runtime.stop': 'Stop',
      'runtime.restart': 'Restart',
      'runtime.install': 'Install managed copy',
      'runtime.update': 'Update',
      'runtime.checkUpdate': 'Check for updates',
      'runtime.logs': 'Runtime logs',
      'runtime.noLogs': 'No logs yet.',
      'runtime.settings': 'Runtime configuration',
      'runtime.autoStart': 'Start MinecraftAgentMux automatically with DSH',
      'runtime.autoInstall': 'Download & install automatically when missing',
      'runtime.useLocalCheckout': 'Prefer the local repo when the plugin is linked from a checkout',
      'runtime.updateLocalCheckout': 'Allow git pull on the local repo during update',
      'runtime.autoUpdate': 'Enable scheduled self-update',
      'runtime.updateIntervalHours': 'Update check interval (hours)',
      'runtime.installDirLabel': 'Managed install directory (empty = default)',
      'runtime.branch': 'Source branch',
      'runtime.sourceUrl': 'Source tarball URL (optional, overrides branch)',
      'runtime.sourceSha256': 'Source SHA-256 pin (optional, 64 hex chars)',
      'runtime.saved': 'Settings saved.',
      'runtime.saveFailed': 'Could not save settings: {msg}',
      'runtime.actionFailed': 'Action failed: {msg}',
      'runtime.actionDone': 'Done',
      'runtime.noUpdate': 'Up to date',
      'runtime.updateAvailable': 'Update available: {remote} (current {local})',
      'runtime.checking': 'Checking…',
      'runtime.working': 'Working…',
      'runtime.phase.idle': 'Idle',
      'runtime.phase.checking': 'Checking',
      'runtime.phase.installing': 'Installing',
      'runtime.phase.updating': 'Updating',
      'runtime.phase.starting': 'Starting',
      'runtime.phase.running': 'Running',
      'runtime.phase.stopping': 'Stopping',
      'runtime.phase.error': 'Error',
      'runtime.mode.external': 'External server',
      'runtime.mode.local-checkout': 'Local checkout',
      'runtime.mode.managed': 'Managed install',
      'runtime.mode.none': 'Not detected',
      'runtime.provisioning': 'Preparing MinecraftAgentMux runtime',
      'runtime.provisioningDesc': 'MinecraftAgentMux is being prepared automatically. You can change installation settings below while it finishes.',
      'runtime.healthy': 'Connected',
      'runtime.unhealthy': 'Unavailable',
      'runtime.checkAt': 'Last checked: {time}',
      'runtime.updateResult': 'Update check: {text}',
      'settings.title': 'Minecraft companion',
      'settings.nav': 'Minecraft companion',
      'settings.desc': 'Runtime hosting, autostart and self-update for MinecraftAgentMux.',
      'toast.ok': 'Done',
      'toast.error': 'Error',
    };

    const ZH = {
      'panel.label': 'Minecraft 陪伴',
      'page.title': 'Minecraft 陪伴',
      'page.subtitle': 'MinecraftAgentMux 实时控制台 · Chat + Worker 双层陪伴',
      'page.settings': '运行环境设置',
      'common.loading': '加载中…',
      'common.retry': '重试',
      'common.close': '关闭',
      'common.cancel': '取消',
      'common.save': '保存',
      'common.apply': '应用',
      'common.refresh': '刷新',
      'common.copy': '复制',
      'common.search': '搜索',
      'common.all': '全部',
      'common.none': '无',
      'common.pause': '暂停',
      'common.resume': '恢复',
      'common.start': '启动',
      'common.stop': '停止',
      'common.restart': '重启',
      'status.online': '在线 · 游戏中',
      'status.connected': '已连接 · 加载中',
      'status.offline': '离线',
      'status.noServer': '未连接服务器',
      'status.idleOn': '闲置: 开启 ({mode})',
      'status.idleStandby': '闲置: 待命',
      'status.idleOff': '闲置: 关闭',
      'status.sse': '事件流',
      'actions.connect': '连接服务器',
      'actions.stop': '急停',
      'world.title': '3D 第三人称观察窗口',
      'world.demo': '离线演示视图',
      'world.live': '实时世界 · {backend}',
      'world.hint': '左键拖拽旋转 · 滚轮缩放',
      'world.viewerLoading': '正在加载 WebGL 世界渲染器…',
      'world.viewerError': '无法加载 WebGL 世界渲染器',
      'world.webglUnsupported': '当前浏览器不可用 WebGL',
      'world.cam.third': '第三人称跟随',
      'world.cam.orbit': '自由旋转',
      'world.cam.top': '俯视战术',
      'world.opacity.smart': '智能透明',
      'world.opacity.translucent': '全部半透明',
      'world.opacity.solid': '实心',
      'world.reset': '回正视角',
      'world.radius': '半径',
      'world.refresh': '刷新',
      'world.refreshBlocks': '刷新方块',
      'world.pause': '暂停',
      'world.inspector': '实时观测',
      'world.bounds': '视野',
      'world.entities': '实体',
      'world.path': '路径',
      'world.goal': '目标',
      'world.noEntities': '附近没有实体',
      'world.waiting': '等待实时数据…',
      'world.blocks': '方块',
      'world.states': '状态块',
      'world.overlay.held': '手持: {name}',
      'world.overlay.emptyHand': '空手',
      'world.day': '白天',
      'world.night': '夜晚',
      'world.rain': '雨',
      'vitals.title': '当前状态总览',
      'vitals.health': '生命值',
      'vitals.food': '饱食度',
      'vitals.oxygen': '氧气',
      'vitals.xp': '经验等级',
      'vitals.inventory': '背包概览',
      'vitals.emptySlots': '空槽位: {n}',
      'vitals.totalItems': '总物品: {n}',
      'vitals.waiting': '等待连接后加载背包数据…',
      'vitals.empty': '背包为空',
      'idle.title': '闲置模式状态 (mc_idle)',
      'idle.enablePreset': '启用预设',
      'idle.toggle': '开关',
      'idle.setHome': '设家',
      'idle.preset': '预设',
      'idle.mode': '模式',
      'idle.busy': '挂起原因',
      'idle.safety': '安全锁',
      'idle.home': '家路标',
      'idle.free': '空闲可行动',
      'idle.unlocked': '未锁定',
      'idle.locked': '锁定中 · {s}s',
      'idle.unset': '未设置',
      'idle.lastAction': '最近动作：{value}',
      'idle.noAction': '最近动作：暂无',
      'nav.title': '导航与后台队列',
      'nav.navIdle': 'Nav: idle',
      'nav.navPaused': 'Nav: paused',
      'nav.navRunning': 'Nav: {type}',
      'nav.noActive': '当前无活跃导航任务',
      'nav.lastTask': '空闲 · 上次任务: [{type}] {state} ({ms})',
      'nav.queue': 'Queue: {state}',
      'nav.pauseQueue': '暂停队列',
      'nav.resumeQueue': '恢复队列',
      'nav.clearQueue': '清空队列',
      'nav.currentStep': '当前步: {step} · 待执行 {pending} · 已完成 {done}',
      'nav.queueIdle': '后台队列空闲（累计完成 {done} 步）',
      'tabs.builtin': '内置工具状态',
      'tabs.custom': '自定义工具状态',
      'tabs.events': '实时事件与聊天',
      'tabs.activeCalls': '正在执行 ({n}): {list}',
      'tabs.noActiveCalls': '当前无正在运行的工具',
      'tools.filter.all': '全部',
      'tools.filter.lifecycle': '会话',
      'tools.filter.observation': '感知',
      'tools.filter.navigation': '导航',
      'tools.filter.skills': '技能',
      'tools.filter.orchestration': '编排',
      'tools.filter.controls': '底层控制',
      'tools.usedOnly': '仅看已调用/运行中',
      'tools.search': '筛选工具名 / 功能…',
      'tools.noMatch': '没有匹配的内置工具',
      'tools.total': '内置工具总数',
      'tools.running': '正在运行',
      'tools.calls': '累计调用次数',
      'tools.errors': '异常次数',
      'tools.title': '最近工具调用记录',
      'tools.time': '时间',
      'tools.tool': '工具',
      'tools.kind': '类型',
      'tools.status': '状态',
      'tools.duration': '耗时',
      'tools.details': '参数 / 错误',
      'tools.noCalls': '暂无调用记录',
      'tools.status.running': '运行中',
      'tools.status.ok': '正常',
      'tools.status.error': '异常',
      'tools.status.idle': '待命',
      'tools.unsupported': '当前模式不支持',
      'custom.confirmDelete': '确定删除自定义工具 “{name}” 吗？此操作不可撤销。',
      'custom.filter.script': 'script',
      'custom.filter.sequence': 'sequence',
      'custom.filter.enabled': '已启用',
      'custom.filter.disabled': '已停用',
      'custom.search': '搜索自定义工具名 / 标签…',
      'custom.export': '导出 JSON',
      'custom.import': '导入 JSON',
      'custom.new': '新建自定义工具',
      'custom.emptyTitle': '尚未注册自定义工具',
      'custom.emptyDesc': '点击“新建自定义工具”创建持久化 JS 脚本或 Sequence 流水线，并随时查看状态或一键执行。',
      'custom.noMatch': '没有匹配的自定义工具',
      'custom.run': '运行',
      'custom.runParams': '参数',
      'custom.validate': '校验',
      'custom.disable': '停用',
      'custom.enable': '启用',
      'custom.edit': '编辑',
      'custom.delete': '删除',
      'custom.calls': '调用',
      'custom.failed': '失败',
      'custom.runs': '最近自定义工具 / 脚本 / 流水线执行',
      'custom.noRuns': '暂无自定义工具 / mc_script / mc_sequence 执行记录',
      'custom.detail': '详情',
      'custom.extensions': '扩展能力与运行态组件',
      'custom.adapters': '协议适配器',
      'custom.modded': '模组动态注册表',
      'custom.moddedValue': '已同步 · {blocks} 方块 / {items} 物品 / {recipes} 配方',
      'custom.moddedOff': '未加载（原版服或未连接）',
      'custom.memory': '持久化记忆',
      'custom.memoryValue': '路标 {ways} 个 · 箱子记忆 {chests} 个 · 路由缓存 {cache} 条',
      'custom.memoryHubValue': '世界 {world} 条 · 经验 {experiences} 条 · 风险 {hazards} 条 · 事故 {incidents} 条 · 箱子 {chests} 个 · 单次经历 {episodes} 条',
      'custom.memoryRagValue': 'RAG {mode} · 向量缓存 {vectors} 条',
      'custom.events': '事件订阅与推送',
      'custom.eventsValue': 'Webhook {hooks} 个 · SSE 客户端 {clients} 个',
      'events.all': '全部事件',
      'events.chat': '聊天',
      'events.tool': '工具调用',
      'events.idle': '闲置行为',
      'events.queue': '后台队列',
      'events.danger': '危险与生命周期',
      'events.chatPlaceholder': '发送游戏内聊天或 /命令…',
      'events.send': '发送',
      'events.waiting': '等待事件流入…',
      'events.sent': '聊天消息已发送',
      'connect.title': '连接 Minecraft 服务器',
      'connect.hostPort': '服务器地址 (host:port)',
      'connect.username': '玩家名 (username)',
      'connect.mode': '连接模式 (mode)',
      'connect.disconnect': '断开当前会话',
      'connect.submit': '连接',
      'connect.connecting': '连接中…',
      'connect.mode.auto': 'auto (自动路由)',
      'connect.mode.mineflayer': 'mineflayer (纯协议端)',
      'connect.mode.adapted': 'adapted:compat (模组协议端)',
      'connect.mode.headlessmc': 'headlessmc (真实客户端)',
      'customModal.title.new': '新建自定义工具',
      'customModal.title.edit': '编辑自定义工具',
      'customModal.name': '工具标识 (name)',
      'customModal.displayTitle': '显示标题',
      'customModal.kind': '类型',
      'customModal.desc': '说明',
      'customModal.tags': '标签 (逗号分隔)',
      'customModal.timeout': '超时 timeoutMs',
      'customModal.maxCalls': '最大调用 maxCalls',
      'customModal.defaultArgs': '默认参数 defaultArgs (JSON 对象)',
      'customModal.paramsSchema': '参数约束 paramsSchema (JSON 对象)',
      'customModal.code': '异步 JS 代码体（可使用 mc.* SDK 与 args）',
      'customModal.steps': '流水线 steps JSON 数组',
      'customModal.validateDraft': '预检校验',
      'customModal.save': '保存自定义工具',
      'customModal.invalidJson': 'JSON 无效: {msg}',
      'customModal.validated': '校验通过 ({kind}){extra}',
      'runModal.title': '运行 custom:{name}',
      'runModal.rawArgs': '额外 / 原始参数 (JSON 对象)',
      'runModal.validate': '预检 (Validate)',
      'runModal.execute': '执行',
      'runModal.emptySchema': '此工具没有声明参数。',
      'events.toolStart': '工具调用',
      'runtime.title': 'DSH 运行环境与安装托管',
      'runtime.subtitle': '自动下载安装、启动并更新 MinecraftAgentMux，让安装本插件即可开箱使用。',
      'runtime.phase': '状态',
      'runtime.mode': '运行来源',
      'runtime.version': '版本',
      'runtime.address': '服务地址',
      'runtime.installDir': '安装目录',
      'runtime.managedPid': '托管进程 PID',
      'runtime.pid': '健康检查 PID',
      'runtime.localCheckout': '本地仓库根目录',
      'runtime.lastError': '最近错误',
      'runtime.actions': '运行控制',
      'runtime.start': '启动',
      'runtime.stop': '停止',
      'runtime.restart': '重启',
      'runtime.install': '安装/重装托管运行时',
      'runtime.update': '更新到最新',
      'runtime.checkUpdate': '检查更新',
      'runtime.logs': '运行日志',
      'runtime.noLogs': '暂无日志。',
      'runtime.settings': '运行配置',
      'runtime.autoStart': '随 DSH 自动启动 MinecraftAgentMux',
      'runtime.autoInstall': '缺失时自动下载并安装',
      'runtime.useLocalCheckout': '插件从本地仓库链接安装时优先使用本地仓库',
      'runtime.updateLocalCheckout': '更新时允许对本地仓库执行 git pull',
      'runtime.autoUpdate': '启用定时自更新',
      'runtime.updateIntervalHours': '更新检查间隔（小时）',
      'runtime.installDirLabel': '托管安装目录（留空使用默认）',
      'runtime.branch': '源码分支',
      'runtime.sourceUrl': '源码压缩包地址（可选，覆盖分支）',
      'runtime.sourceSha256': '源码 SHA-256 锁定（可选，64 位十六进制）',
      'runtime.saved': '设置已保存。',
      'runtime.saveFailed': '保存设置失败: {msg}',
      'runtime.actionFailed': '操作失败: {msg}',
      'runtime.actionDone': '完成',
      'runtime.noUpdate': '已是最新',
      'runtime.updateAvailable': '发现更新: {remote}（当前 {local}）',
      'runtime.checking': '检查中…',
      'runtime.working': '处理中…',
      'runtime.phase.idle': '空闲',
      'runtime.phase.checking': '检查中',
      'runtime.phase.installing': '安装中',
      'runtime.phase.updating': '更新中',
      'runtime.phase.starting': '启动中',
      'runtime.phase.running': '运行中',
      'runtime.phase.stopping': '停止中',
      'runtime.phase.error': '错误',
      'runtime.mode.external': '外部服务',
      'runtime.mode.local-checkout': '本地仓库',
      'runtime.mode.managed': '托管安装',
      'runtime.mode.none': '未检测到',
      'runtime.provisioning': '正在准备 MinecraftAgentMux 运行环境',
      'runtime.provisioningDesc': '插件正在自动准备 MinecraftAgentMux。等待期间可在下方调整安装设置。',
      'runtime.healthy': '已连接',
      'runtime.unhealthy': '不可用',
      'runtime.checkAt': '最近检查: {time}',
      'runtime.updateResult': '更新检查: {text}',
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

    async function mcApi(path) {
      return await hostApi(`/proxy${path}`);
    }

    async function mcPost(path, body) {
      return await hostApi(`/proxy${path}`, { method: 'POST', body: body === undefined ? {} : body });
    }

    function fmtTime(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      return d.toTimeString().slice(0, 8);
    }

    function fmtMs(ms) {
      if (ms === null || ms === undefined) return '—';
      const n = Number(ms);
      if (!Number.isFinite(n)) return '—';
      if (n < 1000) return `${Math.round(n)}ms`;
      return `${(n / 1000).toFixed(1)}s`;
    }

    function clamp(n, min, max) {
      return Math.min(max, Math.max(min, n));
    }

    function fmtCoord(v) {
      return Number.isFinite(Number(v)) ? Number(v).toFixed(1) : '?';
    }

    /* ----------------------------- locale/style ----------------------------- */

    const PAGE_CSS = `
      .mcagent-page {
        box-sizing: border-box;
        height: 100%;
        overflow: auto;
        background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
        font-family: inherit;
        font-size: 13px;
        line-height: 1.45;
      }
      .mcagent-page *, .mcagent-page *::before, .mcagent-page *::after { box-sizing: border-box; }
      .mcagent-settings-section { max-width: 720px; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; line-height: 1.45; background: transparent; }
      .mcagent-settings-section *, .mcagent-settings-section *::before, .mcagent-settings-section *::after { box-sizing: border-box; }
      .mcagent-settings-desc { margin: 0 0 12px; color: var(--dsw-alias-label-secondary); font-size: 13px; }
      .mcagent-settings-section .mcagent-card.mcagent-settings-card { background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1)); border-radius: var(--dsw-radius-xl, 14px); }
      .mcagent-settings-section .mcagent-runtime-item { background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); border-color: transparent; }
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
      .mcagent-top-card { padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
      .mcagent-brand-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
      .mcagent-brand { display: flex; align-items: center; gap: 10px; min-width: 220px; }
      .mcagent-brand-glyph { width: 34px; height: 34px; display: inline-flex; align-items: center; justify-content: center; border-radius: 9px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); color: var(--dsw-alias-brand-primary); }
      .mcagent-brand-title { font-weight: 600; font-size: 14px; }
      .mcagent-brand-sub { font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .mcagent-chip-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
      .mcagent-chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); font-size: 11px; white-space: nowrap; }
      .mcagent-chip-ok { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
      .mcagent-chip-warn { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); }
      .mcagent-chip-err { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
      .mcagent-btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; border: 1px solid transparent; border-radius: 8px; cursor: pointer; font: inherit; font-size: 12px; line-height: 18px; padding: 5px 10px; color: var(--dsw-alias-label-primary); background: transparent; white-space: nowrap; }
      .mcagent-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); }
      .mcagent-btn:disabled { opacity: 0.45; cursor: not-allowed; }
      .mcagent-btn-primary { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
      .mcagent-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 86%, var(--dsw-alias-label-primary)); }
      .mcagent-btn-outline { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
      .mcagent-btn-soft { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); color: var(--dsw-alias-brand-primary); }
      .mcagent-btn-danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, var(--dsw-alias-border-l1)); }
      .mcagent-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
      .mcagent-btn-sm { padding: 3px 8px; font-size: 11px; line-height: 16px; border-radius: 7px; }
      .mcagent-btn-md { padding: 7px 14px; font-size: 13px; line-height: 20px; }
      .mcagent-input, .mcagent-select, .mcagent-textarea { font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 6px 9px; outline: none; min-width: 0; }
      .mcagent-input:focus, .mcagent-select:focus, .mcagent-textarea:focus { border-color: var(--dsw-alias-brand-primary); }
      .mcagent-textarea { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; width: 100%; resize: vertical; }
      .mcagent-input::placeholder, .mcagent-textarea::placeholder { color: var(--dsw-alias-label-secondary); opacity: 0.8; }
      .mcagent-muted { color: var(--dsw-alias-label-secondary); }
      .mcagent-error { color: var(--dsw-alias-state-error-primary); }
      .mcagent-ok { color: var(--dsw-alias-state-success-primary); }
      .mcagent-warn { color: var(--dsw-alias-state-warn-primary); }
      .mcagent-layout { display: grid; grid-template-columns: minmax(0, 1.75fr) minmax(300px, 0.95fr); gap: 14px; align-items: start; margin-top: 14px; }
      .mcagent-status-stack { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
      .mcagent-status-stack .mcagent-card + .mcagent-card { margin-top: 0; }
      .mcagent-viewport-card .mcagent-card-body { padding: 0; }
      .mcagent-viewport-stage { position: relative; width: 100%; height: 440px; background: #0d1624; overflow: hidden; cursor: grab; user-select: none; }
      .mcagent-viewport-stage canvas { position: absolute; inset: 0; display: block; width: 100%; height: 100%; }
      .mcagent-viewport-stage .mcagent-voxel-canvas { z-index: 1; touch-action: none; cursor: grab; }
      .mcagent-viewport-stage .mcagent-voxel-canvas:active { cursor: grabbing; }
      .mcagent-viewport-stage .mcagent-hud-canvas { z-index: 2; pointer-events: none; }
      .mcagent-viewer-status { position: absolute; inset: 0; z-index: 5; display: flex; align-items: center; justify-content: center; gap: 6px; padding: 16px; text-align: center; color: #cbd5e1; background: rgba(9, 15, 25, 0.72); font-size: 12px; pointer-events: none; }
      .mcagent-viewport-overlay { position: absolute; z-index: 3; top: 10px; left: 10px; display: flex; flex-wrap: wrap; gap: 6px; pointer-events: none; }
      .mcagent-overlay-chip { padding: 3px 7px; border-radius: 6px; background: rgba(15, 23, 42, 0.72); color: #e2e8f0; font-size: 11px; border: 1px solid rgba(148, 163, 184, 0.28); }
      .mcagent-inspector { position: absolute; z-index: 3; top: 10px; right: 10px; width: 210px; padding: 9px 10px; border-radius: 10px; background: rgba(15, 23, 42, 0.78); color: #e2e8f0; border: 1px solid rgba(148, 163, 184, 0.28); font-size: 11px; pointer-events: none; }
      .mcagent-inspector-head { display: flex; justify-content: space-between; color: #cbd5e1; margin-bottom: 6px; }
      .mcagent-inspector-line { display: flex; justify-content: space-between; gap: 8px; line-height: 18px; }
      .mcagent-inspector-line span { color: #94a3b8; }
      .mcagent-inspector-line strong { font-weight: 500; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mcagent-inspector-list { margin-top: 6px; border-top: 1px solid rgba(148, 163, 184, 0.2); padding-top: 6px; white-space: pre-line; color: #cbd5e1; line-height: 16px; max-height: 64px; overflow: hidden; }
      .mcagent-viewport-hint { position: absolute; z-index: 3; left: 10px; bottom: 10px; padding: 3px 8px; border-radius: 6px; background: rgba(9, 15, 25, 0.62); color: rgba(226, 232, 240, 0.7); font-size: 11px; pointer-events: none; }
      .mcagent-viewport-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 10px 12px; border-top: 1px solid var(--dsw-alias-border-l1); }
      .mcagent-group { display: inline-flex; gap: 3px; padding: 2px; border-radius: 9px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); }
      .mcagent-group .mcagent-btn { border-radius: 6px; padding: 3px 7px; font-size: 11px; }
      .mcagent-group .mcagent-btn.active { background: var(--dsw-alias-bg-layer-1); border-color: var(--dsw-alias-border-l2); }
      .mcagent-vitals-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 16px; }
      .mcagent-vital-label { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 4px; }
      .mcagent-vital-label strong { font-weight: 500; }
      .mcagent-bar { height: 6px; border-radius: 99px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
      .mcagent-bar > span { display: block; height: 100%; border-radius: 99px; }
      .mcagent-bar > .mcagent-bar-hp { background: var(--dsw-alias-state-error-primary); }
      .mcagent-bar > .mcagent-bar-food { background: var(--dsw-alias-state-warn-primary); }
      .mcagent-bar > .mcagent-bar-ox { background: var(--dsw-alias-brand-primary); }
      .mcagent-bar > .mcagent-bar-xp { background: var(--dsw-alias-state-success-primary); }
      .mcagent-mini-section { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--dsw-alias-border-l1); }
      .mcagent-mini-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; font-size: 12px; font-weight: 500; }
      .mcagent-chip-wrap { display: flex; flex-wrap: wrap; gap: 5px; }
      .mcagent-inv-chip { display: inline-flex; gap: 4px; align-items: center; padding: 2px 7px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); font-size: 11px; color: var(--dsw-alias-label-secondary); }
      .mcagent-inv-chip b { color: var(--dsw-alias-label-primary); font-weight: 500; }
      .mcagent-warn-strip { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 10px; }
      .mcagent-warn-pill { font-size: 11px; padding: 2px 7px; border-radius: 6px; color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, var(--dsw-alias-border-l1)); }
      .mcagent-warn-pill.critical { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, var(--dsw-alias-border-l1)); }
      .mcagent-kv-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 14px; margin-top: 10px; font-size: 11px; }
      .mcagent-kv-grid > div { display: flex; justify-content: space-between; gap: 8px; min-width: 0; }
      .mcagent-kv-grid .k { color: var(--dsw-alias-label-secondary); }
      .mcagent-kv-grid .v { text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mcagent-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
      .mcagent-engine-box { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); font-size: 11px; color: var(--dsw-alias-label-secondary); margin-top: 8px; word-break: break-word; }
      .mcagent-engine-box:first-of-type { margin-top: 0; }
      .mcagent-deck { margin-top: 14px; }
      .mcagent-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; padding: 8px 10px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .mcagent-tab { border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; padding: 8px 10px 9px; border-bottom: 2px solid transparent; margin-bottom: -1px; display: inline-flex; align-items: center; gap: 5px; }
      .mcagent-tab:hover { color: var(--dsw-alias-label-primary); }
      .mcagent-tab.active { color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsw-alias-brand-primary); font-weight: 500; }
      .mcagent-badge { display: inline-flex; min-width: 17px; justify-content: center; padding: 0 5px; border-radius: 99px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 10px; line-height: 16px; }
      .mcagent-deck-summary { margin-left: auto; padding: 4px 8px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
      .mcagent-deck-summary.busy { color: var(--dsw-alias-state-warn-primary); }
      .mcagent-deck-body { padding: 12px 14px 14px; }
      .mcagent-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-bottom: 10px; }
      .mcagent-pills { display: flex; flex-wrap: wrap; gap: 4px; }
      .mcagent-pill-btn { border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; cursor: pointer; padding: 3px 8px; border-radius: 999px; }
      .mcagent-pill-btn:hover { color: var(--dsw-alias-label-primary); }
      .mcagent-pill-btn.active { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 25%, transparent); }
      .mcagent-kpi-row { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 10px; }
      .mcagent-kpi { padding: 8px 10px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); }
      .mcagent-kpi .k { font-size: 11px; color: var(--dsw-alias-label-secondary); }
      .mcagent-kpi .v { font-size: 19px; line-height: 26px; font-weight: 600; }
      .mcagent-tool-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; }
      .mcagent-tool-card { padding: 9px 10px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); min-width: 0; }
      .mcagent-tool-card.running { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 50%, var(--dsw-alias-border-l1)); }
      .mcagent-tool-card.error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1)); }
      .mcagent-tool-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
      .mcagent-tool-name { font-weight: 500; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mcagent-tool-title { margin-top: 3px; font-size: 11px; color: var(--dsw-alias-label-secondary); min-height: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mcagent-tool-metrics { display: flex; flex-wrap: wrap; gap: 4px 9px; margin-top: 7px; font-size: 10px; color: var(--dsw-alias-label-secondary); }
      .mcagent-tool-err { margin-top: 5px; font-size: 10px; color: var(--dsw-alias-state-error-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mcagent-tool-actions { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 8px; }
      .mcagent-table-wrap { overflow-x: auto; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; margin-top: 8px; }
      .mcagent-table { width: 100%; border-collapse: collapse; font-size: 11px; }
      .mcagent-table th { text-align: left; font-weight: 500; color: var(--dsw-alias-label-secondary); padding: 7px 9px; border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); white-space: nowrap; }
      .mcagent-table td { padding: 7px 9px; border-bottom: 1px solid var(--dsw-alias-border-l1); vertical-align: top; }
      .mcagent-table tr:last-child td { border-bottom: 0; }
      .mcagent-table td.wrap { max-width: 360px; word-break: break-word; color: var(--dsw-alias-label-secondary); }
      .mcagent-subblock { margin-top: 16px; }
      .mcagent-subblock h3 { margin: 0 0 8px; font-size: 12px; font-weight: 500; }
      .mcagent-split { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: 14px; }
      .mcagent-ext-grid { display: grid; gap: 8px; }
      .mcagent-ext-card { padding: 9px 10px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); }
      .mcagent-ext-card .t { font-size: 11px; font-weight: 500; }
      .mcagent-ext-card .d { margin-top: 3px; font-size: 11px; color: var(--dsw-alias-label-secondary); word-break: break-word; }
      .mcagent-event-feed { max-height: 360px; overflow: auto; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-layer-2); padding: 5px 8px; }
      .mcagent-event-row { display: grid; grid-template-columns: 62px 118px minmax(0, 1fr); gap: 8px; padding: 4px 0; border-bottom: 1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 65%, transparent); font-size: 11px; }
      .mcagent-event-row:last-child { border-bottom: 0; }
      .mcagent-event-time { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
      .mcagent-event-type { color: var(--dsw-alias-brand-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mcagent-event-msg { color: var(--dsw-alias-label-primary); word-break: break-word; }
      .mcagent-form-row { display: flex; gap: 8px; align-items: flex-end; flex-wrap: wrap; }
      .mcagent-field { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--dsw-alias-label-secondary); min-width: 0; }
      .mcagent-field > input, .mcagent-field > select, .mcagent-field > textarea { color: var(--dsw-alias-label-primary); }
      .mcagent-field.grow { flex: 1 1 180px; }
      .mcagent-check { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: var(--dsw-alias-label-secondary); cursor: pointer; }
      .mcagent-check input { accent-color: var(--dsw-alias-brand-primary); }
      .mcagent-status-dot { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
      .mcagent-status-dot::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
      .mcagent-status-dot.ok::before { background: var(--dsw-alias-state-success-primary); }
      .mcagent-status-dot.error::before { background: var(--dsw-alias-state-error-primary); }
      .mcagent-status-dot.warn::before { background: var(--dsw-alias-state-warn-primary); }
      .mcagent-status-dot.busy::before { background: var(--dsw-alias-brand-primary); }
      .mcagent-modal-backdrop { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 24px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 28%, transparent); }
      .mcagent-modal { width: min(720px, 100%); max-height: 88vh; display: flex; flex-direction: column; background: var(--dsw-alias-bg-overlay); border: 1px solid var(--dsw-alias-border-l2); border-radius: 14px; box-shadow: 0 18px 60px color-mix(in srgb, var(--dsw-alias-label-primary) 24%, transparent); overflow: hidden; }
      .mcagent-modal.wide { width: min(900px, 100%); }
      .mcagent-modal-head { display: flex; align-items: center; justify-content: space-between; padding: 13px 16px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .mcagent-modal-head h3 { margin: 0; font-size: 14px; font-weight: 600; }
      .mcagent-modal-body { padding: 14px 16px 16px; overflow: auto; display: flex; flex-direction: column; gap: 10px; }
      .mcagent-modal-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 4px; }
      .mcagent-toast-stack { position: fixed; right: 18px; bottom: 18px; z-index: 1100; display: flex; flex-direction: column; gap: 8px; max-width: min(420px, calc(100vw - 36px)); }
      .mcagent-toast { padding: 9px 12px; border-radius: 9px; background: var(--dsw-alias-bg-overlay); border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); font-size: 12px; box-shadow: 0 8px 24px color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent); }
      .mcagent-toast.error { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
      .mcagent-runtime-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 8px 14px; margin-bottom: 10px; }
      .mcagent-runtime-item { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); min-width: 0; }
      .mcagent-runtime-item .k { font-size: 10px; color: var(--dsw-alias-label-secondary); }
      .mcagent-runtime-item .v { font-size: 12px; overflow-wrap: anywhere; }
      .mcagent-checkbox-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 8px 14px; margin: 8px 0; }
      .mcagent-settings-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; margin-top: 8px; }
      .mcagent-logbox { margin: 8px 0 0; padding: 9px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 16px; max-height: 190px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
      .mcagent-provisioning { padding: 20px; display: flex; flex-direction: column; gap: 8px; }
      .mcagent-spinner { width: 14px; height: 14px; border: 2px solid var(--dsw-alias-border-l2); border-top-color: var(--dsw-alias-brand-primary); border-radius: 50%; display: inline-block; animation: mcagent-spin 0.8s linear infinite; vertical-align: -2px; }
      @keyframes mcagent-spin { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) { .mcagent-spinner { animation: none; } }
      @media (max-width: 1024px) { .mcagent-layout { grid-template-columns: minmax(0, 1fr); } .mcagent-split { grid-template-columns: minmax(0, 1fr); } }
      @media (max-width: 720px) { .mcagent-shell { padding: 16px 14px 44px; } .mcagent-kpi-row { grid-template-columns: repeat(2, minmax(0, 1fr)); } .mcagent-inspector { display: none; } .mcagent-viewport-stage { height: 340px; } .mcagent-event-row { grid-template-columns: 54px 96px minmax(0, 1fr); } }
    `;

    function Styles() {
      return h('style', null, PAGE_CSS);
    }

    function PanelIcon({ size = 16 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M12 3.5 20 8l-8 4.5L4 8Z', fill: 'currentColor', fillOpacity: 0.14 }),
        h('path', { d: 'M4 8l8 4.5v7.5L4 15.5Z' }),
        h('path', { d: 'M20 8l-8 4.5v7.5l8-4.5Z' }),
        h('path', { d: 'M8.5 12.2v3.8M15.5 12.2v3.8' }),
      );
    }

    function Spinner() {
      return h('span', { className: 'mcagent-spinner', 'aria-hidden': 'true' });
    }

    function Chip({ kind, children, title }) {
      return h('span', { className: `mcagent-chip ${kind ? `mcagent-chip-${kind}` : ''}`, title }, children);
    }

    function Button({ variant = '', size = '', type = 'button', disabled, onClick, title, children, ...rest }) {
      return h('button', {
        type,
        disabled,
        title,
        onClick,
        className: `mcagent-btn ${variant ? `mcagent-btn-${variant}` : ''} ${size ? `mcagent-btn-${size}` : ''}`,
        ...rest,
      }, children);
    }

    function Modal({ title, onClose, children, wide = false }) {
      const dialogRef = useRef(null);
      const onCloseRef = useRef(onClose);
      onCloseRef.current = onClose;
      useEffect(() => {
        const dialog = dialogRef.current;
        const previous = document.activeElement;
        const focusable = () => {
          if (!dialog) return [];
          return Array.from(dialog.querySelectorAll(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          )).filter((el) => el.offsetParent !== null || el === dialog);
        };
        const first = focusable()[0];
        (first || dialog)?.focus?.();
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onCloseRef.current?.();
            return;
          }
          if (event.key !== 'Tab') return;
          const items = focusable();
          if (!items.length) {
            event.preventDefault();
            dialog?.focus?.();
            return;
          }
          const firstItem = items[0];
          const lastItem = items[items.length - 1];
          if (event.shiftKey && (document.activeElement === firstItem || document.activeElement === dialog)) {
            event.preventDefault();
            lastItem.focus();
          } else if (!event.shiftKey && document.activeElement === lastItem) {
            event.preventDefault();
            firstItem.focus();
          }
        };
        window.addEventListener('keydown', onKey);
        return () => {
          window.removeEventListener('keydown', onKey);
          if (previous && typeof previous.focus === 'function') {
            try { previous.focus(); } catch { /* ignore */ }
          }
        };
      }, []);
      return h('div', {
        className: 'mcagent-modal-backdrop',
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose?.(); },
      },
        h('div', { ref: dialogRef, tabIndex: -1, className: `mcagent-modal ${wide ? 'wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
          h('div', { className: 'mcagent-modal-head' },
            h('h3', null, title),
            h(Button, { size: 'sm', onClick: onClose, 'aria-label': 'Close' }, '✕'),
          ),
          h('div', { className: 'mcagent-modal-body' }, children),
        ),
      );
    }

    /* ---------------- WebGL world renderer (same code as standalone WebUI) ---------------- */

    let webglViewerModulePromise = null;
    function loadWebglViewerModule() {
      if (!webglViewerModulePromise) {
        webglViewerModulePromise = import(NETWORK + '/proxy/ui/voxel-viewer.js').catch((error) => {
          webglViewerModulePromise = null;
          throw error;
        });
      }
      return webglViewerModulePromise;
    }

    function WebglWorldView({ world, mode, opacity, viewerRef, t }) {
      const canvasRef = useRef(null);
      const hudRef = useRef(null);
      const moduleRef = useRef(null);
      const [ready, setReady] = useState(false);
      const [error, setError] = useState(null);

      useEffect(() => {
        let cancelled = false;
        let viewer = null;
        (async () => {
          try {
            const mod = await loadWebglViewerModule();
            if (cancelled) return;
            moduleRef.current = mod;
            viewer = new mod.VoxelViewer(canvasRef.current, hudRef.current);
            if (!viewer.supported) throw new Error(t('world.webglUnsupported'));
            viewer.setCameraMode(mode);
            viewer.setOpacityMode(opacity);
            if (viewerRef) viewerRef.current = viewer;
            setReady(true);
          } catch (err) {
            if (!cancelled) setError(err?.message || String(err));
          }
        })();
        return () => {
          cancelled = true;
          try { viewer?.destroy?.(); } catch { /* ignore */ }
          if (viewerRef?.current === viewer) viewerRef.current = null;
        };
      }, []);

      useEffect(() => {
        const viewer = viewerRef?.current;
        if (!viewer || !ready) return;
        viewer.setCameraMode(mode);
      }, [mode, ready]);

      useEffect(() => {
        const viewer = viewerRef?.current;
        if (!viewer || !ready) return;
        viewer.setOpacityMode(opacity);
      }, [opacity, ready]);

      useEffect(() => {
        const viewer = viewerRef?.current;
        const mod = moduleRef.current;
        if (!viewer || !mod || !ready) return;
        if (world?.inWorld && world?.bot) viewer.setWorldData(world);
        else viewer.setWorldData(mod.buildOfflineDemoWorld(performance.now() / 1000));
      }, [world, ready]);

      return h(React.Fragment, null,
        h('canvas', { ref: canvasRef, className: 'mcagent-voxel-canvas', 'aria-label': t('world.title') }),
        h('canvas', { ref: hudRef, className: 'mcagent-hud-canvas', 'aria-hidden': 'true' }),
        !ready && !error && h('div', { className: 'mcagent-viewer-status' }, h(Spinner), ' ', t('world.viewerLoading')),
        error && h('div', { className: 'mcagent-viewer-status mcagent-error', role: 'alert' }, t('world.viewerError') + ': ' + error),
      );
    }

    /* ------------------------------ main page ------------------------------- */

    const DEFAULT_CT_CODE = [
      "const st = await mc.state();",
      "if (st.food < 16) await mc.inventory({ action: 'eat' });",
      "return { ok: true, pos: st.blockPosition, food: st.food };",
    ].join('\n');
    const DEFAULT_CT_STEPS = JSON.stringify([
      { id: 'st', tool: 'state' },
      { id: 'obs', tool: 'observe', args: { radius: 8 } },
    ], null, 2);

    function eventCategory(type) {
      const s = String(type || '');
      if (s === 'chat') return 'chat';
      if (s.startsWith('tool_') || s === 'custom_tool_updated') return 'tool';
      if (s.startsWith('idle_')) return 'idle';
      if (s.startsWith('queue_') || s.startsWith('step_')) return 'queue';
      if (['death', 'respawn', 'health_low', 'under_attack', 'hostile_encounter', 'disconnected', 'connected'].includes(s)) return 'danger';
      return 'other';
    }

    function eventBody(ev) {
      const d = ev.data || {};
      if (ev.type === 'chat') {
        return `${d.sender ? `<${d.sender}> ` : ''}${d.text || d.message || JSON.stringify(d)}`;
      }
      try { return JSON.stringify(d); } catch { return String(d); }
    }

    function useRuntimeStatus(pollMs = 1200) {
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
          const result = await refresh();
          if (cancelled) return;
          timer = setTimeout(load, pollMs);
        };
        load();
        return () => {
          cancelled = true;
          if (timer) clearTimeout(timer);
        };
      }, [pollMs, refresh]);
      return { runtime, error, refresh, setRuntime };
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
          else if (path === '/settings') {
            setDirty(false);
            toast(t('runtime.saved'), 'ok');
          }
          await refreshRuntime();
          if (path !== '/settings' && path !== '/check-update') toast(t('runtime.actionDone'), 'ok');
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

      const phaseLabel = t(`runtime.phase.${runtime.phase}`) || runtime.phase;
      const modeLabel = runtime.mode ? t(`runtime.mode.${runtime.mode}`) : t('runtime.mode.none');
      const logs = (runtime.logs || []).slice(-120).join('\n');
      const updateText = checkResult
        ? (checkResult.updateAvailable
          ? t('runtime.updateAvailable', { remote: checkResult.remoteVersion || '?', local: checkResult.localVersion || '?' })
          : t('runtime.noUpdate'))
        : '';
      const active = Boolean(busy);
      const statusKind = runtime.phase === 'running' ? 'ok' : runtime.phase === 'error' ? 'error' : 'busy';

      return h('div', { className: cardClass },
        h('div', { className: 'mcagent-card-head' },
          h('div', null,
            h('h2', null, t('runtime.title')),
            !compact && h('div', { className: 'mcagent-muted', style: { fontSize: 11, marginTop: 2 } }, t('runtime.subtitle')),
          ),
          h('span', { className: `mcagent-status-dot ${statusKind}` }, phaseLabel),
        ),
        h('div', { className: 'mcagent-card-body' },
          h('div', { className: 'mcagent-runtime-grid' },
            h('div', { className: 'mcagent-runtime-item' },
              h('span', { className: 'k' }, t('runtime.phase')),
              h('span', { className: 'v' }, `${phaseLabel}${busy ? ` · ${t('runtime.working')}` : ''}`),
            ),
            h('div', { className: 'mcagent-runtime-item' },
              h('span', { className: 'k' }, t('runtime.mode')),
              h('span', { className: 'v' }, modeLabel),
            ),
            h('div', { className: 'mcagent-runtime-item' },
              h('span', { className: 'k' }, t('runtime.version')),
              h('span', { className: 'v' }, runtime.version || '—'),
            ),
            h('div', { className: 'mcagent-runtime-item' },
              h('span', { className: 'k' }, t('runtime.address')),
              h('span', { className: 'v' }, `${runtime.baseUrl} · ${runtime.healthy ? t('runtime.healthy') : t('runtime.unhealthy')}`),
            ),
            h('div', { className: 'mcagent-runtime-item' },
              h('span', { className: 'k' }, t('runtime.installDir')),
              h('span', { className: 'v' }, runtime.installDir || '—'),
            ),
            runtime.localCheckoutRoot && h('div', { className: 'mcagent-runtime-item' },
              h('span', { className: 'k' }, t('runtime.localCheckout')),
              h('span', { className: 'v' }, runtime.localCheckoutRoot),
            ),
            (runtime.managedPid || runtime.health?.pid) && h('div', { className: 'mcagent-runtime-item' },
              h('span', { className: 'k' }, runtime.managedPid ? t('runtime.managedPid') : t('runtime.pid')),
              h('span', { className: 'v' }, String(runtime.managedPid || runtime.health?.pid)),
            ),
            runtime.lastError && h('div', { className: 'mcagent-runtime-item' },
              h('span', { className: 'k' }, t('runtime.lastError')),
              h('span', { className: 'v mcagent-error' }, runtime.lastError),
            ),
            runtimeError && h('div', { className: 'mcagent-runtime-item' },
              h('span', { className: 'k' }, 'Host API'),
              h('span', { className: 'v mcagent-error' }, runtimeError),
            ),
          ),
          h('div', { className: 'mcagent-row' },
            h(Button, { variant: 'primary', size: 'sm', disabled: active || runtime.mode === 'external' && runtime.healthy, onClick: () => runAction('start', '/start') }, t('runtime.start')),
            h(Button, { size: 'sm', disabled: active || !runtime.healthy || runtime.mode === 'external', onClick: () => runAction('stop', '/stop') }, t('runtime.stop')),
            h(Button, { size: 'sm', disabled: active || (runtime.mode === 'external' && runtime.healthy), onClick: () => runAction('restart', '/restart') }, t('runtime.restart')),
            h(Button, { size: 'sm', disabled: active || (runtime.mode === 'external' && runtime.healthy), onClick: () => runAction('install', '/install') }, t('runtime.install')),
            h(Button, { size: 'sm', disabled: active, onClick: () => runAction('check-update', '/check-update') }, busy === 'check-update' ? t('runtime.checking') : t('runtime.checkUpdate')),
            h(Button, { variant: 'soft', size: 'sm', disabled: active || (runtime.mode === 'external' && runtime.healthy), onClick: () => runAction('update', '/update') }, t('runtime.update')),
          ),
          updateText && h('div', { className: 'mcagent-muted', style: { marginTop: 8 } }, t('runtime.updateResult', { text: updateText })),
          draft && h('div', { style: { marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
            h('div', { style: { fontSize: 12, fontWeight: 500 } }, t('runtime.settings')),
            h('div', { className: 'mcagent-checkbox-grid' },
              h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: Boolean(draft.autoStart), onChange: (e) => updateField('autoStart', e.target.checked) }), t('runtime.autoStart')),
              h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: Boolean(draft.autoInstall), onChange: (e) => updateField('autoInstall', e.target.checked) }), t('runtime.autoInstall')),
              h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: Boolean(draft.useLocalCheckout), onChange: (e) => updateField('useLocalCheckout', e.target.checked) }), t('runtime.useLocalCheckout')),
              h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: Boolean(draft.updateLocalCheckout), onChange: (e) => updateField('updateLocalCheckout', e.target.checked) }), t('runtime.updateLocalCheckout')),
              h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: Boolean(draft.autoUpdate), onChange: (e) => updateField('autoUpdate', e.target.checked) }), t('runtime.autoUpdate')),
            ),
            h('div', { className: 'mcagent-settings-fields' },
              h('label', { className: 'mcagent-field' }, t('runtime.updateIntervalHours'),
                h('input', { className: 'mcagent-input', type: 'number', min: 0, max: 720, value: draft.updateIntervalHours ?? 0, onChange: (e) => updateField('updateIntervalHours', Number(e.target.value)) }),
              ),
              h('label', { className: 'mcagent-field' }, t('runtime.branch'),
                h('input', { className: 'mcagent-input', type: 'text', value: draft.branch || '', onChange: (e) => updateField('branch', e.target.value) }),
              ),
              h('label', { className: 'mcagent-field' }, t('runtime.installDirLabel'),
                h('input', { className: 'mcagent-input', type: 'text', value: draft.installDir || '', placeholder: runtime.installDir || '', onChange: (e) => updateField('installDir', e.target.value) }),
              ),
              h('label', { className: 'mcagent-field' }, t('runtime.sourceUrl'),
                h('input', { className: 'mcagent-input', type: 'text', value: draft.sourceUrl || '', placeholder: 'https://…/tar.gz', onChange: (e) => updateField('sourceUrl', e.target.value) }),
              ),
              h('label', { className: 'mcagent-field' }, t('runtime.sourceSha256'),
                h('input', { className: 'mcagent-input', type: 'text', value: draft.sourceSha256 || '', placeholder: 'sha256 (optional)', spellCheck: false, onChange: (e) => updateField('sourceSha256', e.target.value) }),
              ),
            ),
            h('div', { className: 'mcagent-row', style: { marginTop: 10 } },
              h(Button, { variant: 'primary', size: 'sm', disabled: active || !dirty, onClick: saveSettings }, busy === 'settings' ? t('runtime.working') : t('common.save')),
              h(Button, { size: 'sm', disabled: active, onClick: () => refreshRuntime() }, t('common.refresh')),
            ),
          ),
          h('div', { className: 'mcagent-subblock' },
            h('h3', null, t('runtime.logs')),
            h('pre', { className: 'mcagent-logbox' }, logs || t('runtime.noLogs')),
          ),
        ),
      );
    }

    function RuntimeSettingsSection(props) {
      const t = makeTranslator(props.t);
      const { runtime, error, refresh } = useRuntimeStatus(1500);
      const [toasts, setToasts] = useState([]);
      const toast = useCallback((message, kind = 'ok') => {
        const id = `${Date.now()}-${Math.random()}`;
        setToasts((prev) => [...prev.slice(-3), { id, message, kind }]);
        setTimeout(() => setToasts((prev) => prev.filter((item) => item.id !== id)), 4000);
      }, []);
      return h(React.Fragment, null,
        h(Styles),
        h('div', { className: 'mcagent-settings-section' },
          h('p', { className: 'mcagent-settings-desc' }, t('settings.desc')),
          h(RuntimeSettingsPanel, { t, runtime, runtimeError: error, refreshRuntime: refresh, toast, compact: true, settingsSurface: true }),
        ),
        h('div', { className: 'mcagent-toast-stack' },
          toasts.map((item) => h('div', { key: item.id, className: `mcagent-toast ${item.kind === 'error' ? 'error' : ''}` }, item.message)),
        ),
      );
    }

    function CompanionPage(props) {
      const t = makeTranslator(props.t);
      const { runtime, error: runtimeError, refresh: refreshRuntime } = useRuntimeStatus(1200);
      const [dash, setDash] = useState(null);
      const [dashError, setDashError] = useState(null);
      const [world, setWorld] = useState(null);
      const [events, setEvents] = useState([]);
      const [eventsError, setEventsError] = useState(null);
      const [eventsLastId, setEventsLastId] = useState(0);
      const eventsLastIdRef = useRef(0);
      const [activeTab, setActiveTab] = useState('builtin');
      const [builtinCat, setBuiltinCat] = useState('all');
      const [builtinSearch, setBuiltinSearch] = useState('');
      const [usedOnly, setUsedOnly] = useState(false);
      const [customFilter, setCustomFilter] = useState('all');
      const [customSearch, setCustomSearch] = useState('');
      const [eventFilter, setEventFilter] = useState('all');
      const [chatText, setChatText] = useState('');
      const [worldRadius, setWorldRadius] = useState(9);
      const [worldRefreshMs, setWorldRefreshMs] = useState(1500);
      const [cameraMode, setCameraMode] = useState('third_person');
      const [opacityMode, setOpacityMode] = useState('smart');
      const worldViewerRef = useRef(null);
      const [idlePreset, setIdlePreset] = useState('');
      const [modal, setModal] = useState(null);
      const [toasts, setToasts] = useState([]);
      const [actionBusy, setActionBusy] = useState(null);
      const [viewTime, setViewTime] = useState(() => Date.now());
      const importInputRef = useRef(null);
      const toastTimers = useRef(new Set());

      const toast = useCallback((message, kind = 'ok') => {
        const id = `${Date.now()}-${Math.random()}`;
        setToasts((prev) => [...prev.slice(-3), { id, message, kind }]);
        const timer = setTimeout(() => {
          toastTimers.current.delete(timer);
          setToasts((prev) => prev.filter((item) => item.id !== id));
        }, 4200);
        toastTimers.current.add(timer);
      }, []);
      useEffect(() => () => {
        for (const timer of toastTimers.current) clearTimeout(timer);
        toastTimers.current.clear();
      }, []);

      const healthy = Boolean(runtime?.healthy);

      useEffect(() => {
        if (!healthy) return undefined;
        let cancelled = false;
        const load = async () => {
          try {
            const result = await mcApi('/api/dashboard');
            if (!cancelled) {
              setDash(result);
              setDashError(null);
              if (result?.events?.items?.length) {
                setEvents((prev) => {
                  if (prev.length) return prev;
                  eventsLastIdRef.current = result.events.lastId || 0;
                  setEventsLastId(eventsLastIdRef.current);
                  return result.events.items.slice(-40);
                });
              }
            }
          } catch (err) {
            if (!cancelled) setDashError(err?.message || String(err));
          }
        };
        load();
        const timer = setInterval(load, 2000);
        return () => { cancelled = true; clearInterval(timer); };
      }, [healthy]);

      useEffect(() => {
        if (!healthy) return undefined;
        let cancelled = false;
        const load = async () => {
          try {
            const result = await mcApi(`/api/events?since=${eventsLastIdRef.current}`);
            if (cancelled) return;
            setEventsError(null);
            const items = Array.isArray(result?.events) ? result.events : [];
            if (items.length) {
              eventsLastIdRef.current = Math.max(eventsLastIdRef.current, Number(result.lastId) || 0, ...items.map((e) => Number(e.id) || 0));
              setEventsLastId(eventsLastIdRef.current);
              setEvents((prev) => {
                const seen = new Set(prev.map((e) => e.id));
                const next = prev.slice();
                for (const item of items) {
                  if (!seen.has(item.id)) next.push(item);
                }
                return next.slice(-200);
              });
            }
          } catch (err) {
            if (!cancelled) setEventsError(err?.message || String(err));
          }
        };
        load();
        const timer = setInterval(load, 1500);
        return () => { cancelled = true; clearInterval(timer); };
      }, [healthy]);

      useEffect(() => {
        if (!healthy) {
          setWorld(null);
          return undefined;
        }
        let cancelled = false;
        const load = async () => {
          try {
            const result = await mcApi(`/api/world/view?radius=${worldRadius}`);
            if (!cancelled) setWorld(result);
          } catch { /* keep last view */ }
        };
        load();
        if (worldRefreshMs > 0) {
          const timer = setInterval(load, worldRefreshMs);
          return () => { cancelled = true; clearInterval(timer); };
        }
        return () => { cancelled = true; };
      }, [healthy, worldRadius, worldRefreshMs]);

      useEffect(() => {
        const timer = setInterval(() => setViewTime(Date.now()), 1000);
        return () => clearInterval(timer);
      }, []);

      const st = dash?.status || {};
      const connected = Boolean(st.connected);
      const inWorld = Boolean(st.inWorld);
      const idle = dash?.idle || {};
      const idleCfg = idle.config || {};
      const idleActive = Boolean(idle.active);
      const worldInWorld = Boolean(world?.inWorld && world?.bot);
      const bot = world?.bot || null;
      const origin = world?.origin || { x: 0, y: 64, z: 0 };

      useEffect(() => {
        if (idleCfg.preset && idleCfg.preset !== idlePreset) setIdlePreset(idleCfg.preset);
        else if (!idlePreset && Array.isArray(idle.presets) && idle.presets.length && !idleCfg.preset) setIdlePreset(idle.presets[0].id);
      }, [idleCfg.preset, idle.presets, idlePreset]);

      const runAction = async (label, fn) => {
        setActionBusy(label);
        try {
          await fn();
        } catch (err) {
          toast(err?.message || String(err), 'error');
        } finally {
          setActionBusy(null);
        }
      };
      const refreshDashboard = async () => {
        if (!healthy) return;
        try {
          const result = await mcApi('/api/dashboard');
          setDash(result);
          setDashError(null);
        } catch { /* ignore */ }
      };
      const refreshWorld = async () => {
        if (!healthy) return;
        try { setWorld(await mcApi(`/api/world/view?radius=${worldRadius}`)); } catch { /* ignore */ }
      };

      const toggleIdle = () => runAction('idle', async () => {
        const res = await mcPost('/api/tool', { tool: 'idle', args: { action: 'toggle' } });
        toast(res?.active ? t('status.idleOn', { mode: res.config?.preset || res.config?.mode || 'on' }) : t('status.idleOff'), 'ok');
        await refreshDashboard();
      });
      const applyIdlePreset = () => runAction('idle', async () => {
        if (!idlePreset) return;
        await mcPost('/api/tool', { tool: 'idle', args: { preset: idlePreset } });
        toast(t('idle.enablePreset'), 'ok');
        await refreshDashboard();
      });
      const setIdleHome = () => runAction('idle', async () => {
        const res = await mcPost('/api/tool', { tool: 'idle', args: { action: 'set_home' } });
        toast(`Home: ${res?.waypoint ? `${res.waypoint.x}, ${res.waypoint.y}, ${res.waypoint.z}` : 'set'}`, 'ok');
        await Promise.all([refreshDashboard(), refreshWorld()]);
      });
      const emergencyStop = () => runAction('stop', async () => {
        await mcPost('/api/tool', { tool: 'stop', args: { reason: 'Stopped from DSH WebUI' } });
        toast(t('actions.stop'), 'ok');
        await refreshDashboard();
      });
      const queueAction = (action) => runAction('queue', async () => {
        await mcPost('/api/tool', { tool: 'queue', args: { action } });
        toast(action, 'ok');
        await refreshDashboard();
      });
      const sendChat = async () => {
        const msg = chatText.trim();
        if (!msg) return;
        try {
          await mcPost('/api/tool', { tool: 'chat', args: { message: msg } });
          setChatText('');
          toast(t('events.sent'), 'ok');
        } catch (err) {
          toast(err?.message || String(err), 'error');
        }
      };
      const connectSubmit = async (form) => {
        setModal({ type: 'connect', busy: true });
        try {
          const res = await mcPost('/api/connect', {
            hostPort: form.hostPort.trim(),
            username: form.username.trim(),
            mode: form.mode,
          });
          setModal(null);
          toast(`Connected ${res?.host || ''}:${res?.port || ''} (${res?.mode || form.mode})`, 'ok');
          await Promise.all([refreshDashboard(), refreshWorld()]);
        } catch (err) {
          toast(err?.message || String(err), 'error');
          setModal({ type: 'connect', busy: false });
        }
      };
      const disconnect = async () => {
        try {
          await mcPost('/api/disconnect', {});
          setModal(null);
          toast(t('connect.disconnect'), 'ok');
          await Promise.all([refreshDashboard(), refreshWorld()]);
        } catch (err) {
          toast(err?.message || String(err), 'error');
        }
      };

      const openCustomEditor = (def) => {
        if (def) {
          setModal({
            type: 'custom',
            editing: true,
            busy: false,
            draft: {
              name: def.name || '',
              title: def.title || '',
              description: def.description || '',
              kind: def.toolKind || 'script',
              tags: (def.tags || []).join(', '),
              timeoutMs: def.timeoutMs ?? '',
              maxCalls: def.maxCalls ?? '',
              defaultArgs: JSON.stringify(def.defaultArgs || {}, null, 2),
              paramsSchema: JSON.stringify(def.paramsSchema || {}, null, 2),
              code: def.code || DEFAULT_CT_CODE,
              steps: def.steps ? JSON.stringify(def.steps, null, 2) : DEFAULT_CT_STEPS,
            },
          });
        } else {
          setModal({
            type: 'custom',
            editing: false,
            busy: false,
            draft: {
              name: '',
              title: '',
              description: '',
              kind: 'script',
              tags: '',
              timeoutMs: '',
              maxCalls: '',
              defaultArgs: '{}',
              paramsSchema: '{}',
              code: DEFAULT_CT_CODE,
              steps: DEFAULT_CT_STEPS,
            },
          });
        }
      };
      const buildCustomPayload = (draft) => {
        const payload = {
          name: draft.name.trim(),
          title: draft.title.trim() || draft.name.trim(),
          description: draft.description.trim(),
          kind: draft.kind,
          tags: draft.tags.split(',').map((s) => s.trim()).filter(Boolean),
          defaultArgs: JSON.parse(draft.defaultArgs || '{}'),
          paramsSchema: JSON.parse(draft.paramsSchema || '{}'),
        };
        if (String(draft.timeoutMs).trim()) payload.timeoutMs = Number(draft.timeoutMs);
        if (String(draft.maxCalls).trim()) payload.maxCalls = Number(draft.maxCalls);
        if (draft.kind === 'script') payload.code = draft.code;
        else payload.steps = JSON.parse(draft.steps);
        return payload;
      };
      const validateCustomDraft = async (draft, setDraftResult) => {
        try {
          const payload = buildCustomPayload(draft);
          const res = await mcPost('/api/custom-tools/validate', payload);
          setDraftResult({
            ok: true,
            message: t('customModal.validated', {
              kind: res?.kind || payload.kind,
              extra: res?.preview ? ` · ${res.preview.totalSteps}` : '',
            }) + (res?.warnings?.length ? ` · ${res.warnings.join('; ')}` : ''),
          });
        } catch (err) {
          setDraftResult({ ok: false, message: err?.message || String(err) });
        }
      };
      const saveCustomDraft = async (modalState) => {
        setModal((prev) => (prev ? { ...prev, busy: true } : prev));
        try {
          const payload = buildCustomPayload(modalState.draft);
          await mcPost('/api/custom-tools', payload);
          setModal(null);
          toast(`custom:${payload.name}`, 'ok');
          await refreshDashboard();
        } catch (err) {
          setModal((prev) => (prev ? { ...prev, busy: false } : prev));
          toast(err?.message || String(err), 'error');
        }
      };
      const toggleCustom = async (def) => {
        try {
          await hostApi(`/proxy/api/custom-tools/${encodeURIComponent(def.name)}`, { method: 'PATCH', body: { enabled: def.enabled === false } });
          await refreshDashboard();
        } catch (err) { toast(err?.message || String(err), 'error'); }
      };
      const deleteCustom = async (def) => {
        try {
          if (typeof window.confirm === 'function'
            && !window.confirm(t('custom.confirmDelete', { name: def.name }))) return;
        } catch {
          /* confirmation unavailable */
        }
        try {
          await hostApi(`/proxy/api/custom-tools/${encodeURIComponent(def.name)}`, { method: 'DELETE' });
          await refreshDashboard();
        } catch (err) { toast(err?.message || String(err), 'error'); }
      };
      const validateCustom = async (def) => {
        try {
          const res = await mcPost(`/api/custom-tools/${encodeURIComponent(def.name)}/validate`, {});
          toast(res?.ok === false ? (res?.error || t('runtime.actionFailed', { msg: 'validate' })) : t('common.apply'), res?.ok === false ? 'error' : 'ok');
        } catch (err) { toast(err?.message || String(err), 'error'); }
      };
      const runCustom = async (def, rawArgs) => {
        try {
          const result = await mcPost(`/api/custom-tools/${encodeURIComponent(def.name)}/run`, rawArgs);
          return result;
        } catch (err) {
          toast(err?.message || String(err), 'error');
          return null;
        }
      };
      const exportCustom = async () => {
        try {
          const data = await mcApi('/api/custom-tools/export');
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `custom-tools-${Date.now()}.json`;
          a.click();
          URL.revokeObjectURL(url);
          toast(t('custom.export'), 'ok');
        } catch (err) { toast(err?.message || String(err), 'error'); }
      };
      const importCustomFile = async (event) => {
        const file = event.target.files?.[0];
        if (!file) return;
        try {
          const parsed = JSON.parse(await file.text());
          const res = await mcPost('/api/custom-tools/import', parsed);
          toast(`Imported ${res?.imported?.length || 0}, skipped ${res?.skipped?.length || 0}, failed ${res?.errors?.length || 0}`, res?.errors?.length ? 'error' : 'ok');
          await refreshDashboard();
        } catch (err) {
          toast(err?.message || String(err), 'error');
        } finally {
          event.target.value = '';
        }
      };

      const tools = dash?.tools || { summary: {}, builtin: [], active: [], recentCalls: [], custom: [], customRuns: [] };
      const summary = tools.summary || {};
      const builtinFiltered = useMemo(() => {
        const q = builtinSearch.trim().toLowerCase();
        return (tools.builtin || []).filter((tool) => {
          if (builtinCat !== 'all' && tool.category !== builtinCat) return false;
          if (usedOnly && tool.calls === 0 && tool.inFlight === 0) return false;
          if (q && !String(tool.mcpName || '').toLowerCase().includes(q) && !String(tool.title || '').toLowerCase().includes(q)) return false;
          return true;
        });
      }, [tools.builtin, builtinCat, usedOnly, builtinSearch]);
      const customFiltered = useMemo(() => {
        const q = customSearch.trim().toLowerCase();
        return (tools.custom || []).filter((tool) => {
          const enabled = tool.enabled !== false;
          if (customFilter === 'script' && tool.toolKind !== 'script') return false;
          if (customFilter === 'sequence' && tool.toolKind !== 'sequence') return false;
          if (customFilter === 'enabled' && !enabled) return false;
          if (customFilter === 'disabled' && enabled) return false;
          if (q) {
            const hay = `${tool.name} ${tool.title || ''} ${tool.description || ''} ${(tool.tags || []).join(' ')}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
      }, [tools.custom, customFilter, customSearch]);
      const eventsFiltered = useMemo(() => {
        const list = eventFilter === 'all' ? events : events.filter((ev) => eventCategory(ev.type) === eventFilter);
        return list.slice(-120).reverse();
      }, [events, eventFilter]);

      const activeTools = Array.isArray(tools.active) ? tools.active : [];
      const presets = Array.isArray(idle.presets) ? idle.presets : [];
      const inv = dash?.inventory;
      const itemCounts = inv ? Object.entries(inv.counts || {}).sort((a, b) => b[1] - a[1]) : [];
      const itemMeta = inv?.itemMeta || {};
      const warnings = Array.isArray(st.warnings) ? st.warnings : [];
      const nav = dash?.nav || {};
      const queue = dash?.queue || {};
      const extensions = dash?.extensions || {};
      const modded = extensions.moddedRegistry || {};
      const worldVoxelCount = Number(world?.voxelCount || Math.floor((world?.voxels?.length || 0) / 4));
      const viewMode = worldInWorld ? t('world.live', { backend: world?.backend || 'live' }) : t('world.demo');
      const facing = world?.bot ? `${t('world.overlay.held', { name: world.bot.heldItemZh ? `${world.bot.heldItemZh} (${world.bot.heldItem})` : world.bot.heldItem }) }` : '';
      const now = viewTime;

      return h('div', { className: 'mcagent-page' },
        h(Styles),
        h('div', { className: 'mcagent-shell' },
          h('div', { className: 'mcagent-page-header' },
            h('div', null,
              h('h1', null, t('page.title')),
              h('p', null, t('page.subtitle')),
            ),
            h('div', { className: 'mcagent-header-actions' },
              runtime && h(Chip, { kind: runtime.healthy ? 'ok' : runtime.phase === 'error' ? 'err' : 'warn' }, `${t('runtime.healthy')} · ${runtime.phase}`),
              h(Button, { size: 'sm', variant: 'outline', onClick: () => { refreshRuntime(); refreshDashboard(); refreshWorld(); } }, t('common.refresh')),
            ),
          ),

          !runtime && h('div', { className: 'mcagent-card' },
            h('div', { className: 'mcagent-provisioning' },
              h('div', { className: 'mcagent-row' }, h(Spinner), h('strong', null, t('runtime.provisioning'))),
              runtimeError && h('div', { className: 'mcagent-error' }, runtimeError),
            ),
          ),

          runtime && !runtime.healthy && h('div', { className: 'mcagent-card' },
            h('div', { className: 'mcagent-provisioning' },
              h('div', { className: 'mcagent-row' }, runtime.phase !== 'error' && h(Spinner), h('strong', null, t('runtime.provisioning'))),
              h('div', { className: 'mcagent-muted' }, t('runtime.provisioningDesc')),
              runtime.lastError && h('div', { className: 'mcagent-error' }, runtime.lastError),
            ),
          ),

          healthy && dash && h(React.Fragment, null,
            h('div', { className: 'mcagent-card mcagent-top-card' },
              h('div', { className: 'mcagent-brand-row' },
                h('div', { className: 'mcagent-brand' },
                  h('span', { className: 'mcagent-brand-glyph' }, h(PanelIcon, { size: 22 })),
                  h('div', null,
                    h('div', { className: 'mcagent-brand-title' }, 'MinecraftAgentMux'),
                    h('div', { className: 'mcagent-brand-sub' }, t('page.subtitle')),
                  ),
                ),
                h('div', { className: 'mcagent-row' },
                  h(Button, { variant: !idleActive && !idle.enabled ? '' : 'soft', size: 'sm', disabled: Boolean(actionBusy), onClick: toggleIdle },
                    idleActive ? t('status.idleOn', { mode: idleCfg.preset || idleCfg.mode || 'on' }) : idle.enabled ? t('status.idleStandby') : t('status.idleOff'),
                  ),
                  h(Button, { variant: 'primary', size: 'sm', onClick: () => setModal({ type: 'connect', busy: false }) }, t('actions.connect')),
                  h(Button, { variant: 'danger', size: 'sm', disabled: Boolean(actionBusy), onClick: emergencyStop }, t('actions.stop')),
                ),
              ),
              h('div', { className: 'mcagent-chip-row' },
                h(Chip, { kind: connected && inWorld ? 'ok' : connected ? 'warn' : 'err' }, connected && inWorld ? t('status.online') : connected ? t('status.connected') : t('status.offline')),
                h(Chip, null, st.session?.host ? `${st.session.host}:${st.session.port}` : t('status.noServer')),
                h(Chip, null, `mode: ${st.mode || '—'}${st.backend ? ` (${st.backend})` : ''}`),
                h(Chip, null, `player: ${st.username || st.session?.username || '—'}`),
                h(Chip, { kind: eventsError ? 'err' : 'ok', title: eventsError || '' }, t('status.sse')),
              ),
            ),

            h('div', { className: 'mcagent-layout' },
              h('div', { className: 'mcagent-card mcagent-viewport-card' },
                h('div', { className: 'mcagent-card-head' },
                  h('div', { className: 'mcagent-row' },
                    h('h2', null, t('world.title')),
                    h(Chip, { kind: worldInWorld ? 'ok' : 'warn' }, viewMode),
                  ),
                  h('div', { className: 'mcagent-chip-row' },
                    h(Chip, null, `${t('world.blocks')} ${worldVoxelCount}`),
                    h(Chip, null, `${(world?.entities || []).length} ${t('world.entities')}`),
                  ),
                ),
                h('div', { className: 'mcagent-card-body' },
                  h('div', { className: 'mcagent-viewport-stage' },
                    h(WebglWorldView, { world, mode: cameraMode, opacity: opacityMode, viewerRef: worldViewerRef, t }),
                    h('div', { className: 'mcagent-viewport-overlay' },
                      h('span', { className: 'mcagent-overlay-chip' }, bot?.dimension || 'overworld'),
                      h('span', { className: 'mcagent-overlay-chip' }, `${bot?.isDay === false ? t('world.night') : t('world.day')}${bot?.isRaining ? ` · ${t('world.rain')}` : ''}`),
                      h('span', { className: 'mcagent-overlay-chip' }, bot?.heldItem ? (bot.heldItemZh ? `${bot.heldItemZh} (${bot.heldItem})` : bot.heldItem) : t('world.overlay.emptyHand')),
                    ),
                    h('div', { className: 'mcagent-inspector' },
                      h('div', { className: 'mcagent-inspector-head' }, h('span', null, t('world.inspector')), h('span', null, cameraMode.replace('_', ' '))),
                      h('div', { className: 'mcagent-inspector-line' }, h('span', null, t('world.bounds')), h('strong', null, world?.radius ? `±${world.radius} · Y-${world.yDown ?? '?'} / Y+${world.yUp ?? '?'}` : '—')),
                      h('div', { className: 'mcagent-inspector-line' }, h('span', null, t('world.entities')), h('strong', null, String((world?.entities || []).length))),
                      h('div', { className: 'mcagent-inspector-line' }, h('span', null, t('world.path')), h('strong', null, world?.taskType ? `${world.taskType} · ${(world.path || []).length}` : (t('idle.free')))),
                      h('div', { className: 'mcagent-inspector-line' }, h('span', null, t('world.goal')), h('strong', null, world?.goal ? `${world.goal.x},${world.goal.y ?? '?'},${world.goal.z}` : '—')),
                      h('div', { className: 'mcagent-inspector-list' },
                        (world?.entities || []).slice(0, 5).map((e) => `${e.zhName || e.name || e.rawName || 'entity'} ${e.distance == null ? '?' : Math.round(e.distance * 10) / 10}m`).join('\n') || t('world.noEntities'),
                        '\n\n',
                        (world?.palette || []).slice(0, 8).map((name) => world.paletteLabels?.[name] || name).join(' · ') || t('world.waiting'),
                      ),
                    ),
                    h('div', { className: 'mcagent-viewport-hint' }, t('world.hint')),
                  ),
                  h('div', { className: 'mcagent-viewport-controls' },
                    h('div', { className: 'mcagent-group' },
                      [['third_person', 'world.cam.third'], ['orbit', 'world.cam.orbit'], ['top_down', 'world.cam.top']].map(([value, key]) =>
                        h('button', { key: value, type: 'button', 'aria-pressed': cameraMode === value, className: `mcagent-btn ${cameraMode === value ? 'active' : ''}`, onClick: () => setCameraMode(value) }, t(key)),
                      ),
                    ),
                    h('div', { className: 'mcagent-group', title: t('world.opacity.smart') },
                      [['smart', 'world.opacity.smart'], ['translucent', 'world.opacity.translucent'], ['solid', 'world.opacity.solid']].map(([value, key]) =>
                        h('button', { key: value, type: 'button', 'aria-pressed': opacityMode === value, className: `mcagent-btn ${opacityMode === value ? 'active' : ''}`, onClick: () => setOpacityMode(value) }, t(key)),
                      ),
                    ),
                    h(Button, { size: 'sm', variant: 'outline', onClick: () => worldViewerRef.current?.resetCamera?.() }, t('world.reset')),
                    h('label', { className: 'mcagent-field', style: { flexDirection: 'row', alignItems: 'center', gap: 5 } },
                      t('world.radius'),
                      h('select', { className: 'mcagent-select', value: String(worldRadius), onChange: (e) => setWorldRadius(Number(e.target.value) || 9) },
                        [6, 9, 12].map((v) => h('option', { key: v, value: String(v) }, `${v}`)),
                      ),
                    ),
                    h('label', { className: 'mcagent-field', style: { flexDirection: 'row', alignItems: 'center', gap: 5 } },
                      t('world.refresh'),
                      h('select', { className: 'mcagent-select', value: String(worldRefreshMs), onChange: (e) => setWorldRefreshMs(Number(e.target.value) || 0) },
                        [[800, '0.8s'], [1500, '1.5s'], [3000, '3.0s'], [0, t('world.pause')]].map(([v, label]) => h('option', { key: v, value: String(v) }, label)),
                      ),
                    ),
                    h(Button, { size: 'sm', variant: 'outline', onClick: refreshWorld }, t('world.refreshBlocks')),
                  ),
                ),
              ),

              h('div', { className: 'mcagent-status-stack' },
                h('div', { className: 'mcagent-card' },
                  h('div', { className: 'mcagent-card-head' },
                    h('h2', null, t('vitals.title')),
                    h('span', { className: 'mcagent-muted', style: { fontSize: 11 } }, `${st.game?.gameMode || st.gameMode || '—'} · ${st.game?.dimension || st.dimension || '—'}`),
                  ),
                  h('div', { className: 'mcagent-card-body' },
                    h('div', { className: 'mcagent-vitals-grid' },
                      [['health', 'vitals.health', 'mcagent-bar-hp'], ['food', 'vitals.food', 'mcagent-bar-food'], ['oxygen', 'vitals.oxygen', 'mcagent-bar-ox'], ['xp', 'vitals.xp', 'mcagent-bar-xp']].map(([key, labelKey, barClass]) => {
                        let val = null;
                        let text = '—';
                        if (key === 'health') { val = typeof st.health === 'number' ? st.health : null; text = val !== null ? `${val.toFixed(1)} / 20` : '—'; }
                        if (key === 'food') { val = typeof st.food === 'number' ? st.food : null; text = val !== null ? `${val} / 20` : '—'; }
                        if (key === 'oxygen') { val = typeof st.oxygen === 'number' ? st.oxygen : 20; text = typeof st.oxygen === 'number' ? `${st.oxygen} / 20` : '20 / 20'; }
                        if (key === 'xp') { val = st.experience?.level ?? null; text = val !== null ? `Lv.${val}` : '—'; }
                        const pct = key === 'xp'
                          ? (val !== null ? clamp((st.experience?.progress || 0) * 100, 8, 100) : 0)
                          : (val !== null ? clamp((val / 20) * 100, 0, 100) : 0);
                        return h('div', { key }, h('div', { className: 'mcagent-vital-label' }, h('span', null, t(labelKey)), h('strong', null, text)), h('div', { className: 'mcagent-bar' }, h('span', { className: barClass, style: { width: `${pct}%` } })));
                      }),
                    ),
                    warnings.length > 0 && h('div', { className: 'mcagent-warn-strip' }, warnings.map((w, index) => h('span', { key: index, className: `mcagent-warn-pill ${w.level === 'critical' ? 'critical' : ''}`, title: w.code || '' }, w.message))),
                    h('div', { className: 'mcagent-mini-section' },
                      h('div', { className: 'mcagent-mini-head' },
                        h('span', null, t('vitals.inventory')),
                        h('span', { className: 'mcagent-muted' }, inv ? `${t('vitals.emptySlots', { n: inv.emptySlots ?? '—' })} · ${t('vitals.totalItems', { n: inv.itemCount ?? 0 })}` : t('vitals.waiting')),
                      ),
                      h('div', { className: 'mcagent-chip-wrap' },
                        !inv && h('span', { className: 'mcagent-muted' }, t('vitals.waiting')),
                        inv && !itemCounts.length && !(inv.armor || []).length && h('span', { className: 'mcagent-muted' }, t('vitals.empty')),
                        inv && (inv.armor || []).map((armor) => h('span', { key: `armor-${armor.name}`, className: 'mcagent-inv-chip', title: armor.description || '' }, `[甲] ${armor.zhName || armor.name}`)),
                        inv && itemCounts.slice(0, 24).map(([name, count]) => {
                          const meta = itemMeta[name] || {};
                          return h('span', { key: name, className: 'mcagent-inv-chip', title: meta.description || name }, meta.zhName || name, h('b', null, `×${count}`));
                        }),
                      ),
                    ),
                  ),
                ),

                h('div', { className: 'mcagent-card' },
                  h('div', { className: 'mcagent-card-head' },
                    h('h2', null, t('idle.title')),
                    h(Chip, { kind: idle.state === 'watching' || idle.state === 'running_task' ? 'ok' : idle.state === 'paused_busy' ? 'warn' : '' }, idle.state || idleCfg.mode || 'off'),
                  ),
                  h('div', { className: 'mcagent-card-body' },
                    h('div', { className: 'mcagent-row' },
                      h('select', { className: 'mcagent-select', style: { flex: '1 1 140px' }, value: idlePreset, onChange: (e) => setIdlePreset(e.target.value) },
                        presets.length ? presets.map((p) => h('option', { key: p.id, value: p.id }, `${p.id} — ${p.title}`)) : h('option', { value: idlePreset }, idlePreset || '—'),
                      ),
                      h(Button, { variant: 'primary', size: 'sm', disabled: Boolean(actionBusy), onClick: applyIdlePreset }, t('idle.enablePreset')),
                      h(Button, { size: 'sm', disabled: Boolean(actionBusy), onClick: toggleIdle }, idleActive ? t('common.stop') : t('common.start')),
                      h(Button, { size: 'sm', disabled: Boolean(actionBusy), onClick: setIdleHome }, t('idle.setHome')),
                    ),
                    h('div', { className: 'mcagent-kv-grid' },
                      h('div', null, h('span', { className: 'k' }, t('idle.preset')), h('span', { className: 'v' }, idleCfg.preset || '—')),
                      h('div', null, h('span', { className: 'k' }, t('idle.mode')), h('span', { className: 'v' }, `${idleCfg.mode || 'off'} (r=${idleCfg.radius ?? 12})`)),
                      h('div', null, h('span', { className: 'k' }, t('idle.busy')), h('span', { className: 'v' }, idle.busyReason || t('idle.free'))),
                      h('div', null, h('span', { className: 'k' }, t('idle.safety')), h('span', { className: 'v' }, idle.safetyLock?.active ? t('idle.locked', { s: Math.ceil((idle.safetyLock.remainingMs || 0) / 1000) }) : t('idle.unlocked'))),
                      h('div', null, h('span', { className: 'k' }, t('idle.home')), h('span', { className: 'v' }, idleCfg.homeWaypoint || (idleCfg.anchorPos ? `${idleCfg.anchorPos.x},${idleCfg.anchorPos.y},${idleCfg.anchorPos.z}` : t('idle.unset')))),
                    ),
                    h('div', { className: 'mcagent-muted', style: { marginTop: 10, fontSize: 11 } },
                      idle.lastAction
                        ? t('idle.lastAction', { value: `${fmtTime(idle.lastAction.at)} · ${idle.lastAction.action}${idle.lastAction.target ? ` (${typeof idle.lastAction.target === 'object' ? `${idle.lastAction.target.x},${idle.lastAction.target.z}` : idle.lastAction.target})` : ''}` })
                        : t('idle.noAction'),
                    ),
                  ),
                ),

                h('div', { className: 'mcagent-card' },
                  h('div', { className: 'mcagent-card-head' },
                    h('h2', null, t('nav.title')),
                    h('div', { className: 'mcagent-chip-row' },
                      h(Chip, { kind: nav.active ? (nav.paused ? 'warn' : 'ok') : '' }, nav.active ? t('nav.navPaused') : t('nav.navIdle')),
                      h(Chip, { kind: queue.running ? (queue.paused ? 'warn' : 'ok') : '' }, t('nav.queue', { state: queue.state || 'idle' })),
                    ),
                  ),
                  h('div', { className: 'mcagent-card-body' },
                    h('div', { className: 'mcagent-engine-box' },
                      nav.active && nav.task
                        ? `[${nav.task.type}] ${nav.task.taskId}${nav.task.progress?.distanceToGoal != null ? ` · ${Math.round(nav.task.progress.distanceToGoal * 10) / 10}m` : ''}${nav.task.progress?.mined != null ? ` · ${nav.task.progress.mined}/${nav.task.progress.requested ?? '?'}` : ''} · ${fmtMs(nav.task.elapsedMs)}`
                        : nav.recent?.[0]
                          ? t('nav.lastTask', { type: nav.recent[0].type, state: nav.recent[0].state, ms: fmtMs(nav.recent[0].elapsedMs) })
                          : t('nav.noActive'),
                    ),
                    h('div', { className: 'mcagent-engine-box' },
                      queue.running || queue.pendingCount > 0
                        ? t('nav.currentStep', { step: queue.activeStep ? (queue.activeStep.label || queue.activeStep.tool || queue.activeStep.kind) : '—', pending: queue.pendingCount || 0, done: queue.completedCount || 0 })
                        : t('nav.queueIdle', { done: queue.completedCount || 0 }),
                    ),
                    h('div', { className: 'mcagent-row', style: { marginTop: 9 } },
                      h(Button, { size: 'sm', disabled: Boolean(actionBusy), onClick: () => queueAction('pause') }, t('nav.pauseQueue')),
                      h(Button, { size: 'sm', disabled: Boolean(actionBusy), onClick: () => queueAction('resume') }, t('nav.resumeQueue')),
                      h(Button, { size: 'sm', variant: 'danger', disabled: Boolean(actionBusy), onClick: () => queueAction('cancel') }, t('nav.clearQueue')),
                    ),
                  ),
                ),
              ),
            ),
          ),

          dashError && healthy && h('div', { className: 'mcagent-card', style: { marginTop: 14 } },
            h('div', { className: 'mcagent-card-body mcagent-error' }, dashError),
          ),

          healthy && dash && h('div', { className: 'mcagent-card mcagent-deck' },
            h('div', { className: 'mcagent-tabs', role: 'tablist' },
              [['builtin', 'tabs.builtin', `${summary.builtinActive || 0}/${summary.builtinTotal || 0}`], ['custom', 'tabs.custom', String((tools.custom || []).length)], ['events', 'tabs.events', String(events.length)]].map(([key, labelKey, badge]) =>
                h('button', { key, type: 'button', role: 'tab', 'aria-selected': activeTab === key, className: `mcagent-tab ${activeTab === key ? 'active' : ''}`, onClick: () => setActiveTab(key) },
                  t(labelKey), h('span', { className: 'mcagent-badge' }, badge),
                ),
              ),
              h('div', { className: `mcagent-deck-summary ${activeTools.length ? 'busy' : ''}` },
                activeTools.length
                  ? t('tabs.activeCalls', { n: activeTools.length, list: activeTools.map((a) => `${a.mcpName} ${fmtMs(a.elapsedMs)}`).join(' · ') })
                  : t('tabs.noActiveCalls'),
              ),
            ),
            h('div', { className: 'mcagent-deck-body' },
              activeTab === 'builtin' && h(React.Fragment, null,
                h('div', { className: 'mcagent-toolbar' },
                  h('div', { className: 'mcagent-pills' },
                    [['all', 'tools.filter.all'], ['lifecycle', 'tools.filter.lifecycle'], ['observation', 'tools.filter.observation'], ['navigation', 'tools.filter.navigation'], ['skills', 'tools.filter.skills'], ['orchestration', 'tools.filter.orchestration'], ['controls', 'tools.filter.controls']].map(([key, labelKey]) =>
                      h('button', { key, type: 'button', 'aria-pressed': builtinCat === key, className: `mcagent-pill-btn ${builtinCat === key ? 'active' : ''}`, onClick: () => setBuiltinCat(key) }, t(labelKey)),
                    ),
                  ),
                  h('div', { className: 'mcagent-row' },
                    h('label', { className: 'mcagent-check' }, h('input', { type: 'checkbox', checked: usedOnly, onChange: (e) => setUsedOnly(e.target.checked) }), t('tools.usedOnly')),
                    h('input', { className: 'mcagent-input', type: 'search', placeholder: t('tools.search'), value: builtinSearch, onChange: (e) => setBuiltinSearch(e.target.value), style: { width: 210 } }),
                  ),
                ),
                h('div', { className: 'mcagent-kpi-row' },
                  [['tools.total', summary.builtinTotal || 0], ['tools.running', summary.builtinActive || 0], ['tools.calls', summary.builtinCalls || 0], ['tools.errors', summary.builtinErrors || 0]].map(([key, value]) =>
                    h('div', { key, className: 'mcagent-kpi' }, h('div', { className: 'k' }, t(key)), h('div', { className: 'v', style: { color: key === 'tools.errors' && value ? 'var(--dsw-alias-state-error-primary)' : key === 'tools.running' && value ? 'var(--dsw-alias-brand-primary)' : undefined } }, value)),
                  ),
                ),
                !builtinFiltered.length
                  ? h('div', { className: 'mcagent-muted' }, t('tools.noMatch'))
                  : h('div', { className: 'mcagent-tool-grid' },
                    builtinFiltered.map((tool) => {
                      const statusKey = tool.status === 'running' ? 'running' : tool.status === 'ok' ? 'ok' : tool.status === 'error' ? 'error' : 'idle';
                      return h('div', { key: tool.mcpName, className: `mcagent-tool-card ${tool.status === 'running' ? 'running' : tool.status === 'error' ? 'error' : ''}` },
                        h('div', { className: 'mcagent-tool-top' },
                          h('span', { className: 'mcagent-tool-name' }, tool.mcpName),
                          h('span', { className: `mcagent-status-dot ${statusKey === 'running' ? 'busy' : statusKey === 'ok' ? 'ok' : statusKey === 'error' ? 'error' : ''}` }, t(`tools.status.${statusKey}`)),
                        ),
                        h('div', { className: 'mcagent-tool-title', title: tool.title }, `${tool.title}${tool.supported === false ? ` · ${t('tools.unsupported')}` : ''}`),
                        h('div', { className: 'mcagent-tool-metrics' },
                          h('span', null, `${t('custom.calls')} ${tool.calls ?? 0}`),
                          h('span', null, `${t('custom.failed')} ${tool.errorCount ?? 0}`),
                          h('span', null, `${fmtMs(tool.lastDurationMs)}`),
                          h('span', null, `${fmtMs(tool.avgDurationMs)}`),
                        ),
                        tool.lastError && h('div', { className: 'mcagent-tool-err', title: tool.lastError }, `ERR: ${tool.lastError}`),
                      );
                    }),
                  ),
                h('div', { className: 'mcagent-subblock' },
                  h('h3', null, t('tools.title')),
                  h('div', { className: 'mcagent-table-wrap' },
                    h('table', { className: 'mcagent-table' },
                      h('thead', null, h('tr', null, ['tools.time', 'tools.tool', 'tools.kind', 'tools.status', 'tools.duration', 'tools.details'].map((key) => h('th', { key }, t(key))))),
                      h('tbody', null,
                        (tools.recentCalls || []).slice(0, 30).map((call, index) => h('tr', { key: index },
                          h('td', null, fmtTime(call.finishedAt || call.startedAt)),
                          h('td', null, call.mcpName || '—'),
                          h('td', null, call.kind === 'custom' ? 'custom' : 'builtin'),
                          h('td', null, h('span', { className: `mcagent-status-dot ${call.status === 'ok' ? 'ok' : 'error'}` }, call.status || '—')),
                          h('td', null, fmtMs(call.durationMs)),
                          h('td', { className: 'wrap' }, call.error || (call.argsSummary ? JSON.stringify(call.argsSummary) : '—')),
                        )),
                        !(tools.recentCalls || []).length && h('tr', null, h('td', { colSpan: 6, className: 'mcagent-muted' }, t('tools.noCalls'))),
                      ),
                    ),
                  ),
                ),
              ),

              activeTab === 'custom' && h(React.Fragment, null,
                h('div', { className: 'mcagent-toolbar' },
                  h('div', { className: 'mcagent-pills' },
                    [['all', 'common.all'], ['script', 'custom.filter.script'], ['sequence', 'custom.filter.sequence'], ['enabled', 'custom.filter.enabled'], ['disabled', 'custom.filter.disabled']].map(([key, labelKey]) =>
                      h('button', { key, type: 'button', 'aria-pressed': customFilter === key, className: `mcagent-pill-btn ${customFilter === key ? 'active' : ''}`, onClick: () => setCustomFilter(key) }, t(labelKey)),
                    ),
                  ),
                  h('div', { className: 'mcagent-row' },
                    h('input', { className: 'mcagent-input', type: 'search', placeholder: t('custom.search'), value: customSearch, onChange: (e) => setCustomSearch(e.target.value), style: { width: 200 } }),
                    h(Button, { size: 'sm', variant: 'outline', onClick: exportCustom }, t('custom.export')),
                    h(Button, { size: 'sm', variant: 'outline', onClick: () => importInputRef.current?.click() }, t('custom.import')),
                    h('input', { ref: importInputRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: importCustomFile }),
                    h(Button, { size: 'sm', variant: 'primary', onClick: () => openCustomEditor(null) }, t('custom.new')),
                  ),
                ),
                !(tools.custom || []).length
                  ? h('div', { className: 'mcagent-tool-card' },
                    h('div', { className: 'mcagent-tool-name' }, t('custom.emptyTitle')),
                    h('div', { className: 'mcagent-tool-title', style: { whiteSpace: 'normal', minHeight: 0 } }, t('custom.emptyDesc')),
                  )
                  : !customFiltered.length
                    ? h('div', { className: 'mcagent-muted' }, t('custom.noMatch'))
                    : h('div', { className: 'mcagent-tool-grid' },
                      customFiltered.map((tool) => {
                        const enabled = tool.enabled !== false;
                        const statusKey = !enabled ? 'idle' : tool.status === 'running' ? 'running' : tool.status === 'ok' ? 'ok' : tool.status === 'error' ? 'error' : 'idle';
                        const schemaKeys = Object.keys(tool.paramsSchema || {});
                        const hasRequired = schemaKeys.some((key) => tool.paramsSchema[key]?.required);
                        return h('div', { key: tool.name, className: `mcagent-tool-card ${tool.status === 'running' ? 'running' : tool.status === 'error' ? 'error' : ''}`, style: { opacity: enabled ? 1 : 0.68 } },
                          h('div', { className: 'mcagent-tool-top' },
                            h('span', { className: 'mcagent-tool-name' }, `custom:${tool.name}`),
                            h('span', { className: `mcagent-status-dot ${statusKey === 'running' ? 'busy' : statusKey === 'ok' ? 'ok' : statusKey === 'error' ? 'error' : ''}` }, t(`tools.status.${statusKey}`)),
                          ),
                          h('div', { className: 'mcagent-tool-title', title: tool.title }, `${tool.title} · [${tool.toolKind}]${schemaKeys.length ? ` · ${schemaKeys.join(', ')}` : ''}`),
                          tool.description && h('div', { className: 'mcagent-muted', style: { fontSize: 11, marginTop: 3 } }, tool.description),
                          h('div', { className: 'mcagent-tool-metrics' },
                            h('span', null, `${t('custom.calls')} ${tool.calls ?? 0}`),
                            h('span', null, `${t('custom.failed')} ${tool.errorCount ?? 0}`),
                            h('span', null, fmtMs(tool.lastDurationMs)),
                          ),
                          (tool.tags || []).length > 0 && h('div', { className: 'mcagent-chip-wrap', style: { marginTop: 6 } }, tool.tags.map((tag) => h('span', { key: tag, className: 'mcagent-inv-chip' }, `#${tag}`))),
                          tool.lastError && h('div', { className: 'mcagent-tool-err', title: tool.lastError }, `ERR: ${tool.lastError}`),
                          h('div', { className: 'mcagent-tool-actions' },
                            h(Button, { size: 'sm', variant: 'primary', disabled: !enabled, onClick: () => { if (hasRequired || schemaKeys.length) setModal({ type: 'run', def: tool, output: null, busy: false, result: null }); else runCustom(tool, {}); } }, hasRequired ? t('custom.runParams') : t('custom.run')),
                            schemaKeys.length > 0 && h(Button, { size: 'sm', disabled: !enabled, onClick: () => setModal({ type: 'run', def: tool, output: null, busy: false, result: null }) }, t('custom.runParams')),
                            h(Button, { size: 'sm', onClick: () => validateCustom(tool) }, t('custom.validate')),
                            h(Button, { size: 'sm', onClick: () => toggleCustom(tool) }, enabled ? t('custom.disable') : t('custom.enable')),
                            h(Button, { size: 'sm', onClick: () => openCustomEditor(tool) }, t('custom.edit')),
                            h(Button, { size: 'sm', variant: 'danger', onClick: () => deleteCustom(tool) }, t('custom.delete')),
                          ),
                        );
                      }),
                    ),
                h('div', { className: 'mcagent-split' },
                  h('div', { className: 'mcagent-subblock' },
                    h('h3', null, t('custom.runs')),
                    h('div', { className: 'mcagent-table-wrap' },
                      h('table', { className: 'mcagent-table' },
                        h('thead', null, h('tr', null, ['tools.time', 'tools.tool', 'tools.status', 'tools.duration', 'custom.detail'].map((key) => h('th', { key }, t(key))))),
                        h('tbody', null,
                          (tools.customRuns || []).slice(0, 20).map((run, index) => h('tr', { key: index },
                            h('td', null, fmtTime(run.finishedAt || run.startedAt)),
                            h('td', null, run.mcpName || '—'),
                            h('td', null, h('span', { className: `mcagent-status-dot ${run.status === 'ok' ? 'ok' : 'error'}` }, run.status || '—')),
                            h('td', null, fmtMs(run.durationMs)),
                            h('td', { className: 'wrap' }, run.error || (run.callsCount != null ? `${run.callsCount} calls` : run.completedSteps != null ? `${run.completedSteps}/${run.totalSteps} steps` : '—')),
                          )),
                          !(tools.customRuns || []).length && h('tr', null, h('td', { colSpan: 5, className: 'mcagent-muted' }, t('custom.noRuns'))),
                        ),
                      ),
                    ),
                  ),
                  h('div', { className: 'mcagent-subblock' },
                    h('h3', null, t('custom.extensions')),
                    h('div', { className: 'mcagent-ext-grid' },
                      h('div', { className: 'mcagent-ext-card' }, h('div', { className: 't' }, `${t('custom.adapters')} (${(extensions.adapters || []).length})`), h('div', { className: 'd' }, (extensions.adapters || []).map((a) => a.id).join(', ') || t('common.none'))),
                      h('div', { className: 'mcagent-ext-card' }, h('div', { className: 't' }, t('custom.modded')), h('div', { className: 'd' }, modded.loaded ? t('custom.moddedValue', { blocks: modded.blocks ?? '?', items: modded.items ?? '?', recipes: modded.recipes ?? '?' }) : t('custom.moddedOff'))),
                      h('div', { className: 'mcagent-ext-card' }, h('div', { className: 't' }, t('custom.memory')),
                        extensions.memoryHub
                          ? h(React.Fragment, null,
                              h('div', { className: 'd' }, t('custom.memoryHubValue', {
                                world: extensions.memoryHub.world || 0,
                                experiences: extensions.memoryHub.experiences || 0,
                                hazards: extensions.memoryHub.hazards || 0,
                                incidents: extensions.memoryHub.incidents || 0,
                                chests: extensions.memoryHub.chests || 0,
                                episodes: extensions.memoryHub.episodes || 0,
                              })),
                              h('div', { className: 'd' }, t('custom.memoryRagValue', {
                                mode: extensions.memoryHub.rag?.mode || '—',
                                vectors: extensions.memoryHub.rag?.cachedVectors || 0,
                              })))
                          : h('div', { className: 'd' }, t('custom.memoryValue', { ways: (extensions.waypoints || []).length, chests: extensions.chestMemoryCount || 0, cache: extensions.cacheEntries || 0 }))),
                      h('div', { className: 'mcagent-ext-card' }, h('div', { className: 't' }, t('custom.events')), h('div', { className: 'd' }, t('custom.eventsValue', { hooks: (extensions.webhooks || []).length, clients: extensions.sseClients || 0 }))),
                    ),
                  ),
                ),
              ),

              activeTab === 'events' && h(React.Fragment, null,
                h('div', { className: 'mcagent-toolbar' },
                  h('div', { className: 'mcagent-pills' },
                    [['all', 'events.all'], ['chat', 'events.chat'], ['tool', 'events.tool'], ['idle', 'events.idle'], ['queue', 'events.queue'], ['danger', 'events.danger']].map(([key, labelKey]) =>
                      h('button', { key, type: 'button', 'aria-pressed': eventFilter === key, className: `mcagent-pill-btn ${eventFilter === key ? 'active' : ''}`, onClick: () => setEventFilter(key) }, t(labelKey)),
                    ),
                  ),
                  h('form', { className: 'mcagent-row', style: { flex: '1 1 300px', justifyContent: 'flex-end' }, onSubmit: (e) => { e.preventDefault(); sendChat(); } },
                    h('input', { className: 'mcagent-input', type: 'text', maxLength: 256, placeholder: t('events.chatPlaceholder'), value: chatText, onChange: (e) => setChatText(e.target.value), style: { flex: '1 1 220px', minWidth: 160 } }),
                    h(Button, { variant: 'primary', size: 'sm', type: 'submit' }, t('events.send')),
                  ),
                ),
                h('div', { className: 'mcagent-event-feed' },
                  eventsFiltered.length
                    ? eventsFiltered.map((ev, index) => h('div', { key: ev.id ?? index, className: 'mcagent-event-row' },
                      h('span', { className: 'mcagent-event-time' }, fmtTime(ev.at)),
                      h('span', { className: 'mcagent-event-type', title: ev.type }, ev.type || '—'),
                      h('span', { className: 'mcagent-event-msg' }, eventBody(ev)),
                    ))
                    : h('div', { className: 'mcagent-muted', style: { padding: '8px 0' } }, t('events.waiting')),
                ),
              ),
            ),
          ),

          healthy && dash && h('div', { style: { marginTop: 14 } },
            h(RuntimeSettingsPanel, { t, runtime, runtimeError, refreshRuntime, toast, compact: true }),
          ),

          runtime && !healthy && h('div', { style: { marginTop: 14 } },
            h(RuntimeSettingsPanel, { t, runtime, runtimeError, refreshRuntime, toast }),
          ),

          modal?.type === 'connect' && h(ConnectModal, { t, busy: modal.busy, onClose: () => setModal(null), onSubmit: connectSubmit, onDisconnect: disconnect }),
          modal?.type === 'custom' && h(CustomToolModal, {
            t,
            modal,
            setModal,
            onValidate: async (draft, setResult) => { await validateCustomDraft(draft, setResult); },
            onSave: saveCustomDraft,
          }),
          modal?.type === 'run' && h(RunCustomModal, {
            t,
            modal,
            setModal,
            onRun: async (def, args) => await runCustom(def, args),
          }),
        ),

        h('div', { className: 'mcagent-toast-stack' },
          toasts.map((item) => h('div', { key: item.id, className: `mcagent-toast ${item.kind === 'error' ? 'error' : ''}` }, item.message)),
        ),
      );
    }

    function ConnectModal({ t, busy, onClose, onSubmit, onDisconnect }) {
      const [hostPort, setHostPort] = useState('127.0.0.1:25565');
      const [username, setUsername] = useState('AgentBot');
      const [mode, setMode] = useState('auto');
      return h(Modal, { title: t('connect.title'), onClose },
        h('label', { className: 'mcagent-field' }, t('connect.hostPort'),
          h('input', { className: 'mcagent-input', value: hostPort, onChange: (e) => setHostPort(e.target.value), autoFocus: true }),
        ),
        h('div', { className: 'mcagent-form-row' },
          h('label', { className: 'mcagent-field grow' }, t('connect.username'),
            h('input', { className: 'mcagent-input', value: username, onChange: (e) => setUsername(e.target.value) }),
          ),
          h('label', { className: 'mcagent-field grow' }, t('connect.mode'),
            h('select', { className: 'mcagent-select', value: mode, onChange: (e) => setMode(e.target.value) },
              h('option', { value: 'auto' }, t('connect.mode.auto')),
              h('option', { value: 'mineflayer' }, t('connect.mode.mineflayer')),
              h('option', { value: 'adapted:minecraftagentmux-compat' }, t('connect.mode.adapted')),
              h('option', { value: 'headlessmc' }, t('connect.mode.headlessmc')),
            ),
          ),
        ),
        h('div', { className: 'mcagent-modal-foot' },
          h(Button, { variant: 'danger', size: 'sm', disabled: busy, onClick: onDisconnect }, t('connect.disconnect')),
          h('div', { style: { flex: 1 } }),
          h(Button, { size: 'sm', onClick: onClose }, t('common.cancel')),
          h(Button, { variant: 'primary', size: 'sm', disabled: busy, onClick: () => onSubmit({ hostPort, username, mode }) }, busy ? t('connect.connecting') : t('connect.submit')),
        ),
      );
    }

    function CustomToolModal({ t, modal, setModal, onValidate, onSave }) {
      const draft = modal.draft;
      const setDraft = (patch) => setModal((prev) => ({ ...prev, draft: { ...prev.draft, ...patch } }));
      const [validation, setValidation] = useState(null);
      return h(Modal, { title: t(modal.editing ? 'customModal.title.edit' : 'customModal.title.new'), onClose: () => setModal(null), wide: true },
        h('div', { className: 'mcagent-form-row' },
          h('label', { className: 'mcagent-field grow' }, t('customModal.name'),
            h('input', { className: 'mcagent-input', value: draft.name, disabled: modal.editing, onChange: (e) => setDraft({ name: e.target.value }) }),
          ),
          h('label', { className: 'mcagent-field grow' }, t('customModal.displayTitle'),
            h('input', { className: 'mcagent-input', value: draft.title, onChange: (e) => setDraft({ title: e.target.value }) }),
          ),
          h('label', { className: 'mcagent-field' }, t('customModal.kind'),
            h('select', { className: 'mcagent-select', value: draft.kind, disabled: modal.editing, onChange: (e) => setDraft({ kind: e.target.value }) },
              h('option', { value: 'script' }, 'script'),
              h('option', { value: 'sequence' }, 'sequence'),
            ),
          ),
        ),
        h('label', { className: 'mcagent-field' }, t('customModal.desc'),
          h('input', { className: 'mcagent-input', value: draft.description, onChange: (e) => setDraft({ description: e.target.value }) }),
        ),
        h('div', { className: 'mcagent-form-row' },
          h('label', { className: 'mcagent-field grow' }, t('customModal.tags'),
            h('input', { className: 'mcagent-input', value: draft.tags, onChange: (e) => setDraft({ tags: e.target.value }) }),
          ),
          h('label', { className: 'mcagent-field' }, t('customModal.timeout'),
            h('input', { className: 'mcagent-input', type: 'number', min: 1000, max: 300000, step: 1000, value: draft.timeoutMs, onChange: (e) => setDraft({ timeoutMs: e.target.value }) }),
          ),
          h('label', { className: 'mcagent-field' }, t('customModal.maxCalls'),
            h('input', { className: 'mcagent-input', type: 'number', min: 1, max: 500, step: 1, value: draft.maxCalls, onChange: (e) => setDraft({ maxCalls: e.target.value }) }),
          ),
        ),
        h('div', { className: 'mcagent-form-row' },
          h('label', { className: 'mcagent-field grow' }, t('customModal.defaultArgs'),
            h('textarea', { className: 'mcagent-textarea', rows: 3, spellCheck: false, value: draft.defaultArgs, onChange: (e) => setDraft({ defaultArgs: e.target.value }) }),
          ),
          h('label', { className: 'mcagent-field grow' }, t('customModal.paramsSchema'),
            h('textarea', { className: 'mcagent-textarea', rows: 3, spellCheck: false, value: draft.paramsSchema, onChange: (e) => setDraft({ paramsSchema: e.target.value }) }),
          ),
        ),
        draft.kind === 'script' && h('label', { className: 'mcagent-field' }, t('customModal.code'),
          h('textarea', { className: 'mcagent-textarea', rows: 9, spellCheck: false, value: draft.code, onChange: (e) => setDraft({ code: e.target.value }) }),
        ),
        draft.kind === 'sequence' && h('label', { className: 'mcagent-field' }, t('customModal.steps'),
          h('textarea', { className: 'mcagent-textarea', rows: 9, spellCheck: false, value: draft.steps, onChange: (e) => setDraft({ steps: e.target.value }) }),
        ),
        validation && h('div', { className: validation.ok ? 'mcagent-ok' : 'mcagent-error', style: { fontSize: 12 } }, validation.message),
        h('div', { className: 'mcagent-modal-foot' },
          h(Button, { size: 'sm', disabled: modal.busy, onClick: () => onValidate(draft, setValidation) }, t('customModal.validateDraft')),
          h('div', { style: { flex: 1 } }),
          h(Button, { size: 'sm', onClick: () => setModal(null) }, t('common.cancel')),
          h(Button, { variant: 'primary', size: 'sm', disabled: modal.busy, onClick: () => onSave(modal) }, modal.busy ? t('runtime.working') : t('customModal.save')),
        ),
      );
    }

    function RunCustomModal({ t, modal, setModal, onRun }) {
      const def = modal.def;
      const schema = def.paramsSchema && typeof def.paramsSchema === 'object' ? def.paramsSchema : {};
      const keys = Object.keys(schema);
      const initialFields = useMemo(() => {
        const values = {};
        const defaults = def.defaultArgs || {};
        for (const key of keys) {
          const spec = schema[key] || {};
          const value = Object.prototype.hasOwnProperty.call(defaults, key) ? defaults[key] : (spec.default !== undefined ? spec.default : '');
          values[key] = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');
        }
        return values;
      }, [def]);
      const [fields, setFields] = useState(initialFields);
      const [rawArgs, setRawArgs] = useState('{}');
      const [output, setOutput] = useState(null);
      const [busy, setBusy] = useState(false);
      const buildArgs = () => {
        const base = {};
        for (const key of keys) {
          const spec = schema[key] || {};
          let value = fields[key];
          if (spec.type === 'number' || spec.type === 'integer') {
            if (value === '') continue;
            value = Number(value);
          } else if (spec.type === 'boolean') {
            value = value === true || value === 'true';
          }
          base[key] = value;
        }
        let extra = {};
        const raw = rawArgs.trim();
        if (raw && raw !== '{}') extra = JSON.parse(raw);
        return { ...base, ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}) };
      };
      const execute = async (validateOnly) => {
        setBusy(true);
        try {
          const args = buildArgs();
          let result;
          if (validateOnly) {
            result = await mcPost(`/api/custom-tools/${encodeURIComponent(def.name)}/validate`, args);
          } else {
            result = await onRun(def, args);
          }
          setOutput(result);
        } catch (err) {
          setOutput({ ok: false, error: err?.message || String(err) });
        } finally {
          setBusy(false);
        }
      };
      return h(Modal, { title: t('runModal.title', { name: def.name }), onClose: () => setModal(null), wide: true },
        h('div', { className: 'mcagent-muted' }, def.description || def.title || ''),
        keys.length === 0 && h('div', { className: 'mcagent-muted' }, t('runModal.emptySchema')),
        keys.map((key) => {
          const spec = schema[key] || {};
          const isLong = spec.type === 'object' || spec.type === 'array';
          return h('label', { key, className: 'mcagent-field' },
            `${key}${spec.required ? ' *' : ''}${spec.description ? ` — ${spec.description}` : ''}`,
            isLong
              ? h('textarea', { className: 'mcagent-textarea', rows: 3, spellCheck: false, value: fields[key] ?? '', onChange: (e) => setFields({ ...fields, [key]: e.target.value }) })
              : h('input', { className: 'mcagent-input', type: spec.type === 'number' || spec.type === 'integer' ? 'number' : 'text', value: fields[key] ?? '', onChange: (e) => setFields({ ...fields, [key]: e.target.value }) }),
          );
        }),
        h('label', { className: 'mcagent-field' }, t('runModal.rawArgs'),
          h('textarea', { className: 'mcagent-textarea', rows: 3, spellCheck: false, value: rawArgs, onChange: (e) => setRawArgs(e.target.value) }),
        ),
        output !== null && h('pre', { className: 'mcagent-logbox' }, JSON.stringify(output, null, 2)),
        h('div', { className: 'mcagent-modal-foot' },
          h(Button, { size: 'sm', disabled: busy, onClick: () => execute(true) }, t('runModal.validate')),
          h('div', { style: { flex: 1 } }),
          h(Button, { size: 'sm', onClick: () => setModal(null) }, t('common.close')),
          h(Button, { variant: 'primary', size: 'sm', disabled: busy, onClick: () => execute(false) }, busy ? t('runtime.working') : t('runModal.execute')),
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
