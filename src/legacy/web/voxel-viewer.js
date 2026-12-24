/**
 * Self-contained WebGL 3D Third-Person Minecraft Voxel Viewport.
 * Zero external CDN dependencies — runs at 60fps directly from `minecraft-agent-mux`.
 *
 * Features:
 *  - Surface-culled opaque + alpha-blended voxel meshing with procedural 16x16 pixel shading
 *  - Per-face Minecraft block colors (grass, logs, ores, chests, furnaces, water, lava, modded fallback)
 *  - Articulated 3D Bot avatar rotated by live yawDeg/pitchDeg + walk animation
 *  - 3D Entities (players, hostiles, passives, items), active pathfinder trail & Home beacon
 *  - Smooth Third-Person Follow / Free Orbit / Top-Down camera modes with drag & wheel zoom
 *  - 2D crisp projected nametags & compass HUD overlay
 *  - Built-in offline demo diorama when disconnected
 */

const VERT_SRC = `
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec4 aColor;
attribute vec2 aUv;

uniform mat4 uViewProj;

varying vec3 vNormal;
varying vec4 vColor;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  vNormal = aNormal;
  vColor = aColor;
  vUv = aUv;
  vWorldPos = aPos;
  gl_Position = uViewProj * vec4(aPos, 1.0);
}
`;

const FRAG_SRC = `
precision mediump float;

varying vec3 vNormal;
varying vec4 vColor;
varying vec2 vUv;
varying vec3 vWorldPos;

uniform vec3 uCamPos;
uniform vec3 uFocusPos;
uniform float uBotFeetY;
uniform float uPass;       // 0=opaque clear, 1=smart-cutaway ghost, 2=dynamic solid, 3=natural trans, 4=all translucent
uniform float uSmartCut;   // 1.0=smart transparency on, 0.0=off
uniform float uXrayAlpha;  // alpha for all-translucent mode
uniform vec3 uFogColor;
uniform float uFogStart;
uniform float uFogEnd;
uniform float uSunlight;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float computeOcclusion(vec3 p) {
  if (uSmartCut < 0.5) return 0.0;
  // Preserve floor strictly under the bot's feet when camera is above the bot
  if (p.y <= uBotFeetY + 0.06 && uCamPos.y >= uBotFeetY + 0.3) return 0.0;
  vec3 seg = uFocusPos - uCamPos;
  float segLen = length(seg);
  if (segLen < 0.8) return 0.0;
  vec3 dir = seg / segLen;
  vec3 rel = p - uCamPos;
  float proj = dot(rel, dir);
  if (proj <= 0.15 || proj >= segLen - 0.45) return 0.0;
  float t = clamp(proj / segLen, 0.0, 1.0);
  float perp = length(rel - dir * proj);
  float radius = mix(2.25, 1.25, t);
  float radial = 1.0 - smoothstep(radius * 0.52, radius, perp);
  float endFade = smoothstep(segLen - 0.45, segLen - 1.15, proj);
  return radial * endFade;
}

void main() {
  float occ = (uPass > 1.5 && uPass < 2.5) ? 0.0 : computeOcclusion(vWorldPos);

  // Pass 0: opaque terrain excluding smart-cutaway occluding fragments
  if (uPass < 0.5 && occ > 0.08) discard;
  // Pass 1: smart-cutaway ghost overlay (only occluding fragments)
  if (uPass > 0.5 && uPass < 1.5 && occ <= 0.08) discard;

  // Minecraft-style directional + hemisphere lighting
  vec3 sunDir = normalize(vec3(0.45, 0.82, 0.35));
  float ndl = max(dot(vNormal, sunDir), 0.0);
  float hemi = mix(0.55, 1.05, vNormal.y * 0.5 + 0.5);
  // Subtle distinct shade per cardinal face so block edges pop clearly
  float faceShade = abs(vNormal.y) > 0.5
    ? (vNormal.y > 0.0 ? 1.0 : 0.62)
    : (abs(vNormal.x) > 0.5 ? 0.84 : 0.91);
  float light = clamp((0.36 + 0.52 * ndl * uSunlight) * hemi * faceShade, 0.25, 1.18);

  // Procedural 16x16 pixel-art grain + soft block edge accent
  vec2 cell = floor(vUv * 16.0);
  float grain = (hash21(cell + floor(vWorldPos.xz * 0.5)) - 0.5) * 0.085;
  vec2 edgeDist = min(vUv, 1.0 - vUv);
  float minEdge = min(edgeDist.x, edgeDist.y);
  float border = smoothstep(0.0, 0.045, minEdge);
  float edgeTint = mix(0.92, 1.0, border);

  vec3 col = vColor.rgb * light * (1.0 + grain) * edgeTint;

  // Distance fog
  float dist = length(vWorldPos - uCamPos);
  float fogF = clamp((dist - uFogStart) / max(uFogEnd - uFogStart, 1.0), 0.0, 1.0);
  col = mix(col, uFogColor, fogF * 0.82);

  float alpha = vColor.a;
  float edgeBoost = (1.0 - smoothstep(0.0, 0.05, minEdge)) * 0.14;
  if (uPass > 0.5 && uPass < 1.5) {
    // Smart cutaway ghost glass look
    alpha = clamp(mix(0.36, 0.15, occ) + edgeBoost, 0.12, 0.48);
    col = mix(col, vec3(0.62, 0.82, 0.98), 0.16);
  } else if (uPass > 2.5 && uPass < 3.5) {
    // Natural transparent blocks (water/leaves/glass) also yield gently when occluding sightline
    if (occ > 0.08) alpha = min(alpha, mix(alpha, 0.18, occ));
  } else if (uPass > 3.5) {
    // All-translucent mode: every terrain block becomes readable glass with subtle edge outlines
    float baseA = min(alpha, uXrayAlpha);
    alpha = clamp(baseA + edgeBoost, 0.12, 0.52);
    if (occ > 0.08) alpha = min(alpha, 0.20 + edgeBoost * 0.5);
  }

  gl_FragColor = vec4(col, alpha);
}
`;

/* ------------------------------- Mat4 Math -------------------------------- */

