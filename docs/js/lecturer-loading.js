// js/lecturer-loading.js
// Quiet, premium loading feedback for the lecturer dashboard.
//
//  - A hairline light-beam at the top of the page while real work is happening.
//  - The button you pressed folds into a small comet ring until the work is done.
//  - Switching sections softly defocuses the content area instead of freezing.
//
// It only reacts to REAL network work started by something the user just did
// (a click, Enter/Space, or changing a select), so background polling never
// flashes anything, and quick actions (<150ms) show nothing at all.
//
// INSTALL: add this as the FIRST script in lecturer-dashboard.html's <head>
// (before moderation-banner.js) so it wraps fetch before the Supabase client
// is created:
//   <script type="module" src="js/lecturer-loading.js"></script>

const SHOW_DELAY = 150;     // don't flash for instant actions
const MIN_VISIBLE = 420;    // once shown, stay long enough to read as intentional
const INTENT_WINDOW = 600;  // a request counts as user-initiated if it starts this soon after
const BRIDGE = 260;         // keep going across back-to-back requests (save → reload)
const HARD_CAP = 25000;     // never get stuck

const BUTTONISH = 'button, input[type="submit"], input[type="button"], [role="button"], .primary-btn, .secondary-btn, .ghost-btn, .danger-btn, .qs-btn';
const NAVISH = '.sidebar a, .sidebar button, .sidebar [data-section], .nav-item, [data-section], [data-nav]';

const css = `
.pl-bar{position:fixed;left:0;top:0;height:2px;width:100%;z-index:2147483000;pointer-events:none;opacity:0;transition:opacity .35s ease}
.pl-bar.on{opacity:1}
.pl-bar i{position:absolute;inset:0;transform-origin:0 50%;transform:scaleX(0);transition:transform .5s cubic-bezier(.22,.61,.36,1);
  background:linear-gradient(90deg,#6d28d9,#8b5cf6 45%,#60a5fa);border-radius:0 2px 2px 0}
.pl-bar i::after{content:"";position:absolute;right:0;top:-3px;width:90px;height:8px;border-radius:50%;
  background:radial-gradient(closest-side,rgba(167,139,250,.95),rgba(96,165,250,0));filter:blur(2px);opacity:.9}
.pl-bar i::before{content:"";position:absolute;inset:0;background:linear-gradient(100deg,transparent 30%,rgba(255,255,255,.7) 50%,transparent 70%);
  background-size:220% 100%;animation:plSheen 1.3s linear infinite}
@keyframes plSheen{from{background-position:120% 0}to{background-position:-120% 0}}

button.pl-busy,.pl-busy.pl-btn{position:relative;pointer-events:none;overflow:hidden;isolation:isolate;cursor:progress}
.pl-busy.pl-btn{color:transparent!important;text-shadow:none!important}
.pl-busy.pl-btn>*{opacity:0;transition:opacity .18s ease}
.pl-busy.pl-btn::before{content:"";position:absolute;inset:0;z-index:0;pointer-events:none;
  background:linear-gradient(105deg,transparent 35%,rgba(255,255,255,.28) 50%,transparent 65%);background-size:250% 100%;animation:plBtnSheen 1.25s ease-in-out infinite}
.pl-busy.pl-btn::after{content:"";position:absolute;left:50%;top:50%;width:var(--pl-ring,16px);height:var(--pl-ring,16px);margin:calc(var(--pl-ring,16px)/-2) 0 0 calc(var(--pl-ring,16px)/-2);
  border-radius:50%;background:conic-gradient(from 0deg,transparent 0 22%,var(--pl-ink,#fff));
  -webkit-mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 1.6px));mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 1.6px));
  animation:plSpin .75s linear infinite;z-index:1}
@keyframes plBtnSheen{from{background-position:130% 0}to{background-position:-130% 0}}
@keyframes plSpin{to{transform:rotate(360deg)}}

#contentArea{transition:opacity .28s ease,filter .28s ease}
#contentArea.pl-wait{opacity:.6;filter:blur(1px) saturate(.94);pointer-events:none;position:relative}
#contentArea.pl-wait::after{content:"";position:fixed;left:0;right:0;top:0;height:40vh;pointer-events:none;
  background:radial-gradient(60% 100% at 50% 0,rgba(139,92,246,.16),transparent 70%);animation:plBreathe 1.6s ease-in-out infinite}
@keyframes plBreathe{0%,100%{opacity:.45}50%{opacity:1}}

@media (prefers-reduced-motion:reduce){
  .pl-bar i::before,.pl-busy.pl-btn::before,#contentArea.pl-wait::after{animation:none}
  .pl-busy.pl-btn::after{animation-duration:2.2s}
  .pl-bar i{transition:none}
}
`;

const style = document.createElement('style');
style.id = 'pl-loading-style';
style.textContent = css;
(document.head || document.documentElement).appendChild(style);

const bar = document.createElement('div');
bar.className = 'pl-bar';
bar.setAttribute('aria-hidden', 'true');
bar.innerHTML = '<i></i>';
const barFill = bar.firstChild;
const mountBar = () => { if (!bar.isConnected) document.body.appendChild(bar); };
if (document.body) mountBar(); else document.addEventListener('DOMContentLoaded', mountBar);

/* ---------- state ---------- */
let intent = null;           // { t, el, kind }
let pending = 0;
let lastEnd = 0;
let active = false;          // loader currently showing
let showTimer = null;
let endTimer = null;
let capTimer = null;
let shownAt = 0;
let progress = 0;
let trickle = null;
let target = null;           // element wearing the button treatment
let wasStyle = null;
let waitingContent = false;

