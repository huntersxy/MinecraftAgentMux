/**
 * Real-Time Interactive 3D Minecraft World Model Viewer (Three.js WebGL).
 *
 * Streams live voxel snapshots from `GET /api/drone/voxels` and renders a
 * manually rotatable, zoomable, pannable, cutaway-sliceable 3D voxel world
 * alongside live composite humanoid & entity markers.
 *
 * Strictly read-only WebUI visualizer; zero changes to AI tools or outputs.
 */

import * as THREE from './vendor/three/three.module.js';
import { OrbitControls } from './vendor/three/OrbitControls.js';
import { RoomEnvironment } from './vendor/three/RoomEnvironment.js';

const MAX_OPAQUE = 14000;
const MAX_WATER = 6000;
const MAX_FOLIAGE = 5000;
const MAX_EMISSIVE = 1000;

// Reusable scratch objects (zero GC in render/update loops)
const _mat4 = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3(1, 1, 1);
const _color = new THREE.Color();
const _pointer = new THREE.Vector2();
const _raycaster = new THREE.Raycaster();
const _targetGoal = new THREE.Vector3();
const _camGoal = new THREE.Vector3();

function detectSoftwareGl() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) ?? '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function hashColorRgb(name) {
  let h = 2166136261;
  for (let i = 0; i < name.length; i += 1) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return [
    78 + ((h >>> 0) % 125),
    78 + ((h >>> 8) % 125),
    78 + ((h >>> 16) % 125),
  ];
}

/**
 * Classifies a Minecraft block ID (vanilla or modded) into visual category &
 * authentic sRGB base tint.
 */
function classifyBlock(rawName) {
  const n = String(rawName ?? '').toLowerCase().replace(/^minecraft:/, '');
  if (n === 'water' || n === 'flowing_water' || n.includes('bubble_column')) {
    return { bucket: 'water', rgb: [42, 118, 214] };
  }
  if (n === 'lava' || n === 'flowing_lava') {
    return { bucket: 'emissive', rgb: [248, 112, 24] };
  }
  if (n.includes('torch') || n.includes('lantern') || n.includes('glowstone') || n.includes('shroomlight') || n === 'campfire' || n === 'soul_campfire' || n.includes('sea_lantern')) {
    return { bucket: 'emissive', rgb: [255, 212, 86] };
  }
  if (n.includes('glass')) {
    return { bucket: 'water', rgb: [182, 224, 244] };
  }
  if (n.includes('leaves')) {
    return { bucket: 'foliage', rgb: [56, 114, 52] };
  }
  if (n.includes('short_grass') || n.includes('tall_grass') || n.includes('fern') || n.includes('sprouts') || n.includes('seagrass') || n.includes('sapling') || n.includes('vine') || n.includes('kelp')) {
    return { bucket: 'foliage', rgb: [78, 148, 60] };
  }
  if (n === 'wheat' || n.includes('crop') || n.includes('sugar_cane') || n.includes('flower') || n.includes('poppy') || n.includes('dandelion') || n.includes('mushroom')) {
    const rgb = n.includes('poppy') ? [214, 56, 56]
      : n.includes('dandelion') || n === 'wheat' ? [224, 198, 72]
        : [108, 168, 78];
    return { bucket: 'foliage', rgb };
  }

  // Opaque terrain & structures
  if (n === 'grass_block' || n.endsWith(':peat_grass_block') || n.includes('grass_block')) {
    return { bucket: 'opaque', rgb: [98, 162, 70] };
  }
  if (n === 'podzol') return { bucket: 'opaque', rgb: [116, 82, 48] };
  if (n === 'dirt' || n === 'coarse_dirt' || n === 'rooted_dirt' || n.endsWith(':peat_dirt')) {
    return { bucket: 'opaque', rgb: [134, 96, 66] };
  }
  if (n === 'farmland') return { bucket: 'opaque', rgb: [86, 56, 34] };
  if (n === 'stone' || n === 'andesite' || n === 'diorite' || n === 'granite' || n.endsWith(':shale') || n.includes('deepslate')) {
    return { bucket: 'opaque', rgb: n.includes('deepslate') ? [82, 86, 94] : [132, 136, 142] };
  }
  if (n === 'cobblestone' || n === 'mossy_cobblestone') {
    return { bucket: 'opaque', rgb: n === 'mossy_cobblestone' ? [116, 138, 110] : [142, 144, 150] };
  }
  if (n.includes('coal_ore')) return { bucket: 'opaque', rgb: [76, 78, 84] };
  if (n.includes('iron_ore')) return { bucket: 'opaque', rgb: [164, 140, 122] };
  if (n.includes('gold_ore')) return { bucket: 'opaque', rgb: [214, 178, 66] };
  if (n.includes('diamond_ore')) return { bucket: 'opaque', rgb: [74, 212, 224] };
  if (n.includes('lapis_ore')) return { bucket: 'opaque', rgb: [58, 96, 198] };
  if (n.includes('redstone_ore')) return { bucket: 'opaque', rgb: [192, 62, 62] };
  if (n.includes('copper')) return { bucket: 'opaque', rgb: [98, 164, 146] };
  if (n.includes('zinc_ore')) return { bucket: 'opaque', rgb: [158, 178, 166] };
  if (n === 'sand' || n === 'sandstone') return { bucket: 'opaque', rgb: [218, 204, 146] };
  if (n === 'gravel') return { bucket: 'opaque', rgb: [142, 138, 136] };
  if (n === 'clay') return { bucket: 'opaque', rgb: [160, 168, 182] };
  if (n.includes('snow') || n.includes('ice')) return { bucket: 'opaque', rgb: n.includes('ice') ? [146, 196, 238] : [236, 242, 248] };
  if (n.includes('spruce_planks') || n.includes('dark_oak')) return { bucket: 'opaque', rgb: [118, 86, 52] };
  if (n.includes('pine_planks') || n.includes('birch_planks')) return { bucket: 'opaque', rgb: [188, 164, 114] };
  if (n.includes('planks') || n.includes('slab') || n.includes('stairs') || n.includes('fence') || n.includes('door')) {
    return { bucket: 'opaque', rgb: [166, 128, 82] };
  }
  if (n.includes('_log') || n.includes('_wood') || n.includes('stem')) {
    return { bucket: 'opaque', rgb: [108, 76, 46] };
  }
  if (n === 'chest' || n === 'trapped_chest' || n === 'barrel') {
    return { bucket: 'opaque', rgb: [188, 132, 48] };
  }
  if (n === 'crafting_table') return { bucket: 'opaque', rgb: [192, 140, 78] };
  if (n === 'furnace' || n === 'blast_furnace' || n === 'smoker') {
    return { bucket: 'opaque', rgb: [108, 110, 116] };
  }
  if (n.includes('bed')) return { bucket: 'opaque', rgb: [198, 66, 66] };
  if (n.includes('wool') || n.includes('banner')) return { bucket: 'opaque', rgb: [216, 142, 68] };
  return { bucket: 'opaque', rgb: hashColorRgb(n) };
}

