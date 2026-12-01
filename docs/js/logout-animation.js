// PeerLoom — shared sign-out / account-removed experience.
// One place for the animation so the profile page, the Command Center and
// anything else behave identically. The real work (Supabase sign-out or
// account deletion) is passed in by the caller; this file only does visuals
// and never reports success on its own — the "done" state is shown only after
// the caller's function has finished without throwing.
//
//   import { playLogout } from './js/logout-animation.js';
//   await playLogout({
//     signOut: async () => { ... },     // do the real work here
//     name: 'Ama Mensah',               // optional, personalises the goodbye
//     redirect: 'login.html',
//     // optional wording (used for account deletion):
//     title: 'Signing you out', sub: 'Securing your session',
//     doneTitle: 'See you soon', doneSub: 'Your session has ended safely.',
//   });
//
// If signOut throws, the animation closes without the "done" state and the
// error is re-thrown so the caller can show a message and stay on the page.

const STYLE_ID = 'pl-logout-fx-style';
const reduced = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = `
  .pl-lo { position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center; justify-content: center;
    padding: 24px; opacity: 0; pointer-events: all; overflow: hidden; transition: opacity .35s ease;
    background:
      radial-gradient(900px 520px at 50% 40%, rgba(124,58,237,.42), transparent 62%),
      radial-gradient(700px 420px at 88% 100%, rgba(79,70,229,.32), transparent 60%),
      rgba(10,8,22,.9);
    -webkit-backdrop-filter: blur(14px) saturate(140%); backdrop-filter: blur(14px) saturate(140%);
    font-family: 'Segoe UI', system-ui, -apple-system, Roboto, sans-serif; color: #fff; }
  .pl-lo.in { opacity: 1; }
  .pl-lo.out { opacity: 0; transition: opacity .45s ease; }

  /* soft floating orbs for depth */
  .pl-lo-orb { position: absolute; border-radius: 50%; filter: blur(26px); opacity: .55; pointer-events: none;
    animation: pl-lo-float 7s ease-in-out infinite; }
  .pl-lo-orb.a { width: 190px; height: 190px; left: 8%; top: 14%; background: rgba(139,92,246,.55); }
  .pl-lo-orb.b { width: 150px; height: 150px; right: 10%; bottom: 16%; background: rgba(99,102,241,.5); animation-delay: -3s; }
  .pl-lo-orb.c { width: 90px; height: 90px; right: 24%; top: 12%; background: rgba(196,181,253,.4); animation-delay: -5s; }

  .pl-lo-card { position: relative; text-align: center; max-width: 320px; width: 100%;
    transform: translateY(14px) scale(.96); transition: transform .5s cubic-bezier(.2,.9,.25,1.2); }
  .pl-lo.in .pl-lo-card { transform: none; }

  /* ---- the 3D coin ---- */
  .pl-lo-scene { width: 132px; height: 150px; margin: 0 auto 22px; perspective: 700px; position: relative; }
  .pl-lo-shadow { position: absolute; left: 50%; bottom: 0; width: 96px; height: 14px; margin-left: -48px; border-radius: 50%;
    background: radial-gradient(ellipse, rgba(0,0,0,.55), transparent 70%); filter: blur(3px); }
  .pl-lo-halo { position: absolute; left: 50%; top: 4px; width: 132px; height: 132px; margin-left: -66px; border-radius: 50%;
    background: radial-gradient(circle, rgba(167,139,250,.5), transparent 68%); filter: blur(14px);
    animation: pl-lo-pulse 1.9s ease-in-out infinite; }
  .pl-lo-ripple { position: absolute; left: 50%; top: 20px; width: 104px; height: 104px; margin-left: -52px; border-radius: 50%;
    border: 2px solid rgba(196,181,253,.7); opacity: 0; }
  .pl-lo-done .pl-lo-ripple { animation: pl-lo-ripple 1s ease-out; }
  .pl-lo-coin { position: absolute; left: 50%; top: 14px; width: 104px; height: 104px; margin-left: -52px;
    transform-style: preserve-3d; will-change: transform; }
  .pl-lo-face { position: absolute; inset: 0; border-radius: 50%; display: flex; align-items: center; justify-content: center;
    -webkit-backface-visibility: hidden; backface-visibility: hidden;
    box-shadow: inset 0 0 0 3px rgba(255,255,255,.16), inset 0 -10px 22px rgba(0,0,0,.28), inset 0 8px 16px rgba(255,255,255,.2), 0 10px 30px rgba(79,40,170,.5); }
  .pl-lo-front { background: radial-gradient(circle at 32% 26%, #a78bfa, #6d28d9 62%, #4c1d95); }
  .pl-lo-back  { background: radial-gradient(circle at 32% 26%, #a78bfa, #6d28d9 62%, #4c1d95); transform: rotateY(180deg); }
  .pl-lo-back .chk { display: none; }
  .pl-lo-done .pl-lo-back { background: radial-gradient(circle at 32% 26%, #6ee7b7, #10b981 60%, #047857); }
  .pl-lo-done .pl-lo-back .chk { display: block; }
  .pl-lo-done .pl-lo-back .dr { display: none; }
  .pl-lo-face::after { content: ''; position: absolute; inset: 7px; border-radius: 50%; border: 1.5px dashed rgba(255,255,255,.28); }
  .pl-lo-face svg { width: 46px; height: 46px; position: relative; z-index: 1; filter: drop-shadow(0 3px 4px rgba(0,0,0,.3)); }
  .pl-lo-face path { fill: none; stroke: #fff; stroke-width: 2.3; stroke-linecap: round; stroke-linejoin: round; }

  .pl-lo-title { font-size: 21px; font-weight: 700; letter-spacing: .2px; margin: 0 0 6px; }
  .pl-lo-sub { font-size: 14px; line-height: 1.5; margin: 0; color: rgba(255,255,255,.74); min-height: 21px; }
  .pl-lo-dots span { display: inline-block; animation: pl-lo-blink 1.2s infinite both; }
  .pl-lo-dots span:nth-child(2) { animation-delay: .2s; } .pl-lo-dots span:nth-child(3) { animation-delay: .4s; }

  @keyframes pl-lo-float { 0%,100% { transform: translate3d(0,0,0); } 50% { transform: translate3d(14px,-18px,0); } }
  @keyframes pl-lo-pulse { 0%,100% { opacity: .55; transform: scale(.92); } 50% { opacity: 1; transform: scale(1.06); } }
  @keyframes pl-lo-ripple { 0% { opacity: .9; transform: scale(.9); } 100% { opacity: 0; transform: scale(1.9); } }
  @keyframes pl-lo-blink { 0%,80%,100% { opacity: .2; } 40% { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) {
    .pl-lo, .pl-lo-card { transition: none !important; }
    .pl-lo-orb, .pl-lo-halo, .pl-lo-dots span, .pl-lo-done .pl-lo-ripple { animation: none !important; }
  }`;
  document.head.appendChild(s);
}

