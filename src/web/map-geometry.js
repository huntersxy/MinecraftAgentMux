/**
 * 2D 地图视图的纯几何辅助函数（不依赖 DOM，可在 Node 中直接单测）。
 *
 * 坐标系约定：
 * - 场景像素空间：与后端 `MapService.scene().pixelWidth/pixelHeight` 一致，
 *   原点在左上角，单位是 PNG 像素；
 * - 视口空间：地图容器内的 CSS 像素，原点在左上角；
 * - 视图状态 `{ zoom, panX, panY }`：`zoom = 1` 表示整幅场景像素矩形按
 *   contain 方式适配视口；`panX/panY` 是地图中心相对视口中心的平移量（CSS 像素）。
 *
 * 任意世界坐标 `(x, z)` 经 `scene.transform` 映射到场景像素，再映射到视口；
 * 热点标记的点击命中层、降级绘制与光标坐标反算都复用同一套变换。
 */

export const MIN_VIEW_ZOOM = 0.5;
export const MAX_VIEW_ZOOM = 16;
export const DEFAULT_VIEW_ZOOM = 1;
const MIN_SCENE_PIXELS = 128;
const MAX_SCENE_PIXELS = 2048;
const DEFAULT_SCENE_LONG_SIDE = 1024;

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampNumber(value, min, max) {
  if (!(value < min)) return value > max ? max : value;
  return min;
}

/**
 * 规范化视图状态：非法/缺失 zoom 回退 1，越界 zoom 夹到 [0.5, 16]；
 * 非法 pan 回退 0。返回新对象，不修改输入。
 */
export function normalizeViewState(view) {
  const input = view !== null && typeof view === 'object' ? view : {};
  const rawZoom = finiteOr(input.zoom, NaN);
  // 非有限或非正 zoom 回退到 1（与后端 resolveZoom 一致），其余夹到 [0.5, 16]。
  const zoom = rawZoom > 0
    ? clampNumber(rawZoom, MIN_VIEW_ZOOM, MAX_VIEW_ZOOM)
    : DEFAULT_VIEW_ZOOM;
  return {
    zoom,
    panX: finiteOr(input.panX, 0) || 0,
    panY: finiteOr(input.panY, 0) || 0,
  };
}

/**
 * 读取场景像素尺寸；无效时返回 `null`。
 * @returns {{ width: number, height: number } | null}
 */
export function getScenePixelSize(scene) {
  const width = finiteOr(scene?.pixelWidth, NaN);
  const height = finiteOr(scene?.pixelHeight, NaN);
  if (!(width > 0) || !(height > 0)) return null;
  return { width, height };
}

/**
 * contain 适配比例（zoom = 1 时每场景像素对应的 CSS 像素数）。
 * 场景或视口尺寸无效时返回 NaN。
 */
export function computeFitScale(scene, viewport) {
  const size = getScenePixelSize(scene);
  const viewWidth = finiteOr(viewport?.width, NaN);
  const viewHeight = finiteOr(viewport?.height, NaN);
  if (size === null || !(viewWidth > 0) || !(viewHeight > 0)) return NaN;
  return Math.min(viewWidth / size.width, viewHeight / size.height);
}

/**
 * 依据视口宽高比选择 `/api/map/scene` 的像素尺寸（长边 1024，短边按宽高比推导，
 * 双方均夹在 128..2048 内，与后端 `MAP_MIN_PIXELS`/`MAP_MAX_PIXELS` 对齐）。
 * 视口尺寸无效时回退 1024×1024。
 */
export function scenePixelRequest(viewport, longSide = DEFAULT_SCENE_LONG_SIDE) {
  const long = clampNumber(
    Math.round(finiteOr(longSide, DEFAULT_SCENE_LONG_SIDE)),
    MIN_SCENE_PIXELS,
    MAX_SCENE_PIXELS,
  );
  const width = finiteOr(viewport?.width, 0);
  const height = finiteOr(viewport?.height, 0);
  if (!(width > 0) || !(height > 0)) {
    return { width: DEFAULT_SCENE_LONG_SIDE, height: DEFAULT_SCENE_LONG_SIDE };
  }
  const aspect = clampNumber(width / height, 1 / 8, 8);
  if (aspect >= 1) {
    return {
      width: long,
      height: clampNumber(Math.round(long / aspect), MIN_SCENE_PIXELS, MAX_SCENE_PIXELS),
    };
  }
  return {
    width: clampNumber(Math.round(long * aspect), MIN_SCENE_PIXELS, MAX_SCENE_PIXELS),
    height: long,
  };
}

