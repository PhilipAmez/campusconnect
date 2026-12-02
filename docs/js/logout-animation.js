// PeerLoom — shared sign-out / account-removed experience.
// A calm full-screen moment: a thin ring traces while the real work runs, then
// completes into a check and the page leaves. The overlay is fully opaque for
// the whole time it is visible and is NEVER faded out on success — the browser
// navigates while it is still covering the page, so the page underneath is
// never shown again before the next screen.
//
//   import { playLogout } from './js/logout-animation.js';
//   await playLogout({
//     signOut: async () => { ... },     // do the real work here
//     name: 'Ama Mensah',               // optional, personalises the goodbye
//     redirect: 'login.html',
//     title / sub / doneTitle / doneSub // optional wording
//   });
//
// The "done" state is shown only after signOut() resolves. If it throws, the
// overlay closes and the error is re-thrown so the caller can show a message.

const STYLE_ID = 'pl-logout-fx-style';
const reduced = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = `
  .pl-lo { position: fixed; inset: 0; z-index: 2147483000; display: flex; flex-direction: column; align-items: center;
    justify-content: center; padding: 24px; pointer-events: all; opacity: 0; transition: opacity .28s ease;
    background:
      radial-gradient(1100px 600px at 50% -10%, rgba(109,40,217,.22), transparent 60%),
      #0b0a14;
    font-family: 'Segoe UI', system-ui, -apple-system, Roboto, 'Helvetica Neue', sans-serif; color: #f4f2fb;
    -webkit-font-smoothing: antialiased; }
  .pl-lo.in { opacity: 1; }
  .pl-lo.fail { opacity: 0; transition: opacity .3s ease; }

  .pl-lo-body { text-align: center; max-width: 320px; width: 100%; transform: translateY(8px);
    transition: transform .6s cubic-bezier(.2,.8,.2,1); }
  .pl-lo.in .pl-lo-body { transform: none; }

  .pl-lo-ring { position: relative; width: 84px; height: 84px; margin: 0 auto 28px; }
  .pl-lo-ring svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
  .pl-lo-track { fill: none; stroke: rgba(255,255,255,.09); stroke-width: 1.5; }
  .pl-lo-arc { fill: none; stroke: url(#pl-lo-g); stroke-width: 1.75; stroke-linecap: round; transform-origin: 50% 50%;
    stroke-dasharray: 54 214; animation: pl-lo-spin 1.4s cubic-bezier(.5,.1,.5,.9) infinite; }
  .pl-lo-done .pl-lo-arc { animation: none; stroke-dasharray: 270 270; stroke-dashoffset: 270; transform: rotate(-90deg);
    transition: stroke-dashoffset .75s cubic-bezier(.3,.7,.2,1); stroke-dashoffset: 0; }
  .pl-lo-mark { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
  .pl-lo-mark svg { width: 30px; height: 30px; overflow: visible; position: static; }
  .pl-lo-mark .door { fill: none; stroke: rgba(255,255,255,.88); stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round;
    transition: opacity .25s ease; }
  .pl-lo-mark .tick { fill: none; stroke: #fff; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
    stroke-dasharray: 30; stroke-dashoffset: 30; opacity: 0; }
  .pl-lo-done .pl-lo-mark .door { opacity: 0; }
  .pl-lo-done .pl-lo-mark .tick { opacity: 1; animation: pl-lo-tick .45s .45s cubic-bezier(.3,.7,.2,1) forwards; }

  .pl-lo-title { font-size: 20px; font-weight: 600; letter-spacing: .01em; margin: 0 0 8px; }
  .pl-lo-sub { font-size: 14px; line-height: 1.5; margin: 0; color: rgba(244,242,251,.58); min-height: 21px; }
  .pl-lo-title, .pl-lo-sub { transition: opacity .22s ease; }
  .pl-lo-swap .pl-lo-title, .pl-lo-swap .pl-lo-sub { opacity: 0; }

  .pl-lo-brand { position: absolute; bottom: calc(28px + env(safe-area-inset-bottom, 0px)); left: 0; right: 0; text-align: center;
    font-size: 12px; letter-spacing: .32em; text-transform: uppercase; color: rgba(244,242,251,.28); }

  @keyframes pl-lo-spin { to { transform: rotate(360deg); } }
  @keyframes pl-lo-tick { to { stroke-dashoffset: 0; } }
  @media (prefers-reduced-motion: reduce) {
    .pl-lo, .pl-lo-body { transition: none !important; }
    .pl-lo-arc { animation: none !important; stroke-dasharray: 270 270; }
    .pl-lo-done .pl-lo-mark .tick { animation: none !important; stroke-dashoffset: 0; }
  }`;
  document.head.appendChild(s);
}

const safeText = (v) => String(v || '').replace(/[<>&"']/g, '').trim().slice(0, 40);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let running = false;

// If the user comes back with the browser's Back button (page restored from the
// back/forward cache), never leave a stuck overlay on screen.
window.addEventListener('pageshow', (e) => {
  if (!e.persisted) return;
  document.querySelectorAll('.pl-lo').forEach((n) => n.remove());
  document.documentElement.style.overflow = '';
  running = false;
});

export async function playLogout({
  signOut,
  name = '',
  redirect = 'login.html',
  minMs = 1500,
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
    <div class="pl-lo-body">
      <div class="pl-lo-ring" aria-hidden="true">
        <svg viewBox="0 0 84 84">
          <defs><linearGradient id="pl-lo-g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#a78bfa"/></linearGradient></defs>
          <circle class="pl-lo-track" cx="42" cy="42" r="40"/>
          <circle class="pl-lo-arc" cx="42" cy="42" r="40"/>
        </svg>
        <div class="pl-lo-mark">
          <svg viewBox="0 0 24 24">
            <g class="door"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></g>
            <path class="tick" d="M6 12.5l4 4L18 8"/>
          </svg>
        </div>
      </div>
      <h2 class="pl-lo-title"></h2>
      <p class="pl-lo-sub"></p>
    </div>
    <div class="pl-lo-brand" aria-hidden="true">PeerLoom</div>`;
  const titleEl = el.querySelector('.pl-lo-title');
  const subEl = el.querySelector('.pl-lo-sub');
  titleEl.textContent = title;
  subEl.textContent = sub;
  document.body.appendChild(el);
  const prevOverflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = 'hidden';
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('in')));

  const motion = !reduced();
  const started = Date.now();
  let failure = null;
  try { await signOut(); } catch (err) { failure = err; }
  await wait(Math.max(0, minMs - (Date.now() - started)));

  if (failure) {
    // Never claim success: close the overlay and let the caller show the error.
    el.classList.add('fail');
    await wait(320);
    el.remove();
    document.documentElement.style.overflow = prevOverflow;
    running = false;
    throw failure;
  }

  // Success: crossfade the words, complete the ring, draw the tick.
  el.classList.add('pl-lo-swap');
  await wait(motion ? 220 : 0);
  titleEl.textContent = doneTitle ? doneTitle : (first ? `See you soon, ${first}` : 'You are signed out');
  subEl.textContent = doneSub;
  el.classList.remove('pl-lo-swap');
  el.classList.add('pl-lo-done');
  await wait(motion ? 1250 : 700);

  // Leave while the overlay is still fully opaque: no flash of the old page.
  window.location.replace(redirect);
}