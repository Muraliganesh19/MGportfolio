/* ==========================================================
   hero.js — "STILL BUILDING"

   A line-art construction site assembling the MG monogram from
   voxel blocks. A tower crane ferries blocks from a pallet stack
   (slew, trolley, hoist, a little pendulum sway on the hook) while
   auto-placed blocks drop in along accent guide lines. Blocks land
   bottom-up with a squash-settle and an accent edge flash; when the
   monogram is complete the site is scanned clear and rebuilt.

   Tap / Enter : speed burst (next 8 blocks land fast) · rebuild when complete
   Drag        : orbit the site (springs back home when idle)
   Hover       : subtle camera parallax (desktop)
   Reduced motion: static ~70 % build, each tap places the next few blocks.
========================================================== */

import {
  THREE, DragSpin, makeLabel, rng, clamp, lerp, damp, easeInOut, easeOut, FONT_MONO,
} from './common.js';

export const options = { fov: 28, near: 1, far: 400 };

/* ---------- layout (1 unit = one voxel cell) ---------- */

// 5x7 dot-matrix letterforms, top row first.
const LETTERS = [
  { ox: -5, rows: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'] }, // M
  { ox: 1,  rows: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'] }, // G
];
const BLOCK = 0.94;            // block size inside its 1-unit cell (thin seams read as voxels)
const GHOST = 0.8;             // dashed blueprint slot size
const GROUND = -0.3;           // site ground; the build slab sits on top (top face = y 0)
const MAST = { x: -2.5, z: -3.6, h: 13.4, s: 0.6 };   // hidden behind the M's right stroke
const JIB = 8.8, CJIB = 3.3, APEX = 2.7, JIB_Y = 0.3, JIB_TOP = 0.84;
const PALLET = { x: -9.3, z: -1.3 };
const PALLET_N = 8;
const SLING = 0.42;            // hook point -> top face of the carried block
const HOOK_H = 0.4;            // hook block height above the hook point
const TRAVEL_Y = 9.3;          // hook-point height while slewing (load clears the build)
const PARK = { x: 2.5, z: -1.2, y: 11.8 };
const DROP_H = 3.0;            // auto blocks materialise this far above their cell
const HOME_YAW = -0.4, ELEV = 0.2;
const CENTER = new THREE.Vector3(-0.6, 5.2, -1.0); // orbit pivot ~ monogram centre
const SLEW_W = 1.25, TROLLEY_V = 4.0, HOIST_V = 5.6;
const AUTO_EVERY = 1.25, BURST_EVERY = 0.12, BURST_N = 8;
const START_PLACED = 10, REDUCED_PLACED = 25;
const HOLD_COMPLETE = 4.2;
const FLASH = 0.75;

const TAU = Math.PI * 2;
const wrapPi = (a) => a - TAU * Math.floor((a + Math.PI) / TAU);
const easeIn = (t) => t * t;
const smooth = (t) => t * t * (3 - 2 * t);

const UNIT = [
  [-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [-0.5, 0.5, -0.5],
  [-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5],
];
const BOX_EDGES = [0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7];

/* ---------- static line-art builder with per-segment palette tones ---------- */

class Sketch {
  constructor() { this.p = []; this.tone = []; this.alpha = []; }
  seg(ax, ay, az, bx, by, bz, tone = 'fg', a0 = 1, a1 = a0) {
    this.p.push(ax, ay, az, bx, by, bz);
    this.tone.push(tone, tone);
    this.alpha.push(a0, a1);
    return this;
  }
  box(cx, cy, cz, w, h, d, tone) {
    for (let e = 0; e < 24; e += 2) {
      const a = UNIT[BOX_EDGES[e]], b = UNIT[BOX_EDGES[e + 1]];
      this.seg(cx + a[0] * w, cy + a[1] * h, cz + a[2] * d, cx + b[0] * w, cy + b[1] * h, cz + b[2] * d, tone);
    }
    return this;
  }
  rectY(cx, y, cz, w, d, tone) { // horizontal rectangle
    const x0 = cx - w / 2, x1 = cx + w / 2, z0 = cz - d / 2, z1 = cz + d / 2;
    return this.seg(x0, y, z0, x1, y, z0, tone).seg(x1, y, z0, x1, y, z1, tone)
      .seg(x1, y, z1, x0, y, z1, tone).seg(x0, y, z1, x0, y, z0, tone);
  }
}

/* ---------- scene ---------- */

export default function create(api) {
  const { scene, camera } = api;
  let pal = api.palette;
  let reduced = !!api.reducedMotion;
  const rand = rng(11);

  // Palette tones as linear THREE.Colors (vertex colours must be linear).
  const KEYS = ['bg', 'fg', 'sub', 'dim', 'mid', 'faint', 'accent'];
  const C = {};
  KEYS.forEach((k) => (C[k] = new THREE.Color()));
  const loadColors = () => KEYS.forEach((k) => C[k].setHex(pal[k]));
  loadColors();
  const recolors = [];

  const pivot = new THREE.Group();
  pivot.rotation.y = HOME_YAW;
  scene.add(pivot);
  const site = new THREE.Group();
  site.position.copy(CENTER).negate();
  pivot.add(site);

  function lines(sk, renderOrder = 0) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(sk.p, 3));
    const faded = sk.alpha.some((a) => a < 1);
    const stride = faded ? 4 : 3, n = sk.tone.length;
    const col = new THREE.BufferAttribute(new Float32Array(n * stride), stride);
    g.setAttribute('color', col);
    const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: faded, depthWrite: !faded });
    const obj = new THREE.LineSegments(g, mat);
    obj.renderOrder = renderOrder;
    const tones = sk.tone.slice(), alphas = sk.alpha.slice();
    const recolor = () => {
      const a = col.array;
      for (let i = 0; i < n; i++) {
        const c = C[tones[i]], o = i * stride;
        a[o] = c.r; a[o + 1] = c.g; a[o + 2] = c.b;
        if (faded) a[o + 3] = alphas[i];
      }
      col.needsUpdate = true;
    };
    recolor();
    recolors.push(recolor);
    return obj;
  }

  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const faintMat = new THREE.MeshBasicMaterial({
    color: pal.faint, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  recolors.push(() => faintMat.color.setHex(pal.faint));
  function solid(parent, cx, cy, cz, w, h, d) {
    const m = new THREE.Mesh(unitBox, faintMat);
    m.position.set(cx, cy, cz);
    m.scale.set(w, h, d);
    parent.add(m);
    return m;
  }

  /* ===== ground: fading survey grid, build slab, scaffold, site tag ===== */
  {
    const sk = new Sketch();
    const fx = -1.5, fz = -1.2;
    const fade = (x, z) => {
      const d = Math.hypot((x - fx) / 12.5, (z - fz) / 7.2);
      return Math.pow(clamp(1 - d, 0, 1), 1.4) * 0.85;
    };
    for (let z = -9.5; z <= 6.5; z += 1) {
      for (let x = -15.5; x < 12.5; x += 1) {
        const a0 = fade(x, z), a1 = fade(x + 1, z);
        if (a0 + a1 > 0.005) sk.seg(x, GROUND, z, x + 1, GROUND, z, 'mid', a0, a1);
      }
    }
    for (let x = -15.5; x <= 12.5; x += 1) {
      for (let z = -9.5; z < 6.5; z += 1) {
        const a0 = fade(x, z), a1 = fade(x, z + 1);
        if (a0 + a1 > 0.005) sk.seg(x, GROUND, z, x, GROUND, z + 1, 'mid', a0, a1);
      }
    }
    site.add(lines(sk, 0));
  }

  // Build slab the monogram stands on, with a ruler along its front edge.
  const SLAB = { x0: -6.8, x1: 6.8, z0: -2.5, z1: 1.5 };
  {
    const w = SLAB.x1 - SLAB.x0, d = SLAB.z1 - SLAB.z0;
    const cx = (SLAB.x0 + SLAB.x1) / 2, cz = (SLAB.z0 + SLAB.z1) / 2;
    solid(site, cx, GROUND / 2, cz, w, -GROUND, d);
    const sk = new Sketch();
    sk.box(cx, GROUND / 2, cz, w, -GROUND, d, 'dim');
    for (let x = -5.5; x <= 5.5; x += 1) {
      const major = Math.abs(x) === 5.5 || Math.abs(x) === 0.5;
      sk.seg(x, 0.002, SLAB.z1, x, 0.002, SLAB.z1 - (major ? 0.4 : 0.18), 'dim');
    }
    sk.seg(-5.5, 0.002, SLAB.z1 - 0.12, 5.5, 0.002, SLAB.z1 - 0.12, 'mid');
    site.add(lines(sk, 1));
  }

  // Scaffold lattice behind and beside the build.
  {
    const sk = new Sketch();
    const T = 'mid';
    const xs = [-6.3, -3.4, 2.0, 6.3];
    const zb = -1.05, zf = -2.0, ze = 1.0;  // back row (near the build), far row, end-frame front
    const lv = [2, 4, 6, 8], top = 8.9;
    const standard = (x, z) => {
      sk.seg(x, 0, z, x, top, z, T);
      sk.rectY(x, 0.01, z, 0.34, 0.34, T);
    };
    for (const x of xs) { standard(x, zb); standard(x, zf); }
    for (const x of [xs[0], xs[xs.length - 1]]) standard(x, ze);
    for (const y of lv) {
      sk.seg(xs[0], y, zb, xs[xs.length - 1], y, zb, T);
      sk.seg(xs[0], y, zf, xs[xs.length - 1], y, zf, T);
      for (const x of xs) sk.seg(x, y, zf, x, y, zb, T);
      for (const x of [xs[0], xs[xs.length - 1]]) sk.seg(x, y, zb, x, y, ze, T);
    }
    // guard rail + toe board on top lift, planks on two lifts
    sk.seg(xs[0], top, zf, xs[xs.length - 1], top, zf, T);
    sk.seg(xs[0], top, zb, xs[xs.length - 1], top, zb, T);
    for (const y of [4, 8]) {
      for (const z of [-1.3, -1.55, -1.8]) sk.seg(xs[0], y + 0.02, z, xs[xs.length - 1], y + 0.02, z, T);
    }
    // diagonal bracing, far face zig-zag + end frames
    for (let i = 0; i < xs.length - 1; i++) {
      const up = i % 2 === 0;
      sk.seg(xs[i], up ? 0 : 4, zf, xs[i + 1], up ? 4 : 0, zf, T);
      sk.seg(xs[i], up ? 4 : 8, zf, xs[i + 1], up ? 8 : 4, zf, T);
    }
    for (const x of [xs[0], xs[xs.length - 1]]) {
      sk.seg(x, 0, ze, x, 4, zb, T);
      sk.seg(x, 4, zb, x, 8, ze, T);
    }
    site.add(lines(sk, 1));
  }

  const siteTag = makeLabel('SITE: MG/PORTFOLIO', {
    height: 0.62, color: pal.css.dim, border: pal.css.mid, radius: 6,
    font: `700 36px ${FONT_MONO}`, padding: 12,
  });
  siteTag.center.set(0.5, 1);
  siteTag.position.set(0.4, GROUND - 0.2, 2.4);
  siteTag.renderOrder = 6;
  site.add(siteTag);

  /* ===== cells, order, ghosts ===== */
  const cells = [];
  for (const L of LETTERS) {
    L.rows.forEach((row, ri) => [...row].forEach((ch, c) => {
      if (ch === '1') cells.push({ x: L.ox + c, y: 6 - ri, z: 0 });
    }));
  }
  const NC = cells.length;
  // Bottom-up, serpentine across both letters (reads as coursework).
  const order = cells.map((_, i) => i).sort((a, b) => {
    const A = cells[a], B = cells[b];
    if (A.y !== B.y) return A.y - B.y;
    return A.y % 2 ? B.x - A.x : A.x - B.x;
  });
  const placed = new Uint8Array(NC);
  const reserved = new Uint8Array(NC);
  let placedCount = 0;

  const gPos = new Float32Array(NC * 24 * 3);
  const gCol = new Float32Array(NC * 24 * 4);
  const gDist = new Float32Array(NC * 24);
  cells.forEach((c, i) => {
    for (let e = 0; e < 24; e++) {
      const u = UNIT[BOX_EDGES[e]], o = (i * 24 + e) * 3;
      gPos[o] = c.x + u[0] * GHOST;
      gPos[o + 1] = c.y + 0.5 + u[1] * GHOST;
      gPos[o + 2] = c.z + u[2] * GHOST;
      gDist[i * 24 + e] = (e % 2) * GHOST;
    }
  });
  const ghostGeo = new THREE.BufferGeometry();
  ghostGeo.setAttribute('position', new THREE.BufferAttribute(gPos, 3));
  ghostGeo.setAttribute('lineDistance', new THREE.BufferAttribute(gDist, 1));
  const gColAttr = new THREE.BufferAttribute(gCol, 4).setUsage(THREE.DynamicDrawUsage);
  ghostGeo.setAttribute('color', gColAttr);
  const ghost = new THREE.LineSegments(ghostGeo, new THREE.LineDashedMaterial({
    vertexColors: true, transparent: true, dashSize: 0.09, gapSize: 0.07, depthWrite: false,
  }));
  ghost.renderOrder = 2;
  site.add(ghost);

  /* ===== blocks: one InstancedMesh of fills + one dynamic LineSegments of edges ===== */
  const NB = NC + PALLET_N;
  const fillGeo = new THREE.BoxGeometry(1, 1, 1);
  const faceCol = new THREE.BufferAttribute(new Float32Array(24 * 3), 3);
  fillGeo.setAttribute('color', faceCol);
  const fills = new THREE.InstancedMesh(fillGeo, new THREE.MeshBasicMaterial({
    vertexColors: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  }), NB);
  fills.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  fills.frustumCulled = false;
  site.add(fills);

  const tmpC = new THREE.Color();
  function paintFaces() {
    // flat "technical illustration" shading baked per face: +x, -x, +y, -y, +z, -z
    const mix = pal.dark ? [0.08, 0.08, 0.26, 0.04, 0.15, 0.1] : [0.13, 0.13, 0.0, 0.16, 0.05, 0.05];
    const bg = (pal.bg & 0xff) / 255, fg = (pal.fg & 0xff) / 255; // greys: one channel is enough
    const a = faceCol.array;
    for (let f = 0; f < 6; f++) {
      const v = bg + (fg - bg) * mix[f];           // mix in sRGB, then convert to linear
      tmpC.setRGB(v, v, v, THREE.SRGBColorSpace);
      for (let k = 0; k < 4; k++) {
        const o = (f * 4 + k) * 3;
        a[o] = tmpC.r; a[o + 1] = tmpC.g; a[o + 2] = tmpC.b;
      }
    }
    faceCol.needsUpdate = true;
  }
  paintFaces();
  recolors.push(paintFaces);

  const ePos = new Float32Array(NB * 24 * 3);
  const eCol = new Float32Array(NB * 24 * 4);
  const edgeGeo = new THREE.BufferGeometry();
  const ePosAttr = new THREE.BufferAttribute(ePos, 3).setUsage(THREE.DynamicDrawUsage);
  const eColAttr = new THREE.BufferAttribute(eCol, 4).setUsage(THREE.DynamicDrawUsage);
  edgeGeo.setAttribute('position', ePosAttr);
  edgeGeo.setAttribute('color', eColAttr);
  const edgeLines = new THREE.LineSegments(edgeGeo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true }));
  edgeLines.frustumCulled = false;
  edgeLines.renderOrder = 3;
  site.add(edgeLines);

  const blocks = [];
  for (let i = 0; i < NB; i++) {
    blocks.push({
      pallet: i >= NC, state: 'hidden', rest: 'placed', t: 0, ft: 99,
      home: new THREE.Vector3(), dp: new THREE.Vector3(),
      ry: 0, rx: 0, sx: 1, sy: 1, alpha: 1, accent: 0, spin: 0, tumble: 0, solid: true,
      lockDur: 0.3, fallDur: 0.34, drop: -1,
    });
  }
  cells.forEach((c, i) => blocks[i].home.set(c.x, c.y + 0.5, c.z));
  const PALLET_TOP = GROUND + 0.25;
  for (let j = 0; j < PALLET_N; j++) {
    const layer = j < 4 ? 1 : 0, q = j % 4; // pick order: top layer first
    blocks[NC + j].home.set(PALLET.x + (q % 2 ? 0.5 : -0.5), PALLET_TOP + 0.5 + layer, PALLET.z + (q < 2 ? -0.5 : 0.5));
  }
  let palletLeft = PALLET_N;

  /* ===== drop guide lines (accent, dashed) and fx (rings, scan bar) ===== */
  const N_DROP = 20;
  const dPos = new Float32Array(N_DROP * 6), dCol = new Float32Array(N_DROP * 8), dDist = new Float32Array(N_DROP * 2);
  const dropGeo = new THREE.BufferGeometry();
  const dPosAttr = new THREE.BufferAttribute(dPos, 3).setUsage(THREE.DynamicDrawUsage);
  const dColAttr = new THREE.BufferAttribute(dCol, 4).setUsage(THREE.DynamicDrawUsage);
  const dDistAttr = new THREE.BufferAttribute(dDist, 1).setUsage(THREE.DynamicDrawUsage);
  dropGeo.setAttribute('position', dPosAttr);
  dropGeo.setAttribute('color', dColAttr);
  dropGeo.setAttribute('lineDistance', dDistAttr);
  const dropLines = new THREE.LineSegments(dropGeo, new THREE.LineDashedMaterial({
    vertexColors: true, transparent: true, dashSize: 0.2, gapSize: 0.13, depthWrite: false,
  }));
  dropLines.frustumCulled = false;
  dropLines.renderOrder = 4;
  site.add(dropLines);
  const drops = Array.from({ length: N_DROP }, () => ({ on: false, x: 0, z: 0, y0: 0, y1: 0, a: 0, fade: -1 }));
  const CRANE_DROP = 0; // slot 0 is the crane's plumb line
  function allocDrop() {
    for (let i = 1; i < N_DROP; i++) if (!drops[i].on) { drops[i].on = true; drops[i].fade = -1; return i; }
    return -1;
  }

  const N_RING = 16;
  const FX_SEGS = N_RING * 4 + 12;
  const fPos = new Float32Array(FX_SEGS * 6), fCol = new Float32Array(FX_SEGS * 8);
  const fxGeo = new THREE.BufferGeometry();
  const fPosAttr = new THREE.BufferAttribute(fPos, 3).setUsage(THREE.DynamicDrawUsage);
  const fColAttr = new THREE.BufferAttribute(fCol, 4).setUsage(THREE.DynamicDrawUsage);
  fxGeo.setAttribute('position', fPosAttr);
  fxGeo.setAttribute('color', fColAttr);
  const fxLines = new THREE.LineSegments(fxGeo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
  fxLines.frustumCulled = false;
  fxLines.renderOrder = 5;
  site.add(fxLines);
  const rings = Array.from({ length: N_RING }, () => ({ on: false, x: 0, y: 0, z: 0, t: 0 }));
  let ringNext = 0;
  function ring(x, y, z) {
    const r = rings[ringNext];
    ringNext = (ringNext + 1) % N_RING;
    r.on = true; r.x = x; r.y = y; r.z = z; r.t = 0;
  }
  const scan = { on: false, y: 0, speed: 4.2 };

  /* ===== tower crane ===== */
  const craneRoot = new THREE.Group();
  craneRoot.position.set(MAST.x, 0, MAST.z);
  site.add(craneRoot);
  {
    const sk = new Sketch();
    const { h, s } = MAST, a = s / 2;
    const n = Math.round(h / s), ph = h / n;
    const Cn = [[-a, -a], [a, -a], [a, a], [-a, a]];
    for (const [x, z] of Cn) sk.seg(x, 0, z, x, h, z, 'sub');
    for (let i = 0; i <= n; i++) {
      const y = i * ph;
      for (let k = 0; k < 4; k++) {
        const [x1, z1] = Cn[k], [x2, z2] = Cn[(k + 1) % 4];
        sk.seg(x1, y, z1, x2, y, z2, 'dim');
      }
    }
    for (let i = 0; i < n; i++) {
      const ya = i * ph, yb = ya + ph;
      for (let k = 0; k < 4; k++) {
        const [x1, z1] = Cn[k], [x2, z2] = Cn[(k + 1) % 4];
        if ((i + k) % 2) sk.seg(x1, ya, z1, x2, yb, z2, 'dim');
        else sk.seg(x2, ya, z2, x1, yb, z1, 'dim');
      }
    }
    sk.box(0, GROUND / 2, 0, 1.6, -GROUND, 1.6, 'dim');
    craneRoot.add(lines(sk, 1));
    solid(craneRoot, 0, GROUND / 2, 0, 1.6, -GROUND, 1.6);
  }

  const slew = new THREE.Group();
  slew.position.y = MAST.h;
  craneRoot.add(slew);
  {
    const sk = new Sketch();
    sk.box(0, 0.13, 0, 0.9, 0.26, 0.9, 'sub');
    // cat head (tower top)
    const b = 0.3;
    for (const [x, z] of [[-b, -b], [b, -b], [b, b], [-b, b]]) sk.seg(x, 0.26, z, 0, APEX, 0, 'sub');
    for (const y of [1.0, 1.75]) {
      const k = b * (1 - (y - 0.26) / (APEX - 0.26));
      sk.rectY(0, y, 0, k * 2, k * 2, 'dim');
    }
    // jib: triangular warren truss
    const zb = 0.27, x0 = 0.45;
    const n = Math.round((JIB - x0) / 0.6), pl = (JIB - x0) / n;
    sk.seg(x0, JIB_Y, zb, JIB, JIB_Y, zb, 'sub');
    sk.seg(x0, JIB_Y, -zb, JIB, JIB_Y, -zb, 'sub');
    sk.seg(x0 + pl / 2, JIB_TOP, 0, JIB - pl / 2, JIB_TOP, 0, 'sub');
    for (let i = 0; i <= n; i++) { const x = x0 + i * pl; sk.seg(x, JIB_Y, -zb, x, JIB_Y, zb, 'dim'); }
    for (let i = 0; i < n; i++) {
      const xa = x0 + i * pl, xm = xa + pl / 2, xb = xa + pl;
      for (const z of [zb, -zb]) { sk.seg(xa, JIB_Y, z, xm, JIB_TOP, 0, 'dim'); sk.seg(xm, JIB_TOP, 0, xb, JIB_Y, z, 'dim'); }
    }
    sk.seg(JIB - pl / 2, JIB_TOP, 0, JIB, JIB_Y, 0, 'dim');
    // root: tie the jib into the turntable / cat head
    sk.seg(x0, JIB_Y, zb, b, 0.26, b, 'dim').seg(x0, JIB_Y, -zb, b, 0.26, -b, 'dim');
    sk.seg(x0 + pl / 2, JIB_TOP, 0, b * 0.8, 1.0, 0, 'dim');
    // counter-jib platform + railing
    const cz = 0.34, cx0 = -0.45, cx1 = -CJIB;
    sk.seg(cx0, JIB_Y, cz, cx1, JIB_Y, cz, 'sub').seg(cx0, JIB_Y, -cz, cx1, JIB_Y, -cz, 'sub');
    for (let x = cx0; x >= cx1 - 0.01; x -= (cx0 - cx1) / 5) {
      sk.seg(x, JIB_Y, -cz, x, JIB_Y, cz, 'dim');
      sk.seg(x, JIB_Y, cz, x, JIB_Y + 0.4, cz, 'dim').seg(x, JIB_Y, -cz, x, JIB_Y + 0.4, -cz, 'dim');
    }
    sk.seg(cx0, JIB_Y + 0.4, cz, cx1, JIB_Y + 0.4, cz, 'dim').seg(cx0, JIB_Y + 0.4, -cz, cx1, JIB_Y + 0.4, -cz, 'dim');
    sk.seg(-b, 0.26, b, cx0, JIB_Y, cz, 'dim').seg(-b, 0.26, -b, cx0, JIB_Y, -cz, 'dim');
    // pendants (tie bars) from the apex
    const node = (f) => x0 + pl * (Math.round(n * f) + 0.5);
    sk.seg(0, APEX, 0, node(0.42), JIB_TOP, 0, 'dim');
    sk.seg(0, APEX, 0, node(0.8), JIB_TOP, 0, 'dim');
    sk.seg(0, APEX, 0, cx1 + 0.15, JIB_Y + 0.4, cz, 'dim').seg(0, APEX, 0, cx1 + 0.15, JIB_Y + 0.4, -cz, 'dim');
    // counterweight slabs
    const cwx = cx1 + 0.45;
    for (let k = 0; k < 3; k++) sk.box(cwx, JIB_Y + 0.16 + k * 0.32, 0, 0.78, 0.32, 0.86, 'sub');
    // operator cab under the jib root
    sk.box(0.72, 0.02, 0.62, 0.5, 0.5, 0.42, 'sub');
    sk.seg(0.97, 0.12, 0.45, 0.97, 0.12, 0.79, 'dim');
    slew.add(lines(sk, 1));
    solid(slew, cwx, JIB_Y + 0.16 + 0.32, 0, 0.78, 0.96, 0.86);
    solid(slew, 0.72, 0.02, 0.62, 0.5, 0.5, 0.42);
  }

  const trolley = new THREE.Group();
  trolley.position.y = JIB_Y;
  slew.add(trolley);
  {
    const sk = new Sketch();
    sk.box(0, -0.1, 0, 0.46, 0.16, 0.66, 'sub');
    for (const x of [-0.16, 0.16]) for (const z of [-0.27, 0.27]) sk.seg(x, -0.02, z, x, 0.06, z, 'sub');
    trolley.add(lines(sk, 1));
  }

  const hook = new THREE.Group();
  site.add(hook);
  {
    const sk = new Sketch();
    sk.box(0, HOOK_H * 0.6, 0, 0.26, 0.3, 0.13, 'sub');
    sk.seg(0, HOOK_H * 0.6 - 0.15, 0, 0, 0.04, 0, 'sub');
    // the hook itself, a little J
    const J = [[0, 0.04], [0, -0.04], [0.04, -0.1], [0.1, -0.1], [0.13, -0.05]];
    for (let i = 0; i < J.length - 1; i++) sk.seg(J[i][0], J[i][1], 0, J[i + 1][0], J[i + 1][1], 0, 'sub');
    hook.add(lines(sk, 1));
  }

  // cable (2 falls) + 4 slings, rebuilt each frame in site space
  const rigPos = new Float32Array(6 * 6);
  const rigGeo = new THREE.BufferGeometry();
  const rigPosAttr = new THREE.BufferAttribute(rigPos, 3).setUsage(THREE.DynamicDrawUsage);
  rigGeo.setAttribute('position', rigPosAttr);
  const rigCol = new THREE.BufferAttribute(new Float32Array(12 * 3), 3);
  rigGeo.setAttribute('color', rigCol);
  const rig = new THREE.LineSegments(rigGeo, new THREE.LineBasicMaterial({ vertexColors: true }));
  rig.frustumCulled = false;
  rig.renderOrder = 1;
  site.add(rig);
  function paintRig() {
    for (let i = 0; i < 12; i++) {
      const c = i < 4 ? C.sub : C.dim;
      rigCol.array[i * 3] = c.r; rigCol.array[i * 3 + 1] = c.g; rigCol.array[i * 3 + 2] = c.b;
    }
    rigCol.needsUpdate = true;
  }
  paintRig();
  recolors.push(paintRig);

  /* ===== crane kinematics + operator program ===== */
  const crane = {
    th: 0, r: 3, y: TRAVEL_Y, steps: [], step: null, st: 0, ts: 1,
    carry: -1, carryYaw: 0, parked: false,
    hk: new THREE.Vector2(), hv: new THREE.Vector2(), tPrev: new THREE.Vector2(), snap: true,
  };
  function aim(x, z) {
    const dx = x - MAST.x, dz = z - MAST.z;
    return { th: Math.atan2(-dz, dx), r: clamp(Math.hypot(dx, dz), 1.1, JIB - 0.35) };
  }
  {
    const a = aim(PARK.x, PARK.z);
    crane.th = a.th; crane.r = a.r; crane.y = PARK.y;
  }
  function palletTop() { return NC + (PALLET_N - palletLeft); }

  function startStep(s) {
    const to = s.to ? (typeof s.to === 'function' ? s.to() : s.to) : {};
    s.from = { th: crane.th, r: crane.r, y: crane.y };
    const th = to.th ?? crane.th;
    s.goal = { th: crane.th + wrapPi(th - crane.th), r: to.r ?? crane.r, y: to.y ?? crane.y };
    const dth = Math.abs(s.goal.th - s.from.th), dr = Math.abs(s.goal.r - s.from.r), dy = Math.abs(s.goal.y - s.from.y);
    s.dur = s.wait ?? Math.max(s.min ?? 0.35, dth / SLEW_W, dr / TROLLEY_V, dy / HOIST_V);
    s.vertical = dy > 0.01 && dth < 0.01;
    crane.st = 0;
    crane.step = s;
  }
  function planFetch() {
    crane.parked = false;
    crane.steps = [
      { to: () => { const b = blocks[palletTop()]; return aim(b.home.x, b.home.z); }, min: 0.9 },
      { to: () => ({ y: blocks[palletTop()].home.y + 0.5 + SLING }) },
      { wait: 0.22, end: attach },
      { to: { y: TRAVEL_Y } },
    ];
  }
  function planDeliver() {
    const c = cells[crane.carry];
    crane.steps.push(
      { to: () => aim(c.x, c.z), min: 0.9 },
      { to: () => ({ y: c.y + 1 + SLING }), place: true, min: 0.5 },
      { wait: 0.18, end: release },
      { to: { y: TRAVEL_Y } },
    );
  }
  function planPark() {
    crane.parked = true;
    crane.steps = [];
    if (crane.y < TRAVEL_Y - 0.01) crane.steps.push({ to: { y: TRAVEL_Y } });
    crane.steps.push({ to: () => aim(PARK.x, PARK.z), min: 1 }, { to: { y: PARK.y } });
  }
  function attach() {
    const cnt = unclaimedCount();
    const ci = cnt ? unclaimed(Math.min(3, cnt - 1)) : -1;
    if (ci < 0) { planPark(); return; }
    reserved[ci] = 1;
    crane.carry = ci;
    crane.carryYaw = crane.th;
    blocks[ci].state = 'carried';
    blocks[palletTop()].state = 'hidden';
    palletLeft--;
    if (palletLeft === 0) restockPallet(0.5);
    crane.steps = [{ to: { y: TRAVEL_Y } }];
    planDeliver();
  }
  function release() {
    const ci = crane.carry;
    crane.carry = -1;
    if (ci >= 0) land(ci);
  }
  function restockPallet(delay) {
    palletLeft = PALLET_N;
    for (let j = 0; j < PALLET_N; j++) {
      const b = blocks[NC + j];
      b.state = 'restock';
      b.t = -(delay + (PALLET_N - 1 - j) * 0.09);
    }
  }

  function unclaimed(k) {
    let n = 0;
    for (const ci of order) if (!placed[ci] && !reserved[ci]) { if (n === k) return ci; n++; }
    return -1;
  }
  // Auto blocks must not fill the column above the crane's target cell, or the
  // hanging load would be lowered straight through them (happens during bursts).
  function autoPick() {
    const k = crane.carry;
    const c = k >= 0 ? cells[k] : null;
    for (const ci of order) {
      if (placed[ci] || reserved[ci]) continue;
      if (c && cells[ci].x === c.x && cells[ci].z === c.z && cells[ci].y > c.y) continue;
      return ci;
    }
    return -1;
  }
  function unclaimedCount() {
    let n = 0;
    for (const ci of order) if (!placed[ci] && !reserved[ci]) n++;
    return n;
  }

  /* ===== build state machine ===== */
  let phase = 'build', phaseT = 0;
  let autoT = 0.5, burstLeft = 0, boostT = 0;
  let lastStatus = '', lastHint = '';
  const status = (text, tone = '') => {
    const key = text + '|' + tone;
    if (key !== lastStatus) { lastStatus = key; api.setStatus(text, tone); }
  };
  const hint = (text) => { if (text !== lastHint) { lastHint = text; api.setHint(text); } };
  function buildStatus() {
    const pct = Math.round((placedCount / NC) * 100);
    status(`${boostT > 0 ? 'SPEED BURST' : 'BUILDING'} · ${pct}%`, 'accent');
  }
  function normalHint() {
    if (phase === 'build') hint(reduced ? 'DRAG TO ORBIT · TAP TO PLACE BLOCKS' : 'DRAG TO ORBIT · TAP TO BUILD FASTER');
    else hint(reduced ? 'DRAG TO ORBIT · TAP TO CLEAR SITE' : 'DRAG TO ORBIT · TAP TO REBUILD');
  }

  function land(ci) {
    const b = blocks[ci];
    b.state = 'settle'; b.rest = 'placed'; b.t = 0; b.ft = 0;
    b.dp.copy(b.home);
    placed[ci] = 1; reserved[ci] = 0;
    placedCount++;
    ring(b.home.x, b.home.y - 0.5 + 0.01, b.home.z);
    if (b.drop > 0) { drops[b.drop].fade = 0; b.drop = -1; }
    if (placedCount >= NC) complete();
    else buildStatus();
  }

  function spawnAuto(fast) {
    const ci = autoPick();
    if (ci < 0) return false;
    const b = blocks[ci];
    reserved[ci] = 1;
    b.state = 'lock'; b.t = 0;
    b.lockDur = fast ? 0.1 : 0.32;
    b.fallDur = fast ? 0.2 : 0.34;
    b.drop = allocDrop();
    if (b.drop > 0) {
      const d = drops[b.drop];
      d.x = b.home.x; d.z = b.home.z; d.y0 = b.home.y + DROP_H + 0.5; d.y1 = d.y0; d.a = 0;
    }
    return true;
  }

  function complete() {
    phase = 'complete'; phaseT = 0;
    burstLeft = 0; boostT = 0;
    status('BUILD COMPLETE · v0.1', 'accent');
    normalHint();
    // left-to-right accent sweep across the finished monogram
    for (let i = 0; i < NC; i++) blocks[i].ft = reduced ? 0 : -((cells[i].x + 6) * 0.06 + cells[i].y * 0.025) - 0.35;
    if (!reduced) planPark();
    else {
      // static state: crane parked, nothing hanging
      const a = aim(PARK.x, PARK.z);
      crane.steps = []; crane.step = null; crane.carry = -1;
      crane.th = a.th; crane.r = a.r; crane.y = PARK.y; crane.snap = true;
    }
  }

  function startClear(fast) {
    phase = 'clear'; phaseT = 0;
    scan.on = true; scan.y = -0.2; scan.speed = fast ? 7.5 : 4.2;
    status('CLEARING SITE…', '');
  }

  function finishClear() {
    phase = 'build'; phaseT = 0;
    scan.on = false;
    placedCount = 0;
    placed.fill(0); reserved.fill(0);
    for (let i = 0; i < NC; i++) blocks[i].state = 'hidden';
    autoT = 0.9;
    normalHint();
    buildStatus();
    // let a park move in progress finish smoothly; the operator re-plans after it
    crane.steps = []; crane.parked = false;
  }

  function resetInstant(n) {
    // used for the initial state and reduced motion: n blocks placed, nothing in flight
    placed.fill(0); reserved.fill(0); placedCount = 0;
    for (let i = 0; i < NB; i++) { const b = blocks[i]; b.state = 'hidden'; b.ft = 99; b.drop = -1; }
    for (const d of drops) d.on = false;
    for (const r of rings) r.on = false;
    scan.on = false;
    for (let k = 0; k < n; k++) {
      const ci = order[k];
      placed[ci] = 1; blocks[ci].state = 'placed'; placedCount++;
    }
    crane.steps = []; crane.step = null; crane.carry = -1;
    phase = placedCount >= NC ? 'complete' : 'build';
    syncPallet();
  }

  function settleAllInFlight() {
    // finish anything mid-air instantly (motion preference switched on)
    for (let i = 0; i < NC; i++) {
      const s = blocks[i].state;
      if (s === 'lock' || s === 'fall' || s === 'carried') {
        if (blocks[i].drop > 0) drops[blocks[i].drop].on = false;
        blocks[i].drop = -1;
        reserved[i] = 0;
        if (!placed[i]) { placed[i] = 1; placedCount++; }
        blocks[i].state = 'placed';
      } else if (s === 'settle') blocks[i].state = 'placed';
      else if (s === 'lift') blocks[i].state = 'hidden';
    }
    for (let j = NC; j < NB; j++) if (blocks[j].state === 'restock') blocks[j].state = 'stock';
    for (const d of drops) d.on = false;
    for (const r of rings) r.on = false;
    crane.carry = -1; crane.steps = []; crane.step = null; crane.parked = false;
    burstLeft = 0; boostT = 0;
    if (phase === 'clear') { resetInstant(0); phase = 'build'; }
    if (palletLeft <= 0) { palletLeft = PALLET_N; syncPallet(); }
  }

  // Reduced motion: the crane hangs the next block over its cell, frozen.
  function holdNext() {
    crane.steps = []; crane.step = null;
    const ci = unclaimed(0);
    if (ci < 0) {
      const a = aim(PARK.x, PARK.z);
      crane.th = a.th; crane.r = a.r; crane.y = PARK.y; crane.carry = -1;
    } else {
      if (palletLeft <= 0) palletLeft = PALLET_N;
      reserved[ci] = 1;
      crane.carry = ci;
      blocks[ci].state = 'carried';
      const a = aim(cells[ci].x, cells[ci].z);
      crane.th = a.th; crane.r = a.r; crane.y = TRAVEL_Y; crane.carryYaw = 0;
    }
    crane.snap = true;
    syncPallet();
  }
  function syncPallet() {
    for (let j = 0; j < PALLET_N; j++) blocks[NC + j].state = j >= PALLET_N - palletLeft ? 'stock' : 'hidden';
  }

  function enterReduced() {
    settleAllInFlight();
    // settling in-flight blocks can finish the build: never leave it at "BUILDING · 100%"
    if (phase === 'complete' || placedCount >= NC) { complete(); return; }
    phase = 'build';
    holdNext();
    normalHint();
    buildStatus();
  }

  function reducedTap() {
    if (phase === 'complete') {
      resetInstant(0);
      phase = 'build';
      palletLeft = PALLET_N;
      holdNext();
      normalHint();
      status('SITE CLEARED · BUILDING 0%', 'accent');
      return;
    }
    // place the hanging block + the next three, instantly
    let n = 0;
    if (crane.carry >= 0) {
      const ci = crane.carry;
      crane.carry = -1;
      placed[ci] = 1; reserved[ci] = 0; placedCount++;
      blocks[ci].state = 'placed'; blocks[ci].ft = 0;
      palletLeft--;
      n++;
    }
    while (n < 4) {
      const ci = unclaimed(0);
      if (ci < 0) break;
      placed[ci] = 1; placedCount++;
      blocks[ci].state = 'placed'; blocks[ci].ft = 0;
      n++;
    }
    if (placedCount >= NC) {
      const a = aim(PARK.x, PARK.z);
      crane.th = a.th; crane.r = a.r; crane.y = PARK.y; crane.snap = true;
      syncPallet();
      complete();
    } else {
      holdNext();
      buildStatus();
    }
  }

  /* ===== initial state ===== */
  if (reduced) {
    resetInstant(REDUCED_PLACED);
    palletLeft = 5;
    holdNext();
  } else {
    resetInstant(START_PLACED);
    palletLeft = PALLET_N;
    syncPallet();
  }
  normalHint();
  buildStatus();

  /* ===== orbit + camera ===== */
  const spin = new DragSpin(pivot, { auto: 0, pitchMin: -0.1, pitchMax: 0.22, sensitivity: 0.0065, idleDelay: 3 });
  const view = { D: 50, lookX: 0, lookY: 0 };
  const par = { x: 0, y: 0, tx: 0, ty: 0 };
  const fitPts = [];
  {
    const P = (x, y, z) => fitPts.push(new THREE.Vector3(x, y, z));
    for (const x of [SLAB.x0, SLAB.x1]) for (const z of [SLAB.z0, SLAB.z1]) P(x, GROUND, z);
    for (const x of [-6.3, 6.3]) { P(x, 8.9, -2); P(x, 8.9, 1); }
    P(MAST.x, MAST.h + APEX, MAST.z);
    for (const dx of [-1.15, 1.15]) for (const dz of [-1.15, 1.15]) P(PALLET.x + dx, GROUND, PALLET.z + dz);
    P(PALLET.x - 1, PALLET_TOP + 2, PALLET.z + 1);
    // jib & counter-jib at the working extremes
    const work = [aim(PALLET.x, PALLET.z).th, aim(-5, 0).th, aim(5, 0).th, aim(PARK.x, PARK.z).th];
    for (const th of work) {
      const c = Math.cos(th), s = -Math.sin(th);
      P(MAST.x + c * JIB, MAST.h + JIB_TOP, MAST.z + s * JIB);
      P(MAST.x - c * CJIB, MAST.h + 1.3, MAST.z - s * CJIB);
    }
    P(siteTag.position.x, siteTag.position.y - 0.5, siteTag.position.z);
  }
  const homeM = new THREE.Matrix4().makeRotationY(HOME_YAW)
    .multiply(new THREE.Matrix4().makeTranslation(-CENTER.x, -CENTER.y, -CENTER.z));
  const _v = new THREE.Vector3();

  function placeCamera(D, lx, ly) {
    camera.position.set(lx, ly + D * Math.sin(ELEV), D * Math.cos(ELEV));
    camera.lookAt(lx, ly, 0);
    camera.updateMatrixWorld();
  }
  function extents(D, lx, ly, out) {
    placeCamera(D, lx, ly);
    out[0] = out[2] = Infinity; out[1] = out[3] = -Infinity;
    for (const p of fitPts) {
      _v.copy(p).applyMatrix4(homeM).project(camera);
      out[0] = Math.min(out[0], _v.x); out[1] = Math.max(out[1], _v.x);
      out[2] = Math.min(out[2], _v.y); out[3] = Math.max(out[3], _v.y);
    }
    return out;
  }
  function fit(w, h) {
    const mx = 1 - (2 * 20) / w, top = 1 - (2 * 54) / h, bot = -1 + (2 * 46) / h;
    const ext = [0, 0, 0, 0];
    let lx = 0, ly = 0, D = 50;
    for (let pass = 0; pass < 4; pass++) {
      let lo = 5, hi = 400;
      for (let it = 0; it < 28; it++) {
        const mid = (lo + hi) / 2;
        extents(mid, lx, ly, ext);
        if (ext[0] >= -mx && ext[1] <= mx && ext[2] >= bot && ext[3] <= top) hi = mid; else lo = mid;
      }
      D = hi;
      extents(D, lx, ly, ext);
      const halfH = D * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      ly += (((ext[2] + ext[3]) / 2) - (top + bot) / 2) * halfH;
      lx += ((ext[0] + ext[1]) / 2) * halfH * camera.aspect;
    }
    view.D = D; view.lookX = lx; view.lookY = ly;
  }

  /* ===== per-frame writers ===== */
  const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
  const _e = new THREE.Euler();
  const corner = Array.from({ length: 8 }, () => new THREE.Vector3());
  const _col = new THREE.Color();
  const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
  const _t = new THREE.Vector3();

  function writeBlock(i, b) {
    const o = i * 24;
    if (b.state === 'hidden' || (b.state === 'restock' && b.t < 0)) {
      fills.setMatrixAt(i, ZERO);
      for (let k = 0; k < 24; k++) eCol[(o + k) * 4 + 3] = 0;
      return;
    }
    _e.set(b.rx, b.ry, 0);
    _q.setFromEuler(_e);
    _s.set(b.sx * BLOCK, b.sy * BLOCK, b.sx * BLOCK);
    _m.compose(b.dp, _q, _s);
    fills.setMatrixAt(i, b.solid ? _m : ZERO);
    for (let k = 0; k < 8; k++) corner[k].fromArray(UNIT[k]).applyMatrix4(_m);
    const base = b.pallet ? C.dim : C.fg;
    _col.copy(base).lerp(C.accent, b.accent);
    for (let k = 0; k < 24; k++) {
      const c = corner[BOX_EDGES[k]], p = (o + k) * 3, q = (o + k) * 4;
      ePos[p] = c.x; ePos[p + 1] = c.y; ePos[p + 2] = c.z;
      eCol[q] = _col.r; eCol[q + 1] = _col.g; eCol[q + 2] = _col.b; eCol[q + 3] = b.alpha;
    }
  }

  function stepBlock(b, i, dt) {
    b.rx = 0; b.ry = 0; b.sx = 1; b.sy = 1; b.alpha = 1; b.accent = 0; b.solid = true;
    if (b.ft < FLASH) {
      b.ft += dt;
      if (b.ft >= 0) b.accent = 1 - easeOut(clamp(b.ft / FLASH, 0, 1));
    }
    switch (b.state) {
      case 'placed':
      case 'stock':
        b.dp.copy(b.home);
        break;
      case 'settle': {
        b.t += dt;
        const k = Math.exp(-9 * b.t) * Math.cos(17 * b.t);
        b.sy = 1 - 0.13 * k;
        b.sx = 1 + 0.06 * k;
        b.dp.copy(b.home);
        b.dp.y -= (1 - b.sy) * 0.5 * BLOCK;
        if (b.t > 0.9) b.state = b.rest;
        break;
      }
      case 'lock': {
        b.t += dt;
        const p = clamp(b.t / b.lockDur, 0, 1);
        b.dp.copy(b.home); b.dp.y += DROP_H;
        b.sx = b.sy = 0.6 + 0.4 * easeOut(p);
        b.alpha = p;
        b.accent = 1;
        b.solid = false; // accent wireframe first, it solidifies as it drops
        if (b.drop > 0) { const d = drops[b.drop]; d.y1 = lerp(d.y0, b.home.y + 0.5, easeOut(p)); d.a = p; }
        if (p >= 1) { b.state = 'fall'; b.t = 0; }
        break;
      }
      case 'fall': {
        b.t += dt;
        const p = clamp(b.t / b.fallDur, 0, 1);
        b.dp.copy(b.home); b.dp.y += DROP_H * (1 - easeIn(p));
        b.accent = 1;
        if (b.drop > 0) { const d = drops[b.drop]; d.y0 = b.dp.y - 0.5; d.y1 = b.home.y + 0.5; d.a = 1; }
        if (p >= 1) land(i);
        break;
      }
      case 'carried': {
        b.dp.set(crane.hk.x, crane.y - SLING - 0.5, crane.hk.y);
        b.ry = crane.carryYaw;
        break;
      }
      case 'lift': {
        b.t += dt;
        const p = clamp(b.t / 0.85, 0, 1), e = easeIn(p);
        b.dp.copy(b.home); b.dp.y += 1.8 * e;
        b.ry = b.spin * e; b.rx = b.tumble * e;
        b.sx = b.sy = 1 - 0.8 * e;
        b.alpha = 1 - smooth(p);
        b.solid = b.alpha > 0.5; // fills can't fade: drop them, finish as a fading wireframe
        b.accent = Math.min(1, p * 3);
        if (p >= 1) b.state = 'hidden';
        break;
      }
      case 'restock': {
        b.t += dt;
        if (b.t < 0) break;
        const p = clamp(b.t / 0.32, 0, 1);
        b.dp.copy(b.home); b.dp.y += 2.4 * (1 - easeIn(p));
        b.alpha = Math.min(1, p * 2.5);
        b.solid = b.alpha > 0.6;
        if (p >= 1) { b.state = 'settle'; b.rest = 'stock'; b.t = 0; b.ft = 99; }
        break;
      }
      default:
        break;
    }
  }

  function writeGhosts(t) {
    const pulse = 0.55 + 0.45 * Math.sin(t * 7);
    for (let i = 0; i < NC; i++) {
      let c = C.dim, a = 0.7;
      const s = blocks[i].state;
      if (placed[i] && s !== 'lift') a = 0;
      else if (reserved[i]) { c = C.accent; a = crane.carry === i ? (reduced ? 1 : pulse) : 1; }
      const o = i * 24 * 4;
      for (let k = 0; k < 24; k++) {
        const q = o + k * 4;
        gCol[q] = c.r; gCol[q + 1] = c.g; gCol[q + 2] = c.b; gCol[q + 3] = a;
      }
    }
    gColAttr.needsUpdate = true;
  }

  function writeDrops(dt) {
    // slot 0: the crane's plumb line from the hanging block to its cell
    const d0 = drops[CRANE_DROP];
    if (crane.carry >= 0) {
      const b = blocks[crane.carry];
      // only once the load is arriving over its cell: a "predicted landing" guide
      const off = Math.hypot(b.dp.x - b.home.x, b.dp.z - b.home.z);
      d0.on = true; d0.x = b.dp.x; d0.z = b.dp.z;
      d0.y0 = b.dp.y - 0.5; d0.y1 = b.home.y + 0.5;
      d0.a = 0.9 * clamp(1 - off / 1.2, 0, 1);
      if (d0.y0 - d0.y1 < 0.05 || d0.a <= 0) d0.on = false;
    } else d0.on = false;
    for (let i = 0; i < N_DROP; i++) {
      const d = drops[i];
      if (d.fade >= 0) {
        d.fade += dt;
        d.a = 1 - d.fade / 0.3;
        if (d.a <= 0) { d.on = false; d.fade = -1; }
      }
      const p = i * 6, q = i * 8;
      const a = d.on ? clamp(d.a, 0, 1) : 0;
      dPos[p] = d.x; dPos[p + 1] = d.y0; dPos[p + 2] = d.z;
      dPos[p + 3] = d.x; dPos[p + 4] = d.y1; dPos[p + 5] = d.z;
      dDist[i * 2] = 20 - d.y0; dDist[i * 2 + 1] = 20 - d.y1; // dashes anchored in world space
      for (let v = 0; v < 2; v++) {
        dCol[q + v * 4] = C.accent.r; dCol[q + v * 4 + 1] = C.accent.g; dCol[q + v * 4 + 2] = C.accent.b;
        dCol[q + v * 4 + 3] = a;
      }
    }
    dPosAttr.needsUpdate = true; dColAttr.needsUpdate = true; dDistAttr.needsUpdate = true;
  }

  let fxN = 0;
  function fxSeg(ax, ay, az, bx, by, bz, a) {
    const p = fxN * 6, q = fxN * 8;
    fPos[p] = ax; fPos[p + 1] = ay; fPos[p + 2] = az; fPos[p + 3] = bx; fPos[p + 4] = by; fPos[p + 5] = bz;
    for (let v = 0; v < 2; v++) {
      fCol[q + v * 4] = C.accent.r; fCol[q + v * 4 + 1] = C.accent.g; fCol[q + v * 4 + 2] = C.accent.b; fCol[q + v * 4 + 3] = a;
    }
    fxN++;
  }
  function writeFx(dt) {
    fxN = 0;
    for (const r of rings) {
      if (!r.on) continue;
      r.t += dt;
      const p = r.t / 0.5;
      if (p >= 1) { r.on = false; continue; }
      const h = 0.5 + 0.45 * easeOut(p), a = (1 - p) * 0.85;
      fxSeg(r.x - h, r.y, r.z - h, r.x + h, r.y, r.z - h, a);
      fxSeg(r.x + h, r.y, r.z - h, r.x + h, r.y, r.z + h, a);
      fxSeg(r.x + h, r.y, r.z + h, r.x - h, r.y, r.z + h, a);
      fxSeg(r.x - h, r.y, r.z + h, r.x - h, r.y, r.z - h, a);
    }
    if (scan.on) {
      const y = scan.y, x0 = -6.0, x1 = 6.0, z0 = -0.75, z1 = 0.75, a = 0.95;
      fxSeg(x0, y, z0, x1, y, z0, a); fxSeg(x1, y, z0, x1, y, z1, a);
      fxSeg(x1, y, z1, x0, y, z1, a); fxSeg(x0, y, z1, x0, y, z0, a);
      for (const x of [x0, x1]) { fxSeg(x, y, z1, x, y - 0.35, z1, a * 0.6); fxSeg(x, y, z0, x, y - 0.35, z0, a * 0.6); }
    }
    for (let i = fxN; i < FX_SEGS; i++) { fCol[i * 8 + 3] = 0; fCol[i * 8 + 7] = 0; }
    fPosAttr.needsUpdate = true; fColAttr.needsUpdate = true;
  }

  let rigN = 0;
  const put = (x, y, z) => { rigPos[rigN++] = x; rigPos[rigN++] = y; rigPos[rigN++] = z; };
  const SLING_UV = [-0.42, -0.42, 0.42, -0.42, 0.42, 0.42, -0.42, 0.42];
  function writeRig() {
    const c = Math.cos(crane.th), s = Math.sin(crane.th);
    const px = s * 0.06, pz = c * 0.06; // perpendicular to the jib, for the two cable falls
    const tx = MAST.x + crane.r * c, tz = MAST.z - crane.r * s, ty = MAST.h + JIB_Y - 0.18;
    const hx = crane.hk.x, hz = crane.hk.y, hy = crane.y + HOOK_H * 0.6 + 0.15;
    rigN = 0;
    put(tx + px, ty, tz + pz); put(hx + px * 0.6, hy, hz + pz * 0.6);
    put(tx - px, ty, tz - pz); put(hx - px * 0.6, hy, hz - pz * 0.6);
    if (crane.carry >= 0) {
      const b = blocks[crane.carry];
      const yc = Math.cos(b.ry), ys = Math.sin(b.ry), top = b.dp.y + 0.5 * BLOCK;
      for (let k = 0; k < 4; k++) {
        const u = SLING_UV[k * 2], w = SLING_UV[k * 2 + 1];
        put(hx, crane.y, hz);
        put(b.dp.x + u * yc + w * ys, top, b.dp.z - u * ys + w * yc);
      }
    } else {
      for (let k = 0; k < 8; k++) put(hx, crane.y, hz);
    }
    rigPosAttr.needsUpdate = true;
    hook.position.set(hx, crane.y, hz);
    hook.rotation.y = crane.carry >= 0 ? blocks[crane.carry].ry : crane.th;
  }

  /* ===== simulation ===== */
  function simulate(dt) {
    phaseT += dt;
    if (boostT > 0) {
      boostT = Math.max(0, boostT - dt);
      if (boostT === 0 && phase === 'build') buildStatus();
    }
    crane.ts = lerp(crane.ts, boostT > 0 ? 2.3 : 1, damp(4, dt));

    if (phase === 'build') {
      autoT -= dt;
      if (autoT <= 0) {
        const fast = burstLeft > 0;
        if (spawnAuto(fast)) {
          if (fast) burstLeft--;
          autoT += burstLeft > 0 ? BURST_EVERY : AUTO_EVERY;
        } else {
          // nothing claimable: either the build is fully claimed, or the only free
          // cells sit above the crane's target. Retry soon; keep the burst for later.
          if (unclaimedCount() === 0) burstLeft = 0;
          autoT += fast ? BURST_EVERY : 0.3;
        }
        if (autoT < 0) autoT = 0;
      }
    } else if (phase === 'complete') {
      if (phaseT > HOLD_COMPLETE) startClear(false);
    } else if (phase === 'clear') {
      scan.y += scan.speed * dt;
      for (let i = 0; i < NC; i++) {
        const b = blocks[i];
        if (b.state === 'placed' || b.state === 'settle') {
          if (b.home.y - 0.5 < scan.y) {
            b.state = 'lift'; b.t = 0; placed[i] = 0;
            b.spin = (rand() - 0.5) * 2.6; b.tumble = (rand() - 0.5) * 1.4;
          }
        }
      }
      if (scan.y > 7.4) {
        scan.on = false;
        let busy = false;
        for (let i = 0; i < NC; i++) if (blocks[i].state === 'lift') busy = true;
        if (!busy) finishClear();
      }
    }

    // crane operator
    if (!crane.step) {
      if (crane.steps.length) startStep(crane.steps.shift());
      else if (phase === 'build') {
        if (crane.carry >= 0) planDeliver();
        else if (unclaimedCount() >= 3) {
          if (blocks[palletTop()] && blocks[palletTop()].state === 'stock') planFetch();
        } else if (!crane.parked) planPark();
      } else if (!crane.parked) planPark();
    }
    const s = crane.step;
    if (s) {
      crane.st += dt * crane.ts;
      const p = clamp(crane.st / s.dur, 0, 1), e = easeInOut(p);
      crane.th = lerp(s.from.th, s.goal.th, e);
      crane.r = lerp(s.from.r, s.goal.r, e);
      crane.y = lerp(s.from.y, s.goal.y, e);
      if (s.place && crane.carry >= 0) {
        // the load is guided square to the grid as it is lowered
        const target = Math.round(crane.th / (Math.PI / 2)) * (Math.PI / 2);
        crane.carryYaw = lerp(crane.th, target, smooth(clamp(p * 2.2, 0, 1)));
      } else if (crane.carry >= 0) crane.carryYaw = crane.th;
      if (p >= 1) {
        crane.step = null;
        if (s.end) s.end();
      }
    }
  }

  function updateHook(dt) {
    const c = Math.cos(crane.th), sn = Math.sin(crane.th);
    const tx = MAST.x + crane.r * c, tz = MAST.z - crane.r * sn;
    if (crane.snap || dt <= 0 || reduced) {
      if (crane.snap || reduced) { crane.hk.set(tx, tz); crane.hv.set(0, 0); }
      crane.tPrev.set(tx, tz);
      crane.snap = false;
      return;
    }
    // hook as a damped pendulum chasing the trolley
    const vtx = (tx - crane.tPrev.x) / dt, vtz = (tz - crane.tPrev.y) / dt;
    crane.tPrev.set(tx, tz);
    const vert = crane.step ? (crane.step.vertical || crane.step.wait != null) : true;
    const k = 15, cd = vert ? 9 : 2.4;
    const ax = k * (tx - crane.hk.x) + cd * (vtx - crane.hv.x);
    const az = k * (tz - crane.hk.y) + cd * (vtz - crane.hv.y);
    crane.hv.x += ax * dt; crane.hv.y += az * dt;
    crane.hk.x += crane.hv.x * dt; crane.hk.y += crane.hv.y * dt;
    const ox = crane.hk.x - tx, oz = crane.hk.y - tz, ol = Math.hypot(ox, oz);
    if (ol > 0.55) { crane.hk.x = tx + (ox / ol) * 0.55; crane.hk.y = tz + (oz / ol) * 0.55; }
  }

  function poseCrane() {
    slew.rotation.y = crane.th;
    trolley.position.x = crane.r;
  }

  return {
    update(dt, t) {
      if (!!api.reducedMotion !== reduced) {
        reduced = !!api.reducedMotion;
        if (reduced) enterReduced();
        else {
          settleAllInFlight();
          crane.snap = true;
          if (phase === 'complete' || placedCount >= NC) complete();
          else { phase = 'build'; normalHint(); buildStatus(); }
        }
      }

      // orbit: spring back to the home 3/4 view after a while
      if (!reduced && spin.idle > 3.5 && !api.pointer.dragging) {
        const home = HOME_YAW + 0.05 * Math.sin(t * 0.23);
        spin.yaw = home + wrapPi(spin.yaw - home);
        const k = damp(1.3, dt);
        spin.yaw += (home - spin.yaw) * k;
        spin.pitch += (0 - spin.pitch) * k;
        spin.vYaw = 0;
      }
      spin.update(dt);

      if (!reduced) {
        par.x += (par.tx - par.x) * damp(3, dt);
        par.y += (par.ty - par.y) * damp(3, dt);
      } else { par.x = par.y = 0; }
      camera.position.set(view.lookX + par.x * 1.4, view.lookY + view.D * Math.sin(ELEV) + par.y * 0.9, view.D * Math.cos(ELEV));
      camera.lookAt(view.lookX, view.lookY, 0);

      if (!reduced && dt > 0) simulate(dt);
      updateHook(dt);
      poseCrane();

      for (let i = 0; i < NB; i++) { stepBlock(blocks[i], i, dt); writeBlock(i, blocks[i]); }
      fills.instanceMatrix.needsUpdate = true;
      ePosAttr.needsUpdate = true; eColAttr.needsUpdate = true;
      writeRig();
      writeGhosts(t);
      writeDrops(dt);
      writeFx(dt);
    },

    resize(w, h) { fit(w, h); },

    setTheme(p) {
      pal = p;
      loadColors();
      for (const f of recolors) f();
      siteTag.userData.set(null, { color: p.css.dim, border: p.css.mid });
    },

    onTap() {
      if (reduced) { reducedTap(); return; }
      if (phase === 'build') {
        burstLeft = Math.min(burstLeft + BURST_N, BURST_N * 2);
        boostT = 3;
        autoT = Math.min(autoT, 0.02);
        buildStatus();
      } else if (phase === 'complete') {
        startClear(true);
      } else if (phase === 'clear') {
        scan.speed = 9;
      }
    },

    onDrag(dx, dy) { spin.drag(dx, dy); },
    onHover(ndc) { par.tx = ndc.x; par.ty = ndc.y; },
    onLeave() { par.tx = 0; par.ty = 0; },

    dispose() {
      // Everything lives under api.scene and is disposed by the runner.
    },
  };
}
