/**
 * 新版 WebUI 2D 持久地图（src/web/*）的静态检查、API 客户端与纯几何单测。
 * 不依赖浏览器/网络：DOM 渲染部分只在浏览器中运行，本测试验证 Node 导入安全。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MapApiError,
  normalizeApiBase,
  normalizeScopeKey,
  buildQueryString,
  buildMapApiUrl,
  createMapApiClient,
  fetchScopes,
  fetchScene,
  fetchHotspots,
  fetchHotspotDetail,
  fetchLegend,
  fetchImageMeta,
  imageUrl,
  requestMapRefresh,
  createMapViewer,
  initMapPage,
  MIN_VIEW_ZOOM,
  MAX_VIEW_ZOOM,
  normalizeViewState,
  scenePixelRequest,
  mapScenePointToViewport,
  viewportPointToScenePoint,
  mapWorldToScenePixel,
  mapScenePixelToWorld,
  mapWorldPointToViewport,
  mapViewportPointToWorld,
  getViewPanLimits,
  clampViewPan,
  panViewStateBy,
  zoomViewStateAt,
  hitTestHotspots,
  niceGridStep,
} from '../../src/web/map-viewer.js';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/web');
const HTML_ROLES = [
  'scope-select', 'refresh-button', 'rescan-button', 'theme-toggle',
  'conn-state', 'conn-text', 'last-updated', 'error-banner', 'action-notice',
  'zoom-in', 'zoom-out', 'zoom-reset', 'zoom-level', 'scene-summary',
  'viewport', 'canvas', 'markers', 'fallback-notice', 'map-state',
  'cursor-coords', 'layer-toggles', 'legend', 'detail', 'detail-hint',
];

function readWeb(name) {
  return readFileSync(path.join(WEB_DIR, name), 'utf8');
}

function rawResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function failingJsonResponse(status) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON');
    },
  };
}

function createFetch(responseOrFunction) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return typeof responseOrFunction === 'function'
      ? responseOrFunction(String(url), init)
      : responseOrFunction;
  };
  return { calls, fetchImpl };
}

function parseUrl(url) {
  return new URL(url, 'http://local.test');
}

function queryOf(url) {
  return parseUrl(url).searchParams;
}

function pathOf(url) {
  return parseUrl(url).pathname;
}

function approx(actual, expected, epsilon = 1e-6) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= epsilon,
    `expected ${String(actual)} ≈ ${String(expected)}`,
  );
}

const SCENE = Object.freeze({
  pixelWidth: 100,
  pixelHeight: 50,
  transform: {
    worldOrigin: { x: 0, z: 0 },
    pixelOrigin: { x: 50, y: 25, z: 0 },
    pixelsPerBlock: 2,
  },
});

const SQUARE_SCENE = Object.freeze({
  pixelWidth: 100,
  pixelHeight: 100,
  transform: {
    worldOrigin: { x: 0, z: 0 },
    pixelOrigin: { x: 50, y: 50, z: 0 },
    pixelsPerBlock: 2,
  },
});

function makeSceneWithHotspot() {
  return {
    pixelWidth: 200,
    pixelHeight: 100,
    bounds: { min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 70, z: 10 } },
    transform: {
      worldOrigin: { x: 0, z: 0 },
      pixelOrigin: { x: 100, y: 50, z: 0 },
      pixelsPerBlock: 4,
    },
    hotspots: [{
      id: 'home',
      marker: 1,
      type: 'place',
      label: 'Home Base',
      center: { x: 2, z: -1 },
      pixel: { x: 108, y: 46 },
    }],
    hotspotIndex: [{
      id: 'home',
      marker: 1,
      type: 'place',
      label: 'Home Base',
      layerId: 'places',
      color: '#f59e0b',
      center: { x: 2, z: -1 },
      pixel: { x: 108, y: 46 },
      inCanvas: true,
      confidence: 0.9,
      status: 'active',
    }],
  };
}

/* -------------------------------------------------------------------------- */
/* 静态资源与安全约束                                                         */
/* -------------------------------------------------------------------------- */