/**
 * Generates a crisp 16x16 procedural pixel-art voxel texture with subtle bevel
 * border and pixel grain so individual Minecraft blocks stand out clearly.
 */
function createVoxelBlockTexture(renderer) {
  const size = 16;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    let seed = 1337;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const isEdge = x === 0 || y === 0 || x === size - 1 || y === size - 1;
        const isInnerRim = x === 1 || y === 1;
        let lum = 236 + Math.round((nextRand() - 0.5) * 24);
        if (isEdge) lum -= 24;
        else if (isInnerRim) lum += 8;
        const c = Math.max(180, Math.min(255, lum));
        ctx.fillStyle = `rgb(${c},${c},${c})`;
        ctx.fillRect(x, y, 1, 1);
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  tex.needsUpdate = true;
  return tex;
}

/**
 * Builds a composite 7-part procedural Minecraft humanoid character (grounded
 * bottom-center at local y = 0) with distinct limbs, chest armor accent, head
 * visor, and tactical ground ring.
 */
function buildCompositeHumanoid(kind) {
  const group = new THREE.Group();
  const isSelf = kind === 'self';
  const isHostile = kind === 'hostile';
  const isPlayer = kind === 'player';

  const bodyColor = isSelf ? 0x0ea5e9 : isPlayer ? 0x10b981 : isHostile ? 0xe11d48 : 0xf59e0b;
  const limbColor = isSelf ? 0x0f172a : isPlayer ? 0x134e4a : isHostile ? 0x4c0519 : 0x78350f;
  const headColor = isSelf ? 0xe2e8f0 : isPlayer ? 0xd1fae5 : isHostile ? 0xfda4af : 0xfef3c7;
  const visorColor = isSelf ? 0x22d3ee : isPlayer ? 0x34d399 : isHostile ? 0xff2a55 : 0xfbbf24;

  const matBody = new THREE.MeshStandardMaterial({ color: bodyColor, roughness: 0.35, metalness: 0.25 });
  const matLimb = new THREE.MeshStandardMaterial({ color: limbColor, roughness: 0.72, metalness: 0.08 });
  const matHead = new THREE.MeshStandardMaterial({ color: headColor, roughness: 0.45, metalness: 0.1 });
  const matVisor = new THREE.MeshStandardMaterial({
    color: visorColor,
    emissive: visorColor,
    emissiveIntensity: 0.65,
    roughness: 0.15,
    metalness: 0.6,
  });

  if (isSelf || isPlayer) {
    const legGeo = new THREE.BoxGeometry(0.22, 0.70, 0.22);
    const leftLeg = new THREE.Mesh(legGeo, matLimb);
    leftLeg.position.set(-0.12, 0.35, 0);
    const rightLeg = new THREE.Mesh(legGeo, matLimb);
    rightLeg.position.set(0.12, 0.35, 0);

    const torso = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.68, 0.24), matBody);
    torso.position.set(0, 1.04, 0);

    const chestAccent = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.18, 0.27), matVisor);
    chestAccent.position.set(0, 1.14, 0.01);

    const armGeo = new THREE.BoxGeometry(0.18, 0.64, 0.20);
    const leftArm = new THREE.Mesh(armGeo, matBody);
    leftArm.position.set(-0.33, 1.04, 0);
    const rightArm = new THREE.Mesh(armGeo, matBody);
    rightArm.position.set(0.33, 1.04, 0);

    const headPivot = new THREE.Group();
    headPivot.position.set(0, 1.38, 0);
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.44, 0.44), matHead);
    head.position.set(0, 0.22, 0);
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.12, 0.12), matVisor);
    visor.position.set(0, 0.24, 0.19);
    headPivot.add(head, visor);

    group.add(leftLeg, rightLeg, torso, chestAccent, leftArm, rightArm, headPivot);
    group.userData.headPivot = headPivot;
  } else {
    // Hostile or passive entity composite (4 parts)
    const legs = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.48, 0.32), matLimb);
    legs.position.set(0, 0.24, 0);
    const torso = new THREE.Mesh(new THREE.BoxGeometry(0.50, 0.64, 0.36), matBody);
    torso.position.set(0, 0.80, 0);
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.40, 0.42), matHead);
    head.position.set(0, 1.32, 0.04);
    const eyes = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.10, 0.10), matVisor);
    eyes.position.set(0, 1.34, 0.22);
    group.add(legs, torso, head, eyes);
  }

  // Tactical ground ring slightly above ground to prevent Z-fighting
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.42, 0.56, 24),
    new THREE.MeshBasicMaterial({
      color: visorColor,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: isSelf ? 0.85 : 0.6,
      depthWrite: false,
    }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.05;
  group.add(ring);

  // Sightline indicator for self agent
  if (isSelf) {
    const sightGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 1.62, 0.24),
      new THREE.Vector3(0, 1.62, 3.6),
    ]);
    const sightLine = new THREE.Line(
      sightGeo,
      new THREE.LineBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.78 }),
    );
    group.add(sightLine);
  }

  return group;
}

