/* ==========================================================
   terrainfra.js — TERRAINFRA360 · 90-minute construction delivery.

   A blueprint warehouse miniature:
   · 4 racks (A–D × 3 bays) and a bulk yard, stocked with procedural
     cement bags, brick packs, TMT bundles, tile stacks and sand piles
   · an order arrives as a chat message (the AI assistant), becomes an
     order card, bins are allocated, and a picker AMR drives the
     shortest route (turn-penalised Dijkstra over the aisle grid)
   · concurrent orders contending for the last unit: the first robot
     takes a row lock, the second waits, then re-routes; stock never
     goes negative
   · the robot loads the truck, the truck leaves for site, and a
     90-minute ring counts the ETA down
========================================================== */

import { THREE, DragSpin, rng, damp, clamp, lerp, easeInOut, easeOut, FONT_MONO, FONT_DISPLAY } from './common.js';

export const options = { fov: 30, near: 1, far: 160 };

/* ---------- layout (world units; one aisle cell = 0.5) ---------- */
const CELL = 0.5, GX = 20, GZ = 14, X0 = -5, Z0 = -3.5;
const FW = GX * CELL, FD = GZ * CELL;
const WALL_H = 1.9;
const GROUND = -0.16;
const LEVELS = [0.1, 0.66, 1.22];
const RACK_TOP = 1.3, RACK_HD = 0.24;
const ROWS = [{ id: 'A', i: 1 }, { id: 'B', i: 4 }, { id: 'C', i: 7 }, { id: 'D', i: 10 }];
const LAYOUT = {
  A: ['cement', 'bricks', 'tiles'],
  B: ['tmt', 'cement', 'bricks'],
  C: ['tiles', 'tmt', 'cement'],
  D: ['bricks', 'tiles', 'tmt'],
};
const MAT = {
  cement: { name: 'CEMENT', ask: '20 bags cement', unit: 'BAG STACKS' },
  bricks: { name: 'BRICKS', ask: '200 bricks', unit: 'BRICK PACKS' },
  tmt:    { name: 'TMT', ask: '12mm TMT rods', unit: 'TMT BUNDLES' },
  tiles:  { name: 'TILES', ask: '2 boxes floor tiles', unit: 'TILE STACKS' },
  sand:   { name: 'M-SAND', ask: 'm-sand', unit: 'BAGGED LOTS' },
  agg:    { name: 'AGGREGATE', ask: '20mm aggregate', unit: 'BAGGED LOTS' },
};
const PILES = [
  { code: 'Y1', mat: 'sand', x: 3.25, z: -2.95, pick: [16, 3] },
  { code: 'Y2', mat: 'agg', x: 4.25, z: -2.95, pick: [18, 3] },
];
const HOMES = [[16, 13], [18, 13]];
const LOADS = [[19, 9], [19, 10]];
const DOOR = { x: 5, z0: 0.85, z1: 2.15, h: 1.3, zc: 1.5 };
const DOCK_X = 5.3, ARRIVE_X = 15, EXIT_X = 18;
const TRUCK_SLOTS = [[0.38, -0.22], [0.38, 0.22], [0.9, -0.22], [0.9, 0.22], [1.42, -0.22], [1.42, 0.22]];
const TURN = 0.35;           // path cost per turn, so routes prefer straight aisles
const WAIT_DIST = 1.25;      // a robot blocked by a row lock waits this far before the bin
const VMAX = 3.0, ACC = 4.2; // robot speed (u/s) and acceleration
const PICK_DWELL = 0.75;
const ROBOT_S = 1.4;       // robot model scale

const cx = (j) => X0 + CELL * (j + 0.5);
const cz = (i) => Z0 + CELL * (i + 0.5);
const cid = (j, i) => i * GX + j;
const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3();

/* ---------- small builders ---------- */

/** Accumulates line segments; build() returns one merged BufferGeometry. */
class Lines {
  constructor() { this.a = []; }
  seg(x1, y1, z1, x2, y2, z2) { this.a.push(x1, y1, z1, x2, y2, z2); return this; }
  poly(pts, closed = false) {
    const n = pts.length;
    for (let k = 0; k < (closed ? n : n - 1); k++) {
      const p = pts[k], q = pts[(k + 1) % n];
      this.seg(p[0], p[1], p[2], q[0], q[1], q[2]);
    }
    return this;
  }
  box(x, y, z, w, h, d) {
    const x0 = x - w / 2, x1 = x + w / 2, y0 = y - h / 2, y1 = y + h / 2, z0 = z - d / 2, z1 = z + d / 2;
    this.poly([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], true);
    this.poly([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], true);
    return this.seg(x0, y0, z0, x0, y1, z0).seg(x1, y0, z0, x1, y1, z0).seg(x1, y0, z1, x1, y1, z1).seg(x0, y0, z1, x0, y1, z1);
  }
  rect(y, x0, z0, x1, z1) { return this.poly([[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]], true); }
  rrect(x, y, z, w, d, r, seg = 2) {
    const pts = [];
    const hw = w / 2 - r, hd = d / 2 - r;
    const cs = [[hw, hd, 0], [-hw, hd, 0.5], [-hw, -hd, 1], [hw, -hd, 1.5]];
    for (const [ox, oz, a0] of cs) {
      for (let k = 0; k <= seg; k++) {
        const a = (a0 + (k / seg) * 0.5) * Math.PI;
        pts.push([x + ox + Math.cos(a) * r, y, z + oz + Math.sin(a) * r]);
      }
    }
    return this.poly(pts, true);
  }
  circle(x, y, z, r, n = 24, plane = 'xz', dash = false) {
    for (let k = 0; k < n; k++) {
      if (dash && k % 2) continue;
      const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
      const c0 = Math.cos(a0) * r, s0 = Math.sin(a0) * r, c1 = Math.cos(a1) * r, s1 = Math.sin(a1) * r;
      if (plane === 'xz') this.seg(x + c0, y, z + s0, x + c1, y, z + s1);
      else if (plane === 'xy') this.seg(x + c0, y + s0, z, x + c1, y + s1, z);
      else this.seg(x, y + c0, z + s0, x, y + c1, z + s1);
    }
    return this;
  }
  geo(g) {
    const p = g.getAttribute('position').array;
    for (let k = 0; k < p.length; k++) this.a.push(p[k]);
    g.dispose();
    return this;
  }
  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.a, 3));
    return g;
  }
}

/** Merge pre-transformed geometries into one position-only, non-indexed geometry (fills only need positions). */
function mergePos(list) {
  const arrs = [];
  let n = 0;
  for (const g of list) {
    const ng = g.index ? g.toNonIndexed() : g;
    const a = ng.getAttribute('position').array;
    arrs.push(a);
    n += a.length;
    if (ng !== g) ng.dispose();
    g.dispose();
  }
  const out = new Float32Array(n);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(out, 3));
  return g;
}

function bracketLines(L, w, h, d, c) {
  for (const x of [-w / 2, w / 2]) for (const y of [-h / 2, h / 2]) for (const z of [-d / 2, d / 2]) {
    L.seg(x, y, z, x - Math.sign(x) * c, y, z).seg(x, y, z, x, y - Math.sign(y) * c, z).seg(x, y, z, x, y, z - Math.sign(z) * c);
  }
  return L;
}

function roundedRectShape(w, d, r) {
  const s = new THREE.Shape(), x = w / 2, z = d / 2;
  s.moveTo(-x + r, -z); s.lineTo(x - r, -z); s.quadraticCurveTo(x, -z, x, -z + r);
  s.lineTo(x, z - r); s.quadraticCurveTo(x, z, x - r, z); s.lineTo(-x + r, z);
  s.quadraticCurveTo(-x, z, -x, z - r); s.lineTo(-x, -z + r); s.quadraticCurveTo(-x, -z, -x + r, -z);
  return s;
}

function mixHex(a, b, t) {
  const ch = (s) => Math.round(((a >> s) & 255) + ((((b >> s) & 255) - ((a >> s) & 255)) * t));
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/** LineBasicMaterial that reads a per-instance mat4 — instanced line-art that shares the fill's matrices. */
function patchInstanced(m) {
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute mat4 iMatrix;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed = (iMatrix * vec4(transformed, 1.0)).xyz;');
  };
  m.customProgramCacheKey = () => 'tf-instanced-lines';
  return m;
}

/** Repeated goods: one InstancedMesh fill + one instanced LineSegments outline, sharing a matrix buffer. */
class ItemSet {
  constructor(parent, count, fillGeo, fillMat, layers) {
    this.count = count;
    this.n = 0;
    this.attr = new THREE.InstancedBufferAttribute(new Float32Array(count * 16), 16);
    this.attr.setUsage(THREE.DynamicDrawUsage);
    if (fillGeo) {
      this.fill = new THREE.InstancedMesh(fillGeo, fillMat, count);
      this.fill.instanceMatrix = this.attr;
      this.fill.frustumCulled = false;
      parent.add(this.fill);
    }
    this.lines = layers.map(([lineGeo, lineMat]) => {
      const g = new THREE.InstancedBufferGeometry();
      g.setAttribute('position', lineGeo.getAttribute('position'));
      g.setAttribute('iMatrix', this.attr);
      g.instanceCount = count;
      const ls = new THREE.LineSegments(g, lineMat);
      ls.frustumCulled = false;
      parent.add(ls);
      return ls;
    });
    this.x = new Float32Array(count); this.y = new Float32Array(count); this.z = new Float32Array(count);
    this.yaw = new Float32Array(count); this.s = new Float32Array(count); this.tgt = new Float32Array(count);
    this.active = [];
    this.dirty = false;
  }
  add(x, y, z, yaw) {
    const i = this.n++;
    this.x[i] = x; this.y[i] = y; this.z[i] = z; this.yaw[i] = yaw; this.s[i] = this.tgt[i] = 1;
    this.write(i);
    return i;
  }
  write(i) {
    _p.set(this.x[i], this.y[i], this.z[i]);
    _q.setFromAxisAngle(UP, this.yaw[i]);
    const s = this.s[i];
    _s.set(s, s, s);
    _m.compose(_p, _q, _s).toArray(this.attr.array, i * 16);
    this.dirty = true;
  }
  show(i, on, instant) {
    this.tgt[i] = on ? 1 : 0;
    if (instant) { this.s[i] = this.tgt[i]; this.write(i); return; }
    if (this.active.indexOf(i) < 0) this.active.push(i);
  }
  pose(i, x, y, z, yaw, s) {
    this.x[i] = x; this.y[i] = y; this.z[i] = z; this.yaw[i] = yaw; this.s[i] = this.tgt[i] = s;
    this.write(i);
  }
  update(dt) {
    const a = this.active;
    for (let k = a.length - 1; k >= 0; k--) {
      const i = a[k], t = this.tgt[i];
      let s = this.s[i] + (t - this.s[i]) * damp(t > this.s[i] ? 11 : 15, dt);
      if (Math.abs(t - s) < 0.01) { s = t; a[k] = a[a.length - 1]; a.pop(); }
      this.s[i] = s;
      this.write(i);
    }
    if (this.dirty) { this.attr.needsUpdate = true; this.dirty = false; }
  }
}

