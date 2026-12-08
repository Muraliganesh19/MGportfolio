/* ==========================================================
   common.js — shared runtime for every 3D scene on the page.

   A scene module looks like:

     import { THREE, DragSpin, makeLabel } from './common.js';
     export const options = { fov: 35 };          // optional
     export default function create(api) {
       // build into api.scene, position api.camera
       return { update(dt, t) {}, setTheme(pal) {}, onTap(ndc) {}, ... };
     }

   mountScene() owns the renderer, resizing, visibility-based
   pausing, pointer handling, theme switching and disposal.
========================================================== */

import * as THREE from 'three';
export { THREE };

/* ---------- theme ---------- */

export function getTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

const hex = (n) => '#' + n.toString(16).padStart(6, '0');

/** Colour tokens mirroring cv-page.css. Numbers for THREE, strings (pal.css.*) for canvas 2D. */
export function palette(theme = getTheme()) {
  const dark = theme !== 'light';
  const p = {
    theme: dark ? 'dark' : 'light',
    dark,
    bg:     dark ? 0x000000 : 0xffffff,
    fg:     dark ? 0xffffff : 0x000000,
    sub:    dark ? 0xaaaaaa : 0x222222,  // body text
    dim:    dark ? 0x888888 : 0x777777,  // labels
    mid:    dark ? 0x444444 : 0xbbbbbb,  // secondary lines
    faint:  dark ? 0x1a1a1a : 0xececec,  // fills / ground
    accent: dark ? 0x2eb7f1 : 0x0a8fd0,  // the site's cyan glow — "AI is doing something"
    alert:  dark ? 0xff4d4d : 0xe02424,  // violations / warnings only
  };
  p.css = Object.fromEntries(
    Object.entries(p).filter(([, v]) => typeof v === 'number').map(([k, v]) => [k, hex(v)])
  );
  return p;
}

/* ---------- motion preference ---------- */

const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
export function prefersReducedMotion() { return motionQuery.matches; }

/* ---------- tiny math helpers ---------- */

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, t) => a + (b - a) * t;
/** Frame-rate independent exponential smoothing factor. */
export const damp = (rate, dt) => 1 - Math.exp(-rate * dt);
export const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const easeOut = (t) => 1 - Math.pow(1 - t, 3);

/** Deterministic PRNG so scenes look the same on every load. */
export function rng(seed = 1) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------- drag-to-spin with inertia + idle auto-rotate ---------- */

export class DragSpin {
  /**
   * @param {THREE.Object3D} object   object whose rotation.y / rotation.x is driven
   * @param {object} o
   *   auto        idle auto-rotate speed (rad/s), 0 to disable
   *   pitchMin/Max clamp for rotation.x (rad)
   *   sensitivity rad per px
   *   idleDelay   seconds after last drag before auto-rotate resumes
   *   yawMin/Max  optional clamp for rotation.y (rad)
   */
  constructor(object, o = {}) {
    this.object = object;
    this.auto = o.auto ?? 0.12;
    this.pitchMin = o.pitchMin ?? -0.25;
    this.pitchMax = o.pitchMax ?? 0.35;
    this.yawMin = o.yawMin ?? -Infinity;
    this.yawMax = o.yawMax ?? Infinity;
    this.sens = o.sensitivity ?? 0.008;
    this.idleDelay = o.idleDelay ?? 2.5;
    this.yaw = object.rotation.y;
    this.pitch = object.rotation.x;
    this.vYaw = 0;
    this.idle = this.idleDelay;
    this.reduced = prefersReducedMotion();
  }
  drag(dx, dy) {
    const d = dx * this.sens;
    const now = performance.now();
    const gap = (now - (this.lastDrag ?? -1e9)) / 1000;
    this.lastDrag = now;
    this.yaw = clamp(this.yaw + d, this.yawMin, this.yawMax);
    this.pitch = clamp(this.pitch + dy * this.sens * 0.6, this.pitchMin, this.pitchMax);
    // Velocity from the real spacing of move events, so an isolated nudge
    // (e.g. one keyboard arrow press) doesn't coast half a turn.
    this.vYaw = gap > 0.1 ? 0 : clamp(d / Math.max(gap, 1 / 120), -4, 4);
    this.idle = 0;
  }
  update(dt) {
    this.idle += dt;
    if (Math.abs(this.vYaw) > 1e-4) {
      this.yaw = clamp(this.yaw + this.vYaw * dt, this.yawMin, this.yawMax);
      this.vYaw *= Math.exp(-4 * dt);
    }
    if (!this.reduced && this.auto && this.idle > this.idleDelay) {
      this.yaw += this.auto * dt;
      if (this.yaw > this.yawMax || this.yaw < this.yawMin) this.auto = -this.auto;
      this.yaw = clamp(this.yaw, this.yawMin, this.yawMax);
    }
    this.object.rotation.y = this.yaw;
    this.object.rotation.x = this.pitch;
  }
}