function mat4Perspective(fovyRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovyRad / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function mat4LookAt(eye, target, up) {
  let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len; zy /= len; zz /= len;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  len = Math.hypot(xx, xy, xz) || 1;
  xx /= len; xy /= len; xz /= len;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  return new Float32Array([
    xx, yx, zx, 0,
    xy, yy, zy, 0,
    xz, yz, zz, 0,
    -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
    -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
    -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
    1,
  ]);
}

function mat4Mul(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function projectPoint(m, x, y, z, width, height) {
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
  const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
  const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
  const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  if (cw <= 0.05) return null;
  const ndcX = cx / cw;
  const ndcY = cy / cw;
  const ndcZ = cz / cw;
  if (ndcZ < -1 || ndcZ > 1 || ndcX < -1.1 || ndcX > 1.1 || ndcY < -1.1 || ndcY > 1.1) return null;
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (1 - (ndcY * 0.5 + 0.5)) * height,
    depth: cw,
  };
}

/* ----------------------------- Block Styling ------------------------------ */

function hex(h, a = 1) {
  return [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255, a];
}

const EXACT_STYLES = {
  grass_block: { top: hex(0x5da844), side: hex(0x7c6143), bottom: hex(0x866043) },
  podzol: { top: hex(0x6b4d2a), side: hex(0x7c5a37), bottom: hex(0x866043) },
  mycelium: { top: hex(0x7c6f7e), side: hex(0x7a6258), bottom: hex(0x866043) },
  dirt: { all: hex(0x866043) },
  coarse_dirt: { all: hex(0x765339) },
  rooted_dirt: { all: hex(0x8a654a) },
  farmland: { top: hex(0x593a22), side: hex(0x866043), bottom: hex(0x866043), shape: 'slab_high' },
  dirt_path: { top: hex(0x9b824e), side: hex(0x866043), bottom: hex(0x866043), shape: 'slab_high' },
  mud: { all: hex(0x3c383b) },
  clay: { all: hex(0x9ea4b0) },
  stone: { all: hex(0x7e7e7e) },
  smooth_stone: { all: hex(0x9c9c9c) },
  cobblestone: { all: hex(0x6e6e6e) },
  mossy_cobblestone: { all: hex(0x5e7255) },
  deepslate: { all: hex(0x4b4b52) },
  cobbled_deepslate: { all: hex(0x47474e) },
  bedrock: { all: hex(0x2d2d30) },
  granite: { all: hex(0x9a6a58) },
  diorite: { all: hex(0xc6c6c8) },
  andesite: { all: hex(0x88888a) },
  tuff: { all: hex(0x6c6e67) },
  calcite: { all: hex(0xdfe0dc) },
  dripstone_block: { all: hex(0x846c5e) },
  sand: { all: hex(0xdccfa1) },
  red_sand: { all: hex(0xb8642d) },
  sandstone: { top: hex(0xdfd3a8), side: hex(0xd6c794), bottom: hex(0xcab983) },
  gravel: { all: hex(0x837f7e) },
  snow_block: { all: hex(0xf0f6f8) },
  snow: { all: hex(0xf0f6f8), shape: 'carpet' },
  powder_snow: { all: hex(0xeaf4f7) },
  ice: { all: hex(0x8cb8f5, 0.72), transparent: true },
  packed_ice: { all: hex(0x85b0ea) },
  blue_ice: { all: hex(0x74a7f7) },
  water: { all: hex(0x2f74d0, 0.68), transparent: true, shape: 'fluid' },
  lava: { all: hex(0xf06518, 0.94), transparent: true, shape: 'fluid', emissive: true },
  obsidian: { all: hex(0x1f162b) },
  crying_obsidian: { all: hex(0x3a1c5c) },
  netherrack: { all: hex(0x6d2b2b) },
  nether_bricks: { all: hex(0x32191d) },
  soul_sand: { all: hex(0x513e32) },
  soul_soil: { all: hex(0x4c3a2e) },
  basalt: { top: hex(0x55555a), side: hex(0x46464c), bottom: hex(0x55555a) },
  blackstone: { all: hex(0x2d2830) },
  glowstone: { all: hex(0xf2cf72), emissive: true },
  end_stone: { all: hex(0xdbe0a2) },
  // Ores
  coal_ore: { all: hex(0x4c4c4f) },
  deepslate_coal_ore: { all: hex(0x34343a) },
  iron_ore: { all: hex(0x9a8576) },
  deepslate_iron_ore: { all: hex(0x6e5f56) },
  copper_ore: { all: hex(0x887462) },
  deepslate_copper_ore: { all: hex(0x5e544c) },
  gold_ore: { all: hex(0xc5a846) },
  deepslate_gold_ore: { all: hex(0x9a8336) },
  nether_gold_ore: { all: hex(0x965734) },
  diamond_ore: { all: hex(0x54b5bd) },
  deepslate_diamond_ore: { all: hex(0x3d8892) },
  emerald_ore: { all: hex(0x43a862) },
  deepslate_emerald_ore: { all: hex(0x317f4b) },
  redstone_ore: { all: hex(0xa24c4c) },
  deepslate_redstone_ore: { all: hex(0x7a373a) },
  lapis_ore: { all: hex(0x425ea6) },
  deepslate_lapis_ore: { all: hex(0x30477d) },
  nether_quartz_ore: { all: hex(0x986b66) },
  ancient_debris: { all: hex(0x634942) },
  // Workstations & storage
  crafting_table: { top: hex(0xa87645), side: hex(0x84552f), bottom: hex(0x9c7246) },
  furnace: { top: hex(0x6f6f6f), side: hex(0x565656), bottom: hex(0x6f6f6f) },
  blast_furnace: { top: hex(0x58585d), side: hex(0x45454a), bottom: hex(0x58585d) },
  smoker: { top: hex(0x685a49), side: hex(0x544a3f), bottom: hex(0x685a49) },
  chest: { top: hex(0xae7c37), side: hex(0x98692c), bottom: hex(0x885c25), shape: 'chest' },
  trapped_chest: { top: hex(0xb37435), side: hex(0x98612b), bottom: hex(0x885c25), shape: 'chest' },
  ender_chest: { all: hex(0x283a3c), shape: 'chest' },
  barrel: { top: hex(0x8b6940), side: hex(0x745431), bottom: hex(0x8b6940) },
  bookshelf: { top: hex(0xa68352), side: hex(0x7a5738), bottom: hex(0xa68352) },
  anvil: { all: hex(0x49494c), shape: 'chest' },
  enchanting_table: { top: hex(0x823440), side: hex(0x271d36), bottom: hex(0x1f162b), shape: 'slab' },
  torch: { all: hex(0xffcb4d), shape: 'torch', transparent: true, emissive: true },
  wall_torch: { all: hex(0xffcb4d), shape: 'torch', transparent: true, emissive: true },
  soul_torch: { all: hex(0x4ce2f0), shape: 'torch', transparent: true, emissive: true },
  lantern: { all: hex(0xf5b841), shape: 'lantern', transparent: true, emissive: true },
  soul_lantern: { all: hex(0x4cdaf0), shape: 'lantern', transparent: true, emissive: true },
  campfire: { all: hex(0xe87b24), shape: 'slab', transparent: true },
  cactus: { all: hex(0x4b8736), shape: 'chest' },
  pumpkin: { top: hex(0xc77722), side: hex(0xd17c1e), bottom: hex(0xc77722) },
  melon: { top: hex(0x6c9c2c), side: hex(0x7cb032), bottom: hex(0x6c9c2c) },
  hay_block: { top: hex(0xc49c33), side: hex(0xb38a27), bottom: hex(0xc49c33) },
  bricks: { all: hex(0x985144) },
  stone_bricks: { all: hex(0x78787a) },
  mossy_stone_bricks: { all: hex(0x677761) },
  cracked_stone_bricks: { all: hex(0x6e6e70) },
  iron_block: { all: hex(0xd8d8d8) },
  gold_block: { all: hex(0xf6cf3e) },
  diamond_block: { all: hex(0x5ce0d6) },
  emerald_block: { all: hex(0x3ad16c) },
  coal_block: { all: hex(0x1e1e21) },
  copper_block: { all: hex(0xc06d4f) },
  redstone_block: { all: hex(0xb52420) },
  lapis_block: { all: hex(0x2854a8) },
  moss_block: { all: hex(0x5b7a32) },
  short_grass: { all: hex(0x5ea342, 0.9), shape: 'plant', transparent: true },
  tall_grass: { all: hex(0x5ea342, 0.9), shape: 'plant', transparent: true },
  fern: { all: hex(0x4d8e39, 0.9), shape: 'plant', transparent: true },
  wheat: { all: hex(0xc8b244, 0.95), shape: 'plant', transparent: true },
  sugar_cane: { all: hex(0x7cc255, 0.95), shape: 'plant', transparent: true },
  bamboo: { all: hex(0x6ea834), shape: 'torch', transparent: true },
};

const DYE_HEX = {
  white: 0xe9ecec, orange: 0xf07613, magenta: 0xbd44b3, light_blue: 0x3aa8da,
  yellow: 0xf8c627, lime: 0x70b919, pink: 0xed8dac, gray: 0x474f52,
  light_gray: 0x9d9d97, cyan: 0x158991, purple: 0x792aac, blue: 0x35399d,
  brown: 0x724728, green: 0x546d1b, red: 0xa12722, black: 0x1e1e24,
};

const WOOD_HEX = {
  oak: [0xa68352, 0x6c5334],
  spruce: [0x6e5130, 0x3d2917],
  birch: [0xc9ba83, 0xd8d5cb],
  jungle: [0xa67753, 0x594524],
  acacia: [0xab5c33, 0x676157],
  dark_oak: [0x462e19, 0x3b2c1a],
  mangrove: [0x783631, 0x524234],
  cherry: [0xe3b1b8, 0x3d242a],
  bamboo: [0xc4ae4b, 0x8ea63c],
  crimson: [0x683047, 0x5d1d34],
  warped: [0x2b6e68, 0x2a5458],
};

const styleCache = new Map();

function hashColor(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const r = 0.35 + ((h & 0xff) / 255) * 0.45;
  const g = 0.35 + (((h >> 8) & 0xff) / 255) * 0.45;
  const b = 0.35 + (((h >> 16) & 0xff) / 255) * 0.45;
  return [r, g, b, 1];
}

function getBlockStyle(rawName) {
  const name = String(rawName || 'stone').toLowerCase().replace(/^minecraft:/, '');
  if (styleCache.has(name)) return styleCache.get(name);

  let style = EXACT_STYLES[name] || null;

  if (!style) {
    // Wood variants (logs, planks, slabs, stairs, fences, doors)
    for (const [wood, [plankH, barkH]] of Object.entries(WOOD_HEX)) {
      if (name.startsWith(`${wood}_`)) {
        if (name.endsWith('_log') || name.endsWith('_stem')) {
          style = { top: hex(plankH), side: hex(barkH), bottom: hex(plankH) };
        } else if (name.endsWith('_leaves')) {
          const leafColor = wood === 'cherry' ? 0xf2a7c1 : wood === 'spruce' ? 0x39623d : wood === 'birch' ? 0x6c9c48 : 0x4c8c34;
          style = { all: hex(leafColor, 0.88), transparent: true };
        } else if (name.endsWith('_slab')) {
          style = { all: hex(plankH), shape: 'slab', transparent: true };
        } else if (name.endsWith('_fence') || name.endsWith('_fence_gate')) {
          style = { all: hex(plankH), shape: 'fence', transparent: true };
        } else if (name.endsWith('_door') || name.endsWith('_trapdoor')) {
          style = { all: hex(plankH), shape: 'slab', transparent: true };
        } else {
          style = { all: hex(plankH) };
        }
        break;
      }
    }
  }

  if (!style) {
    // Dyed blocks (wool, concrete, terracotta, stained_glass, bed, carpet, shulker_box)
    for (const [dye, cHex] of Object.entries(DYE_HEX)) {
      if (name.startsWith(`${dye}_`)) {
        if (name.includes('glass')) {
          style = { all: hex(cHex, 0.45), transparent: true };
        } else if (name.endsWith('_bed')) {
          style = { top: hex(cHex), side: hex(0xa68352), bottom: hex(0x8a6940), shape: 'slab', transparent: true };
        } else if (name.endsWith('_carpet')) {
          style = { all: hex(cHex), shape: 'carpet', transparent: true };
        } else if (name.endsWith('_shulker_box')) {
          style = { all: hex(cHex), shape: 'chest' };
        } else {
          style = { all: hex(cHex) };
        }
        break;
      }
    }
  }

  if (!style) {
    if (name.includes('glass')) style = { all: hex(0xc9e8f5, 0.42), transparent: true };
    else if (name.includes('leaves')) style = { all: hex(0x4d8e36, 0.88), transparent: true };
    else if (name.includes('water')) style = { all: hex(0x2f74d0, 0.68), transparent: true, shape: 'fluid' };
    else if (name.includes('lava')) style = { all: hex(0xf06518, 0.94), transparent: true, shape: 'fluid' };
    else if (name.includes('log') || name.includes('wood')) style = { top: hex(0xa68352), side: hex(0x6c5334), bottom: hex(0xa68352) };
    else if (name.includes('planks')) style = { all: hex(0xa68352) };
    else if (name.includes('slab')) style = { all: hex(0x848486), shape: 'slab', transparent: true };
    else if (name.includes('stairs')) style = { all: hex(0x848486) };
    else if (name.includes('fence') || name.includes('wall')) style = { all: hex(0x7e7e80), shape: 'fence', transparent: true };
    else if (name.includes('torch')) style = { all: hex(0xffcb4d), shape: 'torch', transparent: true };
    else if (name.includes('flower') || name.includes('poppy') || name.includes('tulip') || name.includes('dandelion') || name.includes('sapling')) {
      style = { all: name.includes('dandelion') ? hex(0xf5d638) : hex(0xe04854), shape: 'plant', transparent: true };
    } else if (name.includes('ore')) style = { all: hashColor(name) };
    else style = { all: hashColor(name) };
  }

  styleCache.set(name, style);
  return style;
}

function faceColor(style, faceDir) {
  if (faceDir === 'py') return style.top || style.all;
  if (faceDir === 'ny') return style.bottom || style.all;
  return style.side || style.all;
}

/* ----------------------------- Mesh Builder ------------------------------- */

// 12 floats per vertex: pos(3), normal(3), color(4), uv(2)
function pushQuad(arr, v0, v1, v2, v3, n, col) {
  const pushV = (v, u, w) => {
    arr.push(v[0], v[1], v[2], n[0], n[1], n[2], col[0], col[1], col[2], col[3], u, w);
  };
  pushV(v0, 0, 0); pushV(v1, 1, 0); pushV(v2, 1, 1);
  pushV(v0, 0, 0); pushV(v2, 1, 1); pushV(v3, 0, 1);
}

function pushBox(arr, x0, y0, z0, x1, y1, z1, style, mask = 63) {
  // mask bits: 1=+x, 2=-x, 4=+y, 8=-y, 16=+z, 32=-z
  if (mask & 1) {
    pushQuad(arr, [x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0], faceColor(style, 'px'));
  }
  if (mask & 2) {
    pushQuad(arr, [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], faceColor(style, 'nx'));
  }
  if (mask & 4) {
    pushQuad(arr, [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], faceColor(style, 'py'));
  }
  if (mask & 8) {
    pushQuad(arr, [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], faceColor(style, 'ny'));
  }
  if (mask & 16) {
    pushQuad(arr, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], faceColor(style, 'pz'));
  }
  if (mask & 32) {
    pushQuad(arr, [x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1], faceColor(style, 'nz'));
  }
}

