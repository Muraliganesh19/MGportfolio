/* ==========================================================
   campire.js — CAMPIRE · AI cricket umpiring, drawn as a live blueprint.

   A regulation pitch (Laws of Cricket, metres) watched by four synchronised
   cameras. A MediaPipe-Pose-style skeleton bowls a right-arm-over delivery;
   the ball is detected (YOLO-style box), tracked (trail of detections), its
   bounce marked and the post-bounce path predicted (Kalman, dashed) to the
   stumps plane. Each delivery is called LEGAL / WIDE / NO BALL.

   Everything about a delivery is a pure function of its clock, so the
   reduced-motion still frame and the live loop share one code path.

   World axes: +z runs from the bowler's end to the striker's end, +y up.
   A bowler facing +z has his left on +x. Middle stumps sit on x = 0.
========================================================== */

import { THREE, makeLabel, FONT_MONO, clamp, lerp, damp } from './common.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';

export const options = { fov: 38, near: 0.1, far: 400 };

const TAU = Math.PI * 2;
const V3 = THREE.Vector3;

/* ---------- pitch, metres ---------- */
const HALF = 20.12 / 2;               // stumps to stumps: 22 yd
const STRIP_HW = 3.05 / 2;            // strip width 10 ft
const POP = 1.22;                     // popping crease 4 ft in front of the stumps
const RET_X = 1.32;                   // return creases 4 ft 4 in either side of middle stump
const RET_END = HALF + POP;           // return creases run 8 ft behind the popping crease
const POP_EXT = 1.83;                 // popping crease marked (at least) 6 ft either side of the middle-stump line (Law 7.2)
const WIDE_X = 0.89;                  // wide guidelines
const WIDE_LEN = 1.0;
const STUMP_H = 0.711;
const WICKET_HW = 0.2286 / 2;
const STUMP_R = 0.019;
const BALL_R = 0.07;                  // ~2x real so it reads at this scale
const POP_BOWL = -HALF + POP;
const POP_BAT = HALF - POP;
const Y = 0.004;                      // ground-line lift (avoids z-fighting with the fill)
const G = 3.2;                        // gravity in slow-motion replay time

/* ---------- delivery timeline (replay seconds) ---------- */
const T_BFC = 1.66;                   // back-foot contact
const T_FFC = 1.88;                   // front-foot contact at the popping crease
const T_REL = 2.04;                   // release
const CYCLE = 5.6;                    // one delivery every ~5.6 s
const AUTO_START = 0.6;               // auto deliveries pick the bowler up as he runs into frame
const TAP_START = 0.78;               // a tap joins the run-up a stride before the gather (bowler still off-frame)
const TRAIL_DT = 1 / 30;
const TRAIL_MAX = 96;
const PRED_N = 40;

/* Deterministic plans: bounce point (bx,bz), line/height at the striker's crease (cx,ch). */
const PLANS = {
  legal: [
    { bx: 0.22, bz: 3.5, cx: 0.27, ch: 0.66, conf: 0.97, zOff: -0.02 },
    { bx: 0.30, bz: 5.3, cx: 0.34, ch: 0.47, conf: 0.96, zOff: 0.0 },
    { bx: 0.10, bz: 1.7, cx: 0.17, ch: 0.98, conf: 0.95, zOff: -0.05 },
  ],
  wide: [
    { bx: 0.95, bz: 3.9, cx: 1.24, ch: 0.62, conf: 0.94, zOff: -0.03 },
    { bx: -0.72, bz: 4.6, cx: -1.14, ch: 0.58, conf: 0.93, zOff: -0.01 },
  ],
  noball: [
    { bx: 0.18, bz: 4.4, cx: 0.24, ch: 0.56, conf: 0.97, zOff: 0.17 },
  ],
};
const AUTO = ['legal', 'legal', 'noball', 'legal', 'wide', 'legal', 'legal', 'wide', 'legal', 'noball'];
const TAP_ORDER = ['legal', 'noball', 'wide'];
const VERDICT = {
  legal: ['LEGAL DELIVERY', 'accent'],
  wide: ['WIDE', 'alert'],
  noball: ['NO BALL · FRONT FOOT', 'alert'],
};

/* ---------- camera rig ---------- */
const CAMS = [
  { name: 'CAM 1', tip: "CAM 1 · SIDE-ON\nBOWLER'S POPPING CREASE", eye: [3.7, 1.3, POP_BOWL], at: [0.3, 0.1, POP_BOWL], L: 1.1, leg: 0.4 },
  { name: 'CAM 2', tip: 'CAM 2 · SIDE-ON\nMID-PITCH · BOUNCE', eye: [-3.9, 1.7, 0.6], at: [0, 0.3, 1.6], L: 1.1, leg: 0.1 },
  { name: 'CAM 3', tip: "CAM 3 · SIDE-ON\nSTRIKER'S CREASE", eye: [3.7, 1.45, POP_BAT], at: [0, 0.4, POP_BAT], L: 1.1, leg: 0.7 },
  { name: 'CAM 4', tip: 'CAM 4 · BEHIND THE STRIKER\nLINE · WIDE GUIDELINES', eye: [0.0, 2.3, 13.5], at: [0, 0.4, -2], L: 1.4, leg: 0.9 },
];

/* ---------- pose landmarks (subset of MediaPipe Pose's 33) ---------- */
const NOSE = 0, LSH = 1, RSH = 2, LEL = 3, REL = 4, LWR = 5, RWR = 6, LHIP = 7, RHIP = 8,
  LKN = 9, RKN = 10, LANK = 11, RANK = 12, LHEEL = 13, RHEEL = 14, LTOE = 15, RTOE = 16, NECK = 17;
const N_DOTS = 17;
const BONES = [
  [NOSE, NECK], [LSH, RSH], [LSH, LEL], [LEL, LWR], [RSH, REL], [REL, RWR],
  [LSH, LHIP], [RSH, RHIP], [LHIP, RHIP],
  [LHIP, LKN], [LKN, LANK], [RHIP, RKN], [RKN, RANK],
  [LANK, LHEEL], [LHEEL, LTOE], [LANK, LTOE], [RANK, RHEEL], [RHEEL, RTOE], [RANK, RTOE],
];
const DOT_SIZE = [7.5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 5.5, 5.5, 4.5, 4.5, 4.5, 4.5];
const FRONT_FOOT = [LANK, LHEEL, LTOE];

/* ---------- monotone cubic keyframe tracks (no overshoot, so planted feet stay planted) ---------- */
function track(keys) {
  const n = keys.length, ch = keys[0].length - 1;
  const T = keys.map((k) => k[0]);
  const V = [], M = [];
  for (let c = 0; c < ch; c++) {
    const v = keys.map((k) => k[c + 1]);
    const d = [], m = new Array(n).fill(0);
    for (let i = 0; i < n - 1; i++) d[i] = (v[i + 1] - v[i]) / (T[i + 1] - T[i]);
    for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < n - 1; i++) {
      if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
      const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
      if (s > 9) { const k = 3 / Math.sqrt(s); m[i] = k * a * d[i]; m[i + 1] = k * b * d[i]; }
    }
    V.push(v); M.push(m);
  }
  const out = new Float64Array(ch);
  let seg = 0;
  return (t) => {
    if (t <= T[0]) { for (let c = 0; c < ch; c++) out[c] = V[c][0]; return out; }
    if (t >= T[n - 1]) { for (let c = 0; c < ch; c++) out[c] = V[c][n - 1]; return out; }
    if (t < T[seg]) seg = 0;
    while (t >= T[seg + 1]) seg++;
    const h = T[seg + 1] - T[seg], s = (t - T[seg]) / h, s2 = s * s, s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    for (let c = 0; c < ch; c++) {
      out[c] = h00 * V[c][seg] + h10 * h * M[c][seg] + h01 * V[c][seg + 1] + h11 * h * M[c][seg + 1];
    }
    return out;
  };
}

/* Bowling action, right-arm over the wicket. Pelvis: t, x, y, z */
const trPelvis = track([
  [-0.30, 0.52, 0.92, -16.20],
  [0.00, 0.52, 0.88, -15.32],
  [0.18, 0.52, 0.95, -14.72],
  [0.41, 0.50, 0.88, -14.02],
  [0.58, 0.50, 0.95, -13.46],
  [0.77, 0.50, 0.87, -12.92],
  [0.94, 0.50, 0.92, -12.40],
  [1.14, 0.48, 0.83, -11.90],
  [1.26, 0.48, 0.97, -11.52],
  [1.45, 0.50, 1.13, -10.96],
  [1.62, 0.52, 0.98, -10.44],
  [1.70, 0.52, 0.87, -10.24],
  [1.88, 0.47, 0.80, -9.44],
  [2.04, 0.44, 0.88, -9.06],
  [2.22, 0.52, 0.80, -8.60],
  [2.45, 0.72, 0.80, -8.05],
  [2.72, 0.98, 0.86, -7.40],
  [3.02, 1.32, 0.89, -6.80],
  [3.35, 1.72, 0.92, -6.30],
  [3.70, 1.94, 0.95, -6.04],
  [4.20, 1.96, 0.955, -6.00],
  [9.00, 1.96, 0.955, -6.00],
]);
/* Trunk: t, forward pitch, lateral roll (+ = toward the bowler's left), shoulder yaw, pelvis yaw.
   Yaw -90° is side-on (left shoulder pointing down the pitch). */
