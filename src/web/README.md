# WebUI 地图、遥测与实时 3D 视图（`src/web/`）

WebUI 提供持久 2D 地图、遥测面板和实时 3D 体素视图。2D 地图消费 `/api/map/*` HTTP 接口，3D 视图通过 `/api/drone/voxels` 读取当前会话的体素快照。页面与 three.js 资源均由本地静态目录提供，不依赖外部 CDN。

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.html` | 独立地图控制台页面（中文界面，深/浅色主题，响应式）。通过 ES module 引入 `map-viewer.js`，无需构建。 |
| `styles.css` | 页面与组件样式（CSS 变量、浅色主题、窄屏布局、可访问焦点样式）。 |
| `map-viewer.js` | 浏览器 UI 模块：`createMapViewer(rootEl, options)` / `initMapPage(options)`；并重新导出 API 客户端与纯几何函数。 |
| `map-api-client.js` | 无 DOM 依赖的 `/api/map/*` 客户端（`createMapApiClient`、`fetchScopes`、`fetchScene`、`fetchHotspots`、`fetchHotspotDetail`、`fetchLegend`、`fetchImageMeta`、`imageUrl`、`requestMapRefresh` 等），可在 Node 中直接单测。 |
| `map-geometry.js` | 无 DOM 依赖的坐标映射/视图/命中辅助（`mapScenePointToViewport`、`viewportPointToScenePoint`、`mapWorldToScenePixel`、`mapScenePixelToWorld`、`mapWorldPointToViewport`、`mapViewportPointToWorld`、`clampViewPan`、`zoomViewStateAt`、`hitTestHotspots`、`scenePixelRequest` 等）。 |
| `world-3d-viewer.js` | 基于 three.js 的实时体素视图，支持视角控制、实体标记与高度剖切。 |
| `vendor/three/` | 本地 three.js ES modules 及轨道控制器、环境贴图模块。 |
| `README.md` | 本说明。 |

## 启动与静态挂载

页面是完全静态的资源，没有构建步骤。入口 `src/app/main.ts` 已把本目录作为 `createAppServer` 的 `webRoot`，默认通过 `/ui/`（以及 `/`）提供。URL 布局：

- 将 `src/web/` 挂载到 `/ui/` 或 `/web/`（例如 `GET /ui/` → `index.html`，以及 `styles.css`、`map-viewer.js` 等同目录静态文件）；
- 同源提供 `/api/map/*`（`createMapApiHandler` / `handleMapRequest`）和 `/api/drone/voxels`（`createDroneApiHandler`）。实时 3D 视图需要当前会话后端支持 `voxelRegion`，无活动会话时显示待命状态。

3D 体素视图每两秒读取一次快照，默认扫描半径为 16 格，并允许在控制栏选择 12、16 或 20 格。采样范围由后端 `voxelRegion` 参数约束。

由于 `index.html` 使用相对路径 `./styles.css`、`./map-viewer.js`（以及模块内部的相对导入），把本目录挂到站点根 `/` 或其他前缀下也能正常工作。页面不需要服务端模板。

本地快速预览（没有后端时页面会显示清晰的“连接异常/重试”状态，不会伪造数据）：

```powershell
# 任选一个静态文件服务器，把 src/web 作为根目录；另起后端提供同源 /api/map/*
npx --yes serve src/web -l 4321
# 浏览器打开 http://127.0.0.1:4321/index.html?scopeKey=<scopeKey>
```

## URL 参数

| 参数 | 说明 |
| --- | --- |
| `scopeKey` | 初始作用域（`serverKey\|dimension[\|worldId]`，URL 编码即可，如 `alpha%7Coverworld`）。未提供时依次尝试 `/api/map/scopes` 中的 `active: true`、列表第一项；若服务端通过会话解析作用域，也会自动采用响应里的 `scopeKey`。切换作用域后会以 `history.replaceState` 回写 `scopeKey`。 |
| `apiBase` | API 基础地址，默认空串 = 同源（`/api/map/*`）。支持同源路径前缀（如 `/proxy/mux`）或 `http(s)://host:port[/prefix]`；其他值（如 `javascript:`、`//host`）会被忽略并回退同源。跨域时需服务端允许 CORS。 |
| `embed=1` | 紧凑嵌入样式（隐藏副标题、缩小边距），适合 iframe 嵌入。 |

## 嵌入 DSH 插件页 / 其它页面

### 方式 A：iframe（最省事，同源代理）

```html
<iframe
  src="/web/index.html?embed=1&scopeKey=alpha%7Coverworld"
  title="MinecraftAgentMux 世界地图"
  style="width: 100%; height: 680px; border: 0"
></iframe>
```

DSH 插件使用其 owner 鉴权同源代理时，`apiBase` 留空即可。父页面可通过同源
`iframe.contentWindow` 调用页面里挂载实例的方法（见下）。

### 方式 B：作为模块挂载到任意容器

```html
<div id="world-map" style="height: 640px"></div>
<script type="module">
  import { createMapViewer } from '/web/map-viewer.js';

  const viewer = createMapViewer(document.getElementById('world-map'), {
    apiBase: '',                 // 同源代理；或 'http://127.0.0.1:8767'
    scopeKey: 'alpha|overworld',
    // fetchImpl: (url, init) => fetch(url, { ...init, headers: authHeaders }), // 可选：注入鉴权 fetch
  });

  // 句柄方法（全部返回 Promise 或即时状态，不会抛出未捕获的请求错误）：
  await viewer.refresh();                 // GET 重新加载 scopes + scene + 当前详情
  await viewer.setScope('beta|overworld');// 切换作用域
  await viewer.selectHotspot('home');     // 选择热点并 GET /api/map/hotspots/:id；传 null 取消
  const rescan = await viewer.rescan();   // 显式 POST /api/map/refresh；501/202 均只提示，不抛错
  viewer.getState();                      // 当前 scopeKey/status/loading/error/scene/detail/view/...
  viewer.destroy();                       // 移除监听、ResizeObserver、中止请求，可安全卸载
</script>
```

- 容器为空或缺少所需 `[data-map-role]` 节点时，`createMapViewer` 会用 DOM API 自动构建
  完整界面（不使用任何 HTML 字符串注入）；容器里有完整骨架（如 `index.html`）时直接绑定。
- 组件根节点带 `.map-app.is-component`，样式为 `height: 100%; min-height: 560px`；请给
  宿主容器一个明确高度。若宿主希望撑满自己的布局，也可在宿主 CSS 中调整 `.map-app`。
- 非独立页面（宿主 `<html>` 没有 `data-map-page` 属性且未传 `manageTheme: true`）时，
  不读写 `localStorage`、不修改宿主主题，并隐藏主题切换按钮。
- `initMapPage(options)` 自动初始化页面里第一个 `[data-map-viewer]` / `#map-root`；
  `index.html` 通过模块底部的自动初始化使用它。模块在 Node（无 `document`）中导入不会
  报错：`initMapPage()` 返回 `null`。

## 消费的 API

全部为 GET（只有“重扫”是显式 POST），错误统一按 `{ ok: false, error: { code, message } }`
解析为 `MapApiError`（含 `status` / `code` / `message` / `body`）。

| 客户端 | 请求 | 页面用途 |
| --- | --- | --- |
| `fetchScopes(options)` | `GET /api/map/scopes` | 填充作用域下拉；无可用作用域时显示空态。 |
| `fetchScene({ scopeKey, width, height, layers, ... }, options)` | `GET /api/map/scene` | 获取 `AtlasMapScene`（`hotspotIndex` / `transform` / `legend` / `pixelWidth` / `pixelHeight` / `bounds`…）。页面按视口宽高比请求尺寸（长边 1024，双方夹在 128..2048）。 |
| `imageUrl(request, options)` | `GET /api/map/image`（同步生成 URL） | 作为 PNG 底图（与 scene 使用同一组 `scopeKey/width/height/layers` 参数）。 |
| `fetchImageMeta(request, options)` | `GET /api/map/image?format=json` | 客户端已提供；页面当前直接消费 PNG，不依赖它。 |
| `fetchHotspots(query, options)` | `GET /api/map/hotspots` | 客户端已提供并测试（筛选/分页/生命周期）；页面列表使用场景内 `hotspotIndex`，未默认拉取全量列表。 |
| `fetchHotspotDetail(scopeKey, id, options)` | `GET /api/map/hotspots/{encodeURIComponent(id)}?scopeKey=...` | 点击标记/列表/附近热点后加载详情（证据、时间线、memoryRefs、nearby、metadata 等）。 |
| `fetchLegend(request, options)` | `GET /api/map/legend` | 客户端已提供并测试；页面图例来自 `scene.legend`，图层开关变化时通过 scene 重新请求。 |
| `requestMapRefresh(request, options)` | `POST /api/map/refresh` | 仅点击“重扫”时调用：`202`/`accepted:true` 提示已接受；`accepted:false` 提示原因；`501` 提示服务端未实现。 |

查询参数键名与后端 `parseSceneRequest` / `parseHotspotQuery` / `parseInspectOptions` 一致：
`scopeKey`、`width`、`height`、`layers`（逗号分隔，页面仅用 `terrain,coverage,places,hotspots,threats,live-entities,routes`）、
`center`、`bounds`、`radius`、`zoom`、`padding`、`maxHotspots`、`includeOutsideBounds`；
热点列表额外支持 `type/subtype/affiliation/status/lifecycleStatus/atlasStatus/layers/bounds/text/limit/offset/minConfidence/since`；
详情可选 `nearbyRadius`、`maxNearby`。空数组/空字符串/`undefined` 参数会被省略。

也可以通过环境变量/其它页面注入 `fetchImpl`（见 `createMapViewer` 选项）；`apiBase` 与
`scopeKey` 同样可放在 `createMapViewer` 的 options 里，优先于 URL 参数。

## 渲染与交互

- **底图**：优先加载 `/api/map/image` 的 PNG（后端 `renderMapImage(scene)` 默认设置；
  PNG 上已绘制网格、地形/覆盖、热点轮廓以及最多 64 个编号徽章）。
- **命中层**：按 `scene.hotspotIndex[].pixel` + `mapScenePointToViewport` 把每个热点映射到
  视口，渲染透明可聚焦的 `<button class="map-marker">`（hover/focus/选中显示高亮环），
  因此点击命中与缩放、平移、视口尺寸、PNG 实际缩放无关。编号大于 64 的热点由 DOM
  徽章补画（见 `PNG_BADGE_LIMIT`）。
- **降级**：PNG 请求失败时在同一个 canvas 上用 `scene.transform` / `bounds` / `terrain` /
  `coverage` / `hotspots` 绘制网格、地块、轮廓与编号徽章，并在左上角显示提示；不会
  伪造地图数据。
- **交互**：拖动平移（指针事件，带指针捕获；按住移动超过阈值才视为拖动）、滚轮以光标
  为锚点缩放、双击放大、缩放按钮 `− / + / 重置视图`、键盘 `+ / - / 0`、方向键平移、
  `Esc` 取消选择；底部实时显示光标处的世界 `X / Z`。
- **图层**：`terrain / coverage / places / hotspots / threats / live-entities / routes`
  七个复选框（含实时动态层 `live-entities`）。取消任一图层后请求 scene 时带 `layers=...`；
  全部取消时在本地显示“已隐藏全部图层”，不发非法请求。图层与图例均来自服务端响应。
- **热点详情**：标签、编号、类型/子类型、状态（`active`/`live`）、持久生命周期
  （`lifecycleStatus`）、归属、置信度、观测时间、来源、位置/中心/范围、热点与该地点 ID、
  关联记忆、归属证据、变化时间线、附近热点、原始元数据（折叠 JSON）。
- **空态/错误**：加载中、无作用域（`/api/map/scopes` 为空且服务端返回 400 缺 scope）、
  无热点，以及网络失败、HTTP 错误、响应格式无效、详情 404 等均有明确提示与“重试”；
  刷新失败但已有上次数据时保留旧场景并显示顶部错误条。
- **刷新策略**：没有默认轮询或 SSE；“刷新”只做 GET；“重扫”仅在用户点击时 POST 一次，
  之后由用户自行“刷新”。符合“不自动 POST refresh”。
- **主题**：独立页面默认跟随 `prefers-color-scheme`，右上角按钮在 跟随系统 → 深色 → 浅色
  间切换（`localStorage` 键 `mam-map-theme`）；地图画布始终为深色以保证与 PNG 底图一致。

## 安全说明

- `index.html` 带 CSP `<meta>`：`script-src 'self'`（无内联脚本）、`object-src 'none'`、
  `base-uri 'none'`、`form-action 'none'`，`img-src`/`connect-src` 允许同源与 http(s)
  `apiBase`（支持把页面指向本地后端）；未使用 `'unsafe-eval'`。
- JS 中所有 API 文本只通过 `textContent` / `createTextNode` 或安全的 `setAttribute`
  （`aria-label`、`title`、`data-*`）写入；没有使用任何 HTML 字符串注入接口。
- 颜色只接受 `#rgb` / `#rrggbb` / `#rrggbbaa`（`safeCssColor`），其它值回退到默认灰；
  `apiBase` 经 `normalizeApiBase` 只允许同源路径或 http(s) 绝对地址。
- 没有外部字体、CDN、图片、统计脚本或网络依赖。
- 页面按现有本地/owner 信任边界设计（与 `/api/map/*` 一致）；若通过不可信网络暴露，
  请在代理层加鉴权，并评估 CSP 中 http(s) 的 `connect-src`/`img-src` 范围。

## 已知未做 / 后续可扩展

- SSE 实时更新或自动轮询（后端 `/api/map/stream` 尚未实现；当前手动刷新 + 错误降级）。
- 地图内搜索/定位、框选与编辑/删除标注、校正热点（只读页面）。
- 移动端双指捏合缩放与惯性平移（单指拖动可用；按钮/键盘可替代）。
- 热点密度聚类、L2 懒加载、按时间/归属筛选面板（客户端已提供 `fetchHotspots` 全部筛选
  参数，可直接扩展 UI）。
- 将 PNG 底图与实际视口尺寸/设备像素比联动重新请求（当前请求一次、客户端缩放位图）。
- DSH 宿主内主题与布局的深度适配（当前通过 `is-component` / `is-embedded` 类与 CSS 变量提供）。
