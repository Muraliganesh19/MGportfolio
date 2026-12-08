/* ==========================================================
   kshithi.js — KSHITHI-ONE · AI-powered GIS platform

   A terrain tile (procedural fbm + river valley, GIS hillshade,
   contour lines) cut into a jittered 9×9 cadastral grid.
   A wireframe Earth-observation satellite makes push-broom passes
   overhead; as its swath crosses a parcel the CNN's land-use class
   fades in as map symbology:
     AGRICULTURE  furrow hatching        FOREST   instanced cone trees
     WATER        ripple strokes         BUILT-UP instanced blocks
     BARREN       sparse stipple
   Tap / Enter toggles 2023 ↔ 2025: forest/farm parcels turn
   built-up and are flagged as encroachments (alert red).
   Idle: passes alternate the year every ~9 s.

   Per-parcel state (reveal / hover / alert / flash / change) lives
   in a tiny DataTexture that every merged / instanced shader reads,
   so the whole map is ~20 draw calls.
========================================================== */

import { THREE, DragSpin, makeLabel, rng, clamp, lerp, FONT_MONO } from './common.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export const options = { fov: 30, near: 0.1, far: 120 };

/* ---------- constants ---------- */
const N = 9;                 // parcels per side
const SIZE = 6;
const HALF = SIZE / 2;
const CELL = SIZE / N;
const G = 96;                // heightmap resolution (cells per side)
const GS = SIZE / G;
const BASE_Y = -0.72;        // bottom of the terrain block
const WATER_Y = -0.1;        // river surface
const SW = 128;              // state texture width (>= N*N)
const YEARS = ['2023', '2025'];
const AGRI = 0, FOREST = 1, WATER = 2, BUILT = 3, BARREN = 4;
const CLASS_NAME = ['AGRICULTURE', 'FOREST', 'WATER', 'BUILT-UP', 'BARREN'];
const TONE = [0.05, 0.1, 0.0, 0.15, 0.015];   // parcel fill tone (alpha of fg) per class

// satellite pass: straight ground track along +x, on a gentle orbital arc
const PERIOD = 9;            // s per pass (= year auto-toggle cadence)
const X_END = 6.6;           // pass spans x ∈ [-X_END, X_END]
const ORBIT_R = 15;
const SAT_ALT = 2.5;         // altitude above origin at zenith
const ORBIT_Y0 = SAT_ALT - ORBIT_R;
const HOLD = 14;             // s the auto cycle stays paused after a tap
// the satellite is only drawn while it is over / just off the tile: beyond that its arc
// heads towards the frame edges, the legend and (at yaws where it points at the camera) the hint
const SAT_FADE0 = 3.45, SAT_FADE1 = 4.25;   // |x| where it starts fading → fully gone

/* ---------- deterministic terrain ---------- */
const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

function hash(ix, iz) {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iz | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function vnoise(x, z) {
  const ix = Math.floor(x), iz = Math.floor(z);
  const fx = x - ix, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
  return lerp(lerp(hash(ix, iz), hash(ix + 1, iz), ux), lerp(hash(ix, iz + 1), hash(ix + 1, iz + 1), ux), uz);
}
function fbm(x, z) {
  let s = 0, a = 0.5, f = 1;
  for (let o = 0; o < 4; o++) { s += a * vnoise(x * f, z * f); f *= 2.07; a *= 0.5; }
  return s / 0.9375;
}
const riverZ = (x) => 0.55 * Math.sin(x * 0.85 + 0.5) - 0.16 * x - 0.45;
const riverSlope = (x) => 0.4675 * Math.cos(x * 0.85 + 0.5) - 0.16;
/** signed distance to the river centreline (+ = north bank, towards +z) */
function riverDist(x, z) { const s = riverSlope(x); return (z - riverZ(x)) / Math.sqrt(1 + s * s); }

function height(x, z) {
  const sd = riverDist(x, z), d = Math.abs(sd);
  const n = fbm(x * 0.36 + 11.3, z * 0.36 + 4.7) - 0.5;
  const fine = fbm(x * 1.25 + 2.0, z * 1.25 - 6.0) - 0.5;
  const flood = sstep(0.3, 1.5, d);                       // flat floodplain near the river
  const hills = 0.62 * sstep(0.9, 3.4, sd);              // north bank rises into wooded hills
  const plain = 0.05 * sstep(0.6, 2.6, -sd);             // south bank: gentle plain
  const relief = (0.5 * n + 0.07 * fine) * flood * (0.45 + 0.9 * sstep(0.5, 3, sd));
  const carve = 0.34 * Math.exp(-((d / 0.42) ** 2));     // river valley
  return 0.04 + hills + plain + relief - carve;
}

/* height grid + bilinear sampler (matches the rendered mesh closely) */
const HG = new Float32Array((G + 1) * (G + 1));
for (let r = 0; r <= G; r++) for (let c = 0; c <= G; c++) HG[r * (G + 1) + c] = height(-HALF + c * GS, -HALF + r * GS);
function hs(x, z) {
  const fx = clamp((x + HALF) / GS, 0, G - 1e-6), fz = clamp((z + HALF) / GS, 0, G - 1e-6);
  const c = Math.floor(fx), r = Math.floor(fz), tx = fx - c, tz = fz - r, i = r * (G + 1) + c;
  return lerp(lerp(HG[i], HG[i + 1], tx), lerp(HG[i + G + 1], HG[i + G + 2], tx), tz);
}
/** draping height: terrain, or the water surface where the river is */
const hd = (x, z) => Math.max(hs(x, z), WATER_Y);

/* ---------- small helpers ---------- */
const pad2 = (n) => String(n).padStart(2, '0');
function mixHex(a, b, t) {
  const ch = (s) => [(s >> 16) & 255, (s >> 8) & 255, s & 255];
  const A = ch(a), B = ch(b);
  return (Math.round(lerp(A[0], B[0], t)) << 16) | (Math.round(lerp(A[1], B[1], t)) << 8) | Math.round(lerp(A[2], B[2], t));
}
const lum = (h) => ((h >> 16) & 255) + ((h >> 8) & 255) + (h & 255);

/** convex polygon (array of [x,z]) helpers */
function scalePoly(poly, c, k) { return poly.map(([x, z]) => [c[0] + (x - c[0]) * k, c[1] + (z - c[1]) * k]); }
function inwardEdges(poly, c) {
  return poly.map((a, i) => {
    const b = poly[(i + 1) % poly.length];
    let nx = -(b[1] - a[1]), nz = b[0] - a[0];
    if (nx * (c[0] - a[0]) + nz * (c[1] - a[1]) < 0) { nx = -nx; nz = -nz; }
    return { a, nx, nz };
  });
}
function inside(edgesIn, x, z, margin = 0) {
  for (const e of edgesIn) {
    const l = Math.hypot(e.nx, e.nz);
    if ((e.nx * (x - e.a[0]) + e.nz * (z - e.a[1])) / l < margin) return false;
  }
  return true;
}
/** clip the line o + t·d against a convex polygon → [t0, t1] | null */
function clipLine(edgesIn, ox, oz, dx, dz) {
  let t0 = -Infinity, t1 = Infinity;
  for (const e of edgesIn) {
    const num = e.nx * (ox - e.a[0]) + e.nz * (oz - e.a[1]);
    const den = e.nx * dx + e.nz * dz;
    if (Math.abs(den) < 1e-9) { if (num < 0) return null; continue; }
    const t = -num / den;
    if (den > 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t);
  }
  return t0 < t1 ? [t0, t1] : null;
}

/** accumulates LineSegments vertices (+ an optional vec3 attribute per vertex) */
class LineBuf {
  constructor() { this.pos = []; this.att = []; }
  seg(ax, ay, az, bx, by, bz, a0 = 0, a1 = 0, a2 = 0) {
    this.pos.push(ax, ay, az, bx, by, bz);
    this.att.push(a0, a1, a2, a0, a1, a2);
  }
  /** polyline draped on the terrain, subdivided every `step` */
  drape(ax, az, bx, bz, lift, a0 = 0, a1 = 0, a2 = 0, step = 0.08, dryOnly = false) {
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / step));
    let px = ax, pz = az, py = hd(ax, az) + lift, pw = hs(ax, az) < WATER_Y + 0.004;
    for (let k = 1; k <= n; k++) {
      const t = k / n, x = ax + (bx - ax) * t, z = az + (bz - az) * t, y = hd(x, z) + lift;
      const wet = hs(x, z) < WATER_Y + 0.004;
      if (!dryOnly || (!wet && !pw)) this.seg(px, py, pz, x, y, z, a0, a1, a2);
      px = x; py = y; pz = z; pw = wet;
    }
  }
  geometry(attName) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    if (attName) g.setAttribute(attName, new THREE.Float32BufferAttribute(this.att, 3));
    return g;
  }
}

