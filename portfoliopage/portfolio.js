/* ==========================================================
   portfolio.js — page controller
   · theme toggle (shared 'cv-theme' key with the CV page)
   · floating header after the hero scrolls away
   · lazy-mounts each 3D scene when it nears the viewport
========================================================== */

const html = document.documentElement;

/* ---------- entry curtain: remove once played (an orientation flip would otherwise replay it) ---------- */
function dropAfterPlay(el) {
  const drop = () => el.remove();
  el.addEventListener('animationend', drop, { once: true });
  setTimeout(drop, 1500);
}
const entryCurtain = document.querySelector('.page-curtain');
if (entryCurtain) dropAfterPlay(entryCurtain);

/* ---------- under-construction tape: show (and unroll) once its font is ready ---------- */
// Showing it before Bebas Neue arrives would make the text jump when the font swaps in.
// Shown anyway after 3s, or straight away if the font fails, so it can never stay hidden.
const ucTape = document.querySelector('.uc-tape');
if (ucTape) {
  const fontReady = document.fonts ? document.fonts.load('1em "Bebas Neue"') : Promise.resolve();
  Promise.race([fontReady, new Promise((r) => setTimeout(r, 3000))])
    .catch(() => {})
    .then(() => ucTape.classList.add('is-ready'));
}

/* ---------- exit curtain on Home: plain black, mirrors the index page transition ---------- */
const exitCurtain = document.querySelector('.page-transition');
const homeLink = document.querySelector('.float-home');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let leaving = false;
if (exitCurtain && homeLink) {
  homeLink.addEventListener('click', (e) => {
    // leave new-tab / new-window clicks and reduced-motion users alone
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || reduceMotion.matches) return;
    e.preventDefault();
    if (leaving) return;
    leaving = true;
    const target = homeLink.href;
    requestAnimationFrame(() => exitCurtain.classList.add('active'));
    setTimeout(() => { window.location.href = target; }, 850);
  });
}

// Coming back with the browser's Back button restores this page from the
// back/forward cache still covered by the exit curtain: reset it and replay the opening.
window.addEventListener('pageshow', (e) => {
  if (!e.persisted || !exitCurtain) return;
  leaving = false;
  exitCurtain.style.transition = 'none';
  exitCurtain.classList.remove('active', 'to-left', 'to-right');
  void exitCurtain.offsetWidth; // apply the reset before re-enabling transitions
  exitCurtain.style.transition = '';
  const replay = document.createElement('div');
  replay.className = 'page-curtain';
  replay.setAttribute('aria-hidden', 'true');
  document.body.appendChild(replay);
  dropAfterPlay(replay);
});

/* ---------- theme ---------- */
const themeBtn = document.getElementById('themeToggle');

function setTheme(t) {
  html.setAttribute('data-theme', t);
  try { localStorage.setItem('cv-theme', t); } catch (e) {}
  document.dispatchEvent(new CustomEvent('themechange', { detail: { theme: t } }));
}
themeBtn.addEventListener('click', () => {
  setTheme(html.getAttribute('data-theme') === 'light' ? 'dark' : 'light');
});
// Keep multiple open tabs (CV + portfolio) in sync.
window.addEventListener('storage', (e) => {
  if (e.key === 'cv-theme' && e.newValue) setTheme(e.newValue === 'light' ? 'light' : 'dark');
});

/* ---------- floating header ---------- */
const floatHeader = document.getElementById('floatHeader');
const scrollBlur = document.getElementById('scrollBlur');
const hero = document.getElementById('hero');
const headerLinks = floatHeader.querySelectorAll('a');

function updateFloat() {
  const show = hero.getBoundingClientRect().bottom <= 60;
  floatHeader.classList.toggle('visible', show);
  floatHeader.setAttribute('aria-hidden', String(!show));
  headerLinks.forEach((a) => (a.tabIndex = show ? 0 : -1));
  scrollBlur.classList.toggle('visible', show);
}
let ticking = false;
window.addEventListener('scroll', () => {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(() => { updateFloat(); ticking = false; });
}, { passive: true });
updateFloat();

/* ---------- 3D scenes ---------- */
const SCENES = {
  hero:       () => import('./scenes/hero.js'),
  campire:    () => import('./scenes/campire.js'),
  alerter:    () => import('./scenes/alerter.js'),
  kshithi:    () => import('./scenes/kshithi.js'),
  terrainfra: () => import('./scenes/terrainfra.js'),
};

function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
  } catch (e) {
    return false;
  }
}

const stages = [...document.querySelectorAll('[data-scene]')];
const mounted = new Map();

async function mount(host) {
  const name = host.dataset.scene;
  if (mounted.has(host) || !SCENES[name]) return;
  mounted.set(host, null);
  try {
    const [{ mountScene }, mod] = await Promise.all([import('./scenes/common.js'), SCENES[name]()]);
    const handle = mountScene(host, mod.default, mod.options || {});
    mounted.set(host, handle);
  } catch (err) {
    console.error(`[portfolio] scene "${name}" failed:`, err);
    host.classList.add('scene-error');
  }
}

if (!webglAvailable()) {
  stages.forEach((s) => s.classList.add('no-webgl'));
} else {
  const lazy = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) {
        lazy.unobserve(e.target);
        mount(e.target);
      }
    }
  }, { rootMargin: '400px 0px' });
  stages.forEach((s) => lazy.observe(s));
}

// Exposed for debugging / automated checks.
window.__portfolio = { mounted, mount, setTheme };