const safeText = (v) => String(v || '').replace(/[<>&"']/g, '').trim().slice(0, 40);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const easeOutBack = (t) => { const c1 = 1.6, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); };

let running = false;

export async function playLogout({
  signOut,
  name = '',
  redirect = 'login.html',
  minMs = 1700,
  title = 'Signing you out',
  sub = 'Securing your session',
  doneTitle = '',
  doneSub = 'Your session has ended safely.',
} = {}) {
  if (running) return;
  running = true;
  ensureStyle();

  const first = safeText(name).split(/\s+/)[0];
  const el = document.createElement('div');
  el.className = 'pl-lo';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.innerHTML = `
    <span class="pl-lo-orb a"></span><span class="pl-lo-orb b"></span><span class="pl-lo-orb c"></span>
    <div class="pl-lo-card">
      <div class="pl-lo-scene" aria-hidden="true">
        <div class="pl-lo-halo"></div>
        <div class="pl-lo-ripple"></div>
        <div class="pl-lo-coin">
          <div class="pl-lo-face pl-lo-front"><svg viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg></div>
          <div class="pl-lo-face pl-lo-back"><svg class="dr" viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg><svg class="chk" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div>
        </div>
        <div class="pl-lo-shadow"></div>
      </div>
      <h2 class="pl-lo-title"></h2>
      <p class="pl-lo-sub"><span class="pl-lo-msg"></span><span class="pl-lo-dots"><span>.</span><span>.</span><span>.</span></span></p>
    </div>`;
  el.querySelector('.pl-lo-title').textContent = title;
  el.querySelector('.pl-lo-msg').textContent = sub;
  document.body.appendChild(el);
  const prevOverflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = 'hidden';
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('in')));

  const coin = el.querySelector('.pl-lo-coin');
  const shadow = el.querySelector('.pl-lo-shadow');
  const motion = !reduced();
  let ang = 0;               // current Y rotation in degrees
  let mode = 'spin';         // 'spin' while working, 'land' after
  let landFrom = 0, landTo = 180, landStart = 0;
  const LAND_MS = 1150;
  let last = performance.now();
  let raf = 0;
  const paint = () => {
    coin.style.transform = `rotateX(-10deg) rotateY(${ang}deg)`;
    const k = Math.abs(Math.cos(ang * Math.PI / 180));        // 1 face-on, 0 edge-on
    shadow.style.transform = `scaleX(${0.55 + 0.45 * k})`;
    shadow.style.opacity = String(0.55 + 0.45 * k);
  };
  const tick = (now) => {
    const dt = Math.min(64, now - last); last = now;
    if (mode === 'spin') {
      ang += 0.34 * dt;      // ~340 deg/sec
    } else {
      const t = Math.min(1, (now - landStart) / LAND_MS);
      ang = landFrom + (landTo - landFrom) * easeOutBack(t);
    }
    paint();
    raf = requestAnimationFrame(tick);
  };
  if (motion) raf = requestAnimationFrame(tick); else paint();

  const started = Date.now();
  let failure = null;
  try { await signOut(); } catch (err) { failure = err; }

  await wait(Math.max(0, minMs - (Date.now() - started)));

  if (failure) {
    // Do not claim success: close the overlay and let the caller show the error.
    cancelAnimationFrame(raf);
    el.classList.add('out');
    await wait(420);
    el.remove();
    document.documentElement.style.overflow = prevOverflow;
    running = false;
    throw failure;
  }

  // Land on the green "done" face: next 180 + n*360 at least one extra spin ahead.
  if (motion) {
    landFrom = ang;
    landTo = Math.ceil((ang - 180) / 360) * 360 + 180 + 360;
    landStart = performance.now();
    mode = 'land';
  } else {
    ang = 180; paint();
  }
  el.classList.add('pl-lo-done');
  el.querySelector('.pl-lo-title').textContent = doneTitle ? doneTitle : (first ? `See you soon, ${first}` : 'You are signed out');
  el.querySelector('.pl-lo-sub').textContent = doneSub;
  await wait(motion ? LAND_MS + 450 : 900);

  el.classList.add('out');
  await wait(380);
  cancelAnimationFrame(raf);
  document.documentElement.style.overflow = prevOverflow;
  window.location.replace(redirect);
}