/**
 * 场景像素 `{x, y}` → 视口 CSS 像素。
 * `viewport` 为 `{ width, height, zoom?, panX?, panY? }`。
 * 输入无效（非有限坐标、场景/视口尺寸非正）时返回 `{x: NaN, y: NaN}`。
 */
export function mapScenePointToViewport(point, scene, viewport) {
  const fit = computeFitScale(scene, viewport);
  const size = getScenePixelSize(scene);
  const pointX = finiteOr(point?.x, NaN);
  const pointY = finiteOr(point?.y, NaN);
  if (size === null || !Number.isFinite(fit) || !Number.isFinite(pointX) || !Number.isFinite(pointY)) {
    return { x: NaN, y: NaN };
  }
  const viewWidth = finiteOr(viewport?.width, NaN);
  const viewHeight = finiteOr(viewport?.height, NaN);
  const view = normalizeViewState(viewport);
  const scale = fit * view.zoom;
  return {
    x: viewWidth / 2 + (pointX - size.width / 2) * scale + view.panX,
    y: viewHeight / 2 + (pointY - size.height / 2) * scale + view.panY,
  };
}

/**
 * 视口 CSS 像素 → 场景像素（`mapScenePointToViewport` 的逆变换）。
 * 输入无效时返回 `{x: NaN, y: NaN}`。
 */
export function viewportPointToScenePoint(point, scene, viewport) {
  const fit = computeFitScale(scene, viewport);
  const size = getScenePixelSize(scene);
  const pointX = finiteOr(point?.x, NaN);
  const pointY = finiteOr(point?.y, NaN);
  if (size === null || !Number.isFinite(fit) || !Number.isFinite(pointX) || !Number.isFinite(pointY)) {
    return { x: NaN, y: NaN };
  }
  const viewWidth = finiteOr(viewport?.width, NaN);
  const viewHeight = finiteOr(viewport?.height, NaN);
  const view = normalizeViewState(viewport);
  const scale = fit * view.zoom;
  if (!(scale > 0)) return { x: NaN, y: NaN };
  return {
    x: size.width / 2 + (pointX - viewWidth / 2 - view.panX) / scale,
    y: size.height / 2 + (pointY - viewHeight / 2 - view.panY) / scale,
  };
}