const trTrunk = track([
  [-0.30, 0.20, 0.00, 0.00, 0.00],
  [0.95, 0.20, 0.00, 0.00, 0.00],
  [1.14, 0.12, 0.00, -0.45, -0.25],
  [1.30, 0.02, -0.05, -1.10, -0.70],
  [1.45, -0.08, -0.08, -1.45, -0.95],
  [1.66, -0.20, -0.12, -1.52, -1.02],
  [1.80, -0.12, -0.05, -1.30, -0.75],
  [1.88, -0.02, 0.05, -1.00, -0.48],
  [1.97, 0.18, 0.22, -0.50, -0.12],
  [2.04, 0.42, 0.30, -0.05, 0.12],
  [2.14, 0.70, 0.22, 0.45, 0.32],
  [2.28, 0.92, 0.08, 0.80, 0.50],
  [2.45, 0.95, 0.00, 0.85, 0.55],
  [2.70, 0.55, 0.00, 0.55, 0.45],
  [3.05, 0.25, 0.00, 0.40, 0.40],
  [3.50, 0.08, 0.00, 0.25, 0.25],
  [4.20, 0.04, 0.00, 0.15, 0.15],
  [9.00, 0.04, 0.00, 0.15, 0.15],
]);
/* Feet (ankle): t, x, y, z, yaw (0 = toes down the pitch), pitch (+ = toes up). */
const trFootR = track([
  [-0.30, 0.60, 0.085, -15.30, 0.00, 0.00],
  [0.12, 0.60, 0.085, -15.30, 0.00, 0.00],
  [0.24, 0.60, 0.36, -15.05, 0.00, -0.90],
  [0.47, 0.60, 0.30, -13.75, 0.00, 0.00],
  [0.62, 0.60, 0.16, -13.15, 0.00, 0.25],
  [0.70, 0.60, 0.085, -12.95, 0.00, 0.00],
  [0.84, 0.60, 0.085, -12.95, 0.00, 0.00],
  [0.98, 0.62, 0.36, -12.75, 0.00, -0.90],
  [1.16, 0.64, 0.24, -12.05, -0.30, -0.30],
  [1.36, 0.66, 0.52, -11.15, -0.80, 0.00],
  [1.54, 0.66, 0.30, -10.45, -1.20, 0.00],
  [1.66, 0.66, 0.085, -10.13, -1.35, 0.00],   // BFC, back foot parallel to the crease
  [1.80, 0.66, 0.085, -10.13, -1.35, 0.00],
  [1.95, 0.64, 0.15, -10.02, -0.80, -0.70],   // heel up, pivot
  [2.10, 0.66, 0.20, -9.85, -0.30, -1.00],    // toe drag
  [2.26, 0.85, 0.42, -8.90, 0.10, -0.30],
  [2.42, 1.02, 0.085, -7.62, 0.25, 0.00],
  [2.58, 1.02, 0.085, -7.62, 0.25, 0.00],
  [2.70, 1.15, 0.34, -7.40, 0.30, -0.90],
  [2.90, 1.55, 0.22, -6.70, 0.40, 0.10],
  [3.02, 1.72, 0.085, -6.36, 0.45, 0.00],
  [3.15, 1.72, 0.085, -6.36, 0.45, 0.00],
  [3.32, 1.80, 0.20, -6.10, 0.30, -0.40],
  [3.50, 1.82, 0.085, -5.95, 0.15, 0.00],
  [9.00, 1.82, 0.085, -5.95, 0.15, 0.00],
]);
const trFootL = track([
  [-0.60, 0.42, 0.085, -16.60, 0.00, 0.00],
  [-0.24, 0.42, 0.085, -16.60, 0.00, 0.00],
  [-0.12, 0.42, 0.36, -16.35, 0.00, -0.90],
  [0.11, 0.42, 0.30, -15.05, 0.00, 0.00],
  [0.26, 0.42, 0.16, -14.20, 0.00, 0.25],
  [0.34, 0.42, 0.085, -14.00, 0.00, 0.00],
  [0.48, 0.42, 0.085, -14.00, 0.00, 0.00],
  [0.60, 0.42, 0.36, -13.78, 0.00, -0.90],
  [0.83, 0.43, 0.30, -12.60, 0.00, 0.00],
  [0.97, 0.44, 0.16, -12.05, 0.00, 0.25],
  [1.04, 0.44, 0.085, -11.85, 0.00, 0.00],
  [1.24, 0.44, 0.085, -11.85, -0.20, 0.00],   // take-off into the bound
  [1.38, 0.44, 0.40, -11.55, -0.30, -1.00],
  [1.60, 0.42, 0.58, -10.20, -0.10, -0.20],   // front knee up
  [1.78, 0.38, 0.30, -9.15, 0.00, 0.35],
  [1.88, 0.36, 0.085, -8.83, -0.05, 0.15],    // FFC, heel strike at the popping crease
  [1.94, 0.36, 0.085, -8.83, -0.05, 0.00],
  [2.30, 0.36, 0.085, -8.83, -0.05, 0.00],
  [2.44, 0.55, 0.36, -8.55, 0.20, -0.90],
  [2.62, 1.20, 0.24, -7.40, 0.30, 0.10],
  [2.72, 1.45, 0.085, -6.95, 0.35, 0.00],
  [2.86, 1.45, 0.085, -6.95, 0.35, 0.00],
  [3.00, 1.60, 0.34, -6.75, 0.30, -0.90],
  [3.20, 2.02, 0.20, -6.20, 0.25, 0.10],
  [3.30, 2.12, 0.085, -6.05, 0.20, 0.00],
  [9.00, 2.12, 0.085, -6.05, 0.20, 0.00],
]);
/* Running-arm swing weight, amplitude, elbow bend; windmill weight. */
const trRun = track([[-0.30, 1], [0.95, 1], [1.10, 0], [2.65, 0], [2.95, 0.7], [3.30, 0.5], [3.60, 0], [9, 0]]);
const trSwing = track([[-0.30, 0.65, 1.45], [2.00, 0.65, 1.45], [2.90, 0.55, 1.40], [3.30, 0.40, 0.90], [3.70, 0.0, 0.40], [9, 0.0, 0.35]]);
const trMillW = track([[-0.30, 0], [0.95, 0], [1.10, 1], [2.55, 1], [2.85, 0], [9, 0]]);
/* Bowling arm: t, upper-arm angle, forearm angle (deg, 0 = hanging, 90 = back, 180 = straight up),
   lateral tilt, follow-through across the body. Straight from back-foot contact to release. */
const trMill = track([
  [0.95, -25, -150, 0.10, 0.00],
  [1.14, -35, -168, 0.12, 0.00],
  [1.28, -20, -140, 0.05, 0.00],
  [1.42, 15, -10, 0.00, 0.00],
  [1.56, 50, 42, -0.02, 0.00],
  [1.66, 75, 72, -0.05, 0.00],
  [1.78, 112, 111, -0.08, 0.00],
  [1.90, 150, 150, -0.10, 0.00],
  [2.04, 196, 196, -0.12, 0.00],
  [2.12, 232, 232, -0.10, 0.00],
  [2.22, 275, 278, -0.05, 0.15],
  [2.36, 318, 325, 0.00, 0.55],
  [2.55, 340, 355, 0.00, 0.85],
  [2.85, 350, 380, 0.00, 0.40],
  [9.00, 350, 380, 0.00, 0.00],
]);
/* Front (left) arm directions: t, upper xyz, forearm xyz. High at back-foot contact, then pulled down. */
const trLeft = track([
  [0.95, 0.00, -0.92, -0.39, 0.00, -0.50, 0.87],
  [1.10, -0.10, -0.70, 0.70, -0.45, 0.70, 0.55],
  [1.28, 0.05, 0.10, 0.99, -0.10, 0.85, 0.50],
  [1.45, 0.08, 0.60, 0.80, 0.00, 0.97, 0.25],
  [1.66, 0.05, 0.62, 0.78, -0.05, 0.85, 0.52],
  [1.80, 0.12, 0.40, 0.90, 0.00, 0.55, 0.83],
  [1.92, 0.35, -0.25, 0.90, 0.20, 0.25, 0.95],
  [2.04, 0.60, -0.70, 0.20, 0.35, -0.15, 0.92],
  [2.20, 0.50, -0.80, -0.30, 0.40, -0.60, -0.40],
  [2.45, 0.35, -0.80, -0.50, 0.25, -0.60, -0.75],
  [2.85, 0.15, -0.95, -0.20, 0.15, -0.30, 0.90],
  [9.00, 0.15, -0.95, -0.20, 0.15, -0.30, 0.90],
]);

