/**
 * `/api/map/*` 的前端客户端（纯逻辑，不依赖 DOM，可在 Node 中直接单测）。
 *
 * 后端契约（src/interfaces/http/map-api.ts）：
 * - 成功：`{ ok: true, ... }`；
 * - 失败：`{ ok: false, error: { code, message } }`（400/404/405/500/501/503）。
 *
 * 所有 URL 都由 `normalizeApiBase` 清洗后的基础地址 + 代码内的固定路径组成，
 * 用户可配置的 `apiBase` 只允许同源相对路径（以 `/` 开头）或 http(s) 绝对地址。
 */

/** 地图 API 错误：带 HTTP 状态码与后端错误码，便于 UI 区分 404/501 等情形。 */
export class MapApiError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, body?: unknown, cause?: unknown }} [details]
   */
  constructor(message, details = {}) {
    super(
      message,
      details !== null && typeof details === 'object' && details.cause !== undefined
        ? { cause: details.cause }
        : undefined,
    );
    this.name = 'MapApiError';
    this.status = details !== null && typeof details === 'object' && typeof details.status === 'number'
      ? details.status
      : 0;
    this.code = details !== null && typeof details === 'object'
      && typeof details.code === 'string' && details.code !== ''
      ? details.code
      : 'MAP_API_ERROR';
    this.body = details !== null && typeof details === 'object' ? details.body : undefined;
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function hasControlCharacter(value) {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 0x20 || code === 0x7f)) return true;
  }
  return false;
}

/**
 * 规范化作用域 key（与后端 `normalizeScopeKey` 对齐：去首尾空白、拒绝空串与控制字符）。
 * 返回 `undefined` 表示“未指定/无效”，调用方应省略该参数。
 */
export function normalizeScopeKey(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || hasControlCharacter(trimmed)) return undefined;
  return trimmed;
}

/**
 * 清洗 API 基础地址：
 * - 空串 / `/` → 同源（返回 `''`）；
 * - 以 `/` 开头的同源路径前缀 → 去尾部斜杠（拒绝 `//host` 协议相对地址）；
 * - `http(s)://host[:port][/prefix]` → `origin + pathname`（去尾部斜杠、丢弃 query/hash）；
 * - 其它（脚本伪协议、data 协议、非法 URL 等）→ 返回 `''`（回退同源）。
 */