function pushRotatedBox(arr, cx, cy, cz, sx, sy, sz, yawRad, pitchRad, col) {
  const hx = sx / 2, hy = sy / 2, hz = sz / 2;
  const cyaw = Math.cos(yawRad), syaw = Math.sin(yawRad);
  const cp = Math.cos(pitchRad), sp = Math.sin(pitchRad);

  const xf = (lx, ly, lz) => {
    // Pitch around X (positive pitch looks down: +z tilts toward -y)
    const py = ly * cp - lz * sp;
    const pz = ly * sp + lz * cp;
    // Yaw around Y (yaw=0 faces +Z, yaw=90 faces -X)
    const rx = lx * cyaw - pz * syaw;
    const rz = lx * syaw + pz * cyaw;
    return [cx + rx, cy + py, cz + rz];
  };
  const xn = (lx, ly, lz) => {
    const py = ly * cp - lz * sp;
    const pz = ly * sp + lz * cp;
    return [lx * cyaw - pz * syaw, py, lx * syaw + pz * cyaw];
  };

  const p000 = xf(-hx, -hy, -hz), p100 = xf(hx, -hy, -hz);
  const p010 = xf(-hx, hy, -hz), p110 = xf(hx, hy, -hz);
  const p001 = xf(-hx, -hy, hz), p101 = xf(hx, -hy, hz);
  const p011 = xf(-hx, hy, hz), p111 = xf(hx, hy, hz);

  pushQuad(arr, p101, p100, p110, p111, xn(1, 0, 0), col);
  pushQuad(arr, p000, p001, p011, p010, xn(-1, 0, 0), col);
  pushQuad(arr, p011, p111, p110, p010, xn(0, 1, 0), col);
  pushQuad(arr, p000, p100, p101, p001, xn(0, -1, 0), col);
  pushQuad(arr, p001, p101, p111, p011, xn(0, 0, 1), col);
  pushQuad(arr, p100, p000, p010, p110, xn(0, 0, -1), col);
}