/* ==========================================================
   scene
========================================================== */
export default function create(api) {
  const { scene, camera } = api;
  let P = api.palette;
  const R = rng(1042);
  let T = 0;             // simulation clock (s); frozen under reduced motion
  let pxWorld = 0.03;    // world units per CSS px at the subject
  let pxCam = 0.005;     // same, for the camera-space chat overlay
  let viewW = 600, viewH = 480;

  scene.add(camera); // so camera-space overlays (the chat bubble) render
  const pivot = new THREE.Group();
  scene.add(pivot);
  const world = new THREE.Group();
  world.position.set(-1.5, -0.45, -0.15);
  pivot.add(world);
  const BASE_YAW = -0.6;
  pivot.rotation.y = BASE_YAW;
  const spin = new DragSpin(pivot, { auto: 0, pitchMin: -0.14, pitchMax: 0.24, sensitivity: 0.005, idleDelay: 3 });
  let swayT = 0, swayAmt = 0, touched = false;

  /* ---------- materials (every one is recoloured by setTheme) ---------- */
  const reg = [];
  const roleHex = (role) => (role === 'floor' ? mixHex(P.bg, P.faint, 0.5) : P[role]);
  function track(m, role) { m.userData.role = role; m.color.setHex(roleHex(role)); reg.push(m); return m; }
  function setRole(m, role) { if (m.userData.role !== role) { m.userData.role = role; m.color.setHex(roleHex(role)); } }
  const lineMat = (role, opacity) =>
    track(new THREE.LineBasicMaterial({ transparent: opacity != null, opacity: opacity ?? 1, depthWrite: opacity == null }), role);
  const instLineMat = (role) => patchInstanced(track(new THREE.LineBasicMaterial(), role));
  const fillMat = (role) =>
    track(new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }), role);
  const hitMat = new THREE.MeshBasicMaterial({ visible: false });

  const L = { fg: new Lines(), sub: new Lines(), dim: new Lines(), mid: new Lines(), grid: new Lines(), hatch: new Lines() };
  const F = { floor: [], faint: [] };

  /* ---------- floor slab + aisle grid ---------- */
  F.floor.push(new THREE.BoxGeometry(FW, 0.16, FD).translate(0, -0.08, 0));
  L.fg.box(0, -0.08, 0, FW, 0.16, FD);
  for (let j = 1; j < GX; j++) L.grid.seg(X0 + j * CELL, 0.002, Z0, X0 + j * CELL, 0.002, Z0 + FD);
  for (let i = 1; i < GZ; i++) L.grid.seg(X0, 0.002, Z0 + i * CELL, X0 + FW, 0.002, Z0 + i * CELL);

  /* ---------- walls (cut-away: back + left solid, dock wall on the right) ---------- */
  // back + left walls are separate so they can cut away when orbited in front of the camera
  const walls = [
    { fill: new THREE.BoxGeometry(FW, WALL_H, 0.08).translate(0, WALL_H / 2, Z0 - 0.04), o: new Lines(), d: new Lines(), behind: (c) => c.z < Z0 },
    { fill: new THREE.BoxGeometry(0.08, WALL_H, FD + 0.08).translate(X0 - 0.04, WALL_H / 2, -0.04), o: new Lines(), d: new Lines(), behind: (c) => c.x < X0 },
  ];
  walls[0].o.box(0, WALL_H / 2, Z0 - 0.04, FW, WALL_H, 0.08).seg(X0, 0.32, Z0 + 0.002, X0 + FW, 0.32, Z0 + 0.002);
  walls[1].o.box(X0 - 0.04, WALL_H / 2, -0.04, 0.08, WALL_H, FD + 0.08).seg(X0 + 0.002, 0.32, Z0, X0 + 0.002, 0.32, Z0 + FD);
  for (let x = X0 + 0.5; x < X0 + FW - 0.01; x += 0.5) walls[0].d.seg(x, 0, Z0 + 0.001, x, WALL_H, Z0 + 0.001);
  for (let z = Z0 + 0.5; z < Z0 + FD - 0.01; z += 0.5) walls[1].d.seg(X0 + 0.001, 0, z, X0 + 0.001, WALL_H, z);
  // dock wall section around the roller door
  {
    const x0 = DOOR.x, x1 = DOOR.x + 0.08, za = 0.1, zb = 2.9;
    F.faint.push(new THREE.BoxGeometry(0.08, WALL_H, DOOR.z0 - za).translate(x0 + 0.04, WALL_H / 2, (za + DOOR.z0) / 2));
    F.faint.push(new THREE.BoxGeometry(0.08, WALL_H, zb - DOOR.z1).translate(x0 + 0.04, WALL_H / 2, (zb + DOOR.z1) / 2));
    F.faint.push(new THREE.BoxGeometry(0.08, WALL_H - DOOR.h, DOOR.z1 - DOOR.z0).translate(x0 + 0.04, (WALL_H + DOOR.h) / 2, DOOR.zc));
    for (const x of [x0, x1]) {
      L.dim.poly([[x, 0, za], [x, WALL_H, za], [x, WALL_H, zb], [x, 0, zb]]);
      L.dim.poly([[x, 0, DOOR.z0], [x, DOOR.h, DOOR.z0], [x, DOOR.h, DOOR.z1], [x, 0, DOOR.z1]]);
    }
    for (const z of [za, zb, DOOR.z0, DOOR.z1]) L.dim.seg(x0, 0, z, x1, 0, z).seg(x0, z === za || z === zb ? WALL_H : DOOR.h, z, x1, z === za || z === zb ? WALL_H : DOOR.h, z);
    L.dim.seg(x0, WALL_H, za, x1, WALL_H, za).seg(x0, WALL_H, zb, x1, WALL_H, zb);
    for (let z = za + 0.25; z < DOOR.z0 - 0.05; z += 0.25) L.mid.seg(x1 + 0.001, 0, z, x1 + 0.001, WALL_H, z);
    for (let z = DOOR.z1 + 0.25; z < zb - 0.05; z += 0.25) L.mid.seg(x1 + 0.001, 0, z, x1 + 0.001, WALL_H, z);
    for (let z = DOOR.z0 + 0.25; z < DOOR.z1 - 0.05; z += 0.25) L.mid.seg(x1 + 0.001, DOOR.h + 0.2, z, x1 + 0.001, WALL_H, z);
    // door guides + roller housing
    for (const z of [DOOR.z0 - 0.03, DOOR.z1 + 0.03]) L.fg.box(x1 + 0.03, DOOR.h / 2, z, 0.05, DOOR.h, 0.05);
    L.fg.box(x1 + 0.09, DOOR.h + 0.1, DOOR.zc, 0.17, 0.2, DOOR.z1 - DOOR.z0 + 0.16);
    F.faint.push(new THREE.BoxGeometry(0.17, 0.2, DOOR.z1 - DOOR.z0 + 0.16).translate(x1 + 0.09, DOOR.h + 0.1, DOOR.zc));
  }
  // dispatch zone hatch inside the door
  {
    const xa = 3.95, xb = 4.98, za = DOOR.z0, zb = DOOR.z1;
    L.dim.rect(0.004, xa, za, xb, zb);
    for (let k = -1; k < 12; k++) {
      const z1 = za + k * 0.14;
      // clip a 45° line to the rectangle
      const t0 = Math.max(0, za - z1), t1 = Math.min(xb - xa, zb - z1);
      if (t1 > t0) L.hatch.seg(xa + t0, 0.004, z1 + t0, xa + t1, 0.004, z1 + t1);
    }
  }
  // charger pads
  for (const [j, i] of HOMES) {
    const x = cx(j), z = cz(i);
    L.dim.rect(0.004, x - 0.21, z - 0.21, x + 0.21, z + 0.21);
    L.dim.poly([[x + 0.03, 0.004, z - 0.11], [x - 0.04, 0.004, z + 0.01], [x + 0.04, 0.004, z - 0.01], [x - 0.03, 0.004, z + 0.11]]);
    L.sub.box(x, 0.12, z + 0.2, 0.14, 0.24, 0.05);
  }
  // road out of the dock (beyond the frame)
  {
    const y = GROUND + 0.002;
    L.dim.seg(FW / 2, y, 0.55, 40, y, 0.55).seg(FW / 2, y, 2.45, 40, y, 2.45);
    for (let x = 9.0; x < 40; x += 0.7) L.mid.seg(x, y, DOOR.zc, x + 0.35, y, DOOR.zc);
    L.mid.seg(FW / 2, y, 0.55, FW / 2, y, 2.45);
  }

  /* ---------- racks ---------- */
  const rackX0 = -4, rackX1 = 2;
  for (const row of ROWS) {
    const zc = cz(row.i), zf = zc + RACK_HD, zb = zc - RACK_HD;
    for (let x = rackX0; x <= rackX1 + 0.01; x += 2) {
      L.dim.seg(x, 0, zf, x, RACK_TOP, zf).seg(x, 0, zb, x, RACK_TOP, zb);
      L.mid.poly([[x, LEVELS[0], zf], [x, 0.38, zb], [x, LEVELS[1], zf], [x, 0.94, zb], [x, LEVELS[2], zf]]);
      L.dim.seg(x, RACK_TOP, zf, x, RACK_TOP, zb);
    }
    for (const y of LEVELS) L.dim.seg(rackX0, y, zf, rackX1, y, zf).seg(rackX0, y, zb, rackX1, y, zb);
    for (const y of [LEVELS[0], LEVELS[1]]) {
      F.faint.push(new THREE.PlaneGeometry(rackX1 - rackX0, RACK_HD * 2).rotateX(-Math.PI / 2).translate((rackX0 + rackX1) / 2, y - 0.003, zc));
    }
  }

  /* ---------- bulk yard bunkers ---------- */
  {
    const h = 0.32, za = Z0 + 0.05, zb = -2.4;
    for (const x of [2.75, 3.75, 4.75]) {
      L.sub.box(x, h / 2, (za + zb) / 2, 0.06, h, zb - za);
      F.faint.push(new THREE.BoxGeometry(0.06, h, zb - za).translate(x, h / 2, (za + zb) / 2));
    }
    L.sub.box(3.75, h / 2, za + 0.03, 2.06, h, 0.06);
    F.faint.push(new THREE.BoxGeometry(2.06, h, 0.06).translate(3.75, h / 2, za + 0.03));
  }

  /* ---------- goods (instanced): outline in `sub`, detail in `dim` ---------- */
  const bagShape = roundedRectShape(0.4, 0.27, 0.06);
  const cementFill = [], cementO = new Lines(), cementD = new Lines();
  for (let k = 0; k < 3; k++) {
    const y = k * 0.105;
    cementFill.push(new THREE.ExtrudeGeometry(bagShape, { depth: 0.1, bevelEnabled: false, curveSegments: 2 }).rotateX(-Math.PI / 2).translate(0, y, 0));
    cementO.rrect(0, y + 0.05, 0, 0.4, 0.27, 0.06, 2);
    cementD.rrect(0, y + 0.1, 0, 0.3, 0.17, 0.04, 2);
  }
  const BW = 0.4, BH = 0.26, BD = 0.32;
  const brickO = new Lines().box(0, BH / 2, 0, BW, BH, BD);
  const brickD = new Lines();
  for (let c = 1; c < 3; c++) brickD.rect((c * BH) / 3, -BW / 2, -BD / 2, BW / 2, BD / 2);
  for (let c = 0; c < 3; c++) {
    const ya = (c * BH) / 3, yb = ((c + 1) * BH) / 3;
    for (const x of c % 2 ? [-0.1, 0.1] : [0]) brickD.seg(x, ya, BD / 2, x, yb, BD / 2).seg(x, ya, -BD / 2, x, yb, -BD / 2);
    for (const z of c % 2 ? [0] : [-0.08, 0.08]) brickD.seg(BW / 2, ya, z, BW / 2, yb, z).seg(-BW / 2, ya, z, -BW / 2, yb, z);
  }
  const TL = 1.84, TR = 0.045;
  const tmtO = new Lines(), tmtD = new Lines();
  const rodsYZ = [[0, 0]];
  for (let k = 0; k < 6; k++) rodsYZ.push([Math.sin((k * Math.PI) / 3) * 0.04, Math.cos((k * Math.PI) / 3) * 0.04]);
  for (const [dy, dz] of rodsYZ) tmtD.seg(-TL / 2, TR + dy, dz, TL / 2, TR + dy, dz);
  for (const x of [-0.6, 0, 0.6]) tmtO.circle(x, TR, 0, 0.066, 6, 'yz');
  for (const x of [-TL / 2, TL / 2]) tmtO.circle(x, TR, 0, 0.062, 6, 'yz');
  // tiles: three thin slabs per stack, with gaps that let the background through
  const TW = 0.42, TD = 0.3, SL = 0.026, SG = 0.016, TH = 3 * SL + 2 * SG;
  const tileFill = [], tileO = new Lines(), tileD = new Lines();
  for (let k = 0; k < 3; k++) {
    const y0 = k * (SL + SG);
    tileFill.push(new THREE.BoxGeometry(TW, SL, TD).translate(0, y0 + SL / 2, 0));
    (k === 2 ? tileO : tileD).rect(y0 + SL, -TW / 2, -TD / 2, TW / 2, TD / 2);
    // only the base slab gets a bottom outline: the others sit 16 mm above the slab below and
    // a second rect there just doubles the line density (reads as a solid dark band in light mode)
    if (k === 0) tileD.rect(y0, -TW / 2, -TD / 2, TW / 2, TD / 2);
  }
  for (const [x, z] of [[-TW / 2, -TD / 2], [TW / 2, -TD / 2], [TW / 2, TD / 2], [-TW / 2, TD / 2]]) tileO.seg(x, 0, z, x, TH, z);
  const parcelL = new Lines().box(0, 0.07, 0, 0.2, 0.14, 0.17).seg(-0.1, 0.141, 0, 0.1, 0.141, 0).seg(0, 0.141, -0.085, 0, 0.141, 0.085);

  const goodsFill = fillMat('faint');
  const goodsO = instLineMat('sub'), goodsD = instLineMat('dim'), parcelLine = instLineMat('fg');
  const sets = {
    cement: new ItemSet(world, 24, mergePos(cementFill), goodsFill, [[cementO.build(), goodsO], [cementD.build(), goodsD]]),
    bricks: new ItemSet(world, 24, new THREE.BoxGeometry(BW, BH, BD).translate(0, BH / 2, 0), goodsFill, [[brickO.build(), goodsO], [brickD.build(), goodsD]]),
    tiles: new ItemSet(world, 48, mergePos(tileFill), goodsFill, [[tileO.build(), goodsO], [tileD.build(), goodsD]]),
    tmt: new ItemSet(world, 18, null, null, [[tmtO.build(), goodsO], [tmtD.build(), goodsD]]),
    parcel: new ItemSet(world, 16, new THREE.BoxGeometry(0.2, 0.14, 0.17).translate(0, 0.07, 0), goodsFill, [[parcelL.build(), parcelLine]]),
  };
  const setList = Object.values(sets);

  /* ---------- bins ---------- */
  const bins = [], binByCode = {}, hitBins = [];
  const bracketMats = [];
  function newBin(code, mat, kind, x, z, top, pick) {
    const bin = {
      code, mat, kind, x, z, top, pick: cid(pick[0], pick[1]), units: [], stock: 0, cap: 0, lowCap: 0, lowMark: 0,
      reserved: 0, targets: 0, lockedBy: null, restockAt: 0, restocking: false, restockTo: 0, nextPop: 0,
      pulse: 0, brA: 0, br: null, tag: null, tagHot: false, pile: null, pileS: 1,
    };
    bins.push(bin);
    binByCode[code] = bin;
    return bin;
  }
  function addBracket(bin, w, h, d, cy) {
    const Lb = new Lines().box(0, 0, 0, w, h, d);
    bracketLines(Lb, w + 0.06, h + 0.06, d + 0.06, 0.16);
    const [pj, pi] = [bin.pick % GX, (bin.pick / GX) | 0];
    const px = cx(pj) - bin.x, pz = cz(pi) - bin.z, py = 0.012 - cy;
    Lb.rect(py, px - 0.17, pz - 0.17, px + 0.17, pz + 0.17);
    const m = lineMat('accent', 0);
    bracketMats.push(m);
    const br = new THREE.LineSegments(Lb.build(), m);
    br.position.set(bin.x, cy, bin.z);
    br.visible = false;
    br.renderOrder = 3;
    const faceMat = track(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }), 'accent');
    const face = new THREE.Mesh(new THREE.PlaneGeometry(w, h), faceMat);
    face.position.z = d / 2 + 0.002;
    face.renderOrder = 1;
    br.add(face);
    bin.face = faceMat;
    world.add(br);
    bin.br = br;
    const hit = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), hitMat);
    hit.position.set(bin.x, cy, bin.z);
    hit.userData.bin = bin;
    world.add(hit);
    hitBins.push(hit);
  }

  for (const row of ROWS) {
    const zc = cz(row.i);
    LAYOUT[row.id].forEach((mat, b) => {
      const bx = -3 + 2 * b;
      const bin = newBin(`${row.id}${b + 1}`, mat, 'rack', bx, zc, RACK_TOP, [4 + 4 * b, row.i + 1]);
      const set = sets[mat];
      bin.set = set;
      const J = () => R() - 0.5;
      for (let lv = 0; lv < 2; lv++) {
        const y = LEVELS[lv];
        if (mat === 'cement' || mat === 'bricks') {
          for (let c = 0; c < 4; c++) bin.units.push(set.add(bx - 0.69 + 0.46 * c + J() * 0.03, y, zc + J() * 0.03, J() * 0.08));
        } else if (mat === 'tiles') {
          for (let c = 0; c < 4; c++) for (let s = 0; s < 2; s++) bin.units.push(set.add(bx - 0.69 + 0.46 * c + J() * 0.02, y + s * (TH + 0.01), zc + J() * 0.02, J() * 0.05));
        } else {
          for (const q of [1, 0, -1]) bin.units.push(set.add(bx + J() * 0.04, y + 0.002, zc + q * 0.14, J() * 0.012));
        }
      }
      bin.cap = bin.units.length;
      bin.stock = bin.cap;
      bin.lowCap = bin.cap;
      bin.lowMark = Math.round(bin.cap * 0.25);
      addBracket(bin, 1.98, RACK_TOP + 0.08, 0.64, RACK_TOP / 2);
    });
  }
  // the low-stock bin used by the race-condition demo: one TMT bundle left
  const LOW = binByCode.D3;
  for (let k = 1; k < LOW.units.length; k++) LOW.set.show(LOW.units[k], false, true);
  LOW.stock = 1;
  LOW.lowCap = 1;
  LOW.lowMark = 0;

  // sand / aggregate piles
  const pileFill = fillMat('faint');
  const pileLine = lineMat('fg');
  const coneGeo = new THREE.ConeGeometry(0.42, 0.42, 28, 1, true).translate(0, 0.21, 0);
  for (const p of PILES) {
    const bin = newBin(p.code, p.mat, 'pile', p.x, p.z, 0.62, p.pick);
    const g = new THREE.Group();
    g.position.set(p.x, 0, p.z);
    g.add(new THREE.Mesh(coneGeo, pileFill));
    const Lp = new Lines().circle(0, 0.003, 0, 0.42, 28);
    const dash = p.mat === 'agg';
    for (const y of [0.09, 0.18, 0.27, 0.35]) Lp.circle(0, y, 0, 0.42 * (1 - y / 0.42) + 0.002, dash ? 20 : 24, 'xz', dash);
    if (dash) for (let k = 0; k < 14; k++) { const a = R() * 6.28, rr = 0.1 + R() * 0.26, y = 0.42 * (1 - rr / 0.42) + 0.004; Lp.circle(Math.cos(a) * rr, y, Math.sin(a) * rr, 0.016, 4); }
    g.add(new THREE.LineSegments(Lp.build(), pileLine));
    world.add(g);
    bin.pile = g;
    bin.cap = 6; bin.stock = 6; bin.lowCap = 6; bin.lowMark = 2;
    addBracket(bin, 0.92, 0.62, 1.02, 0.31);
  }

  for (const w of walls) {
    w.fillMesh = new THREE.Mesh(w.fill, fillMat('faint'));
    w.oMat = lineMat('dim', 1);
    w.dMat = lineMat('mid', 1);
    world.add(w.fillMesh, new THREE.LineSegments(w.o.build(), w.oMat), new THREE.LineSegments(w.d.build(), w.dMat));
    w.a = 1;
  }
  const camLocal = new THREE.Vector3();
  function wallCutaway(dt) {
    camLocal.copy(camera.position);
    world.worldToLocal(camLocal);
    for (const w of walls) {
      const t = w.behind(camLocal) ? 0 : 1;
      w.a += (t - w.a) * (dt > 0 ? damp(8, dt) : 1);
      w.fillMesh.visible = w.a > 0.5;
      w.oMat.opacity = 0.25 + 0.75 * w.a;
      w.dMat.opacity = w.a;
      w.dMat.visible = w.a > 0.02;
    }
  }

  /* ---------- static geometry → a handful of draw calls ---------- */
  world.add(new THREE.Mesh(mergePos(F.floor), fillMat('floor')));
  world.add(new THREE.Mesh(mergePos(F.faint), fillMat('faint')));
  world.add(new THREE.LineSegments(L.grid.build(), lineMat('mid', 0.6)));
  world.add(new THREE.LineSegments(L.hatch.build(), lineMat('mid', 0.8)));
  world.add(new THREE.LineSegments(L.mid.build(), lineMat('mid')));
  world.add(new THREE.LineSegments(L.dim.build(), lineMat('dim')));
  world.add(new THREE.LineSegments(L.sub.build(), lineMat('sub')));
  world.add(new THREE.LineSegments(L.fg.build(), lineMat('fg')));

  /* ---------- roller door ---------- */
  const doorPanel = new THREE.Group();
  doorPanel.position.set(DOOR.x + 0.1, DOOR.h, DOOR.zc);
  {
    const w = DOOR.z1 - DOOR.z0;
    doorPanel.add(new THREE.Mesh(new THREE.PlaneGeometry(w, DOOR.h).rotateY(Math.PI / 2).translate(0, -DOOR.h / 2, 0), fillMat('faint')));
    const Ld = new Lines().poly([[0, 0, -w / 2], [0, -DOOR.h, -w / 2], [0, -DOOR.h, w / 2], [0, 0, w / 2]], true);
    for (let y = -0.1; y > -DOOR.h + 0.01; y -= 0.1) Ld.seg(0.002, y, -w / 2, 0.002, y, w / 2);
    doorPanel.add(new THREE.LineSegments(Ld.build(), lineMat('sub')));
  }
  world.add(doorPanel);
  let door = 1;

  /* ---------- truck ---------- */
  const truck = { g: new THREE.Group(), wheels: [], state: 'docked', x: DOCK_X, v: 0, t0: 0, slots: 0, order: null, loader: null, dist: 0 };
  {
    const g = truck.g, Lt = new Lines(), Ft = [];
    Lt.box(1.3, 0.3, 0, 2.5, 0.08, 0.6);
    Lt.box(0.9, 0.38, 0, 1.8, 0.08, 0.94);
    Ft.push(new THREE.BoxGeometry(1.8, 0.08, 0.94).translate(0.9, 0.38, 0));
    const y0 = 0.42, y1 = 0.7, zH = 0.47;
    Lt.rect(y1, 0, -zH, 1.8, zH);
    for (const [x, z] of [[0, -zH], [1.8, -zH], [1.8, zH], [0, zH], [0.9, -zH], [0.9, zH]]) Lt.seg(x, y0, z, x, y1, z);
    Lt.seg(0, 0.56, -zH, 1.8, 0.56, -zH).seg(0, 0.56, zH, 1.8, 0.56, zH).seg(0, 0.56, -zH, 0, 0.56, zH);
    for (const z of [-zH, zH]) Ft.push(new THREE.PlaneGeometry(1.8, 0.28).translate(0.9, 0.56, z));
    for (const x of [0, 1.8]) Ft.push(new THREE.PlaneGeometry(0.94, 0.28).rotateY(Math.PI / 2).translate(x, 0.56, 0));
    const sh = new THREE.Shape();
    sh.moveTo(0, 0); sh.lineTo(0.72, 0); sh.lineTo(0.72, 0.42); sh.lineTo(0.58, 0.8); sh.lineTo(0, 0.8); sh.closePath();
    const cab = new THREE.ExtrudeGeometry(sh, { depth: 0.9, bevelEnabled: false });
    cab.translate(1.86, 0.26, -0.45);
    Lt.geo(new THREE.EdgesGeometry(cab, 15));
    Ft.push(cab);
    for (const z of [-0.452, 0.452]) Lt.poly([[1.94, 0.66, z], [2.36, 0.66, z], [2.42, 0.98, z], [1.94, 0.98, z]], true);
    const ws = (t, z) => [2.58 - 0.14 * t + 0.004, 0.68 + 0.38 * t, z];
    Lt.poly([ws(0.12, -0.37), ws(0.12, 0.37), ws(0.88, 0.37), ws(0.88, -0.37)], true);
    Lt.box(2.6, 0.33, 0, 0.06, 0.1, 0.92);
    for (const z of [-0.32, 0.32]) Lt.poly([[2.583, 0.4, z - 0.07], [2.583, 0.4, z + 0.07], [2.583, 0.48, z + 0.07], [2.583, 0.48, z - 0.07]], true);
    g.add(new THREE.Mesh(mergePos(Ft), fillMat('faint')));
    g.add(new THREE.LineSegments(Lt.build(), lineMat('fg')));
    const wheelGeo = new THREE.CylinderGeometry(0.16, 0.16, 0.12, 16).rotateX(Math.PI / 2);
    const Lw = new Lines().circle(0, 0, 0.06, 0.16, 16, 'xy').circle(0, 0, -0.06, 0.16, 16, 'xy');
    for (const z of [0.061, -0.061]) {
      Lw.circle(0, 0, z, 0.06, 10, 'xy');
      for (let k = 0; k < 3; k++) { const a = (k * Math.PI * 2) / 3; Lw.seg(Math.cos(a) * 0.06, Math.sin(a) * 0.06, z, Math.cos(a) * 0.14, Math.sin(a) * 0.14, z); }
    }
    const wheelLine = Lw.build();
    const wf = fillMat('faint'), wl = lineMat('fg');
    for (const [x, z] of [[0.42, -0.4], [0.42, 0.4], [2.2, -0.4], [2.2, 0.4]]) {
      const w = new THREE.Group();
      w.position.set(x, 0.16, z);
      w.add(new THREE.Mesh(wheelGeo, wf), new THREE.LineSegments(wheelLine, wl));
      g.add(w);
      truck.wheels.push(w);
    }
    const hit = new THREE.Mesh(new THREE.BoxGeometry(2.7, 1.1, 1.0), hitMat);
    hit.position.set(1.3, 0.55, 0);
    hit.userData.truck = true;
    g.add(hit);
    truck.hit = hit;
    g.position.set(DOCK_X, GROUND, DOOR.zc);
    world.add(g);
  }

  /* ---------- picker robots (AMRs) ---------- */
  const robotBodyGeo = new THREE.ExtrudeGeometry(roundedRectShape(0.36, 0.28, 0.07), { depth: 0.11, bevelEnabled: false, curveSegments: 4 });
  robotBodyGeo.rotateX(-Math.PI / 2).translate(0, 0.035, 0);
  const robotLineGeo = (() => {
    const Lr = new Lines();
    Lr.rrect(0, 0.036, 0, 0.36, 0.28, 0.07, 3).rrect(0, 0.145, 0, 0.36, 0.28, 0.07, 3).rrect(0, 0.146, 0, 0.27, 0.19, 0.04, 2);
    const ox = 0.11 + 0.07 * Math.SQRT1_2, oz = 0.07 + 0.07 * Math.SQRT1_2;
    for (const [sx, sz] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) Lr.seg(sx * ox, 0.036, sz * oz, sx * ox, 0.145, sz * oz);
    Lr.box(-0.135, 0.3, 0, 0.024, 0.31, 0.024);
    Lr.circle(0.135, 0.146, 0, 0.032, 10).circle(0.135, 0.175, 0, 0.032, 10);
    Lr.seg(0.103, 0.146, 0, 0.103, 0.175, 0).seg(0.167, 0.146, 0, 0.167, 0.175, 0);
    Lr.seg(0.18, 0.06, -0.1, 0.18, 0.06, 0.1);
    return Lr.build();
  })();
  const robotFill = fillMat('faint'), robotLine = lineMat('fg');
  const lightGeo = new THREE.BoxGeometry(0.06, 0.06, 0.06);
  const haloGeo = new Lines().circle(0, 0.01, 0, 0.29, 40, 'xz', true).build();
  const robots = [0, 1].map((k) => {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(robotBodyGeo, robotFill), new THREE.LineSegments(robotLineGeo, robotLine));
    const lightMat = track(new THREE.MeshBasicMaterial({ transparent: true }), 'dim');
    const light = new THREE.Mesh(lightGeo, lightMat);
    light.position.set(-0.135, 0.485, 0);
    g.add(light);
    const haloMat = lineMat('accent', 0);
    const halo = new THREE.LineSegments(haloGeo, haloMat);
    halo.visible = false;
    g.add(halo);
    const hit = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.6, 0.5), hitMat);
    hit.position.y = 0.3;
    g.add(hit);
    g.scale.setScalar(ROBOT_S);
    world.add(g);
    const [hj, hi] = HOMES[k];
    const r = {
      k, name: `R${k + 1}`, g, lightMat, haloMat, halo, hit,
      home: cid(hj, hi), load: cid(LOADS[k][0], LOADS[k][1]),
      x: cx(hj), z: cz(hi), h: Math.PI / 2,
      state: 'idle', order: null, legs: null, legIdx: 0, s: 0, v: 0, hint: 0, base: 0,
      phase: 0, phaseT: 0, pickT: 0, pickEnd: 0, took: false, waitStart: 0, loadT: 0, loadN: 0, loadLanded: 0,
      tray: [], rb: null, yielding: false, off: 0, rx: cx(hj), rz: cz(hi),
    };
    hit.userData.robot = r;
    return r;
  });

  /* ---------- route ribbons (dashed accent path on the floor) ---------- */
  const MAXV = 1800 * 6;
  function makeRibbon() {
    const pos = new Float32Array(MAXV * 3), dist = new Float32Array(MAXV);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aDist', new THREE.BufferAttribute(dist, 1).setUsage(THREE.DynamicDrawUsage));
    g.setDrawRange(0, 0);
    const m = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(P.accent) }, uDim: { value: new THREE.Color(P.dim) },
        uReveal: { value: 0 }, uProgress: { value: 0 }, uStart: { value: 0 }, uTime: { value: 0 },
      },
      vertexShader: /* glsl */`
        attribute float aDist; varying float vDist;
        void main() { vDist = aDist; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        uniform vec3 uColor; uniform vec3 uDim;
        uniform float uReveal; uniform float uProgress; uniform float uStart; uniform float uTime;
        varying float vDist;
        void main() {
          if (vDist > uReveal || vDist < uStart) discard;
          float ph = fract((vDist - uTime) / 0.2);
          bool done = vDist < uProgress;
          if (ph > (done ? 0.28 : 0.62)) discard;
          gl_FragColor = vec4(done ? uDim : uColor, 1.0);
          #include <colorspace_fragment>
        }`,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(g, m);
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    world.add(mesh);
    return { mesh, g, pos, dist, m, len: 0, revealT: -10, eraseT: -1, eraseFrom: 0, on: false };
  }
  robots.forEach((r) => (r.rb = makeRibbon()));

  const LANE = 0.065;
  function fillRibbon(rb, legs) {
    const hw = 0.036, y = 0.012, pos = rb.pos, dist = rb.dist;
    let v = 0, base = 0;
    const put = (x, z, d) => { pos[v * 3] = x; pos[v * 3 + 1] = y; pos[v * 3 + 2] = z; dist[v] = d; v++; };
    for (const leg of legs) {
      if (leg.kind === 'home') break;
      for (let k = 0; k < leg.n - 1 && v + 6 <= MAXV; k++) {
        const x0 = leg.x[k], z0 = leg.z[k], x1 = leg.x[k + 1], z1 = leg.z[k + 1];
        const dx = x1 - x0, dz = z1 - z0, l = Math.hypot(dx, dz);
        if (l < 1e-6) continue;
        const nx = (-dz / l) * hw, nz = (dx / l) * hw, ex = (dx / l) * hw * 0.5, ez = (dz / l) * hw * 0.5;
        const d0 = base + leg.cum[k], d1 = base + leg.cum[k + 1];
        // keep-right lane offset, so out-and-back legs read as two dashed lanes
        const ox = (-dz / l) * LANE, oz = (dx / l) * LANE;
        const ax = x0 - ex + ox, az = z0 - ez + oz, bx = x1 + ex + ox, bz = z1 + ez + oz;
        put(ax + nx, az + nz, d0); put(ax - nx, az - nz, d0); put(bx + nx, bz + nz, d1);
        put(bx + nx, bz + nz, d1); put(ax - nx, az - nz, d0); put(bx - nx, bz - nz, d1);
      }
      base += leg.len;
    }
    rb.g.setDrawRange(0, v);
    rb.g.attributes.position.needsUpdate = true;
    rb.g.attributes.aDist.needsUpdate = true;
    rb.len = base;
    rb.revealT = T;
    rb.eraseT = -1;
    rb.on = true;
    rb.m.uniforms.uStart.value = 0;
    rb.m.uniforms.uProgress.value = 0;
  }

  /* ---------- canvas sprites (labels, chat, lock, ETA ring) ---------- */
  const sprites = [];
  function canvasSprite({ order = 10, depthTest = false, center = [0.5, 0.5], parent = world } = {}) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest, depthWrite: false });
    const sp = new THREE.Sprite(mat);
    sp.renderOrder = order;
    sp.center.set(center[0], center[1]);
    parent.add(sp);
    const S = {
      sp, mat, w: 1, h: 1, k: 1, cam: parent === camera, repaint: null,
      paint(w, h, fn) {
        const D = 2, cw = Math.ceil(w * D), ch = Math.ceil(h * D);
        // a size change needs fresh GPU storage (three allocates immutable texture storage once)
        if (cw !== canvas.width || ch !== canvas.height) { canvas.width = cw; canvas.height = ch; tex.dispose(); }
        ctx.setTransform(D, 0, 0, D, 0, 0);
        ctx.clearRect(0, 0, w, h);
        fn(ctx, w, h);
        tex.needsUpdate = true;
        S.w = w; S.h = h;
        S.scale();
      },
      scale() { const px = S.cam ? pxCam : pxWorld; sp.scale.set(S.w * px * S.k, S.h * px * S.k, 1); },
    };
    sprites.push(S);
    return S;
  }
  const glass = () => (P.dark ? 'rgba(8,8,8,0.84)' : 'rgba(255,255,255,0.9)');
  function pill(ctx, x, y, w, h, r, fill, stroke, lw = 1) {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
  }
  function lockIcon(ctx, x, y, s, open, color) {
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 1.6;
    ctx.beginPath();
    if (open) ctx.arc(x + s * 0.5, y + s * 0.42, s * 0.26, Math.PI * 1.05, Math.PI * 1.95);
    else ctx.arc(x + s * 0.5, y + s * 0.42, s * 0.26, Math.PI, 0);
    ctx.stroke();
    ctx.fillRect(x + s * 0.18, y + s * 0.42, s * 0.64, s * 0.5);
    ctx.fillStyle = glass();
    ctx.fillRect(x + s * 0.46, y + s * 0.56, s * 0.08, s * 0.2);
  }

  // bin code tags
  const TAG_W = 30, TAG_H = 17;
  for (const bin of bins) {
    const t = canvasSprite({ order: 6, depthTest: true, center: [0.5, 0] });
    t.repaint = () => t.paint(TAG_W, TAG_H, (ctx, w, h) => {
      const hot = bin.tagHot;
      pill(ctx, 1, 1, w - 2, h - 2, 3, glass(), hot ? P.css.accent : null, 1);
      ctx.font = `400 13px ${FONT_DISPLAY}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = hot ? P.css.accent : P.css.dim;
      ctx.fillText(bin.code, w / 2, h / 2 + 1);
    });
    t.repaint();
    t.sp.position.set(bin.x, bin.top + 0.08, bin.z);
    bin.tag = t;
  }
  function setTagHot(bin, hot) { if (bin.tagHot !== hot) { bin.tagHot = hot; bin.tag.repaint(); } }

  // robot id tags
  for (const r of robots) {
    const t = canvasSprite({ order: 7, depthTest: false, center: [0.5, 0] });
    t.repaint = () => t.paint(24, 15, (ctx, w, h) => {
      const busy = !!r.order;
      pill(ctx, 1, 1, w - 2, h - 2, 7, glass(), busy ? P.css.accent : P.css.mid, 1);
      ctx.font = `700 9px ${FONT_MONO}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = busy ? P.css.accent : P.css.dim;
      ctx.fillText(r.name, w / 2, h / 2 + 0.5);
    });
    r.tag = t;
    r.tagBusy = null;
  }

  // floating pick / restock labels
  const PICK_W = 112, PICK_H = 20;
  const pickLabels = [0, 1, 2].map(() => {
    const s = canvasSprite({ order: 12, center: [0.5, -1.15] });
    s.sp.visible = false;
    return { s, on: false, t0: 0, dur: 1.5, x: 0, y: 0, z: 0, text: '', tone: 'accent' };
  });
  function paintPick(pl) {
    pl.s.paint(PICK_W, PICK_H, (ctx, w, h) => {
      ctx.font = `700 11px ${FONT_MONO}`;
      const tw = ctx.measureText(pl.text).width + 16;
      const col = pl.tone === 'accent' ? P.css.accent : P.css.sub;
      pill(ctx, (w - tw) / 2, 1, tw, h - 2, 9, glass(), pl.tone === 'accent' ? P.css.accent : P.css.mid, 1);
      ctx.fillStyle = col; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(pl.text, w / 2, h / 2 + 0.5);
    });
  }
  pickLabels.forEach((pl) => (pl.s.repaint = () => paintPick(pl)));
  let pickLabelIdx = 0;
  function floatLabel(bin, text, tone = 'accent') {
    const pl = pickLabels[pickLabelIdx++ % pickLabels.length];
    pl.text = text; pl.tone = tone; pl.on = true; pl.t0 = T;
    pl.x = bin.x; pl.y = bin.top + 0.08; pl.z = bin.z;
    pl.s.sp.center.y = lockTag.bin === bin && lockTag.state !== 'off' ? -2.35 : -1.15;
    paintPick(pl);
    pl.s.sp.visible = true;
  }

  // row-lock tag
  const LOCK_W = 112, LOCK_H = 22;
  const lockTag = { s: canvasSprite({ order: 13, center: [0.5, -0.92] }), bin: null, state: 'off', t: 0, a: 0, holder: null };
  lockTag.s.sp.visible = false;
  lockTag.s.repaint = () => {
    const open = lockTag.state === 'released';
    const text = open ? 'RELEASED' : 'ROW LOCKED';
    lockTag.s.paint(LOCK_W, LOCK_H, (ctx, w, h) => {
      ctx.font = `700 11px ${FONT_MONO}`;
      const tw = ctx.measureText(text).width + 34;
      const x0 = (w - tw) / 2;
      const col = open ? P.css.sub : P.css.accent;
      pill(ctx, x0, 1, tw, h - 2, 10, glass(), col, 1.2);
      lockIcon(ctx, x0 + 8, 4, 13, open, col);
      ctx.fillStyle = col; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillText(text, x0 + 25, h / 2 + 0.5);
    });
  };
  function showLock(bin, state) {
    if (lockTag.bin === bin && lockTag.state === state) return;
    lockTag.bin = bin; lockTag.state = state; lockTag.t = T;
    lockTag.s.sp.position.set(bin.x, bin.top + 0.08, bin.z);
    lockTag.s.repaint();
    lockTag.s.sp.visible = true;
    lockTag.s.k = 1.25;
  }

  // chat bubble → order card (camera-space overlay, top right)
  const CHAT_W = 230, CHAT_H = 60;
  // landscape: right-aligned in the empty band left of the ETA ring; portrait: left-aligned under the status chip
  const chat = { s: canvasSprite({ order: 20, center: [1, 1], parent: camera }), order: null, mode: 'off', a: 0, until: 0, left: false, base: 1 };
  chat.s.sp.visible = false;
  chat.s.repaint = () => {
    const o = chat.order;
    if (!o) return;
    chat.s.paint(CHAT_W, CHAT_H, (ctx, w, h) => {
      ctx.textBaseline = 'middle';
      const L = chat.left;
      if (chat.mode === 'card') {
        const title = `ORDER #${o.id}`, meta = `${o.items.length} ITEMS`;
        const body = o.items.map((it) => MAT[it.mat].name).join(' · ');
        ctx.font = `700 11px ${FONT_MONO}`;
        const bw = Math.max(ctx.measureText(body).width, 150) + 24;
        const x0 = L ? 1 : w - bw - 1;
        pill(ctx, x0, 1, bw, 50, 8, glass(), P.css.accent, 1.2);
        ctx.font = `400 19px ${FONT_DISPLAY}`; ctx.fillStyle = P.css.accent; ctx.textAlign = 'left';
        ctx.fillText(title, x0 + 12, 16);
        ctx.font = `700 9px ${FONT_MONO}`; ctx.fillStyle = P.css.dim; ctx.textAlign = 'right';
        ctx.fillText(meta, x0 + bw - 12, 15);
        ctx.font = `700 11px ${FONT_MONO}`; ctx.fillStyle = P.css.fg; ctx.textAlign = 'left';
        ctx.fillText(body, x0 + 12, 36);
      } else {
        const lines = chat.mode === 'typing' ? ['· · ·'] : o.chat.split('\n');
        ctx.font = `400 12px ${FONT_MONO}`;
        let tw = 40;
        for (const l of lines) tw = Math.max(tw, ctx.measureText(l).width);
        const bw = tw + 24;
        const bh = 12 + lines.length * 15;
        const x0 = L ? 1 : w - bw - 1;
        pill(ctx, x0, 1, bw, bh, 9, glass(), P.css.dim, 1);
        // tail (mirrored for the left-aligned layout)
        const tx = (d) => (L ? x0 + d : x0 + bw - d);
        ctx.beginPath();
        ctx.moveTo(tx(25), bh + 0.5); ctx.lineTo(tx(13), bh + 9); ctx.lineTo(tx(15), bh + 0.5);
        ctx.fillStyle = glass(); ctx.fill(); ctx.strokeStyle = P.css.dim; ctx.lineWidth = 1; ctx.stroke();
        ctx.fillStyle = P.css.fg; ctx.textAlign = 'left';
        lines.forEach((l, k) => ctx.fillText(l, x0 + 12, 8 + 15 * (k + 0.5)));
        ctx.font = `700 8px ${FONT_MONO}`; ctx.fillStyle = P.css.dim; ctx.textAlign = L ? 'left' : 'right';
        ctx.fillText('CUSTOMER → AI ASSISTANT', tx(29), bh + 7);
      }
    });
  };
  function setChat(order, mode) {
    chat.order = order; chat.mode = mode; chat.until = 0;
    chat.s.repaint();
    chat.s.sp.visible = true;
    chat.s.k = 0.92 * chat.base;
  }

  // 90-minute ETA ring (camera-space HUD, top right under the chat card)
  const RING = 60, RING_W = 96, RING_H = 74;
  const ring = { s: canvasSprite({ order: 19, center: [1, 1], parent: camera }), eta: 90, mode: 'target', order: null, nextTick: 0 };
  ring.s.repaint = () => ring.s.paint(RING_W, RING_H, (ctx, w) => {
    const c = w - RING / 2 - 1, cy = RING / 2, r = 23;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.arc(c, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = glass(); ctx.fill();
    ctx.strokeStyle = P.css.mid; ctx.lineWidth = 3; ctx.stroke();
    const live = ring.mode === 'eta';
    if (live && ring.eta > 0) {
      ctx.beginPath(); ctx.arc(c, cy, r, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * ring.eta) / 90);
      ctx.strokeStyle = P.css.accent; ctx.lineWidth = 3; ctx.stroke();
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    if (ring.mode === 'site') {
      ctx.font = `400 15px ${FONT_DISPLAY}`; ctx.fillStyle = P.css.accent;
      ctx.fillText('ON', c, cy - 6); ctx.fillText('SITE', c, cy + 8);
    } else {
      ctx.font = `400 24px ${FONT_DISPLAY}`; ctx.fillStyle = live ? P.css.fg : P.css.sub;
      ctx.fillText(String(live ? ring.eta : 90), c, cy - 2);
      ctx.font = `700 7px ${FONT_MONO}`; ctx.fillStyle = P.css.dim;
      ctx.fillText('MIN', c, cy + 13);
    }
    ctx.font = `700 8px ${FONT_MONO}`; ctx.fillStyle = live || ring.mode === 'site' ? P.css.accent : P.css.dim;
    ctx.textAlign = 'right';
    ctx.fillText(live || ring.mode === 'site' ? `ETA · #${ring.order}` : '90-MIN TARGET', w - 2, RING + 8);
  });
  ring.s.repaint();

  /* ---------- status narration (queued, with priorities) ---------- */
  let cur = null;
  const sq = [];
  function showMsg(m) { cur = m; m.until = T + m.hold; api.setStatus(m.text, m.tone); }
  function say(text, tone = 'accent', prio = 1, hold = 1.2, key = '') {
    const m = { text, tone, prio, hold, key, until: 0 };
    if (!cur || T >= cur.until || prio > cur.prio) { sq.length = 0; showMsg(m); return; }
    for (let k = sq.length - 1; k >= 0; k--) if (sq[k].prio < prio) sq.splice(k, 1);
    sq.push(m);
    if (sq.length > 3) sq.shift();
  }
  function sayNow(text, tone) { sq.length = 0; showMsg({ text, tone, prio: 3, hold: 2, key: '', until: 0 }); }
  function statusTick() { if (cur && T >= cur.until && sq.length) showMsg(sq.shift()); }

  /* ---------- path finding: turn-penalised Dijkstra over the aisle grid ---------- */
  const NC = GX * GZ;
  const hard = new Uint8Array(NC), soft = new Uint8Array(NC);
  for (const row of ROWS) for (let j = 2; j < 14; j++) hard[cid(j, row.i)] = 1;
  for (let j = 15; j < 20; j++) for (let i = 0; i < 3; i++) hard[cid(j, i)] = 1;
  for (const [j, i] of [...HOMES, ...LOADS]) soft[cid(j, i)] = 1; // chargers + loading spots: destination only
  const DJ = [1, 0, -1, 0], DI = [0, 1, 0, -1];
  const pathCache = new Map();
  const dist = new Float64Array(NC * 4), prev = new Int32Array(NC * 4); // f64: float32 rounding breaks the stale-entry check
  function findPath(s, g) {
    const key = s * NC + g;
    const hit = pathCache.get(key);
    if (hit) return hit;
    dist.fill(Infinity); prev.fill(-1);
    const hc = [], hs = [];
    const push = (c, st) => {
      let k = hc.length; hc.push(c); hs.push(st);
      while (k > 0) { const p = (k - 1) >> 1; if (hc[p] <= c) break; hc[k] = hc[p]; hs[k] = hs[p]; k = p; }
      hc[k] = c; hs[k] = st;
    };
    const pop = () => {
      const top = hs[0], lc = hc.pop(), ls = hs.pop(), n = hc.length;
      if (n) {
        let k = 0;
        for (;;) { let l = 2 * k + 1; if (l >= n) break; if (l + 1 < n && hc[l + 1] < hc[l]) l++; if (hc[l] >= lc) break; hc[k] = hc[l]; hs[k] = hs[l]; k = l; }
        hc[k] = lc; hs[k] = ls;
      }
      return top;
    };
    for (let d = 0; d < 4; d++) { dist[s * 4 + d] = 0; push(0, s * 4 + d); }
    let goal = -1;
    while (hc.length) {
      const c0 = hc[0], st = pop();
      if (c0 > dist[st]) continue;
      const cell = st >> 2, d0 = st & 3;
      if (cell === g) { goal = st; break; }
      const j = cell % GX, i = (cell / GX) | 0;
      for (let d = 0; d < 4; d++) {
        const nj = j + DJ[d], ni = i + DI[d];
        if (nj < 0 || ni < 0 || nj >= GX || ni >= GZ) continue;
        const nc = cid(nj, ni);
        if (hard[nc] || (soft[nc] && nc !== g)) continue;
        const cost = c0 + 1 + (cell !== s && d !== d0 ? TURN : 0);
        const ns = nc * 4 + d;
        if (cost < dist[ns]) { dist[ns] = cost; prev[ns] = st; push(cost, ns); }
      }
    }
    const cells = [];
    for (let st = goal; st !== -1; st = prev[st]) cells.push(st >> 2);
    cells.reverse();
    if (!cells.length) cells.push(s, g);
    pathCache.set(key, cells);
    return cells;
  }
  function nearestCell(x, z) {
    const j0 = clamp(Math.round((x - X0) / CELL - 0.5), 0, GX - 1), i0 = clamp(Math.round((z - Z0) / CELL - 0.5), 0, GZ - 1);
    let best = cid(j0, i0), bd = Infinity;
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const j = j0 + dj, i = i0 + di;
      if (j < 0 || i < 0 || j >= GX || i >= GZ || hard[cid(j, i)] || soft[cid(j, i)]) continue;
      const d = Math.hypot(cx(j) - x, cz(i) - z);
      if (d < bd) { bd = d; best = cid(j, i); }
    }
    return best;
  }

  /** Corner points of a cell path, then a dense polyline with rounded corners. */
  function makeLeg(cells, kind, item, startXZ) {
    const pts = [];
    if (startXZ) pts.push(startXZ);
    for (let k = 0; k < cells.length; k++) {
      const c = cells[k];
      if (k > 0 && k < cells.length - 1) {
        const a = cells[k - 1], b = cells[k + 1];
        if (c - a === b - c) continue;
      }
      const p = [cx(c % GX), cz((c / GX) | 0)];
      const last = pts[pts.length - 1];
      if (!last || Math.hypot(last[0] - p[0], last[1] - p[1]) > 1e-4) pts.push(p);
    }
    const X = [], Z = [];
    X.push(pts[0][0]); Z.push(pts[0][1]);
    let curP = pts[0];
    for (let k = 1; k < pts.length; k++) {
      const p = pts[k];
      let end = p, arc = null;
      if (k < pts.length - 1) {
        const a = pts[k - 1], q = pts[k + 1];
        const l1 = Math.hypot(p[0] - a[0], p[1] - a[1]), l2 = Math.hypot(q[0] - p[0], q[1] - p[1]);
        const r = Math.min(0.2, l1 / 2, l2 / 2);
        const d1x = (p[0] - a[0]) / l1, d1z = (p[1] - a[1]) / l1, d2x = (q[0] - p[0]) / l2, d2z = (q[1] - p[1]) / l2;
        end = [p[0] - d1x * r, p[1] - d1z * r];
        arc = { c: p, e: [p[0] + d2x * r, p[1] + d2z * r] };
      }
      const l = Math.hypot(end[0] - curP[0], end[1] - curP[1]);
      const n = Math.max(1, Math.ceil(l / 0.08));
      for (let s = 1; s <= n; s++) { X.push(lerp(curP[0], end[0], s / n)); Z.push(lerp(curP[1], end[1], s / n)); }
      if (arc) {
        for (let s = 1; s <= 6; s++) {
          const t = s / 6, u = 1 - t;
          X.push(u * u * end[0] + 2 * u * t * arc.c[0] + t * t * arc.e[0]);
          Z.push(u * u * end[1] + 2 * u * t * arc.c[1] + t * t * arc.e[1]);
        }
        curP = arc.e;
      } else curP = end;
    }
    const n = X.length;
    const cum = new Float32Array(n);
    for (let k = 1; k < n; k++) cum[k] = cum[k - 1] + Math.hypot(X[k] - X[k - 1], Z[k] - Z[k - 1]);
    return { x: Float32Array.from(X), z: Float32Array.from(Z), cum, n, len: cum[n - 1], kind, item, cells: cells.length - 1 };
  }
  const SP = { x: 0, z: 0, dx: 1, dz: 0 };
  function sampleLeg(r, leg, s) {
    const cum = leg.cum, n = leg.n;
    if (n < 2) { SP.x = leg.x[0]; SP.z = leg.z[0]; SP.dx = 0; SP.dz = 0; return SP; }
    let k = Math.min(r.hint, n - 2);
    if (cum[k] > s) k = 0;
    while (k < n - 2 && cum[k + 1] < s) k++;
    r.hint = k;
    const seg = cum[k + 1] - cum[k] || 1;
    const t = clamp((s - cum[k]) / seg, 0, 1);
    SP.x = lerp(leg.x[k], leg.x[k + 1], t);
    SP.z = lerp(leg.z[k], leg.z[k + 1], t);
    SP.dx = leg.x[k + 1] - leg.x[k];
    SP.dz = leg.z[k + 1] - leg.z[k];
    return SP;
  }
  const SQ = { x: 0, z: 0 };
  function sampleAt(leg, s) {
    const cum = leg.cum, n = leg.n;
    let lo = 0, hi = n - 1;
    if (n < 2 || s <= 0) { SQ.x = leg.x[0]; SQ.z = leg.z[0]; return SQ; }
    if (s >= cum[n - 1]) { SQ.x = leg.x[n - 1]; SQ.z = leg.z[n - 1]; return SQ; }
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
    const t = (s - cum[lo]) / (cum[hi] - cum[lo] || 1);
    SQ.x = lerp(leg.x[lo], leg.x[hi], t); SQ.z = lerp(leg.z[lo], leg.z[hi], t);
    return SQ;
  }
  function perms(a) {
    if (a.length <= 1) return [a.slice()];
    const out = [];
    a.forEach((x, k) => perms(a.slice(0, k).concat(a.slice(k + 1))).forEach((p) => out.push([x, ...p])));
    return out;
  }
  /** Shortest visiting order (exhaustive over ≤3 stops) from start through every item's bin to the loading cell. */
  const TOUR = { best: null, cost: 0 };
  function bestTour(start, items, load, fixed) {
    let best = items, bestCost = Infinity;
    for (const p of fixed ? [items] : perms(items)) {
      let c = 0, at = start;
      for (const it of p) { c += findPath(at, it.bin.pick).length; at = it.bin.pick; }
      c += findPath(at, load).length;
      if (c < bestCost) { bestCost = c; best = p; }
    }
    TOUR.best = best; TOUR.cost = bestCost;
    return TOUR;
  }
  /** Start cell for a robot re-tasked between cells: the walkable neighbour that gives the cheapest tour,
   *  so a robot heading one way does not first drive to a cell ahead and then U-turn. */
  function bestStart(x, z, items, load, fixed) {
    const j0 = clamp(Math.round((x - X0) / CELL - 0.5), 0, GX - 1), i0 = clamp(Math.round((z - Z0) / CELL - 0.5), 0, GZ - 1);
    let best = nearestCell(x, z), bc = Infinity;
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const j = j0 + dj, i = i0 + di;
      if (j < 0 || i < 0 || j >= GX || i >= GZ) continue;
      const c = cid(j, i);
      if (hard[c] || soft[c]) continue;
      // only cells straight along an aisle from here (robots drive the grid lines; a diagonal first
      // hop would cut across a neighbouring cell, e.g. past the robot staged at the other loading spot)
      const ox = Math.abs(cx(j) - x), oz = Math.abs(cz(i) - z);
      if (Math.min(ox, oz) > 0.06 || ox + oz > 0.6) continue;
      const cost = (ox + oz) / CELL + bestTour(c, items, load, fixed).cost;
      if (cost < bc) { bc = cost; best = c; }
    }
    return best;
  }
  function planRoute(start, items, load, fixed, startXZ) {
    const best = bestTour(start, items, load, fixed).best;
    const legs = [];
    let at = start, first = true;
    for (const it of best) {
      legs.push(makeLeg(findPath(at, it.bin.pick), 'stop', it, first ? startXZ : null));
      at = it.bin.pick; first = false;
    }
    legs.push(makeLeg(findPath(at, load), 'load', null, first ? startXZ : null));
    return legs;
  }

  /* ---------- parcels (picked units on robots, in flight, on the truck) ---------- */
  const parcels = Array.from({ length: 16 }, (_, i) => ({ i, st: 'off', robot: null, slot: 0, tslot: 0, fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0, t0: 0, dur: 0.5, next: null }));
  function freeParcel() { return parcels.find((p) => p.st === 'off') || null; }
  function trayY(slot) { return (0.147 + slot * 0.142) * ROBOT_S; }
  function parcelStep() {
    const ps = sets.parcel;
    for (const p of parcels) {
      if (p.st === 'off') continue;
      if (p.st === 'fly') {
        const e = clamp((T - p.t0) / p.dur, 0, 1), k = easeInOut(e);
        const yaw = p.next.robot ? p.next.robot.h * k : 0;
        ps.pose(p.i, lerp(p.fx, p.tx, k), lerp(p.fy, p.ty, k) + Math.sin(Math.PI * e) * 0.35, lerp(p.fz, p.tz, k), yaw, 1);
        if (e >= 1) {
          const nx = p.next;
          p.next = null;
          if (nx.robot) { p.st = 'robot'; p.robot = nx.robot; p.slot = nx.slot; }
          else { p.st = 'truck'; p.tslot = nx.tslot; }
          nx.done?.();
        }
      } else if (p.st === 'robot') {
        const r = p.robot;
        ps.pose(p.i, r.rx, trayY(p.slot), r.rz, r.h, 1);
      } else if (p.st === 'truck') {
        const [sx, sz] = TRUCK_SLOTS[p.tslot];
        if (truck.state === 'away') { p.st = 'off'; ps.pose(p.i, 0, 0, 0, 0, 0); continue; }
        ps.pose(p.i, truck.x + sx, GROUND + 0.42, DOOR.zc + sz, 0, 1);
      }
    }
  }
  function launch(p, fx, fy, fz, tx, ty, tz, dur, next) {
    p.st = 'fly'; p.fx = fx; p.fy = fy; p.fz = fz; p.tx = tx; p.ty = ty; p.tz = tz; p.t0 = T; p.dur = dur; p.next = next;
  }

  /* ---------- orders ---------- */
  let orderSeq = 1042;
  let nextAuto = 0.8, episode = 0, pendingRace = null, lastRace = -100, firstDispatch = true;
  const queue = [];
  function freeRobot() { for (const r of robots) if (!r.order) return r; return null; }
  const activeOrders = () => robots.filter((r) => r.order).map((r) => r.order);
  function chatText(mats) {
    const a = mats.map((m) => MAT[m].ask);
    if (a.length === 3) return `need ${a[0]},\n${a[1]} + ${a[2]}?`;
    if (a.length === 2) return `need ${a[0]}\n+ ${a[1]}?`;
    return `need ${a[0]}?`;
  }
  const SOLO = [
    ['cement', 'bricks', 'sand'],
    ['tiles', 'agg'],
    ['tmt', 'cement', 'tiles'],
    ['bricks', 'sand'],
    ['cement', 'tiles', 'agg'],
    ['tmt', 'bricks'],
  ];
  let soloIdx = 0;

  function allocate(mat, forced) {
    if (forced) return forced;
    const ok = (b, n) => b.mat === mat && b.stock - b.reserved >= n && b !== LOW;
    let cands = bins.filter((b) => ok(b, 2));
    if (!cands.length) cands = bins.filter((b) => ok(b, 1));
    if (!cands.length && LOW.mat === mat && LOW.stock - LOW.reserved >= 1) cands = [LOW];
    if (!cands.length) return null;
    return cands[Math.floor(R() * cands.length)];
  }
  function spawnOrder(r, spec) {
    const o = {
      id: orderSeq++, robot: r, mats: spec.mats, force: spec.force || {}, fixed: !!spec.fixed,
      chat: chatText(spec.mats), items: spec.mats.map((m) => ({ mat: m, bin: null, picked: false, skipped: false, res: false })), eta: 0,
    };
    if (r.state === 'drive' && r.legs && r.legs[r.legIdx].kind === 'home') r.state = 'prep-move';
    r.order = o;
    r.prevState = r.state;
    r.state = 'prep';
    r.phase = 0;
    r.phaseT = T;
    nextAuto = T + 7;
    setChat(o, 'typing');
    say(`AI ASSISTANT · READING CHAT #${o.id}`, 'accent', 1, 0.9);
    return o;
  }
  /** An older order already running alongside o (so only the later order is labelled CONCURRENT). */
  function concurrentWith(o) { return activeOrders().find((x) => x !== o && x.id < o.id) || null; }
  function prepStep(r) {
    const o = r.order, dt = T - r.phaseT;
    if (r.phase === 0 && dt >= 0.3) {
      r.phase = 1;
      if (chat.order === o) setChat(o, 'chat');
    } else if (r.phase === 1 && dt >= 1.05) {
      r.phase = 2;
      for (const it of o.items) {
        const forced = o.force[it.mat];
        it.bin = allocate(it.mat, forced);
        if (!it.bin) { it.skipped = true; continue; }
        // forced picks (the contention demo, a tapped bin) race for stock instead of reserving it
        it.res = !forced;
        if (it.res) it.bin.reserved++;
        it.bin.targets++;
        it.bin.restockAt = 0;
      }
      o.items = o.items.filter((it) => !it.skipped);
      if (!o.items.length) { abandon(r, `OUT OF STOCK · #${o.id} BACKORDERED`); return; }
      if (chat.order === o) setChat(o, 'card');
      const other = concurrentWith(o);
      say(other ? `#${o.id} CONCURRENT · ${o.items.length} ITEMS` : `ORDER #${o.id} · ${o.items.length} ITEMS`, 'accent', 2, 1.3);
    } else if (r.phase === 2 && dt >= 1.45) {
      r.phase = 3;
      const startXZ = r.prevState === 'prep-move' ? [r.x, r.z] : null;
      const start = startXZ ? bestStart(r.x, r.z, o.items, r.load, o.fixed) : r.home;
      r.legs = planRoute(start, o.items, r.load, o.fixed, startXZ);
      r.legIdx = 0; r.s = 0; r.v = 0; r.hint = 0; r.base = 0;
      fillRibbon(r.rb, r.legs);
      say(`SHORTEST ROUTE · ${o.items.length} STOPS`, 'accent', 1, 1.0);
    } else if (r.phase === 3 && dt >= 2.05) {
      r.state = 'drive';
      if (chat.order === o) chat.until = T + 1.0;
    }
  }

  function wantsBin(o, bin) {
    for (const it of o.items) if (it.bin === bin && !it.picked && !it.skipped) return true;
    return false;
  }
  function rivalFor(r, bin) {
    for (const o of robots) if (o !== r && o.order && wantsBin(o.order, bin)) return o;
    return null;
  }
  function headingTo(o, bin) {
    const leg = o.legs && o.legs[o.legIdx];
    return o.state === 'drive' && leg && leg.kind === 'stop' && leg.item.bin === bin;
  }
  function releaseLock(bin, r) {
    if (bin.lockedBy !== r) return;
    bin.lockedBy = null;
    if (lockTag.bin === bin && lockTag.state === 'locked') showLock(bin, 'released');
  }
  function arrive(r, leg) {
    if (leg.kind === 'stop') {
      const bin = leg.item.bin;
      bin.lockedBy = r;
      bin.pulse = 1;
      r.state = 'pick'; r.pickT = T; r.pickEnd = T + PICK_DWELL; r.took = false;
      const n = r.order.items.filter((x) => x.picked).length + 1;
      say(`${r.name} PICKING · ${bin.code} ${MAT[bin.mat].name} · ${n}/${r.order.items.length}`, 'accent', 1, 0.8);
    } else if (leg.kind === 'load') {
      // everything on the order was backordered on the way: nothing to load, no empty truck run
      if (!hasPicked(r.order)) { abandon(r, `#${r.order.id} BACKORDERED · NOTHING TO LOAD`); return; }
      if (truckReady()) beginLoad(r);
      else { r.state = 'waittruck'; say(`${r.name} STAGED · WAITING FOR TRUCK`, '', 1, 1.0); }
    } else {
      r.state = 'idle'; r.legs = null;
    }
  }
  function nextLeg(r) {
    r.base += r.legs[r.legIdx].len;
    r.legIdx++; r.s = 0; r.v = 0; r.hint = 0;
    r.state = 'drive';
    const leg = r.legs[r.legIdx];
    if (leg && leg.kind === 'load') say(`${r.name} → DISPATCH BAY`, 'accent', 1, 0.8);
    else if (leg && leg.kind === 'stop') say(`${r.name} → ${leg.item.bin.code} · ${MAT[leg.item.mat].name}`, 'accent', 1, 0.7);
  }
  function takeUnit(r, it) {
    const bin = it.bin;
    if (bin.stock <= 0) return false;
    bin.stock--;
    if (bin.kind === 'rack') bin.set.show(bin.units[bin.stock], false, api.reducedMotion);
    it.picked = true;
    bin.targets = Math.max(0, bin.targets - 1);
    // only release a reservation this item actually holds (a forced pick must not eat another order's)
    if (it.res) { bin.reserved = Math.max(0, bin.reserved - 1); it.res = false; }
    const p = freeParcel();
    if (p) {
      const slot = r.tray.length;
      r.tray.push(p);
      const fy = bin.kind === 'rack' ? (bin.stock >= bin.cap / 2 ? LEVELS[1] : LEVELS[0]) + 0.15 : 0.35;
      launch(p, bin.x, fy, bin.z, r.x, trayY(slot), r.z, 0.45, { robot: r, slot });
      if (api.reducedMotion) { p.t0 = T - 1; }
    }
    floatLabel(bin, `${bin.code} · ${bin.stock} LEFT`, 'accent');
    return true;
  }
  function reroute(r, it) {
    const old = it.bin;
    old.targets = Math.max(0, old.targets - 1);
    if (it.res) { old.reserved = Math.max(0, old.reserved - 1); it.res = false; }
    const near = nearestCell(r.x, r.z);
    const cands = bins.filter((b) => b.mat === it.mat && b !== old && b.stock - b.reserved >= 1 && !b.lockedBy);
    let alt = null, bd = Infinity;
    for (const b of cands) { const d = findPath(near, b.pick).length; if (d < bd) { bd = d; alt = b; } }
    if (alt) {
      it.bin = alt; it.res = true; alt.targets++; alt.reserved++; alt.restockAt = 0;
      say(`LOCK RELEASED · ${old.code} EMPTY`, 'accent', 3, 1.3);
      say(`#${r.order.id} RE-ROUTED → ${alt.code}`, 'accent', 3, 1.8);
    } else {
      it.skipped = true;
      say(`${MAT[it.mat].name} OUT · #${r.order.id} BACKORDERED`, 'alert', 3, 1.8);
    }
    const remaining = r.order.items.filter((x) => !x.picked && !x.skipped);
    const here = bestStart(r.x, r.z, remaining, r.load, false);
    r.legs = planRoute(here, remaining, r.load, false, [r.x, r.z]);
    r.legIdx = 0; r.s = 0; r.v = 0; r.hint = 0; r.base = 0;
    fillRibbon(r.rb, r.legs);
    r.state = 'drive';
  }
  function hasPicked(o) {
    for (const it of o.items) if (it.picked) return true;
    return false;
  }
  /** Drive back to the charger from wherever the robot is (or just park if already there). */
  function sendHome(r) {
    const hx = cx(r.home % GX), hz = cz((r.home / GX) | 0);
    r.legIdx = 0; r.s = 0; r.v = 0; r.hint = 0; r.base = 0;
    if (Math.hypot(r.x - hx, r.z - hz) < 0.05) { r.state = 'idle'; r.legs = null; return; }
    const atLoad = Math.hypot(r.x - cx(r.load % GX), r.z - cz((r.load / GX) | 0)) < 0.05;
    const start = atLoad ? r.load : nearestCell(r.x, r.z);
    r.legs = [makeLeg(findPath(start, r.home), 'home', null, atLoad ? null : [r.x, r.z])];
    r.state = 'drive';
  }
  /** Cancel an order that can no longer ship anything: free its claims, clear its route, go home. */
  function abandon(r, msg) {
    const o = r.order;
    for (const it of o.items) {
      if (it.picked || it.skipped || !it.bin) continue;
      it.bin.targets = Math.max(0, it.bin.targets - 1);
      if (it.res) { it.bin.reserved = Math.max(0, it.bin.reserved - 1); it.res = false; }
      if (it.bin.lockedBy === r) releaseLock(it.bin, r);
      it.skipped = true;
    }
    for (const p of r.tray) { p.st = 'off'; p.next = null; sets.parcel.pose(p.i, 0, 0, 0, 0, 0); }
    r.tray.length = 0;
    if (r.rb.on && r.rb.eraseT < 0) { r.rb.eraseT = T; r.rb.eraseFrom = 0; }
    if (chat.order === o) chat.until = T + 0.4;
    say(msg, 'alert', 3, 1.8);
    r.order = null;
    sendHome(r);
  }

  /* ---------- robots ---------- */
  function driveStep(r, dt) {
    const leg = r.legs[r.legIdx];
    if (!leg) { r.state = 'idle'; return; }
    if (r.s < 1e-3 && leg.n > 1) {
      const p = sampleLeg(r, leg, Math.min(0.12, leg.len));
      const th = Math.atan2(-(p.z - r.z), p.x - r.x);
      const diff = wrapAngle(th - r.h);
      if (Math.hypot(p.z - r.z, p.x - r.x) > 0.02 && Math.abs(diff) > 0.35) {
        r.h += Math.sign(diff) * Math.min(Math.abs(diff), 7 * dt);
        return;
      }
    }
    let end = leg.len, blocked = false;
    if (leg.kind === 'stop') {
      const holder = leg.item.bin.lockedBy;
      if (holder && holder !== r) {
        // wait short of the bin, and keep clear of the robot holding the lock
        let ws = leg.len - WAIT_DIST;
        for (let k = 0; k < 24 && ws > 0; k++) {
          const q = sampleAt(leg, ws);
          if (Math.hypot(q.x - holder.x, q.z - holder.z) >= 0.95) break;
          ws -= 0.1;
        }
        end = Math.max(Math.min(r.s, leg.len), ws);
        blocked = true;
      }
    }
    const rem = end - r.s;
    const cap = r.yielding ? 0 : VMAX;
    r.v = Math.min(r.v + ACC * dt, cap, Math.sqrt(2 * ACC * Math.max(rem, 0)) + (r.yielding ? 0 : 0.08));
    r.s = Math.min(r.s + r.v * dt, end);
    const p = sampleLeg(r, leg, r.s);
    r.x = p.x; r.z = p.z;
    if (Math.abs(p.dx) + Math.abs(p.dz) > 1e-6) r.h += wrapAngle(Math.atan2(-p.dz, p.dx) - r.h) * damp(14, dt);
    if (r.s >= end - 1e-4 && !r.yielding) {
      r.v = 0;
      if (blocked) {
        r.state = 'wait'; r.waitStart = T;
        say(`ROW LOCKED · #${r.order.id} WAITS`, 'accent', 3, 1.6);
      } else arrive(r, leg);
    }
  }
  function robotStep(r, dt) {
    switch (r.state) {
      case 'prep': prepStep(r); break;
      case 'drive': driveStep(r, dt); break;
      case 'wait': {
        const leg = r.legs[r.legIdx], bin = leg.item.bin;
        if (!bin.lockedBy) {
          if (bin.stock >= 1) { r.state = 'drive'; say(`LOCK RELEASED · #${r.order.id} PICKS ${bin.code}`, 'accent', 3, 1.4); }
          else reroute(r, leg.item);
        }
        break;
      }
      case 'pick': {
        const leg = r.legs[r.legIdx], it = leg.item, bin = it.bin;
        const rival = rivalFor(r, bin);
        if (rival) {
          // one lock tag: never steal it from another bin that is still locked (would repaint every frame)
          if (lockTag.state !== 'locked' || lockTag.bin === bin || !lockTag.bin.lockedBy) { showLock(bin, 'locked'); lockTag.holder = r; }
          if (rival.state === 'wait') r.pickEnd = Math.max(r.pickEnd, Math.min(rival.waitStart + 1.5, r.pickT + 4.2));
          else if (headingTo(rival, bin)) r.pickEnd = Math.max(r.pickEnd, Math.min(T + 0.05, r.pickT + 2.8));
        }
        if (!r.took && T >= r.pickT + 0.3) {
          r.took = true;
          if (!takeUnit(r, it)) { releaseLock(bin, r); reroute(r, it); break; }
        }
        if (T >= r.pickEnd) { releaseLock(bin, r); nextLeg(r); }
        break;
      }
      case 'waittruck': if (truckReady()) beginLoad(r); break;
      case 'load': loadStep(r); break;
      default: break;
    }
    r.g.rotation.y = r.h;
  }
  /** Traffic: a robot yields to one stopped or moving ahead in its lane; oncoming robots keep right to pass. */
  function pathBlocked(r, o) {
    if (r.state !== 'drive') return false;
    const leg = r.legs && r.legs[r.legIdx];
    if (!leg) return false;
    for (let k = 1; k <= 4; k++) {
      const s = Math.min(r.s + k * 0.18, leg.len);
      const q = sampleAt(leg, s);
      if (Math.hypot(q.x - o.x, q.z - o.z) < 0.44) return true;
      if (s >= leg.len) break;
    }
    return false;
  }
  function traffic(dt) {
    const a = robots[0], b = robots[1];
    const ab = pathBlocked(a, b), ba = pathBlocked(b, a);
    const pass = ab && ba; // both need the same space: keep right and pass
    a.yielding = ab && !pass;
    b.yielding = ba && !pass;
    for (const r of robots) {
      r.h = wrapAngle(r.h);
      const tgt = pass ? 0.21 : 0;
      r.off += (tgt - r.off) * (dt > 0 ? damp(7, dt) : 1);
      r.rx = r.x + Math.sin(r.h) * r.off;
      r.rz = r.z + Math.cos(r.h) * r.off;
      r.g.position.set(r.rx, 0, r.rz);
    }
  }
  function robotVisuals(r, dt) {
    const busy = !!r.order;
    if (r.tagBusy !== busy) { r.tagBusy = busy; r.tag.repaint(); }
    r.tag.sp.position.set(r.rx, 0.72 * ROBOT_S, r.rz);
    setRole(r.lightMat, busy ? 'accent' : 'dim');
    const moving = r.state === 'drive' && r.v > 0.05;
    if (api.reducedMotion) r.lightMat.opacity = 1;
    else if (r.state === 'wait') r.lightMat.opacity = 0.35 + 0.65 * (Math.sin(T * 6) > 0 ? 1 : 0);
    else r.lightMat.opacity = moving ? 0.55 + 0.45 * Math.sin(T * 10) : 1;
    r.halo.visible = busy || r.haloMat.opacity > 0.01;
    const ta = busy ? (api.reducedMotion ? 0.7 : 0.45 + 0.25 * Math.sin(T * 4)) : 0;
    r.haloMat.opacity += (ta - r.haloMat.opacity) * (dt > 0 ? damp(6, dt) : 1);
    r.halo.rotation.y = api.reducedMotion ? 0 : -T * 0.8;
  }

  /* ---------- truck + dock ---------- */
  function truckReady() { return truck.state === 'docked' && door > 0.95; }
  function beginLoad(r) {
    truck.state = 'loading'; truck.loader = r; truck.slots = 0;
    r.state = 'load'; r.loadT = T; r.loadN = 0; r.loadLanded = 0;
    say(`LOADING #${r.order.id} · BAY 1`, 'accent', 1, 1.0);
  }
  function loadStep(r) {
    const n = r.tray.length;
    if (r.loadN < n && T >= r.loadT + r.loadN * 0.24) {
      const p = r.tray[n - 1 - r.loadN];
      const ts = truck.slots++ % TRUCK_SLOTS.length;
      const [sx, sz] = TRUCK_SLOTS[ts];
      launch(p, r.x, trayY(n - 1 - r.loadN), r.z, truck.x + sx, GROUND + 0.42, DOOR.zc + sz, 0.5, { tslot: ts, done: () => r.loadLanded++ });
      if (api.reducedMotion) p.t0 = T - 1;
      r.loadN++;
    }
    if (r.loadN >= n && r.loadLanded >= n && T >= r.loadT + n * 0.24 + 0.15) dispatch(r);
  }
  function dispatch(r) {
    const o = r.order;
    r.tray.length = 0;
    const routeLen = r.base + (r.legs[r.legIdx]?.len || 0);
    o.eta = firstDispatch ? 74 : 90 - clamp(Math.round(9 + routeLen * 0.35), 12, 24);
    firstDispatch = false;
    truck.state = 'departing'; truck.order = o; truck.v = 0; truck.loader = null;
    ring.mode = 'eta'; ring.eta = o.eta; ring.order = o.id; ring.nextTick = T + 1.2; ring.s.repaint();
    say(`DISPATCHED · ETA ${o.eta} MIN`, 'accent', 2, 2.2, 'eta');
    // order done: erase its route, send the robot home
    r.rb.eraseT = T; r.rb.eraseFrom = r.base;
    r.order = null;
    r.legs = [makeLeg(findPath(r.load, r.home), 'home', null, null)];
    r.legIdx = 0; r.s = 0; r.v = 0; r.hint = 0;
    r.state = 'drive';
  }
  function truckStep(dt) {
    const prevX = truck.x;
    if (truck.state === 'departing') {
      truck.v = Math.min(truck.v + 3.2 * dt, 8);
      truck.x += truck.v * dt;
      if (truck.x > EXIT_X) { truck.state = 'away'; truck.t0 = T; truck.g.visible = false; }
    } else if (truck.state === 'away') {
      if (T - truck.t0 > 0.7) { truck.state = 'arriving'; truck.t0 = T; truck.g.visible = true; truck.x = ARRIVE_X; }
    } else if (truck.state === 'arriving') {
      const e = clamp((T - truck.t0) / 2.6, 0, 1);
      truck.x = lerp(ARRIVE_X, DOCK_X, easeOut(e));
      if (e >= 1) truck.state = 'docked';
    }
    const dx = truck.x - prevX;
    if (dx) for (const w of truck.wheels) w.rotation.z -= dx / 0.16;
    truck.g.position.x = truck.x;
    const want = truck.state === 'docked' || truck.state === 'loading' ||
      (truck.state === 'arriving' && truck.x < DOCK_X + 4) || (truck.state === 'departing' && truck.x < DOCK_X + 2.6);
    door = clamp(door + (want ? 1 : -1) * dt * 1.5, 0, 1);
    doorPanel.scale.y = Math.max(0.06, 1 - door * 0.94);
  }

  /* ---------- bins: highlight, pulse, restock ---------- */
  function binStep(dt) {
    for (const bin of bins) {
      const hot = bin.targets > 0 || bin.lockedBy;
      const target = hot ? 1 : 0;
      bin.brA += (target - bin.brA) * (dt > 0 ? damp(8, dt) : 1);
      if (api.reducedMotion && dt === 0) bin.brA = target;
      bin.pulse = Math.max(0, bin.pulse - dt * 1.6);
      const breathe = api.reducedMotion ? 1 : 0.8 + 0.2 * Math.sin(T * 4.5);
      bin.br.material.opacity = bin.brA * breathe;
      bin.face.opacity = bin.brA * (0.07 + 0.1 * bin.pulse);
      bin.br.visible = bin.brA > 0.01;
      const s = 1 + 0.07 * Math.sin(bin.pulse * Math.PI);
      bin.br.scale.setScalar(s);
      setTagHot(bin, !!hot);
      // restock when low and idle
      if (bin.restocking) {
        if (T >= bin.nextPop) {
          if (bin.stock < bin.restockTo) {
            if (bin.kind === 'rack') bin.set.show(bin.units[bin.stock], true, api.reducedMotion);
            bin.stock++;
            bin.nextPop = T + 0.11;
          } else bin.restocking = false;
        }
      } else if (!hot && bin.stock <= bin.lowMark && bin.stock < bin.lowCap) {
        if (!bin.restockAt) bin.restockAt = T + 4;
        else if (T >= bin.restockAt) {
          bin.restockAt = 0; bin.restocking = true; bin.restockTo = bin.lowCap; bin.nextPop = T;
          floatLabel(bin, `${bin.code} +${bin.lowCap - bin.stock} RESTOCK`, 'plain');
        }
      }
      if (bin.pile) {
        const tgt = 0.5 + 0.5 * (bin.stock / bin.cap);
        bin.pileS += (tgt - bin.pileS) * (dt > 0 ? damp(5, dt) : 1);
        bin.pile.scale.set(Math.sqrt(bin.pileS), bin.pileS, Math.sqrt(bin.pileS));
      }
    }
  }

  /* ---------- overlays ---------- */
  function overlayStep(dt) {
    const k = dt > 0 ? damp(10, dt) : 1;
    // pick labels
    for (const pl of pickLabels) {
      if (!pl.on) continue;
      const e = (T - pl.t0) / pl.dur;
      if (e >= 1) { pl.on = false; pl.s.sp.visible = false; continue; }
      const ee = Math.min(e, 1);
      pl.s.sp.position.set(pl.x, pl.y + (api.reducedMotion ? 0 : easeOut(ee) * 0.22), pl.z);
      pl.s.mat.opacity = api.reducedMotion ? 1 : ee < 0.12 ? ee / 0.12 : ee > 0.7 ? 1 - (ee - 0.7) / 0.3 : 1;
    }
    // lock tag
    if (lockTag.state !== 'off') {
      lockTag.s.k += (1 - lockTag.s.k) * k;
      lockTag.s.scale();
      if (lockTag.state === 'released' && T - lockTag.t > 1.1) { lockTag.state = 'off'; lockTag.s.sp.visible = false; lockTag.bin = null; }
      else if (lockTag.state === 'locked' && lockTag.bin && !lockTag.bin.lockedBy) showLock(lockTag.bin, 'released');
      lockTag.s.mat.opacity = lockTag.state === 'released' ? clamp(1 - (T - lockTag.t - 0.6) / 0.5, 0, 1) : 1;
    }
    // chat
    if (chat.s.sp.visible) {
      const on = chat.until === 0 || T < chat.until;
      chat.a += ((on ? 1 : 0) - chat.a) * (dt > 0 ? damp(on ? 14 : 6, dt) : 1);
      chat.s.mat.opacity = chat.a;
      chat.s.k += (chat.base - chat.s.k) * k;
      chat.s.scale();
      if (!on && chat.a < 0.02) { chat.s.sp.visible = false; chat.order = null; chat.mode = 'off'; chat.until = 0; }
    }
    // ETA countdown (time-lapse: one minute per 0.3 s)
    if (ring.mode === 'eta' && T >= ring.nextTick) {
      ring.nextTick = T + 0.3;
      ring.eta = Math.max(0, ring.eta - 1);
      if (ring.eta === 0) { ring.mode = 'site'; if (cur && cur.key === 'eta' && !sq.length) say(`ON SITE · #${ring.order}`, 'accent', 0, 1.5); }
      // the status chip is an aria-live region: step it in 10-minute marks, the ring shows every minute
      else if (ring.eta % 10 === 0 && cur && cur.key === 'eta' && !sq.length) { cur.text = `DISPATCHED · ETA ${ring.eta} MIN`; api.setStatus(cur.text, 'accent'); }
      ring.s.repaint();
    }
  }
  function ribbonStep() {
    for (const r of robots) {
      const rb = r.rb;
      if (!rb.on) continue;
      const u = rb.m.uniforms;
      u.uReveal.value = rb.len * easeOut(clamp((T - rb.revealT) / 0.7, 0, 1)) + 0.01;
      u.uTime.value = api.reducedMotion ? 0 : T * 0.55;
      if (rb.eraseT >= 0) {
        const e = clamp((T - rb.eraseT) / 0.6, 0, 1);
        u.uProgress.value = rb.len + 1;
        u.uStart.value = rb.len * e;
        if (e >= 1) { rb.on = false; rb.g.setDrawRange(0, 0); }
      } else {
        const onRoute = r.order && r.legs && r.state !== 'prep';
        u.uProgress.value = onRoute ? r.base + r.s : 0;
      }
    }
  }

  /* ---------- idle scheduler: an order every ~7 s; every other episode is a race ---------- */
  function autoTick() {
    if (pendingRace && T >= pendingRace.at) {
      const r = freeRobot();
      if (r) { spawnOrder(r, pendingRace.spec); }
      pendingRace = null;
      return;
    }
    if (T < nextAuto || queue.length || pendingRace || robots[0].order || robots[1].order) return;
    if (truck.state !== 'docked' && truck.state !== 'arriving') return;
    const parked = robots[0].state === 'idle' && robots[1].state === 'idle';
    if (episode % 2 === 1 && !parked) return; // the race needs both pickers at their chargers
    const race = episode % 2 === 1 && T - lastRace > 12 && LOW.stock === 1 && !LOW.restocking;
    episode++;
    if (race) {
      lastRace = T;
      const [a] = robots;
      spawnOrder(a, { mats: ['tmt', 'bricks'], force: { tmt: LOW, bricks: binByCode.D1.stock >= 1 ? binByCode.D1 : null }, fixed: true });
      pendingRace = { at: T + 1.3, spec: { mats: ['tmt', 'cement'], force: { tmt: LOW, cement: binByCode.C3.stock >= 1 ? binByCode.C3 : null }, fixed: true } };
    } else {
      const r = robots.find((x) => x.state === 'idle') || freeRobot();
      spawnOrder(r, { mats: SOLO[soloIdx++ % SOLO.length] });
    }
  }
  function queueTick() {
    if (!queue.length) return;
    const r = freeRobot();
    if (r) spawnOrder(r, queue.shift());
  }

  function step(dt, auto) {
    T += dt;
    if (auto) autoTick();
    queueTick();
    for (const r of robots) robotStep(r, dt);
    traffic(dt);
    truckStep(dt);
    parcelStep();
    for (const s of setList) s.update(dt);
    binStep(dt);
    ribbonStep();
    overlayStep(dt);
    for (const r of robots) robotVisuals(r, dt);
    statusTick();
  }
  /** Reduced motion: jump the simulation straight to a meaningful frame. */
  function fastForward(cond, maxT = 30) {
    const dt = 1 / 30;
    for (let n = 0; n < maxT * 30 && !cond(); n++) step(dt, false);
    if (sq.length) { const last = sq[sq.length - 1]; sq.length = 0; showMsg(last); }
  }

  /* ---------- user orders ---------- */
  function userSpec(bin) {
    const busy = robots.find((r) => r.order && r.state !== 'prep');
    let mats, force = {};
    if (bin) {
      const others = Object.keys(MAT).filter((m) => m !== bin.mat);
      mats = [bin.mat, others[Math.floor(R() * others.length)]];
      // pick from the tapped bin only if it has unreserved stock; otherwise allocate normally
      force[bin.mat] = bin.stock - bin.reserved >= 1 ? bin : null;
    } else {
      mats = SOLO[soloIdx++ % SOLO.length].slice();
    }
    // concurrent with a running order? contend for one of its upcoming bins → the row-lock demo
    if (busy && !bin && T - lastRace > 10) {
      const upcoming = busy.order.items.filter((it) => !it.picked && !it.skipped && it.bin && it.bin.stock >= 1);
      const it = upcoming[upcoming.length - 1];
      if (it) {
        lastRace = T;
        mats = [it.mat, ...mats.filter((m) => m !== it.mat)].slice(0, 2);
        force = { [it.mat]: it.bin };
      }
    }
    return { mats, force };
  }
  function placeOrder(bin) {
    let r = freeRobot();
    if (!r && api.reducedMotion) { fastForward(() => !!freeRobot(), 40); r = freeRobot(); }
    const spec = userSpec(bin);
    if (!r) {
      if (queue.length < 2) { queue.push(spec); say('ORDER QUEUED · BOTH PICKERS BUSY', 'accent', 2, 1.3); }
      else say('QUEUE FULL · 2 ORDERS WAITING', '', 2, 1.2);
      return;
    }
    if (pendingRace) pendingRace = null;
    const o = spawnOrder(r, spec);
    if (api.reducedMotion) {
      fastForward(() => r.state !== 'prep' && (r.state !== 'drive' || r.legIdx > 0 || r.s > Math.min(1.6, r.legs[0].len * 0.45)), 10);
      if (chat.order === o) { chat.until = 0; chat.a = 1; chat.s.mat.opacity = 1; chat.s.k = chat.base; chat.s.scale(); chat.s.sp.visible = true; }
      sayNow(`ORDER #${o.id} · ROUTE READY · ${o.items.length} STOPS`, 'accent');
    }
  }

  /* ---------- camera framing ---------- */
  const FIT = [
    [X0, 0, Z0], [X0, WALL_H, Z0], [X0, GROUND, Z0 + FD], [X0, WALL_H, Z0 + FD], [X0 + FW, 0, Z0], [X0 + FW, WALL_H, Z0],
    [X0 + FW, GROUND, Z0 + FD], [DOCK_X + 2.65, GROUND, 1.0], [DOCK_X + 2.65, GROUND, 2.0], [DOCK_X + 2.65, GROUND + 1.08, 1.0],
    [DOCK_X + 2.65, GROUND + 1.08, 2.0], 
  ];
  function fit(w, h) {
    viewW = w; viewH = h;
    const aspect = w / h, portrait = aspect < 1.1;
    camera.fov = portrait ? 34 : 30;
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    const el = portrait ? 0.96 : 0.64;
    const baseYaw = portrait ? -0.82 : BASE_YAW;
    if (!touched) { spin.yaw = baseYaw; pivot.rotation.y = baseYaw; }
    const dir = new THREE.Vector3(0, Math.sin(el), Math.cos(el));
    const ry = pivot.rotation.y, rx = pivot.rotation.x;
    pivot.rotation.set(0, baseYaw, 0);
    pivot.updateMatrixWorld(true);
    const pts = FIT.map((p) => new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(world.matrixWorld));
    pivot.rotation.set(rx, ry, 0);
    const top = 1 - (2 * 52) / h, bot = -1 + (2 * 36) / h, lft = -1 + (2 * 10) / w, rgt = 1 - (2 * 10) / w;
    const target = new THREE.Vector3(), v = new THREE.Vector3();
    const tanH = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const bbox = (d) => {
      camera.position.copy(target).addScaledVector(dir, d);
      camera.lookAt(target);
      camera.updateMatrixWorld();
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const p of pts) { v.copy(p).project(camera); x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y); }
      return [x0, x1, y0, y1];
    };
    let d = 20;
    for (let it = 0; it < 4; it++) {
      let lo = 4, hi = 120;
      for (let k = 0; k < 28; k++) {
        const mid = (lo + hi) / 2, b = bbox(mid);
        if (b[1] - b[0] <= rgt - lft && b[3] - b[2] <= top - bot) hi = mid; else lo = mid;
      }
      d = hi;
      const b = bbox(d);
      const ex = (b[0] + b[1]) / 2 - (lft + rgt) / 2, ey = (b[2] + b[3]) / 2 - (bot + top) / 2;
      const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
      target.addScaledVector(right, ex * d * tanH * aspect).addScaledVector(up, ey * d * tanH);
    }
    bbox(d);
    pxWorld = (2 * d * tanH) / h;
    // chat overlay sits in camera space, top-right, below the corner mark
    const DB = 4;
    pxCam = (2 * DB * tanH) / h;
    const hx = (1 - (2 * 14) / w) * DB * tanH * aspect;
    ring.s.sp.position.set(hx, (1 - (2 * 40) / h) * DB * tanH, -DB);
    // the order card goes where the frame is empty: landscape → the band above the back wall, left of
    // the ring; portrait (ring + racks fill the right) → under the status chip, over the far wall corner
    const cardRight = 14 + RING + 12; // px from the right edge: just left of the ring circle
    const left = portrait || w - cardRight < CHAT_W + 20;
    if (left !== chat.left) { chat.left = left; chat.s.sp.center.set(left ? 0 : 1, 1); chat.s.repaint(); }
    chat.base = left ? 0.88 : 1; // a touch smaller in portrait so it stays clear of the far rack tags
    if (!chat.s.sp.visible) chat.s.k = chat.base;
    if (left) chat.s.sp.position.set((-1 + (2 * 12) / w) * DB * tanH * aspect, (1 - (2 * 50) / h) * DB * tanH, -DB);
    else chat.s.sp.position.set((1 - (2 * cardRight) / w) * DB * tanH * aspect, (1 - (2 * 46) / h) * DB * tanH, -DB);
    for (const s of sprites) s.scale();
  }

  /* ---------- hover + tap ---------- */
  const hitAll = [...hitBins, ...robots.map((r) => r.hit), truck.hit];
  function tipFor(ud) {
    if (ud.bin) {
      const b = ud.bin;
      const lock = b.lockedBy ? `ROW LOCK · ${b.lockedBy.name}` : b.targets ? 'ALLOCATED' : 'FREE';
      return `${b.code} · ${MAT[b.mat].name}\n${b.stock}/${b.cap} ${MAT[b.mat].unit}\n${lock}`;
    }
    if (ud.robot) {
      const r = ud.robot;
      const what = r.order
        ? ({ prep: 'ROUTING', drive: 'EN ROUTE', wait: 'WAITING ON LOCK', pick: 'PICKING', waittruck: 'STAGED', load: 'LOADING' }[r.state] || 'BUSY')
        : r.state === 'drive' ? 'RETURNING' : 'CHARGING';
      return `${r.name} · PICKER AMR\n${r.order ? `ORDER #${r.order.id} · ` : ''}${what}`;
    }
    if (ud.truck) {
      const s = { docked: 'AT BAY 1 · READY', loading: 'LOADING', departing: 'LEAVING FOR SITE', arriving: 'REVERSING IN', away: '' }[truck.state];
      return `TRUCK · BAY 1\n${s}${truck.order && truck.state === 'departing' ? ` · #${truck.order.id}` : ''}`;
    }
    return null;
  }

  // hover tooltips (mouse only: the runner never calls onHover for touch). Re-sampled while the pointer
  // rests, so a tip follows the live state (a robot driving off, stock counting down).
  let hovering = false, hoverT = 0;
  function hoverNow() {
    const hits = api.raycast(hitAll, false);
    api.setTooltip(hits.length ? tipFor(hits[0].object.userData) : null);
  }

  /* ---------- initial state ---------- */
  api.setHint('DRAG TO ORBIT · TAP TO PLACE AN ORDER');
  say('WAREHOUSE ONLINE · 2 PICKERS READY', '', 0, 0.6);
  step(0, false);
  if (api.reducedMotion) {
    const r = robots[0];
    spawnOrder(r, { mats: SOLO[soloIdx++] });
    fastForward(() => r.state === 'drive' && r.legIdx === 1 && r.s > r.legs[1].len * 0.45, 30);
    chat.until = T; chat.a = 0; chat.s.sp.visible = false;
    sayNow(`ORDER #${r.order.id} · ${r.name} EN ROUTE · PICK 2/${r.order.items.length}`, 'accent');
  }
  if (document.fonts && document.fonts.status !== 'loaded') document.fonts.ready.then(() => sprites.forEach((s) => s.repaint && s.repaint()));

  return {
    update(dt) {
      spin.update(dt);
      pivot.updateMatrixWorld();
      wallCutaway(api.reducedMotion ? 0 : dt);
      if (!api.reducedMotion) {
        swayT += dt;
        swayAmt += ((spin.idle > 3 ? 1 : 0) - swayAmt) * damp(1.5, dt);
        pivot.rotation.y += Math.sin(swayT * 0.22) * 0.07 * swayAmt;
        if (dt > 0) step(dt, true);
      }
      if (hovering && api.pointer.inside && !api.pointer.dragging) {
        hoverT += dt;
        if (hoverT > 0.25) { hoverT = 0; hoverNow(); }
      }
    },
    resize(w, h) { fit(w, h); },
    setTheme(pal) {
      P = pal;
      for (const m of reg) m.color.setHex(roleHex(m.userData.role));
      for (const r of robots) { r.rb.m.uniforms.uColor.value.setHex(P.accent); r.rb.m.uniforms.uDim.value.setHex(P.dim); }
      for (const s of sprites) s.repaint && s.repaint();
    },
    onTap() {
      const hits = api.raycast(hitBins, false);
      placeOrder(hits.length ? hits[0].object.userData.bin : null);
    },
    onDrag(dx, dy) { touched = true; spin.drag(dx, dy); },
    onHover() { hovering = true; hoverT = 0; hoverNow(); },
    onLeave() { hovering = false; api.setTooltip(null); },
    dispose() {
      for (const s of setList) for (const l of s.lines) l.geometry.dispose();
      pathCache.clear();
    },
  };
}