function readPixelOrigin(origin) {
  if (origin === null || typeof origin !== 'object') return null;
  const x = finiteOr(origin.x, NaN);
  // createMapLayout 产出 pixelOrigin {x, y, z:0}；手写 MapTransform 可能把 y 存在 z 里。
  const y = typeof origin.y === 'number' && Number.isFinite(origin.y)
    ? origin.y
    : finiteOr(origin.z, NaN);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function readTransform(transform) {
  if (transform === null || typeof transform !== 'object') return null;
  const origin = readPixelOrigin(transform.pixelOrigin);
  const worldOrigin = transform.worldOrigin;
  if (origin === null || worldOrigin === null || typeof worldOrigin !== 'object') return null;
  const worldOriginX = finiteOr(worldOrigin.x, NaN);
  const worldOriginZ = finiteOr(worldOrigin.z, NaN);
  const scale = finiteOr(transform.pixelsPerBlock, NaN);
  if (!Number.isFinite(worldOriginX) || !Number.isFinite(worldOriginZ) || !(scale > 0)) return null;
  return {
    origin,
    worldOriginX,
    worldOriginZ,
    scale,
    rotationDeg: finiteOr(transform.rotationDeg, 0),
  };
}

/**
 * 世界 `(x, z)` → 场景像素，与后端 `worldToPixel` 一致（支持 rotationDeg 与两种
 * pixelOrigin 形态）。输入无效时返回 `{x: NaN, y: NaN}`。
 */
export function mapWorldToScenePixel(world, transform) {
  const parsed = readTransform(transform);
  const worldX = finiteOr(world?.x, NaN);
  const worldZ = finiteOr(world?.z, NaN);
  if (parsed === null || !Number.isFinite(worldX) || !Number.isFinite(worldZ)) {
    return { x: NaN, y: NaN };
  }
  const radians = (parsed.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const dx = worldX - parsed.worldOriginX;
  const dz = worldZ - parsed.worldOriginZ;
  return {
    x: parsed.origin.x + (dx * cos - dz * sin) * parsed.scale,
    y: parsed.origin.y + (dx * sin + dz * cos) * parsed.scale,
  };
}

/**
 * 场景像素 → 世界 `(x, z)`，与后端 `pixelToWorld` 一致（`mapWorldToScenePixel` 的逆变换）。
 * 输入无效时返回 `{x: NaN, z: NaN}`。
 */
export function mapScenePixelToWorld(pixel, transform) {
  const parsed = readTransform(transform);
  const pixelX = finiteOr(pixel?.x, NaN);
  const pixelY = finiteOr(pixel?.y, NaN);
  if (parsed === null || !Number.isFinite(pixelX) || !Number.isFinite(pixelY)) {
    return { x: NaN, z: NaN };
  }
  const radians = (parsed.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const rx = (pixelX - parsed.origin.x) / parsed.scale;
  const rz = (pixelY - parsed.origin.y) / parsed.scale;
  return {
    x: parsed.worldOriginX + rx * cos + rz * sin,
    z: parsed.worldOriginZ - rx * sin + rz * cos,
  };
}

/** 世界 `(x, z)` → 视口 CSS 像素（`mapWorldToScenePixel` 后接 `mapScenePointToViewport`）。 */
export function mapWorldPointToViewport(world, scene, viewport) {
  const pixel = mapWorldToScenePixel(world, scene?.transform);
  if (!Number.isFinite(pixel.x) || !Number.isFinite(pixel.y)) return { x: NaN, y: NaN };
  return mapScenePointToViewport(pixel, scene, viewport);
}

/** 视口 CSS 像素 → 世界 `(x, z)`（用于底部光标坐标显示与降级网格）。 */
export function mapViewportPointToWorld(point, scene, viewport) {
  const pixel = viewportPointToScenePoint(point, scene, viewport);
  if (!Number.isFinite(pixel.x) || !Number.isFinite(pixel.y)) return { x: NaN, z: NaN };
  return mapScenePixelToWorld(pixel, scene?.transform);
}

/**
 * 当前缩放下的最大平移量（保证地图中心不滚出视口：适配后的图像始终覆盖视口）。
 * 场景/视口无效时返回 0 平移上限。
 */
export function getViewPanLimits(scene, viewport) {
  const size = getScenePixelSize(scene);
  const fit = computeFitScale(scene, viewport);
  if (size === null || !Number.isFinite(fit)) return { maxPanX: 0, maxPanY: 0 };
  const view = normalizeViewState(viewport);
  const viewWidth = finiteOr(viewport?.width, 0);
  const viewHeight = finiteOr(viewport?.height, 0);
  const scale = fit * view.zoom;
  return {
    maxPanX: Math.max(0, (size.width * scale - viewWidth) / 2),
    maxPanY: Math.max(0, (size.height * scale - viewHeight) / 2),
  };
}

/**
 * 把视图的平移量夹到合法范围（zoom < 1 或未放大到铺满时，对应轴 pan 为 0）。
 * `viewport` 需含 `width/height`；其中的 zoom/pan 字段会被 `view` 覆盖。
 */
export function clampViewPan(view, scene, viewport) {
  const state = normalizeViewState(view);
  const baseViewport = viewport !== null && typeof viewport === 'object' ? viewport : {};
  const limits = getViewPanLimits(scene, { ...baseViewport, zoom: state.zoom });
  return {
    zoom: state.zoom,
    // `|| 0` 把 clamp 到 -0 的值归一为 +0，避免视图状态里出现负零。
    panX: clampNumber(state.panX, -limits.maxPanX, limits.maxPanX) || 0,
    panY: clampNumber(state.panY, -limits.maxPanY, limits.maxPanY) || 0,
  };
}

/** 在当前平移结果上追加 `(dx, dy)`（CSS 像素，正值表示地图向右/向下移动）。 */
export function panViewStateBy(view, scene, viewport, dx, dy) {
  const state = normalizeViewState(view);
  return clampViewPan(
    {
      zoom: state.zoom,
      panX: state.panX + finiteOr(dx, 0),
      panY: state.panY + finiteOr(dy, 0),
    },
    scene,
    viewport,
  );
}

/**
 * 以视口内的 `anchor` 为锚点缩放到 `nextZoom`：缩放前后锚点下方的场景内容保持不动，
 * 随后把平移量夹回合法范围。`anchor` 缺省为视口中心。缩放值夹在 [0.5, 16]。
 */
export function zoomViewStateAt(view, scene, viewport, nextZoom, anchor = null) {
  const current = clampViewPan(view, scene, viewport);
  const requestedZoom = finiteOr(nextZoom, NaN);
  const targetZoom = requestedZoom > 0
    ? clampNumber(requestedZoom, MIN_VIEW_ZOOM, MAX_VIEW_ZOOM)
    : current.zoom;
  const size = getScenePixelSize(scene);
  const fit = computeFitScale(scene, viewport);
  if (size === null || !Number.isFinite(fit)) {
    return { zoom: targetZoom, panX: current.panX, panY: current.panY };
  }
  const viewWidth = finiteOr(viewport?.width, NaN);
  const viewHeight = finiteOr(viewport?.height, NaN);
  if (!Number.isFinite(viewWidth) || !Number.isFinite(viewHeight)) {
    return { zoom: targetZoom, panX: current.panX, panY: current.panY };
  }
  const currentScale = fit * current.zoom;
  const targetScale = fit * targetZoom;
  if (!(currentScale > 0) || !(targetScale > 0)) {
    return { zoom: targetZoom, panX: current.panX, panY: current.panY };
  }
  const anchorX = finiteOr(anchor?.x, viewWidth / 2);
  const anchorY = finiteOr(anchor?.y, viewHeight / 2);
  // 锚点在缩放前对应的场景像素位置
  const sceneX = size.width / 2 + (anchorX - viewWidth / 2 - current.panX) / currentScale;
  const sceneY = size.height / 2 + (anchorY - viewHeight / 2 - current.panY) / currentScale;
  // 缩放后让同一场景点仍落在锚点处所需的 pan
  const panX = anchorX - viewWidth / 2 - (sceneX - size.width / 2) * targetScale;
  const panY = anchorY - viewHeight / 2 - (sceneY - size.height / 2) * targetScale;
  return clampViewPan({ zoom: targetZoom, panX, panY }, scene, viewport);
}

/**
 * 点击命中测试：把 `hotspotIndex` 条目按当前视图映射到视口，返回距视口点击点
 * 最近且在 `hitRadius`（CSS 像素，含边界）内的条目；重叠时优先距离更近者，
 * 等距时优先编号更大的（绘制在更上层）。`inCanvas === false` 的条目会被跳过。
 * 条目缺少 `pixel` 时若有 `center` 则用 `scene.transform` 推导。
 * 无命中返回 `null`。
 */
export function hitTestHotspots(viewportPoint, entries, scene, viewport, hitRadius = 16) {
  const clickX = finiteOr(viewportPoint?.x, NaN);
  const clickY = finiteOr(viewportPoint?.y, NaN);
  const radius = finiteOr(hitRadius, 16);
  if (!Number.isFinite(clickX) || !Number.isFinite(clickY) || !(radius > 0)) return null;
  const list = Array.isArray(entries) ? entries : [];
  const radiusSquared = radius * radius;
  let best = null;
  let bestDistanceSquared = Infinity;
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object' || entry.inCanvas === false) continue;
    let pixel = entry.pixel;
    const hasPixel = pixel !== null && typeof pixel === 'object'
      && Number.isFinite(pixel.x) && Number.isFinite(pixel.y);
    if (!hasPixel) {
      if (entry.center !== null && typeof entry.center === 'object') {
        const derived = mapWorldToScenePixel(entry.center, scene?.transform);
        pixel = Number.isFinite(derived.x) && Number.isFinite(derived.y) ? derived : null;
      } else {
        pixel = null;
      }
    }
    if (pixel === null) continue;
    const mapped = mapScenePointToViewport(pixel, scene, viewport);
    if (!Number.isFinite(mapped.x) || !Number.isFinite(mapped.y)) continue;
    const dx = mapped.x - clickX;
    const dy = mapped.y - clickY;
    const distanceSquared = dx * dx + dy * dy;
    if (distanceSquared > radiusSquared) continue;
    const marker = finiteOr(entry.marker, 0);
    const bestMarker = best === null ? 0 : finiteOr(best.marker, 0);
    const isBetter = best === null
      || distanceSquared < bestDistanceSquared - 1e-9
      || (Math.abs(distanceSquared - bestDistanceSquared) <= 1e-9 && marker > bestMarker);
    if (isBetter) {
      best = entry;
      bestDistanceSquared = distanceSquared;
    }
  }
  return best;
}

/**
 * 选取“好看”的网格步长（1/2/5 × 10^n），使 `span` 宽度内约有 8 条线。
 * 非正/非有限输入回退 1。
 */
export function niceGridStep(span) {
  const value = finiteOr(span, NaN);
  if (!(value > 0)) return 1;
  const rough = value / 8;
  const exponent = Math.floor(Math.log10(rough));
  const base = 10 ** exponent;
  const fraction = rough / base;
  const magnitude = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return magnitude * base;
}