/**
 * Mounts an interactive real-time 3D Minecraft World Viewer inside `container`.
 */
export function createWorld3DViewer(options) {
  const {
    mountEl,
    summaryEl,
    hoverEl,
    stateEl,
    cutEnableEl,
    cutSliderEl,
    cutValEl,
    radiusSelectEl,
    followBtnEl,
    presetIsoBtnEl,
    presetTopBtnEl,
    presetLowBtnEl,
    resetBtnEl,
    refreshBtnEl,
    onVoxelMeta,
  } = options;

  if (!mountEl) return null;

  const isSoftwareGl = detectSoftwareGl();

  // Renderer
  const renderer = new THREE.WebGLRenderer({
    antialias: !isSoftwareGl,
    powerPreference: 'high-performance',
    alpha: false,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = !isSoftwareGl;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.className = 'world3d-canvas';
  renderer.domElement.setAttribute('aria-label', '实时可旋转 3D Minecraft 世界模型：左键拖动旋转，右键平移，滚轮缩放');
  mountEl.appendChild(renderer.domElement);

  // Older app-server processes can already expose the drone PNG endpoint
  // while predating the voxel JSON route. Keep the live view useful during a
  // rolling update by showing that same-session image until the voxel route
  // becomes available again.
  const fallbackImage = document.createElement('img');
  fallbackImage.className = 'world3d-fallback-image';
  fallbackImage.alt = '实时无人机世界视图';
  fallbackImage.hidden = true;
  fallbackImage.setAttribute('aria-hidden', 'true');
  mountEl.appendChild(fallbackImage);

  // Scene & Environment
  const scene = new THREE.Scene();
  const bgDay = new THREE.Color(0x0f1b2d);
  const bgNight = new THREE.Color(0x070b14);
  const bgDusk = new THREE.Color(0x1b1526);
  scene.background = bgNight.clone();
  scene.fog = new THREE.FogExp2(0x070b14, 0.014);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  pmrem.dispose();

  // Camera & OrbitControls
  const camera = new THREE.PerspectiveCamera(46, 1, 0.25, 240);
  camera.position.set(17, 15, 17);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = !isSoftwareGl;
  controls.dampingFactor = 0.08;
  controls.autoRotate = false;
  controls.minDistance = 4;
  controls.maxDistance = 80;
  controls.maxPolarAngle = Math.PI * 0.82;
  controls.target.set(0, 1, 0);

  // Warm/Cool 3-Point Studio + Outdoor Lighting Rig
  const hemiLight = new THREE.HemisphereLight(0x9bd0ff, 0x3b2f24, 0.95);
  hemiLight.position.set(0, 40, 0);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xfff1d6, 1.55);
  keyLight.position.set(22, 34, 18);
  if (!isSoftwareGl) {
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.width = 1024;
    keyLight.shadow.mapSize.height = 1024;
    keyLight.shadow.camera.near = 2;
    keyLight.shadow.camera.far = 96;
    const d = 24;
    keyLight.shadow.camera.left = -d;
    keyLight.shadow.camera.right = d;
    keyLight.shadow.camera.top = d;
    keyLight.shadow.camera.bottom = -d;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.025;
  }
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.42);
  rimLight.position.set(-20, 16, -22);
  scene.add(rimLight);

  // Procedural Block Textures & Shared InstancedMeshes
  const blockTex = createVoxelBlockTexture(renderer);

  const opaqueGeo = new THREE.BoxGeometry(1, 1, 1);
  const opaqueMat = new THREE.MeshStandardMaterial({
    map: blockTex,
    roughness: 0.78,
    metalness: 0.04,
  });
  const opaqueMesh = new THREE.InstancedMesh(opaqueGeo, opaqueMat, MAX_OPAQUE);
  opaqueMesh.count = 0;
  opaqueMesh.frustumCulled = false;
  opaqueMesh.castShadow = !isSoftwareGl;
  opaqueMesh.receiveShadow = !isSoftwareGl;
  scene.add(opaqueMesh);

  const waterGeo = new THREE.BoxGeometry(1, 0.88, 1);
  const waterMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.16,
    metalness: 0.12,
    transparent: true,
    opacity: 0.66,
    depthWrite: false,
  });
  const waterMesh = new THREE.InstancedMesh(waterGeo, waterMat, MAX_WATER);
  waterMesh.count = 0;
  waterMesh.frustumCulled = false;
  waterMesh.renderOrder = 2;
  scene.add(waterMesh);

  const foliageGeo = new THREE.BoxGeometry(0.84, 0.84, 0.84);
  const foliageMat = new THREE.MeshStandardMaterial({
    map: blockTex,
    roughness: 0.86,
    metalness: 0.0,
    transparent: true,
    opacity: 0.90,
  });
  const foliageMesh = new THREE.InstancedMesh(foliageGeo, foliageMat, MAX_FOLIAGE);
  foliageMesh.count = 0;
  foliageMesh.frustumCulled = false;
  scene.add(foliageMesh);

  const emissiveGeo = new THREE.BoxGeometry(0.36, 0.72, 0.36);
  const emissiveMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: 0xffb732,
    emissiveIntensity: 0.85,
    roughness: 0.3,
    metalness: 0.1,
  });
  const emissiveMesh = new THREE.InstancedMesh(emissiveGeo, emissiveMat, MAX_EMISSIVE);
  emissiveMesh.count = 0;
  emissiveMesh.frustumCulled = false;
  scene.add(emissiveMesh);

  // Subtle Aerospace Reference Grid under terrain slice
  const gridHelper = new THREE.GridHelper(36, 36, 0x06b6d4, 0x1e293b);
  gridHelper.position.y = -6.55;
  if (Array.isArray(gridHelper.material)) {
    for (const m of gridHelper.material) {
      m.transparent = true;
      m.opacity = 0.28;
    }
  } else {
    gridHelper.material.transparent = true;
    gridHelper.material.opacity = 0.28;
  }
  scene.add(gridHelper);

  // Hover Selection Wireframe Cube
  const hoverEdges = new THREE.EdgesGeometry(new THREE.BoxGeometry(1.03, 1.03, 1.03));
  const hoverBox = new THREE.LineSegments(
    hoverEdges,
    new THREE.LineBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.95 }),
  );
  hoverBox.visible = false;
  scene.add(hoverBox);

  // Dynamic Entities & Self Agent Group
  const selfGroup = buildCompositeHumanoid('self');
  selfGroup.visible = false;
  scene.add(selfGroup);

  const entitiesGroup = new THREE.Group();
  scene.add(entitiesGroup);

  // State
  let latestSnapshot = null;
  let opaqueRecords = []; // [{ x, y, z, name }] aligned with opaqueMesh instanceId
  let followAgent = true;
  let scanRadius = Number(radiusSelectEl?.value ?? 16) || 16;
  let cutawayEnabled = false;
  let cutawayY = 72;
  let cameraTransition = null; // { target: Vector3, pos: Vector3 }
  let destroyed = false;
  let pollTimer = null;
  let frameId = 0;
  let renderBusy = false;
  let renderDirty = false;
  let lastRenderTime = performance.now();
  let lastRaycastAt = 0;
  let fetching = false;
  let voxelApiUnavailable = false;
  let lastVoxelProbeAt = 0;

  // Software-WebGL fence pacing + On-Demand coalesced render loop
  function afterDraw(cb) {
    const gl = renderer.getContext();
    if (typeof gl.fenceSync !== 'function') {
      frameId = window.setTimeout(cb, 80);
      return;
    }
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const poll = () => {
      if (destroyed) return;
      const st = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
      if (st === gl.UNSIGNALED) {
        frameId = window.setTimeout(poll, 5);
      } else {
        if (sync) gl.deleteSync(sync);
        frameId = window.setTimeout(cb, 80);
      }
    };
    frameId = window.setTimeout(poll, 5);
  }

  function requestRender() {
    if (destroyed) return;
    if (renderBusy) {
      renderDirty = true;
      return;
    }
    renderBusy = true;
    frameId = requestAnimationFrame(() => {
      if (destroyed) return;
      renderDirty = false;
      const now = performance.now();
      const dt = Math.min(0.1, Math.max(0.001, (now - lastRenderTime) / 1000));
      lastRenderTime = now;

      let keepAnimating = false;
      if (cameraTransition) {
        if (isSoftwareGl) {
          camera.position.copy(cameraTransition.pos);
          controls.target.copy(cameraTransition.target);
          cameraTransition = null;
        } else {
          const factor = 1 - Math.exp(-8 * dt);
          camera.position.lerp(cameraTransition.pos, factor);
          controls.target.lerp(cameraTransition.target, factor);
          if (
            camera.position.distanceTo(cameraTransition.pos) < 0.08
            && controls.target.distanceTo(cameraTransition.target) < 0.08
          ) {
            camera.position.copy(cameraTransition.pos);
            controls.target.copy(cameraTransition.target);
            cameraTransition = null;
          } else {
            keepAnimating = true;
          }
        }
      }

      const dampingMoved = controls.update();
      if (dampingMoved && !isSoftwareGl) keepAnimating = true;

      renderer.render(scene, camera);

      const done = () => {
        renderBusy = false;
        if (!destroyed && (renderDirty || keepAnimating)) {
          requestRender();
        }
      };
      if (isSoftwareGl) afterDraw(done);
      else done();
    });
  }

  controls.addEventListener('change', () => requestRender());
  controls.addEventListener('start', () => {
    cameraTransition = null;
  });

  function resize() {
    if (destroyed) return;
    const rect = mountEl.getBoundingClientRect();
    const w = Math.max(10, Math.floor(rect.width));
    const h = Math.max(10, Math.floor(rect.height));
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    requestRender();
  }

  const resizeObserver = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => resize())
    : null;
  resizeObserver?.observe(mountEl);
  window.addEventListener('resize', resize);

  function setStatusOverlay(title, detail = '', show = false, hint = false) {
    if (!stateEl) return;
    stateEl.classList.toggle('is-hint', hint);
    stateEl.hidden = !show;
    if (!show) return;
    while (stateEl.firstChild) stateEl.removeChild(stateEl.firstChild);
    const t = document.createElement('p');
    t.className = 'map-state-title';
    t.textContent = title;
    stateEl.appendChild(t);
    if (detail) {
      const d = document.createElement('p');
      d.className = 'map-state-detail';
      d.textContent = detail;
      stateEl.appendChild(d);
    }
  }

  function showImageFallback(detail) {
    const query = new URLSearchParams({
      radius: String(scanRadius),
      yBelow: '8',
      yAbove: '12',
      mode: 'quad',
      width: '960',
      height: '640',
      label: 'LIVE',
      t: String(Date.now()),
    });
    fallbackImage.src = `/api/drone/image?${query.toString()}`;
    fallbackImage.hidden = false;
    setStatusOverlay(
      '3D 实时视图已接管',
      detail,
      true,
      true,
    );
  }

  function hideImageFallback() {
    fallbackImage.hidden = true;
    fallbackImage.removeAttribute('src');
    setStatusOverlay('', '', false);
  }

  function clearEntities() {
    while (entitiesGroup.children.length > 0) {
      const child = entitiesGroup.children[0];
      entitiesGroup.remove(child);
      child.traverse((obj) => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      });
    }
  }

  function applyAtmosphere(snap) {
    const tod = typeof snap?.timeOfDay === 'number' ? ((snap.timeOfDay % 24000) + 24000) % 24000 : null;
    const isDay = snap?.isDay ?? (tod !== null ? tod < 12000 : false);
    const isDusk = tod !== null && ((tod >= 11200 && tod <= 13200) || tod >= 22800);
    const bg = isDusk ? bgDusk : isDay ? bgDay : bgNight;
    scene.background.copy(bg);
    scene.fog.color.copy(bg);

    if (isDay) {
      keyLight.color.setHex(0xfff4dc);
      keyLight.intensity = 1.65;
      hemiLight.color.setHex(0xb3dcff);
      hemiLight.groundColor.setHex(0x4b3b2c);
      hemiLight.intensity = 1.05;
    } else if (isDusk) {
      keyLight.color.setHex(0xffb570);
      keyLight.intensity = 1.25;
      hemiLight.color.setHex(0x8874a8);
      hemiLight.groundColor.setHex(0x2d2432);
      hemiLight.intensity = 0.8;
    } else {
      keyLight.color.setHex(0x8ec5ff);
      keyLight.intensity = 1.05;
      hemiLight.color.setHex(0x5b7ea8);
      hemiLight.groundColor.setHex(0x1f2837);
      hemiLight.intensity = 0.82;
    }
  }

  function rebuildVoxels(snap) {
    if (!snap || !Array.isArray(snap.voxels)) return;
    const ox = snap.origin?.x ?? 0;
    const oy = snap.origin?.y ?? 64;
    const oz = snap.origin?.z ?? 0;
    const palette = Array.isArray(snap.palette) ? snap.palette : [];
    const classified = palette.map((name) => ({ name, ...classifyBlock(name) }));

    let cOpaque = 0;
    let cWater = 0;
    let cFoliage = 0;
    let cEmissive = 0;
    opaqueRecords = [];

    for (let i = 0; i < snap.voxels.length; i += 1) {
      const entry = snap.voxels[i];
      if (!Array.isArray(entry) || entry.length < 4) continue;
      const wx = entry[0];
      const wy = entry[1];
      const wz = entry[2];
      if (cutawayEnabled && wy > cutawayY) continue;

      const info = classified[entry[3]] ?? { name: 'unknown', bucket: 'opaque', rgb: [130, 130, 136] };
      const rx = wx - ox;
      const ry = wy - oy;
      const rz = wz - oz;

      // Subtle elevation brightness shading for crisp 3D depth perception
      const elevTint = Math.max(0.80, Math.min(1.12, 0.96 + ry * 0.014));
      _color.setRGB(
        Math.min(1, (info.rgb[0] / 255) * elevTint),
        Math.min(1, (info.rgb[1] / 255) * elevTint),
        Math.min(1, (info.rgb[2] / 255) * elevTint),
        THREE.SRGBColorSpace,
      );

      if (info.bucket === 'water' && cWater < MAX_WATER) {
        _pos.set(rx, ry - 0.06, rz);
        _scale.set(1, 1, 1);
        _mat4.compose(_pos, _quat, _scale);
        waterMesh.setMatrixAt(cWater, _mat4);
        waterMesh.setColorAt(cWater, _color);
        cWater += 1;
      } else if (info.bucket === 'foliage' && cFoliage < MAX_FOLIAGE) {
        _pos.set(rx, ry - 0.06, rz);
        _scale.set(1, 1, 1);
        _mat4.compose(_pos, _quat, _scale);
        foliageMesh.setMatrixAt(cFoliage, _mat4);
        foliageMesh.setColorAt(cFoliage, _color);
        cFoliage += 1;
      } else if (info.bucket === 'emissive' && cEmissive < MAX_EMISSIVE) {
        _pos.set(rx, ry - 0.12, rz);
        _scale.set(1, 1, 1);
        _mat4.compose(_pos, _quat, _scale);
        emissiveMesh.setMatrixAt(cEmissive, _mat4);
        emissiveMesh.setColorAt(cEmissive, _color);
        cEmissive += 1;
      } else if (cOpaque < MAX_OPAQUE) {
        _pos.set(rx, ry, rz);
        _scale.set(1, 1, 1);
        _mat4.compose(_pos, _quat, _scale);
        opaqueMesh.setMatrixAt(cOpaque, _mat4);
        opaqueMesh.setColorAt(cOpaque, _color);
        opaqueRecords.push({ x: wx, y: wy, z: wz, rx, ry, rz, name: info.name });
        cOpaque += 1;
      }
    }

    opaqueMesh.count = cOpaque;
    opaqueMesh.instanceMatrix.needsUpdate = true;
    if (opaqueMesh.instanceColor) opaqueMesh.instanceColor.needsUpdate = true;
    opaqueMesh.computeBoundingSphere();

    waterMesh.count = cWater;
    waterMesh.instanceMatrix.needsUpdate = true;
    if (waterMesh.instanceColor) waterMesh.instanceColor.needsUpdate = true;
    waterMesh.computeBoundingSphere();

    foliageMesh.count = cFoliage;
    foliageMesh.instanceMatrix.needsUpdate = true;
    if (foliageMesh.instanceColor) foliageMesh.instanceColor.needsUpdate = true;
    foliageMesh.computeBoundingSphere();

    emissiveMesh.count = cEmissive;
    emissiveMesh.instanceMatrix.needsUpdate = true;
    if (emissiveMesh.instanceColor) emissiveMesh.instanceColor.needsUpdate = true;
    emissiveMesh.computeBoundingSphere();

    // Anchor subtle tactical grid just below yMin
    const gridY = (typeof snap.yMin === 'number' ? snap.yMin - oy : -8) - 0.55;
    gridHelper.position.y = gridY;

    // Update Self Humanoid Position & Orientation
    const self = snap.self;
    if (self) {
      selfGroup.visible = true;
      selfGroup.position.set(self.x - ox, self.y - oy - 0.5, self.z - oz);
      // Minecraft yaw 0 = +Z (South), 90 = -X (West), 180 = -Z (North), 270 = +X (East)
      const yawRad = -((self.yawDeg ?? 0) * Math.PI) / 180;
      selfGroup.rotation.y = yawRad;
      if (selfGroup.userData.headPivot) {
        const pitchRad = THREE.MathUtils.clamp(((self.pitchDeg ?? 0) * Math.PI) / 180, -1.2, 1.2);
        selfGroup.userData.headPivot.rotation.x = pitchRad;
      }
      if (followAgent && !cameraTransition) {
        controls.target.set(self.x - ox, self.y - oy + 0.6, self.z - oz);
      }
    } else {
      selfGroup.visible = false;
    }

    // Update Nearby Entities (players, hostiles, passives)
    clearEntities();
    const entities = Array.isArray(snap.entities) ? snap.entities : [];
    let hostileCount = 0;
    for (const ent of entities.slice(0, 48)) {
      if (ent.isHostile) hostileCount += 1;
      const kind = ent.isPlayer ? 'player' : ent.isHostile ? 'hostile' : 'passive';
      const meshGroup = buildCompositeHumanoid(kind);
      meshGroup.position.set(ent.x - ox, ent.y - oy - 0.5, ent.z - oz);
      if (typeof ent.yawDeg === 'number') {
        meshGroup.rotation.y = -((ent.yawDeg * Math.PI) / 180);
      }
      entitiesGroup.add(meshGroup);
    }

    applyAtmosphere(snap);

    const totalRendered = cOpaque + cWater + cFoliage + cEmissive;
    if (summaryEl) {
      summaryEl.textContent = `体素 ${totalRendered.toLocaleString('en-US')} · 实体 ${entities.length} · 敌对 ${hostileCount} · R=${snap.radius ?? scanRadius}`;
    }
    if (typeof onVoxelMeta === 'function') {
      onVoxelMeta({ totalRendered, entities: entities.length, hostileCount, snap });
    }
    requestRender();
  }

  function syncCutawayRange(snap) {
    if (!cutSliderEl || !snap) return;
    const minY = typeof snap.yMin === 'number' ? snap.yMin : 40;
    const maxY = typeof snap.yMax === 'number' ? snap.yMax : 100;
    cutSliderEl.min = String(minY);
    cutSliderEl.max = String(maxY);
    if (!cutawayEnabled) {
      cutawayY = Math.round((snap.origin?.y ?? (minY + maxY) / 2) + 2);
      cutSliderEl.value = String(THREE.MathUtils.clamp(cutawayY, minY, maxY));
    }
    if (cutValEl) {
      cutValEl.textContent = cutawayEnabled ? `Y≤${cutawayY}` : '关闭';
    }
  }

  async function fetchLiveVoxels() {
    if (destroyed || fetching) return;
    const now = Date.now();
    if (voxelApiUnavailable && now - lastVoxelProbeAt < 10_000) {
      showImageFallback('服务端正在加载体素接口，当前显示同一会话的实时无人机画面');
      return;
    }
    lastVoxelProbeAt = now;
    fetching = true;
    try {
      const qs = new URLSearchParams({
        radius: String(scanRadius),
        yBelow: '8',
        yAbove: '12',
      });
      const res = await fetch(`/api/drone/voxels?${qs.toString()}`, {
        headers: { accept: 'application/json' },
      });
      const data = await res.json().catch(() => null);
      if (res.status === 404 && data?.error?.message === 'Drone route not found') {
        voxelApiUnavailable = true;
        showImageFallback('服务端尚未加载体素接口，实时画面已自动接管，接口恢复后会自动切回可旋转体素视图');
        return;
      }
      if (!res.ok || !data?.ok || !data?.snapshot) {
        setStatusOverlay(
          '3D 实时世界待命',
          data?.error?.message ?? '连接游戏会话后自动加载可旋转 3D 体素世界',
          true,
        );
        return;
      }
      voxelApiUnavailable = false;
      const isFirst = latestSnapshot === null;
      latestSnapshot = data.snapshot;
      hideImageFallback();
      syncCutawayRange(latestSnapshot);
      rebuildVoxels(latestSnapshot);
      if (isFirst) {
        setCameraPreset('iso', true);
      }
    } catch {
      if (!latestSnapshot) {
        showImageFallback('体素接口暂时无响应，正在自动重试实时画面');
      }
    } finally {
      fetching = false;
    }
  }

  function setCameraPreset(preset, immediate = false) {
    const cx = selfGroup.visible ? selfGroup.position.x : 0;
    const cy = selfGroup.visible ? selfGroup.position.y + 1.1 : 0;
    const cz = selfGroup.visible ? selfGroup.position.z : 0;
    const dist = Math.max(19, scanRadius * 1.55);

    _targetGoal.set(cx, cy, cz);
    if (preset === 'top') {
      _camGoal.set(cx + 0.01, cy + dist * 1.45, cz + 2.5);
    } else if (preset === 'low') {
      _camGoal.set(cx + dist * 0.82, cy + dist * 0.34, cz + dist * 0.82);
    } else {
      // Aerospace isometric 3/4 view with elevated wide island framing
      _camGoal.set(cx + dist * 0.94, cy + dist * 0.92, cz + dist * 0.94);
    }

    if (immediate || isSoftwareGl) {
      controls.target.copy(_targetGoal);
      camera.position.copy(_camGoal);
      cameraTransition = null;
      controls.update();
    } else {
      cameraTransition = {
        target: _targetGoal.clone(),
        pos: _camGoal.clone(),
      };
    }
    requestRender();
  }

  // Hover block raycasting (throttled)
  function onPointerMove(event) {
    if (destroyed || opaqueMesh.count === 0) return;
    const now = performance.now();
    if (now - lastRaycastAt < 65) return;
    lastRaycastAt = now;

    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return;
    _pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    _pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    _raycaster.setFromCamera(_pointer, camera);
    const hits = _raycaster.intersectObject(opaqueMesh, false);
    if (hits.length > 0 && typeof hits[0].instanceId === 'number') {
      const rec = opaqueRecords[hits[0].instanceId];
      if (rec) {
        hoverBox.position.set(rec.rx, rec.ry, rec.rz);
        hoverBox.visible = true;
        if (hoverEl) {
          hoverEl.textContent = `${rec.name.replace(/^minecraft:/, '')} · (${rec.x}, ${rec.y}, ${rec.z})`;
        }
        requestRender();
        return;
      }
    }
    if (hoverBox.visible) {
      hoverBox.visible = false;
      if (hoverEl) hoverEl.textContent = '左键旋转 · 右键平移 · 滚轮缩放';
      requestRender();
    }
  }

  function onPointerLeave() {
    if (hoverBox.visible) {
      hoverBox.visible = false;
      if (hoverEl) hoverEl.textContent = '左键旋转 · 右键平移 · 滚轮缩放';
      requestRender();
    }
  }

  renderer.domElement.addEventListener('pointermove', onPointerMove);
  renderer.domElement.addEventListener('pointerleave', onPointerLeave);

  // Wire UI controls
  if (followBtnEl) {
    const syncFollowBtn = () => {
      followBtnEl.classList.toggle('is-active', followAgent);
      followBtnEl.setAttribute('aria-pressed', String(followAgent));
    };
    syncFollowBtn();
    followBtnEl.addEventListener('click', () => {
      followAgent = !followAgent;
      syncFollowBtn();
      if (followAgent && latestSnapshot) {
        setCameraPreset('iso');
      }
    });
  }

  presetIsoBtnEl?.addEventListener('click', () => setCameraPreset('iso'));
  presetTopBtnEl?.addEventListener('click', () => setCameraPreset('top'));
  presetLowBtnEl?.addEventListener('click', () => setCameraPreset('low'));
  resetBtnEl?.addEventListener('click', () => {
    followAgent = true;
    followBtnEl?.classList.add('is-active');
    setCameraPreset('iso');
  });
  refreshBtnEl?.addEventListener('click', () => void fetchLiveVoxels());

  if (radiusSelectEl) {
    radiusSelectEl.addEventListener('change', () => {
      const v = Number(radiusSelectEl.value);
      if (Number.isFinite(v) && v >= 8 && v <= 24) {
        scanRadius = v;
        void fetchLiveVoxels();
      }
    });
  }

  if (cutEnableEl && cutSliderEl) {
    const syncCut = () => {
      cutawayEnabled = Boolean(cutEnableEl.checked);
      cutSliderEl.disabled = !cutawayEnabled;
      cutawayY = Number(cutSliderEl.value) || cutawayY;
      if (cutValEl) cutValEl.textContent = cutawayEnabled ? `Y≤${cutawayY}` : '关闭';
      if (latestSnapshot) rebuildVoxels(latestSnapshot);
    };
    cutEnableEl.addEventListener('change', syncCut);
    cutSliderEl.addEventListener('input', syncCut);
  }

  // Initial mount & live polling
  setStatusOverlay('正在加载 3D 实时世界…', '从服务端同步体素网格与实体位置', true);
  resize();
  void fetchLiveVoxels();

  let pollMs = 2000;
  function schedulePoll(ms) {
    pollMs = ms;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (pollMs > 0) {
      pollTimer = setInterval(() => {
        if (!document.hidden && mountEl.offsetParent !== null) {
          void fetchLiveVoxels();
        }
      }, pollMs);
    }
  }
  schedulePoll(2000);

  return {
    refresh: () => void fetchLiveVoxels(),
    resize,
    setPollInterval: (ms) => schedulePoll(ms),
    setPreset: (p) => setCameraPreset(p),
    destroy() {
      destroyed = true;
      if (pollTimer) clearInterval(pollTimer);
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      resizeObserver?.disconnect();
      window.removeEventListener('resize', resize);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerleave', onPointerLeave);
      clearEntities();
      fallbackImage.remove();
      opaqueGeo.dispose();
      opaqueMat.dispose();
      waterGeo.dispose();
      waterMat.dispose();
      foliageGeo.dispose();
      foliageMat.dispose();
      emissiveGeo.dispose();
      emissiveMat.dispose();
      hoverEdges.dispose();
      blockTex.dispose();
      envTex.dispose();
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === mountEl) {
        mountEl.removeChild(renderer.domElement);
      }
    },
  };
}