function setProgress(p) {
  progress = p;
  barFill.style.transform = `scaleX(${Math.max(0, Math.min(1, p))})`;
}

function startTrickle() {
  clearInterval(trickle);
  setProgress(0.08);
  trickle = setInterval(() => {
    // ease toward 90% without ever arriving
    setProgress(progress + (0.92 - progress) * 0.12);
  }, 260);
}

function dress(el) {
  if (!el || !el.isConnected || el.matches('input,select,textarea')) return;
  const r = el.getBoundingClientRect();
  wasStyle = { w: el.style.width, h: el.style.height, ring: el.style.getPropertyValue('--pl-ring') };
  el.style.width = `${r.width}px`;   // lock size so nothing jumps
  el.style.height = `${r.height}px`;
  el.style.setProperty('--pl-ring', `${Math.max(12, Math.min(18, Math.round(Math.min(r.height - 14, 18))))}px`);
  el.style.setProperty('--pl-ink', getComputedStyle(el).color);
  el.classList.add('pl-busy', 'pl-btn');
  el.setAttribute('aria-busy', 'true');
  target = el;
}

function undress() {
  if (!target) return;
  const el = target;
  target = null;
  if (el.isConnected) {
    el.classList.remove('pl-busy', 'pl-btn');
    el.removeAttribute('aria-busy');
    if (wasStyle) {
      el.style.width = wasStyle.w; el.style.height = wasStyle.h;
      if (wasStyle.ring) el.style.setProperty('--pl-ring', wasStyle.ring); else el.style.removeProperty('--pl-ring');
      el.style.removeProperty('--pl-ink');
    }
  }
  wasStyle = null;
}

function show() {
  if (active) return;
  active = true;
  shownAt = performance.now();
  mountBar();
  bar.classList.add('on');
  startTrickle();
  if (intent?.kind === 'button') dress(intent.el);
  if (intent?.kind === 'nav' || intent?.kind === 'select') {
    const area = document.getElementById('contentArea');
    if (area) { area.classList.add('pl-wait'); area.setAttribute('aria-busy', 'true'); waitingContent = true; }
  }
}

function hide() {
  clearTimeout(showTimer); showTimer = null;
  clearTimeout(capTimer); capTimer = null;
  if (!active) { intent = null; return; }
  const remain = Math.max(0, MIN_VISIBLE - (performance.now() - shownAt));
  setTimeout(() => {
    if (pending > 0) return; // new work arrived while we waited, keep going
    clearInterval(trickle);
    setProgress(1);
    undress();
    if (waitingContent) {
      const area = document.getElementById('contentArea');
      if (area) { area.classList.remove('pl-wait'); area.removeAttribute('aria-busy'); }
      waitingContent = false;
    }
    setTimeout(() => { bar.classList.remove('on'); setTimeout(() => { if (!active) setProgress(0); }, 400); }, 220);
    active = false;
    intent = null;
  }, remain);
}

function begin() {
  pending += 1;
  clearTimeout(endTimer); endTimer = null;
  if (!active && !showTimer) showTimer = setTimeout(() => { showTimer = null; if (pending > 0) show(); }, SHOW_DELAY);
  if (!capTimer) capTimer = setTimeout(() => { pending = 0; hide(); }, HARD_CAP);
}

function end() {
  pending = Math.max(0, pending - 1);
  lastEnd = performance.now();
  if (pending === 0) {
    clearTimeout(endTimer);
    endTimer = setTimeout(() => { if (pending === 0) hide(); }, BRIDGE);
  }
}

/* ---------- fetch tracking (only user-initiated work) ---------- */
const nativeFetch = window.fetch.bind(window);
window.fetch = function plFetch(...args) {
  const mine = (intent && performance.now() - intent.t < INTENT_WINDOW) || pending > 0 || (active && performance.now() - lastEnd < BRIDGE);
  if (!mine) return nativeFetch(...args);
  begin();
  let p;
  try { p = nativeFetch(...args); } catch (err) { end(); throw err; }
  return p.finally(end);
};

/* ---------- intent detection ---------- */
function classify(target) {
  if (!target || !target.closest) return null;
  if (target.closest('input:not([type="submit"]):not([type="button"]), textarea, select, label')) return null;
  const nav = target.closest(NAVISH);
  if (nav) return { el: nav, kind: 'nav' };
  const btn = target.closest(BUTTONISH);
  if (btn && !btn.disabled && !btn.hasAttribute('data-no-loading')) return { el: btn, kind: 'button' };
  const any = target.closest('[data-action], a[href]');
  if (any) return { el: any, kind: 'other' };
  return null;
}

document.addEventListener('click', (e) => {
  const c = classify(e.target);
  if (c) intent = { t: performance.now(), ...c };
}, true);

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const c = classify(document.activeElement);
  if (c) intent = { t: performance.now(), ...c };
}, true);

document.addEventListener('change', (e) => {
  if (e.target?.matches?.('select')) intent = { t: performance.now(), el: e.target, kind: 'select' };
}, true);

// Sections re-render on these events; treat them as intent too.
['lecturer-section-change', 'lecturer-language-change'].forEach((name) => {
  window.addEventListener(name, () => { intent = { t: performance.now(), el: null, kind: 'nav' }; });
});

/* ---------- manual hook for non-fetch work ---------- */
window.plLoading = {
  track(promise, kind = 'nav') {
    intent = { t: performance.now(), el: intent?.el || null, kind };
    begin();
    return Promise.resolve(promise).finally(end);
  }
};