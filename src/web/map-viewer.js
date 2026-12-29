/**
 * MinecraftAgentMux · 世界地图 2D 前端模块。
 *
 * 结构：
 * - 纯逻辑（API 客户端 + 几何/视图辅助）分别在 `map-api-client.js` / `map-geometry.js`，
 *   并在本模块重新导出，便于 Node 单测与其它页面按需导入；
 * - 本文件负责 DOM 渲染与交互：`index.html` 通过 `initMapPage()` 自动挂载，
 *   其它页面（如 DSH 插件页）可用 `createMapViewer(rootEl, options)` 挂载到任意容器。
 *
 * 渲染策略：
 * - 底图优先使用 `GET /api/map/image` 返回的 PNG（与 scene 使用同一组查询参数）；
 * - 热点命中层与可访问按钮由 `scene.hotspotIndex[].pixel` + 场景变换推导，
 *   不依赖 PNG 的实际显示尺寸；PNG 渲染器默认最多绘制 64 个编号徽章，
 *   超出部分由 DOM 徽章补画；
 * - PNG 不可用时在 canvas 上降级绘制网格、地形/覆盖、热点轮廓与编号徽章。
 *
 * 安全约定：所有 API 文本只通过 textContent/createTextNode 写入；颜色只接受
 * `#rgb`/`#rrggbb`/`#rrggbbaa`；没有外部 CDN/字体/网络依赖；本文件不使用任何
 * 字符串形式的 HTML 注入接口。
 */

import {
  MapApiError,
  createMapApiClient,
  normalizeApiBase,
  normalizeScopeKey,
} from './map-api-client.js';
import {
  MAX_VIEW_ZOOM,
  MIN_VIEW_ZOOM,
  clampViewPan,
  getScenePixelSize,
  mapScenePointToViewport,
  mapViewportPointToWorld,
  mapWorldPointToViewport,
  mapWorldToScenePixel,
  niceGridStep,
  normalizeViewState,
  panViewStateBy,
  scenePixelRequest,
  zoomViewStateAt,
} from './map-geometry.js';

export * from './map-api-client.js';
export * from './map-geometry.js';

/** 后端 `renderMapImage(scene)` 默认最多绘制 64 个编号徽章（`DEFAULT_MAX_MARKERS`）。 */
export const PNG_BADGE_LIMIT = 64;

/** 服务端 `MapLayerBucket` 全集（顺序与 `MAP_LAYER_ORDER` 一致）。 */
export const MAP_LAYER_BUCKETS = Object.freeze([
  'terrain',
  'coverage',
  'places',
  'hotspots',
  'threats',
  'live-entities',
  'routes',
]);

/** 图层中文名（图例分组与图层开关使用）。 */
export const LAYER_LABELS = Object.freeze({
  terrain: '地形',
  coverage: '勘探覆盖',
  places: '地点',
  hotspots: '热点',
  threats: '威胁',
  'live-entities': '实时实体',
  routes: '路线',
});

const HOTSPOT_TYPE_LABELS = Object.freeze({
  place: '地点',
  feature: '特征',
  threat: '威胁',
  entity: '实体',
  hazard: '危险',
  route: '路线',
  marker: '标记',
  other: '其他',
});

const STATUS_LABELS = Object.freeze({ active: '活跃 · 持久', live: '实时' });
const LIFECYCLE_LABELS = Object.freeze({
  active: '活跃',
  stale: '陈旧',
  archived: '已归档',
  resolved: '已解决',
});
const AFFILIATION_LABELS = Object.freeze({
  self: '自己',
  owner: '主人',
  shared: '共享',
  discovered: '已发现',
});
const ROLE_LABELS = Object.freeze({
  self: '自己',
  owner: '主人',
  other: '其他玩家',
  unknown: '未知',
});
const TIMELINE_KIND_LABELS = Object.freeze({
  'first-seen': '首次发现',
  'last-seen': '最近发现',
  evidence: '归属证据',
  threat: '威胁',
  observed: '观测记录',
});

const TYPE_FALLBACK_COLORS = Object.freeze({
  place: '#f59e0b',
  feature: '#22c55e',
  threat: '#ef4444',
  entity: '#38bdf8',
  hazard: '#f97316',
  route: '#0ea5e9',
  marker: '#eab308',
  other: '#94a3b8',
});

const THEME_STORAGE_KEY = 'mam-map-theme';
const THEME_ORDER = Object.freeze(['system', 'dark', 'light']);
const ZOOM_STEP = 1.25;
const DRAG_THRESHOLD = 4;
const FALLBACK_MARKER_RADIUS = 11;
const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const ELEMENT_ROLES = Object.freeze({
  scopeSelect: 'scope-select',
  refreshButton: 'refresh-button',
  rescanButton: 'rescan-button',
  themeToggle: 'theme-toggle',
  connState: 'conn-state',
  connText: 'conn-text',
  lastUpdated: 'last-updated',
  errorBanner: 'error-banner',
  actionNotice: 'action-notice',
  zoomIn: 'zoom-in',
  zoomOut: 'zoom-out',
  zoomReset: 'zoom-reset',
  zoomLevel: 'zoom-level',
  sceneSummary: 'scene-summary',
  viewport: 'viewport',
  canvas: 'canvas',
  markers: 'markers',
  fallbackNotice: 'fallback-notice',
  mapState: 'map-state',
  cursorCoords: 'cursor-coords',
  layerToggles: 'layer-toggles',
  legend: 'legend',
  detail: 'detail',
  detailHint: 'detail-hint',
});
const REQUIRED_ROLES = Object.freeze(
  Object.values(ELEMENT_ROLES).filter((role) => role !== 'theme-toggle'),
);

/* -------------------------------------------------------------------------- */
/* 基础工具                                                                   */
/* -------------------------------------------------------------------------- */

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(value) {
  return typeof value === 'string' ? value : '';
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clampNumber(value, min, max) {
  if (!(value < min)) return value > max ? max : value;
  return min;
}

function clampUnit(value) {
  return clampNumber(value, 0, 1);
}

function isAbortError(error) {
  return error instanceof Error && error.name === 'AbortError';
}

/** 只允许安全十六进制颜色，其它输入回退到 fallback。 */
export function safeCssColor(value, fallback = '#94a3b8') {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (HEX_COLOR_PATTERN.test(trimmed)) return trimmed;
  }
  return fallback;
}

/** 把 `#rgb/#rrggbb/#rrggbbaa` 解析为 RGB（供 canvas 透明度与对比色计算）。 */
function parseHexRgb(color) {
  const hex = safeCssColor(color, '#94a3b8');
  let value = hex.slice(1);
  if (value.length === 3) value = value.split('').map((ch) => ch + ch).join('');
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  const a = value.length === 8 ? Number.parseInt(value.slice(6, 8), 16) / 255 : 1;
  return {
    r: Number.isFinite(r) ? r : 148,
    g: Number.isFinite(g) ? g : 163,
    b: Number.isFinite(b) ? b : 184,
    a: Number.isFinite(a) ? a : 1,
  };
}

function hexToRgba(color, alpha) {
  const rgb = parseHexRgb(color);
  const effective = clampNumber(clampUnit(alpha) * rgb.a, 0, 1);
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${effective.toFixed(3)})`;
}

/** 与 PNG 渲染器一致：亮色底用深色字，暗色底用白色字。 */
function readableTextColor(color) {
  const rgb = parseHexRgb(color);
  const luminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
  return luminance > 0.62 ? '#0b1220' : '#ffffff';
}

function formatCoord(value) {
  const number = finiteNumber(value);
  if (number === null) return '—';
  if (Number.isInteger(number)) return String(number);
  return number.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function formatSpan(value) {
  const number = finiteNumber(value);
  if (number === null) return '—';
  return String(Number(number.toFixed(1)));
}

function formatTimestamp(value) {
  const number = finiteNumber(value);
  if (number === null) return '—';
  const date = new Date(number);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function formatTimeOfDay(value) {
  const number = finiteNumber(value);
  if (number === null) return '—';
  const date = new Date(number);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (part) => String(part).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function isoTimestamp(value) {
  const number = finiteNumber(value);
  if (number === null) return '';
  const date = new Date(number);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function formatRelative(value, now = Date.now()) {
  const number = finiteNumber(value);
  if (number === null) return '';
  const diff = now - number;
  if (diff < 45_000) return '刚刚';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(days / 365)} 年前`;
}

function describeError(error) {
  if (error instanceof MapApiError) {
    const parts = [];
    if (error.status !== 0) parts.push(`HTTP ${error.status}`);
    if (error.code !== '') parts.push(error.code);
    return parts.length > 0 ? `${error.message}（${parts.join(' · ')}）` : error.message;
  }
  if (error instanceof Error) return error.message !== '' ? error.message : error.name;
  return typeof error === 'string' && error !== '' ? error : '未知错误';
}

function humanizeToken(value) {
  const spaced = String(value ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-\s]+/g, ' ')
    .trim();
  if (spaced === '') return '';
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function typeLabel(type) {
  return HOTSPOT_TYPE_LABELS[type] ?? (type !== '' ? type : '其他');
}

function statusLabel(status) {
  return STATUS_LABELS[status] ?? (status !== '' ? status : '—');
}

function lifecycleTone(status) {
  if (status === 'active') return 'ok';
  if (status === 'stale') return 'stale';
  return 'muted';
}

function layerText(layerId, layerLabel) {
  if (layerId === '') return layerLabel !== '' ? layerLabel : '—';
  const label = LAYER_LABELS[layerId] ?? (layerLabel !== '' ? layerLabel : layerId);
  return `${label}（${layerId}）`;
}

/* -------------------------------------------------------------------------- */
/* DOM 构建辅助                                                               */
/* -------------------------------------------------------------------------- */

/**
 * 创建元素：字符串只作为文本节点/属性值写入，不接受 HTML 字符串。
 * `props.text` 写入 textContent；`props.style` 走 CSSOM（值来自内部/已校验颜色）。
 */
function createElement(doc, tag, props = {}, ...children) {
  const element = doc.createElement(tag);
  if (isRecord(props)) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') {
        element.className = String(value);
      } else if (key === 'text') {
        element.textContent = String(value);
      } else if (key === 'style' && isRecord(value)) {
        for (const [name, styleValue] of Object.entries(value)) {
          if (styleValue === undefined || styleValue === null) continue;
          element.style.setProperty(name, String(styleValue));
        }
      } else if (key === 'dataset' && isRecord(value)) {
        for (const [name, dataValue] of Object.entries(value)) {
          if (dataValue === undefined || dataValue === null) continue;
          element.dataset[name] = String(dataValue);
        }
      } else if (key.startsWith('on') && typeof value === 'function') {
        element.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) {
        element.setAttribute(key, '');
      } else {
        element.setAttribute(key, String(value));
      }
    }
  }
  appendContent(doc, element, children);
  return element;
}

function appendContent(doc, parent, children) {
  for (const child of children) {
    if (child === undefined || child === null || child === false || child === true) continue;
    if (Array.isArray(child)) {
      appendContent(doc, parent, child);
      continue;
    }
    if (typeof child === 'string' || typeof child === 'number') {
      parent.append(doc.createTextNode(String(child)));
      continue;
    }
    if (isRecord(child) && typeof child.nodeType === 'number') {
      parent.append(child);
    }
  }
}

function queryRole(root, role) {
  return root.querySelector(`[data-map-role="${role}"]`);
}

function collectElements(root) {
  const elements = {};
  for (const [key, role] of Object.entries(ELEMENT_ROLES)) {
    elements[key] = queryRole(root, role);
  }
  return elements;
}

