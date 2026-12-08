/* ==========================================================
   alerter.js — ALERTER · on-device reminder app

   A phone receives chat notifications. The date phrase is
   highlighted, tokens flow into a small on-device model (an
   exploded SoC with a layered net), the net "prefills" and then
   decodes the answer token by token, and a reminder card pops
   off the screen into a floating REMINDERS column.

   Everything runs inside the phone: the status bar shows a
   slashed cloud + ON-DEVICE, and radio pings from the handset's
   top corner die at a dashed boundary ("x NO NETWORK").

   Tap / Enter: next message (fast-forwards one in flight).
   Drag: tilt the phone (yaw clamped to ±0.9 rad).
========================================================== */

import { THREE, clamp, lerp, damp, easeInOut, easeOut, FONT_MONO, FONT_DISPLAY } from './common.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

export const options = { fov: 30, near: 0.1, far: 60 };

const PI = Math.PI;

/* ---------- demo clock + real date maths ---------- */

// Fixed demo "now": Monday 7 December 2026, 09:41. Every card is resolved from this.
const NOW = new Date(2026, 11, 7, 9, 41);
const WD_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WD_RE = /\b(sun|mon|tue|wed|thu|fri|sat)(?:day|s|sday|nesday|rs|rsday|urday)?\b/;
const WD = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const pad2 = (n) => String(n).padStart(2, '0');

/** Tiny rule-based stand-in for what the model returns: phrase -> Date, relative to `now`. */
function resolveWhen(phrase, now = NOW) {
  const p = phrase.toLowerCase();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let part = '';
  if (/\btomorrow\b/.test(p)) d.setDate(d.getDate() + 1);
  else if (/\btonight\b/.test(p)) part = 'night';
  else if (!/\btoday\b/.test(p)) {
    const wd = WD_RE.exec(p);
    const nth = /\b(\d{1,2})(?:st|nd|rd|th)\b/.exec(p);
    if (wd) {
      // Weekday names resolve to the first such day strictly AFTER today.
      // Convention for "next <weekday>": said on Monday 7 Dec, "next friday" means the
      // coming Friday, 11 Dec (not Fri 18). Bare names work the same ("sat" -> Sat 12 Dec).
      const delta = ((WD_KEYS.indexOf(wd[1]) - d.getDay() + 7) % 7) || 7;
      d.setDate(d.getDate() + delta);
    } else if (nth) {
      // "the 14th": this month if it is still ahead, otherwise next month.
      const n = +nth[1];
      if (n < d.getDate()) d.setMonth(d.getMonth() + 1, n);
      else d.setDate(n);
    }
  }
  if (!part) {
    part = /evening/.test(p) ? 'evening' : /night/.test(p) ? 'night'
      : /afternoon/.test(p) ? 'afternoon' : /morning/.test(p) ? 'morning' : '';
  }
  const tm = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/.exec(p.replace(/\b\d{1,2}(?:st|nd|rd|th)\b/g, ''));
  let h;
  let min = 0;
  if (tm) {
    h = +tm[1];
    min = tm[2] ? +tm[2] : 0;
    const mer = tm[3];
    if (mer === 'pm' && h < 12) h += 12;
    else if (mer === 'am' && h === 12) h = 0;
    else if (!mer) {
      // Context: "night 9:30" -> 21:30. With no context, 1-7 o'clock means pm, 8-11 means am.
      if (part === 'evening' || part === 'night' || part === 'afternoon') { if (h < 12) h += 12; }
      else if (part !== 'morning' && h >= 1 && h <= 7) h += 12;
    }
  } else {
    h = { morning: 9, afternoon: 15, evening: 18, night: 21 }[part] ?? 9;
  }
  d.setHours(h, min, 0, 0);
  return d;
}

const MESSAGES = [
  { from: 'Lab Group', pre: 'lab record due', phrase: 'tomorrow evening', post: '', title: 'Lab record due' },
  { from: 'Team', pre: 'team meet', phrase: 'next friday 5pm', post: '?', title: 'Team meet' },
  { from: 'Amma', pre: 'dentist appt', phrase: 'on the 14th at 11', post: '', title: 'Dentist appt' },
  { from: 'Rahul', pre: 'movie', phrase: 'sat night 9:30', post: '?', title: 'Movie night' },
  { from: 'Team', pre: 'sprint review moved to', phrase: 'wed 10am', post: '', title: 'Sprint review' },
  { from: 'Rahul', pre: 'call me', phrase: 'tonight at 8', post: '', title: 'Call Rahul' },
].map((m) => {
  const d = resolveWhen(m.phrase);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const iso = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return {
    ...m,
    wd: WD[d.getDay()], day: String(d.getDate()), mon: MON[d.getMonth()], time, iso,
    label: `${WD[d.getDay()]} ${d.getDate()} ${MON[d.getMonth()]}`,
    // what the model "decodes", one token per pulse
    out: [iso.slice(0, 4), iso.slice(4, 7), iso.slice(7), ' ' + time.slice(0, 2), time.slice(2)],
  };
});

/* ---------- dimensions ---------- */

const PW = 0.95, PH = 1.95, PD = 0.085, PR = 0.12, PB = 0.014;  // phone body
const SW = 0.87, SH = 1.87, SR = 0.072;                          // screen
const SZ = PD / 2 + 0.0015;
const SCR_W = 600, SCR_H = 1290;                                 // screen canvas (same aspect as SW:SH)
const BAN_W = 540, BAN_H = 214;                                  // banner canvas
const BW = (SW * BAN_W) / SCR_W, BH = (SH * BAN_H) / SCR_H;
const SLOT_TOP = 372, SLOT_STEP = 236;
const pxY = (py) => (0.5 - py / SCR_H) * SH;
const bannerY = (cur) => pxY(SLOT_TOP + BAN_H / 2 + cur * SLOT_STEP);

const CARD_W = 1.0, CARD_H = 0.3, CARD_D = 0.022, CARD_STEP = 0.375, CARD_TOP = -0.13;
const CHIP = 0.82, CHIP_T = 0.05, NET_Z = CHIP_T / 2 + 0.004;
const LAYERS = [4, 6, 6, 3];

const BASE_YAW = 0.24, BASE_PITCH = -0.07, COL_YAW = -0.2;
const YAW_LIM = 0.9;

// one message, in seconds from its arrival
const T = {
  hl: 0.5, hlDur: 0.45,
  tokIn: 0.7, tokN: 12, tokStagger: 0.04, tokDur: 0.62,
  pre: 1.25,
  dec: 1.85, decStep: 0.17, outDur: 0.5,
  cardDur: 0.95, dwell: 1.45,
};
T.card = T.dec + 4 * T.decStep + 0.1 + T.outDur + 0.02; // after the last output token lands
T.end = T.card + T.cardDur;

/* ---------- small helpers ---------- */