export function normalizeApiBase(apiBase) {
  if (typeof apiBase !== 'string') return '';
  const trimmed = apiBase.trim();
  if (trimmed === '' || trimmed === '/') return '';
  if (trimmed.startsWith('//')) return '';
  if (trimmed.startsWith('/')) {
    const stripped = trimmed.replace(/\/+$/, '');
    return stripped === '' ? '' : stripped;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.origin}${pathname}`;
  } catch {
    return '';
  }
}

/**
 * 序列化查询参数：跳过 undefined/null/空串/非有限数字；数组（或逗号字符串拆出的列表）
 * 去空去重后以逗号连接；布尔值输出 `true`/`false`。空数组视为未指定（省略该参数）。
 */
export function buildQueryString(params = {}) {
  if (!isRecord(params)) return '';
  const search = new URLSearchParams();
  for (const [key, rawValue] of Object.entries(params)) {
    if (rawValue === undefined || rawValue === null) continue;
    if (Array.isArray(rawValue)) {
      const tokens = rawValue
        .map((item) => (typeof item === 'string' ? item.trim() : isFiniteNumber(item) ? String(item) : ''))
        .filter((item) => item !== '');
      if (tokens.length === 0) continue;
      search.append(key, [...new Set(tokens)].join(','));
      continue;
    }
    if (typeof rawValue === 'boolean') {
      search.append(key, rawValue ? 'true' : 'false');
      continue;
    }
    if (typeof rawValue === 'number') {
      if (Number.isFinite(rawValue)) search.append(key, String(rawValue));
      continue;
    }
    if (typeof rawValue === 'string') {
      if (rawValue.trim() !== '') search.append(key, rawValue);
    }
  }
  return search.toString();
}

/** 拼接 `apiBase + path + ?query`（path 为代码内固定常量，不接受外部原始输入）。 */
export function buildMapApiUrl(apiBase, path, params = {}) {
  const base = normalizeApiBase(apiBase ?? '');
  const normalizedPath = typeof path === 'string' && path.startsWith('/')
    ? path
    : `/${typeof path === 'string' ? path : ''}`;
  const query = buildQueryString(params);
  return `${base}${normalizedPath}${query === '' ? '' : `?${query}`}`;
}

function normalizeTokenList(value) {
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item !== '');
  }
  if (typeof value === 'string') {
    return value.split(',').map((item) => item.trim()).filter((item) => item !== '');
  }
  return [];
}

function uniqueTokens(value) {
  return [...new Set(normalizeTokenList(value))];
}

function boundsToParam(bounds) {
  if (!isRecord(bounds) || !isRecord(bounds.min) || !isRecord(bounds.max)) return undefined;
  const { min, max } = bounds;
  if (![min.x, min.z, max.x, max.z].every(isFiniteNumber)) return undefined;
  return `${min.x},${min.z},${max.x},${max.z}`;
}

/**
 * 构造 `/api/map/scene`、`/api/map/legend`、`/api/map/image` 共用的场景查询。
 * 字段名与后端 `parseSceneRequest` 对齐。
 */
function sceneQuery(request, fallbackScopeKey) {
  const input = isRecord(request) ? request : {};
  const query = {};
  const scopeKey = normalizeScopeKey(input.scopeKey ?? fallbackScopeKey);
  if (scopeKey !== undefined) query.scopeKey = scopeKey;
  const layers = uniqueTokens(input.layers);
  if (layers.length > 0) query.layers = layers;
  if (isFiniteNumber(input.width)) query.width = Math.round(input.width);
  if (isFiniteNumber(input.height)) query.height = Math.round(input.height);
  if (isFiniteNumber(input.zoom)) query.zoom = input.zoom;
  if (isFiniteNumber(input.radius)) query.radius = input.radius;
  if (isFiniteNumber(input.padding)) query.padding = input.padding;
  if (isFiniteNumber(input.maxHotspots)) query.maxHotspots = Math.round(input.maxHotspots);
  if (typeof input.includeOutsideBounds === 'boolean') {
    query.includeOutsideBounds = input.includeOutsideBounds;
  }
  const center = input.center;
  if (isRecord(center) && isFiniteNumber(center.x) && isFiniteNumber(center.z)) {
    query.center = `${center.x},${center.z}`;
  }
  const bounds = boundsToParam(input.bounds);
  if (bounds !== undefined) query.bounds = bounds;
  return query;
}

function imageQuery(request, fallbackScopeKey) {
  const input = isRecord(request) ? request : {};
  const params = sceneQuery(input, fallbackScopeKey);
  const format = typeof input.format === 'string' ? input.format.trim().toLowerCase() : '';
  if (format === 'json' || input.meta === true) params.format = 'json';
  return params;
}

/* -------------------------------------------------------------------------- */
/* 请求与响应解析                                                             */
/* -------------------------------------------------------------------------- */

/**
 * 发起 JSON 请求并解析统一响应信封：
 * - HTTP 非 2xx：优先使用 `{ok:false,error:{code,message}}` 的错误信息；
 * - HTTP 2xx 但 `ok:false` / 非 JSON / 缺 `ok:true`：抛出可读的 `MapApiError`；
 * - 网络层失败（fetch 抛错）包装为 `NETWORK_ERROR`；`AbortError` 原样抛出。
 */
async function requestJson(url, options = {}) {
  const globalFetch = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined;
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalFetch;
  if (typeof fetchImpl !== 'function') {
    throw new MapApiError('当前环境不支持 fetch，无法访问地图 API', { code: 'FETCH_UNAVAILABLE' });
  }
  const init = { method: options.method ?? 'GET', headers: { accept: 'application/json' } };
  if (options.signal !== undefined) init.signal = options.signal;
  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    const detail = error instanceof Error && error.message !== '' ? `：${error.message}` : '';
    throw new MapApiError(`无法连接地图 API${detail}`, { code: 'NETWORK_ERROR', cause: error });
  }
  if (response === null || typeof response !== 'object') {
    throw new MapApiError('地图 API 返回了无效响应', { code: 'INVALID_RESPONSE' });
  }
  const status = isFiniteNumber(response.status) ? response.status : 0;
  const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
  let body = null;
  let parsed = false;
  try {
    if (typeof response.json === 'function') {
      body = await response.json();
      parsed = true;
    } else if (typeof response.text === 'function') {
      const text = await response.text();
      if (text !== '') {
        body = JSON.parse(text);
        parsed = true;
      }
    }
  } catch {
    parsed = false;
  }
  const errorEnvelope = isRecord(body) && body.ok === false && isRecord(body.error)
    ? body.error
    : null;
  const envelopeMessage = errorEnvelope !== null && typeof errorEnvelope.message === 'string'
    && errorEnvelope.message.trim() !== ''
    ? errorEnvelope.message.trim()
    : undefined;
  const envelopeCode = errorEnvelope !== null && typeof errorEnvelope.code === 'string'
    && errorEnvelope.code.trim() !== ''
    ? errorEnvelope.code.trim()
    : undefined;
  if (!ok) {
    throw new MapApiError(
      envelopeMessage ?? `地图 API 请求失败（HTTP ${status !== 0 ? status : '未知'}）`,
      { status, code: envelopeCode ?? `HTTP_${status !== 0 ? status : 'ERROR'}`, body },
    );
  }
  if (errorEnvelope !== null || (isRecord(body) && body.ok === false)) {
    throw new MapApiError(envelopeMessage ?? '地图 API 返回了错误', {
      status,
      code: envelopeCode ?? 'MAP_API_ERROR',
      body,
    });
  }
  if (!parsed || !isRecord(body) || body.ok !== true) {
    throw new MapApiError('地图 API 返回了无法解析的响应', {
      status,
      code: 'INVALID_RESPONSE',
      body,
    });
  }
  return body;
}

/* -------------------------------------------------------------------------- */
/* 客户端工厂                                                                 */
/* -------------------------------------------------------------------------- */

const HOTSPOT_LIST_KEYS = Object.freeze([
  'type',
  'subtype',
  'affiliation',
  'status',
  'lifecycleStatus',
  'atlasStatus',
  'layers',
]);
const HOTSPOT_TEXT_KEYS = Object.freeze(['placeId', 'memoryRef', 'text']);
const HOTSPOT_NUMBER_KEYS = Object.freeze(['minConfidence', 'since', 'limit', 'offset']);

function hotspotQuery(input, fallbackScopeKey) {
  const query = isRecord(input) ? input : {};
  const params = {};
  const scopeKey = normalizeScopeKey(query.scopeKey ?? fallbackScopeKey);
  if (scopeKey !== undefined) params.scopeKey = scopeKey;
  for (const key of HOTSPOT_LIST_KEYS) {
    const tokens = uniqueTokens(query[key]);
    if (tokens.length > 0) params[key] = tokens;
  }
  for (const key of HOTSPOT_TEXT_KEYS) {
    const raw = query[key];
    if (typeof raw === 'string' && raw.trim() !== '') params[key] = raw.trim();
  }
  for (const key of HOTSPOT_NUMBER_KEYS) {
    const raw = query[key];
    if (isFiniteNumber(raw)) params[key] = raw;
    else if (key === 'since' && typeof raw === 'string' && raw.trim() !== '') params[key] = raw.trim();
  }
  const bounds = boundsToParam(query.bounds);
  if (bounds !== undefined) params.bounds = bounds;
  return params;
}

function inspectQuery(input) {
  const query = isRecord(input) ? input : {};
  const params = {};
  if (isFiniteNumber(query.nearbyRadius)) params.nearbyRadius = query.nearbyRadius;
  if (isFiniteNumber(query.maxNearby)) params.maxNearby = Math.round(query.maxNearby);
  return params;
}

/**
 * 创建绑定 `apiBase` / `scopeKey` / `fetchImpl` 的地图 API 客户端。
 * 各方法返回后端完整响应体（如 `{ ok, scopeKey, scene }`），失败抛 `MapApiError`。
 */
export function createMapApiClient(options = {}) {
  const config = isRecord(options) ? options : {};
  const apiBase = normalizeApiBase(config.apiBase ?? '');
  const defaultScopeKey = normalizeScopeKey(config.scopeKey);
  const fetchImpl = config.fetchImpl;
  const defaultSignal = config.signal;

  const call = (path, params, callOptions = {}) => requestJson(
    buildMapApiUrl(apiBase, path, params),
    {
      fetchImpl,
      method: callOptions.method ?? 'GET',
      signal: callOptions.signal ?? defaultSignal,
    },
  );

  return {
    apiBase,

    /** `GET /api/map/scopes` → `{ ok, scopes }`。 */
    fetchScopes(callOptions = {}) {
      return call('/api/map/scopes', {}, callOptions);
    },

    /** `GET /api/map/scene`；`request.scopeKey` 优先于客户端默认作用域。 */
    fetchScene(request = {}, callOptions = {}) {
      return call('/api/map/scene', sceneQuery(request, defaultScopeKey), callOptions);
    },

    /** `GET /api/map/image?format=json` → `{ ok, scopeKey, image }`（base64 PNG + 元数据）。 */
    fetchImageMeta(request = {}, callOptions = {}) {
      return call('/api/map/image', imageQuery({ ...(isRecord(request) ? request : {}), format: 'json' }, defaultScopeKey), callOptions);
    },

    /** `GET /api/map/hotspots`（筛选 + 分页 + 生命周期过滤）。 */
    fetchHotspots(query = {}, callOptions = {}) {
      return call('/api/map/hotspots', hotspotQuery(query, defaultScopeKey), callOptions);
    },

    /** `GET /api/map/hotspots/:id`；id 作为单个路径段编码（冒号、斜杠、空格均安全）。 */
    async fetchHotspotDetail(scopeKey, id, query = {}, callOptions = {}) {
      if (typeof id !== 'string' || id.trim() === '') {
        throw new MapApiError('热点 ID 不能为空', { code: 'INVALID_ARGS' });
      }
      // 空白/未指定作用域时回退到客户端默认作用域；显式非空值优先。
      const resolvedScope = normalizeScopeKey(scopeKey) ?? defaultScopeKey;
      const params = {};
      if (resolvedScope !== undefined) params.scopeKey = resolvedScope;
      Object.assign(params, inspectQuery(query));
      return call(
        `/api/map/hotspots/${encodeURIComponent(id)}`,
        params,
        callOptions,
      );
    },

    /** `GET /api/map/legend`（与 scene 相同的场景参数）。 */
    fetchLegend(request = {}, callOptions = {}) {
      return call('/api/map/legend', sceneQuery(request, defaultScopeKey), callOptions);
    },

    /** 同步构造 PNG 底图 URL（`GET /api/map/image`，与 scene 使用同一组参数）。 */
    imageUrl(request = {}) {
      const input = isRecord(request) ? request : {};
      return buildMapApiUrl(apiBase, '/api/map/image', imageQuery(input, defaultScopeKey));
    },

    /** `POST /api/map/refresh`（可选能力：未实现时后端返回 501）。 */
    async requestRefresh(request = {}, callOptions = {}) {
      const input = isRecord(request) ? request : {};
      const params = {};
      const scopeKey = normalizeScopeKey(input.scopeKey ?? defaultScopeKey);
      if (scopeKey !== undefined) params.scopeKey = scopeKey;
      const layers = uniqueTokens(input.layers);
      if (layers.length > 0) params.layers = layers;
      const bounds = boundsToParam(input.bounds);
      if (bounds !== undefined) params.bounds = bounds;
      return call('/api/map/refresh', params, { ...callOptions, method: 'POST' });
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 独立函数封装（便于按函数导入）                                             */
/* -------------------------------------------------------------------------- */

/** `GET /api/map/scopes`。`options`: `{ apiBase?, fetchImpl?, signal? }`。 */
export async function fetchScopes(options = {}) {
  return createMapApiClient(options).fetchScopes();
}

/**
 * `GET /api/map/scene`。`request` 可含 `scopeKey/width/height/layers/bounds/center/zoom/...`；
 * `options` 可注入 `{ apiBase, fetchImpl, signal, scopeKey }`。
 */
export async function fetchScene(request = {}, options = {}) {
  return createMapApiClient(options).fetchScene(request);
}

/** `GET /api/map/image?format=json`（base64 图像 + 图例/索引/变换）。 */
export async function fetchImageMeta(request = {}, options = {}) {
  return createMapApiClient(options).fetchImageMeta(request);
}

/** `GET /api/map/hotspots`。`query` 可含 `scopeKey/type/subtype/affiliation/status/lifecycleStatus/layers/bounds/text/limit/offset/...`。 */
export async function fetchHotspots(query = {}, options = {}) {
  return createMapApiClient(options).fetchHotspots(query);
}

/**
 * `GET /api/map/hotspots/:id`。
 * `options` 可注入 `{ apiBase, fetchImpl, signal, scopeKey, nearbyRadius, maxNearby }`；
 * `scopeKey` 为空时回退到 `options.scopeKey`（再为空则由服务端会话解析）。
 */
export async function fetchHotspotDetail(scopeKey, id, options = {}) {
  const opts = isRecord(options) ? options : {};
  return createMapApiClient({
    apiBase: opts.apiBase,
    fetchImpl: opts.fetchImpl,
    signal: opts.signal,
    scopeKey: opts.scopeKey,
  }).fetchHotspotDetail(scopeKey, id, {
    nearbyRadius: opts.nearbyRadius,
    maxNearby: opts.maxNearby,
  });
}

/** `GET /api/map/legend`。 */
export async function fetchLegend(request = {}, options = {}) {
  return createMapApiClient(options).fetchLegend(request);
}

/** 同步构造 PNG 底图 URL（`/api/map/image`）。 */
export function imageUrl(request = {}, options = {}) {
  return createMapApiClient(options).imageUrl(request);
}

/** `POST /api/map/refresh`；后端未实现时返回 501，由调用方决定提示方式。 */
export async function requestMapRefresh(request = {}, options = {}) {
  return createMapApiClient(options).requestRefresh(request);
}