/* ---------- text → texture (canvas 2D) ---------- */

export const FONT_MONO = '"Courier Prime", "Courier New", monospace';
export const FONT_DISPLAY = '"Bebas Neue", Impact, sans-serif';

/**
 * Crisp text label as a THREE.Sprite (always faces camera) or a plane mesh.
 *
 *   const lbl = makeLabel('NO BALL', { height: 0.3, color: pal.css.alert });
 *   scene.add(lbl);
 *   lbl.userData.set('WIDE', { color: pal.css.fg });   // redraw later (also for theme change)
 *
 * opts: height (world units, default 0.25), color, bg (css or null), border (css or null),
 *       font (css font, default bold 48px mono), padding (px), align, sprite (default true),
 *       depthTest (default true), radius (px corner radius for bg/border)
 */
export function makeLabel(text, opts = {}) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;

  const sprite = opts.sprite !== false;
  const mat = sprite
    ? new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: opts.depthTest ?? true, depthWrite: false })
    : new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthTest: opts.depthTest ?? true, depthWrite: false, side: THREE.DoubleSide });
  const obj = sprite ? new THREE.Sprite(mat) : new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);

  let state = { ...opts, text };
  function draw() {
    const o = state;
    const font = o.font || `700 48px ${FONT_MONO}`;
    const pad = o.padding ?? 14;
    const lines = String(o.text).split('\n');
    ctx.font = font;
    const sizeMatch = /(\d+(?:\.\d+)?)px/.exec(font);
    const fs = sizeMatch ? parseFloat(sizeMatch[1]) : 48;
    const lh = fs * 1.2;
    const w = Math.ceil(Math.max(...lines.map((l) => ctx.measureText(l).width)) + pad * 2);
    const h = Math.ceil(lh * lines.length + pad * 2);
    const nw = Math.max(2, w), nh = Math.max(2, h);
    // three allocates fixed-size GPU storage on first upload: a resized canvas needs a fresh texture.
    if (nw !== canvas.width || nh !== canvas.height) texture.dispose();
    canvas.width = nw;  // (re)assigning also clears the canvas
    canvas.height = nh;
    ctx.font = font; // reset after resize
    ctx.textBaseline = 'middle';
    const r = o.radius ?? 0;
    if (o.bg || o.border) {
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(1, 1, canvas.width - 2, canvas.height - 2, r);
      else ctx.rect(1, 1, canvas.width - 2, canvas.height - 2);
      if (o.bg) { ctx.fillStyle = o.bg; ctx.fill(); }
      if (o.border) { ctx.strokeStyle = o.border; ctx.lineWidth = 2; ctx.stroke(); }
    }
    ctx.fillStyle = o.color || '#ffffff';
    const align = o.align || 'center';
    ctx.textAlign = align;
    const x = align === 'left' ? pad : align === 'right' ? canvas.width - pad : canvas.width / 2;
    lines.forEach((l, i) => ctx.fillText(l, x, pad + lh * (i + 0.5)));
    texture.image = canvas;
    texture.needsUpdate = true;
    const height = o.height ?? 0.25;
    obj.scale.set((height * canvas.width) / canvas.height, height, 1);
  }
  draw();
  // Redraw once web fonts are ready so the first frame isn't stuck on a fallback font.
  if (document.fonts && document.fonts.status !== 'loaded') document.fonts.ready.then(draw);

  obj.userData.set = (newText, newOpts = {}) => {
    state = { ...state, ...newOpts, text: newText ?? state.text };
    draw();
  };
  obj.userData.label = true;
  return obj;
}

/* ---------- geometry helpers ---------- */

/** Edge outline for any geometry — the "technical drawing" look. */
export function edges(geometry, color, opts = {}) {
  const g = new THREE.EdgesGeometry(geometry, opts.threshold ?? 20);
  const m = new THREE.LineBasicMaterial({ color, transparent: opts.opacity != null, opacity: opts.opacity ?? 1 });
  return new THREE.LineSegments(g, m);
}

/** Solid fill + crisp outline in one group. Returns { group, fill, line }. */
export function outlinedBox(w, h, d, fillColor, lineColor, opts = {}) {
  const geo = new THREE.BoxGeometry(w, h, d);
  const fill = new THREE.Mesh(
    geo,
    new THREE.MeshBasicMaterial({
      color: fillColor,
      transparent: opts.fillOpacity != null,
      opacity: opts.fillOpacity ?? 1,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    })
  );
  const line = edges(geo, lineColor, { opacity: opts.lineOpacity });
  const group = new THREE.Group();
  group.add(fill, line);
  return { group, fill, line };
}