/** 独立页面骨架的 JS 构建版本（`index.html` 已有同一组 data-map-role 时不会执行）。 */
function buildViewerShell(doc) {
  const h = (tag, props, ...children) => createElement(doc, tag, props, ...children);
  const fragment = doc.createDocumentFragment();
  fragment.append(
    h('header', { class: 'topbar' },
      h('div', { class: 'brand' },
        h('span', { class: 'brand-mark', 'aria-hidden': 'true' }),
        h('div', { class: 'brand-text' },
          h('h1', { class: 'brand-title', text: 'MinecraftAgentMux · 世界地图' }),
          h('p', { class: 'brand-sub', text: '持久 2D 世界图集 · 热点、归属与证据时间线' }),
        ),
      ),
      h('div', { class: 'topbar-controls' },
        h('label', { class: 'field scope-field' },
          h('span', { class: 'field-label', text: '作用域' }),
          h('select', {
            'data-map-role': 'scope-select',
            'aria-label': '选择地图作用域',
            disabled: true,
          }, h('option', { value: '', text: '加载中…' })),
        ),
        h('div', { class: 'status-group' },
          h('span', { class: 'status-pill', 'data-map-role': 'conn-state', 'data-state': 'loading' },
            h('span', { class: 'status-dot', 'aria-hidden': 'true' }),
            h('span', { 'data-map-role': 'conn-text', text: '加载中…' }),
          ),
          h('span', { class: 'meta-text', 'data-map-role': 'last-updated', text: '尚未刷新' }),
        ),
        h('div', { class: 'action-group' },
          h('button', {
            type: 'button',
            class: 'btn btn-primary',
            'data-map-role': 'refresh-button',
            title: '重新获取作用域、场景与热点（不会触发服务端重扫）',
            text: '刷新',
          }),
          h('button', {
            type: 'button',
            class: 'btn',
            'data-map-role': 'rescan-button',
            title: '请求服务端重扫当前作用域（POST /api/map/refresh）',
            text: '重扫',
          }),
          h('button', {
            type: 'button',
            class: 'btn btn-icon',
            'data-map-role': 'theme-toggle',
            'aria-label': '切换颜色主题',
            title: '切换颜色主题',
            text: '◐',
          }),
        ),
      ),
    ),
    h('div', { class: 'notice-banner error-banner', 'data-map-role': 'error-banner', role: 'alert', hidden: true }),
    h('div', { class: 'notice-line', 'data-map-role': 'action-notice', role: 'status', 'aria-live': 'polite', hidden: true }),
    h('main', { class: 'map-layout' },
      h('section', { class: 'panel map-panel', 'aria-label': '2D 世界地图' },
        h('div', { class: 'map-toolbar' },
          h('div', { class: 'zoom-controls', role: 'group', 'aria-label': '缩放控制' },
            h('button', { type: 'button', class: 'btn btn-icon', 'data-map-role': 'zoom-out', 'aria-label': '缩小地图', title: '缩小（-）', text: '−' }),
            h('span', { class: 'zoom-level', 'data-map-role': 'zoom-level', text: '100%' }),
            h('button', { type: 'button', class: 'btn btn-icon', 'data-map-role': 'zoom-in', 'aria-label': '放大地图', title: '放大（+）', text: '+' }),
            h('button', { type: 'button', class: 'btn', 'data-map-role': 'zoom-reset', title: '重置视图（0）', text: '重置视图' }),
          ),
          h('div', { class: 'map-summary', 'data-map-role': 'scene-summary', text: '等待地图数据…' }),
        ),
        h('div', {
          class: 'map-viewport',
          'data-map-role': 'viewport',
          tabindex: '0',
          role: 'region',
          'aria-label': '2D 世界地图：拖动平移，滚轮缩放，Tab 选择热点标记',
        },
          h('canvas', { class: 'map-canvas', 'data-map-role': 'canvas', 'aria-hidden': 'true' }),
          h('div', { class: 'map-overlay', 'data-map-role': 'markers' }),
          h('div', { class: 'map-fallback-chip', 'data-map-role': 'fallback-notice', hidden: true, text: '底图不可用 · 已使用本地绘制' }),
          h('div', { class: 'map-state', 'data-map-role': 'map-state', role: 'status', hidden: true }),
        ),
        h('div', { class: 'map-footer' },
          h('span', { class: 'map-help', text: '拖动平移 · 滚轮缩放 · 点击热点标记查看详情' }),
          h('span', { class: 'cursor-coords', 'data-map-role': 'cursor-coords', 'aria-hidden': 'true', text: 'X — · Z —' }),
        ),
      ),
      h('aside', { class: 'map-side', 'aria-label': '地图信息' },
        h('section', { class: 'panel side-panel', 'aria-label': '图层与图例' },
          h('div', { class: 'panel-head' },
            h('h2', { class: 'panel-title', text: '图层与图例' }),
            h('span', { class: 'panel-hint', text: '勾选切换服务端图层' }),
          ),
          h('div', { class: 'layer-toggles', 'data-map-role': 'layer-toggles', role: 'group', 'aria-label': '图层开关' }),
          h('div', { class: 'legend-list', 'data-map-role': 'legend', 'aria-live': 'polite' }),
        ),
        h('section', { class: 'panel side-panel detail-panel', 'aria-label': '热点详情' },
          h('div', { class: 'panel-head' },
            h('h2', { class: 'panel-title', text: '热点详情' }),
            h('span', { class: 'panel-hint', 'data-map-role': 'detail-hint' }),
          ),
          h('div', { class: 'detail-body', 'data-map-role': 'detail', 'aria-live': 'polite' }),
        ),
      ),
    ),
  );
  return fragment;
}

function ensureViewerShell(root, doc) {
  const complete = REQUIRED_ROLES.every((role) => queryRole(root, role) !== null);
  if (complete) return false;
  root.replaceChildren(buildViewerShell(doc));
  return true;
}

/* -------------------------------------------------------------------------- */
/* 场景数据规范化                                                             */
/* -------------------------------------------------------------------------- */

function hotspotCenterOf(hotspot) {
  if (!isRecord(hotspot)) return null;
  const bounds = hotspot.bounds;
  if (isRecord(bounds) && isRecord(bounds.min) && isRecord(bounds.max)
    && [bounds.min.x, bounds.min.z, bounds.max.x, bounds.max.z].every((v) => finiteNumber(v) !== null)) {
    return { x: (bounds.min.x + bounds.max.x) / 2, z: (bounds.min.z + bounds.max.z) / 2 };
  }
  if (Array.isArray(hotspot.polygon) && hotspot.polygon.length > 0) {
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    let found = false;
    for (const point of hotspot.polygon) {
      if (!isRecord(point) || finiteNumber(point.x) === null || finiteNumber(point.z) === null) continue;
      found = true;
      minX = Math.min(minX, point.x);
      minZ = Math.min(minZ, point.z);
      maxX = Math.max(maxX, point.x);
      maxZ = Math.max(maxZ, point.z);
    }
    if (found) return { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2 };
  }
  const position = hotspot.position;
  if (isRecord(position) && finiteNumber(position.x) !== null && finiteNumber(position.z) !== null) {
    return { x: position.x, z: position.z };
  }
  return null;
}

function guessLayerId(hotspot) {
  switch (hotspot?.layer) {
    case 'places': return 'places';
    case 'threats': return 'threats';
    case 'realtime': return 'live-entities';
    case 'routes': return 'routes';
    case 'terrain':
    case 'overlay':
    case 'grid': return 'hotspots';
    default:
      if (hotspot?.type === 'place') return 'places';
      if (hotspot?.type === 'threat') return 'threats';
      return 'hotspots';
  }
}

/**
 * 规范化 `scene.hotspotIndex`（保留服务端字段并做类型收敛）；若场景缺少索引，
 * 用 `scene.hotspots` + `scene.transform` 推导一份，保证命中层与降级绘制可用。
 */
function normalizeHotspotEntries(scene) {
  const entries = [];
  const rawIndex = Array.isArray(scene?.hotspotIndex) ? scene.hotspotIndex : [];
  for (const raw of rawIndex) {
    if (!isRecord(raw)) continue;
    const id = textOf(raw.id);
    if (id === '') continue;
    const pixel = raw.pixel;
    if (!isRecord(pixel) || finiteNumber(pixel.x) === null || finiteNumber(pixel.y) === null) continue;
    entries.push({
      id,
      marker: finiteNumber(raw.marker) ?? entries.length + 1,
      type: textOf(raw.type) || 'other',
      label: textOf(raw.label) || id,
      layerId: textOf(raw.layerId) || 'hotspots',
      color: safeCssColor(raw.color, TYPE_FALLBACK_COLORS[textOf(raw.type)] ?? '#94a3b8'),
      center: isRecord(raw.center) && finiteNumber(raw.center.x) !== null && finiteNumber(raw.center.z) !== null
        ? { x: raw.center.x, z: raw.center.z }
        : undefined,
      pixel: { x: pixel.x, y: pixel.y },
      inCanvas: raw.inCanvas !== false,
      confidence: finiteNumber(raw.confidence) ?? 0,
      status: textOf(raw.status) || 'active',
      subtype: textOf(raw.subtype) || undefined,
      affiliation: textOf(raw.affiliation) || undefined,
    });
  }
  if (entries.length > 0) {
    entries.sort((left, right) => left.marker - right.marker);
    return entries;
  }
  const hotspots = Array.isArray(scene?.hotspots) ? scene.hotspots : [];
  const pixelWidth = finiteNumber(scene?.pixelWidth) ?? Infinity;
  const pixelHeight = finiteNumber(scene?.pixelHeight) ?? Infinity;
  hotspots.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    const id = textOf(raw.id);
    if (id === '') return;
    const center = hotspotCenterOf(raw);
    if (center === null) return;
    const pixel = mapWorldToScenePixel(center, scene?.transform);
    if (!Number.isFinite(pixel.x) || !Number.isFinite(pixel.y)) return;
    const type = textOf(raw.type) || 'other';
    entries.push({
      id,
      marker: finiteNumber(raw.marker) ?? index + 1,
      type,
      label: textOf(raw.label) || id,
      layerId: textOf(raw.layerId) || guessLayerId(raw),
      color: TYPE_FALLBACK_COLORS[type] ?? '#94a3b8',
      center,
      pixel,
      inCanvas: pixel.x >= 0 && pixel.y >= 0 && pixel.x < pixelWidth && pixel.y < pixelHeight,
      confidence: finiteNumber(raw.confidence) ?? 0,
      status: textOf(raw.status) || 'active',
      subtype: textOf(raw.subtype) || undefined,
      affiliation: textOf(raw.affiliation) || undefined,
    });
  });
  entries.sort((left, right) => left.marker - right.marker);
  return entries;
}

function indexSceneHotspots(scene) {
  const map = new Map();
  const hotspots = Array.isArray(scene?.hotspots) ? scene.hotspots : [];
  for (const raw of hotspots) {
    if (!isRecord(raw)) continue;
    const id = textOf(raw.id);
    if (id !== '' && !map.has(id)) map.set(id, raw);
  }
  return map;
}

/* -------------------------------------------------------------------------- */
/* createMapViewer                                                            */
/* -------------------------------------------------------------------------- */

/**
 * 在 `rootEl` 中创建/绑定地图查看器。
 *
 * @param {HTMLElement} rootEl 容器；若其中没有完整的 `[data-map-role]` 结构则自动构建。
 * @param {{
 *   apiBase?: string, scopeKey?: string | null, fetchImpl?: typeof fetch,
 *   embedded?: boolean, manageTheme?: boolean, window?: Window,
 * }} [options]
 * @returns {{
 *   root: HTMLElement, apiBase: string, api: ReturnType<typeof createMapApiClient>,
 *   refresh: () => Promise<object>, rescan: () => Promise<object>,
 *   selectHotspot: (id: string | null) => Promise<object>,
 *   setScope: (scopeKey: string | null) => Promise<object>,
 *   getState: () => object, isDestroyed: () => boolean, destroy: () => void,
 * }}
 */