/* ----------------------------- Demo Diorama ------------------------------- */

export function buildOfflineDemoWorld(tSec = 0) {
  const palette = [
    'grass_block', 'dirt', 'stone', 'oak_log', 'oak_leaves', 'water',
    'crafting_table', 'furnace', 'chest', 'torch', 'coal_ore', 'iron_ore', 'cobblestone', 'short_grass',
  ];
  const voxels = [];
  const add = (x, y, z, p) => voxels.push(x, y, z, p);

  for (let z = -6; z <= 6; z++) {
    for (let x = -6; x <= 6; x++) {
      const dist = Math.hypot(x, z);
      if (dist > 6.8) continue;
      // Pond in +x/+z corner
      if (x >= 2 && x <= 4 && z >= 1 && z <= 3) {
        add(x, -2, z, 2);
        add(x, -1, z, 5);
        continue;
      }
      add(x, -2, z, 2);
      add(x, -1, z, 0);
    }
  }
  // Small rocky hill with exposed coal & iron ore
  for (const [x, y, z, p] of [
    [-4, 0, -3, 2], [-3, 0, -3, 10], [-4, 0, -2, 11], [-3, 0, -2, 2],
    [-4, 1, -3, 12], [-3, 1, -3, 2], [-4, 0, -4, 2],
  ]) add(x, y, z, p);

  // Oak tree
  for (let y = 0; y <= 3; y++) add(3, y, -3, 3);
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      for (let dy = 3; dy <= 4; dy++) {
        if (Math.abs(dx) === 2 && Math.abs(dz) === 2) continue;
        if (dx === 0 && dz === 0 && dy === 3) continue;
        add(3 + dx, dy, -3 + dz, 4);
      }
    }
  }
  add(3, 5, -3, 4);

  // Camp workstations
  add(-1, 0, -2, 6); // crafting_table
  add(0, 0, -2, 7);  // furnace
  add(1, 0, -2, 8);  // chest
  add(-2, 0, -1, 9); // torch
  add(-2, 0, 2, 13);
  add(1, 0, 3, 13);

  const yawDeg = (Math.sin(tSec * 0.55) * 48) % 360;
  const pitchDeg = Math.sin(tSec * 0.9) * 8;
  return {
    ok: true,
    connected: false,
    inWorld: false,
    isDemo: true,
    origin: { x: 0, y: 64, z: 0 },
    radius: 7,
    bot: {
      username: 'AgentBot (Demo)',
      position: { x: 0.5, y: 64.0, z: 0.5 },
      yawDeg,
      pitchDeg,
      health: 20,
      food: 20,
      dimension: 'overworld',
      isDay: true,
      heldItem: 'iron_pickaxe',
      heldItemZh: '铁镐',
      heldItemDesc: '中阶采矿工具，可开采铁矿、金矿、钻石矿与红石矿',
    },
    palette,
    voxels,
    voxelStates: [],
    voxelCount: voxels.length / 4,
    entities: [
      { id: 1, name: 'DemoPlayer', kind: 'player', position: { x: -1.6, y: 64, z: 2.8 }, distance: 3.1 },
      { id: 2, name: 'cow', zhName: '牛', kind: 'passive', position: { x: 3.5, y: 64, z: 4.1 }, distance: 4.7 },
    ],
    hazards: [],
    path: [],
    goal: null,
    home: { x: 0, y: 64, z: 0, name: 'home' },
  };
}

/* ---------------------------- VoxelViewer Class --------------------------- */

export class VoxelViewer {
  constructor(canvas, hudCanvas) {
    this.canvas = canvas;
    this.hudCanvas = hudCanvas;
    this.hud = hudCanvas ? hudCanvas.getContext('2d') : null;
    this.gl = canvas.getContext('webgl', { antialias: true, alpha: false, preserveDrawingBuffer: false });
    this.supported = !!this.gl;

    this.cameraMode = 'third_person'; // third_person | orbit | top_down
    this.opacityMode = 'smart';       // smart | translucent | solid
    this.xrayAlpha = 0.30;
    this.camDist = 9.5;
    this.orbitYawOffset = 0; // radians relative to bot yaw in third_person, or absolute in orbit
    this.orbitPitch = 0.42;  // radians above horizon
    this.dragging = false;
    this.lastPointer = null;

    this.world = null;
    this.isDemo = true;
    this.smoothPos = null;
    this.smoothYaw = 0;
    this.smoothPitch = 0;
    this.walkPhase = 0;
    this.lastFrameAt = performance.now();
    this.fps = 60;
    this._fpsFrames = 0;
    this._fpsClock = performance.now();

    this.opaqueCount = 0;
    this.transCount = 0;
    this.dynCount = 0;

    if (this.supported) {
      this._initGL();
      this._bindControls();
      this.setWorldData(buildOfflineDemoWorld(0));
      this._startLoop();
    }
  }