/* ---------- dispose ---------- */

export function disposeObject(root) {
  root.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
    for (const m of mats) {
      for (const k in m) {
        const v = m[k];
        if (v && v.isTexture) v.dispose();
      }
      if (m.uniforms) {
        for (const k in m.uniforms) {
          const v = m.uniforms[k] && m.uniforms[k].value;
          if (v && v.isTexture) v.dispose();
        }
      }
      m.dispose();
    }
  });
}

/* ---------- the runner ---------- */

/**
 * Mount a scene factory into a host element.
 *
 * The host may contain these optional overlay elements (owned by the HTML):
 *   .scene-status  — short verdict chip,  set via api.setStatus(text, tone)
 *   .scene-tip     — hover tooltip,       set via api.setTooltip(text | null)
 *   .scene-hint    — interaction hint,    set via api.setHint(text)
 *
 * api passed to the factory:
 *   THREE, host, canvas, renderer, scene, camera
 *   palette            current palette()       (also passed to setTheme)
 *   reducedMotion      boolean — disable ambient/idle animation when true
 *   size               { w, h } in CSS px (kept current)
 *   pointer            { x, y } NDC (-1..1), { px, py } CSS px, inside, dragging
 *   raycast(objects, recursive = true) → intersections at the current pointer
 *   setStatus(text, tone)   tone: 'accent' | 'alert' | '' ; empty text hides it
 *   setTooltip(text|null)   positioned at the pointer
 *   setHint(text)
 *
 * The factory may return any of:
 *   update(dt, t)  resize(w, h)  setTheme(pal)
 *   onTap(ndc, ev)  onDrag(dx, dy, ev)  onDragEnd()  onHover(ndc)  onLeave()
 *   dispose()
 */