/* ---------- shaders ---------- */
const GLSL_STATE = /* glsl */ `
uniform sampler2D uState;
uniform float uStateW;
uniform float uPulse;
uniform float uTime;
uniform float uMotion;
uniform vec3 uAccent;
uniform vec3 uAlert;
// row 0: reveal, hover, alert, flash      row 1: change (0 = 2023 · 1 = 2025)
vec4 stA(float id) { return texture2D(uState, vec2((id + 0.5) / uStateW, 0.25)); }
vec4 stB(float id) { return texture2D(uState, vec2((id + 0.5) / uStateW, 0.75)); }
// mode 0 always · 1 only in 2023 · 2 only in 2025
float modeVis(float mode, float ch) { return mode < 0.5 ? 1.0 : (mode < 1.5 ? 1.0 - ch : ch); }
vec4 tintC(vec3 c, float a, vec4 A, float vis, float kH, float kA) {
  float al = A.b * kA;
  c = mix(c, uAlert, al);
  a = mix(a, vis * (0.45 + 0.55 * uPulse), al);
  float hl = max(A.g, A.a * 0.85) * kH;
  c = mix(c, uAccent, hl);
  a = mix(a, max(a, vis), hl);
  return vec4(c, a);
}
`;
const FRAG_VC = /* glsl */ `
varying vec4 vC;
void main() {
  if (vC.a < 0.003) discard;
  gl_FragColor = vC;
  #include <colorspace_fragment>
}
`;