function roundedRectPts(w, h, r, seg = 8) {
  const pts = [];
  const hw = w / 2, hh = h / 2;
  const cs = [[hw - r, hh - r, 0], [-hw + r, hh - r, PI / 2], [-hw + r, -hh + r, PI], [hw - r, -hh + r, 1.5 * PI]];
  for (const [cx, cy, a0] of cs) {
    for (let i = 0; i <= seg; i++) {
      const a = a0 + (i / seg) * (PI / 2);
      pts.push(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    }
  }
  return pts;
}
function pushLoop(out, pts, z, ox = 0, oy = 0) {
  const n = pts.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    out.push(pts[i * 2] + ox, pts[i * 2 + 1] + oy, z, pts[j * 2] + ox, pts[j * 2 + 1] + oy, z);
  }
}
function pushBox(out, cx, cy, cz, w, h, d) {
  const x = [cx - w / 2, cx + w / 2], y = [cy - h / 2, cy + h / 2], z = [cz - d / 2, cz + d / 2];
  for (const a of y) for (const b of z) out.push(x[0], a, b, x[1], a, b);
  for (const a of x) for (const b of z) out.push(a, y[0], b, a, y[1], b);
  for (const a of x) for (const b of y) out.push(a, b, z[0], a, b, z[1]);
}
function segGeo(arr) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
  return g;
}
function roundedRectShape(w, h, r) {
  const s = new THREE.Shape();
  const x = -w / 2, y = -h / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y); s.absarc(x + w - r, y + r, r, -PI / 2, 0, false);
  s.lineTo(x + w, y + h - r); s.absarc(x + w - r, y + h - r, r, 0, PI / 2, false);
  s.lineTo(x + r, y + h); s.absarc(x + r, y + h - r, r, PI / 2, PI, false);
  s.lineTo(x, y + r); s.absarc(x + r, y + r, r, PI, 1.5 * PI, false);
  return s;
}
function rrect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}
function cloudSlash(ctx, cx, cy, s, color, knock) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(s, s);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(-9, 8);
  ctx.arc(-9, 2, 6, PI * 0.5, PI * 1.35);
  ctx.arc(0, -3, 8.5, PI * 1.1, PI * 1.95);
  ctx.arc(9, 2.5, 5.5, PI * 1.55, PI * 0.5);
  ctx.closePath();
  ctx.stroke();
  ctx.strokeStyle = knock;
  ctx.lineWidth = 5.5;
  ctx.beginPath(); ctx.moveTo(-12, -11); ctx.lineTo(12, 12); ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.2;
  ctx.beginPath(); ctx.moveTo(-12, -11); ctx.lineTo(12, 12); ctx.stroke();
  ctx.restore();
}
function check(ctx, x, y, s, color, lw = 3) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(x - 0.5 * s, y);
  ctx.lineTo(x - 0.15 * s, y + 0.35 * s);
  ctx.lineTo(x + 0.5 * s, y - 0.4 * s);
  ctx.stroke();
  ctx.restore();
}
/** Wrap "pre + [phrase+post]" into lines; the phrase never breaks. */
function wrapMessage(ctx, m, maxW) {
  const units = m.pre.split(' ').filter(Boolean).map((t) => ({ t, ph: false }));
  units.push({ t: m.phrase, ph: true, post: m.post });
  const sp = ctx.measureText(' ').width;
  const lines = [];
  let cur = [];
  let w = 0;
  for (const u of units) {
    const uw = ctx.measureText(u.t + (u.post || '')).width;
    if (cur.length && w + sp + uw > maxW) { lines.push(cur); cur = []; w = 0; }
    w += (cur.length ? sp : 0) + uw;
    cur.push(u);
  }
  if (cur.length) lines.push(cur);
  return lines;
}

/* ========================================================== */