export function mountScene(host, factory, options = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'scene-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  host.prepend(canvas);

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
  } catch (err) {
    canvas.remove();
    host.classList.add('no-webgl');
    return null;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(options.fov ?? 40, 1, options.near ?? 0.1, options.far ?? 200);
  const raycaster = new THREE.Raycaster();
  raycaster.params.Line.threshold = 0.05;
  const ndc = new THREE.Vector2();

  const statusEl = host.querySelector('.scene-status');
  const tipEl = host.querySelector('.scene-tip');
  const hintEl = host.querySelector('.scene-hint');

  const api = {
    THREE, host, canvas, renderer, scene, camera,
    palette: palette(),
    reducedMotion: prefersReducedMotion(),
    size: { w: 1, h: 1 },
    pointer: { x: 0, y: 0, px: 0, py: 0, inside: false, dragging: false },
    raycast(objects, recursive = true) {
      ndc.set(api.pointer.x, api.pointer.y);
      raycaster.setFromCamera(ndc, camera);
      return raycaster.intersectObjects(Array.isArray(objects) ? objects : [objects], recursive);
    },
    setStatus(text, tone = '') {
      if (!statusEl) return;
      statusEl.textContent = text || '';
      statusEl.dataset.tone = tone || '';
      statusEl.classList.toggle('show', !!text);
    },
    setTooltip(text) {
      if (!tipEl) return;
      if (!text) { tipEl.hidden = true; return; }
      tipEl.hidden = false;
      tipEl.textContent = text;
      const x = Math.min(api.pointer.px + 14, api.size.w - tipEl.offsetWidth - 8);
      const y = Math.max(api.pointer.py - tipEl.offsetHeight - 10, 8);
      tipEl.style.transform = `translate(${Math.max(8, x)}px, ${y}px)`;
    },
    setHint(text) { if (hintEl) hintEl.textContent = text; },
  };

  const inst = factory(api) || {};
  let compiled = false; // shaders compile asynchronously before the first frame (no first-render hitch)

  /* resize */
  function resize() {
    const w = Math.max(1, host.clientWidth);
    const h = Math.max(1, host.clientHeight);
    if (w === api.size.w && h === api.size.h) return;
    api.size.w = w; api.size.h = h;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    inst.resize?.(w, h);
    if (compiled && !running) renderOnce();
  }
  const ro = new ResizeObserver(resize);
  ro.observe(host);

  /* loop — only while on screen and tab visible */
  let last = 0;
  let elapsed = 0;
  let raf = 0;
  let running = false;
  let onScreen = false;

  function frame() {
    raf = requestAnimationFrame(frame);
    const now = performance.now();
    const dt = Math.min((now - last) / 1000, 1 / 20);
    last = now;
    elapsed += dt;
    inst.update?.(dt, elapsed);
    renderer.render(scene, camera);
  }
  function renderOnce() {
    inst.update?.(0, elapsed);
    renderer.render(scene, camera);
  }
  function setRunning(on) {
    if (on === running) return;
    running = on;
    if (on) { last = performance.now(); raf = requestAnimationFrame(frame); }
    else cancelAnimationFrame(raf);
  }
  const sync = () => setRunning(compiled && onScreen && !document.hidden);
  const io = new IntersectionObserver(([e]) => { onScreen = e.isIntersecting; sync(); }, { threshold: 0 });
  io.observe(host);
  document.addEventListener('visibilitychange', sync);

  /* theme */
  function onTheme() {
    api.palette = palette();
    inst.setTheme?.(api.palette);
    if (compiled && !running) renderOnce();
  }
  document.addEventListener('themechange', onTheme);

  /* motion preference can change live */
  function onMotion() { api.reducedMotion = prefersReducedMotion(); }
  motionQuery.addEventListener?.('change', onMotion);

  /* pointer: hover, tap, drag. touch-action: pan-y (CSS) keeps vertical scroll native. */
  let downX = 0, downY = 0, lastX = 0, lastY = 0, downT = 0, downId = null, moved = false;
  function setPointer(e) {
    const r = canvas.getBoundingClientRect();
    api.pointer.px = e.clientX - r.left;
    api.pointer.py = e.clientY - r.top;
    api.pointer.x = (api.pointer.px / r.width) * 2 - 1;
    api.pointer.y = -(api.pointer.py / r.height) * 2 + 1;
  }
  function onDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    setPointer(e);
    downId = e.pointerId;
    downX = lastX = e.clientX; downY = lastY = e.clientY;
    downT = performance.now();
    moved = false;
    try { canvas.setPointerCapture(e.pointerId); } catch {}
  }
  function onMove(e) {
    setPointer(e);
    api.pointer.inside = true;
    if (downId === e.pointerId) {
      const dx = e.clientX - lastX, dy = e.clientY - lastY;
      lastX = e.clientX; lastY = e.clientY;
      if (!moved && Math.hypot(e.clientX - downX, e.clientY - downY) > 6) {
        moved = true;
        api.pointer.dragging = true;
        host.classList.add('dragging');
        api.setTooltip(null);
      }
      if (moved) inst.onDrag?.(dx, dy, e);
    } else if (e.pointerType !== 'touch') {
      inst.onHover?.({ x: api.pointer.x, y: api.pointer.y });
    }
  }
  function onUp(e) {
    if (downId !== e.pointerId) return;
    setPointer(e);
    downId = null;
    try { canvas.releasePointerCapture(e.pointerId); } catch {}
    if (moved) {
      api.pointer.dragging = false;
      host.classList.remove('dragging');
      inst.onDragEnd?.();
    } else if (performance.now() - downT < 600) {
      inst.onTap?.({ x: api.pointer.x, y: api.pointer.y }, e);
    }
  }
  function onCancel(e) {
    if (downId !== e.pointerId) return;
    downId = null;
    if (moved) { api.pointer.dragging = false; host.classList.remove('dragging'); inst.onDragEnd?.(); }
  }
  function onLeave(e) {
    if (e.pointerType === 'touch') return;
    api.pointer.inside = false;
    api.setTooltip(null);
    inst.onLeave?.();
  }
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onCancel);
  canvas.addEventListener('pointerleave', onLeave);

  /* keyboard: host is focusable; Enter/Space = tap at centre */
  function onKey(e) {
    if (e.target !== host) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      api.pointer.x = 0; api.pointer.y = 0;
      api.pointer.px = api.size.w / 2; api.pointer.py = api.size.h / 2;
      inst.onTap?.({ x: 0, y: 0 }, e);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      inst.onDrag?.(e.key === 'ArrowLeft' ? -30 : 30, 0, e);
      inst.onDragEnd?.();
    }
  }
  host.addEventListener('keydown', onKey);

  resize();
  let disposed = false;
  const reveal = () => {
    if (compiled || disposed) return;
    compiled = true;
    host.classList.add('scene-ready');
    renderOnce();
    sync();
  };
  if (renderer.compileAsync && renderer.extensions.has('KHR_parallel_shader_compile')) {
    renderer.compileAsync(scene, camera).then(reveal, reveal);
  } else {
    reveal(); // no parallel compile support: compile on the first render as usual
  }

  return {
    api,
    dispose() {
      disposed = true;
      setRunning(false);
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', sync);
      document.removeEventListener('themechange', onTheme);
      motionQuery.removeEventListener?.('change', onMotion);
      host.removeEventListener('keydown', onKey);
      inst.dispose?.();
      disposeObject(scene);
      renderer.dispose();
      canvas.remove();
      host.classList.remove('scene-ready');
    },
  };
}