/* ==========================================================
   scene
========================================================== */
export default function create(api) {
  const { scene, camera, renderer } = api;
  let pal = api.palette;
  const touchQuery = window.matchMedia('(hover: none)');
  const R = rng(20250607);

  const root = new THREE.Group();
  root.rotation.y = -0.6;
  scene.add(root);
  const spin = new DragSpin(root, { auto: 0.07, pitchMin: -0.1, pitchMax: 0.14, sensitivity: 0.007 });

  /* ---------- per-parcel state texture ---------- */
  const NP = N * N;
  const stateData = new Uint8Array(SW * 2 * 4);
  const stateTex = new THREE.DataTexture(stateData, SW, 2, THREE.RGBAFormat, THREE.UnsignedByteType);
  stateTex.magFilter = stateTex.minFilter = THREE.NearestFilter;
  stateTex.generateMipmaps = false;
  stateTex.needsUpdate = true;

  const reveal = new Float32Array(NP), revealT = new Float32Array(NP);
  const hover = new Float32Array(NP), hoverT = new Float32Array(NP);
  const alert = new Float32Array(NP), alertT = new Float32Array(NP);
  const flash = new Float32Array(NP);
  const ch = new Float32Array(NP), chT = new Float32Array(NP), chDelay = new Float32Array(NP);
  const visited = new Uint8Array(NP);

  /* shared uniforms (objects are shared by reference across materials) */
  const col = (h) => new THREE.Color(h);
  const U = {
    uState: { value: stateTex }, uStateW: { value: SW },
    uPulse: { value: 1 }, uTime: { value: 0 }, uMotion: { value: 1 }, uPx: { value: 1 },
    uFg: { value: col(pal.fg) }, uSub: { value: col(pal.sub) }, uDim: { value: col(pal.dim) },
    uMid: { value: col(pal.mid) }, uFaint: { value: col(pal.faint) },
    uAccent: { value: col(pal.accent) }, uAlert: { value: col(pal.alert) },
  };

  /* ---------- parcels: jittered grid ---------- */
  const corners = [];
  for (let i = 0; i <= N; i++) {
    corners.push([]);
    for (let j = 0; j <= N; j++) {
      const jx = j === 0 || j === N ? 0 : (R() - 0.5) * CELL * 0.42;
      const jz = i === 0 || i === N ? 0 : (R() - 0.5) * CELL * 0.42;
      corners[i].push([-HALF + j * CELL + jx, -HALF + i * CELL + jz]);
    }
  }
  const VILLAGE = [0.75, riverZ(0.75) + 1.15];   // settlement on the north bank, below the woods
  const HAMLET = [-1.75, riverZ(-1.75) - 1.35];
  const parcels = [];
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const quad = [corners[i][j], corners[i][j + 1], corners[i + 1][j + 1], corners[i + 1][j]];
    const c = [(quad[0][0] + quad[1][0] + quad[2][0] + quad[3][0]) / 4, (quad[0][1] + quad[1][1] + quad[2][1] + quad[3][1]) / 4];
    const outline = scalePoly(quad, c, 0.9);
    const inner = scalePoly(quad, c, 0.76);
    const sd = riverDist(c[0], c[1]);
    const h = hs(c[0], c[1]);
    const r = R();
    let cls;
    if (h < WATER_Y + 0.02 || Math.abs(sd) < 0.22) cls = WATER;
    else if (Math.hypot(c[0] - VILLAGE[0], c[1] - VILLAGE[1]) < 0.62 || Math.hypot(c[0] - HAMLET[0], c[1] - HAMLET[1]) < 0.4) cls = BUILT;
    else if (sd > 1.25) cls = h > 0.66 || r < 0.1 ? BARREN : FOREST;
    else cls = r < 0.1 ? BARREN : r < 0.16 && sd < -0.8 ? FOREST : AGRI;
    const confBase = cls === WATER ? 0.9 : cls === BUILT ? 0.82 : cls === BARREN ? 0.64 : 0.7;
    parcels.push({
      id: i * N + j, row: i, col: j, quad, c, outline, inner,
      innerE: inwardEdges(inner, c), outlineE: inwardEdges(outline, c),
      angle: Math.atan2(quad[1][1] - quad[0][1], quad[1][0] - quad[0][0]),
      cls, changed: false,
      conf: Math.min(0.97, confBase + R() * 0.24),
      conf2: 0.7 + R() * 0.2,
      nSchemes: 2 + (R() < 0.35 ? 1 : 0),
      r2: R(),
    });
  }
  /* encroachment candidates: woods + one farm closest to the settlement */
  const near = (cls) => parcels.filter((p) => p.cls === cls)
    .sort((a, b) => Math.hypot(a.c[0] - VILLAGE[0], a.c[1] - VILLAGE[1]) - Math.hypot(b.c[0] - VILLAGE[0], b.c[1] - VILLAGE[1]));
  const changedList = [...near(FOREST).slice(0, 2), ...near(AGRI).slice(0, 1)];
  changedList.forEach((p) => { p.changed = true; });

  /* ---------- terrain mesh with baked hillshade ---------- */
  const terrainGeo = new THREE.BufferGeometry();
  const tPos = new Float32Array((G + 1) * (G + 1) * 3);
  const tShade = new Float32Array((G + 1) * (G + 1));
  const L = new THREE.Vector3(-1, 1.25, -0.8).normalize();       // NW sun, the classic GIS hillshade
  for (let r = 0; r <= G; r++) for (let c = 0; c <= G; c++) {
    const k = r * (G + 1) + c;
    tPos[k * 3] = -HALF + c * GS; tPos[k * 3 + 1] = HG[k]; tPos[k * 3 + 2] = -HALF + r * GS;
    const hx = (HG[r * (G + 1) + Math.min(G, c + 1)] - HG[r * (G + 1) + Math.max(0, c - 1)]) / (2 * GS);
    const hz = (HG[Math.min(G, r + 1) * (G + 1) + c] - HG[Math.max(0, r - 1) * (G + 1) + c]) / (2 * GS);
    const zf = 2.6;                                                // vertical exaggeration for the shading
    const nx = -hx * zf, ny = 1, nz = -hz * zf, nl = Math.hypot(nx, ny, nz);
    const s = (nx * L.x + ny * L.y + nz * L.z) / nl;
    tShade[k] = clamp((s - 0.3) / 0.62, 0, 1);
  }
  const tIdx = [];
  for (let r = 0; r < G; r++) for (let c = 0; c < G; c++) {
    const a = r * (G + 1) + c, b = a + 1, d = a + G + 1, e = d + 1;
    tIdx.push(a, d, b, b, d, e);
  }
  terrainGeo.setAttribute('position', new THREE.BufferAttribute(tPos, 3));
  terrainGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(tPos.length), 3));
  terrainGeo.setIndex(tIdx);
  const terrainMat = new THREE.MeshBasicMaterial({ vertexColors: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  const terrain = new THREE.Mesh(terrainGeo, terrainMat);
  root.add(terrain);

  /* water surface: one flat plane; the terrain hides it everywhere above the waterline */
  const waterGeo = new THREE.PlaneGeometry(SIZE, SIZE);
  waterGeo.rotateX(-Math.PI / 2);
  waterGeo.translate(0, WATER_Y, 0);
  const waterMat = new THREE.MeshBasicMaterial({ color: pal.bg });
  root.add(new THREE.Mesh(waterGeo, waterMat));

  /* block sides (cross-section skirt) */
  const skirtPos = [];
  const detail = new LineBuf();       // dim: index contours, profile, frame, river
  const sides = [
    (t) => [-HALF + t * SIZE, -HALF], (t) => [HALF, -HALF + t * SIZE],
    (t) => [HALF - t * SIZE, HALF], (t) => [-HALF, HALF - t * SIZE],
  ];
  for (const side of sides) {
    let prev = null;
    for (let k = 0; k <= G; k++) {
      const [x, z] = side(k / G);
      const top = hd(x, z), g = hs(x, z);
      if (prev) {
        const [px, pz, ptop, pg] = prev;
        skirtPos.push(px, BASE_Y, pz, x, BASE_Y, z, x, top, z, px, BASE_Y, pz, x, top, z, px, ptop, pz);
        detail.seg(px, pg + 0.002, pz, x, g + 0.002, z);                                     // ground profile
        if (pg < WATER_Y || g < WATER_Y) detail.seg(px, WATER_Y, pz, x, WATER_Y, z);         // water line
        if (k % 2 === 0) {                                                                    // dashed strata
          for (const f of [0.42, 0.7]) {
            const ya = BASE_Y + (pg - BASE_Y) * f, yb = BASE_Y + (g - BASE_Y) * f;
            detail.seg(px, ya, pz, x, yb, z, 0, 0, 0);
          }
        }
      }
      prev = [x, z, top, g];
    }
  }
  for (const [x, z] of [[-HALF, -HALF], [HALF, -HALF], [HALF, HALF], [-HALF, HALF]]) detail.seg(x, BASE_Y, z, x, hd(x, z), z);
  detail.seg(-HALF, BASE_Y, -HALF, HALF, BASE_Y, -HALF); detail.seg(HALF, BASE_Y, -HALF, HALF, BASE_Y, HALF);
  detail.seg(HALF, BASE_Y, HALF, -HALF, BASE_Y, HALF); detail.seg(-HALF, BASE_Y, HALF, -HALF, BASE_Y, -HALF);
  const skirtGeo = new THREE.BufferGeometry();
  skirtGeo.setAttribute('position', new THREE.Float32BufferAttribute(skirtPos, 3));
  const skirtMat = new THREE.MeshBasicMaterial({ color: pal.faint, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  root.add(new THREE.Mesh(skirtGeo, skirtMat));

  /* contour lines — marching squares over the height grid */
  const contour = new LineBuf();
  const MS = { 1: [[3, 0]], 2: [[0, 1]], 3: [[3, 1]], 4: [[1, 2]], 5: [[3, 0], [1, 2]], 6: [[0, 2]], 7: [[3, 2]],
    8: [[2, 3]], 9: [[0, 2]], 10: [[0, 1], [2, 3]], 11: [[1, 2]], 12: [[1, 3]], 13: [[0, 1]], 14: [[3, 0]] };
  const shore = new LineBuf();
  const STEP = 0.065;
  let li = -1;
  for (let lv = WATER_Y + 0.002; lv < 1.2; lv = WATER_Y + 0.03 + STEP * ++li) {
    const buf = li < 0 ? shore : li % 4 === 3 ? detail : contour;   // shoreline · index contour · contour
    for (let r = 0; r < G; r++) for (let c = 0; c < G; c++) {
      const i0 = r * (G + 1) + c;
      const a = HG[i0], b = HG[i0 + 1], cc = HG[i0 + G + 2], d = HG[i0 + G + 1];
      const idx = (a > lv ? 1 : 0) | (b > lv ? 2 : 0) | (cc > lv ? 4 : 0) | (d > lv ? 8 : 0);
      if (idx === 0 || idx === 15) continue;
      const x0 = -HALF + c * GS, z0 = -HALF + r * GS;
      const ep = (e) => {
        if (e === 0) return [x0 + ((lv - a) / (b - a)) * GS, z0];
        if (e === 1) return [x0 + GS, z0 + ((lv - b) / (cc - b)) * GS];
        if (e === 2) return [x0 + ((lv - d) / (cc - d)) * GS, z0 + GS];
        return [x0, z0 + ((lv - a) / (d - a)) * GS];
      };
      for (const [e1, e2] of MS[idx]) {
        const p = ep(e1), q = ep(e2);
        const ly = li < 0 ? WATER_Y + 0.007 : lv + 0.006;
        buf.seg(p[0], ly, p[1], q[0], ly, q[1]);
      }
    }
  }
  const contourMat = new THREE.LineBasicMaterial({ color: pal.mid, transparent: true, opacity: 0.75, depthWrite: false });
  const contourLines = new THREE.LineSegments(contour.geometry(), contourMat);
  const detailMat = new THREE.LineBasicMaterial({ color: pal.dim, transparent: true, opacity: 0.8, depthWrite: false });
  const detailLines = new THREE.LineSegments(detail.geometry(), detailMat);
  const shoreMat = new THREE.LineBasicMaterial({ color: pal.sub, transparent: true, opacity: 0.95, depthWrite: false });
  const shoreLines = new THREE.LineSegments(shore.geometry(), shoreMat);
  contourLines.renderOrder = 1; detailLines.renderOrder = 1; shoreLines.renderOrder = 3;
  root.add(contourLines, detailLines, shoreLines);

  /* ---------- parcel geometry ---------- */
  const outlineBuf = new LineBuf();     // aP: pid, mode, kind
  const patternBuf = new LineBuf();
  const fillPos = [], fillAtt = [];
  const proxyPos = [];
  const dots = { pos: [], att: [] };
  const trees = { I: [], S: [], M: [] };
  const blocks = { I: [], S: [], M: [] };
  const pinBuf = new LineBuf(); const pinC = [];
  const SUB = 5, PSUB = 3;
  const PROXY_TRIS = PSUB * PSUB * 2;
  const bilerp = (q, u, v) => {
    const x = lerp(lerp(q[0][0], q[1][0], u), lerp(q[3][0], q[2][0], u), v);
    const z = lerp(lerp(q[0][1], q[1][1], u), lerp(q[3][1], q[2][1], u), v);
    return [x, z];
  };
  function sampleInside(p, n, minD, margin = 0, dry = true) {
    const out = [];
    const xs = p.inner.map((q) => q[0]), zs = p.inner.map((q) => q[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs);
    for (let tries = 0; tries < n * 30 && out.length < n; tries++) {
      const x = lerp(x0, x1, R()), z = lerp(z0, z1, R());
      if (!inside(p.innerE, x, z, margin)) continue;
      if (dry && hs(x, z) < WATER_Y + 0.03) continue;
      if (out.some(([ox, oz]) => Math.hypot(ox - x, oz - z) < minD)) continue;
      out.push([x, z]);
    }
    return out;
  }
  function addBlocks(p, mode) {
    const ca = Math.cos(p.angle), sa = Math.sin(p.angle);
    const sp = 0.165;
    let k = 0;
    for (let u = -1; u <= 1; u++) for (let v = -1; v <= 1; v++) {
      if (R() > (mode === 2 ? 0.7 : 0.62)) continue;
      const lx = u * sp + (R() - 0.5) * 0.03, lz = v * sp + (R() - 0.5) * 0.03;
      const x = p.c[0] + lx * ca - lz * sa, z = p.c[1] + lx * sa + lz * ca;
      if (!inside(p.innerE, x, z, 0.04) || hs(x, z) < WATER_Y + 0.03) continue;
      const tall = mode === 2 ? 0.1 + R() * 0.16 : 0.08 + R() * 0.22 * (u === 0 && v === 0 ? 1.4 : 1);
      blocks.I.push(x, hs(x, z), z, p.id);
      blocks.S.push(0.08 + R() * 0.06, tall, 0.08 + R() * 0.06, -p.angle + (R() - 0.5) * 0.12);
      blocks.M.push(mode, (k++ % 5) / 5 + R() * 0.1);
    }
  }

  for (const p of parcels) {
    const pid = p.id;
    const old = p.changed ? 1 : 0;      // mode for things that vanish in 2025
    // inset outline
    for (let e = 0; e < 4; e++) {
      const a = p.outline[e], b = p.outline[(e + 1) % 4];
      outlineBuf.drape(a[0], a[1], b[0], b[1], 0.014, pid, 0, 0);
    }
    // tonal fill (draped, subdivided) + raycast proxy (full quad, coarse)
    const t0 = TONE[p.cls], t1 = p.changed ? TONE[BUILT] : t0;
    for (let a = 0; a < SUB; a++) for (let b = 0; b < SUB; b++) {
      const q00 = bilerp(p.outline, a / SUB, b / SUB), q10 = bilerp(p.outline, (a + 1) / SUB, b / SUB);
      const q01 = bilerp(p.outline, a / SUB, (b + 1) / SUB), q11 = bilerp(p.outline, (a + 1) / SUB, (b + 1) / SUB);
      for (const q of [q00, q01, q10, q10, q01, q11]) {
        const dryK = sstep(WATER_Y - 0.005, WATER_Y + 0.03, hs(q[0], q[1]));
        fillPos.push(q[0], hd(q[0], q[1]) + 0.004, q[1]); fillAtt.push(pid, t0 * dryK, t1 * dryK);
      }
    }
    for (let a = 0; a < PSUB; a++) for (let b = 0; b < PSUB; b++) {
      const q00 = bilerp(p.quad, a / PSUB, b / PSUB), q10 = bilerp(p.quad, (a + 1) / PSUB, b / PSUB);
      const q01 = bilerp(p.quad, a / PSUB, (b + 1) / PSUB), q11 = bilerp(p.quad, (a + 1) / PSUB, (b + 1) / PSUB);
      for (const q of [q00, q01, q10, q10, q01, q11]) proxyPos.push(q[0], hd(q[0], q[1]) + 0.01, q[1]);
    }
    // raw-imagery stipple (visible until the parcel is classified)
    for (let k = 0; k < 16; k++) {
      const [x, z] = bilerp(p.quad, R(), R());
      dots.pos.push(x, hd(x, z) + 0.012, z); dots.att.push(pid, 3, 0);
    }
    // class symbology
    if (p.cls === AGRI) {
      const th = p.angle + (p.r2 < 0.5 ? 0 : Math.PI / 2);
      const dx = Math.cos(th), dz = Math.sin(th), nx = -dz, nz = dx;
      const proj = p.inner.map(([x, z]) => (x - p.c[0]) * nx + (z - p.c[1]) * nz);
      const sp = 0.068;
      for (let s = Math.min(...proj) + sp * 0.6; s < Math.max(...proj) - sp * 0.3; s += sp) {
        const ox = p.c[0] + nx * s, oz = p.c[1] + nz * s;
        const t = clipLine(p.innerE, ox, oz, dx, dz);
        if (!t) continue;
        patternBuf.drape(ox + dx * t[0], oz + dz * t[0], ox + dx * t[1], oz + dz * t[1], 0.012, pid, old, 0, 0.045, true);
      }
    } else if (p.cls === WATER) {
      // cartographic waterlines: wavy strokes parallel to the river
      const ang = Math.atan2(riverSlope(p.c[0]), 1);
      const dx = Math.cos(ang), dz = Math.sin(ang), nx = -dz, nz = dx;
      const proj = p.inner.map(([x, z]) => (x - p.c[0]) * nx + (z - p.c[1]) * nz);
      const sp = 0.058, wy = WATER_Y + 0.008;
      for (let s = Math.min(...proj) + sp * 0.5; s < Math.max(...proj) - sp * 0.3; s += sp) {
        const ox = p.c[0] + nx * s, oz = p.c[1] + nz * s;
        const t = clipLine(p.innerE, ox, oz, dx, dz);
        if (!t) continue;
        const n = Math.max(2, Math.ceil((t[1] - t[0]) / 0.022));
        let px = 0, pz = 0;
        for (let k = 0; k <= n; k++) {
          const tt = lerp(t[0], t[1], k / n), w = Math.sin(tt * 70 + s * 40) * 0.007;
          const qx = ox + dx * tt + nx * w, qz = oz + dz * tt + nz * w;
          if (k) patternBuf.seg(px, wy, pz, qx, wy, qz, pid, 0, 1);
          px = qx; pz = qz;
        }
      }
    } else if (p.cls === BARREN) {
      for (const [x, z] of sampleInside(p, 11, 0.07)) { dots.pos.push(x, hd(x, z) + 0.014, z); dots.att.push(pid, 0, 0); }
    } else if (p.cls === FOREST) {
      const pts = sampleInside(p, 5 + Math.floor(p.r2 * 3), 0.13, 0.025);
      pts.forEach(([x, z], k) => {
        const r = 0.046 + R() * 0.02;
        trees.I.push(x, hs(x, z) - 0.005, z, pid);
        trees.S.push(r, r * (2.7 + R() * 0.9), r, R() * 6.28);
        trees.M.push(old, (k / pts.length) * 0.9);
      });
    } else if (p.cls === BUILT) {
      addBlocks(p, 0);
    }
    if (p.changed) {
      addBlocks(p, 2);
      // alert pin: ground ping ring + stem + diamond
      const by = hd(p.c[0], p.c[1]) + 0.02, top = by + 0.82;
      const ring = 22, rr = 0.2;
      for (let k = 0; k < ring; k++) {
        const a0 = (k / ring) * Math.PI * 2, a1 = ((k + 1) / ring) * Math.PI * 2;
        pinBuf.seg(p.c[0] + Math.cos(a0) * rr, by, p.c[1] + Math.sin(a0) * rr, p.c[0] + Math.cos(a1) * rr, by, p.c[1] + Math.sin(a1) * rr, pid, 1, 0);
      }
      pinBuf.seg(p.c[0], by, p.c[1], p.c[0], top, p.c[1], pid, 0, 0);
      const dmd = 0.085, dy = top + 0.085;
      const dpts = [[0, top, 0], [dmd, dy, 0], [0, dy + 0.085, 0], [-dmd, dy, 0]];
      for (let k = 0; k < 4; k++) {
        const a = dpts[k], b = dpts[(k + 1) % 4];
        pinBuf.seg(p.c[0] + a[0], a[1], p.c[1] + a[2], p.c[0] + b[0], b[1], p.c[1] + b[2], pid, 2, 0);
        pinBuf.seg(p.c[0], a[1], p.c[1] + a[0], p.c[0], b[1], p.c[1] + b[0], pid, 2, 0);
      }
      const segs = pinBuf.pos.length / 3 - pinC.length / 3;
      for (let k = 0; k < segs; k++) pinC.push(p.c[0], by, p.c[1]);
    }
  }

  /* materials */
  function lineMat(raw, base, rawA, baseA, kH = 1, kA = 1) {
    return new THREE.ShaderMaterial({
      uniforms: { ...U, uRaw: raw, uBase: base, uRawA: { value: rawA }, uBaseA: { value: baseA }, uKH: { value: kH }, uKA: { value: kA } },
      vertexShader: GLSL_STATE + /* glsl */ `
        uniform vec3 uRaw; uniform vec3 uBase;
        uniform float uRawA; uniform float uBaseA; uniform float uKH; uniform float uKA;
        attribute vec3 aP;
        varying vec4 vC;
        void main() {
          vec4 A = stA(aP.x); vec4 B = stB(aP.x);
          float vis = modeVis(aP.y, B.r);
          vec3 c = mix(uRaw, uBase, A.r);
          float a = mix(uRawA, uBaseA, A.r) * vis;
          if (aP.z > 0.5) a *= mix(0.85, 0.35 + 0.65 * smoothstep(-0.4, 0.7, sin(position.x * 24.0 + position.z * 7.0 - uTime * 2.4)), uMotion);
          vC = tintC(c, a, A, vis, uKH, uKA);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: FRAG_VC,
      transparent: true,
      depthWrite: false,
    });
  }
  function glyphMat(isLine, grow, base, kH = 0.8, kA = 0.85) {
    return new THREE.ShaderMaterial({
      uniforms: { ...U, uBase: base, uGrow: { value: grow }, uKH: { value: kH }, uKA: { value: kA }, uLine: { value: isLine ? 1 : 0 } },
      vertexShader: GLSL_STATE + /* glsl */ `
        uniform vec3 uBase; uniform float uGrow; uniform float uKH; uniform float uKA; uniform float uLine;
        attribute vec4 aI; attribute vec4 aS; attribute vec2 aM;
        varying vec4 vC;
        void main() {
          vec4 A = stA(aI.w); vec4 B = stB(aI.w);
          float vis = modeVis(aM.x, B.r);
          float st = aM.y * 0.4;
          float sr = smoothstep(st, st + 0.6, A.r);
          float sv = smoothstep(st, st + 0.6, vis);
          vec3 p = position * aS.xyz;
          if (uGrow < 0.5) {
            p *= sr * (1.0 + 0.2 * sin(sr * 3.14159));
            p.y *= sv; p.xz *= mix(0.55, 1.0, sv);
          } else {
            float rise = sr * sv;
            p.y *= rise * (1.0 + 0.12 * sin(rise * 3.14159));
          }
          float on = step(0.004, sr * sv);
          p.xz *= on;
          float cs = cos(aS.w), sn = sin(aS.w);
          p.xz = vec2(cs * p.x - sn * p.z, sn * p.x + cs * p.z);
          p += aI.xyz;
          vC = uLine > 0.5 ? tintC(uBase, smoothstep(0.0, 0.25, sr * sv), A, on, uKH, uKA) : vec4(uBase, 1.0);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: FRAG_VC,
      transparent: isLine,
      depthWrite: !isLine,
      polygonOffset: !isLine, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    });
  }

  const outlineMat = lineMat(U.uMid, U.uDim, 0.5, 1.0);
  const outlines = new THREE.LineSegments(outlineBuf.geometry('aP'), outlineMat);
  const patternMat = lineMat(U.uMid, U.uSub, 0.0, 0.62, 0.9, 0.9);
  const patterns = new THREE.LineSegments(patternBuf.geometry('aP'), patternMat);
  outlines.renderOrder = 3; patterns.renderOrder = 3;

  const fillGeo = new THREE.BufferGeometry();
  fillGeo.setAttribute('position', new THREE.Float32BufferAttribute(fillPos, 3));
  fillGeo.setAttribute('aP', new THREE.Float32BufferAttribute(fillAtt, 3));
  const fillMat = new THREE.ShaderMaterial({
    uniforms: { ...U },
    vertexShader: GLSL_STATE + /* glsl */ `
      uniform vec3 uFg;
      attribute vec3 aP;
      varying vec4 vC;
      void main() {
        vec4 A = stA(aP.x); vec4 B = stB(aP.x);
        vec3 c = uFg;
        float a = mix(aP.y, aP.z, B.r) * A.r;
        c = mix(c, uAlert, A.b); a = mix(a, 0.08 + 0.16 * uPulse, A.b);
        float hl = max(A.g, A.a * 0.75); c = mix(c, uAccent, hl); a = mix(a, 0.2, hl);
        vC = vec4(c, a);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: FRAG_VC,
    transparent: true, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
  });
  const fills = new THREE.Mesh(fillGeo, fillMat);
  fills.renderOrder = 2;

  const proxyGeo = new THREE.BufferGeometry();
  proxyGeo.setAttribute('position', new THREE.Float32BufferAttribute(proxyPos, 3));
  proxyGeo.computeBoundingSphere();
  const proxy = new THREE.Mesh(proxyGeo, new THREE.MeshBasicMaterial({ visible: false, side: THREE.DoubleSide }));

  const dotGeo = new THREE.BufferGeometry();
  dotGeo.setAttribute('position', new THREE.Float32BufferAttribute(dots.pos, 3));
  dotGeo.setAttribute('aP', new THREE.Float32BufferAttribute(dots.att, 3));
  const dotMat = new THREE.ShaderMaterial({
    uniforms: { ...U, uRaw: U.uDim, uBase: U.uSub },
    vertexShader: GLSL_STATE + /* glsl */ `
      uniform float uPx; uniform vec3 uRaw; uniform vec3 uBase;
      attribute vec3 aP;
      varying vec4 vC;
      void main() {
        vec4 A = stA(aP.x); vec4 B = stB(aP.x);
        float raw = step(2.5, aP.y);
        float vis = raw > 0.5 ? 1.0 - A.r : modeVis(aP.y, B.r) * A.r;
        vC = raw > 0.5 ? vec4(uRaw, 0.55 * vis) : tintC(uBase, vis, A, vis, 1.0, 1.0);
        gl_PointSize = uPx * (raw > 0.5 ? 1.6 : 2.6);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying vec4 vC;
      void main() {
        vec2 q = gl_PointCoord - 0.5;
        if (dot(q, q) > 0.25 || vC.a < 0.003) discard;
        gl_FragColor = vC;
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false,
  });
  const dotPts = new THREE.Points(dotGeo, dotMat);
  dotPts.renderOrder = 3;

  function instanced(base, set, isLine) {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', base.getAttribute('position'));
    if (!isLine && base.index) g.setIndex(base.index);
    g.setAttribute('aI', new THREE.InstancedBufferAttribute(new Float32Array(set.I), 4));
    g.setAttribute('aS', new THREE.InstancedBufferAttribute(new Float32Array(set.S), 4));
    g.setAttribute('aM', new THREE.InstancedBufferAttribute(new Float32Array(set.M), 2));
    g.instanceCount = set.I.length / 4;
    return g;
  }
  const coneG = new THREE.ConeGeometry(1, 1, 6, 1); coneG.translate(0, 0.5, 0);
  const coneE = new THREE.EdgesGeometry(coneG, 1);
  const boxG = new THREE.BoxGeometry(1, 1, 1); boxG.translate(0, 0.5, 0);
  const boxE = new THREE.EdgesGeometry(boxG);
  const glyphFillMat = glyphMat(false, 0, U.uFaint);
  const blockFillMat = glyphMat(false, 1, U.uFaint);
  const treeLines = new THREE.LineSegments(instanced(coneE, trees, true), glyphMat(true, 0, U.uDim));
  const treeFill = new THREE.Mesh(instanced(coneG, trees, false), glyphFillMat);
  const blockLines = new THREE.LineSegments(instanced(boxE, blocks, true), glyphMat(true, 1, U.uFg));
  const blockFill = new THREE.Mesh(instanced(boxG, blocks, false), blockFillMat);
  coneE.dispose(); boxE.dispose();   // attributes now live in the instanced geometries
  for (const o of [treeLines, treeFill, blockLines, blockFill]) { o.frustumCulled = false; }
  treeLines.renderOrder = blockLines.renderOrder = 4;

  const pinGeo = pinBuf.geometry('aP');
  pinGeo.setAttribute('aC', new THREE.Float32BufferAttribute(pinC, 3));
  const pinMat = new THREE.ShaderMaterial({
    uniforms: { ...U },
    vertexShader: GLSL_STATE + /* glsl */ `
      attribute vec3 aP; attribute vec3 aC;
      varying vec4 vC;
      void main() {
        vec4 A = stA(aP.x);
        float al = A.b;
        vec3 p = position;
        float a = al;
        if (aP.y > 0.5 && aP.y < 1.5) {
          float ping = fract(uTime * 0.65 + aP.x * 0.37);
          float k = mix(1.0, 0.55 + 1.5 * ping, uMotion);
          p.xz = aC.xz + (p.xz - aC.xz) * k;
          a *= mix(0.75, 1.0 - ping, uMotion);
        } else {
          p.y = aC.y + (p.y - aC.y) * al;
          if (aP.y > 1.5) p.y += 0.03 * sin(uTime * 2.6 + aP.x) * uMotion;
        }
        vC = vec4(uAlert, a);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }`,
    fragmentShader: FRAG_VC,
    transparent: true, depthWrite: false, depthTest: false,
  });
  const pins = new THREE.LineSegments(pinGeo, pinMat);
  pins.renderOrder = 7;

  root.add(fills, outlines, patterns, dotPts, treeFill, treeLines, blockFill, blockLines, pins, proxy);

  /* ---------- satellite ---------- */
  const sat = new THREE.Group();
  const busG = new THREE.BoxGeometry(0.22, 0.15, 0.15);
  const wingL = new THREE.BoxGeometry(0.085, 0.008, 0.36); wingL.translate(0, 0, 0.31);
  const wingR = wingL.clone(); wingR.translate(0, 0, -0.62);
  const sensG = new THREE.CylinderGeometry(0.035, 0.045, 0.05, 10); sensG.translate(0, -0.1, 0);
  const satFillGeo = mergeGeometries([busG, wingL, wingR, sensG]);
  const satLinePts = [];
  for (const g of [busG, wingL, wingR, sensG]) {
    const e = new THREE.EdgesGeometry(g, 25);
    satLinePts.push(...e.getAttribute('position').array);
    e.dispose();
  }
  for (const s of [1, -1]) {
    satLinePts.push(0, 0, 0.075 * s, 0, 0, 0.13 * s);                 // strut
    for (let k = 1; k < 4; k++) { const z = s * (0.13 + k * 0.09); satLinePts.push(-0.0425, 0.005, z, 0.0425, 0.005, z); }
    satLinePts.push(0, 0.005, 0.13 * s, 0, 0.005, 0.49 * s);          // cell spine
  }
  satLinePts.push(0.05, 0.075, 0, 0.05, 0.16, 0, 0.05, 0.16, 0, 0.09, 0.19, 0);  // antenna
  const satLineGeo = new THREE.BufferGeometry();
  satLineGeo.setAttribute('position', new THREE.Float32BufferAttribute(satLinePts, 3));
  [busG, wingL, wingR, sensG].forEach((g) => g.dispose());
  const satFillMat = new THREE.MeshBasicMaterial({ color: pal.faint, transparent: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  const satLineMat = new THREE.LineBasicMaterial({ color: pal.fg, transparent: true });
  sat.add(new THREE.Mesh(satFillGeo, satFillMat), new THREE.LineSegments(satLineGeo, satLineMat));
  sat.scale.setScalar(1.15);
  root.add(sat);

  const satLabel = makeLabel('GEE · 2023', { height: 0.17, color: pal.css.dim, font: `700 40px ${FONT_MONO}`, depthTest: false, padding: 6 });
  satLabel.renderOrder = 9;
  root.add(satLabel);

  /* orbit track: dashed arc over the tile, its ends fading out (RGBA vertex colours × material colour)
     so the track never runs across the hint / legend / frame edge at yaws where it points at the camera */
  const orbitPts = [], orbitA = [];
  const ARC_X = SAT_FADE1 + 0.35;
  for (let k = 0; k <= 72; k++) {
    const x = lerp(-ARC_X, ARC_X, k / 72), a = Math.asin(x / ORBIT_R);
    orbitPts.push(new THREE.Vector3(x, ORBIT_Y0 + ORBIT_R * Math.cos(a), 0));
    const e = clamp((ARC_X - Math.abs(x)) / 1.4, 0, 1);
    orbitA.push(1, 1, 1, e * e);
  }
  const orbitGeo = new THREE.BufferGeometry().setFromPoints(orbitPts);
  orbitGeo.setAttribute('color', new THREE.Float32BufferAttribute(orbitA, 4));
  const orbitMat = new THREE.LineDashedMaterial({ color: pal.mid, vertexColors: true, dashSize: 0.12, gapSize: 0.1, transparent: true, opacity: 0.9, depthWrite: false });
  const orbit = new THREE.Line(orbitGeo, orbitMat);
  orbit.computeLineDistances();
  root.add(orbit);

  /* ---------- scan beam (push-broom swath) ---------- */
  const FP = 48;
  const fanPos = new Float32Array((FP + 2) * 3), fanT = new Float32Array(FP + 2).fill(1);
  fanT[0] = 0.12;
  const fanIdx = [];
  for (let k = 1; k <= FP; k++) fanIdx.push(0, k, k + 1);
  const fanGeo = new THREE.BufferGeometry();
  fanGeo.setAttribute('position', new THREE.BufferAttribute(fanPos, 3));
  fanGeo.setAttribute('aT', new THREE.BufferAttribute(fanT, 1));
  fanGeo.setIndex(fanIdx);
  const ribPos = new Float32Array((FP + 1) * 2 * 3), ribT = new Float32Array((FP + 1) * 2);
  const ribIdx = [];
  for (let k = 0; k <= FP; k++) { ribT[k * 2] = 0; ribT[k * 2 + 1] = 1; }
  for (let k = 0; k < FP; k++) { const a = k * 2; ribIdx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  const ribGeo = new THREE.BufferGeometry();
  ribGeo.setAttribute('position', new THREE.BufferAttribute(ribPos, 3));
  ribGeo.setAttribute('aT', new THREE.BufferAttribute(ribT, 1));
  ribGeo.setIndex(ribIdx);
  const beamMat = (opacity, pow) => new THREE.ShaderMaterial({
    uniforms: { uColor: U.uAccent, uOpacity: { value: opacity }, uPow: { value: pow }, uFade: { value: 0 } },
    vertexShader: /* glsl */ `
      attribute float aT; varying float vT;
      void main() { vT = aT; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor; uniform float uOpacity; uniform float uPow; uniform float uFade;
      varying float vT;
      void main() {
        gl_FragColor = vec4(uColor, uOpacity * uFade * pow(vT, uPow));
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  const fanMat = beamMat(0.13, 1.6), ribMat = beamMat(0.3, 1.4);
  const fan = new THREE.Mesh(fanGeo, fanMat);
  const ribbon = new THREE.Mesh(ribGeo, ribMat);
  const footPos = new Float32Array((FP + 1) * 3);
  const footGeo = new THREE.BufferGeometry();
  footGeo.setAttribute('position', new THREE.BufferAttribute(footPos, 3));
  const footMat = new THREE.LineBasicMaterial({ color: pal.accent, transparent: true, depthWrite: false });
  const foot = new THREE.Line(footGeo, footMat);
  const edgePos = new Float32Array(12);
  const edgeGeo = new THREE.BufferGeometry();
  edgeGeo.setAttribute('position', new THREE.BufferAttribute(edgePos, 3));
  const edgeMat = new THREE.LineBasicMaterial({ color: pal.accent, transparent: true, depthWrite: false });
  const beamEdges = new THREE.LineSegments(edgeGeo, edgeMat);
  const beam = new THREE.Group();
  beam.add(fan, ribbon, foot, beamEdges);
  for (const o of [fan, ribbon, foot, beamEdges]) o.frustumCulled = false;
  fan.renderOrder = 6; ribbon.renderOrder = 5; foot.renderOrder = 6; beamEdges.renderOrder = 6;
  root.add(beam);

  function updateBeam(sx, ax, ay, az, fade) {
    const bx = clamp(sx, -HALF, HALF), tx = clamp(sx - 0.5, -HALF, HALF);
    for (let k = 0; k <= FP; k++) {
      const z = -HALF + (k / FP) * SIZE;
      const y = hd(bx, z) + 0.02;
      fanPos[(k + 1) * 3] = bx; fanPos[(k + 1) * 3 + 1] = y; fanPos[(k + 1) * 3 + 2] = z;
      footPos[k * 3] = bx; footPos[k * 3 + 1] = y + 0.006; footPos[k * 3 + 2] = z;
      const r = k * 6;
      ribPos[r] = tx; ribPos[r + 1] = hd(tx, z) + 0.016; ribPos[r + 2] = z;
      ribPos[r + 3] = bx; ribPos[r + 4] = y; ribPos[r + 5] = z;
    }
    fanPos[0] = ax; fanPos[1] = ay; fanPos[2] = az;
    for (let k = 0; k < 2; k++) {
      const o = k * 6, f = k * FP * 3;
      edgePos[o] = ax; edgePos[o + 1] = ay; edgePos[o + 2] = az;
      edgePos[o + 3] = footPos[f]; edgePos[o + 4] = footPos[f + 1]; edgePos[o + 5] = footPos[f + 2];
    }
    fanGeo.attributes.position.needsUpdate = true;
    ribGeo.attributes.position.needsUpdate = true;
    footGeo.attributes.position.needsUpdate = true;
    edgeGeo.attributes.position.needsUpdate = true;
    fanMat.uniforms.uFade.value = fade;
    ribMat.uniforms.uFade.value = fade * (sx - 0.5 < -HALF ? clamp((sx + HALF) / 0.5, 0, 1) : 1);
    footMat.opacity = fade;
    edgeMat.opacity = fade * 0.5;
  }

  /* ---------- legend (camera-anchored canvas) ---------- */
  const legCanvas = document.createElement('canvas');
  const legCtx = legCanvas.getContext('2d');
  const legTex = new THREE.CanvasTexture(legCanvas);
  legTex.colorSpace = THREE.SRGBColorSpace;
  legTex.minFilter = THREE.LinearFilter;
  legTex.generateMipmaps = false;
  const LS = 3;                                   // canvas oversampling
  const LEG_NAMES = ['AGRICULTURE', 'FOREST', 'WATER', 'BUILT-UP', 'BARREN', 'ENCROACHMENT'];
  const LEG_ROW = 16;
  let legCompact = false, legW = 0, legH = 0;
  const legRect = [0, 0, 0, 0];                   // CSS px, for the satellite-overlap fade
  const legend = new THREE.Mesh(new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ map: legTex, transparent: true, depthTest: false, depthWrite: false }));
  legend.renderOrder = 20;
  camera.add(legend);
  scene.add(camera);

  function legendGlyph(c, P, i, x, y) {
    const w = 13, h = 9, t = y - h / 2, isAlert = i === 5;
    c.lineWidth = 0.8;
    c.strokeStyle = isAlert ? P.alert : P.dim;
    c.strokeRect(x, t, w, h);
    c.strokeStyle = isAlert ? P.alert : P.sub; c.fillStyle = P.sub;
    c.beginPath();
    if (i === 0) for (let k = 1; k < 4; k++) { c.moveTo(x + 2, t + k * 2.25); c.lineTo(x + w - 2, t + k * 2.25); }
    else if (i === 1) for (const ox of [3.5, 9]) { c.moveTo(x + ox - 2.4, t + h - 1.5); c.lineTo(x + ox, t + 1.5); c.lineTo(x + ox + 2.4, t + h - 1.5); c.closePath(); }
    else if (i === 2) for (const oy of [3.2, 6.2]) { c.moveTo(x + 2, t + oy); c.quadraticCurveTo(x + 4.5, t + oy - 2, x + 6.5, t + oy); c.quadraticCurveTo(x + 8.5, t + oy + 2, x + 11, t + oy); }
    else if (i === 3) { c.rect(x + 2.5, t + 3.5, 3.5, 4); c.rect(x + 7, t + 1.5, 3.5, 6); }
    else if (i === 4) { for (const [dx, dy] of [[3, 3], [7, 5.5], [10, 2.5], [5, 7]]) { c.moveTo(x + dx + 0.7, t + dy); c.arc(x + dx, t + dy, 0.7, 0, Math.PI * 2); } }
    else { c.moveTo(x + w / 2, t + 1.5); c.lineTo(x + w / 2 + 3, t + h / 2); c.lineTo(x + w / 2, t + h - 1.5); c.lineTo(x + w / 2 - 3, t + h / 2); c.closePath(); }
    if (i === 4) c.fill(); else c.stroke();
    c.fillStyle = isAlert ? P.alert : P.sub;
    c.font = `700 9px ${FONT_MONO}`;
    c.fillText(LEG_NAMES[i], x + w + 5, y + 0.5);
  }
  function drawLegend() {
    const c = legCtx, P = pal.css;
    legW = legCompact ? 290 : 152;
    legH = legCompact ? LEG_ROW * 2 + 4 : 20 + LEG_ROW * 6 + 4;
    if (legCanvas.width !== legW * LS || legCanvas.height !== legH * LS) { legCanvas.width = legW * LS; legCanvas.height = legH * LS; }
    c.setTransform(LS, 0, 0, LS, 0, 0);
    c.clearRect(0, 0, legW, legH);
    c.textBaseline = 'middle';
    if (legCompact) {
      LEG_NAMES.forEach((_, i) => legendGlyph(c, P, i, 1 + (i % 3) * 98, 2 + Math.floor(i / 3) * LEG_ROW + LEG_ROW / 2));
    } else {
      c.font = `700 8.6px ${FONT_MONO}`;
      c.fillStyle = P.dim;
      c.fillText('CNN LAND USE · 77% ACC', 0.5, 7);
      c.strokeStyle = P.mid; c.lineWidth = 0.6;
      c.beginPath(); c.moveTo(0.5, 14); c.lineTo(legW - 2, 14); c.stroke();
      LEG_NAMES.forEach((_, i) => legendGlyph(c, P, i, 1, 20 + i * LEG_ROW + LEG_ROW / 2));
    }
    legTex.needsUpdate = true;
  }
  drawLegend();
  if (document.fonts && document.fonts.status !== 'loaded') document.fonts.ready.then(drawLegend);

  function placeLegend(w, h) {
    const compact = w < 520;
    if (compact !== legCompact) { legCompact = compact; drawLegend(); }
    const d = 2;
    const wpp = (2 * d * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / h;   // world units per CSS px
    legend.scale.set(legW * wpp, legH * wpp, 1);
    const cx = compact ? 16 + legW / 2 : w - 24 - legW / 2;   // compact: tucked under the status chip
    const cy = compact ? 54 + legH / 2 : 26 + legH / 2;
    legRect[0] = cx - legW / 2; legRect[1] = cy - legH / 2; legRect[2] = cx + legW / 2; legRect[3] = cy + legH / 2;
    legend.position.set((cx - w / 2) * wpp, (h / 2 - cy) * wpp, -d);
  }

  /* ---------- camera fit: keep the block + satellite inside the frame at every yaw ---------- */
  const ELEV = THREE.MathUtils.degToRad(44);
  const FIT_PTS = [];
  for (const sx of [-HALF, HALF]) for (const sz of [-HALF, HALF]) FIT_PTS.push([sx, 0.62, sz], [sx, BASE_Y, sz]);
  FIT_PTS.push([0, SAT_ALT + 0.5, 0], [-HALF, 2.25, 0], [HALF, 2.25, 0]);
  const _v = new THREE.Vector3();
  function extents(dist, ty) {
    camera.position.set(0, ty + Math.sin(ELEV) * dist, Math.cos(ELEV) * dist);
    camera.lookAt(0, ty, 0);
    camera.updateMatrixWorld(true);
    const e = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
    for (let yaw = 0; yaw < Math.PI; yaw += Math.PI / 12) {
      const cs = Math.cos(yaw), sn = Math.sin(yaw);
      for (const [x, y, z] of FIT_PTS) {
        _v.set(cs * x + sn * z, y, -sn * x + cs * z).project(camera);
        e.x0 = Math.min(e.x0, _v.x); e.x1 = Math.max(e.x1, _v.x);
        e.y0 = Math.min(e.y0, _v.y); e.y1 = Math.max(e.y1, _v.y);
      }
    }
    return e;
  }
  function fitCamera(w, h) {
    const xM = w < 480 ? 0.975 : 0.96;
    // phones are width-limited, so there is vertical slack: spend it keeping the satellite's arc
    // below the compact legend (which sits under the status chip) instead of running through it
    const topPx = legCompact ? legRect[3] + 6 : 18;
    const yTop = 1 - (2 * topPx) / h, yBot = -1 + (2 * 36) / h;
    const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
    let ty = 0.4, dist = 14;
    for (let it = 0; it < 4; it++) {
      let lo = 4, hi = 60;
      for (let k = 0; k < 24; k++) {
        const mid = (lo + hi) / 2, e = extents(mid, ty);
        if (e.x0 >= -xM && e.x1 <= xM && e.y0 >= yBot && e.y1 <= yTop) hi = mid; else lo = mid;
      }
      dist = hi;
      const e = extents(dist, ty);
      const imbalance = ((e.y1 - yTop) + (e.y0 - yBot)) / 2;
      ty += (imbalance * dist * tanV) / Math.cos(ELEV);
    }
    extents(dist, ty);
  }

  /* ---------- theme ---------- */
  function applyTheme(p) {
    pal = p;
    U.uFg.value.setHex(p.fg); U.uSub.value.setHex(p.sub); U.uDim.value.setHex(p.dim);
    U.uMid.value.setHex(p.mid); U.uFaint.value.setHex(p.faint);
    U.uAccent.value.setHex(p.accent); U.uAlert.value.setHex(p.alert);
    // hillshade: lit slopes lighter, shaded slopes darker, in both themes
    const a = p.dark ? mixHex(p.bg, p.faint, 0.35) : mixHex(p.faint, p.mid, 0.4);
    const b = p.dark ? mixHex(p.faint, p.mid, 0.45) : mixHex(p.bg, p.faint, 0.25);
    const shadow = col(lum(a) < lum(b) ? a : b), lit = col(lum(a) < lum(b) ? b : a);
    const cArr = terrainGeo.attributes.color.array;
    for (let k = 0; k < tShade.length; k++) {
      const s = tShade[k];
      cArr[k * 3] = lerp(shadow.r, lit.r, s); cArr[k * 3 + 1] = lerp(shadow.g, lit.g, s); cArr[k * 3 + 2] = lerp(shadow.b, lit.b, s);
    }
    terrainGeo.attributes.color.needsUpdate = true;
    waterMat.color.setHex(p.dark ? p.bg : mixHex(p.faint, p.mid, 0.8));
    patternMat.uniforms.uBaseA.value = p.dark ? 0.62 : 0.5;
    skirtMat.color.setHex(p.dark ? mixHex(p.bg, p.faint, 0.55) : mixHex(p.faint, p.mid, 0.2));
    contourMat.color.setHex(p.mid);
    detailMat.color.setHex(p.dim);
    shoreMat.color.setHex(p.sub);
    orbitMat.color.setHex(p.mid);
    satFillMat.color.setHex(p.faint);
    satLineMat.color.setHex(p.fg);
    footMat.color.setHex(p.accent); edgeMat.color.setHex(p.accent);
    satLabel.userData.set(null, { color: p.css.dim });
    drawLegend();
  }
  applyTheme(pal);

  /* ---------- narrative state ---------- */
  let clock = 0;
  let satT = PERIOD * 0.2;            // first scan starts ~0.7 s after the stage comes into view
  let curPass = -1;
  let passYear = 0, passAuto = true;
  let year = 0;
  let classified = false;
  let holdUntil = 0;
  let wasOver = false;
  let hoverPid = -1, touchTip = 0, lastTip = '', mouseIn = false;
  let lastStatus = '';
  let satLabelYear = -1;
  let wasReduced = null;
  const nChanged = changedList.length;

  function say(text, tone) {
    const key = text + '|' + tone;
    if (key === lastStatus) return;
    lastStatus = key;
    api.setStatus(text, tone);
  }
  const verdict = () => (year === 1
    ? say(`${nChanged} ENCROACHMENTS FLAGGED · 2025`, 'alert')
    : say('BASELINE · 2023', 'accent'));

  function setSatYear(y) {
    if (y === satLabelYear) return;
    satLabelYear = y;
    satLabel.userData.set(`GEE · ${YEARS[y]}`);
  }

  function startPass(p) {
    curPass = p;
    visited.fill(0);
    if (!classified) { passAuto = true; passYear = 0; }
    else if (clock >= holdUntil) { passAuto = true; passYear = 1 - year; }
    else { passAuto = false; passYear = year; }
    setSatYear(passYear);
  }
  function onScanned(i) {
    if (revealT[i] < 1) { revealT[i] = 1; flash[i] = 1; }
    else flash[i] = Math.max(flash[i], 0.55);
    if (parcels[i].changed && chT[i] !== passYear) {
      chT[i] = passYear; alertT[i] = passYear; chDelay[i] = 0;
      flash[i] = 0.5;
    }
  }
  function toggleYear() {
    const instant = api.reducedMotion;
    classified = true;
    for (let i = 0; i < NP; i++) {
      if (revealT[i] < 1) { revealT[i] = 1; if (!instant && !parcels[i].changed) flash[i] = Math.max(flash[i], 0.3); }
    }
    year = 1 - year;
    passYear = year; passAuto = false;
    holdUntil = clock + HOLD;
    setSatYear(year);
    changedList.forEach((p, k) => {
      chT[p.id] = year; alertT[p.id] = year;
      chDelay[p.id] = instant ? 0 : k * 0.16;
      flash[p.id] = 0;
    });
    verdict();
  }

  function tipText(i) {
    const p = parcels[i];
    const id = `PARCEL ${pad2(p.row + 1)}-${pad2(p.col + 1)}`;
    if (revealT[i] < 1) return `${id}\nAWAITING SCAN`;
    const y = p.changed ? Math.round(chT[i]) : (visited[i] ? passYear : year);   // year of its latest scan
    const lines = [`${id} · ${YEARS[y]}`];
    if (p.changed && chT[i] > 0.5) {
      lines.push(`CLASS   ${CLASS_NAME[BUILT]}`, `CONF    ${p.conf2.toFixed(2)}`,
        `CHANGE  ${CLASS_NAME[p.cls]} → BUILT-UP`, 'ALERT   ENCROACHMENT');
      return lines.join('\n');
    }
    lines.push(`CLASS   ${CLASS_NAME[p.cls]}`, `CONF    ${p.conf.toFixed(2)}${p.conf < 0.68 ? ' · REVIEW' : ''}`);
    let schemes = [];
    if (p.cls === AGRI) schemes = ['CROP INSURANCE', 'IRRIGATION SUBSIDY', 'INPUT SUBSIDY'].slice(0, p.nSchemes);
    else if (p.cls === FOREST) schemes = ['AGROFORESTRY SUPPORT'];
    else if (p.cls === BARREN) schemes = ['LAND RECLAMATION'];
    if (schemes.length) {
      lines.push(`SCHEMES ${schemes.length} MATCHED`);
      for (const s of schemes) lines.push(`  · ${s}`);
    } else lines.push(`SCHEMES NONE · ${p.cls === WATER ? 'WATER BODY' : 'NON-AGRI'}`);
    return lines.join('\n');
  }
  function showTip(i) {
    const t = i >= 0 ? tipText(i) : '';
    lastTip = t;
    api.setTooltip(t || null);
  }
  function setHover(i) {
    if (i === hoverPid) return;
    if (hoverPid >= 0) hoverT[hoverPid] = 0;
    hoverPid = i;
    if (i >= 0) hoverT[i] = 1;
  }
  function pick() {
    const hits = api.raycast(proxy, false);
    return hits.length ? Math.floor(hits[0].faceIndex / PROXY_TRIS) : -1;
  }

  /* initial state */
  if (api.reducedMotion) {
    revealT.fill(1); reveal.fill(1); classified = true;
    say('BASELINE · 2023', 'accent');
  } else {
    say('ACQUIRING · GEE IMAGERY', 'accent');
  }
  setSatYear(0);
  api.setHint(touchQuery.matches ? 'TAP TO COMPARE YEARS · DRAG TO ORBIT' : 'HOVER PARCELS · TAP TO COMPARE YEARS');

  /* ---------- per-frame ---------- */
  const approach = (v, t, step) => (v < t ? Math.min(t, v + step) : Math.max(t, v - step));
  let tipCheck = 0;

  function stepState(dt, instant) {
    let dirty = false;
    for (let i = 0; i < NP; i++) {
      if (instant) {
        reveal[i] = revealT[i]; hover[i] = hoverT[i]; alert[i] = alertT[i]; ch[i] = chT[i]; flash[i] = 0;
      } else {
        reveal[i] = approach(reveal[i], revealT[i], dt / 0.9);
        hover[i] = approach(hover[i], hoverT[i], dt / 0.12);
        flash[i] = Math.max(0, flash[i] - dt / 1.2);
        if (chDelay[i] > 0) chDelay[i] -= dt;
        else { ch[i] = approach(ch[i], chT[i], dt / 1.25); alert[i] = approach(alert[i], alertT[i], dt / 0.6); }
      }
      const o = i * 4, o2 = (SW + i) * 4;
      const r = Math.round(reveal[i] * 255), g = Math.round(hover[i] * 255), b = Math.round(alert[i] * 255), a = Math.round(flash[i] * 255);
      const c2 = Math.round(ch[i] * 255);
      if (stateData[o] !== r || stateData[o + 1] !== g || stateData[o + 2] !== b || stateData[o + 3] !== a || stateData[o2] !== c2) {
        stateData[o] = r; stateData[o + 1] = g; stateData[o + 2] = b; stateData[o + 3] = a; stateData[o2] = c2;
        dirty = true;
      }
    }
    if (dirty) stateTex.needsUpdate = true;
  }

  /** does the satellite or its label currently project onto the legend's screen rect (CSS px)? */
  const _sp = new THREE.Vector3();
  function overLegend(x, y, z, mx, my) {
    _sp.set(x, y, z).applyMatrix4(root.matrix).project(camera);
    const px = (_sp.x + 1) * 0.5 * api.size.w, py = (1 - _sp.y) * 0.5 * api.size.h;
    return px > legRect[0] - mx && px < legRect[2] + mx && py > legRect[1] - my && py < legRect[3] + my;
  }
  function satOverLegend() {
    if (!sat.visible) return false;
    root.updateMatrix();
    const p = sat.position;
    // CSS px per world unit at the satellite's depth → margins = its real on-screen extent
    _sp.copy(p).applyMatrix4(root.matrix);
    const ppu = api.size.h / (2 * camera.position.distanceTo(_sp) * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    const wing = 0.58 * ppu;
    return overLegend(p.x, p.y, p.z, wing, wing * 0.7)
      || overLegend(p.x, satLabel.position.y, p.z, satLabel.scale.x * 0.5 * ppu + 4, satLabel.scale.y * 0.5 * ppu + 4);
  }

  function placeSat(phase) {
    const sx = lerp(-X_END, X_END, phase);
    const a = Math.asin(sx / ORBIT_R);
    sat.position.set(sx, ORBIT_Y0 + ORBIT_R * Math.cos(a), 0);
    sat.rotation.z = -a;
    satLabel.position.set(sx, sat.position.y + 0.36, 0);
    return sx;
  }

  return {
    update(dt, t) {
      const reduced = api.reducedMotion;
      clock += dt;
      spin.update(dt);
      U.uTime.value = t;
      U.uMotion.value = reduced ? 0 : 1;
      U.uPulse.value = reduced ? 1 : 0.5 + 0.5 * Math.sin(t * 5.0);
      U.uPx.value = renderer.getPixelRatio();

      if (reduced !== wasReduced) {
        wasReduced = reduced;
        if (reduced) {
          revealT.fill(1); flash.fill(0); classified = true; passYear = year; setSatYear(year);
          // a pass may have been half-way through flipping the changed parcels: settle them on `year`
          // so the map agrees with the verdict
          for (const p of changedList) { chT[p.id] = alertT[p.id] = year; chDelay[p.id] = 0; }
          verdict();
        }
        else curPass = -1;   // resume passes from the next boundary
      }
      if (reduced) {
        // static, fully classified tile; satellite parked, no swath
        placeSat(0.6);
        satFillMat.opacity = satLineMat.opacity = satLabel.material.opacity = 1;
        sat.visible = satLabel.visible = true;
        beam.visible = false;
        wasOver = false;
      } else {
        satT += dt;
        const pass = Math.floor(satT / PERIOD);
        if (pass !== curPass) startPass(pass);
        const phase = (satT % PERIOD) / PERIOD;
        const sx = placeSat(phase);
        let sa = clamp((SAT_FADE1 - Math.abs(sx)) / (SAT_FADE1 - SAT_FADE0), 0, 1);
        sa = sa * sa * (3 - 2 * sa);
        satFillMat.opacity = satLineMat.opacity = satLabel.material.opacity = sa;
        sat.visible = satLabel.visible = sa > 0.001;
        const fade = clamp((sx + HALF + 0.35) / 0.45, 0, 1) * clamp((HALF + 0.35 - sx) / 0.45, 0, 1);
        beam.visible = fade > 0.001;
        if (beam.visible) updateBeam(sx, sx, sat.position.y - 0.13, 0, fade);

        // classify parcels as the swath passes their centroid
        for (let i = 0; i < NP; i++) if (!visited[i] && parcels[i].c[0] < sx) { visited[i] = 1; onScanned(i); }

        const over = sx > -HALF && sx < HALF;
        if (over && !wasOver && passAuto) say(classified ? `SCANNING ${YEARS[passYear]} · CNN` : 'SCANNING · CNN CLASSIFYING', 'accent');
        if (!over && wasOver && sx >= HALF && passAuto) {
          const first = !classified;
          classified = true;
          year = passYear;
          if (first) say(`${NP} PARCELS CLASSIFIED · 2023`, 'accent');
          else verdict();
        }
        wasOver = over;
      }

      stepState(dt, reduced);

      // the legend is a HUD panel: when the satellite (or its label) flies under it, fade it out of the way
      const legT = satOverLegend() ? 0.12 : 1;
      const lm = legend.material;
      lm.opacity = reduced ? legT : lerp(lm.opacity, legT, 1 - Math.exp(-8 * dt));

      // touch tooltip lifetime / keep hover tooltip in sync with state changes
      if (touchTip > 0) {
        touchTip -= dt;
        if (touchTip <= 0) { setHover(-1); showTip(-1); }
      }
      if ((tipCheck += dt) > 0.2) {
        tipCheck = 0;
        // the tile keeps auto-rotating under a resting mouse: re-pick so the highlight stays under the cursor
        if (mouseIn && touchTip <= 0 && !api.pointer.dragging) {
          const i = pick();
          if (i !== hoverPid) { setHover(i); showTip(i); }
        }
        if (hoverPid >= 0 && tipText(hoverPid) !== lastTip) showTip(hoverPid);
      }
    },

    resize(w, h) {
      placeLegend(w, h);    // first: decides compact layout, which the fit depends on
      fitCamera(w, h);
    },

    setTheme(p) { applyTheme(p); },

    onTap(ndc, ev) {
      toggleYear();
      const isPointer = !!(ev && ev.pointerType);
      if (isPointer && ev.pointerType === 'touch') {
        mouseIn = false;
        const i = pick();
        setHover(i);
        if (i >= 0) { touchTip = 2.5; showTip(i); } else { touchTip = 0; showTip(-1); }
      } else if (hoverPid >= 0) showTip(hoverPid);
    },
    onHover() {
      mouseIn = true;
      holdUntil = Math.max(holdUntil, clock + 3);
      const i = pick();
      setHover(i);
      showTip(i);
    },
    onLeave() { mouseIn = false; setHover(-1); showTip(-1); },
    onDrag(dx, dy, ev) {
      if (ev && ev.type === 'keydown') {
        // arrow keys arrive as one 30 px "drag": DragSpin would turn that into ~3 rad of inertia
        // (it assumes 60 pointer events/s). Give each press a gentle, predictable ~23° glide instead.
        const s = Math.sign(dx);
        if (api.reducedMotion) { spin.yaw += s * 0.4; spin.vYaw = 0; } else spin.vYaw = s * 1.6;
        spin.idle = 0;
        return;
      }
      spin.drag(dx, dy);
      if (hoverPid >= 0) { touchTip = 0; setHover(-1); lastTip = ''; }
    },
    dispose() {
      stateTex.dispose();
      coneG.dispose(); boxG.dispose();
    },
  };
}