const smooth01 = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
/* 0.75 s on/off flash after an event, then steady */
const blink = (since) => (since < 0.75 ? (Math.floor(since * 8) % 2 === 0 ? 1 : 0.15) : 1);

/* ==========================================================
   scene
========================================================== */
export default function create(api) {
  const { scene, camera } = api;
  let pal = api.palette;

  const world = new THREE.Group();
  scene.add(world);

  /* ---------- theme registry ---------- */
  const themed = [];
  const reg = (m, key) => { themed.push([m, key]); return m; };
  const lineMat = (key, opacity = 1, extra = {}) =>
    reg(new THREE.LineBasicMaterial({ color: pal[key], transparent: opacity < 1, opacity, ...extra }), key);
  const meshMat = (key, opacity = 1, extra = {}) =>
    reg(new THREE.MeshBasicMaterial({ color: pal[key], transparent: opacity < 1, opacity, depthWrite: false, ...extra }), key);
  const fatMat = (width, extra = {}) =>
    new LineMaterial({ color: 0xffffff, linewidth: width, worldUnits: false, transparent: true, ...extra });

  /* ---------- static line builder ---------- */
  const _a = new V3(), _b = new V3();
  class Segs {
    constructor() { this.a = []; }
    s(x1, y1, z1, x2, y2, z2) { this.a.push(x1, y1, z1, x2, y2, z2); return this; }
    v(p, q) { return this.s(p.x, p.y, p.z, q.x, q.y, q.z); }
    box(m, w, h, d) {
      const c = [];
      for (let i = 0; i < 8; i++) c.push(new V3(i & 1 ? w / 2 : -w / 2, i & 2 ? h / 2 : -h / 2, i & 4 ? d / 2 : -d / 2).applyMatrix4(m));
      for (const [i, j] of [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]]) this.v(c[i], c[j]);
      return this;
    }
    ring(m, r, n, z = 0) {
      for (let i = 0; i < n; i++) {
        const a0 = (i / n) * TAU, a1 = ((i + 1) / n) * TAU;
        _a.set(Math.cos(a0) * r, Math.sin(a0) * r, z).applyMatrix4(m);
        _b.set(Math.cos(a1) * r, Math.sin(a1) * r, z).applyMatrix4(m);
        this.v(_a, _b);
      }
      return this;
    }
    geo() {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(this.a, 3));
      return g;
    }
  }
  const circleGeo = (r, n, flat = true) => {
    const s = new Segs();
    for (let i = 0; i < n; i++) {
      const a0 = (i / n) * TAU, a1 = ((i + 1) / n) * TAU;
      if (flat) s.s(Math.cos(a0) * r, 0, Math.sin(a0) * r, Math.cos(a1) * r, 0, Math.sin(a1) * r);
      else s.s(Math.cos(a0) * r, Math.sin(a0) * r, 0, Math.cos(a1) * r, Math.sin(a1) * r, 0);
    }
    return s.geo();
  };
  const fatSegs = (arr, mat) => {
    const g = new LineSegmentsGeometry();
    g.setPositions(new Float32Array(arr));
    const l = new LineSegments2(g, mat);
    l.frustumCulled = false;
    return l;
  };

  /* ---------- pitch ---------- */
  const fill = new THREE.Mesh(new THREE.PlaneGeometry(STRIP_HW * 2, RET_END * 2), meshMat('faint'));
  fill.rotation.x = -Math.PI / 2;
  fill.renderOrder = -2;
  world.add(fill);

  const outline = new Segs()
    .s(-STRIP_HW, Y, -RET_END, STRIP_HW, Y, -RET_END).s(-STRIP_HW, Y, RET_END, STRIP_HW, Y, RET_END)
    .s(-STRIP_HW, Y, -RET_END, -STRIP_HW, Y, RET_END).s(STRIP_HW, Y, -RET_END, STRIP_HW, Y, RET_END);
  // bowler's-end wide guidelines exist too (ends swap every over) but are inactive this ball
  outline.s(-WIDE_X, Y, POP_BOWL, -WIDE_X, Y, POP_BOWL + WIDE_LEN).s(WIDE_X, Y, POP_BOWL, WIDE_X, Y, POP_BOWL + WIDE_LEN);
  world.add(new THREE.LineSegments(outline.geo(), lineMat('mid')));

  const crease = new Segs();
  const m4 = new THREE.Matrix4();
  for (const s of [-1, 1]) {
    const zs = s * HALF, zp = s * (HALF - POP), ze = s * RET_END;
    if (s > 0) crease.s(-POP_EXT, Y, zp, POP_EXT, Y, zp);               // striker's popping crease
    crease.s(-RET_X, Y, zs, RET_X, Y, zs);                              // bowling crease
    crease.s(-RET_X, Y, zp, -RET_X, Y, ze).s(RET_X, Y, zp, RET_X, Y, ze); // return creases
    for (const x of [-WICKET_HW + STUMP_R, 0, WICKET_HW - STUMP_R]) {
      m4.makeTranslation(x, STUMP_H / 2, zs);
      crease.box(m4, STUMP_R * 2, STUMP_H, STUMP_R * 2);
    }
    const yb = STUMP_H + 0.012;
    crease.s(-WICKET_HW, yb, zs, -0.006, yb, zs).s(0.006, yb, zs, WICKET_HW, yb, zs); // two bails
  }
  crease.s(-WIDE_X, Y, POP_BAT, -WIDE_X, Y, POP_BAT - WIDE_LEN).s(WIDE_X, Y, POP_BAT, WIDE_X, Y, POP_BAT - WIDE_LEN);
  world.add(new THREE.LineSegments(crease.geo(), lineMat('fg')));

  // the bowler's popping crease is drawn separately so the front-foot check can light it
  const popBowlMat = new THREE.LineBasicMaterial({ color: pal.fg });
  world.add(new THREE.LineSegments(new Segs().s(-POP_EXT, Y, POP_BOWL, POP_EXT, Y, POP_BOWL).geo(), popBowlMat));
  const popFlashMat = fatMat(2.6);
  const popFlash = fatSegs([-POP_EXT, Y, POP_BOWL, POP_EXT, Y, POP_BOWL], popFlashMat);
  popFlash.renderOrder = 6;
  world.add(popFlash);
  const wideFlashMat = [fatMat(2.6), fatMat(2.6)];
  const wideFlash = [-1, 1].map((s, i) => {
    const l = fatSegs([s * WIDE_X, Y, POP_BAT, s * WIDE_X, Y, POP_BAT - WIDE_LEN], wideFlashMat[i]);
    l.renderOrder = 6;
    world.add(l);
    return l;
  });

  // wide "gate": posts rise from the guidelines at the striker's crease as the ball arrives
  const GATE_H = 1.2;
  const gateMat = [fatMat(1.6), fatMat(1.6)];
  const gate = [-1, 1].map((s, i) => {
    const x = s * WIDE_X;
    const l = fatSegs([x, 0, POP_BAT, x, GATE_H, POP_BAT, x - s * 0.1, GATE_H, POP_BAT, x, GATE_H, POP_BAT], gateMat[i]);
    l.renderOrder = 6;
    world.add(l);
    return l;
  });

  // dimension line: 20.12 m stumps to stumps
  const DIM_X = -2.25;
  const dim = new Segs()
    .s(-0.22, Y, -HALF, DIM_X - 0.2, Y, -HALF).s(-0.22, Y, HALF, DIM_X - 0.2, Y, HALF)
    .s(DIM_X, Y, -HALF, DIM_X, Y, -1.55).s(DIM_X, Y, 1.55, DIM_X, Y, HALF);
  for (const s of [-1, 1]) dim.s(DIM_X - 0.12, Y, s * (HALF + 0.12), DIM_X + 0.12, Y, s * (HALF - 0.12)); // 45° ticks
  world.add(new THREE.LineSegments(dim.geo(), lineMat('mid')));
  const dimLabel = makeLabel('20.12 M', { color: pal.css.dim, font: `700 26px ${FONT_MONO}`, padding: 4, height: 0.3 });
  dimLabel.material.sizeAttenuation = false;
  dimLabel.position.set(DIM_X, Y, 0);
  world.add(dimLabel);

  /* ---------- dots (pose landmarks, trail, tally lights): round points with a background ring ---------- */
  const dotMats = [];
  function makeDots(n, ring) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aColor', new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(n).fill(4), 1).setUsage(THREE.DynamicDrawUsage));
    const m = new THREE.ShaderMaterial({
      uniforms: {
        uPR: { value: api.renderer.getPixelRatio() },
        uRing: { value: new THREE.Color(pal.bg) },
        uRingOn: { value: ring ? 1 : 0 },
        uOpacity: { value: 1 },
      },
      vertexShader: /* glsl */`
        attribute vec3 aColor;
        attribute float aSize;
        uniform float uPR;
        varying vec3 vColor;
        varying float vSize;
        void main() {
          vColor = aColor;
          vSize = aSize * uPR;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = vSize;
        }`,
      fragmentShader: /* glsl */`
        uniform vec3 uRing;
        uniform float uRingOn;
        uniform float uOpacity;
        uniform float uPR;
        varying vec3 vColor;
        varying float vSize;
        void main() {
          float r = length(gl_PointCoord - 0.5) * vSize;
          float R = 0.5 * vSize;
          float a = 1.0 - smoothstep(R - 1.0, R, r);
          if (a <= 0.0) discard;
          float rw = min(0.26 * R, 1.3 * uPR);
          float ring = uRingOn * smoothstep(R - rw - 0.6, R - rw + 0.2, r);
          gl_FragColor = vec4(mix(vColor, uRing, ring), a * uOpacity);
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    dotMats.push(m);
    const p = new THREE.Points(g, m);
    p.frustumCulled = false;
    return p;
  }
  const _col = new THREE.Color();
  function paintDots(points, from, to, hex) {
    _col.setHex(hex);
    const a = points.geometry.attributes.aColor;
    for (let i = from; i < to; i++) a.setXYZ(i, _col.r, _col.g, _col.b);
    a.needsUpdate = true;
  }

  /* ---------- camera rig ---------- */
  const rig = new Segs();
  const UP = new V3(0, 1, 0);
  const camInfo = [];
  const bodyFill = new THREE.InstancedMesh(new THREE.BoxGeometry(0.3, 0.2, 0.38), meshMat('faint', 1, { depthWrite: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }), CAMS.length);
  const tally = makeDots(CAMS.length, true);
  tally.renderOrder = 7;
  CAMS.forEach((c, i) => {
    const eye = new V3(...c.eye), at = new V3(...c.at);
    const m = new THREE.Matrix4().lookAt(eye, at, UP).setPosition(eye);
    bodyFill.setMatrixAt(i, m);
    rig.box(m, 0.3, 0.2, 0.38);
    rig.ring(m, 0.072, 14, -0.19).ring(m, 0.072, 14, -0.32);
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * TAU + Math.PI / 4;
      _a.set(Math.cos(a) * 0.072, Math.sin(a) * 0.072, -0.19).applyMatrix4(m);
      _b.set(Math.cos(a) * 0.072, Math.sin(a) * 0.072, -0.32).applyMatrix4(m);
      rig.v(_a, _b);
    }
    // tripod
    const head = new V3(eye.x, eye.y - 0.11, eye.z);
    const hubY = eye.y * 0.45;
    rig.v(head, new V3(eye.x, hubY, eye.z));
    for (let k = 0; k < 3; k++) {
      const a = c.leg + (k / 3) * TAU;
      const foot = new V3(eye.x + Math.cos(a) * 0.48, 0, eye.z + Math.sin(a) * 0.48);
      rig.v(head, foot);
      const kx = 1 - hubY / head.y;
      rig.v(new V3(eye.x, hubY, eye.z), new V3().lerpVectors(head, foot, kx));
    }
    // frustum
    const s = new Segs();
    const nw = 0.055, nh = 0.04, fw = c.L * Math.tan(0.36), fh = c.L * Math.tan(0.25);
    const near = [[-nw, -nh], [nw, -nh], [nw, nh], [-nw, nh]].map(([x, y]) => new V3(x, y, -0.32).applyMatrix4(m));
    const far = [[-fw, -fh], [fw, -fh], [fw, fh], [-fw, fh]].map(([x, y]) => new V3(x, y, -c.L).applyMatrix4(m));
    for (let k = 0; k < 4; k++) { s.v(near[k], far[k]); s.v(far[k], far[(k + 1) % 4]); s.v(near[k], near[(k + 1) % 4]); }
    const fmat = new THREE.LineBasicMaterial({ color: pal.mid, transparent: true, opacity: 1 });
    const frustum = new THREE.LineSegments(s.geo(), fmat);
    world.add(frustum);
    const lens = new V3(0, 0, -0.33).applyMatrix4(m);
    const tallyPos = new V3(0.09, 0.115, -0.1).applyMatrix4(m);
    tally.geometry.attributes.position.setXYZ(i, tallyPos.x, tallyPos.y, tallyPos.z);
    const label = makeLabel(c.name, { color: pal.css.dim, font: `700 26px ${FONT_MONO}`, padding: 4, height: 0.3, depthTest: false });
    label.material.sizeAttenuation = false;
    label.position.set(eye.x, eye.y + 0.42, eye.z);
    label.renderOrder = 8;
    world.add(label);
    camInfo.push({ eye, lens, frustum, fmat, label, tip: c.tip });
  });
  bodyFill.instanceMatrix.needsUpdate = true;
  world.add(bodyFill);
  world.add(new THREE.LineSegments(rig.geo(), lineMat('fg')));
  world.add(tally);

  // sight lines camera → ball (synchronised multi-view tracking)
  const sightGeo = new THREE.BufferGeometry();
  sightGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(CAMS.length * 6), 3).setUsage(THREE.DynamicDrawUsage));
  const sightMat = new THREE.LineBasicMaterial({ color: pal.accent, transparent: true, opacity: 0.32, depthWrite: false });
  const sight = new THREE.LineSegments(sightGeo, sightMat);
  sight.frustumCulled = false;
  world.add(sight);

  /* ---------- bowler: pose skeleton ---------- */
  const boneMat = fatMat(2.0);
  boneMat.color.setHex(pal.fg);
  const bones = fatSegs(new Array(BONES.length * 6).fill(0), boneMat);
  bones.renderOrder = 3;
  world.add(bones);
  const boneBuf = bones.geometry.attributes.instanceStart.data;
  // plan-view projection of the skeleton on the ground (depth cue, shows the feet against the crease)
  const projGeo = new THREE.BufferGeometry();
  projGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(BONES.length * 6), 3).setUsage(THREE.DynamicDrawUsage));
  const projMat = new THREE.LineBasicMaterial({ color: pal.mid, transparent: true, depthWrite: false });
  const proj = new THREE.LineSegments(projGeo, projMat);
  proj.frustumCulled = false;
  proj.renderOrder = 1;
  world.add(proj);
  const marks = makeDots(N_DOTS, true);
  marks.renderOrder = 9;
  DOT_SIZE.forEach((s, i) => marks.geometry.attributes.aSize.setX(i, s));
  world.add(marks);
  // red ring on the ground around an over-stepping front foot
  const footRingMat = new THREE.LineBasicMaterial({ color: pal.alert, transparent: true, depthTest: false });
  const footRing = new THREE.LineSegments(circleGeo(0.26, 28), footRingMat);
  footRing.renderOrder = 6;
  world.add(footRing);

  /* ---------- ball, detection box, trail, bounce, prediction ---------- */
  const ballMat = meshMat('fg', 1, { transparent: true, depthWrite: true });
  const ball = new THREE.Mesh(new THREE.SphereGeometry(BALL_R, 14, 10), ballMat);
  world.add(ball);
  const shadowMat = meshMat('mid', 1, { transparent: true });
  const shadow = new THREE.Mesh(new THREE.CircleGeometry(BALL_R * 1.05, 16), shadowMat);
  shadow.rotation.x = -Math.PI / 2;
  world.add(shadow);

  const bracketSegs = new Segs();
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    bracketSegs.s(sx, sy, 0, sx * 0.45, sy, 0).s(sx, sy, 0, sx, sy * 0.45, 0);
  }
  const bracketMat = new THREE.LineBasicMaterial({ color: pal.accent, transparent: true, depthTest: false });
  const bracket = new THREE.LineSegments(bracketSegs.geo(), bracketMat);
  bracket.renderOrder = 10;
  bracket.frustumCulled = false;
  world.add(bracket);
  const plate = (p) => (p.dark ? 'rgba(0,0,0,0.72)' : 'rgba(255,255,255,0.8)');
  const ballLabel = makeLabel('ball 0.97', { color: pal.css.accent, bg: plate(pal), border: pal.css.accent, radius: 4, font: `700 26px ${FONT_MONO}`, padding: 6, height: 0.3, depthTest: false });
  ballLabel.material.sizeAttenuation = false;
  ballLabel.renderOrder = 10;
  world.add(ballLabel);

  const trail = makeDots(TRAIL_MAX, false);
  trail.geometry.attributes.aSize.array.fill(3.4);
  trail.renderOrder = 8;
  world.add(trail);

  const ringMat = new THREE.LineBasicMaterial({ color: pal.accent, transparent: true, depthTest: false });
  const bounceRing = new THREE.LineSegments(circleGeo(0.17, 32), ringMat);
  bounceRing.renderOrder = 5;
  world.add(bounceRing);
  const pulseMat = new THREE.LineBasicMaterial({ color: pal.accent, transparent: true, depthTest: false });
  const pulse = new THREE.LineSegments(circleGeo(1, 40), pulseMat);
  pulse.renderOrder = 5;
  world.add(pulse);

  const predGeo = new THREE.BufferGeometry();
  predGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(PRED_N * 3), 3));
  const predMat = new THREE.LineDashedMaterial({ color: pal.accent, dashSize: 0.2, gapSize: 0.13, transparent: true, depthTest: false });
  const pred = new THREE.Line(predGeo, predMat);
  pred.renderOrder = 7;
  pred.frustumCulled = false;
  world.add(pred);
  // where the prediction meets the stumps plane
  const markerSegs = new Segs();
  const MR = 0.075;
  for (let i = 0; i < 20; i++) {
    const a0 = (i / 20) * TAU, a1 = ((i + 1) / 20) * TAU;
    markerSegs.s(Math.cos(a0) * MR, Math.sin(a0) * MR, 0, Math.cos(a1) * MR, Math.sin(a1) * MR, 0);
  }
  markerSegs.s(-MR * 1.8, 0, 0, -MR * 0.5, 0, 0).s(MR * 0.5, 0, 0, MR * 1.8, 0, 0).s(0, -MR * 1.8, 0, 0, -MR * 0.5, 0).s(0, MR * 0.5, 0, 0, MR * 1.8, 0);
  const markerMat = new THREE.LineBasicMaterial({ color: pal.accent, transparent: true, depthTest: false });
  const marker = new THREE.LineSegments(markerSegs.geo(), markerMat);
  marker.renderOrder = 7;
  world.add(marker);
  // where the ball crossed the striker's popping crease
  const crossMat = new THREE.LineBasicMaterial({ color: pal.accent, transparent: true, depthTest: false });
  const crossTick = new THREE.LineSegments(new Segs().s(-0.12, 0, -0.12, 0.12, 0, 0.12).s(-0.12, 0, 0.12, 0.12, 0, -0.12).geo(), crossMat);
  crossTick.renderOrder = 6;
  world.add(crossTick);

  /* ---------- hover proxies (desktop tooltips) ---------- */
  const proxies = [];
  const proxyMat = new THREE.MeshBasicMaterial({ visible: false });
  const addProxy = (geo, pos, tip, cam = -1) => {
    const p = new THREE.Mesh(geo, proxyMat);
    p.position.copy(pos);
    p.visible = false;
    p.userData = { tip, cam };
    world.add(p);
    proxies.push(p);
    return p;
  };
  // hover tooltips (the runner only sends hover for mouse/pen; on touch the in-scene labels carry the same names)
  const sph = new THREE.SphereGeometry(0.5, 8, 6);
  camInfo.forEach((c, i) => addProxy(sph, c.eye, c.tip, i));
  addProxy(new THREE.BoxGeometry(POP_EXT * 2, 0.2, 0.34), new V3(0, 0.05, POP_BOWL), "POPPING CREASE · 1.22 M\nFRONT-FOOT NO-BALL LINE");
  for (const s of [-1, 1]) addProxy(new THREE.BoxGeometry(0.3, 0.2, WIDE_LEN), new V3(s * WIDE_X, 0.05, POP_BAT - WIDE_LEN / 2), 'WIDE GUIDELINE\n0.89 M FROM MIDDLE STUMP');
  for (const s of [-1, 1]) addProxy(new THREE.BoxGeometry(0.5, STUMP_H + 0.1, 0.4), new V3(0, STUMP_H / 2, s * HALF), 'STUMPS · 71.1 CM\nWICKET 22.86 CM WIDE');
  const bowlerProxy = addProxy(new THREE.BoxGeometry(0.9, 1.9, 0.9), new V3(), 'BOWLER · MEDIAPIPE POSE\nFRONT-FOOT LANDMARKS');
  const ballProxy = addProxy(new THREE.SphereGeometry(0.35, 8, 6), new V3(0, -50, 0), 'BALL · YOLO / RT-DETR DETECTION\nTRACKNET + KALMAN TRACK');
  let hoverCam = -1;

  /* ==========================================================
     pose solver
  ========================================================== */
  const J = new Float32Array(18 * 3);
  const HAND = new V3();
  const P = new V3(), tdir = new V3(), latS = new V3(), latP = new V3(), face = new V3(), chest = new V3();
  const neck = new V3(), headC = new V3(), hip = new V3(), ank = new V3(), knee = new V3(), pole = new V3();
  const fwd = new V3(), tmp = new V3(), ua = new V3(), fa = new V3(), ub = new V3(), fb = new V3();
  const _u = new V3(), _w = new V3();
  const put = (i, v) => { J[i * 3] = v.x; J[i * 3 + 1] = v.y; J[i * 3 + 2] = v.z; };
  const get = (i, v) => v.set(J[i * 3], J[i * 3 + 1], J[i * 3 + 2]);

  function ikKnee(h, a, la, lb, pl, out) {
    _u.subVectors(a, h);
    let d = _u.length();
    _u.divideScalar(d || 1);
    d = clamp(d, 0.05, la + lb - 1e-4);
    const x = (la * la - lb * lb + d * d) / (2 * d);
    const hh = Math.sqrt(Math.max(0, la * la - x * x));
    _w.copy(pl).addScaledVector(_u, -pl.dot(_u)).normalize();
    out.copy(h).addScaledVector(_u, x).addScaledVector(_w, hh);
  }

  function leg(trFoot, t, zOff, side, peY) {
    const f = trFoot(t);
    ank.set(f[0], f[1], f[2] + zOff);
    const yaw = f[3], pitch = f[4];
    fwd.set(Math.sin(yaw), 0, Math.cos(yaw));
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    // heel (-0.065, -0.06) and toe (0.17, -0.065) in the foot's (forward, up) plane
    const hf = -0.065 * cp + 0.06 * sp, hu = -0.065 * sp - 0.06 * cp;
    const tf = 0.17 * cp + 0.065 * sp, tu = 0.17 * sp - 0.065 * cp;
    const iA = side ? LANK : RANK, iH = side ? LHEEL : RHEEL, iT = side ? LTOE : RTOE;
    put(iA, ank);
    tmp.copy(ank).addScaledVector(fwd, hf); tmp.y += hu; put(iH, tmp);
    tmp.copy(ank).addScaledVector(fwd, tf); tmp.y += tu; put(iT, tmp);
    hip.copy(P).addScaledVector(latP, side ? 0.11 : -0.11);
    put(side ? LHIP : RHIP, hip);
    pole.set(fwd.x + Math.sin(peY), 0.1, fwd.z + Math.cos(peY)).normalize();
    ikKnee(hip, ank, 0.47, 0.46, pole, knee);
    put(side ? LKN : RKN, knee);
  }

  function pose(t, zOff) {
    const pv = trPelvis(t);
    P.set(pv[0], pv[1], pv[2] + zOff);
    // after the follow-through: settle and breathe (feet stay planted, the IK knees take it up)
    if (t > 3.6) P.y -= smooth01(3.6, 4.4, t) * (0.012 + 0.01 * Math.sin((t - 3.6) * 2.4));
    const tr = trTrunk(t);
    const pitch = tr[0], roll = tr[1];
    const rw = trRun(t)[0];
    const ph = t < 2 ? (TAU * t) / 0.7 : (TAU * (t - 3.02)) / 0.58;
    const c = Math.cos(ph);
    const shY = tr[2] - 0.16 * c * rw;
    const peY = tr[3] + 0.1 * c * rw;

    tdir.set(Math.sin(roll), Math.cos(pitch) * Math.cos(roll), Math.sin(pitch)).normalize();
    neck.copy(P).addScaledVector(tdir, 0.5);
    put(NECK, neck);
    latS.set(Math.cos(shY), 0, -Math.sin(shY));
    latS.addScaledVector(tdir, -latS.dot(tdir)).normalize();
    tmp.copy(neck).addScaledVector(latS, 0.19); put(LSH, tmp);
    tmp.copy(neck).addScaledVector(latS, -0.19); put(RSH, tmp);
    latP.set(Math.cos(peY), 0, -Math.sin(peY));

    // head: eyes stay on the target through the action
    chest.set(Math.sin(shY), 0, Math.cos(shY));
    face.set(0, -0.15, 1).lerp(chest, 0.3).normalize();
    headC.copy(neck).addScaledVector(tdir, 0.17);
    headC.y += 0.02;
    tmp.copy(headC).addScaledVector(face, 0.1); put(NOSE, tmp);

    leg(trFootL, t, zOff, 1, peY);
    leg(trFootR, t, zOff, 0, peY);

    // arms
    const sw = trSwing(t), amp = sw[0], bend = sw[1];
    const w = trMillW(t)[0];
    const aR = -amp * c, aL = amp * c;
    // bowling (right) arm: running swing blended into the windmill
    ua.set(0, -Math.cos(aR), Math.sin(aR));
    fa.set(0.12, -Math.cos(aR + bend), Math.sin(aR + bend)).normalize();
    const mv = trMill(t);
    const pu = mv[0] * (Math.PI / 180), pf = mv[1] * (Math.PI / 180), tilt = mv[2] + mv[3];
    ub.set(tilt, -Math.cos(pu), -Math.sin(pu)).normalize();
    fb.set(tilt, -Math.cos(pf), -Math.sin(pf)).normalize();
    ua.lerp(ub, w).normalize();
    fa.lerp(fb, w).normalize();
    get(RSH, tmp);
    tmp.addScaledVector(ua, 0.29); put(REL, tmp);
    tmp.addScaledVector(fa, 0.27); put(RWR, tmp);
    HAND.copy(tmp).addScaledVector(fa, 0.075);
    // front (left) arm
    ua.set(0, -Math.cos(aL), Math.sin(aL));
    fa.set(-0.12, -Math.cos(aL + bend), Math.sin(aL + bend)).normalize();
    const lv = trLeft(t);
    ub.set(lv[0], lv[1], lv[2]).normalize();
    fb.set(lv[3], lv[4], lv[5]).normalize();
    ua.lerp(ub, w).normalize();
    fa.lerp(fb, w).normalize();
    get(LSH, tmp);
    tmp.addScaledVector(ua, 0.29); put(LEL, tmp);
    tmp.addScaledVector(fa, 0.27); put(LWR, tmp);
  }

  /* ==========================================================
     delivery state
  ========================================================== */
  // tapIdx: the tap cycle has its own cursor, so auto deliveries in between taps can't reset it
  // (any three consecutive taps always show all three outcomes).
  const D = { t: 0, t0: 0, outcome: 'legal', plan: PLANS.legal[0], autoIdx: 0, tapIdx: -1, isStatic: false };
  const counters = { legal: 0, wide: 0, noball: 0 };
  const BT = { R: new V3(), B: new V3(), v1x: 0, v1z: 0, vy1: 0, t1: 1, v2x: 0, v2z: 1, vy2: 0, t2: 1, tCross: 2, tStumps: 2, tEnd: 2, nTrail: 0, end: new V3(), cross: new V3() };

  function ballAt(tau, out) {
    if (tau <= BT.t1) {
      out.set(BT.R.x + BT.v1x * tau, BT.R.y + BT.vy1 * tau - 0.5 * G * tau * tau, BT.R.z + BT.v1z * tau);
    } else {
      const u = tau - BT.t1;
      out.set(BT.B.x + BT.v2x * u, BALL_R + BT.vy2 * u - 0.5 * G * u * u, BT.B.z + BT.v2z * u);
    }
    return out;
  }

  function startDelivery(outcome, tStart) {
    const list = PLANS[outcome];
    const plan = list[counters[outcome]++ % list.length];
    D.outcome = outcome; D.plan = plan; D.t = tStart; D.t0 = tStart;
    // flight: release from the hand, pitch at (bx,bz), on to the striker's crease
    pose(T_REL, plan.zOff);
    const R = BT.R.copy(HAND);
    const dx1 = plan.bx - R.x, dz1 = plan.bz - R.z;
    const t1 = Math.hypot(dx1, dz1) / 14;
    BT.t1 = t1; BT.v1x = dx1 / t1; BT.v1z = dz1 / t1;
    BT.vy1 = (BALL_R - R.y + 0.5 * G * t1 * t1) / t1;
    BT.B.set(plan.bx, BALL_R, plan.bz);
    const dx2 = plan.cx - plan.bx, dz2 = POP_BAT - plan.bz;
    const t2 = Math.hypot(dx2, dz2) / 12.5;
    BT.t2 = t2; BT.v2x = dx2 / t2; BT.v2z = dz2 / t2;
    BT.vy2 = (plan.ch - BALL_R + 0.5 * G * t2 * t2) / t2;
    BT.tCross = t1 + t2;
    BT.tStumps = t1 + (HALF - plan.bz) / BT.v2z;
    BT.tEnd = t1 + (HALF + 1.2 - plan.bz) / BT.v2z;
    ballAt(BT.tStumps, BT.end);
    ballAt(BT.tCross, BT.cross);
    // tracked detections, sampled at a fixed frame interval
    const tp = trail.geometry.attributes.position;
    let n = 0;
    for (let tau = 0; tau <= BT.tStumps + 0.05 && n < TRAIL_MAX; tau += TRAIL_DT, n++) {
      ballAt(tau, tmp);
      tp.setXYZ(n, tmp.x, tmp.y, tmp.z);
    }
    BT.nTrail = n;
    tp.needsUpdate = true;
    paintDots(trail, 0, TRAIL_MAX, pal.accent);
    // Kalman-style continuation from the bounce to the stumps plane
    const pp = predGeo.attributes.position;
    for (let i = 0; i < PRED_N; i++) {
      ballAt(BT.t1 + ((BT.tStumps - BT.t1) * i) / (PRED_N - 1), tmp);
      pp.setXYZ(i, tmp.x, tmp.y, tmp.z);
    }
    pp.needsUpdate = true;
    pred.computeLineDistances();
    marker.position.copy(BT.end);
    bounceRing.position.set(plan.bx, Y, plan.bz);
    pulse.position.set(plan.bx, Y, plan.bz);
    crossTick.position.set(plan.cx, Y, POP_BAT);
    ballLabel.userData.set(`ball ${plan.conf.toFixed(2)}`);
    placeBallLabel();
    // where the front foot lands: the ring marks this spot, not the moving foot
    pose(T_FFC + 0.03, plan.zOff);
    footRing.position.set((J[LHEEL * 3] + J[LTOE * 3]) / 2, Y, (J[LHEEL * 3 + 2] + J[LTOE * 3 + 2]) / 2);
    footPainted = 0;
  }

  function nextAuto() {
    startDelivery(AUTO[D.autoIdx % AUTO.length], D.isStatic ? 0 : AUTO_START);
    D.autoIdx++;
  }

  /* ==========================================================
     orbit camera with an analytic fit to the stage
  ========================================================== */
  // only what must stay in frame: the bowler's action, the ball path and the striker's end.
  // The run-up start and the outer tripods may crop, so the bowler runs in from off-frame.
  const FIT = [
    [-1.6, 0, POP_BOWL], [1.6, 0, POP_BOWL],
    [0.3, 2.2, -9.2], [2.2, 1.85, -6.0], [2.3, 0, -6.0],
    [-STRIP_HW, 0, RET_END], [STRIP_HW, 0, RET_END], [-1.4, 0, POP_BAT], [1.4, 0, POP_BAT],
    [0, 1.0, HALF],
  ].map((a) => new V3(...a));
  // behind the bowler's stumps: kept on wide stages, allowed to crop on narrow ones
  for (const a of [[-STRIP_HW, 0, -RET_END], [STRIP_HW, 0, -RET_END], [0.66, 0, -10.3]]) { const v = new V3(...a); v.wide = true; FIT.push(v); }
  // camera heads may sit right at the stage edge
  // (the point is the CAM label's centre, so labels clear the stage edge and its corner marks)
  for (const c of CAMS) { const v = new V3(c.eye[0], c.eye[1] + 0.42, c.eye[2]); v.loose = true; FIT.push(v); }
  const BASE_T = new V3(0.2, 0.4, -1.2);
  const orbit = { yaw: 0, elev: 0, v: 0, idle: 99, homeYaw: -2.55, homeElev: 0.5 };
  const _dir = new V3(), _right = new V3(), _up = new V3(), _tgt = new V3();
  let pxWorld = 0.001; // world units per CSS px at distance 1
  const M = { side: 16, top: 50, bottom: 42 };

  function placeCamera() {
    const yaw = orbit.homeYaw + orbit.yaw, elev = clamp(orbit.homeElev + orbit.elev, 0.22, 1.1);
    const ce = Math.cos(elev);
    _dir.set(Math.sin(yaw) * ce, Math.sin(elev), Math.cos(yaw) * ce);
    _right.set(Math.cos(yaw), 0, -Math.sin(yaw));
    _up.crossVectors(_dir, _right);
    const W = api.size.w, H = api.size.h;
    const ty = Math.tan((camera.fov * Math.PI) / 360), tx = ty * camera.aspect;
    const sx = 1 - (2 * M.side) / W, sT = 1 - (2 * M.top) / H, sB = 1 - (2 * M.bottom) / H;
    const lx = 1 - 72 / W, lT = 1 - 52 / H, lB = 1 - 60 / H;
    const narrow = camera.aspect < 1;
    let cx = 0, cy = 0, d = 0;
    // fit: distance so every point sits inside its own margins, then shift the centre to balance
    // the slack each side (per-point margins, so a loose camera label can't waste the strict frame).
    for (let it = 0; it < 5; it++) {
      d = 0;
      for (const p of FIT) {
        if (p.wide && narrow) continue;
        const qx0 = p.x - BASE_T.x, qy0 = p.y - BASE_T.y, qz0 = p.z - BASE_T.z;
        const qx = qx0 * _right.x + qy0 * _right.y + qz0 * _right.z - cx;
        const qy = qx0 * _up.x + qy0 * _up.y + qz0 * _up.z - cy;
        const qz = qx0 * _dir.x + qy0 * _dir.y + qz0 * _dir.z;
        const ax = p.loose ? lx : sx, aT = p.loose ? lT : sT, aB = p.loose ? lB : sB;
        d = Math.max(d, qz + Math.abs(qx) / (ax * tx), qz + (qy > 0 ? qy / (aT * ty) : -qy / (aB * ty)));
      }
      if (it === 4) break; // the last pass only settles the distance for the final centre
      let sl = Infinity, sr = Infinity, st = Infinity, sb = Infinity;
      for (const p of FIT) {
        if (p.wide && narrow) continue;
        const qx0 = p.x - BASE_T.x, qy0 = p.y - BASE_T.y, qz0 = p.z - BASE_T.z;
        const qx = qx0 * _right.x + qy0 * _right.y + qz0 * _right.z - cx;
        const qy = qx0 * _up.x + qy0 * _up.y + qz0 * _up.z - cy;
        const depth = d - (qx0 * _dir.x + qy0 * _dir.y + qz0 * _dir.z);
        const nx = qx / (depth * tx), ny = qy / (depth * ty);
        const ax = p.loose ? lx : sx, aT = p.loose ? lT : sT, aB = p.loose ? lB : sB;
        sr = Math.min(sr, ax - nx); sl = Math.min(sl, ax + nx);
        st = Math.min(st, aT - ny); sb = Math.min(sb, aB + ny);
      }
      cx -= ((sr - sl) / 2) * d * tx;
      cy -= ((st - sb) / 2) * d * ty;
    }
    _tgt.copy(BASE_T).addScaledVector(_right, cx).addScaledVector(_up, cy);
    camera.position.copy(_tgt).addScaledVector(_dir, d);
    camera.lookAt(_tgt);
    camera.updateMatrixWorld();
  }

  function updateOrbit(dt, reduced, time) {
    orbit.idle += dt;
    if (Math.abs(orbit.v) > 1e-4 && !api.pointer.dragging) {
      orbit.yaw += orbit.v * dt;
      orbit.v *= Math.exp(-4 * dt);
    }
    if (!reduced && orbit.idle > 4 && !api.pointer.dragging) {
      // drift home, then a slow broadcast-camera sway
      if (orbit.yaw > Math.PI) orbit.yaw -= TAU;
      if (orbit.yaw < -Math.PI) orbit.yaw += TAU;
      const k = damp(0.7, dt);
      orbit.yaw = lerp(orbit.yaw, Math.sin(time * 0.22) * 0.13, k);
      orbit.elev = lerp(orbit.elev, 0, k);
    }
  }

  /* ==========================================================
     per-frame state
  ========================================================== */
  let lastText = null, lastTone = null;
  let footPainted = 0; // 0 = repaint needed, 1 = all accent, 2 = front foot in alert
  let lastDotK = 0;
  const ballPos = new V3();

  function setStatus(text, tone) {
    if (text === lastText && tone === lastTone) return;
    lastText = text; lastTone = tone;
    api.setStatus(text, tone);
  }

  function apply(time) {
    const { outcome, plan, isStatic } = D;
    const t = isStatic ? T_REL + 0.03 : D.t;
    const tau = isStatic ? BT.tCross : D.t - T_REL;

    // bowler
    pose(t, plan.zOff);
    const bArr = boneBuf.array;
    for (let i = 0; i < BONES.length; i++) {
      const a = BONES[i][0] * 3, b = BONES[i][1] * 3, o = i * 6;
      bArr[o] = J[a]; bArr[o + 1] = J[a + 1]; bArr[o + 2] = J[a + 2];
      bArr[o + 3] = J[b]; bArr[o + 4] = J[b + 1]; bArr[o + 5] = J[b + 2];
    }
    boneBuf.needsUpdate = true;
    const pj = projGeo.attributes.position.array;
    for (let i = 0; i < bArr.length; i += 3) { pj[i] = bArr[i]; pj[i + 1] = Y * 0.5; pj[i + 2] = bArr[i + 2]; }
    projGeo.attributes.position.needsUpdate = true;
    const mp = marks.geometry.attributes.position;
    mp.array.set(J.subarray(0, N_DOTS * 3));
    mp.needsUpdate = true;
    // landmark dots scale with how big the bowler appears (keeps a small figure from turning into a blob)
    const figPx = 1.8 / (camera.position.distanceTo(P) * pxWorld);
    const dotK = clamp(figPx / 110, 0.72, 1.1);
    if (Math.abs(dotK - lastDotK) > 0.02) {
      lastDotK = dotK;
      const as = marks.geometry.attributes.aSize;
      for (let i = 0; i < N_DOTS; i++) as.setX(i, DOT_SIZE[i] * dotK);
      as.needsUpdate = true;
    }
    const fadeIn = isStatic ? 1 : smooth01(D.t0, D.t0 + 0.3, D.t);
    const bowlerA = fadeIn * (1 - smooth01(4.95, 5.4, t));
    boneMat.opacity = bowlerA;
    marks.material.uniforms.uOpacity.value = bowlerA;
    bones.visible = marks.visible = proj.visible = bowlerA > 0.01;
    projMat.opacity = bowlerA * 0.85;
    bowlerProxy.position.set(P.x, bowlerA > 0.01 ? 0.95 : -50, P.z);

    // end-of-cycle fade for every overlay
    const ov = isStatic ? 1 : 1 - smooth01(5.1, 5.6, D.t);
    const noBall = outcome === 'noball' && t >= T_FFC;
    const footRed = noBall && (isStatic || blink(t - T_FFC) > 0.5);
    const wantFoot = footRed ? 2 : 1;
    if (footPainted !== wantFoot) {
      paintDots(marks, 0, N_DOTS, pal.accent);
      if (footRed) for (const i of FRONT_FOOT) paintDots(marks, i, i + 1, pal.alert);
      footPainted = wantFoot;
    }
    footRing.visible = noBall && ov > 0.01;
    footRingMat.opacity = ov * (isStatic ? 1 : blink(t - T_FFC));

    // bowler's popping crease: checked at front-foot contact
    const ffSince = t - T_FFC;
    if (noBall) {
      popBowlMat.color.setHex(pal.alert);
      popFlash.visible = true;
      popFlashMat.color.setHex(pal.alert);
      popFlashMat.opacity = ov * (isStatic ? 1 : blink(ffSince));
    } else if (!isStatic && ffSince >= 0 && ffSince < 0.5) {
      popBowlMat.color.setHex(pal.fg);
      popFlash.visible = true;
      popFlashMat.color.setHex(pal.accent);
      popFlashMat.opacity = 1 - ffSince / 0.5;
    } else {
      popBowlMat.color.setHex(pal.fg);
      popFlash.visible = false;
    }

    // ball
    const decided = tau >= BT.tCross;
    const tracking = tau >= 0 && tau <= BT.tStumps + 0.05;
    if (tau < 0) {
      ballPos.copy(HAND);
      ball.visible = bowlerA > 0.01;
      ballMat.opacity = bowlerA;
    } else if (tau <= BT.tEnd) {
      ballAt(tau, ballPos);
      ball.visible = true;
      ballMat.opacity = 1 - smooth01(BT.tEnd - 0.3, BT.tEnd, tau);
    } else {
      ball.visible = false;
    }
    ball.position.copy(ballPos);
    shadow.visible = ball.visible && tau >= 0;
    shadow.position.set(ballPos.x, Y * 0.5, ballPos.z);
    shadowMat.opacity = ballMat.opacity * 0.9;
    ballProxy.position.copy(ball.visible ? ballPos : tmp.set(0, -50, 0));

    // detection box + label (constant screen size)
    const showBox = tracking && tau > 0.02;
    bracket.visible = ballLabel.visible = showBox;
    if (showBox) {
      const dist = camera.position.distanceTo(ballPos);
      bracket.position.copy(ballPos);
      bracket.quaternion.copy(camera.quaternion);
      bracket.scale.setScalar(dist * pxWorld * 10);
      ballLabel.position.copy(ballPos);
    }

    // trail of detections
    const nVis = tau < 0 ? 0 : Math.min(BT.nTrail, Math.floor(tau / TRAIL_DT) + 1);
    trail.geometry.setDrawRange(0, nVis);
    trail.visible = nVis > 0 && ov > 0.01;
    trail.material.uniforms.uOpacity.value = ov;

    // bounce
    const sinceB = tau - BT.t1;
    bounceRing.visible = sinceB >= 0 && ov > 0.01;
    ringMat.opacity = ov;
    const pulsing = !isStatic && sinceB >= 0 && sinceB < 0.7;
    pulse.visible = pulsing;
    if (pulsing) {
      const k = sinceB / 0.7;
      pulse.scale.setScalar(0.17 + k * 0.55);
      pulseMat.opacity = (1 - k) * 0.9;
    }

    // Kalman prediction to the stumps plane (drawn ahead of the ball once the bounce is confirmed)
    const sinceP = sinceB - 0.08;
    pred.visible = sinceP >= 0 && ov > 0.01;
    if (pred.visible) {
      const grow = isStatic ? 1 : smooth01(0, 0.28, sinceP);
      predGeo.setDrawRange(0, Math.max(2, Math.round(grow * PRED_N)));
      predMat.opacity = ov * 0.95;
    }
    marker.visible = pred.visible && (isStatic || sinceP >= 0.28);
    markerMat.opacity = ov;

    // striker's crease: wide check as the ball passes
    const wideSide = plan.cx > 0 ? 1 : 0;
    const sinceD = tau - BT.tCross;
    for (let i = 0; i < 2; i++) {
      const isWideLine = outcome === 'wide' && i === wideSide;
      if (decided && isWideLine) {
        wideFlash[i].visible = true;
        wideFlashMat[i].color.setHex(pal.alert);
        wideFlashMat[i].opacity = ov * (isStatic ? 1 : blink(sinceD));
      } else if (decided && outcome !== 'wide' && !isStatic && sinceD < 0.5) {
        wideFlash[i].visible = true;
        wideFlashMat[i].color.setHex(pal.accent);
        wideFlashMat[i].opacity = 1 - sinceD / 0.5;
      } else {
        wideFlash[i].visible = false;
      }
    }
    // gate posts
    const sinceG = tau - (BT.tCross - 0.45);
    for (let i = 0; i < 2; i++) {
      const beaten = outcome === 'wide' && i === wideSide;
      let a = 0, hex = pal.accent, rise = 1;
      if (isStatic) { a = beaten ? 1 : 0.55; hex = beaten ? pal.alert : pal.accent; }
      else if (sinceG >= 0) {
        rise = smooth01(0, 0.3, sinceG);
        if (!decided) a = 0.75;
        else if (beaten) { hex = pal.alert; a = blink(sinceD); }
        else a = outcome === 'wide' ? 0.75 * (1 - smooth01(0, 0.6, sinceD)) : 1 - 0.65 * smooth01(0.2, 1.2, sinceD);
      }
      a *= ov;
      gate[i].visible = a > 0.01;
      gate[i].scale.y = Math.max(0.001, rise);
      gateMat[i].color.setHex(hex);
      gateMat[i].opacity = a;
      gateMat[i].linewidth = hex === pal.alert ? 2.6 : 1.6;
    }
    crossTick.visible = decided && ov > 0.01;
    crossMat.color.setHex(outcome === 'wide' ? pal.alert : pal.accent);
    crossMat.opacity = ov;

    // cameras: frustums light up and sight lines converge on the ball while it is tracked
    const sp = sightGeo.attributes.position;
    for (let i = 0; i < camInfo.length; i++) {
      const c = camInfo[i];
      const lit = tracking || hoverCam === i;
      c.fmat.color.setHex(lit ? pal.accent : pal.mid);
      c.fmat.opacity = lit ? (hoverCam === i ? 1 : 0.7) : 0.8;
      sp.setXYZ(i * 2, c.lens.x, c.lens.y, c.lens.z);
      sp.setXYZ(i * 2 + 1, ballPos.x, ballPos.y, ballPos.z);
    }
    sp.needsUpdate = true;
    sight.visible = tracking;

    // synchronised tally lights: all four pulse on the same frame clock
    const ts = tally.geometry.attributes.aSize;
    const tc = tally.geometry.attributes.aColor;
    const on = api.reducedMotion ? 1 : tracking ? (Math.floor(time * 10) % 2 === 0 ? 1 : 0) : 0.5 + 0.5 * Math.sin(time * 3);
    _col.setHex(tracking || api.reducedMotion ? pal.accent : pal.dim);
    for (let i = 0; i < CAMS.length; i++) {
      ts.setX(i, 3 + on * 2.2);
      tc.setXYZ(i, _col.r, _col.g, _col.b);
    }
    ts.needsUpdate = tc.needsUpdate = true;

    // narration
    // a front-foot no-ball is called at foot contact, like a real umpire; others once the ball crosses
    if (isStatic || decided || noBall) setStatus(VERDICT[outcome][0], VERDICT[outcome][1]);
    else if (tau >= 0) setStatus('TRACKING · 4 CAMS', 'accent');
    else setStatus('POSE · RUN-UP', 'accent');
  }

  /* ---------- sizing ---------- */
  const LBL_PX = 13, BALL_LBL_PX = 16;
  function placeBallLabel() {
    const aspect = ballLabel.scale.x / ballLabel.scale.y;
    ballLabel.center.set(-10 / (BALL_LBL_PX * aspect) + 0.0, -12 / BALL_LBL_PX);
  }
  function resize(w, h) {
    const k = clamp((w / h - 0.8) / (1.4 - 0.8), 0, 1);
    orbit.homeYaw = lerp(-2.91, -2.55, k);
    orbit.homeElev = lerp(0.38, 0.5, k);
    pxWorld = (2 * Math.tan((camera.fov * Math.PI) / 360)) / h;
    for (const c of camInfo) c.label.userData.set(null, { height: LBL_PX * pxWorld });
    dimLabel.userData.set(null, { height: LBL_PX * pxWorld });
    ballLabel.userData.set(null, { height: BALL_LBL_PX * pxWorld });
    placeBallLabel();
    const pr = api.renderer.getPixelRatio();
    for (const m of dotMats) m.uniforms.uPR.value = pr;
  }

  /* ---------- theme ---------- */
  function setTheme(p) {
    pal = p;
    for (const [m, key] of themed) m.color.setHex(p[key]);
    boneMat.color.setHex(p.fg);
    for (const m of dotMats) m.uniforms.uRing.value.setHex(p.bg);
    paintDots(trail, 0, TRAIL_MAX, p.accent);
    footPainted = 0;
    sightMat.color.setHex(p.accent);
    bracketMat.color.setHex(p.accent);
    ringMat.color.setHex(p.accent);
    pulseMat.color.setHex(p.accent);
    predMat.color.setHex(p.accent);
    markerMat.color.setHex(p.accent);
    footRingMat.color.setHex(p.alert);
    projMat.color.setHex(p.mid);
    for (const c of camInfo) c.label.userData.set(null, { color: p.css.dim });
    ballLabel.userData.set(null, { color: p.css.accent, bg: plate(p), border: p.css.accent });
    dimLabel.userData.set(null, { color: p.css.dim });
  }

  /* ---------- boot ---------- */
  api.setHint('DRAG TO ORBIT · TAP TO BOWL');
  D.isStatic = api.reducedMotion;
  nextAuto();
  if (api.reducedMotion) D.t = 0;
  resize(api.size.w, api.size.h);
  placeCamera();

  return {
    update(dt, time) {
      const reduced = api.reducedMotion;
      if (reduced !== D.isStatic) {
        D.isStatic = reduced;
        if (!reduced) startDelivery(D.outcome, AUTO_START);
      }
      if (!reduced) {
        D.t += dt;
        if (D.t >= CYCLE) nextAuto();
      }
      updateOrbit(dt, reduced, time);
      placeCamera();
      apply(time);
    },
    resize,
    setTheme,
    onTap() {
      // first tap: the outcome after the one on screen; then a fixed cycle independent of auto-play
      D.tapIdx = D.tapIdx < 0 ? TAP_ORDER.indexOf(D.outcome) + 1 : D.tapIdx + 1;
      startDelivery(TAP_ORDER[D.tapIdx % TAP_ORDER.length], api.reducedMotion ? 0 : TAP_START);
    },
    onDrag(dx, dy, ev) {
      orbit.yaw += dx * 0.0065;
      orbit.elev = clamp(orbit.elev + dy * 0.003, -0.25, 0.4);
      // arrow keys step without coasting; pointer flicks coast, capped
      orbit.v = ev && ev.type === 'keydown' ? 0 : clamp(dx * 0.0065 * 60, -2.5, 2.5);
      orbit.idle = 0;
    },
    onDragEnd() { orbit.idle = 0; },
    onHover() {
      const hits = api.raycast(proxies, false);
      const hit = hits.length ? hits[0].object.userData : null;
      hoverCam = hit ? hit.cam : -1;
      api.setTooltip(hit ? hit.tip : null);
    },
    onLeave() {
      hoverCam = -1;
      api.setTooltip(null);
    },
  };
}