void test('web 静态资源：本地引用存在、控件角色齐全、无外链与危险 HTML 注入', () => {
  const files = [
    'index.html', 'styles.css', 'map-viewer.js', 'map-api-client.js', 'map-geometry.js', 'README.md',
  ];
  for (const file of files) {
    assert.ok(existsSync(path.join(WEB_DIR, file)), `src/web/${file} should exist`);
  }
  const html = readWeb('index.html');
  const css = readWeb('styles.css');

  assert.match(html, /<html[^>]+lang="zh-CN"[^>]+data-map-page="true"/);
  assert.match(html, /<title>MinecraftAgentMux · 世界地图<\/title>/);
  assert.match(html, /<link[^>]+rel="stylesheet"[^>]+href="\.\/styles\.css"/);
  assert.match(html, /<script[^>]+type="module"[^>]+src="\.\/map-viewer\.js"><\/script>/);

  // 所有相对 href/src 引用的资源都存在于 src/web 下
  const references = [...html.matchAll(/(?:href|src)="(\.\/[^"]+)"/g)].map((match) => match[1]);
  assert.ok(references.length >= 2);
  for (const reference of references) {
    const relative = reference.replace(/^\.\//, '').split(/[?#]/)[0];
    assert.ok(existsSync(path.join(WEB_DIR, relative)), `referenced asset ${reference} should exist`);
  }

  // CSP 与离线约束
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /script-src 'self'/);
  assert.ok(!/unsafe-eval/i.test(html), 'CSP must not allow unsafe-eval');
  assert.ok(!/https?:\/\//i.test(html), 'index.html must not reference external URLs');
  assert.ok(!/<script[^>]+src=["'](?:https?:)?\/\//i.test(html));
  assert.ok(!/<link[^>]+href=["'](?:https?:)?\/\//i.test(html));
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'no inline script blocks (CSP script-src self)');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline event handler attributes');
  assert.ok(!/url\(\s*["']?(?:https?:)?\/\//i.test(css), 'CSS must not load remote url()');
  assert.ok(!/@import/i.test(css), 'CSS must not use @import');
  assert.ok(!/https?:\/\//i.test(css), 'CSS must not reference external URLs');
  assert.match(css, /prefers-color-scheme: light/);
  assert.match(css, /@media \(max-width: 1080px\)/);
  assert.match(css, /@media \(max-width: 680px\)/);
  assert.match(css, /prefers-reduced-motion: reduce/);

  for (const role of HTML_ROLES) {
    assert.ok(html.includes(`data-map-role="${role}"`), `index.html missing data-map-role="${role}"`);
  }
  assert.match(html, /<noscript>/);

  // JS 中不允许字符串形式的 HTML 注入接口、eval 或 javascript: URL
  const sinkPattern = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\s*\.\s*write|eval\s*\(|new\s+Function)\b/;
  for (const file of ['map-viewer.js', 'map-api-client.js', 'map-geometry.js']) {
    const source = readWeb(file);
    assert.ok(!sinkPattern.test(source), `${file} must not use unsafe HTML sinks or eval`);
    assert.ok(!/javascript:/i.test(source), `${file} must not contain javascript: URLs`);
  }
  const viewerSource = readWeb('map-viewer.js');
  assert.match(viewerSource, /textContent/);
  assert.match(viewerSource, /createTextNode/);
  assert.match(viewerSource, /safeCssColor/);
});

/* -------------------------------------------------------------------------- */
/* API 客户端                                                                 */
/* -------------------------------------------------------------------------- */

void test('规范化：apiBase / scopeKey / 查询串', () => {
  assert.equal(normalizeApiBase(''), '');
  assert.equal(normalizeApiBase('/'), '');
  assert.equal(normalizeApiBase('/proxy/map///'), '/proxy/map');
  assert.equal(normalizeApiBase(' https://example.test:8443/base/// '), 'https://example.test:8443/base');
  assert.equal(normalizeApiBase('http://127.0.0.1:8767/?x=1#y'), 'http://127.0.0.1:8767');
  assert.equal(normalizeApiBase('//evil.example/x'), '');
  assert.equal(normalizeApiBase('javascript:alert(1)'), '');
  assert.equal(normalizeApiBase('data:text/html,<b>x</b>'), '');
  assert.equal(normalizeApiBase('relative/path'), '');
  assert.equal(normalizeApiBase(null), '');
  assert.equal(normalizeApiBase(42), '');

  assert.equal(normalizeScopeKey('  alpha|overworld  '), 'alpha|overworld');
  assert.equal(normalizeScopeKey(''), undefined);
  assert.equal(normalizeScopeKey('   '), undefined);
  assert.equal(normalizeScopeKey('bad\nkey'), undefined);
  assert.equal(normalizeScopeKey('bad\u0000key'), undefined);
  assert.equal(normalizeScopeKey(null), undefined);
  assert.equal(normalizeScopeKey(123), undefined);

  const params = new URLSearchParams(buildQueryString({
    a: 'x y',
    b: ['p', 'q', 'p', ' '],
    c: 0,
    d: false,
    e: undefined,
    f: null,
    g: '',
    h: Number.NaN,
    i: [],
  }));
  assert.equal(params.get('a'), 'x y');
  assert.equal(params.get('b'), 'p,q');
  assert.equal(params.get('c'), '0');
  assert.equal(params.get('d'), 'false');
  for (const missing of ['e', 'f', 'g', 'h', 'i']) {
    assert.equal(params.has(missing), false, `empty/invalid param ${missing} should be omitted`);
  }

  const url = buildMapApiUrl('/base/', '/api/map/scene', { scopeKey: 'a|b c', layers: ['places', 'threats'] });
  assert.ok(url.startsWith('/base/api/map/scene?'));
  const parsed = queryOf(url);
  assert.equal(parsed.get('scopeKey'), 'a|b c');
  assert.equal(parsed.get('layers'), 'places,threats');
});

void test('fetchScopes / fetchScene：URL、scopeKey 编码、尺寸取整、空参数省略与默认作用域', async () => {
  const scopesBody = { ok: true, scopes: [{ scopeKey: 'alpha|overworld', label: 'Alpha', active: true }] };
  const scopesFetch = createFetch(rawResponse(200, scopesBody));
  const scopes = await fetchScopes({ apiBase: 'https://maps.example.test/base/', fetchImpl: scopesFetch.fetchImpl });
  assert.deepEqual(scopes, scopesBody);
  assert.equal(scopesFetch.calls.length, 1);
  assert.equal(scopesFetch.calls[0].url, 'https://maps.example.test/base/api/map/scopes');
  assert.equal(scopesFetch.calls[0].init.method, 'GET');

  const sceneBody = { ok: true, scopeKey: 'alpha|overworld|save 1', scene: { pixelWidth: 800, pixelHeight: 451 } };
  const sceneFetch = createFetch(rawResponse(200, sceneBody));
  const request = {
    scopeKey: 'alpha|overworld|save 1',
    width: 800.4,
    height: 450.6,
    layers: ['places', 'threats'],
    bounds: { min: { x: 0, z: -10 }, max: { x: 10, z: 20 } },
    center: { x: 3, z: 4 },
    zoom: 1.5,
    padding: 2,
    radius: 32,
    maxHotspots: 50.4,
    includeOutsideBounds: true,
  };
  const scenePayload = await fetchScene(request, { apiBase: '/proxy/', fetchImpl: sceneFetch.fetchImpl });
  assert.deepEqual(scenePayload, sceneBody);
  const sceneUrl = sceneFetch.calls[0].url;
  assert.ok(sceneUrl.startsWith('/proxy/api/map/scene?'));
  const p = queryOf(sceneUrl);
  assert.equal(p.get('scopeKey'), 'alpha|overworld|save 1');
  assert.equal(p.get('width'), '800');
  assert.equal(p.get('height'), '451');
  assert.equal(p.get('layers'), 'places,threats');
  assert.equal(p.get('bounds'), '0,-10,10,20');
  assert.equal(p.get('center'), '3,4');
  assert.equal(p.get('zoom'), '1.5');
  assert.equal(p.get('padding'), '2');
  assert.equal(p.get('radius'), '32');
  assert.equal(p.get('maxHotspots'), '50');
  assert.equal(p.get('includeOutsideBounds'), 'true');

  // 客户端默认作用域、request 覆盖、空 layers 省略
  const clientFetch = createFetch(rawResponse(200, { ok: true, scopeKey: 'default|scope', scene: {} }));
  const client = createMapApiClient({ apiBase: '', scopeKey: 'default|scope', fetchImpl: clientFetch.fetchImpl });
  await client.fetchScene({ width: 256, height: 256 });
  await client.fetchScene({ scopeKey: 'override|scope', width: 256, height: 256, layers: [] });
  assert.equal(queryOf(clientFetch.calls[0].url).get('scopeKey'), 'default|scope');
  assert.equal(queryOf(clientFetch.calls[1].url).get('scopeKey'), 'override|scope');
  assert.equal(queryOf(clientFetch.calls[1].url).has('layers'), false);
  assert.equal(pathOf(clientFetch.calls[0].url), '/api/map/scene');

  // 空白 scopeKey 省略，由服务端会话解析
  const noScopeFetch = createFetch(rawResponse(200, { ok: true, scopeKey: 's|d', scene: {} }));
  await fetchScene({ scopeKey: '   ', width: 128, height: 128 }, { fetchImpl: noScopeFetch.fetchImpl });
  assert.equal(queryOf(noScopeFetch.calls[0].url).has('scopeKey'), false);
  assert.equal(pathOf(noScopeFetch.calls[0].url), '/api/map/scene');
});

void test('imageUrl 与 scene 查询保持一致；fetchImageMeta / fetchLegend 走对应端点', async () => {
  const request = { scopeKey: 'alpha|overworld', width: 640, height: 480, layers: ['places', 'live-entities'] };
  const capture = createFetch((url) => {
    const pathname = pathOf(url);
    if (pathname.endsWith('/api/map/scene')) return rawResponse(200, { ok: true, scopeKey: request.scopeKey, scene: {} });
    if (pathname.endsWith('/api/map/image')) return rawResponse(200, { ok: true, scopeKey: request.scopeKey, image: { width: 640, height: 480, mimeType: 'image/png' } });
    if (pathname.endsWith('/api/map/legend')) return rawResponse(200, { ok: true, scopeKey: request.scopeKey, legend: [] });
    throw new Error(`unexpected fetch ${url}`);
  });
  const options = { apiBase: '/p/', fetchImpl: capture.fetchImpl };
  await fetchScene(request, options);
  const image = imageUrl(request, options);
  const meta = await fetchImageMeta(request, options);
  const legend = await fetchLegend({ ...request, layers: ['realtime'] }, options);

  assert.equal(meta.image.mimeType, 'image/png');
  assert.deepEqual(legend.legend, []);

  const sceneSearch = parseUrl(capture.calls[0].url).search;
  const imageObj = parseUrl(image);
  assert.equal(imageObj.pathname, '/p/api/map/image');
  assert.equal(imageObj.search, sceneSearch, 'PNG 底图与 scene 必须使用完全相同的查询参数');
  assert.equal(imageObj.searchParams.has('format'), false);

  const metaUrl = parseUrl(capture.calls[1].url);
  assert.equal(metaUrl.pathname, '/p/api/map/image');
  assert.equal(metaUrl.searchParams.get('format'), 'json');
  assert.equal(metaUrl.searchParams.get('scopeKey'), request.scopeKey);
  assert.equal(metaUrl.searchParams.get('layers'), 'places,live-entities');

  const legendUrl = parseUrl(capture.calls[2].url);
  assert.equal(legendUrl.pathname, '/p/api/map/legend');
  assert.equal(legendUrl.searchParams.get('layers'), 'realtime');
  assert.equal(legendUrl.searchParams.get('scopeKey'), request.scopeKey);

  const sameOrigin = parseUrl(imageUrl({ scopeKey: 's|d', width: 256, height: 128 }));
  assert.equal(sameOrigin.origin, 'http://local.test');
  assert.equal(sameOrigin.pathname, '/api/map/image');
  assert.equal(sameOrigin.searchParams.get('scopeKey'), 's|d');
});

void test('fetchHotspots：筛选/分页参数序列化与默认作用域', async () => {
  const body = { ok: true, scopeKey: 's|d', hotspots: [], total: 0, limit: 20, offset: 5, truncated: false };
  const capture = createFetch(rawResponse(200, body));
  const result = await fetchHotspots({
    scopeKey: 's|d',
    type: ['place', 'threat'],
    subtype: 'home,farm',
    affiliation: 'owner',
    status: ['active', 'live'],
    lifecycleStatus: ['stale', 'archived'],
    layers: ['places', 'threats'],
    bounds: { min: { x: 0, z: 0 }, max: { x: 5, z: 6 } },
    minConfidence: 0.5,
    since: '2025-01-01T00:00:00.000Z',
    text: 'home, base',
    placeId: 'home',
    memoryRef: 'memory:home',
    limit: 20,
    offset: 5,
  }, { apiBase: 'https://example.test', fetchImpl: capture.fetchImpl });
  assert.deepEqual(result, body);
  const url = parseUrl(capture.calls[0].url);
  assert.equal(url.origin, 'https://example.test');
  assert.equal(url.pathname, '/api/map/hotspots');
  const params = url.searchParams;
  assert.equal(params.get('scopeKey'), 's|d');
  assert.equal(params.get('type'), 'place,threat');
  assert.equal(params.get('subtype'), 'home,farm');
  assert.equal(params.get('affiliation'), 'owner');
  assert.equal(params.get('status'), 'active,live');
  assert.equal(params.get('lifecycleStatus'), 'stale,archived');
  assert.equal(params.get('layers'), 'places,threats');
  assert.equal(params.get('bounds'), '0,0,5,6');
  assert.equal(params.get('minConfidence'), '0.5');
  assert.equal(params.get('since'), '2025-01-01T00:00:00.000Z');
  assert.equal(params.get('text'), 'home, base', '文本筛选中的逗号不能被拆成列表');
  assert.equal(params.get('placeId'), 'home');
  assert.equal(params.get('memoryRef'), 'memory:home');
  assert.equal(params.get('limit'), '20');
  assert.equal(params.get('offset'), '5');

  const capture2 = createFetch(rawResponse(200, { ok: true, hotspots: [] }));
  await createMapApiClient({ scopeKey: 'client|scope', fetchImpl: capture2.fetchImpl })
    .fetchHotspots({ text: '   ', limit: 5 });
  assert.equal(queryOf(capture2.calls[0].url).get('scopeKey'), 'client|scope');
  assert.equal(queryOf(capture2.calls[0].url).has('text'), false);
  assert.equal(queryOf(capture2.calls[0].url).get('limit'), '5');
});

void test('fetchHotspotDetail：id 作为单个路径段编码、作用域回退与 inspect 参数', async () => {
  const body = { ok: true, scopeKey: 'alpha|overworld', hotspot: { id: 'well:1' } };
  const capture = createFetch(rawResponse(200, body));
  const detail = await fetchHotspotDetail('alpha|overworld', 'well:1', { apiBase: '/base', fetchImpl: capture.fetchImpl });
  assert.deepEqual(detail, body);
  const url = parseUrl(capture.calls[0].url);
  assert.equal(url.pathname, '/base/api/map/hotspots/well%3A1');
  assert.equal(url.searchParams.get('scopeKey'), 'alpha|overworld');

  const specialFetch = createFetch(rawResponse(200, { ok: true, scopeKey: 's|d', hotspot: { id: 'a/b c#d' } }));
  await fetchHotspotDetail('s|d', 'a/b c#d', {
    apiBase: '',
    fetchImpl: specialFetch.fetchImpl,
    nearbyRadius: 24,
    maxNearby: 3,
  });
  const specialUrl = parseUrl(specialFetch.calls[0].url);
  assert.equal(specialUrl.pathname, '/api/map/hotspots/a%2Fb%20c%23d');
  assert.equal(specialUrl.pathname.slice('/api/map/hotspots/'.length).includes('/'), false);
  assert.equal(specialUrl.searchParams.get('nearbyRadius'), '24');
  assert.equal(specialUrl.searchParams.get('maxNearby'), '3');
  assert.equal(specialUrl.searchParams.get('scopeKey'), 's|d');

  const fallbackFetch = createFetch(rawResponse(200, { ok: true, hotspot: { id: 'home' } }));
  await fetchHotspotDetail('', 'home', { scopeKey: 'fallback|scope', fetchImpl: fallbackFetch.fetchImpl });
  assert.equal(queryOf(fallbackFetch.calls[0].url).get('scopeKey'), 'fallback|scope');

  const clientFetch = createFetch(rawResponse(200, { ok: true, hotspot: { id: 'home' } }));
  const client = createMapApiClient({ scopeKey: 'client|scope', fetchImpl: clientFetch.fetchImpl });
  await client.fetchHotspotDetail(undefined, 'home');
  await client.fetchHotspotDetail('override|scope', 'home');
  assert.equal(queryOf(clientFetch.calls[0].url).get('scopeKey'), 'client|scope');
  assert.equal(queryOf(clientFetch.calls[1].url).get('scopeKey'), 'override|scope');
  assert.equal(pathOf(clientFetch.calls[0].url), '/api/map/hotspots/home');

  const neverFetch = createFetch(rawResponse(500, { ok: false, error: { code: 'X', message: 'should not fetch' } }));
  await assert.rejects(
    fetchHotspotDetail('s|d', '   ', { fetchImpl: neverFetch.fetchImpl }),
    (error) => error instanceof MapApiError && error.code === 'INVALID_ARGS',
  );
  assert.equal(neverFetch.calls.length, 0);
});

void test('错误处理：错误信封、非 JSON、HTTP 失败、网络异常与 AbortError', async () => {
  const unavailable = createFetch(rawResponse(503, {
    ok: false,
    error: { code: 'MAP_UNAVAILABLE', message: 'Map data is temporarily unavailable' },
  }));
  await assert.rejects(
    fetchScene({ scopeKey: 's|d' }, { fetchImpl: unavailable.fetchImpl }),
    (error) => error instanceof MapApiError
      && error.message === 'Map data is temporarily unavailable'
      && error.status === 503
      && error.code === 'MAP_UNAVAILABLE'
      && error.body.ok === false,
  );

  const invalid = createFetch(rawResponse(400, {
    ok: false,
    error: { code: 'INVALID_ARGS', message: 'Invalid value for query parameter "width"' },
  }));
  await assert.rejects(
    fetchScopes({ fetchImpl: invalid.fetchImpl }),
    (error) => error instanceof MapApiError && error.status === 400 && error.code === 'INVALID_ARGS',
  );

  const notFound = createFetch(rawResponse(404, {
    ok: false,
    error: { code: 'NOT_FOUND', message: 'Hotspot not found' },
  }));
  await assert.rejects(
    fetchHotspotDetail('s|d', 'missing', { fetchImpl: notFound.fetchImpl }),
    (error) => error instanceof MapApiError && error.status === 404 && error.code === 'NOT_FOUND',
  );

  const nonJson = createFetch(failingJsonResponse(500));
  await assert.rejects(
    fetchScopes({ fetchImpl: nonJson.fetchImpl }),
    (error) => error instanceof MapApiError
      && error.status === 500
      && error.code === 'HTTP_500'
      && /500/.test(error.message)
      && !/Unexpected token/.test(error.message),
  );

  const badJsonOk = createFetch(failingJsonResponse(200));
  await assert.rejects(
    fetchScopes({ fetchImpl: badJsonOk.fetchImpl }),
    (error) => error instanceof MapApiError && error.status === 200 && error.code === 'INVALID_RESPONSE',
  );

  const errorOnOk = createFetch(rawResponse(200, { ok: false, error: { code: 'WEIRD', message: 'nope' } }));
  await assert.rejects(
    fetchScopes({ fetchImpl: errorOnOk.fetchImpl }),
    (error) => error instanceof MapApiError && error.code === 'WEIRD' && error.message === 'nope',
  );

  const missingEnvelope = createFetch(rawResponse(200, { scopes: [] }));
  await assert.rejects(
    fetchScopes({ fetchImpl: missingEnvelope.fetchImpl }),
    (error) => error instanceof MapApiError && error.code === 'INVALID_RESPONSE',
  );

  const textOnly = createFetch({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: true, scopes: [{ scopeKey: 's|d' }] }),
  });
  const textResult = await fetchScopes({ fetchImpl: textOnly.fetchImpl });
  assert.deepEqual(textResult.scopes, [{ scopeKey: 's|d' }]);

  const network = createFetch(async () => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(
    fetchScopes({ fetchImpl: network.fetchImpl }),
    (error) => error instanceof MapApiError
      && error.status === 0
      && error.code === 'NETWORK_ERROR'
      && /fetch failed/.test(error.message),
  );

  const aborted = new Error('aborted by test');
  aborted.name = 'AbortError';
  const abortFetch = createFetch(async () => {
    throw aborted;
  });
  await assert.rejects(
    fetchScopes({ fetchImpl: abortFetch.fetchImpl }),
    (error) => error === aborted && !(error instanceof MapApiError),
  );
});

void test('requestMapRefresh：仅 POST，并正确处理 202 / accepted:false / 501', async () => {
  const acceptedFetch = createFetch(rawResponse(202, {
    ok: true,
    scopeKey: 's|d',
    accepted: true,
    message: 'queued',
  }));
  const accepted = await requestMapRefresh(
    { scopeKey: 's|d', layers: ['places'] },
    { apiBase: '/base/', fetchImpl: acceptedFetch.fetchImpl },
  );
  assert.deepEqual(accepted, { ok: true, scopeKey: 's|d', accepted: true, message: 'queued' });
  assert.equal(acceptedFetch.calls[0].init.method, 'POST');
  const url = parseUrl(acceptedFetch.calls[0].url);
  assert.equal(url.pathname, '/base/api/map/refresh');
  assert.equal(url.searchParams.get('scopeKey'), 's|d');
  assert.equal(url.searchParams.get('layers'), 'places');

  const rejectedFetch = createFetch(rawResponse(200, { ok: true, scopeKey: 's|d', accepted: false, reason: 'busy' }));
  const rejected = await requestMapRefresh({ scopeKey: 's|d' }, { fetchImpl: rejectedFetch.fetchImpl });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, 'busy');
  assert.equal(rejectedFetch.calls[0].init.method, 'POST');
  assert.equal(queryOf(rejectedFetch.calls[0].url).has('layers'), false);

  const notImplementedFetch = createFetch(rawResponse(501, {
    ok: false,
    error: { code: 'NOT_IMPLEMENTED', message: 'Map refresh is not implemented' },
  }));
  await assert.rejects(
    requestMapRefresh({ scopeKey: 's|d' }, { fetchImpl: notImplementedFetch.fetchImpl }),
    (error) => error instanceof MapApiError && error.status === 501 && error.code === 'NOT_IMPLEMENTED',
  );
});

/* -------------------------------------------------------------------------- */
/* 纯几何 / 视图辅助                                                          */
/* -------------------------------------------------------------------------- */

void test('mapScenePointToViewport：适配/留黑边/缩放/平移/边界与无效输入', () => {
  const viewport = { width: 400, height: 400 }; // fit = min(4, 8) = 4，上下各留 100px
  assert.deepEqual(mapScenePointToViewport({ x: 50, y: 25 }, SCENE, viewport), { x: 200, y: 200 });
  assert.deepEqual(mapScenePointToViewport({ x: 0, y: 0 }, SCENE, viewport), { x: 0, y: 100 });
  assert.deepEqual(mapScenePointToViewport({ x: 100, y: 50 }, SCENE, viewport), { x: 400, y: 300 });

  const zoomed = { width: 400, height: 400, zoom: 2, panX: -30, panY: 12 };
  assert.deepEqual(mapScenePointToViewport({ x: 50, y: 25 }, SCENE, zoomed), { x: 170, y: 212 });
  assert.deepEqual(mapScenePointToViewport({ x: 100, y: 50 }, SCENE, zoomed), { x: 570, y: 412 });

  // 竖屏视口：fit = min(2, 8) = 2，上下各留 150px
  assert.deepEqual(mapScenePointToViewport({ x: 0, y: 0 }, SCENE, { width: 200, height: 400 }), { x: 0, y: 150 });
  assert.deepEqual(mapScenePointToViewport({ x: 100, y: 50 }, SCENE, { width: 200, height: 400 }), { x: 200, y: 250 });

  // zoom 边界与缺省（zoom<=0 / 非数字回退 1，越界夹到 [0.5, 16]）
  assert.equal(normalizeViewState({ zoom: 100 }).zoom, MAX_VIEW_ZOOM);
  assert.equal(normalizeViewState({ zoom: 0.01 }).zoom, MIN_VIEW_ZOOM);
  assert.deepEqual(normalizeViewState({ zoom: 0, panX: 'x', panY: Infinity }), { zoom: 1, panX: 0, panY: 0 });
  assert.deepEqual(normalizeViewState({ zoom: Number.NaN, panX: 12, panY: -4 }), { zoom: 1, panX: 12, panY: -4 });
  assert.deepEqual(normalizeViewState(null), { zoom: 1, panX: 0, panY: 0 });

  const atMax = mapScenePointToViewport({ x: 100, y: 50 }, SCENE, { width: 400, height: 400, zoom: 1000 });
  approx(atMax.x, 3400);
  approx(atMax.y, 1800);
  const atMin = mapScenePointToViewport({ x: 0, y: 0 }, SCENE, { width: 400, height: 400, zoom: 0.01 });
  approx(atMin.x, 100);
  approx(atMin.y, 150);
  const withBadPan = mapScenePointToViewport({ x: 50, y: 25 }, SCENE, { width: 400, height: 400, zoom: 1, panX: Number.NaN, panY: 10 });
  assert.deepEqual(withBadPan, { x: 200, y: 210 });

  for (const bad of [
    mapScenePointToViewport({ x: 1, y: 1 }, SCENE, { width: 0, height: 400 }),
    mapScenePointToViewport({ x: 1, y: 1 }, SCENE, { width: 400, height: -1 }),
    mapScenePointToViewport({ x: Number.NaN, y: 1 }, SCENE, viewport),
    mapScenePointToViewport({ x: 1, y: 1 }, { pixelWidth: 0, pixelHeight: 50 }, viewport),
    mapScenePointToViewport({ x: 1, y: 1 }, null, viewport),
    mapScenePointToViewport({ x: 1, y: 1 }, SCENE, null),
  ]) {
    assert.ok(Number.isNaN(bad.x) && Number.isNaN(bad.y), 'invalid inputs must map to NaN');
  }
});

void test('世界↔像素↔视口映射与反变换（含旋转、旧式 pixelOrigin）', () => {
  assert.deepEqual(mapWorldToScenePixel({ x: 10, z: -5 }, SCENE.transform), { x: 70, y: 15 });
  assert.deepEqual(mapWorldPointToViewport({ x: 10, z: -5 }, SCENE, { width: 400, height: 400 }), { x: 280, y: 160 });
  assert.deepEqual(
    mapWorldPointToViewport({ x: 10, z: -5 }, SCENE, { width: 400, height: 400, zoom: 2, panX: -30, panY: 12 }),
    { x: 330, y: 132 },
  );

  for (const viewport of [
    { width: 400, height: 400 },
    { width: 400, height: 400, zoom: 2, panX: -30, panY: 12 },
    { width: 333, height: 211, zoom: 3.5, panX: 40, panY: -25 },
  ]) {
    for (const pixel of [{ x: 0, y: 0 }, { x: 12.5, y: 44 }, { x: 100, y: 50 }, { x: 50, y: 25 }]) {
      const mapped = mapScenePointToViewport(pixel, SCENE, viewport);
      const back = viewportPointToScenePoint(mapped, SCENE, viewport);
      approx(back.x, pixel.x);
      approx(back.y, pixel.y);
    }
    for (const world of [{ x: 10, z: -5 }, { x: -3.25, z: 7.5 }, { x: 0, z: 0 }]) {
      const mapped = mapWorldPointToViewport(world, SCENE, viewport);
      const back = mapViewportPointToWorld(mapped, SCENE, viewport);
      approx(back.x, world.x);
      approx(back.z, world.z);
    }
  }

  const worldBack = mapViewportPointToWorld({ x: 280, y: 160 }, SCENE, { width: 400, height: 400 });
  approx(worldBack.x, 10);
  approx(worldBack.z, -5);
  const worldBackZoomed = mapViewportPointToWorld(
    { x: 330, y: 132 },
    SCENE,
    { width: 400, height: 400, zoom: 2, panX: -30, panY: 12 },
  );
  approx(worldBackZoomed.x, 10);
  approx(worldBackZoomed.z, -5);

  // 旋转 90° 与把像素 y 存在 z 里的旧式 pixelOrigin
  const rotated = {
    worldOrigin: { x: 10, z: 20 },
    pixelOrigin: { x: 50, z: 25 },
    pixelsPerBlock: 2,
    rotationDeg: 90,
  };
  const rotatedPixel = mapWorldToScenePixel({ x: 15, z: 20 }, rotated);
  approx(rotatedPixel.x, 50);
  approx(rotatedPixel.y, 35);
  const rotatedBack = mapScenePixelToWorld(rotatedPixel, rotated);
  approx(rotatedBack.x, 15);
  approx(rotatedBack.z, 20);
  const canonical = { ...rotated, pixelOrigin: { x: 50, y: 25, z: 0 } };
  assert.deepEqual(mapWorldToScenePixel({ x: 15, z: 20 }, canonical), rotatedPixel);

  // 与后端 hotspotIndex 约定一致：中心点经 transform 映射后等于索引 pixel
  const scene = makeSceneWithHotspot();
  const indexEntry = scene.hotspotIndex[0];
  const centerPixel = mapWorldToScenePixel(indexEntry.center, scene.transform);
  approx(centerPixel.x, indexEntry.pixel.x);
  approx(centerPixel.y, indexEntry.pixel.y);

  assert.ok(Number.isNaN(mapWorldToScenePixel({ x: 0, z: 0 }, null).x));
  assert.ok(Number.isNaN(mapWorldToScenePixel({ x: 0, z: 0 }, { ...SCENE.transform, pixelsPerBlock: 0 }).x));
  assert.ok(Number.isNaN(mapScenePixelToWorld({ x: 0, y: 0 }, null).x));
  assert.ok(Number.isNaN(mapViewportPointToWorld({ x: 0, y: 0 }, null, { width: 10, height: 10 }).x));
});

void test('scenePixelRequest 根据视口宽高比给出合法像素尺寸（长边 1024）', () => {
  assert.deepEqual(scenePixelRequest({ width: 1600, height: 900 }), { width: 1024, height: 576 });
  assert.deepEqual(scenePixelRequest({ width: 400, height: 800 }), { width: 512, height: 1024 });
  assert.deepEqual(scenePixelRequest({ width: 800, height: 800 }), { width: 1024, height: 1024 });
  assert.deepEqual(scenePixelRequest({ width: 5000, height: 100 }), { width: 1024, height: 128 });
  assert.deepEqual(scenePixelRequest({ width: 100, height: 5000 }), { width: 128, height: 1024 });
  assert.deepEqual(scenePixelRequest({ width: 0, height: 0 }), { width: 1024, height: 1024 });
  assert.deepEqual(scenePixelRequest(null), { width: 1024, height: 1024 });
  assert.deepEqual(scenePixelRequest({ width: 800, height: 800 }, 256), { width: 256, height: 256 });
  assert.deepEqual(scenePixelRequest({ width: 800, height: 800 }, 99999), { width: 2048, height: 2048 });
  assert.deepEqual(scenePixelRequest({ width: 800, height: 800 }, 1), { width: 128, height: 128 });
  for (const viewport of [{ width: 1600, height: 900 }, { width: 400, height: 800 }, { width: 5000, height: 100 }]) {
    const dims = scenePixelRequest(viewport);
    assert.ok(dims.width >= 128 && dims.width <= 2048);
    assert.ok(dims.height >= 128 && dims.height <= 2048);
  }
});

void test('clampViewPan / getViewPanLimits / panViewStateBy / zoomViewStateAt 锚点不漂移', () => {
  const viewport = { width: 400, height: 400 };
  assert.deepEqual(getViewPanLimits(SCENE, { ...viewport, zoom: 1 }), { maxPanX: 0, maxPanY: 0 });
  assert.deepEqual(getViewPanLimits(SCENE, { ...viewport, zoom: 2 }), { maxPanX: 200, maxPanY: 0 });
  const limitsMax = getViewPanLimits(SCENE, { ...viewport, zoom: 16 });
  approx(limitsMax.maxPanX, 3000);
  approx(limitsMax.maxPanY, 1400);
  assert.deepEqual(getViewPanLimits(SCENE, { ...viewport, zoom: Number.NaN }), { maxPanX: 0, maxPanY: 0 });

  assert.deepEqual(clampViewPan({ zoom: 1, panX: 999, panY: -999 }, SCENE, viewport), { zoom: 1, panX: 0, panY: 0 });
  assert.deepEqual(clampViewPan({ zoom: 2, panX: 999, panY: -30 }, SCENE, viewport), { zoom: 2, panX: 200, panY: 0 });
  assert.deepEqual(clampViewPan({ zoom: 2, panX: -999, panY: 20 }, SCENE, viewport), { zoom: 2, panX: -200, panY: 0 });
  assert.equal(clampViewPan({ zoom: 1000, panX: 0, panY: 0 }, SCENE, viewport).zoom, MAX_VIEW_ZOOM);
  assert.deepEqual(
    panViewStateBy({ zoom: 2, panX: 0, panY: 0 }, SCENE, viewport, 50, 30),
    { zoom: 2, panX: 50, panY: 0 },
  );
  assert.deepEqual(
    panViewStateBy({ zoom: 1, panX: 0, panY: 0 }, SCENE, viewport, 50, 30),
    { zoom: 1, panX: 0, panY: 0 },
  );

  // 锚点缩放：SQUARE_SCENE（100×100），视口 400×400，zoom=1，锚点 (100,120)
  const before = { width: 400, height: 400, zoom: 1, panX: 0, panY: 0 };
  const anchor = { x: 100, y: 120 };
  const after = zoomViewStateAt(before, SQUARE_SCENE, before, 2, anchor);
  assert.equal(after.zoom, 2);
  approx(after.panX, 100);
  approx(after.panY, 80);
  const anchorAfter2 = mapScenePointToViewport(
    viewportPointToScenePoint(anchor, SQUARE_SCENE, before),
    SQUARE_SCENE,
    { ...before, ...after },
  );
  approx(anchorAfter2.x, anchor.x);
  approx(anchorAfter2.y, anchor.y);

  const zoomedIn = zoomViewStateAt(after, SQUARE_SCENE, before, 4, anchor);
  assert.equal(zoomedIn.zoom, 4);
  const anchorAfter4 = mapScenePointToViewport(
    viewportPointToScenePoint(anchor, SQUARE_SCENE, before),
    SQUARE_SCENE,
    { ...before, ...zoomedIn },
  );
  approx(anchorAfter4.x, anchor.x);
  approx(anchorAfter4.y, anchor.y);

  const maxed = zoomViewStateAt(after, SQUARE_SCENE, before, 1e9, anchor);
  assert.equal(maxed.zoom, MAX_VIEW_ZOOM);
  const anchorMax = mapScenePointToViewport(
    viewportPointToScenePoint(anchor, SQUARE_SCENE, before),
    SQUARE_SCENE,
    { ...before, ...maxed },
  );
  approx(anchorMax.x, anchor.x, 1e-4);
  approx(anchorMax.y, anchor.y, 1e-4);

  // 缩到小于适配尺寸时平移被夹回 0
  const zoomedOut = zoomViewStateAt(maxed, SQUARE_SCENE, before, 0.01, anchor);
  assert.deepEqual(zoomedOut, { zoom: MIN_VIEW_ZOOM, panX: 0, panY: 0 });

  // 非法 zoom 保持当前视图
  assert.deepEqual(zoomViewStateAt(after, SQUARE_SCENE, before, Number.NaN, anchor), after);
  assert.deepEqual(zoomViewStateAt(after, SQUARE_SCENE, before, 0, anchor), after);

  // 缺省锚点 = 视口中心
  assert.deepEqual(zoomViewStateAt(before, SQUARE_SCENE, before, 2), { zoom: 2, panX: 0, panY: 0 });

  // 场景无效时只更新 zoom，平移量被夹回 0
  const invalidZoom = zoomViewStateAt({ zoom: 1, panX: 10, panY: 0 }, null, before, 2, anchor);
  assert.equal(invalidZoom.zoom, 2);
  assert.equal(invalidZoom.panX, 0);
  assert.equal(invalidZoom.panY, 0);
});

void test('hitTestHotspots：半径边界、最近优先、等距取大编号、跳过不可见/无像素条目', () => {
  const scene = makeSceneWithHotspot(); // 200×100 → 视口 400×400 时 fit=2，上下留 100px
  const viewport = { width: 400, height: 400 };
  assert.deepEqual(mapScenePointToViewport({ x: 108, y: 46 }, scene, viewport), { x: 216, y: 192 });

  const entries = [
    { id: 'home', marker: 1, pixel: { x: 108, y: 46 }, inCanvas: true }, // 视口 (216,192)
    { id: 'offset', marker: 2, pixel: { x: 112, y: 46 }, inCanvas: true }, // 视口 (224,192)
    { id: 'same-center-higher', marker: 3, pixel: { x: 108, y: 46 }, inCanvas: true },
    { id: 'outside', marker: 4, pixel: { x: 132, y: 46 }, inCanvas: false }, // 视口 (264,192)
    { id: 'derived', marker: 5, center: { x: -2, z: 1 }, inCanvas: true }, // pixel (92,54) → 视口 (184,208)
  ];

  // 等距重叠：优先 marker 更大的（绘制在上层）
  assert.equal(hitTestHotspots({ x: 218, y: 193 }, entries, scene, viewport, 16).id, 'same-center-higher');
  // 距离更近优先
  assert.equal(hitTestHotspots({ x: 223, y: 193 }, entries, scene, viewport, 16).id, 'offset');
  // 半径边界包含、刚超出不命中
  assert.equal(hitTestHotspots({ x: 216, y: 192 + 16 }, entries, scene, viewport, 16).id, 'same-center-higher');
  assert.equal(hitTestHotspots({ x: 216, y: 192 + 16.01 }, entries, scene, viewport, 16), null);
  // 非法参数
  assert.equal(hitTestHotspots({ x: 216, y: 192 }, entries, scene, viewport, 0), null);
  assert.equal(hitTestHotspots({ x: Number.NaN, y: 192 }, entries, scene, viewport, 16), null);
  assert.equal(hitTestHotspots({ x: 216, y: 192 }, 'not-an-array', scene, viewport, 16), null);
  assert.equal(hitTestHotspots({ x: 216, y: 192 }, entries, scene, { width: 0, height: 0 }, 16), null);

  // 缺少 pixel 时由 center + transform 推导
  assert.equal(hitTestHotspots({ x: 184, y: 208 }, entries, scene, viewport, 4).id, 'derived');
  // inCanvas:false 的条目即使位于点击处也被跳过
  assert.equal(hitTestHotspots({ x: 264, y: 192 }, entries, scene, viewport, 10), null);

  // 缩放/平移后的视口坐标同样命中
  const zoomedView = { width: 400, height: 400, zoom: 2, panX: 0, panY: 0 };
  const zoomedPoint = mapScenePointToViewport({ x: 108, y: 46 }, scene, zoomedView);
  assert.deepEqual(zoomedPoint, { x: 232, y: 184 });
  assert.equal(hitTestHotspots(zoomedPoint, entries, scene, zoomedView, 8).id, 'same-center-higher');
  const pannedView = { width: 400, height: 400, zoom: 2, panX: -20, panY: 30 };
  const pannedPoint = mapScenePointToViewport({ x: 112, y: 46 }, scene, pannedView);
  assert.deepEqual(pannedPoint, { x: 228, y: 214 });
  assert.equal(hitTestHotspots(pannedPoint, entries, scene, pannedView, 8).id, 'offset');
});

void test('niceGridStep：1/2/5 × 10^n 步长与无效输入回退', () => {
  assert.equal(niceGridStep(60), 10);
  assert.equal(niceGridStep(8), 1);
  assert.equal(niceGridStep(16), 2);
  assert.equal(niceGridStep(100), 20);
  assert.equal(niceGridStep(0), 1);
  assert.equal(niceGridStep(-5), 1);
  assert.equal(niceGridStep(Number.NaN), 1);
  assert.equal(niceGridStep(Number.POSITIVE_INFINITY), 1);
});

/* -------------------------------------------------------------------------- */
/* Node 导入安全                                                              */
/* -------------------------------------------------------------------------- */

void test('Node 无 DOM 环境：模块可导入，initMapPage 返回 null，createMapViewer 给出明确错误', () => {
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(initMapPage(), null);
  assert.throws(() => createMapViewer(null), /DOM 根元素/);
  assert.throws(() => createMapViewer({ querySelector: () => null }), /浏览器环境/);
});