export function createMapViewer(rootEl, options = {}) {
  if (rootEl === null || rootEl === undefined || typeof rootEl.querySelector !== 'function') {
    throw new TypeError('createMapViewer(rootEl, options) 需要一个 DOM 根元素');
  }
  const opts = isRecord(options) ? options : {};
  const doc = rootEl.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  const win = opts.window ?? doc?.defaultView ?? null;
  if (doc === null || win === null) {
    throw new Error('createMapViewer 需要在浏览器环境中运行（未找到 document/window）');
  }

  const builtShell = ensureViewerShell(rootEl, doc);
  rootEl.classList.add('map-app');
  if (builtShell) rootEl.classList.add('is-component');

  const els = collectElements(rootEl);
  const h = (tag, props, ...children) => createElement(doc, tag, props, ...children);

  /* ------------------------------ 配置与状态 ------------------------------ */

  let pageUrl = null;
  try {
    pageUrl = new win.URL(win.location?.href ?? 'http://localhost/');
  } catch {
    pageUrl = null;
  }
  const readOptionOrQuery = (optionValue, queryName) => {
    if (optionValue !== undefined) return optionValue;
    return pageUrl !== null ? pageUrl.searchParams.get(queryName) : null;
  };
  const apiBase = normalizeApiBase(readOptionOrQuery(opts.apiBase, 'apiBase') ?? '');
  const initialScope = normalizeScopeKey(readOptionOrQuery(opts.scopeKey, 'scopeKey')) ?? null;
  const embeddedParam = readOptionOrQuery(opts.embedded, 'embed');
  const embedded = embeddedParam === true || embeddedParam === '1' || embeddedParam === 'true';
  if (embedded) rootEl.classList.add('is-embedded');

  const api = createMapApiClient({
    apiBase,
    fetchImpl: typeof opts.fetchImpl === 'function' ? opts.fetchImpl : undefined,
    scopeKey: initialScope ?? undefined,
  });

  const state = {
    scopes: [],
    scopeKey: initialScope,
    scene: null,
    sceneScopeKey: null,
    hotspotsById: new Map(),
    hotspotIndex: [],
    markerButtons: new Map(),
    selectedId: null,
    detail: null,
    detailStatus: 'idle',
    detailError: null,
    loading: false,
    loadedOnce: false,
    status: 'idle',
    error: null,
    allLayersHidden: false,
    disabledLayers: new Set(),
    view: { zoom: 1, panX: 0, panY: 0 },
    viewSignature: '',
    viewportSize: { width: 0, height: 0 },
    canvasDpr: null,
    pngStatus: 'idle',
    pngImage: null,
    lastUpdated: null,
    notice: null,
    themeMode: 'system',
  };

  let destroyed = false;
  let sceneSeq = 0;
  let detailSeq = 0;
  let imageToken = 0;
  let sceneAbort = null;
  let detailAbort = null;
  let pendingDetailFocus = false;
  let suppressClick = false;
  let drawFrame = 0;
  let drawCancel = null;
  let resizeObserver = null;
  const listeners = [];

  function listen(target, type, handler, listenerOptions) {
    if (target === null || target === undefined || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, listenerOptions);
    listeners.push([target, type, handler, listenerOptions]);
  }

  function currentViewport() {
    const view = normalizeViewState(state.view);
    return {
      width: state.viewportSize.width,
      height: state.viewportSize.height,
      zoom: view.zoom,
      panX: view.panX,
      panY: view.panY,
    };
  }

  function setNotice(notice) {
    state.notice = notice !== null && typeof notice === 'object'
      && typeof notice.text === 'string' && notice.text !== ''
      ? { kind: notice.kind === 'error' || notice.kind === 'warn' ? notice.kind : 'info', text: notice.text }
      : null;
  }

  function createAbortController() {
    if (typeof win.AbortController !== 'function') return null;
    try {
      return new win.AbortController();
    } catch {
      return null;
    }
  }

  function abortSceneRequest() {
    if (sceneAbort !== null) {
      try { sceneAbort.abort(); } catch { /* ignore */ }
      sceneAbort = null;
    }
  }

  function abortDetailRequest() {
    if (detailAbort !== null) {
      try { detailAbort.abort(); } catch { /* ignore */ }
      detailAbort = null;
    }
  }

  function invalidateBaseImage() {
    imageToken += 1;
    state.pngStatus = 'idle';
    state.pngImage = null;
  }

  function clearSelectionState() {
    detailSeq += 1;
    abortDetailRequest();
    state.selectedId = null;
    state.detail = null;
    state.detailStatus = 'idle';
    state.detailError = null;
  }

  /* ------------------------------ 主题（仅独立页面） ------------------------------ */

  function resolveStandaloneTheme() {
    return opts.manageTheme === true
      || (doc.documentElement !== null && doc.documentElement.hasAttribute('data-map-page'));
  }

  function applyTheme(mode) {
    const normalized = mode === 'dark' || mode === 'light' ? mode : 'system';
    state.themeMode = normalized;
    if (normalized === 'system') doc.documentElement.removeAttribute('data-theme');
    else doc.documentElement.setAttribute('data-theme', normalized);
    const label = normalized === 'dark' ? '深色' : normalized === 'light' ? '浅色' : '跟随系统';
    if (els.themeToggle !== null) {
      els.themeToggle.textContent = normalized === 'dark' ? '☾' : normalized === 'light' ? '☀' : '◐';
      els.themeToggle.setAttribute('aria-label', `切换颜色主题（当前：${label}）`);
      els.themeToggle.setAttribute('title', `颜色主题：${label}（点击切换）`);
    }
    try {
      if (normalized === 'system') win.localStorage?.removeItem(THEME_STORAGE_KEY);
      else win.localStorage?.setItem(THEME_STORAGE_KEY, normalized);
    } catch { /* 隐私模式或禁用存储时忽略 */ }
  }

  function cycleTheme() {
    const index = THEME_ORDER.indexOf(state.themeMode);
    applyTheme(THEME_ORDER[(index + 1) % THEME_ORDER.length] ?? 'system');
  }

  /* ------------------------------ 作用域下拉 ------------------------------ */

  function scopeOptionText(scope) {
    const key = normalizeScopeKey(scope?.scopeKey);
    if (key === undefined) return '';
    const label = textOf(scope?.label).trim();
    return label !== '' ? `${label} · ${key}` : key;
  }

  function renderScopeSelect() {
    const select = els.scopeSelect;
    if (select === null) return;
    const options = [];
    const seen = new Set();
    for (const scope of state.scopes) {
      if (!isRecord(scope)) continue;
      const key = normalizeScopeKey(scope.scopeKey);
      if (key === undefined || seen.has(key)) continue;
      seen.add(key);
      options.push({ key, text: scopeOptionText(scope) });
    }
    if (state.scopeKey !== null && !seen.has(state.scopeKey)) {
      seen.add(state.scopeKey);
      options.unshift({ key: state.scopeKey, text: `${state.scopeKey}（当前）` });
    }
    select.replaceChildren();
    if (options.length === 0) {
      select.disabled = true;
      const placeholder = state.status === 'empty' || (state.loadedOnce && !state.loading)
        ? '暂无可用作用域'
        : '加载中…';
      select.append(h('option', { value: '', text: placeholder }));
      return;
    }
    for (const option of options) {
      select.append(h('option', { value: option.key, text: option.text }));
    }
    select.disabled = false;
    select.value = state.scopeKey ?? options[0].key;
  }

  function syncUrlScope() {
    try {
      if (!win.location || typeof win.history?.replaceState !== 'function') return;
      const url = new win.URL(win.location.href);
      const key = normalizeScopeKey(state.scopeKey);
      if (key !== undefined) url.searchParams.set('scopeKey', key);
      else url.searchParams.delete('scopeKey');
      win.history.replaceState(null, '', url.toString());
    } catch { /* 嵌入式页面或受限 History API 时忽略 */ }
  }

  /* ------------------------------ 状态/摘要渲染 ------------------------------ */

  function renderStatusUi() {
    if (els.connState !== null) {
      let pillState = 'idle';
      let pillText = '空闲';
      if (state.loading) {
        pillState = 'loading';
        pillText = state.scene !== null ? '更新中…' : '加载中…';
      } else if (state.status === 'error') {
        pillState = 'error';
        pillText = state.scene !== null ? '刷新失败' : '连接异常';
      } else if (state.status === 'empty') {
        pillState = 'empty';
        pillText = '等待作用域';
      } else if (state.allLayersHidden) {
        pillState = 'empty';
        pillText = '已隐藏全部图层';
      } else if (state.loadedOnce && state.scene !== null) {
        pillState = 'ready';
        pillText = '已连接';
      } else if (state.loadedOnce) {
        pillState = 'idle';
        pillText = '等待数据';
      }
      els.connState.setAttribute('data-state', pillState);
      if (els.connText !== null) els.connText.textContent = pillText;
    }
    if (els.lastUpdated !== null) {
      if (state.lastUpdated !== null) {
        els.lastUpdated.textContent = `更新于 ${formatTimeOfDay(state.lastUpdated)}`;
        els.lastUpdated.setAttribute('title', `上次成功刷新：${formatTimestamp(state.lastUpdated)}`);
      } else {
        els.lastUpdated.textContent = '尚未刷新';
        els.lastUpdated.removeAttribute('title');
      }
    }
    if (els.errorBanner !== null) {
      if (state.error) {
        els.errorBanner.textContent = state.scene !== null
          ? `刷新失败：${state.error}（仍在显示上次成功加载的数据）`
          : `地图加载失败：${state.error}`;
        els.errorBanner.hidden = false;
      } else {
        els.errorBanner.textContent = '';
        els.errorBanner.hidden = true;
      }
    }
    if (els.actionNotice !== null) {
      if (state.notice !== null) {
        els.actionNotice.textContent = state.notice.text;
        els.actionNotice.setAttribute('data-kind', state.notice.kind);
        els.actionNotice.hidden = false;
      } else {
        els.actionNotice.textContent = '';
        els.actionNotice.hidden = true;
      }
    }
  }

  function renderSummary() {
    const element = els.sceneSummary;
    if (element === null) return;
    if (state.allLayersHidden) {
      element.textContent = '全部图层已隐藏';
      return;
    }
    const scene = state.scene;
    if (scene === null) {
      let text = '等待地图数据…';
      if (state.status === 'empty') text = '尚无可用作用域';
      else if (state.status === 'error') text = '地图加载失败';
      else if (state.loading || !state.loadedOnce) text = '正在加载地图场景…';
      element.textContent = text;
      return;
    }
    const parts = [];
    const visibleMarkers = state.hotspotIndex.filter((entry) => entry.inCanvas !== false).length;
    parts.push(`热点 ${visibleMarkers}`);
    const legendCount = Array.isArray(scene.legend) ? scene.legend.length : 0;
    if (legendCount > 0) parts.push(`图例 ${legendCount}`);
    const bounds = scene.bounds;
    if (isRecord(bounds) && isRecord(bounds.min) && isRecord(bounds.max)
      && [bounds.min.x, bounds.min.z, bounds.max.x, bounds.max.z].every((v) => finiteNumber(v) !== null)) {
      parts.push(`范围 ${formatSpan(bounds.max.x - bounds.min.x)} × ${formatSpan(bounds.max.z - bounds.min.z)} 方块`);
    }
    const pixelWidth = finiteNumber(scene.pixelWidth);
    const pixelHeight = finiteNumber(scene.pixelHeight);
    if (pixelWidth !== null && pixelHeight !== null) parts.push(`${pixelWidth}×${pixelHeight} px`);
    if (scene.truncated === true) parts.push('已截断');
    if (state.loading) parts.push('更新中…');
    element.textContent = parts.join(' · ');
  }

  function updateZoomControls() {
    const zoom = normalizeViewState(state.view).zoom;
    if (els.zoomLevel !== null) els.zoomLevel.textContent = `${Math.round(zoom * 100)}%`;
    const hasScene = state.scene !== null;
    if (els.zoomIn !== null) els.zoomIn.disabled = !hasScene || zoom >= MAX_VIEW_ZOOM - 1e-9;
    if (els.zoomOut !== null) els.zoomOut.disabled = !hasScene || zoom <= MIN_VIEW_ZOOM + 1e-9;
    if (els.zoomReset !== null) {
      const atReset = Math.abs(zoom - 1) < 1e-9
        && Math.abs(state.view.panX) < 0.01 && Math.abs(state.view.panY) < 0.01;
      els.zoomReset.disabled = !hasScene || atReset;
    }
  }

  function updateFallbackChip() {
    if (els.fallbackNotice === null) return;
    els.fallbackNotice.hidden = !(state.scene !== null && state.pngStatus === 'error');
  }

  /* ------------------------------ 图层与图例 ------------------------------ */

  function normalizeLegendLayer(value) {
    return typeof value === 'string' && MAP_LAYER_BUCKETS.includes(value) ? value : undefined;
  }

  function renderLayerToggles() {
    const host = els.layerToggles;
    if (host === null) return;
    const scene = state.scene;
    const counts = new Map();
    const presentLayers = new Set();
    if (scene !== null) {
      if (Array.isArray(scene.legend)) {
        for (const raw of scene.legend) {
          if (!isRecord(raw)) continue;
          const bucket = normalizeLegendLayer(raw.layerId);
          if (bucket === undefined) continue;
          presentLayers.add(bucket);
          counts.set(bucket, (counts.get(bucket) ?? 0) + (finiteNumber(raw.count) ?? 0));
        }
      }
      if (Array.isArray(scene.layers)) {
        for (const raw of scene.layers) {
          if (!isRecord(raw)) continue;
          const bucket = normalizeLegendLayer(raw.id);
          if (bucket !== undefined) presentLayers.add(bucket);
        }
      }
    }
    const existing = new Map();
    for (const label of host.querySelectorAll('label.layer-toggle')) {
      const input = label.querySelector('input[data-layer]');
      const layerId = input?.getAttribute('data-layer');
      if (layerId) existing.set(layerId, { label, input });
    }
    if (existing.size !== MAP_LAYER_BUCKETS.length) {
      host.replaceChildren();
      existing.clear();
    }
    for (const bucket of MAP_LAYER_BUCKETS) {
      const hasData = scene !== null && presentLayers.has(bucket);
      const countText = scene === null ? '' : hasData ? String(counts.get(bucket) ?? 0) : '—';
      const title = `${bucket} · ${LAYER_LABELS[bucket] ?? bucket}`
        + (scene !== null && !hasData ? '（当前作用域该图层暂无数据）' : '');
      const isChecked = !state.disabledLayers.has(bucket);
      const cached = existing.get(bucket);
      if (cached !== undefined) {
        cached.label.className = `layer-toggle${scene !== null && !hasData ? ' is-empty' : ''}`;
        cached.label.title = title;
        cached.input.checked = isChecked;
        let countEl = cached.label.querySelector('.layer-toggle-count');
        if (countText !== '') {
          if (countEl === null) {
            countEl = h('span', { class: 'layer-toggle-count', 'aria-hidden': 'true' });
            cached.label.append(countEl);
          }
          countEl.textContent = countText;
        } else if (countEl !== null) {
          countEl.remove();
        }
        continue;
      }
      const checkbox = h('input', {
        type: 'checkbox',
        'data-layer': bucket,
        'aria-label': `切换图层：${LAYER_LABELS[bucket] ?? bucket}`,
      });
      checkbox.checked = isChecked;
      host.append(h('label', {
        class: `layer-toggle${scene !== null && !hasData ? ' is-empty' : ''}`,
        title,
      },
        checkbox,
        h('span', { class: 'layer-toggle-name', text: LAYER_LABELS[bucket] ?? bucket }),
        countText !== ''
          ? h('span', { class: 'layer-toggle-count', 'aria-hidden': 'true', text: countText })
          : null,
      ));
    }
  }

  function renderLegend() {
    const host = els.legend;
    if (host === null) return;
    host.replaceChildren();
    const scene = state.scene;
    if (scene === null) {
      let text = '暂无图例数据。';
      if (state.allLayersHidden) text = '全部图层已隐藏，图例暂不可用。';
      else if (state.loading || !state.loadedOnce) text = '正在加载图例…';
      host.append(h('p', { class: 'empty-hint', text }));
      return;
    }
    const entries = Array.isArray(scene.legend) ? scene.legend.filter(isRecord) : [];
    if (entries.length === 0) {
      host.append(h('p', { class: 'empty-hint', text: '当前场景没有图例条目。' }));
      return;
    }
    const groups = new Map();
    for (const entry of entries) {
      const bucket = normalizeLegendLayer(entry.layerId) ?? '__other__';
      const group = groups.get(bucket);
      if (group === undefined) groups.set(bucket, [entry]);
      else group.push(entry);
    }
    for (const bucket of [...MAP_LAYER_BUCKETS, '__other__']) {
      const groupEntries = groups.get(bucket);
      if (groupEntries === undefined || groupEntries.length === 0) continue;
      const title = bucket === '__other__' ? '其他' : `${LAYER_LABELS[bucket] ?? bucket} · ${bucket}`;
      const items = h('div', { class: 'legend-items' });
      for (const entry of groupEntries) {
        const color = safeCssColor(entry.color, '#94a3b8');
        const label = textOf(entry.label) || textOf(entry.id) || '未命名';
        const count = finiteNumber(entry.count);
        items.append(h('div', { class: 'legend-item', title: textOf(entry.id) },
          h('span', { class: 'legend-swatch', 'aria-hidden': 'true', style: { 'background-color': color } }),
          h('span', { class: 'legend-label', text: label }),
          count !== null ? h('span', { class: 'legend-count', text: `×${count}` }) : null,
        ));
      }
      host.append(h('section', { class: 'legend-group' },
        h('h3', { class: 'legend-group-title', text: title }),
        items,
      ));
    }
  }

  /* ------------------------------ 热点标记层 ------------------------------ */

  function updateMarkerBadges() {
    const pngReady = state.pngStatus === 'ready' && state.pngImage !== null;
    for (const record of state.markerButtons.values()) {
      const needsBadge = pngReady && record.entry.marker > PNG_BADGE_LIMIT;
      record.button.classList.toggle('is-dom-badge', needsBadge);
      if (needsBadge) {
        const text = String(record.entry.marker);
        if (record.badge.textContent !== text) record.badge.textContent = text;
        record.badge.style.setProperty('background-color', record.entry.color);
        record.badge.style.setProperty('color', readableTextColor(record.entry.color));
      }
    }
  }

  function updateMarkersLayout() {
    const overlay = els.markers;
    if (overlay === null) return;
    const scene = state.scene;
    const viewport = currentViewport();
    const { width, height } = state.viewportSize;
    const hitSize = Math.round(clampNumber(30 * Math.pow(viewport.zoom, 0.35), 28, 56));
    overlay.style.setProperty('--marker-hit', `${hitSize}px`);
    for (const record of state.markerButtons.values()) {
      if (scene === null) {
        record.button.hidden = true;
        continue;
      }
      const point = mapScenePointToViewport(record.entry.pixel, scene, viewport);
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        record.button.hidden = true;
        continue;
      }
      const margin = hitSize / 2 + 4;
      const visible = point.x >= -margin && point.y >= -margin
        && point.x <= width + margin && point.y <= height + margin;
      record.button.hidden = !visible;
      if (visible) {
        record.button.style.transform = `translate3d(${point.x.toFixed(1)}px, ${point.y.toFixed(1)}px, 0) translate(-50%, -50%)`;
      }
    }
  }

  function updateSelectionStyles() {
    for (const [id, record] of state.markerButtons) {
      record.button.setAttribute('aria-pressed', id === state.selectedId ? 'true' : 'false');
    }
  }

  function renderMarkers() {
    const overlay = els.markers;
    if (overlay === null) return;
    const active = doc.activeElement;
    const focusedId = active !== null && overlay.contains(active) && typeof active.getAttribute === 'function'
      ? active.getAttribute('data-hotspot-id')
      : null;
    overlay.replaceChildren();
    state.markerButtons.clear();
    const scene = state.scene;
    if (scene !== null) {
      const fragment = doc.createDocumentFragment();
      for (const entry of state.hotspotIndex) {
        const button = h('button', {
          type: 'button',
          class: 'map-marker',
          'data-hotspot-id': entry.id,
          'data-marker': String(entry.marker),
          'aria-label': `热点 ${entry.marker}：${entry.label}（${typeLabel(entry.type)}）`,
          'aria-pressed': entry.id === state.selectedId ? 'true' : 'false',
          title: `${entry.label} · ${typeLabel(entry.type)}${entry.status === 'live' ? ' · 实时' : ''}`,
        },
          h('span', { class: 'marker-ring', 'aria-hidden': 'true' }),
          h('span', { class: 'marker-badge', 'aria-hidden': 'true' }),
        );
        state.markerButtons.set(entry.id, { button, entry, badge: button.lastElementChild });
        fragment.append(button);
      }
      overlay.append(fragment);
    }
    updateMarkerBadges();
    updateMarkersLayout();
    if (focusedId !== null) {
      const record = state.markerButtons.get(focusedId);
      if (record !== undefined && typeof record.button.focus === 'function') {
        try { record.button.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    }
  }

  /* ------------------------------ 详情面板 ------------------------------ */

  const LIFECYCLE_VALUES = Object.freeze(['active', 'stale', 'archived', 'resolved']);

  /**
   * 生命周期状态：优先显式的 `lifecycleStatus`（/hotspots 列表或注入数据），
   * 否则回退到 `metadata.status`（atlas 组合服务把它作为记录的持久状态，与后端
   * `lifecycleStatusOf` 的回退规则一致）。
   */
  function resolveLifecycleStatus(summary, detail) {
    const direct = textOf(summary?.lifecycleStatus) || textOf(detail?.lifecycleStatus);
    if (direct !== '') return direct;
    const metadata = isRecord(detail?.metadata)
      ? detail.metadata
      : (isRecord(summary?.metadata) ? summary.metadata : null);
    const metaStatus = metadata !== null ? textOf(metadata.status) : '';
    return LIFECYCLE_VALUES.includes(metaStatus) ? metaStatus : '';
  }

  /**
   * 归属证据：优先 `detail.evidence`；atlas 组合的详情目前把持久化证据放在
   * `metadata.evidence`，此处做兼容回退（后端未改接口）。
   */
  function collectDetailEvidence(detail) {
    if (Array.isArray(detail?.evidence) && detail.evidence.length > 0) {
      return detail.evidence.filter(isRecord);
    }
    if (isRecord(detail?.metadata) && Array.isArray(detail.metadata.evidence)) {
      return detail.metadata.evidence.filter(isRecord);
    }
    return [];
  }

  function collectMemoryRefs(detail, summary) {
    const refs = [];
    const seen = new Set();
    const add = (value) => {
      if (typeof value === 'string' && value.trim() !== '' && !seen.has(value)) {
        seen.add(value);
        refs.push(value);
      }
    };
    add(detail?.memoryRef);
    add(summary?.memoryRef);
    if (Array.isArray(detail?.memoryRefs)) {
      for (const ref of detail.memoryRefs) add(ref);
    }
    return refs;
  }

  function addGridRow(grid, label, content) {
    const dd = h('dd');
    appendContent(doc, dd, [content]);
    grid.append(h('dt', { text: label }), dd);
  }

  function renderEvidenceItem(item) {
    const action = humanizeToken(textOf(item.action)) || '证据';
    const time = finiteNumber(item.at);
    const metaParts = [];
    if (time !== null) metaParts.push(formatTimestamp(time));
    if (textOf(item.source) !== '') metaParts.push(`来源 ${item.source}`);
    const confidence = finiteNumber(item.confidence);
    if (confidence !== null) metaParts.push(`置信度 ${Math.round(clampUnit(confidence) * 100)}%`);
    const actor = textOf(item.actorName) || textOf(item.actorRef);
    if (actor !== '') {
      const role = textOf(item.actorRole);
      metaParts.push(`执行者 ${actor}${role !== '' ? `（${ROLE_LABELS[role] ?? role}）` : ''}`);
    }
    if (textOf(item.blockName) !== '') metaParts.push(`方块 ${item.blockName}`);
    const affiliation = textOf(item.affiliation);
    if (affiliation !== '') metaParts.push(`归属信号 ${AFFILIATION_LABELS[affiliation] ?? affiliation}`);
    const memoryRef = isRecord(item.detail) ? textOf(item.detail.memoryRef) : '';
    if (memoryRef !== '') metaParts.push(`记忆 ${memoryRef}`);
    const position = isRecord(item.position)
      && finiteNumber(item.position.x) !== null && finiteNumber(item.position.y) !== null
      && finiteNumber(item.position.z) !== null
      ? `X ${formatCoord(item.position.x)} · Y ${formatCoord(item.position.y)} · Z ${formatCoord(item.position.z)}`
      : '';
    if (position !== '') metaParts.push(position);
    return h('li', { class: 'evidence-item' },
      h('div', { class: 'evidence-head' },
        h('strong', { class: 'evidence-action', text: action }),
        time !== null ? h('span', { class: 'evidence-time', title: formatTimestamp(time), text: formatRelative(time) }) : null,
      ),
      metaParts.length > 0 ? h('div', { class: 'evidence-meta', text: metaParts.join(' · ') }) : null,
    );
  }

  function renderTimelineItem(item) {
    const kind = textOf(item.kind) || 'event';
    const time = finiteNumber(item.at);
    const metaParts = [];
    if (textOf(item.source) !== '') metaParts.push(`来源 ${item.source}`);
    const confidence = finiteNumber(item.confidence);
    if (confidence !== null) metaParts.push(`置信度 ${Math.round(clampUnit(confidence) * 100)}%`);
    if (textOf(item.action) !== '') metaParts.push(`动作 ${item.action}`);
    const actor = textOf(item.actorName) || textOf(item.actorRef);
    if (actor !== '') metaParts.push(`执行者 ${actor}`);
    if (textOf(item.memoryRef) !== '') metaParts.push(`记忆 ${item.memoryRef}`);
    const position = isRecord(item.position)
      && finiteNumber(item.position.x) !== null && finiteNumber(item.position.z) !== null
      ? `X ${formatCoord(item.position.x)} · Z ${formatCoord(item.position.z)}`
      : '';
    if (position !== '') metaParts.push(position);
    let timeText = '';
    if (time !== null) {
      const relative = formatRelative(time);
      timeText = relative !== '' ? `${formatTimestamp(time)} · ${relative}` : formatTimestamp(time);
    }
    return h('li', { class: 'timeline-item' },
      h('div', { class: 'timeline-head' },
        h('span', { class: 'timeline-kind', text: TIMELINE_KIND_LABELS[kind] ?? kind }),
        time !== null ? h('span', { class: 'timeline-time', title: isoTimestamp(time), text: timeText }) : null,
      ),
      h('div', { class: 'timeline-summary', text: textOf(item.summary) || '—' }),
      metaParts.length > 0 ? h('div', { class: 'timeline-meta', text: metaParts.join(' · ') }) : null,
    );
  }

  function focusDetailHeading() {
    if (els.detail === null) return;
    const target = els.detail.querySelector('.detail-title') ?? els.detail.querySelector('.detail-back');
    if (target !== null && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: false }); } catch {
        try { target.focus(); } catch { /* ignore */ }
      }
    }
  }

  function renderDetailPanel() {
    const panel = els.detail;
    if (panel === null) return;
    panel.replaceChildren();
    const scene = state.scene;
    const selectedId = state.selectedId;
    const entry = selectedId !== null
      ? state.hotspotIndex.find((item) => item.id === selectedId) ?? null
      : null;
    if (els.detailHint !== null) {
      els.detailHint.textContent = selectedId !== null
        ? (entry !== null ? `编号 ${entry.marker}` : '不在当前视图')
        : '';
    }

    if (selectedId === null) {
      const wrap = h('div', { class: 'detail-empty' });
      let hintText = '点击地图上的热点标记，或从下方列表选择热点查看详情。';
      if (state.allLayersHidden) hintText = '全部图层已隐藏，勾选图层后可查看热点列表。';
      else if (scene === null) {
        if (state.status === 'empty') hintText = '尚无可用作用域。';
        else if (state.status === 'error' && state.error) hintText = '地图加载失败，暂时无法列出热点。';
        else if (state.loading || !state.loadedOnce) hintText = '正在加载地图数据…';
        else hintText = '等待地图数据…';
      }
      wrap.append(h('p', { class: 'empty-hint', text: hintText }));
      if (scene !== null && state.hotspotIndex.length > 0) {
        wrap.append(h('p', { class: 'list-title', text: `热点列表（${state.hotspotIndex.length}）` }));
        const list = h('div', { class: 'hotspot-list' });
        for (const item of state.hotspotIndex) {
          const label = item.label || item.id;
          const lifecycle = resolveLifecycleStatus(state.hotspotsById.get(item.id) ?? null, null);
          const itemMeta = `${typeLabel(item.type)} · ${statusLabel(item.status)}`
            + (lifecycle !== '' ? ` · ${LIFECYCLE_LABELS[lifecycle] ?? lifecycle}` : '');
          list.append(h('button', {
            type: 'button',
            class: 'hotspot-list-item',
            'data-hotspot-action': 'select',
            'data-hotspot-id': item.id,
            title: `查看「${label}」详情`,
          },
            h('span', {
              class: 'mini-marker',
              'aria-hidden': 'true',
              style: { 'background-color': item.color, color: readableTextColor(item.color) },
              text: String(item.marker),
            }),
            h('span', { class: 'hotspot-item-label', text: label }),
            h('span', { class: 'hotspot-item-meta', text: itemMeta }),
          ));
        }
        wrap.append(list);
      } else if (scene !== null) {
        wrap.append(h('p', { class: 'empty-hint', text: '当前场景没有可显示的热点。' }));
      }
      panel.append(wrap);
      pendingDetailFocus = false;
      return;
    }

    const summary = state.hotspotsById.get(selectedId) ?? null;
    const detail = state.detail !== null && typeof state.detail === 'object' && state.detail.id === selectedId
      ? state.detail
      : null;
    const base = detail ?? summary ?? {};
    const label = textOf(base.label) || entry?.label || textOf(summary?.label) || selectedId;
    const type = textOf(base.type) || entry?.type || 'other';
    const subtype = textOf(base.subtype) || entry?.subtype || textOf(summary?.subtype);
    const status = textOf(base.status) || entry?.status || 'active';
    const lifecycleStatus = resolveLifecycleStatus(summary, detail);
    const affiliation = textOf(base.affiliation) || entry?.affiliation || textOf(summary?.affiliation);
    const layerId = textOf(base.layerId) || entry?.layerId || textOf(summary?.layerId);
    const layerLabel = textOf(base.layerLabel);
    const confidenceValue = finiteNumber(base.confidence) ?? entry?.confidence ?? null;
    const observedAt = finiteNumber(base.observedAt);
    const source = textOf(base.source);
    const markerNumber = finiteNumber(base.marker) ?? entry?.marker ?? null;

    const wrap = h('div', { class: 'detail-view' },
      h('div', { class: 'detail-topbar' },
        h('button', {
          type: 'button',
          class: 'btn-link detail-back',
          'data-hotspot-action': 'clear',
          text: '← 返回热点列表',
        }),
        markerNumber !== null ? h('span', { class: 'chip', text: `编号 ${markerNumber}` }) : null,
      ),
      h('div', { class: 'detail-head' },
        h('h3', { class: 'detail-title', tabindex: '-1', text: label }),
        h('p', {
          class: 'detail-subtitle',
          text: `${typeLabel(type)}${subtype !== '' ? ` · ${subtype}` : ''} · ${layerText(layerId, layerLabel)}`,
        }),
      ),
      h('div', { class: 'detail-chips' },
        h('span', { class: 'chip', 'data-tone': status === 'live' ? 'live' : 'ok', text: `状态：${statusLabel(status)}` }),
        lifecycleStatus !== ''
          ? h('span', { class: 'chip', 'data-tone': lifecycleTone(lifecycleStatus), text: `生命周期：${LIFECYCLE_LABELS[lifecycleStatus] ?? lifecycleStatus}` })
          : null,
        affiliation !== ''
          ? h('span', { class: 'chip', text: `归属：${AFFILIATION_LABELS[affiliation] ?? affiliation}` })
          : null,
        confidenceValue !== null
          ? h('span', { class: 'chip', text: `置信度 ${Math.round(clampUnit(confidenceValue) * 100)}%` })
          : null,
      ),
    );

    if (detail === null) {
      if (state.detailStatus === 'error' && state.detailError) {
        wrap.append(h('div', { class: 'detail-warning', role: 'alert' },
          h('span', { text: `详情加载失败：${state.detailError}` }),
          h('button', { type: 'button', class: 'btn btn-small', 'data-hotspot-action': 'retry-detail', text: '重试' }),
        ));
      } else {
        wrap.append(h('div', { class: 'detail-loading', role: 'status', text: '正在加载热点详情…' }));
      }
      panel.append(wrap);
      if (pendingDetailFocus) { pendingDetailFocus = false; focusDetailHeading(); }
      return;
    }

    if (state.detailError) {
      wrap.append(h('div', { class: 'detail-warning', role: 'alert' },
        h('span', { text: `详情刷新失败：${state.detailError}（以下为上次成功加载的数据）` }),
        h('button', { type: 'button', class: 'btn btn-small', 'data-hotspot-action': 'retry-detail', text: '重试' }),
      ));
    }

    const grid = h('dl', { class: 'detail-grid' });
    addGridRow(grid, '类型', `${typeLabel(type)}（${type}${subtype !== '' ? ` · ${subtype}` : ''}）`);
    addGridRow(grid, '状态', `${statusLabel(status)}（${status}）`);
    addGridRow(grid, '生命周期', lifecycleStatus !== ''
      ? `${LIFECYCLE_LABELS[lifecycleStatus] ?? lifecycleStatus}（${lifecycleStatus}）`
      : '—');
    addGridRow(grid, '归属', affiliation !== '' ? `${AFFILIATION_LABELS[affiliation] ?? affiliation}（${affiliation}）` : '—');
    addGridRow(grid, '置信度', confidenceValue !== null
      ? `${Math.round(clampUnit(confidenceValue) * 100)}%（${formatCoord(confidenceValue)}）`
      : '—');
    if (observedAt !== null) {
      const relative = formatRelative(observedAt);
      addGridRow(grid, '观测时间', h('span', {
        title: isoTimestamp(observedAt),
        text: `${formatTimestamp(observedAt)}${relative !== '' ? ` · ${relative}` : ''}`,
      }));
    } else {
      addGridRow(grid, '观测时间', '—');
    }
    addGridRow(grid, '来源', source !== '' ? source : '—');
    addGridRow(grid, '图层', layerText(layerId, layerLabel));
    const position = detail.position;
    if (isRecord(position) && finiteNumber(position.x) !== null && finiteNumber(position.y) !== null
      && finiteNumber(position.z) !== null) {
      addGridRow(grid, '位置', `X ${formatCoord(position.x)} · Y ${formatCoord(position.y)} · Z ${formatCoord(position.z)}`);
    } else {
      addGridRow(grid, '位置', '—');
    }
    const center = isRecord(detail.center) ? detail.center : (entry?.center ?? (isRecord(summary?.center) ? summary.center : null));
    if (center !== null && finiteNumber(center.x) !== null && finiteNumber(center.z) !== null) {
      addGridRow(grid, '平面中心', `X ${formatCoord(center.x)} · Z ${formatCoord(center.z)}`);
    }
    const bounds = isRecord(detail.bounds) ? detail.bounds : (isRecord(summary?.bounds) ? summary.bounds : null);
    if (bounds !== null && isRecord(bounds.min) && isRecord(bounds.max)
      && [bounds.min.x, bounds.min.z, bounds.max.x, bounds.max.z].every((v) => finiteNumber(v) !== null)) {
      addGridRow(grid, '范围', `X ${formatCoord(bounds.min.x)} → ${formatCoord(bounds.max.x)} · Z ${formatCoord(bounds.min.z)} → ${formatCoord(bounds.max.z)} · Y ${formatCoord(bounds.min.y)} → ${formatCoord(bounds.max.y)}`);
    }
    if (Array.isArray(detail.polygon) && detail.polygon.length >= 3) {
      addGridRow(grid, '多边形', `${detail.polygon.length} 个顶点`);
    }
    const priority = finiteNumber(detail.priority);
    if (priority !== null) addGridRow(grid, '优先级', formatCoord(priority));
    addGridRow(grid, '热点 ID', h('code', { text: selectedId }));
    const placeId = textOf(detail.placeId) || textOf(summary?.placeId);
    if (placeId !== '') addGridRow(grid, '地点 ID', h('code', { text: placeId }));
    wrap.append(grid);

    const memoryRefs = collectMemoryRefs(detail, summary);
    if (memoryRefs.length > 0) {
      const list = h('div', { class: 'memory-list' });
      for (const ref of memoryRefs) list.append(h('code', { class: 'memory-ref', text: ref }));
      wrap.append(h('section', { class: 'detail-section', 'aria-label': '关联记忆' },
        h('h4', { class: 'detail-section-title' }, '关联记忆', h('span', { class: 'section-count', text: String(memoryRefs.length) })),
        list,
      ));
    }

    const evidence = collectDetailEvidence(detail);
    if (evidence.length > 0) {
      const list = h('ul', { class: 'evidence-list' });
      for (const item of evidence) list.append(renderEvidenceItem(item));
      wrap.append(h('section', { class: 'detail-section', 'aria-label': '归属证据' },
        h('h4', { class: 'detail-section-title' }, '归属证据', h('span', { class: 'section-count', text: String(evidence.length) })),
        list,
      ));
    }

    const timeline = Array.isArray(detail.timeline) ? detail.timeline.filter(isRecord) : [];
    const timelineSection = h('section', { class: 'detail-section', 'aria-label': '变化时间线' },
      h('h4', { class: 'detail-section-title' }, '变化时间线', h('span', { class: 'section-count', text: String(timeline.length) })),
    );
    if (timeline.length === 0) {
      timelineSection.append(h('p', { class: 'empty-hint', text: '暂无时间线记录。' }));
    } else {
      const list = h('ol', { class: 'timeline' });
      for (const item of timeline) list.append(renderTimelineItem(item));
      timelineSection.append(list);
    }
    wrap.append(timelineSection);

    const nearby = Array.isArray(detail.nearby) ? detail.nearby.filter(isRecord) : [];
    const nearbySection = h('section', { class: 'detail-section', 'aria-label': '附近热点' },
      h('h4', { class: 'detail-section-title' }, '附近热点', h('span', { class: 'section-count', text: String(nearby.length) })),
    );
    if (nearby.length === 0) {
      nearbySection.append(h('p', { class: 'empty-hint', text: '附近暂无热点。' }));
    } else {
      const list = h('div', { class: 'nearby-list' });
      const markerById = new Map(state.hotspotIndex.map((item) => [item.id, item.marker]));
      for (const item of nearby) {
        const id = textOf(item.id);
        if (id === '') continue;
        const marker = markerById.get(id);
        const nearbyLabel = textOf(item.label) || id;
        const distance = finiteNumber(item.distance);
        const metaParts = [typeLabel(textOf(item.type) || 'other')];
        if (distance !== null) metaParts.push(`${formatCoord(distance)} 格`);
        list.append(h('button', {
          type: 'button',
          class: 'nearby-item',
          'data-hotspot-action': 'select',
          'data-hotspot-id': id,
          title: `查看「${nearbyLabel}」详情`,
        },
          h('span', { class: 'mini-marker is-plain', 'aria-hidden': 'true', text: marker !== undefined ? String(marker) : '·' }),
          h('span', { class: 'nearby-name', text: nearbyLabel }),
          h('span', { class: 'nearby-meta', text: metaParts.join(' · ') }),
        ));
      }
      nearbySection.append(list);
    }
    wrap.append(nearbySection);

    const metadata = detail.metadata;
    if (isRecord(metadata) && Object.keys(metadata).length > 0) {
      let jsonText = '';
      try { jsonText = JSON.stringify(metadata, null, 2) ?? ''; } catch { jsonText = ''; }
      if (jsonText !== '') {
        wrap.append(h('details', { class: 'metadata-details' },
          h('summary', { text: '元数据（原始 JSON）' }),
          h('pre', { class: 'metadata-json', text: jsonText }),
        ));
      }
    }

    panel.append(wrap);
    if (pendingDetailFocus) { pendingDetailFocus = false; focusDetailHeading(); }
  }

  /* ------------------------------ 地图状态浮层 ------------------------------ */

  function renderMapState() {
    const host = els.mapState;
    if (host === null) return;
    host.replaceChildren();
    host.classList.remove('is-loading', 'is-hint');
    const scene = state.scene;
    let title = '';
    let detail = '';
    let loading = false;
    let hint = false;
    let retry = false;
    let visible = true;
    if (state.allLayersHidden) {
      title = '已隐藏全部图层';
      detail = '请在右侧「图层与图例」中勾选至少一个图层以恢复地图显示。';
    } else if (scene === null) {
      if (state.status === 'empty') {
        title = '尚无可用地图作用域';
        detail = '服务端还没有可用的作用域。请确认已连接游戏并产生感知，或稍后重试。';
        retry = true;
      } else if (state.status === 'error' && state.error) {
        title = '地图加载失败';
        detail = `${state.error}。请确认地图 API 可用，然后重试。`;
        retry = true;
      } else if (state.loading || !state.loadedOnce) {
        title = '正在加载地图数据…';
        detail = '正在获取作用域与场景快照';
        loading = true;
      } else {
        title = '等待地图数据';
        detail = '点击「重试」或「刷新」重新获取当前作用域地图。';
        retry = true;
      }
    } else if (state.hotspotIndex.length === 0 && !state.loading) {
      const hasTerrain = isRecord(scene.terrain) || isRecord(scene.coverage);
      title = '当前场景暂无热点';
      detail = hasTerrain
        ? '地形/覆盖图层仍可查看；可切换图层或点击刷新。'
        : '当前作用域尚未记录热点；可切换图层或点击刷新。';
      hint = true;
    } else {
      visible = false;
    }
    if (!visible) {
      host.hidden = true;
      return;
    }
    host.hidden = false;
    if (loading) host.classList.add('is-loading');
    if (hint) host.classList.add('is-hint');
    host.append(h('p', { class: 'map-state-title', text: title }));
    if (detail !== '') host.append(h('p', { class: 'map-state-detail', text: detail }));
    if (retry) {
      host.append(h('button', { type: 'button', class: 'btn', 'data-map-action': 'retry', text: '重试' }));
    }
  }

  /* ------------------------------ 降级 canvas 绘制 ------------------------------ */

  function computeDpr() {
    return clampNumber(Number(win.devicePixelRatio) || 1, 1, 3);
  }

  function resizeCanvas() {
    const { width, height } = state.viewportSize;
    if (!(width > 0) || !(height > 0)) return;
    const dpr = computeDpr();
    state.canvasDpr = dpr;
    const targetWidth = Math.max(1, Math.round(width * dpr));
    const targetHeight = Math.max(1, Math.round(height * dpr));
    if (els.canvas.width !== targetWidth) els.canvas.width = targetWidth;
    if (els.canvas.height !== targetHeight) els.canvas.height = targetHeight;
  }

  function tracePolygon(ctx, points) {
    ctx.beginPath();
    points.forEach((point, index) => {
      if (index === 0) ctx.moveTo(point.x, point.y);
      else ctx.lineTo(point.x, point.y);
    });
    ctx.closePath();
  }

  function drawFallbackMarkers(ctx, scene, viewport, width, height) {
    for (const entry of state.hotspotIndex) {
      if (entry.inCanvas === false) continue;
      const point = mapScenePointToViewport(entry.pixel, scene, viewport);
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
      const radius = FALLBACK_MARKER_RADIUS;
      if (point.x < -radius || point.y < -radius
        || point.x > width + radius || point.y > height + radius) continue;
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = entry.color;
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = 'rgba(7, 12, 22, 0.92)';
      ctx.stroke();
      const text = String(entry.marker);
      const fontSize = text.length >= 3 ? 9 : text.length === 2 ? 10 : 12;
      ctx.font = `700 ${fontSize}px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = readableTextColor(entry.color);
      ctx.fillText(text, point.x, point.y + 0.5);
    }
  }

  function drawFallbackScene(ctx, scene, viewport, width, height) {
    const toViewport = (world) => mapWorldPointToViewport(world, scene, viewport);
    const bounds = scene.bounds;
    const hasBounds = isRecord(bounds) && isRecord(bounds.min) && isRecord(bounds.max)
      && [bounds.min.x, bounds.min.z, bounds.max.x, bounds.max.z].every((v) => finiteNumber(v) !== null);
    let boundsPath = null;
    if (hasBounds) {
      const corners = [
        { x: bounds.min.x, z: bounds.min.z },
        { x: bounds.max.x, z: bounds.min.z },
        { x: bounds.max.x, z: bounds.max.z },
        { x: bounds.min.x, z: bounds.max.z },
      ].map((corner) => toViewport(corner));
      if (corners.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))) {
        boundsPath = corners;
        tracePolygon(ctx, corners);
        ctx.fillStyle = '#0f1a2b';
        ctx.fill();
      }
    }

    ctx.save();
    if (boundsPath !== null) {
      tracePolygon(ctx, boundsPath);
      ctx.clip();
    }

    // 地形栅格
    const terrain = scene.terrain;
    if (isRecord(terrain) && Array.isArray(terrain.cells)) {
      const cellSize = finiteNumber(terrain.cellSize) ?? 1;
      if (cellSize > 0) {
        const limit = Math.min(terrain.cells.length, 120000);
        for (let index = 0; index < limit; index += 1) {
          const cell = terrain.cells[index];
          if (!isRecord(cell)) continue;
          const x = finiteNumber(cell.x);
          const z = finiteNumber(cell.z);
          if (x === null || z === null) continue;
          const corners = [
            toViewport({ x, z }),
            toViewport({ x: x + cellSize, z }),
            toViewport({ x: x + cellSize, z: z + cellSize }),
            toViewport({ x, z: z + cellSize }),
          ];
          if (corners.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))) continue;
          tracePolygon(ctx, corners);
          ctx.fillStyle = hexToRgba(cell.color, 0.85);
          ctx.fill();
        }
      }
    }

    // 覆盖层
    const coverage = scene.coverage;
    if (isRecord(coverage) && Array.isArray(coverage.cells)) {
      const cellSize = finiteNumber(coverage.cellSize) ?? 1;
      if (cellSize > 0) {
        const limit = Math.min(coverage.cells.length, 40000);
        for (let index = 0; index < limit; index += 1) {
          const cell = coverage.cells[index];
          if (!isRecord(cell)) continue;
          const x = finiteNumber(cell.x);
          const z = finiteNumber(cell.z);
          if (x === null || z === null) continue;
          const corners = [
            toViewport({ x, z }),
            toViewport({ x: x + cellSize, z }),
            toViewport({ x: x + cellSize, z: z + cellSize }),
            toViewport({ x, z: z + cellSize }),
          ];
          if (corners.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))) continue;
          tracePolygon(ctx, corners);
          ctx.fillStyle = cell.explored === false ? 'rgba(15, 23, 42, 0.62)' : 'rgba(56, 189, 248, 0.14)';
          ctx.fill();
        }
      }
    }

    // 自适应网格（世界坐标对齐，随缩放变密）
    const viewportCorners = [
      mapViewportPointToWorld({ x: 0, y: 0 }, scene, viewport),
      mapViewportPointToWorld({ x: width, y: 0 }, scene, viewport),
      mapViewportPointToWorld({ x: width, y: height }, scene, viewport),
      mapViewportPointToWorld({ x: 0, y: height }, scene, viewport),
    ];
    if (viewportCorners.every((point) => Number.isFinite(point.x) && Number.isFinite(point.z))) {
      let minX = Math.min(...viewportCorners.map((point) => point.x));
      let maxX = Math.max(...viewportCorners.map((point) => point.x));
      let minZ = Math.min(...viewportCorners.map((point) => point.z));
      let maxZ = Math.max(...viewportCorners.map((point) => point.z));
      if (hasBounds) {
        minX = Math.max(minX, bounds.min.x);
        maxX = Math.min(maxX, bounds.max.x);
        minZ = Math.max(minZ, bounds.min.z);
        maxZ = Math.min(maxZ, bounds.max.z);
      }
      if (maxX > minX && maxZ > minZ) {
        let step = Math.max(niceGridStep(Math.max(maxX - minX, maxZ - minZ)), 1e-9);
        for (let guard = 0; guard < 12; guard += 1) {
          const columns = Math.floor((maxX - minX) / step) + 2;
          const rows = Math.floor((maxZ - minZ) / step) + 2;
          if (columns + rows <= 200) break;
          step *= 2;
        }
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        const firstX = Math.ceil(minX / step - 1e-9) * step;
        const columnCount = Math.min(300, Math.floor((maxX - firstX) / step + 1e-9));
        for (let index = 0; index <= columnCount; index += 1) {
          const x = firstX + index * step;
          const top = toViewport({ x, z: minZ });
          const bottom = toViewport({ x, z: maxZ });
          if (![top.x, top.y, bottom.x, bottom.y].every(Number.isFinite)) continue;
          ctx.moveTo(top.x, top.y);
          ctx.lineTo(bottom.x, bottom.y);
        }
        const firstZ = Math.ceil(minZ / step - 1e-9) * step;
        const rowCount = Math.min(300, Math.floor((maxZ - firstZ) / step + 1e-9));
        for (let index = 0; index <= rowCount; index += 1) {
          const z = firstZ + index * step;
          const left = toViewport({ x: minX, z });
          const right = toViewport({ x: maxX, z });
          if (![left.x, left.y, right.x, right.y].every(Number.isFinite)) continue;
          ctx.moveTo(left.x, left.y);
          ctx.lineTo(right.x, right.y);
        }
        ctx.stroke();
      }
    }

    // 热点轮廓（多边形 / 包围盒）
    const colorById = new Map(state.hotspotIndex.map((entry) => [entry.id, entry.color]));
    const hotspots = Array.isArray(scene.hotspots) ? scene.hotspots : [];
    const shapeLimit = Math.min(hotspots.length, 2000);
    for (let index = 0; index < shapeLimit; index += 1) {
      const hotspot = hotspots[index];
      if (!isRecord(hotspot)) continue;
      const id = textOf(hotspot.id);
      const type = textOf(hotspot.type);
      const color = colorById.get(id) ?? TYPE_FALLBACK_COLORS[type] ?? '#94a3b8';
      if (Array.isArray(hotspot.polygon) && hotspot.polygon.length >= 3) {
        const points = hotspot.polygon
          .filter((point) => isRecord(point) && finiteNumber(point.x) !== null && finiteNumber(point.z) !== null)
          .map((point) => toViewport({ x: point.x, z: point.z }));
        if (points.length >= 3 && points.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))) {
          tracePolygon(ctx, points);
          ctx.fillStyle = hexToRgba(color, 0.27);
          ctx.fill();
          ctx.strokeStyle = hexToRgba(color, 0.9);
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        continue;
      }
      const box = hotspot.bounds;
      if (isRecord(box) && isRecord(box.min) && isRecord(box.max)
        && [box.min.x, box.min.z, box.max.x, box.max.z].every((v) => finiteNumber(v) !== null)) {
        const bufferRadius = isRecord(hotspot.metadata) ? finiteNumber(hotspot.metadata.bufferRadius) : null;
        if (bufferRadius !== null && bufferRadius > 0) {
          const bufPoints = [
            { x: box.min.x - bufferRadius, z: box.min.z - bufferRadius },
            { x: box.max.x + bufferRadius, z: box.min.z - bufferRadius },
            { x: box.max.x + bufferRadius, z: box.max.z + bufferRadius },
            { x: box.min.x - bufferRadius, z: box.max.z + bufferRadius },
          ].map((corner) => toViewport(corner));
          if (bufPoints.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))) {
            ctx.save();
            ctx.setLineDash([5, 4]);
            tracePolygon(ctx, bufPoints);
            ctx.strokeStyle = hexToRgba(color, 0.55);
            ctx.lineWidth = 1.25;
            ctx.stroke();
            ctx.restore();
          }
        }
        const points = [
          { x: box.min.x, z: box.min.z },
          { x: box.max.x, z: box.min.z },
          { x: box.max.x, z: box.max.z },
          { x: box.min.x, z: box.max.z },
        ].map((corner) => toViewport(corner));
        if (points.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))) {
          tracePolygon(ctx, points);
          ctx.fillStyle = hexToRgba(color, 0.18);
          ctx.fill();
          ctx.strokeStyle = hexToRgba(color, 0.9);
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }
    }

    ctx.restore();

    if (boundsPath !== null) {
      tracePolygon(ctx, boundsPath);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.4)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    drawFallbackMarkers(ctx, scene, viewport, width, height);
  }

  function drawCanvas() {
    const canvas = els.canvas;
    if (canvas === null || typeof canvas.getContext !== 'function') return;
    const ctx = canvas.getContext('2d');
    if (ctx === null) return;
    const { width, height } = state.viewportSize;
    if (!(width > 0) || !(height > 0)) return;
    const dpr = state.canvasDpr ?? computeDpr();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, width, height);
    const scene = state.scene;
    if (scene === null) return;
    const viewport = currentViewport();
    if (state.pngStatus === 'ready' && state.pngImage !== null) {
      const topLeft = mapScenePointToViewport({ x: 0, y: 0 }, scene, viewport);
      const bottomRight = mapScenePointToViewport(
        { x: scene.pixelWidth, y: scene.pixelHeight },
        scene,
        viewport,
      );
      const drawWidth = bottomRight.x - topLeft.x;
      const drawHeight = bottomRight.y - topLeft.y;
      if ([topLeft.x, topLeft.y, drawWidth, drawHeight].every(Number.isFinite)
        && drawWidth > 0 && drawHeight > 0) {
        ctx.imageSmoothingEnabled = true;
        try { ctx.imageSmoothingQuality = 'high'; } catch { /* 旧浏览器忽略 */ }
        ctx.drawImage(state.pngImage, topLeft.x, topLeft.y, drawWidth, drawHeight);
      }
      return;
    }
    drawFallbackScene(ctx, scene, viewport, width, height);
  }

  function scheduleDraw() {
    if (drawFrame !== 0 || destroyed) return;
    if (typeof win.requestAnimationFrame === 'function') {
      drawCancel = win.cancelAnimationFrame.bind(win);
      drawFrame = win.requestAnimationFrame(() => {
        drawFrame = 0;
        drawCancel = null;
        if (!destroyed) drawCanvas();
      });
    } else {
      drawCancel = win.clearTimeout.bind(win);
      drawFrame = win.setTimeout(() => {
        drawFrame = 0;
        drawCancel = null;
        if (!destroyed) drawCanvas();
      }, 16);
    }
  }

  function updatePngDependentUi() {
    updateMarkerBadges();
    updateFallbackChip();
    drawCanvas();
  }

  /* ------------------------------ 底图加载 ------------------------------ */

  function loadBaseImage(url, { silent = false } = {}) {
    if (!silent) {
      invalidateBaseImage();
      state.pngStatus = 'loading';
      updateFallbackChip();
    } else {
      imageToken += 1;
    }
    const token = imageToken;
    let image;
    try {
      image = new win.Image();
    } catch {
      if (!silent) {
        state.pngStatus = 'error';
        updatePngDependentUi();
      }
      return;
    }
    image.decoding = 'async';
    image.onload = () => {
      if (destroyed || token !== imageToken) return;
      state.pngImage = image;
      state.pngStatus = 'ready';
      updatePngDependentUi();
    };
    image.onerror = () => {
      if (destroyed || token !== imageToken) return;
      if (!silent) {
        state.pngImage = null;
        state.pngStatus = 'error';
        updatePngDependentUi();
      }
    };
    const sep = url.includes('?') ? '&' : '?';
    image.src = silent ? `${url}${sep}_t=${Date.now()}` : url;
  }

  /* ------------------------------ 视图操作 ------------------------------ */

  function applyView(nextView) {
    const scene = state.scene;
    if (scene === null) return;
    const normalized = clampViewPan(nextView, scene, currentViewport());
    state.view = { zoom: normalized.zoom, panX: normalized.panX, panY: normalized.panY };
    updateZoomControls();
    updateMarkersLayout();
    scheduleDraw();
  }

  function zoomBy(factor, anchor = null) {
    const scene = state.scene;
    if (scene === null) return;
    const current = normalizeViewState(state.view);
    const nextZoom = clampNumber(current.zoom * factor, MIN_VIEW_ZOOM, MAX_VIEW_ZOOM);
    if (!Number.isFinite(nextZoom) || Math.abs(nextZoom - current.zoom) < 1e-9) return;
    applyView(zoomViewStateAt(current, scene, currentViewport(), nextZoom, anchor));
  }

  function resetView() {
    state.view = { zoom: 1, panX: 0, panY: 0 };
    if (state.scene !== null) state.view = clampViewPan(state.view, state.scene, currentViewport());
    updateZoomControls();
    updateMarkersLayout();
    scheduleDraw();
  }

  function handleViewportResize() {
    if (destroyed) return;
    const rect = els.viewport.getBoundingClientRect();
    const width = Math.max(0, Math.round(rect.width));
    const height = Math.max(0, Math.round(rect.height));
    const changed = width !== state.viewportSize.width || height !== state.viewportSize.height;
    state.viewportSize = { width, height };
    if (changed || state.canvasDpr !== computeDpr()) resizeCanvas();
    if (state.scene !== null) {
      state.view = clampViewPan(state.view, state.scene, currentViewport());
    }
    updateZoomControls();
    updateMarkersLayout();
    scheduleDraw();
  }

  function updateCursorCoords(event) {
    if (els.cursorCoords === null) return;
    const scene = state.scene;
    if (scene === null) {
      els.cursorCoords.textContent = 'X — · Z —';
      return;
    }
    const rect = els.viewport.getBoundingClientRect();
    const world = mapViewportPointToWorld(
      { x: event.clientX - rect.left, y: event.clientY - rect.top },
      scene,
      currentViewport(),
    );
    els.cursorCoords.textContent = Number.isFinite(world.x) && Number.isFinite(world.z)
      ? `X ${world.x.toFixed(1)} · Z ${world.z.toFixed(1)}`
      : 'X — · Z —';
  }

  const drag = {
    active: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    startPanX: 0,
    startPanY: 0,
    moved: false,
  };

  function eventTargetInsideSelector(event, selector) {
    const target = event.target;
    return target !== null && target !== undefined && typeof target.closest === 'function'
      && target.closest(selector) !== null;
  }

  function onPointerDown(event) {
    if (state.scene === null) return;
    if (typeof event.button === 'number' && event.button !== 0) return;
    if (eventTargetInsideSelector(event, '.map-marker') || eventTargetInsideSelector(event, '.map-state')) return;
    drag.active = true;
    drag.pointerId = event.pointerId;
    drag.moved = false;
    drag.startX = event.clientX;
    drag.startY = event.clientY;
    drag.startPanX = state.view.panX;
    drag.startPanY = state.view.panY;
    els.viewport.classList.add('is-dragging');
    try {
      if (typeof els.viewport.setPointerCapture === 'function' && event.pointerId !== undefined) {
        els.viewport.setPointerCapture(event.pointerId);
      }
    } catch { /* 某些合成事件不支持捕获 */ }
  }

  function onPointerMove(event) {
    if (state.scene !== null) updateCursorCoords(event);
    if (!drag.active) return;
    if (event.pointerId !== undefined && drag.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    drag.moved = true;
    applyView({ zoom: state.view.zoom, panX: drag.startPanX + dx, panY: drag.startPanY + dy });
  }

  function onPointerUp(event) {
    if (!drag.active) return;
    if (event.pointerId !== undefined && drag.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    const moved = drag.moved;
    drag.active = false;
    drag.pointerId = null;
    drag.moved = false;
    els.viewport.classList.remove('is-dragging');
    try {
      if (typeof els.viewport.releasePointerCapture === 'function' && event.pointerId !== undefined) {
        els.viewport.releasePointerCapture(event.pointerId);
      }
    } catch { /* ignore */ }
    if (moved) {
      suppressClick = true;
      win.setTimeout(() => { suppressClick = false; }, 0);
    }
  }

  function onPointerLeave() {
    if (!drag.active && els.cursorCoords !== null) els.cursorCoords.textContent = 'X — · Z —';
  }

  function onWheel(event) {
    if (state.scene === null) return;
    event.preventDefault();
    const rect = els.viewport.getBoundingClientRect();
    const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    let delta = event.deltaY;
    if (event.deltaMode === 1) delta *= 16;
    else if (event.deltaMode === 2) delta *= Math.max(1, rect.height);
    if (!Number.isFinite(delta) || delta === 0) return;
    const factor = Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0015));
    zoomBy(factor, anchor);
  }

  function onViewportClick(event) {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    if (eventTargetInsideSelector(event, '.map-marker') || eventTargetInsideSelector(event, '.map-state')) return;
    if (state.scene !== null && state.selectedId !== null) void selectHotspot(null);
  }

  function onViewportDoubleClick(event) {
    if (eventTargetInsideSelector(event, '.map-marker') || eventTargetInsideSelector(event, '.map-state')) return;
    if (state.scene === null) return;
    const rect = els.viewport.getBoundingClientRect();
    const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const target = clampNumber(state.view.zoom * 1.6, MIN_VIEW_ZOOM, MAX_VIEW_ZOOM);
    if (target <= state.view.zoom + 1e-9) return;
    applyView(zoomViewStateAt(state.view, state.scene, currentViewport(), target, anchor));
  }

  function onViewportKeyDown(event) {
    const key = event.key;
    if (key === 'Escape') {
      if (state.selectedId !== null) {
        event.preventDefault();
        void selectHotspot(null);
      }
      return;
    }
    if (state.scene === null) return;
    const view = currentViewport();
    if (key === '+' || key === '=') {
      event.preventDefault();
      zoomBy(ZOOM_STEP);
    } else if (key === '-' || key === '_') {
      event.preventDefault();
      zoomBy(1 / ZOOM_STEP);
    } else if (key === '0') {
      event.preventDefault();
      resetView();
    } else if (key === 'ArrowLeft') {
      event.preventDefault();
      applyView(panViewStateBy(state.view, state.scene, view, 48, 0));
    } else if (key === 'ArrowRight') {
      event.preventDefault();
      applyView(panViewStateBy(state.view, state.scene, view, -48, 0));
    } else if (key === 'ArrowUp') {
      event.preventDefault();
      applyView(panViewStateBy(state.view, state.scene, view, 0, 48));
    } else if (key === 'ArrowDown') {
      event.preventDefault();
      applyView(panViewStateBy(state.view, state.scene, view, 0, -48));
    }
  }

  /* ------------------------------ 场景加载 ------------------------------ */

  function buildSceneRequest() {
    const request = { ...scenePixelRequest(state.viewportSize) };
    const scopeKey = normalizeScopeKey(state.scopeKey);
    if (scopeKey !== undefined) request.scopeKey = scopeKey;
    const enabled = MAP_LAYER_BUCKETS.filter((bucket) => !state.disabledLayers.has(bucket));
    if (enabled.length === 0) return null;
    if (state.disabledLayers.size > 0) request.layers = enabled;
    return request;
  }

  function computeViewSignature(scene, scopeKey) {
    const bounds = scene?.bounds;
    const boundsPart = isRecord(bounds) && isRecord(bounds.min) && isRecord(bounds.max)
      ? [bounds.min.x, bounds.min.z, bounds.max.x, bounds.max.z].join(',')
      : 'nobounds';
    const rotation = finiteNumber(scene?.transform?.rotationDeg) ?? 0;
    return `${scopeKey ?? ''}|${boundsPart}|${rotation}`;
  }

  function applyScenePayload(payload) {
    if (!isRecord(payload) || !isRecord(payload.scene)) {
      throw new MapApiError('地图场景响应格式无效', { code: 'INVALID_RESPONSE' });
    }
    const scene = payload.scene;
    if (getScenePixelSize(scene) === null) {
      throw new MapApiError('地图场景缺少有效的像素尺寸', { code: 'INVALID_RESPONSE' });
    }
    const scopeKey = normalizeScopeKey(payload.scopeKey) ?? normalizeScopeKey(state.scopeKey) ?? null;
    invalidateBaseImage();
    state.scopeKey = scopeKey;
    state.sceneScopeKey = scopeKey;
    state.scene = scene;
    state.hotspotsById = indexSceneHotspots(scene);
    state.hotspotIndex = normalizeHotspotEntries(scene);
    state.allLayersHidden = false;
    state.error = null;
    state.loading = false;
    state.loadedOnce = true;
    state.status = 'ready';
    state.lastUpdated = Date.now();
    const signature = computeViewSignature(scene, scopeKey);
    if (signature !== state.viewSignature) state.view = { zoom: 1, panX: 0, panY: 0 };
    state.viewSignature = signature;
    if (state.selectedId !== null && !state.hotspotsById.has(state.selectedId)) {
      clearSelectionState();
    }
    state.view = clampViewPan(state.view, scene, currentViewport());
  }

  function applyAllLayersHidden() {
    invalidateBaseImage();
    state.scene = null;
    state.sceneScopeKey = null;
    state.hotspotsById = new Map();
    state.hotspotIndex = [];
    state.markerButtons.clear();
    state.allLayersHidden = true;
    state.loading = false;
    state.loadedOnce = true;
    state.error = null;
    state.status = 'ready';
    state.lastUpdated = null;
    state.viewSignature = '';
    clearSelectionState();
    if (els.markers !== null) els.markers.replaceChildren();
    renderAll();
  }

  let silentInFlight = false;
  async function reload({ withScopes = true, clearScene = false, resetView: resetViewState = false, keepNotice = false, silent = false } = {}) {
    if (destroyed) return { ok: false, error: 'destroyed' };
    if (silent && (state.loading || silentInFlight)) return { ok: false, error: 'busy' };
    const seq = ++sceneSeq;
    if (!silent) {
      abortSceneRequest();
      if (!keepNotice) setNotice(null);
      state.loading = true;
      state.error = null;
      if (clearScene) {
        invalidateBaseImage();
        state.scene = null;
        state.sceneScopeKey = null;
        state.hotspotsById = new Map();
        state.hotspotIndex = [];
        state.markerButtons.clear();
        state.allLayersHidden = false;
        clearSelectionState();
        if (resetViewState) {
          state.view = { zoom: 1, panX: 0, panY: 0 };
          state.viewSignature = '';
        }
        state.status = 'loading';
        renderAll();
      } else {
        renderStatusUi();
        renderSummary();
      }
    } else {
      silentInFlight = true;
    }

    if (withScopes) {
      try {
        const scopePayload = await api.fetchScopes();
        if (seq !== sceneSeq || destroyed) return { ok: false, error: 'superseded' };
        state.scopes = Array.isArray(scopePayload.scopes) ? scopePayload.scopes.filter(isRecord) : [];
        if (state.scopeKey === null) {
          const active = state.scopes.find((scope) => scope.active === true);
          const preferred = active ?? state.scopes[0];
          const chosen = normalizeScopeKey(preferred?.scopeKey);
          if (chosen !== undefined) state.scopeKey = chosen;
        }
      } catch (error) {
        if (isAbortError(error) || seq !== sceneSeq || destroyed) return { ok: false, error: 'aborted' };
        if (state.scopeKey === null) {
          state.loading = false;
          state.loadedOnce = true;
          state.status = 'error';
          state.error = describeError(error);
          renderAll();
          return { ok: false, error: state.error };
        }
        // 已有作用域时，作用域列表获取失败不阻塞场景加载
      }
    }
    if (seq !== sceneSeq || destroyed) return { ok: false, error: 'superseded' };
    renderScopeSelect();

    const request = buildSceneRequest();
    if (request === null) {
      applyAllLayersHidden();
      return { ok: true, scopeKey: state.scopeKey, hidden: true };
    }
    const controller = createAbortController();
    sceneAbort = controller;
    try {
      const payload = await api.fetchScene(
        request,
        controller !== null ? { signal: controller.signal } : {},
      );
      if (seq !== sceneSeq || destroyed) return { ok: false, error: 'superseded' };
      applyScenePayload(payload);
      loadBaseImage(api.imageUrl(request), { silent });
      if (state.selectedId !== null) void loadDetail(state.selectedId, { silent: true });
      renderAll();
      syncUrlScope();
      return { ok: true, scopeKey: state.sceneScopeKey };
    } catch (error) {
      if (isAbortError(error) || seq !== sceneSeq || destroyed) return { ok: false, error: 'aborted' };
      if (silent && state.scene !== null) return { ok: false, error: describeError(error) };
      if (state.scopeKey === null && state.scopes.length === 0
        && error instanceof MapApiError && error.status === 400) {
        // 没有作用域（作用域列表为空且服务端无会话作用域）：按空态处理，不显示错误。
        invalidateBaseImage();
        state.loading = false;
        state.loadedOnce = true;
        state.status = 'empty';
        state.error = null;
        state.allLayersHidden = false;
        state.scene = null;
        state.sceneScopeKey = null;
        state.hotspotsById = new Map();
        state.hotspotIndex = [];
        state.markerButtons.clear();
        state.lastUpdated = null;
        state.viewSignature = '';
        clearSelectionState();
        renderAll();
        return { ok: false, empty: true, error: error.message };
      }
      state.loading = false;
      state.loadedOnce = true;
      state.status = 'error';
      state.error = describeError(error);
      renderAll();
      return { ok: false, error: state.error };
    } finally {
      if (silent) silentInFlight = false;
      if (sceneAbort === controller) sceneAbort = null;
    }
  }

  /* ------------------------------ 详情加载与热点选择 ------------------------------ */

  async function loadDetail(id, { silent = false } = {}) {
    const seq = ++detailSeq;
    abortDetailRequest();
    if (!silent) {
      state.detail = null;
      state.detailStatus = 'loading';
      state.detailError = null;
      renderDetailPanel();
    } else {
      state.detailError = null;
      state.detailStatus = state.detail !== null && state.detail.id === id ? 'ready' : 'loading';
    }
    const controller = createAbortController();
    detailAbort = controller;
    try {
      const payload = await api.fetchHotspotDetail(
        state.scopeKey,
        id,
        {},
        controller !== null ? { signal: controller.signal } : {},
      );
      if (seq !== detailSeq || destroyed || state.selectedId !== id) {
        return { ok: false, error: 'superseded' };
      }
      const hotspot = payload.hotspot;
      if (!isRecord(hotspot) || typeof hotspot.id !== 'string') {
        throw new MapApiError('热点详情响应格式无效', { code: 'INVALID_RESPONSE' });
      }
      state.detail = hotspot;
      state.detailStatus = 'ready';
      state.detailError = null;
      renderDetailPanel();
      return { ok: true, detail: hotspot };
    } catch (error) {
      if (isAbortError(error) || seq !== detailSeq || destroyed || state.selectedId !== id) {
        return { ok: false, error: 'aborted' };
      }
      state.detailStatus = 'error';
      state.detailError = describeError(error);
      renderDetailPanel();
      return { ok: false, error: state.detailError };
    } finally {
      if (detailAbort === controller) detailAbort = null;
    }
  }

  async function selectHotspot(id) {
    if (destroyed) return { ok: false, error: 'destroyed' };
    const next = typeof id === 'string' && id.trim() !== '' ? id : null;
    if (next === null) {
      pendingDetailFocus = false;
      clearSelectionState();
      updateSelectionStyles();
      renderDetailPanel();
      return { ok: true, detail: null };
    }
    if (next === state.selectedId && state.detailStatus === 'ready') {
      return { ok: true, detail: state.detail };
    }
    const focusWasInDetail = els.detail !== null && els.detail.contains(doc.activeElement);
    state.selectedId = next;
    state.detail = null;
    state.detailStatus = 'loading';
    state.detailError = null;
    updateSelectionStyles();
    pendingDetailFocus = focusWasInDetail;
    renderDetailPanel();
    return loadDetail(next, { silent: false });
  }

  /* ------------------------------ 对外操作 ------------------------------ */

  async function refresh() {
    if (destroyed) return { ok: false, error: 'destroyed' };
    return reload({ withScopes: true, clearScene: false });
  }

  async function setScope(scopeKey) {
    if (destroyed) return { ok: false, error: 'destroyed' };
    const next = normalizeScopeKey(scopeKey) ?? null;
    if (next === state.scopeKey) {
      return reload({ withScopes: false, clearScene: true, resetView: true });
    }
    state.scopeKey = next;
    setNotice(null);
    syncUrlScope();
    return reload({ withScopes: false, clearScene: true, resetView: true });
  }

  async function rescan() {
    if (destroyed) return { ok: false, status: 0, code: 'DESTROYED', error: 'destroyed' };
    const scopeKey = normalizeScopeKey(state.scopeKey);
    if (scopeKey === undefined) {
      setNotice({ kind: 'warn', text: '请先选择作用域，再请求服务端重扫。' });
      renderStatusUi();
      return { ok: false, status: 0, code: 'NO_SCOPE', error: '缺少作用域' };
    }
    const request = { scopeKey };
    const enabled = MAP_LAYER_BUCKETS.filter((bucket) => !state.disabledLayers.has(bucket));
    if (state.disabledLayers.size > 0 && enabled.length > 0) request.layers = enabled;
    try {
      const result = await api.requestRefresh(request);
      if (destroyed) return { ok: false, status: 0, code: 'DESTROYED', error: 'destroyed' };
      const accepted = result.accepted === true;
      const extra = textOf(result.message).trim() !== ''
        ? result.message.trim()
        : textOf(result.reason).trim();
      if (accepted) {
        setNotice({
          kind: 'info',
          text: `已提交重扫请求${extra !== '' ? `：${extra}` : ''}。稍后点击「刷新」查看更新。`,
        });
      } else {
        setNotice({
          kind: 'warn',
          text: `服务端未接受重扫请求${extra !== '' ? `：${extra}` : ''}。`,
        });
      }
      renderStatusUi();
      return { ok: true, accepted, status: accepted ? 202 : 200, body: result };
    } catch (error) {
      if (destroyed) return { ok: false, status: 0, code: 'DESTROYED', error: 'destroyed' };
      const status = error instanceof MapApiError ? error.status : 0;
      const code = error instanceof MapApiError ? error.code : 'NETWORK_ERROR';
      const message = status === 501
        ? '当前服务端未提供重扫接口（501），地图仍会随被动感知更新；可稍后点击「刷新」。'
        : `重扫请求失败：${describeError(error)}`;
      setNotice({ kind: status === 501 ? 'warn' : 'error', text: message });
      renderStatusUi();
      return {
        ok: false,
        status,
        code,
        error: describeError(error),
        body: error instanceof MapApiError ? error.body : undefined,
      };
    }
  }

  /* ------------------------------ 总渲染 ------------------------------ */

  function renderAll() {
    if (destroyed) return;
    renderScopeSelect();
    renderStatusUi();
    renderSummary();
    renderLayerToggles();
    renderLegend();
    renderMarkers();
    renderDetailPanel();
    renderMapState();
    updateZoomControls();
    updateFallbackChip();
    drawCanvas();
  }

  /* ------------------------------ 事件绑定 ------------------------------ */

  listen(els.scopeSelect, 'change', () => {
    const next = normalizeScopeKey(els.scopeSelect?.value);
    if (next !== undefined && next !== state.scopeKey) void setScope(next);
  });
  listen(els.refreshButton, 'click', () => { void refresh(); });
  listen(els.rescanButton, 'click', () => { void rescan(); });
  if (els.themeToggle !== null) listen(els.themeToggle, 'click', () => { cycleTheme(); });
  listen(els.zoomIn, 'click', () => { zoomBy(ZOOM_STEP); });
  listen(els.zoomOut, 'click', () => { zoomBy(1 / ZOOM_STEP); });
  listen(els.zoomReset, 'click', () => { resetView(); });

  listen(els.layerToggles, 'change', (event) => {
    const target = event.target;
    if (target === null || target === undefined || typeof target.getAttribute !== 'function') return;
    const layer = target.getAttribute('data-layer');
    if (layer === null || !MAP_LAYER_BUCKETS.includes(layer)) return;
    if (target.checked === true) state.disabledLayers.delete(layer);
    else state.disabledLayers.add(layer);
    setNotice(null);
    void reload({ withScopes: false, clearScene: true });
  });

  listen(els.markers, 'click', (event) => {
    const target = event.target;
    if (target === null || target === undefined || typeof target.closest !== 'function') return;
    const button = target.closest('[data-hotspot-id]');
    if (button === null || !els.markers.contains(button)) return;
    const id = button.getAttribute('data-hotspot-id');
    if (id !== null) void selectHotspot(id);
  });

  listen(els.detail, 'click', (event) => {
    const target = event.target;
    if (target === null || target === undefined || typeof target.closest !== 'function') return;
    const actionNode = target.closest('[data-hotspot-action]');
    if (actionNode === null || !els.detail.contains(actionNode)) return;
    const action = actionNode.getAttribute('data-hotspot-action');
    if (action === 'select') {
      const id = actionNode.getAttribute('data-hotspot-id');
      if (id !== null) void selectHotspot(id);
    } else if (action === 'clear') {
      void selectHotspot(null);
    } else if (action === 'retry-detail') {
      if (state.selectedId !== null) {
        void loadDetail(state.selectedId, { silent: state.detail !== null });
      }
    }
  });

  listen(els.mapState, 'click', (event) => {
    const target = event.target;
    if (target === null || target === undefined || typeof target.closest !== 'function') return;
    if (target.closest('[data-map-action="retry"]') !== null) void refresh();
  });

  listen(els.viewport, 'wheel', onWheel, { passive: false });
  listen(els.viewport, 'pointerdown', onPointerDown);
  listen(els.viewport, 'pointermove', onPointerMove);
  listen(els.viewport, 'pointerup', onPointerUp);
  listen(els.viewport, 'pointercancel', onPointerUp);
  listen(els.viewport, 'pointerleave', onPointerLeave);
  listen(els.viewport, 'click', onViewportClick);
  listen(els.viewport, 'dblclick', onViewportDoubleClick);
  listen(els.viewport, 'keydown', onViewportKeyDown);

  /* ------------------------------ 初始化 ------------------------------ */

  if (resolveStandaloneTheme()) {
    let storedTheme = 'system';
    try {
      storedTheme = win.localStorage?.getItem(THEME_STORAGE_KEY) ?? 'system';
    } catch {
      storedTheme = 'system';
    }
    applyTheme(storedTheme);
  } else if (els.themeToggle !== null) {
    els.themeToggle.hidden = true;
  }

  handleViewportResize();
  if (typeof win.ResizeObserver === 'function') {
    try {
      resizeObserver = new win.ResizeObserver(() => { handleViewportResize(); });
      resizeObserver.observe(els.viewport);
    } catch {
      resizeObserver = null;
    }
  }
  if (resizeObserver === null) listen(win, 'resize', handleViewportResize);

  renderAll();
  void reload({ withScopes: true, clearScene: true, resetView: true });

  const autoRefreshMs = (() => {
    const raw = Number(options?.autoRefreshMs);
    if (Number.isFinite(raw) && raw >= 0) return raw;
    return 5000;
  })();
  let autoRefreshTimer = null;
  if (autoRefreshMs > 0) {
    autoRefreshTimer = setInterval(() => {
      if (destroyed) return;
      if (doc.hidden) return;
      if (els.viewport?.classList?.contains('is-dragging')) return;
      void reload({ withScopes: true, clearScene: false, keepNotice: true, silent: true });
    }, autoRefreshMs);
  }

  /* ------------------------------ 句柄与销毁 ------------------------------ */

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (autoRefreshTimer !== null) {
      clearInterval(autoRefreshTimer);
      autoRefreshTimer = null;
    }
    sceneSeq += 1;
    detailSeq += 1;
    imageToken += 1;
    abortSceneRequest();
    abortDetailRequest();
    for (const [target, type, handler, listenerOptions] of listeners) {
      try { target.removeEventListener(type, handler, listenerOptions); } catch { /* ignore */ }
    }
    listeners.length = 0;
    if (resizeObserver !== null) {
      try { resizeObserver.disconnect(); } catch { /* ignore */ }
      resizeObserver = null;
    }
    if (drawFrame !== 0 && drawCancel !== null) {
      try { drawCancel(drawFrame); } catch { /* ignore */ }
    }
    drawFrame = 0;
    drawCancel = null;
    state.pngImage = null;
    state.markerButtons.clear();
    if (rootEl.__mamMapViewer === viewerHandle) {
      try { delete rootEl.__mamMapViewer; } catch { rootEl.__mamMapViewer = null; }
    }
  }

  const viewerHandle = {
    root: rootEl,
    apiBase,
    api,
    refresh,
    rescan,
    selectHotspot,
    setScope,
    getState() {
      return {
        scopeKey: state.scopeKey,
        status: state.status,
        loading: state.loading,
        error: state.error,
        loadedOnce: state.loadedOnce,
        selectedId: state.selectedId,
        detail: state.detail,
        detailStatus: state.detailStatus,
        detailError: state.detailError,
        scene: state.scene,
        scopes: state.scopes.slice(),
        view: { zoom: state.view.zoom, panX: state.view.panX, panY: state.view.panY },
        disabledLayers: [...state.disabledLayers],
        allLayersHidden: state.allLayersHidden,
        pngStatus: state.pngStatus,
        lastUpdated: state.lastUpdated,
        viewportSize: { ...state.viewportSize },
        theme: state.themeMode,
        destroyed,
      };
    },
    isDestroyed() {
      return destroyed;
    },
    destroy,
  };
  rootEl.__mamMapViewer = viewerHandle;
  return viewerHandle;
}

/* -------------------------------------------------------------------------- */
/* 自动初始化（仅浏览器）                                                     */
/* -------------------------------------------------------------------------- */

/**
 * 初始化页面中第一个地图容器：优先 `options.root`，否则查找 `[data-map-viewer]` / `#map-root`。
 * 无 DOM 环境（Node 单测）返回 `null`，不会抛错。
 */
export function initMapPage(options = {}) {
  if (typeof document === 'undefined') return null;
  const opts = isRecord(options) ? options : {};
  const root = opts.root ?? document.querySelector('[data-map-viewer], #map-root');
  if (root === null || root === undefined) return null;
  if (root.__mamMapViewer) return root.__mamMapViewer;
  return createMapViewer(root, opts);
}

function autoInit() {
  if (typeof document === 'undefined') return;
  const root = document.querySelector('[data-map-viewer], #map-root');
  if (root !== null && root !== undefined) initMapPage({ root });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoInit, { once: true });
  } else {
    autoInit();
  }
}