  _initGL() {
    const gl = this.gl;
    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(sh));
      }
      return sh;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT_SRC));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG_SRC));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog));
    }
    this.prog = prog;
    this.loc = {
      aPos: gl.getAttribLocation(prog, 'aPos'),
      aNormal: gl.getAttribLocation(prog, 'aNormal'),
      aColor: gl.getAttribLocation(prog, 'aColor'),
      aUv: gl.getAttribLocation(prog, 'aUv'),
      uViewProj: gl.getUniformLocation(prog, 'uViewProj'),
      uCamPos: gl.getUniformLocation(prog, 'uCamPos'),
      uFocusPos: gl.getUniformLocation(prog, 'uFocusPos'),
      uBotFeetY: gl.getUniformLocation(prog, 'uBotFeetY'),
      uPass: gl.getUniformLocation(prog, 'uPass'),
      uSmartCut: gl.getUniformLocation(prog, 'uSmartCut'),
      uXrayAlpha: gl.getUniformLocation(prog, 'uXrayAlpha'),
      uFogColor: gl.getUniformLocation(prog, 'uFogColor'),
      uFogStart: gl.getUniformLocation(prog, 'uFogStart'),
      uFogEnd: gl.getUniformLocation(prog, 'uFogEnd'),
      uSunlight: gl.getUniformLocation(prog, 'uSunlight'),
    };
    this.opaqueBuf = gl.createBuffer();
    this.transBuf = gl.createBuffer();
    this.dynBuf = gl.createBuffer();

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
  }

  _bindControls() {
    const el = this.canvas;
    el.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      el.setPointerCapture?.(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (!this.dragging || !this.lastPointer) return;
      const dx = e.clientX - this.lastPointer.x;
      const dy = e.clientY - this.lastPointer.y;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      this.orbitYawOffset -= dx * 0.008;
      this.orbitPitch = Math.max(-0.35, Math.min(1.45, this.orbitPitch + dy * 0.007));
    });
    const endDrag = () => {
      this.dragging = false;
      this.lastPointer = null;
    };
    el.addEventListener('pointerup', endDrag);
    el.addEventListener('pointercancel', endDrag);
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.camDist = Math.max(3.5, Math.min(26, this.camDist + Math.sign(e.deltaY) * 0.9));
    }, { passive: false });
  }

  setCameraMode(mode) {
    this.cameraMode = mode;
    if (mode === 'third_person') {
      this.orbitYawOffset = 0;
      this.orbitPitch = 0.52;
      this.camDist = 8.4;
    } else if (mode === 'top_down') {
      this.orbitPitch = 1.28;
      this.camDist = 16.0;
    } else {
      this.orbitPitch = 0.45;
      this.camDist = 11.5;
    }
  }

  setOpacityMode(mode) {
    if (mode === 'smart' || mode === 'translucent' || mode === 'solid') {
      this.opacityMode = mode;
    }
  }

  resetCamera() {
    this.orbitYawOffset = 0;
    this.orbitPitch = this.cameraMode === 'top_down' ? 1.28 : 0.42;
    this.camDist = this.cameraMode === 'top_down' ? 16.0 : 9.5;
  }

  setWorldData(data) {
    if (!data || !data.origin || !data.bot) return;
    const prevOrigin = this.world?.origin || null;
    this.world = data;
    this.isDemo = !!data.isDemo;

    // Rebase smoothed local position smoothly if origin shifted
    const targetPos = [
      data.bot.position.x - data.origin.x,
      data.bot.position.y - data.origin.y,
      data.bot.position.z - data.origin.z,
    ];
    if (!this.smoothPos || !prevOrigin) {
      this.smoothPos = [...targetPos];
      this.smoothYaw = (data.bot.yawDeg || 0) * (Math.PI / 180);
      this.smoothPitch = (data.bot.pitchDeg || 0) * (Math.PI / 180);
    } else {
      // Shift smoothPos into the new origin frame so there's zero teleport jump!
      this.smoothPos[0] += prevOrigin.x - data.origin.x;
      this.smoothPos[1] += prevOrigin.y - data.origin.y;
      this.smoothPos[2] += prevOrigin.z - data.origin.z;
    }

    this._rebuildTerrainMesh(data);
  }

  _rebuildTerrainMesh(data) {
    if (!this.supported) return;
    const gl = this.gl;
    const { palette = [], voxels = [] } = data;
    const map = new Map();
    const key = (x, y, z) => `${x},${y},${z}`;

    const styles = palette.map((name) => ({ name, style: getBlockStyle(name) }));
    for (let i = 0; i < voxels.length; i += 4) {
      const x = voxels[i], y = voxels[i + 1], z = voxels[i + 2], pi = voxels[i + 3];
      map.set(key(x, y, z), styles[pi]);
    }

    const opaque = [];
    const trans = [];

    const isSolidNeighbor = (x, y, z, selfStyle) => {
      const nb = map.get(key(x, y, z));
      if (!nb) return false;
      const ns = nb.style;
      if (selfStyle.transparent) {
        // Cull shared faces between identical transparent blocks (e.g. water-water)
        return ns === selfStyle || (!ns.transparent && !ns.shape);
      }
      return !ns.transparent && !ns.shape;
    };

    for (let i = 0; i < voxels.length; i += 4) {
      const x = voxels[i], y = voxels[i + 1], z = voxels[i + 2], pi = voxels[i + 3];
      const entry = styles[pi];
      if (!entry) continue;
      const st = entry.style;
      const target = st.transparent ? trans : opaque;

      if (st.shape === 'slab') {
        pushBox(target, x, y, z, x + 1, y + 0.5, z + 1, st, 63);
        continue;
      }
      if (st.shape === 'slab_high') {
        pushBox(target, x, y, z, x + 1, y + 0.93, z + 1, st, 63);
        continue;
      }
      if (st.shape === 'carpet') {
        pushBox(target, x, y, z, x + 1, y + 0.1, z + 1, st, 63);
        continue;
      }
      if (st.shape === 'chest') {
        pushBox(target, x + 0.07, y, z + 0.07, x + 0.93, y + 0.88, z + 0.93, st, 63);
        continue;
      }
      if (st.shape === 'fence') {
        pushBox(target, x + 0.36, y, z + 0.36, x + 0.64, y + 1.0, z + 0.64, st, 63);
        continue;
      }
      if (st.shape === 'torch') {
        pushBox(target, x + 0.42, y, z + 0.42, x + 0.58, y + 0.65, z + 0.58, st, 63);
        continue;
      }
      if (st.shape === 'lantern') {
        pushBox(target, x + 0.3, y, z + 0.3, x + 0.7, y + 0.6, z + 0.7, st, 63);
        continue;
      }
      if (st.shape === 'plant') {
        pushBox(target, x + 0.25, y, z + 0.25, x + 0.75, y + 0.65, z + 0.75, st, 63);
        continue;
      }

      let mask = 0;
      if (!isSolidNeighbor(x + 1, y, z, st)) mask |= 1;
      if (!isSolidNeighbor(x - 1, y, z, st)) mask |= 2;
      if (!isSolidNeighbor(x, y + 1, z, st)) mask |= 4;
      if (!isSolidNeighbor(x, y - 1, z, st)) mask |= 8;
      if (!isSolidNeighbor(x, y, z + 1, st)) mask |= 16;
      if (!isSolidNeighbor(x, y, z - 1, st)) mask |= 32;
      if (!mask) continue;

      const topY = st.shape === 'fluid' ? y + 0.86 : y + 1;
      pushBox(target, x, y, z, x + 1, topY, z + 1, st, mask);
    }

    const opArr = new Float32Array(opaque);
    const trArr = new Float32Array(trans);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.opaqueBuf);
    gl.bufferData(gl.ARRAY_BUFFER, opArr, gl.STATIC_DRAW);
    this.opaqueCount = opArr.length / 12;

    gl.bindBuffer(gl.ARRAY_BUFFER, this.transBuf);
    gl.bufferData(gl.ARRAY_BUFFER, trArr, gl.STATIC_DRAW);
    this.transCount = trArr.length / 12;
  }

  _buildDynamicGeometry(dt, nowSec) {
    const dyn = [];
    const labels = [];
    const w = this.world;
    if (!w || !w.bot || !w.origin) return { dyn, labels };

    const ox = w.origin.x, oy = w.origin.y, oz = w.origin.z;
    const targetX = w.bot.position.x - ox;
    const targetY = w.bot.position.y - oy;
    const targetZ = w.bot.position.z - oz;

    const lerpRate = Math.min(1, dt * 8.5);
    const moveDist = Math.hypot(targetX - this.smoothPos[0], targetZ - this.smoothPos[2]);
    this.smoothPos[0] += (targetX - this.smoothPos[0]) * lerpRate;
    this.smoothPos[1] += (targetY - this.smoothPos[1]) * lerpRate;
    this.smoothPos[2] += (targetZ - this.smoothPos[2]) * lerpRate;

    const targetYaw = (w.bot.yawDeg || 0) * (Math.PI / 180);
    const targetPitch = (w.bot.pitchDeg || 0) * (Math.PI / 180);
    // Shortest-angle yaw interpolation
    let dyaw = ((targetYaw - this.smoothYaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    this.smoothYaw += dyaw * Math.min(1, dt * 10);
    this.smoothPitch += (targetPitch - this.smoothPitch) * Math.min(1, dt * 10);

    if (moveDist > 0.03) {
      this.walkPhase += dt * 10;
    } else {
      this.walkPhase *= Math.max(0, 1 - dt * 6);
    }

    const bx = this.smoothPos[0];
    const by = this.smoothPos[1];
    const bz = this.smoothPos[2];
    const yaw = this.smoothYaw;
    const pitch = this.smoothPitch;
    const swing = Math.sin(this.walkPhase) * Math.min(0.45, moveDist * 1.4);

    // Articulated Bot Avatar (Minecraft 1.8m proportions)
    const pants = hex(0x28406b);
    const tunic = hex(0x16a37a);
    const skin = hex(0xe8bd98);
    const hair = hex(0x263140);
    const visor = hex(0x38f2b7);

    const legOffX = Math.cos(yaw) * 0.13;
    const legOffZ = Math.sin(yaw) * 0.13;
    pushRotatedBox(dyn, bx - legOffX, by + 0.36, bz - legOffZ, 0.24, 0.72, 0.24, yaw, swing, pants);
    pushRotatedBox(dyn, bx + legOffX, by + 0.36, bz + legOffZ, 0.24, 0.72, 0.24, yaw, -swing, pants);
    // Torso
    pushRotatedBox(dyn, bx, by + 1.06, bz, 0.50, 0.70, 0.26, yaw, 0, tunic);
    // Arms
    const armOffX = Math.cos(yaw) * 0.37;
    const armOffZ = Math.sin(yaw) * 0.37;
    pushRotatedBox(dyn, bx - armOffX, by + 1.04, bz - armOffZ, 0.22, 0.68, 0.22, yaw, -swing * 0.8, skin);
    pushRotatedBox(dyn, bx + armOffX, by + 1.04, bz + armOffZ, 0.22, 0.68, 0.22, yaw, swing * 0.8, skin);
    // Head + visor facing forward
    pushRotatedBox(dyn, bx, by + 1.64, bz, 0.48, 0.48, 0.48, yaw, pitch, skin);
    const fwdX = -Math.sin(yaw) * Math.cos(pitch);
    const fwdY = -Math.sin(pitch);
    const fwdZ = Math.cos(yaw) * Math.cos(pitch);
    pushRotatedBox(dyn, bx + fwdX * 0.22, by + 1.66 + fwdY * 0.22, bz + fwdZ * 0.22, 0.38, 0.13, 0.10, yaw, pitch, visor);
    pushRotatedBox(dyn, bx, by + 1.84, bz, 0.50, 0.12, 0.50, yaw, pitch, hair);

    // Subtle look direction indicator dots ahead of bot
    for (let s = 1; s <= 2; s++) {
      const d = 0.85 * s;
      pushBox(dyn,
        bx + fwdX * d - 0.04, by + 1.56 + fwdY * d - 0.04, bz + fwdZ * d - 0.04,
        bx + fwdX * d + 0.04, by + 1.56 + fwdY * d + 0.04, bz + fwdZ * d + 0.04,
        { all: hex(0x38f2b7, 0.9) }, 63);
    }

    labels.push({
      x: bx, y: by + 2.25, z: bz,
      text: w.bot.username || 'AgentBot',
      color: '#34d399',
      bg: 'rgba(10, 18, 28, 0.82)',
    });

    // Nearby Entities
    for (const e of w.entities || []) {
      if (!e?.position) continue;
      const ex = e.position.x - ox;
      const ey = e.position.y - oy;
      const ez = e.position.z - oz;
      if (Math.abs(ex) > 22 || Math.abs(ez) > 22 || Math.abs(ey) > 16) continue;

      if (e.kind === 'player') {
        pushBox(dyn, ex - 0.24, ey, ez - 0.14, ex + 0.24, ey + 1.35, ez + 0.14, { all: hex(0x38bdf8) }, 63);
        pushBox(dyn, ex - 0.22, ey + 1.35, ez - 0.22, ex + 0.22, ey + 1.8, ez + 0.22, { all: hex(0xf3cba8) }, 63);
        labels.push({ x: ex, y: ey + 2.15, z: ez, text: e.name, color: '#7dd3fc', bg: 'rgba(10, 20, 34, 0.78)' });
      } else if (e.kind === 'hostile') {
        const pulse = 0.75 + 0.25 * Math.sin(nowSec * 5);
        pushBox(dyn, ex - 0.28, ey, ez - 0.28, ex + 0.28, ey + 1.65, ez + 0.28, { all: [0.95, 0.24 * pulse, 0.28 * pulse, 1] }, 63);
        if ((e.distance ?? 99) <= 14) {
          const mobLabel = e.zhName || e.name;
          labels.push({
            x: ex, y: ey + 2.0, z: ez,
            text: `${mobLabel}${e.distance != null ? ` ${Math.round(e.distance)}m` : ''}`,
            color: '#fda4af',
            bg: 'rgba(42, 10, 18, 0.8)',
          });
        }
      } else if (e.kind === 'item') {
        const bob = Math.sin(nowSec * 3.5 + ex) * 0.1;
        pushRotatedBox(dyn, ex, ey + 0.28 + bob, ez, 0.24, 0.24, 0.24, nowSec * 1.8, 0.3, hex(0xfacc15));
      } else {
        pushBox(dyn, ex - 0.3, ey, ez - 0.3, ex + 0.3, ey + 0.95, ez + 0.3, { all: hex(0xd99b52) }, 63);
        if ((e.distance ?? 99) <= 10) {
          labels.push({ x: ex, y: ey + 1.3, z: ez, text: e.zhName || e.name, color: '#fcd34d', bg: 'rgba(24, 18, 10, 0.72)' });
        }
      }
    }

    // Active Pathfinder Path Nodes
    // Remembered incident hazards
    for (const hazard of w.hazards || []) {
      if (!hazard?.position) continue;
      const hx = hazard.position.x - ox;
      const hy = hazard.position.y - oy + 0.55;
      const hz = hazard.position.z - oz;
      if (Math.abs(hx) > 22 || Math.abs(hz) > 22 || Math.abs(hy) > 18) continue;
      const pulse = 0.72 + 0.28 * Math.sin(nowSec * 4.5);
      pushRotatedBox(dyn, hx + 0.5, hy, hz + 0.5, 0.28, 0.28, 0.28, nowSec * 1.7, pulse, hex(0xff8a1f));
      if ((hazard.distance ?? 99) <= 14) {
        const label = hazard.sourceName || 'hazard';
        const count = Number(hazard.count) > 1 ? ` ×${hazard.count}` : '';
        labels.push({
          x: hx + 0.5,
          y: hy + 0.55,
          z: hz + 0.5,
          text: `危险 ${label}${count}`,
          color: '#fdba74',
          bg: 'rgba(54, 24, 8, 0.86)',
        });
      }
    }

    // Active Pathfinder Path Nodes
    for (const node of w.path || []) {
      const px = node.x - ox + 0.5;
      const py = node.y - oy + 0.14;
      const pz = node.z - oz + 0.5;
      pushBox(dyn, px - 0.14, py - 0.06, pz - 0.14, px + 0.14, py + 0.08, pz + 0.14, { all: hex(0x22d3ee) }, 63);
    }

    // Goal Marker
    if (w.goal && Number.isFinite(w.goal.x) && Number.isFinite(w.goal.z)) {
      const gx = w.goal.x - ox + 0.5;
      const gy = (w.goal.y ?? w.origin.y) - oy + 0.5 + Math.sin(nowSec * 3) * 0.15;
      const gz = w.goal.z - oz + 0.5;
      if (Math.abs(gx) <= 22 && Math.abs(gz) <= 22) {
        pushRotatedBox(dyn, gx, gy, gz, 0.38, 0.38, 0.38, nowSec * 2, 0.7, hex(0x22d3ee));
        labels.push({ x: gx, y: gy + 0.7, z: gz, text: 'GOAL', color: '#67e8f9', bg: 'rgba(8, 30, 42, 0.85)' });
      }
    }

    // Home Waypoint Beacon
    if (w.home && Number.isFinite(w.home.x) && Number.isFinite(w.home.z)) {
      const hx = w.home.x - ox + 0.5;
      const hy = w.home.y - oy + 1.2 + Math.sin(nowSec * 2.2) * 0.12;
      const hz = w.home.z - oz + 0.5;
      if (Math.abs(hx) <= 22 && Math.abs(hz) <= 22) {
        pushRotatedBox(dyn, hx, hy, hz, 0.32, 0.32, 0.32, nowSec * 1.2, 0.78, hex(0xfbbf24));
        labels.push({ x: hx, y: hy + 0.65, z: hz, text: 'HOME', color: '#fde68a', bg: 'rgba(38, 28, 8, 0.85)' });
      }
    }

    return { dyn, labels };
  }

  _resizeIfNeeded() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width * dpr));
    const h = Math.max(1, Math.floor(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
    }
    if (this.hudCanvas && (this.hudCanvas.width !== w || this.hudCanvas.height !== h)) {
      this.hudCanvas.width = w;
      this.hudCanvas.height = h;
    }
    return { w, h, dpr };
  }

  _drawBuffer(buf, count) {
    if (!count) return;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    const stride = 12 * 4;
    gl.enableVertexAttribArray(this.loc.aPos);
    gl.vertexAttribPointer(this.loc.aPos, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(this.loc.aNormal);
    gl.vertexAttribPointer(this.loc.aNormal, 3, gl.FLOAT, false, stride, 3 * 4);
    gl.enableVertexAttribArray(this.loc.aColor);
    gl.vertexAttribPointer(this.loc.aColor, 4, gl.FLOAT, false, stride, 6 * 4);
    gl.enableVertexAttribArray(this.loc.aUv);
    gl.vertexAttribPointer(this.loc.aUv, 2, gl.FLOAT, false, stride, 10 * 4);
    gl.drawArrays(gl.TRIANGLES, 0, count);
  }

  _drawHud(viewProj, labels, camYaw, w, h, dpr) {
    const ctx = this.hud;
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    this._drawObservationGrid(ctx, viewProj, w, h, dpr);
    ctx.font = `600 ${Math.round(11 * dpr)}px "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Projected 3D labels
    const padX = 6 * dpr;
    const boxH = 18 * dpr;
    for (const lb of labels) {
      const pt = projectPoint(viewProj, lb.x, lb.y, lb.z, w, h);
      if (!pt) continue;
      const tw = ctx.measureText(lb.text).width;
      const bw = tw + padX * 2;
      const rx = pt.x - bw / 2;
      const ry = pt.y - boxH / 2;
      ctx.fillStyle = lb.bg;
      ctx.beginPath();
      ctx.roundRect?.(rx, ry, bw, boxH, 4 * dpr);
      if (!ctx.roundRect) ctx.rect(rx, ry, bw, boxH);
      ctx.fill();
      ctx.fillStyle = lb.color;
      ctx.fillText(lb.text, pt.x, pt.y + 0.5 * dpr);
    }

    // Mini compass in bottom-right corner
    const cr = 22 * dpr;
    const cx = w - cr - 14 * dpr;
    const cy = h - cr - 14 * dpr;
    ctx.fillStyle = 'rgba(10, 16, 26, 0.72)';
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
    ctx.lineWidth = 1.2 * dpr;
    ctx.beginPath();
    ctx.arc(cx, cy, cr, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Cardinal markers rotated relative to camera facing
    const dirs = [
      { l: 'S', a: 0, c: '#94a3b8' },
      { l: 'W', a: Math.PI / 2, c: '#94a3b8' },
      { l: 'N', a: Math.PI, c: '#f87171' },
      { l: 'E', a: -Math.PI / 2, c: '#94a3b8' },
    ];
    ctx.font = `700 ${Math.round(9.5 * dpr)}px "Segoe UI", system-ui, sans-serif`;
    for (const d of dirs) {
      const rel = d.a - camYaw;
      const dx = -Math.sin(rel) * (cr - 7 * dpr);
      const dy = -Math.cos(rel) * (cr - 7 * dpr);
      ctx.fillStyle = d.c;
      ctx.fillText(d.l, cx + dx, cy + dy);
    }
    ctx.restore();
  }

  _drawObservationGrid(ctx, viewProj, w, h, dpr) {
    const pos = this.smoothPos;
    if (!pos) return;
    const radius = 6;
    const y = pos[1] + 0.015;
    ctx.save();
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.18)';
    ctx.fillStyle = 'rgba(226, 232, 240, 0.58)';
    ctx.lineWidth = Math.max(1, dpr * 0.75);
    ctx.font = `500 ${Math.round(9 * dpr)}px "Segoe UI", system-ui, sans-serif`;
    for (let i = -radius; i <= radius; i++) {
      const a = projectPoint(viewProj, pos[0] - radius, y, pos[2] + i, w, h);
      const b = projectPoint(viewProj, pos[0] + radius, y, pos[2] + i, w, h);
      if (a && b) {
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
      const c = projectPoint(viewProj, pos[0] + i, y, pos[2] - radius, w, h);
      const d = projectPoint(viewProj, pos[0] + i, y, pos[2] + radius, w, h);
      if (c && d) {
        ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(d.x, d.y); ctx.stroke();
      }
    }
    const bot = projectPoint(viewProj, pos[0], pos[1] + 0.04, pos[2], w, h);
    if (bot) {
      ctx.strokeStyle = '#67e8f9';
      ctx.lineWidth = 2 * dpr;
      ctx.beginPath();
      ctx.moveTo(bot.x - 7 * dpr, bot.y); ctx.lineTo(bot.x + 7 * dpr, bot.y);
      ctx.moveTo(bot.x, bot.y - 7 * dpr); ctx.lineTo(bot.x, bot.y + 7 * dpr);
      ctx.stroke();
      ctx.fillStyle = '#e0f2fe';
      ctx.fillText(`${Math.floor(this.world?.bot?.position?.x ?? 0)},${Math.floor(this.world?.bot?.position?.y ?? 0)},${Math.floor(this.world?.bot?.position?.z ?? 0)}`, bot.x + 12 * dpr, bot.y - 9 * dpr);
    }
    ctx.restore();
  }

  _renderFrame(now) {
    const dt = Math.min(0.1, (now - this.lastFrameAt) / 1000);
    this.lastFrameAt = now;
    this._fpsFrames++;
    if (now - this._fpsClock >= 800) {
      this.fps = Math.round((this._fpsFrames * 1000) / (now - this._fpsClock));
      this._fpsFrames = 0;
      this._fpsClock = now;
    }

    if (this.isDemo) {
      const demo = buildOfflineDemoWorld(now / 1000);
      this.world.bot.yawDeg = demo.bot.yawDeg;
      this.world.bot.pitchDeg = demo.bot.pitchDeg;
    }

    const { w, h, dpr } = this._resizeIfNeeded();
    const gl = this.gl;

    // Sky / fog palette matched to dimension & time of day
    const dim = String(this.world?.bot?.dimension || 'overworld').toLowerCase();
    const isDay = this.world?.bot?.isDay !== false;
    let sky = [0.11, 0.17, 0.27];
    let sun = 1.0;
    if (dim.includes('nether')) {
      sky = [0.22, 0.07, 0.08];
      sun = 0.72;
    } else if (dim.includes('end')) {
      sky = [0.08, 0.06, 0.13];
      sun = 0.78;
    } else if (isDay) {
      sky = [0.16, 0.25, 0.39];
      sun = 1.05;
    } else {
      sky = [0.06, 0.09, 0.17];
      sun = 0.55;
    }

    gl.clearColor(sky[0], sky[1], sky[2], 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const { dyn, labels } = this._buildDynamicGeometry(dt, now / 1000);
    const dynArr = new Float32Array(dyn);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
    gl.bufferData(gl.ARRAY_BUFFER, dynArr, gl.DYNAMIC_DRAW);
    this.dynCount = dynArr.length / 12;

    const fx = this.smoothPos ? this.smoothPos[0] : 0;
    const botFeetY = this.smoothPos ? this.smoothPos[1] : 0;
    const fy = botFeetY + 1.35;
    const fz = this.smoothPos ? this.smoothPos[2] : 0;

    // Camera yaw: in third_person follows behind bot's yaw + user drag offset
    const camYaw = this.cameraMode === 'third_person'
      ? this.smoothYaw + this.orbitYawOffset
      : this.orbitYawOffset;
    const camPitch = this.orbitPitch;
    const dist = this.camDist;

    const camX = fx + Math.sin(camYaw) * Math.cos(camPitch) * dist;
    const camY = fy + Math.sin(camPitch) * dist;
    const camZ = fz - Math.cos(camYaw) * Math.cos(camPitch) * dist;

    const proj = mat4Perspective(52 * (Math.PI / 180), w / h, 0.15, 110);
    const view = mat4LookAt([camX, camY, camZ], [fx, fy, fz], [0, 1, 0]);
    const viewProj = mat4Mul(proj, view);

    gl.useProgram(this.prog);
    gl.uniformMatrix4fv(this.loc.uViewProj, false, viewProj);
    gl.uniform3f(this.loc.uCamPos, camX, camY, camZ);
    gl.uniform3f(this.loc.uFocusPos, fx, fy, fz);
    gl.uniform1f(this.loc.uBotFeetY, botFeetY);
    gl.uniform1f(this.loc.uSmartCut, this.opacityMode === 'solid' ? 0.0 : 1.0);
    gl.uniform1f(this.loc.uXrayAlpha, this.xrayAlpha);
    gl.uniform3f(this.loc.uFogColor, sky[0], sky[1], sky[2]);
    gl.uniform1f(this.loc.uFogStart, Math.max(12, dist + 5));
    gl.uniform1f(this.loc.uFogEnd, Math.max(28, dist + 22));
    gl.uniform1f(this.loc.uSunlight, sun);

    if (this.opacityMode === 'translucent') {
      // All-translucent mode: draw solid bot/entities/path first so they always stay crisp,
      // then render all terrain blocks as clean semi-transparent glass.
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      gl.uniform1f(this.loc.uPass, 2.0);
      this._drawBuffer(this.dynBuf, this.dynCount);

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.uniform1f(this.loc.uPass, 4.0);
      this._drawBuffer(this.opaqueBuf, this.opaqueCount);
      this._drawBuffer(this.transBuf, this.transCount);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    } else {
      // Smart or Solid mode:
      // 1) Non-occluding opaque terrain (in smart mode, occluding sightline blocks are discarded here)
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      gl.uniform1f(this.loc.uPass, 0.0);
      this._drawBuffer(this.opaqueBuf, this.opaqueCount);

      // 2) Crisp solid bot avatar, entities, path & home beacon
      gl.uniform1f(this.loc.uPass, 2.0);
      this._drawBuffer(this.dynBuf, this.dynCount);

      // 3) Translucent pass: smart cutaway ghost blocks + natural transparent blocks (water/leaves/glass)
      const needsBlend = this.opacityMode === 'smart' || this.transCount > 0;
      if (needsBlend) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        if (this.opacityMode === 'smart') {
          gl.uniform1f(this.loc.uPass, 1.0);
          this._drawBuffer(this.opaqueBuf, this.opaqueCount);
        }
        if (this.transCount > 0) {
          gl.uniform1f(this.loc.uPass, 3.0);
          this._drawBuffer(this.transBuf, this.transCount);
        }
        gl.depthMask(true);
        gl.disable(gl.BLEND);
      }
    }

    this._drawHud(viewProj, labels, camYaw, w, h, dpr);
  }

  _startLoop() {
    const tick = (now) => {
      if (!document.hidden) {
        this._renderFrame(now);
      }
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  destroy() {
    if (this._raf) cancelAnimationFrame(this._raf);
  }
}