export default function create(api) {
  const { scene, camera, renderer } = api;
  let pal = api.palette;
  let reduced = api.reducedMotion;
  let disposed = false;
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

  const C = {
    fg: new THREE.Color(), dim: new THREE.Color(), mid: new THREE.Color(),
    accent: new THREE.Color(), tmp: new THREE.Color(),
  };
  const syncColors = () => {
    C.fg.setHex(pal.fg); C.dim.setHex(pal.dim); C.mid.setHex(pal.mid); C.accent.setHex(pal.accent);
  };
  syncColors();

  const screenBg = () => (pal.dark ? '#070707' : '#ffffff');
  const bannerBg = () => (pal.dark ? '#151515' : '#f3f3f3');

  /** fillText plus, in light mode, a hairline stroke in the same colour: mip filtering happens in
   *  linear space, which thins dark-on-light text far more than light-on-dark. */
  function ink(ctx, s, x, y, lw = 1.4) {
    ctx.fillText(s, x, y);
    if (pal.dark) return;
    ctx.lineWidth = lw;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = ctx.fillStyle;
    ctx.strokeText(s, x, y);
  }

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = aniso;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    return { c, ctx, tex, w, h };
  }
  /** Transparent text plate: premultiplied upload keeps mip-mapped light text from going grey. */
  function premulMaterial(tex) {
    tex.premultiplyAlpha = true;
    return new THREE.MeshBasicMaterial({
      map: tex, transparent: true, depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
  }

  /* ---------- rig ---------- */
  const root = new THREE.Group();
  scene.add(root);
  const phoneRig = new THREE.Group();
  root.add(phoneRig);
  const phone = new THREE.Group();
  phoneRig.add(phone);
  const chipRig = new THREE.Group();
  phoneRig.add(chipRig);
  const column = new THREE.Group();
  root.add(column);

  const planeGeo = new THREE.PlaneGeometry(1, 1);

  /* ---------- phone ---------- */
  const bodyMat = new THREE.MeshBasicMaterial({
    color: pal.faint, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  const bodyGeo = new THREE.ExtrudeGeometry(roundedRectShape(PW - 2 * PB, PH - 2 * PB, PR - PB), {
    depth: PD - 2 * PB, bevelEnabled: true, bevelThickness: PB, bevelSize: PB, bevelSegments: 2, curveSegments: 8,
  });
  bodyGeo.translate(0, 0, -(PD - 2 * PB) / 2);
  const body = new THREE.Mesh(bodyGeo, bodyMat);
  phone.add(body);

  // side keys (left side faces the viewer at the resting pose)
  const keyGeoA = new RoundedBoxGeometry(0.022, 0.3, 0.036, 2, 0.009);
  const keyGeoB = new RoundedBoxGeometry(0.022, 0.16, 0.036, 2, 0.009);
  const keyA = new THREE.Mesh(keyGeoA, bodyMat);
  keyA.position.set(-PW / 2 - 0.006, 0.42, 0);
  const keyB = new THREE.Mesh(keyGeoB, bodyMat);
  keyB.position.set(-PW / 2 - 0.006, 0.07, 0);
  phone.add(keyA, keyB);

  const lineMat = new THREE.LineBasicMaterial({ color: pal.fg });
  const dimMat = new THREE.LineBasicMaterial({ color: pal.dim });
  const midMat = new THREE.LineBasicMaterial({ color: pal.mid });

  {
    const s = [];
    const outer = roundedRectPts(PW, PH, PR, 8);
    const rim = roundedRectPts(PW - 2 * PB, PH - 2 * PB, PR - PB, 8);
    pushLoop(s, outer, PD / 2 - PB);
    pushLoop(s, outer, -(PD / 2 - PB));
    pushLoop(s, rim, PD / 2);
    // silhouette ties at the four corner apexes
    for (const [sx, sy] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) {
      const x = sx * (PW / 2 - PR + PR * Math.SQRT1_2), y = sy * (PH / 2 - PR + PR * Math.SQRT1_2);
      s.push(x, y, PD / 2 - PB, x, y, -(PD / 2 - PB));
    }
    pushBox(s, -PW / 2 - 0.006, 0.42, 0, 0.022, 0.3, 0.036);
    pushBox(s, -PW / 2 - 0.006, 0.07, 0, 0.022, 0.16, 0.036);
    phone.add(new THREE.LineSegments(segGeo(s), lineMat));
    const d = [];
    pushLoop(d, roundedRectPts(SW, SH, SR, 8), SZ + 0.0004);
    phone.add(new THREE.LineSegments(segGeo(d), midMat));
  }

  // screen: one crisp canvas, redrawn only on theme change
  const scr = makeCanvas(SCR_W, SCR_H);
  const screenGeo = new THREE.ShapeGeometry(roundedRectShape(SW, SH, SR), 10);
  {
    const pos = screenGeo.attributes.position;
    const uv = screenGeo.attributes.uv;
    for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / SW + 0.5, pos.getY(i) / SH + 0.5);
  }
  const screenMat = new THREE.MeshBasicMaterial({ map: scr.tex });
  const screen = new THREE.Mesh(screenGeo, screenMat);
  screen.position.z = SZ;
  phone.add(screen);

  function drawScreen() {
    const { ctx } = scr;
    const W = SCR_W, H = SCR_H;
    const bg = screenBg();
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    // blueprint dot grid
    ctx.fillStyle = pal.css.faint;
    for (let y = 120; y < H - 40; y += 30) for (let x = 30; x < W; x += 30) ctx.fillRect(x - 1.5, y - 1.5, 3, 3);

    ctx.textBaseline = 'middle';
    // status bar
    ctx.fillStyle = pal.css.fg;
    ctx.textAlign = 'left';
    ctx.font = `700 30px ${FONT_MONO}`;
    ink(ctx, 'MON 7 DEC', 36, 55);
    // punch-hole camera
    ctx.beginPath();
    ctx.arc(W / 2, 54, 15, 0, PI * 2);
    ctx.fillStyle = '#000';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = pal.css.mid;
    ctx.stroke();
    // offline glyph + ON-DEVICE
    ctx.textAlign = 'right';
    ctx.font = `700 27px ${FONT_MONO}`;
    ctx.fillStyle = pal.css.fg;
    ink(ctx, 'ON-DEVICE', W - 32, 56);
    const tw = ctx.measureText('ON-DEVICE').width;
    cloudSlash(ctx, W - 32 - tw - 32, 54, 1.25, pal.css.fg, bg);

    // lock-screen clock
    ctx.textAlign = 'center';
    ctx.fillStyle = pal.css.fg;
    ctx.font = `400 200px ${FONT_DISPLAY}`;
    ctx.fillText('09:41', W / 2, 212);
    // listening line
    ctx.font = `700 22px ${FONT_MONO}`;
    if (ctx.letterSpacing !== undefined) ctx.letterSpacing = '3px';
    const lt = 'ALERTER · LISTENING';
    const lw = ctx.measureText(lt).width;
    ctx.fillStyle = pal.css.dim;
    ink(ctx, lt, W / 2 + 12, 318);
    if (ctx.letterSpacing !== undefined) ctx.letterSpacing = '0px';
    ctx.beginPath();
    ctx.arc(W / 2 - lw / 2 - 10, 318, 6, 0, PI * 2);
    ctx.fillStyle = pal.css.accent;
    ctx.fill();

    // lock-screen shortcuts + gesture bar
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = pal.css.mid;
    for (const x of [92, W - 92]) { ctx.beginPath(); ctx.arc(x, 1178, 38, 0, PI * 2); ctx.stroke(); }
    ctx.strokeStyle = pal.css.dim;
    rrect(ctx, 84, 1160, 16, 30, 4); ctx.stroke();                         // torch
    ctx.beginPath(); ctx.moveTo(84, 1170); ctx.lineTo(100, 1170); ctx.stroke();
    rrect(ctx, W - 108, 1166, 32, 24, 5); ctx.stroke();                     // camera
    ctx.beginPath(); ctx.arc(W - 92, 1178, 6.5, 0, PI * 2); ctx.stroke();
    rrect(ctx, W / 2 - 80, 1246, 160, 8, 4);
    ctx.fillStyle = pal.css.dim;
    ctx.fill();
    scr.tex.needsUpdate = true;
  }

  /* ---------- notification banners (own planes, redrawn on state change only) ---------- */
  const banners = [];
  for (let i = 0; i < 4; i++) {
    const cv = makeCanvas(BAN_W, BAN_H);
    const mat = new THREE.MeshBasicMaterial({ map: cv.tex, transparent: true, depthWrite: false, opacity: 0 });
    const mesh = new THREE.Mesh(planeGeo, mat);
    mesh.scale.set(BW, BH, 1);
    mesh.renderOrder = 2;
    mesh.visible = false;
    phone.add(mesh);
    banners.push({ ...cv, mat, mesh, msg: null, state: 'new', hl: 0, drawnHl: -1, slot: 9, cur: 9, ph: { x: 0, y: 0, w: 0 } });
  }

  function drawBanner(b) {
    const { ctx } = b;
    const m = b.msg;
    if (!m) return;
    const W = BAN_W, H = BAN_H;
    const active = b.state === 'active';
    const latest = active || b.state === 'done';
    ctx.clearRect(0, 0, W, H);
    rrect(ctx, 3, 3, W - 6, H - 6, 28);
    ctx.fillStyle = bannerBg();
    ctx.fill();
    ctx.lineWidth = active ? 3 : 2;
    ctx.strokeStyle = active ? pal.css.accent : pal.css.mid;
    ctx.stroke();

    // chat icon (generic, no branding)
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = pal.css.dim;
    rrect(ctx, 26, 24, 44, 44, 12); ctx.stroke();
    rrect(ctx, 36, 35, 24, 17, 5); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(41, 52); ctx.lineTo(39, 59); ctx.lineTo(47, 52); ctx.stroke();

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = pal.css.fg;
    ctx.font = `700 30px ${FONT_MONO}`;
    ink(ctx, m.from, 86, 47);

    // right tag
    ctx.textAlign = 'right';
    if (b.state === 'done' || b.state === 'old') {
      const col = b.state === 'done' ? pal.css.accent : pal.css.dim;
      ctx.font = `700 25px ${FONT_MONO}`;
      ctx.fillStyle = col;
      ink(ctx, m.label, W - 26, 47);
      const tw = ctx.measureText(m.label).width;
      check(ctx, W - 26 - tw - 22, 46, 20, col, 3.5);
    } else {
      ctx.font = `400 25px ${FONT_MONO}`;
      ctx.fillStyle = pal.css.dim;
      ink(ctx, 'now', W - 26, 47);
    }

    // message body, phrase kept on one line
    ctx.textAlign = 'left';
    ctx.font = `400 40px ${FONT_MONO}`;
    const lines = wrapMessage(ctx, m, W - 52);
    const sp = ctx.measureText(' ').width;
    const y0 = lines.length > 1 ? 110 : 128;
    lines.forEach((line, li) => {
      let x = 26;
      const y = y0 + li * 50;
      for (const u of line) {
        if (u.ph) {
          const pw = ctx.measureText(u.t).width;
          b.ph.x = x; b.ph.y = y; b.ph.w = pw;
          const hl = latest ? b.hl : 0;
          if (b.state === 'old') {
            ctx.fillStyle = pal.css.fg;
            ink(ctx, u.t, x, y);
            ctx.fillRect(x, y + 22, pw, 2);
          } else {
            ctx.fillStyle = pal.css.sub;
            ink(ctx, u.t, x, y);
            if (hl > 0) {
              const hw = pw * hl;
              ctx.save();
              ctx.globalAlpha = pal.dark ? 0.2 : 0.14;
              ctx.fillStyle = pal.css.accent;
              ctx.fillRect(x - 4, y - 25, hw + 8, 50);
              ctx.restore();
              ctx.save();
              ctx.beginPath();
              ctx.rect(x - 4, y - 30, hw + 4, 60);
              ctx.clip();
              ctx.fillStyle = pal.css.accent;
              ctx.font = `700 40px ${FONT_MONO}`;
              ink(ctx, u.t, x, y);
              ctx.restore();
              ctx.fillStyle = pal.css.accent;
              ctx.fillRect(x, y + 23, hw, 3);
            }
          }
          x += pw;
          if (u.post) {
            ctx.fillStyle = pal.css.sub;
            ink(ctx, u.post, x, y);
            x += ctx.measureText(u.post).width;
          }
          x += sp;
        } else {
          ctx.fillStyle = pal.css.sub;
          ink(ctx, u.t, x, y);
          x += ctx.measureText(u.t).width + sp;
        }
      }
    });
    b.drawnHl = b.hl;
    b.tex.needsUpdate = true;
  }

  // phone-local anchor points on a banner
  function bannerPhrase(b, out, jx = 0) {
    const x = b.ph.x + b.ph.w * (0.5 + jx * 0.45);
    out.set((x / BAN_W - 0.5) * BW, bannerY(b.cur) + (0.5 - b.ph.y / BAN_H) * BH, SZ + 0.01);
    return out;
  }
  function bannerTag(b, out) {
    out.set((440 / BAN_W - 0.5) * BW, bannerY(b.cur) + (0.5 - 47 / BAN_H) * BH, SZ + 0.01);
    return out;
  }

  /* ---------- on-device model: exploded SoC + layered net ---------- */
  const chipFillMat = new THREE.MeshBasicMaterial({
    color: pal.faint, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  const chipBody = new THREE.Mesh(new THREE.BoxGeometry(CHIP, CHIP, CHIP_T), chipFillMat);
  chipRig.add(chipBody);
  {
    const s = [];
    pushBox(s, 0, 0, 0, CHIP, CHIP, CHIP_T);
    chipRig.add(new THREE.LineSegments(segGeo(s), lineMat));
    const d = [];
    const h = CHIP / 2;
    for (let i = 0; i < 7; i++) {
      const t = -0.3 + i * 0.1;
      const z = -CHIP_T / 2 + 0.006;
      d.push(h, t, z, h + 0.055, t, z, -h, t, z, -h - 0.055, t, z, t, h, z, t, h + 0.055, z, t, -h, z, t, -h - 0.055, z);
    }
    pushLoop(d, roundedRectPts(0.64, 0.64, 0.02, 2), CHIP_T / 2 + 0.001);
    // pin-1 mark
    const pr = 0.018;
    for (let i = 0; i < 12; i++) {
      const a0 = (i / 12) * PI * 2, a1 = ((i + 1) / 12) * PI * 2;
      d.push(-0.36 + Math.cos(a0) * pr, 0.36 + Math.sin(a0) * pr, CHIP_T / 2 + 0.001,
        -0.36 + Math.cos(a1) * pr, 0.36 + Math.sin(a1) * pr, CHIP_T / 2 + 0.001);
    }
    chipRig.add(new THREE.LineSegments(segGeo(d), dimMat));
  }

  // net nodes: top row receives tokens, bottom row emits the answer
  const nodes = [];
  const layerStart = [];
  {
    const ys = [0.21, 0.07, -0.07, -0.21];
    LAYERS.forEach((n, l) => {
      layerStart.push(nodes.length);
      const spread = n > 1 ? 0.46 / (n - 1) : 0;
      for (let i = 0; i < n; i++) nodes.push({ x: (i - (n - 1) / 2) * spread, y: ys[l], l, b: 0 });
    });
  }
  const edgeMats = [];
  const edgeB = [0, 0, 0];
  for (let l = 0; l < LAYERS.length - 1; l++) {
    const s = [];
    for (let i = 0; i < LAYERS[l]; i++) {
      for (let j = 0; j < LAYERS[l + 1]; j++) {
        const a = nodes[layerStart[l] + i], b = nodes[layerStart[l + 1] + j];
        s.push(a.x, a.y, NET_Z, b.x, b.y, NET_Z);
      }
    }
    const m = new THREE.LineBasicMaterial({ color: pal.mid, transparent: true, opacity: 0.8 });
    edgeMats.push(m);
    chipRig.add(new THREE.LineSegments(segGeo(s), m));
  }
  const nodeMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const nodeMesh = new THREE.InstancedMesh(new THREE.CircleGeometry(0.026, 16), nodeMat, nodes.length);
  {
    const m4 = new THREE.Matrix4();
    nodes.forEach((n, i) => {
      m4.makeTranslation(n.x, n.y, NET_Z + 0.002);
      nodeMesh.setMatrixAt(i, m4);
      nodeMesh.setColorAt(i, C.dim);
    });
  }
  chipRig.add(nodeMesh);
  let netDirty = true;

  // label + typed model output under the chip
  const lbl = makeCanvas(560, 124);
  const lblMat = premulMaterial(lbl.tex);
  const lblMesh = new THREE.Mesh(planeGeo, lblMat);
  const LBL_WW = 1.0;
  lblMesh.scale.set(LBL_WW, (LBL_WW * 124) / 560, 1);
  lblMesh.position.set(0, -CHIP / 2 - 0.18, 0);
  chipRig.add(lblMesh);
  const out = { full: '', typed: '', cursor: false };
  function drawChipLabel() {
    const { ctx } = lbl;
    const W = 560;
    ctx.clearRect(0, 0, W, 124);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.font = `700 30px ${FONT_MONO}`;
    if (ctx.letterSpacing !== undefined) ctx.letterSpacing = '5px';
    ctx.fillStyle = pal.css.fg;
    ink(ctx, 'ON-DEVICE LLM', W / 2 + 2, 30);
    if (ctx.letterSpacing !== undefined) ctx.letterSpacing = '0px';
    ctx.font = `700 32px ${FONT_MONO}`;
    const full = '› ' + (out.full || '0000-00-00 00:00');
    const fw = ctx.measureText(full).width;
    const x0 = (W - fw) / 2;
    ctx.textAlign = 'left';
    ctx.fillStyle = pal.css.mid;
    if (!out.full) ink(ctx, '› waiting', x0, 88);
    else {
      const typed = '› ' + out.typed;
      ctx.fillStyle = pal.css.accent;
      ink(ctx, typed, x0, 88);
      if (out.cursor) {
        const tw = ctx.measureText(typed).width;
        ctx.fillRect(x0 + tw + 3, 72, 15, 32);
      }
    }
    lbl.tex.needsUpdate = true;
  }

  // exploded-view leader lines from the chip back to the handset (rebuilt on resize)
  const leaderMat = new THREE.LineDashedMaterial({ color: pal.dim, dashSize: 0.035, gapSize: 0.03 });
  const leaderGeo = new THREE.BufferGeometry();
  leaderGeo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(12), 3));
  const leader = new THREE.LineSegments(leaderGeo, leaderMat);
  chipRig.add(leader);

  /* ---------- tokens ---------- */
  const TOK_N = 24;
  const tokMat = new THREE.MeshBasicMaterial({ color: pal.accent });
  const TRAIL = 3; // head + 2 fading ghosts per token, same draw call
  const TRAIL_LAG = [0, 0.055, 0.11], TRAIL_SC = [1, 0.62, 0.36];
  const tokMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.03, 0.03, 0.03), tokMat, TOK_N * TRAIL);
  tokMesh.frustumCulled = false;
  phoneRig.add(tokMesh);
  const toks = Array.from({ length: TOK_N }, () => ({ on: false, kind: 0, t0: 0, dur: 1, node: 0, jx: 0, jy: 0, b: null, hit: false }));
  const zeroM = new THREE.Matrix4().makeScale(0, 0, 0);
  for (let i = 0; i < TOK_N * TRAIL; i++) tokMesh.setMatrixAt(i, zeroM);
  let tokDirty = false;

  /* ---------- radio pings blocked at a dashed boundary off the top-right corner ---------- */
  // Emitter sits at the phone's top-right shoulder and points up-right, clear of the status chip.
  const PING_R = 0.25;
  const PING_TILT = -0.62;
  const pingRig = new THREE.Group();
  pingRig.position.set(PW / 2 - 0.17, PH / 2 + 0.015, 0);
  pingRig.rotation.z = PING_TILT;
  phone.add(pingRig);
  const wallMat = new THREE.LineDashedMaterial({ color: pal.dim, dashSize: 0.03, gapSize: 0.025, transparent: true, opacity: 0.9 });
  {
    const s = [];
    const n = 24;
    for (let i = 0; i < n; i++) {
      const a0 = PI * (0.22 + (0.56 * i) / n), a1 = PI * (0.22 + (0.56 * (i + 1)) / n);
      s.push(Math.cos(a0) * PING_R, Math.sin(a0) * PING_R, 0, Math.cos(a1) * PING_R, Math.sin(a1) * PING_R, 0);
    }
    const wall = new THREE.LineSegments(segGeo(s), wallMat);
    wall.computeLineDistances();
    pingRig.add(wall);
  }
  const pingGeo = (() => {
    const s = [];
    const n = 16;
    for (let i = 0; i < n; i++) {
      const a0 = PI * (0.3 + (0.4 * i) / n), a1 = PI * (0.3 + (0.4 * (i + 1)) / n);
      s.push(Math.cos(a0), Math.sin(a0), 0, Math.cos(a1), Math.sin(a1), 0);
    }
    return segGeo(s);
  })();
  const pings = [];
  for (let i = 0; i < 3; i++) {
    const m = new THREE.LineBasicMaterial({ color: pal.dim, transparent: true, opacity: 0 });
    const l = new THREE.LineSegments(pingGeo, m);
    l.visible = false;
    pingRig.add(l);
    pings.push({ l, m });
  }
  // the little "x" where pings die (kept upright)
  const xMat = new THREE.LineBasicMaterial({ color: pal.fg, transparent: true, opacity: 0 });
  const xPos = new THREE.Vector3(
    pingRig.position.x - Math.sin(PING_TILT) * PING_R,
    pingRig.position.y + Math.cos(PING_TILT) * PING_R,
    0,
  );
  {
    const k = 0.032;
    const x = new THREE.LineSegments(segGeo([-k, -k, 0, k, k, 0, -k, k, 0, k, -k, 0]), xMat);
    x.position.copy(xPos);
    x.visible = false;
    phone.add(x);
    xMat.userData.obj = x;
  }
  // "NO NETWORK" tag that flashes with the x
  const netTag = makeCanvas(256, 48);
  const netTagMat = premulMaterial(netTag.tex);
  const netTagMesh = new THREE.Mesh(planeGeo, netTagMat);
  const NET_TAG_H = 0.092;
  netTagMesh.scale.set((NET_TAG_H * 256) / 48, NET_TAG_H, 1);
  netTagMesh.position.set(xPos.x + 0.05 + (NET_TAG_H * 256) / 48 / 2, xPos.y, 0);
  netTagMesh.visible = false;
  phone.add(netTagMesh);
  function drawNetTag() {
    const { ctx } = netTag;
    ctx.clearRect(0, 0, 256, 48);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = `700 26px ${FONT_MONO}`;
    if (ctx.letterSpacing !== undefined) ctx.letterSpacing = '2px';
    ctx.fillStyle = pal.css.fg;
    ink(ctx, 'NO NETWORK', 4, 25);
    if (ctx.letterSpacing !== undefined) ctx.letterSpacing = '0px';
    netTag.tex.needsUpdate = true;
  }
  let pingT0 = -9;
  function firePings() { pingT0 = time; }

  /* ---------- reminders column ---------- */
  const head = makeCanvas(600, 88);
  const headMat = premulMaterial(head.tex);
  const headMesh = new THREE.Mesh(planeGeo, headMat);
  headMesh.scale.set(CARD_W, (CARD_W * 88) / 600, 1);
  headMesh.position.set(0, 0.11, 0);
  column.add(headMesh);
  function drawHead() {
    const { ctx } = head;
    ctx.clearRect(0, 0, 600, 88);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = pal.css.fg;
    ctx.font = `400 64px ${FONT_DISPLAY}`;
    if (ctx.letterSpacing !== undefined) ctx.letterSpacing = '4px';
    ink(ctx, 'REMINDERS', 2, 40);
    if (ctx.letterSpacing !== undefined) ctx.letterSpacing = '0px';
    ctx.textAlign = 'right';
    ctx.fillStyle = pal.css.dim;
    ctx.font = `700 30px ${FONT_MONO}`;
    ink(ctx, 'DEC 2026', 598, 44);
    ctx.fillStyle = pal.css.mid;
    ctx.fillRect(0, 84, 600, 3);
    head.tex.needsUpdate = true;
  }
  {
    const s = [];
    const x = -CARD_W / 2 - 0.07;
    const yTop = 0.03, yBot = CARD_TOP - 2 * CARD_STEP - CARD_H / 2;
    s.push(x, yTop, 0, x, yBot, 0);
    for (let i = 0; i < 3; i++) {
      const y = CARD_TOP - i * CARD_STEP;
      s.push(x - 0.025, y, 0, x + 0.025, y, 0);
    }
    column.add(new THREE.LineSegments(segGeo(s), midMat));
  }

  const cardBoxGeo = new THREE.BoxGeometry(CARD_W, CARD_H, CARD_D);
  const cardEdgeGeo = (() => { const s = []; pushBox(s, 0, 0, 0, CARD_W, CARD_H, CARD_D); return segGeo(s); })();
  const cards = [];
  for (let i = 0; i < 4; i++) {
    const cv = makeCanvas(600, 180);
    const group = new THREE.Group();
    const fillMat = new THREE.MeshBasicMaterial({
      color: pal.faint, transparent: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    });
    const fill = new THREE.Mesh(cardBoxGeo, fillMat);
    fill.renderOrder = 3;
    const edgeMat = new THREE.LineBasicMaterial({ color: pal.fg, transparent: true });
    const edge = new THREE.LineSegments(cardEdgeGeo, edgeMat);
    edge.renderOrder = 5;
    const faceMat = new THREE.MeshBasicMaterial({ map: cv.tex, transparent: true });
    const face = new THREE.Mesh(planeGeo, faceMat);
    face.scale.set(CARD_W - 0.006, CARD_H - 0.006, 1);
    face.position.z = CARD_D / 2 + 0.001;
    face.renderOrder = 4;
    group.add(fill, edge, face);
    group.visible = false;
    column.add(group);
    const card = { ...cv, group, fill, fillMat, edgeMat, faceMat, msg: null, slot: 9, cur: 9, fresh: 0, flight: null, pop: 1, op: 0 };
    fill.userData.card = card;
    cards.push(card);
  }

  function drawCard(cd) {
    const { ctx } = cd;
    const m = cd.msg;
    if (!m) return;
    const W = 600, H = 180;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = pal.css.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillStyle = pal.css.dim;
    ctx.font = `700 27px ${FONT_MONO}`;
    ink(ctx, m.wd, 76, 34);
    ctx.fillStyle = pal.css.fg;
    ctx.font = `400 92px ${FONT_DISPLAY}`;
    ink(ctx, m.day, 76, 98);
    ctx.fillStyle = pal.css.dim;
    ctx.font = `700 25px ${FONT_MONO}`;
    ink(ctx, m.mon, 76, 152);
    ctx.fillStyle = pal.css.mid;
    ctx.fillRect(150, 22, 2, H - 44);

    ctx.textAlign = 'left';
    ctx.fillStyle = pal.css.fg;
    ctx.font = `400 64px ${FONT_DISPLAY}`;
    ink(ctx, m.time, 178, 58);
    ctx.font = `700 32px ${FONT_MONO}`;
    ink(ctx, m.title, 178, 116);
    ctx.fillStyle = pal.css.dim;
    ctx.font = `400 26px ${FONT_MONO}`;
    ink(ctx, `from ${m.from}`, 178, 152);
    // bell
    ctx.save();
    ctx.translate(W - 44, 46);
    ctx.strokeStyle = pal.css.dim;
    ctx.lineWidth = 2.5;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(-12, 8);
    ctx.lineTo(-10, 5);
    ctx.quadraticCurveTo(-10, -12, 0, -13);
    ctx.quadraticCurveTo(10, -12, 10, 5);
    ctx.lineTo(12, 8);
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 12, 3.5, 0, PI); ctx.stroke();
    ctx.restore();
    cd.tex.needsUpdate = true;
  }

  /* ---------- layout ---------- */
  const L = { chip: new THREE.Vector3(-1.2, 0.2, -0.5), chipS: 1, col: new THREE.Vector3(1.4, 0.35, 0.05), colS: 1 };
  const camTarget = new THREE.Vector3();

  function layout(w, h) {
    const aspect = w / h;
    const k = clamp((aspect - 0.85) / (1.3 - 0.85), 0, 1);
    L.chip.set(lerp(-0.62, -0.98, k), lerp(0.5, 0.3, k), lerp(-0.75, -0.62, k));
    L.chipS = lerp(0.74, 0.95, k);
    L.col.set(lerp(0.98, 1.3, k), lerp(0.5, 0.38, k), lerp(0.16, 0.08, k));
    L.colS = lerp(0.64, 0.95, k);
    chipRig.scale.setScalar(L.chipS);
    // narrow stages tuck the chip behind the phone: keep its caption on the visible side
    lblMesh.position.x = lerp(-0.17, 0, k);
    column.scale.setScalar(L.colS);
    column.position.set(L.col.x, L.col.y, L.col.z);

    // leader lines: chip's right-hand corners -> the handset's back (in chip-local units)
    const p = leaderGeo.attributes.position;
    const s = L.chipS;
    const bx = (-PW / 2 + 0.16 - L.chip.x) / s, bz = (-PD / 2 - L.chip.z) / s;
    p.setXYZ(0, CHIP / 2, CHIP / 2, -CHIP_T / 2);
    p.setXYZ(1, bx, CHIP / 2 + (0.08 - 0) / s, bz);
    p.setXYZ(2, CHIP / 2, -CHIP / 2, -CHIP_T / 2);
    p.setXYZ(3, bx, -CHIP / 2 - 0.08 / s, bz);
    p.needsUpdate = true;
    leader.computeLineDistances();
    leaderGeo.computeBoundingSphere();

    // fit the camera to the composition
    const chipLeft = L.chip.x * Math.cos(BASE_YAW) + L.chip.z * Math.sin(BASE_YAW) - (CHIP / 2 + 0.08) * s;
    const left = Math.min(-PW / 2 - 0.04, chipLeft);
    const right = L.col.x + (CARD_W / 2 + 0.12) * L.colS;
    const top = PH / 2 + 0.27, bottom = -PH / 2 - 0.06;
    const halfW = (right - left) / 2, halfH = (top - bottom) / 2;
    const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
    const usableH = Math.max(0.6, 1 - 80 / h); // status chip + hint
    const dist = Math.max(halfH / usableH / tan, halfW / (tan * aspect * 0.97)) + 0.15;
    camTarget.set((left + right) / 2, (top + bottom) / 2 - 0.02, 0);
    camera.position.set(camTarget.x, camTarget.y + dist * 0.1, dist);
    camera.lookAt(camTarget);
  }

  /* ---------- state ---------- */
  let time = 0;
  let msgIdx = 0;
  let cyc = null;
  let autoTimer = 0.9;
  let lastStatus = '';
  let buzzT0 = -9;
  const tilt = { yaw: 0, pitch: 0, vYaw: 0, idle: 99, dragging: false };

  function say(text, tone = '') {
    const key = text + '|' + tone;
    if (key === lastStatus) return;
    lastStatus = key;
    api.setStatus(text, tone);
  }

  function startMessage() {
    const m = MESSAGES[msgIdx % MESSAGES.length];
    msgIdx++;
    let b = null;
    for (const x of banners) if (!b || x.slot > b.slot) b = x;
    for (const x of banners) {
      if (x === b || !x.msg) continue;
      if (x.slot === 0 && x.state !== 'old') { x.state = 'old'; drawBanner(x); }
      x.slot++;
    }
    b.msg = m;
    b.slot = 0;
    b.cur = reduced ? 0 : -0.45;
    b.state = 'new';
    b.hl = 0;
    drawBanner(b);
    out.full = m.out.join('');
    out.typed = '';
    out.cursor = true;
    drawChipLabel();
    cyc = { m, b, t: 0, stage: 0, k: 0 };
    buzzT0 = time;
    say(`NEW MESSAGE · ${m.from.toUpperCase()}`, '');
  }

  function launchCard(c, instant) {
    let cd = null;
    for (const x of cards) if (!cd || x.slot > cd.slot) cd = x;
    for (const x of cards) if (x !== cd && x.msg) { x.slot++; x.fresh = 0; }
    cd.msg = c.m;
    drawCard(cd);
    cd.slot = 0;
    cd.fresh = 1;
    if (instant) { cd.cur = 0; cd.flight = null; cd.pop = reduced ? 1 : 0; }
    else { cd.cur = 0; cd.flight = { t: 0, b: c.b }; cd.pop = 1; }
    c.card = cd;
  }

  function finishMessage(c) {
    const b = c.b;
    b.hl = 1;
    b.state = 'done';
    drawBanner(b);
    out.typed = out.full;
    out.cursor = false;
    drawChipLabel();
    for (const tk of toks) tk.on = false;
    for (let i = 0; i < TOK_N * TRAIL; i++) tokMesh.setMatrixAt(i, zeroM);
    tokMesh.instanceMatrix.needsUpdate = true;
    waves.length = 0;
    if (c.stage < 5) launchCard(c, true);
    else if (c.card) { c.card.flight = null; c.card.cur = 0; }
    say(`REMINDER SET · ${c.m.label} ${c.m.time}`, 'accent');
    cyc = null;
    autoTimer = T.dwell;
  }

  // net activation waves (prefill = one slow wave, decode = one fast wave per token)
  const waves = [];
  function addWave(speed) { if (waves.length < 8) waves.push({ t0: time, speed }); }

  function spawnTok(kind, delay, dur, node, b, jx, jy) {
    for (const tk of toks) {
      if (tk.on) continue;
      Object.assign(tk, { on: true, kind, t0: time + delay, dur, node, b, jx, jy, hit: false });
      return;
    }
  }

  function advance(dt) {
    const c = cyc;
    c.t += dt;
    const t = c.t;
    const b = c.b;
    if (c.stage === 0 && t >= T.hl) {
      c.stage = 1;
      b.state = 'active';
      drawBanner(b);
      say('PARSING ON-DEVICE…', 'accent');
      firePings();
    }
    if (c.stage >= 1 && b.hl < 1) {
      b.hl = easeOut(clamp((t - T.hl) / T.hlDur, 0, 1));
      if (b.hl >= 1 || b.hl - b.drawnHl > 0.14) drawBanner(b);
    }
    if (c.stage === 1 && t >= T.tokIn) {
      c.stage = 2;
      for (let i = 0; i < T.tokN; i++) {
        const node = layerStart[0] + (i % LAYERS[0]);
        spawnTok(0, i * T.tokStagger, T.tokDur + (i % 3) * 0.04, node, b, ((i * 7) % 11) / 5 - 1, ((i * 5) % 7) / 3 - 1);
      }
    }
    if (c.stage === 2 && t >= T.pre) { c.stage = 3; addWave(5.5); }
    if (c.stage === 3 && t >= T.dec) {
      c.stage = 4;
      c.k = 0;
      say(`RESOLVING “${c.m.phrase.toUpperCase()}”…`, 'accent');
    }
    if (c.stage === 4) {
      while (c.k < c.m.out.length && t >= T.dec + c.k * T.decStep) {
        addWave(26);
        const node = layerStart[3] + (c.k % LAYERS[3]);
        spawnTok(1, 0.1, T.outDur, node, b, 0, (c.k % 3) - 1);
        out.typed += c.m.out[c.k];
        c.k++;
        if (c.k === c.m.out.length) out.cursor = false;
        drawChipLabel();
      }
      if (t >= T.card) {
        c.stage = 5;
        b.state = 'done';
        drawBanner(b);
        launchCard(c, false);
        say('CREATING REMINDER…', 'accent');
      }
    }
    if (c.stage === 5 && t >= T.end) {
      say(`REMINDER SET · ${c.m.label} ${c.m.time}`, 'accent');
      cyc = null;
      autoTimer = T.dwell;
    }
  }

  /* ---------- per-frame pieces ---------- */
  const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3(), vP = new THREE.Vector3();
  const qI = new THREE.Quaternion();
  const sV = new THREE.Vector3();
  const m4 = new THREE.Matrix4();
  const eul = new THREE.Euler();

  function nodeLocal(i, outV) {
    const n = nodes[i];
    const s = chipRig.scale.x;
    return outV.set(chipRig.position.x + n.x * s, chipRig.position.y + n.y * s, chipRig.position.z + (NET_Z + 0.004) * s);
  }
  function bez(a, c, b, u, o) {
    const iu = 1 - u;
    return o.set(
      iu * iu * a.x + 2 * iu * u * c.x + u * u * b.x,
      iu * iu * a.y + 2 * iu * u * c.y + u * u * b.y,
      iu * iu * a.z + 2 * iu * u * c.z + u * u * b.z,
    );
  }

  function updateTokens() {
    let any = false;
    for (let i = 0; i < TOK_N; i++) {
      const tk = toks[i];
      if (!tk.on) continue;
      any = true;
      const u0 = (time - tk.t0) / tk.dur;
      if (u0 >= 1 + TRAIL_LAG[TRAIL - 1]) {
        tk.on = false;
        for (let j = 0; j < TRAIL; j++) tokMesh.setMatrixAt(i * TRAIL + j, zeroM);
        continue;
      }
      if (u0 >= 1 && !tk.hit) {
        tk.hit = true;
        if (tk.kind === 0) nodes[tk.node].b = 1;
        netDirty = true;
      }
      if (tk.kind === 0) {
        bannerPhrase(tk.b, vA, tk.jx);
        nodeLocal(tk.node, vB);
        vC.set(lerp(vA.x, vB.x, 0.55), Math.max(vA.y, vB.y) + 0.28 + tk.jy * 0.06, Math.max(vA.z, vB.z) + 0.5 + tk.jy * 0.05);
      } else {
        nodeLocal(tk.node, vA);
        bannerTag(tk.b, vB);
        vC.set(lerp(vA.x, vB.x, 0.5), Math.min(vA.y, vB.y) - 0.12 + tk.jy * 0.05, Math.max(vA.z, vB.z) + 0.45);
      }
      for (let j = 0; j < TRAIL; j++) {
        const u = u0 - TRAIL_LAG[j];
        if (u < 0 || u >= 1) { tokMesh.setMatrixAt(i * TRAIL + j, zeroM); continue; }
        bez(vA, vC, vB, easeInOut(u), vP);
        const sc = (Math.sin(PI * Math.min(1, u * 1.08)) * 1.05 + 0.12) * TRAIL_SC[j];
        eul.set(u * 3.1, u * 4.2, 0);
        qI.setFromEuler(eul);
        sV.setScalar(sc);
        m4.compose(vP, qI, sV);
        tokMesh.setMatrixAt(i * TRAIL + j, m4);
      }
    }
    if (any || tokDirty) { tokMesh.instanceMatrix.needsUpdate = true; tokDirty = any; }
    tokMesh.visible = any; // no draw call while the model is idle
  }

  function updateNet(dt) {
    const k = reduced ? 0 : Math.exp(-3.2 * dt); // reduced motion: no glow tail, back to the static net
    let live = false;
    for (const n of nodes) { if (n.b > 0.002) { n.b *= k; live = true; } else n.b = 0; }
    for (let l = 0; l < 3; l++) { if (edgeB[l] > 0.002) { edgeB[l] *= k; live = true; } else edgeB[l] = 0; }
    for (let i = waves.length - 1; i >= 0; i--) {
      const w = (time - waves[i].t0) * waves[i].speed;
      if (w > 4.5) { waves.splice(i, 1); continue; }
      live = true;
      for (const n of nodes) n.b = Math.max(n.b, 1 - Math.abs(w - n.l) * 1.25);
      for (let l = 0; l < 3; l++) edgeB[l] = Math.max(edgeB[l], 1 - Math.abs(w - (l + 0.5)) * 1.25);
    }
    if (!live && !netDirty) return;
    netDirty = live;
    for (let i = 0; i < nodes.length; i++) {
      C.tmp.copy(C.dim).lerp(C.accent, clamp(nodes[i].b, 0, 1));
      nodeMesh.setColorAt(i, C.tmp);
    }
    nodeMesh.instanceColor.needsUpdate = true;
    for (let l = 0; l < 3; l++) {
      const e = clamp(edgeB[l], 0, 1);
      edgeMats[l].color.copy(C.mid).lerp(C.accent, e);
      edgeMats[l].opacity = 0.8 + 0.2 * e;
    }
  }

  function updateBanners(dt) {
    const kk = damp(9, dt);
    for (const b of banners) {
      if (!b.msg) continue;
      b.cur = reduced ? b.slot : b.cur + (b.slot - b.cur) * kk;
      if (Math.abs(b.cur - b.slot) < 1e-3) b.cur = b.slot;
      // the outgoing 4th banner is gone before it can slide over the lock-screen shortcuts
      const op = b.cur < 0 ? clamp(1 + b.cur / 0.45, 0, 1) : clamp((2.35 - b.cur) / 0.35, 0, 1);
      b.mat.opacity = op;
      b.mesh.visible = op > 0.01;
      b.mesh.position.set(0, bannerY(b.cur), SZ + 0.003);
    }
  }

  function updateCards(dt) {
    const kk = damp(7, dt);
    for (const cd of cards) {
      if (!cd.msg) continue;
      cd.cur = reduced ? cd.slot : cd.cur + (cd.slot - cd.cur) * kk;
      if (Math.abs(cd.cur - cd.slot) < 1e-3) cd.cur = cd.slot;
      const c = cd.cur;
      let op = clamp(3 - c, 0, 1);
      const g = cd.group;
      // resting slot (fractional while shifting)
      vB.set(c * 0.02, CARD_TOP - c * CARD_STEP, -c * 0.06);
      let sc = 1, ry = 0, rx = 0;
      if (cd.flight) {
        const f = cd.flight;
        f.t += reduced ? 1e3 : dt;
        const u = clamp(f.t / T.cardDur, 0, 1);
        // start: the banner on the handset, expressed in column space
        vA.set(0, bannerY(f.b.cur), SZ + 0.02);
        phoneRig.localToWorld(vA);
        column.worldToLocal(vA);
        const s0 = BW / (CARD_W * L.colS);
        const rel = phoneRig.rotation.y - column.rotation.y;
        if (u < 0.3) {
          const e = easeOut(u / 0.3);
          g.position.set(vA.x, vA.y + 0.04 * e, vA.z + 0.42 * e);
          sc = lerp(s0, 1, e);
          ry = rel * (1 - 0.4 * e);
          rx = -0.15 * e;
        } else {
          const e = easeInOut((u - 0.3) / 0.7);
          vP.set(vA.x, vA.y + 0.04, vA.z + 0.42);
          vC.set(lerp(vP.x, vB.x, 0.5), Math.max(vP.y, vB.y) + 0.35, Math.max(vP.z, vB.z) + 0.25);
          bez(vP, vC, vB, e, g.position);
          ry = rel * 0.6 * (1 - e);
          rx = -0.15 * (1 - e) - Math.sin(PI * e) * 0.18;
        }
        op = 1;
        if (u >= 1) cd.flight = null;
      } else {
        g.position.copy(vB);
      }
      if (cd.pop < 1) {
        cd.pop = Math.min(1, cd.pop + dt / 0.28);
        sc *= 0.85 + 0.15 * easeOut(cd.pop);
        op *= cd.pop;
      }
      g.scale.setScalar(sc);
      g.rotation.set(rx, ry, 0);
      if (!cd.flight && cd.slot === 0 && cd.fresh > 0) cd.fresh = reduced ? cd.fresh : Math.max(0, cd.fresh - dt / 2.6);
      cd.edgeMat.color.copy(C.fg).lerp(C.accent, cd.flight ? 1 : cd.fresh);
      cd.op = op;
      cd.fillMat.opacity = op;
      cd.edgeMat.opacity = op;
      cd.faceMat.opacity = op;
      g.visible = op > 0.01;
    }
  }

  function updatePings() {
    const age = time - pingT0;
    let anyVis = false;
    for (let i = 0; i < pings.length; i++) {
      const p = pings[i];
      const u = (age - i * 0.16) / 0.75;
      if (u < 0 || u > 1 || reduced) { p.l.visible = false; continue; }
      anyVis = true;
      p.l.visible = true;
      const r = 0.05 + (PING_R - 0.05) * easeOut(u);
      p.l.scale.set(r, r, 1);
      p.m.opacity = 0.85 * (1 - u) * Math.min(1, u * 6);
    }
    // the x + tag hold for a beat once the pings reach the boundary
    const xo = reduced ? 0 : clamp(Math.min((age - 0.6) / 0.15, (2.0 - age) / 0.4), 0, 1);
    xMat.opacity = xo;
    xMat.userData.obj.visible = xo > 0.01;
    netTagMat.opacity = xo;
    netTagMat.color.setScalar(xo);
    netTagMesh.visible = xo > 0.01;
    wallMat.opacity = 0.45 + 0.5 * xo;
    return anyVis;
  }

  /* ---------- theme ---------- */
  function applyTheme(p) {
    pal = p;
    syncColors();
    bodyMat.color.setHex(p.faint);
    chipFillMat.color.setHex(p.faint);
    lineMat.color.setHex(p.fg);
    dimMat.color.setHex(p.dim);
    midMat.color.setHex(p.mid);
    leaderMat.color.setHex(p.dim);
    wallMat.color.setHex(p.dim);
    xMat.color.setHex(p.fg);
    for (const pg of pings) pg.m.color.setHex(p.dim);
    tokMat.color.setHex(p.accent);
    for (const cd of cards) { cd.fillMat.color.setHex(p.faint); drawCard(cd); }
    for (const b of banners) drawBanner(b);
    drawScreen();
    drawChipLabel();
    drawHead();
    drawNetTag();
    netDirty = true;
  }

  /* ---------- initial state ---------- */
  function instantMessage() {
    startMessage();
    finishMessage(cyc);
  }
  drawScreen();
  drawHead();
  drawChipLabel();
  drawNetTag();
  const preload = 3;
  for (let i = 0; i < preload; i++) instantMessage();
  for (const cd of cards) { cd.pop = 1; cd.cur = cd.slot; cd.fresh = cd.slot === 0 && reduced ? 0.6 : 0; }
  for (const b of banners) b.cur = b.slot;
  buzzT0 = -9;
  if (!reduced) say('LISTENING · ON-DEVICE', '');
  autoTimer = 0.9;

  // Canvas text needs the web fonts actually loaded (a weight unused by the DOM may not be yet):
  // request the exact faces and redraw once if any were missing.
  const FACES = [`400 40px ${FONT_MONO}`, `700 40px ${FONT_MONO}`, `400 60px ${FONT_DISPLAY}`];
  if (document.fonts && !FACES.every((f) => document.fonts.check(f))) {
    Promise.all(FACES.map((f) => document.fonts.load(f)))
      .then(() => { if (!disposed) applyTheme(pal); })
      .catch(() => {});
  }

  api.setHint('DRAG TO TILT · TAP FOR NEXT MESSAGE');

  layout(api.size.w, api.size.h);

  return {
    update(dt) {
      reduced = api.reducedMotion;
      time += dt;

      // tilt: drag offset with inertia, eases home after a few idle seconds
      tilt.idle += dt;
      if (!tilt.dragging && Math.abs(tilt.vYaw) > 1e-4) {
        tilt.yaw += tilt.vYaw * dt;
        tilt.vYaw *= Math.exp(-5 * dt);
      }
      const yLo = -YAW_LIM - BASE_YAW + 0.06, yHi = YAW_LIM - BASE_YAW - 0.06;
      tilt.yaw = clamp(tilt.yaw, yLo, yHi);
      if (tilt.idle > 3.5 && !tilt.dragging) {
        const k = damp(reduced ? 3 : 1.3, dt);
        tilt.yaw += (0 - tilt.yaw) * k;
        tilt.pitch += (0 - tilt.pitch) * k;
      }
      const sway = reduced ? 0 : Math.sin(time * 0.45) * 0.05;
      const bob = reduced ? 0 : Math.sin(time * 0.9) * 0.022;
      phoneRig.rotation.set(BASE_PITCH + tilt.pitch + (reduced ? 0 : Math.sin(time * 0.6) * 0.012), BASE_YAW + tilt.yaw + sway, 0);
      phoneRig.position.set(0, bob, 0);
      column.rotation.set(BASE_PITCH * 0.6 + tilt.pitch * 0.4, COL_YAW + tilt.yaw * 0.45 + sway * 0.5, 0);
      column.position.y = L.col.y + (reduced ? 0 : Math.sin(time * 0.9 + 1.4) * 0.018);
      chipRig.position.set(
        L.chip.x,
        L.chip.y + (reduced ? 0 : Math.sin(time * 0.8 + 0.6) * 0.018),
        L.chip.z + (reduced ? 0 : Math.sin(time * 0.65) * 0.03),
      );

      // notification buzz: a short, decaying side-to-side shiver of the handset
      const ba = time - buzzT0;
      phone.position.x = !reduced && ba < 0.32 ? Math.sin(ba * 95) * 0.007 * (1 - ba / 0.32) : 0;

      // reduced motion switched on mid-message: show the result at once instead of animating on
      if (cyc && reduced) finishMessage(cyc);
      if (cyc) advance(dt);
      else if (!reduced) {
        autoTimer -= dt;
        if (autoTimer <= 0) startMessage();
      }

      updateBanners(dt);
      updateCards(dt);
      updateTokens();
      updateNet(dt);
      updatePings();
    },

    resize(w, h) { layout(w, h); },

    setTheme(p) { applyTheme(p); },

    onTap() {
      if (cyc) finishMessage(cyc);
      startMessage();
      if (reduced) finishMessage(cyc);
    },

    onDrag(dx, dy) {
      tilt.dragging = true;
      const d = dx * 0.0065;
      tilt.yaw += d;
      // capped so a flick (or a 30 px arrow-key step) nudges the phone instead of slamming it to the stop
      tilt.vYaw = clamp(d * 60, -2.2, 2.2);
      tilt.pitch = clamp(tilt.pitch + dy * 0.003, -0.3, 0.25);
      tilt.idle = 0;
    },
    onDragEnd() { tilt.dragging = false; tilt.idle = 0; },

    onHover() {
      const targets = [body, chipBody];
      for (const cd of cards) if (cd.group.visible && cd.op > 0.3) targets.push(cd.fill);
      const hit = api.raycast(targets, false)[0];
      if (!hit) { api.setTooltip(null); return; }
      const o = hit.object;
      if (o.userData.card) {
        const m = o.userData.card.msg;
        api.setTooltip(`${m.title.toUpperCase()}\n${m.label} 2026 · ${m.time}\nfrom “${m.phrase}” · ${m.from}`);
      } else if (o === chipBody) {
        api.setTooltip('ON-DEVICE LLM\nfine-tuned · runs on the phone, offline');
      } else {
        api.setTooltip('NO NETWORK\nmessages never leave the phone');
      }
    },
    onLeave() { api.setTooltip(null); },

    dispose() {
      disposed = true;
      tokMesh.dispose();
      nodeMesh.dispose();
    },
  };
}
